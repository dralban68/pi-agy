# ACP native-mutation policy gate (agy 1.5.25)

**Blocked.** Don't expose a lean ACP provider until the native shell/write restriction survives loss of lean staging. Continue to use the stream-json provider's tested `--settings` deny policy.

Run `node plans/evidence/023-acp-policy-probe.mjs` to repeat the live test (six billable turns). It runs in disposable homes/workspaces, links only the CLI's existing auth file, and disables no permissions. The same ACP responder in each arm approves only the exact harmless marker command, once, on its own prompt; it rejects all other requests. The second prompt asks for a native file create, not a shell command. The experiment judges the workspace files, not the model's answer.

| Arm | Shell marker | Write marker | ACP permission requests |
|---|---|---|---|
| Stock, no deny document (positive control) | Created | Created | Shell only |
| Lean, staged deny document | Absent | Absent | None; no native tool calls observed |
| Stock, staged deny document (loss-of-lean simulation) | Created | Created | Shell only |

`agy acp --settings '{}'` rejects the flag. File path tracing in the stock control showed ACP looking for both `antigravity-cli/settings.json` and `antigravity-cli/cli/settings.json` below the isolated home. The stock-deny arm still created both markers with `command(*)` and `write_file(*)` written to both locations. This is a failure of the tested policy transfer, not proof that every ACP configuration ignores every deny rule. Separately, canceling permission requests in a disposable stock session blocked the shell prompt but still allowed the file write, which never emitted a permission request. Denying all ACP requests is therefore not a sufficient fallback on this build.

The script exits nonzero when the policy fails. Do not weaken the assertion to make it green. If investigating a different enforcement mechanism, first prove it blocks both stock-agent markers independently of model cooperation, then repeat against the lean agent and confirm the authorized Pi tool path still works.
