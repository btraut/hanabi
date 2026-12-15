import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeProvider } from './claudeProvider.js';
import { parseConfig } from './config.js';
import { runGame } from './run.js';
import type { ModelConfig, ModelRequest } from './provider.js';

const model: ModelConfig = { provider: 'claude', model: 'claude-haiku-5-5', effort: 'high' };
const directories: string[] = [];

interface Input {
	dir: string;
	player: string;
	messages: number;
	opportunity: string;
	correction: boolean;
}

async function fixture() {
	const root = await mkdtemp(join(tmpdir(), 'bench-stream-test-'));
	directories.push(root);
	const executable = join(root, 'claude');
	const journal = join(root, 'inputs.jsonl');
	await writeFile(
		executable,
		`#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'auth') {
 console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',subscriptionType:'pro'}));
 process.exit(0);
}
for (const flag of ['--no-session-persistence','--safe-mode','--restricted','--strict-mcp-config','--disable-slash-commands','--tools']) {
 if (!args.includes(flag)) process.exit(1);
}
if (args[args.indexOf('--tools')+1] !== '' || process.env.ANTHROPIC_API_KEY) process.exit(2);
let count = 0;
const send = data => console.log(JSON.stringify(data));
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const {messages,responseSchema} = JSON.parse(JSON.parse(line).message.content);
 const {observation,opportunity,correction} = JSON.parse(messages.at(-1).content);
 fs.appendFileSync(${JSON.stringify(journal)}, JSON.stringify({
  dir:process.cwd(),player:observation.playerId,messages:messages.length,opportunity,correction:!!correction
 })+'\\n');
 if (opportunity === 'hang') return;
 send({type:'system',subtype:'init'});
 send({type:'assistant',message:{usage:{output_tokens:1000}}});
 const result = 'actionId' in responseSchema.properties
  ? {actionId:count===0?'invalid':observation.legalActions.find(a=>a.action.type==='play').id,explanation:'play'}
  : {reflection:'observed'};
 send({type:'result',session_id:String(process.pid),subtype:'success',result:JSON.stringify(result),
  modelUsage:{'claude-haiku-5-5':{}},usage:{input_tokens:2,cache_creation_input_tokens:3,
  cache_read_input_tokens:count++ ? 10 : 0,output_tokens:7}});
});
`,
		{ mode: 0o700 },
	);
	const inputs = async () =>
		(await readFile(journal, 'utf8'))
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line) as Input);
	return { root, inputs, provider: new ClaudeProvider(executable) };
}

afterEach(async () => {
	await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('Claude Code in-memory player sessions', () => {
	it('keeps a process per seat and game, including corrections, and counts each result once', async () => {
		const { root, inputs, provider } = await fixture();
		const config = await parseConfig({ players: [model, model, model] });
		const games = await Promise.all(
			['a', 'b'].map((seed) => runGame({ config, provider, seed, directory: join(root, seed) })),
		);
		const records = await inputs();
		const dirs = new Set(records.map((row) => row.dir));
		expect(dirs.size).toBe(6);
		for (const dir of dirs) {
			const rows = records.filter((row) => row.dir === dir);
			expect(new Set(rows.map((row) => row.player)).size).toBe(1);
			expect(rows.every((row) => row.messages === 1)).toBe(true);
			expect(rows.slice(0, 3)).toMatchObject([
				{ opportunity: 'turn' },
				{ opportunity: 'turn', correction: true },
				{ opportunity: 'result' },
			]);
			expect(existsSync(dir)).toBe(false);
		}
		for (const result of games) {
			expect(result.status).toBe('completed');
			expect(result.usage).toEqual({
				inputTokens: result.calls * 5 + (result.calls - 3) * 10,
				cachedInputTokens: (result.calls - 3) * 10,
				outputTokens: result.calls * 7,
			});
		}
	});

	it('bootstraps recovered history once and isolates standalone reviews', async () => {
		const { provider, inputs } = await fixture();
		const message = {
			role: 'user' as const,
			content: JSON.stringify({ observation: { playerId: 'one' }, opportunity: 'result' }),
		};
		const request: ModelRequest = {
			instructions: 'game',
			messages: [message, { role: 'assistant', content: '{}' }, message],
			schema: { properties: { reflection: {} } },
		};
		const session = provider.createPlayerSession(model);
		try {
			await session.complete(request);
			await session.complete({
				...request,
				messages: [...request.messages, { role: 'assistant', content: '{}' }, message],
			});
		} finally {
			await session.close();
		}
		await provider.complete(model, request);
		await provider.complete(model, request);
		const rows = await inputs();
		expect(rows.map((row) => row.messages)).toEqual([3, 1, 3, 3]);
		expect(new Set(rows.map((row) => row.dir)).size).toBe(3);
		expect(rows.every((row) => !existsSync(row.dir))).toBe(true);
	});

	it('terminates a stalled player and cleans up its working directory', async () => {
		const { provider, inputs } = await fixture();
		const session = provider.createPlayerSession({ ...model, timeoutMs: 1000 });
		await expect(
			session.complete({
				instructions: 'game',
				schema: {},
				messages: [
					{
						role: 'user',
						content: JSON.stringify({ observation: { playerId: 'one' }, opportunity: 'hang' }),
					},
				],
			}),
		).rejects.toThrow('timed out');
		expect(existsSync((await inputs())[0].dir)).toBe(false);
	});
});
