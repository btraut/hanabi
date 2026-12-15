import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexProvider } from './provider.js';

interface RecordedCall {
	args: string[];
	input: string;
	settings: Record<string, unknown>;
	home: string;
}
const directories: string[] = [];
async function fixture(mode = 'success') {
	const directory = await mkdtemp(join(tmpdir(), 'hanabi-staging-test-'));
	directories.push(directory);
	await writeFile(join(directory, 'auth.json'), '{}');
	const executable = join(directory, 'fake-codex');
	await writeFile(
		executable,
		`#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const mode = ${JSON.stringify(mode)};
const report = ${JSON.stringify(join(directory, 'calls.jsonl'))};
if (args[0] === 'debug') {
 process.stdout.write(JSON.stringify({models:[{slug:'gpt-6.1-sol',max_context_window:872000,supported_reasoning_levels:[{effort:'high'}]}]}));
} else {
 let input=''; process.stdin.setEncoding('utf8');
 process.stdin.on('data', chunk => input += chunk);
 process.stdin.on('end', () => {
  const settings=Object.fromEntries(args.flatMap((a,i)=>a==='-c'?[[args[i+1].split('=')[0],JSON.parse(args[i+1].slice(args[i+1].indexOf('=')+1))]]:[]));
  const home=process.env.CODEX_HOME;
  const sessions=path.join(home,'sessions'); fs.mkdirSync(sessions,{recursive:true});
  const rollout=path.join(sessions,'rollout.jsonl');
  const previous=fs.existsSync(rollout)?fs.readFileSync(rollout,'utf8'):'';
  const count=(previous.match(/"role":"user"/g)||[]).length;
  fs.appendFileSync(report,JSON.stringify({args,input,settings,home})+'\\n');
  if (!count) fs.appendFileSync(rollout,JSON.stringify({type:'session_meta',payload:{id:'test-thread'}})+'\\n');
  const text=mode==='lost-input'&&count===1?'missing':input;
  fs.appendFileSync(rollout,JSON.stringify({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text}]}})+'\\n');
  if (count===1&&mode==='compacted') fs.appendFileSync(rollout,JSON.stringify({type:'compacted',payload:{message:'summary'}})+'\\n');
  if (count===1&&mode==='rollout-tool') fs.appendFileSync(rollout,JSON.stringify({type:'response_item',payload:{type:'function_call',name:'shell'}})+'\\n');
  if (mode==='missing-rollout') fs.rmSync(rollout);
  if (count===1&&mode==='wait') {setTimeout(()=>{},60000);return;}
  const schema=JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema')+1],'utf8'));
  const ack=schema.properties.received;
  const value=ack?{received:mode==='bad-ack'?0:ack.enum[0]}:{conventions:'unchanged'};
  fs.writeFileSync(args[args.indexOf('--output-last-message')+1],mode==='reconnect-invalid'&&!ack?'not JSON':JSON.stringify(value));
  process.stdout.write(JSON.stringify({type:'thread.started',thread_id:mode==='wrong-thread'&&count?'different':'test-thread'})+'\\n');
  if (mode.startsWith('reconnect') || (count===1&&mode==='error-only')) process.stdout.write(JSON.stringify({type:'error',message:'Reconnecting... 2/5 (403 transport interrupted)'})+'\\n');
  if (count===1&&(mode==='tool'||mode==='reconnect-tool')) process.stdout.write(JSON.stringify({type:'item.completed',item:{type:'command_execution'}})+'\\n');
  if (count===1&&mode==='reconnect-compaction') process.stdout.write(JSON.stringify({type:'thread.compacted'})+'\\n');
  if (count===1&&mode==='turn-failed') process.stdout.write(JSON.stringify({type:'turn.failed',error:{message:'quota exceeded'}})+'\\n');
  if (!(count===1&&mode==='error-only')) process.stdout.write(JSON.stringify({type:'turn.completed',usage:{input_tokens:(count+1)*10,output_tokens:(count+1)*2,cached_input_tokens:mode==="final-missing-cache"&&!ack?undefined:count+1}})+'\\n');
  if (count===1&&mode==='error-after-complete') process.stdout.write(JSON.stringify({type:'error',message:'connection failed after completion'})+'\\n');
 });
}
`,
	);
	await chmod(executable, 0o700);
	return { provider: new CodexProvider(executable, directory), directory };
}
const config = {
	provider: 'codex' as const,
	model: 'gpt-6.1-sol',
	effort: 'high',
	timeoutMs: 10_000,
};
const messages = [{ role: 'user' as const, content: '🀄\\"Hanabi\n'.repeat(80_000) }];
const request = {
	instructions: 'Review all games.',
	messages,
	schema: {
		type: 'object',
		properties: { conventions: { type: 'string' } },
		required: ['conventions'],
		additionalProperties: false,
	},
};
afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(
		directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
	);
});

describe('staged local Codex history', () => {
	it('preserves Unicode and JSON verbatim through isolated resume, checks receipts, and aggregates usage', async () => {
		const { provider, directory } = await fixture();
		const result = await provider.complete(config, request);
		const calls = (await readFile(join(directory, 'calls.jsonl'), 'utf8'))
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line) as RecordedCall);
		expect(calls.length).toBeGreaterThan(2);
		const fragments = calls
			.slice(0, -1)
			.map((call) => call.input.split('\nBEGIN_FRAGMENT\n')[1].split('\nEND_FRAGMENT')[0]);
		expect(fragments.join('')).toBe(JSON.stringify(messages));
		for (const [index, call] of calls.entries()) {
			expect(Buffer.byteLength(call.input)).toBeLessThan(1_048_576);
			expect(call.args.includes('resume')).toBe(index > 0);
			expect(call.args).not.toContain('--ephemeral');
			expect(call.settings).toMatchObject({
				model_context_window: 872000,
				model_auto_compact_token_limit: 784800,
				model_post_turn_compact_threshold_percent: 0,
				'features.shell_tool': false,
				'features.plugins': false,
				model_reasoning_effort: 'high',
			});
			await expect(readFile(join(call.home, 'sessions', 'rollout.jsonl'))).rejects.toThrow();
		}
		expect(result.value).toEqual({ conventions: 'unchanged' });
		expect(result.usage).toEqual({
			inputTokens: calls.length * 10,
			outputTokens: calls.length * 2,
			cachedInputTokens: calls.length,
		});
	});
	it('uses only the final cumulative reading when Codex omits a counter', async () => {
		const { provider } = await fixture('final-missing-cache');
		const result = await provider.complete(config, request);
		expect(result.usage?.inputTokens).toBeGreaterThan(0);
		expect(result.usage?.cachedInputTokens).toBeUndefined();
	});
	it('accepts reconnects in staged deliveries and the final completion while retaining cumulative usage', async () => {
		const { provider, directory } = await fixture('reconnect');
		const result = await provider.complete(config, request);
		const calls = (await readFile(join(directory, 'calls.jsonl'), 'utf8')).trim().split('\n');
		expect(calls.length).toBeGreaterThan(2);
		expect(result.value).toEqual({ conventions: 'unchanged' });
		expect(result.usage).toEqual({
			inputTokens: calls.length * 10,
			outputTokens: calls.length * 2,
			cachedInputTokens: calls.length,
		});
	});
	it.each([
		'compacted',
		'rollout-tool',
		'tool',
		'lost-input',
		'wrong-thread',
		'bad-ack',
		'missing-rollout',
		'error-only',
		'error-after-complete',
		'turn-failed',
		'reconnect-invalid',
		'reconnect-tool',
		'reconnect-compaction',
	])('rejects %s and deletes the entire temporary session', async (mode) => {
		const { provider, directory } = await fixture(mode);
		await expect(provider.complete(config, request)).rejects.toThrow(/Local Codex/);
		const first = JSON.parse(
			(await readFile(join(directory, 'calls.jsonl'), 'utf8')).split('\n')[0],
		) as RecordedCall;
		await expect(readFile(join(first.home, 'auth.json'))).rejects.toThrow();
	});
	it('uses a single deadline across all stages and cleans up a timed-out resume', async () => {
		const { provider, directory } = await fixture('wait');
		await expect(provider.complete({ ...config, timeoutMs: 2000 }, request)).rejects.toThrow(
			/timed out/,
		);
		const calls = (await readFile(join(directory, 'calls.jsonl'), 'utf8'))
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line) as RecordedCall);
		expect(calls).toHaveLength(2);
		await expect(readFile(join(calls[0].home, 'auth.json'))).rejects.toThrow();
	});
	it('cancels a resumed stage and deletes its persisted history', async () => {
		const { provider, directory } = await fixture('wait');
		const controller = new AbortController();
		const completion = provider.complete(config, { ...request, signal: controller.signal });
		const outcome = completion.catch((error: unknown) => error);
		await vi.waitFor(
			async () => {
				const lines = (await readFile(join(directory, 'calls.jsonl'), 'utf8')).trim().split('\n');
				expect(lines).toHaveLength(2);
			},
			{ timeout: 5000 },
		);
		controller.abort();
		expect(await outcome).toMatchObject({ message: 'Local Codex request was cancelled.' });
		const call = JSON.parse(
			(await readFile(join(directory, 'calls.jsonl'), 'utf8')).split('\n')[0],
		) as RecordedCall;
		await expect(readFile(join(call.home, 'auth.json'))).rejects.toThrow();
	});
});
