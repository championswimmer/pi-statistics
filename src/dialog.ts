/**
 * Floating TUI dialog component for `pi-statistics`.
 *
 * Designed for `ctx.ui.custom(..., { overlay: true })`: strictly respects
 * both horizontal `width` and vertical `maxRows` budgets, supports instant
 * timeframe & tab switching in memory, and exits cleanly to `/stats settings`.
 */
import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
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
  nextColumnSort,
  renderTableHeader,
  renderTableRow,
  sortTableRows,
  type ColumnSortState,
  type TableColumn,
  type TableHeaderSpan,
} from "./table.ts";
import {
  STATS_TABS,
  STATS_TAB_LABELS,
  TIME_FRAMES,
  TIME_FRAME_LABELS,
  TIME_FRAME_LONG_LABELS,
  type AggregatedStats,
  type ModelSortBy,
  type ModelStatRow,
  type NumberFormat,
  type SessionRecord,
  type SessionSummaryRow,
  type SidecarCallRecord,
  type StatsTab,
  type TimeFrame,
  type ToolSourceMap,
  type ToolStatRow,
} from "./types.ts";

/** Share of terminal rows the floating overlay may occupy. */
export const DIALOG_MAX_HEIGHT_PERCENT = 82;

export function dialogMaxRows(termRows: number): number {
  return Math.max(14, Math.floor((termRows * DIALOG_MAX_HEIGHT_PERCENT) / 100));
}

export type StatsDialogAction = "close" | "settings";
export type SortableStatsTab = Exclude<StatsTab, "overview">;
export type ColumnSortMap = Partial<Record<SortableStatsTab, ColumnSortState>>;

interface ColumnHitbox {
  columnId: string;
  label: string;
  y: number;
  startX: number;
  endX: number;
}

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
  groupByModelName: boolean;
  columnSorts?: ColumnSortMap;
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
  initialGroupByModelName?: boolean;
  initialColumnSorts?: ColumnSortMap;
  mouseEnabled?: boolean;
  now?: number;
}

const SORT_CYCLE: readonly ModelSortBy[] = ["tokens", "cost", "calls"];

export class StatsDialog implements Component {
  private sessions: SessionRecord[];
  private sidecars: SidecarCallRecord[];
  private readonly toolSources: ToolSourceMap;
  private readonly settings: StatisticsSettings;
  private readonly currentSessionId?: string;
  private readonly liveCurrentSession?: SessionRecord;
  private readonly cb: StatsDialogCallbacks;
  private readonly fixedNow?: number;
  private readonly mouseEnabled: boolean;

  private activeTab: StatsTab;
  private timeFrame: TimeFrame;
  private numberFormat: NumberFormat;
  private modelSortBy: ModelSortBy;
  private groupByModelName: boolean;
  private columnSorts: ColumnSortMap;
  private columnHitboxes: ColumnHitbox[] = [];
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
    this.mouseEnabled = options.mouseEnabled ?? true;
    this.theme = theme;
    this.cb = cb;

    this.activeTab = options.initialTab ?? options.settings.defaultTab;
    this.timeFrame = options.initialTimeFrame ?? options.settings.defaultTimeFrame;
    this.numberFormat = options.initialNumberFormat ?? options.settings.numberFormat;
    this.modelSortBy = options.initialModelSortBy ?? options.settings.modelSortBy;
    this.groupByModelName = options.initialGroupByModelName ?? options.settings.groupByModelName;
    this.columnSorts = options.initialColumnSorts ? { ...options.initialColumnSorts } : {};
  }

  private readonly theme: DialogTheme;

  getState(): StatsDialogStateSnapshot {
    return {
      activeTab: this.activeTab,
      timeFrame: this.timeFrame,
      numberFormat: this.numberFormat,
      modelSortBy: this.modelSortBy,
      groupByModelName: this.groupByModelName,
      columnSorts: { ...this.columnSorts },
    };
  }

  invalidate(): void {
    this.cachedLines = undefined;
    this.cachedWidth = undefined;
    this.cachedMaxRows = undefined;
  }

  private getStats(): AggregatedStats {
    const key = `${this.timeFrame}:${this.modelSortBy}:${this.groupByModelName}:${this.sessions.length}:${this.sidecars.length}`;
    if (!this.cachedStats || this.cachedStatsKey !== key) {
      this.cachedStats = aggregateStats({
        sessions: this.sessions,
        sidecars: this.sidecars,
        toolSources: this.toolSources,
        timeFrame: this.timeFrame,
        modelSortBy: this.modelSortBy,
        groupByModelName: this.groupByModelName,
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

    if (matchesKey(data, "tab") || data === "l") {
      this.cycleTab(1);
      return;
    }

    if (matchesKey(data, "shift+tab") || data === "h") {
      this.cycleTab(-1);
      return;
    }

    if (data === "1") return this.setTab("overview");
    if (data === "2") return this.setTab("models");
    if (data === "3") return this.setTab("tools");
    if (data === "4") return this.setTab("sessions");

    if (
      matchesKey(data, "right") ||
      data === "t" ||
      data === "T" ||
      data === "r" ||
      data === "R" ||
      data === "]"
    ) {
      this.cycleTimeFrame(1);
      return;
    }
    if (matchesKey(data, "left") || data === "[") {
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
      delete this.columnSorts.models;
      this.scrollOffset = 0;
      this.statusMessage = `Models sorted by ${this.modelSortBy}`;
      this.invalidate();
      this.cb.requestRender();
      return;
    }

    if (data === "m" || data === "M") {
      this.groupByModelName = !this.groupByModelName;
      this.scrollOffset = 0;
      this.statusMessage = this.groupByModelName
        ? "Models grouped by model name"
        : "Models grouped by provider/model";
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

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!this.mouseEnabled || event.button !== "left") {
      return undefined;
    }
    if (event.type !== "press" && event.type !== "release" && event.type !== "click") {
      return undefined;
    }

    const hit = this.columnHitboxes.find(
      (h) => h.y === event.y && event.x >= h.startX && event.x < h.endX,
    );
    if (!hit) {
      return undefined;
    }

    // Acknowledge press/release so TuiAltScreen dispatches the matching click event.
    if (event.type === "press" || event.type === "release") {
      return { handled: true, focus: event.type === "press", render: false };
    }

    if (this.activeTab === "overview") {
      return undefined;
    }

    const tab = this.activeTab;
    const next = nextColumnSort(this.columnSorts[tab], hit.columnId);
    if (next) {
      this.columnSorts[tab] = next;
      this.statusMessage = `Sorted by ${hit.label} (${next.direction})`;
    } else {
      delete this.columnSorts[tab];
      this.statusMessage = "Sort reset to default";
    }
    this.scrollOffset = 0;
    this.invalidate();
    this.cb.requestRender();
    return { handled: true, render: true };
  }

  private registerHeaderHitboxes(
    spans: readonly TableHeaderSpan[],
    headerY: number,
    innerWidth: number,
  ): void {
    const maxX = 1 + innerWidth;
    for (const span of spans) {
      const startX = 1 + span.startX;
      const endX = Math.min(1 + span.endX, maxX);
      if (startX < endX) {
        this.columnHitboxes.push({
          columnId: span.columnId,
          label: span.label,
          y: headerY,
          startX,
          endX,
        });
      }
    }
  }

  private sliceVisibleRows(
    rowLines: readonly string[],
    bodyBudget: number,
    fixedLines: number,
    tagPrefix = "  ",
  ): { visibleRows: readonly string[]; scrollTag: string } {
    const listBudget = Math.max(1, bodyBudget - fixedLines);
    const maxScroll = Math.max(0, rowLines.length - listBudget);
    this.scrollOffset = Math.min(this.scrollOffset, maxScroll);
    const visibleRows = rowLines.slice(
      this.scrollOffset,
      this.scrollOffset + listBudget,
    );
    const scrollTag =
      rowLines.length > listBudget
        ? `${tagPrefix}${this.theme.fg("dim", `[${this.scrollOffset + 1}-${Math.min(rowLines.length, this.scrollOffset + listBudget)}/${rowLines.length}]`)}`
        : "";
    return { visibleRows, scrollTag };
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
    bodyStartY: number,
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

    const wide = innerWidth >= 96;
    const medium = innerWidth >= 78;
    const columns: TableColumn<ModelStatRow>[] = [];
    const costCol = (width: number): TableColumn<ModelStatRow> => ({
      id: "cost",
      label: "Cost",
      width,
      align: "right",
      sortValue: (m) => m.cost,
      renderCell: (m) => t.fg("success", formatCost(m.cost)),
    });

    if (wide) {
      const nameW = Math.max(22, innerWidth - 65);
      columns.push(
        {
          id: "model",
          label: "Model",
          width: nameW,
          align: "left",
          sortValue: (m) => m.displayName,
          renderCell: (m) => t.fg("text", m.displayName),
        },
        {
          id: "calls",
          label: "Calls",
          width: 7,
          align: "right",
          sortValue: (m) => m.calls,
          renderCell: (m) => t.fg("muted", fmt(m.calls)),
        },
        {
          id: "input",
          label: "Input",
          width: 8,
          align: "right",
          sortValue: (m) => m.input,
          renderCell: (m) => t.fg("text", fmt(m.input)),
        },
        {
          id: "output",
          label: "Output",
          width: 8,
          align: "right",
          sortValue: (m) => m.output,
          renderCell: (m) => t.fg("text", fmt(m.output)),
        },
        {
          id: "cacheRead",
          label: "CacheR",
          width: 8,
          align: "right",
          sortValue: (m) => m.cacheRead,
          renderCell: (m) => t.fg("muted", fmt(m.cacheRead)),
        },
        {
          id: "cacheHitRate",
          label: "Hit%",
          width: 6,
          align: "right",
          sortValue: (m) => m.cacheHitRate,
          renderCell: (m) => t.fg("accent", formatPercent(m.cacheHitRate)),
        },
      );
      if (showCost) columns.push(costCol(8));
      columns.push({
        id: "tokenShare",
        label: "Share",
        width: 14,
        align: "left",
        gapBefore: 2,
        sortValue: (m) => m.totalTokens,
        renderCell: (m) =>
          renderBar(m.tokenShare, 7, t) + t.fg("dim", padLeft(formatPercent(m.tokenShare), 6)),
      });
    } else if (medium) {
      const nameW = Math.max(18, innerWidth - 49);
      columns.push(
        {
          id: "model",
          label: "Model",
          width: nameW,
          align: "left",
          sortValue: (m) => m.displayName,
          renderCell: (m) => t.fg("text", m.displayName),
        },
        {
          id: "calls",
          label: "Calls",
          width: 7,
          align: "right",
          sortValue: (m) => m.calls,
          renderCell: (m) => t.fg("muted", fmt(m.calls)),
        },
        {
          id: "totalTokens",
          label: "Tokens",
          width: 10,
          align: "right",
          sortValue: (m) => m.totalTokens,
          renderCell: (m) => t.fg("text", fmt(m.totalTokens)),
        },
        {
          id: "cacheHitRate",
          label: "Hit%",
          width: 7,
          align: "right",
          sortValue: (m) => m.cacheHitRate,
          renderCell: (m) => t.fg("accent", formatPercent(m.cacheHitRate)),
        },
      );
      if (showCost) columns.push(costCol(9));
      columns.push({
        id: "tokenShare",
        label: "Share",
        width: 13,
        align: "left",
        gapBefore: 2,
        sortValue: (m) => m.totalTokens,
        renderCell: (m) =>
          renderBar(m.tokenShare, 5, t) + t.fg("dim", padLeft(formatPercent(m.tokenShare), 6)),
      });
    } else {
      const nameW = Math.max(14, innerWidth - 28);
      columns.push(
        {
          id: "model",
          label: "Model",
          width: nameW,
          align: "left",
          sortValue: (m) => m.displayName,
          renderCell: (m) => t.fg("text", m.displayName),
        },
        {
          id: "calls",
          label: "Calls",
          width: 7,
          align: "right",
          sortValue: (m) => m.calls,
          renderCell: (m) => t.fg("muted", fmt(m.calls)),
        },
        {
          id: "totalTokens",
          label: "Tokens",
          width: 9,
          align: "right",
          sortValue: (m) => m.totalTokens,
          renderCell: (m) => t.fg("text", fmt(m.totalTokens)),
        },
      );
      if (showCost) columns.push(costCol(9));
    }

    const sort = this.columnSorts.models;
    const { line: headerRow, spans } = renderTableHeader(columns, sort, t, pad);
    this.registerHeaderHitboxes(spans, bodyStartY + 1, innerWidth);

    const activeCol = sort ? columns.find((c) => c.id === sort.columnId) : undefined;
    const sortDesc = activeCol
      ? `${activeCol.label} ${sort!.direction === "asc" ? "▲" : "▼"}`
      : `${this.modelSortBy} (o)`;
    const clickHint = this.mouseEnabled && innerWidth >= 68 ? " · click headers" : "";
    const groupDesc = this.groupByModelName ? "model" : "provider/model";
    const summaryHeader =
      `${pad}${t.fg("muted", `${stats.models.length} model(s)`)}  ` +
      t.fg("dim", `group: ${groupDesc} (m) · sort: ${sortDesc}${clickHint}`);

    const sortedModels = sortTableRows(stats.models, columns, sort);
    const rowLines: string[] = [];
    for (const m of sortedModels) {
      rowLines.push(renderTableRow(m, columns, pad));
      if (!wide && !medium) {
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

    const { visibleRows, scrollTag } = this.sliceVisibleRows(rowLines, bodyBudget, 4);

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
    bodyStartY: number,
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
    const errColor = (tool: ToolStatRow) => (tool.errors > 0 ? "warning" : "dim");
    const columns: TableColumn<ToolStatRow>[] = [];

    if (wide) {
      const sourceW = Math.min(24, Math.max(14, Math.floor(innerWidth * 0.24)));
      const fixedW = 7 + 8 + 7 + 14 + sourceW + 2;
      const nameW = Math.max(14, innerWidth - fixedW);
      columns.push(
        {
          id: "toolName",
          label: "Tool",
          width: nameW,
          align: "left",
          sortValue: (tool) => tool.toolName,
          renderCell: (tool) => t.fg("text", tool.toolName),
        },
        {
          id: "source",
          label: "Source",
          width: sourceW,
          align: "left",
          sortValue: (tool) => tool.source,
          renderCell: (tool) => {
            const srcColor =
              tool.source === "built-in" ? "muted" : tool.source === "—" ? "dim" : "accent";
            return t.fg(srcColor, tool.source);
          },
        },
        {
          id: "calls",
          label: "Calls",
          width: 7,
          align: "right",
          sortValue: (tool) => tool.calls,
          renderCell: (tool) => t.fg("text", fmt(tool.calls)),
        },
        {
          id: "errors",
          label: "Errors",
          width: 8,
          align: "right",
          sortValue: (tool) => tool.errors,
          renderCell: (tool) => t.fg(errColor(tool), fmt(tool.errors)),
        },
        {
          id: "errorRate",
          label: "Err%",
          width: 7,
          align: "right",
          sortValue: (tool) => tool.errorRate,
          renderCell: (tool) => t.fg(errColor(tool), formatPercent(tool.errorRate)),
        },
        {
          id: "share",
          label: "Share",
          width: 12,
          align: "left",
          gapBefore: 2,
          sortValue: (tool) => tool.share,
          renderCell: (tool) =>
            renderBar(tool.share, 6, t) + t.fg("dim", padLeft(formatPercent(tool.share), 6)),
        },
      );
    } else {
      const nameW = Math.max(12, innerWidth - 25);
      columns.push(
        {
          id: "toolName",
          label: "Tool",
          width: nameW,
          align: "left",
          sortValue: (tool) => tool.toolName,
          renderCell: (tool) => t.fg("text", tool.toolName),
        },
        {
          id: "calls",
          label: "Calls",
          width: 7,
          align: "right",
          sortValue: (tool) => tool.calls,
          renderCell: (tool) => t.fg("text", fmt(tool.calls)),
        },
        {
          id: "errors",
          label: "Err",
          width: 6,
          align: "right",
          sortValue: (tool) => tool.errors,
          renderCell: (tool) => t.fg(errColor(tool), fmt(tool.errors)),
        },
        {
          id: "errorRate",
          label: "Err%",
          width: 7,
          align: "right",
          sortValue: (tool) => tool.errorRate,
          renderCell: (tool) => t.fg(errColor(tool), formatPercent(tool.errorRate)),
        },
      );
    }

    const sort = this.columnSorts.tools;
    const { line: headerRow, spans } = renderTableHeader(columns, sort, t, pad);
    this.registerHeaderHitboxes(spans, bodyStartY + 1, innerWidth);

    const sortedTools = sortTableRows(stats.tools, columns, sort);
    const rowLines: string[] = [];
    for (const tool of sortedTools) {
      rowLines.push(renderTableRow(tool, columns, pad));
      if (!wide) {
        rowLines.push(
          `   ${t.fg("dim", `source: ${tool.source} · share ${formatPercent(tool.share)}`)}`,
        );
      }
    }

    const { visibleRows, scrollTag } = this.sliceVisibleRows(rowLines, bodyBudget, 3);
    return [summaryHeader + scrollTag, headerRow, ...visibleRows];
  }

  private renderSessionsBody(
    stats: AggregatedStats,
    innerWidth: number,
    bodyBudget: number,
    bodyStartY: number,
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
    const projLabel = (row: SessionSummaryRow) =>
      formatProjectLabel(row.cwd) + (row.isSubagent ? " [sub]" : "");
    const columns: TableColumn<SessionSummaryRow>[] = [];

    if (wide) {
      const whenW = 14;
      const durW = 9;
      const callsW = 7;
      const toolsW = 7;
      const tokW = 9;
      const costW = showCost ? 8 : 0;
      const projW = Math.max(14, innerWidth - (whenW + durW + callsW + toolsW + tokW + costW + 3));

      columns.push(
        {
          id: "endedAt",
          label: "Recent",
          width: whenW,
          align: "left",
          sortValue: (row) => row.endedAt,
          renderCell: (row) => t.fg("muted", formatShortDate(row.endedAt, stats.generatedAt)),
        },
        {
          id: "project",
          label: "Project",
          width: projW,
          align: "left",
          sortValue: projLabel,
          renderCell: (row) => t.fg(row.isSubagent ? "dim" : "text", projLabel(row)),
        },
        {
          id: "activeDurationMs",
          label: "Active",
          width: durW,
          align: "right",
          sortValue: (row) => row.activeDurationMs,
          renderCell: (row) => t.fg("text", formatDuration(row.activeDurationMs)),
        },
        {
          id: "modelCalls",
          label: "Calls",
          width: callsW,
          align: "right",
          sortValue: (row) => row.modelCalls,
          renderCell: (row) => t.fg("muted", fmt(row.modelCalls)),
        },
        {
          id: "toolCalls",
          label: "Tools",
          width: toolsW,
          align: "right",
          sortValue: (row) => row.toolCalls,
          renderCell: (row) => t.fg("muted", fmt(row.toolCalls)),
        },
        {
          id: "totalTokens",
          label: "Tokens",
          width: tokW,
          align: "right",
          sortValue: (row) => row.totalTokens,
          renderCell: (row) => t.fg("accent", fmt(row.totalTokens)),
        },
      );
      if (showCost) {
        columns.push({
          id: "cost",
          label: "Cost",
          width: costW,
          align: "right",
          sortValue: (row) => row.cost,
          renderCell: (row) => t.fg("success", formatCost(row.cost)),
        });
      }
    } else {
      const whenW = 13;
      const projW = Math.max(12, innerWidth - whenW - 12);
      columns.push(
        {
          id: "endedAt",
          label: "Recent",
          width: whenW,
          align: "left",
          sortValue: (row) => row.endedAt,
          renderCell: (row) => t.fg("muted", formatShortDate(row.endedAt, stats.generatedAt)),
        },
        {
          id: "project",
          label: "Project",
          width: projW,
          align: "left",
          sortValue: projLabel,
          renderCell: (row) => t.fg(row.isSubagent ? "dim" : "text", projLabel(row)),
        },
        {
          id: "totalTokens",
          label: "Tokens",
          width: 9,
          align: "right",
          sortValue: (row) => row.totalTokens,
          renderCell: (row) => t.fg("accent", fmt(row.totalTokens)),
        },
      );
    }

    const sort = this.columnSorts.sessions;
    const { line: headerRow, spans } = renderTableHeader(columns, sort, t, pad);
    this.registerHeaderHitboxes(spans, bodyStartY + 3, innerWidth);

    const sortedSessions = sortTableRows(s.recentSessions, columns, sort);
    const rowLines: string[] = [];
    for (const row of sortedSessions) {
      rowLines.push(renderTableRow(row, columns, pad));
      if (!wide) {
        rowLines.push(
          `   ${t.fg("dim", `${formatDuration(row.activeDurationMs)} · ${fmt(row.modelCalls)} calls · ${fmt(row.toolCalls)} tools` + (showCost ? ` · ${formatCost(row.cost)}` : ""))}`,
        );
      }
    }

    const { visibleRows, scrollTag } = this.sliceVisibleRows(rowLines, bodyBudget, 4, " ");
    return [summaryLine1 + scrollTag, summaryLine2, "", headerRow, ...visibleRows];
  }

  private renderFooter(innerWidth: number): string[] {
    const t = this.theme;
    const hint = this.statusMessage
      ? t.fg("accent", ` ${this.statusMessage}`)
      : innerWidth >= 104
        ? t.fg(
            "dim",
            " Tab/1-4 views · ←/→ range · ↑/↓ scroll · e exact · o sort · m group · u rescan · s settings · Esc close",
          )
        : innerWidth >= 86
          ? t.fg(
              "dim",
              " Tab/1-4 · ←/→ range · ↑/↓ · e exact · o sort · m group · u rescan · s settings · Esc",
            )
          : t.fg("dim", " Tab/1-4 · ←/→ range · ↑/↓ · e exact · u rescan · s settings · Esc");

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
    const bodyStartY = 1 + headerLines.length;

    this.columnHitboxes = [];

    let bodyLines: string[];
    if (this.activeTab === "overview") {
      bodyLines = this.renderOverviewBody(stats, innerWidth, bodyBudget);
    } else if (this.activeTab === "models") {
      bodyLines = this.renderModelsBody(stats, innerWidth, bodyBudget, bodyStartY);
    } else if (this.activeTab === "tools") {
      bodyLines = this.renderToolsBody(stats, innerWidth, bodyBudget, bodyStartY);
    } else {
      bodyLines = this.renderSessionsBody(stats, innerWidth, bodyBudget, bodyStartY);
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
