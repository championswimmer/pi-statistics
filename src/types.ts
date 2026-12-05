/**
 * Pure domain types and constants for `pi-statistics`.
 *
 * Intentionally free of Pi SDK imports so core scanning, caching, and
 * aggregation logic can run and be tested independently.
 */

export const TIME_FRAMES = ["24h", "7d", "30d", "90d", "all"] as const;
export type TimeFrame = (typeof TIME_FRAMES)[number];

export const TIME_FRAME_LABELS: Record<TimeFrame, string> = {
  "24h": "24h",
  "7d": "7d",
  "30d": "30d",
  "90d": "90d",
  all: "All",
};

export const TIME_FRAME_LONG_LABELS: Record<TimeFrame, string> = {
  "24h": "Last 24 hours",
  "7d": "Last 7 days",
  "30d": "Last 30 days",
  "90d": "Last 90 days",
  all: "All time",
};

export const TIME_FRAME_MS: Record<Exclude<TimeFrame, "all">, number> = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
  "90d": 90 * 24 * 60 * 60 * 1000,
};

export const STATS_TABS = ["overview", "models", "tools", "sessions"] as const;
export type StatsTab = (typeof STATS_TABS)[number];

export const STATS_TAB_LABELS: Record<StatsTab, string> = {
  overview: "Overview",
  models: "Models",
  tools: "Tools",
  sessions: "Sessions",
};

export type NumberFormat = "compact" | "exact";
export type ModelSortBy = "tokens" | "cost" | "calls";

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  cost: number;
}

export interface ModelCallRecord {
  ts: number;
  provider: string;
  model: string;
  /** Non-empty for Pi `usage` entries or nested summary/compaction calls. */
  kind?: string;
  usage: TokenUsage;
  /** Deterministic fingerprint for cross-fork deduplication. */
  fingerprint: string;
  /** `<sessionId>:<entryId>` for Pi `usage` entries to dedupe matching sidecars. */
  usageRefId?: string;
  /** Number of logical calls represented (defaults to 1 when omitted). */
  callCount?: number;
}

export interface ToolCallRecord {
  ts: number;
  toolCallId: string;
  toolName: string;
  isError: boolean;
}

export interface SessionRecord {
  filePath: string;
  mtimeMs: number;
  size: number;
  sessionId: string;
  cwd?: string;
  startedAt: number;
  endedAt: number;
  /** Sorted, second-bucketed timestamps used for idle-capped active duration. */
  eventTimestamps: number[];
  messageCount: number;
  userTurns: number;
  modelCalls: ModelCallRecord[];
  toolCalls: ToolCallRecord[];
  isSubagent: boolean;
}

export interface SidecarCallRecord {
  id: string;
  ts: number;
  source: string;
  label: string;
  provider: string;
  model: string;
  usage: TokenUsage;
  /** Associated Pi session ID when observed live inside a session. */
  sessionId?: string;
}

export type ToolSourceMap = ReadonlyMap<string, string>;

export interface TotalsSummary {
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  totalTokens: number;
  cacheHitRate: number;
  cost: number;
  toolCalls: number;
  toolErrors: number;
}

export interface CurrentSessionSummary extends TotalsSummary {
  sessionId?: string;
  activeDurationMs: number;
  messageCount: number;
  userTurns: number;
}

export interface ModelStatRow {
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
  totalTokens: number;
  cacheHitRate: number;
  cost: number;
  tokenShare: number;
  costShare: number;
}

export interface ToolStatRow {
  toolName: string;
  source: string;
  calls: number;
  errors: number;
  errorRate: number;
  share: number;
}

export interface DailyActivityPoint {
  /** Local date key YYYY-MM-DD. */
  date: string;
  tokens: number;
  calls: number;
  sessions: number;
  cost: number;
}

export interface SessionSummaryRow {
  sessionId: string;
  cwd?: string;
  startedAt: number;
  endedAt: number;
  activeDurationMs: number;
  modelCalls: number;
  toolCalls: number;
  toolErrors: number;
  totalTokens: number;
  cost: number;
  messageCount: number;
  userTurns: number;
  isSubagent: boolean;
}

export interface SessionsOverview {
  count: number;
  mainCount: number;
  subagentCount: number;
  totalActiveDurationMs: number;
  avgActiveDurationMs: number;
  longestActiveDurationMs: number;
  totalMessages: number;
  totalUserTurns: number;
  activeDays: number;
  currentStreakDays: number;
  longestStreakDays: number;
  favoriteModel?: string;
  dailyActivity: DailyActivityPoint[];
  recentSessions: SessionSummaryRow[];
}

export interface AggregatedStats {
  timeFrame: TimeFrame;
  generatedAt: number;
  totals: TotalsSummary;
  allTimeTotals: TotalsSummary;
  currentSession: CurrentSessionSummary;
  models: ModelStatRow[];
  tools: ToolStatRow[];
  sessions: SessionsOverview;
}
