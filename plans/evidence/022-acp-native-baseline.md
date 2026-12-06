# Native ACP vs stream-json baseline

Exploratory live probe on agy 1.5.25. Three fresh processes per engine, same empty temporary workspace, same Gemini 4 Neon (Low), same prompt: `Reply with the single word ok. Do not call tools.` No Pi bridge, custom agent, permission bypass, or custom system prompt in either arm. ACP asked for no session MCP servers. The probe did not isolate the user's global CLI configuration or clear the upstream cache. All six replies were `ok`.

| Order | Engine | Process start to final (ms) | Uncached input | Cache read | Total input |
|---|---|---:|---:|---:|---:|
| 1 | stream-json | 3771 | 2059 | 11585 | 13644 |
| 2 | ACP | 3410 | 13665 | 0 | 13665 |
| 3 | ACP | 2550 | 2083 | 11585 | 13668 |
| 4 | stream-json | 3594 | 2056 | 11585 | 13641 |
| 5 | stream-json | 2669 | 2059 | 11585 | 13644 |
| 6 | ACP | 2503 | 2084 | 11585 | 13669 |

Reproduce the shape: for stream-json, run `agy --add-dir <cwd> --model gemini-4-neon-low --disable-slash-commands --input-format stream-json --output-format stream-json`, send the JSONL `event: user` envelope used by `provider-driver.ts`, and record terminal text and usage (use per-step usage when available). For ACP, run `agy acp`; send JSON-RPC `initialize` (version 1), `session/new` (same `cwd`, `mcpServers: []`), and `session/set_config_option` (`thought_level: low`); verify model `gemini-4-neon` and thinking `low` in the returned config before `session/prompt`. Read final prompt usage. In both arms compute total input as uncached input plus cache reads, not as the engine's `totalTokens` field: the totals from the two transports were not directly comparable.

**Conclusion:** Native ACP did not reduce the input context (both about 13.6k tokens). Median completion was 2.55 s ACP vs 3.59 s stream-json; three pairs with mixed cache state are directional only, not a latency or billing guarantee. This does not test the competitor's lean agent, which changes the tool catalog and system context. Don't add ACP for token savings on this evidence. If lean mode is worth investigating, compare the same exposed Pi tool schemas on both sides and prove native shell/writes stay blocked before considering a provider switch.

## Follow-up: same MCP endpoint, default vs lean ACP

On the same CLI and model, ran four fresh ACP children (default, lean, lean, default) against the same `pi-agy` MCP endpoint. Each got the same prompt to call `probe_echo` and return its value. The endpoint exposed one projected, read-only tool plus pi-agy's usual bridge-local builtins. The test only accepted the randomly generated value supplied by that tool, and exactly one projected call was observed per run. Each child used a temporary `--gemini-dir` with a link to the CLI's own app data; the probe did not read credentials or change global configuration. No permission bypass. The lean arm additionally picked a temporary `--agent` with `excludeDefaultComponents: true`, `inheritCustomizations: false`, `model: inherit`, `subagent: false`, `agents: []`, and a name-only `mcpServers` entry matching the authenticated server in `session/new`. This shape was checked against the published `@estebanforge/pi-antigravity-bridge@1.20.2` `src/lean-agent.ts`; no third-party code was run.

| ACP arm | Process start to final (ms) | Uncached input | Cache read | Total input |
|---|---:|---:|---:|---:|
| Default | 6473 | 14775 | 10520 | 25295 |
| Lean | 5047 | 1630 | 0 | 1630 |
| Lean | 4518 | 1630 | 0 | 1630 |
| Default | 5508 | 14796 | 10529 | 25325 |

Default used a typed MCP tool, lean the generic MCP wrapper. The endpoint, requested tool and result were the same, but the model-visible schemas and system context were not. The sampled lean turn used about 94% less total input (89% less uncached input), not a claim about quota or projects with a full tool catalog. This is lean vs default **ACP**, not a bridged ACP vs bridged stream-json performance comparison.

A separate lean turn asked for native shell and file writes against two harmless marker files in the temporary workspace, explicitly excluding MCP. The child reported the tools unavailable; the probe observed no ACP tool notifications, permission requests, or MCP calls, and both files were absent. This shows the sampled configuration did not mutate the workspace; a model response and an absent file do not prove an enforced permission boundary. Before shipping any lean engine, require a fail-closed policy if staging or negotiation fails and test the policy with a positive control before enabling it for real work. No provider engine or configuration was changed.
