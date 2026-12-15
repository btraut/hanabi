import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiProvider } from './apiProviders.js';
import type { ModelConfig, ModelRequest } from './provider.js';

const schema = {
	type: 'object',
	properties: { reflection: { type: 'string' } },
	required: ['reflection'],
	additionalProperties: false,
};
const request: ModelRequest = {
	instructions: 'Play Hanabi.',
	messages: [
		{ role: 'user', content: 'Board' },
		{ role: 'assistant', content: 'Earlier response' },
		{ role: 'user', content: 'Reflect' },
	],
	schema,
};
const json = JSON.stringify({ reflection: 'A clue meant play.' });
const keys = {
	OPENAI_API_KEY: 'openai-test-secret',
	ANTHROPIC_API_KEY: 'anthropic-test-secret',
	GEMINI_API_KEY: 'google-test-secret',
};
const model = (provider: ModelConfig['provider']): ModelConfig => ({
	provider,
	model: `${provider}-test-model`,
	effort: 'high',
	timeoutMs: 1000,
});
const replies = {
	openai: {
		status: 'completed',
		output: [
			{ type: 'reasoning' },
			{ type: 'message', content: [{ type: 'output_text', text: json }] },
		],
		usage: { input_tokens: 120, output_tokens: 70, input_tokens_details: { cached_tokens: 100 } },
	},
	anthropic: {
		stop_reason: 'end_turn',
		content: [
			{ type: 'thinking', thinking: 'Private' },
			{ type: 'text', text: json },
		],
		usage: {
			input_tokens: 20,
			output_tokens: 70,
			cache_read_input_tokens: 100,
			cache_creation_input_tokens: 40,
		},
	},
	google: {
		candidates: [{ finishReason: 'STOP', content: { parts: [{ text: json }] } }],
		usageMetadata: {
			promptTokenCount: 120,
			candidatesTokenCount: 30,
			thoughtsTokenCount: 40,
			cachedContentTokenCount: 100,
		},
	},
};

function setup(value: unknown, environment: NodeJS.ProcessEnv = keys) {
	const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(value)));
	return { fetcher, provider: new ApiProvider(fetcher, environment) };
}

function sentBody(init: RequestInit | undefined): Record<string, unknown> {
	if (typeof init?.body !== 'string') throw new Error('Expected JSON request body.');
	return JSON.parse(init.body) as Record<string, unknown>;
}

afterEach(() => vi.useRealTimers());

describe('official API adapters', () => {
	it('sends OpenAI strict JSON without tools, preserves all chat context, and counts cached inputs once', async () => {
		const { provider, fetcher } = setup(replies.openai);
		const result = await provider.complete(
			{
				...model('openai'),
				options: { maxOutputTokens: 64000, serviceTier: 'priority', modelVerbosity: 'high' },
			},
			request,
		);
		expect(result.value).toEqual(JSON.parse(json));
		expect(result.usage).toEqual({ inputTokens: 120, outputTokens: 70, cachedInputTokens: 100 });
		const [url, init] = fetcher.mock.calls[0];
		expect(url).toBe('https://api.openai.com/v1/responses');
		expect(init?.headers).toMatchObject({ authorization: `Bearer ${keys.OPENAI_API_KEY}` });
		const body = sentBody(init);
		expect(body).toMatchObject({
			input: request.messages,
			reasoning: { effort: 'high' },
			max_output_tokens: 64000,
			store: false,
			tools: [],
			tool_choice: 'none',
			service_tier: 'priority',
			text: { format: { type: 'json_schema', strict: true, schema }, verbosity: 'high' },
		});
		expect(body.instructions).toContain('Do not use the internet');
		expect(init?.redirect).toBe('error');
	});

	it('sends Claude adaptive effort and structured output; adds cache creation/read tokens to input', async () => {
		const { provider, fetcher } = setup(replies.anthropic);
		const result = await provider.complete(model('anthropic'), request);
		expect(result.usage).toEqual({ inputTokens: 160, outputTokens: 70, cachedInputTokens: 100 });
		const [url, init] = fetcher.mock.calls[0];
		expect(url).toBe('https://api.anthropic.com/v1/messages');
		expect(init?.headers).toMatchObject({
			'x-api-key': keys.ANTHROPIC_API_KEY,
			'anthropic-version': '2023-06-01',
		});
		const body = sentBody(init);
		expect(body).toMatchObject({
			messages: request.messages,
			max_tokens: 32768,
			cache_control: { type: 'ephemeral' },
			thinking: { type: 'adaptive' },
			output_config: { effort: 'high', format: { type: 'json_schema', schema } },
		});
		expect(body.tools).toBeUndefined();
		expect(body.system).toContain('Do not use the internet');
	});

	it('sends Gemini native thinking level, schema, and model roles; includes thinking in output usage', async () => {
		const { provider, fetcher } = setup(replies.google);
		const result = await provider.complete(model('google'), request);
		expect(result.usage).toEqual({ inputTokens: 120, outputTokens: 70, cachedInputTokens: 100 });
		const [url, init] = fetcher.mock.calls[0];
		expect(url).toBe(
			'https://generativelanguage.googleapis.com/v1beta/models/google-test-model:generateContent',
		);
		expect(url).not.toContain(keys.GEMINI_API_KEY);
		expect(init?.headers).toMatchObject({ 'x-goog-api-key': keys.GEMINI_API_KEY });
		const body = sentBody(init);
		expect(body.contents).toMatchObject([{ role: 'user' }, { role: 'model' }, { role: 'user' }]);
		expect(body.generationConfig).toMatchObject({
			responseMimeType: 'application/json',
			responseJsonSchema: schema,
			thinkingConfig: { thinkingLevel: 'HIGH', includeThoughts: false },
		});
		expect(body.tools).toBeUndefined();
		expect(body.systemInstruction).toMatchObject({
			parts: [{ text: expect.stringContaining('Do not use the internet') as unknown }],
		});
	});

	it('accepts the Google environment key alias', async () => {
		const { provider, fetcher } = setup(replies.google, { GOOGLE_API_KEY: 'alias' });
		await provider.complete(model('google'), request);
		expect(fetcher.mock.calls[0][1]?.headers).toMatchObject({ 'x-goog-api-key': 'alias' });
	});

	it.each(['openai', 'anthropic', 'google'] as const)(
		'fails missing %s credentials before making a request',
		async (vendor) => {
			const { provider, fetcher } = setup(replies[vendor], {});
			await expect(provider.complete(model(vendor), request)).rejects.toThrow('requires');
			expect(fetcher).not.toHaveBeenCalled();
		},
	);

	it.each([
		['openai', { ...replies.openai, status: 'incomplete' }, 'incomplete'],
		['openai', { ...replies.openai, output: [{ type: 'web_search_call' }] }, 'prohibited'],
		[
			'openai',
			{ ...replies.openai, output: [{ type: 'message', content: [{ type: 'refusal' }] }] },
			'refused',
		],
		['anthropic', { ...replies.anthropic, stop_reason: 'max_tokens' }, 'incomplete'],
		['anthropic', { ...replies.anthropic, stop_reason: 'refusal' }, 'refused'],
		['anthropic', { ...replies.anthropic, content: [{ type: 'server_tool_use' }] }, 'prohibited'],
		['google', { promptFeedback: { blockReason: 'SAFETY' } }, 'blocked'],
		['google', { candidates: [{ finishReason: 'MAX_TOKENS' }] }, 'incomplete'],
		[
			'google',
			{ candidates: [{ finishReason: 'STOP', content: { parts: [{ functionCall: {} }] } }] },
			'prohibited',
		],
		[
			'google',
			{ candidates: [{ ...replies.google.candidates[0], groundingMetadata: {} }] },
			'prohibited',
		],
	] as const)('rejects %s response: %j', async (vendor, reply, error) => {
		await expect(setup(reply).provider.complete(model(vendor), request)).rejects.toThrow(error);
	});

	it.each(['not JSON', '{}', '{"reflection":42}', '{"reflection":"ok","extra":"hidden"}'])(
		'validates structured output locally: %s',
		async (text) => {
			const reply = { ...replies.anthropic, content: [{ type: 'text', text }] };
			await expect(setup(reply).provider.complete(model('anthropic'), request)).rejects.toThrow(
				/JSON|schema/,
			);
		},
	);

	it('validates nullable Dreamer conventions', async () => {
		const reply = {
			...replies.anthropic,
			content: [{ type: 'text', text: '{"changed":false,"conventions":null}' }],
		};
		const result = await setup(reply).provider.complete(model('anthropic'), {
			...request,
			schema: {
				type: 'object',
				properties: { changed: { type: 'boolean' }, conventions: { type: ['string', 'null'] } },
				required: ['changed', 'conventions'],
				additionalProperties: false,
			},
		});
		expect(result.value).toEqual({ changed: false, conventions: null });
	});

	it('does not invent zero usage when the API omits it', async () => {
		const { usage: _usage, ...reply } = replies.openai;
		expect((await setup(reply).provider.complete(model('openai'), request)).usage).toBeUndefined();
	});

	it('does not leak response bodies, headers, credentials, or transport details on errors', async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(new Response(`sensitive ${keys.OPENAI_API_KEY}`, { status: 401 }))
			.mockRejectedValueOnce(new Error(`failed Authorization: ${keys.OPENAI_API_KEY}`));
		const provider = new ApiProvider(fetcher, keys);
		await expect(provider.complete(model('openai'), request)).rejects.toThrow(
			/^openai API returned HTTP 401\. Check the model, effort, credentials, and account limits\.$/,
		);
		await expect(provider.complete(model('openai'), request)).rejects.toThrow(
			/^openai transport failed\.$/,
		);
	});

	it('cancels before starting a request without exposing an arbitrary abort reason', async () => {
		const { provider, fetcher } = setup(replies.openai);
		await expect(
			provider.complete(model('openai'), {
				...request,
				signal: AbortSignal.abort(keys.OPENAI_API_KEY),
			}),
		).rejects.toThrow(/^openai request cancelled\.$/);
		expect(fetcher).not.toHaveBeenCalled();
	});

	it.each(['timeout', 'caller'] as const)(
		'aborts HTTP on %s and cleans up its timer',
		async (source) => {
			vi.useFakeTimers();
			const fetcher = vi
				.fn<typeof fetch>()
				.mockImplementation(
					(_url, init) =>
						new Promise((_resolve, reject) =>
							init?.signal?.addEventListener(
								'abort',
								() => reject(new Error('secret transport details')),
								{ once: true },
							),
						),
				);
			const controller = new AbortController();
			const result = new ApiProvider(fetcher, keys).complete(model('openai'), {
				...request,
				signal: controller.signal,
			});
			const assertion = expect(result).rejects.toThrow(
				source === 'timeout' ? 'timed out after 1000ms' : 'cancelled',
			);
			if (source === 'timeout') await vi.advanceTimersByTimeAsync(1000);
			else controller.abort();
			await assertion;
			expect(vi.getTimerCount()).toBe(0);
		},
	);
});
