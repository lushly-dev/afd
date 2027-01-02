import { logicalArrowKey } from "../foundations/violet-direction";
import type { VioletDataGrid } from "./violet-data-grid";
import { isColumnResizeShortcut } from "./violet-data-grid-resize";
import type {
  VioletDataGridFocusMode,
  VioletPresentedColumn,
  VioletPresentedRow,
} from "./violet-data-grid-types";

export interface HeaderKeyboardHost {
  readonly element: HTMLElement;
  readonly focusMode: VioletDataGridFocusMode;
  readonly presentedColumns: VioletPresentedColumn[];
  readonly presentedRows: VioletPresentedRow[];
  selectionHeaderFocusTarget(): HTMLElement | null;
  columnHeaderFocusTargetFor(columnId: string): HTMLElement | null;
  focusColumnHeader?(columnId: string): boolean;
  focusColumnResizer(columnId: string, returnTarget: HTMLElement | null): boolean;
  temporarilySuspendRovingCellTabStop(): void;
  focusActiveCell(options?: { preventScroll?: boolean; scrollIntoView?: boolean }): boolean;
  setFocusedSelectionRow(rowId: string): void;
  focusFirstRowFromHeader(columnId: string, event: KeyboardEvent): boolean;
  syncVirtualizerScrollIfStale?(): void;
}

export function handleSelectionHeaderKeydownEvent(
  host: HeaderKeyboardHost,
  event: KeyboardEvent,
): boolean {
  const target = host.selectionHeaderFocusTarget();
  if (!target || event.target !== target) {
    return true;
  }

  // Option+Tab (altKey) is macOS Safari's shortcut to focus all controls, so Tab allows altKey.
  if (event.key === "Tab" && !event.ctrlKey && !event.metaKey) {
    if (host.focusMode !== "cell") {
      if (!event.shiftKey) {
        host.syncVirtualizerScrollIfStale?.();
      }
      return true;
    }

    if (!event.shiftKey) {
      host.temporarilySuspendRovingCellTabStop();
      return true;
    }

    event.preventDefault();
    host.focusActiveCell({ preventScroll: true, scrollIntoView: true });
    return false;
  }

  if (event.altKey || event.ctrlKey || event.metaKey) {
    return true;
  }

  if (event.shiftKey) {
    return true;
  }

  switch (logicalArrowKey(event.key, host.element)) {
    case "ArrowRight": {
      event.preventDefault();
      const firstColumnId = host.presentedColumns[0]?.id;
      if (firstColumnId) {
        if (host.focusColumnHeader) {
          host.focusColumnHeader(firstColumnId);
        } else {
          host.columnHeaderFocusTargetFor(firstColumnId)?.focus();
        }
      }
      return false;
    }
    case "ArrowLeft":
    case "Home":
      event.preventDefault();
      return false;
    case "End": {
      event.preventDefault();
      const lastColumnId = host.presentedColumns.at(-1)?.id;
      if (lastColumnId) {
        if (host.focusColumnHeader) {
          host.focusColumnHeader(lastColumnId);
        } else {
          host.columnHeaderFocusTargetFor(lastColumnId)?.focus();
        }
      }
      return false;
    }
    case "ArrowDown": {
      const firstRowId = host.presentedRows[0]?.id;
      if (host.focusMode !== "cell" || !firstRowId) {
        return true;
      }
      event.preventDefault();
      host.setFocusedSelectionRow(firstRowId);
      host.focusActiveCell({ preventScroll: true });
      return false;
    }
    default:
      return true;
  }
}

export function handleColumnHeaderKeydownEvent(
  host: HeaderKeyboardHost,
  columnId: string,
  event: KeyboardEvent,
): boolean {
  const header = host.columnHeaderFocusTargetFor(columnId);
  // Keys pressed on the column's resizer bubble through the header cell.
  if (!header || event.target !== header) {
    return true;
  }

  if (isColumnResizeShortcut(event)) {
    event.preventDefault();
    return !host.focusColumnResizer(columnId, header);
  }

  // Option+Tab (altKey) is macOS Safari's shortcut to focus all controls, so Tab allows altKey.
  if (event.key === "Tab" && !event.ctrlKey && !event.metaKey) {
    if (host.focusMode !== "cell") {
      if (!event.shiftKey) {
        host.syncVirtualizerScrollIfStale?.();
      }
      return true;
    }

    if (!event.shiftKey) {
      // Skip the body's roving td[tabindex="0"] so forward Tab leaves the grid.
      host.temporarilySuspendRovingCellTabStop();
      return true;
    }

    // The header sits above the body within the grid's single Tab stop.
    event.preventDefault();
    host.focusActiveCell({ preventScroll: true, scrollIntoView: true });
    return false;
  }

  if (event.altKey || event.ctrlKey || event.metaKey) {
    return true;
  }

  if (event.shiftKey) {
    return true;
  }

  const columns = host.presentedColumns;
  const columnIndex = columns.findIndex((column) => column.id === columnId);
  let nextColumnId: string | undefined;

  switch (logicalArrowKey(event.key, host.element)) {
    case "ArrowLeft":
      if (columnIndex === 0) {
        const selectionHeader = host.selectionHeaderFocusTarget();
        if (selectionHeader) {
          event.preventDefault();
          selectionHeader.focus();
          return false;
        }
      }
      nextColumnId = columns[Math.max(0, columnIndex - 1)]?.id;
      break;
    case "ArrowRight":
      nextColumnId = columns[Math.min(columns.length - 1, columnIndex + 1)]?.id;
      break;
    case "Home": {
      const selectionHeader = host.selectionHeaderFocusTarget();
      if (selectionHeader) {
        event.preventDefault();
        selectionHeader.focus();
        return false;
      }
      nextColumnId = columns[0]?.id;
      break;
    }
    case "End":
      nextColumnId = columns.at(-1)?.id;
      break;
    case "ArrowDown":
      return host.focusFirstRowFromHeader(columnId, event);
    default:
      return true;
  }

  event.preventDefault();
  if (nextColumnId) {
    if (host.focusColumnHeader) {
      host.focusColumnHeader(nextColumnId);
    } else {
      host.columnHeaderFocusTargetFor(nextColumnId)?.focus();
    }
  }
  return false;
}

export function columnResizerInShadow(
  shadowRoot: ShadowRoot | null,
  columnId: string,
): HTMLButtonElement | null {
  return (
    shadowRoot?.querySelector<HTMLButtonElement>(
      `[data-column-resizer="${CSS.escape(columnId)}"]`,
    ) ?? null
  );
}

/**
 * The element that takes focus for a column header: its sort button, or the header cell itself.
 */
export function columnHeaderFocusTargetInShadow(
  shadowRoot: ShadowRoot | null,
  columnId: string,
): HTMLElement | null {
  const header = shadowRoot?.querySelector<HTMLTableCellElement>(
    `th[data-column-id="${CSS.escape(columnId)}"]`,
  );
  if (!header) {
    return null;
  }

  return header.querySelector<HTMLElement>(".header-button") ?? header;
}

export function selectionHeaderFocusTargetInShadow(
  shadowRoot: ShadowRoot | null,
  hasSelectAllHeaderControl: boolean,
  focusMode: VioletDataGridFocusMode,
  selectionMode: "none" | "single" | "multiple",
): HTMLElement | null {
  if (hasSelectAllHeaderControl) {
    return (
      shadowRoot?.querySelector<HTMLElement>(
        "th.selection-header violet-checkbox.selection-checkbox",
      ) ?? null
    );
  }

  if (focusMode === "cell" && selectionMode === "single") {
    return shadowRoot?.querySelector<HTMLElement>("th.selection-header") ?? null;
  }

  return null;
}

export function focusFirstRowFromHeaderCell(options: {
  focusMode: VioletDataGridFocusMode;
  firstRowId: string | undefined;
  columnId: string;
  event: KeyboardEvent;
  clearFocusedSelectionRow: () => void;
  setActiveCell: (location: { rowId: string; columnId: string }) => void;
  focusActiveCell: (opts: { preventScroll: boolean }) => boolean;
}): boolean {
  if (options.focusMode !== "cell" || !options.firstRowId) {
    return true;
  }
  options.event.preventDefault();
  options.clearFocusedSelectionRow();
  options.setActiveCell({ rowId: options.firstRowId, columnId: options.columnId });
  options.focusActiveCell({ preventScroll: true });
  return false;
}

export function buildHeaderKeyboardHost(
  grid: VioletDataGrid,
  actions: {
    focusColumnHeader: (columnId: string) => boolean;
    focusColumnResizer: (columnId: string, returnTarget: HTMLElement | null) => boolean;
    temporarilySuspendRovingCellTabStop: () => void;
    setActiveCell: (location: { rowId: string; columnId: string }) => void;
    focusActiveCell: (options?: { preventScroll?: boolean; scrollIntoView?: boolean }) => boolean;
    setFocusedSelectionRow: (rowId: string) => void;
    syncVirtualizerScrollIfStale: () => void;
  },
): HeaderKeyboardHost {
  return {
    element: grid,
    focusMode: grid.focusMode,
    presentedColumns: grid.presentedColumns,
    presentedRows: grid.presentedRows,
    selectionHeaderFocusTarget: () =>
      selectionHeaderFocusTargetInShadow(
        grid.shadowRoot,
        grid.hasSelectAllHeaderControl,
        grid.focusMode,
        grid.selectionMode,
      ),
    columnHeaderFocusTargetFor: (columnId) =>
      columnHeaderFocusTargetInShadow(grid.shadowRoot, columnId),
    focusColumnHeader: actions.focusColumnHeader,
    focusColumnResizer: actions.focusColumnResizer,
    temporarilySuspendRovingCellTabStop: actions.temporarilySuspendRovingCellTabStop,
    focusActiveCell: actions.focusActiveCell,
    setFocusedSelectionRow: actions.setFocusedSelectionRow,
    focusFirstRowFromHeader: (columnId, event) =>
      focusFirstRowFromHeaderCell({
        focusMode: grid.focusMode,
        firstRowId: grid.presentedRows[0]?.id,
        columnId,
        event,
        clearFocusedSelectionRow: () => {
          grid.focusedSelectionRowId = null;
        },
        setActiveCell: actions.setActiveCell,
        focusActiveCell: actions.focusActiveCell,
      }),
    syncVirtualizerScrollIfStale: actions.syncVirtualizerScrollIfStale,
  };
}
