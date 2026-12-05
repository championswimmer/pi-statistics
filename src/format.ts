/**
 * Formatting helpers, activity heatmap, and rounded box framing for the
 * floating `pi-statistics` TUI dialog.
 */
import * as os from "node:os";
import * as path from "node:path";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { toLocalDateKey } from "./aggregator.ts";
import type { DailyActivityPoint, NumberFormat } from "./types.ts";

export type DialogThemeColor =
  | "accent"
  | "border"
  | "muted"
  | "dim"
  | "text"
  | "success"
  | "warning"
  | "error";

export interface DialogTheme {
  fg(color: DialogThemeColor, text: string): string;
  bold(text: string): string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MONTH_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/** Format a count or token total in `compact` (1.4M) or `exact` (1,420,105) mode. */
export function formatNumber(value: number, mode: NumberFormat): string {
  const n = Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
  if (mode === "exact") {
    return n.toLocaleString("en-US");
  }
  if (n < 1_000) return String(n);
  if (n < 1_000_000) {
    const v = n / 1_000;
    return `${v >= 100 ? v.toFixed(0) : v.toFixed(1).replace(/\.0$/, "")}K`;
  }
  if (n < 1_000_000_000) {
    const v = n / 1_000_000;
    return `${v >= 100 ? v.toFixed(0) : v.toFixed(1).replace(/\.0$/, "")}M`;
  }
  const v = n / 1_000_000_000;
  return `${v >= 100 ? v.toFixed(1) : v.toFixed(2).replace(/\.00$/, "")}B`;
}

/** Format recorded dollar cost. */
export function formatCost(cost: number): string {
  if (!Number.isFinite(cost) || cost <= 0) return "$0.00";
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  if (cost < 1000) return `$${cost.toFixed(2)}`;
  return `$${cost.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** Format a 0..1 ratio as a percentage string. */
export function formatPercent(ratio: number): string {
  if (!Number.isFinite(ratio) || ratio <= 0) return "0.0%";
  const pct = Math.min(100, ratio * 100);
  if (pct >= 99.95) return "100%";
  return `${pct.toFixed(1)}%`;
}

/** Format duration in milliseconds as a concise human string. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (totalMin < 60) {
    return sec > 0 && totalMin < 10 ? `${totalMin}m ${sec}s` : `${totalMin}m`;
  }
  const totalHours = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  if (totalHours < 24) {
    return min > 0 ? `${totalHours}h ${min}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}

/** Format a timestamp concisely relative to `now` or as `Mon DD HH:MM`. */
export function formatShortDate(ts: number, now = Date.now()): string {
  if (!Number.isFinite(ts) || ts <= 0) return "—";
  const diff = now - ts;
  if (diff >= 0 && diff < 60_000) return "just now";
  if (diff >= 0 && diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff >= 0 && diff < DAY_MS) return `${Math.floor(diff / 3_600_000)}h ago`;

  const d = new Date(ts);
  const mon = MONTH_NAMES[d.getMonth()] ?? "";
  const day = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${mon} ${day} ${hh}:${mm}`;
}

/** Shorten a working directory path for compact table display. */
export function formatProjectLabel(cwd?: string): string {
  if (!cwd) return "(no cwd)";
  const home = os.homedir();
  const display = cwd.startsWith(home) ? `~${cwd.slice(home.length) || "/"}` : cwd;
  const base = path.basename(cwd);
  if (display.length <= 26) return display;
  return base || display;
}

/** Pad a potentially ANSI-styled string on the right to exact visible `width`. */
export function padRight(text: string, width: number): string {
  const clipped = truncateToWidth(text, width, "…", false);
  const w = visibleWidth(clipped);
  return w < width ? `${clipped}${" ".repeat(width - w)}` : clipped;
}

/** Pad a potentially ANSI-styled string on the left to exact visible `width`. */
export function padLeft(text: string, width: number): string {
  const clipped = truncateToWidth(text, width, "…", false);
  const w = visibleWidth(clipped);
  return w < width ? `${" ".repeat(width - w)}${clipped}` : clipped;
}

/** Render a fixed-width horizontal share bar. */
export function renderBar(
  ratio: number,
  width: number,
  theme: DialogTheme,
  color: DialogThemeColor = "accent",
): string {
  const safeW = Math.max(1, width);
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  const filled = clamped > 0 ? Math.max(1, Math.round(clamped * safeW)) : 0;
  const empty = Math.max(0, safeW - filled);
  return (
    (filled > 0 ? theme.fg(color, "█".repeat(filled)) : "") +
    (empty > 0 ? theme.fg("dim", "░".repeat(empty)) : "")
  );
}

/**
 * Render a compact 7-row (Mon/Wed/Fri labelled) activity heatmap fitting `maxWidth`.
 */
export function renderActivityHeatmap(
  dailyActivity: readonly DailyActivityPoint[],
  maxWidth: number,
  theme: DialogTheme,
  now = Date.now(),
): string[] {
  const labelWidth = 4; // "Mon "
  const availableCols = Math.max(8, Math.min(52, maxWidth - labelWidth));

  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  // 0 = Sunday .. 6 = Saturday -> convert to Monday-based 0..6
  const todayDow = (today.getDay() + 6) % 7;
  const currentWeekStart = new Date(today.getTime() - todayDow * DAY_MS);
  const firstWeekStart = new Date(
    currentWeekStart.getTime() - (availableCols - 1) * 7 * DAY_MS,
  );

  const byDate = new Map<string, number>();
  let maxTokens = 0;
  for (const pt of dailyActivity) {
    byDate.set(pt.date, pt.tokens);
    if (pt.tokens > maxTokens) maxTokens = pt.tokens;
  }

  // Month header row
  let monthHeader = " ".repeat(labelWidth);
  let lastMonth = -1;
  let col = 0;
  while (col < availableCols) {
    const weekStart = new Date(firstWeekStart.getTime() + col * 7 * DAY_MS);
    const m = weekStart.getMonth();
    if (m !== lastMonth && col + 3 <= availableCols) {
      const label = MONTH_NAMES[m] ?? "   ";
      monthHeader += label;
      lastMonth = m;
      col += 3;
    } else {
      monthHeader += " ";
      lastMonth = m;
      col++;
    }
  }

  const dayLabels = ["Mon", "   ", "Wed", "   ", "Fri", "   ", "   "];
  const lines: string[] = [theme.fg("muted", monthHeader)];

  for (let row = 0; row < 7; row++) {
    let rowCells = "";
    for (let w = 0; w < availableCols; w++) {
      const cellTime = firstWeekStart.getTime() + (w * 7 + row) * DAY_MS;
      if (cellTime > today.getTime()) {
        rowCells += " ";
        continue;
      }
      const key = toLocalDateKey(cellTime);
      const val = byDate.get(key) ?? 0;
      if (val <= 0 || maxTokens <= 0) {
        rowCells += theme.fg("dim", "·");
      } else {
        const ratio = val / maxTokens;
        if (ratio < 0.25) rowCells += theme.fg("muted", "░");
        else if (ratio < 0.5) rowCells += theme.fg("accent", "▒");
        else if (ratio < 0.75) rowCells += theme.fg("accent", "▓");
        else rowCells += theme.fg("success", "█");
      }
    }
    lines.push(`${theme.fg("dim", dayLabels[row])} ${rowCells}`);
  }

  lines.push(
    theme.fg("dim", "    Less ") +
      theme.fg("dim", "·") +
      theme.fg("muted", "░") +
      theme.fg("accent", "▒▓") +
      theme.fg("success", "█") +
      theme.fg("dim", " More"),
  );
  return lines;
}

/**
 * Wrap inner lines inside a rounded box border (`╭─ ... ─╮`) where every
 * returned line has exact `visibleWidth(line) === width`.
 */
export function frameDialog(
  title: string,
  badge: string,
  innerLines: readonly string[],
  width: number,
  theme: DialogTheme,
): string[] {
  const safeWidth = Math.max(20, width);
  const innerWidth = safeWidth - 2;
  const border = (s: string) => theme.fg("border", s);

  const titleText = ` ${title} `;
  const badgeText = badge ? ` [${badge}] ` : "";
  const titleStyled = theme.fg("accent", theme.bold(titleText));
  const badgeStyled = badgeText ? theme.fg("muted", badgeText) : "";

  const titleW = visibleWidth(titleText);
  const badgeW = visibleWidth(badgeText);
  const dashBudget = Math.max(0, innerWidth - titleW - badgeW - 2);
  const topLine =
    border("╭─") +
    truncateToWidth(titleStyled, Math.max(1, innerWidth - badgeW - 2), "…", false) +
    border("─".repeat(dashBudget)) +
    badgeStyled +
    border("─╮");

  const out: string[] = [truncateToWidth(topLine, safeWidth, "", true)];
  for (const line of innerLines) {
    const fitted = truncateToWidth(line, innerWidth, "…", true);
    out.push(border("│") + fitted + border("│"));
  }
  out.push(border(`╰${"─".repeat(innerWidth)}╯`));
  return out;
}
