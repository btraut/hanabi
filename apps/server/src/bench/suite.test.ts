import { mkdtemp, readFile, rm, writeFile, symlink, mkdir, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as storage from './storage.js';
import { materializeTrialRecovery, planTrialRecovery } from './recoverTrial.js';
import { HanabiFinishedReason } from '@hanabi/shared';
import type { BenchObservation } from './engine.js';
import { runClimb, type ClimbState } from './experiments.js';
import type { ModelConfig, ModelProvider, ModelRequest, ModelResponse } from './provider.js';
import { conventionHash, readJson, writeJson } from './storage.js';
import { loadSuite, publicSuiteReport, runSuite, suitePlan, type SuiteState } from './suite.js';

vi.mock('./storage.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('./storage.js')>()),
}));

const directories: string[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(
		directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
	);
});

async function fixture() {
	const directory = await mkdtemp(join(tmpdir(), 'hanabi-suite-test-'));
	directories.push(directory);
	const conventions = 'Agree on an explicit discard policy.';
	const seeds = {
		version: 1,
		trials: [
			{ id: 'trial-01', seeds: ['SECRET-DEAL-1', 'SECRET-DEAL-2'] },
			{ id: 'trial-02', seeds: ['SECRET-DEAL-3', 'SECRET-DEAL-4'] },
		],
	};
	const manifest = {
		version: 1,
		id: 'test-v1',
		trials: 2,
		gamesPerTrial: 2,
		game: { playerCount: 3, ruleSet: '5-color', criticalGameOver: false, allowDragging: false },
		conventionsFile: 'conventions.md',
		conventionsSha256: conventionHash(conventions),
		seedFile: 'seeds.json',
		models: [
			{
				id: 'offline.v1',
				label: 'Offline fixture',
				family: 'Test',
				provider: 'scripted',
				model: 'fixture',
				effort: 'high',
				timeoutMs: 900000,
			},
			{
				id: 'offline.v2',
				label: 'Offline fixture 2',
				family: 'Test',
				provider: 'scripted',
				model: 'fixture-2',
				effort: 'high',
			},
		],
	};
	await writeFile(join(directory, 'conventions.md'), conventions);
	await writeJson(join(directory, 'seeds.json'), seeds);
	const manifestPath = join(directory, 'manifest.json');
	await writeJson(manifestPath, manifest);
	return {
		directory,
		manifestPath,
		manifest,
		seeds,
		inputs: await loadSuite(manifestPath, ['offline.v1']),
		out: join(directory, 'run'),
	};
}

class FixtureProvider implements ModelProvider {
	calls = 0;
	dreams = 0;
	starts: ModelRequest[] = [];
	failNext = false;
	failDreamer = false;
	complete(_config: ModelConfig, request: ModelRequest): Promise<ModelResponse> {
		this.calls++;
		if (this.failNext) {
			this.failNext = false;
			throw new Error('PRIVATE provider failure');
		}
		const properties = request.schema.properties as Record<string, unknown>;
		let value: unknown;
		if ('conventions' in properties) {
			this.dreams++;
			if (this.failDreamer) throw new Error('PRIVATE Dreamer failure');
			value = {
				changed: true,
				conventions: `Revision ${this.dreams}`,
				explanation: 'PRIVATE revision explanation',
			};
		} else {
			const input = JSON.parse(request.messages.at(-1)!.content) as {
				opportunity: string;
				observation: BenchObservation;
			};
			if (input.observation.turn === 0) this.starts.push(request);
			value =
				input.opportunity === 'turn'
					? {
							actionId: input.observation.legalActions.find(({ action }) => action.type === 'play')!
								.id,
							explanation: 'PRIVATE move explanation',
						}
					: { reflection: 'PRIVATE action reflection' };
		}
		return Promise.resolve({
			value,
			durationMs: 0,
			usage: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 10 },
		});
	}
}

async function saved(path: string): Promise<SuiteState> {
	return (await readJson(join(path, 'suite-state.json'))) as SuiteState;
}

function gate() {
	let release!: () => void;
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}
const turnOfEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('reproducible benchmark suite', () => {
	it('plans all three categories without inference and validates frozen inputs', async () => {
		const f = await fixture();
		expect(suitePlan(f.inputs)).toMatchObject({
			trials: 2,
			gamesPerSelfImprovementTrial: 2,
			gamesPerModel: 8,
			totalGames: 8,
			dreamerCalls: 4,
		});
		expect(f.inputs.models[0].config.timeoutMs).toBe(900000);
		await expect(loadSuite(f.manifestPath, [])).rejects.toThrow('explicitly');
		await expect(loadSuite(f.manifestPath, ['missing'])).rejects.toThrow('Unknown model');
		await expect(loadSuite(f.manifestPath, ['offline.v1', 'offline.v1'])).rejects.toThrow(
			'Duplicate',
		);
		await writeFile(join(f.directory, 'conventions.md'), 'tampered');
		await expect(loadSuite(f.manifestPath, ['offline.v1'])).rejects.toThrow('SHA-256');
	});

	it('freezes either declared critical-card rule and uses normal endings when disabled', async () => {
		const f = await fixture();
		expect(f.inputs.game.criticalGameOver).toBe(false);
		expect(f.inputs.rules).toContain('Critical game over is disabled');
		await writeJson(f.manifestPath, {
			...f.manifest,
			game: { ...f.manifest.game, criticalGameOver: true },
		});
		const critical = await loadSuite(f.manifestPath, ['offline.v1']);
		expect(critical.game.criticalGameOver).toBe(true);
		expect(critical.rules).toContain('Critical game over is enabled');
		expect(critical.hashes.rules).not.toBe(f.inputs.hashes.rules);
		const state = await runSuite({
			directory: f.out,
			inputs: f.inputs,
			provider: new FixtureProvider(),
		});
		expect(
			state.jobs.every((job) =>
				job.results.every(
					(result) => result.finishedReason !== HanabiFinishedReason.DiscardedFatalTile,
				),
			),
		).toBe(true);
	});

	it('rejects repeated seeds and mismatched protocol settings', async () => {
		const f = await fixture();
		f.seeds.trials[1].seeds[1] = f.seeds.trials[0].seeds[0];
		await writeJson(join(f.directory, 'seeds.json'), f.seeds);
		await expect(loadSuite(f.manifestPath, ['offline.v1'])).rejects.toThrow('unique');
		await writeJson(f.manifestPath, {
			...f.manifest,
			game: { ...f.manifest.game, criticalGameOver: 'false' },
		});
		await expect(loadSuite(f.manifestPath, ['offline.v1'])).rejects.toThrow(
			'criticalGameOver boolean',
		);
	});

	it('matches final deals, resets each lineage, adopts revisions, and exports only public aggregates', async () => {
		const f = await fixture();
		const provider = new FixtureProvider();
		const inputs = await loadSuite(f.manifestPath, ['offline.v1', 'offline.v2']);
		const state = await runSuite({ directory: f.out, inputs, provider });
		expect(state.jobs).toHaveLength(12);
		expect(state.jobs.every((job) => job.status === 'completed')).toBe(true);
		expect(provider.dreams).toBe(8);
		expect(provider.starts).toHaveLength(16);
		expect(provider.starts.every((request) => request.messages.length === 1)).toBe(true);
		for (const model of inputs.models)
			for (const trial of inputs.trials) {
				const jobs = state.jobs.filter(
					(job) => job.modelId === model.id && job.trialId === trial.id,
				);
				expect(jobs.map((job) => job.results.at(-1)!.seed)).toEqual(
					Array(3).fill(trial.seeds.at(-1)),
				);
				const climb = (await readJson(
					join(f.out, 'jobs', model.id, 'self-improvement', trial.id, 'state.json'),
				)) as ClimbState;
				expect(climb.iterations.map((iteration) => iteration.seed)).toEqual(trial.seeds);
				expect(climb.versions[0].text).toBe('');
				expect(climb.iterations[1].result!.conventionsHash).toBe(climb.versions[1].hash);
				expect(climb.iterations[1].result!.conventionsHash).not.toBe(climb.versions[2].hash);
			}
		const report = publicSuiteReport(state);
		expect(report.allGames).toMatchObject({ expected: 16, completed: 16, missing: 0 });
		expect(report.tokenUsage.combined).toMatchObject({
			coverage: 'complete',
			calls: provider.calls,
			totalTokens: provider.calls * 110,
		});
		const self = report.models[0].categories[2];
		expect(self.finalGame.completed).toBe(2);
		expect(self.allGames.completed).toBe(4);
		expect(self.learningCurve.map((row) => row.completed)).toEqual([2, 2]);
		const exported = await readFile(join(f.out, 'public-results.json'), 'utf8');
		expect(exported).not.toContain('PRIVATE');
		expect(exported).not.toContain('SECRET-DEAL');
		expect(exported).not.toContain(f.directory);
		expect(exported).not.toContain('Revision 1');
		const calls = provider.calls;
		expect(await runSuite({ directory: f.out, resume: true, provider })).toEqual(state);
		expect(provider.calls).toBe(calls);
		await expect(runSuite({ directory: f.out, inputs, provider })).rejects.toMatchObject({
			code: 'EEXIST',
		});
	});

	it('retains failures, stops spending, and resumes only unstarted trials', async () => {
		const f = await fixture();
		const provider = new FixtureProvider();
		provider.failNext = true;
		const first = await runSuite({ directory: f.out, inputs: f.inputs, provider });
		expect(first.jobs[0].status).toBe('failed');
		expect(first.jobs.slice(1).every((job) => job.status === 'pending')).toBe(true);
		expect(provider.calls).toBe(1);
		const resultPath = join(
			f.out,
			'jobs/offline.v1/rules-only/trial-01/iterations/0000/game/result.json',
		);
		const failedResult = await readFile(resultPath, 'utf8');
		const state = await runSuite({ directory: f.out, resume: true, provider });
		expect(await readFile(resultPath, 'utf8')).toBe(failedResult);
		const report = publicSuiteReport(state);
		expect(report.status).toBe('completed-with-failures');
		expect(report.allGames).toMatchObject({ expected: 8, completed: 7, failed: 1, missing: 0 });
		expect(report.tokenUsage.combined.coverage).toBe('partial');
	});

	it('reports a failed Dreamer and missing later games without treating them as successful evaluations', async () => {
		const f = await fixture();
		const provider = new FixtureProvider();
		provider.failDreamer = true;
		const state = await runSuite({ directory: f.out, inputs: f.inputs, provider });
		const report = publicSuiteReport(state);
		const category = report.models[0].categories[2];
		expect(category.failedTrials).toBe(1);
		expect(category.pendingTrials).toBe(1);
		expect(category.finalGame).toMatchObject({
			expected: 2,
			completed: 0,
			missing: 2,
			averageScore: null,
		});
		expect(category.learningCurve[0].completed).toBe(1);
		expect(report.tokenUsage.dreamer).toMatchObject({
			calls: 1,
			coverage: 'unavailable',
			totalTokens: null,
		});
	});

	it('continues a quota-interrupted baseline at the exact unpaid request across repeated resets', async () => {
		const f = await fixture();
		const fixtureProvider = new FixtureProvider();
		let calls = 0;
		const requests: ModelRequest[] = [];
		const provider: ModelProvider = {
			async complete(config, request) {
				calls++;
				requests.push(structuredClone(request));
				if (calls === 1) return { value: {}, durationMs: 0 };
				if (calls === 3 || calls === 5)
					throw new Error(
						"Local Claude stopped: You've hit your 5-hour limit · resets 10:50am (America/Los_Angeles)",
					);
				return fixtureProvider.complete(config, request);
			},
		};
		const initial = await runSuite({ directory: f.out, inputs: f.inputs, provider });
		expect(initial.jobs[0].results[0]).toMatchObject({ turns: 1, calls: 3, status: 'failed' });
		const archive = join(f.out, 'jobs', initial.jobs[0].id, 'iterations/0000/game/result.json');
		const original = await readFile(archive, 'utf8');
		const resume = () =>
			runSuite({ directory: f.out, resume: true, recoverInterrupted: true, provider });
		const second = await resume();
		expect(requests[3]).toEqual(requests[2]);
		expect(second.jobs[0].results[0]).toMatchObject({
			status: 'failed',
			replayedCalls: 2,
			calls: 2,
		});
		const done = await resume();
		expect(requests[5]).toEqual(requests[4]);
		expect(done.jobs[0].results[0]).toMatchObject({ status: 'completed', replayedCalls: 3 });
		expect(await readFile(archive, 'utf8')).toBe(original);
		const report = publicSuiteReport(done);
		expect(report.allGames.completed).toBe(8);
		expect(report.tokenUsage.combined.calls).toBe(calls);
		expect(report.tokenUsage.combined.totalTokens).toBe(fixtureProvider.calls * 110);
	});

	it('recovers completed artifacts after a checkpoint interruption without another model call', async () => {
		const f = await fixture();
		const provider = new FixtureProvider();
		const state = await runSuite({ directory: f.out, inputs: f.inputs, provider });
		for (const index of [0, 4]) {
			state.jobs[index].status = 'running';
			state.jobs[index].results = [];
			state.jobs[index].usage = [];
		}
		await writeJson(join(f.out, 'suite-state.json'), state);
		const calls = provider.calls;
		const resumed = await runSuite({ directory: f.out, resume: true, provider });
		expect(resumed.jobs.every((job) => job.status === 'completed')).toBe(true);
		expect(provider.calls).toBe(calls);
		expect(publicSuiteReport(resumed).allGames.completed).toBe(8);
	});

	it('resumes a clean iteration boundary using exactly the remaining frozen seeds', async () => {
		const f = await fixture();
		const provider = new FixtureProvider();
		const state = await runSuite({ directory: f.out, inputs: f.inputs, provider });
		const job = state.jobs[4];
		job.status = 'running';
		job.results = [];
		job.usage = [];
		const path = join(f.out, 'jobs', job.id);
		const climb = (await readJson(join(path, 'state.json'))) as ClimbState;
		climb.iterations = climb.iterations.slice(0, 1);
		climb.versions = climb.versions.slice(0, 2);
		climb.currentVersion = 1;
		await writeJson(join(path, 'state.json'), climb);
		await rm(join(path, 'iterations/0001'), { recursive: true });
		await rm(join(path, 'versions/0002.md'));
		await writeJson(join(f.out, 'suite-state.json'), state);
		const dreams = provider.dreams;
		const resumed = await runSuite({ directory: f.out, resume: true, provider });
		expect(provider.dreams).toBe(dreams + 1);
		expect(resumed.jobs[4].results.map((result) => result.seed)).toEqual(f.inputs.trials[0].seeds);
		await expect(runClimb({ directory: path, resume: true, games: 1, provider })).rejects.toThrow(
			'exceed',
		);
	});

	it('recovers an interrupted final game without shifting the learning curve or repeating its Dreamer', async () => {
		const f = await fixture();
		const provider = new FixtureProvider();
		const state = await runSuite({ directory: f.out, inputs: f.inputs, provider });
		const job = state.jobs[4];
		job.status = 'running';
		job.results = [];
		job.usage = [];
		const path = join(f.out, 'jobs', job.id);
		const climb = (await readJson(join(path, 'state.json'))) as ClimbState;
		climb.iterations[1].status = 'reviewing';
		delete climb.iterations[1].result;
		delete climb.iterations[1].outputVersion;
		climb.versions = climb.versions.slice(0, 2);
		climb.currentVersion = 1;
		await writeJson(join(path, 'state.json'), climb);
		await writeJson(join(f.out, 'suite-state.json'), state);
		const calls = provider.calls;
		const resumed = await runSuite({ directory: f.out, resume: true, provider });
		expect(provider.calls).toBe(calls);
		expect(resumed.jobs[4].status).toBe('failed');
		expect(resumed.jobs[4].results.map((result) => result.seed)).toEqual(f.inputs.trials[0].seeds);
		expect(resumed.jobs[4].usage).toHaveLength(2);
		expect(publicSuiteReport(resumed).models[0].categories[2].finalGame.completed).toBe(2);
	});

	it('retains partial usage when interrupted baseline call files exist without a game result', async () => {
		const f = await fixture();
		const provider = new FixtureProvider();
		const state = await runSuite({ directory: f.out, inputs: f.inputs, provider });
		const job = state.jobs[0];
		const originalCalls = job.results[0].calls;
		job.status = 'running';
		job.results = [];
		job.usage = [];
		await rm(join(f.out, 'jobs', job.id, 'iterations/0000/game/result.json'));
		await writeJson(join(f.out, 'suite-state.json'), state);
		const calls = provider.calls;
		const resumed = await runSuite({ directory: f.out, resume: true, provider });
		expect(provider.calls).toBe(calls);
		expect(resumed.jobs[0].status).toBe('failed');
		expect(resumed.jobs[0].results).toEqual([]);
		expect(resumed.jobs[0].usage[0].players.calls).toBe(originalCalls);
		expect(publicSuiteReport(resumed).allGames.missing).toBe(1);
	});

	it('retries infrastructure failures on identical deals while retaining every attempt and its usage', async () => {
		const f = await fixture();
		const provider = new FixtureProvider();
		provider.failNext = true;
		const first = await runSuite({ directory: f.out, inputs: f.inputs, provider });
		const original = join(f.out, 'jobs', first.jobs[0].id, 'iterations/0000/game/result.json');
		const originalText = await readFile(original, 'utf8');
		provider.failNext = true;
		const second = await runSuite({ directory: f.out, resume: true, retryFailed: true, provider });
		expect(second.jobs[0].attempts).toHaveLength(1);
		expect(second.jobs[0].status).toBe('failed');
		const secondPath = join(
			f.out,
			'attempts',
			first.jobs[0].id,
			'0001/iterations/0000/game/result.json',
		);
		const secondText = await readFile(secondPath, 'utf8');
		const third = await runSuite({ directory: f.out, resume: true, retryFailed: true, provider });
		expect(third.jobs.every((job) => job.status === 'completed')).toBe(true);
		expect(third.jobs[0].attempts?.map((attempt) => attempt.index)).toEqual([0, 1]);
		expect(third.jobs[0].attempts?.map((attempt) => attempt.results[0].seed)).toEqual([
			f.inputs.trials[0].seeds[1],
			f.inputs.trials[0].seeds[1],
		]);
		expect(third.jobs[0].results[0].seed).toBe(f.inputs.trials[0].seeds[1]);
		expect(third.jobs[0].attempts?.[0].artifactDirectory).toBe(join('jobs', first.jobs[0].id));
		expect(third.jobs[0].attempts?.[1].artifactDirectory).toBe(
			join('attempts', first.jobs[0].id, '0001'),
		);
		expect(await readFile(original, 'utf8')).toBe(originalText);
		expect(await readFile(secondPath, 'utf8')).toBe(secondText);
		const report = publicSuiteReport(third);
		expect(report.allGames).toMatchObject({ expected: 8, completed: 8, failed: 0, missing: 0 });
		expect(report.tokenUsage.combined).toMatchObject({
			calls: provider.calls,
			totalTokens: (provider.calls - 2) * 110,
			coverage: 'partial',
		});
		const calls = provider.calls;
		const done = await runSuite({ directory: f.out, resume: true, retryFailed: true, provider });
		expect(done).toEqual(third);
		expect(provider.calls).toBe(calls);
		expect(done.jobs.some((job) => job.results.some((result) => !result.perfect))).toBe(true);
	});

	it('restarts an entire failed self-improvement trial with empty conventions and a fresh version lineage', async () => {
		const f = await fixture();
		const provider = new FixtureProvider();
		provider.failDreamer = true;
		const first = await runSuite({ directory: f.out, inputs: f.inputs, provider });
		const job = first.jobs[4];
		const originalPath = join(f.out, 'jobs', job.id, 'state.json');
		const originalState = await readFile(originalPath, 'utf8');
		expect(job.status).toBe('failed');
		expect(job.results).toHaveLength(1);
		await writeFile(join(f.out, '.pause-requested'), 'pause');
		const reset = await runSuite({ directory: f.out, resume: true, retryFailed: true, provider });
		expect(reset.jobs[4]).toMatchObject({
			status: 'pending',
			results: [],
			usage: [],
			conventionHashes: [],
		});
		expect(reset.jobs[4].attempts?.[0].results).toHaveLength(1);
		expect(publicSuiteReport(reset).models[0].categories[2].allGames.completed).toBe(0);
		provider.failDreamer = false;
		const resumed = await runSuite({ directory: f.out, resume: true, provider });
		const retry = (await readJson(
			join(f.out, 'attempts', job.id, '0001/state.json'),
		)) as ClimbState;
		expect(retry.config.conventions).toBe('');
		expect(retry.versions[0].text).toBe('');
		expect(retry.currentVersion).toBe(2);
		expect(retry.iterations.map((iteration) => iteration.seed)).toEqual(f.inputs.trials[0].seeds);
		expect(await readFile(originalPath, 'utf8')).toBe(originalState);
		expect(publicSuiteReport(resumed).allGames.completed).toBe(8);
		expect(publicSuiteReport(resumed).tokenUsage.combined.calls).toBe(provider.calls);
		expect(publicSuiteReport(resumed).tokenUsage.dreamer.calls).toBe(5);
	});

	it('pauses only after the current job finishes and resumes remaining trials without replaying it', async () => {
		const f = await fixture();
		const provider = new FixtureProvider();
		let requested = false;
		const pausingProvider: ModelProvider = {
			complete: async (config, request) => {
				if (!requested) {
					requested = true;
					await writeFile(join(f.out, '.pause-requested'), 'pause after this job');
				}
				return provider.complete(config, request);
			},
		};
		const paused = await runSuite({
			directory: f.out,
			inputs: f.inputs,
			provider: pausingProvider,
		});
		expect(paused.jobs[0].status).toBe('completed');
		expect(paused.jobs.slice(1).every((job) => job.status === 'pending')).toBe(true);
		const completedResult = structuredClone(paused.jobs[0].results);
		await expect(readFile(join(f.out, '.pause-requested'))).rejects.toMatchObject({
			code: 'ENOENT',
		});
		const resumed = await runSuite({ directory: f.out, resume: true, provider });
		expect(resumed.jobs[0].results).toEqual(completedResult);
		expect(resumed.jobs.every((job) => job.status === 'completed')).toBe(true);
	});

	it('bounds parallel jobs, claims each once, isolates lineages, and serializes consistent snapshots', async () => {
		const f = await fixture();
		const originalInputs = structuredClone(f.inputs);
		const fixtureProvider = new FixtureProvider();
		const firstWave = gate();
		let callsStarted = 0;
		let active = 0;
		let peak = 0;
		const provider: ModelProvider = {
			complete: async (config, request) => {
				active++;
				peak = Math.max(peak, active);
				try {
					const call = ++callsStarted;
					if (call === 3) firstWave.release();
					if (call <= 3) await firstWave.promise;
					await turnOfEventLoop();
					return await fixtureProvider.complete(config, request);
				} finally {
					active--;
				}
			},
		};
		const write = storage.writeJson;
		let writing = 0;
		let peakWriters = 0;
		const completedCounts: number[] = [];
		vi.spyOn(storage, 'writeJson').mockImplementation(async (path, value) => {
			if (path !== join(f.out, 'suite-state.json')) return write(path, value);
			writing++;
			peakWriters = Math.max(peakWriters, writing);
			try {
				await turnOfEventLoop();
				completedCounts.push(
					(value as SuiteState).jobs.filter((job) => job.status === 'completed').length,
				);
				await write(path, value);
			} finally {
				writing--;
			}
		});
		const claims: string[] = [];
		const state = await runSuite({
			directory: f.out,
			inputs: f.inputs,
			concurrency: 3,
			provider,
			onProgress: (message) => {
				if (message.startsWith('Suite offline.')) claims.push(message);
			},
		});
		expect(peak).toBe(3);
		expect(active).toBe(0);
		expect(peakWriters).toBe(1);
		expect(completedCounts).toEqual([...completedCounts].sort((a, b) => a - b));
		expect(claims).toHaveLength(state.jobs.length);
		expect(new Set(claims).size).toBe(state.jobs.length);
		expect(state.jobs.every((job) => job.status === 'completed')).toBe(true);
		expect(fixtureProvider.starts).toHaveLength(8);
		expect(fixtureProvider.starts.every((request) => request.messages.length === 1)).toBe(true);
		for (const job of state.jobs) {
			const trial = f.inputs.trials.find((trial) => trial.id === job.trialId)!;
			expect(job.results.map((result) => result.seed)).toEqual(
				job.category === 'self-improvement' ? trial.seeds : [trial.seeds.at(-1)],
			);
			if (job.category === 'self-improvement') {
				const climb = (await readJson(join(f.out, 'jobs', job.id, 'state.json'))) as ClimbState;
				expect(climb.versions[0].text).toBe('');
				expect(climb.iterations.map((iteration) => iteration.conventionVersion)).toEqual([0, 1]);
			}
		}
		expect(f.inputs).toEqual(originalInputs);
		expect(await saved(f.out)).toEqual(state);
		expect(await readJson(join(f.out, 'public-results.json'))).toEqual(publicSuiteReport(state));
	});

	it('stops all new claims on pause and drains already running jobs', async () => {
		const f = await fixture();
		const fixtureProvider = new FixtureProvider();
		const gates = [gate(), gate()];
		const started = [gate(), gate()];
		const paused = gate();
		let calls = 0;
		const provider: ModelProvider = {
			complete: async (config, request) => {
				const index = calls++;
				if (index < 2) {
					started[index].release();
					await gates[index].promise;
				}
				return fixtureProvider.complete(config, request);
			},
		};
		let settled = false;
		const running = runSuite({
			directory: f.out,
			inputs: f.inputs,
			concurrency: 2,
			provider,
			onProgress: (message) => {
				if (message.includes('Suite pause requested')) paused.release();
			},
		}).finally(() => {
			settled = true;
		});
		await Promise.all(started.map((entry) => entry.promise));
		await writeFile(join(f.out, '.pause-requested'), 'pause');
		gates[0].release();
		await paused.promise;
		expect(settled).toBe(false);
		await expect(readFile(join(f.out, '.suite-running'))).resolves.toBeDefined();
		gates[1].release();
		const state = await running;
		expect(state.jobs.slice(0, 2).every((job) => job.status === 'completed')).toBe(true);
		expect(state.jobs.slice(2).every((job) => job.status === 'pending')).toBe(true);
		expect(fixtureProvider.starts).toHaveLength(2);
		await expect(readFile(join(f.out, '.pause-requested'))).rejects.toMatchObject({
			code: 'ENOENT',
		});
	});

	it('stops new claims on the first failure without aborting successful peers', async () => {
		const f = await fixture();
		const fixtureProvider = new FixtureProvider();
		const gates = [gate(), gate()];
		const started = [gate(), gate()];
		const failed = gate();
		let calls = 0;
		const provider: ModelProvider = {
			complete: async (config, request) => {
				const index = calls++;
				if (index < 2) {
					started[index].release();
					await gates[index].promise;
				}
				if (index === 0) throw new Error('injected provider failure');
				expect(request.signal?.aborted ?? false).toBe(false);
				return fixtureProvider.complete(config, request);
			},
		};
		let settled = false;
		const running = runSuite({
			directory: f.out,
			inputs: f.inputs,
			concurrency: 2,
			provider,
			onProgress: (message) => {
				if (message.startsWith('Suite trial failed')) failed.release();
			},
		}).finally(() => {
			settled = true;
		});
		await Promise.all(started.map((entry) => entry.promise));
		gates[0].release();
		await failed.promise;
		expect(settled).toBe(false);
		await expect(readFile(join(f.out, '.suite-running'))).resolves.toBeDefined();
		gates[1].release();
		const state = await running;
		expect(
			state.jobs
				.slice(0, 2)
				.map((job) => job.status)
				.sort(),
		).toEqual(['completed', 'failed']);
		expect(state.jobs.slice(2).every((job) => job.status === 'pending')).toBe(true);
	});

	it('holds the suite lock until all aborted children have settled', async () => {
		const f = await fixture();
		const controller = new AbortController();
		const gates = [gate(), gate()];
		const started = [gate(), gate()];
		const failed = gate();
		let calls = 0;
		const provider: ModelProvider = {
			complete: async (_config, request) => {
				const index = calls++;
				started[index].release();
				await gates[index].promise;
				expect(request.signal).toBe(controller.signal);
				request.signal!.throwIfAborted();
				throw new Error('Expected cancellation.');
			},
		};
		let settled = false;
		const outcome = runSuite({
			directory: f.out,
			inputs: f.inputs,
			concurrency: 2,
			provider,
			signal: controller.signal,
			onProgress: (message) => {
				if (message.startsWith('Suite trial failed')) failed.release();
			},
		})
			.then(
				() => ({ error: undefined }),
				(error: unknown) => ({ error }),
			)
			.finally(() => {
				settled = true;
			});
		await Promise.all(started.map((entry) => entry.promise));
		controller.abort(new Error('cancel suite'));
		gates[0].release();
		await failed.promise;
		expect(settled).toBe(false);
		await expect(runSuite({ directory: f.out, resume: true, provider })).rejects.toThrow('locked');
		gates[1].release();
		expect((await outcome).error).toMatchObject({ message: 'cancel suite' });
		expect(calls).toBe(2);
		await expect(readFile(join(f.out, '.suite-running'))).rejects.toMatchObject({ code: 'ENOENT' });
		const state = await saved(f.out);
		expect(state.jobs.slice(0, 2).every((job) => job.status === 'failed')).toBe(true);
		expect(state.jobs.slice(2).every((job) => job.status === 'pending')).toBe(true);
	});

	it('drains peers after a checkpoint exception and reports it only after releasing their artifacts', async () => {
		const f = await fixture();
		const fixtureProvider = new FixtureProvider();
		const gates = [gate(), gate()];
		const started = [gate(), gate()];
		const rejectedCheckpoint = gate();
		let calls = 0;
		let inject = true;
		const write = storage.writeJson;
		vi.spyOn(storage, 'writeJson').mockImplementation(async (path, value) => {
			if (
				path === join(f.out, 'suite-state.json') &&
				inject &&
				(value as SuiteState).jobs.some((job) => job.status === 'completed')
			) {
				inject = false;
				rejectedCheckpoint.release();
				throw new Error('injected checkpoint failure');
			}
			return write(path, value);
		});
		const provider: ModelProvider = {
			complete: async (config, request) => {
				const index = calls++;
				if (index < 2) {
					started[index].release();
					await gates[index].promise;
				}
				return fixtureProvider.complete(config, request);
			},
		};
		let settled = false;
		const outcome = runSuite({ directory: f.out, inputs: f.inputs, concurrency: 2, provider })
			.then(
				() => ({ error: undefined }),
				(error: unknown) => ({ error }),
			)
			.finally(() => {
				settled = true;
			});
		await Promise.all(started.map((entry) => entry.promise));
		gates[0].release();
		await rejectedCheckpoint.promise;
		await turnOfEventLoop();
		expect(settled).toBe(false);
		await expect(readFile(join(f.out, '.suite-running'))).resolves.toBeDefined();
		gates[1].release();
		expect((await outcome).error).toMatchObject({ message: 'injected checkpoint failure' });
		const state = await saved(f.out);
		expect(state.jobs.slice(0, 2).every((job) => job.status === 'completed')).toBe(true);
		expect(state.jobs.slice(2).every((job) => job.status === 'pending')).toBe(true);
		await expect(readFile(join(f.out, '.suite-running'))).rejects.toMatchObject({ code: 'ENOENT' });
	});

	it('validates worker counts before artifacts and bounds allocation by the available jobs', async () => {
		const f = await fixture();
		for (const concurrency of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
			await expect(runSuite({ directory: f.out, inputs: f.inputs, concurrency })).rejects.toThrow(
				'concurrency must be a positive integer',
			);
		}
		await expect(readFile(join(f.out, 'suite-state.json'))).rejects.toMatchObject({
			code: 'ENOENT',
		});
		const state = await runSuite({
			directory: f.out,
			inputs: f.inputs,
			concurrency: Number.MAX_SAFE_INTEGER,
			provider: new FixtureProvider(),
		});
		expect(state.jobs.every((job) => job.status === 'completed')).toBe(true);
	});

	it.each([
		"Local Claude stopped: You've hit your weekly limit · resets Dec 13 at 9pm (America/Los_Angeles)",
		"Local Claude stopped: API Error: Haiku 5.5 can't help with this. Start a new session to continue.",
		'Local Codex request timed out.',
		'Local Codex exited with code 1. WARN codex_models_manager::model_info: Unknown model metadata.',
	])('recovers an interrupted game without replay or duplicated usage: %s', async (failure) => {
		const f = await fixture();
		class InterruptedProvider extends FixtureProvider {
			interrupt = true;
			override complete(config: ModelConfig, request: ModelRequest): Promise<ModelResponse> {
				if (
					this.interrupt &&
					this.dreams === 1 &&
					!('conventions' in (request.schema.properties as object))
				) {
					this.interrupt = false;
					this.calls++;
					throw new Error(failure);
				}
				return super.complete(config, request);
			}
		}
		const provider = new InterruptedProvider();
		const failed = await runSuite({ directory: f.out, inputs: f.inputs, provider });
		const job = failed.jobs.find((job) => job.status === 'failed')!;
		const source = join(f.out, 'jobs', job.id);
		const original = await readFile(join(source, 'state.json'), 'utf8');
		const prefix = await readFile(join(source, 'iterations/0000/game/result.json'), 'utf8');
		const callsBefore = provider.calls;
		provider.interrupt = true;
		const failedAgain = await runSuite({
			directory: f.out,
			resume: true,
			recoverInterrupted: true,
			provider,
		});
		expect(provider.calls - callsBefore).toBe(1);
		expect(failedAgain.jobs.find((entry) => entry.id === job.id)?.recovery).toEqual({
			sourceAttempt: 0,
			completedIterations: 1,
		});
		const startsBefore = provider.starts.length;
		const done = await runSuite({
			directory: f.out,
			resume: true,
			recoverInterrupted: true,
			provider,
		});
		expect(done.jobs.every((entry) => entry.status === 'completed')).toBe(true);
		expect(provider.starts.length - startsBefore).toBe(3);
		expect(provider.dreams).toBe(4);
		const recovered = done.jobs.find((entry) => entry.id === job.id)!;
		expect(recovered.results.map((result) => result.seed)).toEqual(f.inputs.trials[0].seeds);
		expect(recovered.results[0]).toEqual(job.results[0]);
		expect(await readFile(join(source, 'state.json'), 'utf8')).toBe(original);
		const target = join(f.out, 'attempts', job.id, '0002');
		expect(await readFile(join(target, 'iterations/0000/game/result.json'), 'utf8')).toBe(prefix);
		expect(await readFile(join(target, 'iterations/0001/game/conventions.md'), 'utf8')).toBe(
			'Revision 1',
		);
		expect(publicSuiteReport(done).tokenUsage.combined).toMatchObject({
			calls: provider.calls,
			totalTokens: (provider.calls - 2) * 110,
		});
	});

	it('reuses a fully prepared recovery after a crash before the suite checkpoint', async () => {
		const f = await fixture();
		class InterruptedProvider extends FixtureProvider {
			override complete(config: ModelConfig, request: ModelRequest): Promise<ModelResponse> {
				if (this.dreams === 1) throw new Error('Local Codex usage limit.');
				return super.complete(config, request);
			}
		}
		const failed = await runSuite({
			directory: f.out,
			inputs: f.inputs,
			provider: new InterruptedProvider(),
		});
		const job = failed.jobs.find((job) => job.status === 'failed')!;
		const source = join(f.out, 'jobs', job.id);
		const climb = (await readJson(join(source, 'state.json'))) as ClimbState;
		const plan = await planTrialRecovery({
			root: f.out,
			source,
			target: join(f.out, 'attempts', job.id, '0001'),
			config: climb.config,
			seeds: f.inputs.trials[0].seeds,
			results: job.results,
			conventionHashes: job.conventionHashes,
		});
		await materializeTrialRecovery(plan);
		const transcript = 'iterations/0000/game/transcript.json';
		await rm(join(plan.target, transcript));
		await expect(materializeTrialRecovery(plan)).rejects.toThrow('preserved prefix');
		await cp(join(plan.source, transcript), join(plan.target, transcript));
		const provider = new FixtureProvider();
		const done = await runSuite({
			directory: f.out,
			resume: true,
			recoverInterrupted: true,
			provider,
		});
		expect(done.jobs.every((entry) => entry.status === 'completed')).toBe(true);
		expect(provider.starts).toHaveLength(3);
		expect(done.jobs.find((entry) => entry.id === job.id)?.attempts).toHaveLength(1);
	});

	it.each(['dangling key', 'null placeholder'])(
		'recovers a saved Claude review with a %s without replaying the game',
		async (format) => {
			const f = await fixture();
			f.inputs.models[0].config.provider = 'claude';
			const provider = new FixtureProvider();
			provider.failDreamer = true;
			const failed = await runSuite({ directory: f.out, inputs: f.inputs, provider });
			const job = failed.jobs.find((j) => j.status === 'failed')!;
			const source = join(f.out, 'jobs', job.id);
			const climb = (await readJson(join(source, 'state.json'))) as ClimbState;
			const dir = join(source, 'iterations/0000');
			const revision = {
				changed: true,
				conventions: 'Saved text',
				explanation: 'Saved explanation',
			};
			const value =
				format === 'dangling key'
					? JSON.stringify(revision).slice(0, -1) + ',"}'
					: { ...revision, placeholder: null };
			const error =
				format === 'dangling key'
					? 'Model response must be a JSON object.'
					: 'Dreamer must return changed, conventions, and explanation.';
			climb.iterations[0].error = error;
			await writeJson(join(source, 'state.json'), climb);
			await writeJson(join(dir, 'error.json'), { error });
			await writeJson(join(dir, 'dreamer-response.json'), { value, durationMs: 0 });
			const resumed = new FixtureProvider();
			const done = await runSuite({
				directory: f.out,
				resume: true,
				recoverInterrupted: true,
				provider: resumed,
			});
			expect(done.jobs.every((j) => j.status === 'completed')).toBe(true);
			expect(resumed.starts).toHaveLength(3);
			expect(resumed.dreams).toBe(3);
			expect(await readJson(join(source, 'state.json'))).toEqual(climb);
			const target = join(f.out, 'attempts', job.id, '0001');
			expect(await readJson(join(target, 'iterations/0000/revision.json'))).toEqual(revision);
			expect(await readFile(join(target, 'iterations/0001/game/conventions.md'), 'utf8')).toBe(
				'Saved text',
			);
			expect(publicSuiteReport(done).tokenUsage.dreamer.calls).toBe(4);
		},
	);

	it('rejects recovery of Dreamer failures and leaves suite metadata unchanged', async () => {
		const f = await fixture();
		const provider = new FixtureProvider();
		provider.failDreamer = true;
		await runSuite({ directory: f.out, inputs: f.inputs, provider });
		const before = await readFile(join(f.out, 'suite-state.json'), 'utf8');
		await expect(
			runSuite({ directory: f.out, resume: true, recoverInterrupted: true, provider }),
		).rejects.toThrow('unfinished game');
		expect(await readFile(join(f.out, 'suite-state.json'), 'utf8')).toBe(before);
	});

	it('rejects recovery targets escaping the suite and existing incomplete target directories', async () => {
		const f = await fixture();
		class InterruptedProvider extends FixtureProvider {
			override complete(config: ModelConfig, request: ModelRequest): Promise<ModelResponse> {
				if (this.dreams === 1) throw new Error('Local Codex usage limit.');
				return super.complete(config, request);
			}
		}
		const failed = await runSuite({
			directory: f.out,
			inputs: f.inputs,
			provider: new InterruptedProvider(),
		});
		const job = failed.jobs.find((job) => job.status === 'failed')!;
		const before = await readFile(join(f.out, 'suite-state.json'), 'utf8');
		const outside = join(f.directory, 'outside');
		await mkdir(outside);
		await symlink(outside, join(f.out, 'attempts'));
		await expect(
			runSuite({ directory: f.out, resume: true, recoverInterrupted: true }),
		).rejects.toThrow('inside the suite');
		await rm(join(f.out, 'attempts'));
		await mkdir(join(f.out, 'attempts', job.id, '0001'), { recursive: true });
		await expect(
			runSuite({ directory: f.out, resume: true, recoverInterrupted: true }),
		).rejects.toThrow('Existing recovery directory');
		expect(await readFile(join(f.out, 'suite-state.json'), 'utf8')).toBe(before);
	});

	it('requires explicit resume when retrying failures', async () => {
		const f = await fixture();
		await expect(
			runSuite({ directory: f.out, inputs: f.inputs, retryFailed: true }),
		).rejects.toThrow('requires --resume');
		await expect(readFile(join(f.out, 'suite-state.json'))).rejects.toMatchObject({
			code: 'ENOENT',
		});
	});

	it('rejects modified frozen inputs and concurrent ownership before model calls', async () => {
		const f = await fixture();
		const provider = new FixtureProvider();
		await runSuite({ directory: f.out, inputs: f.inputs, provider });
		const calls = provider.calls;
		await writeFile(join(f.out, '.suite-running'), 'other process');
		await expect(runSuite({ directory: f.out, resume: true, provider })).rejects.toThrow('locked');
		await rm(join(f.out, '.suite-running'));
		const state = await saved(f.out);
		state.inputs.conventions = 'modified';
		await writeJson(join(f.out, 'suite-state.json'), state);
		await expect(runSuite({ directory: f.out, resume: true, provider })).rejects.toThrow(
			'modified frozen',
		);
		expect(provider.calls).toBe(calls);
	});
});
