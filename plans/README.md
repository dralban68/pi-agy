# Engineering notes and plans

For current setup and behavior, start with the [project README](../README.md). For what shipped, check the [changelog](../CHANGELOG.md). Numbered plans and probe results describe the checkout and CLI version at the time they were written; they are not current instructions or support guarantees.

## Evidence by area

| Area | Start here |
| --- | --- |
| Lean provider | [Stream-JSON probe, cold resume, and tool discovery](evidence/024-stream-json-lean-probe.md) |
| Protocol drift | [Replayed corpus and CLI flag inventory](evidence/025-protocol-corpus.md) |
| Structured delegation | [Live output and failure probes](evidence/026-structured-delegation.md) |
| Setup and sign-in | [Setup and ACP sign-in relay](021-setup-and-signin-relay.md) |
| Prompt caching | [Stable workspace paths and transcript continuity](020-prompt-cache-continuity.md) |
| Provider lifecycle | [State ownership fixes](evidence/015-provider-state-fixes.md) and [MCP session lifecycle](evidence/004-bridge-sessions-review.md) |
| Bridge verification | [Diagnostic design](evidence/007-bridge-diagnostics-design.md) and [synthetic contract evidence](evidence/007-bridge-contract-verification.md) |
| Model discovery | [Provider model refresh](evidence/017-automatic-model-refresh.md) and [`/agy` model selection](evidence/018-agy-command-model-discovery.md) |
| Security and dependencies | [Findings and dispositions](../findings/STATUS.md) and [dependency baseline](evidence/001-dependency-baseline.md) |

## Archive

- [Historical planning index](HISTORY.md): the original status tables, worktree checkpoints, and review trail. Conflicting status statements reflect different points in time.
- [`evidence/`](evidence/): design notes, focused reproductions, probe results, and reviews.
- [`execution/`](execution/) and [`patches/`](patches/): retained execution receipts and incremental review patches. Use these to trace a historical decision, not to infer the current implementation or replay old patches.

Use the [development commands](../README.md#development) to verify the current tree. Prefer a short evidence note that names the revision, environment, commands, and limitations over adding raw logs to this index.
