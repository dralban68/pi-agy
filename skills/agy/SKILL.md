---
name: agy-delegate
description: Optional, quota-limited Antigravity delegation for substantial work
argument-hint: 'prompt="..." [model=...] [mode=plan|accept-edits|sandbox]'
license: MIT
---
# agy-delegate

Use agy sparingly; your current tools and agent are the default.

- Use `agy_execute` only when the user explicitly asks to use agy. Never delegate autonomously based on perceived benefit.
- Prefer one focused run; avoid duplicate or parallel calls. Continue only genuinely unfinished work with `conversation_id` or `continue=true`.
- Use `mode=accept-edits` for scoped implementation and `mode=plan` only when exploration without edits is useful. Do not add separate planning or cross-model review runs by default; reserve them for user requests or material risk. After edits, inspect `git diff` and run the project's documented verification command.
- Keep `context=none` unless prior discussion is needed; prefer `summary` to `recent`. Check `agy_usage` only when quota availability affects a decision.
- Use `background=true` only for long runs that need no steering; collect results with `agy_tasks collect` and cancel abandoned runs. Use `agy_agents` only when the user asks for a configured custom agent.
- Never delegate irreversible production changes.

For live steering, hand the user an interactive `agy` session in a terminal they can access rather than running `agy_execute` in a pane. Prompts sent while agy is busy queue; use Ctrl+C to interrupt the current turn before redirecting it. Standalone agy does not take pi-agy's per-directory lock, so use a separate worktree if it might overlap with Pi-managed agy work.

For tool parameters and current behavior, rely on the `agy_execute` and related tool descriptions; consult the package README for setup and configuration.
