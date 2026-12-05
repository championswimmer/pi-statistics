/**
 * Pure Node session JSONL & extension sidecar scanner for `pi-statistics`.
 *
 * Reads local Pi session transcripts and `<agentDir>/<ext>/usage.jsonl` sidecars
 * without storing conversation content, prompts, or tool arguments.
 */
import { createHash } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseExtraSessionDirs } from "./settings.ts";
import type {
  ModelCallRecord,
  SessionRecord,
  SidecarCallRecord,
  TokenUsage,
  ToolCallRecord,
} from "./types.ts";

const SUBAGENT_PATH_RE = /[/\\]run-[^/\\]+[/\\]session\.jsonl$/i;

const KNOWN_ENTRY_TYPES = new Set([
  "session",
  "message",
  "model_change",
  "thinking_level_change",
  "compaction",
  "branch_summary",
  "custom",
  "custom_message",
  "usage",
  "session_info",
  "context_edit",
  "label",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toFiniteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return undefined;
}

export function extractTokenUsage(raw: unknown): TokenUsage | null {
  if (!isRecord(raw)) return null;
  const input = toFiniteNumber(raw.input ?? raw.inputTokens ?? raw.promptTokens);
  const output = toFiniteNumber(raw.output ?? raw.outputTokens ?? raw.completionTokens);
  const cacheRead = toFiniteNumber(raw.cacheRead ?? raw.cacheReadTokens ?? raw.cachedTokens);
  const cacheWrite = toFiniteNumber(raw.cacheWrite ?? raw.cacheWriteTokens);
  const reasoning = toFiniteNumber(raw.reasoning ?? raw.reasoningTokens);

  let cost = 0;
  if (typeof raw.cost === "number" && Number.isFinite(raw.cost) && raw.cost >= 0) {
    cost = raw.cost;
  } else if (isRecord(raw.cost)) {
    const total = raw.cost.total;
    if (typeof total === "number" && Number.isFinite(total) && total >= 0) {
      cost = total;
    } else {
      cost =
        toFiniteNumber(raw.cost.input) +
        toFiniteNumber(raw.cost.output) +
        toFiniteNumber(raw.cost.cacheRead) +
        toFiniteNumber(raw.cost.cacheWrite);
    }
  }

  return { input, output, cacheRead, cacheWrite, reasoning, cost };
}

export function zeroUsage(): TokenUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0 };
}

export function hasNonZeroUsage(usage: TokenUsage): boolean {
  return (
    usage.input > 0 ||
    usage.output > 0 ||
    usage.cacheRead > 0 ||
    usage.cacheWrite > 0 ||
    usage.reasoning > 0 ||
    usage.cost > 0
  );
}

/**
 * Split a `"provider/model"` string on the first `/` so model IDs containing
 * slashes (e.g. `openrouter/typesafe/jev-1.14`) retain their full model suffix.
 */
export function splitProviderModel(raw: unknown): { provider: string; model: string } | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const idx = trimmed.indexOf("/");
  if (idx > 0 && idx < trimmed.length - 1) {
    return { provider: trimmed.slice(0, idx), model: trimmed.slice(idx + 1) };
  }
  return { provider: "unknown", model: trimmed };
}

export function normalizeToolName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return trimmed.startsWith("functions.") ? trimmed.slice("functions.".length) : trimmed;
}

function buildContentDigest(content: unknown): string {
  if (!Array.isArray(content)) {
    return typeof content === "string" ? `s:${content.length}` : "none";
  }
  return content
    .map((block) => {
      if (!isRecord(block)) return "?";
      const type = typeof block.type === "string" ? block.type : "?";
      if (type === "toolCall") {
        const id = typeof block.id === "string" ? block.id : "";
        const name = typeof block.name === "string" ? block.name : "";
        return `tc:${name}:${id}`;
      }
      if (type === "text" && typeof block.text === "string") {
        return `t:${block.text.length}`;
      }
      if (type === "thinking" && typeof block.thinking === "string") {
        return `th:${block.thinking.length}`;
      }
      return type;
    })
    .join("|");
}

function makeModelFingerprint(parts: {
  ts: number;
  provider: string;
  model: string;
  kind?: string;
  usage: TokenUsage;
  digest: string;
}): string {
  const payload = [
    parts.ts,
    parts.provider,
    parts.model,
    parts.kind ?? "",
    parts.usage.input,
    parts.usage.output,
    parts.usage.cacheRead,
    parts.usage.cacheWrite,
    parts.usage.reasoning,
    parts.usage.cost,
    parts.digest,
  ].join("\u0000");
  return createHash("sha1").update(payload).digest("hex").slice(0, 16);
}

/** Resolve Pi agent directory (`agentDir` > `PI_CODING_AGENT_DIR` > `~/.pi/agent`). */
export function resolveAgentDir(
  agentDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (agentDir && agentDir.trim().length > 0) {
    return path.resolve(agentDir.trim());
  }
  const envDir = env.PI_CODING_AGENT_DIR?.trim();
  if (envDir) {
    return path.resolve(envDir);
  }
  return path.join(os.homedir(), ".pi", "agent");
}

/** Discover all unique session root directories to scan recursively. */
export function discoverSessionRoots(opts: {
  agentDir?: string;
  currentSessionDir?: string;
  extraDirs?: readonly string[];
  env?: NodeJS.ProcessEnv;
} = {}): string[] {
  const env = opts.env ?? process.env;
  const agentDir = resolveAgentDir(opts.agentDir, env);
  const candidates: string[] = [path.join(agentDir, "sessions")];

  const envSessionDir = env.PI_CODING_AGENT_SESSION_DIR?.trim();
  if (envSessionDir) candidates.push(envSessionDir);

  if (opts.currentSessionDir?.trim()) {
    candidates.push(opts.currentSessionDir.trim());
  }

  for (const dir of opts.extraDirs ?? []) {
    if (dir.trim()) candidates.push(dir.trim());
  }

  for (const dir of parseExtraSessionDirs(env.PI_STATISTICS_SESSION_DIRS)) {
    candidates.push(dir);
  }

  const seen = new Set<string>();
  const roots: string[] = [];
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      roots.push(resolved);
    }
  }
  return roots;
}

export interface DiscoveredSessionFile {
  filePath: string;
  mtimeMs: number;
  size: number;
}

/** Recursively collect `*.jsonl` session files under all discovered roots. */
export async function collectSessionFiles(
  roots: readonly string[],
): Promise<DiscoveredSessionFile[]> {
  const seenDirs = new Set<string>();
  const seenFiles = new Set<string>();
  const results: DiscoveredSessionFile[] = [];

  async function walk(dirPath: string): Promise<void> {
    let realDir: string;
    try {
      realDir = await realpath(dirPath);
    } catch {
      return;
    }
    if (seenDirs.has(realDir)) return;
    seenDirs.add(realDir);

    let entries;
    try {
      entries = await readdir(realDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(realDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        if (seenFiles.has(fullPath)) continue;
        try {
          const st = await stat(fullPath);
          if (!st.isFile()) continue;
          seenFiles.add(fullPath);
          results.push({
            filePath: fullPath,
            mtimeMs: st.mtimeMs,
            size: st.size,
          });
        } catch {
          // Ignore disappeared/unreadable files
        }
      }
    }
  }

  for (const root of roots) {
    await walk(root);
  }

  return results;
}

function resolveModelAttribution(
  rawProvider: unknown,
  rawModel: unknown,
  fallbackLabel = "Tools / summaries",
): { provider: string; model: string } {
  const model = typeof rawModel === "string" ? rawModel.trim() : "";
  const provider = typeof rawProvider === "string" ? rawProvider.trim() : "";
  if (!model) {
    return { provider: "summary", model: fallbackLabel };
  }
  return { provider: provider || "unknown", model };
}

function hasValidCallCost(call: Record<string, unknown>): boolean {
  return typeof call.cost === "number" && Number.isFinite(call.cost) && call.cost >= 0;
}

function isCompletedCodemodeCall(call: unknown, name: string): call is Record<string, unknown> {
  if (!isRecord(call) || call.name !== name || call.status === "running") {
    return false;
  }
  return call.status === "ok" || call.status === undefined || hasValidCallCost(call);
}

/**
 * Extract decision-model calls from a `codemode` `toolResult` entry (`details.calls`).
 * Returns `null` when no completed `models.classify` calls are present so callers
 * can fall back to generic `nestedUsage` handling.
 */
export function extractCodemodeDecisionCalls(
  msg: Record<string, unknown>,
  opts: { ts: number; toolCallId: string; entryIndex: number },
): ModelCallRecord[] | null {
  if (!isRecord(msg.details) || !Array.isArray(msg.details.calls)) {
    return null;
  }

  const classifyCalls = msg.details.calls.filter((c) =>
    isCompletedCodemodeCall(c, "models.classify"),
  );
  if (classifyCalls.length === 0) {
    return null;
  }

  const generateImageCalls = msg.details.calls.filter((c) =>
    isCompletedCodemodeCall(c, "models.generateImages"),
  );
  const nestedUsage = extractTokenUsage(msg.usage ?? msg.details.usage);

  const resolved = classifyCalls.map((call, idx) => {
    const attr = splitProviderModel(call.args) ?? {
      provider: "summary",
      model: "Tools / summaries",
    };
    const hasCost = hasValidCallCost(call);
    const cost = hasCost ? (call.cost as number) : 0;
    const digest =
      typeof call.id === "string" && call.id.trim()
        ? call.id.trim()
        : `${opts.toolCallId}:classify:${idx}`;
    return { ...attr, hasCost, cost, digest };
  });

  const usageBearing = resolved.filter((r) => r.hasCost);
  const targets = usageBearing.length > 0 ? usageBearing : resolved;
  const distinctKeys = new Set(targets.map((r) => `${r.provider}\0${r.model}`));
  const reportedCostSum = usageBearing.reduce((sum, r) => sum + r.cost, 0);

  const records: ModelCallRecord[] = [];
  const pushDecisionRecord = (
    item: (typeof resolved)[number],
    usage: TokenUsage,
  ): void => {
    records.push({
      ts: opts.ts,
      provider: item.provider,
      model: item.model,
      kind: "decision",
      usage,
      fingerprint: makeModelFingerprint({
        ts: opts.ts,
        provider: item.provider,
        model: item.model,
        kind: "decision",
        usage,
        digest: item.digest,
      }),
    });
  };

  if (distinctKeys.size === 1 && generateImageCalls.length === 0) {
    const primary = targets[0];
    const targetTotalCost = nestedUsage
      ? nestedUsage.cost > 0
        ? nestedUsage.cost
        : reportedCostSum
      : reportedCostSum;
    const nonPrimaryCostSum = resolved.reduce(
      (sum, r) => (r === primary ? sum : sum + r.cost),
      0,
    );

    for (const item of resolved) {
      const usage: TokenUsage =
        item === primary
          ? {
              ...(nestedUsage ?? zeroUsage()),
              cost: Math.max(0, targetTotalCost - nonPrimaryCostSum),
            }
          : { ...zeroUsage(), cost: item.cost };
      pushDecisionRecord(item, usage);
    }
    return records;
  }

  for (const item of resolved) {
    pushDecisionRecord(item, { ...zeroUsage(), cost: item.cost });
  }

  if (nestedUsage) {
    const remainderUsage: TokenUsage = {
      input: nestedUsage.input,
      output: nestedUsage.output,
      cacheRead: nestedUsage.cacheRead,
      cacheWrite: nestedUsage.cacheWrite,
      reasoning: nestedUsage.reasoning,
      cost: Math.max(0, nestedUsage.cost - reportedCostSum),
    };
    if (hasNonZeroUsage(remainderUsage) || generateImageCalls.length > 0) {
      records.push({
        ts: opts.ts,
        provider: "summary",
        model: "Tools / summaries",
        kind: "toolResult",
        usage: remainderUsage,
        callCount: generateImageCalls.length,
        fingerprint: makeModelFingerprint({
          ts: opts.ts,
          provider: "summary",
          model: "Tools / summaries",
          kind: "toolResult",
          usage: remainderUsage,
          digest:
            typeof msg.toolCallId === "string" && msg.toolCallId.trim()
              ? msg.toolCallId.trim()
              : `tr:${opts.entryIndex}`,
        }),
      });
    }
  }

  return records;
}

function finalizeTimestamps(rawTimestamps: readonly number[]): number[] {
  if (rawTimestamps.length === 0) return [];
  const buckets = new Set<number>();
  for (const ts of rawTimestamps) {
    if (Number.isFinite(ts) && ts > 0) {
      buckets.add(Math.floor(ts / 1000) * 1000);
    }
  }
  return Array.from(buckets).sort((a, b) => a - b);
}

/** Compute active session duration by capping idle gaps at `idleThresholdMs`. */
export function computeActiveDurationMs(
  eventTimestamps: readonly number[],
  idleThresholdMs: number,
): number {
  if (eventTimestamps.length < 2) return 0;
  const cap = Math.max(1000, idleThresholdMs);
  let total = 0;
  for (let i = 1; i < eventTimestamps.length; i++) {
    const delta = eventTimestamps[i] - eventTimestamps[i - 1];
    if (delta > 0) {
      total += Math.min(delta, cap);
    }
  }
  return total;
}

/** Parse an array of Pi session entries into a normalized `SessionRecord`. */
export function parseSessionEntries(
  entries: readonly unknown[],
  meta: {
    filePath: string;
    mtimeMs: number;
    size: number;
    sessionIdFallback?: string;
    cwdFallback?: string;
    requireHeaderOrKnown?: boolean;
  },
): SessionRecord | null {
  let sessionId = meta.sessionIdFallback ?? "";
  let cwd = meta.cwdFallback;
  let isSubagent = SUBAGENT_PATH_RE.test(meta.filePath);
  let hasKnownEntry = false;
  let startedAt = 0;
  let endedAt = 0;
  let messageCount = 0;
  let userTurns = 0;
  const rawTimestamps: number[] = [];
  const modelCalls: ModelCallRecord[] = [];
  const toolCalls: ToolCallRecord[] = [];

  const recordTs = (ts: number | undefined): void => {
    if (!ts) return;
    rawTimestamps.push(ts);
    if (startedAt === 0 || ts < startedAt) startedAt = ts;
    if (ts > endedAt) endedAt = ts;
  };

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!isRecord(entry)) continue;

    const entryType = typeof entry.type === "string" ? entry.type : "";
    if (!KNOWN_ENTRY_TYPES.has(entryType)) continue;
    hasKnownEntry = true;

    const entryTs = parseTimestampMs(entry.timestamp);
    recordTs(entryTs);

    if (entryType === "session") {
      if (typeof entry.id === "string" && entry.id.trim()) {
        sessionId = entry.id.trim();
      }
      if (typeof entry.cwd === "string" && entry.cwd.trim()) {
        cwd = entry.cwd.trim();
      }
      if (typeof entry.parentSession === "string" && entry.parentSession.trim()) {
        isSubagent = true;
      }
      continue;
    }

    if (entryType === "message" && isRecord(entry.message)) {
      const msg = entry.message;
      const role = typeof msg.role === "string" ? msg.role : "";
      const msgTs = parseTimestampMs(msg.timestamp) ?? entryTs ?? startedAt;
      recordTs(msgTs);

      if (role === "user") {
        messageCount++;
        userTurns++;
        continue;
      }

      if (role === "assistant") {
        messageCount++;
        const usage = extractTokenUsage(msg.usage);
        if (usage) {
          const rawModel = typeof msg.model === "string" ? msg.model.trim() : "";
          const rawProvider = typeof msg.provider === "string" ? msg.provider.trim() : "";
          const isPlaceholder = !rawModel || rawModel === "<synthetic>";
          if (!isPlaceholder || hasNonZeroUsage(usage)) {
            const { provider, model } = resolveModelAttribution(rawProvider, rawModel);
            const ts = msgTs || entryTs || 0;
            modelCalls.push({
              ts,
              provider,
              model,
              usage,
              fingerprint: makeModelFingerprint({
                ts,
                provider,
                model,
                usage,
                digest: buildContentDigest(msg.content),
              }),
            });
          }
        }
        continue;
      }

      if (role === "toolResult") {
        messageCount++;
        const ts = msgTs || entryTs || 0;
        const toolCallId =
          typeof msg.toolCallId === "string" && msg.toolCallId.trim()
            ? msg.toolCallId.trim()
            : typeof entry.id === "string" && entry.id.trim()
              ? entry.id.trim()
              : `${sessionId || meta.filePath}:tool:${i}`;
        const toolName = normalizeToolName(msg.toolName ?? msg.name);
        if (toolName) {
          toolCalls.push({
            ts,
            toolCallId,
            toolName,
            isError: Boolean(msg.isError),
          });
        }

        const codemodeRecords = extractCodemodeDecisionCalls(msg, {
          ts,
          toolCallId,
          entryIndex: i,
        });
        if (codemodeRecords) {
          modelCalls.push(...codemodeRecords);
        } else {
          const nestedUsageRaw =
            msg.usage ?? (isRecord(msg.details) ? msg.details.usage : undefined);
          const nestedUsage = extractTokenUsage(nestedUsageRaw);
          if (nestedUsage && hasNonZeroUsage(nestedUsage)) {
            const { provider, model } = resolveModelAttribution(
              msg.provider,
              msg.model,
              "Tools / summaries",
            );
            modelCalls.push({
              ts,
              provider,
              model,
              kind: "toolResult",
              usage: nestedUsage,
              fingerprint: makeModelFingerprint({
                ts,
                provider,
                model,
                kind: "toolResult",
                usage: nestedUsage,
                digest: typeof msg.toolCallId === "string" ? msg.toolCallId : `tr:${i}`,
              }),
            });
          }
        }
        continue;
      }

      // System / developer / custom message
      messageCount++;
      continue;
    }

    if (entryType === "compaction" || entryType === "branch_summary") {
      const usage = extractTokenUsage(entry.usage);
      if (usage && hasNonZeroUsage(usage)) {
        const { provider, model } = resolveModelAttribution(
          entry.provider,
          entry.model,
          "Tools / summaries",
        );
        const ts = entryTs || startedAt || 0;
        modelCalls.push({
          ts,
          provider,
          model,
          kind: entryType,
          usage,
          fingerprint: makeModelFingerprint({
            ts,
            provider,
            model,
            kind: entryType,
            usage,
            digest: typeof entry.id === "string" ? entry.id : `${entryType}:${i}`,
          }),
        });
      }
      continue;
    }

    if (entryType === "usage") {
      const usage = extractTokenUsage(entry.usage);
      const rawModel = typeof entry.model === "string" ? entry.model.trim() : "";
      const kind = typeof entry.kind === "string" && entry.kind.trim() ? entry.kind.trim() : "usage";
      const effectiveUsage =
        usage ??
        (rawModel && rawModel !== "<synthetic>" && /decision|classif/i.test(kind)
          ? zeroUsage()
          : null);
      if (
        effectiveUsage &&
        (hasNonZeroUsage(effectiveUsage) || (rawModel.length > 0 && rawModel !== "<synthetic>"))
      ) {
        const { provider, model } = resolveModelAttribution(entry.provider, entry.model);
        const ts = entryTs || startedAt || 0;
        const entryId = typeof entry.id === "string" ? entry.id.trim() : "";
        const usageRefId = sessionId && entryId ? `${sessionId}:${entryId}` : undefined;
        modelCalls.push({
          ts,
          provider,
          model,
          kind,
          usage: effectiveUsage,
          usageRefId,
          fingerprint: makeModelFingerprint({
            ts,
            provider,
            model,
            kind,
            usage: effectiveUsage,
            digest: entryId || `usage:${i}`,
          }),
        });
      }
    }
  }

  if (meta.requireHeaderOrKnown !== false && !hasKnownEntry) {
    return null;
  }

  if (!sessionId) {
    sessionId = path.basename(meta.filePath, ".jsonl") || meta.filePath;
  }

  const eventTimestamps = finalizeTimestamps(rawTimestamps);
  const fallbackTs = Math.floor(meta.mtimeMs);
  if (startedAt === 0) startedAt = eventTimestamps[0] ?? fallbackTs;
  if (endedAt === 0) endedAt = eventTimestamps[eventTimestamps.length - 1] ?? startedAt;

  return {
    filePath: meta.filePath,
    mtimeMs: meta.mtimeMs,
    size: meta.size,
    sessionId,
    cwd,
    startedAt,
    endedAt,
    eventTimestamps,
    messageCount,
    userTurns,
    modelCalls,
    toolCalls,
    isSubagent,
  };
}

/** Parse raw JSONL session file text into a `SessionRecord`. */
export function parseSessionContent(
  content: string,
  meta: { filePath: string; mtimeMs: number; size: number },
): SessionRecord | null {
  const parsedEntries: unknown[] = [];
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      parsedEntries.push(JSON.parse(trimmed));
    } catch {
      // Ignore partial or malformed lines (e.g. an active session mid-flush)
    }
  }
  return parseSessionEntries(parsedEntries, {
    ...meta,
    requireHeaderOrKnown: true,
  });
}

/** Convert in-memory `SessionManager.getEntries()` into a live `SessionRecord`. */
export function parseInMemoryEntries(
  entries: readonly unknown[],
  meta: { sessionId: string; cwd?: string; filePath?: string },
): SessionRecord {
  const now = Date.now();
  const parsed = parseSessionEntries(entries, {
    filePath: meta.filePath ?? `memory:${meta.sessionId}`,
    mtimeMs: now,
    size: 0,
    sessionIdFallback: meta.sessionId,
    cwdFallback: meta.cwd,
    requireHeaderOrKnown: false,
  });
  return (
    parsed ?? {
      filePath: meta.filePath ?? `memory:${meta.sessionId}`,
      mtimeMs: now,
      size: 0,
      sessionId: meta.sessionId,
      cwd: meta.cwd,
      startedAt: now,
      endedAt: now,
      eventTimestamps: [],
      messageCount: 0,
      userTurns: 0,
      modelCalls: [],
      toolCalls: [],
      isSubagent: false,
    }
  );
}

/** Scan `<agentDir>/<extension>/usage.jsonl` (and rotated `.1`) sidecar files. */
export async function scanSidecars(agentDir: string): Promise<SidecarCallRecord[]> {
  let entries;
  try {
    entries = await readdir(agentDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const seenIds = new Set<string>();
  const records: SidecarCallRecord[] = [];

  for (const dirEntry of entries) {
    if (!dirEntry.isDirectory()) continue;
    const extDir = path.join(agentDir, dirEntry.name);
    for (const fileName of ["usage.jsonl", "usage.jsonl.1"]) {
      const filePath = path.join(extDir, fileName);
      let raw: string;
      try {
        raw = await readFile(filePath, "utf8");
      } catch {
        continue;
      }

      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let obj: unknown;
        try {
          obj = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (!isRecord(obj)) continue;
        const id = typeof obj.id === "string" ? obj.id.trim() : "";
        if (!id || seenIds.has(id)) continue;

        const isDecisionSidecar =
          typeof obj.model === "string" &&
          obj.model.trim().length > 0 &&
          (/decision|classif/i.test(String(obj.label ?? "")) ||
            /decision|classif/i.test(String(obj.kind ?? "")));
        const usage =
          extractTokenUsage(obj.usage) ??
          (obj.usage === undefined && isDecisionSidecar ? zeroUsage() : null);
        if (!usage) continue;
        const ts = parseTimestampMs(obj.ts);
        if (!ts) continue;

        const source =
          typeof obj.source === "string" && obj.source.trim()
            ? obj.source.trim()
            : dirEntry.name;
        const label =
          typeof obj.label === "string" && obj.label.trim() ? obj.label.trim() : source;
        const { provider, model } = resolveModelAttribution(obj.provider, obj.model);
        const sessionId =
          typeof obj.sessionId === "string" && obj.sessionId.trim()
            ? obj.sessionId.trim()
            : undefined;

        seenIds.add(id);
        records.push({
          id,
          ts,
          source,
          label,
          provider,
          model,
          usage,
          ...(sessionId ? { sessionId } : {}),
        });
      }
    }
  }

  return records;
}
