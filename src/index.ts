/**
 * `pi-statistics` Pi extension entry point.
 *
 * Registers the `/stats` command with a floating TUI overlay dialog
 * (no status bar clutter) and a `/stats settings` page powered by
 * `pi-extension-settings-tui`.
 */
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { aggregateStats } from "./aggregator.ts";
import { scanAllSessions } from "./cache.ts";
import { DecisionCallTracker } from "./decision-tracker.ts";
import {
  DIALOG_MAX_HEIGHT_PERCENT,
  StatsDialog,
  dialogMaxRows,
  formatPlainTextSummary,
  type StatsDialogAction,
  type StatsDialogStateSnapshot,
} from "./dialog.ts";
import { parseInMemoryEntries } from "./scanner.ts";
import {
  createStatisticsSettingsStore,
  parseExtraSessionDirs,
  statisticsSettingsSchema,
  type StatisticsSettings,
} from "./settings.ts";
import { buildToolSourceMap } from "./tool-sources.ts";
import type { SidecarCallRecord, StatsTab, TimeFrame } from "./types.ts";

export type StatsCommandAction =
  | {
      action: "open";
      tab?: StatsTab;
      timeFrame?: TimeFrame;
      forceRescan?: boolean;
    }
  | { action: "settings" }
  | { action: "help" };

const TAB_ALIASES: Record<string, StatsTab> = {
  overview: "overview",
  summary: "overview",
  models: "models",
  model: "models",
  tools: "tools",
  tool: "tools",
  sessions: "sessions",
  session: "sessions",
};

const TIME_FRAME_ALIASES: Record<string, TimeFrame> = {
  "24h": "24h",
  "1d": "24h",
  day: "24h",
  today: "24h",
  "7d": "7d",
  week: "7d",
  "30d": "30d",
  month: "30d",
  "90d": "90d",
  quarter: "90d",
  all: "all",
  alltime: "all",
  "all-time": "all",
};

const STATS_USAGE =
  "Usage: /stats [24h|7d|30d|90d|all] [overview|models|tools|sessions] [rescan|settings]";

const COMMAND_COMPLETIONS: AutocompleteItem[] = [
  { value: "overview", label: "overview", description: "Overview & heatmap tab" },
  { value: "models", label: "models", description: "Model calls, tokens & costs" },
  { value: "tools", label: "tools", description: "Tool calls, errors & sources" },
  { value: "sessions", label: "sessions", description: "Session counts & durations" },
  { value: "24h", label: "24h", description: "Last 24 hours" },
  { value: "7d", label: "7d", description: "Last 7 days" },
  { value: "30d", label: "30d", description: "Last 30 days" },
  { value: "90d", label: "90d", description: "Last 90 days" },
  { value: "all", label: "all", description: "All time" },
  { value: "rescan", label: "rescan", description: "Rebuild session index cache" },
  { value: "settings", label: "settings", description: "Open pi-statistics settings" },
];

/** Parse `/stats` command arguments into a structured action. */
export function parseStatsArgs(raw: string): StatsCommandAction {
  const tokens = raw
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  if (tokens.length === 0) {
    return { action: "open" };
  }

  let tab: StatsTab | undefined;
  let timeFrame: TimeFrame | undefined;
  let forceRescan = false;

  for (const token of tokens) {
    if (token === "settings" || token === "setting" || token === "config") {
      if (tokens.length === 1) return { action: "settings" };
      return { action: "help" };
    }
    if (token === "help" || token === "-h" || token === "--help") {
      return { action: "help" };
    }
    if (token === "rescan" || token === "refresh" || token === "rebuild") {
      forceRescan = true;
      continue;
    }
    if (token in TAB_ALIASES) {
      tab = TAB_ALIASES[token];
      continue;
    }
    if (token in TIME_FRAME_ALIASES) {
      timeFrame = TIME_FRAME_ALIASES[token];
      continue;
    }
    return { action: "help" };
  }

  return { action: "open", tab, timeFrame, forceRescan };
}

async function openStatsSettings(
  ctx: ExtensionCommandContext,
): Promise<StatisticsSettings> {
  const store = createStatisticsSettingsStore({ cwd: ctx.cwd });
  const { openSettingsDialog } = await import("pi-extension-settings-tui/adapter");
  const result = await openSettingsDialog(ctx, {
    schema: statisticsSettingsSchema,
    store,
    cwd: ctx.cwd,
  });

  if (!result.opened && result.closedBy === "headless") {
    ctx.ui.notify(JSON.stringify(result.values, null, 2), "info");
  }

  const loaded = await store.load();
  return loaded.effective;
}

function captureLiveSession(ctx: ExtensionCommandContext) {
  const sessionId = ctx.sessionManager.getSessionId();
  const entries = ctx.sessionManager.getEntries();
  return parseInMemoryEntries(entries, {
    sessionId,
    cwd: ctx.sessionManager.getCwd() || ctx.cwd,
    filePath: ctx.sessionManager.getSessionFile(),
  });
}

async function runScan(
  ctx: ExtensionCommandContext,
  settings: StatisticsSettings,
  forceRescan: boolean,
) {
  return scanAllSessions({
    currentSessionDir: ctx.sessionManager.getSessionDir(),
    extraDirs: parseExtraSessionDirs(settings.extraSessionDirs),
    includeSidecars: settings.includeSidecars,
    forceRescan,
  });
}

function mergeSidecars(
  diskSidecars: readonly SidecarCallRecord[],
  liveCalls: readonly SidecarCallRecord[],
): SidecarCallRecord[] {
  const merged: SidecarCallRecord[] = [];
  const seenIds = new Set<string>();
  for (const sidecar of [...liveCalls, ...diskSidecars]) {
    if (seenIds.has(sidecar.id)) continue;
    seenIds.add(sidecar.id);
    merged.push(sidecar);
  }
  return merged;
}

async function handleStatsCommand(
  pi: ExtensionAPI,
  rawArgs: string,
  ctx: ExtensionCommandContext,
  decisionTracker: DecisionCallTracker,
): Promise<void> {
  const parsed = parseStatsArgs(rawArgs);

  if (parsed.action === "help") {
    ctx.ui.notify(STATS_USAGE, "info");
    return;
  }

  if (parsed.action === "settings") {
    await openStatsSettings(ctx);
    return;
  }

  const store = createStatisticsSettingsStore({ cwd: ctx.cwd });
  let settings = (await store.load()).effective;
  const toolSources = buildToolSourceMap(pi.getAllTools());
  let scanResult = await runScan(ctx, settings, Boolean(parsed.forceRescan));
  const currentSessionId = ctx.sessionManager.getSessionId();
  const liveCurrentSession = captureLiveSession(ctx);
  const getMergedSidecars = () =>
    mergeSidecars(scanResult.sidecars, decisionTracker.getRecordedCalls());

  if (!ctx.hasUI || ctx.mode !== "tui") {
    const stats = aggregateStats({
      sessions: scanResult.sessions,
      sidecars: getMergedSidecars(),
      toolSources,
      timeFrame: parsed.timeFrame ?? settings.defaultTimeFrame,
      modelSortBy: settings.modelSortBy,
      groupByModelName: settings.groupByModelName,
      includeSubagents: settings.includeSubagents,
      idleThresholdMinutes: settings.idleThresholdMinutes,
      currentSessionId,
      liveCurrentSession,
    });
    ctx.ui.notify(formatPlainTextSummary(stats, settings), "info");
    return;
  }

  let viewState: Partial<StatsDialogStateSnapshot> = {
    activeTab: parsed.tab,
    timeFrame: parsed.timeFrame,
  };

  while (true) {
    let latestState: StatsDialogStateSnapshot | undefined;
    const action = await ctx.ui.custom<StatsDialogAction>(
      (tui, theme, _kb, done) => {
        const dialog = new StatsDialog(
          {
            sessions: scanResult.sessions,
            sidecars: getMergedSidecars(),
            toolSources,
            settings,
            currentSessionId,
            liveCurrentSession,
            initialTab: viewState.activeTab ?? settings.defaultTab,
            initialTimeFrame: viewState.timeFrame ?? settings.defaultTimeFrame,
            initialNumberFormat: viewState.numberFormat ?? settings.numberFormat,
            initialModelSortBy: viewState.modelSortBy ?? settings.modelSortBy,
            initialGroupByModelName: viewState.groupByModelName ?? settings.groupByModelName,
            initialColumnSorts: viewState.columnSorts,
            mouseEnabled: tui.mode === "fullscreen",
          },
          theme,
          {
            onDone: (nextAction) => {
              latestState = dialog.getState();
              done(nextAction);
            },
            requestRender: () => tui.requestRender(),
            getMaxRows: () => dialogMaxRows(tui.terminal.rows),
            onRescan: async () => {
              scanResult = await runScan(ctx, settings, true);
              return {
                sessions: scanResult.sessions,
                sidecars: getMergedSidecars(),
                filesScanned: scanResult.stats.filesScanned,
                scanMs: scanResult.stats.scanMs,
              };
            },
          },
        );
        return dialog;
      },
      {
        overlay: true,
        overlayOptions: {
          width: "86%",
          minWidth: 68,
          maxHeight: `${DIALOG_MAX_HEIGHT_PERCENT}%`,
          anchor: "center",
        },
      },
    );

    if (action !== "settings") {
      break;
    }

    const prevSettings = settings;
    settings = await openStatsSettings(ctx);

    // Rescan if data-scanning settings changed while in settings
    if (
      prevSettings.includeSidecars !== settings.includeSidecars ||
      prevSettings.extraSessionDirs !== settings.extraSessionDirs
    ) {
      scanResult = await runScan(ctx, settings, false);
    }

    const nextColumnSorts = latestState?.columnSorts
      ? { ...latestState.columnSorts }
      : undefined;
    if (nextColumnSorts && prevSettings.modelSortBy !== settings.modelSortBy) {
      delete nextColumnSorts.models;
    }

    viewState = {
      activeTab: latestState?.activeTab,
      timeFrame: latestState?.timeFrame,
      numberFormat:
        prevSettings.numberFormat !== settings.numberFormat
          ? settings.numberFormat
          : latestState?.numberFormat,
      modelSortBy:
        prevSettings.modelSortBy !== settings.modelSortBy
          ? settings.modelSortBy
          : latestState?.modelSortBy,
      groupByModelName:
        prevSettings.groupByModelName !== settings.groupByModelName
          ? settings.groupByModelName
          : latestState?.groupByModelName,
      columnSorts: nextColumnSorts,
    };
  }
}

export default function piStatisticsExtension(pi: ExtensionAPI): void {
  const decisionTracker = new DecisionCallTracker();
  let detachDecisionTracker: (() => void) | undefined;

  pi.on("session_start", (_event, ctx) => {
    detachDecisionTracker = decisionTracker.attach(ctx.modelRegistry, () =>
      ctx.sessionManager.getSessionId(),
    );
  });

  pi.on("session_shutdown", () => {
    detachDecisionTracker?.();
    detachDecisionTracker = undefined;
  });

  pi.on("tool_execution_start", (event) => {
    decisionTracker.onToolExecutionStart(event.toolName);
  });

  pi.on("tool_execution_end", (event) => {
    decisionTracker.onToolExecutionEnd(event.toolName);
  });

  pi.registerCommand("stats", {
    description:
      "Open floating usage statistics dashboard (/stats [24h|7d|30d|90d|all|models|tools|sessions|rescan|settings])",
    getArgumentCompletions: (argumentPrefix: string) => {
      const parts = argumentPrefix.trimStart().split(/\s+/);
      const last = (parts[parts.length - 1] ?? "").toLowerCase();
      const matches = COMMAND_COMPLETIONS.filter((item) =>
        item.value.startsWith(last),
      );
      return matches.length > 0 ? matches : null;
    },
    handler: async (args, ctx) => {
      await handleStatsCommand(pi, args, ctx, decisionTracker);
    },
  });
}
