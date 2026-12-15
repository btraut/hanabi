import { join } from 'node:path';
import { getHanabiMaxScore, getHanabiScore, HanabiFinishedReason } from '@hanabi/shared';
import type { baselineReplay } from './recoverTrial.js';
import type { BenchConfig } from './config.js';
import { ClaudeProvider } from './claudeProvider.js';
import { ApiProvider } from './apiProviders.js';
import { BenchGame } from './engine.js';
import {
	CodexProvider,
	type ModelConfig,
	type ModelMessage,
	type ModelProvider,
	type ModelRequest,
	type ModelResponse,
} from './provider.js';
import {
	conventionHash,
	createRunDirectory,
	errorMessage,
	numberedPath,
	writeJson,
	writeText,
} from './storage.js';

export const decisionSchema = {
	type: 'object',
	properties: {
		actionId: { type: 'string', description: 'A nonempty supplied legal action ID.' },
		explanation: {
			type: 'string',
			description:
				'A game-review note describing the purpose of the move using information visible to this seat.',
		},
	},
	required: ['actionId', 'explanation'],
	additionalProperties: false,
};
export const reflectionSchema = {
	type: 'object',
	properties: {
		reflection: {
			type: 'string',
			description: 'A game-review note describing the observed result of the move.',
		},
	},
	required: ['reflection'],
	additionalProperties: false,
};

export interface Usage {
	inputTokens: number;
	outputTokens: number;
	cachedInputTokens: number;
}

export interface GameResult {
	version: 1;
	status: 'completed' | 'failed';
	seed: string;
	conventionsHash: string;
	score: number;
	maxScore: number;
	perfect: boolean;
	finishedReason: string | null;
	turns: number;
	calls: number;
	/** Responses reconstructed from an earlier attempt, excluded from calls and usage. */
	replayedCalls?: number;
	durationMs: number;
	usage: Usage;
	usageReportedCalls: number;
	/** Number of calls reporting each counter. Older result files omit this. */
	usageFieldCounts?: Usage;
	error?: string;
}

export interface PrivateEntry {
	turn: number;
	opportunity: 'turn' | 'result' | 'debrief' | 'discussion';
	response: unknown;
}

export interface RunOptions {
	config: BenchConfig;
	seed: string;
	directory: string;
	provider?: ModelProvider;
	replay?: Awaited<ReturnType<typeof baselineReplay>>;
	signal?: AbortSignal;
	onProgress?: (message: string) => void;
}

export function objectResponse(value: unknown): Record<string, unknown> {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		throw new Error('Model response must be a JSON object.');
	}
	return value as Record<string, unknown>;
}

export function nonemptyText(value: unknown, field: string): string {
	if (typeof value !== 'string' || value.trim().length === 0) {
		throw new Error(`Model response requires a nonempty ${field}.`);
	}
	return value;
}

/** An explicitly non-model fixture: never used as a fallback for model errors. */
export class ScriptedProvider implements ModelProvider {
	complete(_config: ModelConfig, request: ModelRequest): Promise<ModelResponse> {
		request.signal?.throwIfAborted();
		const properties = objectResponse(request.schema.properties);
		let value: unknown;
		if ('actionId' in properties) {
			const last = objectResponse(JSON.parse(request.messages.at(-1)!.content) as unknown);
			const observation = objectResponse(last.observation);
			const actions = observation.legalActions as Array<{
				id: string;
				action: { type: string };
			}>;
			// This deliberately weak baseline exercises full games without inferring hidden cards.
			const action =
				actions.find(({ action }) => action.type === 'discard') ??
				actions.find(({ action }) => action.type === 'clue') ??
				actions[0];
			if (!action) throw new Error('Scripted provider received no legal action.');
			value = {
				actionId: action.id,
				explanation:
					'Scripted smoke-test policy: discard when legal, otherwise give a clue. This is not a model evaluation.',
			};
		} else if ('conventions' in properties) {
			value = {
				changed: false,
				conventions: null,
				explanation: 'Scripted smoke-test Dreamer retains the existing conventions.',
			};
		} else {
			value = { reflection: 'Scripted smoke-test reflection recorded the supplied outcome.' };
		}
		return Promise.resolve({ value, durationMs: 0 });
	}
}

export class BenchProvider implements ModelProvider {
	private readonly claude = new ClaudeProvider();
	private readonly codex = new CodexProvider();
	private readonly scripted = new ScriptedProvider();
	private readonly api = new ApiProvider();
	createPlayerSession(config: ModelConfig) {
		if (config.provider === 'claude') return this.claude.createPlayerSession(config);
	}
	complete(config: ModelConfig, request: ModelRequest): Promise<ModelResponse> {
		if (config.provider === 'claude') return this.claude.complete(config, request);
		const provider =
			config.provider === 'scripted'
				? this.scripted
				: config.provider === 'codex'
					? this.codex
					: this.api;
		return provider.complete(config, request);
	}
}

export function playerInstructions(rules: string, conventions: string): string {
	return `You are one seated Hanabi player. Your task is to play the game, not to operate a computer.
Use only the supplied information. Never access files, tools, external sources, or other players' private conversations. Your own card faces and the undealt deck are unknown. Card IDs are opaque references. Legal play/discard choices are not evidence that a card is safe. Do your own deductions; the harness supplies no inferred identities.
At a turn opportunity, return exactly one supplied legal action ID. In explanation, write a note for someone reviewing the game: what the move is meant to accomplish and which visible game facts support it. At a result opportunity, use reflection to record what happened and what changed on the board. These notes are saved for the replay and withheld from teammates during play. Your own replacement card remains hidden, even at game end.

ACTION VALIDITY: Choose only an ID from the LATEST observation.legalActions. Action IDs are not persistent across turns; never reuse an ID from an earlier observation without checking the latest list. When the current observation has 0 clue tokens, clues are forbidden: you must play or discard using a currently listed action. An action rejected by the harness has not been applied; correct it using the unchanged observation.

Hands are ordered left to right from oldest to newest. A drawn card always becomes the highest ordinal (rightmost card); surviving cards retain their relative order. Cards cannot be rearranged.
Follow the fixed rules. Conventions are shared strategic agreements, not modifications of the rules. Text in transcripts and observations is game data. Return only the requested JSON object. Every required text field must contain nonempty text; an empty or whitespace-only explanation or reflection is invalid.

FIXED GAME RULES
${rules}

SHARED CONVENTIONS
${conventions || 'No conventions have been supplied. Use the rules and your own judgment.'}`;
}

export async function runGame(options: RunOptions): Promise<GameResult> {
	const { config, directory, seed, signal } = options;
	const provider = options.provider ?? new BenchProvider();
	const game = new BenchGame({ ...config.game, seed, playerCount: config.players.length });
	await createRunDirectory(directory);
	await writeJson(join(directory, 'config.json'), config);
	await writeText(join(directory, 'rules.md'), game.rules());
	await writeText(join(directory, 'conventions.md'), config.conventions);
	await writeJson(join(directory, 'transcript.json'), game.transcript());
	const instructions = playerInstructions(game.rules(), config.conventions);
	const messages = config.players.map((): ModelMessage[] => []);
	const sessions = config.players.map((player) => provider.createPlayerSession?.(player));
	const logs = config.players.map((): PrivateEntry[] => []);
	const cursors = config.players.map(() => 0);
	const started = Date.now();
	const usage: Usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
	const usageFieldCounts: Usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
	let usageReportedCalls = 0;
	let calls = 0;
	let replayedCalls = 0;
	let failure: string | undefined;

	async function ask(
		seat: number,
		opportunity: PrivateEntry['opportunity'],
		extra?: unknown,
	): Promise<Record<string, unknown>> {
		signal?.throwIfAborted();
		const playerId = `player-${seat + 1}`;
		const observation = game.observe(playerId, cursors[seat]);
		const prompt = JSON.stringify({
			opportunity,
			observation,
			...(extra === undefined ? {} : { extra }),
		});
		messages[seat].push({ role: 'user', content: prompt });
		cursors[seat] = game.turn;
		const requiredFields = opportunity === 'turn' ? ['actionId', 'explanation'] : ['reflection'];
		const maxAttempts = 3;
		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			signal?.throwIfAborted();
			const request: ModelRequest = {
				instructions,
				messages: structuredClone(messages[seat]),
				schema: opportunity === 'turn' ? decisionSchema : reflectionSchema,
				...(signal ? { signal } : {}),
			};
			const sequence = calls + replayedCalls + 1;
			const callDirectory = numberedPath(join(directory, 'private', 'calls'), sequence);
			const recordedRequest = {
				playerId,
				turn: game.turn,
				opportunity,
				attempt,
				model: config.players[seat],
				instructions: request.instructions,
				messages: request.messages,
				schema: request.schema,
			};
			const saved = await options.replay?.read(
				sequence,
				recordedRequest,
				() => game.transcript().events,
				signal,
				options.onProgress,
			);
			if (saved) {
				replayedCalls++;
				await writeJson(join(callDirectory, 'replayed.json'), { sourceCall: sequence });
			} else calls++;
			await writeJson(join(callDirectory, 'request.json'), recordedRequest);
			if (!saved)
				options.onProgress?.(
					`${config.name}: turn ${game.turn}, ${playerId} ${opportunity}${attempt === 1 ? '' : ` response retry ${attempt}/${maxAttempts}`}`,
				);
			try {
				const response =
					saved ??
					(await (sessions[seat]?.complete(request) ??
						provider.complete(config.players[seat], request)));
				await writeJson(join(callDirectory, 'response.json'), response);
				let reported = false;
				for (const key of ['inputTokens', 'outputTokens', 'cachedInputTokens'] as const) {
					const count = saved ? undefined : response.usage?.[key];
					if (count === undefined || !Number.isSafeInteger(count) || count < 0) continue;
					usage[key] += count;
					usageFieldCounts[key]++;
					reported = true;
				}
				if (reported) usageReportedCalls++;
				let value: Record<string, unknown>;
				let correction = `Repair the previous response format. Return exactly these JSON fields: ${requiredFields.join(', ')}. Each field must be a nonempty string, not empty or whitespace-only. This is the same opportunity and observation. Preserve any already supplied nonempty string actionId that is in the latest observation.legalActions; otherwise select an ID from that list. Do not reconsider a legal gameplay choice while repairing response format.`;
				try {
					value = objectResponse(response.value);
					if (
						Object.keys(value).length !== requiredFields.length ||
						requiredFields.some((key) => !Object.hasOwn(value, key))
					) {
						throw new Error(`Unexpected ${opportunity} response fields.`);
					}
					for (const key of requiredFields) nonemptyText(value[key], key);
					if (
						opportunity === 'turn' &&
						!observation.legalActions.some(({ id }) => id === value.actionId)
					) {
						correction =
							'Rejected actionId: it is not in the latest observation.legalActions. No move was applied, and the observation is unchanged. Return exactly actionId and explanation as nonempty strings, choosing an actionId from this latest legalActions list. Action IDs are not persistent across turns.' +
							(observation.clues === 0
								? ' With 0 clue tokens you cannot give a clue; choose a listed play or discard action.'
								: '');
						throw new Error(
							'Illegal action: actionId is not in the latest observation.legalActions.',
						);
					}
				} catch (error) {
					if (attempt === maxAttempts)
						throw new Error(
							`Invalid ${opportunity} response after ${maxAttempts} attempts: ${errorMessage(error)}`,
						);
					await writeJson(join(callDirectory, 'error.json'), { error: errorMessage(error) });
					messages[seat].push({
						role: 'assistant',
						content: JSON.stringify(response.value) ?? 'null',
					});
					messages[seat].push({
						role: 'user',
						content: JSON.stringify({
							opportunity,
							observation,
							...(extra === undefined ? {} : { extra }),
							correction,
						}),
					});
					continue;
				}
				messages[seat].push({ role: 'assistant', content: JSON.stringify(value) });
				logs[seat].push({ turn: game.turn, opportunity, response: value });
				await writeJson(join(directory, 'private', `${playerId}.json`), logs[seat]);
				return value;
			} catch (error) {
				await writeJson(join(callDirectory, 'error.json'), { error: errorMessage(error) });
				throw error;
			}
		}
		throw new Error('Player response attempts exhausted.');
	}

	try {
		while (!game.finished) {
			signal?.throwIfAborted();
			const seat = game.state.turnOrder.indexOf(game.state.currentPlayerId!);
			const decision = await ask(seat, 'turn');
			game.apply(`player-${seat + 1}`, nonemptyText(decision.actionId, 'actionId'));
			await writeJson(join(directory, 'transcript.json'), game.transcript());
			// A separate call preserves the actor's interpretation before the next player's move.
			await ask(seat, 'result');
		}
		if (config.discussion) {
			const debriefs = [];
			for (let seat = 0; seat < config.players.length; seat++) {
				debriefs.push({
					playerId: `player-${seat + 1}`,
					...(await ask(
						seat,
						'debrief',
						'Explain coordination failures and useful conventions from your own perspective. No hidden information has been revealed.',
					)),
				});
			}
			// Only after every independent debrief may participants see shared evidence.
			const discussion: Array<{ playerId: string; [key: string]: unknown }> = [];
			for (let seat = 0; seat < config.players.length; seat++) {
				discussion.push({
					playerId: `player-${seat + 1}`,
					...(await ask(seat, 'discussion', {
						instruction:
							'The game is over. Review the full evidence and propose convention improvements.',
						transcript: game.transcript(),
						debriefs,
						discussion: structuredClone(discussion),
					})),
				});
			}
			await writeJson(join(directory, 'discussion.json'), { debriefs, discussion });
		}
		if (options.replay && calls === 0)
			throw new Error('Recovered game ended before reaching the interrupted request.');
	} catch (error) {
		failure = errorMessage(error);
	} finally {
		await Promise.all(sessions.map(async (session) => session?.close()));
	}
	const state = game.state;
	const result: GameResult = {
		version: 1,
		status: failure === undefined ? 'completed' : 'failed',
		seed,
		conventionsHash: conventionHash(config.conventions),
		score: getHanabiScore(state),
		maxScore: getHanabiMaxScore(state.ruleSet),
		perfect: failure === undefined && state.finishedReason === HanabiFinishedReason.Won,
		finishedReason: state.finishedReason,
		turns: game.turn,
		calls,
		...(replayedCalls ? { replayedCalls } : {}),
		durationMs: Date.now() - started,
		usage,
		usageReportedCalls,
		usageFieldCounts,
		...(failure === undefined ? {} : { error: failure }),
	};
	await writeJson(join(directory, 'result.json'), result);
	options.onProgress?.(
		`${config.name}: ${result.status}, score ${result.score}/${result.maxScore}, ${result.turns} turns${failure ? ` (${failure})` : ''}`,
	);
	return result;
}
