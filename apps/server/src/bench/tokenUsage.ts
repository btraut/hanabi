import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ClimbIteration } from './experiments.js';
import type { GameResult, Usage } from './run.js';
import { numberedPath, readJson } from './storage.js';

const fields = ['inputTokens', 'outputTokens', 'cachedInputTokens'] as const;

/** Partial counters sum only reported values. Cached input is included in inputTokens. */
export interface TokenUsage {
	calls: number;
	usageReportedCalls: number;
	coverage: 'complete' | 'partial' | 'unavailable';
	inputTokens: number | null;
	outputTokens: number | null;
	cachedInputTokens: number | null;
	totalTokens: number | null;
}

export interface UsageByRole {
	players: TokenUsage;
	dreamer: TokenUsage;
	combined: TokenUsage;
}

export interface IterationUsage extends UsageByRole {
	index: number;
}

export interface ClimbUsageReport {
	iterations: IterationUsage[];
	totals: UsageByRole;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function counter(value: unknown): number | null {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function measure(
	calls: number,
	reported: number,
	usage: Partial<Usage>,
	counts: Partial<Usage>,
): TokenUsage {
	const known = (field: keyof Usage) =>
		calls === 0 ? 0 : (counts[field] ?? 0) > 0 ? counter(usage[field]) : null;
	const inputTokens = known('inputTokens');
	const outputTokens = known('outputTokens');
	return {
		calls,
		usageReportedCalls: reported,
		coverage: fields.every((f) => (counts[f] ?? 0) === calls)
			? 'complete'
			: fields.some((f) => (counts[f] ?? 0) > 0)
				? 'partial'
				: 'unavailable',
		inputTokens,
		outputTokens,
		cachedInputTokens: known('cachedInputTokens'),
		totalTokens:
			inputTokens === null && outputTokens === null
				? null
				: (inputTokens ?? 0) + (outputTokens ?? 0),
	};
}

function responseUsage(response: unknown): TokenUsage {
	const usage = isObject(response) && isObject(response.usage) ? response.usage : {};
	const counts = Object.fromEntries(fields.map((f) => [f, counter(usage[f]) === null ? 0 : 1]));
	return measure(1, fields.some((f) => counts[f] > 0) ? 1 : 0, usage, counts);
}

function sumUsage(items: readonly TokenUsage[]): TokenUsage {
	const calls = items.reduce((sum, x) => sum + x.calls, 0);
	const sumField = (field: keyof Usage | 'totalTokens') => {
		const values = items
			.filter((x) => x.calls > 0)
			.map((x) => x[field])
			.filter((v): v is number => v !== null);
		return calls && !values.length ? null : values.reduce((sum, v) => sum + v, 0);
	};
	const complete = items.every((x) => x.coverage === 'complete');
	return {
		calls,
		usageReportedCalls: items.reduce((sum, x) => sum + x.usageReportedCalls, 0),
		coverage: complete
			? 'complete'
			: items.some((x) => x.calls && x.coverage !== 'unavailable')
				? 'partial'
				: 'unavailable',
		inputTokens: sumField('inputTokens'),
		outputTokens: sumField('outputTokens'),
		cachedInputTokens: sumField('cachedInputTokens'),
		totalTokens: sumField('totalTokens'),
	};
}

function byRole(players: TokenUsage, dreamer: TokenUsage): UsageByRole {
	return { players, dreamer, combined: sumUsage([players, dreamer]) };
}

export function summarizeClimbUsage(iterations: IterationUsage[]): ClimbUsageReport {
	return {
		iterations,
		totals: byRole(
			sumUsage(iterations.map((x) => x.players)),
			sumUsage(iterations.map((x) => x.dreamer)),
		),
	};
}

async function directoryEntries(path: string) {
	try {
		return await readdir(path, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
		throw error;
	}
}

async function optionalJson(path: string) {
	try {
		return await readJson(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw error;
	}
}

async function fileExists(path: string) {
	try {
		return (await stat(path)).isFile();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
		throw error;
	}
}

async function playerUsage(path: string, result?: GameResult) {
	if (result?.usageFieldCounts) {
		return measure(result.calls, result.usageReportedCalls, result.usage, result.usageFieldCounts);
	}
	// Legacy aggregate counters defaulted missing fields to zero. The per-call files
	// distinguish an actual zero from a missing counter and survive interrupted games.
	const callDir = join(path, 'game', 'private', 'calls');
	const calls = (await directoryEntries(callDir)).filter(
		(entry) => entry.isDirectory() && /^\d+$/.test(entry.name),
	);
	const entries: TokenUsage[] = [];
	for (const { name: call } of calls) {
		if (await fileExists(join(callDir, call, 'replayed.json'))) continue;
		entries.push(responseUsage(await optionalJson(join(callDir, call, 'response.json'))));
	}
	const measured = sumUsage(entries);
	if (
		!result ||
		(result.calls === measured.calls && result.usageReportedCalls === measured.usageReportedCalls)
	)
		return measured;
	// If some legacy call artifacts are absent, retain positive totals from the
	// durable game result. It cannot establish which missing fields were zero.
	const counts = Object.fromEntries(
		fields.map((f) => [
			f,
			(measured[f] !== null && measured.calls > 0) || result.usage[f] > 0 ? 1 : 0,
		]),
	);
	const aggregate = measure(result.calls, result.usageReportedCalls, result.usage, counts);
	if (aggregate.coverage === 'complete' && result.calls) aggregate.coverage = 'partial';
	return aggregate;
}

export async function readIterationUsage(
	directory: string,
	iteration: ClimbIteration,
): Promise<IterationUsage> {
	const path = numberedPath(join(directory, 'iterations'), iteration.index);
	const players = await playerUsage(path, iteration.result);
	const response = await optionalJson(join(path, 'dreamer-response.json'));
	const requested = response !== null || (await fileExists(join(path, 'dreamer-request.json')));
	const dreamerCalls =
		requested || iteration.status === 'completed' ? [responseUsage(response)] : [];
	for (const entry of await directoryEntries(path)) {
		if (entry.isFile() && /^dreamer-rejected-\d+\.json$/.test(entry.name))
			dreamerCalls.push(responseUsage(await readJson(join(path, entry.name))));
		// Manual recovery archives contain copies of the canonical retry response.
		// Each recorded retry implies one additional attempt whose usage was lost.
		if (
			entry.isDirectory() &&
			entry.name.startsWith('dreamer-recovery-') &&
			(await fileExists(join(path, entry.name, 'attempt.json')))
		)
			dreamerCalls.push(responseUsage(null));
	}
	return { index: iteration.index, ...byRole(players, sumUsage(dreamerCalls)) };
}
