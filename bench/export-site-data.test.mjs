import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { mergeSiteReports, siteData } from './export-site-data.mjs';

const privateMarker = '/private/local/run/secret-attempt';
const roster = {
	protocol: {
		id: 'hanabi-full-games-v2',
		version: 2,
		trials: 10,
		gamesPerTrial: 10,
		totalGamesPerModel: 120,
		conventionsUrl: 'conventions.md',
		seedsUrl: 'seeds.json',
		conventionsSha256: 'a'.repeat(64),
		seedFileSha256: 'b'.repeat(64),
		artifactDirectory: privateMarker,
	},
	models: [
		{
			id: 'luna-high',
			label: 'Luna',
			provider: 'codex',
			family: 'GPT',
			model: 'gpt-6-luna',
			effort: 'high',
			status: 'scheduled',
			error: privateMarker,
			attempts: [{ artifactDirectory: privateMarker }],
		},
	],
};

function metric(overrides = {}) {
	return {
		completed: 2,
		expected: 10,
		attempted: 5,
		failed: 3,
		perfect: 1,
		averageScore: 12.5,
		perfectGameRate: 0.2,
		perfectRate95PercentInterval: [0.01, 0.6],
		error: privateMarker,
		...overrides,
	};
}

function category(name = 'rules-only', overrides = {}) {
	return {
		category: name,
		finalGame: metric(),
		allGames: metric(),
		learningCurve: [{ game: 1, ...metric() }],
		tokenUsage: {
			combined: { totalTokens: 10000, coverage: 'partial', privateRequests: privateMarker },
		},
		status: 'failed',
		error: privateMarker,
		attempts: [{ error: privateMarker, score: 25 }],
		trialResults: [
			{ status: 'failed', games: [{ status: 'failed', score: 25, error: privateMarker }] },
		],
		...overrides,
	};
}

function report(categories = [category()]) {
	return {
		kind: 'hanabi-bench-results',
		protocol: roster.protocol.id,
		hashes: {
			manifest: 'd'.repeat(64),
			rules: 'c'.repeat(64),
			seeds: roster.protocol.seedFileSha256,
			conventions: roster.protocol.conventionsSha256,
		},
		trials: 10,
		gamesPerSelfImprovementTrial: 10,
		status: 'completed-with-failures',
		error: privateMarker,
		tokenUsage: {
			combined: { totalTokens: 30000, coverage: 'partial', attempts: [privateMarker] },
		},
		models: [{ id: 'luna-high', status: 'failed', artifactDirectory: privateMarker, categories }],
	};
}

function fourRuns() {
	const models = ['luna', 'terra', 'sol', 'astra'].map((name) => ({
		...roster.models[0],
		id: `${name}-high`,
		label: name,
		model: `gpt-6-${name}`,
	}));
	const reports = models.map((model, index) => {
		const completed = index === 1 ? 0 : index === 2 ? 3 : 10;
		const final = metric({
			completed,
			perfect: completed ? 2 : 0,
			expected: 10,
			averageScore: completed ? 20 + index : null,
		});
		const categories = ['rules-only', 'fixed-shared', 'self-improvement'].map((name) =>
			category(name, {
				finalGame: final,
				allGames: {
					...final,
					completed: name === 'self-improvement' ? completed * 10 : completed,
					expected: name === 'self-improvement' ? 100 : 10,
				},
				learningCurve: Array.from({ length: name === 'self-improvement' ? 10 : 1 }, (_, game) => ({
					game: game + 1,
					...final,
				})),
				tokenUsage: { combined: { totalTokens: 1000 * (index + 1), coverage: 'complete' } },
			}),
		);
		return {
			...report(categories),
			hashes: { ...report().hashes, manifest: String(index + 1).repeat(64) },
			tokenUsage: { combined: { totalTokens: 3000 * (index + 1), coverage: 'complete' } },
			models: [{ ...model, status: 'failed', categories }],
		};
	});
	return { roster: { ...roster, models }, reports };
}

test('merges four separately run models without losing completed rows, including differing roster manifest hashes', () => {
	const fixture = fourRuns();
	const data = mergeSiteReports(fixture.roster, fixture.reports);
	assert.equal(data.models.length, 4);
	assert.equal(data.results.length, 9);
	assert.deepEqual(
		[...new Set(data.results.map((row) => row.modelId))],
		['luna-high', 'sol-high', 'astra-high'],
	);
	assert.deepEqual(
		data.results.filter((row) => row.modelId === 'luna-high'),
		siteData(fixture.roster, fixture.reports[0]).results,
	);
	assert.equal(data.totalTokens, 30000);
	assert.equal(data.tokenCoverage, 'complete');
	assert.equal(data.protocol.rulesSha256, 'c'.repeat(64));
	const serialized = JSON.stringify(data);
	for (const value of [
		privateMarker,
		'failed',
		'manifest',
		'attempts',
		'trialResults',
		'artifactDirectory',
	])
		assert.ok(!serialized.includes(value), `Leaked ${value}`);
});

test('rejects incompatible rules, seeds, conventions, schedules, unknown models, and duplicate model runs', () => {
	for (const field of ['rules', 'seeds', 'conventions']) {
		const fixture = fourRuns();
		fixture.reports[1].hashes[field] = 'e'.repeat(64);
		assert.throws(() => mergeSiteReports(fixture.roster, fixture.reports), /different|must match/);
	}
	const pinned = fourRuns();
	pinned.roster.protocol = { ...pinned.roster.protocol, rulesSha256: 'f'.repeat(64) };
	assert.throws(() => mergeSiteReports(pinned.roster, pinned.reports), /must match/);
	const duplicate = fourRuns();
	assert.throws(
		() => mergeSiteReports(duplicate.roster, [...duplicate.reports, duplicate.reports[0]]),
		/Duplicate model/,
	);
	const inside = report();
	inside.models.push(inside.models[0]);
	assert.throws(() => siteData(roster, inside), /Duplicate model/);
	const schedule = fourRuns();
	schedule.reports[0].trials = 5;
	assert.throws(() => mergeSiteReports(schedule.roster, schedule.reports), /trial schedule/);
	const unknown = report();
	unknown.models[0].id = 'not-on-site';
	assert.throws(() => siteData(roster, unknown), /absent/);
	const missing = report();
	delete missing.hashes.rules;
	assert.throws(() => siteData(roster, missing), /valid rules hash/);
	assert.throws(() => mergeSiteReports(roster, []), /At least one/);
});

test('sums measured usage across reports without treating unknown counters as known zero', () => {
	const fixture = fourRuns();
	fixture.reports[1].tokenUsage.combined = { totalTokens: null, coverage: 'unavailable' };
	fixture.reports[2].tokenUsage.combined.coverage = 'partial';
	const mixed = mergeSiteReports(fixture.roster, fixture.reports);
	assert.equal(mixed.totalTokens, 24000);
	assert.equal(mixed.tokenCoverage, 'partial');
	for (const item of fixture.reports)
		item.tokenUsage.combined = { totalTokens: null, coverage: 'unavailable' };
	const unavailable = mergeSiteReports(fixture.roster, fixture.reports);
	assert.equal(unavailable.totalTokens, null);
	assert.equal(unavailable.tokenCoverage, 'unavailable');
	for (const item of fixture.reports)
		item.tokenUsage.combined = { totalTokens: 0, coverage: 'complete' };
	const zero = mergeSiteReports(fixture.roster, fixture.reports);
	assert.equal(zero.totalTokens, 0);
	assert.equal(zero.tokenCoverage, 'complete');
});

test('rejects reports from a different protocol or document kind', () => {
	assert.throws(
		() => siteData(roster, { ...report(), protocol: 'critical-loss-v1' }),
		/must match/,
	);
	assert.throws(() => siteData(roster, { ...report(), kind: 'suite-state' }), /must match/);
});

test('uses only completed games for perfect rate and Wilson interval, even when attempts failed', () => {
	const [row] = siteData(roster, report()).results;
	assert.equal(row.averageScore, 12.5);
	assert.equal(row.perfectRate, 0.5);
	assert.equal(row.games, 2);
	assert.equal(row.completedGames, 2);
	assert.equal(row.expected, 10);
	assert.equal(row.complete, false);
	assert.ok(Math.abs(row.interval[0] - 0.0945286548) < 1e-9);
	assert.ok(Math.abs(row.interval[1] - 0.9054713452) < 1e-9);
	assert.notDeepEqual(
		row.interval,
		report().models[0].categories[0].finalGame.perfectRate95PercentInterval,
	);
});

test('preserves a completed zero score and distinguishes unfinished final games from zero', () => {
	const zero = metric({ completed: 1, perfect: 0, averageScore: 0 });
	const unfinished = metric({ completed: 0, perfect: 0, averageScore: 24 });
	const data = siteData(
		roster,
		report([
			category('rules-only', { finalGame: zero, allGames: zero }),
			category('self-improvement', {
				finalGame: unfinished,
				allGames: metric({ completed: 3, expected: 100 }),
				learningCurve: [
					{ game: 1, ...zero },
					{ game: 2, ...unfinished },
				],
			}),
			category('shared-conventions', { finalGame: unfinished, allGames: unfinished }),
		]),
	);
	assert.equal(data.results.length, 2);
	assert.equal(data.results[0].averageScore, 0);
	assert.equal(data.results[0].perfectRate, 0);
	assert.equal(data.results[1].averageScore, null);
	assert.equal(data.results[1].perfectRate, null);
	assert.equal(data.results[1].interval, null);
	assert.equal(data.results[1].completedGames, 0);
	assert.deepEqual(data.results[1].learningCurve, [
		{ game: 1, completed: 1, averageScore: 0 },
		{ game: 2, completed: 0, averageScore: null },
	]);
});

test('marks a fully measured category complete', () => {
	const final = metric({ completed: 10, attempted: 12, perfect: 10, averageScore: 25 });
	const [row] = siteData(
		roster,
		report([category('rules-only', { finalGame: final, allGames: final })]),
	).results;
	assert.equal(row.complete, true);
	assert.equal(row.perfectRate, 1);
	assert.ok(row.interval[0] > 0.7);
	assert.equal(row.interval[1], 1);
});

test('retains all run token usage even if no category has a publishable score', () => {
	const unscored = metric({ completed: 0, perfect: 0, averageScore: null });
	const data = siteData(
		roster,
		report([category('rules-only', { finalGame: unscored, allGames: unscored })]),
	);
	assert.deepEqual(data.results, []);
	assert.equal(data.totalTokens, 30000);
	assert.equal(data.tokenCoverage, 'partial');
	const [scored] = siteData(roster, report()).results;
	assert.equal(scored.totalTokens, 10000);
	assert.equal(scored.tokenCoverage, 'partial');
	const unavailable = report();
	unavailable.tokenUsage.combined = { totalTokens: null, coverage: 'unavailable' };
	assert.equal(siteData(roster, unavailable).totalTokens, null);
});

test('allowlists public fields and omits execution statuses, errors, attempts, and private paths', () => {
	const data = siteData(roster, report());
	const text = JSON.stringify(data);
	for (const secret of [
		privateMarker,
		'completed-with-failures',
		'failed',
		'error',
		'attempts',
		'trialResults',
		'artifactDirectory',
		'privateRequests',
	])
		assert.ok(!text.includes(secret), `Leaked ${secret}`);
	assert.equal(data.models[0].status, 'scheduled');
	assert.equal(data.protocol.id, roster.protocol.id);
	assert.ok(Number.isFinite(Date.parse(data.updatedAt)));
	assert.deepEqual(
		Object.keys(data.results[0]).sort(),
		[
			'modelId',
			'category',
			'averageScore',
			'perfectRate',
			'games',
			'completedGames',
			'expected',
			'complete',
			'interval',
			'totalTokens',
			'tokenCoverage',
			'allGames',
			'learningCurve',
		].sort(),
	);
});

test('CLI overwrites both site downloads with sanitized data and rejects protocol mismatch without mutation', async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'hanabi-site-export-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const run = join(directory, 'run');
	const site = join(directory, 'site');
	await Promise.all([mkdir(run), mkdir(site)]);
	await writeFile(join(run, 'public-results.json'), JSON.stringify(report()));
	await writeFile(join(site, 'bench-data.json'), JSON.stringify(roster));
	await writeFile(join(site, 'public-results.json'), privateMarker);
	const executable = fileURLToPath(new URL('./export-site-data.mjs', import.meta.url));
	const result = spawnSync(process.execPath, [executable, run, site], { encoding: 'utf8' });
	assert.equal(result.status, 0, result.stderr);
	const exported = await readFile(join(site, 'bench-data.json'), 'utf8');
	assert.equal(exported, await readFile(join(site, 'public-results.json'), 'utf8'));
	assert.ok(!exported.includes(privateMarker));
	assert.equal(JSON.parse(exported).results[0].perfectRate, 0.5);
	await writeFile(
		join(run, 'public-results.json'),
		JSON.stringify({ ...report(), protocol: 'wrong-protocol' }),
	);
	const rejected = spawnSync(process.execPath, [executable, run, site], { encoding: 'utf8' });
	assert.notEqual(rejected.status, 0);
	assert.equal(await readFile(join(site, 'bench-data.json'), 'utf8'), exported);
	assert.equal(await readFile(join(site, 'public-results.json'), 'utf8'), exported);
});

test('CLI accepts four run directories and preserves completed models on repeated exports', async (t) => {
	const fixture = fourRuns();
	const directory = await mkdtemp(join(tmpdir(), 'hanabi-multi-site-export-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const runs = fixture.reports.map((_, index) => join(directory, `run-${index}`));
	const site = join(directory, 'site');
	await Promise.all([...runs, site].map((path) => mkdir(path)));
	await Promise.all(
		runs.map((path, index) =>
			writeFile(join(path, 'public-results.json'), JSON.stringify(fixture.reports[index])),
		),
	);
	await writeFile(join(site, 'bench-data.json'), JSON.stringify(fixture.roster));
	const executable = fileURLToPath(new URL('./export-site-data.mjs', import.meta.url));
	const invoke = () =>
		spawnSync(process.execPath, [executable, ...runs, site], { encoding: 'utf8' });
	const first = invoke();
	assert.equal(first.status, 0, first.stderr);
	const before = JSON.parse(await readFile(join(site, 'bench-data.json'), 'utf8'));
	fixture.reports[2].models[0].categories[0].finalGame.completed = 4;
	await writeFile(join(runs[2], 'public-results.json'), JSON.stringify(fixture.reports[2]));
	const second = invoke();
	assert.equal(second.status, 0, second.stderr);
	const text = await readFile(join(site, 'bench-data.json'), 'utf8');
	const after = JSON.parse(text);
	assert.equal(text, await readFile(join(site, 'public-results.json'), 'utf8'));
	assert.deepEqual(
		after.results.filter((row) => row.modelId === 'luna-high'),
		before.results.filter((row) => row.modelId === 'luna-high'),
	);
	assert.equal(
		after.results.find((row) => row.modelId === 'sol-high' && row.category === 'rules-only')
			.completedGames,
		4,
	);
	assert.ok(!text.includes(privateMarker));
});
