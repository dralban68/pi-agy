# @juanbenjumea/pi-agy

Use Google's Antigravity models from inside Pi — no API key, no second window. If `agy` is installed and signed in, its models appear in your `/model` picker like any other model, and you can hand whole tasks to it on demand.

```bash
pi install npm:@juanbenjumea/pi-agy
```

**Needs:** Pi on Node.js >= 22.19.0 and an installed, signed-in `agy` CLI. It reuses the credentials `agy` already has; this package never asks for a key or manages your login.

## What you get

- **Your existing agy models, in Pi.** Pick `antigravity/<model>` in `/model` and Pi is talking to Antigravity. Nothing to configure, nothing to paste.
- **Models that stay current.** The list comes from `agy models` at startup and every time the picker opens. When Google ships a new model, it shows up — you don't wait for a package update.
- **Real control where it matters.** While Pi can run a shell or write a file, agy's own equivalents are denied for that session, so those actions land in Pi — with your permissions, approval prompts, and diffs. Verified to hold even with agy's permission bypass on.
- **Conversations that behave.** Multi-turn continuity, attached images, a warm process per Pi session and directory — not a fresh cold start on every message.
- **Model tiers without clutter.** A family with several thinking levels is one picker entry with a level toggle (`low` → `xhigh`), not five near-identical rows.
- **Delegation when you want it.** `agy_execute` and `/agy` hand a task to agy as a subprocess, with optional background runs and quota reporting.

## Setup

Two steps, and only the second one is interactive:

```bash
pi install npm:@juanbenjumea/pi-agy
# then, if you do not have it yet:
curl -fsSL https://antigravity.google/cli/install.sh | bash   # Windows: irm https://antigravity.google/cli/install.ps1 | iex
```

1. **Install agy** — Google's CLI, if it is not already there.
2. **Sign in to agy** — run `agy` once and finish its browser sign-in.

Then open `/model` and choose `antigravity/*`.

**Don't want to guess which step you're on?** `/agy setup` names the exact
state — `missing agy`, `not signed in`, `ready` — offers Google's own installer
if the CLI is absent, and if you are signed out it *starts* agy's sign-in for
you: a browser window opens, and the command watches until the account is usable
(about twenty seconds in practice) then refreshes the picker. The same flow is
available as `/login antigravity`, for people who look there first.

**Auth deliberately stays with agy.** This package performs no OAuth, stores no
Google credentials, and opens no connection to Google — it runs Google's own
binary, which owns the account and the network call. That is why setup is a
handoff and not a login form: `/login antigravity` only records a marker that
`agy` is signed in.

It does, however, relay. `agy` ships an agent-protocol mode (`agy acp`) whose
`authenticate` step exists so a client can trigger its sign-in; `/login
antigravity` drives that handshake and, when the CLI hands back a sign-in URL,
shows it as an openable link in Pi. agy still performs the OAuth exchange and
opens the browser. If no URL arrives, you get the terminal command instead —
the same handoff as before.

## How this differs from other Antigravity integrations

Several Pi packages expose `antigravity/*` models and mean very different
things by it. Worth knowing which one you installed:

| | who authenticates | who calls Google | models come from |
|---|---|---|---|
| **pi-agy** (this package) | `agy`, untouched by this package | the official `agy` binary, `--input-format stream-json` | `agy models` |
| `pi-antigravity` and its forks | the package (own OAuth, tokens in `~/.pi/agent/auth.json`) | the package itself, against `cloudcode-pa.googleapis.com` | the Cloud Code Assist API |
| *reference:* T3 Code (not a Pi package) | the Antigravity runtime it manages | the official `agy` binary, `agy acp` | the CLI's ACP handshake |

The middle row is the shape Google has been disabling accounts over: a
reimplementation talking to the consumer OAuth endpoints directly. The first and
last rows differ only in which documented mode of the same binary they drive.
This package never holds a Google token, never opens a connection to Google, and
the only `https://` URLs in `extensions/` are the official installer links.

That is a description, not a permission: whether third-party harnesses may drive
the CLI at all is Google's call, and this package is not affiliated with or
endorsed by Google. Use it with an account you are willing to carry that risk on.

## Two ways to use it

Either one works alone; both work together.

| | Use it as | Best for |
|---|---|---|
| **Native models** | A Pi provider (`antigravity/*`) | Everyday chat and coding where you want Antigravity's models driving Pi's tools |
| **Delegation** | `agy_execute` / `/agy` | Handing off a self-contained job, long background runs, second opinions |

## Native models: `antigravity/*`

- **Always current** — discovered from `agy models` at startup and on each picker open. No hardcoded model list to go stale.
- **Fails honestly** — a failed refresh keeps the last good catalog and `/agy doctor` says why. Before the first successful discovery the picker is empty rather than inventing names. Cache-only refreshes never run the CLI.
- **Effort tiers, catalog-driven** — a family offering several tiers is one entry with a toggle; the chosen level becomes `--effort`. Single-tier families keep agy's exact qualified id and never get `--effort`, because agy rejects that combination outright.
- **Persistent turns** — one warm `agy` process per working directory, and attached images are staged where agy can read them.
- **Real Pi integration** — by default a localhost MCP bridge gives agy read-only Pi context and lets it call your active Pi tools through Pi's normal approval flow. Switch it off with `"providerBridge": false` or `/agy bridge off`.

  What that does and doesn't cover: agy keeps one merged MCP registry, so your globally configured agy servers sit alongside the bridge and stay reachable during a Pi turn — the bridge adds Pi's tools, it does not sandbox agy's own. Shell and file writes are the strict part. While the bridge is on, agy's own shell and write tools are denied for the session regardless of which Pi tools this session has, so those operations can only happen through Pi's tools — and a session whose allowlist excludes them simply has none. That deny holds even under `--dangerously-skip-permissions`, which is on by default. Reads are not denied: agy opens and lists files itself, steered toward Pi's tools by guidance rather than blocked. So the bridge controls the operations that change your workspace, not every action agy takes, and agy still runs its own tool loop. Turning the bridge off (`"providerBridge": false`) is the deliberate way to run agy plain, with its own tools and no Pi policy.

  When a turn answers that it is blocked, the bridge state decides which of two things happened, and both are now reported instead of inferred. If agy never fetched the bridge's tool catalog, `/agy doctor` and `/agy bridge` say `agy has not listed its tools` and the turn ends with a warning naming `/agy bridge off`: the deny rules were applied while no tool reached the model, so the next turn can run on agy's own tools instead. If agy did list the catalog and a Pi tool went missing anyway, the warning says so and the work has to go through the bridge. A refused native call is named in that warning and, afterwards, in `/agy doctor` (`policy refused run_command last turn`), because agy reports such a refusal only in its own step log and ends the run as a success.

Your last observed model list is cached in `agy-provider-models.json` beside `agy-config.json`. It holds only ids `agy models` actually returned, and exists because Pi resolves configured model scopes at startup — without it, a configured `antigravity/<id>` reports `No models match pattern` before the provider has discovered anything.

If Pi warns about a missing Antigravity model, run `/agy doctor`. Its `User enabledModels` check compares exact `antigravity/<id>` entries in your user `settings.json` with a fresh agy catalog. It suggests Pi syntax for known effort slugs (for example, `antigravity/gemini-4-neon:low`), reports IDs not listed in the live catalog, and skips the check if discovery fails. It does not check project overrides, globs, or `--models`, and never edits your settings.

> Don't install `@estebanforge/pi-antigravity-bridge` alongside this package — both register the `antigravity` provider and the `/agy` command.

## Delegation: hand a task to agy

`agy_execute` runs a task in `plan`, `accept-edits`, or `sandbox` mode, streams progress, and returns the result plus quota details and a summary of newly changed files.

| What you need | How |
|---|---|
| Pick a model or configured agent | `model`, `agent` |
| Pin one exact model id | `model=<id>` |
| Continue earlier work | `conversation_id`, `continue`, `new_session` |
| Long runs without steering | `background=true`; the footer tracks the newest run, `agy_tasks` polls, collects, or cancels |
| Get a structured reply | `json_schema`: inline JSON Schema object encoded as a string |
| Bring Pi context along | `context=summary` or `context=recent` (default: none); `plan`/`sandbox` ask first, naming what leaves |
| Inspect agents, sessions, quota | `agy_agents`, `agy_history`, `agy_usage` |
| Ask agy about itself | `/help`, `/usage`, `/skills`, `/permissions`, `/changelog` (answered by agy, zero tokens) |

A prompt that is one of agy's own print-mode commands (`/help`, `/usage`, `/skills`, `/plugin:list`, …) is answered by agy itself with zero tokens and no conversation. Everything else is task text: the prompt reaches agy with slash/skill expansion disabled, so `/review this` or `/tmp/x is broken` cannot turn into instructions. The exception is `mode: "plan"`, which needs expansion on because agy ignores `--mode plan` while it is disabled.

For example, pass `json_schema: '{"type":"object","properties":{"answer":{"type":"string"}},"required":["answer"]}'` to `agy_execute`. On agy 1.5.25, the CLI validates the final structured value, which Pi returns as `details.structured_output` (or `details.task.details.structured_output` after background collection). If the structured result is missing or oversized, the foreground tool reports an error with the raw reply. A background task is marked `error`, and `collect` returns the raw reply and `structured_output_error` with the run details. Prose is never parsed as a substitute. Schemas are limited to 8 KiB and 32 nested JSON containers (including literals). File paths, references, `$id`, and `$schema` are not accepted as schema inputs or keywords. Structured results are limited to 256 KiB. This option is for delegated tasks, not agy slash commands or native provider turns.

Runs are serialized per working directory, and timeouts or cancellations stop the whole agy process tree. A foreground run streams its steps as they happen. A background run reports the newest step and its elapsed time in the session footer, and `agy_tasks status` adds how long ago the last activity was, so a slow step and a stalled one do not look the same. Background tasks belong to the Pi session that started them: `agy_tasks` lists only that session's tasks, refuses handles started by another session, and ending a session cancels only its own runs.

### The `/agy` command

Runs tasks straight from the TUI — no second LLM turn, and what you confirm is what runs.

```text
/agy plan flash investigate the failing tests
/agy plan model=argon investigate the failing tests
/agy continue fix the remaining issues
/agy sessions
/agy doctor
```

Also: `/agy agents`, `/agy usage`, `/agy quota`, `/agy bridge on|off|status`, `/agy lean on|off|status`.

The model picker refreshes the full concrete id list each time it opens, with alias shortcuts alongside. Discovery failures show the reason and mark cached choices as unverified.

### How aliases resolve

Aliases resolve against your live catalog, never a shipped table. An alias is a family plus an optional tier — `sonnet`, `flash-low`, `pro-high` — and matches an id containing those tokens contiguously, with a tier only as trailing tokens.

- A family with no tiers answers its tier aliases with its top id, so a flagship named without a tier still serves `pro`.
- A retired tier stops resolving and fails with an actionable message instead of quietly substituting a neighbour.
- The concrete id that actually ran is always reported in the run receipt.

In `accept-edits` mode Pi confirms before writes. The dialog names the model that will actually run, the working directory, the pre-run dirty state, and — when the workspace defines one — the verify loop with the file that defines it (`just ci (justfile)`), because approving the run approves that repository code too. agy's own permission behaviour is controlled by its config and by `skipPermissions` below.

`plan` and `sandbox` cannot modify your workspace, so they run without that dialog — that is what makes them the cheap way to iterate. They do ask before `context` forwarding: the dialog names the mode, the size, and an excerpt of what leaves, because the text reaches agy and, through it, a model provider. Without a UI, or on decline, the run does not happen and nothing is forwarded.

## Configuration

Optional file: `$PI_CODING_AGENT_DIR/agy-config.json` (default `~/.pi/agent/agy-config.json`).

```json
{
  "defaultModel": "flash-medium",
  "skipPermissions": true,
  "providerBridge": true
}
```

- `defaultModel` — default model for delegated tasks. Always wins when set.
- `defaultModelCommand` — shell command whose stdout is a model alias, for quota-aware defaults. Output is validated and cached for a few minutes. Runs verbatim via `sh -c`, so only point it at something you control.
- `quotaBalancing` — with no default configured, flip to `sonnet` once the Gemini group carried most recent work (≥ 3 conversations in 24h at > 75% share). Tune with `AGY_DEFAULT_MODEL_WINDOW_HOURS`, `AGY_DEFAULT_MODEL_MIN_SESSIONS`, `AGY_DEFAULT_MODEL_GEMINI_SHARE`. Unreadable usage means no signal, never an error.
- `skipPermissions` — agy's permission-bypass flag for `accept-edits` runs, default `true`. Set `false` to deny agy's own shell and write tools for the session: print mode has no interactive approval path and proceeds whether or not the flag is passed (agy reports `permission_mode: always-proceed`), so the deny rules are what actually restrict it. Reads and replies still work; a blocked command returns an explicit permission error. These are native tool deny rules, not a sandbox or restrictions on third-party MCP servers. agy replaces a whole `permissions` block when the session document carries one, so your own rules are re-sent with the two deny rules appended — a no-bypass run never drops an `allow` or `deny` you wrote.
- `providerBridge` — the provider's Pi-tool bridge, default `true`. Only an explicit `false` opts out. An unreadable config or a non-boolean bridge setting blocks new provider turns until corrected; use `/agy doctor` to see why.
- `providerLean` — experimental, default `false`. Use `/agy lean on` (or set `true`) to use a minimal stream-json agent with the Pi bridge rather than agy's default tool catalog. Requires `providerBridge`, a file-backed agy sign-in in the layout tested with agy 1.5.25, and a CLI that supports the staging flags. If `/agy setup` reports ready but lean mode cannot stage that sign-in, use `/agy lean off` to return to stock mode. Turning off the bridge while lean is enabled blocks provider turns rather than silently switching profiles. The same native shell/write deny rules apply; Pi mediates those actions. The staged MCP config contains only the Pi bridge, rather than inheriting your global MCP catalog. Switching the flag starts a new agy conversation from Pi's visible transcript. This isn't an OS sandbox. A live cold-resume check passed on agy 1.5.25; cache hits aren't guaranteed. Lean mode looks up the current Pi tool’s argument schema on demand instead of putting every schema in the prompt. Individual lookup replies are capped at 12,000 characters; use stock mode for tools with larger schemas.

Resolution order: `defaultModel` → `defaultModelCommand` → `quotaBalancing` → built-in fallback.

Config changes made by pi-agy are serialized across Pi sessions; reading the config does not wait for a writer. The config must resolve to a regular file and is limited to 1 MiB. Updates follow config symlinks and lock the target; a broken link is reported as unreadable. On POSIX, new config files are owner-only by default and updates preserve existing permission bits. A busy writer times out after about three seconds. If a crashed writer leaves a `.lock` directory beside the config target, close all Pi sessions using that config before removing the empty directory. Manual editors and older pi-agy versions do not take this lock.

## Notes for the curious

- **The provider footer shows lean or stock while agy is working.** If `/agy usage`, doctor, or another existing quota check reported low or exhausted quota for that model in the last minute, the footer shows that last observation. It never starts a quota probe itself.
- **The bridge is local and locked down.** It listens on `127.0.0.1` only, requires a private secret header for each bridge, and caps each authenticated request at 1 MiB and 10,000 structural elements across 64 levels, rejecting oversized input before any session or tool work happens. It bounds the other direction too: a Pi tool result longer than 64,000 characters is relayed head and tail with the omitted count named, so a runaway tool cannot flood agy's context.
- **No runtime dependencies.** Everything the bridge needs from MCP lives in `extensions/lib/mcp-transport.ts`: JSON-RPC 2.0 dispatch, the initialize handshake, `tools/list`, `tools/call`, `ping`, session ids, and both JSON and SSE framing. The official SDK is a dev dependency, so the bridge tests keep driving this server with a real client and `agy` itself still connects to it — while an install of this package pulls nothing. Pi supplies the peer packages. `npm audit` is clean, and CI blocks on high or critical advisories and missing registry attestations.
- **Initial provider phases and delegated runs share a directory lock.** When a provider phase parks on a Pi tool, it releases the lock. Another Pi session in the same directory can then start a turn with its own driver and tool bridge. Resuming a parked turn never waits for the lock.
- **Provider quota failures keep your model selection.** A reported quota or rate-limit error points to `/agy usage` for reset times and `/model` for switching quota families. Pi does not automatically resubmit the turn.
- **A signed-out run fails immediately.** agy waits on a browser sign-in that cannot happen inside a
  delegated run or a provider turn. That stderr line stops the child and returns one recovery
  sentence, rather than the run idling out its timeout. The OAuth URL is never copied into Pi.
- **A turn fails on silence, not on duration.** agy can legitimately emit nothing while one shell tool or one large edit runs, and a flat per-turn deadline killed those turns mid-work. A live phase now stops only after 15 minutes with no stream activity, and a 30-minute ceiling bounds a phase that keeps emitting activity without finishing. The error says which one fired: `went quiet for 15m with no stream activity` or `timed out`. A phase parked on a Pi tool is owned by Pi and has its own deadline.
- **The prompt cache lives upstream, and it outlives a process.** Most of a turn's input is a stable prefix (agy's own system prompt and built-in tool schemas, plus the bridged MCP schemas), so a continued conversation reads it from the provider cache instead of paying for it again: a live two-turn check on one child reported `input 10181 / cache_read 0`, then `input 2119 + cache_read 8137`. Measured on agy 1.5.15, that cache survives a *process* restart too — a second process resuming the same conversation reported `cache_read 28626` on its first turn — so the win comes from continuing the conversation, not from keeping one child alive. The child is still kept for 15 minutes of idle, matching the cache lifetime, because a cold start is latency you do not need to pay inside that window.
- **Usage is reported per step, not as a running total.** An `agent_response` step carries the usage of that single request, which is what Pi reads for context-window fill and tokens per second, so each phase of a tool loop reports its own cost instead of every earlier step summed into the last one. A build that omits step usage falls back to `result.usage` — cumulative across steps and turns — differenced against the last snapshot so nothing is double counted. That snapshot is remembered per conversation across recycles (bounded to eight), which is what lets a respawned child still report the `cache_read` of its first resumed turn instead of a blank row.
- **A new process continues the conversation instead of replaying it.** What the last completed turn sent — transcript length, prefix and reply fingerprints, a hash of the system prompt, the bridged tool catalog key, and the conversation's cumulative usage — is recorded per Pi session and directory in `agy-sessions.json`. A fresh process validates that record against the transcript it is about to send and, when it still holds, sends only the new messages; a stale one degrades to a full prompt. The recorded usage snapshot is what lets that first turn report its own tokens instead of a blank row: measured `input 2674 + cache_read 7249` when the upstream prefix cache answered and `input 9732` when it did not, against `~19k` for the same turn replayed in full.
- **A diverged transcript starts a new conversation.** After a `/tree` rewind, a regenerated reply or a compaction, agy's server-side conversation still holds turns Pi no longer has. Resuming it would put the abandoned turns in the model's context and replay the kept ones a second time, so the next turn starts clean and sends the transcript as the whole conversation. A changed system prompt or tool catalog is *not* divergence: that history is still valid, so it resumes.
- **`/agy doctor` explains the last prompt for each provider session in this workspace.** It shows whether pi-agy prepared only new messages or full context and why it fell back, including when a saved conversation could not be matched to the transcript. It reports positive cache-read counts from agy's per-turn usage, but does not infer a reason for a cache miss.

## Development

```bash
npm run gate          # typecheck + full suite + installed tarball + all synthetic bridge contracts
npm run gate:portable # no POSIX shell fixtures or real agy; CI runs it on macOS and Windows
npm test              # full suite, including the replayed protocol corpus
npm run typecheck
npm run test:live     # read-only, no inference
npm run test:bridge   # billable: deny-rule and park-path evidence
npm run test:provider # billable: two turns, usage and reuse
npm run test:lean-resume  # billable: four turns in isolated real Pi sessions (Unix)
npm run test:bridge-contract  # synthetic wiring check, no agy process or inference
npm run test:bridge-contract -- --lean
npm run test:bridge-contract -- --lean-missing-auth
PI_AGY_TEST_LEAN=1 npm run test:bridge  # billable: 64-tool lean catalog, schema lookup and polling
npm run corpus:capture  # billable: re-record tests/fixtures/agy-corpus from the installed CLI
npm run corpus:surface -- --check  # report documented CLI flag drift against the local agy
```

`tests/fixtures/agy-corpus` holds real, redacted transcripts that `npm test` replays without a CLI. An agy upgrade is meant to fail there on purpose: a new record, event or field breaks the drift check until it is modeled or explicitly ignored, and a changed outcome breaks the scenario's pinned expectation. Its [README](tests/fixtures/agy-corpus/README.md) has the regeneration and review routine.

Linux CI runs the full gate on the minimum supported Node (22.19.0) and the latest Node 22 and 24 releases. The minimum-version job treats incompatible dependency engine declarations as install errors. `npm run test:pack-consumer` installs the actual tarball offline in a temporary path with spaces. It checks that npm installs no additional runtime packages when Pi supplies the peers, and that Pi discovers the extension, provider, commands, and delegation skill. It does not publish or run inference. The smaller macOS and Windows gate includes that check, config persistence, lean-home staging, resume planning, quota hints, model and stream parsing, and all synthetic bridge modes. It does not qualify real agy sign-in, launches, or process-tree cleanup on those systems.

`test:live` only reads your installed CLI. `test:bridge-contract` drives the provider's real registration, tool projection and loopback MCP transport against an in-memory fake `agy` child: one active Pi tool is listed beside the five bridge builtins, a fixed synthetic call round-trips, a second client initializes on the same bridge, and any real process launch fails the run. It proves local wiring only, not that agy discovers a model or answers a turn. `test:bridge` proves the `--settings` deny document really stops agy's built-in shell tool — with a positive control, so a pass can't mean the model just declined to act — reports how many bridged calls one turn produces, and holds a tool result until the real CLI opens a long poll (adds at least 20 seconds). `test:provider` spends two short turns on a low-effort model from the live catalog to assert streamed text, the conversation id, native usage, and that a reused process reports a delta rather than cumulative counters. Both billable checks print the discovered model they select; pass `-- <model-id>` to override it.

Tests use the Pi SDK fixture pinned to version 1.5.2.

## License

MIT
