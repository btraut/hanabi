import { constants, createReadStream } from 'node:fs';
import { cp, lstat, mkdir, readdir, realpath, rename, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { claudeResetTime } from './claudeReset.js';
import { isDeepStrictEqual } from 'node:util';
import type { BenchConfig } from './config.js';
import {
	adoptRevision,
	parseClaudeRevision,
	parseClimbState,
	writeRevision,
	type ClimbState,
} from './experiments.js';
import { conventionHash, numberedPath, readJson, writeJson, writeText } from './storage.js';
import type { GameResult } from './run.js';
import type { ModelResponse } from './provider.js';

export interface TrialRecoveryPlan {
	root: string;
	source: string;
	target: string;
	climb: ClimbState;
	completedIterations: number;
	sourceHash: string;
	review?: ReturnType<typeof parseClaudeRevision>;
}

async function noSymlinks(path: string): Promise<void> {
	const info = await lstat(path);
	if (info.isSymbolicLink()) throw new Error('Recovery artifacts must not contain symlinks.');
	if (info.isDirectory())
		for (const child of await readdir(path)) await noSymlinks(join(path, child));
	else if (!info.isFile()) throw new Error('Recovery artifacts must be regular files.');
}

async function confined(root: string, path: string): Promise<void> {
	const child = relative(root, await realpath(path));
	if (child === '..' || child.startsWith('../') || isAbsolute(child))
		throw new Error('Recovery artifacts must stay inside the suite.');
}

async function safeTargetParent(root: string, target: string): Promise<void> {
	const child = relative(root, target);
	if (child === '..' || child.startsWith('../') || isAbsolute(child))
		throw new Error('Recovery target must stay inside the suite.');
	let ancestor = dirname(target);
	for (;;) {
		try {
			await confined(root, ancestor);
			if ((await lstat(ancestor)).isSymbolicLink())
				throw new Error('Recovery target must not use symlinks.');
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
			ancestor = dirname(ancestor);
		}
	}
}

/** Restore a baseline game by replaying exact saved requests up to the interrupted call. */
export async function baselineReplay(
	root: string,
	source: string,
	config: BenchConfig,
	seed: string,
	result: GameResult | undefined,
) {
	await confined(await realpath(root), source);
	await noSymlinks(source);
	if (
		!result ||
		result.status !== 'failed' ||
		result.seed !== seed ||
		result.conventionsHash !== conventionHash(config.conventions) ||
		!/^Local Claude stopped: You've hit your .+ limit\b/i.test(result.error ?? '') ||
		!isDeepStrictEqual(await readJson(join(source, 'result.json')), result) ||
		!isDeepStrictEqual(await readJson(join(source, 'config.json')), config)
	)
		throw new Error(
			'Baseline recovery requires a saved game interrupted by a Claude subscription limit.',
		);
	const calls = join(source, 'private', 'calls');
	const entries = (await readdir(calls)).sort();
	const boundary = result.calls + (result.replayedCalls ?? 0);
	if (
		boundary < 1 ||
		entries.length !== boundary ||
		entries.some((name, index) => name !== String(index + 1).padStart(4, '0'))
	)
		throw new Error('Incomplete call journal for interrupted game.');
	const last = numberedPath(calls, boundary);
	if (
		!(await readdir(last)).every((name) => ['request.json', 'error.json'].includes(name)) ||
		!isDeepStrictEqual(await readJson(join(last, 'error.json')), { error: result.error })
	)
		throw new Error('Expected a quota rejection on the last saved call.');
	const transcript = (await readJson(join(source, 'transcript.json'))) as { events: unknown[] };
	return {
		boundary,
		async read(
			index: number,
			request: unknown,
			events: () => unknown[],
			signal?: AbortSignal,
			onProgress?: (message: string) => void,
		): Promise<ModelResponse | undefined> {
			if (index > boundary) return;
			const path = numberedPath(calls, index);
			if (!isDeepStrictEqual(await readJson(join(path, 'request.json')), request))
				throw new Error(`Saved request differs at call ${index}. Recovery stopped.`);
			if (index < boundary) {
				const response = await readJson(join(path, 'response.json'));
				if (!response || typeof response !== 'object' || !('value' in response))
					throw new Error(`Missing saved response at call ${index}. Recovery stopped.`);
				return response as ModelResponse;
			}
			if (!isDeepStrictEqual(transcript.events, events()))
				throw new Error('Recovered game events differ from the saved transcript.');
			if (process.env.HANABI_WAIT_FOR_CLAUDE_RESET === '1') {
				const { mtimeMs } = await lstat(join(last, 'error.json'));
				const reset = claudeResetTime(result.error!, mtimeMs);
				if (reset !== undefined && reset > Date.now()) {
					onProgress?.(
						`Saved Claude quota limit: resuming call ${index} at ${new Date(reset).toISOString()}.`,
					);
					await delay(reset - Date.now(), undefined, { signal });
				}
			}
		},
	};
}

/** Preflight all inputs before copying artifacts or changing the suite checkpoint. */
export async function planTrialRecovery(options: {
	root: string;
	source: string;
	target: string;
	config: BenchConfig;
	seeds: string[];
	results: GameResult[];
	conventionHashes: string[];
}): Promise<TrialRecoveryPlan> {
	const root = await realpath(options.root);
	const rebase = (path: string) => {
		const child = relative(resolve(options.root), resolve(path));
		if (child === '..' || child.startsWith('../') || isAbsolute(child))
			throw new Error('Recovery artifacts must stay inside the suite.');
		return join(root, child);
	};
	const source = rebase(options.source);
	const target = rebase(options.target);
	await confined(root, source);
	await safeTargetParent(root, target);
	await noSymlinks(source);
	const original = await parseClimbState(await readJson(join(source, 'state.json')));
	const tail = original.iterations.at(-1);
	if (
		!isDeepStrictEqual(original.config, options.config) ||
		!isDeepStrictEqual(original.seeds, options.seeds) ||
		!isDeepStrictEqual(
			original.versions.map((version) => version.hash),
			options.conventionHashes,
		) ||
		!isDeepStrictEqual(
			original.iterations.map((iteration) => iteration.result),
			options.results,
		)
	)
		throw new Error('Recovery climb does not match the frozen suite job.');
	const error = tail?.result?.error ?? '';
	const interrupted =
		tail?.status === 'game-failed' &&
		tail.result?.status === 'failed' &&
		tail.result.finishedReason === null &&
		(/(?:^Local Codex exited with code (?:[1-9]\d*|null)\.|usage limit|quota|\b429\b|403 Forbidden|timed out|timeout|cancelled|canceled|ECONN|ETIMEDOUT|websocket|network|connection)/i.test(
			error,
		) ||
			/^Local Claude stopped: (?:You've hit your .+ limit\b|API Error: .+ Start a new session to continue\.)/.test(
				error,
			));
	let review: TrialRecoveryPlan['review'];
	if (
		tail?.status === 'dreamer-failed' &&
		tail.result?.status === 'completed' &&
		original.config.dreamer.provider === 'claude' &&
		(tail.error === 'Model response must be a JSON object.' ||
			tail.error === 'Dreamer must return changed, conventions, and explanation.')
	) {
		const dir = numberedPath(join(source, 'iterations'), tail.index);
		const request = (await readJson(join(dir, 'dreamer-request.json'))) as { model: unknown };
		if (
			!isDeepStrictEqual(request.model, original.config.dreamer) ||
			!isDeepStrictEqual(await readJson(join(dir, 'error.json')), { error: tail.error })
		)
			throw new Error('Saved Dreamer request or error disagrees with its checkpoint.');
		const response = (await readJson(join(dir, 'dreamer-response.json'))) as ModelResponse;
		review = parseClaudeRevision(response.value);
	}
	if (
		!tail ||
		(!interrupted && !review) ||
		original.iterations.slice(0, -1).some((iteration) => iteration.status !== 'completed')
	)
		throw new Error(
			'Recovery requires an unfinished game interrupted by a provider or a complete, recoverable Claude review.',
		);
	for (const iteration of original.iterations) {
		const game = join(source, 'iterations', String(iteration.index).padStart(4, '0'), 'game');
		if (!isDeepStrictEqual(await readJson(join(game, 'result.json')), iteration.result))
			throw new Error('Recovery result artifact disagrees with its checkpoint.');
	}
	const climb = structuredClone(original);

	if (climb.currentVersion !== tail.conventionVersion)
		throw new Error('Recovery convention lineage changed during the interrupted game.');
	if (review) adoptRevision(climb, climb.iterations.at(-1)!, review);
	else climb.iterations.pop();
	return {
		root,
		source,
		target,
		climb,
		completedIterations: climb.iterations.length,
		review,
		sourceHash: conventionHash(JSON.stringify(original)),
	};
}

async function fileHash(path: string): Promise<string> {
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
	return hash.digest('hex');
}

async function sameTree(source: string, target: string): Promise<boolean> {
	const left = await lstat(source);
	let right;
	try {
		right = await lstat(target);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
		throw error;
	}
	if (left.isDirectory() !== right.isDirectory()) return false;
	if (!left.isDirectory())
		return left.size === right.size && (await fileHash(source)) === (await fileHash(target));
	const names = (await readdir(source)).sort();
	if (!isDeepStrictEqual(names, (await readdir(target)).sort())) return false;
	for (const name of names)
		if (!(await sameTree(join(source, name), join(target, name)))) return false;
	return true;
}

/** A prepared directory is reusable after a crash between rename and suite checkpoint. */
export async function materializeTrialRecovery(plan: TrialRecoveryPlan): Promise<void> {
	const marker = {
		version: 1,
		sourceHash: plan.sourceHash,
		completedIterations: plan.completedIterations,
	};
	await safeTargetParent(plan.root, plan.target);
	let exists = false;
	try {
		await lstat(plan.target);
		exists = true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
	}
	if (exists) {
		await noSymlinks(plan.target);
		let valid = false;
		try {
			valid =
				isDeepStrictEqual(await readJson(join(plan.target, 'recovery.json')), marker) &&
				isDeepStrictEqual(await readJson(join(plan.target, 'state.json')), plan.climb);
		} catch {
			/* An existing directory is never overwritten to repair missing metadata. */
		}
		if (!valid) throw new Error('Existing recovery directory does not match the prepared trial.');
	}
	const parent = dirname(plan.target);
	await mkdir(parent, { recursive: true });
	await confined(plan.root, parent);
	const staging = join(parent, `.recovery-${randomUUID()}`);
	await mkdir(staging, { mode: 0o700 });
	try {
		for (let index = 0; index < plan.completedIterations; index++) {
			const part = join('iterations', String(index).padStart(4, '0'));
			await cp(join(plan.source, part), join(staging, part), {
				recursive: true,
				errorOnExist: true,
				force: false,
				mode: constants.COPYFILE_FICLONE,
			});
		}
		await cp(join(plan.source, 'versions'), join(staging, 'versions'), {
			recursive: true,
			errorOnExist: true,
			force: false,
			mode: constants.COPYFILE_FICLONE,
		});
		if (plan.review) {
			const tail = plan.climb.iterations.at(-1)!;
			const dir = numberedPath(join(staging, 'iterations'), tail.index);
			await rename(join(dir, 'error.json'), join(dir, 'original-error.json'));
			await writeRevision(dir, plan.review);
			if (tail.outputVersion !== tail.conventionVersion) {
				const version = plan.climb.versions[plan.climb.currentVersion];
				await writeText(numberedPath(join(staging, 'versions'), version.id) + '.md', version.text);
			}
		}
		await writeJson(join(staging, 'state.json'), plan.climb);
		await writeJson(join(staging, 'recovery.json'), marker);
		if (exists) {
			if (!(await sameTree(staging, plan.target)))
				throw new Error('Existing recovery artifacts do not match the preserved prefix.');
			return;
		}
		await rename(staging, plan.target);
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}
