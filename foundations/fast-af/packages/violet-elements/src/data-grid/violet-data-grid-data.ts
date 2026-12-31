export interface VioletDataGridDataColumnLike<RowData = unknown> {
  id: string;
  sortable?: boolean;
  sortMissingLast?: boolean;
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

const EMPTY_EDITOR_OPTIONS: readonly unknown[] = Object.freeze([]);

export function editorOptionsForColumn<RowData, Option>(
  column: VioletDataGridDataColumnLike<RowData>,
  rowData: RowData,
): Option[] {
  if (!column.editorOptions) {
    return EMPTY_EDITOR_OPTIONS as Option[];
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

const DEFAULT_SORT_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

export interface CachedSortEntry {
  key: string;
  number: SortNumber | null;
}

export type SortEntryCache = WeakMap<object, WeakMap<object, CachedSortEntry>>;

function getCachedSortEntry<RowData>(
  row: VioletDataGridDataRowLike<RowData>,
  column: VioletDataGridDataColumnLike<RowData>,
  cache?: SortEntryCache,
  getSortKey?: (
    row: VioletDataGridDataRowLike<RowData>,
    column: VioletDataGridDataColumnLike<RowData>,
  ) => string,
): CachedSortEntry {
  if (cache && !getSortKey) {
    let byRow = cache.get(column);
    let cached = byRow?.get(row);
    if (cached) {
      return cached;
    }
    const key = stringifyCellValue(cellValueFor(row, column));
    cached = { key, number: parseSortNumber(key) };
    if (!byRow) {
      byRow = new WeakMap();
      cache.set(column, byRow);
    }
    byRow.set(row, cached);
    return cached;
  }
  const key = getSortKey ? getSortKey(row, column) : stringifyCellValue(cellValueFor(row, column));
  return { key, number: parseSortNumber(key) };
}

export function sortRows<RowData>(options: {
  rows: VioletDataGridDataRowLike<RowData>[] | undefined;
  columns: VioletDataGridDataColumnLike<RowData>[];
  sort: VioletDataGridSortLike | null;
  sortMode: "local" | "external";
  sortCache?: SortEntryCache;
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
  const count = sourceRows.length;
  const keyedRows = new Array<{
    row: VioletDataGridDataRowLike<RowData>;
    key: string;
    number: SortNumber | null;
  }>(count);
  let allNumeric = true;
  for (let i = 0; i < count; i += 1) {
    const row = sourceRows[i];
    const entry = getCachedSortEntry(row, sortableColumn, options.sortCache, options.getSortKey);
    if (entry.number === null) {
      allNumeric = false;
    }
    keyedRows[i] = { row, key: entry.key, number: entry.number };
  }

  // Numeric collation reads each digit run as an integer, so "3.18" would follow "3.2" and
  // "-1" would precede "-2". When every key in the column is a number or blank, compare by
  // value. Choose once for the whole column so the comparison stays a total order.
  const missingLast = sortableColumn.sortMissingLast;
  keyedRows.sort((left, right) => {
    if (missingLast && (left.number === "blank" || right.number === "blank")) {
      return Number(left.number === "blank") - Number(right.number === "blank");
    }
    const order = allNumeric
      ? compareSortNumbers(left.number as SortNumber, right.number as SortNumber)
      : DEFAULT_SORT_COLLATOR.compare(left.key, right.key);
    return order * direction;
  });
  const result = new Array<VioletDataGridDataRowLike<RowData>>(count);
  for (let i = 0; i < count; i += 1) {
    result[i] = keyedRows[i].row;
  }
  return result;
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

export interface CachedSortedRowsEntry<RowData = unknown> {
  rows: VioletDataGridDataRowLike<RowData>[];
  sortColumnId: string | null;
  sortDirection: "ascending" | "descending" | null;
  sortMode: "local" | "external";
  sortMissingLast: boolean | undefined;
  sortColumnSource: VioletDataGridDataColumnLike<RowData> | undefined;
  result: VioletDataGridDataRowLike<RowData>[];
}

export function sortRowsCached<RowData>(options: {
  rows: VioletDataGridDataRowLike<RowData>[] | undefined;
  columns: { source: VioletDataGridDataColumnLike<RowData> }[];
  columnIndexById: ReadonlyMap<string, number>;
  sort: VioletDataGridSortLike | null;
  sortMode: "local" | "external";
  sortCache: SortEntryCache;
  cached: CachedSortedRowsEntry<RowData> | null;
}): { result: VioletDataGridDataRowLike<RowData>[]; nextCached: CachedSortedRowsEntry<RowData> } {
  const sourceRows = options.rows ?? [];
  const sortColumnId = options.sort?.columnId ?? null;
  const sortDirection = options.sort?.direction ?? null;
  const sortColumnSource = sortColumnId
    ? options.columns[options.columnIndexById.get(sortColumnId) ?? -1]?.source
    : undefined;
  const cached = options.cached;
  if (
    cached &&
    cached.rows === sourceRows &&
    cached.sortColumnId === sortColumnId &&
    cached.sortDirection === sortDirection &&
    cached.sortMode === options.sortMode &&
    cached.sortMissingLast === sortColumnSource?.sortMissingLast &&
    cached.sortColumnSource === sortColumnSource
  ) {
    return { result: cached.result, nextCached: cached };
  }

  const result = sortRows({
    rows: sourceRows,
    columns: options.columns.map((column) => column.source),
    sort: options.sort,
    sortMode: options.sortMode,
    sortCache: options.sortCache,
  });

  return {
    result,
    nextCached: {
      rows: sourceRows,
      sortColumnId,
      sortDirection,
      sortMode: options.sortMode,
      sortMissingLast: sortColumnSource?.sortMissingLast,
      sortColumnSource,
      result,
    },
  };
}

/** A column's trimmed `editorHint` or `describe` text for a row; never part of the serialized value. */
export function resolveColumnAccessoryText(
  presentedColumns: readonly {
    source: {
      editorHint?: (row: unknown) => string | undefined;
      describe?: (row: unknown) => string | undefined;
    };
  }[],
  columnIndexById: ReadonlyMap<string, number>,
  columnId: string,
  rowData: unknown,
  key: "editorHint" | "describe",
): string {
  const column = presentedColumns[columnIndexById.get(columnId) ?? -1]?.source;
  if (!column || rowData === undefined) {
    return "";
  }
  const text = column[key]?.(rowData);
  return typeof text === "string" ? text.trim() : "";
}
