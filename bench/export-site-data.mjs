import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function interval(perfect, completed) {
	if (!completed) return null;
	const z = 1.96;
	const p = perfect / completed;
	const denominator = 1 + (z * z) / completed;
	const center = (p + (z * z) / (2 * completed)) / denominator;
	const margin =
		(z * Math.sqrt((p * (1 - p)) / completed + (z * z) / (4 * completed * completed))) /
		denominator;
	return [Math.max(0, center - margin), Math.min(1, center + margin)];
}

/** Publish measured games; execution errors and attempt histories stay in local artifacts. */
export function siteData(roster, report) {
	if (report.kind !== 'hanabi-bench-results' || report.protocol !== roster.protocol.id)
		throw new Error('The report must match the website protocol.');
	for (const field of ['rules', 'seeds', 'conventions']) {
		if (typeof report.hashes?.[field] !== 'string' || !/^[a-f0-9]{64}$/.test(report.hashes[field]))
			throw new Error(`The report requires a valid ${field} hash.`);
	}
	if (
		report.hashes.seeds !== roster.protocol.seedFileSha256 ||
		report.hashes.conventions !== roster.protocol.conventionsSha256 ||
		(roster.protocol.rulesSha256 !== undefined &&
			report.hashes.rules !== roster.protocol.rulesSha256)
	)
		throw new Error('The report rules, seeds, and conventions must match the website protocol.');
	if (
		report.trials !== roster.protocol.trials ||
		report.gamesPerSelfImprovementTrial !== roster.protocol.gamesPerTrial
	)
		throw new Error('The report trial schedule must match the website protocol.');
	const modelIds = new Set();
	for (const model of report.models) {
		if (modelIds.has(model.id)) throw new Error('Duplicate model IDs cannot be combined.');
		if (!roster.models.some((candidate) => candidate.id === model.id))
			throw new Error('Report model is absent from the website roster.');
		modelIds.add(model.id);
	}
	const usage = report.tokenUsage.combined;
	if (
		(usage.totalTokens !== null &&
			(!Number.isSafeInteger(usage.totalTokens) || usage.totalTokens < 0)) ||
		!['complete', 'partial', 'unavailable'].includes(usage.coverage)
	)
		throw new Error('The report has invalid token usage.');
	const results = [];
	for (const model of report.models) {
		for (const category of model.categories) {
			if (!category.allGames.completed) continue;
			const final = category.finalGame;
			results.push({
				modelId: model.id,
				category: category.category,
				averageScore: final.completed ? final.averageScore : null,
				perfectRate: final.completed ? final.perfect / final.completed : null,
				games: final.completed,
				completedGames: final.completed,
				expected: final.expected,
				complete: final.completed === final.expected,
				interval: interval(final.perfect, final.completed),
				totalTokens: category.tokenUsage.combined.totalTokens,
				tokenCoverage: category.tokenUsage.combined.coverage,
				allGames: {
					completed: category.allGames.completed,
					expected: category.allGames.expected,
					averageScore: category.allGames.averageScore,
				},
				learningCurve: category.learningCurve.map((point) => ({
					game: point.game,
					completed: point.completed,
					averageScore: point.completed ? point.averageScore : null,
				})),
			});
		}
	}
	const {
		id,
		version,
		trials,
		gamesPerTrial,
		totalGamesPerModel,
		conventionsUrl,
		seedsUrl,
		conventionsSha256,
		seedFileSha256,
	} = roster.protocol;
	return {
		protocol: {
			id,
			version,
			trials,
			gamesPerTrial,
			totalGamesPerModel,
			conventionsUrl,
			seedsUrl,
			conventionsSha256,
			seedFileSha256,
			rulesSha256: report.hashes.rules,
		},
		updatedAt: new Date().toISOString(),
		// Unscored categories can still consume tokens; retain the complete run total.
		totalTokens: report.tokenUsage.combined.totalTokens,
		tokenCoverage: report.tokenUsage.combined.coverage,
		models: roster.models.map(({ id, label, provider, family, model, effort, status }) => ({
			id,
			label,
			provider,
			family,
			model,
			effort,
			status,
		})),
		results,
	};
}

/** Each invocation supplies every run to publish; duplicate model runs must never double-count trials. */
export function mergeSiteReports(roster, reports) {
	if (!Array.isArray(reports) || reports.length === 0)
		throw new Error('At least one report is required.');
	const projected = reports.map((report) => siteData(roster, report));
	const modelIds = new Set();
	for (const report of reports) {
		for (const field of ['rules', 'seeds', 'conventions']) {
			if (report.hashes[field] !== reports[0].hashes[field])
				throw new Error(`Cannot combine reports with different ${field} hashes.`);
		}
		for (const model of report.models) {
			if (modelIds.has(model.id)) throw new Error('Duplicate model IDs cannot be combined.');
			modelIds.add(model.id);
		}
	}
	const measured = projected.filter((report) => report.totalTokens !== null);
	const totalTokens = measured.length
		? measured.reduce((sum, report) => sum + report.totalTokens, 0)
		: null;
	if (totalTokens !== null && !Number.isSafeInteger(totalTokens))
		throw new Error('Combined token usage exceeds safe integer precision.');
	const tokenCoverage = projected.every((report) => report.tokenCoverage === 'complete')
		? 'complete'
		: projected.every((report) => report.tokenCoverage === 'unavailable')
			? 'unavailable'
			: 'partial';
	return {
		...projected[0],
		totalTokens,
		tokenCoverage,
		results: projected.flatMap((report) => report.results),
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const arguments_ = process.argv.slice(2);
	const siteDirectory = arguments_.pop();
	const runDirectories = arguments_;
	if (!runDirectories.length || !siteDirectory)
		throw new Error(
			'Usage: node bench/export-site-data.mjs RUN_DIRECTORY [RUN_DIRECTORY ...] SITE_DIST_DIRECTORY',
		);
	const roster = JSON.parse(await readFile(join(siteDirectory, 'bench-data.json'), 'utf8'));
	const reports = await Promise.all(
		runDirectories.map(async (directory) =>
			JSON.parse(await readFile(join(directory, 'public-results.json'), 'utf8')),
		),
	);
	const data = mergeSiteReports(roster, reports);
	await writeFile(join(siteDirectory, 'bench-data.json'), `${JSON.stringify(data, null, 2)}\n`);
	// Replace the previous download too; it must not expose the internal run report.
	await writeFile(join(siteDirectory, 'public-results.json'), `${JSON.stringify(data, null, 2)}\n`);
}
