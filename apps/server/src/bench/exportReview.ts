import { mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { readReviewSnapshot } from './reviewData.js';
import { conventionHash } from './storage.js';
import type { SuiteState } from './suite.js';

function safeId(value: string): string {
	if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value) || value === '..')
		throw new Error('Invalid archive identifier.');
	return value;
}
async function confined(root: string, path: string) {
	const canonical = await realpath(path);
	const child = relative(root, canonical);
	if (child === '..' || child.startsWith('../') || isAbsolute(child))
		throw new Error('Archive source escapes the selected run.');
	return canonical;
}

/** Export only measured, completed games from the current attempt, never provider request envelopes. */
export async function exportReviewArchive(runDirectories: string[], outputDirectory: string) {
	const games = [];
	const records = [];
	const seen = new Set<string>();
	let protocol: string | undefined;
	let hashes: string | undefined;
	await mkdir(join(outputDirectory, 'records'), { recursive: true });
	for (const directory of runDirectories) {
		const root = await realpath(directory);
		const state = JSON.parse(
			await readFile(await confined(root, join(root, 'suite-state.json')), 'utf8'),
		) as SuiteState;
		if (
			state.kind !== 'suite' ||
			state.version !== 1 ||
			state.inputsHash !== conventionHash(JSON.stringify(state.inputs))
		)
			throw new Error('Invalid suite state.');
		const identity = JSON.stringify([
			state.inputs.hashes.rules,
			state.inputs.hashes.seeds,
			state.inputs.hashes.conventions,
		]);
		if ((protocol && protocol !== state.inputs.id) || (hashes && hashes !== identity))
			throw new Error('Archive runs must use the same benchmark inputs.');
		protocol = state.inputs.id;
		hashes = identity;
		for (const job of state.jobs) {
			const model = state.inputs.models.find((entry) => entry.id === job.modelId);
			if (!model) throw new Error('Unknown archive model.');
			const jobId = [job.modelId, job.category, job.trialId].map(safeId).join('/');
			if (job.id !== jobId) throw new Error('Unexpected job path.');
			const attempt = job.attempts?.length ?? 0;
			const attemptPath = attempt
				? join(root, 'attempts', jobId, String(attempt).padStart(4, '0'))
				: join(root, 'jobs', jobId);
			for (const [index, result] of job.results.entries()) {
				if (result.status !== 'completed') continue;
				const id = `${job.modelId}--${job.category}--${job.trialId}--${index + 1}`;
				if (seen.has(id)) throw new Error('Duplicate archive game.');
				seen.add(id);
				const attemptRoot = await confined(root, attemptPath);
				const selectedId = `iterations/${String(index).padStart(4, '0')}/game`;
				const snapshot = await readReviewSnapshot(attemptRoot, selectedId, id);
				const game = snapshot.game;
				if (
					!game ||
					game.status !== 'completed' ||
					game.transcript.lifecycle.status !== 'finished' ||
					game.score !== result.score ||
					game.transcript.moves.length !== result.turns ||
					conventionHash(game.conventions) !== result.conventionsHash
				)
					throw new Error(`Archive recording disagrees with measured result: ${id}`);
				const category = job.category === 'fixed-shared' ? 'shared-conventions' : job.category;
				const label = `${model.label} · ${model.config.effort} · ${category} · ${job.trialId} · Game ${index + 1}`;
				const summary = {
					id,
					label,
					modelId: model.id,
					model: model.label,
					effort: model.config.effort,
					category,
					trial: job.trialId,
					game: index + 1,
					score: game.score,
					maxScore: game.maxScore,
					url: `records/${id}.json`,
				};
				const record = {
					version: 1,
					kind: 'hanabi-bench-game',
					metadata: {
						...summary,
						seed: result.seed,
						provider: model.config.provider,
						modelIdentifier: model.config.model,
						nextConventionsHash: conventionHash(game.dreamer?.conventions ?? game.conventions),
						conventionsHash: result.conventionsHash,
						timestamps: 'Transcript timestamps encode move order, not wall-clock time.',
					},
					game: {
						id,
						label,
						status: 'completed' as const,
						score: game.score,
						maxScore: game.maxScore,
						transcript: game.transcript,
						logs: game.logs,
						conventions: game.conventions,
						dreamer: game.dreamer,
						error: null,
					},
				};
				await writeFile(join(outputDirectory, summary.url), `${JSON.stringify(record)}\n`);
				games.push(summary);
				records.push(record);
			}
		}
	}
	for (const filename of await readdir(join(outputDirectory, 'records'))) {
		if (filename.endsWith('.json') && !seen.has(filename.slice(0, -5)))
			await rm(join(outputDirectory, 'records', filename));
	}
	await writeFile(
		join(outputDirectory, 'catalog.json'),
		`${JSON.stringify({ version: 1, games }, null, 2)}\n`,
	);
	const escape = (value: string | number | null | undefined) =>
		String(value ?? '').replace(
			/[&<>"']/g,
			(character) =>
				({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!,
		);
	const labels: Record<string, string> = {
		'rules-only': 'Rules only',
		'shared-conventions': 'Shared conventions',
		'self-improvement': 'Self-improvement',
	};
	await writeFile(
		join(outputDirectory, 'index.html'),
		`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Games &amp; data · Hanabi Bench</title><link rel="stylesheet" href="../styles.css"><style>.archive-header{padding-block:32px}.archive-header h1{font-size:48px;line-height:1.1;letter-spacing:-2px;margin:28px 0}.archive-links{display:flex;flex-wrap:wrap;gap:24px;margin-bottom:32px}.archive-links a,.archive-table a{text-decoration:underline;text-underline-offset:4px}.archive-table{margin-bottom:48px}.archive-table td{font-size:14px}.archive-table th{font-size:14px}.archive-filters{display:flex;gap:24px;flex-wrap:wrap;margin-bottom:24px}.archive-filters label{display:flex;flex-direction:column;gap:6px;font-size:14px}.archive-filters select{max-width:80vw}</style><script src="catalog.js" defer></script></head>
<body><main class="wrap"><header class="archive-header"><a href="../">Hanabi Bench</a><h1>Games &amp; data</h1><nav class="archive-links" aria-label="Data downloads"><a href="../bench-data.json" download>Summary data</a><a href="game-records.json.gz" download>All game records · JSON.gz</a></nav><div class="archive-filters"><label>Model<select id="archive-model"><option value="all">All models</option>${[...new Map(games.map((game) => [game.modelId, game])).values()].map((game) => `<option value="${escape(game.modelId)}">${escape(game.model)} · ${escape(game.effort)}</option>`).join('')}</select></label><label>Condition<select id="archive-condition"><option value="all">All conditions</option>${Object.entries(
			labels,
		)
			.map(([id, label]) => `<option value="${escape(id)}">${escape(label)}</option>`)
			.join(
				'',
			)}</select></label></div></header><p id="archive-empty" hidden>No games match these filters.</p><div class="table-scroll archive-table"><table><thead><tr><th>Model / effort</th><th>Condition</th><th>Trial</th><th>Game</th><th>Score</th><th>Recording</th></tr></thead><tbody>${games.map((game) => `<tr data-model="${escape(game.modelId)}" data-condition="${escape(game.category)}"><td>${escape(game.model)} · ${escape(game.effort)}</td><td>${escape(labels[game.category])}</td><td>${escape(game.trial)}</td><td>${game.game}</td><td>${game.score} / ${game.maxScore}</td><td><a href="archive.html?game=${encodeURIComponent(game.id)}">Replay</a> · <a href="${escape(game.url)}" download>JSON</a></td></tr>`).join('')}</tbody></table></div></main></body></html>
`,
	);
	await writeFile(
		join(outputDirectory, 'catalog.js'),
		`'use strict';
const model = document.getElementById('archive-model');
const condition = document.getElementById('archive-condition');
const rows = [...document.querySelectorAll('tbody tr')];
function filterGames() {
  let visible = 0;
  for (const row of rows) {
    row.hidden = (model.value !== 'all' && row.dataset.model !== model.value)
      || (condition.value !== 'all' && row.dataset.condition !== condition.value);
    if (!row.hidden) visible++;
  }
  document.getElementById('archive-empty').hidden = visible > 0;
}
model.addEventListener('change', filterGames);
condition.addEventListener('change', filterGames);
filterGames();
`,
	);
	await writeFile(
		join(outputDirectory, 'game-records.json.gz'),
		gzipSync(JSON.stringify({ version: 1, games: records })),
	);
	return { games: games.length, directory: resolve(outputDirectory) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const args = process.argv.slice(2);
	const output = args.pop();
	if (!output || !args.length)
		throw new Error(
			'Usage: tsx exportReview.ts RUN_DIRECTORY [RUN_DIRECTORY ...] OUTPUT_DIRECTORY',
		);
	console.log(JSON.stringify(await exportReviewArchive(args, output)));
}
