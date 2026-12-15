import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { waitForClaudeReset } from './claudeReset.js';
import type {
	ModelConfig,
	ModelProvider,
	ModelRequest,
	ModelResponse,
	PlayerSession,
} from './provider.js';

interface ClaudeOutput {
	type: string;
	session_id?: string;
	result?: string;
	is_error?: boolean;
	subtype?: string;
	modelUsage?: Record<string, unknown>;
	usage?: {
		input_tokens: number;
		output_tokens: number;
		cache_creation_input_tokens?: number;
		cache_read_input_tokens?: number;
		fallback_credit?: boolean;
		server_tool_use?: { web_search_requests?: number; web_fetch_requests?: number };
	};
}

function parseResult(output: ClaudeOutput, model: string, start: number): ModelResponse {
	if (output.is_error || output.subtype !== 'success' || typeof output.result !== 'string')
		throw new Error(
			`Local Claude stopped: ${String(output.result ?? output.subtype).slice(0, 1000)}`,
		);
	const models = Object.keys(output.modelUsage ?? {});
	if (models.length !== 1 || models[0] !== model)
		throw new Error('Local Claude returned an unexpected model.');
	// The terminal result reports usage for this request, including cache writes and reads.
	const u = output.usage;
	if (
		u?.fallback_credit ||
		u?.server_tool_use?.web_search_requests ||
		u?.server_tool_use?.web_fetch_requests
	)
		throw new Error('Local Claude reported fallback credit or web tool usage.');
	const answer = output.result.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '');
	let value: unknown = answer;
	try {
		value = JSON.parse(answer);
	} catch {
		// The harness records malformed responses and applies its normal retry policy.
	}
	return {
		value,
		durationMs: Date.now() - start,
		usage: u && {
			inputTokens:
				u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
			outputTokens: u.output_tokens,
			cachedInputTokens: u.cache_read_input_tokens,
		},
	};
}

async function startClaude(executable: string, config: ModelConfig, request: ModelRequest) {
	const cwd = await mkdtemp(join(tmpdir(), 'hanabi-claude-'));
	const env = {
		HOME: process.env.HOME,
		PATH: process.env.PATH,
		USER: process.env.USER,
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
		CLAUDE_CODE_NO_MODEL_FALLBACK: '1',
		CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: '1',
	};
	const cleanup = () => rm(cwd, { recursive: true, force: true });
	try {
		const { stdout } = await promisify(execFile)(executable, ['auth', 'status', '--json'], {
			cwd,
			env,
			signal: request.signal,
			timeout: config.timeoutMs ?? 300_000,
		});
		const auth = JSON.parse(stdout) as {
			loggedIn?: boolean;
			authMethod?: string;
			subscriptionType?: string;
		};
		if (!auth.loggedIn || auth.authMethod !== 'claude.ai' || !auth.subscriptionType)
			throw new Error('Local Claude requires a signed-in Claude subscription.');
		request.signal?.throwIfAborted();
		const child = spawn(
			executable,
			[
				'-p',
				'--model',
				config.model,
				'--effort',
				config.effort,
				'--safe-mode',
				'--restricted',
				'--tools',
				'',
				'--strict-mcp-config',
				'--disable-slash-commands',
				'--no-session-persistence',
				'--input-format',
				'stream-json',
				'--output-format',
				'stream-json',
				'--verbose',
				'--system-prompt',
				request.instructions +
					'\nEach request supplies messages and a responseSchema. Answer the latest message with one JSON object matching its responseSchema.',
			],
			{ cwd, env, stdio: ['pipe', 'pipe', 'ignore'] },
		);
		let failure: Error | undefined;
		const stop = (error: Error) => {
			failure ??= error;
			if (!child.killed && child.pid) child.kill('SIGKILL');
		};
		const checkProcess = () => {
			if (failure) throw failure;
		};
		const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
		child.on('error', stop);
		child.stdin.on('error', stop);
		const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
		lines.on('error', stop);
		const stream = lines[Symbol.asyncIterator]();
		let sessionId: string | undefined;
		return {
			async send(prompt: string, signal?: AbortSignal) {
				signal?.throwIfAborted();
				checkProcess();
				const abort = () => stop(new Error('Local Claude cancelled.'));
				signal?.addEventListener('abort', abort, { once: true });
				const timeout = setTimeout(
					() => stop(new Error('Local Claude timed out.')),
					config.timeoutMs ?? 300_000,
				);
				try {
					const input = { type: 'user', message: { role: 'user', content: prompt } };
					child.stdin.write(JSON.stringify(input) + '\n');
					for (;;) {
						const line = await stream.next();
						checkProcess();
						if (line.done) throw new Error('Local Claude closed before returning a result.');
						const event = JSON.parse(line.value) as ClaudeOutput;
						if (event.type === 'system' && event.subtype === 'compact_boundary')
							throw new Error('Local Claude compacted the game conversation.');
						if (event.type !== 'result') continue;
						if (sessionId && sessionId !== event.session_id)
							throw new Error('Local Claude changed sessions during a game.');
						sessionId = event.session_id;
						return event;
					}
				} finally {
					clearTimeout(timeout);
					signal?.removeEventListener('abort', abort);
				}
			},
			async close() {
				child.kill('SIGKILL');
				await closed;
				await cleanup();
			},
		};
	} catch (error) {
		await cleanup();
		throw error;
	}
}

class ClaudeSession implements PlayerSession {
	private process?: Awaited<ReturnType<typeof startClaude>>;

	constructor(
		private readonly executable: string,
		private readonly config: ModelConfig,
	) {}

	async complete(request: ModelRequest): Promise<ModelResponse> {
		const start = Date.now();
		const ask = async () => {
			// A new process also covers recovered games and retries after a quota wait.
			// Bootstrap those once from the seat's journal, then append only new observations.
			const messages = this.process ? request.messages.slice(-1) : request.messages;
			this.process ??= await startClaude(this.executable, this.config, request);
			try {
				const prompt = JSON.stringify({ messages, responseSchema: request.schema });
				const output = await this.process.send(prompt, request.signal);
				return parseResult(output, this.config.model, start);
			} catch (error) {
				await this.close();
				throw error;
			}
		};
		return process.env.HANABI_WAIT_FOR_CLAUDE_RESET === '1'
			? waitForClaudeReset(ask, request.signal)
			: ask();
	}

	async close() {
		const active = this.process;
		this.process = undefined;
		await active?.close();
	}
}

export class ClaudeProvider implements ModelProvider {
	constructor(private readonly executable = 'claude') {}

	createPlayerSession(config: ModelConfig): PlayerSession {
		return new ClaudeSession(this.executable, config);
	}

	/** Standalone calls, including Dreamer reviews, always start fresh. */
	async complete(config: ModelConfig, request: ModelRequest): Promise<ModelResponse> {
		const session = this.createPlayerSession(config);
		try {
			return await session.complete(request);
		} finally {
			await session.close();
		}
	}
}
