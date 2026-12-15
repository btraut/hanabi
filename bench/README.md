# Hanabi Bench

Run headless Hanabi games, compare models on the same deals, and test how shared conventions evolve across games. The CLI uses the game's shared rules and replay viewer. It runs independently of the web server, database, and Redis.

## Set up a new computer

Use the Node and pnpm versions in [`.tool-versions`](../.tool-versions). With mise, run `mise install` at the repository root. Install the locked dependencies and play a scripted game offline.

```sh
pnpm install --frozen-lockfile
pnpm bench run --config bench/configs/scripted.json --seed smoke
pnpm bench suite --model gpt-6-luna-high --dry-run
```

The scripted player can score zero. The dry run checks the 120-game schedule without contacting a model. Run `pnpm test:bench` for the CLI, viewer, and export tests. Use `pnpm build:review` and `pnpm build:archive` to build the two viewers independently.

Run commands from the repository root after `pnpm install`. Local Codex runs require a file-backed Codex login. The harness finds `codex` on `PATH`, then checks the macOS ChatGPT app bundle in `/Applications` and `~/Applications`. Set `HANABI_CODEX_PATH` to select an executable explicitly; an invalid override fails without falling back. A saved app login works without installing a separate CLI. For a CLI installation, use `codex login`. The local adapter was verified with Codex CLI `0.166.0-alpha.6` and `0.167.0-alpha.3.2`; it requires `exec --ignore-user-config`, structured output, and `debug models --bundled`. Unsupported CLI versions or model IDs fail explicitly.

## Run the cross-model benchmark

The [v2 protocol](PROTOCOL.md) runs 120 games per model: ten rules-only games, ten games with frozen shared conventions, and ten independent ten-game self-improvement trials. The seed matrix, exact convention document, and editable provider/model/effort roster live in [benchmark.json](benchmark.json).

```sh
pnpm bench suite --model gpt-6-luna-high --concurrency 2 --out .context/hanabi-bench/luna-high-v2
pnpm bench suite --resume .context/hanabi-bench/luna-high-v2 --concurrency 2
```

`--concurrency N` runs up to N independent trials simultaneously (default 1). For example, `hanabi-bench suite --resume .context/hanabi-bench/luna-high-v2 --concurrency 4` uses four workers across the saved schedule. Each self-improvement trial keeps its ten games and Dreamer reviews sequential; conventions never cross trials. Concurrency can change on resume without changing frozen inputs. A suite keeps one writer lock and serializes checkpoints. A pause or trial failure stops new work and lets active trials finish; an interrupt cancels active calls and retains their artifacts.

Repeat `--model ID` to select several models. Explicit selection prevents an accidental launch of the entire roster. Each run freezes its inputs, checkpoints progress, preserves versioned conventions, and exports an intermediate `public-results.json`. The website export publishes completed-game metrics only; execution failures and retry details remain in local artifacts. The final self-improvement game shares its deck with both baseline conditions; the final Dreamer revision is archived without an extra evaluation game.

For an infrastructure interruption during a self-improvement game, use `hanabi-bench suite --resume PATH --recover-interrupted --concurrency 4`. This retains every completed game and Dreamer revision, then retries the unfinished game on its original seed and convention version. The old attempt stays immutable; the new attempt records which completed iterations it inherited. Token totals count inherited work once and include interrupted calls. Recovery also handles a local Claude interruption that explicitly requires a fresh session. It never replays a completed game and cannot be combined with `--retry-failed`.

Local Claude reviews accept a dangling comma or empty unfinished key at the end of a response and ignore unused null fields. All three required fields still undergo validation. A malformed review gets up to three attempts on the same game. Each rejected response is saved and its token usage counted. For a saved review that failed validation, `--recover-interrupted` can adopt a complete revision after the same checks without another model call. Missing or ambiguous revisions remain failed.

For a Claude subscription limit during a rules-only or fixed-convention game, use `hanabi-bench suite --resume PATH --recover-interrupted` after the reset. The harness reconstructs the board and each player's conversation from the saved responses, verifies the interrupted request, and continues with that request. Token totals count each actual provider call once, including earlier attempts.

Ordinary `suite --resume` preserves failed and completed jobs and continues pending ones. Add `--retry-failed` to explicitly retry execution failures with the same frozen seed and configuration. Completed losses are never retried. Self-improvement retries restart the entire trial with empty conventions. `suite-state.json` retains archived attempt outcomes, errors, usage, and artifact paths. Original directories stay under `jobs/`; retry directories are `attempts/<model>/<category>/<trial>/0001`, then `0002`, and so on. Official scores use the current attempt; token accounting includes every attempt.

To pause without interrupting the active game or self-improvement trial, create `.pause-requested` inside the suite directory. The runner consumes it before scheduling more work, drains all active jobs, and leaves remaining jobs pending for an explicit resume.

## Published results

[The benchmark results](results/bench-data.json) contain the public scores, learning curves, and token totals. When updating the site, commit and push the matching `bench-data.json` and any related code changes to `btraut/hanabi`. Verify that the published download matches the committed data. Keep raw run directories, provider responses, and credentials out of Git.

## Combine results from multiple computers

Give each run a unique directory under the Git-ignored `.context/hanabi-bench/` folder. Transfer the completed directory privately to the publishing machine for [replay export](#published-game-archive). Summary exports need only each run's `public-results.json`. Keep raw conversations and provider logs local when sharing scores alone.

Supply every run to include in the website build, with each model ID represented once. The exporter checks that the rules, seeds, and shared conventions match.

```sh
node bench/export-site-data.mjs .context/hanabi-bench/luna-high-v2 PATH_TO_SITE_DIST
```

The site must already contain `bench-data.json` for the matching protocol. The export replaces its data and results download with completed-game averages, perfect rates, confidence intervals, learning curves, and reported token usage. It excludes local execution-error counters, attempt histories, prompts, and private logs. Missing games are shown as incomplete coverage, not zero scores.

## Run one game and revise conventions

```sh
hanabi-bench climb --games=1
```

A fresh default climb starts with empty conventions. Three local-Codex Sol/high players play one base game, then the Dreamer can write the first shared conventions. Each run writes a new directory under `.context/hanabi-bench/` in the current directory and prints its path. The revised document is saved in `versions/`; the explanation is in `iterations/0000/explanation.md`. If the Dreamer chooses no change, the existing version remains active. The starter conventions file is never overwritten.

Continue that same convention lineage with `hanabi-bench climb --resume PATH --games=1`. Running without `--resume` starts a fresh lineage. Always pass `--games=1` for a single-game test; the default is fifty.

The executable lives at `scripts/hanabi-bench.mjs`. After installing dependencies, add a shortcut from the repository root (with `~/.local/bin` on your `PATH`):

```sh
mkdir -p "$HOME/.local/bin"
ln -s "$PWD/scripts/hanabi-bench.mjs" "$HOME/.local/bin/hanabi-bench"
```

The shortcut uses this checkout's dependencies while resolving output and config paths from your working directory. `pnpm bench climb --games=1` also works from the repository root without installing a shortcut.

## Play and inspect the rules

```sh
pnpm bench play --players 3 --rules 5-color --seed example
pnpm bench rules --players 3 --rules rainbow-black-powder
pnpm bench play --json --seed example
```

Human play accepts a listed action ID, `play card-1`, `discard card-1`, or `clue player-2 blue` (a number also works). Type `quit` to stop. JSON play accepts one object per line, such as `{"playerId":"player-1","actionId":"action-0"}`, and emits rules, observations, errors, and completion as JSON lines. Use `pnpm --silent bench ...` to suppress pnpm's script banner when piping output. The operator controls every seat; each displayed observation is restricted to the current player's view. Model runs isolate each seat's inputs separately.

Hands remain in acquisition order, oldest to newest. Cards cannot be rearranged, and observations contain no positions or layouts. Playing or discarding removes that card without changing the remaining order; replacement cards are appended on the right.

All five game variants and two through five players are supported. The benchmark defaults to three-player `5-color` with fixed seat order and normal game endings. Critical-card discards or misplays do not end the game; play continues until the final-round countdown expires, all lives are lost, or the fireworks are complete. `play` and `rules` accept `--critical-game-over` to opt into immediate critical-card endings. Rule text describes exact engine behavior, including scoring after lost lives and Black Powder penalties. Private logs do not create an in-game communication channel.

Claude benchmark entries use local Claude Code (provider `claude`). Sign in with your Claude subscription and turn off usage credits in Claude for subscription-only runs. Each seat keeps a private, in-memory Claude process for one game. The harness sends each new observation or correction once so Claude can reuse the conversation prefix. Each Dreamer review starts a fresh process. All sessions have tools disabled.

The private journal records the full conversation for recovery. After a quota interruption, a replacement process receives that seat’s history once and continues with the pending request. Reported input tokens include cache reads and writes. The `cachedInputTokens` counter measures reads only.

To let one worker continue across five-hour usage windows, run

```sh
HANABI_WAIT_FOR_CLAUDE_RESET=1 pnpm bench suite --model claude-haiku-5-5-high --out .context/hanabi-bench/haiku-high-v2 --concurrency 1
```

When Claude reports a five-hour reset time, the worker holds the pending request and retries it once a minute after the reset. Other provider errors stop the trial and preserve the game artifacts.

## Run one model game

```sh
pnpm bench run --config bench/configs/sol-high.json --seed example --out .context/hanabi-bench/my-game
pnpm bench replay .context/hanabi-bench/my-game/transcript.json
```

Each seat uses local Codex, `gpt-6.1-sol`, high effort. Codex uses your saved login through a temporary isolated home; the harness does not copy or print credentials. Credential refreshes share the original login home's write lock. User/project instructions, memories, skills, plugins, MCP, and coding tools are excluded. Every player and Dreamer must use only prior knowledge and the context supplied by the harness. Internet access and web search are prohibited for all decisions. Each player request replays only that seat's explicit conversation. No Codex session persists across calls. The adapter rejects detected tool activity rather than accepting an assisted result.

Every turn produces a private explanation, followed by a separate reflection call before the next player's turn. No brevity constraint is imposed. Own cards remain hidden even at the terminal reflection. Each turn or reflection allows at most three response attempts total, including the initial response. Empty or malformed required fields and illegal move selections share that single budget. Rejected responses do not advance the board or turn; the player receives the same observation with neutral validation feedback and can submit a correction. Instructions emphasize that no clue can be given at zero clue tokens and that action IDs must come from the latest observation. No strategic advice or hidden information is added. Provider exceptions are not retried by this policy. Requests, rejected responses, validation errors, corrections, and available usage are recorded for every attempt. Exhausting the shared budget or encountering a provider error stops the run with artifacts intact. Automatic validation retries continue the current game; whole-game or whole-trial recovery requires the separate explicit `suite --retry-failed` operation. Player input includes the visible board, literal clue marks, intervening events, and legal actions; it contains no computed card possibilities, seed, or undealt deck.

`config.json`, `rules.md`, `conventions.md`, `transcript.json`, `result.json`, and `private/` preserve the exact inputs, outputs, private logs, timing, and available token usage. Full transcripts and private logs are privileged experiment artifacts, never player inputs. Output directories must be new. Defaults use unique directories under ignored `.context/hanabi-bench/`.

Use `bench/configs/scripted.json` for offline checks. Its deliberately weak deterministic policy discards or gives clues, and its Dreamer makes no changes. It tests the plumbing, not model ability; it is never substituted after a Codex failure.

## Review games and hill climbs

```sh
hanabi-bench review .context/hanabi-bench/my-game
hanabi-bench review .context/hanabi-bench/first-climb --no-open --port 4310
hanabi-bench climb --config bench/configs/sol-high.json --games 1 --watch
```

`review` opens an existing game, hill-climb, or evaluation directory in a local, read-only viewer. Browse turns alongside the acting player's explanation and post-action reflection; turn decisions describe the board before the action, while reflections describe its result. Hill-climb review includes iteration results, convention versions, and Dreamer explanations. These are private experiment artifacts, including hidden cards and private logs, not player inputs.

Add `--watch` to `run` or `climb` to open the viewer while artifacts are written. It also works with `climb --resume DIR`. The result still prints when the run finishes, and the viewer stays open until Ctrl+C. Interrupting an active watched run aborts model work and closes the viewer. `review` never starts games or model calls. `--no-open` suppresses automatic browser opening, and `--port N` selects a port; both require `--watch` on run/climb. The server listens only on loopback and exposes no game controls. The isolated viewer frontend is built locally when the server starts.

## Compare fixed configurations

```sh
pnpm bench eval --config bench/configs/sol-high.json --config bench/configs/sol-high-rules-only.json --games 2 --seed comparison --out .context/hanabi-bench/comparison
```

`--games` is the number of deals **per configuration**. Configurations receive matched seed sequences. Each game has fresh player conversations and fixed conventions. The report shows perfect-game rate, average completed-game score, execution failures, timing, and reported token usage. Perfect-game rate counts failed executions as non-perfect attempts; a separate completed-game rate makes that distinction explicit. The 95% Wilson interval describes sampling uncertainty, not a guarantee. Compare configurations with the same rules and player count; scores across different variants are not directly comparable. Local subscription inference does not provide a dollar cost, so none is invented.

## Evolve conventions

```sh
# Small end-to-end check:
pnpm bench climb --config bench/configs/sol-high.json --games 1 --out .context/hanabi-bench/first-climb

# Manually continue the same configuration and convention lineage:
pnpm bench climb --resume .context/hanabi-bench/first-climb --games 1
```

The normal trial length is fifty games (`climb` defaults to 50); use `--games 1` for a smoke run. No run starts automatically. Every iteration plays a fresh seeded deal with fresh players, then asks the Dreamer to inspect the full game history and private logs. The Dreamer can freely rewrite the single convention document or leave it unchanged. It must explain its decision separately. Revised conventions apply immediately to the next game; there is no adoption-test batch. Fixed rules remain outside the editable document and are enforced by the engine.

`state.json` records configuration, seed sequence, iterations, immutable convention versions, parent versions, and explanations. `versions/` contains the corresponding Markdown documents. Each iteration has its own game artifacts, Dreamer input/output, `revision.json`, and a readable `explanation.md`. Failed attempts remain in history. A model or validation failure stops the run and preserves evidence; manual resume continues with a new deal and the last committed convention version. A process interrupted before its iteration checkpoint is marked failed on resume, retaining its partial artifacts. Resume adds the requested number of games and does not overwrite completed ones. Concurrent writers to one lineage are rejected. Locks are never reclaimed automatically: after an abrupt process exit, verify the process recorded in `.running` has stopped on its recorded host, then manually remove that file before resuming. Resume recovers a durable game result if available and counts interrupted attempts without results as failures without inventing scores or usage. The atomic `state.json` manifest is authoritative; missing derived reports and convention files are regenerated, while modified convention files are rejected.

After each game and Dreamer review, the CLI prints player tokens, Dreamer tokens, and their combined total. The `tokenUsage` section of `report.json` contains per-game measurements and lineage totals. Inspect any saved climb, including older runs, with `hanabi-bench usage PATH`. Add `--json` for input, cached input, output, reporting coverage, and call counts. Cached input is part of input. Combined tokens add input and output once. Missing provider readings are identified as partial or unavailable. A staged Dreamer review includes the usage of its receipt turns. Subscription quota depends on account-wide usage and is tracked separately by Codex.

The evolving run's aggregate score is descriptive, not evidence that every revision helped. Benchmark a selected version separately by referencing its Markdown file as `conventionsFile` in a fixed configuration.

## Configuration

Start with the JSON examples in `configs/`. Each of two through five `players` has `provider`, `model`, `effort`, optional integer `timeoutMs` from 1 through 2,147,483,647 milliseconds (default 300,000), and optional `options`. Supported providers are local `codex`, `openai`, `anthropic`, `google`, and the offline `scripted` fixture. API providers require explicit model IDs and read `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `GEMINI_API_KEY` (`GOOGLE_API_KEY` fallback). API requests expose no tools and use structured JSON responses. Provider failures such as refusals, truncated output, and unreadable JSON fail explicitly; returned player objects use the shared validation-retry budget described above. Requested effort is validated against the installed model catalog before inference. Sol does not support `none` or `minimal`. Tool-free Codex rejects `ultra` because it requires delegation; `high` remains the default. Model availability also depends on the account.

`options` supports `modelVerbosity` (`low`, `medium`, `high`) and `serviceTier` (`default`, `priority`, `flex`), subject to Codex/model support. API providers also accept `maxOutputTokens`; Anthropic and Google accept only that option. Effort levels are sent through the provider’s native mechanism and are not normalized compute budgets. Unknown fields are rejected. `game.ruleSet` selects the variant; `game.criticalGameOver` defaults to `false`; set it to `true` to opt into critical-card early endings. Saved runs retain their stored rules. `game.allowDragging` may be omitted or set to `false`; movement-enabled configurations and version 2 movement transcripts are unsupported. `conventionsFile` resolves relative to the config file; alternatively use inline `conventions`. Set `conventions` to `null` or `""` for rules-only play. Omitting both starts with empty conventions. The example `sol-high.json` explicitly selects the minimal convention file. Do not supply both convention fields.

`dreamer` has its own model configuration. `discussion` defaults to false. When enabled, each player first debriefs independently with its own hidden cards still concealed, then participants discuss the full transcript and collected debriefs. The Dreamer receives the discussion as additional evidence. Player memory never carries into another game; the Dreamer is supplied the entire experiment history explicitly. History is not silently truncated; a model context-limit error stops the run with artifacts intact.

Large Dreamer histories store exact repeats of version text and explanations as references to their full values in the same input. Local Codex requests over 700 KB are delivered in verbatim fragments within one temporary conversation, using the model catalog's advertised maximum context. Receipt turns precede the final response; all stages share the configured timeout. The adapter verifies the saved inputs and rejects automatic history compaction or tool activity. The temporary conversation is deleted after the request, and the experiment artifacts retain the complete original input. Large histories can still exceed the model's context or request timeout and stop the run.

## Verification

```sh
pnpm test apps/server/src/bench
pnpm typecheck
pnpm lint
```

The engine tests compare headless transitions with the actual production server across all variants, seat counts, and early-ending settings. Additional tests cover private information boundaries, local subprocess isolation, model failures, matched-seed evaluation, immediate convention propagation, manual continuation, and CLI replay.

### Published game archive

The game archive is a separate export from the summary dataset. It includes each measured,
completed game's full board transcript, accepted move explanations, post-move reflections,
conventions supplied to the players, and the Dreamer's revision and explanation. JSON records
retain the deal seed and convention hash. Transcript timestamps encode move order rather than
wall-clock times. Raw provider requests, rejected response attempts, execution errors, local
paths, and credentials are excluded. Archived failed attempts are not counted or published.

Build the shared retrospective viewer, then export every suite included in the website:

```sh
pnpm build:archive
pnpm exec tsx --tsconfig tsconfig.base.json apps/server/src/bench/exportReview.ts \
  .context/hanabi-bench/luna-high-v2 \
  .context/hanabi-bench/terra-high-v2 \
  .context/hanabi-bench/sol-high-v2 \
  .context/hanabi-bench/astra-high-v2 \
  dist/apps/bench-archive
```

Copy the resulting directory into the static website's `games/` directory. Its `index.html`
catalog links to `archive.html?game=ID`, individual JSON downloads, a compressed aggregate
`game-records.json.gz`, and `../bench-data.json` summary data. The catalog uses the website's
`../styles.css`; the retrospective viewer bundles its own assets. Each export reads a suite
checkpoint and publishes only completed results in its current attempts, so an active run's
uncheckpointed games appear in a later export. Run the export again when refreshing results.
