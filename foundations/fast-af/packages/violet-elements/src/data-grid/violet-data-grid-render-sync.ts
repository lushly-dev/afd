import { Updates } from "@lushly-dev/fast-element";
import type { VirtualItem, Virtualizer } from "@tanstack/virtual-core";

import { isRtl } from "../foundations/violet-direction";
import type { VioletDataGrid } from "./violet-data-grid";
import {
  computeRenderedColumnWindow,
  type FixedColumnWidthMetrics,
} from "./violet-data-grid-column-virtualization";
import {
  type CachedSortedRowsEntry,
  resolveColumnAccessoryText,
  type SortEntryCache,
  sortRowsCached,
} from "./violet-data-grid-data";
import type { VioletRovingCellTarget } from "./violet-data-grid-focus";
import { isGridCellElementNode } from "./violet-data-grid-focus-recovery";
import { computeGridInteractionSnapshot } from "./violet-data-grid-interaction";
import {
  buildIdIndexMap,
  createPresentedColumn as buildPresentedColumn,
  buildPresentedRowsForGrid,
  LazyPresentedRow,
  reconcilePresentationSelectionState,
} from "./violet-data-grid-presentation";
import { columnResizeKeyShortcut } from "./violet-data-grid-resize";
import {
  boundsForRangeFromMaps,
  cellIndicesFromMaps,
  locationWithinBoundsFromMaps,
  locationForIndices as selectionLocationForIndices,
} from "./violet-data-grid-selection";
import type {
  VioletDataGridBounds,
  VioletDataGridCellLocation,
  VioletDataGridCellRange,
  VioletDataGridColumn,
  VioletDataGridEditorOption,
  VioletDataGridRow,
  VioletFocusedSelectionControl,
  VioletInteractionSnapshot,
  VioletPresentedCell,
  VioletPresentedColumn,
  VioletPresentedRow,
  VioletRenderedRow,
} from "./violet-data-grid-types";
import {
  applyLiveColumnMetricWidthChange,
  applyRenderedWindowToHost,
  buildRenderedRowsWindow,
  createGridVirtualizers,
  evaluateWindowEviction,
  findFocusedGridCellInShadow,
  measureRenderedRowsInShadow,
  syncColumnVirtualizerState,
  syncRowVirtualizerAndMeasure,
} from "./violet-data-grid-window";

export interface VioletVirtualizedRowLike {
  id: string;
}

export interface VioletRenderedVirtualRow<RowLike, ItemLike extends Pick<VirtualItem, "index">> {
  item: ItemLike;
  row: RowLike;
}

export function buildRenderedRows<
  RowLike extends VioletVirtualizedRowLike,
  ItemLike extends VirtualItem,
>(options: {
  virtualize: boolean;
  rows: RowLike[];
  estimatedRowHeight: number;
  virtualItems: ItemLike[];
  totalSize: number;
}): {
  renderedRows: VioletRenderedVirtualRow<RowLike, ItemLike | VirtualItem>[];
  virtualPaddingStart: number;
  virtualPaddingEnd: number;
} {
  if (!options.virtualize) {
    return {
      renderedRows: options.rows.map((row, index) => ({
        item: {
          key: row.id,
          index,
          start: index * options.estimatedRowHeight,
          end: (index + 1) * options.estimatedRowHeight,
          size: options.estimatedRowHeight,
          lane: 0,
        },
        row,
      })),
      virtualPaddingStart: 0,
      virtualPaddingEnd: 0,
    };
  }

  const firstItem = options.virtualItems[0];
  const lastItem = options.virtualItems[options.virtualItems.length - 1];

  return {
    renderedRows: options.virtualItems
      .map((item) => {
        const row = options.rows[item.index];
        return row ? { item, row } : null;
      })
      .filter((value): value is VioletRenderedVirtualRow<RowLike, ItemLike> => value !== null),
    virtualPaddingStart: firstItem?.start ?? 0,
    virtualPaddingEnd: Math.max(0, options.totalSize - (lastItem?.end ?? 0)),
  };
}

export function buildVirtualizerUpdateOptions<RowLike extends VioletVirtualizedRowLike>(options: {
  rows: RowLike[];
  estimatedRowHeight: number;
  overscanCount: number;
  virtualize: boolean;
}): {
  count: number;
  estimateSize: () => number;
  overscan: number;
  enabled: boolean;
  getItemKey: (index: number) => string | number;
} {
  return {
    count: options.rows.length,
    estimateSize: () => options.estimatedRowHeight,
    overscan: options.overscanCount,
    enabled: options.virtualize && options.rows.length > 0,
    getItemKey: (index: number) => options.rows[index]?.id ?? index,
  };
}

/**
 * Encodes a row or column id into an id-safe token. Every character outside
 * [A-Za-z0-9] (including "_" and "-") becomes `_<hex>_`, so the mapping is
 * injective and a "-" delimiter between encoded parts is unambiguous.
 */
export function sanitizeForId(value: string): string {
  return value.replace(
    /[^a-zA-Z0-9]/gu,
    (character) => `_${character.codePointAt(0)?.toString(16)}_`,
  );
}

export interface RenderSyncDeps {
  readonly instanceId: number;
  getScrollContainer(): HTMLDivElement | null;
  isEditorRecycleInProgress(): boolean;
  getFillSessionSourceRange(): VioletDataGridCellRange | null;
  rovingCellTarget(): VioletRovingCellTarget;
  currentFillSourceRange(): VioletDataGridCellRange | null;
  currentFillSourceBounds(): VioletDataGridBounds | null;
  focusedSelectionControl(): VioletFocusedSelectionControl | null;
  getFocusGeneration(): number;
  syncEditingCell(): void;
  handleEvictedEditor(editingRowEvicted: boolean): void;
  scheduleRecycleFocusRestore(): void;
  syncRowModeMountedRowId(rows: readonly VioletRenderedRow[]): void;
  restoreSelectionControlFocus(focused: VioletFocusedSelectionControl | null): void;
  recheckCellFocusAfterRender(
    hadGridCellFocus: boolean,
    focusGeneration: number,
    didSpliceRenderedRows: boolean,
  ): void;
  recheckPendingColumnFocusAfterRender(): void;
  recheckRowModeFocusAfterRender(): void;
  syncCustomCellWidgetTabIndexes(): void;
  syncHostStates(): void;
}

export class VioletDataGridRenderSyncController {
  readonly #grid: VioletDataGrid;
  readonly #deps: RenderSyncDeps;
  readonly #rowVirtualizer: Virtualizer<HTMLDivElement, HTMLTableRowElement>;
  readonly #columnVirtualizer: Virtualizer<HTMLDivElement, HTMLTableCellElement>;
  #virtualizerCleanup: (() => void) | null = null;
  #columnVirtualizerCleanup: (() => void) | null = null;
  #columnMetrics: FixedColumnWidthMetrics | null = null;
  #virtualizerFrame: number | null = null;
  #rowMeasurementFrame: number | null = null;
  #rowIndexById = new Map<string, number>();
  #columnIndexById = new Map<string, number>();
  #selectedRowIdSet = new Set<string>();
  #columnRevision = 0;
  #rowModelCache = new WeakMap<
    VioletDataGridRow,
    {
      columnRevision: number;
      row: LazyPresentedRow<unknown, VioletDataGridEditorOption, VioletPresentedCell>;
    }
  >();
  #sortEntryCache: SortEntryCache = new WeakMap();
  #decoratedRowCache = new WeakMap<
    VioletPresentedRow,
    { interactionRevision: number; row: VioletPresentedRow }
  >();
  #cachedInteractionSnapshot: {
    presentationRevision: number;
    interactionRevision: number;
    snapshot: VioletInteractionSnapshot;
  } | null = null;
  #cachedSortedRows: CachedSortedRowsEntry | null = null;
  #selectionColumnWidthPx = 52;
  #rootFontSizePx = 16;
  #hasCustomCellTemplates = false;
  #pendingMeasureRowIndices = new Set<number>();
  #forceResetRowMeasurement = false;
  #syncingRenderedRows = false;
  #presentationRevision = 0;
  #interactionRevision = 0;
  #renderedPresentationRevision = -1;

  public constructor(grid: VioletDataGrid, deps: RenderSyncDeps) {
    this.#grid = grid;
    this.#deps = deps;
    const { rowVirtualizer, columnVirtualizer } = createGridVirtualizers({
      element: grid,
      getScrollContainer: () => deps.getScrollContainer(),
      getEstimatedRowHeight: () => grid.estimatedRowHeight,
      getOverscanCount: () => grid.overscanCount,
      getRowKey: (index) => grid.presentedRows[index]?.id ?? index,
      getColumnKey: (index) => grid.presentedColumns[index]?.id ?? index,
      getColumnWidth: (index) => this.#columnMetrics?.widths[index] ?? 192,
      onChange: () => {
        if (!this.#syncingRenderedRows) {
          this.syncRenderedRows();
        }
      },
    });
    this.#rowVirtualizer = rowVirtualizer;
    this.#columnVirtualizer = columnVirtualizer;
  }

  public get rowIndexById(): ReadonlyMap<string, number> {
    return this.#rowIndexById;
  }

  public get columnIndexById(): ReadonlyMap<string, number> {
    return this.#columnIndexById;
  }

  public get selectedRowIdSet(): ReadonlySet<string> {
    return this.#selectedRowIdSet;
  }

  public get columnMetrics(): FixedColumnWidthMetrics | null {
    return this.#columnMetrics;
  }

  public get selectionColumnWidthPx(): number {
    return this.#selectionColumnWidthPx;
  }

  public get hasCustomCellTemplates(): boolean {
    return this.#hasCustomCellTemplates;
  }

  public get rowVirtualizerScrollOffset(): number | null {
    return this.#rowVirtualizer.scrollOffset;
  }

  public rowStartOffset(index: number): number {
    return (
      this.#rowVirtualizer.measurementsCache[index]?.start ?? index * this.#grid.estimatedRowHeight
    );
  }

  public rowEndOffset(index: number): number {
    return (
      this.#rowVirtualizer.measurementsCache[index]?.end ??
      (index + 1) * this.#grid.estimatedRowHeight
    );
  }

  public connect(): void {
    this.#virtualizerCleanup ??= this.#rowVirtualizer._didMount();
    this.#columnVirtualizerCleanup ??= this.#columnVirtualizer._didMount();
  }

  public disconnect(): void {
    if (this.#virtualizerFrame !== null) {
      cancelAnimationFrame(this.#virtualizerFrame);
      this.#virtualizerFrame = null;
    }
    if (this.#rowMeasurementFrame !== null) {
      cancelAnimationFrame(this.#rowMeasurementFrame);
      this.#rowMeasurementFrame = null;
    }
    this.#pendingMeasureRowIndices.clear();
    this.#forceResetRowMeasurement = false;
    this.#rowVirtualizer.measureElement(null);
    this.#virtualizerCleanup?.();
    this.#virtualizerCleanup = null;
    this.#columnVirtualizerCleanup?.();
    this.#columnVirtualizerCleanup = null;
  }

  public bumpColumnRevision(): void {
    this.#columnRevision += 1;
  }

  public invalidateCachesOnColumnsChange(): void {
    this.#columnRevision += 1;
    this.#rowModelCache = new WeakMap();
    this.#sortEntryCache = new WeakMap();
    this.#cachedSortedRows = null;
  }

  public invalidateCachesOnRowsChange(): void {
    this.#rowModelCache = new WeakMap();
    this.#sortEntryCache = new WeakMap();
    this.#cachedSortedRows = null;
  }

  public handleSelectedRowIdsChanged(): void {
    this.#selectedRowIdSet = new Set(this.#grid.selectedRowIds ?? []);
    this.#interactionRevision += 1;
    this.syncRenderedRows();
  }

  public scrollToRowIndex(rowIndex: number): void {
    // Row offsets start below the header, but the virtualizer sees the entire scrollport.
    const scrollPaddingEnd = this.#grid.stickyHeader
      ? (this.#deps.getScrollContainer()?.querySelector("thead")?.offsetHeight ?? 0)
      : 0;
    if (this.#rowVirtualizer.options.scrollPaddingEnd !== scrollPaddingEnd) {
      this.#rowVirtualizer.setOptions({ ...this.#rowVirtualizer.options, scrollPaddingEnd });
    }
    this.#rowVirtualizer.scrollToIndex(rowIndex, { align: "auto" });
  }

  public scrollToColumnIndex(colIndex: number): void {
    this.syncColumnVirtualizerDirection();
    this.#columnVirtualizer.scrollToIndex(colIndex, { align: "auto" });
  }

  public updateLiveColumnMetricWidth(columnId: string, width: string | undefined): void {
    applyLiveColumnMetricWidthChange({
      columnMetrics: this.#columnMetrics,
      columnIndexById: this.#columnIndexById,
      columnId,
      width,
      rootFontSizePx: this.#rootFontSizePx,
      columnVirtualizer: this.#columnVirtualizer,
      syncColumnVirtualizerOptions: () => this.syncColumnVirtualizerOptions(),
      syncRenderedRows: () => this.syncRenderedRows(),
    });
  }

  public presentedCellAt(location: VioletDataGridCellLocation | null): VioletPresentedCell | null {
    if (!location) return null;
    const indices = cellIndicesFromMaps(this.#rowIndexById, this.#columnIndexById, location);
    const row = indices ? this.#grid.presentedRows[indices.rowIndex] : undefined;
    if (!indices || !row) return null;
    return row instanceof LazyPresentedRow
      ? ((row.baseCellAt(indices.columnIndex) as VioletPresentedCell | undefined) ?? null)
      : (row.cells[indices.columnIndex] ?? null);
  }

  public cellTextAt(location: VioletDataGridCellLocation): string {
    return this.presentedCellAt(location)?.text ?? "";
  }

  /** The column's `describe` text, then why the cell cannot be edited. */
  public describeCell(location: VioletDataGridCellLocation): string {
    const cell = this.presentedCellAt(location);
    return [
      this.columnAccessoryText(location.columnId, cell?.rowData, "describe"),
      cell?.readonlyReason,
    ]
      .filter(Boolean)
      .join(", ");
  }

  public cellIndicesFor(
    location: VioletDataGridCellLocation,
  ): { rowIndex: number; columnIndex: number } | null {
    return cellIndicesFromMaps(this.#rowIndexById, this.#columnIndexById, location);
  }

  public isValidCellLocation(
    location: VioletDataGridCellLocation | null,
  ): location is VioletDataGridCellLocation {
    return Boolean(
      location &&
        this.#rowIndexById.has(location.rowId) &&
        this.#columnIndexById.has(location.columnId),
    );
  }

  public boundsForRange(range: VioletDataGridCellRange | null): VioletDataGridBounds | null {
    return boundsForRangeFromMaps(this.#rowIndexById, this.#columnIndexById, range);
  }

  public normalizedCellSelection(): VioletDataGridBounds | null {
    return this.boundsForRange(this.#grid.cellSelection);
  }

  public visualSelectionBounds(): VioletDataGridBounds | null {
    return this.#grid.fillPreview
      ? this.boundsForRange(this.#grid.fillPreview)
      : this.normalizedCellSelection();
  }

  public locationWithinBounds(
    location: VioletDataGridCellLocation,
    bounds: VioletDataGridBounds,
  ): boolean {
    return locationWithinBoundsFromMaps(
      this.#rowIndexById,
      this.#columnIndexById,
      location,
      bounds,
    );
  }

  public columnAccessoryText(
    columnId: string,
    rowData: unknown,
    key: "editorHint" | "describe",
  ): string {
    return resolveColumnAccessoryText(
      this.#grid.presentedColumns,
      this.#columnIndexById,
      columnId,
      rowData,
      key,
    );
  }

  public schedulePresentationRefresh(): void {
    if (!this.#grid.$fastController.isConnected) {
      return;
    }
    this.refreshPresentation();
  }

  public refreshPresentation(): void {
    this.#presentationRevision += 1;
    this.#cachedInteractionSnapshot = null;
    const sourceColumns = this.#grid.columns ?? [];
    const sourceRows = this.#grid.rows ?? [];
    const sourceSelectedRowIds = this.#grid.selectedRowIds ?? [];
    const presentedColumns = sourceColumns.map((column, index) =>
      this.#createPresentedColumn(column, index),
    );
    this.#hasCustomCellTemplates = presentedColumns.some((column) =>
      Boolean(column.source.cellTemplate || column.source.editorTemplate),
    );
    this.#columnIndexById = buildIdIndexMap(presentedColumns);
    const sorted = sortRowsCached({
      rows: sourceRows,
      columns: presentedColumns,
      columnIndexById: this.#columnIndexById,
      sort: this.#grid.sort,
      sortMode: this.#grid.sortMode,
      sortCache: this.#sortEntryCache,
      cached: this.#cachedSortedRows,
    });
    this.#cachedSortedRows = sorted.nextCached;
    const sortedRows = sorted.result as VioletDataGridRow[];
    const rowIndexById = buildIdIndexMap(sortedRows);
    this.#rowIndexById = rowIndexById;

    const prunedSelection =
      sourceSelectedRowIds.length === 0
        ? sourceSelectedRowIds
        : sourceSelectedRowIds.filter((id) => rowIndexById.has(id));
    if (prunedSelection.length !== sourceSelectedRowIds.length) {
      this.#grid.selectedRowIds = prunedSelection;
      this.#grid.$emit("selection-change", { selectedRowIds: prunedSelection });
    }

    this.#grid.presentedColumns = presentedColumns;
    this.#selectedRowIdSet = new Set(prunedSelection);
    this.#grid.presentedRows = buildPresentedRowsForGrid({
      sortedRows,
      presentedColumns,
      localName: this.#grid.localName,
      instanceId: this.#deps.instanceId,
      ariaKeyShortcuts: columnResizeKeyShortcut,
      columnRevision: this.#columnRevision,
      rowModelCache: this.#rowModelCache,
      decoratedRowCache: this.#decoratedRowCache,
      sanitizeId: sanitizeForId,
      cellIdFor: (rowId, columnId) => this.#grid.cellIdFor(rowId, columnId),
      editingErrorIdFor: (rowId, columnId) => this.#grid.cellEditorErrorIdFor(rowId, columnId),
      editingHintIdFor: (rowId, columnId) => this.#grid.cellEditorHintIdFor(rowId, columnId),
      editingHintFor: (cell) => this.columnAccessoryText(cell.columnId, cell.rowData, "editorHint"),
      getFocusMode: () => this.#grid.focusMode,
      getRowIndexById: () => this.#rowIndexById,
      getInteractionRevision: () => this.#interactionRevision,
      getInteractionSnapshot: () => this.#interactionSnapshot(),
      getEditingValue: () => this.#grid.editingValue,
      getEditingError: () => this.#grid.editingError,
    });

    reconcilePresentationSelectionState(this.#grid, {
      rowIndexById: this.#rowIndexById,
      isValidLocation: (location) => this.isValidCellLocation(location),
      syncEditingCell: () => this.#deps.syncEditingCell(),
    });
    this.#interactionRevision += 1;
    this.#cachedInteractionSnapshot = null;
    this.syncColumnVirtualizerOptions();
    this.syncRenderedRows();
    this.scheduleVirtualizerUpdate();
    this.#deps.syncHostStates();
  }

  public updateInteractionState(): void {
    this.#interactionRevision += 1;
    this.#cachedInteractionSnapshot = null;
    this.syncRenderedRows();
  }

  public syncRenderedRows(): void {
    if (!Array.isArray(this.#grid.presentedRows) || !Array.isArray(this.#grid.presentedColumns)) {
      return;
    }
    if (this.#syncingRenderedRows) {
      return;
    }
    this.#syncingRenderedRows = true;
    try {
      const focusedSelectionControl = this.#deps.focusedSelectionControl();
      const focusedCell = findFocusedGridCellInShadow(this.#grid.shadowRoot, isGridCellElementNode);
      const hadGridCellFocus = focusedCell !== null;
      const focusGenerationBeforeRender = this.#deps.getFocusGeneration();
      const virtualItems = this.#grid.virtualize ? this.#rowVirtualizer.getVirtualItems() : [];
      const totalSize = this.#grid.virtualize ? this.#rowVirtualizer.getTotalSize() : 0;
      const nextState = buildRenderedRows({
        virtualize: this.#grid.virtualize,
        rows: this.#grid.presentedRows,
        estimatedRowHeight: this.#grid.estimatedRowHeight,
        virtualItems,
        totalSize,
      });
      const colWindow = computeRenderedColumnWindow({
        virtualize: this.#grid.virtualize,
        columns: this.#grid.presentedColumns,
        metrics: this.#columnMetrics,
        virtualItems:
          this.#grid.virtualize && this.#columnMetrics
            ? this.#columnVirtualizer.getVirtualItems()
            : [],
      });

      const presentationRevisionBeforeRecycle = this.#presentationRevision;
      this.recycleFocusedRowIfNeeded(
        nextState.renderedRows,
        colWindow.startIndex,
        colWindow.endIndex,
        focusedCell,
      );
      if (this.#presentationRevision !== presentationRevisionBeforeRecycle) {
        // Committing the recycled editor emits `cell-change`; a handler that replaced
        // `rows` re-entered here, so `nextState` is stale. Recompute from the new rows.
        this.#syncingRenderedRows = false;
        this.syncRenderedRows();
        return;
      }

      const canReuseRowWrappers = this.#renderedPresentationRevision === this.#presentationRevision;
      const windowResult = buildRenderedRowsWindow({
        currentRenderedRows: this.#grid.renderedRows,
        nextBaseRows: nextState.renderedRows,
        colStart: colWindow.startIndex,
        colEnd: colWindow.endIndex,
        focusMode: this.#grid.focusMode,
        snapshot: this.#interactionSnapshot(),
        canReuseRowWrappers,
        interactionRevision: this.#interactionRevision,
        editingValue: this.#grid.editingValue,
        editingError: this.#grid.editingError,
        editingHintFor: (cell) =>
          this.columnAccessoryText(cell.columnId, cell.rowData, "editorHint"),
        editingHintIdFor: (rowId, columnId) => this.#grid.cellEditorHintIdFor(rowId, columnId),
      });

      const didSpliceRenderedRows = applyRenderedWindowToHost({
        host: this.#grid,
        renderedColumns: colWindow.renderedColumns,
        nextRenderedRows: windowResult.nextRenderedRows,
        horizontalPaddingStart: colWindow.horizontalPaddingStart,
        horizontalPaddingEnd: colWindow.horizontalPaddingEnd,
        virtualTotalSize: totalSize,
        virtualPaddingStart: nextState.virtualPaddingStart,
        virtualPaddingEnd: nextState.virtualPaddingEnd,
        getRovingTarget: () => this.#deps.rovingCellTarget(),
        rowIndexById: this.#rowIndexById,
        columnIndexById: this.#columnIndexById,
        colStart: colWindow.startIndex,
        colEnd: colWindow.endIndex,
      });
      this.#renderedPresentationRevision = this.#presentationRevision;
      if (this.#grid.focusMode === "row") {
        this.#deps.syncRowModeMountedRowId(windowResult.nextRenderedRows);
      }
      if (!canReuseRowWrappers) {
        this.#scheduleRenderedRowMeasurement(true);
      } else if (windowResult.newlyCreatedIndices.length > 0) {
        this.#scheduleRenderedRowMeasurement(false, windowResult.newlyCreatedIndices);
      }
      this.#deps.restoreSelectionControlFocus(focusedSelectionControl);
      this.#deps.recheckCellFocusAfterRender(
        hadGridCellFocus,
        focusGenerationBeforeRender,
        didSpliceRenderedRows || windowResult.anyRowCellsPatched,
      );
      this.#deps.recheckPendingColumnFocusAfterRender();
      this.#deps.recheckRowModeFocusAfterRender();
      if (this.#hasCustomCellTemplates) {
        Updates.enqueue(() => this.#deps.syncCustomCellWidgetTabIndexes());
      }
    } finally {
      this.#syncingRenderedRows = false;
    }
  }

  public syncColumnVirtualizerDirection(): void {
    const rtl = isRtl(this.#grid);
    if (this.#columnVirtualizer.options.isRtl !== rtl) {
      this.#columnVirtualizer.setOptions({
        ...this.#columnVirtualizer.options,
        isRtl: rtl,
      });
    }
  }

  public syncColumnVirtualizerOptions(): void {
    const state = syncColumnVirtualizerState({
      host: this.#grid,
      virtualizer: this.#columnVirtualizer,
      presentedColumns: this.#grid.presentedColumns,
      virtualize: this.#grid.virtualize,
      selectionMode: this.#grid.selectionMode,
      rtl: isRtl(this.#grid),
    });
    this.#columnMetrics = state.metrics;
    this.#rootFontSizePx = state.rootFontSizePx;
    this.#selectionColumnWidthPx = state.selectionColumnWidthPx;
  }

  public scheduleVirtualizerUpdate(): void {
    if (!this.#grid.$fastController.isConnected) return;
    if (this.#virtualizerFrame !== null) cancelAnimationFrame(this.#virtualizerFrame);
    this.#virtualizerFrame = requestAnimationFrame(() => {
      this.#virtualizerFrame = null;
      syncRowVirtualizerAndMeasure({
        rowVirtualizer: this.#rowVirtualizer,
        updateOptions: buildVirtualizerUpdateOptions({
          rows: this.#grid.presentedRows,
          estimatedRowHeight: this.#grid.estimatedRowHeight,
          overscanCount: this.#grid.overscanCount,
          virtualize: this.#grid.virtualize,
        }),
        syncColumnVirtualizerOptions: () => this.syncColumnVirtualizerOptions(),
        syncRenderedRows: () => this.syncRenderedRows(),
      });
    });
  }

  #createPresentedColumn<RowData>(
    column: VioletDataGridColumn<RowData>,
    columnIndex = 0,
  ): VioletPresentedColumn<RowData> {
    const sanitizedId = sanitizeForId(column.id);
    return buildPresentedColumn(column, {
      resolvedWidth: this.#grid.columnWidths?.[column.id] ?? column.width,
      sanitizedId,
      headerId: `${this.#grid.localName}-header-${this.#deps.instanceId}-${sanitizedId}`,
      ariaColIndex: String(columnIndex + (this.#grid.selectionMode === "none" ? 1 : 2)),
      mergePartNames: (base, extra) => (extra ? `${base} ${extra}` : base),
    }) as VioletPresentedColumn<RowData>;
  }

  #interactionSnapshot(): VioletInteractionSnapshot {
    const cached = this.#cachedInteractionSnapshot;
    if (
      cached &&
      cached.presentationRevision === this.#presentationRevision &&
      cached.interactionRevision === this.#interactionRevision
    ) {
      return cached.snapshot;
    }
    const snapshot = computeGridInteractionSnapshot({
      focusMode: this.#grid.focusMode,
      selectionBounds: this.visualSelectionBounds(),
      rovingTarget: this.#deps.rovingCellTarget(),
      fillRange:
        this.#grid.focusMode === "cell" && !this.#grid.noFill
          ? this.#deps.currentFillSourceRange()
          : null,
      fillPreview: this.#grid.fillPreview,
      fillSessionSourceRange: this.#deps.getFillSessionSourceRange(),
      currentFillSourceBounds: () => this.#deps.currentFillSourceBounds(),
      boundsForRange: (range) => this.boundsForRange(range),
      locationForIndices: (rowIndex, columnIndex) =>
        selectionLocationForIndices(
          this.#grid.presentedRows,
          this.#grid.presentedColumns,
          rowIndex,
          columnIndex,
        ) as VioletDataGridCellLocation | null,
      hasCellSelection: this.#grid.cellSelection !== null,
      activeCell: this.#grid.activeCell,
      focusedSelectionRowId: this.#grid.focusedSelectionRowId,
      editingCell: this.#grid.editingCell,
      presentedColumns: this.#grid.presentedColumns,
      presentedRows: this.#grid.presentedRows,
      activeCellDescribeId: this.#grid.activeCellDescribeId,
      activeCellDescribeText: this.#grid.activeCellDescribeText,
    });
    this.#cachedInteractionSnapshot = {
      presentationRevision: this.#presentationRevision,
      interactionRevision: this.#interactionRevision,
      snapshot,
    };
    return snapshot;
  }

  #scheduleRenderedRowMeasurement(forceReset = false, rowIndices?: readonly number[]): void {
    if (!this.#grid.virtualize || !this.#grid.$fastController.isConnected) return;
    if (forceReset) {
      this.#forceResetRowMeasurement = true;
      this.#pendingMeasureRowIndices.clear();
    } else if (!this.#forceResetRowMeasurement && rowIndices) {
      for (const idx of rowIndices) this.#pendingMeasureRowIndices.add(idx);
    }
    if (this.#rowMeasurementFrame !== null) return;
    this.#rowMeasurementFrame = requestAnimationFrame(() => {
      this.#rowMeasurementFrame = null;
      const shouldForceReset = this.#forceResetRowMeasurement;
      const indicesToMeasure = shouldForceReset ? null : Array.from(this.#pendingMeasureRowIndices);
      this.#forceResetRowMeasurement = false;
      this.#pendingMeasureRowIndices.clear();
      if (!this.#grid.$fastController.isConnected) return;
      measureRenderedRowsInShadow(
        this.#grid.shadowRoot,
        (el) => this.#rowVirtualizer.measureElement(el),
        shouldForceReset,
        indicesToMeasure,
      );
    });
  }

  public recycleFocusedRowIfNeeded(
    nextRows: Set<number> | readonly { item: VirtualItem }[],
    colStart = 0,
    colEnd = this.#grid.presentedColumns.length,
    focusedCell: HTMLTableCellElement | null = null,
  ): void {
    const isEmpty = nextRows instanceof Set ? nextRows.size === 0 : nextRows.length === 0;
    if (
      !this.#grid.virtualize ||
      this.#deps.isEditorRecycleInProgress() ||
      (isEmpty && this.#grid.presentedRows.length > 0)
    ) {
      return;
    }
    const editingCell = this.#grid.editingCell;
    const { focusedEvicted, editingRowEvicted, editingColEvicted } = evaluateWindowEviction({
      nextRows,
      colStart,
      colEnd,
      hasColumnVirtualization: this.#columnMetrics !== null,
      editingRowIndex: editingCell ? this.#rowIndexById.get(editingCell.rowId) : undefined,
      editingColIndex: editingCell ? this.#columnIndexById.get(editingCell.columnId) : undefined,
      focusedCell,
      shadowActiveElement: this.#grid.shadowRoot?.activeElement as HTMLElement | null,
      columnIndexById: this.#columnIndexById,
    });
    if (editingRowEvicted || editingColEvicted) {
      this.#deps.handleEvictedEditor(editingRowEvicted);
    }
    if (focusedEvicted || editingRowEvicted || editingColEvicted) {
      this.#deps.scheduleRecycleFocusRestore();
    }
  }
}
