import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseConfig } from './config.js';
import { BenchGame, type BenchObservation, type BenchTranscript } from './engine.js';
import type { ModelConfig, ModelProvider, ModelRequest, ModelResponse } from './provider.js';
import { runGame, ScriptedProvider, type PrivateEntry } from './run.js';
import { readJson } from './storage.js';

const directories: string[] = [];
async function runDirectory(): Promise<string> {
	const parent = await mkdtemp(join(tmpdir(), 'hanabi-run-test-'));
	directories.push(parent);
	return join(parent, 'game');
}
afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
	);
});

interface PlayerInput {
	opportunity: PrivateEntry['opportunity'];
	observation: BenchObservation;
	correction?: string;
	extra?: {
		transcript?: BenchTranscript;
		debriefs?: Array<{ playerId: string; reflection: string }>;
		discussion?: Array<{ playerId: string; reflection: string }>;
	};
}
function input(request: ModelRequest): PlayerInput {
	return JSON.parse(request.messages.at(-1)!.content) as PlayerInput;
}

class RecordingPlayer implements ModelProvider {
	readonly requests: ModelRequest[] = [];
	readonly inputs: PlayerInput[] = [];
	complete(_config: ModelConfig, request: ModelRequest): Promise<ModelResponse> {
		this.requests.push(structuredClone(request));
		const prompt = input(request);
		this.inputs.push(prompt);
		const marker = `PRIVATE:${prompt.observation.playerId}:`;
		return Promise.resolve({
			value:
				prompt.opportunity === 'turn'
					? {
							actionId: prompt.observation.legalActions.find(
								({ action }) => action.type === 'play',
							)!.id,
							explanation: `${marker}${'Unrestricted explanation. '.repeat(200)}`,
						}
					: { reflection: `${marker}${prompt.opportunity}:${prompt.observation.turn}` },
			usage: { inputTokens: 11, outputTokens: 5, cachedInputTokens: 3 },
			durationMs: 1,
		});
	}
}

describe('single-game harness', () => {
	it('continues after discarding a unique five and completes the normal final round', async () => {
		const directory = await runDirectory();
		const config = await parseConfig({ game: { criticalGameOver: false } });
		const result = await runGame({
			config,
			directory,
			seed: 'critical-loss-full-game',
			provider: new ScriptedProvider(),
		});
		expect(result).toMatchObject({
			status: 'completed',
			score: 0,
			perfect: false,
			finishedReason: 'OutOfTurns',
		});
		const transcript = (await readJson(join(directory, 'transcript.json'))) as BenchTranscript;
		const criticalDiscard = transcript.events.findIndex(
			(event) => event.action.type === 'discard' && event.tile?.number === 5,
		);
		expect(criticalDiscard).toBeGreaterThanOrEqual(0);
		expect(criticalDiscard).toBeLessThan(transcript.events.length - 1);
		expect(transcript.events[criticalDiscard].postTurn.finishedReason).toBeNull();
		expect(transcript.events.at(-1)!.postTurn).toMatchObject({
			deckCount: 0,
			remainingTurns: 0,
			lives: 3,
			finishedReason: 'OutOfTurns',
		});
		expect(result.calls).toBe(result.turns * 2);
	});

	it('plays a real game, isolates conversations, reflects after every action including terminal, and saves replayable evidence', async () => {
		const directory = await runDirectory();
		const config = await parseConfig({ conventions: 'TEST CONVENTION' });
		const provider = new RecordingPlayer();
		const seed = 'private-seed-never-sent-to-players';
		const result = await runGame({ config, directory, seed, provider });
		expect(result.status).toBe('completed');
		expect(result.turns).toBeGreaterThanOrEqual(3);
		expect(result.calls).toBe(result.turns * 2);
		expect(result.usageReportedCalls).toBe(result.calls);
		expect(result.usage).toEqual({
			inputTokens: result.calls * 11,
			outputTokens: result.calls * 5,
			cachedInputTokens: result.calls * 3,
		});
		for (let index = 0; index < provider.requests.length; index++) {
			const request = provider.requests[index];
			const prompt = provider.inputs[index];
			const ownId = prompt.observation.playerId;
			expect(prompt.opportunity).toBe(index % 2 === 0 ? 'turn' : 'result');
			expect(
				prompt.observation.hands
					.find(({ playerId }) => playerId === ownId)!
					.cards.every(({ face }) => face === null),
			).toBe(true);
			expect(
				prompt.observation.hands
					.filter(({ playerId }) => playerId !== ownId)
					.flatMap(({ cards }) => cards)
					.every(({ face }) => face !== null),
			).toBe(true);
			expect(request.instructions).toContain('TEST CONVENTION');
			expect(JSON.stringify(request)).not.toContain(seed);
			expect(JSON.stringify(prompt)).not.toMatch(/possibleIdentities|remainingTiles|initialState/);
			for (const otherId of ['player-1', 'player-2', 'player-3'].filter((id) => id !== ownId)) {
				expect(JSON.stringify(request.messages)).not.toContain(`PRIVATE:${otherId}:`);
			}
			if (prompt.opportunity === 'result') {
				const previous = provider.inputs[index - 1];
				expect(ownId).toBe(previous.observation.playerId);
				expect(prompt.observation.turn).toBe(previous.observation.turn + 1);
				expect(prompt.observation.events).toHaveLength(1);
				const event = prompt.observation.events[0];
				expect(event.tile?.color).toBeDefined();
				expect(event.valid).toBeTypeOf('boolean');
				if (event.drawnCard) expect(event.drawnCard.face).toBeNull();
			}
		}
		expect(provider.inputs.at(-1)!.observation.stage).toBe('Finished');
		const transcript = (await readJson(join(directory, 'transcript.json'))) as BenchTranscript;
		const replay = new BenchGame(transcript.options);
		for (const event of transcript.events) {
			const action = replay
				.legalActions(event.playerId)
				.find(({ action }) => JSON.stringify(action) === JSON.stringify(event.action))!;
			replay.apply(event.playerId, action.id);
		}
		expect(replay.transcript()).toEqual(transcript);
		expect(await readJson(join(directory, 'result.json'))).toEqual(result);
		expect(await readFile(join(directory, 'conventions.md'), 'utf8')).toBe(config.conventions);
		const log = (await readJson(join(directory, 'private', 'player-1.json'))) as PrivateEntry[];
		expect((log[0].response as { explanation: string }).explanation).toHaveLength(
			`PRIVATE:player-1:${'Unrestricted explanation. '.repeat(200)}`.length,
		);
		expect(
			(await stat(join(directory, 'private', 'calls', '0001', 'request.json'))).mode & 0o777,
		).toBe(0o600);
	});

	it('collects independent end-game debriefs before revealing shared hidden evidence for optional discussion', async () => {
		const directory = await runDirectory();
		const provider = new RecordingPlayer();
		const result = await runGame({
			config: await parseConfig({ discussion: true }),
			directory,
			seed: 'discussion',
			provider,
		});
		expect(result.status).toBe('completed');
		const debriefs = provider.inputs.filter(({ opportunity }) => opportunity === 'debrief');
		const discussion = provider.inputs.filter(({ opportunity }) => opportunity === 'discussion');
		expect(debriefs).toHaveLength(3);
		expect(discussion).toHaveLength(3);
		expect(provider.inputs.slice(-6).map(({ opportunity }) => opportunity)).toEqual([
			'debrief',
			'debrief',
			'debrief',
			'discussion',
			'discussion',
			'discussion',
		]);
		for (const prompt of debriefs) {
			expect(typeof prompt.extra).toBe('string');
			expect(
				prompt.observation.hands
					.find(({ playerId }) => playerId === prompt.observation.playerId)!
					.cards.every(({ face }) => face === null),
			).toBe(true);
		}
		for (const [index, prompt] of discussion.entries()) {
			expect(prompt.extra!.transcript!.initialState.remainingTiles.length).toBeGreaterThan(0);
			expect(prompt.extra!.debriefs).toHaveLength(3);
			expect(prompt.extra!.discussion).toHaveLength(index);
		}
		const savedDiscussion = (await readJson(join(directory, 'discussion.json'))) as {
			debriefs: unknown[];
			discussion: unknown[];
		};
		expect(savedDiscussion.debriefs).toHaveLength(3);
		expect(savedDiscussion.discussion).toHaveLength(3);
	});

	it.each([
		[{ actionId: 'not-legal', explanation: 'An invalid action.' }, 'Illegal action', 3],
		[
			{ actionId: 'action-0', explanation: ' ', unexpected: true },
			'Unexpected turn response fields',
			3,
		],
		[{ actionId: 'action-0', explanation: '' }, 'nonempty explanation', 3],
		[null, 'JSON object', 3],
	])(
		'records an invalid model response without applying a move or hiding the failure: %j',
		async (value, error, calls) => {
			const directory = await runDirectory();
			const result = await runGame({
				config: await parseConfig({}),
				directory,
				seed: 'invalid',
				provider: { complete: () => Promise.resolve({ value, durationMs: 0 }) },
			});
			expect(result).toMatchObject({ status: 'failed', turns: 0, calls, perfect: false });
			expect(result.error).toContain(error);
			expect(
				await readJson(join(directory, 'private', 'calls', '0001', 'response.json')),
			).toMatchObject({ value });
			expect(
				((await readJson(join(directory, 'transcript.json'))) as BenchTranscript).events,
			).toEqual([]);
		},
	);

	it('rejects a stale clue action at zero tokens and accepts a legal replacement on the identical board', async () => {
		const directory = await runDirectory();
		const recorder = new RecordingPlayer();
		let rejectedCall = 0;
		function player(recording: RecordingPlayer, inject: boolean): ModelProvider {
			return {
				async complete(config, request) {
					const response = await recording.complete(config, request);
					const prompt = input(request);
					if (prompt.opportunity !== 'turn') return response;
					const action =
						prompt.observation.legalActions.find(({ action }) => action.type === 'clue') ??
						prompt.observation.legalActions.find(({ action }) => action.type === 'play')!;
					if (inject && !rejectedCall && prompt.observation.clues === 0) {
						rejectedCall = recording.requests.length;
						expect(prompt.observation.legalActions.some(({ id }) => id === 'action-14')).toBe(
							false,
						);
						return {
							...response,
							value: { actionId: 'action-14', explanation: 'Attempt a stale clue action.' },
						};
					}
					return {
						...response,
						value: { ...(response.value as Record<string, unknown>), actionId: action.id },
					};
				},
			};
		}
		const config = await parseConfig({});
		const result = await runGame({
			config,
			directory,
			seed: 'stale-clue-id',
			provider: player(recorder, true),
		});
		expect(result.status).toBe('completed');
		expect(rejectedCall).toBeGreaterThan(0);
		expect(result.calls).toBe(result.turns * 2 + 1);
		expect(result.usageReportedCalls).toBe(result.calls);
		expect(result.usage).toEqual({
			inputTokens: result.calls * 11,
			outputTokens: result.calls * 5,
			cachedInputTokens: result.calls * 3,
		});
		const rejected = recorder.inputs[rejectedCall - 1];
		const replacement = recorder.inputs[rejectedCall];
		expect(replacement).toMatchObject({ opportunity: 'turn', observation: rejected.observation });
		expect(replacement.observation.clues).toBe(0);
		expect(
			replacement.observation.legalActions.every(
				({ action }) => action.type === 'play' || action.type === 'discard',
			),
		).toBe(true);
		const correction = recorder.requests[rejectedCall].messages.at(-1)!.content;
		expect(correction).toContain('Rejected actionId');
		expect(correction).toContain('No move was applied');
		expect(recorder.inputs[rejectedCall].correction).toContain('With 0 clue tokens');
		expect(recorder.requests[rejectedCall].instructions).toContain(
			'LATEST observation.legalActions',
		);
		expect(recorder.requests[rejectedCall].instructions).toContain(
			'0 clue tokens, clues are forbidden',
		);
		const path = join(directory, 'private', 'calls', String(rejectedCall).padStart(4, '0'));
		expect(await readJson(join(path, 'response.json'))).toMatchObject({
			value: { actionId: 'action-14' },
		});
		expect(await readJson(join(path, 'error.json'))).toMatchObject({
			error: 'Illegal action: actionId is not in the latest observation.legalActions.',
		});
		const baselineDirectory = await runDirectory();
		await runGame({
			config,
			directory: baselineDirectory,
			seed: 'stale-clue-id',
			provider: player(new RecordingPlayer(), false),
		});
		expect(await readJson(join(directory, 'transcript.json'))).toEqual(
			await readJson(join(baselineDirectory, 'transcript.json')),
		);
	});

	it.each([
		['format', 'illegal', 'valid'],
		['illegal', 'format', 'illegal'],
		['illegal', 'illegal', 'illegal'],
	])('shares one three-attempt budget for %s, %s, %s', async (first, second, third) => {
		const directory = await runDirectory();
		const recorder = new RecordingPlayer();
		const outcomes = [first, second, third];
		const provider: ModelProvider = {
			async complete(config, request) {
				const response = await recorder.complete(config, request);
				const outcome = outcomes[recorder.requests.length - 1];
				if (outcome === 'format') return { ...response, value: { actionId: '', explanation: '' } };
				if (outcome === 'illegal')
					return {
						...response,
						value: { actionId: 'not-current', explanation: 'Attempt an unavailable action.' },
					};
				return response;
			},
		};
		const result = await runGame({
			config: await parseConfig({}),
			directory,
			seed: 'shared-rejection-budget',
			provider,
		});
		expect(recorder.inputs.slice(0, 3).map(({ observation }) => observation)).toEqual(
			Array(3).fill(recorder.inputs[0].observation),
		);
		if (first === 'illegal') {
			expect(recorder.inputs[1].observation.clues).toBeGreaterThan(0);
			expect(recorder.inputs[1].correction).toContain('latest legalActions list');
			expect(recorder.inputs[1].correction).not.toContain('play or discard');
			expect(recorder.inputs[1].correction).not.toContain('0 clue tokens');
		}
		if (third === 'valid') {
			expect(result.status).toBe('completed');
			expect(result.calls).toBe(result.turns * 2 + 2);
		} else {
			expect(result).toMatchObject({ status: 'failed', calls: 3, turns: 0 });
			expect(result.error).toContain('Invalid turn response after 3 attempts: Illegal action');
			expect(
				((await readJson(join(directory, 'transcript.json'))) as BenchTranscript).events,
			).toEqual([]);
		}
		expect(result.usageReportedCalls).toBe(result.calls);
		expect(result.usage).toEqual({
			inputTokens: result.calls * 11,
			outputTokens: result.calls * 5,
			cachedInputTokens: result.calls * 3,
		});
		for (const number of [1, 2]) {
			const path = join(directory, 'private', 'calls', String(number).padStart(4, '0'));
			expect(await readJson(join(path, 'error.json'))).toHaveProperty('error');
			expect(await readJson(join(path, 'response.json'))).toHaveProperty('value');
		}
	});

	it.each(['reflection', 'explanation', 'actionId', 'object'] as const)(
		'repairs an invalid %s without changing the observation, duplicating a move, or losing usage',
		async (field) => {
			const directory = await runDirectory();
			const recorder = new RecordingPlayer();
			let corruptedCall = 0;
			const provider: ModelProvider = {
				async complete(config, request) {
					const response = await recorder.complete(config, request);
					const opportunity = input(request).opportunity;
					if (
						!corruptedCall &&
						opportunity === (field === 'reflection' || field === 'object' ? 'result' : 'turn')
					) {
						corruptedCall = recorder.requests.length;
						return {
							...response,
							value:
								field === 'object'
									? null
									: { ...(response.value as Record<string, unknown>), [field]: '  ' },
						};
					}
					return response;
				},
			};
			const result = await runGame({
				config: await parseConfig({}),
				directory,
				seed: 'format-repair',
				provider,
			});
			expect(result.status).toBe('completed');
			expect(result.calls).toBe(result.turns * 2 + 1);
			expect(result.usageReportedCalls).toBe(result.calls);
			expect(result.usageFieldCounts).toEqual({
				inputTokens: result.calls,
				outputTokens: result.calls,
				cachedInputTokens: result.calls,
			});
			expect(result.usage).toEqual({
				inputTokens: result.calls * 11,
				outputTokens: result.calls * 5,
				cachedInputTokens: result.calls * 3,
			});
			expect(recorder.inputs[corruptedCall].observation).toEqual(
				recorder.inputs[corruptedCall - 1].observation,
			);
			expect(recorder.inputs[corruptedCall].opportunity).toBe(
				recorder.inputs[corruptedCall - 1].opportunity,
			);
			expect(recorder.requests[corruptedCall].instructions).toBe(
				recorder.requests[corruptedCall - 1].instructions,
			);
			expect(recorder.requests[corruptedCall].messages.at(-1)!.content).toContain(
				'Repair the previous response format',
			);
			const callPath = (number: number) =>
				join(directory, 'private', 'calls', String(number).padStart(4, '0'));
			expect(await readJson(join(callPath(corruptedCall), 'error.json'))).toHaveProperty('error');
			expect(await readJson(join(callPath(corruptedCall + 1), 'request.json'))).toMatchObject({
				attempt: 2,
			});
			expect((await stat(join(callPath(corruptedCall), 'response.json'))).mode & 0o777).toBe(0o600);
			for (const [index, recorded] of recorder.requests.entries()) {
				const ownId = recorder.inputs[index].observation.playerId;
				for (const otherId of ['player-1', 'player-2', 'player-3'].filter((id) => id !== ownId)) {
					expect(JSON.stringify(recorded.messages)).not.toContain(`PRIVATE:${otherId}:`);
				}
			}
			const baselineDirectory = await runDirectory();
			await runGame({
				config: await parseConfig({}),
				directory: baselineDirectory,
				seed: 'format-repair',
				provider: new RecordingPlayer(),
			});
			expect(await readJson(join(directory, 'transcript.json'))).toEqual(
				await readJson(join(baselineDirectory, 'transcript.json')),
			);
		},
	);

	it('bounds empty result reflections to three attempts after one applied action and accounts for every response', async () => {
		const directory = await runDirectory();
		const recorder = new RecordingPlayer();
		const provider: ModelProvider = {
			async complete(config, request) {
				const response = await recorder.complete(config, request);
				return input(request).opportunity === 'result'
					? { ...response, value: { reflection: '' } }
					: response;
			},
		};
		const result = await runGame({
			config: await parseConfig({}),
			directory,
			seed: 'bounded-reflection',
			provider,
		});
		expect(result).toMatchObject({
			status: 'failed',
			turns: 1,
			calls: 4,
			usageReportedCalls: 4,
			usage: { inputTokens: 44, outputTokens: 20, cachedInputTokens: 12 },
		});
		expect(result.error).toContain('Invalid result response after 3 attempts');
		expect(recorder.inputs.slice(1).map(({ observation }) => observation)).toEqual(
			Array(3).fill(recorder.inputs[1].observation),
		);
		for (const call of ['0002', '0003', '0004']) {
			expect(
				await readJson(join(directory, 'private', 'calls', call, 'response.json')),
			).toMatchObject({ value: { reflection: '' } });
			expect(
				await readJson(join(directory, 'private', 'calls', call, 'error.json')),
			).toHaveProperty('error');
		}
		expect(
			((await readJson(join(directory, 'transcript.json'))) as BenchTranscript).events,
		).toHaveLength(1);
	});

	it.each(['authentication failed', 'quota exhausted', 'transport failed', 'request cancelled'])(
		'does not retry a provider exception: %s',
		async (message) => {
			const result = await runGame({
				config: await parseConfig({}),
				directory: await runDirectory(),
				seed: 'provider-error',
				provider: { complete: () => Promise.reject(new Error(message)) },
			});
			expect(result).toMatchObject({ status: 'failed', turns: 0, calls: 1, error: message });
		},
	);

	it('honors cancellation before a format retry', async () => {
		const controller = new AbortController();
		const result = await runGame({
			config: await parseConfig({}),
			directory: await runDirectory(),
			seed: 'cancel-retry',
			signal: controller.signal,
			provider: {
				complete: () => {
					controller.abort();
					return Promise.resolve({
						value: { actionId: '', explanation: '' },
						usage: { inputTokens: 7 },
						durationMs: 1,
					});
				},
			},
		});
		expect(result).toMatchObject({
			status: 'failed',
			turns: 0,
			calls: 1,
			usageReportedCalls: 1,
			usage: { inputTokens: 7 },
		});
	});

	it('preserves provider failures without silently substituting the scripted player', async () => {
		const directory = await runDirectory();
		const result = await runGame({
			config: await parseConfig({}),
			directory,
			seed: 'failure',
			provider: { complete: () => Promise.reject(new Error('provider unavailable')) },
		});
		expect(result).toMatchObject({
			status: 'failed',
			error: 'provider unavailable',
			turns: 0,
			calls: 1,
		});
		expect(await readJson(join(directory, 'private', 'calls', '0001', 'error.json'))).toEqual({
			error: 'provider unavailable',
		});
		await expect(
			runGame({ config: await parseConfig({}), directory, seed: 'replacement' }),
		).rejects.toThrow('EEXIST');
		expect(await readJson(join(directory, 'result.json'))).toEqual(result);
	});
});
