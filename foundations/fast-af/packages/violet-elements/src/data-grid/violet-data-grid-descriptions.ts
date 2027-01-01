import { Observable, observable } from "@lushly-dev/fast-element";

import type { VioletDataGrid } from "./violet-data-grid";
import type { VioletDataGridCellLocation } from "./violet-data-grid-types";

/** A place focus can rest in a row: a cell, or the grid's own control inside one. */
export type VioletRowStop = { kind: "cell" | "control"; columnId: string | null };

const ROW_CONTROLS =
  "violet-radio.selection-radio, violet-checkbox.selection-checkbox, violet-checkbox.cell-checkbox";

export interface DescriptionControllerDeps {
  getRowIndexById(): ReadonlyMap<string, number>;
  getColumnIndexById(): ReadonlyMap<string, number>;
  getScrollContainer(): HTMLDivElement | null;
  cellTextAt(location: VioletDataGridCellLocation): string;
  columnAccessoryText(columnId: string, rowData: unknown, key: "describe"): string;
  updateInteractionState(): void;
}

function focusedRowStop(
  target: Element | null,
): { rowId: string; stop: VioletRowStop | null } | null {
  const cell = target?.closest<HTMLElement>("td[data-row-id], td.selection-cell");
  const rowId = cell?.dataset.rowId ?? cell?.dataset.selectionRowId;
  if (!cell || !rowId) {
    return null;
  }
  const columnId = cell.dataset.columnId ?? null;
  if (target === cell) {
    return { rowId, stop: { kind: "cell", columnId } };
  }
  return { rowId, stop: target?.matches(ROW_CONTROLS) ? { kind: "control", columnId } : null };
}

/**
 * What assistive technology hears besides a cell's own content: the active cell's description, and
 * the words that say focus has come to the application's current row.
 */
export class VioletDataGridDescriptionController {
  readonly #grid: VioletDataGrid;
  readonly #deps: DescriptionControllerDeps;

  /**
   * The row focus is in, and the stop where it arrived there. `arrival` becomes null once focus
   * moves on inside the row, so the words are given once a visit. Null while focus is in no row.
   */
  declare private visit: { rowId: string; arrival: VioletRowStop | null } | null;

  public constructor(grid: VioletDataGrid, deps: DescriptionControllerDeps) {
    this.#grid = grid;
    this.#deps = deps;
    this.visit = null;
  }

  /** Ends the visit without a focus event, which browsers omit when the focused rows are removed. */
  public endVisit(): void {
    this.visit = null;
  }

  public handleFocusIn(event: FocusEvent): void {
    // The scroller holds focus only for the cell it is about to return to.
    if (event.target === this.#deps.getScrollContainer()) {
      return;
    }
    const focused = focusedRowStop(event.target as Element | null);
    const visit = this.visit;
    if (!focused) {
      this.#setVisit(null);
    } else if (visit?.rowId !== focused.rowId) {
      this.#setVisit({ rowId: focused.rowId, arrival: focused.stop });
    } else if (
      visit.arrival &&
      (visit.arrival.kind !== focused.stop?.kind ||
        visit.arrival.columnId !== focused.stop.columnId)
    ) {
      this.#setVisit({ rowId: focused.rowId, arrival: null });
    }
  }

  public handleFocusOut(event: FocusEvent): void {
    const scroller = this.#deps.getScrollContainer();
    const next = event.relatedTarget as Node | null;
    if (!this.visit || (next && scroller?.contains(next))) {
      return;
    }
    if (next || !this.#grid.ownerDocument.hasFocus()) {
      this.#setVisit(null);
      return;
    }
    // Replacing the focused node in a redraw drops focus until the grid restores it.
    requestAnimationFrame(() => {
      const active = this.#grid.shadowRoot?.activeElement;
      if (!active || !scroller?.contains(active)) {
        this.#setVisit(null);
      }
    });
  }

  /** The id of the current row's words for a stop that should give them, or null. */
  public currentRowDescribedBy(
    rowId: string,
    stop: VioletRowStop,
    isTabStop: () => boolean,
  ): string | null {
    // A row that is not current reads no more than its id, and may become current later.
    Observable.trackVolatile();
    if (this.#grid.currentRowId !== rowId) {
      return null;
    }
    const visit = this.visit;
    const gives =
      visit?.rowId === rowId
        ? visit.arrival?.kind === stop.kind && visit.arrival.columnId === stop.columnId
        : isTabStop();
    return gives ? this.#grid.currentRowDescribeId : null;
  }

  /** As `currentRowDescribedBy`, for a selection cell or one of the grid's controls in a row. */
  public rowStopDescribedBy(rowId: string, stop: VioletRowStop): string | null {
    return this.currentRowDescribedBy(rowId, stop, () => {
      if (stop.kind === "cell") {
        return this.#grid.isSelectionCellActive(rowId);
      }
      const tabIndex =
        stop.columnId === null
          ? this.#grid.rowSelectionControlTabIndexFor(rowId)
          : this.#grid.cellCheckboxTabIndexFor(rowId, stop.columnId);
      return tabIndex === 0;
    });
  }

  /** The ids that describe the active data cell, or null. */
  public activeCellDescribedBy(): string | null {
    if (this.#grid.focusMode !== "cell") {
      return null;
    }
    const ids = [
      this.activeCellDescribeText() ? this.#grid.activeCellDescribeId : null,
      this.#activeCellCurrentRowDescribedBy(),
    ].filter((id) => id !== null);
    return ids.length > 0 ? ids.join(" ") : null;
  }

  /** The active cell's `describe` text. */
  public activeCellDescribeText(): string {
    const { activeCell, focusedSelectionRowId } = this.#grid;
    return activeCell && !focusedSelectionRowId ? this.#describe(activeCell) : "";
  }

  public activeCellDescription(): string {
    const { activeCell, presentedColumns } = this.#grid;
    if (!activeCell) {
      return "No active cell.";
    }
    const rowIndex = this.#deps.getRowIndexById().get(activeCell.rowId) ?? -1;
    const columnIndex = this.#deps.getColumnIndexById().get(activeCell.columnId) ?? -1;
    const columnLabel = presentedColumns[columnIndex]?.label ?? activeCell.columnId;
    const cellText = this.#deps.cellTextAt(activeCell) || "empty";
    const description = this.#describe(activeCell);
    return `Active cell row ${rowIndex + 1}, column ${columnLabel}, value ${cellText}${description ? `, ${description}` : ""}.`;
  }

  #activeCellCurrentRowDescribedBy(): string | null {
    const { activeCell, focusMode, focusedSelectionRowId } = this.#grid;
    if (focusMode !== "cell" || !activeCell || focusedSelectionRowId) {
      return null;
    }
    const stop: VioletRowStop = { kind: "cell", columnId: activeCell.columnId };
    return this.currentRowDescribedBy(activeCell.rowId, stop, () => true);
  }

  #describe(location: VioletDataGridCellLocation): string {
    const rowIndex = this.#deps.getRowIndexById().get(location.rowId) ?? -1;
    const rowData = this.#grid.presentedRows[rowIndex]?.data;
    return this.#deps.columnAccessoryText(location.columnId, rowData, "describe");
  }

  #setVisit(visit: { rowId: string; arrival: VioletRowStop | null } | null): void {
    const before = this.#activeCellCurrentRowDescribedBy();
    this.visit = visit;
    if (this.#activeCellCurrentRowDescribedBy() !== before) {
      this.#deps.updateInteractionState();
    }
  }
}

observable(VioletDataGridDescriptionController.prototype, "visit");
