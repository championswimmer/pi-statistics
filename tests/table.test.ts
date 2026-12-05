import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { DialogTheme } from "../src/format.ts";
import {
  nextColumnSort,
  renderTableHeader,
  renderTableRow,
  sortTableRows,
  type TableColumn,
} from "../src/table.ts";

const ansiTheme: DialogTheme = {
  fg: (color, text) => `\x1b[38;5;${color.length}m${text}\x1b[39m`,
  bold: (text) => `\x1b[1m${text}\x1b[22m`,
};

interface SampleRow {
  name: string;
  count: number;
  rate: number;
}

const columns: TableColumn<SampleRow>[] = [
  {
    id: "name",
    label: "Name",
    width: 10,
    align: "left",
    sortValue: (r) => r.name,
    renderCell: (r) => r.name,
  },
  {
    id: "count",
    label: "Count",
    width: 7,
    align: "right",
    sortValue: (r) => r.count,
    renderCell: (r) => String(r.count),
  },
  {
    id: "rate",
    label: "Rate%",
    width: 8,
    align: "right",
    gapBefore: 2,
    sortValue: (r) => r.rate,
    renderCell: (r) => `${(r.rate * 100).toFixed(0)}%`,
  },
];

test("nextColumnSort cycles none -> asc -> desc -> none and resets on new column", () => {
  const s1 = nextColumnSort(undefined, "rate");
  assert.deepEqual(s1, { columnId: "rate", direction: "asc" });

  const s2 = nextColumnSort(s1, "rate");
  assert.deepEqual(s2, { columnId: "rate", direction: "desc" });

  const s3 = nextColumnSort(s2, "rate");
  assert.equal(s3, undefined);

  const s4 = nextColumnSort(s1, "count");
  assert.deepEqual(s4, { columnId: "count", direction: "asc" });
});

test("sortTableRows sorts numeric and string columns stably without mutating input", () => {
  const rows: SampleRow[] = [
    { name: "charlie", count: 2, rate: 0.5 },
    { name: "Alpha", count: 10, rate: 0.5 },
    { name: "bravo", count: 5, rate: 0.1 },
  ];

  assert.equal(sortTableRows(rows, columns, undefined), rows);
  assert.equal(sortTableRows(rows, columns, { columnId: "missing", direction: "asc" }), rows);

  const byCountAsc = sortTableRows(rows, columns, { columnId: "count", direction: "asc" });
  assert.notEqual(byCountAsc, rows);
  assert.deepEqual(byCountAsc.map((r) => r.name), ["charlie", "bravo", "Alpha"]);
  assert.deepEqual(rows.map((r) => r.name), ["charlie", "Alpha", "bravo"]);

  const byCountDesc = sortTableRows(rows, columns, { columnId: "count", direction: "desc" });
  assert.deepEqual(byCountDesc.map((r) => r.name), ["Alpha", "bravo", "charlie"]);

  const byNameAsc = sortTableRows(rows, columns, { columnId: "name", direction: "asc" });
  assert.deepEqual(byNameAsc.map((r) => r.name), ["Alpha", "bravo", "charlie"]);

  // Equal rate (0.5) preserves original relative order ("charlie" before "Alpha")
  const byRateAsc = sortTableRows(rows, columns, { columnId: "rate", direction: "asc" });
  assert.deepEqual(byRateAsc.map((r) => r.name), ["bravo", "charlie", "Alpha"]);
});

test("renderTableHeader produces accurate column spans and sort indicators", () => {
  const { line, spans } = renderTableHeader(
    columns,
    { columnId: "rate", direction: "desc" },
    ansiTheme,
    " ",
  );

  assert.deepEqual(spans, [
    { columnId: "name", label: "Name", startX: 1, endX: 11 },
    { columnId: "count", label: "Count", startX: 11, endX: 18 },
    { columnId: "rate", label: "Rate%", startX: 20, endX: 28 },
  ]);
  assert.equal(visibleWidth(line), 28);
  assert.ok(line.includes("\x1b[38;5;6m\x1b[1mRate%▼\x1b[22m\x1b[39m"));
  assert.ok(line.includes("\x1b[38;5;5mName\x1b[39m"));
});

test("renderTableRow aligns cells and preserves gapBefore", () => {
  const line = renderTableRow({ name: "bash", count: 12, rate: 0.25 }, columns, " ");
  assert.equal(line, " bash           12       25%");
  assert.equal(visibleWidth(line), 28);
});
