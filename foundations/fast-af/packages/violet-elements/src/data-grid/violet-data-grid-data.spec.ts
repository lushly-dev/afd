import { describe, expect, it } from "vitest";

import {
  cellValueFor,
  editorOptionsForColumn,
  serializeCellValue,
  sortRows,
  sortRowsCached,
  stringifyCellValue,
  stringifyUnknown,
  type VioletDataGridDataColumnLike,
} from "./violet-data-grid-data";

describe("violet-data-grid-data helpers", () => {
  it("resolves cell values from render, value, or row properties", () => {
    const row = {
      id: "row-1",
      data: {
        commonName: "Black currant",
        dtm: 365,
      },
    };

    expect(
      cellValueFor(row, {
        id: "commonName",
      }),
    ).toBe("Black currant");

    expect(
      cellValueFor(row, {
        id: "dtm",
        value: (data) => data.dtm + 1,
      }),
    ).toBe(366);

    expect(
      cellValueFor(row, {
        id: "custom",
        render: () => "Rendered",
      }),
    ).toBe("Rendered");
  });

  it("resolves static and functional editor options", () => {
    expect(
      editorOptionsForColumn(
        {
          id: "status",
          editorOptions: [{ label: "Seedling", value: "seedling" }],
        },
        {},
      ),
    ).toEqual([{ label: "Seedling", value: "seedling" }]);

    expect(
      editorOptionsForColumn(
        {
          id: "status",
          editorOptions: (row) => [{ label: String((row as { id: string }).id), value: "custom" }],
        },
        { id: "row-1" },
      ),
    ).toEqual([{ label: "row-1", value: "custom" }]);
  });

  it("stringifies unknown and cell values predictably", () => {
    expect(stringifyUnknown({ a: 1 })).toBe('{"a":1}');
    expect(stringifyCellValue(["Black currant", 365])).toBe("Black currant, 365");
    expect(stringifyCellValue(new Date("2026-03-20T00:00:00.000Z"))).toBe(
      "2026-03-20T00:00:00.000Z",
    );
  });

  it("serializes checkbox cells and custom serializer columns", () => {
    expect(
      serializeCellValue({
        column: {
          id: "tracked",
          editor: "checkbox",
        },
        rowData: {},
        rawValue: "yes",
        booleanCellValue: (value) => value === "yes",
      }),
    ).toBe("true");

    expect(
      serializeCellValue({
        column: {
          id: "status",
          serialize: (value) => `status:${value}`,
        },
        rowData: {},
        rawValue: "Harvesting",
        booleanCellValue: Boolean,
      }),
    ).toBe("status:Harvesting");
  });

  it("sorts locally while preserving order for external mode", () => {
    const rows = [
      { id: "row-2", data: { commonName: "Romanesco" } },
      { id: "row-1", data: { commonName: "Black currant" } },
    ];
    const columns = [{ id: "commonName", sortable: true }];

    expect(
      sortRows({
        rows,
        columns,
        sort: { columnId: "commonName", direction: "ascending" },
        sortMode: "local",
      }).map((row) => row.id),
    ).toEqual(["row-1", "row-2"]);

    expect(
      sortRows({
        rows,
        columns,
        sort: { columnId: "commonName", direction: "ascending" },
        sortMode: "external",
      }).map((row) => row.id),
    ).toEqual(["row-2", "row-1"]);
  });

  it("extracts one cached sort key per row instead of recalculating inside comparisons", () => {
    const rows = Array.from({ length: 10_000 }, (_, index) => ({
      id: `row-${index}`,
      data: { commonName: `Plant ${10_000 - index}` },
    }));
    const columns = [{ id: "commonName", sortable: true }];
    let keyReads = 0;

    const result = sortRows({
      rows,
      columns,
      sort: { columnId: "commonName", direction: "ascending" },
      sortMode: "local",
      getSortKey: (row) => {
        keyReads += 1;
        return row.data.commonName;
      },
    });

    expect(keyReads).toBe(rows.length);
    expect(result[0]?.data.commonName).toBe("Plant 1");
    expect(result.at(-1)?.data.commonName).toBe("Plant 10000");
  });

  it("renders Invalid Date as an empty string instead of throwing", () => {
    const invalid = new Date("not a date");

    expect(stringifyCellValue(invalid)).toBe("");
    expect(stringifyUnknown(invalid)).toBe("");
    expect(stringifyCellValue([invalid, new Date(0)])).toBe(", 1970-01-01T00:00:00.000Z");
    expect(
      serializeCellValue({
        column: { id: "when" },
        rowData: {},
        rawValue: invalid,
        booleanCellValue: Boolean,
      }),
    ).toBe("");
  });

  it.each([
    { kind: "numeric", low: -2, high: -1 },
    { kind: "text", low: "Alpha", high: "Zulu" },
  ])("keeps missing $kind values last in either direction when requested", ({ low, high }) => {
    const missing = [null, "  ", undefined, Number.NaN, ""];
    const values = [null, high, ...missing.slice(1), low];
    const rows = values.map((key, i) => ({ id: String(i), data: { key } }));
    const columns = [{ id: "key", sortable: true, sortMissingLast: true }];
    const sortBy = (direction: "ascending" | "descending", sortMode: "local" | "external") =>
      sortRows({ rows, columns, sort: { columnId: "key", direction }, sortMode }).map(
        (row) => row.data.key,
      );

    expect(sortBy("ascending", "external")).toEqual(values);
    expect.soft(sortBy("ascending", "local")).toEqual([low, high, ...missing]);
    expect(sortBy("descending", "local")).toEqual([high, low, ...missing]);
  });

  it("refreshes the cached order when the same column changes its missing value setting", () => {
    const rows = ["Zulu", null, Number.NaN, "Alpha"].map((key, i) => ({
      id: String(i),
      data: { key },
    }));
    const column: VioletDataGridDataColumnLike = { id: "key", sortable: true };
    const options = {
      rows,
      columns: [{ source: column }],
      columnIndexById: new Map([["key", 0]]),
      sort: { columnId: "key", direction: "ascending" as const },
      sortMode: "local" as const,
      sortCache: new WeakMap(),
    };
    const initial = sortRowsCached({ ...options, cached: null });
    expect(initial.result.map((row) => row.data.key)).toEqual([null, "Alpha", Number.NaN, "Zulu"]);

    column.sortMissingLast = true;
    const updated = sortRowsCached({ ...options, cached: initial.nextCached });
    expect(updated.result.map((row) => row.data.key)).toEqual(["Alpha", "Zulu", null, Number.NaN]);
  });

  it("sorts decimal and negative numbers by value, keeping blanks first when ascending", () => {
    const values = [3.2, -1, null, 3.18, -2, 10, 0.5, "", -0.25];
    const rows = values.map((size, index) => ({ id: `r${index}`, data: { size } }));
    const sortBy = (direction: "ascending" | "descending") =>
      sortRows({
        rows,
        columns: [{ id: "size", sortable: true, editor: "number" }],
        sort: { columnId: "size", direction },
        sortMode: "local",
      }).map((row) => row.data.size);

    expect(sortBy("ascending")).toEqual([null, "", -2, -1, -0.25, 0.5, 3.18, 3.2, 10]);
    expect(sortBy("descending")).toEqual([10, 3.2, 3.18, 0.5, -0.25, -1, -2, null, ""]);
  });

  it("orders integers past 2^53 exactly, as the collator did", () => {
    const ids = [9007199254740993n, 9007199254740992n, "90071992547409930", "90071992547409921"];
    const rows = ids.map((id, index) => ({ id: `r${index}`, data: { id } }));
    const result = sortRows({
      rows,
      columns: [{ id: "id", sortable: true }],
      sort: { columnId: "id", direction: "ascending" },
      sortMode: "local",
    });

    expect(result.map((row) => String(row.data.id))).toEqual([
      "9007199254740992",
      "9007199254740993",
      "90071992547409921",
      "90071992547409930",
    ]);
  });

  it("orders integers past 2^53 exactly beside equal decimals and exponents", () => {
    const keys = [
      "9007199254740993",
      "9007199254740992.0",
      "9007199254740992",
      "1e+21",
      "999999999999999999999",
    ];
    const rows = keys.map((key, index) => ({ id: `r${index}`, data: { key } }));
    const result = sortRows({
      rows,
      columns: [{ id: "key", sortable: true }],
      sort: { columnId: "key", direction: "ascending" },
      sortMode: "local",
    });

    expect(result.map((row) => row.data.key)).toEqual([
      "9007199254740992.0",
      "9007199254740992",
      "9007199254740993",
      "999999999999999999999",
      "1e+21",
    ]);
  });

  it("orders Infinity by value and NaN and whitespace as blanks, never as zero", () => {
    const values = [
      3.2,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      0,
      "   ",
      -1,
      Number.NEGATIVE_INFINITY,
      "1e999",
    ];
    const rows = values.map((size, index) => ({ id: `r${index}`, data: { size } }));
    const result = sortRows({
      rows,
      columns: [{ id: "size", sortable: true }],
      sort: { columnId: "size", direction: "ascending" },
      sortMode: "local",
    });

    expect(result.map((row) => String(row.data.size))).toEqual([
      "NaN",
      "   ",
      "-Infinity",
      "-1",
      "0",
      "3.2",
      "Infinity",
      "1e999",
    ]);
  });

  it("keeps codes with a capital E as text", () => {
    const rows = ["3E10", "12E4"].map((code, index) => ({ id: `r${index}`, data: { code } }));
    const result = sortRows({
      rows,
      columns: [{ id: "code", sortable: true }],
      sort: { columnId: "code", direction: "ascending" },
      sortMode: "local",
    });

    expect(result.map((row) => row.data.code)).toEqual(["3E10", "12E4"]);
  });

  // Pins the collator's existing order for mixed columns; it passed before #4072's change too
  it("keeps natural text order when a column mixes numbers and text", () => {
    const rows = ["item 10", "3.5", "item 2", "-1"].map((label, index) => ({
      id: `r${index}`,
      data: { label },
    }));
    const result = sortRows({
      rows,
      columns: [{ id: "label", sortable: true }],
      sort: { columnId: "label", direction: "ascending" },
      sortMode: "local",
    });

    expect(result.map((row) => row.data.label)).toEqual(["-1", "3.5", "item 2", "item 10"]);
  });

  it("sorts rows containing Invalid Dates without throwing", () => {
    const rows = [
      { id: "valid", data: { when: new Date(0) } },
      { id: "invalid", data: { when: new Date("nope") } },
    ];

    const result = sortRows({
      rows,
      columns: [{ id: "when", sortable: true }],
      sort: { columnId: "when", direction: "ascending" },
      sortMode: "local",
    });

    expect(result.map((row) => row.id)).toEqual(["invalid", "valid"]);
  });
});
