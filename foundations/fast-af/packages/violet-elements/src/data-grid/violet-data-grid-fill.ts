import { isRtl } from "../foundations/violet-direction";
import type { VioletDataGrid } from "./violet-data-grid";

export { buildPasteChanges } from "./violet-data-grid-clipboard";

import {
  computeLogicalBoundsRect,
  type FixedColumnWidthMetrics,
} from "./violet-data-grid-column-virtualization";
import { preferredAxisForPoint, rectFromCellPair } from "./violet-data-grid-geometry";
import {
  cellElementForLocationInShadow,
  clearedFillSession,
  isFillPointerEventForSession,
  locationFromPointInShadow,
  nearestLocationForPointInShadow,
  releasePointerCaptureSafe,
  setPointerCaptureSafe,
  beginFillDrag as startFillDragSession,
  type VioletDataGridFillSession,
} from "./violet-data-grid-pointer";
import {
  locationForIndices as selectionLocationForIndices,
  rangeFromBounds as selectionRangeFromBounds,
  type VioletDataGridBoundsLike,
  type VioletDataGridIdLike,
} from "./violet-data-grid-selection";
import type {
  VioletDataGridBounds,
  VioletDataGridCellLocation,
  VioletDataGridCellRange,
  VioletDataGridChangeDetail,
  VioletDataGridFillDetail,
  VioletDataGridFillDirection,
  VioletPresentedCell,
} from "./violet-data-grid-types";
import {
  normalizedEditingValue as normalizeEditingValue,
  resolveNormalizedValue,
} from "./violet-data-grid-values";

export interface VioletDataGridMatrixCellLike {
  editable: boolean;
  editor?: string;
  rawValue?: unknown;
  text: string;
}

export interface VioletDataGridMatrixRowLike<
  CellLike extends VioletDataGridMatrixCellLike = VioletDataGridMatrixCellLike,
> extends VioletDataGridIdLike {
  cells: CellLike[];
}

export interface VioletDataGridMatrixChangeLike {
  rowId: string;
  columnId: string;
  value: unknown;
}

export function hasEditableCellsInBounds<CellLike extends VioletDataGridMatrixCellLike>(
  rows: VioletDataGridMatrixRowLike<CellLike>[],
  bounds: VioletDataGridBoundsLike | null,
): boolean {
  if (!bounds) {
    return false;
  }

  for (let rowIndex = bounds.rowStart; rowIndex <= bounds.rowEnd; rowIndex += 1) {
    const row = rows[rowIndex];
    if (!row) {
      continue;
    }

    for (let columnIndex = bounds.columnStart; columnIndex <= bounds.columnEnd; columnIndex += 1) {
      if (row.cells[columnIndex]?.editable) {
        return true;
      }
    }
  }

  return false;
}

export function isEditableStrip<CellLike extends VioletDataGridMatrixCellLike>(
  rows: VioletDataGridMatrixRowLike<CellLike>[],
  rowStart: number,
  rowEnd: number,
  columnStart: number,
  columnEnd: number,
): boolean {
  for (let rowIndex = rowStart; rowIndex <= rowEnd; rowIndex += 1) {
    const row = rows[rowIndex];
    if (!row) {
      return false;
    }

    for (let columnIndex = columnStart; columnIndex <= columnEnd; columnIndex += 1) {
      if (!row.cells[columnIndex]?.editable) {
        return false;
      }
    }
  }

  return true;
}

export function clampFillBoundsToEditableTargets<CellLike extends VioletDataGridMatrixCellLike>(
  rows: VioletDataGridMatrixRowLike<CellLike>[],
  expandedBounds: VioletDataGridBoundsLike,
  sourceBounds: VioletDataGridBoundsLike,
): VioletDataGridBoundsLike {
  const clamped = { ...sourceBounds };

  for (
    let rowIndex = sourceBounds.rowStart - 1;
    rowIndex >= expandedBounds.rowStart;
    rowIndex -= 1
  ) {
    if (!isEditableStrip(rows, rowIndex, rowIndex, clamped.columnStart, clamped.columnEnd)) {
      break;
    }

    clamped.rowStart = rowIndex;
  }

  for (let rowIndex = sourceBounds.rowEnd + 1; rowIndex <= expandedBounds.rowEnd; rowIndex += 1) {
    if (!isEditableStrip(rows, rowIndex, rowIndex, clamped.columnStart, clamped.columnEnd)) {
      break;
    }

    clamped.rowEnd = rowIndex;
  }

  for (
    let columnIndex = sourceBounds.columnStart - 1;
    columnIndex >= expandedBounds.columnStart;
    columnIndex -= 1
  ) {
    if (!isEditableStrip(rows, clamped.rowStart, clamped.rowEnd, columnIndex, columnIndex)) {
      break;
    }

    clamped.columnStart = columnIndex;
  }

  for (
    let columnIndex = sourceBounds.columnEnd + 1;
    columnIndex <= expandedBounds.columnEnd;
    columnIndex += 1
  ) {
    if (!isEditableStrip(rows, clamped.rowStart, clamped.rowEnd, columnIndex, columnIndex)) {
      break;
    }

    clamped.columnEnd = columnIndex;
  }

  return clamped;
}

/** Modulo that stays in [0, divisor) for negative offsets (upward/leftward fills). */
function positiveModulo(value: number, divisor: number): number {
  return ((value % divisor) + divisor) % divisor;
}

export function buildFillChanges<CellLike extends VioletDataGridMatrixCellLike>(options: {
  rows: VioletDataGridMatrixRowLike<CellLike>[];
  columns: VioletDataGridIdLike[];
  sourceBounds: VioletDataGridBoundsLike;
  targetBounds: VioletDataGridBoundsLike;
  normalizeValue: (cell: CellLike, value: string) => unknown;
}): VioletDataGridMatrixChangeLike[] {
  const { rows, columns, sourceBounds, targetBounds, normalizeValue } = options;

  const sourceHeight = sourceBounds.rowEnd - sourceBounds.rowStart + 1;
  const sourceWidth = sourceBounds.columnEnd - sourceBounds.columnStart + 1;
  const changes: VioletDataGridMatrixChangeLike[] = [];

  for (let rowIndex = targetBounds.rowStart; rowIndex <= targetBounds.rowEnd; rowIndex += 1) {
    for (
      let columnIndex = targetBounds.columnStart;
      columnIndex <= targetBounds.columnEnd;
      columnIndex += 1
    ) {
      const inSource =
        rowIndex >= sourceBounds.rowStart &&
        rowIndex <= sourceBounds.rowEnd &&
        columnIndex >= sourceBounds.columnStart &&
        columnIndex <= sourceBounds.columnEnd;

      if (inSource) {
        continue;
      }

      const targetRow = rows[rowIndex];
      const targetColumn = columns[columnIndex];
      const targetCell = targetRow?.cells[columnIndex];
      if (!targetRow || !targetColumn || !targetCell?.editable) {
        continue;
      }

      const sourceRowIndex =
        sourceBounds.rowStart + positiveModulo(rowIndex - sourceBounds.rowStart, sourceHeight);
      const sourceColumnIndex =
        sourceBounds.columnStart +
        positiveModulo(columnIndex - sourceBounds.columnStart, sourceWidth);
      const sourceCell = rows[sourceRowIndex]?.cells[sourceColumnIndex];
      if (!sourceCell) {
        continue;
      }

      let value: unknown = sourceCell.rawValue ?? sourceCell.text;
      if (targetCell.editor === "number") {
        const text = String(value ?? "");
        const result = resolveNormalizedValue(() => normalizeValue(targetCell, text));
        if (!result.valid) continue;
        value = result.value;
      }
      changes.push({
        rowId: targetRow.id,
        columnId: targetColumn.id,
        value,
      });
    }
  }

  return changes;
}

export function resolveFillStepIndices(
  sourceBounds: VioletDataGridBoundsLike,
  direction: "up" | "down" | "left" | "right",
  steps: number,
  lastRow: number,
  lastColumn: number,
): { rowIndex: number; columnIndex: number } {
  const rowIndex =
    direction === "down"
      ? Math.min(lastRow, sourceBounds.rowEnd + steps)
      : direction === "up"
        ? Math.max(0, sourceBounds.rowStart - steps)
        : sourceBounds.rowEnd;
  const columnIndex =
    direction === "right"
      ? Math.min(lastColumn, sourceBounds.columnEnd + steps)
      : direction === "left"
        ? Math.max(0, sourceBounds.columnStart - steps)
        : sourceBounds.columnEnd;
  return { rowIndex, columnIndex };
}

export function resolveFillTargetLocationForPoint<Location>(options: {
  clientX: number;
  clientY: number;
  sourceBounds: VioletDataGridBoundsLike | null;
  locationFromPoint: (clientX: number, clientY: number) => Location | null;
  locationWithinBounds: (location: Location, bounds: VioletDataGridBoundsLike) => boolean;
  preferredAxisForPoint: (
    clientX: number,
    clientY: number,
    bounds: VioletDataGridBoundsLike,
  ) => "horizontal" | "vertical" | null;
  nearestLocationForPoint: (
    clientX: number,
    clientY: number,
    predicate?: (location: Location) => boolean,
  ) => Location | null;
  cellIndicesFor: (location: Location) => { rowIndex: number; columnIndex: number } | null;
}): Location | null {
  const {
    clientX,
    clientY,
    sourceBounds,
    locationFromPoint,
    locationWithinBounds,
    preferredAxisForPoint,
    nearestLocationForPoint,
    cellIndicesFor,
  } = options;
  const direct = locationFromPoint(clientX, clientY);
  if (direct && (!sourceBounds || !locationWithinBounds(direct, sourceBounds))) {
    return direct;
  }

  const preferredAxis = sourceBounds ? preferredAxisForPoint(clientX, clientY, sourceBounds) : null;

  if (preferredAxis) {
    const axisAlignedLocation = nearestLocationForPoint(clientX, clientY, (location) => {
      if (sourceBounds && locationWithinBounds(location, sourceBounds)) {
        return false;
      }
      const indices = cellIndicesFor(location);
      if (!indices || !sourceBounds) {
        return true;
      }
      if (preferredAxis === "horizontal") {
        return indices.rowIndex >= sourceBounds.rowStart && indices.rowIndex <= sourceBounds.rowEnd;
      }
      return (
        indices.columnIndex >= sourceBounds.columnStart &&
        indices.columnIndex <= sourceBounds.columnEnd
      );
    });

    if (axisAlignedLocation) {
      return axisAlignedLocation;
    }
  }

  return nearestLocationForPoint(clientX, clientY, (location) =>
    sourceBounds ? !locationWithinBounds(location, sourceBounds) : true,
  );
}

export interface FillControllerDeps {
  getScrollContainer(): HTMLDivElement | null;
  getColumnMetrics(): FixedColumnWidthMetrics | null;
  getSelectionColumnWidthPx(): number;
  headerCellElement(columnId: string): HTMLTableCellElement | null;
  boundsForRange(range: VioletDataGridCellRange | null): VioletDataGridBounds | null;
  normalizedCellSelection(): VioletDataGridBounds | null;
  visualSelectionBounds(): VioletDataGridBounds | null;
  cellIndicesFor(
    location: VioletDataGridCellLocation,
  ): { rowIndex: number; columnIndex: number } | null;
  locationWithinBounds(location: VioletDataGridCellLocation, bounds: VioletDataGridBounds): boolean;
  createCellSelection(
    anchor: VioletDataGridCellLocation,
    focus: VioletDataGridCellLocation,
  ): VioletDataGridCellRange | null;
  focusActiveCell(options?: { preventScroll?: boolean }): boolean;
  setSuppressNextGridClick(suppress: boolean): void;
  rowStartOffset(idx: number): number;
  rowEndOffset(idx: number): number;
}

export class VioletDataGridFillController {
  readonly #grid: VioletDataGrid;
  readonly #deps: FillControllerDeps;
  #fillSession: VioletDataGridFillSession<VioletDataGridCellRange> = clearedFillSession();

  public constructor(grid: VioletDataGrid, deps: FillControllerDeps) {
    this.#grid = grid;
    this.#deps = deps;
  }

  public get sessionSourceRange(): VioletDataGridCellRange | null {
    return this.#fillSession.sourceRange;
  }

  public isFillPointerEvent(pointerId: number): boolean {
    return isFillPointerEventForSession(this.#fillSession, pointerId);
  }

  public fillSelection(
    direction: VioletDataGridFillDirection,
    count = 1,
  ): VioletDataGridFillDetail | null {
    const ranges = this.#fillSelectionRanges(direction, count);
    const detail = ranges ? this.#fillDetailFor(ranges.source, ranges.target) : null;
    if (detail) {
      this.#grid.$emit("cell-fill", detail);
      this.#grid.cellSelection = this.#deps.createCellSelection(
        detail.target.anchor,
        detail.target.focus,
      );
    }
    return detail;
  }

  public canFillSelection(direction: VioletDataGridFillDirection): boolean {
    return this.#fillSelectionRanges(direction, 1) !== null;
  }

  public handleFillAction(direction: VioletDataGridFillDirection): void {
    const detail = this.fillSelection(direction);
    if (detail) {
      const end = this.#deps.cellIndicesFor(detail.target.focus);
      const destination = end
        ? `row ${end.rowIndex + 1}, column ${this.#grid.presentedColumns[end.columnIndex]?.label ?? detail.target.focus.columnId}`
        : `row ${detail.target.focus.rowId}, column ${detail.target.focus.columnId}`;
      this.#grid.fillAnnouncement = `Filled ${detail.changes.length} cell${detail.changes.length === 1 ? "" : "s"} ${direction}. Selection ends at ${destination}.`;
    }
  }

  public currentFillSourceRange(): VioletDataGridCellRange | null {
    if (this.#grid.focusedSelectionRowId !== null) {
      return null;
    }
    const selection = this.#deps.normalizedCellSelection();
    if (selection) {
      return this.#rangeFromBounds(selection);
    }

    return this.#grid.activeCell
      ? { anchor: this.#grid.activeCell, focus: this.#grid.activeCell }
      : null;
  }

  public currentFillSourceBounds(): VioletDataGridBounds | null {
    const range = this.currentFillSourceRange();
    return range ? this.#deps.boundsForRange(range) : null;
  }

  public shouldShowFillHandleForCell(rowId: string, columnId: string): boolean {
    if (this.#grid.focusMode !== "cell" || this.#grid.noFill) {
      return false;
    }

    const range = this.currentFillSourceRange();
    if (!range) {
      return false;
    }

    const bounds = this.#deps.visualSelectionBounds() ?? this.#deps.boundsForRange(range);
    const location = bounds ? this.#locationForIndices(bounds.rowEnd, bounds.columnEnd) : null;
    if (!location || location.rowId !== rowId || location.columnId !== columnId) {
      return false;
    }

    return this.#hasEditableCellsInRange(range);
  }

  public beginFillDrag(event: PointerEvent): void {
    const sourceRange = this.currentFillSourceRange();
    if (!sourceRange || !this.#hasEditableCellsInRange(sourceRange)) {
      return;
    }

    const session = startFillDragSession(event.pointerId, sourceRange);
    if (!session) {
      return;
    }

    this.#fillSession = session;
    this.#grid.fillPreview = null;
    this.#deps.focusActiveCell({ preventScroll: true });
    setPointerCaptureSafe(this.#deps.getScrollContainer(), event.pointerId);
    event.preventDefault();
  }

  public handleFillPointerMove(event: PointerEvent): void {
    const sourceRange = this.#fillSession.sourceRange;
    if (!sourceRange) {
      return;
    }

    const sourceBounds = this.#deps.boundsForRange(sourceRange);
    const location = this.#fillTargetLocationForPoint(event.clientX, event.clientY, sourceBounds);
    this.#grid.fillPreview = location
      ? this.#fillPreviewRangeForLocation(location, sourceRange)
      : null;
  }

  public handleFillPointerUp(): void {
    const detail = this.#fillDetailForPreview();
    const previewRange = detail?.target ?? this.#grid.fillPreview;

    if (detail) {
      this.#grid.$emit("cell-fill", detail);
    }

    this.endFillDrag(true);

    if (!previewRange) {
      return;
    }

    this.#grid.cellSelection = this.#deps.createCellSelection(
      previewRange.anchor,
      previewRange.focus,
    );
  }

  public endFillDrag(suppressNextClick: boolean): void {
    releasePointerCaptureSafe(this.#deps.getScrollContainer(), this.#fillSession.pointerId);
    this.#deps.setSuppressNextGridClick(suppressNextClick);
    this.#fillSession = clearedFillSession();
    this.#grid.fillPreview = null;
  }

  #hasEditableCellsInRange(range: VioletDataGridCellRange | null): boolean {
    return hasEditableCellsInBounds(this.#grid.presentedRows, this.#deps.boundsForRange(range));
  }

  #rangeFromBounds(bounds: VioletDataGridBounds): VioletDataGridCellRange | null {
    return selectionRangeFromBounds(
      this.#grid.presentedRows,
      this.#grid.presentedColumns,
      bounds,
    ) as VioletDataGridCellRange | null;
  }

  #locationForIndices(rowIndex: number, columnIndex: number): VioletDataGridCellLocation | null {
    return selectionLocationForIndices(
      this.#grid.presentedRows,
      this.#grid.presentedColumns,
      rowIndex,
      columnIndex,
    ) as VioletDataGridCellLocation | null;
  }

  #fillSelectionRanges(
    direction: VioletDataGridFillDirection,
    count: number,
  ): {
    source: VioletDataGridCellRange;
    target: VioletDataGridCellRange;
  } | null {
    if (this.#grid.focusMode !== "cell" || this.#grid.editingCell) {
      return null;
    }

    const source = this.currentFillSourceRange();
    const sourceBounds = this.#deps.boundsForRange(source);
    const steps = Math.floor(count);
    if (!source || !sourceBounds || !(steps >= 1) || !this.#hasEditableCellsInRange(source)) {
      return null;
    }

    const { rowIndex, columnIndex } = resolveFillStepIndices(
      sourceBounds,
      direction,
      steps,
      this.#grid.presentedRows.length - 1,
      this.#grid.presentedColumns.length - 1,
    );
    const location = this.#locationForIndices(rowIndex, columnIndex);
    const target = location ? this.#fillPreviewRangeForLocation(location, source) : null;
    if (!target) {
      return null;
    }

    const targetBounds = this.#deps.boundsForRange(target);
    if (
      !targetBounds ||
      (targetBounds.rowStart === sourceBounds.rowStart &&
        targetBounds.rowEnd === sourceBounds.rowEnd &&
        targetBounds.columnStart === sourceBounds.columnStart &&
        targetBounds.columnEnd === sourceBounds.columnEnd)
    ) {
      return null;
    }
    return { source, target };
  }

  #fillPreviewRangeForLocation(
    location: VioletDataGridCellLocation,
    sourceRange: VioletDataGridCellRange,
  ): VioletDataGridCellRange | null {
    const sourceBounds = this.#deps.boundsForRange(sourceRange);
    const targetIndices = this.#deps.cellIndicesFor(location);
    if (!sourceBounds || !targetIndices) {
      return null;
    }

    const expandedBounds = {
      rowStart: Math.min(sourceBounds.rowStart, targetIndices.rowIndex),
      rowEnd: Math.max(sourceBounds.rowEnd, targetIndices.rowIndex),
      columnStart: Math.min(sourceBounds.columnStart, targetIndices.columnIndex),
      columnEnd: Math.max(sourceBounds.columnEnd, targetIndices.columnIndex),
    };
    const clampedBounds = clampFillBoundsToEditableTargets(
      this.#grid.presentedRows,
      expandedBounds,
      sourceBounds,
    );

    if (
      clampedBounds.rowStart === sourceBounds.rowStart &&
      clampedBounds.rowEnd === sourceBounds.rowEnd &&
      clampedBounds.columnStart === sourceBounds.columnStart &&
      clampedBounds.columnEnd === sourceBounds.columnEnd
    ) {
      return null;
    }

    return this.#rangeFromBounds(clampedBounds);
  }

  #fillTargetLocationForPoint(
    clientX: number,
    clientY: number,
    sourceBounds: VioletDataGridBounds | null,
  ): VioletDataGridCellLocation | null {
    return resolveFillTargetLocationForPoint({
      clientX,
      clientY,
      sourceBounds,
      locationFromPoint: (x, y) => locationFromPointInShadow(this.#grid.shadowRoot, x, y),
      locationWithinBounds: (loc, bounds) => this.#deps.locationWithinBounds(loc, bounds),
      preferredAxisForPoint: (x, y, bounds) =>
        preferredAxisForPoint(x, y, this.#rectForBounds(bounds)),
      nearestLocationForPoint: (x, y, pred) =>
        nearestLocationForPointInShadow(this.#grid.shadowRoot, x, y, pred),
      cellIndicesFor: (loc) => this.#deps.cellIndicesFor(loc),
    });
  }

  #rectForBounds(bounds: VioletDataGridBounds): DOMRect | null {
    const start = this.#locationForIndices(bounds.rowStart, bounds.columnStart);
    const end = this.#locationForIndices(bounds.rowEnd, bounds.columnEnd);
    const startCell = cellElementForLocationInShadow(this.#grid.shadowRoot, start);
    const endCell = cellElementForLocationInShadow(this.#grid.shadowRoot, end);
    const pairRect = rectFromCellPair(startCell, endCell);
    if (pairRect) {
      return pairRect;
    }
    const scrollContainer = this.#deps.getScrollContainer();
    const headerHeightPx =
      this.#grid.shadowRoot?.querySelector<HTMLElement>("thead")?.getBoundingClientRect().height ??
      0;
    const estimated = this.#grid.estimatedRowHeight;
    return computeLogicalBoundsRect({
      bounds,
      startCellRect: startCell?.getBoundingClientRect() ?? null,
      endCellRect: endCell?.getBoundingClientRect() ?? null,
      startHeaderRect: start
        ? (this.#deps.headerCellElement(start.columnId)?.getBoundingClientRect() ?? null)
        : null,
      endHeaderRect: end
        ? (this.#deps.headerCellElement(end.columnId)?.getBoundingClientRect() ?? null)
        : null,
      scrollContainer,
      columnMetrics: this.#deps.getColumnMetrics(),
      selectionColumnWidthPx:
        this.#grid.selectionMode === "none" ? 0 : this.#deps.getSelectionColumnWidthPx(),
      headerHeightPx,
      estimatedRowHeight: estimated,
      rowStartOffset: (idx) => this.#deps.rowStartOffset(idx),
      rowEndOffset: (idx) => this.#deps.rowEndOffset(idx),
      rtl: isRtl(this.#grid),
    });
  }

  #fillDetailForPreview(): VioletDataGridFillDetail | null {
    const source = this.#fillSession.sourceRange;
    const target = this.#grid.fillPreview;
    if (!source || !target) {
      return null;
    }

    return this.#fillDetailFor(source, target);
  }

  #fillDetailFor(
    source: VioletDataGridCellRange,
    target: VioletDataGridCellRange,
  ): VioletDataGridFillDetail | null {
    const sourceBounds = this.#deps.boundsForRange(source);
    const targetBounds = this.#deps.boundsForRange(target);
    if (!sourceBounds || !targetBounds) {
      return null;
    }

    const changes = buildFillChanges({
      rows: this.#grid.presentedRows,
      columns: this.#grid.presentedColumns,
      sourceBounds,
      targetBounds,
      normalizeValue: (cell, value) => normalizeEditingValue(cell as VioletPresentedCell, value),
    }) as VioletDataGridChangeDetail[];

    if (!changes.length) {
      return null;
    }

    return {
      source,
      target,
      changes,
    };
  }
}
