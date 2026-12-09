import { logicalArrowKey } from "../foundations/violet-direction";
import { customCellWidgetSelector } from "./violet-data-grid-targets";
import type {
  VioletDataGridCellLocation,
  VioletDataGridFocusMode,
  VioletPresentedColumn,
  VioletPresentedRow,
  VioletRenderedRow,
} from "./violet-data-grid-types";

export interface SelectionCellKeydownHost {
  readonly element: HTMLElement;
  readonly focusedSelectionRowId: string | null;
  readonly presentedRows: VioletPresentedRow[];
  readonly presentedColumns: VioletPresentedColumn[];
  rowIndexForId(rowId: string): number | undefined;
  toggleRowSelectionFromKeyboard(rowId: string): void;
  selectionHeaderFocusTarget(): HTMLElement | null;
  columnHeaderFocusTargetFor(columnId: string): HTMLElement | null;
  focusColumnHeader?(columnId: string): boolean;
  setFocusedSelectionRow(rowId: string): void;
  setActiveCell(location: VioletDataGridCellLocation): void;
  focusActiveCell(options?: { preventScroll?: boolean }): boolean;
}

export interface RowModeBodyKeydownHost {
  readonly element: HTMLElement;
  readonly presentedRows: VioletPresentedRow[];
  rowModeInteractiveColumns(): Array<string | null>;
  selectionControlRowId(element: Element | null): string | undefined;
  rowIndexForId(rowId: string): number | undefined;
  setRowModeFocusTarget(rowId: string, columnId: string | null, rowIndex: number): void;
}

export interface CustomCellWidgetHost {
  setActiveCell(location: VioletDataGridCellLocation): void;
  focusActiveCell(options?: { preventScroll?: boolean }): boolean;
  temporarilySuspendRovingCellTabStop(): void;
}

export function handleSelectionCellKeydownEvent(
  host: SelectionCellKeydownHost,
  event: KeyboardEvent,
  target: HTMLElement | null,
  moveDomFocus: boolean,
): boolean {
  const rowId =
    (target instanceof HTMLTableCellElement ? target.dataset.selectionRowId : undefined) ??
    host.focusedSelectionRowId ??
    host.presentedRows[0]?.id;
  if (!rowId) {
    return true;
  }

  const rowIndex = host.rowIndexForId(rowId);
  if (rowIndex === undefined) {
    return true;
  }

  if (event.key === " " || event.key === "Spacebar") {
    event.preventDefault();
    host.toggleRowSelectionFromKeyboard(rowId);
    return false;
  }

  if (event.altKey || event.shiftKey) {
    return true;
  }

  const lastRowIndex = host.presentedRows.length - 1;
  const firstColumnId = host.presentedColumns[0]?.id;
  const lastColumnId = host.presentedColumns.at(-1)?.id;
  const logicalKey = logicalArrowKey(event.key, host.element);

  switch (logicalKey) {
    case "ArrowUp": {
      if (event.ctrlKey || event.metaKey) {
        return true;
      }
      event.preventDefault();
      if (rowIndex === 0) {
        const selectionHeader = host.selectionHeaderFocusTarget();
        if (selectionHeader) {
          selectionHeader.focus();
        } else if (firstColumnId) {
          if (host.focusColumnHeader) {
            host.focusColumnHeader(firstColumnId);
          } else {
            host.columnHeaderFocusTargetFor(firstColumnId)?.focus();
          }
        }
        return false;
      }
      const prevRowId = host.presentedRows[rowIndex - 1]?.id;
      if (prevRowId) {
        host.setFocusedSelectionRow(prevRowId);
        if (moveDomFocus) {
          host.focusActiveCell({ preventScroll: true });
        }
      }
      return false;
    }
    case "ArrowDown": {
      if (event.ctrlKey || event.metaKey) {
        return true;
      }
      event.preventDefault();
      const nextRowId = host.presentedRows[Math.min(lastRowIndex, rowIndex + 1)]?.id;
      if (nextRowId) {
        host.setFocusedSelectionRow(nextRowId);
        if (moveDomFocus) {
          host.focusActiveCell({ preventScroll: true });
        }
      }
      return false;
    }
    case "ArrowRight": {
      if (event.ctrlKey || event.metaKey || !firstColumnId) {
        return true;
      }
      event.preventDefault();
      host.setActiveCell({ rowId, columnId: firstColumnId });
      if (moveDomFocus) {
        host.focusActiveCell({ preventScroll: true });
      }
      return false;
    }
    case "ArrowLeft":
      if (event.ctrlKey || event.metaKey) {
        return true;
      }
      event.preventDefault();
      return false;
    case "Home": {
      event.preventDefault();
      const targetRowId =
        event.ctrlKey || event.metaKey ? (host.presentedRows[0]?.id ?? rowId) : rowId;
      host.setFocusedSelectionRow(targetRowId);
      if (moveDomFocus) {
        host.focusActiveCell({ preventScroll: true });
      }
      return false;
    }
    case "End": {
      if (!lastColumnId) {
        return true;
      }
      event.preventDefault();
      const targetRowId =
        event.ctrlKey || event.metaKey ? (host.presentedRows[lastRowIndex]?.id ?? rowId) : rowId;
      host.setActiveCell({ rowId: targetRowId, columnId: lastColumnId });
      if (moveDomFocus) {
        host.focusActiveCell({ preventScroll: true });
      }
      return false;
    }
    default:
      return true;
  }
}

export function handleRowModeBodyKeydownEvent(
  host: RowModeBodyKeydownHost,
  event: KeyboardEvent,
): boolean {
  if (event.altKey || event.shiftKey) {
    return true;
  }

  const target = event.target as HTMLElement | null;
  if (!target) {
    return true;
  }

  const isSelectionControl =
    target.matches("violet-radio.selection-radio, violet-checkbox.selection-checkbox") &&
    target.closest("tbody") !== null;
  const isCellCheckbox = target.matches("violet-checkbox.cell-checkbox");
  if (!isSelectionControl && !isCellCheckbox) {
    return true;
  }

  const columns = host.rowModeInteractiveColumns();
  if (columns.length === 0 || host.presentedRows.length === 0) {
    return true;
  }

  const currentRowId = isSelectionControl
    ? host.selectionControlRowId(target)
    : target.closest<HTMLTableCellElement>("td[data-row-id][data-column-id]")?.dataset.rowId;
  const currentColumnId = isSelectionControl
    ? null
    : (target.closest<HTMLTableCellElement>("td[data-row-id][data-column-id]")?.dataset.columnId ??
      null);
  if (!currentRowId) {
    return true;
  }

  const rowIndex = host.rowIndexForId(currentRowId);
  const colIndex = columns.indexOf(currentColumnId);
  if (rowIndex === undefined || colIndex < 0) {
    return true;
  }

  const lastRowIndex = host.presentedRows.length - 1;
  const lastColIndex = columns.length - 1;
  let nextRowIndex = rowIndex;
  let nextColIndex = colIndex;

  switch (logicalArrowKey(event.key, host.element)) {
    case "ArrowUp":
      if (event.ctrlKey || event.metaKey) return true;
      nextRowIndex = Math.max(0, rowIndex - 1);
      break;
    case "ArrowDown":
      if (event.ctrlKey || event.metaKey) return true;
      nextRowIndex = Math.min(lastRowIndex, rowIndex + 1);
      break;
    case "ArrowLeft":
      if (event.ctrlKey || event.metaKey) return true;
      nextColIndex = Math.max(0, colIndex - 1);
      break;
    case "ArrowRight":
      if (event.ctrlKey || event.metaKey) return true;
      nextColIndex = Math.min(lastColIndex, colIndex + 1);
      break;
    case "Home":
      if (event.ctrlKey || event.metaKey) {
        nextRowIndex = 0;
      }
      nextColIndex = 0;
      break;
    case "End":
      if (event.ctrlKey || event.metaKey) {
        nextRowIndex = lastRowIndex;
      }
      nextColIndex = lastColIndex;
      break;
    default:
      return true;
  }

  const nextRowId = host.presentedRows[nextRowIndex]?.id;
  const nextColumnId = columns[nextColIndex];
  if (!nextRowId || nextColumnId === undefined) {
    return true;
  }

  event.preventDefault();
  host.setRowModeFocusTarget(nextRowId, nextColumnId, nextRowIndex);
  return false;
}

export function focusRowModeControlInShadow(
  shadowRoot: ShadowRoot | null,
  rowId: string,
  columnId: string | null,
  options: { preventScroll?: boolean } = {},
): boolean {
  const preventScroll = options.preventScroll ?? true;
  const escapedRow = CSS.escape(rowId);
  if (columnId === null) {
    const cell = shadowRoot?.querySelector<HTMLTableCellElement>(
      `td.selection-cell[data-selection-row-id="${escapedRow}"]`,
    );
    const control = cell?.querySelector<HTMLElement>(
      "violet-radio.selection-radio, violet-checkbox.selection-checkbox",
    );
    if (!control) {
      return false;
    }
    control.focus({ preventScroll });
    return true;
  }

  const escapedCol = CSS.escape(columnId);
  const checkbox = shadowRoot?.querySelector<HTMLElement>(
    `td[data-row-id="${escapedRow}"][data-column-id="${escapedCol}"] violet-checkbox.cell-checkbox`,
  );
  if (!checkbox) {
    return false;
  }
  checkbox.focus({ preventScroll });
  return true;
}

export function customCellWidgetsInCellElement(cell: HTMLTableCellElement): HTMLElement[] {
  return Array.from(cell.querySelectorAll<HTMLElement>(customCellWidgetSelector)).filter(
    (element) =>
      !element.classList.contains("cell-editor") &&
      !element.classList.contains("cell-checkbox") &&
      !(element as HTMLButtonElement).disabled &&
      element.getAttribute("aria-disabled") !== "true",
  );
}

export function findCustomCellWidgetFromTarget(target: HTMLElement | null): HTMLElement | null {
  if (!target) {
    return null;
  }
  const hostCell = target.closest<HTMLTableCellElement>("td[data-row-id][data-column-id]");
  if (!hostCell) {
    return null;
  }
  const widget = target.closest<HTMLElement>(customCellWidgetSelector);
  if (
    !widget ||
    !hostCell.contains(widget) ||
    widget.classList.contains("cell-editor") ||
    widget.classList.contains("cell-checkbox")
  ) {
    return null;
  }
  return widget;
}

export function handleCustomCellWidgetKeydownEvent(
  host: CustomCellWidgetHost,
  widget: HTMLElement,
  event: KeyboardEvent,
): boolean {
  const hostCell = widget.closest<HTMLTableCellElement>("td[data-row-id][data-column-id]");
  if (event.key === "Escape") {
    event.preventDefault();
    if (hostCell?.dataset.rowId && hostCell.dataset.columnId) {
      host.setActiveCell({
        rowId: hostCell.dataset.rowId,
        columnId: hostCell.dataset.columnId,
      });
    }
    host.focusActiveCell({ preventScroll: true });
    return false;
  }

  // Option+Tab (altKey) is macOS Safari's shortcut to focus all controls, so Tab allows altKey.
  if (event.key === "Tab" && !event.ctrlKey && !event.metaKey) {
    const widgets = hostCell ? customCellWidgetsInCellElement(hostCell) : [];
    const index = widgets.indexOf(widget);
    if (event.shiftKey) {
      if (index > 0) {
        event.preventDefault();
        widgets[index - 1]?.focus({ preventScroll: true });
        return false;
      }
      host.temporarilySuspendRovingCellTabStop();
      return true;
    }
    if (index >= 0 && index < widgets.length - 1) {
      event.preventDefault();
      widgets[index + 1]?.focus({ preventScroll: true });
      return false;
    }
    host.temporarilySuspendRovingCellTabStop();
    return true;
  }

  return true;
}

export function syncCustomCellWidgetTabIndexesInShadow(
  shadowRoot: ShadowRoot | null,
  focusMode: VioletDataGridFocusMode,
  managed: WeakMap<HTMLElement, string | null>,
  hasCustomCellTemplates = true,
): void {
  if (!hasCustomCellTemplates && focusMode === "cell") {
    return;
  }
  const tbody = shadowRoot?.querySelector("tbody");
  if (!tbody) {
    return;
  }
  const widgets = tbody.querySelectorAll<HTMLElement>(customCellWidgetSelector);
  for (const widget of widgets) {
    if (widget.classList.contains("cell-editor") || widget.classList.contains("cell-checkbox")) {
      continue;
    }
    if (!widget.closest("td[data-row-id][data-column-id]")) {
      continue;
    }
    if (focusMode === "cell") {
      if (!managed.has(widget)) {
        managed.set(widget, widget.getAttribute("tabindex"));
      }
      if (widget.getAttribute("tabindex") !== "-1") {
        widget.setAttribute("tabindex", "-1");
      }
    } else if (managed.has(widget)) {
      const original = managed.get(widget);
      managed.delete(widget);
      if (original === null || original === undefined) {
        widget.removeAttribute("tabindex");
      } else {
        widget.setAttribute("tabindex", original);
      }
    }
  }
}

function isRenderedRowInViewport(
  rendered: VioletRenderedRow,
  scrollTop: number,
  viewportHeight: number,
): boolean {
  if (rendered.item.end <= scrollTop) {
    return false;
  }
  if (viewportHeight > 0 && rendered.item.start >= scrollTop + viewportHeight) {
    return false;
  }
  return true;
}

/**
 * Picks the mounted row that owns the row-mode body Tab stop. When virtualized, ensures the
 * returned row actually intersects the visible viewport `[scrollTop, scrollTop + viewportHeight)`
 * (preferring the tracked row if visible, then the first row starting inside the viewport, then
 * any tall row spanning across `scrollTop`) rather than an offscreen overscan row, so Tab entry
 * does not scroll the container and splice recycled rows mid-navigation (#3758).
 */
export function resolveRowModeMountedRowId(
  renderedRows: readonly VioletRenderedRow[],
  focusRowId: string | null,
  virtualize: boolean,
  scrollTop: number,
  viewportHeight = 0,
): string | null {
  if (!virtualize) {
    if (focusRowId && renderedRows.some((rendered) => rendered.row.id === focusRowId)) {
      return focusRowId;
    }
    return renderedRows[0]?.row.id ?? null;
  }
  if (focusRowId) {
    const focused = renderedRows.find((rendered) => rendered.row.id === focusRowId);
    if (focused && isRenderedRowInViewport(focused, scrollTop, viewportHeight)) {
      return focusRowId;
    }
  }
  const viewportEnd = scrollTop + viewportHeight;
  const visibleRow =
    renderedRows.find(
      (rendered) =>
        rendered.item.start >= scrollTop &&
        (viewportHeight <= 0 || rendered.item.start < viewportEnd),
    ) ??
    renderedRows.find((rendered) => isRenderedRowInViewport(rendered, scrollTop, viewportHeight)) ??
    renderedRows[0];
  return visibleRow?.row.id ?? null;
}

/**
 * When focusing a non-sticky header scrolls a virtualized `.table-scroll` back to the top,
 * browsers can defer the native `scroll` event (or FAST's `requestAnimationFrame`-queued template
 * updates) past the next `Tab` keypress. Sync the virtualizer immediately when `scrollTop`
 * diverged from `scrollOffset` and flush pending FAST updates so recycled rows never race with Tab.
 */
export function syncVirtualScrollOffsetIfStale(
  virtualize: boolean,
  scroll: HTMLElement | null,
  scrollOffset: number | null,
  flushUpdates?: () => void,
): boolean {
  if (!virtualize || !scroll) {
    return false;
  }
  const stale = Math.abs(scroll.scrollTop - (scrollOffset ?? 0)) > 0.5;
  if (stale) {
    scroll.dispatchEvent(new Event("scroll"));
  }
  flushUpdates?.();
  return stale;
}

export function resolveRowModeBodyTargetState(options: {
  focusMode: VioletDataGridFocusMode;
  presentedRows: readonly VioletPresentedRow[];
  columns: readonly (string | null)[];
  rowIndexById: ReadonlyMap<string, number>;
  rowModeFocusRowId: string | null;
  rowModeFocusColumnId: string | null;
  rowModeMountedRowId: string | null;
  virtualize: boolean;
  mountedColumnIds?: ReadonlySet<string> | null;
}): { rowId: string; columnId: string | null } | null {
  const firstRow = options.presentedRows[0];
  const firstColumn = options.columns[0];
  if (options.focusMode !== "row" || !firstRow || firstColumn === undefined) {
    return null;
  }
  const preferredRowId =
    options.rowModeFocusRowId && options.rowIndexById.has(options.rowModeFocusRowId)
      ? options.rowModeFocusRowId
      : firstRow.id;
  const rowId =
    options.virtualize &&
    options.rowModeMountedRowId &&
    options.rowIndexById.has(options.rowModeMountedRowId)
      ? options.rowModeMountedRowId
      : preferredRowId;
  let columnId = options.columns.includes(options.rowModeFocusColumnId)
    ? options.rowModeFocusColumnId
    : firstColumn;
  if (
    options.virtualize &&
    columnId !== null &&
    options.mountedColumnIds &&
    options.mountedColumnIds.size > 0 &&
    !options.mountedColumnIds.has(columnId)
  ) {
    const mounted = options.mountedColumnIds;
    const fallback = options.columns.find(
      (candidate) => candidate === null || mounted.has(candidate),
    );
    if (fallback !== undefined) {
      columnId = fallback;
    }
  }
  return { rowId, columnId };
}
