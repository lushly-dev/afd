import type { VioletDataGrid } from "./violet-data-grid";
import {
  cellElementFromEvent,
  cellElementFromTarget,
  closestFromEventPath,
} from "./violet-data-grid-events";
import {
  locationFromCellElement as geometryLocationFromCellElement,
  nearestLocationForPoint as nearestGeometryLocationForPoint,
} from "./violet-data-grid-geometry";
import {
  isEditorElement as isGridEditorElement,
  isFillHandleTarget as isGridFillHandleTarget,
  isInteractiveCellWidgetTarget as isGridInteractiveCellWidgetTarget,
} from "./violet-data-grid-targets";
import type { VioletDataGridCellLocation, VioletDataGridCellRange } from "./violet-data-grid-types";

export interface VioletDataGridPointerSelectionSession<Location> {
  anchor: Location | null;
  pointerId: number | null;
  moved: boolean;
}

export interface VioletDataGridFillSession<Range> {
  pointerId: number | null;
  sourceRange: Range | null;
}

export function beginPointerSelection<Location>(
  pointerId: number,
  anchor: Location,
): VioletDataGridPointerSelectionSession<Location> {
  return {
    anchor,
    pointerId,
    moved: false,
  };
}

export function isPointerSelectionEventForSession<Location>(
  session: VioletDataGridPointerSelectionSession<Location>,
  pointerId: number,
): boolean {
  return session.pointerId !== null && session.anchor !== null && session.pointerId === pointerId;
}

export function markPointerSelectionMoved<Location>(
  session: VioletDataGridPointerSelectionSession<Location>,
): VioletDataGridPointerSelectionSession<Location> {
  return {
    ...session,
    moved: true,
  };
}

export function clearedPointerSelectionSession<
  Location,
>(): VioletDataGridPointerSelectionSession<Location> {
  return {
    anchor: null,
    pointerId: null,
    moved: false,
  };
}

export function pointerSelectionSuppressesNextClick<Location>(
  session: VioletDataGridPointerSelectionSession<Location>,
  suppressRequested: boolean,
): boolean {
  return suppressRequested && session.moved;
}

export function beginFillDrag<Range>(
  pointerId: number,
  sourceRange: Range | null,
): VioletDataGridFillSession<Range> | null {
  if (!sourceRange) {
    return null;
  }

  return {
    pointerId,
    sourceRange,
  };
}

export function isFillPointerEventForSession<Range>(
  session: VioletDataGridFillSession<Range>,
  pointerId: number,
): boolean {
  return session.pointerId !== null && session.pointerId === pointerId;
}

export function clearedFillSession<Range>(): VioletDataGridFillSession<Range> {
  return {
    pointerId: null,
    sourceRange: null,
  };
}

export function setPointerCaptureSafe(element: HTMLElement | null, pointerId: number): void {
  try {
    element?.setPointerCapture(pointerId);
  } catch {
    // Synthetic Storybook pointer events do not always create a capturable pointer.
  }
}

export function releasePointerCaptureSafe(
  element: HTMLElement | null,
  pointerId: number | null,
): void {
  if (!element || pointerId === null || !element.hasPointerCapture?.(pointerId)) {
    return;
  }
  try {
    element.releasePointerCapture(pointerId);
  } catch {
    // Ignore release failures for synthetic pointer events.
  }
}

export function isEditorEvent(event: Event): boolean {
  return closestFromEventPath<HTMLElement>(event, ".cell-editor") !== null;
}

export function isInteractiveCellWidgetEvent(event: Event): boolean {
  return event.composedPath().some((target) => isGridInteractiveCellWidgetTarget(target));
}

export function isFillHandleEvent(event: Event): boolean {
  return closestFromEventPath<HTMLElement>(event, '[data-fill-handle="true"]') !== null;
}

export function locationFromTarget(target: EventTarget | null): VioletDataGridCellLocation | null {
  const cell = cellElementFromTarget(target);
  return cell ? (geometryLocationFromCellElement(cell) as VioletDataGridCellLocation | null) : null;
}

export function locationFromEvent(event: Event): VioletDataGridCellLocation | null {
  const cell = cellElementFromEvent(event);
  return cell ? (geometryLocationFromCellElement(cell) as VioletDataGridCellLocation | null) : null;
}

export function locationFromPointInShadow(
  shadowRoot: ShadowRoot | null,
  clientX: number,
  clientY: number,
): VioletDataGridCellLocation | null {
  const elementAtPoint = shadowRoot?.elementFromPoint(clientX, clientY);
  return locationFromTarget(elementAtPoint ?? null);
}

export function nearestLocationForPointInShadow(
  shadowRoot: ShadowRoot | null,
  clientX: number,
  clientY: number,
  predicate?: (location: VioletDataGridCellLocation) => boolean,
): VioletDataGridCellLocation | null {
  const cells = Array.from(
    shadowRoot?.querySelectorAll("td[data-row-id][data-column-id]") ?? [],
  ) as HTMLTableCellElement[];
  return nearestGeometryLocationForPoint({
    cells,
    clientX,
    clientY,
    predicate,
  }) as VioletDataGridCellLocation | null;
}

export function locationFromPointerEventInShadow(
  shadowRoot: ShadowRoot | null,
  event: PointerEvent,
): VioletDataGridCellLocation | null {
  const fromPoint = locationFromPointInShadow(shadowRoot, event.clientX, event.clientY);
  if (fromPoint) {
    return fromPoint;
  }

  const fromTarget = locationFromTarget(event.target);
  if (fromTarget) {
    return fromTarget;
  }

  return nearestLocationForPointInShadow(shadowRoot, event.clientX, event.clientY);
}

export function locationFromMouseEventInShadow(
  shadowRoot: ShadowRoot | null,
  event: MouseEvent,
): VioletDataGridCellLocation | null {
  const fromPoint = locationFromPointInShadow(shadowRoot, event.clientX, event.clientY);
  if (fromPoint) {
    return fromPoint;
  }

  return nearestLocationForPointInShadow(shadowRoot, event.clientX, event.clientY);
}

export function cellElementForLocationInShadow(
  shadowRoot: ShadowRoot | null,
  location: VioletDataGridCellLocation | null,
): HTMLTableCellElement | null {
  if (!location) {
    return null;
  }

  const rowId = CSS.escape(location.rowId);
  const columnId = CSS.escape(location.columnId);
  return shadowRoot?.querySelector(
    `td[data-row-id="${rowId}"][data-column-id="${columnId}"]`,
  ) as HTMLTableCellElement | null;
}

export interface PointerSelectionControllerDeps {
  getScrollContainer(): HTMLDivElement | null;
  setEditorPointerId(pointerId: number): void;
  isFillPointerEvent(pointerId: number): boolean;
  beginFillDrag(event: PointerEvent): void;
  handleFillPointerMove(event: PointerEvent): void;
  handleFillPointerUp(): void;
  endFillDrag(suppressNextClick: boolean): void;
  setActiveCell(location: VioletDataGridCellLocation): void;
  focusActiveCell(options?: { preventScroll?: boolean }): boolean;
  createCellSelection(
    anchor: VioletDataGridCellLocation,
    focus: VioletDataGridCellLocation,
  ): VioletDataGridCellRange | null;
  updateInteractionState(): void;
}

export class VioletDataGridPointerController {
  readonly #grid: VioletDataGrid;
  readonly #deps: PointerSelectionControllerDeps;
  #pointerSelectionSession: VioletDataGridPointerSelectionSession<VioletDataGridCellLocation> =
    clearedPointerSelectionSession();
  public suppressNextGridClick = false;
  public lastCellClickLocation: VioletDataGridCellLocation | null = null;
  public lastCellClickTimestamp = 0;
  /** The cells under the last two primary presses, oldest first; `null` is a press off the cells. */
  #pressedCells: (VioletDataGridCellLocation | null)[] = [];

  /** Counts every press in the document, so one outside the grid is also one of the two. */
  readonly #handleDocumentPress = (event: PointerEvent): void => {
    if (event.button === 0) this.#pressedCells = [...this.#pressedCells.slice(-1), null];
  };

  /** Then names the pressed cell. The document cannot see it from outside a closed shadow root. */
  readonly #handleGridPress = (event: PointerEvent): void => {
    if (event.button === 0) this.#pressedCells.splice(-1, 1, locationFromEvent(event));
  };

  public constructor(grid: VioletDataGrid, deps: PointerSelectionControllerDeps) {
    this.#grid = grid;
    this.#deps = deps;
  }

  public connect(): void {
    this.#grid.ownerDocument.addEventListener("pointerdown", this.#handleDocumentPress, true);
    this.#grid.addEventListener("pointerdown", this.#handleGridPress, true);
  }

  public disconnect(): void {
    this.#grid.ownerDocument.removeEventListener("pointerdown", this.#handleDocumentPress, true);
    this.#grid.removeEventListener("pointerdown", this.#handleGridPress, true);
    this.#pressedCells = [];
  }

  /**
   * Whether a double-click may open the editor on this cell: both of its presses landed there. The
   * rows can move between or during the presses, and then the click resolves to a cell that was not
   * pressed twice. A scripted click has no presses of its own, so it is allowed.
   */
  public doubleClickStayedOn(event: Event, location: VioletDataGridCellLocation): boolean {
    if (!event.isTrusted) return true;
    return (
      this.#pressedCells.length === 2 &&
      this.#pressedCells.every(
        (pressed) => pressed?.rowId === location.rowId && pressed.columnId === location.columnId,
      )
    );
  }

  public handleGridPointerDown(event: PointerEvent): boolean {
    if (isEditorEvent(event) || isGridEditorElement(event.target)) {
      this.#deps.setEditorPointerId(event.pointerId);
      return true;
    }
    if (
      this.#grid.focusMode !== "cell" ||
      event.button !== 0 ||
      isInteractiveCellWidgetEvent(event) ||
      isGridInteractiveCellWidgetTarget(event.target)
    ) {
      return true;
    }

    if (event.shiftKey) {
      const location = locationFromEvent(event) ?? locationFromTarget(event.target);
      if (location) {
        // Keep browser mousedown focus from firing focusin and overwriting `activeCell`
        // before `handleGridClick` extends the range from the previous anchor.
        event.preventDefault();
        return false;
      }
      return true;
    }

    if (isFillHandleEvent(event) || isGridFillHandleTarget(event.target)) {
      this.#deps.beginFillDrag(event);
      return false;
    }
    const location = locationFromEvent(event) ?? locationFromTarget(event.target);
    if (!location) return true;

    this.#pointerSelectionSession = beginPointerSelection(event.pointerId, location);
    this.#deps.setActiveCell(location);
    this.#deps.focusActiveCell({ preventScroll: true });
    setPointerCaptureSafe(this.#deps.getScrollContainer(), event.pointerId);
    event.preventDefault();
    return false;
  }

  public handleGridPointerMove(event: PointerEvent): void {
    if (this.#deps.isFillPointerEvent(event.pointerId)) {
      this.#deps.handleFillPointerMove(event);
      return;
    }

    const session = this.#pointerSelectionSession;
    if (
      this.#grid.focusMode !== "cell" ||
      !isPointerSelectionEventForSession(session, event.pointerId)
    ) {
      return;
    }

    const location = locationFromPointerEventInShadow(this.#grid.shadowRoot, event);
    if (!location) {
      return;
    }

    const anchor = session.anchor;
    if (!anchor) {
      return;
    }

    const currentFocus = this.#grid.cellSelection?.focus ?? anchor;
    if (currentFocus.rowId === location.rowId && currentFocus.columnId === location.columnId) {
      return;
    }

    this.#pointerSelectionSession = markPointerSelectionMoved(session);
    this.#grid.cellSelection = this.#deps.createCellSelection(anchor, location);
    this.#deps.updateInteractionState();
  }

  public handleGridPointerUp(event: PointerEvent): void {
    if (this.#deps.isFillPointerEvent(event.pointerId)) {
      if (event.isTrusted && (event.clientX || event.clientY)) {
        this.#deps.handleFillPointerMove(event);
      }
      this.#deps.handleFillPointerUp();
      return;
    }

    if (!isPointerSelectionEventForSession(this.#pointerSelectionSession, event.pointerId)) {
      return;
    }

    this.endPointerSelection(true);
  }

  public handleGridPointerCancel(event: PointerEvent): void {
    if (this.#deps.isFillPointerEvent(event.pointerId)) {
      this.#deps.endFillDrag(false);
      return;
    }

    if (!isPointerSelectionEventForSession(this.#pointerSelectionSession, event.pointerId)) {
      return;
    }

    this.endPointerSelection(false);
  }

  public endPointerSelection(suppressNextClick: boolean): void {
    releasePointerCaptureSafe(
      this.#deps.getScrollContainer(),
      this.#pointerSelectionSession.pointerId,
    );
    this.suppressNextGridClick = pointerSelectionSuppressesNextClick(
      this.#pointerSelectionSession,
      suppressNextClick,
    );
    this.#pointerSelectionSession = clearedPointerSelectionSession();
  }
}
