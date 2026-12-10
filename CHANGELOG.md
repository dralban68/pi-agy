<!--
Format: one line per user-visible change. State what changed for the user, not how
it was proven or which test fails without it — evidence, reproductions and design
reasoning belong in the commit body. Group by release only; themed subsections are
for releases big enough to need them.
-->

## Unreleased

- Pi sessions in the same process can use Antigravity models independently, including a child session whose parent is waiting on a Pi tool.
- Ending one Pi session no longer cancels background `agy_execute` runs started by another session in the same process: `agy_tasks` lists only the calling session's tasks and refuses handles started elsewhere.

## 0.10.4

- A worker that exits mid-character no longer corrupts the first response from its replacement.

## 0.10.3

- Provider turns use the shared Pi agent runtime to write `stream-json` frames and capture bounded UTF-8 stderr diagnostics. The provider keeps its existing process-tree cleanup.
- The verification approval names the actual Justfile entry on case-insensitive filesystems, including when it is a symlink.

## 0.10.2

- A turn in which agy's own shell or file-write call was refused now says so after the answer, names the refused tool, and distinguishes a bridge that served its catalog from one agy never attached to. Previously agy ended such a turn as a success and the refusal appeared only as the model's own "I am blocked" prose.
- The provider prompt no longer tells agy to fall back to its own shell and write tools while a bridged turn denies them; it names the missing bridged tool instead, and only suggests native tools when the bridge itself is absent.
- `/agy doctor` and `/agy bridge` say whether agy ever listed the bridge's catalog, so a listening bridge is no longer read as attached, and `/agy doctor` names the native tools a session deny rule refused last turn.
- A delegation run that denies agy's native shell or write tools now reports the refused calls under `agy refused native tools`; agy reports them only in its step error and still ends the run as a success.

## 0.10.1

- A turn with an unusable Pi tool bridge runs on agy’s own file and shell tools and reports the degradation after the answer, instead of refusing the turn.
- `/agy doctor` and `/agy bridge` name a bridge that is listening but cannot advertise its built-in tools, instead of showing an ambiguous empty count.
- The provider prompt tells agy to fall back to its own tools and say that the bridge was unavailable when a listed bridged tool is missing.

## 0.10.0

- With `skipPermissions` off, accept-edits delegation now applies explicit deny rules to agy’s native shell and file-write tools.
- A no-bypass run and a bridged provider turn keep your own `permissions` rules; agy replaces that whole block with the session document, so the rules are now re-sent alongside pi-agy’s two deny rules.
- Provider quota rejections explain how to check limits or switch models.
- `agy_execute` accepts an inline `json_schema` and returns agy’s validated structured output separately from the reply text.

## 0.9.0

- Opt into a smaller Antigravity provider prompt with `/agy lean on`, with on-demand Pi tool schemas and the same native shell/write restrictions.
- Closing a Pi session or sweeping old staging files no longer removes fresh attachments from another session.
- Toggling the Pi tool bridge refreshes routing instructions in the same conversation and blocks launches prepared for a stale profile.
- Resetting the Pi tool bridge closes pending starts, cancels active or parked turns using it, and refreshes idle agy children without dropping their conversations.
- The provider footer shows lean or stock mode and recent low-quota or exhausted-quota observations without extra probes.
- Config changes made from separate Pi sessions no longer overwrite each other’s unrelated settings.
- Provider turns stop on invalid bridge config or when a required Pi tool bridge fails to start.
- The documented Node.js minimum now matches the tested Pi host: 22.19.0.
- Polling a slow Pi tool waits for its result for up to 110 seconds, avoiding repeated model calls while it runs.
- Live provider and bridge checks pick a low-effort model from the current catalog instead of requiring a Flash model.
- `/agy doctor` distinguishes an unreported denial count from an explicit zero.
- A resumed turn no longer resends the previous assistant reply when Pi includes a system message.

## 0.8.6

- A turn that reasons between steps keeps each thought above the reply it produced, instead of one block of thoughts and one of replies.
- A tool-loop turn reports each step's own usage, so context-window percentage and tokens per second stop counting the earlier steps inside the last one.

## 0.8.5

- `/agy doctor` checks exact Antigravity IDs in your user `enabledModels`, suggests Pi syntax for known effort slugs, and skips the check when the live catalog is unavailable.
- `/agy doctor` explains whether the last prompt used full context or just new messages and shows cache-read tokens when reported.

## 0.8.4

- A provider turn keeps its warm `agy` for fifteen minutes, the upstream cache lifetime, instead of five.
- Usage after a recycled child reports that turn's own cache reads again, and the first turn of a new process reports real tokens instead of zeros.
- A resumed turn reads the prompt cache again: the two directories pi-agy adds to agy's workspace (the bridge config and the image staging root) are now stable per workspace instead of per process, which is what invalidated the prefix in a new Pi process. A cold resume went from 0 cached tokens to ~7.4k of 9.7k.
- A resumed conversation continues with only the new messages in a new Pi process, instead of replaying the transcript.
- A transcript that was rewound, regenerated or compacted starts a fresh agy conversation instead of appending to the stale one, and `/agy doctor` names that case.
- `/agy setup` names whether agy is missing, signed out or ready, offers Google's own installer, and starts the sign-in itself instead of asking for a second terminal.
- `/login antigravity` exists, and relays agy's own sign-in into Pi; what it stores is a marker, not a token, and `resolve` never gates on the network.
- A signed-out CLI is recognised as signed out, not as a broken one.
- `/agy doctor` points at `/agy setup` for the two failures that command fixes.
- A signed-out run no longer loses a warning to the sign-in marker's dedupe slot, and the background footer listener is detached on shutdown instead of accumulating across reloads.

## 0.8.3

- `plan` and `sandbox` ask before forwarding transcript context, naming the mode, the size and an excerpt; with no UI, or on decline, nothing leaves.
- A resumed conversation belongs to the transcript that consumed it, so another session in the same directory starts fresh.
- Reads outside any approval step are bounded and confined to the workspace.
- One bridge client can no longer make the host do unbounded work per batch.
- An oversized image is rejected before its payload is decoded, and a planted temp file can no longer redirect the catalog cache write.
- Rendered agy output carries no terminal control sequences.
- Deep effort tiers survive a cold start, and each workspace keeps its own roster and reasoning baseline.
- A tool schema that cannot be flattened without losing constraints is advertised composed instead of widened.
- The verification gate is found on the physical path, and the dialog names the directory that defines it.

## 0.8.2

- A bridged turn denies agy's own shell and write tools unconditionally, and a bridge that fails to start refuses the turn instead of running without deny rules.
- An unreadable `agy-config.json` fails closed; saves rename atomically and refuse to overwrite a file they cannot parse.
- Accept-edits probes no longer run repository git config, and the dialog names the verify loop and the file that defines it (`just ci (justfile)`).
- Attribution sees files created inside an already-untracked directory, and reads changed paths from git instead of the truncated display text.
- `truncate()` stays inside its cap, stream framing survives a dropped oversized record, id-less tool calls are refused, and an empty terminal response no longer masks denied actions.
- A successful `agy models` roster replaces the alias map instead of merging into it, so a retired alias stops resolving; the model spawned is the one the dialog showed.
- Every action in both workflows is pinned to a commit SHA, and CI declares a read-only token.
- The deny document is asserted on the launched argv by the bridge-contract gate and verified against agy 1.5.14 with its positive control.

