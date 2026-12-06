# agy protocol corpus

Real `agy` transcripts, captured once and replayed by `tests/corpus.test.ts`
without running the CLI. They exist because every parser here is written
against an undocumented stream protocol: a shape change upstream used to be
discoverable only through a failed live turn.

- `index.json` — provenance and hand-reviewed expectations per scenario.
- `<scenario>.jsonl` — the redacted stream (or single JSON envelope) as agy
  wrote it.
- `<scenario>.stderr.txt` — the redacted stderr, when the run wrote one.
- `cli-surface.json` — the flags and subcommands `agy --help` documented at the
  same version, read from stderr, which is where the CLI prints help.

Machine-local paths and conversation IDs are replaced. Subagent log URIs and
account-specific quota percentages, fractions, reset times, and bucket messages
are also replaced with placeholders. They are test data, not account readings.
Review recaptures before sharing: this is targeted redaction, not a general
secret scanner for arbitrary CLI output.

## Regenerating

```bash
npm run corpus:capture                 # all scenarios, billable, ~1 minute
npm run corpus:capture -- --only stream-turn  # only on the baseline CLI version
npm run corpus:surface                 # refresh the flag inventory
npm run corpus:surface -- --check      # report drift against the local agy
```

Every scenario runs in a temporary workspace, never in this checkout. The
models are picked from the live roster (cheap Gemini tier) rather than pinned,
so a retirement does not break capture.

After an upgrade, run both commands and review the diff:

1. `corpus:surface --check` prints added and removed flags; a removal exits
   non-zero because argv construction may depend on it.
2. `corpus:capture` checks every selected transcript for exit code, byte limits,
   and a complete result envelope before writing any fixtures. If a probe fails
   or the CLI version changes during capture, the corpus stays untouched.
   `--only` works only against a baseline with the same agy version; use a full
   capture after upgrading. `--dry-run` performs the probes but writes nothing.
   Existing expectations are preserved for review by the replay test. A new scenario starts with
   `{"TODO": "review the capture and pin expectations"}` and fails until
   someone writes the assertions. If a previously recorded stderr file is now
   absent, review that change and update its index entry and expectation before
   refreshing; capture does not delete old diagnostics.
3. Anything the parser does not model fails the drift test and names the field.
   Model it in `extensions/lib/stream.ts`, or add it to the ignored map in the
   test with the reason it is safe to drop.

## What the captures established

- Print mode reports `permission_mode: "always-proceed"` in every mode, with or
  without `--dangerously-skip-permissions`. The flag alone restricts nothing;
  the `--settings` deny rules do.
- A native shell or write call denied by a rule appears as a `tool` step in
  state `ERROR` with a `TOOL_ERROR` message, and the model narrates the refusal
  in its reply. `denied_actions` stays empty on that path.
- `/usage` arrives as a `command_result` record plus a result envelope whose
  `response` is the rendered table, with zero usage and no conversation.
- An invalid model still produces a `result` envelope (`status: ERROR`,
  `error` text) *and* a stderr line, exiting 1.
- Plan mode is the only captured mode whose `init.expanded_commands` is
  non-empty: agy expands its own `plan` system command.
