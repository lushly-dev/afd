import type { VioletFocusedSelectionControl } from "./violet-data-grid-types";

export function selectionControlRowIdFromElement(element: Element | null): string | undefined {
  return (
    element
      ?.closest("tr[data-row-index]")
      ?.querySelector<HTMLElement>("td[data-row-id]")
      ?.getAttribute("data-row-id") ?? undefined
  );
}

export function findFocusedSelectionControl(
  shadowRoot: ShadowRoot | null,
  focusGeneration: number,
): VioletFocusedSelectionControl | null {
  const element = shadowRoot?.activeElement;
  if (!(element instanceof HTMLElement)) {
    return null;
  }
  const selector = element.matches("violet-radio.selection-radio")
    ? "violet-radio.selection-radio"
    : element.matches("violet-checkbox.selection-checkbox")
      ? "violet-checkbox.selection-checkbox"
      : null;
  const rowId = selector ? selectionControlRowIdFromElement(element) : undefined;
  return selector && rowId ? { element, focusGeneration, rowId, selector } : null;
}

/**
 * Focuses a selection control without scrolling `scrollContainer`. WebKit can ignore
 * `{ preventScroll: true }` when forwarding `.focus()` across a `delegatesFocus: true` shadow host
 * (such as `<violet-checkbox>`), snapping a virtualized grid back to an overscan row after
 * `RepeatBehavior` splices `tbody`. Focusing the inner native control directly when present and
 * restoring the container scroll offsets keeps the viewport pinned.
 */
export function focusControlWithoutScroll(
  control: HTMLElement | null | undefined,
  scrollContainer: HTMLElement | null,
): void {
  if (!control) {
    return;
  }
  const prevTop = scrollContainer?.scrollTop ?? 0;
  const prevLeft = scrollContainer?.scrollLeft ?? 0;
  const focusTarget =
    control.shadowRoot?.querySelector<HTMLElement>("input:not(:disabled)") ?? control;
  focusTarget.focus({ preventScroll: true });
  if (scrollContainer) {
    if (scrollContainer.scrollTop !== prevTop) {
      scrollContainer.scrollTop = prevTop;
    }
    if (scrollContainer.scrollLeft !== prevLeft) {
      scrollContainer.scrollLeft = prevLeft;
    }
  }
}

export function scrollCellIntoScrollContainer(
  cell: HTMLElement | null,
  scrollContainer: HTMLDivElement | null,
  virtualize: boolean,
  stickyHeader = false,
): void {
  if (!cell || !scrollContainer) {
    return;
  }
  const cellRect = cell.getBoundingClientRect();
  const scrollRect = scrollContainer.getBoundingClientRect();
  const left = scrollRect.left + scrollContainer.clientLeft;
  const right = left + scrollContainer.clientWidth;
  if (cellRect.left < left) {
    scrollContainer.scrollLeft += cellRect.left - left;
  } else if (cellRect.right > right) {
    scrollContainer.scrollLeft += cellRect.right - right;
  }
  if (!virtualize) {
    const contentTop = scrollRect.top + scrollContainer.clientTop;
    const bottom = contentTop + scrollContainer.clientHeight;
    const headerBottom = stickyHeader
      ? scrollContainer
          .querySelector<HTMLElement>(
            "thead th[data-column-id], thead th.selection-header:not([hidden])",
          )
          ?.getBoundingClientRect().bottom
      : undefined;
    const top =
      headerBottom !== undefined
        ? Math.min(bottom, Math.max(contentTop, headerBottom))
        : contentTop;
    if (cellRect.top < top) {
      scrollContainer.scrollTop += cellRect.top - top;
    } else if (cellRect.bottom > bottom) {
      scrollContainer.scrollTop += Math.min(cellRect.bottom - bottom, cellRect.top - top);
    }
  }
}

export function isDocumentFocusAvailableForGrid(
  grid: HTMLElement,
  ownerDocument: Document,
): boolean {
  const documentActive = ownerDocument.activeElement;
  return !documentActive || documentActive === grid || documentActive === ownerDocument.body;
}

export function isGridCellElementNode(
  element: Element | null | undefined,
): element is HTMLTableCellElement {
  return (
    element instanceof HTMLTableCellElement &&
    (element.classList.contains("selection-cell") ||
      Boolean(element.dataset.rowId && element.dataset.columnId))
  );
}

export function suspendRovingCellTabStops(
  shadowRoot: ShadowRoot | null,
  restore: () => HTMLTableCellElement | null,
): void {
  const rovingCells = Array.from(
    shadowRoot?.querySelectorAll<HTMLTableCellElement>('tbody td[tabindex="0"]') ?? [],
  );
  if (rovingCells.length === 0) {
    return;
  }
  for (const cell of rovingCells) {
    cell.setAttribute("tabindex", "-1");
  }
  setTimeout(() => {
    const target = restore();
    if (target) {
      target.setAttribute("tabindex", "0");
    }
  }, 0);
}

export interface PendingCellFocusRecovery {
  hadGridCellFocus: boolean;
  focusGeneration: number;
}

export function mergePendingCellFocusRecovery(
  previous: PendingCellFocusRecovery | null,
  hadGridCellFocus: boolean,
  focusGeneration: number,
): PendingCellFocusRecovery {
  return {
    hadGridCellFocus: hadGridCellFocus || Boolean(previous?.hadGridCellFocus),
    focusGeneration: previous
      ? Math.min(focusGeneration, previous.focusGeneration)
      : focusGeneration,
  };
}

/**
 * Recovers grid cell focus after FAST's RepeatBehavior splices tbody (which silently drops focus
 * to `document.body` in Firefox, #2383), including same-frame leave-and-return transitions, while
 * never stealing intentional focus that moved elsewhere.
 */
export function recoverGridCellFocusAfterRender(options: {
  grid: HTMLElement;
  ownerDocument: Document;
  shadowRoot: ShadowRoot | null;
  pending: PendingCellFocusRecovery;
  focusGeneration: number;
  gridCellFocusGeneration: number;
  activeCell: HTMLTableCellElement | null;
  parkFocusOnScrollContainer: () => void;
}): void {
  const {
    grid,
    ownerDocument,
    shadowRoot,
    pending,
    focusGeneration,
    gridCellFocusGeneration,
    activeCell,
    parkFocusOnScrollContainer,
  } = options;
  const focusBelongsToGridCell =
    (pending.hadGridCellFocus && focusGeneration === pending.focusGeneration) ||
    (gridCellFocusGeneration > pending.focusGeneration &&
      focusGeneration === gridCellFocusGeneration);
  if (!focusBelongsToGridCell) {
    return;
  }

  const shadowActive = shadowRoot?.activeElement;
  if (
    shadowActive?.isConnected &&
    (!isGridCellElementNode(shadowActive) || (activeCell && shadowActive === activeCell))
  ) {
    return;
  }

  if (!isDocumentFocusAvailableForGrid(grid, ownerDocument)) {
    return;
  }

  if (activeCell) {
    activeCell.focus({ preventScroll: true });
  } else {
    parkFocusOnScrollContainer();
  }
}

export function restoreSelectionControlFocusInShadow(options: {
  grid: HTMLElement;
  ownerDocument: Document;
  shadowRoot: ShadowRoot | null;
  scrollContainer: HTMLElement | null;
  focused: VioletFocusedSelectionControl;
  focusGeneration: number;
  virtualize: boolean;
  focusMode: "row" | "cell";
  rowModeMountedRowId: string | null;
}): void {
  const {
    grid,
    ownerDocument,
    shadowRoot,
    scrollContainer,
    focused,
    focusGeneration,
    virtualize,
    focusMode,
    rowModeMountedRowId,
  } = options;
  const shadowActive = shadowRoot?.activeElement;
  if (shadowActive && shadowActive !== focused.element) return;
  const documentActive = ownerDocument.activeElement;
  if (
    !shadowActive &&
    documentActive &&
    documentActive !== ownerDocument.body &&
    documentActive !== grid
  ) {
    return;
  }
  if (
    shadowActive === focused.element &&
    selectionControlRowIdFromElement(shadowActive) === focused.rowId
  ) {
    return;
  }
  if (focusGeneration !== focused.focusGeneration) return;
  if (virtualize && focusMode === "row" && rowModeMountedRowId !== focused.rowId) return;
  const replacement = Array.from(
    shadowRoot?.querySelectorAll<HTMLElement>(focused.selector) ?? [],
  ).find((control) => selectionControlRowIdFromElement(control) === focused.rowId);
  focusControlWithoutScroll(replacement, scrollContainer);
}

export function reapplyActiveCellFocusAfterUpdate(options: {
  grid: HTMLElement;
  ownerDocument: Document;
  shadowRoot: ShadowRoot | null;
  current: HTMLTableCellElement | null;
  preventScroll: boolean;
}): void {
  const { grid, ownerDocument, shadowRoot, current, preventScroll } = options;
  const shadowActive = shadowRoot?.activeElement;
  if (
    shadowActive?.isConnected &&
    (!isGridCellElementNode(shadowActive) || shadowActive === current)
  ) {
    return;
  }
  if (current && shadowActive !== current && isDocumentFocusAvailableForGrid(grid, ownerDocument)) {
    current.focus({ preventScroll });
  }
}

export function resolvePendingRowModeFocusTarget(options: {
  grid: HTMLElement;
  ownerDocument: Document;
  shadowRoot: ShadowRoot | null;
  pending: { rowId: string; columnId: string | null; focusGeneration: number };
  focusGeneration: number;
  focusControl: (rowId: string, columnId: string | null) => boolean;
}): "clear" | "waiting" {
  if (
    options.focusGeneration !== options.pending.focusGeneration ||
    !isDocumentFocusAvailableForGrid(options.grid, options.ownerDocument)
  ) {
    return "clear";
  }
  return options.focusControl(options.pending.rowId, options.pending.columnId)
    ? "clear"
    : "waiting";
}

export function resolvePostRenderCellFocus(options: {
  grid: HTMLElement;
  ownerDocument: Document;
  shadowRoot: ShadowRoot | null;
  pendingGridFocus: boolean;
  pending: PendingCellFocusRecovery;
  focusGeneration: number;
  gridCellFocusGeneration: number;
  activeCell: HTMLTableCellElement | null;
  clearPendingGridFocus: () => void;
  ensureCellVisible?: (cell: HTMLTableCellElement) => void;
  parkFocusOnScrollContainer: () => void;
}): void {
  if (options.pendingGridFocus) {
    if (options.activeCell) {
      options.clearPendingGridFocus();
      if (
        isDocumentFocusAvailableForGrid(options.grid, options.ownerDocument) ||
        options.shadowRoot?.activeElement
      ) {
        options.ensureCellVisible?.(options.activeCell);
        options.activeCell.focus({ preventScroll: true });
      }
    }
    return;
  }

  recoverGridCellFocusAfterRender({
    grid: options.grid,
    ownerDocument: options.ownerDocument,
    shadowRoot: options.shadowRoot,
    pending: options.pending,
    focusGeneration: options.focusGeneration,
    gridCellFocusGeneration: options.gridCellFocusGeneration,
    activeCell: options.activeCell,
    parkFocusOnScrollContainer: options.parkFocusOnScrollContainer,
  });
}

export function scrollGridLocationIntoView(options: {
  virtualize: boolean;
  stickyHeader?: boolean;
  rowIndex: number | undefined;
  colIndex?: number | undefined;
  hasColumnMetrics?: boolean;
  scrollToRowIndex: (index: number) => void;
  scrollToColumnIndex?: (index: number) => void;
  getCellElement: () => HTMLElement | null;
  getScrollContainer: () => HTMLDivElement | null;
}): void {
  if (options.rowIndex === undefined) {
    return;
  }
  if (options.virtualize) {
    options.scrollToRowIndex(options.rowIndex);
    if (options.hasColumnMetrics && options.colIndex !== undefined && options.scrollToColumnIndex) {
      options.scrollToColumnIndex(options.colIndex);
    }
  }
  requestAnimationFrame(() => {
    scrollCellIntoScrollContainer(
      options.getCellElement(),
      options.getScrollContainer(),
      options.virtualize,
      options.stickyHeader,
    );
  });
}
