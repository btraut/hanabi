import { readFile, open, rm, stat } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseConfig, type BenchConfig } from './config.js';
import { BenchGame } from './engine.js';
import { readClimbUsage, runClimb, summarize, type ClimbState } from './experiments.js';
import type { ModelConfig, ModelProvider } from './provider.js';
import { objectResponse, runGame, type GameResult } from './run.js';
import {
	conventionHash,
	createRunDirectory,
	errorMessage,
	readJson,
	writeJson,
} from './storage.js';
import { readIterationUsage, summarizeClimbUsage, type IterationUsage } from './tokenUsage.js';
import { baselineReplay, planTrialRecovery, materializeTrialRecovery } from './recoverTrial.js';

export const SUITE_CATEGORIES = ['rules-only', 'fixed-shared', 'self-improvement'] as const;
export type SuiteCategory = (typeof SUITE_CATEGORIES)[number];
interface SuiteModel {
	id: string;
	label: string;
	family: string;
	config: ModelConfig;
}
interface SuiteTrial {
	id: string;
	seeds: string[];
}
export interface SuiteInputs {
	version: 1;
	id: string;
	gamesPerTrial: number;
	game: BenchConfig['game'];
	models: SuiteModel[];
	trials: SuiteTrial[];
	conventions: string;
	rules: string;
	hashes: { manifest: string; seeds: string; conventions: string; rules: string };
}
interface SuiteRecovery {
	sourceAttempt: number;
	completedIterations: number;
}
export interface SuiteAttempt {
	index: number;
	status: 'failed';
	archivedAt: string;
	artifactDirectory: string;
	results: GameResult[];
	usage: IterationUsage[];
	conventionHashes: string[];
	recovery?: SuiteRecovery;
	error?: string;
}
export interface SuiteJob {
	id: string;
	modelId: string;
	category: SuiteCategory;
	trialId: string;
	status: 'pending' | 'running' | 'completed' | 'failed';
	results: GameResult[];
	usage: IterationUsage[];
	conventionHashes: string[];
	attempts?: SuiteAttempt[];
	recovery?: SuiteRecovery;
	error?: string;
}
export interface SuiteState {
	version: 1;
	kind: 'suite';
	createdAt: string;
	inputsHash: string;
	inputs: SuiteInputs;
	jobs: SuiteJob[];
}

function text(value: unknown, name: string): string {
	if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} must be nonempty.`);
	return value;
}
function id(value: unknown, name: string): string {
	const result = text(value, name);
	if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(result))
		throw new Error(
			`${name} must contain only letters, numbers, periods, hyphens, and underscores.`,
		);
	return result;
}
function positive(value: unknown, name: string): number {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
		throw new Error(`${name} must be a positive integer.`);
	return value;
}
function hash(value: unknown): string {
	return conventionHash(JSON.stringify(value));
}
function keys(value: Record<string, unknown>, allowed: string[], label: string): void {
	for (const key of Object.keys(value))
		if (!allowed.includes(key)) throw new Error(`Unknown ${label} field: ${key}.`);
}
function fixedRules(game: BenchConfig['game']): string {
	return new BenchGame({ ...game, playerCount: 3, seed: 'suite-rules' }).rules();
}

/** Resolve and freeze all protocol inputs before any model is invoked. */
export async function loadSuite(path: string, selectedIds: string[]): Promise<SuiteInputs> {
	if (!selectedIds.length) throw new Error('Select at least one model explicitly with --model ID.');
	if (new Set(selectedIds).size !== selectedIds.length)
		throw new Error('Duplicate model selection.');
	const filename = resolve(path);
	const source = await readFile(filename, 'utf8');
	const raw = objectResponse(JSON.parse(source) as unknown);
	keys(
		raw,
		[
			'version',
			'id',
			'trials',
			'gamesPerTrial',
			'game',
			'conventionsFile',
			'conventionsSha256',
			'seedFile',
			'seedFileSha256',
			'models',
		],
		'suite manifest',
	);
	if (raw.version !== 1) throw new Error('Unsupported suite manifest version.');
	const protocolId = id(raw.id, 'id');
	const trialCount = positive(raw.trials, 'trials');
	const gamesPerTrial = positive(raw.gamesPerTrial, 'gamesPerTrial');
	const game = objectResponse(raw.game);
	keys(game, ['playerCount', 'ruleSet', 'criticalGameOver', 'allowDragging'], 'suite game');
	if (
		game.playerCount !== 3 ||
		game.ruleSet !== '5-color' ||
		typeof game.criticalGameOver !== 'boolean' ||
		game.allowDragging !== false
	)
		throw new Error(
			'The suite requires three players, five colors, an explicit criticalGameOver boolean, and fixed tile order.',
		);
	const conventions = await readFile(
		resolve(dirname(filename), text(raw.conventionsFile, 'conventionsFile')),
		'utf8',
	);
	if (!conventions.trim()) throw new Error('Shared conventions must not be empty.');
	const conventionsHash = conventionHash(conventions);
	if (raw.conventionsSha256 !== conventionsHash)
		throw new Error('Shared conventions SHA-256 does not match the manifest.');
	const seedSource = await readFile(
		resolve(dirname(filename), text(raw.seedFile, 'seedFile')),
		'utf8',
	);
	if (raw.seedFileSha256 !== undefined && raw.seedFileSha256 !== conventionHash(seedSource))
		throw new Error('Seed file SHA-256 does not match the manifest.');
	const seedFile = objectResponse(JSON.parse(seedSource) as unknown);
	keys(seedFile, ['version', 'trials'], 'seed file');
	if (
		seedFile.version !== 1 ||
		!Array.isArray(seedFile.trials) ||
		seedFile.trials.length !== trialCount
	)
		throw new Error('Seed file must contain exactly the configured number of trials.');
	const trials = seedFile.trials.map((value: unknown) => {
		const trial = objectResponse(value);
		keys(trial, ['id', 'seeds'], 'trial');
		if (!Array.isArray(trial.seeds) || trial.seeds.length !== gamesPerTrial)
			throw new Error('Every trial must have exactly gamesPerTrial seeds.');
		return {
			id: id(trial.id, 'trial.id'),
			seeds: trial.seeds.map((seed: unknown) => text(seed, 'seed')),
		};
	});
	const seeds = trials.flatMap((trial) => trial.seeds);
	if (
		new Set(seeds).size !== seeds.length ||
		new Set(trials.map((trial) => trial.id)).size !== trials.length
	)
		throw new Error('Trial IDs and deck seeds must be unique across the entire seed matrix.');
	if (!Array.isArray(raw.models) || !raw.models.length)
		throw new Error('Manifest needs a model table.');
	const models: SuiteModel[] = [];
	for (const value of raw.models) {
		const model = objectResponse(value);
		keys(
			model,
			['id', 'label', 'family', 'provider', 'model', 'effort', 'timeoutMs', 'options'],
			'suite model',
		);
		const { id: modelId, label, family, ...settings } = model;
		for (const field of ['provider', 'model', 'effort']) text(settings[field], `model.${field}`);
		const config = await parseConfig({
			players: [settings, settings, settings],
			dreamer: settings,
		});
		models.push({
			id: id(modelId, 'model.id'),
			label: text(label, 'model.label'),
			family: text(family, 'model.family'),
			config: config.dreamer,
		});
	}
	if (new Set(models.map((model) => model.id)).size !== models.length)
		throw new Error('Duplicate model IDs.');
	for (const selected of selectedIds)
		if (!models.some((model) => model.id === selected))
			throw new Error(`Unknown model ID: ${selected}.`);
	const resolvedGame: BenchConfig['game'] = {
		ruleSet: '5-color',
		criticalGameOver: game.criticalGameOver,
		allowDragging: false,
	};
	const rules = fixedRules(resolvedGame);
	return {
		version: 1,
		id: protocolId,
		gamesPerTrial,
		game: resolvedGame,
		models: selectedIds.map((selected) => models.find((model) => model.id === selected)!),
		trials,
		conventions,
		rules,
		hashes: {
			manifest: conventionHash(source),
			seeds: conventionHash(seedSource),
			conventions: conventionsHash,
			rules: conventionHash(rules),
		},
	};
}

function jobsFor(inputs: SuiteInputs): SuiteJob[] {
	return inputs.models.flatMap((model) =>
		SUITE_CATEGORIES.flatMap((category) =>
			inputs.trials.map((trial) => ({
				id: `${model.id}/${category}/${trial.id}`,
				modelId: model.id,
				category,
				trialId: trial.id,
				status: 'pending' as const,
				results: [],
				usage: [],
				conventionHashes: [],
			})),
		),
	);
}
export function suitePlan(inputs: SuiteInputs) {
	const trials = inputs.trials.length;
	return {
		kind: 'suite-plan',
		protocol: inputs.id,
		game: { playerCount: 3, ...inputs.game },
		hashes: inputs.hashes,
		models: inputs.models.map(({ id, label, family, config }) => ({
			id,
			label,
			family,
			...config,
		})),
		trials,
		gamesPerSelfImprovementTrial: inputs.gamesPerTrial,
		gamesPerModel: trials * (2 + inputs.gamesPerTrial),
		totalGames: trials * (2 + inputs.gamesPerTrial) * inputs.models.length,
		dreamerCalls: trials * inputs.gamesPerTrial * inputs.models.length,
		categories: SUITE_CATEGORIES,
		comparison:
			'Baselines use each trial’s final deal. Self-improvement starts with no conventions, revises after every game, and resets between trials. Final-game results are matched-deal comparisons, not a separate held-out evaluation. The final Dreamer revision is archived but not played.',
	};
}

function attemptDirectory(job: SuiteJob, index = job.attempts?.length ?? 0): string {
	return index === 0
		? join('jobs', job.id)
		: join('attempts', job.id, String(index).padStart(4, '0'));
}

function allUsage(job: SuiteJob): IterationUsage[] {
	return [...(job.attempts ?? []), job].flatMap((attempt) =>
		attempt.usage.filter((row) => row.index >= (attempt.recovery?.completedIterations ?? 0)),
	);
}

/** Archive metadata atomically with resetting official results; artifact directories never move. */
function retryFailedJob(job: SuiteJob): void {
	if (job.status !== 'failed') return;
	const index = job.attempts?.length ?? 0;
	const attempt: SuiteAttempt = {
		index,
		status: 'failed',
		archivedAt: new Date().toISOString(),
		artifactDirectory: attemptDirectory(job, index),
		results: structuredClone(job.results),
		usage: structuredClone(job.usage),
		conventionHashes: [...job.conventionHashes],
		...(job.recovery ? { recovery: { ...job.recovery } } : {}),
		...(job.error ? { error: job.error } : {}),
	};
	job.attempts = [...(job.attempts ?? []), attempt];
	job.status = 'pending';
	job.results = [];
	job.usage = [];
	job.conventionHashes = [];
	delete job.error;
	delete job.recovery;
}

async function consumePauseRequest(directory: string): Promise<boolean> {
	try {
		await rm(join(directory, '.pause-requested'));
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
		throw error;
	}
}

function metric(results: GameResult[], expected: number) {
	return { expected, missing: expected - results.length, ...summarize(results) };
}

/** Explicit allowlist: no transcripts, prompts, private explanations, paths, or deck seeds. */
export function publicSuiteReport(state: SuiteState) {
	return {
		version: 1,
		kind: 'hanabi-bench-results',
		protocol: state.inputs.id,
		createdAt: state.createdAt,
		inputsHash: state.inputsHash,
		hashes: state.inputs.hashes,
		status: state.jobs.some((job) => job.status === 'pending' || job.status === 'running')
			? 'incomplete'
			: state.jobs.some((job) => job.status === 'failed')
				? 'completed-with-failures'
				: 'completed',
		protocolDetails: suitePlan(state.inputs).comparison,
		trials: state.inputs.trials.length,
		gamesPerSelfImprovementTrial: state.inputs.gamesPerTrial,
		allGames: metric(
			state.jobs.flatMap((job) => job.results),
			state.inputs.models.length * state.inputs.trials.length * (state.inputs.gamesPerTrial + 2),
		),
		tokenUsage: summarizeClimbUsage(state.jobs.flatMap(allUsage)).totals,
		models: state.inputs.models.map((model) => ({
			id: model.id,
			label: model.label,
			family: model.family,
			provider: model.config.provider,
			model: model.config.model,
			effort: model.config.effort,
			categories: SUITE_CATEGORIES.map((category) => {
				const jobs = state.jobs.filter(
					(job) => job.modelId === model.id && job.category === category,
				);
				const count = category === 'self-improvement' ? state.inputs.gamesPerTrial : 1;
				const finals = jobs.flatMap((job) =>
					job.results[count - 1] ? [job.results[count - 1]] : [],
				);
				const all = jobs.flatMap((job) => job.results);
				return {
					category,
					finalGame: metric(finals, jobs.length),
					allGames: metric(all, jobs.length * count),
					completedTrials: jobs.filter((job) => job.status === 'completed').length,
					failedTrials: jobs.filter((job) => job.status === 'failed').length,
					usageUnmeasuredTrials: jobs.filter((job) => job.status === 'failed' && !job.usage.length)
						.length,
					pendingTrials: jobs.filter((job) => job.status === 'pending' || job.status === 'running')
						.length,
					learningCurve: Array.from({ length: count }, (_, index) => ({
						game: index + 1,
						...metric(
							jobs.flatMap((job) => (job.results[index] ? [job.results[index]] : [])),
							jobs.length,
						),
					})),
					tokenUsage: summarizeClimbUsage(jobs.flatMap(allUsage)).totals,
					trialResults: jobs.map((job) => ({
						trialId: job.trialId,
						status: job.status,
						conventionHashes: job.conventionHashes,
						games: job.results.map((result, index) => ({
							game: index + 1,
							status: result.status,
							score: result.score,
							maxScore: result.maxScore,
							perfect: result.perfect,
							turns: result.turns,
							conventionsHash: result.conventionsHash,
						})),
					})),
				};
			}),
		})),
	};
}

function jobConfig(inputs: SuiteInputs, job: SuiteJob): BenchConfig {
	const model = inputs.models.find((model) => model.id === job.modelId)!;
	return {
		name: job.id,
		game: inputs.game,
		players: Array.from({ length: 3 }, () => structuredClone(model.config)),
		dreamer: structuredClone(model.config),
		discussion: false,
		conventions: job.category === 'fixed-shared' ? inputs.conventions : '',
	};
}

async function optionalJson(path: string): Promise<unknown> {
	try {
		return await readJson(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
		throw error;
	}
}
async function lock(directory: string): Promise<() => Promise<void>> {
	const path = join(directory, '.suite-running');
	const handle = await open(path, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
		if (error.code === 'EEXIST')
			throw new Error(
				`Suite is locked. Verify the previous process has stopped before manually removing ${path}.`,
			);
		throw error;
	});
	const owned = await handle.stat();
	try {
		await handle.writeFile(JSON.stringify({ pid: process.pid, host: hostname() }));
	} finally {
		await handle.close();
	}
	return async () => {
		try {
			const current = await stat(path);
			if (current.dev === owned.dev && current.ino === owned.ino) await rm(path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		}
	};
}

async function loadState(directory: string): Promise<SuiteState> {
	const state = (await readJson(join(directory, 'suite-state.json'))) as SuiteState;
	if (
		state?.version !== 1 ||
		state.kind !== 'suite' ||
		!state.inputs ||
		state.inputsHash !== hash(state.inputs)
	)
		throw new Error('Invalid suite state or modified frozen inputs.');
	if (
		state.inputs.hashes.conventions !== conventionHash(state.inputs.conventions) ||
		state.inputs.hashes.rules !== conventionHash(state.inputs.rules) ||
		fixedRules(state.inputs.game) !== state.inputs.rules
	)
		throw new Error('Frozen conventions or rules do not match this suite.');
	const expected = jobsFor(state.inputs);
	if (!Array.isArray(state.jobs) || expected.length !== state.jobs.length)
		throw new Error('Invalid suite job schedule.');
	for (const [index, job] of state.jobs.entries()) {
		const planned = expected[index];
		if (
			job.id !== planned.id ||
			job.category !== planned.category ||
			job.modelId !== planned.modelId ||
			job.trialId !== planned.trialId ||
			!['pending', 'running', 'completed', 'failed'].includes(job.status) ||
			!Array.isArray(job.results) ||
			!Array.isArray(job.usage) ||
			!Array.isArray(job.conventionHashes)
		)
			throw new Error('Invalid suite job schedule or results.');
		if (
			job.attempts !== undefined &&
			(!Array.isArray(job.attempts) ||
				job.attempts.some(
					(attempt, attemptIndex) =>
						attempt.index !== attemptIndex ||
						attempt.status !== 'failed' ||
						attempt.artifactDirectory !== attemptDirectory(job, attemptIndex) ||
						typeof attempt.archivedAt !== 'string' ||
						!Array.isArray(attempt.results) ||
						!Array.isArray(attempt.usage) ||
						!Array.isArray(attempt.conventionHashes),
				))
		)
			throw new Error('Invalid suite attempt history.');
		for (const [attemptIndex, attempt] of [...(job.attempts ?? []), job].entries()) {
			if (!attempt.recovery) continue;
			const { sourceAttempt, completedIterations } = attempt.recovery;
			const source = job.attempts?.[sourceAttempt];
			if (
				!Number.isSafeInteger(sourceAttempt) ||
				sourceAttempt !== attemptIndex - 1 ||
				!source ||
				!Number.isSafeInteger(completedIterations) ||
				completedIterations < 0 ||
				completedIterations > attempt.results.length ||
				completedIterations > source.results.length ||
				attempt.results
					.slice(0, completedIterations)
					.some((result) => result.status !== 'completed') ||
				!isDeepStrictEqual(
					attempt.results.slice(0, completedIterations),
					source.results.slice(0, completedIterations),
				) ||
				!isDeepStrictEqual(
					attempt.usage.slice(0, completedIterations),
					source.usage.slice(0, completedIterations),
				)
			)
				throw new Error('Invalid recovered trial provenance.');
		}
	}
	return state;
}

export async function runSuite(options: {
	directory: string;
	inputs?: SuiteInputs;
	resume?: boolean;
	retryFailed?: boolean;
	recoverInterrupted?: boolean;
	concurrency?: number;
	provider?: ModelProvider;
	signal?: AbortSignal;
	onProgress?: (message: string) => void;
}): Promise<SuiteState> {
	const concurrency = positive(options.concurrency ?? 1, 'concurrency');
	if (options.retryFailed && !options.resume) throw new Error('--retry-failed requires --resume.');
	if (options.recoverInterrupted && !options.resume)
		throw new Error('--recover-interrupted requires --resume.');
	if (options.recoverInterrupted && options.retryFailed)
		throw new Error('Choose --recover-interrupted or --retry-failed, not both.');
	if (options.resume && options.inputs)
		throw new Error('Suite resume uses frozen inputs; do not supply a new manifest or models.');
	if (!options.resume) {
		if (!options.inputs) throw new Error('New suites require resolved inputs.');
		await createRunDirectory(options.directory);
	}
	const unlock = await lock(options.directory);
	try {
		const state: SuiteState = options.resume
			? await loadState(options.directory)
			: {
					version: 1,
					kind: 'suite',
					createdAt: new Date().toISOString(),
					inputsHash: hash(options.inputs!),
					inputs: structuredClone(options.inputs!),
					jobs: jobsFor(options.inputs!),
				};
		let stopped = options.signal?.aborted ?? false;
		let fatalError: unknown;
		let hasFatalError = false;
		const stopWithError = (error: unknown) => {
			stopped = true;
			if (!hasFatalError) {
				fatalError = error;
				hasFatalError = true;
			}
		};
		let checkpointTail = Promise.resolve();
		const checkpoint = () => {
			// Snapshot at enqueue time and write in that same order. A slower writer
			// must never replace a newer state or publish a report from another state.
			const snapshot = structuredClone(state);
			const pending = checkpointTail.then(async () => {
				await writeJson(join(options.directory, 'suite-state.json'), snapshot);
				await writeJson(
					join(options.directory, 'public-results.json'),
					publicSuiteReport(snapshot),
				);
			});
			checkpointTail = pending.catch(stopWithError);
			return pending;
		};
		if (options.recoverInterrupted) {
			const plans = [];
			const baselines: SuiteJob[] = [];
			for (const job of state.jobs.filter((job) => job.status === 'failed')) {
				const trial = state.inputs.trials.find((trial) => trial.id === job.trialId)!;
				if (job.category !== 'self-improvement') {
					await baselineReplay(
						options.directory,
						join(options.directory, attemptDirectory(job), 'iterations', '0000', 'game'),
						jobConfig(state.inputs, job),
						trial.seeds.at(-1)!,
						job.results[0],
					);
					baselines.push(job);
					continue;
				}
				const plan = await planTrialRecovery({
					root: options.directory,
					source: join(options.directory, attemptDirectory(job)),
					target: join(options.directory, attemptDirectory(job, (job.attempts?.length ?? 0) + 1)),
					config: jobConfig(state.inputs, job),
					seeds: trial.seeds,
					results: job.results,
					conventionHashes: job.conventionHashes,
				});
				plans.push({ job, plan });
			}
			// Every failed trial passes preflight before any attempt is prepared.
			for (const job of baselines) {
				const sourceAttempt = job.attempts?.length ?? 0;
				retryFailedJob(job);
				job.recovery = { sourceAttempt, completedIterations: 0 };
			}
			for (const { job, plan } of plans) {
				await materializeTrialRecovery(plan);
				const sourceAttempt = job.attempts?.length ?? 0;
				const usage = job.usage.slice(0, plan.completedIterations);
				retryFailedJob(job);
				job.recovery = { sourceAttempt, completedIterations: plan.completedIterations };
				job.results = plan.climb.iterations.map((iteration) => iteration.result!);
				job.usage = usage;
				job.conventionHashes = plan.climb.versions.map((version) => version.hash);
				await checkpoint();
			}
		}
		if (options.retryFailed) for (const job of state.jobs) retryFailedJob(job);
		await checkpoint();

		const queued = state.jobs.filter((job) => job.status === 'pending' || job.status === 'running');
		let next = 0;
		let claimTail = Promise.resolve();
		const claim = () => {
			const pending = claimTail.then(async () => {
				if (stopped) return undefined;
				if (await consumePauseRequest(options.directory)) {
					stopped = true;
					options.onProgress?.(
						'Suite pause requested. Active trials will finish; no new trials will start.',
					);
					return undefined;
				}
				// A peer can fail or cancellation can arrive during the filesystem check.
				if (stopped || next === queued.length) return undefined;
				const job = queued[next++];
				const wasRunning = job.status === 'running';
				job.status = 'running';
				await checkpoint();
				return { job, wasRunning };
			});
			claimTail = pending.then(() => {}, stopWithError);
			return pending;
		};

		const runJob = async (job: SuiteJob, wasRunning: boolean) => {
			const trial = state.inputs.trials.find((trial) => trial.id === job.trialId)!;
			const directory = join(options.directory, attemptDirectory(job));
			const config = jobConfig(state.inputs, job);
			options.onProgress?.(`Suite ${job.id}`);
			try {
				if (job.category === 'self-improvement') {
					let climb = (await optionalJson(join(directory, 'state.json'))) as ClimbState | undefined;
					if (
						climb &&
						((!wasRunning && !job.recovery) ||
							!isDeepStrictEqual(climb.seeds, trial.seeds) ||
							!isDeepStrictEqual(climb.config, config))
					)
						throw new Error('Existing climb does not match the frozen suite job.');
					const count = climb?.iterations.length ?? 0;
					const interrupted = climb?.iterations.some(
						(iteration) => iteration.status !== 'completed',
					);
					if (!interrupted && count < trial.seeds.length) {
						climb = await runClimb({
							directory,
							games: trial.seeds.length - count,
							...(climb ? { resume: true } : { config, seeds: trial.seeds, seed: job.id }),
							provider: options.provider,
							signal: options.signal,
							onProgress: options.onProgress,
						});
					}
					if (!climb) throw new Error('Missing climb state.');
					if (climb.iterations.some((iteration) => iteration.status !== 'completed'))
						stopped = true;
					for (const iteration of climb.iterations) {
						if (!iteration.result) {
							const recovered = (await optionalJson(
								join(
									directory,
									'iterations',
									String(iteration.index).padStart(4, '0'),
									'game',
									'result.json',
								),
							)) as GameResult | undefined;
							if (
								recovered &&
								(recovered.seed !== iteration.seed ||
									recovered.conventionsHash !== climb.versions[iteration.conventionVersion].hash)
							)
								throw new Error('Recovered climb game does not match frozen inputs.');
							iteration.result = recovered;
						}
					}
					// A stopped trial can have one missing final result, never a hole in its played prefix.
					if (
						climb.iterations.some(
							(iteration, index) => !iteration.result && index < climb.iterations.length - 1,
						)
					)
						throw new Error('Climb has missing intermediate game results.');
					job.results = climb.iterations.flatMap((iteration) =>
						iteration.result ? [iteration.result] : [],
					);
					job.conventionHashes = climb.versions.map((version) => version.hash);
					job.usage = (await readClimbUsage(directory)).iterations;
					if (
						climb.iterations.length !== trial.seeds.length ||
						climb.iterations.some((iteration) => iteration.status !== 'completed')
					)
						throw new Error(
							'Self-improvement trial stopped before all games and Dreamer reviews completed; artifacts retained, no replacement deals scheduled.',
						);
				} else {
					const existing = wasRunning
						? ((await optionalJson(
								join(directory, 'iterations', '0000', 'game', 'result.json'),
							)) as GameResult | undefined)
						: undefined;
					const source = job.recovery && job.attempts?.[job.recovery.sourceAttempt];
					const replay =
						!existing && source
							? await baselineReplay(
									options.directory,
									join(options.directory, source.artifactDirectory, 'iterations', '0000', 'game'),
									config,
									trial.seeds.at(-1)!,
									source.results[0],
								)
							: undefined;
					const result =
						existing ??
						(await runGame({
							directory: join(directory, 'iterations', '0000', 'game'),
							replay,
							config,
							seed: trial.seeds.at(-1)!,
							provider: options.provider,
							signal: options.signal,
							onProgress: options.onProgress,
						}));
					if (
						result.seed !== trial.seeds.at(-1) ||
						result.conventionsHash !== conventionHash(config.conventions)
					)
						throw new Error('Recovered game does not match frozen suite inputs.');
					if (result.status !== 'completed') stopped = true;
					job.results = [result];
					job.conventionHashes = [result.conventionsHash];
					// The usage reader accepts the same game directory layout used by a climb iteration.
					const usage = await readIterationUsage(directory, {
						index: 0,
						seed: result.seed,
						conventionVersion: 0,
						status: 'game-failed',
						result,
					});
					job.usage = [usage];
					if (result.status !== 'completed') throw new Error(result.error ?? 'Game failed.');
				}
				job.status = 'completed';
			} catch (error) {
				stopped = true;
				job.status = 'failed';
				job.error = errorMessage(error);
				// A crash can leave per-call usage before a game result or suite checkpoint exists.
				if (!job.usage.length) {
					try {
						job.usage =
							job.category === 'self-improvement'
								? (await readClimbUsage(directory)).iterations
								: [
										await readIterationUsage(directory, {
											index: 0,
											seed: trial.seeds.at(-1)!,
											conventionVersion: 0,
											status: 'game-failed',
											result: job.results[0],
										}),
									];
					} catch (usageError) {
						job.error += ` Usage recovery failed: ${errorMessage(usageError)}`;
					}
				}
				options.onProgress?.(`Suite trial failed: ${job.error}`);
			}
			await checkpoint();
		};
		const worker = async () => {
			try {
				for (;;) {
					const claimed = await claim();
					if (!claimed) return;
					await runJob(claimed.job, claimed.wasRunning);
				}
			} catch (error) {
				stopWithError(error);
				throw error;
			}
		};
		const onAbort = () => {
			stopped = true;
		};
		options.signal?.addEventListener('abort', onAbort, { once: true });
		if (options.signal?.aborted) stopped = true;
		try {
			// allSettled drains every owned child before errors escape and the lock is released.
			await Promise.allSettled(
				Array.from({ length: Math.min(concurrency, queued.length) }, worker),
			);
			await checkpointTail;
			if (hasFatalError) throw fatalError;
			options.signal?.throwIfAborted();
			return state;
		} finally {
			options.signal?.removeEventListener('abort', onAbort);
		}
	} finally {
		await unlock();
	}
}
