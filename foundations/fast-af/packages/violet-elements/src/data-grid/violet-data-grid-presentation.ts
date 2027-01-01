import type { ContentTemplate } from "@lushly-dev/fast-element";
import { safeCssValue } from "./violet-data-grid-css";
import {
  cellValueFor as resolveCellValue,
  editorOptionsForColumn as resolveEditorOptionsForColumn,
  serializeCellValue as serializeGridCellValue,
} from "./violet-data-grid-data";
import { resolveCellEditability } from "./violet-data-grid-editability";
import { decorateRowWithInteractionCache } from "./violet-data-grid-interaction";
import { firstCellLocation as resolveFirstCellLocation } from "./violet-data-grid-navigation";
import type {
  VioletDataGridCellLocation,
  VioletDataGridCellRange,
  VioletDataGridEditorOption,
  VioletDataGridRow,
  VioletInteractionSnapshot,
  VioletPresentedCell,
  VioletPresentedColumn,
  VioletPresentedRow,
} from "./violet-data-grid-types";
import { booleanCellValue as normalizeBooleanCellValue } from "./violet-data-grid-values";

export interface VioletPresentationIdLike {
  id: string;
}

export interface VioletPresentationLocationLike {
  rowId: string;
  columnId: string;
}

export interface VioletPresentationRangeLike<
  LocationLike extends VioletPresentationLocationLike = VioletPresentationLocationLike,
> {
  anchor: LocationLike;
  focus: LocationLike;
}

export interface VioletPresentationCellLike {
  rowId: string;
  columnId: string;
  cellPartText: string;
  active: boolean;
  selected: boolean;
  fillPreview: boolean;
  rangeEdge: string;
  editing: boolean;
  editValue: string;
  editingError: string;
  editingErrorId: string;
  resolvedCellPartText: string;
}

export interface VioletPresentationRowLike<
  CellLike extends VioletPresentationCellLike = VioletPresentationCellLike,
> {
  cells: CellLike[];
}

export interface VioletPresentationSourceColumnLike<RowData = unknown> {
  id: string;
  label: string;
  sortable?: boolean;
  width?: string;
  align?: "start" | "center" | "end";
  headerPart?: string;
  cellPart?: string;
  editable?: boolean;
  editor?: "text" | "number" | "checkbox" | "select" | "custom";
  cellTemplate?: ContentTemplate;
  editorTemplate?: ContentTemplate;
  parse?: (value: unknown, row: RowData) => unknown;
}

export interface VioletPresentationColumnLike<RowData = unknown> {
  id: string;
  sanitizedId?: string;
  label: string;
  sortable: boolean;
  width?: string;
  widthStyle: string;
  align: "start" | "center" | "end";
  headerId?: string;
  ariaColIndex?: string;
  headerPart?: string;
  headerPartText: string;
  cellPart?: string;
  cellPartText: string;
  source: VioletPresentationSourceColumnLike<RowData>;
}

export interface VioletPresentationSourceRowLike<RowData = unknown> {
  id: string;
  label?: string;
  data: RowData;
}

export function isValidCellLocation(
  rows: VioletPresentationIdLike[],
  columns: VioletPresentationIdLike[],
  location: VioletPresentationLocationLike | null,
): location is VioletPresentationLocationLike {
  if (!location) {
    return false;
  }

  return (
    rows.some((row) => row.id === location.rowId) &&
    columns.some((column) => column.id === location.columnId)
  );
}

export function syncActiveCell(options: {
  focusMode: "row" | "cell";
  rows: VioletPresentationIdLike[];
  columns: VioletPresentationIdLike[];
  activeCell: VioletPresentationLocationLike | null;
}): VioletPresentationLocationLike | null {
  const { focusMode, rows, columns, activeCell } = options;

  if (focusMode !== "cell") {
    return null;
  }

  if (!rows.length || !columns.length) {
    return null;
  }

  if (!activeCell) {
    return null;
  }

  const rowExists = rows.some((row) => row.id === activeCell.rowId);
  const columnExists = columns.some((column) => column.id === activeCell.columnId);

  if (!rowExists || !columnExists) {
    return resolveFirstCellLocation(rows, columns);
  }

  return activeCell;
}

export function syncCellSelection<
  LocationLike extends VioletPresentationLocationLike = VioletPresentationLocationLike,
>(options: {
  focusMode: "row" | "cell";
  activeCell: LocationLike | null;
  cellSelection: VioletPresentationRangeLike<LocationLike> | null;
  isValidLocation: (location: LocationLike | null) => boolean;
}): VioletPresentationRangeLike<LocationLike> | null {
  const { focusMode, activeCell, cellSelection, isValidLocation } = options;

  if (focusMode !== "cell") {
    return null;
  }

  if (!activeCell || !cellSelection) {
    return cellSelection;
  }

  if (!isValidLocation(cellSelection.anchor) || !isValidLocation(cellSelection.focus)) {
    return null;
  }

  return cellSelection;
}

export function syncFillPreview<
  LocationLike extends VioletPresentationLocationLike = VioletPresentationLocationLike,
>(options: {
  focusMode: "row" | "cell";
  fillPreview: VioletPresentationRangeLike<LocationLike> | null;
  isValidLocation: (location: LocationLike | null) => boolean;
}): VioletPresentationRangeLike<LocationLike> | null {
  const { focusMode, fillPreview, isValidLocation } = options;

  if (
    focusMode !== "cell" ||
    !fillPreview ||
    !isValidLocation(fillPreview.anchor) ||
    !isValidLocation(fillPreview.focus)
  ) {
    return null;
  }

  return fillPreview;
}

export function syncEditingState<
  LocationLike extends VioletPresentationLocationLike = VioletPresentationLocationLike,
>(options: {
  focusMode: "row" | "cell";
  editingCell: LocationLike | null;
  editingValue: string;
  isEditableLocation: (location: LocationLike | null) => boolean;
}): { editingCell: LocationLike | null; editingValue: string } {
  const { focusMode, editingCell, editingValue, isEditableLocation } = options;

  if (focusMode !== "cell") {
    return {
      editingCell: null,
      editingValue: "",
    };
  }

  if (!editingCell) {
    return {
      editingCell,
      editingValue,
    };
  }

  if (!isEditableLocation(editingCell)) {
    return {
      editingCell: null,
      editingValue: "",
    };
  }

  return {
    editingCell,
    editingValue,
  };
}

export function withInteractionState<
  RowLike extends VioletPresentationRowLike<CellLike>,
  CellLike extends VioletPresentationCellLike,
>(
  row: RowLike,
  options: {
    isActiveCell: (rowId: string, columnId: string) => boolean;
    isCellSelected: (rowId: string, columnId: string) => boolean;
    isFillPreviewCell: (rowId: string, columnId: string) => boolean;
    rangeEdgeForCell: (rowId: string, columnId: string) => string;
    isEditingCell: (rowId: string, columnId: string) => boolean;
    editingValue: string;
    editingError: string;
    resolveCellPartText: (rowId: string, columnId: string, basePartText: string) => string;
  },
): RowLike {
  return {
    ...row,
    cells: row.cells.map((cell) => {
      const editing = options.isEditingCell(cell.rowId, cell.columnId);

      return {
        ...cell,
        active: options.isActiveCell(cell.rowId, cell.columnId),
        selected: options.isCellSelected(cell.rowId, cell.columnId),
        fillPreview: options.isFillPreviewCell(cell.rowId, cell.columnId),
        rangeEdge: options.rangeEdgeForCell(cell.rowId, cell.columnId),
        editing,
        editValue: editing ? options.editingValue : "",
        editingError: editing ? options.editingError : "",
        resolvedCellPartText: options.resolveCellPartText(
          cell.rowId,
          cell.columnId,
          cell.cellPartText,
        ),
      };
    }),
  };
}

export function createPresentedColumn<RowData>(
  column: VioletPresentationSourceColumnLike<RowData>,
  options: {
    resolvedWidth: string | undefined;
    sanitizedId?: string;
    headerId?: string;
    ariaColIndex?: string;
    mergePartNames: (base: string, extra?: string) => string;
  },
): VioletPresentationColumnLike<RowData> {
  const resolvedWidth =
    safeCssValue("width", options.resolvedWidth) ??
    "var(--violet-data-grid-default-column-width, 12rem)";

  return {
    id: column.id,
    sanitizedId: options.sanitizedId,
    label: column.label,
    sortable: column.sortable ?? false,
    width: resolvedWidth,
    widthStyle: `width:${resolvedWidth};inline-size:${resolvedWidth};min-inline-size:${resolvedWidth};max-inline-size:${resolvedWidth};`,
    align: column.align ?? "start",
    headerId: options.headerId,
    ariaColIndex: options.ariaColIndex,
    headerPart: column.headerPart,
    headerPartText: options.mergePartNames("header-cell", column.headerPart),
    cellPart: column.cellPart,
    cellPartText: options.mergePartNames("cell", column.cellPart),
    source: column,
  };
}

export interface VioletCreatePresentedCellOptions<RowData, EditorOption> {
  cellValueFor: (
    row: VioletPresentationSourceRowLike<RowData>,
    column: VioletPresentationColumnLike<RowData>,
  ) => unknown;
  serializeCellValue: (
    column: VioletPresentationSourceColumnLike<RowData>,
    rowData: RowData,
    rawValue: unknown,
  ) => string;
  cellIdFor: (rowId: string, columnId: string) => string;
  cellIdPrefixForRow?: string;
  editingErrorIdFor: (rowId: string, columnId: string) => string;
  editorOptionsForColumn: (
    column: VioletPresentationSourceColumnLike<RowData>,
    rowData: RowData,
  ) => EditorOption[];
  cellRole?: string | null;
  ariaKeyShortcuts?: string | null;
  defaultTabIndex?: string | null;
  announceReadonly?: boolean;
}

export function createPresentedCell<RowData, EditorOption>(
  row: VioletPresentationSourceRowLike<RowData>,
  rowLabel: string,
  column: VioletPresentationColumnLike<RowData>,
  columnIndex: number,
  options: VioletCreatePresentedCellOptions<RowData, EditorOption>,
) {
  const rawValue = options.cellValueFor(row, column);
  const editor = column.source.editor ?? "text";
  const { editable } = resolveCellEditability(column.source, row.data);
  const cellId =
    options.cellIdPrefixForRow !== undefined && column.sanitizedId !== undefined
      ? `${options.cellIdPrefixForRow}-${column.sanitizedId}`
      : options.cellIdFor(row.id, column.id);

  return {
    rowId: row.id,
    rowLabel,
    columnId: column.id,
    columnLabel: column.label,
    rowData: row.data,
    align: column.align,
    rawValue,
    text: options.serializeCellValue(column.source, row.data, rawValue),
    widthStyle: column.widthStyle,
    cellId,
    headerId: column.headerId ?? "",
    ariaColIndex: column.ariaColIndex ?? String(columnIndex + 1),
    cellRole: options.cellRole ?? null,
    ariaKeyShortcuts: options.ariaKeyShortcuts ?? null,
    tabIndex: options.defaultTabIndex ?? null,
    ariaSelected: null as string | null,
    ariaDescribedBy: null as string | null,
    ariaReadonly: options.announceReadonly && !editable ? "true" : null,
    showFillHandle: false,
    hasRichBody: editor === "checkbox" || Boolean(column.source.cellTemplate),
    isPlainTextCell: editor !== "checkbox" && !column.source.cellTemplate,
    active: false,
    selected: false,
    rangeEdge: "",
    editable,
    editor,
    editing: false,
    editValue: "",
    editingError: "",
    editingErrorId:
      options.cellIdPrefixForRow !== undefined && column.sanitizedId !== undefined
        ? `${cellId}-edit-error`
        : options.editingErrorIdFor(row.id, column.id),
    fillPreview: false,
    cellPart: column.cellPart,
    cellPartText: column.cellPartText,
    resolvedCellPartText: column.cellPartText,
    cellTemplate: column.source.cellTemplate,
    editorTemplate: column.source.editorTemplate,
    editorOptions: options.editorOptionsForColumn(column.source, row.data),
    parse: column.source.parse,
  };
}

export interface SparseRowCellStore<Cell> {
  all: () => Cell[];
  at: (columnIndex: number) => Cell | undefined;
  range: (startIndex: number, endIndex: number) => Cell[];
}

export interface LazyPresentedRowContext<RowData, EditorOption, Cell> {
  readonly columns: VioletPresentationColumnLike<RowData>[];
  createCellOptions: (
    row: VioletPresentationSourceRowLike<RowData>,
  ) => VioletCreatePresentedCellOptions<RowData, EditorOption>;
  decorateRowCells: (
    row: LazyPresentedRow<RowData, EditorOption, Cell>,
    baseCells: Cell[],
  ) => Cell[];
}

const LAZY_PRESENTED_ROW_CELLS_DESCRIPTOR: PropertyDescriptor = {
  configurable: false,
  enumerable: true,
  get(this: LazyPresentedRow<unknown, unknown, unknown>) {
    return this.getDecoratedCells();
  },
};

/**
 * Class-based presented row with an enumerable own `cells` getter (backed by a
 * single shared property descriptor) and lazily allocated sparse cell storage.
 * Preserves `{ ...row }` / `Object.keys(row)` parity while avoiding per-row
 * closure trees and upfront column-sized arrays when assigning or sorting rows.
 */
export class LazyPresentedRow<RowData = unknown, EditorOption = unknown, Cell = unknown> {
  public readonly id: string;
  public readonly label: string;
  public readonly data: RowData;
  declare public readonly cells: Cell[];
  readonly #source: VioletPresentationSourceRowLike<RowData>;
  readonly #ctx: LazyPresentedRowContext<RowData, EditorOption, Cell>;
  #sparse: (Cell | undefined)[] | null = null;
  #materializedCount = 0;
  #cachedOptions: VioletCreatePresentedCellOptions<RowData, EditorOption> | null = null;
  #fullCache: Cell[] | null = null;

  public constructor(
    source: VioletPresentationSourceRowLike<RowData>,
    ctx: LazyPresentedRowContext<RowData, EditorOption, Cell>,
  ) {
    this.id = source.id;
    this.label = source.label?.trim() || source.id;
    this.data = source.data;
    this.#source = source;
    this.#ctx = ctx;
    Object.defineProperty(this, "cells", LAZY_PRESENTED_ROW_CELLS_DESCRIPTOR);
  }

  public baseCellAt(columnIndex: number): Cell | undefined {
    const columns = this.#ctx.columns;
    if (columnIndex < 0 || columnIndex >= columns.length) {
      return undefined;
    }
    let sparse = this.#sparse;
    if (!sparse) {
      sparse = new Array<Cell | undefined>(columns.length);
      this.#sparse = sparse;
    }
    let cell = sparse[columnIndex];
    if (!cell) {
      if (!this.#cachedOptions) {
        this.#cachedOptions = this.#ctx.createCellOptions(this.#source);
      }
      cell = createPresentedCell(
        this.#source,
        this.label,
        columns[columnIndex],
        columnIndex,
        this.#cachedOptions,
      ) as unknown as Cell;
      sparse[columnIndex] = cell;
      this.#materializedCount += 1;
    }
    return cell;
  }

  public baseCellsAll(): Cell[] {
    if (this.#fullCache) {
      return this.#fullCache;
    }
    const len = this.#ctx.columns.length;
    if (!this.#sparse) {
      this.#sparse = new Array<Cell | undefined>(len);
    }
    if (this.#materializedCount < len) {
      for (let i = 0; i < len; i += 1) {
        this.baseCellAt(i);
      }
    }
    this.#fullCache = this.#sparse as Cell[];
    return this.#fullCache;
  }

  /**
   * Returns a fresh array containing base cells for `[startIndex, endIndex)`.
   * Always returns a new array copy so in-place sliding-window splicing on
   * `renderedRow.cells` never mutates `#fullCache`.
   */
  public baseCellsRangeCopy(startIndex: number, endIndex: number): Cell[] {
    const len = Math.max(0, Math.min(endIndex, this.#ctx.columns.length) - Math.max(0, startIndex));
    const start = Math.max(0, startIndex);
    const slice: Cell[] = [];
    for (let i = 0; i < len; i += 1) {
      const cell = this.baseCellAt(start + i);
      if (cell !== undefined) {
        slice.push(cell);
      }
    }
    return slice;
  }

  public getDecoratedCells(): Cell[] {
    return this.#ctx.decorateRowCells(this, this.baseCellsAll());
  }
}

export function createSparseRowCellStore<RowData, EditorOption>(
  row: VioletPresentationSourceRowLike<RowData>,
  rowLabel: string,
  columns: VioletPresentationColumnLike<RowData>[],
  optionsFactory: () => VioletCreatePresentedCellOptions<RowData, EditorOption>,
): SparseRowCellStore<ReturnType<typeof createPresentedCell<RowData, EditorOption>>> {
  type Cell = ReturnType<typeof createPresentedCell<RowData, EditorOption>>;
  let sparse: (Cell | undefined)[] | null = null;
  let materializedCount = 0;
  let cachedOptions: VioletCreatePresentedCellOptions<RowData, EditorOption> | null = null;
  let fullCache: Cell[] | null = null;
  const getOptions = () => (cachedOptions ??= optionsFactory());

  const ensureAt = (index: number): Cell => {
    if (!sparse) {
      sparse = new Array<Cell | undefined>(columns.length);
    }
    let cell = sparse[index];
    if (!cell) {
      cell = createPresentedCell(row, rowLabel, columns[index], index, getOptions());
      sparse[index] = cell;
      materializedCount += 1;
    }
    return cell;
  };

  return {
    at: (index: number) => (index >= 0 && index < columns.length ? ensureAt(index) : undefined),
    all: () => {
      if (fullCache) return fullCache;
      if (!sparse) {
        sparse = new Array<Cell | undefined>(columns.length);
      }
      if (materializedCount < columns.length) {
        for (let i = 0; i < columns.length; i += 1) {
          ensureAt(i);
        }
      }
      fullCache = sparse as Cell[];
      return fullCache;
    },
    range: (startIndex: number, endIndex: number) => {
      const len = Math.max(0, Math.min(endIndex, columns.length) - Math.max(0, startIndex));
      const start = Math.max(0, startIndex);
      const slice = new Array<Cell>(len);
      for (let i = 0; i < len; i += 1) {
        slice[i] = ensureAt(start + i);
      }
      return slice;
    },
  };
}

export function buildIdIndexMap<Item extends VioletPresentationIdLike>(
  items: readonly Item[],
): Map<string, number> {
  const map = new Map<string, number>();
  for (let i = 0; i < items.length; i += 1) {
    map.set(items[i].id, i);
  }
  return map;
}

export function buildCachedPresentedRows<RowData, EditorOption, Cell, RowOutput>(
  sortedRows: readonly VioletPresentationSourceRowLike<RowData>[],
  columnRevision: number,
  cache: WeakMap<
    VioletPresentationSourceRowLike<RowData>,
    { columnRevision: number; row: LazyPresentedRow<RowData, EditorOption, Cell> }
  >,
  rowContext: LazyPresentedRowContext<RowData, EditorOption, Cell>,
): RowOutput[] {
  const count = sortedRows.length;
  const result = new Array<RowOutput>(count);
  for (let i = 0; i < count; i += 1) {
    const row = sortedRows[i];
    const cached = cache.get(row);
    if (cached && cached.columnRevision === columnRevision) {
      result[i] = cached.row as unknown as RowOutput;
    } else {
      const model = new LazyPresentedRow(row, rowContext);
      cache.set(row, { columnRevision, row: model });
      result[i] = model as unknown as RowOutput;
    }
  }
  return result;
}

export function createPresentedRow<RowData, EditorOption>(
  row: VioletPresentationSourceRowLike<RowData>,
  columns: VioletPresentationColumnLike<RowData>[],
  options: VioletCreatePresentedCellOptions<RowData, EditorOption>,
) {
  const rowLabel = row.label?.trim() || row.id;
  return {
    id: row.id,
    label: rowLabel,
    data: row.data,
    cells: columns.map((column, columnIndex) =>
      createPresentedCell(row, rowLabel, column, columnIndex, options),
    ),
  };
}

export function buildLazyRowContext<EditorOption, Cell>(options: {
  columns: VioletPresentationColumnLike<unknown>[];
  localName: string;
  instanceId: number;
  isCellMode: boolean;
  announceReadonly: boolean;
  ariaKeyShortcuts: string | null;
  sanitizeId: (value: string) => string;
  cellValueFor: (
    row: VioletPresentationSourceRowLike<unknown>,
    column: VioletPresentationColumnLike<unknown>,
  ) => unknown;
  serializeCellValue: (
    column: VioletPresentationColumnLike<unknown>["source"],
    rowData: unknown,
    rawValue: unknown,
  ) => string;
  cellIdFor: (rowId: string, columnId: string) => string;
  editingErrorIdFor: (rowId: string, columnId: string) => string;
  editorOptionsForColumn: (
    column: VioletPresentationColumnLike<unknown>["source"],
    rowData: unknown,
  ) => EditorOption[];
  decorateRowCells: (
    presentedRow: LazyPresentedRow<unknown, EditorOption, Cell>,
    baseCells: Cell[],
  ) => Cell[];
}): LazyPresentedRowContext<unknown, EditorOption, Cell> {
  return {
    columns: options.columns,
    createCellOptions: (row) => ({
      cellValueFor: options.cellValueFor,
      serializeCellValue: options.serializeCellValue,
      cellIdFor: options.cellIdFor,
      cellIdPrefixForRow: `${options.localName}-cell-${options.instanceId}-${options.sanitizeId(row.id)}`,
      editingErrorIdFor: options.editingErrorIdFor,
      editorOptionsForColumn: options.editorOptionsForColumn,
      cellRole: options.isCellMode ? "gridcell" : null,
      ariaKeyShortcuts: options.isCellMode ? options.ariaKeyShortcuts : null,
      defaultTabIndex: options.isCellMode ? "-1" : null,
      announceReadonly: options.isCellMode && options.announceReadonly,
    }),
    decorateRowCells: options.decorateRowCells,
  };
}

export function reconcilePresentationSelectionState(
  host: {
    readonly focusMode: "row" | "cell";
    readonly selectionMode: "none" | "single" | "multiple";
    readonly presentedRows: VioletPresentationIdLike[];
    readonly presentedColumns: VioletPresentationIdLike[];
    activeCell: VioletDataGridCellLocation | null;
    focusedSelectionRowId: string | null;
    cellSelection: VioletDataGridCellRange | null;
    fillPreview: VioletDataGridCellRange | null;
  },
  options: {
    rowIndexById: ReadonlyMap<string, number>;
    isValidLocation: (location: VioletPresentationLocationLike | null) => boolean;
    syncEditingCell: () => void;
  },
): void {
  host.activeCell = syncActiveCell({
    focusMode: host.focusMode,
    rows: host.presentedRows,
    columns: host.presentedColumns,
    activeCell: host.activeCell,
  }) as VioletDataGridCellLocation | null;
  if (
    host.focusedSelectionRowId &&
    (host.focusMode !== "cell" ||
      host.selectionMode === "none" ||
      !options.rowIndexById.has(host.focusedSelectionRowId))
  ) {
    host.focusedSelectionRowId = null;
  }
  host.cellSelection = syncCellSelection({
    focusMode: host.focusMode,
    activeCell: host.activeCell,
    cellSelection: host.cellSelection,
    isValidLocation: options.isValidLocation,
  }) as VioletDataGridCellRange | null;
  options.syncEditingCell();
  host.fillPreview = syncFillPreview({
    focusMode: host.focusMode,
    fillPreview: host.fillPreview,
    isValidLocation: options.isValidLocation,
  }) as VioletDataGridCellRange | null;
}

export function buildPresentedRowsForGrid(options: {
  sortedRows: readonly VioletDataGridRow[];
  presentedColumns: VioletPresentedColumn[];
  localName: string;
  instanceId: number;
  ariaKeyShortcuts: string;
  announceReadonly: boolean;
  columnRevision: number;
  rowModelCache: WeakMap<
    VioletDataGridRow,
    {
      columnRevision: number;
      row: LazyPresentedRow<unknown, VioletDataGridEditorOption, VioletPresentedCell>;
    }
  >;
  decoratedRowCache: WeakMap<
    VioletPresentedRow,
    { interactionRevision: number; row: VioletPresentedRow }
  >;
  sanitizeId: (value: string) => string;
  cellIdFor: (rowId: string, columnId: string) => string;
  editingErrorIdFor: (rowId: string, columnId: string) => string;
  editingHintIdFor: (rowId: string, columnId: string) => string;
  editingHintFor: (cell: VioletPresentedCell) => string;
  getFocusMode: () => "row" | "cell";
  getRowIndexById: () => ReadonlyMap<string, number>;
  getInteractionRevision: () => number;
  getInteractionSnapshot: () => VioletInteractionSnapshot;
  getEditingValue: () => string;
  getEditingError: () => string;
}): VioletPresentedRow[] {
  const rowContext = buildLazyRowContext<VioletDataGridEditorOption, VioletPresentedCell>({
    columns: options.presentedColumns,
    localName: options.localName,
    instanceId: options.instanceId,
    isCellMode: options.getFocusMode() === "cell",
    announceReadonly: options.announceReadonly,
    ariaKeyShortcuts: options.ariaKeyShortcuts,
    sanitizeId: options.sanitizeId,
    cellValueFor: (rowValue, column) => resolveCellValue(rowValue, column.source),
    serializeCellValue: (column, rowData, rawValue) =>
      serializeGridCellValue({
        column,
        rowData,
        rawValue,
        booleanCellValue: normalizeBooleanCellValue,
      }),
    cellIdFor: options.cellIdFor,
    editingErrorIdFor: options.editingErrorIdFor,
    editorOptionsForColumn: (column, rowData) =>
      resolveEditorOptionsForColumn<unknown, VioletDataGridEditorOption>(column, rowData),
    decorateRowCells: (presentedRow, baseCells) => {
      const focusMode = options.getFocusMode();
      if (focusMode !== "cell") return baseCells;
      const rowIndex = options.getRowIndexById().get(presentedRow.id);
      if (rowIndex === undefined) return baseCells;
      const decorated = decorateRowWithInteractionCache({
        row: presentedRow as unknown as VioletPresentedRow,
        rowIndex,
        snapshot: options.getInteractionSnapshot(),
        focusMode,
        interactionRevision: options.getInteractionRevision(),
        cache: options.decoratedRowCache,
        baseCellsFor: (row) =>
          row instanceof LazyPresentedRow
            ? (row.baseCellsAll() as VioletPresentedCell[])
            : row.cells,
        editingValue: options.getEditingValue(),
        editingError: options.getEditingError(),
        editingHintFor: options.editingHintFor,
        editingHintIdFor: options.editingHintIdFor,
      });
      return decorated === (presentedRow as unknown as VioletPresentedRow)
        ? baseCells
        : decorated.cells;
    },
  });
  return buildCachedPresentedRows(
    options.sortedRows,
    options.columnRevision,
    options.rowModelCache,
    rowContext,
  );
}
