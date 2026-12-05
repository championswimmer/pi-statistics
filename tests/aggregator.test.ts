import assert from "node:assert/strict";
import { test } from "node:test";
import { aggregateStats, computeCacheHitRate, computeTotalTokens } from "../src/aggregator.ts";
import { buildToolSourceMap } from "../src/tool-sources.ts";
import type { SessionRecord, SidecarCallRecord } from "../src/types.ts";

const NOW = Date.parse("2026-12-05T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function makeSession(overrides: Partial<SessionRecord>): SessionRecord {
  return {
    filePath: "/tmp/s.jsonl",
    mtimeMs: NOW,
    size: 100,
    sessionId: "s-default",
    cwd: "/tmp/proj",
    startedAt: NOW - HOUR,
    endedAt: NOW - 1000,
    eventTimestamps: [NOW - HOUR, NOW - 1000],
    messageCount: 2,
    userTurns: 1,
    modelCalls: [],
    toolCalls: [],
    isSubagent: false,
    ...overrides,
  };
}

test("computeTotalTokens does not double-count reasoning and computes cache hit rate", () => {
  const usage = {
    input: 100,
    output: 50,
    cacheRead: 300,
    cacheWrite: 100,
    reasoning: 25,
    cost: 0.05,
  };
  assert.equal(computeTotalTokens(usage), 550);
  assert.equal(computeCacheHitRate(usage), 300 / 500);
});

test("aggregateStats filters timeframes, dedupes forks & sidecars, and attributes tool sources", () => {
  const sharedCall = {
    ts: NOW - 2 * HOUR,
    provider: "anthropic",
    model: "claude-opus-5",
    usage: { input: 1000, output: 200, cacheRead: 3000, cacheWrite: 0, reasoning: 50, cost: 0.1 },
    fingerprint: "fp-shared-1",
    usageRefId: "s1:u1",
  };

  const s1 = makeSession({
    sessionId: "s1",
    filePath: "/tmp/s1.jsonl",
    startedAt: NOW - 3 * HOUR,
    endedAt: NOW - HOUR,
    eventTimestamps: [NOW - 3 * HOUR, NOW - HOUR],
    modelCalls: [sharedCall],
    toolCalls: [
      { ts: NOW - 2 * HOUR, toolCallId: "tc-shared", toolName: "bash", isError: false },
      { ts: NOW - 2 * HOUR, toolCallId: "tc-err", toolName: "checklist_create", isError: true },
    ],
  });

  // Forked session copying sharedCall + tc-shared and adding one new call
  const s1Fork = makeSession({
    sessionId: "s1-fork",
    filePath: "/tmp/s1-fork.jsonl",
    startedAt: NOW - 3 * HOUR,
    endedAt: NOW - 30 * 60 * 1000,
    eventTimestamps: [NOW - 3 * HOUR, NOW - 30 * 60 * 1000],
    modelCalls: [
      sharedCall,
      {
        ts: NOW - 40 * 60 * 1000,
        provider: "openai",
        model: "gpt-5",
        usage: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.25 },
        fingerprint: "fp-fork-new",
      },
    ],
    toolCalls: [
      { ts: NOW - 2 * HOUR, toolCallId: "tc-shared", toolName: "bash", isError: false },
      { ts: NOW - 40 * 60 * 1000, toolCallId: "tc-removed-ext", toolName: "old_tool", isError: false },
    ],
  });

  // Old session (10 days ago) and subagent (5 days ago)
  const sOld = makeSession({
    sessionId: "s-old",
    filePath: "/tmp/s-old.jsonl",
    startedAt: NOW - 10 * DAY,
    endedAt: NOW - 10 * DAY + 5 * 60 * 1000,
    eventTimestamps: [NOW - 10 * DAY, NOW - 10 * DAY + 5 * 60 * 1000],
    modelCalls: [
      {
        ts: NOW - 10 * DAY,
        provider: "google",
        model: "gemini-3-pro",
        usage: { input: 2000, output: 500, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.5 },
        fingerprint: "fp-old",
      },
    ],
  });

  const sSub = makeSession({
    sessionId: "s-sub",
    filePath: "/tmp/run-1/session.jsonl",
    isSubagent: true,
    startedAt: NOW - 5 * DAY,
    endedAt: NOW - 5 * DAY + 60_000,
    eventTimestamps: [NOW - 5 * DAY, NOW - 5 * DAY + 60_000],
    modelCalls: [
      {
        ts: NOW - 5 * DAY,
        provider: "openai",
        model: "gpt-5",
        usage: { input: 400, output: 100, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.05 },
        fingerprint: "fp-sub",
      },
    ],
  });

  const sidecars: SidecarCallRecord[] = [
    // Matches usageRefId s1:u1 -> must be deduped!
    {
      id: "s1:u1",
      ts: NOW - 2 * HOUR,
      source: "ext",
      label: "dup",
      provider: "anthropic",
      model: "claude-opus-5",
      usage: sharedCall.usage,
    },
    // Unique sidecar in last 24h
    {
      id: "sc-unique",
      ts: NOW - HOUR,
      source: "auto-permissions",
      label: "guardian",
      provider: "anthropic",
      model: "claude-fable-5",
      usage: { input: 200, output: 50, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.02 },
    },
  ];

  const toolSources = buildToolSourceMap([
    {
      name: "bash",
      sourceInfo: { path: "builtin:bash", source: "builtin", scope: "user", origin: "top-level" },
    },
    {
      name: "checklist_create",
      sourceInfo: {
        path: "/tmp/pi-checklist/dist/index.js",
        source: "npm:pi-checklist@4.2.1",
        scope: "user",
        origin: "package",
      },
    },
  ]);

  const stats24h = aggregateStats({
    sessions: [s1, s1Fork, sOld, sSub],
    sidecars,
    toolSources,
    timeFrame: "24h",
    modelSortBy: "cost",
    includeSubagents: true,
    idleThresholdMinutes: 15,
    currentSessionId: "s1",
    now: NOW,
  });

  // 24h has s1 + s1Fork + sc-unique = 3 calls; s1 + s1Fork deduped cleanly
  assert.equal(stats24h.totals.calls, 3);
  assert.equal(stats24h.totals.input, 1700);
  assert.equal(stats24h.totals.output, 350);
  assert.equal(stats24h.totals.cacheRead, 3000);
  assert.ok(Math.abs(stats24h.totals.cost - 0.37) < 1e-9);
  assert.equal(stats24h.totals.toolCalls, 3);
  assert.equal(stats24h.totals.toolErrors, 1);

  // All-time includes sOld and sSub too
  assert.equal(stats24h.allTimeTotals.calls, 5);

  // Models sorted by cost desc: gpt-5 ($0.25) > claude-opus-5 ($0.10) > claude-fable-5 ($0.02)
  assert.equal(stats24h.models[0].displayName, "openai/gpt-5");
  assert.equal(stats24h.models[2].displayName, "anthropic/claude-fable-5 (guardian)");

  // Tools attribution
  const bash = stats24h.tools.find((t) => t.toolName === "bash");
  const checklist = stats24h.tools.find((t) => t.toolName === "checklist_create");
  const oldTool = stats24h.tools.find((t) => t.toolName === "old_tool");
  assert.equal(bash?.source, "built-in");
  assert.equal(checklist?.source, "pi-checklist");
  assert.equal(checklist?.errorRate, 1);
  assert.equal(oldTool?.source, "—");

  // Subagent filtering test on 7d
  const stats7dNoSub = aggregateStats({
    sessions: [s1, s1Fork, sOld, sSub],
    sidecars,
    toolSources,
    timeFrame: "7d",
    modelSortBy: "tokens",
    includeSubagents: false,
    idleThresholdMinutes: 15,
    now: NOW,
  });
  assert.equal(stats7dNoSub.sessions.count, 2);
  assert.equal(stats7dNoSub.sessions.subagentCount, 0);
  assert.equal(stats7dNoSub.totals.calls, 3);
});

test("aggregateStats honors callCount: 0, 1-to-1 dedupes observer sidecars, and updates currentSession", () => {
  const s1 = makeSession({
    sessionId: "s-live",
    filePath: "/tmp/s-live.jsonl",
    startedAt: NOW - HOUR,
    endedAt: NOW - 1000,
    eventTimestamps: [NOW - HOUR, NOW - 1000],
    modelCalls: [
      {
        ts: NOW - 30_000,
        provider: "typesafe",
        model: "jev-1.14",
        kind: "decision",
        usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.002 },
        fingerprint: "fp-dec-1",
      },
      // Unattributed remainder with callCount: 0 must not inflate calls
      {
        ts: NOW - 29_000,
        provider: "summary",
        model: "Tools / summaries",
        kind: "toolResult",
        usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.001 },
        fingerprint: "fp-rem-0",
        callCount: 0,
      },
    ],
  });

  const sidecars: SidecarCallRecord[] = [
    // Observer duplicate matching s1's decision call (within 10s) -> deduped
    {
      id: "pi-decision:s-live:dup",
      ts: NOW - 28_000,
      source: "pi-statistics",
      label: "decision",
      provider: "typesafe",
      model: "jev-1.14",
      usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.002 },
      sessionId: "s-live",
    },
    // Genuine repeated call with identical usage & close timestamp -> NOT dropped by 1-to-1 dedupe
    {
      id: "pi-decision:s-live:genuine-repeat",
      ts: NOW - 27_000,
      source: "pi-statistics",
      label: "decision",
      provider: "typesafe",
      model: "jev-1.14",
      usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.002 },
      sessionId: "s-live",
    },
    // Another live observer call for current session with zero usage
    {
      id: "pi-decision:s-live:zero",
      ts: NOW - 20_000,
      source: "pi-statistics",
      label: "decision",
      provider: "typesafe",
      model: "jev-1.14",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0 },
      sessionId: "s-live",
    },
    // Observer duplicate of an external sidecar (even if external appears later in array)
    {
      id: "pi-decision:ext-dup",
      ts: NOW - 10_000,
      source: "pi-statistics",
      label: "decision",
      provider: "openrouter",
      model: "typesafe/jev-1.14",
      usage: { input: 40, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.001 },
    },
    {
      id: "ext-sidecar-1",
      ts: NOW - 10_500,
      source: "pi-context-decisions",
      label: "context",
      provider: "openrouter",
      model: "typesafe/jev-1.14",
      usage: { input: 40, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.001 },
    },
  ];

  const stats = aggregateStats({
    sessions: [s1],
    sidecars,
    toolSources: new Map(),
    timeFrame: "24h",
    modelSortBy: "calls",
    includeSubagents: true,
    idleThresholdMinutes: 15,
    currentSessionId: "s-live",
    now: NOW,
  });

  // 1 (s1 decision) + 0 (remainder) + 1 (genuine repeat) + 1 (zero) + 1 (ext-sidecar-1) = 4 calls
  assert.equal(stats.totals.calls, 4);
  assert.equal(stats.allTimeTotals.calls, 4);
  assert.equal(stats.totals.input, 100 + 50 + 100 + 40);

  // currentSession includes s1 calls + the 2 counted live observer calls with sessionId === "s-live"
  assert.equal(stats.currentSession.calls, 3);
  assert.equal(stats.currentSession.input, 250);

  // Remainder row has 0 calls
  const remainderRow = stats.models.find((m) => m.model === "Tools / summaries");
  assert.equal(remainderRow?.calls, 0);
  assert.equal(remainderRow?.totalTokens, 60);
});

test("aggregateStats groupByModelName merges same model ID across providers and preserves slash-containing model IDs", () => {
  const s1 = makeSession({
    sessionId: "s-group",
    filePath: "/tmp/s-group.jsonl",
    startedAt: NOW - 2 * HOUR,
    endedAt: NOW - 1000,
    eventTimestamps: [NOW - 2 * HOUR, NOW - 1000],
    modelCalls: [
      // Two providers for gpt-5 within 24h
      {
        ts: NOW - HOUR,
        provider: "openai",
        model: "gpt-5",
        usage: { input: 1000, output: 200, cacheRead: 1000, cacheWrite: 0, reasoning: 0, cost: 0.2 },
        fingerprint: "fp-g1",
      },
      {
        ts: NOW - 30 * 60 * 1000,
        provider: "openai-codex",
        model: "gpt-5",
        usage: { input: 2000, output: 300, cacheRead: 3000, cacheWrite: 0, reasoning: 50, cost: 0.3 },
        fingerprint: "fp-g2",
      },
      // Out-of-range gpt-5 call (10 days ago) must be excluded in 24h before grouping
      {
        ts: NOW - 10 * DAY,
        provider: "azure",
        model: "gpt-5",
        usage: { input: 9000, output: 9000, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 9.0 },
        fingerprint: "fp-g-old",
      },
      // Distinct model ID gpt-5-mini
      {
        ts: NOW - 20 * 60 * 1000,
        provider: "openai",
        model: "gpt-5-mini",
        usage: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.05 },
        fingerprint: "fp-g3",
      },
      // Slash-containing model ID on openrouter must NOT be split at '/'
      {
        ts: NOW - 10 * 60 * 1000,
        provider: "openrouter",
        model: "openai/gpt-5",
        usage: { input: 400, output: 100, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.05 },
        fingerprint: "fp-g4",
      },
    ],
  });

  // groupByModelName: false keeps openai/gpt-5 and openai-codex/gpt-5 separate
  const ungrouped = aggregateStats({
    sessions: [s1],
    sidecars: [],
    toolSources: new Map(),
    timeFrame: "24h",
    modelSortBy: "tokens",
    groupByModelName: false,
    includeSubagents: true,
    idleThresholdMinutes: 15,
    now: NOW,
  });
  assert.equal(ungrouped.models.length, 4);
  assert.ok(ungrouped.models.some((m) => m.displayName === "openai/gpt-5"));
  assert.ok(ungrouped.models.some((m) => m.displayName === "openai-codex/gpt-5"));
  assert.ok(ungrouped.models.some((m) => m.displayName === "openai/gpt-5-mini"));
  assert.ok(ungrouped.models.some((m) => m.displayName === "openrouter/openai/gpt-5"));

  // groupByModelName: true combines openai + openai-codex gpt-5, keeps gpt-5-mini and openai/gpt-5 separate
  const grouped = aggregateStats({
    sessions: [s1],
    sidecars: [],
    toolSources: new Map(),
    timeFrame: "24h",
    modelSortBy: "tokens",
    groupByModelName: true,
    includeSubagents: true,
    idleThresholdMinutes: 15,
    now: NOW,
  });

  assert.equal(grouped.models.length, 3);

  const gpt5 = grouped.models.find((m) => m.displayName === "gpt-5");
  assert.ok(gpt5);
  assert.equal(gpt5.provider, "");
  assert.equal(gpt5.calls, 2);
  assert.equal(gpt5.input, 3000);
  assert.equal(gpt5.output, 500);
  assert.equal(gpt5.cacheRead, 4000);
  assert.equal(gpt5.reasoning, 50);
  assert.equal(gpt5.totalTokens, 7500);
  assert.ok(Math.abs(gpt5.cost - 0.5) < 1e-9);
  // Recalculated cache hit rate: 4000 / (3000 + 4000 + 0)
  assert.ok(Math.abs(gpt5.cacheHitRate - 4000 / 7000) < 1e-9);
  // Total 24h tokens: 7500 + 600 + 500 = 8600; total 24h cost: 0.5 + 0.05 + 0.05 = 0.6
  assert.ok(Math.abs(gpt5.tokenShare - 7500 / 8600) < 1e-9);
  assert.ok(Math.abs(gpt5.costShare - 0.5 / 0.6) < 1e-9);
  assert.equal(grouped.sessions.favoriteModel, "gpt-5");

  const gpt5Mini = grouped.models.find((m) => m.displayName === "gpt-5-mini");
  assert.ok(gpt5Mini);
  assert.equal(gpt5Mini.provider, "openai");
  assert.equal(gpt5Mini.calls, 1);

  const openrouterGpt5 = grouped.models.find((m) => m.displayName === "openai/gpt-5");
  assert.ok(openrouterGpt5);
  assert.equal(openrouterGpt5.provider, "openrouter");
  assert.equal(openrouterGpt5.calls, 1);
  assert.equal(openrouterGpt5.totalTokens, 500);
});
