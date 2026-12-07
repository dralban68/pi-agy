import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

/** Bounds for transcript rendering into a single turn prompt. */
const MAX_HISTORY_CHARS = 24_000;
const MAX_SYSTEM_CHARS = 8_000;
const MAX_MESSAGE_CHARS = 6_000;

/** Minimal structural transcript message (subset of Pi's Message). */
export interface ProviderTranscriptMessage {
  role: string;
  content?: unknown;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
}

export function textOfContent(content: unknown, imagePath?: (block: object) => string | undefined): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === "string") {
        parts.push(block);
      } else if (block && typeof block === "object") {
        const record = block as Record<string, unknown>;
        if (record.type === "text" && typeof record.text === "string") {
          parts.push(record.text);
        } else if (record.type === "image") {
          const staged = imagePath?.(block);
          parts.push(
            staged ?? "[image omitted: agy provider turns are text-only]",
          );
        } else if (record.type === "toolCall") {
          parts.push(`[tool call: ${String(record.name ?? "unknown")}]`);
        } else if (record.type === "thinking" && typeof record.thinking === "string") {
          parts.push(record.thinking);
        }
      }
    }
    return parts.join("\n");
  }
  return "";
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + "…";
}

export interface PromptImageBlock {
  /** Identity of the transcript block (lookup key, never serialized). */
  block: object;
  data: string;
  mimeType: string;
}

export interface StagedImages {
  /** Per-turn subdir, undefined when nothing stageable. */
  dir: string | undefined;
  /** Block identity → absolute path (order-independent lookup). */
  paths: Map<object, string>;
  /** Remove this staging (idempotent, never throws). */
  cleanup: () => Promise<void>;
}

/** Cap staged images per invocation (count and per-file size). */
export const MAX_STAGED_IMAGES = 8;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
};

export function imageExtension(mimeType: string): string {
  return IMAGE_EXTENSIONS[mimeType.toLowerCase()] ?? "bin";
}

/** Collect image blocks in transcript order, optionally only matching tool result(s). */
export function collectImageBlocks(
  messages: ProviderTranscriptMessage[],
  onlyToolCallId?: string | ReadonlySet<string>,
): PromptImageBlock[] {
  const blocks: PromptImageBlock[] = [];
  for (const message of messages) {
    if (onlyToolCallId !== undefined) {
      if (message.role !== "toolResult") continue;
      if (typeof onlyToolCallId === "string") {
        if (message.toolCallId !== onlyToolCallId) continue;
      } else if (!message.toolCallId || !onlyToolCallId.has(message.toolCallId)) {
        continue;
      }
    }
    const content = message.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (typeof block !== "object" || block === null) continue;
      const record = block as Record<string, unknown>;
      if (record.type !== "image") continue;
      if (typeof record.data !== "string" || typeof record.mimeType !== "string") continue;
      blocks.push({ block, data: record.data, mimeType: record.mimeType });
    }
  }
  return blocks;
}

/** Strict base64 (Node's decoder silently strips non-alphabet chars). */
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Cheap upper bound on the base64 length for `MAX_IMAGE_BYTES`: anything longer
 * decodes to more bytes, so it can be rejected without scanning or allocating.
 * Generous by up to two bytes (padding granularity); `decodedImageBytes` makes
 * the exact call, still before decoding.
 */
export const MAX_ENCODED_IMAGE_CHARS = 4 * Math.ceil(MAX_IMAGE_BYTES / 3);

/**
 * Decoded byte count for a structurally valid base64 string, without decoding.
 * Exact: four characters carry three bytes, minus one byte per padding char.
 */
export function decodedImageBytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return (data.length / 4) * 3 - padding;
}

function decodeImageData(data: string): Buffer | undefined {
  if (typeof data !== "string" || data.length === 0 || data.length % 4 !== 0) return undefined;
  // Bound the input before touching it. Decoding first and comparing after
  // means an oversized attachment allocates its full payload — and the string
  // scan is O(len) — before the cap can reject it, which is a memory-exhaustion
  // path rather than a validation rule.
  if (data.length > MAX_ENCODED_IMAGE_CHARS) return undefined;
  const declared = decodedImageBytes(data);
  if (declared === 0 || declared > MAX_IMAGE_BYTES) return undefined;
  if (!STRICT_BASE64_RE.test(data)) return undefined;
  try {
    const bytes = Buffer.from(data, "base64");
    if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) return undefined;
    return bytes;
  } catch {
    return undefined;
  }
}

/** Stable staging root (0700), normally shared across Pi processes. */
let imageStagingRoot: string | undefined;
const privateStagingRoots = new Set<string>();

/** Live staging dirs (teardown sweep; per-turn cleanup disposes handles). */
const liveStagingDirs = new Set<string>();

export function getLiveImageStagingCount(): number {
  return liveStagingDirs.size;
}

/**
 * Workspace-scoped staging root for `--add-dir`.
 *
 * Every agy child in the process used to receive the same staging root, so a
 * model running in one workspace could list and read the attachments another
 * workspace had staged for its own turn (overlapping turns, including a turn
 * parked on Pi tools). One root per workspace keeps staging readable by the
 * child that needs it and nothing else; the shared parent stays 0700.
 */
export async function ensureImageStagingRoot(workspaceDir?: string): Promise<string> {
  const root = await ensureSharedImageStagingRoot();
  if (!workspaceDir) return root;
  const scoped = path.join(root, createHash("sha256").update(path.resolve(workspaceDir)).digest("hex").slice(0, 16));
  await mkdir(scoped, { recursive: true, mode: 0o700 });
  return scoped;
}

/** Name of the staging root; stable so every process hands agy the same path. */
const STAGING_ROOT_NAME = "pi-agy-images";
/** Leftovers older than this are swept when a process first resolves the root. */
const STAGING_SWEEP_MS = 24 * 60 * 60_000;
const STAGING_DIR_NAME = /^[a-f0-9]{16}$/;

/**
 * Resolve (creating once) the staging root that workspace scopes live in.
 *
 * The path is *stable* rather than a per-process `mkdtemp`. Every agy child is
 * invoked with this directory in `--add-dir`, so a fresh path per process
 * changed the workspace surface agy sees and busted the upstream prompt cache on
 * the next resumed turn: measured on 1.5.15, a cold resume read 0 cached tokens
 * with a per-process root and ~7.3k with a fixed one.
 *
 * Stability must not cost the ownership guarantee the old `mkdtemp` gave, so the
 * directory is verified (not a symlink, a directory, owned by this user) before
 * it is used, and a path that fails any check falls back to a private one.
 */
async function ensureSharedImageStagingRoot(): Promise<string> {
  if (imageStagingRoot) return imageStagingRoot;
  const stable = path.join(os.tmpdir(), STAGING_ROOT_NAME);
  try {
    await mkdir(stable, { recursive: true, mode: 0o700 });
    const info = await lstat(stable);
    const uid = process.getuid?.();
    if (info.isSymbolicLink() || !info.isDirectory() || (uid !== undefined && info.uid !== uid)) {
      throw new Error("staging root is not a directory owned by this user");
    }
    await chmod(stable, 0o700).catch(() => undefined);
    imageStagingRoot = stable;
    await sweepStaleStaging(stable);
  } catch {
    // Never write through a path this user does not own.
    const fallback = await mkdtemp(path.join(os.tmpdir(), `${STAGING_ROOT_NAME}-`));
    privateStagingRoots.add(fallback);
    imageStagingRoot = fallback;
    await chmod(fallback, 0o700).catch(() => undefined);
  }
  return imageStagingRoot;
}

/**
 * Reap individual abandoned turns, not reusable workspace scopes. A scope
 * can gain a new turn at any moment; per-turn paths are random and never reused.
 */
async function sweepStaleStaging(root: string): Promise<void> {
  const cutoff = Date.now() - STAGING_SWEEP_MS;
  try {
    const scopes = await readdir(root, { withFileTypes: true });
    for (const scope of scopes) {
      if (!scope.isDirectory() || !STAGING_DIR_NAME.test(scope.name)) continue;
      const scopePath = path.join(root, scope.name);
      const turns = await readdir(scopePath, { withFileTypes: true }).catch(() => []);
      for (const turn of turns) {
        if (!turn.isDirectory() || !STAGING_DIR_NAME.test(turn.name)) continue;
        const target = path.join(scopePath, turn.name);
        if (liveStagingDirs.has(target)) continue;
        try {
          const info = await lstat(target);
          if (info.isDirectory() && info.mtimeMs < cutoff) await rm(target, { recursive: true, force: true });
        } catch {
          // Another process may be reaping it already.
        }
      }
    }
  } catch {
    // A failed sweep only costs disk.
  }
}

/** Tests and teardown: forget the resolved root so the next call re-resolves. */
export function resetImageStagingRoot(): void {
  imageStagingRoot = undefined;
}

/**
 * Materialize image blocks as files agy's tools can open. Newest transcript
 * images win (oldest starve first) so a fresh attachment is never dropped
 * behind history. Failures degrade to omitted notes, never to turn
 * failures. Each call owns its subdir; dispose via the returned cleanup.
 */
export async function stageImages(
  blocks: PromptImageBlock[],
  workspaceDir?: string,
): Promise<StagedImages> {
  const paths = new Map<object, string>();
  const noop = async (): Promise<void> => undefined;
  const bounded = blocks.slice(-MAX_STAGED_IMAGES);
  if (bounded.length === 0) return { dir: undefined, paths, cleanup: noop };
  let root: string;
  try {
    root = await ensureImageStagingRoot(workspaceDir);
  } catch {
    return { dir: undefined, paths, cleanup: noop };
  }
  const dir = path.join(root, randomBytes(8).toString("hex"));
  try {
    await mkdir(dir, { mode: 0o700 });
  } catch {
    return { dir: undefined, paths, cleanup: noop };
  }
  liveStagingDirs.add(dir);
  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    liveStagingDirs.delete(dir);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  };
  for (let index = 0; index < bounded.length; index++) {
    const block = bounded[index];
    const bytes = decodeImageData(block.data);
    if (!bytes) continue;
    const file = path.join(dir, `image-${index}.${imageExtension(block.mimeType)}`);
    try {
      await writeFile(file, bytes, { mode: 0o600 });
      await chmod(file, 0o600);
    } catch {
      continue;
    }
    paths.set(block.block, file);
  }
  if (paths.size === 0) {
    await cleanup();
    return { dir: undefined, paths, cleanup: noop };
  }
  return { dir, paths, cleanup };
}

/** Remove this process's staging without touching the shared workspace roots. */
export async function clearImageStaging(): Promise<void> {
  const dirs = [...liveStagingDirs];
  const privateRoots = [...privateStagingRoots];
  liveStagingDirs.clear();
  privateStagingRoots.clear();
  resetImageStagingRoot();
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)));
  await Promise.all(privateRoots.map((root) => rm(root, { recursive: true, force: true }).catch(() => undefined)));
}

function formatHistoryEntry(
  message: ProviderTranscriptMessage,
  imageRef: (block: object) => string | undefined,
): string | undefined {
  const text = clip(textOfContent(message.content, imageRef).trim(), MAX_MESSAGE_CHARS);
  if (!text) return undefined;
  let label: string;
  if (message.role === "user") label = "User";
  else if (message.role === "assistant") label = "Assistant (previous turn)";
  else if (message.role === "toolResult") {
    label = `Tool result (${message.toolName ?? "tool"}${message.isError ? ", error" : ""})`;
  } else if (message.role === "system") label = "System";
  else label = message.role;
  return `${label}: ${text}`;
}

function makeImageRef(imagePaths?: Map<object, string>): (block: object) => string | undefined {
  return (block: object): string | undefined => {
    const file = imagePaths?.get(block);
    return file
      ? `[attached image saved at ${file} — open it with your file tools to view it]`
      : undefined;
  };
}

/**
 * Deterministic fingerprint of one block of text (the system prompt), so a
 * prelude comparison can be persisted without storing the prompt itself.
 */
export function textFingerprint(text: string): string {
  return `s${text.length}-${createHash("sha256").update(text).digest("hex").slice(0, 16)}`;
}

/**
 * Deterministic fingerprint of a transcript prefix so resumed turns can
 * detect compaction, /tree rewinds, replaced replies, or edited history
 * (including image payloads and tool-call arguments) and fall back to a
 * full prompt instead of sending a delta.
 */
export function transcriptFingerprint(messages: readonly ProviderTranscriptMessage[]): string {
  const hash = createHash("sha256");
  const mix = (value: string): void => {
    hash.update(value);
    hash.update("\u001f");
  };
  for (const message of messages) {
    mix(message.role);
    if (message.toolCallId) mix(`id:${message.toolCallId}`);
    if (message.toolName) mix(`tool:${message.toolName}`);
    if (message.isError) mix("err:1");
    const content = message.content;
    if (typeof content === "string") {
      mix(`t:${content}`);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (typeof block === "string") {
          mix(`t:${block}`);
        } else if (block && typeof block === "object") {
          const record = block as Record<string, unknown>;
          if (record.type === "text" && typeof record.text === "string") {
            mix(`t:${record.text}`);
          } else if (record.type === "thinking" && typeof record.thinking === "string") {
            mix(`th:${record.thinking}`);
          } else if (record.type === "image") {
            mix(`img:${String(record.mimeType ?? "")}:${String(record.data ?? "")}`);
          } else if (record.type === "toolCall") {
            let serializedArgs = "";
            try {
              serializedArgs = JSON.stringify(record.arguments ?? {});
            } catch {
              serializedArgs = "[unserializable]";
            }
            mix(`tc:${String(record.id ?? "")}:${String(record.name ?? "")}:${serializedArgs}`);
          }
        }
      }
    }
    hash.update("\u001e");
  }
  return `m${messages.length}-${hash.digest("hex").slice(0, 16)}`;
}

export interface RenderProviderPromptOptions {
  bridgeEnabled?: boolean;
  /** Active bridged Pi tool names exposed via the pi-agy-tools MCP server. */
  bridgedToolNames?: readonly string[];
}

/**
 * Render Pi transcript messages into a full agy turn prompt (used for fresh
 * conversations, model switches, compaction, or /tree rewinds). The latest
 * message is authoritative; earlier history is bounded reference. Active Pi
 * tools are bridged over the localhost `pi-agy-tools` MCP server.
 */
export function renderProviderPrompt(
  messages: ProviderTranscriptMessage[],
  systemPrompt?: string,
  imagePaths?: Map<object, string>,
  options?: RenderProviderPromptOptions,
): string {
  const imageRef = makeImageRef(imagePaths);
  const lines: string[] = [];
  if (systemPrompt?.trim()) {
    lines.push("System instructions:", clip(systemPrompt.trim(), MAX_SYSTEM_CHARS), "");
  }
  if (options?.bridgeEnabled === false) {
    lines.push("The Pi tool bridge is disabled for this turn. Do not call pi-agy-tools MCP tools.", "");
  } else if (options?.bridgedToolNames && options.bridgedToolNames.length > 0) {
    lines.push(
      `Pi tool bridge (pi-agy-tools MCP server): ${options.bridgedToolNames.join(", ")}.`,
      "Prefer these pi-agy-tools MCP tools over built-in workspace file/shell tools so Pi can render native tool cards, run approval gates, and track touched files.",
      // Keyed to the server, because server presence is what follows the deny
      // policy: a bridge pi-agy cannot use is launched without it and without
      // the deny document. Telling agy to fall back to its native shell
      // unconditionally sent it into a refused `run_command` on every healthy
      // bridge, and the turn then read as blocked.
      "If a bridged tool you need is missing while the pi-agy-tools server is in your toolset, agy's own shell and write tools are denied for this turn: name the missing tool and why you needed it instead of substituting a native one. If the server itself is absent, say that the bridge was unavailable and continue with the tools you do have.",
      "",
    );
  } else if (options?.bridgeEnabled) {
    lines.push("The Pi tool bridge is enabled, but no workspace Pi tools are exposed for this turn.", "");
  }
  const history = messages.slice(0, -1);
  const rendered: string[] = [];
  let budget = MAX_HISTORY_CHARS;
  for (let i = history.length - 1; i >= 0 && budget > 0; i--) {
    const entry = formatHistoryEntry(history[i], imageRef);
    if (!entry) continue;
    if (entry.length > budget) break;
    budget -= entry.length;
    rendered.unshift(entry);
  }
  if (rendered.length > 0) {
    lines.push("Conversation history (reference only; the current message is authoritative):", ...rendered, "");
  }
  const last = messages[messages.length - 1];
  const current = last ? textOfContent(last.content, imageRef).trim() : "";
  const currentLabel = last && last.role !== "user" ? `Current message (${last.role}):` : "Current message:";
  lines.push(currentLabel, current || "(empty — respond with a brief acknowledgement)");
  return lines.join("\n");
}

/**
 * Render only the new delta messages for an already-synced resumed agy
 * conversation, avoiding redundant system prompt and transcript replay.
 */
export function renderProviderDeltaPrompt(
  deltaMessages: ProviderTranscriptMessage[],
  imagePaths?: Map<object, string>,
): string {
  const imageRef = makeImageRef(imagePaths);
  if (deltaMessages.length === 1 && deltaMessages[0].role === "user") {
    const current = textOfContent(deltaMessages[0].content, imageRef).trim();
    return current || "(empty — respond with a brief acknowledgement)";
  }
  const lines: string[] = [];
  const earlier = deltaMessages.slice(0, -1);
  const rendered: string[] = [];
  let budget = MAX_HISTORY_CHARS;
  for (let i = earlier.length - 1; i >= 0 && budget > 0; i--) {
    const entry = formatHistoryEntry(earlier[i], imageRef);
    if (!entry) continue;
    if (entry.length > budget) break;
    budget -= entry.length;
    rendered.unshift(entry);
  }
  if (rendered.length > 0) {
    lines.push("Additional context since last turn:", ...rendered, "");
  }
  const last = deltaMessages[deltaMessages.length - 1];
  const current = last ? textOfContent(last.content, imageRef).trim() : "";
  const currentLabel = last && last.role !== "user" ? `Current message (${last.role}):` : "Current message:";
  lines.push(currentLabel, current || "(empty — respond with a brief acknowledgement)");
  return lines.join("\n");
}
