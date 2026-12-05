import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { aggregateStats } from "../src/aggregator.ts";
import { StatsDialog, formatPlainTextSummary, type StatsDialogAction } from "../src/dialog.ts";
import type { DialogTheme } from "../src/format.ts";
import type { StatisticsSettings } from "../src/settings.ts";
import type { SessionRecord } from "../src/types.ts";

const mockTheme: DialogTheme = {
  fg: (_color, text) => text,
  bold: (text) => text,
};

const defaultSettings: StatisticsSettings = {
  defaultTimeFrame: "30d",
  defaultTab: "overview",
  numberFormat: "compact",
  modelSortBy: "tokens",
  showCost: true,
  showHeatmap: true,
  includeSubagents: true,
  includeSidecars: true,
  idleThresholdMinutes: 15,
  extraSessionDirs: "",
};

const NOW = Date.parse("2026-12-05T12:00:00.000Z");

const sampleSessions: SessionRecord[] = [
  {
    filePath: "/tmp/s1.jsonl",
    mtimeMs: NOW,
    size: 200,
    sessionId: "s1",
    cwd: "/home/user/projects/pi-statistics",
    startedAt: NOW - 3_600_000,
    endedAt: NOW - 60_000,
    eventTimestamps: [NOW - 3_600_000, NOW - 1_800_000, NOW - 60_000],
    messageCount: 12,
    userTurns: 4,
    isSubagent: false,
    modelCalls: [
      {
        ts: NOW - 120_000,
        provider: "anthropic",
        model: "claude-opus-5",
        usage: {
          input: 12_000,
          output: 2_500,
          cacheRead: 45_000,
          cacheWrite: 1_500,
          reasoning: 600,
          cost: 0.42,
        },
        fingerprint: "fp-1",
      },
      {
        ts: NOW - 90_000,
        provider: "openai",
        model: "gpt-5.3-codex",
        usage: {
          input: 8_000,
          output: 1_200,
          cacheRead: 4_000,
          cacheWrite: 0,
          reasoning: 200,
          cost: 0.18,
        },
        fingerprint: "fp-2",
      },
    ],
    toolCalls: [
      { ts: NOW - 110_000, toolCallId: "t1", toolName: "bash", isError: false },
      { ts: NOW - 100_000, toolCallId: "t2", toolName: "read", isError: false },
      { ts: NOW - 95_000, toolCallId: "t3", toolName: "edit", isError: true },
    ],
  },
];

function createDialog(maxRows = 32) {
  let closedAction: StatsDialogAction | undefined;
  let renders = 0;
  const dialog = new StatsDialog(
    {
      sessions: sampleSessions,
      sidecars: [],
      toolSources: new Map([
        ["bash", "built-in"],
        ["read", "built-in"],
        ["edit", "built-in"],
      ]),
      settings: defaultSettings,
      currentSessionId: "s1",
      now: NOW,
    },
    mockTheme,
    {
      onDone: (action) => {
        closedAction = action;
      },
      requestRender: () => {
        renders++;
      },
      onRescan: async () => ({
        sessions: sampleSessions,
        sidecars: [],
        filesScanned: 1,
        scanMs: 4,
      }),
      getMaxRows: () => maxRows,
    },
  );
  return {
    dialog,
    getClosedAction: () => closedAction,
    getRenders: () => renders,
  };
}

test("StatsDialog renders all tabs within exact width and maxRows bounds", () => {
  const { dialog } = createDialog(28);

  for (const width of [72, 110]) {
    for (const key of ["1", "2", "3", "4"]) {
      dialog.handleInput(key);
      const lines = dialog.render(width);
      assert.ok(lines.length <= 28, `tab ${key} at width ${width} exceeded maxRows (${lines.length})`);
      assert.ok(lines.length >= 10);
      for (const line of lines) {
        assert.equal(
          visibleWidth(line),
          width,
          `line width mismatch on tab ${key}: ${line}`,
        );
      }
    }
  }
});

test("StatsDialog handles tab cycling, timeframe cycling, formatting, sorting, settings, and close", () => {
  const { dialog, getClosedAction } = createDialog(32);

  assert.equal(dialog.getState().activeTab, "overview");
  assert.equal(dialog.getState().timeFrame, "30d");

  dialog.handleInput("\t");
  assert.equal(dialog.getState().activeTab, "models");

  dialog.handleInput("o");
  assert.equal(dialog.getState().modelSortBy, "cost");

  dialog.handleInput("t");
  assert.equal(dialog.getState().timeFrame, "90d");

  dialog.handleInput("[");
  assert.equal(dialog.getState().timeFrame, "30d");

  dialog.handleInput("e");
  assert.equal(dialog.getState().numberFormat, "exact");

  dialog.handleInput("s");
  assert.equal(getClosedAction(), "settings");

  const { dialog: dialog2, getClosedAction: getClosed2 } = createDialog(32);
  dialog2.handleInput("q");
  assert.equal(getClosed2(), "close");
});

test("formatPlainTextSummary produces readable non-TUI output", () => {
  const stats = aggregateStats({
    sessions: sampleSessions,
    sidecars: [],
    toolSources: new Map([["bash", "built-in"]]),
    timeFrame: "30d",
    modelSortBy: "tokens",
    includeSubagents: true,
    idleThresholdMinutes: 15,
    currentSessionId: "s1",
    now: NOW,
  });

  const text = formatPlainTextSummary(stats, defaultSettings);
  assert.match(text, /pi-statistics \(Last 30 days\)/);
  assert.match(text, /anthropic\/claude-opus-5/);
  assert.match(text, /bash \[built-in\]/);
});
