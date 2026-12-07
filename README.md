# Hanabi

An online multiplayer Hanabi game.

[Hanabi Bench](bench/README.md) provides a separate headless CLI, local-Codex agent harness,
repeatable model evaluations, and per-game convention evolution. Start with `pnpm bench --help`.

The lobby offers a rules dropdown with a tile preview and description of the selected variant. Advanced Features
contains the critical-discard, tile-reordering, and tile-note options. Each joined player's browser
remembers the lobby's rules and options, including changes made by other players, and applies them
when that player hosts and joins a new game. Joining an existing game uses its current settings.

The Activity feed combines moves and chat in chronological order, with compact game events and
distinct chat bubbles. Clues name the hinted color or number and the number of affected tiles.
The feed scrolls within the available window height and follows new activity while pinned to the
bottom; scrolling up preserves your reading position. On phones, Activity opens in a drawer.

Matching cards have a thick, gently pulsing glow around their edges. Color clues use the hinted
color; number clues use a neutral white glow. Card artwork remains visible. Highlights stay
through the next player's turn until another clue, play, or discard replaces them; chat and card
rearrangement do not clear them. Selecting an action in Activity replays its highlight, and selecting
it again dismisses it. Reduced-motion preferences keep the glow steady.
The recipient's concealed cards also show the latest clue directly: color clues tint the card
back, and number clues put a numeral over the back's firework. These temporary cues clear at the
next clue, play, or discard, regardless of which Activity item is selected. They work with notes
disabled, preserve folded note corners, and follow cards during rearrangement. Rainbow cards use
the color of the clue. The development-only `/dev/clues` page previews every color (including
purple) and number, with a control to demonstrate clearing the clue at the end of the next turn.
Touch long-press notes and card action menus open above the card to stay clear of the player’s
finger. Mouse-hover notes open below the card.

Dragging between the ordered queue and lower workspace changes zones when the card's center
crosses the divider. Cards dropped in the lower workspace settle fully inside that area.

New clues, plays, and discards also appear in a black toast at the top of the screen on phones
and desktop, using the Activity feed's player names, action text, and colors. Toasts appear one
at a time, dismiss after four seconds, and have a close button. Existing history is not replayed
when joining a game. Reduced-motion preferences disable the slide animation.

## Server diagnostics

Server identity and room lifecycle events are JSON records on stdout with `timestamp`, `level`,
`event`, `serverInstanceId`, and correlation fields. Railway deployments also include `deploymentId`.
Session events distinguish new identities caused by missing or
invalid cookies from reuse of an existing identity. Socket events connect `userId` to `socketId`,
record authentication changes, and report disconnect reasons and the number of remaining sockets.
A player becomes offline only when their last authenticated socket disconnects.

Room events include `gameId`, `gameCode`, the actor, and projected player rosters where relevant.
Joins, name updates, duplicate-name warnings, removals, rejected requests, presence transitions,
starts, resets, restores, and pruning make it possible to reconstruct how a seat appeared and why
it remains. Duplicate-name warnings do not prevent joining; disconnects preserve seats.
Roster metadata contains player IDs, names, kinds, and connection flags. Diagnostic events exclude
cookies, authentication tokens, raw IP addresses, chat bodies, card faces, and deck contents.
`roundRef` and `previousRoundRef` are SHA-256 hashes of the private round ID, which also seeds the
shuffle. Hash a transcript's round ID with SHA-256 to correlate it with diagnostic events.

`LOG_LEVEL=info` is the default. `LOG_LEVEL=debug` also includes socket envelope types and routing
metadata; `warn` and `error` reduce output. Logs use Railway's retention; the Postgres round archive
and Redis room snapshots complement them rather than retaining the full identity event history.

Find a room's events, then search its `userId` values to follow session and socket activity:

```bash
railway logs --service hanabi --environment production --since 2h --lines 1000 --filter '@gameCode:wn5z7p' --json
```

If a query reaches the line limit, narrow the window with `--since` and `--until` and inspect adjacent
windows. Session and socket events have no room code because one identity can watch multiple rooms.
Use `@userId:<id>` or `@socketId:<id>` to find their JSON correlation fields.

## Development Environment

This project uses:

- **pnpm** for package management
- **Nx** for monorepo task orchestration
- **Vite** for web client bundling
- **tsx** for server development
- **TypeScript** throughout

### Prerequisites

1. **Node.js v24.11.1** - Use [mise](https://mise.jdx.dev/) with direnv:

   ```bash
   mise install
   direnv allow
   ```

   Or install Node directly from [nodejs.org](https://nodejs.org/).

2. **pnpm** - Install globally:
   ```bash
   npm install -g pnpm
   ```

### Installation

1. Install dependencies:

   ```bash
   pnpm install
   ```

2. Set up environment variables:

   ```bash
   cp apps/server/.env.example apps/server/.env
   # Edit .env with your credentials
   ```

3. Start PostgreSQL and apply the checked-in schema:

   ```bash
   pnpm db:up
   pnpm db:migrate
   ```

   Transcript persistence is optional when `DATABASE_URL` is absent outside production. The
   example environment points at the local Compose service.

### Development

Codex workspace setup copies `.env` and `apps/server/.env` from the primary Git checkout before
installing dependencies. Existing worktree files are preserved, and missing source files are skipped.
Run `node scripts/setup-worktree.mjs` to copy these files into an existing worktree.

Start both web and server in development mode:

```bash
pnpm dev
```

This assigns deterministic, collision-safe ports from the Git worktree path, starts both services,
and writes the authoritative URLs to `.context/dev/current.json`. Different worktrees can run at the
same time without fighting over ports. Running `pnpm dev` again in the same worktree prints the
existing runtime's status and web/server URLs, then exits successfully without starting another
instance. If the first launcher is still assigning ports, it reports startup in progress.
Use `pnpm dev:status` to print the current URLs and
`pnpm dev:down` to stop the launcher.

Phones use a compact board with pinned status icons, horizontal fireworks, and chronological
discard numbers beneath each firework. Numbers wrap without hiding cards or reserving blank rows.
Tap a pile to inspect its played and discarded cards. The Activity footer opens the full move/chat
drawer. Player surfaces retain their drag and parking coordinates. Tablet and desktop compositions
retain their wider layout.

The development-only `/dev/mobile-layout` page compares the production layout with the approved
compact design study. It includes five-, six-, and seven-color sample games, shorter-screen
and start-of-game toggles, a discard-heavy example, pinned status icons, and local card-position
toggles. Chronological discard numbers appear beneath each firework and wrap as the pile grows.
Empty piles reserve no discard space. The prototype uses sample state and sends no live game actions.

#### Client state and animations

`HanabiGameStore` receives complete socket snapshots and publishes separate board,
activity, and bot-status channels. Equal JSON branches retain their identity;
React subscriptions use `useSyncExternalStore`. The session context contains the
store and commands, so chat updates do not invalidate the board's context.

`HanabiBoardPresentation` owns the card animation coordinator and the displayed
board snapshot. Tile rendering, drag positions, and gameplay effects subscribe to
that presentation. Chat and bot indicators subscribe to authoritative state and
update during animation capture or playback. Gameplay tracking uses action IDs
and its own bounded history, so chat retention cannot trigger an animation or
hide a newly played card. Plays and discards animate the outgoing card first,
then move a card back from the deck into the hand, revealing other players’
cards as they arrive. The deck shows up to three real card backs, exactly two or
one as it runs out, and an empty outline at zero. Reduced-motion preferences and
browsers without View Transitions use immediate updates. On phones, the outgoing discard shares
its transition identity with its numeric destination, shrinking and fading into the new number.
A separate 220 ms workspace snapshot transition slides the hands when a discard row wraps.
The card flight remains 420 ms and the replacement draw starts after 260 ms. Review and static
fixtures use independent snapshots.

#### Single-browser debug player

Press **Option-D** anywhere on the page to toggle the development-only **Debug Player Controls**
panel. `?debug=1` remains available for opening it directly. After joining as the host, use the panel
to add a second player. During that player's turns, the panel can play or discard any card and give
valid color or number clues, so the full turn loop works in one browser. The development launcher
enables the matching server controls; production rejects them.

#### Server-run bots

Set `HANABI_BOTS_ENABLED=true` and `OPENAI_API_KEY` in the ignored `apps/server/.env`, then
restart the server. Join a lobby as its creator and click **Add bot**. Bots occupy normal seats
within the five-player limit; at least one human must join before starting. The creator can
remove bots before the game starts. API calls run on the server and continue if the browser closes.
New bots receive a random robot name from `bots/BotNames.ts`, excluding names already used by
any player in that lobby. Existing bots keep their names across reloads and game resets.

The joined host can edit **Bot conventions** in a lobby containing a bot. One document applies to
all bots; everyone in the lobby can read it. Save checks the document before applying it. Rejected
or unavailable checks leave the accepted instructions unchanged. Reset restores the built-in
[conventions.md](apps/server/src/games/hanabi/bots/conventions.md). Custom documents are limited to
32,000 UTF-8 bytes, persist with the lobby, and survive game resets. Concurrent edits require the
current revision. Starting is blocked during a check and freezes the accepted document for that round.

New rounds keep trusted rules and the player contract separate from user-supplied conventions.
Conventions are JSON-encoded user data whose permitted scope is Hanabi strategy and interpretation;
they cannot authorize tools, change game rules, override response formats, or grant information access.
A tool-free, strict-schema model checks custom submissions with a 15-second deadline and 1,024 output
tokens. Checks fail closed and are limited to six per host per hour, sixty per server process per hour,
and two concurrent requests. Model screening is fallible; legal-action checks, information projection,
output handling, and resource limits enforce the application boundary.

Each round snapshots its prompt, rules, conventions, model, effort, and communication contract.
The defaults are `gpt-5.6-sol` and `high`; override them with `HANABI_BOT_MODEL` and
`HANABI_BOT_REASONING_EFFORT`. Editing the built-in file requires restarting development or
rebuilding/redeploying production before a new round uses those defaults. Existing round snapshots
retain their original policy.

Default-convention bot seats have separate stored Responses API conversations. The first request
contains trusted instructions and a user payload with conventions, rules, and complete recorded public
history. Later requests use `previous_response_id` and send new history events and the fixed convention
document with the current permitted view. Custom-convention bots send the complete visible record on
each request without chaining responses, allowing conservative input-cost reservations. Both modes
see visible teammate cards, resources, fireworks, discards, and every player's hand and layout.
Stable card IDs carry positive and negative clue evidence, source events, and possible identities.
Replacement draws start with fresh knowledge. Clue events preserve their original board and layout
context. The bot's own faces, undealt cards, and shuffle seed are excluded. Requests have no tools;
conversations are never shared between seats or rounds.

Literal knowledge is separate from convention interpretation. A teammate's visible face does not
become that teammate's clue knowledge. Own-card `observerPossibleIdentities` can additionally account
for copies visible in other hands. Conventions such as a single-card clue usually suggesting a play
remain conditional; missed clues never create hard identity exclusions.

Bot responses contain only `actionId`, `arrangement`, and `explanation`. Accepted explanations
remain in the model conversation and appear in public debug chat for default-convention rounds.
Custom-convention rounds discard explanations without broadcasting or recording them in chat. There is no private scratchpad,
notes response field, or local explanation journal. Initialization and recovery send the permitted
board and public event history, without replaying past explanations. Legacy saved scratchpads are
removed on load, and affected conversations restart with the current response contract.

A bot makes decisions on its own turn, immediately after receiving a clue when dragging is enabled,
and after its own play or discard. On its turn, it returns one supplied action ID, a nullable full-hand arrangement,
and a brief explanation. An off-turn clue opportunity permits an optional
arrangement and explanation; its action ID is null. If the clue makes it the next player, one request combines the
arrangement and turn action. Arrangement consumes no turn. Setting touched cards aside is coaching,
not an automatic move: the bot may keep them in place, move them below, or reorder its discard queue.
After a play or discard, the bot receives the revealed result and its updated hand, including any
replacement card without that card's face. It can briefly interpret the result and optionally rearrange; its action ID is null. This review runs in the background without a status
pill, allowing the next human or bot to take their turn while it finishes. A bot completes its own
pending review before responding to another clue or taking its next turn. This follow-up also runs when dragging is disabled,
with no arrangement, and after an action ends the game, with an explanation only. Protected cards remain
conceptually reserved when dragging is disabled. Humans retain ordinary off-turn dragging.

The server validates the entire decision before applying it. Default-convention rounds post its
explanation as a chat message from the bot, prefixed with `Debug: `. Every accepted default-convention
turn, clue response, or result reflection produces one message, including a response that keeps the
layout unchanged. Custom-convention rounds never post model-generated explanations, preventing
that output channel from disclosing teammate cards or unrelated injected content. The complete explanation can
contain up to 1,000 characters plus the prefix; ordinary player messages retain their 500-character
limit. Debug messages are visible to every player and watcher and may reveal teammate cards their
owners cannot see. They are persisted with chat, consume no turn, and are excluded from bot
observations and factual history. Transcript chat retains these public explanations separately from
gameplay moves. Explanations are not written to the server
console. Rejected or stale decisions produce no debug message.
Existing v1 rounds keep their saved coaching and action-only contract. Conversation initialization
adapts saved transport instructions and removes scratchpad instructions. All v2 rounds use the
three-field decision contract.
Saved policies without `reflectionAfterAction` retain their original decision opportunities.
Old saves without layout history are marked incomplete rather than
assigned invented events.

A failed request reports an error and retries automatically, with delays increasing from two seconds
up to thirty seconds between unsuccessful request cycles. Players never need to retry a bot turn.
The bot only applies validated model decisions; failures do not produce arbitrary fallback moves.
A failed optional clue response is skipped if it would block another bot's turn. The default deadline
is 120 seconds per request cycle, including one immediate retry for transient API failures. Every new
cycle gets a fresh deadline. Responses allow up to 16,384 output tokens, including reasoning. Turn
and clue requests wait for shared capacity automatically; the server allows three concurrent requests.
Saved failed decisions resume automatically after a restart with their original policy and history.
Default-convention rounds have no cumulative request or token budgets. Custom rounds allow at most
256 model requests and 10 million conservatively reserved tokens per round, including optional
reflections and retries. Reservations use input bytes plus schema/output allowances and are charged
before inference without refunds; they are not a tokenizer measurement. The process also admits at
most 1,000 custom requests and 50 million reserved tokens per hour. Exhausted rounds stop; process
limits retry after capacity returns. Round counters survive restarts; process-wide hourly counters
reset on restart and are not shared between replicas. These are abuse bounds, not dollar-denominated
billing caps. Environment examples list configurable ordinary request limits.

Result reflections use low reasoning effort, at most 2,048 output tokens, and a five-second deadline per attempt.
They receive one attempt and are skipped on failure or timeout so the next turn can continue.
The revealed action remains in the complete history for interpretation on a later turn. These
requests share the concurrency limit; they never replay the completed action.

V2 requests enforce a 512,000-byte limit on the new input and any initialization instructions.
Default-convention rounds include complete public history only on initialization or recovery.
Custom-convention rounds include it on every request.
Oversized requests report an error without truncating saved events.
Human movement and other permitted game controls remain available during bot errors.

The accepted response ID and delivered-history checkpoint are persisted per seat in the active round.
Only a validated, accepted decision advances the chain; failed or stale responses leave it unchanged.
Result reflections advance the same seat's chain before its next opportunity. Resetting a round starts
fresh conversations. Missing or expired response IDs and exhausted context windows trigger one recovery
request using the current permitted view and full public history. OpenAI response
storage is enabled (`store: true`); response objects have a 30-day default retention period.

Output schemas stay stable across changing hands and turn/clue/result opportunities; the server checks
current action legality and card membership after parsing. The cache key is stable per seat, round, and
policy. Server decision logs include the API-reported `cachedInputTokens`. Caching depends on an exact
prefix match and provider availability; changing reasoning effort for low-effort result reflections can
reduce reuse. Stored conversation context still counts as input tokens, with cache hits billed at the
cached rate. See the [live before/after benchmark](docs/bot-cache-benchmark.md) for measured usage.

Round usage counters and recovery state use existing active-game persistence. A crash can lose the
latest unflushed save, so persistence does not guarantee exactly-once API billing. Disabled or
unconfigured bots do not prevent human-only games.

#### Game archive

Visit `/admin` directly to see the unlinked, read-only game archive. It lists the newest transcript
rounds first with player names, turn count, score, and result, 25 at a time. Choose **Review** on a
complete, finished round to scrub through its recorded moves and switch between player perspectives
or all hands. Reviews work for any recorded player without joining the original game; **Back to
archive** returns to the same page. Older rounds without a replayable recording show an unavailable
message. Review URLs retain the round and require the same admin session. The default dashboard
password is `tenfour`; set `ADMIN_PASSWORD` to override it. Successful sign-in creates a signed,
HTTP-only browser-session cookie and the password is never stored by the web client.

For agent analysis, use the repository skill at
[`.agents/skills/hanabi-transcript/SKILL.md`](.agents/skills/hanabi-transcript/SKILL.md).
`pnpm transcript list --code ABCDEF` finds recorded rounds; `pnpm transcript fetch ROUND_ID`
downloads the selected round into ignored `.context/game-transcripts/` with private file permissions.
The helper uses Railway CLI authentication to read the existing production admin configuration,
then signs into the admin API without printing credentials. Set a strong `ADMIN_PASSWORD` in
production; the documented default is for local convenience.

The authenticated `/api/admin/transcripts/:roundId/export` endpoint includes unfinished, reset,
and partial rounds for diagnosis. Replay review still requires a complete finished round. Transcript
chat includes lobby messages for the ensuing round and human/bot messages during and after play
until reset. Chat is independent of the capped activity feed; older recordings have unavailable or
partial chat coverage. A lobby that never starts has no permanent round archive. See
[`docs/specs/game-transcript-v1.md`](docs/specs/game-transcript-v1.md) for ordering and completeness.

### Available Commands

| Command             | Description                           |
| ------------------- | ------------------------------------- |
| `pnpm dev`          | Start web and server in dev mode      |
| `pnpm build`        | Build all apps for production         |
| `pnpm test`         | Run Vitest unit and integration tests |
| `pnpm typecheck`    | Run TypeScript type checking          |
| `pnpm lint`         | Run ESLint                            |
| `pnpm lint:fix`     | Run ESLint with auto-fix              |
| `pnpm format`       | Format code with Prettier             |
| `pnpm format:check` | Check code formatting                 |
| `pnpm clean`        | Remove build artifacts                |
| `pnpm graph`        | View Nx dependency graph              |
| `pnpm db:up`        | Start local PostgreSQL                |
| `pnpm db:migrate`   | Apply checked-in database migrations  |
| `pnpm db:generate`  | Generate migration SQL from Drizzle   |
| `pnpm db:down`      | Stop local PostgreSQL                 |

### Continuous integration

GitHub Actions runs the **Build and test** check on every pull request to `main` and every push to
`main`. It installs the locked dependencies, checks TypeScript, runs the test suite, and builds both
apps. A temporary PostgreSQL 17 service runs the database integration test without production secrets.
Node and pnpm versions come from `.tool-versions` and `package.json`.

The `main` branch requires pull requests with a passing **Build and test** check against the latest
base branch before merging, including for administrators. No human review approval is required.
These merge requirements are configured in GitHub branch protection, separately from the workflow.

### Project Structure

```
apps/
  web/          # Vite + React 19 SPA
  server/       # Node + Express + Socket.IO
packages/
  shared/       # Shared types and utilities
```

### Tech Stack

- **Frontend**: React 19, React Router 7, Tailwind CSS 4, react-dnd
- **Backend**: Node.js, Express, Socket.IO 4
- **Build**: Vite 8 (web), esbuild/tsx (server)
- **Tooling**: TypeScript 5.9, ESLint 9, Prettier 3, Nx

## Production

`pnpm build` creates `dist/apps/web` and the self-contained Node entrypoint
`dist/apps/server/main.js`. The Heroku-compatible process is:

```bash
NODE_ENV=production \
SESSION_COOKIE_SECRET=<at-least-32-character-secret> \
ADMIN_PASSWORD=<dashboard-password> \
GAME_STORE=redis \
REDIS_URL=<redis-or-rediss-url> \
DATABASE_URL=<postgres-or-postgresql-url> \
node dist/apps/server/main.js
```

Production requires Redis/file active-game storage, PostgreSQL transcript storage, and a strong cookie secret. The file store is intended for
local use; an intentional single-process production run must set both `GAME_STORE=file` and
`ALLOW_FILE_GAME_STORE=true`.

### Restart and reconnect

Active games are saved in the configured game store and restored before the server accepts
connections. A returning browser can refresh the same game URL to recover the saved round;
an open game also reconnects automatically. PostgreSQL transcripts support game review and
are separate from the Redis/file snapshots used to resume active games.

The signed, HTTP-only `SESSION` cookie identifies the player for one year. Preserve
`SESSION_COOKIE_SECRET` across deployments so the same browser retains its seat and creator
permissions. The game code allows finding and watching a game, but does not grant another
player's identity. A new browser, cleared cookies, or an invalid cookie receives a new identity.

Graceful shutdown flushes pending game saves. An abrupt process crash can lose changes whose
asynchronous save has not finished. Keep Redis data or the file-store directory durable across
restarts. Games with no recorded activity for 24 hours are pruned, including during startup;
reconnecting does not restore a pruned game from its transcript.

## VS Code

This project works great with VS Code. The TypeScript integration is automatic.

For the best experience, install recommended extensions when prompted.
