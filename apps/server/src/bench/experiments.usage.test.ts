import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseConfig } from './config.js';
import { readClimbUsage, runClimb, type IterationUsage } from './experiments.js';
import type { ModelProvider } from './provider.js';
import { ScriptedProvider } from './run.js';
import { readJson, writeJson } from './storage.js';

const parents: string[] = [];
async function fixture() {
	const parent = await mkdtemp(join(tmpdir(), 'hanabi-usage-'));
	parents.push(parent);
	return { directory: join(parent, 'climb'), config: await parseConfig({}), games: 1 };
}
afterEach(async () => {
	await Promise.all(parents.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
const scripted = new ScriptedProvider();
const metered: ModelProvider = {
	async complete(config, request) {
		const response = await scripted.complete(config, request);
		const dreamer = Object.hasOwn(request.schema.properties as object, 'conventions');
		return {
			...response,
			usage: dreamer
				? { inputTokens: 50, outputTokens: 9, cachedInputTokens: 8 }
				: { inputTokens: 4, outputTokens: 1, cachedInputTokens: 3 },
		};
	},
};
describe('climb token reporting', () => {
	it('persists game plus review usage, re-reads legacy artifacts, and totals resumed games exactly once', async () => {
		const options = await fixture();
		const notifications: IterationUsage[] = [];
		const state = await runClimb({
			...options,
			provider: metered,
			onIterationUsage: (row) => notifications.push(row),
		});
		const calls = state.iterations[0].result!.calls;
		const first = {
			players: { calls, coverage: 'complete', totalTokens: 5 * calls },
			dreamer: { calls: 1, totalTokens: 59 },
			combined: {
				calls: calls + 1,
				inputTokens: 4 * calls + 50,
				outputTokens: calls + 9,
				cachedInputTokens: 3 * calls + 8,
				totalTokens: 5 * calls + 59,
			},
		};
		expect(notifications).toHaveLength(1);
		expect(notifications[0]).toMatchObject(first);
		expect(await readJson(join(options.directory, 'report.json'))).toMatchObject({
			tokenUsage: { iterations: [first], totals: first },
		});
		// Older games only recorded numerical aggregates and kept field presence in their call artifacts.
		delete state.iterations[0].result!.usageFieldCounts;
		await writeJson(join(options.directory, 'state.json'), state);
		const old = await readClimbUsage(options.directory);
		expect(old.iterations).toEqual(notifications);
		// The accepted retry is also archived. Only the original failed attempt lacks counters.
		const root = join(options.directory, 'iterations/0000');
		await writeJson(join(root, 'dreamer-recovery-test', 'attempt.json'), { startedAt: 'example' });
		await writeFile(
			join(root, 'dreamer-recovery-test', 'response.json'),
			await readFile(join(root, 'dreamer-response.json')),
		);
		const resumed = await runClimb({
			directory: options.directory,
			games: 1,
			resume: true,
			provider: metered,
		});
		const bothCalls = resumed.iterations.reduce((sum, row) => sum + row.result!.calls, 0);
		const report = await readClimbUsage(options.directory);
		expect(report.iterations[0].dreamer).toMatchObject({
			calls: 2,
			usageReportedCalls: 1,
			coverage: 'partial',
			totalTokens: 59,
		});
		expect(report.totals.combined).toMatchObject({
			calls: bothCalls + 3,
			coverage: 'partial',
			totalTokens: bothCalls * 5 + 118,
		});
		expect(await readJson(join(options.directory, 'report.json'))).toMatchObject({
			tokenUsage: report,
		});
	});

	it.each([2, 3])(
		'meters every review after %i invalid Claude replies and never repeats the game',
		async (failures) => {
			const options = await fixture();
			options.config.dreamer.provider = 'claude';
			let reviews = 0;
			const state = await runClimb({
				...options,
				provider: {
					async complete(config, request) {
						const response = await metered.complete(config, request);
						if (config.provider === 'claude' && ++reviews <= failures)
							return { ...response, value: { changed: true, conventions: 'incomplete' } };
						return response;
					},
				},
			});
			expect(reviews).toBe(3);
			expect(state.iterations).toHaveLength(1);
			expect(state.iterations[0].status).toBe(failures === 2 ? 'completed' : 'dreamer-failed');
			const report = await readClimbUsage(options.directory);
			expect(report.totals.dreamer).toMatchObject({ calls: 3, totalTokens: 177 });
			expect(report.totals.players.calls).toBe(state.iterations[0].result!.calls);
		},
	);

	it('includes metered malformed reviews and distinguishes partial counters from genuine zero', async () => {
		const options = await fixture();
		await runClimb({
			...options,
			provider: {
				async complete(config, request) {
					const response = await scripted.complete(config, request);
					if (Object.hasOwn(request.schema.properties as object, 'conventions'))
						return { value: { bad: true }, durationMs: 0, usage: { inputTokens: 7 } };
					return { ...response, usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 } };
				},
			},
		});
		const report = await readClimbUsage(options.directory);
		expect(report.iterations[0]).toMatchObject({
			players: { coverage: 'complete', totalTokens: 0 },
			dreamer: {
				coverage: 'partial',
				inputTokens: 7,
				cachedInputTokens: null,
				outputTokens: null,
				totalTokens: 7,
			},
			combined: { coverage: 'partial', totalTokens: 7 },
		});
	});

	it('shows unavailable metering for a failed request and no Dreamer calls when the game fails', async () => {
		const options = await fixture();
		const rows: IterationUsage[] = [];
		await runClimb({
			...options,
			onIterationUsage: (row) => rows.push(row),
			provider: {
				complete() {
					return Promise.reject(new Error('provider unavailable'));
				},
			},
		});
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			players: { calls: 1, usageReportedCalls: 0, coverage: 'unavailable', totalTokens: null },
			dreamer: { calls: 0, totalTokens: 0 },
			combined: { totalTokens: null, coverage: 'unavailable' },
		});
	});
});
