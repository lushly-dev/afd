import {
  elementScroll,
  observeElementOffset,
  observeElementRect,
  type VirtualItem,
  Virtualizer,
} from "@tanstack/virtual-core";

import { isRtl } from "../foundations/violet-direction";
import {
  DEFAULT_COLUMN_OVERSCAN,
  type FixedColumnWidthMetrics,
  parseCssFixedLengthPx,
  resolveFixedColumnWidthsPx,
  resolveHostColumnSizing,
  updateColumnMetricWidth,
} from "./violet-data-grid-column-virtualization";
import {
  decorateRowCellsRangeForInteraction,
  patchArraySlidingWindow,
  rowNeedsInteractionDecoration,
} from "./violet-data-grid-interaction";
import { LazyPresentedRow } from "./violet-data-grid-presentation";
import type {
  VioletDataGridFocusMode,
  VioletDataGridSelectionMode,
  VioletInteractionSnapshot,
  VioletPresentedCell,
  VioletPresentedColumn,
  VioletPresentedRow,
  VioletRenderedRow,
} from "./violet-data-grid-types";

export interface BuildRenderedRowsWindowInput {
  currentRenderedRows: readonly VioletRenderedRow[];
  nextBaseRows: readonly { item: VirtualItem; row: VioletPresentedRow }[];
  colStart: number;
  colEnd: number;
  focusMode: VioletDataGridFocusMode;
  snapshot: VioletInteractionSnapshot;
  canReuseRowWrappers: boolean;
  interactionRevision: number;
  editingValue: string;
  editingError: string;
  editingHintFor: (cell: VioletPresentedCell) => string;
  editingHintIdFor: (rowId: string, columnId: string) => string;
}

export interface BuildRenderedRowsWindowResult {
  nextRenderedRows: VioletRenderedRow[];
  newlyCreatedIndices: number[];
  anyRowCellsPatched: boolean;
}

function findPreviousRenderedRow(
  current: readonly VioletRenderedRow[],
  rowIndex: number,
  baseRow: VioletPresentedRow,
): VioletRenderedRow | undefined {
  const len = current.length;
  if (len === 0) {
    return undefined;
  }
  const offset = rowIndex - current[0].item.index;
  if (offset >= 0 && offset < len) {
    const candidate = current[offset];
    if (candidate.item.index === rowIndex && candidate.row === baseRow) {
      return candidate;
    }
  }
  for (let i = 0; i < len; i += 1) {
    const candidate = current[i];
    if (candidate.item.index === rowIndex && candidate.row === baseRow) {
      return candidate;
    }
  }
  return undefined;
}

function visibleBaseCellsForRow(
  baseRow: VioletPresentedRow,
  colStart: number,
  colEnd: number,
): VioletPresentedCell[] {
  if (baseRow instanceof LazyPresentedRow) {
    return baseRow.baseCellsRangeCopy(colStart, colEnd) as VioletPresentedCell[];
  }
  return baseRow.cells.slice(colStart, colEnd);
}

/**
 * Reconciles the visible 2D `(rows × columns)` window against the currently
 * mounted `renderedRows`.
 *
 * - Reuses unchanged row wrappers (both untouched and decorated) with zero allocation.
 * - On horizontal column window shifts or in-row interaction updates, retains the
 *   `VioletRenderedRow` wrapper (`<tr>`) and patches its observable `cells` array in
 *   place via `patchArraySlidingWindow`, preserving overlapping `<td>` DOM nodes and
 *   focused custom widgets.
 * - Always keeps `rendered.row === baseRow` so the full logical row contract is never
 *   truncated by the visible column slice.
 */
export function buildRenderedRowsWindow(
  input: BuildRenderedRowsWindowInput,
): BuildRenderedRowsWindowResult {
  const {
    currentRenderedRows,
    nextBaseRows,
    colStart,
    colEnd,
    focusMode,
    snapshot,
    canReuseRowWrappers,
    interactionRevision,
    editingValue,
    editingError,
    editingHintFor,
    editingHintIdFor,
  } = input;

  const count = nextBaseRows.length;
  const nextRenderedRows = new Array<VioletRenderedRow>(count);
  const newlyCreatedIndices: number[] = [];
  let anyRowCellsPatched = false;

  for (let i = 0; i < count; i += 1) {
    const entry = nextBaseRows[i];
    const baseRow = entry.row;
    const rowIndex = entry.item.index;
    const needsDecorate =
      focusMode === "cell" && rowNeedsInteractionDecoration(baseRow.id, rowIndex, snapshot);
    const targetInteractionRev = needsDecorate ? interactionRevision : -1;

    const previous = canReuseRowWrappers
      ? findPreviousRenderedRow(currentRenderedRows, rowIndex, baseRow)
      : undefined;

    if (
      previous &&
      previous.colStart === colStart &&
      previous.colEnd === colEnd &&
      previous.interactionRevision === targetInteractionRev
    ) {
      previous.item = entry.item;
      nextRenderedRows[i] = previous;
      continue;
    }

    const visibleBaseCells = visibleBaseCellsForRow(baseRow, colStart, colEnd);
    let previousCellsByColId: Map<string, VioletPresentedCell> | null = null;
    if (
      previous &&
      needsDecorate &&
      previous.interactionRevision === interactionRevision &&
      previous.cells.length > 0
    ) {
      previousCellsByColId = new Map<string, VioletPresentedCell>();
      for (let c = 0; c < previous.cells.length; c += 1) {
        const cell = previous.cells[c];
        previousCellsByColId.set(cell.columnId, cell);
      }
    }

    const nextCells = needsDecorate
      ? decorateRowCellsRangeForInteraction(
          baseRow.id,
          visibleBaseCells,
          colStart,
          rowIndex,
          snapshot,
          {
            editingValue,
            editingError,
            editingHintFor,
            editingHintIdFor,
            previousCellsByColId,
          },
        )
      : visibleBaseCells;

    if (previous) {
      previous.item = entry.item;
      previous.colStart = colStart;
      previous.colEnd = colEnd;
      previous.interactionRevision = targetInteractionRev;
      if (patchArraySlidingWindow(previous.cells, nextCells)) {
        anyRowCellsPatched = true;
      }
      nextRenderedRows[i] = previous;
      continue;
    }

    newlyCreatedIndices.push(rowIndex);
    nextRenderedRows[i] = {
      item: entry.item,
      row: baseRow,
      cells: nextCells,
      colStart,
      colEnd,
      interactionRevision: targetInteractionRev,
    };
  }

  return { nextRenderedRows, newlyCreatedIndices, anyRowCellsPatched };
}

export function isRowIndexInWindow(
  rows: readonly { item: VirtualItem }[],
  rowIndex: number,
): boolean {
  const len = rows.length;
  if (len === 0) {
    return false;
  }
  const first = rows[0].item.index;
  const last = rows[len - 1].item.index;
  if (rowIndex < first || rowIndex > last) {
    return false;
  }
  if (last - first + 1 === len) {
    return true;
  }
  for (let i = 0; i < len; i += 1) {
    if (rows[i].item.index === rowIndex) {
      return true;
    }
  }
  return false;
}

export function findFocusedGridCellInShadow(
  shadowRoot: ShadowRoot | null | undefined,
  isGridCell: (element: Element | null | undefined) => element is HTMLTableCellElement,
): HTMLTableCellElement | null {
  const shadowActive = shadowRoot?.activeElement;
  if (isGridCell(shadowActive)) {
    return shadowActive;
  }
  if (shadowActive instanceof Element) {
    return shadowActive.closest<HTMLTableCellElement>(
      "td[data-row-id][data-column-id], td.selection-cell",
    );
  }
  return null;
}

export function applyLiveColumnWidthStylesInShadow(
  shadowRoot: ShadowRoot | null | undefined,
  columnId: string,
  width: string | undefined,
): void {
  const value = width ?? "";
  const escaped = CSS.escape(columnId);
  shadowRoot
    ?.querySelectorAll(`col[data-column-id="${escaped}"], th[data-column-id="${escaped}"]`)
    .forEach((element) => {
      const style = (element as HTMLElement).style;
      style.width = value;
      style.inlineSize = value;
      style.minInlineSize = value;
      style.maxInlineSize = value;
    });
}

export function resolveHeaderTabStopColumnId(options: {
  presentedColumns: readonly { id: string }[];
  renderedColumns: readonly { id: string }[];
  headerFocusColumnId: string | null;
  virtualize: boolean;
}): string | undefined {
  const { presentedColumns, renderedColumns, headerFocusColumnId, virtualize } = options;
  let tabStopColumnId = presentedColumns.some((column) => column.id === headerFocusColumnId)
    ? (headerFocusColumnId ?? undefined)
    : presentedColumns[0]?.id;
  if (
    virtualize &&
    renderedColumns.length > 0 &&
    (!tabStopColumnId || !renderedColumns.some((column) => column.id === tabStopColumnId))
  ) {
    tabStopColumnId = renderedColumns[0]?.id;
  }
  return tabStopColumnId;
}

export function evaluateWindowEviction(options: {
  nextRows: Set<number> | readonly { item: VirtualItem }[];
  colStart: number;
  colEnd: number;
  hasColumnVirtualization: boolean;
  editingRowIndex: number | undefined;
  editingColIndex: number | undefined;
  focusedCell: HTMLTableCellElement | null;
  shadowActiveElement: HTMLElement | null;
  columnIndexById: ReadonlyMap<string, number>;
}): {
  focusedEvicted: boolean;
  editingRowEvicted: boolean;
  editingColEvicted: boolean;
} {
  const {
    nextRows,
    colStart,
    colEnd,
    hasColumnVirtualization,
    editingRowIndex,
    editingColIndex,
    focusedCell,
    shadowActiveElement,
    columnIndexById,
  } = options;
  const hasRowIndex = (idx: number): boolean =>
    nextRows instanceof Set ? nextRows.has(idx) : isRowIndexInWindow(nextRows, idx);
  const focusedRow = (focusedCell ?? shadowActiveElement)?.closest?.(
    "tr[data-row-index]",
  ) as HTMLTableRowElement | null;
  const focusedRowIndex = focusedRow
    ? Number.parseInt(focusedRow.dataset.rowIndex ?? "", 10)
    : Number.NaN;
  const focusedColId =
    focusedCell?.dataset.columnId ??
    shadowActiveElement?.closest?.<HTMLTableCellElement>("th[data-column-id]")?.dataset.columnId;
  const focusedColIndex = focusedColId ? columnIndexById.get(focusedColId) : undefined;
  const focusedRowEvicted = Number.isFinite(focusedRowIndex) && !hasRowIndex(focusedRowIndex);
  const focusedColEvicted =
    hasColumnVirtualization &&
    focusedColIndex !== undefined &&
    (focusedColIndex < colStart || focusedColIndex >= colEnd);
  const editingRowEvicted = editingRowIndex !== undefined && !hasRowIndex(editingRowIndex);
  const editingColEvicted =
    hasColumnVirtualization &&
    editingColIndex !== undefined &&
    (editingColIndex < colStart || editingColIndex >= colEnd);
  return {
    focusedEvicted: focusedRowEvicted || focusedColEvicted,
    editingRowEvicted,
    editingColEvicted,
  };
}

export function measureRenderedRowsInShadow(
  shadowRoot: ShadowRoot | null | undefined,
  measureElement: (el: HTMLTableRowElement | null) => void,
  forceReset: boolean,
  indicesToMeasure: readonly number[] | null,
): void {
  if (forceReset) {
    measureElement(null);
    const rows = shadowRoot?.querySelectorAll<HTMLTableRowElement>("tbody tr[data-index]");
    rows?.forEach((row) => {
      measureElement(row);
    });
    return;
  }
  if (!indicesToMeasure || indicesToMeasure.length === 0) {
    return;
  }
  const tbody = shadowRoot?.querySelector("tbody");
  if (!tbody) {
    return;
  }
  for (let i = 0; i < indicesToMeasure.length; i += 1) {
    const row = tbody.querySelector<HTMLTableRowElement>(`tr[data-index="${indicesToMeasure[i]}"]`);
    if (row) {
      measureElement(row);
    }
  }
}

export function syncColumnVirtualizerState(options: {
  host: Element;
  virtualizer: Virtualizer<HTMLDivElement, HTMLTableCellElement>;
  presentedColumns: VioletPresentedColumn[];
  virtualize: boolean;
  selectionMode: VioletDataGridSelectionMode;
  rtl: boolean;
}): {
  metrics: FixedColumnWidthMetrics | null;
  rootFontSizePx: number;
  selectionColumnWidthPx: number;
} {
  const { host, virtualizer, presentedColumns, virtualize, selectionMode, rtl } = options;
  const sizing = resolveHostColumnSizing(host);
  const metrics = virtualize
    ? resolveFixedColumnWidthsPx(
        presentedColumns,
        sizing.rootFontSizePx,
        sizing.defaultColumnWidthPx,
        sizing.customDefaultColumnWidthPx,
      )
    : null;
  virtualizer.setOptions({
    ...virtualizer.options,
    horizontal: true,
    isRtl: rtl,
    count: metrics ? presentedColumns.length : 0,
    estimateSize: (index: number) => metrics?.widths[index] ?? 192,
    overscan: DEFAULT_COLUMN_OVERSCAN,
    enabled: virtualize && metrics !== null,
    scrollMargin: selectionMode === "none" ? 0 : sizing.selectionColumnWidthPx,
    getItemKey: (index: number) => presentedColumns[index]?.id ?? index,
  });
  virtualizer._willUpdate();
  virtualizer.measure();
  return {
    metrics,
    rootFontSizePx: sizing.rootFontSizePx,
    selectionColumnWidthPx: sizing.selectionColumnWidthPx,
  };
}

export function restoreFocusAfterRecycleFrame(options: {
  grid: HTMLElement;
  ownerDocument: Document;
  isConnected: boolean;
  hasEditingCell: boolean;
  focusGeneration: number;
  capturedFocusGeneration: number;
  getActiveGridCellElement: () => HTMLTableCellElement | null;
  parkFocusOnScrollContainer: () => void;
}): void {
  if (
    !options.isConnected ||
    options.hasEditingCell ||
    options.focusGeneration !== options.capturedFocusGeneration
  ) {
    return;
  }
  const documentActive = options.ownerDocument.activeElement;
  if (
    documentActive &&
    documentActive !== options.grid &&
    documentActive !== options.ownerDocument.body
  ) {
    return;
  }
  const activeCell = options.getActiveGridCellElement();
  if (activeCell) {
    activeCell.focus({ preventScroll: true });
  } else {
    options.parkFocusOnScrollContainer();
  }
}

export function focusPendingColumnTarget(options: {
  grid: HTMLElement;
  ownerDocument: Document;
  shadowRoot: ShadowRoot | null;
  pending: { kind: "header" | "resizer"; columnId: string; focusGeneration: number };
  focusGeneration: number;
  getHeaderTarget: (columnId: string) => HTMLElement | null;
  getResizerTarget: (columnId: string) => HTMLElement | null;
}): "focused" | "cancelled" | "waiting" {
  if (options.focusGeneration !== options.pending.focusGeneration) {
    return "cancelled";
  }
  const docActive = options.ownerDocument.activeElement;
  const available =
    !docActive ||
    docActive === options.grid ||
    docActive === options.ownerDocument.body ||
    Boolean(options.shadowRoot?.activeElement);
  if (!available) {
    return "cancelled";
  }
  const target =
    options.pending.kind === "header"
      ? options.getHeaderTarget(options.pending.columnId)
      : options.getResizerTarget(options.pending.columnId);
  if (!target) {
    return "waiting";
  }
  target.focus();
  return "focused";
}

export function createGridVirtualizers(options: {
  element: HTMLElement;
  getScrollContainer: () => HTMLDivElement | null;
  getEstimatedRowHeight: () => number;
  getOverscanCount: () => number;
  getRowKey: (index: number) => string | number;
  getColumnKey: (index: number) => string | number;
  getColumnWidth: (index: number) => number;
  onChange: () => void;
}): {
  rowVirtualizer: Virtualizer<HTMLDivElement, HTMLTableRowElement>;
  columnVirtualizer: Virtualizer<HTMLDivElement, HTMLTableCellElement>;
} {
  const rowVirtualizer = new Virtualizer<HTMLDivElement, HTMLTableRowElement>({
    count: 0,
    getScrollElement: options.getScrollContainer,
    estimateSize: options.getEstimatedRowHeight,
    scrollToFn: elementScroll,
    observeElementRect,
    observeElementOffset,
    overscan: options.getOverscanCount() ?? 5,
    getItemKey: options.getRowKey,
    enabled: false,
    onChange: options.onChange,
  });
  const columnVirtualizer = new Virtualizer<HTMLDivElement, HTMLTableCellElement>({
    horizontal: true,
    isRtl: false,
    count: 0,
    getScrollElement: options.getScrollContainer,
    estimateSize: options.getColumnWidth,
    scrollToFn: elementScroll,
    observeElementRect,
    observeElementOffset: (instance, cb) =>
      observeElementOffset(instance, (offset, isScrolling) => {
        const rtl = isRtl(options.element);
        if (instance.options.isRtl !== rtl) {
          instance.options.isRtl = rtl;
          const el = instance.scrollElement;
          if (el) {
            cb(el.scrollLeft * (rtl ? -1 : 1), isScrolling);
            return;
          }
        }
        cb(offset, isScrolling);
      }),
    overscan: DEFAULT_COLUMN_OVERSCAN,
    getItemKey: options.getColumnKey,
    enabled: false,
    onChange: options.onChange,
  });
  return { rowVirtualizer, columnVirtualizer };
}

export function isRovingCellMountedInWindow(options: {
  rovingTarget:
    | { kind: "selection"; rowId: string }
    | { kind: "data"; rowId: string; columnId: string }
    | null;
  rowIndexById: ReadonlyMap<string, number>;
  columnIndexById: ReadonlyMap<string, number>;
  colStart: number;
  colEnd: number;
  renderedRows: readonly VioletRenderedRow[];
}): boolean {
  const { rovingTarget, rowIndexById, columnIndexById, colStart, colEnd, renderedRows } = options;
  if (!rovingTarget) {
    return false;
  }
  const rovingColIdx =
    rovingTarget.kind === "data" ? columnIndexById.get(rovingTarget.columnId) : undefined;
  const rovingColMounted =
    rovingTarget.kind !== "data" ||
    (rovingColIdx !== undefined && rovingColIdx >= colStart && rovingColIdx < colEnd);
  const rovingRowIdx = rowIndexById.get(rovingTarget.rowId);
  return Boolean(
    rovingColMounted &&
      rovingRowIdx !== undefined &&
      isRowIndexInWindow(renderedRows, rovingRowIdx),
  );
}

export function applyRenderedWindowToHost(options: {
  host: {
    renderedColumns: VioletPresentedColumn[];
    renderedRows: VioletRenderedRow[];
    horizontalPaddingStart: number;
    horizontalPaddingEnd: number;
    virtualTotalSize: number;
    virtualPaddingStart: number;
    virtualPaddingEnd: number;
    rovingCellMounted: boolean;
  };
  renderedColumns: readonly VioletPresentedColumn[];
  nextRenderedRows: readonly VioletRenderedRow[];
  horizontalPaddingStart: number;
  horizontalPaddingEnd: number;
  virtualTotalSize: number;
  virtualPaddingStart: number;
  virtualPaddingEnd: number;
  getRovingTarget: () =>
    | { kind: "selection"; rowId: string }
    | { kind: "data"; rowId: string; columnId: string }
    | null;
  rowIndexById: ReadonlyMap<string, number>;
  columnIndexById: ReadonlyMap<string, number>;
  colStart: number;
  colEnd: number;
}): boolean {
  const { host } = options;
  patchArraySlidingWindow(host.renderedColumns, options.renderedColumns);
  if (host.horizontalPaddingStart !== options.horizontalPaddingStart) {
    host.horizontalPaddingStart = options.horizontalPaddingStart;
  }
  if (host.horizontalPaddingEnd !== options.horizontalPaddingEnd) {
    host.horizontalPaddingEnd = options.horizontalPaddingEnd;
  }
  if (host.virtualTotalSize !== options.virtualTotalSize) {
    host.virtualTotalSize = options.virtualTotalSize;
  }
  const didSpliceRenderedRows = patchArraySlidingWindow(
    host.renderedRows,
    options.nextRenderedRows,
  );
  if (host.virtualPaddingStart !== options.virtualPaddingStart) {
    host.virtualPaddingStart = options.virtualPaddingStart;
  }
  if (host.virtualPaddingEnd !== options.virtualPaddingEnd) {
    host.virtualPaddingEnd = options.virtualPaddingEnd;
  }
  const nextRovingMounted = isRovingCellMountedInWindow({
    rovingTarget: options.getRovingTarget(),
    rowIndexById: options.rowIndexById,
    columnIndexById: options.columnIndexById,
    colStart: options.colStart,
    colEnd: options.colEnd,
    renderedRows: options.nextRenderedRows,
  });
  if (host.rovingCellMounted !== nextRovingMounted) {
    host.rovingCellMounted = nextRovingMounted;
  }
  return didSpliceRenderedRows;
}

export function applyLiveColumnMetricWidthChange(options: {
  columnMetrics: FixedColumnWidthMetrics | null;
  columnIndexById: ReadonlyMap<string, number>;
  columnId: string;
  width: string | undefined;
  rootFontSizePx: number;
  columnVirtualizer: Virtualizer<HTMLDivElement, HTMLTableCellElement>;
  syncColumnVirtualizerOptions: () => void;
  syncRenderedRows: () => void;
}): void {
  if (!options.columnMetrics) return;
  const colIndex = options.columnIndexById.get(options.columnId);
  if (colIndex === undefined) return;
  const parsedPx = options.width
    ? parseCssFixedLengthPx(options.width, options.rootFontSizePx)
    : null;
  if (parsedPx !== null) {
    if (updateColumnMetricWidth(options.columnMetrics, colIndex, parsedPx)) {
      options.columnVirtualizer.measure();
      options.syncRenderedRows();
    }
  } else {
    options.syncColumnVirtualizerOptions();
    options.syncRenderedRows();
  }
}

export function syncRowVirtualizerAndMeasure(options: {
  rowVirtualizer: Virtualizer<HTMLDivElement, HTMLTableRowElement>;
  updateOptions: {
    count: number;
    estimateSize: () => number;
    overscan: number;
    enabled: boolean;
    getItemKey: (index: number) => string | number;
  };
  syncColumnVirtualizerOptions: () => void;
  syncRenderedRows: () => void;
}): void {
  options.rowVirtualizer.setOptions({
    ...options.rowVirtualizer.options,
    ...options.updateOptions,
  });
  options.rowVirtualizer._willUpdate();
  options.rowVirtualizer.measure();
  options.syncColumnVirtualizerOptions();
  options.syncRenderedRows();
}
