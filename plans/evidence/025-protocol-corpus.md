# Protocol corpus: replaying real agy output without a live CLI (agy 1.5.25)

Status: implemented, `npm test`. Reads only. The captures cost eight short
turns on a cheap Gemini tier; Claude/GPT quota was exhausted at the time, so
the roster choice came from `agy models` rather than a pinned id.

## Why

Every parser in this repository is written against an undocumented protocol:
`stream-json` events, `step_update` shapes, the `--output-format json`
envelope, and stderr wording. Before this corpus, the only evidence that a
shape still matched came from billable live jobs, which cannot run in CI, and
from hand-written fixtures that encode what the author believed agy emits. An
upstream change would have reached a user as a degraded or empty answer.

`tests/fixtures/agy-corpus/` now holds eleven redacted transcripts:
single-step turns, a native tool loop, a plan run, a reasoning-tier run, two
`skipPermissions: false` runs (write and shell), an explicit deny-rule run, a
subagent run, `/usage`, the non-stream JSON envelope, and an invalid model.
`tests/corpus.test.ts` replays them hermetically: framing through
`appendStreamChunk` at awkward chunk sizes, field-by-field accumulation, the
pinned outcome for each scenario, and the delegation path end to end through a
fake child.

`npm run corpus:surface` records the flags and subcommands in `agy --help`
(printed to stderr, not stdout). `--check` reports additions and exits non-zero
on a removal, because argv construction may depend on it.

## What the captures established

- **`skipPermissions: false` restricted nothing.** Every captured print-mode
  run reported `permission_mode: "always-proceed"`, including runs without
  `--dangerously-skip-permissions`, in plan mode, and in accept-edits. A
  no-bypass run created `denied.txt` and ran a shell command. agy's print mode
  has no interactive approval path, so omitting the flag only removed a marker
  the CLI ignores while proceeding. This contradicted the config comment and
  the README, both of which implied agy's own checks still applied.
- **The deny rules are the actual barrier.** With
  `--settings '{"permissions":{"deny":["command(*)","write_file(*)"]}}'` (the
  document the provider already sends), the write and the shell command became
  `tool` steps in state `ERROR` with `TOOL_ERROR` messages naming the deny
  rule, and the replies narrated the refusal. `denied_actions` stayed empty on
  that path, which matches the existing synthetic tests: the refusal is a tool
  error, not an envelope field.
- **`/usage` has two halves.** A `command_result` record carries structured
  quota (`remaining_fraction` as a float, per bucket), and the result envelope
  repeats it as rendered text with zero usage and no conversation. The parser
  currently ignores `command_result`; the rendered text is enough for
  `checkAgyUsage`, but the structured half is available if text parsing ever
  needs replacing.
- **Plan mode is the only mode with `init.expanded_commands` non-empty**
  (`[{name:"plan",type:"system"}]`): agy expands its own `plan` system command.
  That is the same mechanism the `--disable-slash-commands` comment in
  `args.ts` warns about.
- **An invalid model produces both a result envelope and stderr.** The
  envelope has `status: ERROR`, empty `response`, and the full model list in
  `error`; the process exits 1. `spawn.ts` already surfaces `terminal_error`,
  so this is a pinned shape rather than a gap.

## What changed

- `extensions/lib/permissions.ts` holds the deny rules once;
  `buildProviderPermissionSettings` and `args.ts` both use it. A delegation run
  with `skipPermissions: false` now sends the deny document, so the setting
  means what the config documents instead of nothing.
- `stream.ts` models the `init` fields that carried real information:
  `permission_mode`, `tools`, `expanded_commands`.
- `tests/fixtures/agy-corpus/README.md` documents the capture/redaction/review
  routine; `capture` preserves existing expectations so a changed outcome is a
  failing test, not a silently rewritten fixture.

## Limits

- No capture contains `thinking_delta`, `thought_delta`, or `denied_actions`:
  agy 1.5.25 narrates reasoning as `agent_response` steps with thinking tokens
  in usage, and the deny path does not populate the field. Those parser branches
  still rest on synthetic tests and the bridge contract.
- The corpus pins one version's behaviour. It detects drift only after a
  re-capture; `corpus:surface` is the cheap early warning and requires a local
  signed-in CLI, not CI.
- Captures are machine-specific in model *choice* (the roster is read live) but
  not in content: prompts, argv, and redaction are in the index so a diff is
  reviewable.

## `--settings` replaces a `permissions` block (measured, no inference)

`agy --settings` is a per-key override of `settings.json`, and a `permissions`
key in it replaces that whole block instead of merging into it. Measured on
1.5.25 with a temporary `HOME` (print mode honours it; unlike `acp`, it has no
`--gemini-dir` flag) and the print-mode `/permissions` command, which lists the
effective rules and spends no tokens:

- global `{"permissions":{"deny":["write_file(*)"]}}` → `global deny write_file(*)`
- the same file plus `--settings '{"permissions":{"deny":["command(*)"]}}'` →
  `global deny command(*)` only: the user's `write_file(*)` was gone.
- the merged document (user block + both rules) is accepted and lists both.

So a no-bypass delegation, and every bridged provider turn that sends the deny
policy, would have discarded a user's own `allow`/`deny` entries. Both surfaces
now re-send the user's block from `<gemini dir>/antigravity-cli/settings.json`
with the two rules appended; an unreadable file falls back to the deny-only
document. Lean turns read the staged home, which symlinks the real
`antigravity-cli` directory, so they carry the same block.
