/**
 * Floating TUI dialog component for `pi-statistics`.
 *
 * Designed for `ctx.ui.custom(..., { overlay: true })`: strictly respects
 * both horizontal `width` and vertical `maxRows` budgets, supports instant
 * timeframe & tab switching in memory, and exits cleanly to `/stats settings`.
 */
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { aggregateStats } from "./aggregator.ts";
import {
  formatCost,
  formatDuration,
  formatNumber,
  formatPercent,
  formatProjectLabel,
  formatShortDate,
  frameDialog,
  padLeft,
  padRight,
  renderActivityHeatmap,
  renderBar,
  type DialogTheme,
} from "./format.ts";
import type { StatisticsSettings } from "./settings.ts";
import {
  STATS_TABS,
  STATS_TAB_LABELS,
  TIME_FRAMES,
  TIME_FRAME_LABELS,
  TIME_FRAME_LONG_LABELS,
  type AggregatedStats,
  type ModelSortBy,
  type NumberFormat,
  type SessionRecord,
  type SidecarCallRecord,
  type StatsTab,
  type TimeFrame,
  type ToolSourceMap,
} from "./types.ts";

/** Share of terminal rows the floating overlay may occupy. */
export const DIALOG_MAX_HEIGHT_PERCENT = 82;

export function dialogMaxRows(termRows: number): number {
  return Math.max(14, Math.floor((termRows * DIALOG_MAX_HEIGHT_PERCENT) / 100));
}

export type StatsDialogAction = "close" | "settings";

export interface StatsDialogCallbacks {
  onDone: (action: StatsDialogAction) => void;
  requestRender: () => void;
  onRescan: () => Promise<{
    sessions: SessionRecord[];
    sidecars: SidecarCallRecord[];
    filesScanned: number;
    scanMs: number;
  }>;
  getMaxRows?: () => number | undefined;
}

export interface StatsDialogStateSnapshot {
  activeTab: StatsTab;
  timeFrame: TimeFrame;
  numberFormat: NumberFormat;
  modelSortBy: ModelSortBy;
}

export interface StatsDialogOptions {
  sessions: SessionRecord[];
  sidecars: SidecarCallRecord[];
  toolSources: ToolSourceMap;
  settings: StatisticsSettings;
  currentSessionId?: string;
  liveCurrentSession?: SessionRecord;
  initialTab?: StatsTab;
  initialTimeFrame?: TimeFrame;
  initialNumberFormat?: NumberFormat;
  initialModelSortBy?: ModelSortBy;
  now?: number;
}

const SORT_CYCLE: readonly ModelSortBy[] = ["tokens", "cost", "calls"];

export class StatsDialog {
  private sessions: SessionRecord[];
  private sidecars: SidecarCallRecord[];
  private readonly toolSources: ToolSourceMap;
  private readonly settings: StatisticsSettings;
  private readonly currentSessionId?: string;
  private readonly liveCurrentSession?: SessionRecord;
  private readonly cb: StatsDialogCallbacks;
  private readonly fixedNow?: number;

  private activeTab: StatsTab;
  private timeFrame: TimeFrame;
  private numberFormat: NumberFormat;
  private modelSortBy: ModelSortBy;
  private scrollOffset = 0;
  private rescanning = false;
  private statusMessage?: string;

  private cachedStats?: AggregatedStats;
  private cachedStatsKey?: string;
  private cachedWidth?: number;
  private cachedMaxRows?: number;
  private cachedLines?: string[];

  constructor(
    options: StatsDialogOptions,
    theme: DialogTheme,
    cb: StatsDialogCallbacks,
  ) {
    this.sessions = options.sessions;
    this.sidecars = options.sidecars;
    this.toolSources = options.toolSources;
    this.settings = options.settings;
    this.currentSessionId = options.currentSessionId;
    this.liveCurrentSession = options.liveCurrentSession;
    this.fixedNow = options.now;
    this.theme = theme;
    this.cb = cb;

    this.activeTab = options.initialTab ?? options.settings.defaultTab;
    this.timeFrame = options.initialTimeFrame ?? options.settings.defaultTimeFrame;
    this.numberFormat = options.initialNumberFormat ?? options.settings.numberFormat;
    this.modelSortBy = options.initialModelSortBy ?? options.settings.modelSortBy;
  }

  private readonly theme: DialogTheme;

  getState(): StatsDialogStateSnapshot {
    return {
      activeTab: this.activeTab,
      timeFrame: this.timeFrame,
      numberFormat: this.numberFormat,
      modelSortBy: this.modelSortBy,
    };
  }

  invalidate(): void {
    this.cachedLines = undefined;
    this.cachedWidth = undefined;
    this.cachedMaxRows = undefined;
  }

  private getStats(): AggregatedStats {
    const key = `${this.timeFrame}:${this.modelSortBy}:${this.sessions.length}:${this.sidecars.length}`;
    if (!this.cachedStats || this.cachedStatsKey !== key) {
      this.cachedStats = aggregateStats({
        sessions: this.sessions,
        sidecars: this.sidecars,
        toolSources: this.toolSources,
        timeFrame: this.timeFrame,
        modelSortBy: this.modelSortBy,
        includeSubagents: this.settings.includeSubagents,
        idleThresholdMinutes: this.settings.idleThresholdMinutes,
        currentSessionId: this.currentSessionId,
        liveCurrentSession: this.liveCurrentSession,
        now: this.fixedNow,
      });
      this.cachedStatsKey = key;
    }
    return this.cachedStats;
  }

  private cycleTab(delta: number): void {
    const idx = STATS_TABS.indexOf(this.activeTab);
    const next = (idx + delta + STATS_TABS.length) % STATS_TABS.length;
    this.activeTab = STATS_TABS[next];
    this.scrollOffset = 0;
    this.statusMessage = undefined;
    this.invalidate();
    this.cb.requestRender();
  }

  private setTab(tab: StatsTab): void {
    if (this.activeTab === tab) return;
    this.activeTab = tab;
    this.scrollOffset = 0;
    this.statusMessage = undefined;
    this.invalidate();
    this.cb.requestRender();
  }

  private cycleTimeFrame(delta: number): void {
    const idx = TIME_FRAMES.indexOf(this.timeFrame);
    const next = (idx + delta + TIME_FRAMES.length) % TIME_FRAMES.length;
    this.timeFrame = TIME_FRAMES[next];
    this.scrollOffset = 0;
    this.statusMessage = undefined;
    this.invalidate();
    this.cb.requestRender();
  }

  private scrollBy(delta: number): void {
    this.scrollOffset = Math.max(0, this.scrollOffset + delta);
    this.invalidate();
    this.cb.requestRender();
  }

  private triggerRescan(): void {
    if (this.rescanning) return;
    this.rescanning = true;
    this.statusMessage = "Rescanning sessions...";
    this.invalidate();
    this.cb.requestRender();

    void this.cb
      .onRescan()
      .then((res) => {
        this.sessions = res.sessions;
        this.sidecars = res.sidecars;
        this.cachedStats = undefined;
        this.cachedStatsKey = undefined;
        this.scrollOffset = 0;
        this.rescanning = false;
        this.statusMessage = `Rescanned ${res.filesScanned} file(s) in ${res.scanMs}ms`;
        this.invalidate();
        this.cb.requestRender();
      })
      .catch((err) => {
        this.rescanning = false;
        this.statusMessage = `Rescan failed: ${err instanceof Error ? err.message : String(err)}`;
        this.invalidate();
        this.cb.requestRender();
      });
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "q" || data === "Q") {
      this.cb.onDone("close");
      return;
    }

    if (data === "s" || data === "S") {
      this.cb.onDone("settings");
      return;
    }

    if (matchesKey(data, "tab") || matchesKey(data, "right") || data === "l") {
      this.cycleTab(1);
      return;
    }

    if (matchesKey(data, "shift+tab") || matchesKey(data, "left") || data === "h") {
      this.cycleTab(-1);
      return;
    }

    if (data === "1") return this.setTab("overview");
    if (data === "2") return this.setTab("models");
    if (data === "3") return this.setTab("tools");
    if (data === "4") return this.setTab("sessions");

    if (data === "t" || data === "T" || data === "r" || data === "R" || data === "]") {
      this.cycleTimeFrame(1);
      return;
    }
    if (data === "[") {
      this.cycleTimeFrame(-1);
      return;
    }

    if (data === "e" || data === "E") {
      this.numberFormat = this.numberFormat === "compact" ? "exact" : "compact";
      this.statusMessage = `Number format: ${this.numberFormat}`;
      this.invalidate();
      this.cb.requestRender();
      return;
    }

    if (data === "o" || data === "O") {
      const idx = SORT_CYCLE.indexOf(this.modelSortBy);
      this.modelSortBy = SORT_CYCLE[(idx + 1) % SORT_CYCLE.length];
      this.scrollOffset = 0;
      this.statusMessage = `Models sorted by ${this.modelSortBy}`;
      this.invalidate();
      this.cb.requestRender();
      return;
    }

    if (data === "u" || data === "U") {
      this.triggerRescan();
      return;
    }

    if (matchesKey(data, "down") || data === "j") {
      this.scrollBy(1);
      return;
    }
    if (matchesKey(data, "up") || data === "k") {
      this.scrollBy(-1);
      return;
    }
    if (matchesKey(data, "pageDown")) {
      this.scrollBy(8);
      return;
    }
    if (matchesKey(data, "pageUp")) {
      this.scrollBy(-8);
      return;
    }
    if (matchesKey(data, "home") || data === "g") {
      this.scrollOffset = 0;
      this.invalidate();
      this.cb.requestRender();
      return;
    }
    if (matchesKey(data, "end") || data === "G") {
      this.scrollOffset = Number.MAX_SAFE_INTEGER;
      this.invalidate();
      this.cb.requestRender();
    }
  }

  private renderTabHeader(innerWidth: number): string[] {
    const t = this.theme;
    const tabTokens = STATS_TABS.map((tab, i) => {
      const label = `${i + 1} ${STATS_TAB_LABELS[tab]}`;
      return tab === this.activeTab
        ? t.fg("accent", t.bold(`[${label}]`))
        : t.fg("muted", ` ${label} `);
    }).join(" ");

    const rangeTokens = TIME_FRAMES.map((tf) => {
      const label = TIME_FRAME_LABELS[tf];
      return tf === this.timeFrame
        ? t.fg("success", t.bold(`[${label}]`))
        : t.fg("dim", label);
    }).join(" ");

    const leftW = visibleWidth(tabTokens);
    const rightW = visibleWidth(rangeTokens);

    if (leftW + rightW + 2 <= innerWidth) {
      const gap = " ".repeat(innerWidth - leftW - rightW);
      return [
        ` ${tabTokens}${gap.slice(0, Math.max(1, gap.length - 1))}${rangeTokens}`,
        t.fg("border", "─".repeat(innerWidth)),
      ];
    }

    return [
      ` ${tabTokens}`,
      ` ${t.fg("dim", "Range:")} ${rangeTokens}`,
      t.fg("border", "─".repeat(innerWidth)),
    ];
  }

  private renderOverviewBody(
    stats: AggregatedStats,
    innerWidth: number,
    bodyBudget: number,
  ): string[] {
    const t = this.theme;
    const fmt = (n: number) => formatNumber(n, this.numberFormat);
    const pad = " ";
    const colLabelW = innerWidth >= 78 ? 16 : 13;
    const colValW = innerWidth >= 88 ? 17 : innerWidth >= 72 ? 14 : 11;

    const rows: Array<[string, string, string, string]> = [
      [
        "Model Calls",
        fmt(stats.currentSession.calls),
        fmt(stats.totals.calls),
        fmt(stats.allTimeTotals.calls),
      ],
      [
        "Input",
        fmt(stats.currentSession.input),
        fmt(stats.totals.input),
        fmt(stats.allTimeTotals.input),
      ],
      [
        "Output",
        fmt(stats.currentSession.output),
        fmt(stats.totals.output),
        fmt(stats.allTimeTotals.output),
      ],
      [
        "  Reasoning",
        fmt(stats.currentSession.reasoning),
        fmt(stats.totals.reasoning),
        fmt(stats.allTimeTotals.reasoning),
      ],
      [
        "Cache Read",
        fmt(stats.currentSession.cacheRead),
        fmt(stats.totals.cacheRead),
        fmt(stats.allTimeTotals.cacheRead),
      ],
      [
        "Cache Write",
        fmt(stats.currentSession.cacheWrite),
        fmt(stats.totals.cacheWrite),
        fmt(stats.allTimeTotals.cacheWrite),
      ],
      [
        "Total Tokens",
        fmt(stats.currentSession.totalTokens),
        fmt(stats.totals.totalTokens),
        fmt(stats.allTimeTotals.totalTokens),
      ],
      [
        "Cache Hit",
        formatPercent(stats.currentSession.cacheHitRate),
        formatPercent(stats.totals.cacheHitRate),
        formatPercent(stats.allTimeTotals.cacheHitRate),
      ],
      [
        "Tool Calls",
        fmt(stats.currentSession.toolCalls),
        fmt(stats.totals.toolCalls),
        fmt(stats.allTimeTotals.toolCalls),
      ],
    ];

    if (this.settings.showCost) {
      rows.push([
        "Cost",
        formatCost(stats.currentSession.cost),
        formatCost(stats.totals.cost),
        formatCost(stats.allTimeTotals.cost),
      ]);
    }

    const header =
      pad +
      padRight(t.fg("muted", "Metric"), colLabelW) +
      padLeft(t.fg("muted", "Current"), colValW) +
      padLeft(t.fg("accent", TIME_FRAME_LABELS[stats.timeFrame]), colValW) +
      padLeft(t.fg("muted", "All Time"), colValW);

    const lines: string[] = [header];
    for (const [label, cur, rng, all] of rows) {
      const isTotal = label === "Total Tokens" || label === "Cost";
      const labelStyled = label.startsWith("  ")
        ? t.fg("dim", label)
        : isTotal
          ? t.bold(label)
          : t.fg("text", label);
      const valColor = label === "Cost" ? "success" : "accent";
      lines.push(
        pad +
          padRight(labelStyled, colLabelW) +
          padLeft(t.fg("muted", cur), colValW) +
          padLeft(isTotal ? t.fg(valColor, t.bold(rng)) : t.fg("text", rng), colValW) +
          padLeft(t.fg("muted", all), colValW),
      );
    }

    // Session & Streak Highlights
    lines.push("");
    const sessLine =
      `${pad}${t.fg("muted", "Sessions:")} ${t.bold(fmt(stats.sessions.count))}` +
      (stats.sessions.subagentCount > 0
        ? t.fg("dim", ` (${fmt(stats.sessions.subagentCount)} sub)`)
        : "") +
      `  ${t.fg("muted", "Active:")} ${t.fg("text", formatDuration(stats.sessions.totalActiveDurationMs))}` +
      `  ${t.fg("muted", "Avg:")} ${t.fg("text", formatDuration(stats.sessions.avgActiveDurationMs))}`;
    lines.push(sessLine);

    const streakLine =
      `${pad}${t.fg("muted", "Streak:")} ${t.fg("accent", `${stats.sessions.currentStreakDays}d`)}` +
      t.fg("dim", ` (best ${stats.sessions.longestStreakDays}d)`) +
      (stats.sessions.favoriteModel
        ? `  ${t.fg("muted", "Top model:")} ${t.fg("text", stats.sessions.favoriteModel)}`
        : "");
    lines.push(streakLine);

    // Optional activity heatmap if room remains
    if (this.settings.showHeatmap && bodyBudget - lines.length >= 10) {
      lines.push("");
      const heatmapLines = renderActivityHeatmap(
        stats.sessions.dailyActivity,
        Math.max(20, innerWidth - 2),
        t,
        stats.generatedAt,
      );
      for (const hl of heatmapLines) {
        if (lines.length < bodyBudget) {
          lines.push(`${pad}${hl}`);
        }
      }
    }

    return lines;
  }

  private renderModelsBody(
    stats: AggregatedStats,
    innerWidth: number,
    bodyBudget: number,
  ): string[] {
    const t = this.theme;
    const fmt = (n: number) => formatNumber(n, this.numberFormat);
    const showCost = this.settings.showCost;
    const pad = " ";

    if (stats.models.length === 0) {
      return [
        "",
        `${pad}${t.fg("muted", `No model usage recorded in ${TIME_FRAME_LONG_LABELS[stats.timeFrame].toLowerCase()}.`)}`,
      ];
    }

    const summaryHeader =
      `${pad}${t.fg("muted", `${stats.models.length} model(s)`)}  ` +
      t.fg("dim", `sort: ${this.modelSortBy} (o)`);

    const wide = innerWidth >= 96;
    const medium = innerWidth >= 78;

    let headerRow: string;
    const rowLines: string[] = [];

    if (wide) {
      const nameW = Math.max(22, innerWidth - 65);
      const callsW = 7;
      const inW = 8;
      const outW = 8;
      const crW = 8;
      const hitW = 6;
      const costW = showCost ? 8 : 0;
      const shareW = 14;

      headerRow =
        pad +
        padRight(t.fg("muted", "Model"), nameW) +
        padLeft(t.fg("muted", "Calls"), callsW) +
        padLeft(t.fg("muted", "Input"), inW) +
        padLeft(t.fg("muted", "Output"), outW) +
        padLeft(t.fg("muted", "CacheR"), crW) +
        padLeft(t.fg("muted", "Hit%"), hitW) +
        (showCost ? padLeft(t.fg("muted", "Cost"), costW) : "") +
        "  " +
        padRight(t.fg("muted", "Share"), shareW);

      for (const m of stats.models) {
        const bar = renderBar(m.tokenShare, 7, t);
        const pct = padLeft(formatPercent(m.tokenShare), 6);
        rowLines.push(
          pad +
            padRight(t.fg("text", m.displayName), nameW) +
            padLeft(t.fg("muted", fmt(m.calls)), callsW) +
            padLeft(t.fg("text", fmt(m.input)), inW) +
            padLeft(t.fg("text", fmt(m.output)), outW) +
            padLeft(t.fg("muted", fmt(m.cacheRead)), crW) +
            padLeft(t.fg("accent", formatPercent(m.cacheHitRate)), hitW) +
            (showCost ? padLeft(t.fg("success", formatCost(m.cost)), costW) : "") +
            "  " +
            bar +
            t.fg("dim", pct),
        );
      }
    } else if (medium) {
      const nameW = Math.max(18, innerWidth - 49);
      const callsW = 7;
      const tokW = 10;
      const hitW = 7;
      const costW = showCost ? 9 : 0;
      const shareW = 13;

      headerRow =
        pad +
        padRight(t.fg("muted", "Model"), nameW) +
        padLeft(t.fg("muted", "Calls"), callsW) +
        padLeft(t.fg("muted", "Tokens"), tokW) +
        padLeft(t.fg("muted", "Hit%"), hitW) +
        (showCost ? padLeft(t.fg("muted", "Cost"), costW) : "") +
        "  " +
        padRight(t.fg("muted", "Share"), shareW);

      for (const m of stats.models) {
        const bar = renderBar(m.tokenShare, 5, t);
        const pct = padLeft(formatPercent(m.tokenShare), 6);
        rowLines.push(
          pad +
            padRight(t.fg("text", m.displayName), nameW) +
            padLeft(t.fg("muted", fmt(m.calls)), callsW) +
            padLeft(t.fg("text", fmt(m.totalTokens)), tokW) +
            padLeft(t.fg("accent", formatPercent(m.cacheHitRate)), hitW) +
            (showCost ? padLeft(t.fg("success", formatCost(m.cost)), costW) : "") +
            "  " +
            bar +
            t.fg("dim", pct),
        );
      }
    } else {
      const nameW = Math.max(14, innerWidth - 28);
      headerRow =
        pad +
        padRight(t.fg("muted", "Model"), nameW) +
        padLeft(t.fg("muted", "Calls"), 7) +
        padLeft(t.fg("muted", "Tokens"), 9) +
        (showCost ? padLeft(t.fg("muted", "Cost"), 9) : "");

      for (const m of stats.models) {
        rowLines.push(
          pad +
            padRight(t.fg("text", m.displayName), nameW) +
            padLeft(t.fg("muted", fmt(m.calls)), 7) +
            padLeft(t.fg("text", fmt(m.totalTokens)), 9) +
            (showCost ? padLeft(t.fg("success", formatCost(m.cost)), 9) : ""),
        );
        rowLines.push(
          `   ${t.fg("dim", `in ${fmt(m.input)} · out ${fmt(m.output)} · cr ${fmt(m.cacheRead)} · hit ${formatPercent(m.cacheHitRate)}`)}`,
        );
      }
    }

    const totalLine =
      `${pad}${t.bold("Total")}: ${fmt(stats.totals.calls)} calls · ` +
      `${fmt(stats.totals.totalTokens)} tokens · ` +
      `cache hit ${formatPercent(stats.totals.cacheHitRate)}` +
      (showCost ? ` · ${t.fg("success", formatCost(stats.totals.cost))}` : "");

    const fixedLines = 4; // summary + header + separator + total
    const listBudget = Math.max(1, bodyBudget - fixedLines);
    const maxScroll = Math.max(0, rowLines.length - listBudget);
    this.scrollOffset = Math.min(this.scrollOffset, maxScroll);
    const visibleRows = rowLines.slice(
      this.scrollOffset,
      this.scrollOffset + listBudget,
    );

    const scrollTag =
      rowLines.length > listBudget
        ? `  ${t.fg("dim", `[${this.scrollOffset + 1}-${Math.min(rowLines.length, this.scrollOffset + listBudget)}/${rowLines.length}]`)}`
        : "";

    return [
      summaryHeader + scrollTag,
      headerRow,
      ...visibleRows,
      t.fg("border", "─".repeat(innerWidth)),
      totalLine,
    ];
  }

  private renderToolsBody(
    stats: AggregatedStats,
    innerWidth: number,
    bodyBudget: number,
  ): string[] {
    const t = this.theme;
    const fmt = (n: number) => formatNumber(n, this.numberFormat);
    const pad = " ";

    if (stats.tools.length === 0) {
      return [
        "",
        `${pad}${t.fg("muted", `No tool calls recorded in ${TIME_FRAME_LONG_LABELS[stats.timeFrame].toLowerCase()}.`)}`,
      ];
    }

    const overallErrRate =
      stats.totals.toolCalls > 0 ? stats.totals.toolErrors / stats.totals.toolCalls : 0;
    const summaryHeader =
      `${pad}${t.fg("muted", `${stats.tools.length} tool(s)`)}  ` +
      `${t.fg("text", fmt(stats.totals.toolCalls))} calls  ` +
      `${t.fg(stats.totals.toolErrors > 0 ? "warning" : "muted", `${fmt(stats.totals.toolErrors)} err (${formatPercent(overallErrRate)})`)}`;

    const wide = innerWidth >= 82;
    let headerRow: string;
    const rowLines: string[] = [];

    if (wide) {
      const sourceW = Math.min(24, Math.max(14, Math.floor(innerWidth * 0.24)));
      const fixedW = 7 + 7 + 7 + 14 + sourceW + 2;
      const nameW = Math.max(14, innerWidth - fixedW);

      headerRow =
        pad +
        padRight(t.fg("muted", "Tool"), nameW) +
        padRight(t.fg("muted", "Source"), sourceW) +
        padLeft(t.fg("muted", "Calls"), 7) +
        padLeft(t.fg("muted", "Errors"), 7) +
        padLeft(t.fg("muted", "Err%"), 7) +
        "  " +
        padRight(t.fg("muted", "Share"), 12);

      for (const tool of stats.tools) {
        const bar = renderBar(tool.share, 6, t);
        const pct = padLeft(formatPercent(tool.share), 6);
        const errColor = tool.errors > 0 ? "warning" : "dim";
        const srcColor = tool.source === "built-in" ? "muted" : tool.source === "—" ? "dim" : "accent";
        rowLines.push(
          pad +
            padRight(t.fg("text", tool.toolName), nameW) +
            padRight(t.fg(srcColor, tool.source), sourceW) +
            padLeft(t.fg("text", fmt(tool.calls)), 7) +
            padLeft(t.fg(errColor, fmt(tool.errors)), 7) +
            padLeft(t.fg(errColor, formatPercent(tool.errorRate)), 7) +
            "  " +
            bar +
            t.fg("dim", pct),
        );
      }
    } else {
      const nameW = Math.max(12, innerWidth - 25);
      headerRow =
        pad +
        padRight(t.fg("muted", "Tool"), nameW) +
        padLeft(t.fg("muted", "Calls"), 7) +
        padLeft(t.fg("muted", "Err"), 6) +
        padLeft(t.fg("muted", "Err%"), 7);

      for (const tool of stats.tools) {
        const errColor = tool.errors > 0 ? "warning" : "dim";
        rowLines.push(
          pad +
            padRight(t.fg("text", tool.toolName), nameW) +
            padLeft(t.fg("text", fmt(tool.calls)), 7) +
            padLeft(t.fg(errColor, fmt(tool.errors)), 6) +
            padLeft(t.fg(errColor, formatPercent(tool.errorRate)), 7),
        );
        rowLines.push(`   ${t.fg("dim", `source: ${tool.source} · share ${formatPercent(tool.share)}`)}`);
      }
    }

    const fixedLines = 3;
    const listBudget = Math.max(1, bodyBudget - fixedLines);
    const maxScroll = Math.max(0, rowLines.length - listBudget);
    this.scrollOffset = Math.min(this.scrollOffset, maxScroll);
    const visibleRows = rowLines.slice(
      this.scrollOffset,
      this.scrollOffset + listBudget,
    );

    const scrollTag =
      rowLines.length > listBudget
        ? `  ${t.fg("dim", `[${this.scrollOffset + 1}-${Math.min(rowLines.length, this.scrollOffset + listBudget)}/${rowLines.length}]`)}`
        : "";

    return [summaryHeader + scrollTag, headerRow, ...visibleRows];
  }

  private renderSessionsBody(
    stats: AggregatedStats,
    innerWidth: number,
    bodyBudget: number,
  ): string[] {
    const t = this.theme;
    const fmt = (n: number) => formatNumber(n, this.numberFormat);
    const showCost = this.settings.showCost;
    const pad = " ";
    const s = stats.sessions;

    const summaryLine1 =
      `${pad}${t.fg("muted", "Sessions:")} ${t.bold(fmt(s.count))}` +
      (s.subagentCount > 0
        ? t.fg("dim", ` (${fmt(s.mainCount)} main, ${fmt(s.subagentCount)} sub)`)
        : "") +
      `  ${t.fg("muted", "Active:")} ${t.fg("text", formatDuration(s.totalActiveDurationMs))}` +
      `  ${t.fg("muted", "Avg:")} ${t.fg("text", formatDuration(s.avgActiveDurationMs))}` +
      `  ${t.fg("muted", "Max:")} ${t.fg("text", formatDuration(s.longestActiveDurationMs))}`;

    const summaryLine2 =
      `${pad}${t.fg("muted", "Active days:")} ${t.fg("text", fmt(s.activeDays))}` +
      `  ${t.fg("muted", "Streak:")} ${t.fg("accent", `${s.currentStreakDays}d`)}` +
      t.fg("dim", ` / best ${s.longestStreakDays}d`) +
      `  ${t.fg("muted", "Turns:")} ${t.fg("text", fmt(s.totalUserTurns))}` +
      `  ${t.fg("muted", "Msgs:")} ${t.fg("text", fmt(s.totalMessages))}`;

    if (s.recentSessions.length === 0) {
      return [
        summaryLine1,
        summaryLine2,
        "",
        `${pad}${t.fg("muted", `No sessions recorded in ${TIME_FRAME_LONG_LABELS[stats.timeFrame].toLowerCase()}.`)}`,
      ];
    }

    const wide = innerWidth >= 86;
    let headerRow: string;
    const rowLines: string[] = [];

    if (wide) {
      const whenW = 14;
      const durW = 9;
      const callsW = 7;
      const toolsW = 7;
      const tokW = 9;
      const costW = showCost ? 8 : 0;
      const projW = Math.max(14, innerWidth - (whenW + durW + callsW + toolsW + tokW + costW + 3));

      headerRow =
        pad +
        padRight(t.fg("muted", "Recent"), whenW) +
        padRight(t.fg("muted", "Project"), projW) +
        padLeft(t.fg("muted", "Active"), durW) +
        padLeft(t.fg("muted", "Calls"), callsW) +
        padLeft(t.fg("muted", "Tools"), toolsW) +
        padLeft(t.fg("muted", "Tokens"), tokW) +
        (showCost ? padLeft(t.fg("muted", "Cost"), costW) : "");

      for (const row of s.recentSessions) {
        const proj =
          formatProjectLabel(row.cwd) + (row.isSubagent ? " [sub]" : "");
        rowLines.push(
          pad +
            padRight(t.fg("muted", formatShortDate(row.endedAt, stats.generatedAt)), whenW) +
            padRight(t.fg(row.isSubagent ? "dim" : "text", proj), projW) +
            padLeft(t.fg("text", formatDuration(row.activeDurationMs)), durW) +
            padLeft(t.fg("muted", fmt(row.modelCalls)), callsW) +
            padLeft(t.fg("muted", fmt(row.toolCalls)), toolsW) +
            padLeft(t.fg("accent", fmt(row.totalTokens)), tokW) +
            (showCost ? padLeft(t.fg("success", formatCost(row.cost)), costW) : ""),
        );
      }
    } else {
      const whenW = 13;
      const projW = Math.max(12, innerWidth - whenW - 12);
      headerRow =
        pad +
        padRight(t.fg("muted", "Recent"), whenW) +
        padRight(t.fg("muted", "Project"), projW) +
        padLeft(t.fg("muted", "Tokens"), 9);

      for (const row of s.recentSessions) {
        const proj =
          formatProjectLabel(row.cwd) + (row.isSubagent ? " [sub]" : "");
        rowLines.push(
          pad +
            padRight(t.fg("muted", formatShortDate(row.endedAt, stats.generatedAt)), whenW) +
            padRight(t.fg(row.isSubagent ? "dim" : "text", proj), projW) +
            padLeft(t.fg("accent", fmt(row.totalTokens)), 9),
        );
        rowLines.push(
          `   ${t.fg("dim", `${formatDuration(row.activeDurationMs)} · ${fmt(row.modelCalls)} calls · ${fmt(row.toolCalls)} tools` + (showCost ? ` · ${formatCost(row.cost)}` : ""))}`,
        );
      }
    }

    const fixedLines = 4; // 2 summary + blank + header
    const listBudget = Math.max(1, bodyBudget - fixedLines);
    const maxScroll = Math.max(0, rowLines.length - listBudget);
    this.scrollOffset = Math.min(this.scrollOffset, maxScroll);
    const visibleRows = rowLines.slice(
      this.scrollOffset,
      this.scrollOffset + listBudget,
    );

    const scrollTag =
      rowLines.length > listBudget
        ? ` ${t.fg("dim", `[${this.scrollOffset + 1}-${Math.min(rowLines.length, this.scrollOffset + listBudget)}/${rowLines.length}]`)}`
        : "";

    return [summaryLine1 + scrollTag, summaryLine2, "", headerRow, ...visibleRows];
  }

  private renderFooter(innerWidth: number): string[] {
    const t = this.theme;
    const hint = this.statusMessage
      ? t.fg("accent", ` ${this.statusMessage}`)
      : innerWidth >= 82
        ? t.fg(
            "dim",
            " Tab/1-4 views · t range · ↑/↓ scroll · e exact · o sort · u rescan · s settings · Esc close",
          )
        : t.fg("dim", " Tab/1-4 · t range · ↑/↓ · e exact · u rescan · s settings · Esc");

    return [t.fg("border", "─".repeat(innerWidth)), truncateToWidth(hint, innerWidth, "…", false)];
  }

  render(width: number): string[] {
    const safeWidth = Math.max(52, width);
    const maxRows = this.cb.getMaxRows?.() ?? 34;

    if (
      this.cachedLines &&
      this.cachedWidth === safeWidth &&
      this.cachedMaxRows === maxRows
    ) {
      return this.cachedLines;
    }

    const innerWidth = Math.max(20, safeWidth - 2);
    const stats = this.getStats();
    const headerLines = this.renderTabHeader(innerWidth);
    const footerLines = this.renderFooter(innerWidth);
    const chromeRows = 2 + headerLines.length + footerLines.length; // top+bottom border + header + footer
    const bodyBudget = Math.max(4, maxRows - chromeRows);

    let bodyLines: string[];
    if (this.activeTab === "overview") {
      bodyLines = this.renderOverviewBody(stats, innerWidth, bodyBudget);
    } else if (this.activeTab === "models") {
      bodyLines = this.renderModelsBody(stats, innerWidth, bodyBudget);
    } else if (this.activeTab === "tools") {
      bodyLines = this.renderToolsBody(stats, innerWidth, bodyBudget);
    } else {
      bodyLines = this.renderSessionsBody(stats, innerWidth, bodyBudget);
    }

    const clippedBody = bodyLines.slice(0, bodyBudget);
    const inner = [...headerLines, ...clippedBody, ...footerLines];
    const framed = frameDialog(
      "pi-statistics",
      TIME_FRAME_LONG_LABELS[this.timeFrame],
      inner,
      safeWidth,
      this.theme,
    );

    this.cachedWidth = safeWidth;
    this.cachedMaxRows = maxRows;
    this.cachedLines = framed;
    return framed;
  }
}

/** Concise plain-text report used when running in print/headless/RPC mode. */
export function formatPlainTextSummary(
  stats: AggregatedStats,
  settings: StatisticsSettings,
): string {
  const fmt = (n: number) => formatNumber(n, settings.numberFormat);
  const lines: string[] = [
    `pi-statistics (${TIME_FRAME_LONG_LABELS[stats.timeFrame]})`,
    `Sessions: ${fmt(stats.sessions.count)} (${fmt(stats.sessions.subagentCount)} subagents) | Active: ${formatDuration(stats.sessions.totalActiveDurationMs)} | Streak: ${stats.sessions.currentStreakDays}d (best ${stats.sessions.longestStreakDays}d)`,
    `Tokens: ${fmt(stats.totals.totalTokens)} (in ${fmt(stats.totals.input)}, out ${fmt(stats.totals.output)}, cacheR ${fmt(stats.totals.cacheRead)}, cacheW ${fmt(stats.totals.cacheWrite)}, reasoning ${fmt(stats.totals.reasoning)})`,
    `Cache Hit: ${formatPercent(stats.totals.cacheHitRate)} | Calls: ${fmt(stats.totals.calls)} | Tools: ${fmt(stats.totals.toolCalls)} (${fmt(stats.totals.toolErrors)} err)` +
      (settings.showCost ? ` | Cost: ${formatCost(stats.totals.cost)}` : ""),
  ];

  if (stats.models.length > 0) {
    lines.push("", "Top Models:");
    for (const m of stats.models.slice(0, 8)) {
      lines.push(
        `  - ${m.displayName}: ${fmt(m.calls)} calls, ${fmt(m.totalTokens)} tok, hit ${formatPercent(m.cacheHitRate)}` +
          (settings.showCost ? `, ${formatCost(m.cost)}` : ""),
      );
    }
  }

  if (stats.tools.length > 0) {
    lines.push("", "Top Tools:");
    for (const tool of stats.tools.slice(0, 8)) {
      lines.push(
        `  - ${tool.toolName} [${tool.source}]: ${fmt(tool.calls)} calls, ${fmt(tool.errors)} err (${formatPercent(tool.errorRate)})`,
      );
    }
  }

  return lines.join("\n");
}
