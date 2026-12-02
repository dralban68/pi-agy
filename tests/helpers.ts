import { chmod, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resetPreflightCache } from "../extensions/lib/preflight.js";

export async function withFakeAgy<T>(
  output: string,
  fn: (bin: string) => Promise<T>,
  failures = 0,
  delayMs = 0,
  failureOutput = "",
  failureConversationId = "",
  usageOutput = "{}",
  hangAfterOutputMs = 0,
  // Every alias resolves structurally against this roster, so argv building
  // never depends on a hardcoded production fallback. Test fixture names only.
  modelsOutput = [
    "gemini-3.8-flash-low\tGemini 3.8 Flash (Low)",
    "gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)",
    "gemini-3.8-flash-high\tGemini 3.8 Flash (High)",
    "gemini-3.1-pro-low\tGemini 3.1 Pro (Low)",
    "gemini-3.1-pro-high\tGemini 3.1 Pro (High)",
    "claude-sonnet-4-6\tClaude Sonnet 4.6",
    "claude-opus-4-6-thinking\tClaude Opus 4.6 (Thinking)",
    "gpt-oss-120b-medium\tGPT-OSS 120B (Medium)",
  ].join("\n"),
  agentsOutput = "fake-agent",
  agentsFailureOutput = "",
  modelsFailureOutput = "",
): Promise<T> {
  const delaySeconds = (delayMs / 1000).toFixed(3);
  const hangSeconds = (hangAfterOutputMs / 1000).toFixed(3);
  const failureEncoded = Buffer.from(failureOutput).toString("base64");
  const usageEncoded = Buffer.from(usageOutput).toString("base64");
  const modelsEncoded = Buffer.from(modelsOutput).toString("base64");
  const agentsEncoded = Buffer.from(agentsOutput).toString("base64");
  const agentsFailureEncoded = Buffer.from(agentsFailureOutput).toString("base64");
  const modelsFailureEncoded = Buffer.from(modelsFailureOutput).toString("base64");
  const bin = await mkdtemp(path.join(os.tmpdir(), "pi-agy-bin-"));
  // Output travels via a file: argv strings are capped at ~128 KB, which
  // megabyte-scale payloads would exceed.
  await writeFile(path.join(bin, "output.b64"), Buffer.from(output).toString("base64"));
  await writeFile(
    path.join(bin, "agy"),
    `#!/usr/bin/env bash
set -eu
dir="$(cd "$(dirname "$0")" && pwd)"
count_file="$dir/invocations"
n=$(cat "$count_file" 2>/dev/null || echo 0)
echo $((n + 1)) > "$count_file"
printf '%s\\n' "$@" > "$dir/args-$n"
case "$1" in
  --version) echo "agy 1.2.0" ;;
  --output-format)
    printf '%s' '${usageEncoded}' | base64 -d
    echo
    ;;
  models)
    printf '%s\n' models >> "$dir/model-invocations"
    printf '%s' '${modelsEncoded}' | base64 -d
    echo
    if [ -n '${modelsFailureEncoded}' ]; then
      printf '%s' '${modelsFailureEncoded}' | base64 -d >&2
      exit 1
    fi
    echo "gemini-9.9-flash-medium is deprecated, use the latest" >&2
    ;;
  agents)
    if [ -n '${agentsFailureEncoded}' ]; then
      printf '%s' '${agentsFailureEncoded}' | base64 -d >&2
      exit 1
    fi
    printf '%s' '${agentsEncoded}' | base64 -d
    echo
    ;;
  *)
    if [ "${delayMs}" -gt 0 ]; then sleep "${delaySeconds}"; fi
    print_count_file="$dir/print-invocations"
    p=$(cat "$print_count_file" 2>/dev/null || echo 0)
    echo $((p + 1)) > "$print_count_file"
    if [ "$p" -lt ${failures} ]; then
      printf '%s\\n' '{"event":"init","conversation_id":"${failureConversationId}","init":{"model":"fake"}}'
      if [ -n '${failureEncoded}' ]; then
        printf '%s' '${failureEncoded}' | base64 -d
      fi
      echo "rate limit exceeded, retry later" >&2
      exit 1
    fi
    printf '%s\\n' '{"event":"init","init":{"model":"fake"}}'
    base64 -d < "$dir/output.b64"
    if [ "${hangAfterOutputMs}" -gt 0 ]; then sleep "${hangSeconds}"; fi
    ;;
esac
`,
  );
  await chmod(path.join(bin, "agy"), 0o755);

  const originalPath = process.env.PATH;
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;
  const tempRoot = path.resolve(os.tmpdir()) + path.sep;
  const hasExplicitTempAgentDir =
    originalAgentDir !== undefined && path.resolve(originalAgentDir).startsWith(tempRoot);
  if (!hasExplicitTempAgentDir) process.env.PI_CODING_AGENT_DIR = path.join(bin, "agent");
  try {
    return await fn(bin);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    resetPreflightCache();
  }
}

/** Read the argv recordings left by the fake agy binary, in invocation order. */
export async function readFakeAgyArgs(bin: string): Promise<string[][]> {
  const files = (await readdir(bin)).filter((name) => name.startsWith("args-")).sort();
  const contents = await Promise.all(files.map((name) => readFile(path.join(bin, name), "utf8")));
  return contents.map((content) => content.split("\n").filter(Boolean));
}

export function hasFlagPair(argv: string[], flag: string, value: string): boolean {
  const index = argv.indexOf(flag);
  return index !== -1 && argv[index + 1] === value;
}

