# Hanabi Bench v2

Hanabi Bench measures coordination by teams of three identical models under three conditions. Every model receives the same immutable rules and ordered deck seeds. The engine uses the five-color base game and fixed tile order. Losing a critical card does not end the game: play continues until the final-round countdown expires, all lives are lost, or all fireworks are completed. A perfect game scores 25.

| Condition          | Trials | Games per trial | Conventions                              |
| ------------------ | -----: | --------------: | ---------------------------------------- |
| Rules only         |     10 |               1 | Empty throughout                         |
| Shared conventions |     10 |               1 | Frozen website convention document       |
| Self-improvement   |     10 |              10 | Empty initially; revised after each game |

Each model is scheduled for 120 games; explicit retries can add execution attempts. The ten self-improvement trials are independent. A Dreamer using the same model and effort reviews each game and its private explanations, receives the trial's prior history, and writes one replacement convention document with a separate explanation. The next game uses that document immediately. The final revision is archived; it does not trigger an eleventh game. Every game starts fresh player conversations. No player memory crosses games, and no conventions cross trials.

Players receive the visible board, literal clue information, public events, legal actions, and complete rules. They cannot move cards, see their own cards, inspect undealt cards, browse, search, or invoke tools. They privately explain decisions and reflect after actions; those logs are unavailable to teammates during play. No deductions or strategic hints are supplied by the harness.

## Reproducible inputs

`benchmark.json` selects model/provider/effort configurations and pins the seed file and shared convention document by SHA-256. `conventions/benchmark-v1.md` contains the exact saved website conventions from the five-game pilot, without rewriting. That pilot is not part of the v2 results.

`seeds/v1.json` contains 100 unique seeds in ten ordered rows. The v2 protocol retains this seed matrix. Seed `(trial, game)` is the hexadecimal SHA-256 of `hanabi-bench-v1:trial:<trial>:game:<game>`, using one-based indices. Seeds were generated before model evaluation; they were not selected for difficulty or favorable outcomes. Every model uses the same matrix. Both baseline conditions use the tenth seed in each row, matching the final game of the corresponding self-improvement trial. Seeds are operator data and are never included in player prompts.

## Results and interpretation

Average score out of 25 is the primary comparison; perfect-game rate and its confidence interval provide context. The self-improvement comparison uses each trial's tenth game, with a ten-step learning curve and the average across all 100 games reported separately. This measures performance after adaptation within ten games. It is not an additional held-out evaluation of the last archived revision.

Ten trials provide a noisy estimate. A convention edit is an experiment, not an established improvement. Earlier games in a trial use different deals, so movement along a learning curve cannot by itself isolate the effect of a convention change. Same-name effort levels across vendors are provider-native settings, not equivalent compute budgets.

Each player turn or reflection has a shared budget of three response attempts in total: the initial response and at most two corrections. Malformed fields, empty required text, and illegal move selections all consume this same budget. A rejected response leaves the board and turn unchanged. The player receives the same observation with neutral validation feedback and may correct its response; feedback supplies no strategic advice or hidden information. Player instructions emphasize that clues require a clue token and that action IDs must come from the latest observation. Provider exceptions are not retried by this policy. Every request, rejected response, validation error, and available usage reading is retained. Exhausted attempts and provider errors stop the runner without inventing a result. These automatic retries stay within the current game; they do not replay completed games or select different deals.

Execution errors, unfinished trials, and attempt histories remain auditable locally. `--recover-interrupted` preserves the fully completed game-and-Dreamer prefix of a self-improvement trial after an infrastructure interruption. It retries only the unfinished game on the same frozen seed and conventions, with fresh player chats. The earlier attempt remains immutable, and the new attempt records inherited iterations so token totals count their work once. Completed games, including strategic losses, are retained. Recovery rejects failed Dreamer reviews, completed-game tails, and non-infrastructure failures. Explicit `--retry-failed` remains a full-attempt restart: failed self-improvement trials begin again with empty conventions, while completed trials remain untouched. Only the current attempt supplies official scores; token totals include all actual calls across attempts.

The local `public-results.json` is an allowlisted intermediate report containing aggregate metrics, trial results, and execution counters, without transcripts, prompts, local paths, or private explanations. `bench/export-site-data.mjs` projects that report into the website's completed-game results. Published score averages, perfect-game rates, intervals, and learning curves use completed games only. Missing games remain incomplete coverage; execution failures are not published as zero-score games or failure rows. The site export excludes local error and attempt details.

Token usage separates players from Dreamer calls and includes cached-input accounting where reported. Cached input is already part of input; combined usage is input plus output. Missing provider counters are marked partial or unavailable. Token counts are not subscription-quota percentages or invented dollar prices.

## Run

```sh
hanabi-bench suite --manifest bench/benchmark.json --model gpt-6-luna-high --dry-run
hanabi-bench suite --manifest bench/benchmark.json --model gpt-6-luna-high --out .context/hanabi-bench/luna-high-v2
hanabi-bench suite --resume .context/hanabi-bench/luna-high-v2
```

`--concurrency N` runs up to N independent trials simultaneously (default 1). For example, `hanabi-bench suite --resume .context/hanabi-bench/luna-high-v2 --concurrency 4` uses four workers across the saved schedule. Each self-improvement trial keeps its ten games and Dreamer reviews sequential; conventions never cross trials. Concurrency can change on resume without changing frozen inputs. A suite keeps one writer lock and serializes checkpoints. A pause or trial failure stops new work and lets active trials finish; an interrupt cancels active calls and retains their artifacts.

Repeat `--model ID` to select multiple rows. The dry run validates and prints the schedule without model calls. New runs require a new output directory; resume uses the frozen inputs saved with that run. Ordinary resume preserves completed and failed jobs and continues pending jobs. To recover an infrastructure-interrupted self-improvement game without replaying completed games:

```sh
hanabi-bench suite --resume .context/hanabi-bench/luna-high-v2 --recover-interrupted --concurrency 4
```

To explicitly restart failed attempts from the beginning:

```sh
hanabi-bench suite --resume .context/hanabi-bench/luna-high-v2 --retry-failed
```

Each archived attempt records its outcome, usage, convention hashes, and artifact directory in `suite-state.json`. Original artifacts remain under `jobs/<model>/<category>/<trial>`; retries use `attempts/<model>/<category>/<trial>/0001`, then `0002`, and so on. Creating `.pause-requested` inside the suite directory asks a running suite to stop after its current job checkpoint. The marker is consumed, and pending jobs continue on the next explicit resume.

`codex` uses the local Codex login. API adapters use `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `GEMINI_API_KEY` (`GOOGLE_API_KEY` is also accepted). Model availability depends on the account. API credentials are never stored in manifests or published results. The model roster is editable; changing settings creates a distinct experiment configuration.

Review a baseline game's `jobs/<model>/<category>/<trial>/iterations/0000/game` directory with `hanabi-bench review`. Review a self-improvement trial using its `jobs/<model>/self-improvement/<trial>` directory. For a retry, use the corresponding numbered attempt directory.
