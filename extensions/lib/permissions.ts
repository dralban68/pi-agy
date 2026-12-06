/**
 * agy's own capabilities that pi-agy never grants implicitly.
 *
 * `extensions/lib/provider.ts` denies them on every bridged turn, and a
 * delegation run with `skipPermissions: false` now denies them too: agy's
 * print mode has no interactive approval path and reports
 * `permission_mode: "always-proceed"` whether or not
 * `--dangerously-skip-permissions` was passed, so leaving the deny rules out
 * would silently mean "allow" (captured in tests/fixtures/agy-corpus).
 *
 * Verified against agy 1.5.25: `command(*)` turns a native shell call into a
 * permission error even under the approval bypass, and the model then reports
 * the refusal instead of running it.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const AGY_NATIVE_DENY_RULES = ["command(*)", "write_file(*)"] as const;

/** The settings file agy reads for the home it runs with (stock: `~/.gemini`). */
export function agySettingsPath(geminiDir: string = join(homedir(), ".gemini")): string {
  return join(geminiDir, "antigravity-cli", "settings.json");
}

/**
 * The user's own `permissions` block, or `undefined` when there is none to
 * read. An unreadable or malformed settings file is not an error: the run then
 * carries pi-agy's rules alone, which is the narrower document.
 */
export function readAgyUserPermissions(settingsPath: string = agySettingsPath()): unknown {
  try {
    const parsed: unknown = JSON.parse(readFileSync(settingsPath, "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return (parsed as { permissions?: unknown }).permissions ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Session-only `--settings` JSON carrying the deny rules.
 *
 * agy treats the document as a per-key override of `settings.json`, and a
 * `permissions` key replaces that whole block rather than merging into it:
 * on agy 1.5.25, `--settings '{"permissions":{"deny":["command(*)"]}}'` made
 * `/permissions` list only the session rule, dropping a `write_file(*)` the
 * user had in their own settings. So the user's block is re-sent with the two
 * rules appended, instead of silently discarding rules they wrote.
 */
export function buildAgyDenySettings(userPermissions?: unknown): string {
  const base = userPermissions !== null && typeof userPermissions === "object" && !Array.isArray(userPermissions)
    ? (userPermissions as Record<string, unknown>)
    : {};
  const deny = Array.isArray(base.deny) ? [...(base.deny as unknown[])] : [];
  for (const rule of AGY_NATIVE_DENY_RULES) {
    if (!deny.some((entry) => entry === rule)) deny.push(rule);
  }
  return JSON.stringify({ permissions: { ...base, deny } });
}
