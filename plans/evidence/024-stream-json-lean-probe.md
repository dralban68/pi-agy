# Lean agent on stream-json (agy 1.5.25)

**Feasible without ACP.** Stream-json accepts the hidden spelling `--gemini_dir <staged-home>` and `--agent <name>` together with the existing `--settings` deny document. It rejects `--gemini-dir` for actual turns (the `--version` fast path alone is not a valid flag probe). An empty staged home triggers sign-in; a staged home reusing the CLI's existing `antigravity-cli` state initialized without another sign-in. No credentials were printed, read by the test script, or copied. Temporary directories were used; no agent or MCP configuration was written to the live home.

## What worked

- **Stock controls:** Without deny rules, the native shell and native file-write tools created both harmless marker files. With `--settings '{"permissions":{"deny":["command(*)","write_file(*)"]}}'`, both native attempts reported a user-configured deny rule and neither file was created. Both arms used the stream-json provider's usual permission-bypass flag. Thus the stock-agent fallback retained the shell/write restriction in this probe, unlike the tested ACP configuration.
- **Lean tool delivery:** Stage `config/agents/<name>/agent.md` under the temporary home (same lean frontmatter as the ACP experiment: default components and inherited customizations excluded; name-only MCP reference). Stage the authenticated pi-agy bridge document at `<staged-home>/config/mcp_config.json`, with mode `0600`; it replaces nothing globally. Launch with the lean agent, deny rules, and standard stream-json flags. The real CLI called the read-only Pi probe exactly once through `call_mcp_tool`; the model returned the exact random marker the probe generated.
- **Important negative control:** Passing only the bridge `--add-dir` worked for the stock agent but did not make the MCP tool reachable to the lean agent. That lean run's 453 input tokens were not a valid success measurement.

The successful lean read-only turn used **1,612 input tokens** with no cache reads. A stock stream-json read-only turn in the preceding probe used **12,016 uncached + 7,705 cache-read = 19,721 input tokens**; both delivered the same kind of random marker. These are sample sizes of one per working configuration, with different discovery paths and minor prompt wording differences, not a controlled latency or billing comparison.

## Prototype gates

Keep it opt-in and stream-json-only. Preserve `--settings` denial regardless of custom agent loading. Stop if staging fails or authentication is requested; don't silently retry without the lean agent. Keep the token and agent file private and scoped, preserve the normal mode untouched, and make the session/driver identity distinguish lean vs stock. Before broad use, re-run the live positive control, assert both denied native operations and real Pi tool delivery, and check cache continuity and richer Pi tool catalogs. No provider changes were made by the probe.

## Isolated real Pi cold-resume follow-up

`npm run test:lean-resume` starts separate Pi processes with only the working-tree extension and disposable settings/sessions. The first turn gives the model a random marker and asks it not to echo it. A new Pi process reopens the same Pi session and asks for the marker. The probe checks that the agy conversation ID is unchanged, only the new user text crosses stdin, and the recovered marker is exact. No active Pi package or config is changed.

| Arm (Neon Low, agy 1.5.25) | First input / cache read | Cold-resume input / cache read |
|---|---:|---:|
| Stock | 17,162 / 0 | 2,333 / 15,105 |
| Lean | 3,747 / 0 | 2,328 / 1,690 |

Both arms passed on the same transcript shape. Lean sent a smaller total context; uncached input on the warm upstream cache was almost identical. This is one sample per arm, not a billing estimate. The real Pi probe initially found an offset mismatch: delta anchors count non-system messages but the old slice indexed the raw Pi transcript, unnecessarily resending the previous assistant reply. Delta selection now indexes the non-system transcript, with a regression fixture including a Pi system frame.

## Lean tool schema discovery

`PI_AGY_TEST_LEAN=1 npm run test:bridge` offered 64 projected tools to a real agy 1.5.25 child. The requested test tool had a randomly named required argument, never supplied in the prompt, with a constant value. The child provided that exact argument, opened a long poll after 24.5 seconds, and returned the exact random output after the tool completed. The stock CLI deny control still passed. MCP tests separately verify that schema lookup returns the active schema intact, cannot see a removed tool, refuses oversized schemas, and never invokes the underlying tool. This qualifies one lookup in a representative catalog size, not every Pi tool/schema shape.
