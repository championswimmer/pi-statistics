/**
 * Declarative table column definitions, sorting, and header/row rendering
 * for `StatsDialog`.
 */
import { visibleWidth } from "@earendil-works/pi-tui";
import { padLeft, padRight, type DialogTheme } from "./format.ts";

export type SortDirection = "asc" | "desc";

export interface ColumnSortState {
  columnId: string;
  direction: SortDirection;
}

export interface TableColumn<Row> {
  id: string;
  label: string;
  width: number;
  align: "left" | "right";
  gapBefore?: number;
  sortValue: (row: Row) => number | string;
  renderCell: (row: Row) => string;
}

export interface TableHeaderSpan {
  columnId: string;
  label: string;
  startX: number;
  endX: number;
}

/** Advance the 3-state column sort cycle: none -> asc -> desc -> none. */
export function nextColumnSort(
  current: ColumnSortState | undefined,
  columnId: string,
): ColumnSortState | undefined {
  if (!current || current.columnId !== columnId) {
    return { columnId, direction: "asc" };
  }
  if (current.direction === "asc") {
    return { columnId, direction: "desc" };
  }
  return undefined;
}

/** Return rows sorted by `sort` without mutating the input array. */
export function sortTableRows<Row>(
  rows: readonly Row[],
  columns: readonly TableColumn<Row>[],
  sort: ColumnSortState | undefined,
): readonly Row[] {
  if (!sort) return rows;
  const col = columns.find((c) => c.id === sort.columnId);
  if (!col) return rows;

  const dir = sort.direction === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const va = col.sortValue(a);
    const vb = col.sortValue(b);
    if (typeof va === "number" && typeof vb === "number") {
      if (va === vb) return 0;
      return (va - vb) * dir;
    }
    const cmp = String(va).localeCompare(String(vb), undefined, {
      sensitivity: "base",
    });
    return cmp === 0 ? 0 : cmp * dir;
  });
}

/** Render a table header line with active sort indicator and column X spans. */
export function renderTableHeader<Row>(
  columns: readonly TableColumn<Row>[],
  sort: ColumnSortState | undefined,
  theme: DialogTheme,
  leftPad = " ",
): { line: string; spans: TableHeaderSpan[] } {
  let line = leftPad;
  let x = visibleWidth(leftPad);
  const spans: TableHeaderSpan[] = [];

  for (const col of columns) {
    if (col.gapBefore && col.gapBefore > 0) {
      line += " ".repeat(col.gapBefore);
      x += col.gapBefore;
    }
    const isActive = sort?.columnId === col.id;
    const arrow = isActive ? (sort.direction === "asc" ? "▲" : "▼") : "";
    const text = arrow ? `${col.label}${arrow}` : col.label;
    const styled = isActive
      ? theme.fg("accent", theme.bold(text))
      : theme.fg("muted", text);
    const cell =
      col.align === "right"
        ? padLeft(styled, col.width)
        : padRight(styled, col.width);

    line += cell;
    spans.push({
      columnId: col.id,
      label: col.label,
      startX: x,
      endX: x + col.width,
    });
    x += col.width;
  }

  return { line, spans };
}

/** Render a single table data row according to `columns`. */
export function renderTableRow<Row>(
  row: Row,
  columns: readonly TableColumn<Row>[],
  leftPad = " ",
): string {
  let line = leftPad;
  for (const col of columns) {
    if (col.gapBefore && col.gapBefore > 0) {
      line += " ".repeat(col.gapBefore);
    }
    const cellText = col.renderCell(row);
    line +=
      col.align === "right"
        ? padLeft(cellText, col.width)
        : padRight(cellText, col.width);
  }
  return line;
}
