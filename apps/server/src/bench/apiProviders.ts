import type { ModelConfig, ModelProvider, ModelRequest, ModelResponse } from './provider.js';

type JsonObject = Record<string, unknown>;
type ApiVendor = 'openai' | 'anthropic' | 'google';

const NO_TOOLS =
	'Do not use the internet, tools, files, or external sources for any reason. Make decisions only from your own knowledge and the context supplied in this request.';
const KEY_NAMES: Record<ApiVendor, string> = {
	openai: 'OPENAI_API_KEY',
	anthropic: 'ANTHROPIC_API_KEY',
	google: 'GEMINI_API_KEY',
};

function object(value: unknown): JsonObject {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		throw new Error('Provider returned a malformed response object.');
	}
	return value as JsonObject;
}

function list(value: unknown): JsonObject[] {
	if (!Array.isArray(value)) throw new Error('Provider returned malformed response content.');
	return value.map(object);
}

function tokens(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function normalizedUsage(
	inputTokens: number | undefined,
	outputTokens: number | undefined,
	cachedInputTokens: number | undefined,
): ModelResponse['usage'] {
	if (inputTokens === undefined && outputTokens === undefined && cachedInputTokens === undefined)
		return undefined;
	return {
		...(inputTokens === undefined ? {} : { inputTokens }),
		...(outputTokens === undefined ? {} : { outputTokens }),
		...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
	};
}

/** Validate the object/primitive schema used by decisions, reflections, and Dreamer revisions. */
function validateValue(value: unknown, schema: JsonObject): boolean {
	const types = Array.isArray(schema.type) ? schema.type : [schema.type];
	if (
		!types.some((type) =>
			type === 'null'
				? value === null
				: type === 'object'
					? value !== null && typeof value === 'object' && !Array.isArray(value)
					: type === 'string' || type === 'boolean'
						? typeof value === type
						: false,
		)
	)
		return false;
	if (value !== null && typeof value === 'object') {
		const properties = object(schema.properties);
		const record = object(value);
		if (
			!Array.isArray(schema.required) ||
			schema.required.some((key) => typeof key !== 'string' || !Object.hasOwn(record, key))
		)
			return false;
		if (
			schema.additionalProperties === false &&
			Object.keys(record).some((key) => !Object.hasOwn(properties, key))
		)
			return false;
		return Object.entries(record).every(
			([key, entry]) =>
				Object.hasOwn(properties, key) && validateValue(entry, object(properties[key])),
		);
	}
	return true;
}

function structuredValue(text: string, schema: JsonObject): unknown {
	let value: unknown;
	try {
		value = JSON.parse(text) as unknown;
	} catch {
		throw new Error('Provider did not return valid JSON.');
	}
	if (!validateValue(value, schema))
		throw new Error('Provider JSON does not match the requested response schema.');
	return value;
}

function requestBody(vendor: ApiVendor, config: ModelConfig, request: ModelRequest): JsonObject {
	const instructions = `${request.instructions}\n\n${NO_TOOLS}`;
	const maxOutputTokens = config.options?.maxOutputTokens ?? 32_768;
	if (vendor === 'openai') {
		return {
			model: config.model,
			instructions,
			input: request.messages,
			reasoning: { effort: config.effort },
			max_output_tokens: maxOutputTokens,
			store: false,
			tools: [],
			tool_choice: 'none',
			text: {
				format: {
					type: 'json_schema',
					name: 'hanabi_response',
					strict: true,
					schema: request.schema,
				},
				...(config.options?.modelVerbosity === undefined
					? {}
					: { verbosity: config.options.modelVerbosity }),
			},
			...(config.options?.serviceTier === undefined
				? {}
				: { service_tier: config.options.serviceTier }),
		};
	}
	if (vendor === 'anthropic') {
		return {
			model: config.model,
			system: instructions,
			messages: request.messages,
			max_tokens: maxOutputTokens,
			cache_control: { type: 'ephemeral' },
			thinking: { type: 'adaptive' },
			output_config: {
				effort: config.effort,
				format: { type: 'json_schema', schema: request.schema },
			},
		};
	}
	return {
		systemInstruction: { parts: [{ text: instructions }] },
		contents: request.messages.map((message) => ({
			role: message.role === 'assistant' ? 'model' : 'user',
			parts: [{ text: message.content }],
		})),
		generationConfig: {
			maxOutputTokens,
			candidateCount: 1,
			responseMimeType: 'application/json',
			responseJsonSchema: request.schema,
			thinkingConfig: { thinkingLevel: config.effort.toUpperCase(), includeThoughts: false },
		},
	};
}

function parseResponse(
	vendor: ApiVendor,
	response: JsonObject,
): { text: string; usage?: ModelResponse['usage'] } {
	if (vendor === 'openai') {
		if (response.status !== 'completed')
			throw new Error('OpenAI response was incomplete or failed.');
		const output = list(response.output);
		if (output.some((item) => item.type !== 'reasoning' && item.type !== 'message'))
			throw new Error('OpenAI attempted prohibited tool activity.');
		const content = output
			.filter((item) => item.type === 'message')
			.flatMap((item) => list(item.content));
		if (content.some((item) => item.type === 'refusal'))
			throw new Error('OpenAI refused the request.');
		if (content.some((item) => item.type !== 'output_text' || typeof item.text !== 'string'))
			throw new Error('OpenAI returned unsupported content.');
		const usage = response.usage == null ? {} : object(response.usage);
		const details = usage.input_tokens_details == null ? {} : object(usage.input_tokens_details);
		return {
			text: content.map((item) => item.text).join(''),
			usage: normalizedUsage(
				tokens(usage.input_tokens),
				tokens(usage.output_tokens),
				tokens(details.cached_tokens),
			),
		};
	}
	if (vendor === 'anthropic') {
		if (response.stop_reason === 'refusal') throw new Error('Anthropic refused the request.');
		if (response.stop_reason !== 'end_turn')
			throw new Error('Anthropic response was incomplete or attempted prohibited tool activity.');
		const content = list(response.content);
		if (
			content.some((item) => !['text', 'thinking', 'redacted_thinking'].includes(String(item.type)))
		)
			throw new Error('Anthropic returned unsupported content or prohibited tool activity.');
		const text = content.filter((item) => item.type === 'text');
		if (text.some((item) => typeof item.text !== 'string'))
			throw new Error('Anthropic returned malformed text.');
		const usage = response.usage == null ? {} : object(response.usage);
		const input = tokens(usage.input_tokens);
		const cached = tokens(usage.cache_read_input_tokens);
		const written = tokens(usage.cache_creation_input_tokens);
		// Claude's input_tokens excludes cache reads and writes. Our input total includes both.
		return {
			text: text.map((item) => item.text).join(''),
			usage: normalizedUsage(
				input === undefined ? undefined : input + (cached ?? 0) + (written ?? 0),
				tokens(usage.output_tokens),
				cached,
			),
		};
	}
	if (response.promptFeedback != null && object(response.promptFeedback).blockReason)
		throw new Error('Google blocked the request.');
	const candidates = list(response.candidates);
	if (candidates.length !== 1 || candidates[0].finishReason !== 'STOP')
		throw new Error('Google response was blocked or incomplete.');
	const parts = list(object(candidates[0].content).parts);
	if (
		parts.some(
			(part) =>
				typeof part.text !== 'string' ||
				Object.hasOwn(part, 'functionCall') ||
				Object.hasOwn(part, 'executableCode') ||
				Object.hasOwn(part, 'codeExecutionResult'),
		)
	)
		throw new Error('Google returned unsupported content or prohibited tool activity.');
	if (candidates[0].groundingMetadata || candidates[0].urlContextMetadata)
		throw new Error('Google returned prohibited external grounding.');
	const usage = response.usageMetadata == null ? {} : object(response.usageMetadata);
	const output = tokens(usage.candidatesTokenCount);
	// Gemini reports thinking separately from candidate text; both consume output tokens.
	return {
		text: parts
			.filter((part) => !part.thought)
			.map((part) => part.text)
			.join(''),
		usage: normalizedUsage(
			tokens(usage.promptTokenCount),
			output === undefined ? undefined : output + (tokens(usage.thoughtsTokenCount) ?? 0),
			tokens(usage.cachedContentTokenCount),
		),
	};
}

/** Stateless official API calls: all context is supplied, and no execution/search tools are offered. */
export class ApiProvider implements ModelProvider {
	constructor(
		private readonly fetchImpl: typeof fetch = globalThis.fetch,
		private readonly environment: NodeJS.ProcessEnv = process.env,
	) {}

	async complete(config: ModelConfig, request: ModelRequest): Promise<ModelResponse> {
		if (
			config.provider !== 'openai' &&
			config.provider !== 'anthropic' &&
			config.provider !== 'google'
		)
			throw new Error('ApiProvider requires an API vendor.');
		const vendor = config.provider;
		const keyName = KEY_NAMES[vendor];
		const key =
			this.environment[keyName] ??
			(vendor === 'google' ? this.environment.GOOGLE_API_KEY : undefined);
		if (!key?.trim())
			throw new Error(
				`${vendor} requires ${keyName}${vendor === 'google' ? ' (or GOOGLE_API_KEY)' : ''}.`,
			);
		if (request.signal?.aborted) throw new Error(`${vendor} request cancelled.`);
		const endpoint =
			vendor === 'openai'
				? 'https://api.openai.com/v1/responses'
				: vendor === 'anthropic'
					? 'https://api.anthropic.com/v1/messages'
					: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.model)}:generateContent`;
		const headers: Record<string, string> = { 'content-type': 'application/json' };
		if (vendor === 'openai') headers.authorization = `Bearer ${key}`;
		else if (vendor === 'anthropic') {
			headers['x-api-key'] = key;
			headers['anthropic-version'] = '2023-06-01';
		} else headers['x-goog-api-key'] = key;
		const controller = new AbortController();
		const timeoutMs = config.timeoutMs ?? 300_000;
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		const cancel = () => controller.abort();
		request.signal?.addEventListener('abort', cancel, { once: true });
		const started = Date.now();
		try {
			let response: Response;
			let body: unknown;
			try {
				response = await this.fetchImpl(endpoint, {
					method: 'POST',
					headers,
					body: JSON.stringify(requestBody(vendor, config, request)),
					signal: controller.signal,
					redirect: 'error',
				});
			} catch {
				// Never propagate transport errors: some clients include request headers or URLs.
				throw new Error(
					controller.signal.aborted
						? `${vendor} request ${request.signal?.aborted ? 'cancelled' : `timed out after ${timeoutMs}ms`}.`
						: `${vendor} transport failed.`,
				);
			}
			if (!response.ok)
				throw new Error(
					`${vendor} API returned HTTP ${response.status}. Check the model, effort, credentials, and account limits.`,
				);
			try {
				body = await response.json();
			} catch {
				throw new Error(
					controller.signal.aborted
						? `${vendor} response interrupted or timed out.`
						: `${vendor} API returned invalid JSON.`,
				);
			}
			const parsed = parseResponse(vendor, object(body));
			return {
				value: structuredValue(parsed.text, request.schema),
				...(parsed.usage === undefined ? {} : { usage: parsed.usage }),
				durationMs: Date.now() - started,
			};
		} finally {
			clearTimeout(timer);
			request.signal?.removeEventListener('abort', cancel);
		}
	}
}
