import { logicalArrowKey } from "../foundations/violet-direction";
import type { VioletDataGrid } from "./violet-data-grid";
import { sameEditingLocation } from "./violet-data-grid-edit-session";
import { selectionControlRowIdFromElement } from "./violet-data-grid-focus-recovery";
import {
  isEditorEvent,
  isFillHandleEvent,
  isInteractiveCellWidgetEvent,
  locationFromEvent,
  locationFromTarget,
} from "./violet-data-grid-pointer";
import { isColumnResizeShortcut } from "./violet-data-grid-resize";
import {
  customCellWidgetsInCellElement,
  findCustomCellWidgetFromTarget,
} from "./violet-data-grid-roving-focus";
import {
  isEditorElement as isGridEditorElement,
  isFillHandleTarget as isGridFillHandleTarget,
  isInteractiveCellWidgetTarget as isGridInteractiveCellWidgetTarget,
} from "./violet-data-grid-targets";
import type {
  VioletDataGridCellLocation,
  VioletDataGridFocusMode,
  VioletDataGridSelectionMode,
  VioletPresentedCell,
  VioletPresentedRow,
} from "./violet-data-grid-types";
import {
  opensOnSingleActiveClick as editorOpensOnSingleActiveClick,
  booleanCellValue as normalizeBooleanCellValue,
} from "./violet-data-grid-values";

export interface GridFocusInHost {
  readonly focusMode: VioletDataGridFocusMode;
  readonly editingCell: VioletDataGridCellLocation | null;
  readonly activeCell: VioletDataGridCellLocation | null;
  focusedSelectionRowId: string | null;
  rowModeFocusRowId: string | null;
  rowModeFocusColumnId: string | null;
  setActiveCellDirect(location: VioletDataGridCellLocation): void;
  setFocusedSelectionRow(rowId: string): void;
  sameEditingLocation(
    left: VioletDataGridCellLocation | null,
    right: VioletDataGridCellLocation | null,
  ): boolean;
  selectionControlRowId(element: Element | null): string | undefined;
}

export interface GridKeydownHost {
  readonly element: HTMLElement;
  readonly focusMode: VioletDataGridFocusMode;
  readonly selectionMode: VioletDataGridSelectionMode;
  readonly activeCell: VioletDataGridCellLocation | null;
  readonly focusedSelectionRowId: string | null;
  readonly presentedRows: VioletPresentedRow[];
  readonly shadowActiveElement: Element | null;
  handleRowModeBodyKeydown(event: KeyboardEvent): boolean;
  isEditorElement(target: EventTarget | null): boolean;
  commitActiveEdit(): boolean;
  focusActiveCell(options?: { preventScroll?: boolean }): boolean;
  refocusActiveEditor(): void;
  commitEditingCellAndMove(step: -1 | 1): void;
  cancelActiveEdit(): void;
  customCellWidgetFromTarget(target: HTMLElement | null): HTMLElement | null;
  handleCustomCellWidgetKeydown(widget: HTMLElement, event: KeyboardEvent): boolean;
  getScrollContainer(): HTMLDivElement | null;
  handleSelectionCellKeydown(
    event: KeyboardEvent,
    target: HTMLElement | null,
    moveDomFocus: boolean,
  ): boolean;
  focusColumnResizer(columnId: string, returnTarget: HTMLElement | null): boolean;
  getActiveGridCellElement(): HTMLTableCellElement | null;
  scheduleNativeCopyFallback(): void;
  presentedCellAt(location: VioletDataGridCellLocation): VioletPresentedCell | null;
  booleanCellValue(value: unknown): boolean;
  commitCheckboxCellToggle(location: VioletDataGridCellLocation, checked: boolean): void;
  getActiveCellElement(): HTMLTableCellElement | null;
  customCellWidgetsInCell(cell: HTMLTableCellElement): HTMLElement[];
  startEditingCell(location: VioletDataGridCellLocation): void;
  columnHeaderFocusTargetFor(columnId: string): HTMLElement | null;
  focusColumnHeader(columnId: string): boolean;
  columnIndexForId(columnId: string): number;
  setFocusedSelectionRow(rowId: string): void;
  nextCellLocationForKey(event: KeyboardEvent, key?: string): VioletDataGridCellLocation | null;
  setActiveCell(location: VioletDataGridCellLocation, options?: { extendRange?: boolean }): void;
}

export function handleGridFocusInEvent(host: GridFocusInHost, event: FocusEvent): void {
  const target = event.target as HTMLElement | null;
  if (!target) {
    return;
  }

  if (host.focusMode === "cell") {
    if (host.editingCell) {
      return;
    }
    if (target instanceof HTMLTableCellElement && target.classList.contains("selection-cell")) {
      const rowId = target.dataset.selectionRowId;
      if (rowId && host.focusedSelectionRowId !== rowId) {
        host.setFocusedSelectionRow(rowId);
      }
      return;
    }

    if (target instanceof HTMLTableCellElement && target.dataset.rowId && target.dataset.columnId) {
      const location = {
        rowId: target.dataset.rowId,
        columnId: target.dataset.columnId,
      };
      if (
        host.focusedSelectionRowId !== null ||
        !host.sameEditingLocation(host.activeCell, location)
      ) {
        host.focusedSelectionRowId = null;
        host.setActiveCellDirect(location);
      }
    }
    return;
  }

  if (target.matches("violet-radio.selection-radio, violet-checkbox.selection-checkbox")) {
    const rowId = host.selectionControlRowId(target);
    if (rowId) {
      host.rowModeFocusRowId = rowId;
      host.rowModeFocusColumnId = null;
    }
    return;
  }

  if (target.matches("violet-checkbox.cell-checkbox")) {
    const cell = target.closest<HTMLTableCellElement>("td[data-row-id][data-column-id]");
    if (cell?.dataset.rowId && cell.dataset.columnId) {
      host.rowModeFocusRowId = cell.dataset.rowId;
      host.rowModeFocusColumnId = cell.dataset.columnId;
    }
  }
}

export function handleGridKeydownEvent(host: GridKeydownHost, event: KeyboardEvent): boolean {
  if (host.focusMode !== "cell") {
    return host.handleRowModeBodyKeydown(event);
  }

  if (event.isComposing || event.keyCode === 229) {
    return true;
  }

  const target = event.target as HTMLElement | null;

  if (host.isEditorElement(target)) {
    if (event.key === "Enter") {
      event.preventDefault();
      if (host.commitActiveEdit()) {
        host.focusActiveCell({ preventScroll: true });
      } else {
        host.refocusActiveEditor();
      }
      return false;
    }

    if (event.key === "Tab") {
      event.preventDefault();
      host.commitEditingCellAndMove(event.shiftKey ? -1 : 1);
      return false;
    }

    if (event.key === "Escape") {
      event.preventDefault();
      host.cancelActiveEdit();
      host.focusActiveCell({ preventScroll: true });
      return false;
    }

    return true;
  }

  const customWidget = host.customCellWidgetFromTarget(target);
  if (customWidget) {
    return host.handleCustomCellWidgetKeydown(customWidget, event);
  }

  const scrollContainer = host.getScrollContainer();
  const isSelectionCellTarget =
    target instanceof HTMLTableCellElement && target.classList.contains("selection-cell");
  const isDataCellTarget =
    target instanceof HTMLTableCellElement &&
    Boolean(target.dataset.rowId && target.dataset.columnId);

  if (target && target !== scrollContainer && !isDataCellTarget && !isSelectionCellTarget) {
    return true;
  }

  const moveDomFocus =
    isDataCellTarget || isSelectionCellTarget || host.shadowActiveElement === scrollContainer;

  if (isSelectionCellTarget || (target === scrollContainer && host.focusedSelectionRowId)) {
    return host.handleSelectionCellKeydown(event, target, moveDomFocus);
  }

  if (isColumnResizeShortcut(event) && host.activeCell) {
    event.preventDefault();
    return !host.focusColumnResizer(
      host.activeCell.columnId,
      host.getActiveGridCellElement() ?? scrollContainer,
    );
  }

  if (
    (event.metaKey || event.ctrlKey) &&
    !event.shiftKey &&
    !event.altKey &&
    event.key.toLowerCase() === "c"
  ) {
    host.scheduleNativeCopyFallback();
    return true;
  }

  if ((event.key === " " || event.key === "Spacebar" || event.key === "Enter") && host.activeCell) {
    const activeCell = host.presentedCellAt(host.activeCell);
    if (activeCell?.editable && activeCell.editor === "checkbox") {
      event.preventDefault();
      host.commitCheckboxCellToggle(host.activeCell, !host.booleanCellValue(activeCell.rawValue));
      return false;
    }
  }

  if ((event.key === "Enter" || event.key === "F2") && host.activeCell) {
    if (event.key === "Enter") {
      const activeCellElement = host.getActiveCellElement();
      const customWidgets = activeCellElement
        ? host.customCellWidgetsInCell(activeCellElement)
        : [];
      if (customWidgets.length > 0) {
        event.preventDefault();
        customWidgets[0]?.focus({ preventScroll: true });
        return false;
      }
    }

    const editableCell = host.presentedCellAt(host.activeCell);
    if (!editableCell?.editable) {
      return true;
    }

    event.preventDefault();
    host.startEditingCell(host.activeCell);
    return false;
  }

  const logicalKey = logicalArrowKey(event.key, host.element);

  if (
    logicalKey === "ArrowUp" &&
    !event.shiftKey &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    host.activeCell &&
    host.activeCell.rowId === host.presentedRows[0]?.id
  ) {
    if (host.focusColumnHeader(host.activeCell.columnId)) {
      event.preventDefault();
      return false;
    }
  }

  if (host.selectionMode !== "none" && !event.shiftKey && !event.altKey && host.activeCell) {
    const activeColumnIndex = host.columnIndexForId(host.activeCell.columnId);
    if (logicalKey === "ArrowLeft" && !event.ctrlKey && !event.metaKey && activeColumnIndex === 0) {
      event.preventDefault();
      host.setFocusedSelectionRow(host.activeCell.rowId);
      if (moveDomFocus) {
        host.focusActiveCell({ preventScroll: true });
      }
      return false;
    }
  }

  const nextLocation = host.nextCellLocationForKey(event, logicalKey);
  if (!nextLocation) {
    return true;
  }

  event.preventDefault();
  host.setActiveCell(nextLocation, { extendRange: event.shiftKey });
  if (moveDomFocus) {
    host.focusActiveCell({ preventScroll: true });
  }
  return false;
}

export interface GridClickHost {
  readonly focusMode: VioletDataGridFocusMode;
  readonly editingCell: VioletDataGridCellLocation | null;
  readonly activeCell: VioletDataGridCellLocation | null;
  suppressNextGridClick: boolean;
  lastCellClickLocation: VioletDataGridCellLocation | null;
  lastCellClickTimestamp: number;
  isEditorEvent(event: Event): boolean;
  isEditorElement(target: EventTarget | null): boolean;
  isInteractiveCellWidgetEvent(event: Event): boolean;
  isInteractiveCellWidgetTarget(target: EventTarget | null): boolean;
  commitActiveEdit(): boolean;
  refocusActiveEditor(): void;
  setFocusedSelectionRow(rowId: string): void;
  focusActiveCell(options?: { preventScroll?: boolean }): boolean;
  locationFromMouseEvent(event: MouseEvent): VioletDataGridCellLocation | null;
  locationFromEvent(event: Event): VioletDataGridCellLocation | null;
  locationFromTarget(target: EventTarget | null): VioletDataGridCellLocation | null;
  presentedCellAt(location: VioletDataGridCellLocation): VioletPresentedCell | null;
  startEditingCell(location: VioletDataGridCellLocation): void;
  sameEditingLocation(
    left: VioletDataGridCellLocation | null,
    right: VioletDataGridCellLocation | null,
  ): boolean;
  opensOnSingleActiveClick(editor: VioletPresentedCell["editor"]): boolean;
  doubleClickStayedOn(event: Event, location: VioletDataGridCellLocation): boolean;
  handleCellPointerActivate(rowId: string, columnId: string, shiftKey: boolean): void;
}

export function handleGridClickEvent(host: GridClickHost, event: Event): boolean {
  if (host.focusMode !== "cell") {
    return true;
  }

  if (host.suppressNextGridClick) {
    host.suppressNextGridClick = false;
    return true;
  }

  const target = event.target as HTMLElement | null;
  if (
    host.isEditorEvent(event) ||
    host.isEditorElement(target) ||
    host.isInteractiveCellWidgetEvent(event) ||
    host.isInteractiveCellWidgetTarget(target)
  ) {
    return true;
  }

  const pointerEvent = event as MouseEvent;
  const selectionCell =
    target instanceof Element
      ? target.closest<HTMLTableCellElement>("td.selection-cell[data-selection-row-id]")
      : null;
  if (selectionCell?.dataset.selectionRowId) {
    if (host.editingCell && !host.commitActiveEdit()) {
      host.refocusActiveEditor();
      return true;
    }
    host.setFocusedSelectionRow(selectionCell.dataset.selectionRowId);
    host.focusActiveCell({ preventScroll: true });
    return true;
  }

  const location =
    host.locationFromMouseEvent(pointerEvent) ??
    host.locationFromEvent(event) ??
    host.locationFromTarget(target);
  if (!location) {
    if (
      pointerEvent.detail >= 2 &&
      host.activeCell &&
      host.doubleClickStayedOn(event, host.activeCell)
    ) {
      const activeCell = host.presentedCellAt(host.activeCell);
      if (activeCell?.editable && activeCell.editor !== "checkbox") {
        host.startEditingCell(host.activeCell);
      }
    }
    return true;
  }

  if (
    host.editingCell &&
    !host.sameEditingLocation(host.editingCell, location) &&
    !host.commitActiveEdit()
  ) {
    host.refocusActiveEditor();
    return true;
  }

  const sameActiveCell =
    host.activeCell?.rowId === location.rowId && host.activeCell?.columnId === location.columnId;
  const activeCell = host.presentedCellAt(location);

  // A repeat press that began on another cell does not count as a single click here either.
  if (
    sameActiveCell &&
    activeCell?.editable &&
    host.opensOnSingleActiveClick(activeCell.editor) &&
    (pointerEvent.detail < 2 || host.doubleClickStayedOn(event, location))
  ) {
    host.startEditingCell(location);
    return true;
  }

  host.handleCellPointerActivate(location.rowId, location.columnId, pointerEvent.shiftKey);

  const timestamp =
    typeof pointerEvent.timeStamp === "number" ? pointerEvent.timeStamp : performance.now();
  const sameCellAsLastClick =
    host.lastCellClickLocation?.rowId === location.rowId &&
    host.lastCellClickLocation?.columnId === location.columnId;
  const withinDoubleClickWindow = timestamp - host.lastCellClickTimestamp <= 350;

  if (
    (pointerEvent.detail >= 2 || (sameCellAsLastClick && withinDoubleClickWindow)) &&
    host.doubleClickStayedOn(event, location)
  ) {
    const cell = host.presentedCellAt(location);
    if (cell?.editable && cell.editor !== "checkbox") {
      host.startEditingCell(location);
    }
  }

  host.lastCellClickLocation = location;
  host.lastCellClickTimestamp = timestamp;
  return true;
}

export interface GridDoubleClickHost {
  readonly focusMode: VioletDataGridFocusMode;
  readonly activeCell: VioletDataGridCellLocation | null;
  isEditorEvent(event: Event): boolean;
  isEditorElement(target: EventTarget | null): boolean;
  isInteractiveCellWidgetEvent(event: Event): boolean;
  isInteractiveCellWidgetTarget(target: EventTarget | null): boolean;
  isFillHandleEvent(event: Event): boolean;
  isFillHandleTarget(target: EventTarget | null): boolean;
  locationFromMouseEvent(event: MouseEvent): VioletDataGridCellLocation | null;
  locationFromEvent(event: Event): VioletDataGridCellLocation | null;
  locationFromTarget(target: EventTarget | null): VioletDataGridCellLocation | null;
  presentedCellAt(location: VioletDataGridCellLocation): VioletPresentedCell | null;
  doubleClickStayedOn(event: Event, location: VioletDataGridCellLocation): boolean;
  handleCellPointerActivate(rowId: string, columnId: string, extendRange: boolean): void;
  startEditingCell(location: VioletDataGridCellLocation): void;
}

export function handleGridDoubleClickEvent(host: GridDoubleClickHost, event: MouseEvent): boolean {
  if (host.focusMode !== "cell") {
    return true;
  }

  const target = event.target as HTMLElement | null;
  if (
    (!target && !host.locationFromEvent(event)) ||
    host.isEditorEvent(event) ||
    host.isEditorElement(target) ||
    host.isInteractiveCellWidgetEvent(event) ||
    host.isInteractiveCellWidgetTarget(target) ||
    host.isFillHandleEvent(event) ||
    host.isFillHandleTarget(target)
  ) {
    return true;
  }

  const location =
    host.locationFromMouseEvent(event) ??
    host.locationFromEvent(event) ??
    host.locationFromTarget(target);
  if (!location) {
    if (host.activeCell && host.doubleClickStayedOn(event, host.activeCell)) {
      const activeCell = host.presentedCellAt(host.activeCell);
      if (activeCell?.editable && activeCell.editor !== "checkbox") {
        event.preventDefault();
        host.startEditingCell(host.activeCell);
        return false;
      }
    }
    return true;
  }

  const cell = host.presentedCellAt(location);
  if (cell?.editor === "checkbox" || !host.doubleClickStayedOn(event, location)) {
    return true;
  }

  event.preventDefault();
  host.handleCellPointerActivate(location.rowId, location.columnId, false);
  host.startEditingCell(location);
  return false;
}

export interface GridCellEventDispatchDeps {
  getSuppressNextGridClick(): boolean;
  setSuppressNextGridClick(value: boolean): void;
  getLastCellClickLocation(): VioletDataGridCellLocation | null;
  setLastCellClickLocation(value: VioletDataGridCellLocation | null): void;
  getLastCellClickTimestamp(): number;
  setLastCellClickTimestamp(value: number): void;
  /** Whether both presses of the double-click that is ending landed on this cell. */
  doubleClickStayedOn(event: Event, location: VioletDataGridCellLocation): boolean;
  getColumnIndexById(): ReadonlyMap<string, number>;
  getScrollContainer(): HTMLDivElement | null;
  presentedCellAt(location: VioletDataGridCellLocation | null): VioletPresentedCell | null;
  refocusActiveEditor(): void;
  commitEditingCellAndMove(step: -1 | 1): void;
  startEditingCell(location: VioletDataGridCellLocation): void;
  commitCheckboxCellToggle(location: VioletDataGridCellLocation, checked: boolean): void;
  scheduleNativeCopyFallback(): void;
  locationFromMouseEvent(event: MouseEvent): VioletDataGridCellLocation | null;
}

export interface GridCellFocusActions {
  handleRowModeBodyKeydown(event: KeyboardEvent): boolean;
  handleCustomCellWidgetKeydown(widget: HTMLElement, event: KeyboardEvent): boolean;
  handleSelectionCellKeydown(
    event: KeyboardEvent,
    target: HTMLElement | null,
    moveDomFocus: boolean,
  ): boolean;
  focusColumnResizer(columnId: string, returnTarget: HTMLElement | null): boolean;
  getActiveGridCellElement(): HTMLTableCellElement | null;
  getActiveCellElement(): HTMLTableCellElement | null;
  columnHeaderFocusTargetFor(columnId: string): HTMLElement | null;
  focusColumnHeader(columnId: string): boolean;
  setFocusedSelectionRow(rowId: string): void;
  nextCellLocationForKey(event: KeyboardEvent, key?: string): VioletDataGridCellLocation | null;
  setActiveCell(location: VioletDataGridCellLocation, options?: { extendRange?: boolean }): void;
  focusActiveCell(options?: { preventScroll?: boolean }): boolean;
}

export function dispatchGridFocusIn(
  grid: VioletDataGrid,
  setFocusedSelectionRow: (rowId: string) => void,
  event: FocusEvent,
): void {
  handleGridFocusInEvent(
    {
      focusMode: grid.focusMode,
      editingCell: grid.editingCell,
      activeCell: grid.activeCell,
      get focusedSelectionRowId() {
        return grid.focusedSelectionRowId;
      },
      set focusedSelectionRowId(value) {
        grid.focusedSelectionRowId = value;
      },
      get rowModeFocusRowId() {
        return grid.rowModeFocusRowId;
      },
      set rowModeFocusRowId(value) {
        grid.rowModeFocusRowId = value;
      },
      get rowModeFocusColumnId() {
        return grid.rowModeFocusColumnId;
      },
      set rowModeFocusColumnId(value) {
        grid.rowModeFocusColumnId = value;
      },
      setActiveCellDirect: (location) => {
        grid.activeCell = location;
      },
      setFocusedSelectionRow,
      sameEditingLocation,
      selectionControlRowId: selectionControlRowIdFromElement,
    },
    event,
  );
}

export function dispatchGridKeydown(
  grid: VioletDataGrid,
  deps: GridCellEventDispatchDeps,
  focus: GridCellFocusActions,
  event: KeyboardEvent,
): boolean {
  return handleGridKeydownEvent(
    {
      element: grid,
      focusMode: grid.focusMode,
      selectionMode: grid.selectionMode,
      activeCell: grid.activeCell,
      focusedSelectionRowId: grid.focusedSelectionRowId,
      presentedRows: grid.presentedRows,
      shadowActiveElement: grid.shadowRoot?.activeElement ?? null,
      handleRowModeBodyKeydown: (e) => focus.handleRowModeBodyKeydown(e),
      isEditorElement: isGridEditorElement,
      commitActiveEdit: () => grid.commitActiveEdit(),
      focusActiveCell: (options) => focus.focusActiveCell(options),
      refocusActiveEditor: () => deps.refocusActiveEditor(),
      commitEditingCellAndMove: (step) => deps.commitEditingCellAndMove(step),
      cancelActiveEdit: () => grid.cancelActiveEdit(),
      customCellWidgetFromTarget: findCustomCellWidgetFromTarget,
      handleCustomCellWidgetKeydown: (widget, e) => focus.handleCustomCellWidgetKeydown(widget, e),
      getScrollContainer: () => deps.getScrollContainer(),
      handleSelectionCellKeydown: (e, target, move) =>
        focus.handleSelectionCellKeydown(e, target, move),
      focusColumnResizer: (columnId, returnTarget) =>
        focus.focusColumnResizer(columnId, returnTarget),
      getActiveGridCellElement: () => focus.getActiveGridCellElement(),
      scheduleNativeCopyFallback: () => deps.scheduleNativeCopyFallback(),
      presentedCellAt: (location) => deps.presentedCellAt(location),
      booleanCellValue: normalizeBooleanCellValue,
      commitCheckboxCellToggle: (location, checked) =>
        deps.commitCheckboxCellToggle(location, checked),
      getActiveCellElement: () => focus.getActiveCellElement(),
      customCellWidgetsInCell: customCellWidgetsInCellElement,
      startEditingCell: (location) => deps.startEditingCell(location),
      columnHeaderFocusTargetFor: (columnId) => focus.columnHeaderFocusTargetFor(columnId),
      focusColumnHeader: (columnId) => focus.focusColumnHeader(columnId),
      columnIndexForId: (columnId) => deps.getColumnIndexById().get(columnId) ?? -1,
      setFocusedSelectionRow: (rowId) => focus.setFocusedSelectionRow(rowId),
      nextCellLocationForKey: (e, key) => focus.nextCellLocationForKey(e, key),
      setActiveCell: (location, options) => focus.setActiveCell(location, options),
    },
    event,
  );
}

export function dispatchGridClick(
  grid: VioletDataGrid,
  deps: GridCellEventDispatchDeps,
  focus: Pick<GridCellFocusActions, "setFocusedSelectionRow" | "focusActiveCell">,
  event: Event,
): boolean {
  return handleGridClickEvent(
    {
      focusMode: grid.focusMode,
      get editingCell() {
        return grid.editingCell;
      },
      get activeCell() {
        return grid.activeCell;
      },
      get suppressNextGridClick() {
        return deps.getSuppressNextGridClick();
      },
      set suppressNextGridClick(v) {
        deps.setSuppressNextGridClick(v);
      },
      get lastCellClickLocation() {
        return deps.getLastCellClickLocation();
      },
      set lastCellClickLocation(v) {
        deps.setLastCellClickLocation(v);
      },
      get lastCellClickTimestamp() {
        return deps.getLastCellClickTimestamp();
      },
      set lastCellClickTimestamp(v) {
        deps.setLastCellClickTimestamp(v);
      },
      isEditorEvent,
      isEditorElement: isGridEditorElement,
      isInteractiveCellWidgetEvent,
      isInteractiveCellWidgetTarget: isGridInteractiveCellWidgetTarget,
      commitActiveEdit: () => grid.commitActiveEdit(),
      refocusActiveEditor: () => deps.refocusActiveEditor(),
      setFocusedSelectionRow: (rowId) => focus.setFocusedSelectionRow(rowId),
      focusActiveCell: (options) => focus.focusActiveCell(options),
      locationFromMouseEvent: (e) => deps.locationFromMouseEvent(e),
      locationFromEvent,
      locationFromTarget,
      presentedCellAt: (loc) => deps.presentedCellAt(loc),
      startEditingCell: (loc) => deps.startEditingCell(loc),
      sameEditingLocation,
      opensOnSingleActiveClick: editorOpensOnSingleActiveClick,
      doubleClickStayedOn: (e, loc) => deps.doubleClickStayedOn(e, loc),
      handleCellPointerActivate: (r, c, s) => grid.handleCellPointerActivate(r, c, s),
    },
    event,
  );
}

export function dispatchGridDoubleClick(
  grid: VioletDataGrid,
  deps: GridCellEventDispatchDeps,
  event: MouseEvent,
): boolean {
  return handleGridDoubleClickEvent(
    {
      focusMode: grid.focusMode,
      activeCell: grid.activeCell,
      isEditorEvent,
      isEditorElement: isGridEditorElement,
      isInteractiveCellWidgetEvent,
      isInteractiveCellWidgetTarget: isGridInteractiveCellWidgetTarget,
      isFillHandleEvent,
      isFillHandleTarget: isGridFillHandleTarget,
      locationFromMouseEvent: (e) => deps.locationFromMouseEvent(e),
      locationFromEvent,
      locationFromTarget,
      presentedCellAt: (loc) => deps.presentedCellAt(loc),
      doubleClickStayedOn: (e, loc) => deps.doubleClickStayedOn(e, loc),
      handleCellPointerActivate: (r, c, ext) => grid.handleCellPointerActivate(r, c, ext),
      startEditingCell: (loc) => deps.startEditingCell(loc),
    },
    event,
  );
}
