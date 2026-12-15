import {
  HEADER_HEIGHT,
  type PresentedRow,
  type RenderedRow,
  type RowLayout,
  type VioletGanttItem,
  type VioletGanttItemActivateDetail,
  type VioletGanttItemSelectionChangeDetail,
  type VioletGanttRowInspectDetail,
} from "./violet-gantt.types";

export interface GanttKeyboardHost {
  readonly element: HTMLElement;
  readonly presentedRows: readonly PresentedRow[];
  readonly renderedRows: readonly RenderedRow[];
  readonly rowLayouts: readonly RowLayout[];
  readonly rowHeight: number;
  readonly viewportHeight: number;
  activeRowId: string | null;
  activeItemId: string | null;
  itemsForRow(rowId: string): readonly VioletGanttItem[] | undefined;
  keyboardItemsForRow(row: PresentedRow): VioletGanttItem[];
  rowIndexAtOffset(offset: number): number;
  requestExpanded(rowId: string): void;
  focusRow(index: number, preserveItem?: boolean): void;
  scheduleFocus(rowId: string): void;
  scheduleRenderWindow(): void;
  revealItem(item: VioletGanttItem): void;
  emitRowInspect(detail: VioletGanttRowInspectDetail): void;
  emitItemSelectionChange(detail: VioletGanttItemSelectionChangeDetail): void;
  emitItemActivate(detail: VioletGanttItemActivateDetail): void;
}

export function elementFromPath(event: Event, attribute: string): HTMLElement | null {
  return (
    (event
      .composedPath()
      .find((node) => node instanceof HTMLElement && node.hasAttribute(attribute)) as
      | HTMLElement
      | undefined) ?? null
  );
}

export function findFocusedGanttRowId(shadowRoot: ShadowRoot | null): string | null {
  const active = shadowRoot?.activeElement as HTMLElement | null;
  return active?.closest<HTMLElement>(".row[data-row-id]")?.dataset.rowId ?? null;
}

export function isGanttTimelineFocused(
  shadowRoot: ShadowRoot | null,
  scrollElement: HTMLDivElement | null,
): boolean {
  const active = shadowRoot?.activeElement as HTMLElement | null;
  return active === scrollElement || Boolean(active?.closest(".row[data-row-id]"));
}

export function toggleGanttExpandedRowIds(
  expandedRowIds: readonly string[],
  rowId: string,
): string[] {
  const expanded = new Set(
    Array.isArray(expandedRowIds) ? expandedRowIds.filter((id) => typeof id === "string") : [],
  );
  if (expanded.has(rowId)) expanded.delete(rowId);
  else expanded.add(rowId);
  return [...expanded];
}

export function cycleGanttItem(host: GanttKeyboardHost, rowId: string, direction: 1 | -1): boolean {
  const row = host.presentedRows.find((candidate) => candidate.row.id === rowId);
  if (!row) return false;
  const items = host.keyboardItemsForRow(row);
  if (items.length === 0) return false;
  const current = items.findIndex((item) => item.id === host.activeItemId);
  const next =
    current < 0
      ? direction > 0
        ? 0
        : items.length - 1
      : (current + direction + items.length) % items.length;
  const item = items[next];
  host.activeItemId = item?.id ?? null;
  if (item) host.revealItem(item);
  return true;
}

export function handleGanttFocusIn(host: GanttKeyboardHost, event: FocusEvent): void {
  const row = elementFromPath(event, "data-row-id");
  if (row?.dataset.rowId) {
    host.activeRowId = row.dataset.rowId;
    const origin = event.composedPath()[0];
    if (!(origin instanceof HTMLButtonElement)) host.scheduleRenderWindow();
  }
}

export function handleGanttClick(host: GanttKeyboardHost, event: Event): void {
  const action = elementFromPath(event, "data-action");
  const rowId = action?.dataset.rowId;
  if (action?.dataset.action === "toggle" && rowId) {
    host.requestExpanded(rowId);
    return;
  }
  if (action?.dataset.action === "inspect-row" && rowId) {
    host.activeRowId = rowId;
    host.activeItemId = null;
    host.emitRowInspect({ rowId });
    return;
  }
  if (action?.dataset.action === "cycle-overflow" && rowId) {
    host.activeRowId = rowId;
    cycleGanttItem(host, rowId, action.dataset.direction === "previous" ? -1 : 1);
    if (action.classList.contains("single-item-overflow")) host.scheduleFocus(rowId);
    return;
  }

  const itemElement = elementFromPath(event, "data-item-id");
  const itemId = itemElement?.dataset.itemId;
  if (!itemId) return;
  const renderedRow = host.renderedRows.find((row) =>
    row.items.some((item) => item.item.id === itemId),
  );
  host.activeRowId = renderedRow?.row.id ?? host.activeRowId;
  host.activeItemId = itemId;
  const item = renderedRow
    ? host.itemsForRow(renderedRow.row.id)?.find((candidate) => candidate.id === itemId)
    : undefined;
  if (item) host.revealItem(item);
  host.emitItemSelectionChange({ itemId });
  host.emitItemActivate({ itemId });
  host.scheduleRenderWindow();
}

export function handleGanttKeydown(host: GanttKeyboardHost, event: KeyboardEvent): void {
  if (event.composedPath().some((node) => node instanceof HTMLButtonElement)) return;
  const rowElement = elementFromPath(event, "data-row-id");
  const rowId = rowElement?.dataset.rowId ?? host.activeRowId;
  const index = rowId ? host.presentedRows.findIndex((row) => row.row.id === rowId) : -1;
  if (index < 0) return;
  const current = host.presentedRows[index];

  if (event.altKey && (event.key === "ArrowRight" || event.key === "ArrowLeft")) {
    // Only claim Alt+Arrow when there is an item to move to, so rows without
    // items leave the browser's Alt+Left/Right history shortcuts alone.
    if (cycleGanttItem(host, current.row.id, event.key === "ArrowRight" ? 1 : -1))
      event.preventDefault();
    return;
  }

  const pageDistance = Math.max(host.rowHeight, host.viewportHeight - HEADER_HEIGHT);
  // Tree expand/collapse follows reading direction: in RTL, Left expands.
  const rtl = getComputedStyle(host.element).direction === "rtl";
  const key =
    event.key === "ArrowRight" || event.key === "ArrowLeft"
      ? (event.key === "ArrowRight") !== rtl
        ? "Expand"
        : "Collapse"
      : event.key;
  switch (key) {
    case "ArrowDown":
      event.preventDefault();
      host.focusRow(Math.min(host.presentedRows.length - 1, index + 1));
      break;
    case "ArrowUp":
      event.preventDefault();
      host.focusRow(Math.max(0, index - 1));
      break;
    case "Home":
      event.preventDefault();
      host.focusRow(0);
      break;
    case "End":
      event.preventDefault();
      host.focusRow(host.presentedRows.length - 1);
      break;
    case "PageDown":
      event.preventDefault();
      host.focusRow(
        Math.max(
          index + 1,
          host.rowIndexAtOffset((host.rowLayouts[index]?.top ?? 0) + pageDistance),
        ),
      );
      break;
    case "PageUp":
      event.preventDefault();
      host.focusRow(
        Math.min(
          index - 1,
          host.rowIndexAtOffset((host.rowLayouts[index]?.top ?? 0) - pageDistance),
        ),
      );
      break;
    case "Expand":
      event.preventDefault();
      if (current.hasChildren && !current.expanded) host.requestExpanded(current.row.id);
      else if (current.hasChildren && current.expanded) host.focusRow(index + 1);
      break;
    case "Collapse":
      event.preventDefault();
      if (current.hasChildren && current.expanded) host.requestExpanded(current.row.id);
      else if (current.parentId)
        host.focusRow(host.presentedRows.findIndex((row) => row.row.id === current.parentId));
      break;
    case "Enter": {
      event.preventDefault();
      if (event.shiftKey) {
        host.emitRowInspect({ rowId: current.row.id });
        break;
      }
      const keyboardItems = host.keyboardItemsForRow(current);
      const activeItem =
        keyboardItems.find((item) => item.id === host.activeItemId) ?? keyboardItems[0];
      if (activeItem) {
        host.activeItemId = activeItem.id;
        host.emitItemSelectionChange({ itemId: activeItem.id });
        host.emitItemActivate({ itemId: activeItem.id });
      } else {
        host.emitRowInspect({ rowId: current.row.id });
      }
      host.scheduleRenderWindow();
      break;
    }
    case "Escape":
      event.preventDefault();
      host.activeItemId = null;
      host.scheduleRenderWindow();
      host.scheduleFocus(current.row.id);
      break;
  }
}
