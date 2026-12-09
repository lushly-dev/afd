export interface VioletDataGridEditingLocationLike {
  rowId: string;
  columnId: string;
}

export interface VioletDataGridEditableCellLike {
  editable: boolean;
  editor: string;
}

export interface VioletDataGridEditingState<Location> {
  editingCell: Location | null;
  editingValue: string;
}

export interface VioletDataGridEditingCommitDetail {
  rowId: string;
  columnId: string;
  value: unknown;
}

export function beginEditingState<Location>(
  location: Location,
  cell: VioletDataGridEditableCellLike | null,
  editValue: string,
): VioletDataGridEditingState<Location> | null {
  if (!cell?.editable || cell.editor === "checkbox") {
    return null;
  }

  return {
    editingCell: location,
    editingValue: editValue,
  };
}

export function commitEditingState<
  Location extends VioletDataGridEditingLocationLike,
  Cell,
>(options: {
  editingCell: Location | null;
  editingValue: string;
  cell: Cell | null;
  normalizeValue: (cell: Cell, value: unknown) => unknown;
}): {
  nextState: VioletDataGridEditingState<Location>;
  detail: VioletDataGridEditingCommitDetail | null;
} {
  const nextState = clearedEditingState<Location>();

  if (!options.editingCell || !options.cell) {
    return {
      nextState,
      detail: null,
    };
  }

  return {
    nextState,
    detail: {
      rowId: options.editingCell.rowId,
      columnId: options.editingCell.columnId,
      value: options.normalizeValue(options.cell, options.editingValue),
    },
  };
}

export function cancelEditingState<Location>(editingCell: Location | null): {
  nextState: VioletDataGridEditingState<Location>;
  cancelledCell: Location | null;
} {
  return {
    nextState: clearedEditingState<Location>(),
    cancelledCell: editingCell,
  };
}

export function clearedEditingState<Location>(): VioletDataGridEditingState<Location> {
  return {
    editingCell: null,
    editingValue: "",
  };
}

export function editorStringValue(target: { value?: string } | null): string {
  return typeof target?.value === "string" ? target.value : "";
}

/**
 * Write the editor's starting value imperatively.
 *
 * The editor template must NOT bind `:value` reactively. That makes it a
 * controlled input, so every FAST render pass writes the model back onto the
 * element and overwrites whatever the user is typing — cell editing silently
 * refuses input. The editor owns its value while open; `handleGridInput`
 * mirrors it back into `editingValue` for commit.
 */
export function seedEditorValue(editor: HTMLElement | null, value: string): void {
  const valued = editor as (HTMLElement & { value?: string }) | null;
  if (!valued) return;
  valued.value = value;
}

export function focusEditorAtEnd(editor: HTMLElement | null): void {
  const focusableEditor = editor as
    | (HTMLElement & {
        value?: string;
        focus?: (options?: FocusOptions) => void;
      })
    | null;
  focusableEditor?.focus?.({ preventScroll: true });

  if (editor instanceof HTMLTextAreaElement) {
    const end = editor.value.length;
    editor.setSelectionRange(end, end);
    return;
  }

  if (editor instanceof HTMLInputElement) {
    const end = editor.value.length;

    try {
      editor.setSelectionRange(end, end);
    } catch {
      // Some input types, such as number, do not support selection ranges.
    }
  }
}

export function positionEditingOverlayInViewport(
  scrollContainer: HTMLElement,
  cell: HTMLElement,
  overlay: HTMLElement,
): void {
  const scrollerRect = scrollContainer.getBoundingClientRect();
  const viewportTop = scrollerRect.top + scrollContainer.clientTop;
  const viewportBottom = viewportTop + scrollContainer.clientHeight;
  const cellRect = cell.getBoundingClientRect();
  const overlayRect = overlay.getBoundingClientRect();
  const borderBlock = overlay.offsetHeight - overlay.clientHeight;
  const naturalHeight = Math.max(overlayRect.height, overlay.scrollHeight + borderBlock);
  const overlap =
    overlay.dataset.placement === "above"
      ? Math.max(0, overlayRect.bottom - cellRect.top)
      : Math.max(0, cellRect.bottom - overlayRect.top);
  const roomBelow = viewportBottom - cellRect.bottom + overlap;
  const roomAbove = cellRect.top + overlap - viewportTop;
  const placeAbove = roomBelow < naturalHeight && roomAbove > roomBelow;
  const available = placeAbove ? roomAbove : roomBelow;

  if (placeAbove) {
    overlay.dataset.placement = "above";
  } else {
    delete overlay.dataset.placement;
  }

  if (naturalHeight > available && available > 0) {
    overlay.style.maxBlockSize = `${Math.floor(available)}px`;
  } else {
    overlay.style.maxBlockSize = "";
  }
}

export function syncObservedTargets(
  observer: ResizeObserver,
  observed: Set<Element>,
  targets: readonly Element[],
): void {
  const next = new Set(targets);
  for (const existing of observed) {
    if (!next.has(existing)) {
      observer.unobserve(existing);
      observed.delete(existing);
    }
  }
  for (const target of next) {
    if (!observed.has(target)) {
      observer.observe(target);
      observed.add(target);
    }
  }
}

export function isTargetOwnedByActiveEditor(
  editor: HTMLElement | null,
  editingCell: VioletDataGridEditingLocationLike | null,
  target: EventTarget | null,
): boolean {
  if (!editor || !(target instanceof Node)) {
    return false;
  }
  if (editor.contains(target) || editor.shadowRoot?.contains(target)) {
    return true;
  }
  const element = target instanceof HTMLElement ? target : target.parentElement;
  const widget = element?.closest<HTMLElement>("[data-cell-widget]") ?? null;
  if (!widget) {
    return false;
  }
  const cell = widget.closest<HTMLTableCellElement>("td[data-row-id][data-column-id]");
  return Boolean(
    cell &&
      editingCell &&
      cell.dataset.rowId === editingCell.rowId &&
      cell.dataset.columnId === editingCell.columnId,
  );
}

export function isEditorStillFocusedOrOpen(
  currentEditor: HTMLElement | null,
  shadowRoot: ShadowRoot | null,
  editorPointerId: number | null,
  isEditorElement: (target: EventTarget | null) => boolean,
): boolean {
  if (
    editorPointerId !== null ||
    currentEditor?.matches?.(":focus-within") ||
    (currentEditor as { open?: boolean } | null)?.open
  ) {
    return true;
  }
  const editorShadowActive = (
    currentEditor as (HTMLElement & { shadowRoot?: ShadowRoot | null }) | null
  )?.shadowRoot?.activeElement;
  if (editorShadowActive) {
    return true;
  }
  const activeElement = shadowRoot?.activeElement as Element | null;
  return Boolean(activeElement && isEditorElement(activeElement));
}
