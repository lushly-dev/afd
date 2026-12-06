export interface VioletDataGridDataColumnLike<RowData = unknown> {
  id: string;
  sortable?: boolean;
  editor?: string;
  render?: (rowData: RowData) => unknown;
  value?: (rowData: RowData) => unknown;
  serialize?: (rawValue: unknown, rowData: RowData) => string;
  editorOptions?: unknown[] | ((rowData: RowData) => unknown[]);
}

export interface VioletDataGridDataRowLike<RowData = unknown> {
  id: string;
  data: RowData;
}

export interface VioletDataGridSortLike {
  columnId: string;
  direction: "ascending" | "descending";
}

export function cellValueFor<RowData>(
  row: VioletDataGridDataRowLike<RowData>,
  column: VioletDataGridDataColumnLike<RowData>,
): unknown {
  return (
    column.render?.(row.data) ??
    column.value?.(row.data) ??
    (column.id in Object(row.data) ? (row.data as Record<string, unknown>)[column.id] : undefined)
  );
}

export function editorOptionsForColumn<RowData, Option>(
  column: VioletDataGridDataColumnLike<RowData>,
  rowData: RowData,
): Option[] {
  if (!column.editorOptions) {
    return [];
  }

  return typeof column.editorOptions === "function"
    ? (column.editorOptions(rowData) as Option[])
    : (column.editorOptions as Option[]);
}

function dateToIsoString(value: Date): string {
  // toISOString() throws a RangeError for Invalid Date; render those as empty.
  return Number.isNaN(value.getTime()) ? "" : value.toISOString();
}

export function stringifyUnknown(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }

  if (typeof value === "string") {
    return value;
  }

  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }

  if (value instanceof Date) {
    return dateToIsoString(value);
  }

  if (typeof Node !== "undefined" && value instanceof Node) {
    return value.textContent ?? "";
  }

  if (Array.isArray(value)) {
    return value.map((item) => stringifyUnknown(item)).join(", ");
  }

  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function stringifyCellValue(rawValue: unknown): string {
  if (rawValue === null || rawValue === undefined) {
    return "";
  }

  if (
    typeof rawValue === "string" ||
    typeof rawValue === "number" ||
    typeof rawValue === "boolean" ||
    typeof rawValue === "bigint"
  ) {
    return String(rawValue);
  }

  if (rawValue instanceof Date) {
    return dateToIsoString(rawValue);
  }

  if (Array.isArray(rawValue)) {
    return rawValue.map((value) => stringifyUnknown(value)).join(", ");
  }

  return stringifyUnknown(rawValue);
}

export function serializeCellValue<RowData>(options: {
  column: VioletDataGridDataColumnLike<RowData>;
  rowData: RowData;
  rawValue: unknown;
  booleanCellValue: (value: unknown) => boolean;
}): string {
  if (options.column.serialize) {
    return options.column.serialize(options.rawValue, options.rowData);
  }

  if (options.column.editor === "checkbox") {
    return options.booleanCellValue(options.rawValue) ? "true" : "false";
  }

  return stringifyCellValue(options.rawValue);
}

export function sortRows<RowData>(options: {
  rows: VioletDataGridDataRowLike<RowData>[] | undefined;
  columns: VioletDataGridDataColumnLike<RowData>[];
  sort: VioletDataGridSortLike | null;
  sortMode: "local" | "external";
  getSortKey?: (
    row: VioletDataGridDataRowLike<RowData>,
    column: VioletDataGridDataColumnLike<RowData>,
  ) => string;
}): VioletDataGridDataRowLike<RowData>[] {
  const sourceRows = options.rows ?? [];

  if (!options.sort || options.sortMode === "external") {
    return [...sourceRows];
  }

  const sortableColumn = options.columns.find((column) => column.id === options.sort?.columnId);
  if (!sortableColumn?.sortable) {
    return [...sourceRows];
  }

  const direction = options.sort.direction === "ascending" ? 1 : -1;
  const getSortKey =
    options.getSortKey ?? ((row, column) => stringifyCellValue(cellValueFor(row, column)));
  const keyedRows = sourceRows.map((row) => {
    const key = getSortKey(row, sortableColumn);
    return { row, key, number: parseSortNumber(key) };
  });

  // Numeric collation reads each digit run as an integer, so "3.18" would follow "3.2" and
  // "-1" would precede "-2". When every key in the column is a number or blank, compare by
  // value; blanks (and NaN) stay where the collator puts them, before every value when
  // ascending. The choice is made for the whole column so the comparison stays a total order.
  if (keyedRows.every((entry) => entry.number !== null)) {
    keyedRows.sort(
      (left, right) =>
        compareSortNumbers(left.number as SortNumber, right.number as SortNumber) * direction,
    );
  } else {
    const collator = new Intl.Collator(undefined, {
      numeric: true,
      sensitivity: "base",
    });
    keyedRows.sort((left, right) => collator.compare(left.key, right.key) * direction);
  }
  return keyedRows.map((entry) => entry.row);
}

/** A sort key read as a number: blank, or a value with its exact integer when a double can't hold it */
type SortNumber = "blank" | { value: number; exact?: bigint };

// A lowercase exponent only, as String(number) writes it, so codes such as "12E4" stay text
const SORT_NUMBER_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/;
const SORT_INTEGER_PATTERN = /^[+-]?\d+$/;
const SORT_INFINITY_PATTERN = /^[+-]?Infinity$/;

function parseSortNumber(key: string): SortNumber | null {
  const trimmed = key.trim();
  if (trimmed === "" || trimmed === "NaN") {
    return "blank";
  }
  if (!SORT_NUMBER_PATTERN.test(trimmed) && !SORT_INFINITY_PATTERN.test(trimmed)) {
    return null;
  }
  const value = Number(trimmed);
  // Integers past 2^53 (bigint cells, 64-bit ids) share a double; keep them exact for ties.
  // Every key whose double is past 2^53 gets one, so equal doubles always compare exactly.
  if (!Number.isInteger(value) || Number.isSafeInteger(value)) {
    return { value };
  }
  return { value, exact: SORT_INTEGER_PATTERN.test(trimmed) ? BigInt(trimmed) : BigInt(value) };
}

function compareSortNumbers(left: SortNumber, right: SortNumber): number {
  if (left === "blank" || right === "blank") {
    return (left === "blank" ? 0 : 1) - (right === "blank" ? 0 : 1);
  }
  if (left.value !== right.value) {
    return left.value < right.value ? -1 : 1;
  }
  if (left.exact !== undefined && right.exact !== undefined && left.exact !== right.exact) {
    return left.exact < right.exact ? -1 : 1;
  }
  return 0;
}
