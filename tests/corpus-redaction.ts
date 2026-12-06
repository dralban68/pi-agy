const PLACEHOLDER_RESET = "2099-01-01T00:00:00Z";
export const PLACEHOLDER_LOG_URI = "file:///workspace/redacted-subagent-log";

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function redactQuota(commandValue: unknown): boolean {
  const command = object(commandValue);
  if (command?.name !== "usage") return false;
  const groups = object(command.data)?.groups;
  if (Array.isArray(groups)) {
    for (const group of groups) {
      const buckets = object(group)?.buckets;
      if (!Array.isArray(buckets)) continue;
      for (const value of buckets) {
        const bucket = object(value);
        if (!bucket) continue;
        if (typeof bucket.remaining_fraction === "number") {
          bucket.remaining_fraction = bucket.remaining_fraction > 0 ? 0.5 : 0;
        }
        if (typeof bucket.reset_time === "string" && bucket.reset_time) bucket.reset_time = PLACEHOLDER_RESET;
        if (typeof bucket.description === "string") bucket.description = "Account quota detail redacted.";
      }
    }
  }
  return true;
}

/** Retain the NDJSON shape without keeping account quota or session log paths. */
export function redactCorpusAccountFields(stdout: string, usageCapture = false): string {
  let isUsage = usageCapture;
  return stdout.split("\n").map((line) => {
    if (!line.trim()) return line;
    let changed = false;
    const record = JSON.parse(line, (key, value: unknown) => {
      if (key !== "log_uri" || typeof value !== "string" || !value) return value;
      changed = true;
      return PLACEHOLDER_LOG_URI;
    }) as Record<string, unknown>;
    if (redactQuota(record.command)) {
      changed = true;
      isUsage = true;
    }
    const result = object(record.result);
    if (result && redactQuota(result.command)) {
      changed = true;
      isUsage = true;
    }
    if (isUsage && result && typeof result.response === "string") {
      // Same tab-delimited rows and disabled/exhausted states, without the
      // account's exact fraction or scheduled reset time.
      changed = true;
      result.response = result.response
        .replace(/(\t)(\d+(?:\.\d+)?)%(\t)/g, (_match, before, value, after) =>
          `${before}${Number(value) > 0 ? 50 : 0}%${after}`)
        .replace(/(\t)\d{4}-\d{2}-\d{2}T[^\s]+/g, (_match, tab) => `${tab}${PLACEHOLDER_RESET}`);
    }
    return changed ? JSON.stringify(record) : line;
  }).join("\n");
}
