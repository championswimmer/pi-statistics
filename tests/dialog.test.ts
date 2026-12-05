import assert from "node:assert/strict";
import { test } from "node:test";
import {
  stripTerminalSequences,
  visibleWidth,
  type TuiMouseButton,
  type TuiMouseEvent,
  type TuiMouseEventType,
} from "@earendil-works/pi-tui";
import { aggregateStats } from "../src/aggregator.ts";
import {
  StatsDialog,
  formatPlainTextSummary,
  type StatsDialogAction,
  type StatsDialogOptions,
} from "../src/dialog.ts";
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
  groupByModelName: false,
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

function createDialog(maxRows = 32, extraOptions: Partial<StatsDialogOptions> = {}) {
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
      ...extraOptions,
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

const multiRowSessions: SessionRecord[] = [
  {
    filePath: "/tmp/m1.jsonl",
    mtimeMs: NOW,
    size: 300,
    sessionId: "m1",
    cwd: "/home/user/projects/alpha",
    startedAt: NOW - 3_600_000,
    endedAt: NOW - 60_000, // most recent
    eventTimestamps: [NOW - 1_200_000, NOW - 600_000, NOW - 60_000], // ~19m active
    messageCount: 10,
    userTurns: 4,
    isSubagent: false,
    modelCalls: [
      {
        ts: NOW - 120_000,
        provider: "anthropic",
        model: "claude-opus-5",
        usage: {
          input: 10_000,
          output: 2_000,
          cacheRead: 40_000, // 80.0% hit
          cacheWrite: 0,
          reasoning: 500,
          cost: 0.45,
        },
        fingerprint: "mr-1",
      },
      {
        ts: NOW - 90_000,
        provider: "openai",
        model: "gpt-5.3-codex",
        usage: {
          input: 15_000,
          output: 1_500,
          cacheRead: 5_000, // 25.0% hit
          cacheWrite: 0,
          reasoning: 100,
          cost: 0.25,
        },
        fingerprint: "mr-2",
      },
    ],
    toolCalls: [
      { ts: NOW - 110_000, toolCallId: "mt-1", toolName: "bash", isError: false },
      { ts: NOW - 105_000, toolCallId: "mt-2", toolName: "bash", isError: true },
      { ts: NOW - 100_000, toolCallId: "mt-3", toolName: "bash", isError: false },
      { ts: NOW - 95_000, toolCallId: "mt-4", toolName: "bash", isError: false },
    ],
  },
  {
    filePath: "/tmp/m2.jsonl",
    mtimeMs: NOW - 1_000,
    size: 400,
    sessionId: "m2",
    cwd: "/home/user/projects/zeta",
    startedAt: NOW - 10_800_000,
    endedAt: NOW - 7_200_000, // oldest
    eventTimestamps: [NOW - 10_800_000, NOW - 10_200_000, NOW - 9_600_000, NOW - 9_000_000, NOW - 7_200_000], // 30m active (10m+10m+10m, gap 30m capped to 15m -> 45m)
    messageCount: 16,
    userTurns: 6,
    isSubagent: false,
    modelCalls: [
      {
        ts: NOW - 9_500_000,
        provider: "openai",
        model: "gpt-5.3-codex",
        usage: {
          input: 15_000,
          output: 1_500,
          cacheRead: 5_000,
          cacheWrite: 0,
          reasoning: 100,
          cost: 0.25,
        },
        fingerprint: "mr-3",
      },
      {
        ts: NOW - 9_400_000,
        provider: "openai",
        model: "gpt-5.3-codex",
        usage: {
          input: 15_000,
          output: 1_500,
          cacheRead: 5_000,
          cacheWrite: 0,
          reasoning: 100,
          cost: 0.25,
        },
        fingerprint: "mr-4",
      },
    ],
    toolCalls: [
      { ts: NOW - 9_300_000, toolCallId: "mt-5", toolName: "edit", isError: true },
      { ts: NOW - 9_200_000, toolCallId: "mt-6", toolName: "edit", isError: true },
    ],
  },
  {
    filePath: "/tmp/m3.jsonl",
    mtimeMs: NOW - 500,
    size: 150,
    sessionId: "m3",
    cwd: "/home/user/projects/beta",
    startedAt: NOW - 3_600_000,
    endedAt: NOW - 1_800_000, // middle
    eventTimestamps: [NOW - 2_100_000, NOW - 1_800_000], // 5m active
    messageCount: 4,
    userTurns: 2,
    isSubagent: false,
    modelCalls: [
      {
        ts: NOW - 1_900_000,
        provider: "google",
        model: "gemini-2.5-pro",
        usage: {
          input: 2_000,
          output: 500,
          cacheRead: 18_000, // 90.0% hit
          cacheWrite: 0,
          reasoning: 0,
          cost: 0.08,
        },
        fingerprint: "mr-5",
      },
    ],
    toolCalls: [
      { ts: NOW - 1_850_000, toolCallId: "mt-7", toolName: "read", isError: false },
      { ts: NOW - 1_840_000, toolCallId: "mt-8", toolName: "read", isError: false },
    ],
  },
];

function makeMouseEvent(
  type: TuiMouseEventType,
  x: number,
  y: number,
  width: number,
  height: number,
  button: TuiMouseButton = "left",
): TuiMouseEvent {
  return {
    type,
    button,
    x,
    y,
    screenX: x,
    screenY: y,
    width,
    height,
    shift: false,
    alt: false,
    ctrl: false,
  };
}

function findHeaderTokenPosition(
  lines: readonly string[],
  token: string,
): { x: number; y: number } {
  for (let y = 3; y < lines.length; y++) {
    const plain = stripTerminalSequences(lines[y]);
    const isTableHeader =
      plain.includes("Model") || plain.includes("Tool") || plain.includes("Recent");
    if (!isTableHeader) continue;
    const idx = plain.indexOf(token);
    if (idx >= 0) {
      return { x: idx, y };
    }
  }
  throw new Error(`Header token "${token}" not found in rendered lines`);
}

function clickHeaderToken(
  dialog: StatsDialog,
  width: number,
  token: string,
): void {
  const lines = dialog.render(width);
  const { x, y } = findHeaderTokenPosition(lines, token);
  const h = lines.length;
  const pressRes = dialog.handleMouse(makeMouseEvent("press", x, y, width, h));
  assert.deepEqual(pressRes, { handled: true, focus: true, render: false });
  const releaseRes = dialog.handleMouse(makeMouseEvent("release", x, y, width, h));
  assert.deepEqual(releaseRes, { handled: true, focus: false, render: false });
  const clickRes = dialog.handleMouse(makeMouseEvent("click", x, y, width, h));
  assert.deepEqual(clickRes, { handled: true, render: true });
}

function extractMatchingLines(lines: readonly string[], needles: readonly string[]): string[] {
  return lines
    .map((line) => stripTerminalSequences(line))
    .filter((plain) => needles.some((needle) => plain.includes(needle)));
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
  assert.equal(dialog.getState().timeFrame, "30d");

  dialog.handleInput("\t");
  assert.equal(dialog.getState().activeTab, "tools");
  dialog.handleInput("\t");
  assert.equal(dialog.getState().activeTab, "sessions");
  dialog.handleInput("\t");
  assert.equal(dialog.getState().activeTab, "overview");

  // Shift+Tab cycles backward and wraps overview -> sessions
  dialog.handleInput("\x1b[Z");
  assert.equal(dialog.getState().activeTab, "sessions");
  assert.equal(dialog.getState().timeFrame, "30d");
  dialog.handleInput("\x1b[Z");
  assert.equal(dialog.getState().activeTab, "tools");
  dialog.handleInput("1");
  assert.equal(dialog.getState().activeTab, "overview");

  // Right/Left arrows cycle timeframes and wrap without changing activeTab
  dialog.handleInput("\x1b[C"); // right: 30d -> 90d
  assert.equal(dialog.getState().timeFrame, "90d");
  assert.equal(dialog.getState().activeTab, "overview");
  dialog.handleInput("\x1b[C"); // right: 90d -> all
  assert.equal(dialog.getState().timeFrame, "all");
  dialog.handleInput("\x1b[C"); // right: wrap all -> 24h
  assert.equal(dialog.getState().timeFrame, "24h");
  dialog.handleInput("\x1b[D"); // left: wrap 24h -> all
  assert.equal(dialog.getState().timeFrame, "all");
  dialog.handleInput("\x1b[D"); // left: all -> 90d
  assert.equal(dialog.getState().timeFrame, "90d");
  dialog.handleInput("\x1b[D"); // left: 90d -> 30d
  assert.equal(dialog.getState().timeFrame, "30d");
  assert.equal(dialog.getState().activeTab, "overview");

  dialog.handleInput("l");
  assert.equal(dialog.getState().activeTab, "models");
  dialog.handleInput("h");
  assert.equal(dialog.getState().activeTab, "overview");

  dialog.handleInput("\t");
  assert.equal(dialog.getState().activeTab, "models");

  dialog.handleInput("o");
  assert.equal(dialog.getState().modelSortBy, "cost");

  dialog.handleInput("t");
  assert.equal(dialog.getState().timeFrame, "90d");

  dialog.handleInput("[");
  assert.equal(dialog.getState().timeFrame, "30d");

  dialog.handleInput("]");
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

test("StatsDialog cycles asc -> desc -> reset when clicking Models column headers", () => {
  const { dialog } = createDialog(32, {
    sessions: multiRowSessions,
    currentSessionId: "m1",
    mouseEnabled: true,
  });
  const modelNeedles = [
    "openai/gpt-5.3-codex",
    "anthropic/claude-opus-5",
    "google/gemini-2.5-pro",
  ];

  dialog.handleInput("2"); // Models tab
  // Default order by tokens desc: gpt-5.3-codex (64.5K), claude-opus-5 (52K), gemini-2.5-pro (20.5K)
  let order = extractMatchingLines(dialog.render(110), modelNeedles).map((l) =>
    modelNeedles.find((n) => l.includes(n)),
  );
  assert.deepEqual(order, [
    "openai/gpt-5.3-codex",
    "anthropic/claude-opus-5",
    "google/gemini-2.5-pro",
  ]);

  // 1st click on Hit% -> asc (25.0%, 80.0%, 90.0%)
  clickHeaderToken(dialog, 110, "Hit%");
  assert.deepEqual(dialog.getState().columnSorts?.models, {
    columnId: "cacheHitRate",
    direction: "asc",
  });
  let lines = dialog.render(110);
  assert.ok(lines.some((l) => stripTerminalSequences(l).includes("Hit%▲")));
  for (const line of lines) assert.equal(visibleWidth(line), 110);
  order = extractMatchingLines(lines, modelNeedles).map((l) =>
    modelNeedles.find((n) => l.includes(n)),
  );
  assert.deepEqual(order, [
    "openai/gpt-5.3-codex",
    "anthropic/claude-opus-5",
    "google/gemini-2.5-pro",
  ]);

  // 2nd click on Hit% -> desc (90.0%, 80.0%, 25.0%)
  clickHeaderToken(dialog, 110, "Hit%▲");
  assert.deepEqual(dialog.getState().columnSorts?.models, {
    columnId: "cacheHitRate",
    direction: "desc",
  });
  lines = dialog.render(110);
  assert.ok(lines.some((l) => stripTerminalSequences(l).includes("Hit%▼")));
  order = extractMatchingLines(lines, modelNeedles).map((l) =>
    modelNeedles.find((n) => l.includes(n)),
  );
  assert.deepEqual(order, [
    "google/gemini-2.5-pro",
    "anthropic/claude-opus-5",
    "openai/gpt-5.3-codex",
  ]);

  // 3rd click on Hit% -> reset to default
  clickHeaderToken(dialog, 110, "Hit%▼");
  assert.equal(dialog.getState().columnSorts?.models, undefined);
  lines = dialog.render(110);
  order = extractMatchingLines(lines, modelNeedles).map((l) =>
    modelNeedles.find((n) => l.includes(n)),
  );
  assert.deepEqual(order, [
    "openai/gpt-5.3-codex",
    "anthropic/claude-opus-5",
    "google/gemini-2.5-pro",
  ]);

  // Clicking Share sorts by totalTokens asc, and pressing 'o' clears column sort
  clickHeaderToken(dialog, 110, "Share");
  assert.deepEqual(dialog.getState().columnSorts?.models, {
    columnId: "tokenShare",
    direction: "asc",
  });
  dialog.handleInput("o");
  assert.equal(dialog.getState().columnSorts?.models, undefined);
  assert.equal(dialog.getState().modelSortBy, "cost");
});

test("StatsDialog sorts Tools and Sessions columns across wide and narrow widths", () => {
  const { dialog } = createDialog(32, {
    sessions: multiRowSessions,
    currentSessionId: "m1",
    mouseEnabled: true,
  });

  // Tools tab (wide = 110)
  dialog.handleInput("3");
  const toolNeedles = [" bash ", " edit ", " read "];
  clickHeaderToken(dialog, 110, "Err%");
  let lines = dialog.render(110);
  for (const line of lines) assert.equal(visibleWidth(line), 110);
  let toolOrder = extractMatchingLines(lines, toolNeedles).map((l) =>
    toolNeedles.find((n) => l.includes(n))?.trim(),
  );
  assert.deepEqual(toolOrder, ["read", "bash", "edit"]); // 0%, 25%, 100%

  clickHeaderToken(dialog, 110, "Err%▲");
  lines = dialog.render(110);
  toolOrder = extractMatchingLines(lines, toolNeedles).map((l) =>
    toolNeedles.find((n) => l.includes(n))?.trim(),
  );
  assert.deepEqual(toolOrder, ["edit", "bash", "read"]); // 100%, 25%, 0%

  clickHeaderToken(dialog, 110, "Err%▼"); // reset
  lines = dialog.render(110);
  toolOrder = extractMatchingLines(lines, toolNeedles).map((l) =>
    toolNeedles.find((n) => l.includes(n))?.trim(),
  );
  assert.deepEqual(toolOrder, ["bash", "edit", "read"]); // calls desc, errors desc

  // Tools tab (narrow = 72)
  clickHeaderToken(dialog, 72, "Err");
  lines = dialog.render(72);
  for (const line of lines) assert.equal(visibleWidth(line), 72);
  toolOrder = extractMatchingLines(lines, toolNeedles).map((l) =>
    toolNeedles.find((n) => l.includes(n))?.trim(),
  );
  assert.deepEqual(toolOrder, ["read", "bash", "edit"]); // 0, 1, 2 errors

  clickHeaderToken(dialog, 72, "Tool");
  lines = dialog.render(72);
  toolOrder = extractMatchingLines(lines, toolNeedles).map((l) =>
    toolNeedles.find((n) => l.includes(n))?.trim(),
  );
  assert.deepEqual(toolOrder, ["bash", "edit", "read"]);

  // Sessions tab (wide = 110)
  dialog.handleInput("4");
  const projNeedles = ["projects/alpha", "projects/beta", "projects/zeta"];
  clickHeaderToken(dialog, 110, "Tokens");
  lines = dialog.render(110);
  for (const line of lines) assert.equal(visibleWidth(line), 110);
  let sessOrder = extractMatchingLines(lines, projNeedles).map((l) =>
    projNeedles.find((n) => l.includes(n)),
  );
  assert.deepEqual(sessOrder, ["projects/beta", "projects/zeta", "projects/alpha"]); // 20.5K, 43K, 72.5K

  clickHeaderToken(dialog, 110, "Active");
  lines = dialog.render(110);
  sessOrder = extractMatchingLines(lines, projNeedles).map((l) =>
    projNeedles.find((n) => l.includes(n)),
  );
  assert.deepEqual(sessOrder, ["projects/beta", "projects/alpha", "projects/zeta"]); // 5m, 19m, 45m

  // Sessions tab (narrow = 72)
  clickHeaderToken(dialog, 72, "Recent");
  lines = dialog.render(72);
  for (const line of lines) assert.equal(visibleWidth(line), 72);
  sessOrder = extractMatchingLines(lines, projNeedles).map((l) =>
    projNeedles.find((n) => l.includes(n)),
  );
  assert.deepEqual(sessOrder, ["projects/zeta", "projects/beta", "projects/alpha"]); // oldest -> newest
});

test("StatsDialog ignores non-header clicks, right-clicks, and mouse when mouseEnabled is false", () => {
  const { dialog } = createDialog(32, {
    sessions: multiRowSessions,
    currentSessionId: "m1",
    mouseEnabled: true,
  });
  dialog.handleInput("3"); // Tools tab
  const lines = dialog.render(110);
  const { x, y } = findHeaderTokenPosition(lines, "Err%");

  // Right-click on header -> undefined
  assert.equal(
    dialog.handleMouse(makeMouseEvent("click", x, y, 110, lines.length, "right")),
    undefined,
  );
  // Left-click on non-header row -> undefined
  assert.equal(
    dialog.handleMouse(makeMouseEvent("press", x, y + 1, 110, lines.length, "left")),
    undefined,
  );
  assert.equal(
    dialog.handleMouse(makeMouseEvent("click", x, y + 1, 110, lines.length, "left")),
    undefined,
  );

  // Disabled mouse (regular TUI mode)
  const { dialog: regularDialog } = createDialog(32, {
    sessions: multiRowSessions,
    currentSessionId: "m1",
    mouseEnabled: false,
  });
  regularDialog.handleInput("3");
  const regLines = regularDialog.render(110);
  const regPos = findHeaderTokenPosition(regLines, "Err%");
  assert.equal(
    regularDialog.handleMouse(
      makeMouseEvent("press", regPos.x, regPos.y, 110, regLines.length),
    ),
    undefined,
  );
  assert.equal(
    regularDialog.handleMouse(
      makeMouseEvent("click", regPos.x, regPos.y, 110, regLines.length),
    ),
    undefined,
  );
  assert.equal(regularDialog.getState().columnSorts?.tools, undefined);
});

test("StatsDialog toggles groupByModelName with 'm' and formatPlainTextSummary reflects grouped models", () => {
  const multiProviderSessions: SessionRecord[] = [
    {
      ...sampleSessions[0],
      modelCalls: [
        {
          ts: NOW - 120_000,
          provider: "openai",
          model: "gpt-5",
          usage: {
            input: 10_000,
            output: 2_000,
            cacheRead: 0,
            cacheWrite: 0,
            reasoning: 0,
            cost: 0.2,
          },
          fingerprint: "mp-1",
        },
        {
          ts: NOW - 90_000,
          provider: "openai-codex",
          model: "gpt-5",
          usage: {
            input: 5_000,
            output: 1_000,
            cacheRead: 0,
            cacheWrite: 0,
            reasoning: 0,
            cost: 0.1,
          },
          fingerprint: "mp-2",
        },
      ],
    },
  ];

  const { dialog } = createDialog(32, {
    sessions: multiProviderSessions,
    initialTab: "models",
  });

  assert.equal(dialog.getState().groupByModelName, false);
  let lines = dialog.render(110);
  let plainLines = lines.map((l) => stripTerminalSequences(l));
  assert.ok(plainLines.some((l) => l.includes("group: provider/model (m)")));
  assert.ok(plainLines.some((l) => l.includes("openai/gpt-5")));
  assert.ok(plainLines.some((l) => l.includes("openai-codex/gpt-5")));

  // Press 'm' to group by model name
  dialog.handleInput("m");
  assert.equal(dialog.getState().groupByModelName, true);
  for (const width of [68, 72, 96, 110]) {
    lines = dialog.render(width);
    for (const line of lines) {
      assert.equal(visibleWidth(line), width, `width mismatch at ${width}: ${line}`);
    }
  }
  plainLines = dialog.render(110).map((l) => stripTerminalSequences(l));
  assert.ok(plainLines.some((l) => l.includes("1 model(s)")));
  assert.ok(plainLines.some((l) => l.includes("group: model (m)")));
  assert.ok(plainLines.some((l) => l.includes(" gpt-5 ")));
  assert.ok(!plainLines.some((l) => l.includes("openai/gpt-5")));
  assert.ok(!plainLines.some((l) => l.includes("openai-codex/gpt-5")));

  // Press 'M' to toggle back off
  dialog.handleInput("M");
  assert.equal(dialog.getState().groupByModelName, false);
  plainLines = dialog.render(110).map((l) => stripTerminalSequences(l));
  assert.ok(plainLines.some((l) => l.includes("2 model(s)")));
  assert.ok(plainLines.some((l) => l.includes("openai/gpt-5")));
  assert.ok(plainLines.some((l) => l.includes("openai-codex/gpt-5")));

  // formatPlainTextSummary with groupByModelName: true
  const groupedStats = aggregateStats({
    sessions: multiProviderSessions,
    sidecars: [],
    toolSources: new Map(),
    timeFrame: "30d",
    modelSortBy: "tokens",
    groupByModelName: true,
    includeSubagents: true,
    idleThresholdMinutes: 15,
    currentSessionId: "s1",
    now: NOW,
  });
  const text = formatPlainTextSummary(groupedStats, {
    ...defaultSettings,
    groupByModelName: true,
  });
  assert.match(text, /  - gpt-5: 2 calls/);
  assert.doesNotMatch(text, /openai\/gpt-5/);
});
