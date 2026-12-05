/**
 * Pure statistics aggregator for `pi-statistics`.
 *
 * Merges disk session records, live current-session entries, and extension
 * sidecars with global deduplication across forks and timeframe filtering.
 */
import { computeActiveDurationMs, normalizeToolName } from "./scanner.ts";
import {
  TIME_FRAME_MS,
  type AggregatedStats,
  type CurrentSessionSummary,
  type DailyActivityPoint,
  type ModelSortBy,
  type ModelStatRow,
  type SessionRecord,
  type SessionSummaryRow,
  type SidecarCallRecord,
  type TimeFrame,
  type TokenUsage,
  type ToolSourceMap,
  type ToolStatRow,
  type TotalsSummary,
} from "./types.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Total tokens for a usage record (`reasoning` is already part of `output`). */
export function computeTotalTokens(u: Pick<TokenUsage, "input" | "output" | "cacheRead" | "cacheWrite">): number {
  return u.input + u.output + u.cacheRead + u.cacheWrite;
}

/** Cache hit rate: `cacheRead / (input + cacheRead + cacheWrite)`. */
export function computeCacheHitRate(
  u: Pick<TokenUsage, "input" | "cacheRead" | "cacheWrite">,
): number {
  const denom = u.input + u.cacheRead + u.cacheWrite;
  return denom > 0 ? u.cacheRead / denom : 0;
}

export function toLocalDateKey(ts: number): string {
  const d = new Date(ts);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function parseLocalDateKeyMs(dateKey: string): number {
  const [y, m, d] = dateKey.split("-").map(Number);
  return new Date(y, (m || 1) - 1, d || 1).getTime();
}

function emptyMutableTotals() {
  return {
    calls: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    cost: 0,
    toolCalls: 0,
    toolErrors: 0,
  };
}

function addUsageToTotals(
  target: ReturnType<typeof emptyMutableTotals>,
  usage: TokenUsage,
): void {
  target.calls++;
  target.input += usage.input;
  target.output += usage.output;
  target.cacheRead += usage.cacheRead;
  target.cacheWrite += usage.cacheWrite;
  target.reasoning += usage.reasoning;
  target.cost += usage.cost;
}

function finalizeTotals(raw: ReturnType<typeof emptyMutableTotals>): TotalsSummary {
  return {
    ...raw,
    totalTokens: computeTotalTokens(raw),
    cacheHitRate: computeCacheHitRate(raw),
  };
}

function formatModelDisplayName(provider: string, model: string, kind?: string): string {
  if (provider === "summary") {
    return model;
  }
  const base = provider && provider !== "unknown" ? `${provider}/${model}` : model;
  return kind ? `${base} (${kind})` : base;
}

function computeStreaks(
  dateKeys: Iterable<string>,
  now: number,
): { currentStreakDays: number; longestStreakDays: number } {
  const sorted = Array.from(new Set(dateKeys)).sort();
  if (sorted.length === 0) {
    return { currentStreakDays: 0, longestStreakDays: 0 };
  }

  let longest = 1;
  let run = 1;
  for (let i = 1; i < sorted.length; i++) {
    const prevMs = parseLocalDateKeyMs(sorted[i - 1]);
    const currMs = parseLocalDateKeyMs(sorted[i]);
    const diffDays = Math.round((currMs - prevMs) / DAY_MS);
    if (diffDays === 1) {
      run++;
      if (run > longest) longest = run;
    } else if (diffDays > 1) {
      run = 1;
    }
  }

  const todayKey = toLocalDateKey(now);
  const yesterdayKey = toLocalDateKey(now - DAY_MS);
  const lastKey = sorted[sorted.length - 1];
  if (lastKey !== todayKey && lastKey !== yesterdayKey) {
    return { currentStreakDays: 0, longestStreakDays: longest };
  }

  let current = 1;
  for (let i = sorted.length - 1; i > 0; i--) {
    const prevMs = parseLocalDateKeyMs(sorted[i - 1]);
    const currMs = parseLocalDateKeyMs(sorted[i]);
    const diffDays = Math.round((currMs - prevMs) / DAY_MS);
    if (diffDays === 1) {
      current++;
    } else {
      break;
    }
  }

  return { currentStreakDays: current, longestStreakDays: longest };
}

function mergeSessions(
  diskSessions: readonly SessionRecord[],
  liveCurrentSession?: SessionRecord,
): SessionRecord[] {
  if (!liveCurrentSession) return [...diskSessions];
  const merged: SessionRecord[] = [];
  let replaced = false;
  for (const s of diskSessions) {
    if (
      s.sessionId === liveCurrentSession.sessionId ||
      (liveCurrentSession.filePath && s.filePath === liveCurrentSession.filePath)
    ) {
      if (!replaced) {
        merged.push({
          ...liveCurrentSession,
          isSubagent: liveCurrentSession.isSubagent || s.isSubagent,
        });
        replaced = true;
      }
    } else {
      merged.push(s);
    }
  }
  if (!replaced) {
    merged.push(liveCurrentSession);
  }
  return merged;
}

export interface AggregateStatsInput {
  sessions: readonly SessionRecord[];
  sidecars: readonly SidecarCallRecord[];
  toolSources: ToolSourceMap;
  timeFrame: TimeFrame;
  modelSortBy: ModelSortBy;
  includeSubagents: boolean;
  idleThresholdMinutes: number;
  currentSessionId?: string;
  liveCurrentSession?: SessionRecord;
  now?: number;
}

/** Aggregate deduplicated model, tool, and session statistics for the requested timeframe. */
export function aggregateStats(input: AggregateStatsInput): AggregatedStats {
  const now = input.now ?? Date.now();
  const cutoffTs =
    input.timeFrame === "all" ? 0 : now - TIME_FRAME_MS[input.timeFrame];
  const idleThresholdMs = Math.max(1, input.idleThresholdMinutes) * 60 * 1000;

  const allSessions = mergeSessions(input.sessions, input.liveCurrentSession).filter(
    (s) => input.includeSubagents || !s.isSubagent,
  );

  const rangeTotals = emptyMutableTotals();
  const allTimeTotals = emptyMutableTotals();
  const currentTotals = emptyMutableTotals();
  let currentActiveDurationMs = 0;
  let currentMessageCount = 0;
  let currentUserTurns = 0;

  const seenModelFingerprints = new Set<string>();
  const seenUsageRefIds = new Set<string>();
  const seenToolCallIds = new Set<string>();

  interface MutableModelBucket {
    key: string;
    provider: string;
    model: string;
    kind?: string;
    displayName: string;
    calls: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    reasoning: number;
    cost: number;
  }
  const modelMap = new Map<string, MutableModelBucket>();
  const allTimeModelCalls = new Map<string, number>();

  const toolMap = new Map<string, { calls: number; errors: number }>();

  interface MutableDayBucket {
    tokens: number;
    calls: number;
    sessionIds: Set<string>;
    cost: number;
  }
  const dailyMap = new Map<string, MutableDayBucket>();
  const allTimeActiveDates = new Set<string>();

  const getDailyBucket = (dateKey: string): MutableDayBucket => {
    let bucket = dailyMap.get(dateKey);
    if (!bucket) {
      bucket = { tokens: 0, calls: 0, sessionIds: new Set(), cost: 0 };
      dailyMap.set(dateKey, bucket);
    }
    return bucket;
  };

  const addModelBucket = (
    provider: string,
    model: string,
    kind: string | undefined,
    usage: TokenUsage,
  ): void => {
    const key = `${provider}\0${model}\0${kind ?? ""}`;
    let bucket = modelMap.get(key);
    if (!bucket) {
      bucket = {
        key,
        provider,
        model,
        kind,
        displayName: formatModelDisplayName(provider, model, kind),
        calls: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        cost: 0,
      };
      modelMap.set(key, bucket);
    }
    bucket.calls++;
    bucket.input += usage.input;
    bucket.output += usage.output;
    bucket.cacheRead += usage.cacheRead;
    bucket.cacheWrite += usage.cacheWrite;
    bucket.reasoning += usage.reasoning;
    bucket.cost += usage.cost;
  };

  const sessionRows: SessionSummaryRow[] = [];
  let mainCount = 0;
  let subagentCount = 0;
  let totalActiveDurationMs = 0;
  let longestActiveDurationMs = 0;
  let totalMessages = 0;
  let totalUserTurns = 0;

  for (const session of allSessions) {
    const isCurrent = Boolean(
      input.currentSessionId && session.sessionId === input.currentSessionId,
    );
    if (isCurrent) {
      currentActiveDurationMs = computeActiveDurationMs(
        session.eventTimestamps,
        idleThresholdMs,
      );
      currentMessageCount = session.messageCount;
      currentUserTurns = session.userTurns;
    }

    let sessionRangeModelCalls = 0;
    let sessionRangeToolCalls = 0;
    let sessionRangeToolErrors = 0;
    let sessionRangeTokens = 0;
    let sessionRangeCost = 0;
    let hasRangeActivity = input.timeFrame === "all" || session.endedAt >= cutoffTs;

    for (const call of session.modelCalls) {
      if (call.usageRefId) {
        seenUsageRefIds.add(call.usageRefId);
      }

      const dedupKey = call.fingerprint;
      const isNew = !seenModelFingerprints.has(dedupKey);
      if (isNew) {
        seenModelFingerprints.add(dedupKey);
        addUsageToTotals(allTimeTotals, call.usage);
        if (call.ts > 0) {
          allTimeActiveDates.add(toLocalDateKey(call.ts));
        }
        const displayName = formatModelDisplayName(call.provider, call.model, call.kind);
        allTimeModelCalls.set(displayName, (allTimeModelCalls.get(displayName) ?? 0) + 1);
      }

      if (isCurrent) {
        addUsageToTotals(currentTotals, call.usage);
      }

      if (call.ts >= cutoffTs) {
        hasRangeActivity = true;
        if (isNew) {
          addUsageToTotals(rangeTotals, call.usage);
          addModelBucket(call.provider, call.model, call.kind, call.usage);
          const tokens = computeTotalTokens(call.usage);
          sessionRangeModelCalls++;
          sessionRangeTokens += tokens;
          sessionRangeCost += call.usage.cost;

          if (call.ts > 0) {
            const day = getDailyBucket(toLocalDateKey(call.ts));
            day.tokens += tokens;
            day.calls++;
            day.cost += call.usage.cost;
            day.sessionIds.add(session.sessionId);
          }
        }
      }
    }

    for (const toolCall of session.toolCalls) {
      const toolDedupKey = toolCall.toolCallId || `${session.sessionId}:${toolCall.ts}:${toolCall.toolName}`;
      const isNewTool = !seenToolCallIds.has(toolDedupKey);
      if (isNewTool) {
        seenToolCallIds.add(toolDedupKey);
        allTimeTotals.toolCalls++;
        if (toolCall.isError) allTimeTotals.toolErrors++;
      }

      if (isCurrent) {
        currentTotals.toolCalls++;
        if (toolCall.isError) currentTotals.toolErrors++;
      }

      if (toolCall.ts >= cutoffTs) {
        hasRangeActivity = true;
        if (isNewTool) {
          rangeTotals.toolCalls++;
          if (toolCall.isError) rangeTotals.toolErrors++;
          sessionRangeToolCalls++;
          if (toolCall.isError) sessionRangeToolErrors++;

          const name = normalizeToolName(toolCall.toolName);
          if (name) {
            const existing = toolMap.get(name) ?? { calls: 0, errors: 0 };
            existing.calls++;
            if (toolCall.isError) existing.errors++;
            toolMap.set(name, existing);
          }
        }
      }
    }

    if (hasRangeActivity) {
      const filteredTs =
        input.timeFrame === "all"
          ? session.eventTimestamps
          : session.eventTimestamps.filter((ts) => ts >= cutoffTs);
      const activeDurationMs = computeActiveDurationMs(filteredTs, idleThresholdMs);
      const startedAt =
        input.timeFrame === "all"
          ? session.startedAt
          : Math.max(session.startedAt, cutoffTs);
      const endedAt = session.endedAt;

      if (session.isSubagent) subagentCount++;
      else mainCount++;

      totalActiveDurationMs += activeDurationMs;
      if (activeDurationMs > longestActiveDurationMs) {
        longestActiveDurationMs = activeDurationMs;
      }
      totalMessages += session.messageCount;
      totalUserTurns += session.userTurns;

      if (endedAt > 0) {
        getDailyBucket(toLocalDateKey(endedAt)).sessionIds.add(session.sessionId);
      }

      sessionRows.push({
        sessionId: session.sessionId,
        cwd: session.cwd,
        startedAt,
        endedAt,
        activeDurationMs,
        modelCalls: sessionRangeModelCalls,
        toolCalls: sessionRangeToolCalls,
        toolErrors: sessionRangeToolErrors,
        totalTokens: sessionRangeTokens,
        cost: sessionRangeCost,
        messageCount: session.messageCount,
        userTurns: session.userTurns,
        isSubagent: session.isSubagent,
      });
    }
  }

  // Extension sidecars (deduplicated against session `usage` entries via id)
  for (const sidecar of input.sidecars) {
    if (seenUsageRefIds.has(sidecar.id)) continue;

    addUsageToTotals(allTimeTotals, sidecar.usage);
    if (sidecar.ts > 0) {
      allTimeActiveDates.add(toLocalDateKey(sidecar.ts));
    }

    if (sidecar.ts >= cutoffTs) {
      addUsageToTotals(rangeTotals, sidecar.usage);
      addModelBucket(
        sidecar.provider,
        sidecar.model,
        sidecar.label,
        sidecar.usage,
      );
      const tokens = computeTotalTokens(sidecar.usage);
      const day = getDailyBucket(toLocalDateKey(sidecar.ts));
      day.tokens += tokens;
      day.calls++;
      day.cost += sidecar.usage.cost;
    }
  }

  const finalTotals = finalizeTotals(rangeTotals);
  const finalAllTime = finalizeTotals(allTimeTotals);
  const currentSession: CurrentSessionSummary = {
    ...finalizeTotals(currentTotals),
    sessionId: input.currentSessionId,
    activeDurationMs: currentActiveDurationMs,
    messageCount: currentMessageCount,
    userTurns: currentUserTurns,
  };

  // Rank models
  const models: ModelStatRow[] = Array.from(modelMap.values())
    .map((m) => {
      const totalTokens = computeTotalTokens(m);
      return {
        ...m,
        totalTokens,
        cacheHitRate: computeCacheHitRate(m),
        tokenShare: finalTotals.totalTokens > 0 ? totalTokens / finalTotals.totalTokens : 0,
        costShare: finalTotals.cost > 0 ? m.cost / finalTotals.cost : 0,
      };
    })
    .sort((a, b) => {
      if (input.modelSortBy === "cost" && b.cost !== a.cost) return b.cost - a.cost;
      if (input.modelSortBy === "calls" && b.calls !== a.calls) return b.calls - a.calls;
      if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
      if (b.calls !== a.calls) return b.calls - a.calls;
      return a.displayName.localeCompare(b.displayName);
    });

  // Rank tools
  const tools: ToolStatRow[] = Array.from(toolMap.entries())
    .map(([toolName, stat]) => ({
      toolName,
      source: input.toolSources.get(toolName) ?? "—",
      calls: stat.calls,
      errors: stat.errors,
      errorRate: stat.calls > 0 ? stat.errors / stat.calls : 0,
      share: finalTotals.toolCalls > 0 ? stat.calls / finalTotals.toolCalls : 0,
    }))
    .sort((a, b) => {
      if (b.calls !== a.calls) return b.calls - a.calls;
      if (b.errors !== a.errors) return b.errors - a.errors;
      return a.toolName.localeCompare(b.toolName);
    });

  // Daily activity & streaks
  const dailyActivity: DailyActivityPoint[] = Array.from(dailyMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, bucket]) => ({
      date,
      tokens: bucket.tokens,
      calls: bucket.calls,
      sessions: bucket.sessionIds.size,
      cost: bucket.cost,
    }));

  const streaks = computeStreaks(allTimeActiveDates, now);

  let favoriteModel: string | undefined;
  let topModelCount = 0;
  for (const [name, count] of allTimeModelCalls.entries()) {
    if (count > topModelCount) {
      topModelCount = count;
      favoriteModel = name;
    }
  }

  sessionRows.sort((a, b) => b.endedAt - a.endedAt);

  return {
    timeFrame: input.timeFrame,
    generatedAt: now,
    totals: finalTotals,
    allTimeTotals: finalAllTime,
    currentSession,
    models,
    tools,
    sessions: {
      count: sessionRows.length,
      mainCount,
      subagentCount,
      totalActiveDurationMs,
      avgActiveDurationMs:
        sessionRows.length > 0 ? Math.round(totalActiveDurationMs / sessionRows.length) : 0,
      longestActiveDurationMs,
      totalMessages,
      totalUserTurns,
      activeDays: dailyActivity.filter((d) => d.calls > 0 || d.sessions > 0).length,
      currentStreakDays: streaks.currentStreakDays,
      longestStreakDays: streaks.longestStreakDays,
      favoriteModel,
      dailyActivity,
      recentSessions: sessionRows,
    },
  };
}
