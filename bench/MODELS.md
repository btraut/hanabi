# Hanabi Bench model roster

[`benchmark.json`](benchmark.json) is the editable candidate roster, not a claim that every account can access every model. Each row defines a homogeneous team: three players and its Dreamer use the same provider, model, effort, and options. The initial roster spans GPT, Claude, and Gemini families, with local Codex entries for subscription-backed experiments. API IDs and interfaces were checked against vendor documentation on December 6, 2026; API availability still depends on account access and quota.

| Family | Model             | Provider    | Model ID            | Initial effort |
| ------ | ----------------- | ----------- | ------------------- | -------------- |
| GPT    | GPT 6 Luna        | Local Codex | `gpt-6-luna`        | `high`         |
| GPT    | GPT 6.1 Terra     | Local Codex | `gpt-6.1-terra`     | `high`         |
| GPT    | GPT 6.1 Sol       | Local Codex | `gpt-6.1-sol`       | `high`         |
| GPT    | GPT 6.2 Sol       | Local Codex | `gpt-6.2-sol`       | `high`         |
| GPT    | GPT 6.2 Astra     | Local Codex | `gpt-6.2-astra`     | `high`         |
| GPT    | GPT 6.3 Astra     | Local Codex | `gpt-6.3-astra`     | `high`         |
| Claude | Claude Opus 5.5   | Claude Code | `claude-opus-5-5`   | `high`         |
| Claude | Claude Sonnet 5.5 | Claude Code | `claude-sonnet-5-5` | `high`         |
| Claude | Claude Haiku 5.5  | Claude Code | `claude-haiku-5-5`  | `high`         |
| Gemini | Gemini 4 Carbon   | Google API  | `gemini-4-carbon`   | `high`         |
| Gemini | Gemini 4 Neon     | Google API  | `gemini-4-neon`     | `high`         |
| Gemini | Gemini 4 Hydrogen | Google API  | `gemini-4-hydrogen` | `high`         |

The current local comparison selects GPT 6 Luna, GPT 6.1 Terra, GPT 6.2 Sol, and GPT 6.2 Astra at `high` effort. These four configurations use local Codex and its existing login. Each model has 120 scheduled games and 100 Dreamer reviews, totaling 480 games and 400 reviews. No effort sweep is scheduled.

The same word `high` does **not** mean equal compute across vendors. Compare scores alongside token usage and elapsed time. Add effort sweeps as separate roster entries with unique IDs. Local Codex and API runs are distinct execution environments and should remain labeled separately in published results.

## Native effort controls

Configurations using the OpenAI API send `reasoning.effort` unchanged through the [Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create). Supported values depend on the model; the [Sol 6.2](https://developers.openai.com/api/docs/models/gpt-6.2-sol) and [Astra 6.2](https://developers.openai.com/api/docs/models/gpt-6.2-astra) pages explicitly exclude `none`. The adapter uses strict JSON schema output and disables tools.

The benchmark Claude entries use local Claude Code with the configured model and effort. For explicit Anthropic API configurations, the adapter sends `output_config.effort` and `thinking: {"type":"adaptive"}`. The current Opus, Sonnet, and Haiku 5.5 models support `low`, `medium`, `high`, `xhigh`, and `max`; IDs are listed in the [model overview](https://platform.claude.com/docs/en/models/overview), with native settings explained in [effort](https://platform.claude.com/docs/en/build-with-claude/effort) and [thinking](https://platform.claude.com/docs/en/build-with-claude/thinking). Responses use [`output_config.format`](https://platform.claude.com/docs/en/build-with-claude/structured-outputs) without tool definitions. [Automatic ephemeral caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) reuses supplied prompt prefixes.

Google entries send the corresponding uppercase `thinkingLevel` through [`generateContent`](https://aistudio.google.com/api-reference/generate-content), with `responseJsonSchema` and no tools or search grounding. Carbon supports `low`, `medium`, and `high`; Neon and Hydrogen additionally support `xhigh`. Gemini 4 does not support `minimal`. See the [model catalog](https://aistudio.google.com/docs/models) and [thinking levels](https://aistudio.google.com/docs/thinking#thinking-levels). The adapter targets models with native thinking levels; legacy numeric thinking-budget configuration is not implemented.

## Credentials and accounting

Local Codex uses the installed CLI's existing login. API providers read `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `GEMINI_API_KEY` (`GOOGLE_API_KEY` also works) from the environment. Keys cannot be supplied inside benchmark configuration and are not written to artifacts. API model IDs must be explicit. The default API output cap is 32,768 tokens, configurable with `options.maxOutputTokens`; OpenAI additionally accepts `options.modelVerbosity` and `options.serviceTier`. The roster sets a 15-minute timeout per request.

Input totals include cached input exactly once. Anthropic cache reads and cache creation tokens are added to its uncached input counter. Google thinking tokens are added to candidate output tokens; OpenAI and Anthropic output counters already include reasoning. Missing usage remains unknown. These are token measurements, not billing estimates: cache writes, cache reads, model pricing, and subscription quotas differ. Failed requests can consume quota even when no usable response or usage reaches the harness.

Adapters are covered by mocked HTTP tests for request formats, response validation, usage, refusal, truncation, cancellation, timeout, and credential-safe errors. No paid API calls are needed for those tests. Model availability and live API compatibility must be checked with the credentials used for an actual experiment.
