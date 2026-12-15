import { isRtl } from "../foundations/violet-direction";
import type { VioletDataGrid } from "./violet-data-grid";
import { sampleAutosizeRows } from "./violet-data-grid-clipboard";
import {
  cellElementForLocationInShadow,
  releasePointerCaptureSafe,
  setPointerCaptureSafe,
} from "./violet-data-grid-pointer";
import {
  autosizedColumnWidth as computeAutosizedColumnWidth,
  minimumColumnWidth as computeMinimumColumnWidth,
  renderedColumnWidth as computeRenderedColumnWidth,
  cssLengthToPixels,
  resolvedColumnWidth as resolveGridColumnWidth,
} from "./violet-data-grid-sizing";
import type {
  VioletDataGridCellLocation,
  VioletDataGridColumnWidthDetail,
} from "./violet-data-grid-types";
import { applyLiveColumnWidthStylesInShadow } from "./violet-data-grid-window";

export interface ColumnResizeKeydownHost {
  readonly element: HTMLElement;
  returnFocusFromColumnResizer(columnId: string): void;
  handleColumnResizeDoubleClick(columnId: string, event: Event): void;
  resolvedColumnWidth(columnId: string): string | undefined;
  renderedColumnWidth(columnId: string): number;
  minimumColumnWidth(columnId: string): number;
  applyLiveColumnWidth(columnId: string, width: string | undefined): void;
  commitColumnWidth(columnId: string, width: string): void;
}

export function handleColumnResizeKeyDownEvent(
  host: ColumnResizeKeydownHost,
  columnId: string,
  event: KeyboardEvent,
): boolean {
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    host.returnFocusFromColumnResizer(columnId);
    return false;
  }

  if (event.key === "Tab") {
    // Resizers are not Tab stops: Tab continues from where Ctrl+Alt+R came from.
    host.returnFocusFromColumnResizer(columnId);
    return true;
  }

  if (event.altKey || event.ctrlKey || event.metaKey) {
    return true;
  }

  if (event.key === "Enter") {
    host.handleColumnResizeDoubleClick(columnId, event);
    return false;
  }

  // Step from the column's own width when it is absolute: a table narrower than the grid stretches its
  // columns, so the drawn width is larger, and stepping from it would grow the column by more than a step.
  const declared = host.resolvedColumnWidth(columnId)?.trim();
  const declaredPixels =
    declared && /^\d+(\.\d+)?(px|rem)$/.test(declared) ? cssLengthToPixels(declared) : null;
  const width = keyboardResizedColumnWidth({
    key: event.key,
    shiftKey: event.shiftKey,
    currentWidth: declaredPixels ?? host.renderedColumnWidth(columnId),
    minimumWidth: host.minimumColumnWidth(columnId),
    rtl: isRtl(host.element),
  });

  if (width === null) {
    return true;
  }

  event.preventDefault();
  event.stopPropagation();
  host.applyLiveColumnWidth(columnId, `${width}px`);
  host.commitColumnWidth(columnId, `${width}px`);
  return false;
}

export interface VioletDataGridResizeSession {
  pointerId: number | null;
  columnId: string | null;
  startX: number;
  startWidth: number;
  /** Whether the grid rendered right-to-left when the drag began, so the trailing edge is on the left. */
  rtl: boolean;
}

export function beginColumnResize(options: {
  button: number;
  pointerId: number;
  columnId: string;
  clientX: number;
  startWidth: number;
  /** The grid; its writing direction when the drag begins decides which way the column grows. */
  element: Element;
}): VioletDataGridResizeSession | null {
  if (options.button !== 0) {
    return null;
  }

  return {
    pointerId: options.pointerId,
    columnId: options.columnId,
    startX: options.clientX,
    startWidth: options.startWidth,
    rtl: isRtl(options.element),
  };
}

export function isColumnResizeEventForSession(
  session: VioletDataGridResizeSession,
  pointerId: number,
): boolean {
  return session.pointerId !== null && session.columnId !== null && pointerId === session.pointerId;
}

export function resizedColumnWidth(options: {
  session: VioletDataGridResizeSession;
  clientX: number;
  minimumWidth: number;
}): number {
  // The resizer sits on the column's trailing edge, so dragging toward it grows the column:
  // rightward in left-to-right, leftward in right-to-left.
  const delta = options.clientX - options.session.startX;
  const growth = options.session.rtl ? -delta : delta;

  return Math.max(options.minimumWidth, Math.round(options.session.startWidth + growth));
}

const KEYBOARD_RESIZE_STEP = 8;
const KEYBOARD_RESIZE_LARGE_STEP = 32;

/**
 * Width after an ArrowLeft/ArrowRight press on a column resizer, or null for other keys.
 * The arrow that moves the resizer toward the trailing edge grows the column, so in RTL the
 * directions swap. Shift uses the large step.
 */
export function keyboardResizedColumnWidth(options: {
  key: string;
  shiftKey: boolean;
  currentWidth: number;
  minimumWidth: number;
  rtl: boolean;
}): number | null {
  if (options.key !== "ArrowLeft" && options.key !== "ArrowRight") {
    return null;
  }

  const step = options.shiftKey ? KEYBOARD_RESIZE_LARGE_STEP : KEYBOARD_RESIZE_STEP;
  const grows = (options.key === "ArrowRight") !== options.rtl;

  return Math.max(options.minimumWidth, Math.round(options.currentWidth + (grows ? step : -step)));
}

export function clearedColumnResizeSession(): VioletDataGridResizeSession {
  return {
    pointerId: null,
    columnId: null,
    startX: 0,
    startWidth: 0,
    rtl: false,
  };
}

/** Chord that moves keyboard focus to a column's resizer, in `aria-keyshortcuts` syntax. */
export const columnResizeKeyShortcut = "Control+Alt+R";

/** Whether a keydown is the column resize chord (Ctrl+Alt+R, matched by physical key for macOS Option). */
export function isColumnResizeShortcut(
  event: Pick<KeyboardEvent, "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "code">,
): boolean {
  return (
    event.ctrlKey && event.altKey && !event.metaKey && !event.shiftKey && event.code === "KeyR"
  );
}

export interface ColumnResizeControllerDeps {
  getColumnIndexById(): ReadonlyMap<string, number>;
  cellTextAt(location: VioletDataGridCellLocation): string;
  updateLiveColumnMetricWidth(columnId: string, width: string | undefined): void;
  returnFocusFromColumnResizer(columnId: string): void;
}

export class VioletDataGridResizeController {
  readonly #grid: VioletDataGrid;
  readonly #deps: ColumnResizeControllerDeps;
  #columnResizeSession: VioletDataGridResizeSession = clearedColumnResizeSession();
  #columnResizeHandle: HTMLElement | null = null;
  #measurementCanvas: HTMLCanvasElement | null = null;

  public constructor(grid: VioletDataGrid, deps: ColumnResizeControllerDeps) {
    this.#grid = grid;
    this.#deps = deps;
  }

  public headerCellElement(columnId: string): HTMLTableCellElement | null {
    const escaped = CSS.escape(columnId);
    return this.#grid.shadowRoot?.querySelector(
      `th[data-column-id="${escaped}"]`,
    ) as HTMLTableCellElement | null;
  }

  public resolvedColumnWidth(columnId: string): string | undefined {
    return resolveGridColumnWidth(columnId, this.#grid.columnWidths, this.#grid.columns);
  }

  public renderedColumnWidth(columnId: string): number {
    const headerCell = this.headerCellElement(columnId);
    return computeRenderedColumnWidth({
      headerCell,
      resolvedWidth: this.resolvedColumnWidth(columnId),
    });
  }

  public minimumColumnWidth(columnId: string): number {
    const headerCell = this.headerCellElement(columnId);
    return computeMinimumColumnWidth(headerCell);
  }

  public applyLiveColumnWidth(columnId: string, width: string | undefined): void {
    applyLiveColumnWidthStylesInShadow(this.#grid.shadowRoot, columnId, width);
    this.#deps.updateLiveColumnMetricWidth(columnId, width);
  }

  public autosizedColumnWidth(columnId: string): number {
    const columnIndex = this.#deps.getColumnIndexById().get(columnId);
    const column = columnIndex === undefined ? undefined : this.#grid.presentedColumns[columnIndex];
    const headerCell = this.headerCellElement(columnId);
    const sampleCell = cellElementForLocationInShadow(
      this.#grid.shadowRoot,
      this.#grid.presentedRows[0] ? { rowId: this.#grid.presentedRows[0].id, columnId } : null,
    );
    if (!this.#measurementCanvas) {
      this.#measurementCanvas = document.createElement("canvas");
    }
    const canvas = this.#measurementCanvas;
    return computeAutosizedColumnWidth({
      columnId,
      column: column ?? null,
      rows: this.#grid.presentedRows,
      headerCell,
      sampleCell,
      getCellText: (location) => this.#deps.cellTextAt(location),
      sampleRows: sampleAutosizeRows(this.#grid.presentedRows),
      measurementCanvas: canvas,
      fontSource: this.#grid,
    });
  }

  public commitColumnWidth(columnId: string, width: string): void {
    const nextWidths = {
      ...(this.#grid.columnWidths ?? {}),
      [columnId]: width,
    };

    this.#grid.columnWidths = nextWidths;
    this.#grid.$emit("column-width-change", {
      columnId,
      width,
      columnWidths: nextWidths,
    } satisfies VioletDataGridColumnWidthDetail & { columnWidths: Record<string, string> });
  }

  public endColumnResize(): void {
    releasePointerCaptureSafe(this.#columnResizeHandle, this.#columnResizeSession.pointerId);
    this.#columnResizeSession = clearedColumnResizeSession();
    this.#columnResizeHandle = null;
  }

  public handleColumnResizePointerDown(columnId: string, event: PointerEvent): void {
    const session = beginColumnResize({
      button: event.button,
      pointerId: event.pointerId,
      columnId,
      clientX: event.clientX,
      startWidth: this.renderedColumnWidth(columnId),
      element: this.#grid,
    });

    if (!session) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    const handle = event.currentTarget as HTMLElement | null;
    this.#columnResizeSession = session;
    this.#columnResizeHandle = handle;
    setPointerCaptureSafe(handle, event.pointerId);
  }

  public handleColumnResizePointerMove(event: PointerEvent): void {
    const session = this.#columnResizeSession;
    if (!isColumnResizeEventForSession(session, event.pointerId) || !session.columnId) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    const width = resizedColumnWidth({
      session,
      clientX: event.clientX,
      minimumWidth: this.minimumColumnWidth(session.columnId),
    });

    this.applyLiveColumnWidth(session.columnId, `${width}px`);
  }

  public handleColumnResizePointerUp(event: PointerEvent): void {
    const session = this.#columnResizeSession;
    if (!isColumnResizeEventForSession(session, event.pointerId) || !session.columnId) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    const width = resizedColumnWidth({
      session,
      clientX: event.clientX,
      minimumWidth: this.minimumColumnWidth(session.columnId),
    });

    this.commitColumnWidth(session.columnId, `${width}px`);
    this.endColumnResize();
  }

  public handleColumnResizePointerCancel(event: PointerEvent): void {
    const session = this.#columnResizeSession;
    if (!isColumnResizeEventForSession(session, event.pointerId) || !session.columnId) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    const fallbackWidth =
      this.resolvedColumnWidth(session.columnId) ??
      this.#grid.presentedColumns[this.#deps.getColumnIndexById().get(session.columnId) ?? -1]
        ?.width;
    this.applyLiveColumnWidth(session.columnId, fallbackWidth);
    this.endColumnResize();
  }

  public handleColumnResizeKeyDown(columnId: string, event: KeyboardEvent): boolean {
    return handleColumnResizeKeyDownEvent(
      {
        element: this.#grid,
        returnFocusFromColumnResizer: (id) => this.#deps.returnFocusFromColumnResizer(id),
        handleColumnResizeDoubleClick: (id, e) => this.handleColumnResizeDoubleClick(id, e),
        resolvedColumnWidth: (id) => this.resolvedColumnWidth(id),
        renderedColumnWidth: (id) => this.renderedColumnWidth(id),
        minimumColumnWidth: (id) => this.minimumColumnWidth(id),
        applyLiveColumnWidth: (id, w) => this.applyLiveColumnWidth(id, w),
        commitColumnWidth: (id, w) => this.commitColumnWidth(id, w),
      },
      columnId,
      event,
    );
  }

  public handleColumnResizeDoubleClick(columnId: string, event: Event): void {
    event.preventDefault();
    event.stopPropagation();

    const width = `${this.autosizedColumnWidth(columnId)}px`;
    this.applyLiveColumnWidth(columnId, width);
    this.commitColumnWidth(columnId, width);
  }
}
