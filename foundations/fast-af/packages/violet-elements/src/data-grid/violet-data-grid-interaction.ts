import {
  resolveCellPartText as composeCellPartText,
  isCellSelected as computeIsCellSelected,
  isFillPreviewCell as computeIsFillPreviewCell,
  rangeEdgeForCell as computeRangeEdgeForCell,
} from "./violet-data-grid-cell-state";
import type {
  VioletDataGridBounds,
  VioletDataGridCellLocation,
  VioletDataGridCellRange,
  VioletInteractionSnapshot,
  VioletPresentedCell,
  VioletPresentedColumn,
  VioletPresentedRow,
  VioletRenderedRow,
} from "./violet-data-grid-types";

export function buildInteractionSnapshot(input: {
  isCellMode: boolean;
  selectionBounds: VioletInteractionSnapshot["selectionBounds"];
  fillPreviewBounds: VioletInteractionSnapshot["fillPreviewBounds"];
  fillSourceBounds: VioletInteractionSnapshot["fillSourceBounds"];
  hasCellSelection: boolean;
  activeCell: VioletInteractionSnapshot["activeCell"];
  editingCell: VioletInteractionSnapshot["editingCell"];
  rovingDataTarget: VioletInteractionSnapshot["rovingDataTarget"];
  rangeBounds: VioletInteractionSnapshot["selectionBounds"];
  fillCandidate: VioletInteractionSnapshot["fillHandleLocation"];
  presentedColumns: readonly { source: { editable?: boolean } }[];
  hasRows: boolean;
  activeCellDescribedBy: string | null;
}): VioletInteractionSnapshot {
  let hasEditableFillSource = false;
  if (
    input.rangeBounds &&
    input.rangeBounds.rowStart <= input.rangeBounds.rowEnd &&
    input.hasRows
  ) {
    for (let c = input.rangeBounds.columnStart; c <= input.rangeBounds.columnEnd; c += 1) {
      if (input.presentedColumns[c]?.source.editable) {
        hasEditableFillSource = true;
        break;
      }
    }
  }
  return {
    selectionBounds: input.selectionBounds,
    fillPreviewBounds: input.fillPreviewBounds,
    fillSourceBounds: input.fillSourceBounds,
    hasCellSelection: input.isCellMode && input.hasCellSelection,
    activeCell: input.isCellMode ? input.activeCell : null,
    editingCell: input.isCellMode ? input.editingCell : null,
    rovingDataTarget: input.rovingDataTarget,
    fillHandleLocation: hasEditableFillSource ? input.fillCandidate : null,
    activeCellDescribedBy: input.isCellMode ? input.activeCellDescribedBy : null,
  };
}

/**
 * Returns true only when `row` intersects any active, editing, selected,
 * fill-preview, roving-tabindex, or fill-handle state in `snapshot`.
 * Rows outside all of those reuse their base presented row with zero cell cloning.
 */
export function rowNeedsInteractionDecoration(
  rowId: string,
  rowIndex: number,
  snapshot: VioletInteractionSnapshot,
): boolean {
  if (snapshot.hasCellSelection) {
    return true;
  }
  if (
    snapshot.activeCell?.rowId === rowId ||
    snapshot.editingCell?.rowId === rowId ||
    snapshot.rovingDataTarget?.rowId === rowId ||
    snapshot.fillHandleLocation?.rowId === rowId
  ) {
    return true;
  }
  if (
    snapshot.selectionBounds !== null &&
    rowIndex >= snapshot.selectionBounds.rowStart &&
    rowIndex <= snapshot.selectionBounds.rowEnd
  ) {
    return true;
  }
  if (
    snapshot.fillPreviewBounds !== null &&
    rowIndex >= snapshot.fillPreviewBounds.rowStart &&
    rowIndex <= snapshot.fillPreviewBounds.rowEnd
  ) {
    return true;
  }
  return false;
}

export function decorateRowCellsRangeForInteraction(
  rowId: string,
  baseCells: readonly VioletPresentedCell[],
  startColumnIndex: number,
  rowIndex: number,
  snapshot: VioletInteractionSnapshot,
  options: {
    editingValue: string;
    editingError: string;
    editingHintFor: (cell: VioletPresentedCell) => string;
    editingHintIdFor: (rowId: string, columnId: string) => string;
    previousCellsByColId?: Map<string, VioletPresentedCell> | null;
  },
): VioletPresentedCell[] {
  const {
    activeCell,
    editingCell,
    rovingDataTarget,
    fillHandleLocation,
    selectionBounds,
    fillPreviewBounds,
    fillSourceBounds,
    hasCellSelection,
    activeCellDescribedBy,
  } = snapshot;
  const activeColumnId = activeCell?.rowId === rowId ? activeCell.columnId : null;
  const editingColumnId = editingCell?.rowId === rowId ? editingCell.columnId : null;
  const rovingColumnId = rovingDataTarget?.rowId === rowId ? rovingDataTarget.columnId : null;
  const fillHandleColumnId =
    fillHandleLocation?.rowId === rowId ? fillHandleLocation.columnId : null;
  const rowInSelection =
    selectionBounds !== null &&
    rowIndex >= selectionBounds.rowStart &&
    rowIndex <= selectionBounds.rowEnd;
  const rowInFillPreview =
    fillPreviewBounds !== null &&
    rowIndex >= fillPreviewBounds.rowStart &&
    rowIndex <= fillPreviewBounds.rowEnd;

  return baseCells.map((cell, offset) => {
    const columnIndex = startColumnIndex + offset;
    const columnId = cell.columnId;
    const active = activeColumnId === columnId;
    const editing = editingColumnId === columnId;
    const isRoving = rovingColumnId === columnId;
    const showFillHandle = fillHandleColumnId === columnId;
    const indices = rowInSelection || rowInFillPreview ? { rowIndex, columnIndex } : null;
    const selected =
      rowInSelection && indices ? computeIsCellSelected(selectionBounds, indices) : false;
    const rangeEdge =
      rowInSelection && indices ? computeRangeEdgeForCell(selectionBounds, indices) : "";
    const fillPreview =
      rowInFillPreview && indices
        ? computeIsFillPreviewCell(fillPreviewBounds, fillSourceBounds, indices)
        : false;
    const ariaSelected = selected ? "true" : hasCellSelection ? "false" : null;

    if (
      !active &&
      !editing &&
      !isRoving &&
      !showFillHandle &&
      !selected &&
      !fillPreview &&
      ariaSelected === cell.ariaSelected
    ) {
      return cell;
    }

    const previousDecorated = options.previousCellsByColId?.get(columnId);
    if (previousDecorated) {
      return previousDecorated;
    }

    const editingHint = editing && !options.editingError ? options.editingHintFor(cell) : "";
    const hasRichBody = editing || cell.editor === "checkbox" || Boolean(cell.cellTemplate);

    return {
      ...cell,
      active,
      selected,
      fillPreview,
      rangeEdge,
      editing,
      showFillHandle,
      hasRichBody,
      isPlainTextCell: !hasRichBody,
      tabIndex: isRoving ? "0" : "-1",
      ariaSelected,
      ariaDescribedBy: active ? activeCellDescribedBy : null,
      editValue: editing ? options.editingValue : "",
      editingError: editing ? options.editingError : "",
      editingHint,
      editingHintId: editingHint ? options.editingHintIdFor(cell.rowId, columnId) : "",
      resolvedCellPartText: composeCellPartText(cell.cellPartText, {
        selected,
        rangeEdge,
        fillPreview,
        active,
        editing,
      }),
    };
  });
}

export function decorateRowCellsForInteraction<RowData>(
  row: VioletPresentedRow<RowData>,
  baseCells: VioletPresentedCell[],
  rowIndex: number,
  snapshot: VioletInteractionSnapshot,
  options: {
    editingValue: string;
    editingError: string;
    editingHintFor: (cell: VioletPresentedCell) => string;
    editingHintIdFor: (rowId: string, columnId: string) => string;
  },
): VioletPresentedRow<RowData> {
  return {
    id: row.id,
    label: row.label,
    data: row.data,
    cells: decorateRowCellsRangeForInteraction(row.id, baseCells, 0, rowIndex, snapshot, options),
  };
}

/**
 * Minimal-diff sliding-window splice for observable arrays (`renderedRows`,
 * `renderedColumns`, and per-row `cells`) so scrolling vertically or horizontally
 * only splices entering/leaving edges and leaves overlapping views untouched in DOM.
 */
export function patchArraySlidingWindow<T>(current: T[], next: readonly T[]): boolean {
  const curLen = current.length;
  const nextLen = next.length;

  // Find longest matching prefix
  let prefix = 0;
  const minLen = Math.min(curLen, nextLen);
  while (prefix < minLen && current[prefix] === next[prefix]) {
    prefix += 1;
  }
  if (prefix === curLen && prefix === nextLen) {
    return false;
  }

  // Find longest matching suffix (without overlapping prefix)
  let curEnd = curLen - 1;
  let nextEnd = nextLen - 1;
  while (curEnd >= prefix && nextEnd >= prefix && current[curEnd] === next[nextEnd]) {
    curEnd -= 1;
    nextEnd -= 1;
  }

  // Sliding window shifted forward or backward with overlap: emit edge splices
  // so repeat.ts preserves overlapping DOM nodes and recycles removed views.
  if (prefix === 0 && curEnd === curLen - 1 && curLen > 0 && nextLen > 0) {
    const shiftDown = current.indexOf(next[0]);
    if (shiftDown > 0) {
      let overlap = 0;
      while (
        shiftDown + overlap < curLen &&
        overlap < nextLen &&
        current[shiftDown + overlap] === next[overlap]
      ) {
        overlap += 1;
      }
      if (overlap >= 2) {
        current.splice(0, shiftDown);
        const tailDelete = current.length - overlap;
        const tailInsert = next.slice(overlap);
        if (tailDelete > 0 || tailInsert.length > 0) {
          current.splice(overlap, tailDelete, ...tailInsert);
        }
        return true;
      }
    }

    const shiftUp = next.indexOf(current[0]);
    if (shiftUp > 0) {
      let overlap = 0;
      while (
        overlap < curLen &&
        shiftUp + overlap < nextLen &&
        current[overlap] === next[shiftUp + overlap]
      ) {
        overlap += 1;
      }
      if (overlap >= 2) {
        const tailDelete = curLen - overlap;
        if (tailDelete > 0) {
          current.splice(overlap, tailDelete);
        }
        current.splice(0, 0, ...next.slice(0, shiftUp));
        const afterEnd = shiftUp + overlap;
        if (afterEnd < nextLen) {
          current.push(...next.slice(afterEnd));
        }
        return true;
      }
    }
  }

  const deleteCount = curEnd - prefix + 1;
  const toInsert = next.slice(prefix, nextEnd + 1);
  current.splice(prefix, deleteCount, ...toInsert);
  return true;
}

export const patchRenderedRows: (
  current: VioletRenderedRow[],
  next: readonly VioletRenderedRow[],
) => boolean = patchArraySlidingWindow;

export function decorateRowWithInteractionCache<RowData>(options: {
  row: VioletPresentedRow<RowData>;
  rowIndex: number;
  snapshot: VioletInteractionSnapshot;
  focusMode: string;
  interactionRevision: number;
  cache: WeakMap<VioletPresentedRow, { interactionRevision: number; row: VioletPresentedRow }>;
  baseCellsFor: (row: VioletPresentedRow<RowData>) => VioletPresentedCell[];
  editingValue: string;
  editingError: string;
  editingHintFor: (cell: VioletPresentedCell) => string;
  editingHintIdFor: (rowId: string, columnId: string) => string;
}): VioletPresentedRow<RowData> {
  if (
    options.focusMode !== "cell" ||
    !rowNeedsInteractionDecoration(options.row.id, options.rowIndex, options.snapshot)
  ) {
    return options.row;
  }

  const cached = options.cache.get(options.row as VioletPresentedRow);
  if (cached && cached.interactionRevision === options.interactionRevision) {
    return cached.row as VioletPresentedRow<RowData>;
  }

  const decoratedRow = decorateRowCellsForInteraction(
    options.row,
    options.baseCellsFor(options.row),
    options.rowIndex,
    options.snapshot,
    {
      editingValue: options.editingValue,
      editingError: options.editingError,
      editingHintFor: options.editingHintFor,
      editingHintIdFor: options.editingHintIdFor,
    },
  );
  options.cache.set(options.row as VioletPresentedRow, {
    interactionRevision: options.interactionRevision,
    row: decoratedRow as VioletPresentedRow,
  });
  return decoratedRow;
}

export function computeGridInteractionSnapshot(options: {
  focusMode: string;
  selectionBounds: VioletDataGridBounds | null;
  rovingTarget:
    | { kind: "selection"; rowId: string }
    | { kind: "data"; rowId: string; columnId: string }
    | null;
  fillRange: VioletDataGridCellRange | null;
  fillPreview: VioletDataGridCellRange | null;
  fillSessionSourceRange: VioletDataGridCellRange | null;
  currentFillSourceBounds: () => VioletDataGridBounds | null;
  boundsForRange: (range: VioletDataGridCellRange | null) => VioletDataGridBounds | null;
  locationForIndices: (rowIndex: number, columnIndex: number) => VioletDataGridCellLocation | null;
  hasCellSelection: boolean;
  activeCell: VioletDataGridCellLocation | null;
  focusedSelectionRowId: string | null;
  editingCell: VioletDataGridCellLocation | null;
  presentedColumns: readonly VioletPresentedColumn[];
  hasRows: boolean;
  activeCellDescribeId: string;
  activeCellDescribeText: string;
}): VioletInteractionSnapshot {
  const isCellMode = options.focusMode === "cell";
  const rangeBounds = options.fillRange ? options.boundsForRange(options.fillRange) : null;
  const fillBounds = options.fillRange ? (options.selectionBounds ?? rangeBounds) : null;
  return buildInteractionSnapshot({
    isCellMode,
    selectionBounds: options.selectionBounds,
    fillPreviewBounds: options.fillPreview ? options.boundsForRange(options.fillPreview) : null,
    fillSourceBounds: options.fillSessionSourceRange
      ? options.boundsForRange(options.fillSessionSourceRange)
      : options.currentFillSourceBounds(),
    hasCellSelection: options.hasCellSelection,
    activeCell: options.focusedSelectionRowId ? null : options.activeCell,
    editingCell: options.editingCell,
    rovingDataTarget:
      options.rovingTarget?.kind === "data"
        ? { rowId: options.rovingTarget.rowId, columnId: options.rovingTarget.columnId }
        : null,
    rangeBounds,
    fillCandidate: fillBounds
      ? options.locationForIndices(fillBounds.rowEnd, fillBounds.columnEnd)
      : null,
    presentedColumns: options.presentedColumns,
    hasRows: options.hasRows,
    activeCellDescribedBy: options.activeCellDescribeText ? options.activeCellDescribeId : null,
  });
}
