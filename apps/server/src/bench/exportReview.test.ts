import { mkdtemp, readFile, rm, symlink, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import type { BenchReviewSnapshot } from '@hanabi/shared';
import { exportReviewArchive } from './exportReview.js';
import { BenchGame } from './engine.js';
import { conventionHash, writeJson, writeText } from './storage.js';

const directories: string[] = [];
afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
	);
});
async function fixture() {
	const root = await mkdtemp(join(tmpdir(), 'hanabi-archive-'));
	directories.push(root);
	const game = new BenchGame({
		seed: 'archive-fixture',
		playerCount: 3,
		ruleSet: '5-color',
		criticalGameOver: false,
	});
	const logs = [];
	while (!game.finished) {
		const actor = game.state.currentPlayerId!;
		const action = game.legalActions(actor).find((entry) => entry.action.type === 'play')!;
		logs.push({
			player: actor,
			turn: game.turn,
			opportunity: 'turn',
			response: { actionId: action.id, explanation: 'A recorded choice.' },
			secret: 'DO-NOT-PUBLISH',
		});
		game.apply(actor, action.id);
		logs.push({
			player: actor,
			turn: game.turn,
			opportunity: 'result',
			response: { reflection: 'A recorded reflection.' },
		});
	}
	const inputs = {
		id: 'test',
		models: [{ id: 'model', label: 'Model', config: { effort: 'high' } }],
		hashes: { rules: 'rules', seeds: 'seeds', conventions: 'conventions' },
	};
	const result = {
		status: 'completed',
		score: 0,
		turns: game.turn,
		seed: 'archive-fixture',
		conventionsHash: conventionHash('Seed conventions'),
	};
	const path = join(root, 'jobs/model/self-improvement/trial-01/iterations/0000/game');
	await writeJson(join(path, 'transcript.json'), game.transcript());
	await writeJson(join(path, 'result.json'), { status: 'completed' });
	await writeJson(join(path, 'config.json'), { players: [{ model: 'Model', effort: 'high' }] });
	await writeText(join(path, 'conventions.md'), 'Seed conventions');
	for (const actor of ['player-1', 'player-2', 'player-3'])
		await writeJson(
			join(path, 'private', `${actor}.json`),
			logs.filter((entry) => entry.player === actor),
		);
	await writeJson(join(path, '../revision.json'), {
		changed: true,
		conventions: 'Next conventions',
		explanation: 'A recorded review.',
	});
	const { readReviewSnapshot } = await import('./reviewData.js');
	result.score = (await readReviewSnapshot(path)).game!.score!;
	const state = {
		version: 1,
		kind: 'suite',
		inputs,
		inputsHash: conventionHash(JSON.stringify(inputs)),
		jobs: [
			{
				id: 'model/self-improvement/trial-01',
				modelId: 'model',
				category: 'self-improvement',
				trialId: 'trial-01',
				results: [result],
			},
		],
	};
	await writeJson(join(root, 'suite-state.json'), state);
	return { root, path, state, output: join(root, 'export') };
}

describe('Published game archive', () => {
	it('exports replayable completed games, notes and Dreamer documents without filesystem or provider envelopes', async () => {
		const { root, output } = await fixture();
		expect((await exportReviewArchive([root], output)).games).toBe(1);
		const text = gunzipSync(await readFile(join(output, 'game-records.json.gz'))).toString();
		expect(text).not.toContain(root);
		expect(text).not.toContain('DO-NOT-PUBLISH');
		const data = JSON.parse(text) as {
			games: { game: NonNullable<BenchReviewSnapshot['game']> }[];
		};
		const record = data.games[0];
		expect(record.game.logs).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ text: 'A recorded choice.' }),
				expect.objectContaining({ text: 'A recorded reflection.' }),
			]),
		);
		expect(record.game.dreamer?.explanation).toBe('A recorded review.');
		expect(record.game.conventions).toBe('Seed conventions');
		expect(record.game.transcript.lifecycle.status).toBe('finished');
		expect(record.game.transcript.gameId).toBe(record.game.id);
	});
	it('does not publish failed results or archived attempts', async () => {
		const { root, output, state } = await fixture();
		state.jobs[0].results[0].status = 'failed';
		await writeJson(join(root, 'suite-state.json'), state);
		expect((await exportReviewArchive([root], output)).games).toBe(0);
	});
	it('uses the successful retry directory and exports baseline games', async () => {
		const { root, output, state, path } = await fixture();
		const original = state.jobs[0];
		const replacement = {
			...original,
			id: 'model/rules-only/trial-01',
			category: 'rules-only',
			attempts: [{ status: 'failed', secret: 'DO-NOT-PUBLISH' }],
		};
		await cp(join(path, '../../..'), join(root, 'attempts/model/rules-only/trial-01/0001'), {
			recursive: true,
		});
		await writeJson(join(root, 'suite-state.json'), { ...state, jobs: [replacement] });
		expect((await exportReviewArchive([root], output)).games).toBe(1);
		const catalog = JSON.parse(await readFile(join(output, 'catalog.json'), 'utf8')) as {
			games: { category: string }[];
		};
		expect(catalog.games[0].category).toBe('rules-only');
	});
	it('rejects disagreements with the measured score', async () => {
		const { root, output, state } = await fixture();
		state.jobs[0].results[0].score = 100;
		await writeJson(join(root, 'suite-state.json'), state);
		await expect(exportReviewArchive([root], output)).rejects.toThrow('disagrees');
	});
	it('rejects duplicate records and source files outside the selected run', async () => {
		const { root, output, path } = await fixture();
		await expect(exportReviewArchive([root, root], output)).rejects.toThrow('Duplicate');
		const outside = await mkdtemp(join(tmpdir(), 'hanabi-outside-'));
		directories.push(outside);
		await writeText(join(outside, 'conventions.md'), 'Seed conventions');
		await rm(join(path, 'conventions.md'));
		await symlink(join(outside, 'conventions.md'), join(path, 'conventions.md'));
		await expect(exportReviewArchive([root], output)).rejects.toThrow('inside');
	});
});
