import { Updates } from "@lushly-dev/fast-element";

import type { VioletDataGrid } from "./violet-data-grid";
import { resolveCellEditability } from "./violet-data-grid-editability";
import {
  beginEditingState,
  cancelEditingState as clearEditingState,
  editorStringValue,
  focusEditorAtEnd,
  isEditorStillFocusedOrOpen,
  isTargetOwnedByActiveEditor,
  positionEditingOverlayInViewport,
  seedEditorValue,
  syncObservedTargets,
} from "./violet-data-grid-editing";
import { cellElementForLocationInShadow } from "./violet-data-grid-pointer";
import { syncEditingState } from "./violet-data-grid-presentation";
import { nextTabLocation } from "./violet-data-grid-selection";
import { isEditorElement as isGridEditorElement } from "./violet-data-grid-targets";
import type {
  VioletCellEditorLike,
  VioletDataGridCellLocation,
  VioletDataGridChangeDetail,
  VioletDataGridEditingSession,
  VioletPresentedCell,
} from "./violet-data-grid-types";
import { editStringForRawValue, resolveEditingValue } from "./violet-data-grid-values";

export function sameEditingLocation(
  left: VioletDataGridCellLocation | null | undefined,
  right: VioletDataGridCellLocation | null | undefined,
): boolean {
  return Boolean(left && right && left.rowId === right.rowId && left.columnId === right.columnId);
}

export interface EditSessionDeps {
  getScrollContainer(): HTMLDivElement | null;
  presentedCellAt(location: VioletDataGridCellLocation | null): VioletPresentedCell | null;
  updateInteractionState(): void;
  setActiveCell(location: VioletDataGridCellLocation): void;
  focusActiveCell(options?: { preventScroll?: boolean }): boolean;
}

export class VioletDataGridEditSessionController {
  readonly #grid: VioletDataGrid;
  readonly #deps: EditSessionDeps;
  #editorPointerId: number | null = null;
  #overlayResizeObserver: ResizeObserver | null = null;
  #overlayResizeFrame: number | null = null;
  #observedOverlayTargets = new Set<Element>();
  #editorRestoreFrame: number | null = null;
  #editingEditorElement: VioletCellEditorLike | null = null;
  #nextEditingSessionId = 0;
  #shownReason: { location: VioletDataGridCellLocation; text: string } | null = null;
  #editingSession: VioletDataGridEditingSession | null = null;
  #resolvingEditingSessionId: number | null = null;
  #presentationRetainingSessionId: number | null = null;
  #editorRecycleInProgress = false;
  #pendingEditorSelection: {
    sessionId: number;
    start: number;
    end: number;
    direction?: "forward" | "backward" | "none";
  } | null = null;

  /** The editing session that a click opened, while later clicks of the same gesture may follow. */
  #clickEntrySessionId: number | null = null;

  /**
   * A click that opens an editor renders it under the pointer, so the next press of the same
   * double or triple click lands on the editor and acts on it: a picker's trigger opens its panel
   * and moves focus to the search field, a rating sets the star under the pointer, and a native
   * `<select>` opens its list on `mousedown` (leaving Escape to dismiss the list instead of the
   * editor). The browser counts that press in `detail`. The whole gesture only enters edit mode,
   * so the editor never sees those repeat clicks, or repeat primary presses on a native `<select>`.
   */
  readonly #handleEditorRepeatClick = (event: Event): void => {
    const sessionId = this.#clickEntrySessionId;
    if (sessionId === null) {
      return;
    }
    if (sessionId !== this.#editingSession?.id || !this.#grid.editingCell) {
      this.#clickEntrySessionId = null;
      return;
    }
    const editor = this.getActiveEditorElement();
    if (!editor || !event.composedPath().includes(editor)) {
      return;
    }
    if (event.type === "mousedown") {
      if (!(editor instanceof HTMLSelectElement)) {
        return;
      }
      if (!(event instanceof MouseEvent) || event.button !== 0) {
        return;
      }
    }
    if (!(event instanceof MouseEvent) || event.detail < 2) {
      this.#clickEntrySessionId = null;
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  readonly #handleEditorPointerEnd = (event: PointerEvent): void => {
    if (event.pointerId === this.#editorPointerId) {
      this.#editorPointerId = null;
    }
  };

  readonly #handleViewportResize = (): void => {
    if (this.#grid.editingCell) {
      this.positionEditingOverlay();
    }
  };

  public constructor(grid: VioletDataGrid, deps: EditSessionDeps) {
    this.#grid = grid;
    this.#deps = deps;
  }

  public get isRecycleInProgress(): boolean {
    return this.#editorRecycleInProgress;
  }

  public setEditorPointerId(pointerId: number): void {
    this.#editorPointerId = pointerId;
  }

  public connect(): void {
    this.#grid.shadowRoot?.addEventListener("mousedown", this.#handleEditorRepeatClick, true);
    this.#grid.shadowRoot?.addEventListener("click", this.#handleEditorRepeatClick, true);
    this.#grid.ownerDocument.addEventListener("pointerup", this.#handleEditorPointerEnd, true);
    this.#grid.ownerDocument.addEventListener("pointercancel", this.#handleEditorPointerEnd, true);
    window.addEventListener("resize", this.#handleViewportResize);
  }

  public disconnect(): void {
    // Consumers commit valid route transitions before detaching listeners.
    // Disconnect is the fail-safe terminal path for anything still active,
    // including invalid drafts that cannot remain in an invisible editor.
    this.cancelActiveEdit();
    this.disconnectOverlayResizeObserver();
    this.#grid.ownerDocument.removeEventListener("pointerup", this.#handleEditorPointerEnd, true);
    this.#grid.ownerDocument.removeEventListener(
      "pointercancel",
      this.#handleEditorPointerEnd,
      true,
    );
    this.#editorPointerId = null;
    this.#grid.shadowRoot?.removeEventListener("mousedown", this.#handleEditorRepeatClick, true);
    this.#grid.shadowRoot?.removeEventListener("click", this.#handleEditorRepeatClick, true);
    this.#clickEntrySessionId = null;
    window.removeEventListener("resize", this.#handleViewportResize);
    if (this.#editorRestoreFrame !== null) {
      cancelAnimationFrame(this.#editorRestoreFrame);
      this.#editorRestoreFrame = null;
    }
  }

  /**
   * Runs a grid click or double-click handler and, when it opens a new editing session, holds the
   * rest of that click sequence away from the editor.
   */
  public trackClickEntry(handle: () => boolean): boolean {
    const previousSessionId = this.#editingSession?.id ?? null;
    const result = handle();
    const sessionId = this.#grid.editingCell ? (this.#editingSession?.id ?? null) : null;
    if (sessionId !== null && sessionId !== previousSessionId) {
      this.#clickEntrySessionId = sessionId;
    }
    return result;
  }

  public retainForPresentationChange(): void {
    this.#captureActiveEditorSelection();
    this.#cancelEditIfSourceTargetInvalidated();
    const shown = this.#shownReason;
    if (shown && this.#sourceEditability(shown.location)?.reason !== shown.text) {
      this.clearShownReason();
    }
    this.#presentationRetainingSessionId = this.#editingSession?.id ?? null;
  }

  public handleEditingCellChanged(): void {
    if (!this.#grid.editingCell) {
      this.#editingSession = null;
      this.#grid.editingError = "";
    } else if (!sameEditingLocation(this.#editingSession?.location, this.#grid.editingCell)) {
      this.#editingSession = {
        id: ++this.#nextEditingSessionId,
        location: { ...this.#grid.editingCell },
      };
      this.#grid.editingError = "";
    }

    this.#deps.updateInteractionState();

    if (!this.#grid.editingCell || !this.#editingSession) {
      this.disconnectOverlayResizeObserver();
      return;
    }

    this.scheduleEditorRestore(this.#editingSession.id);
  }

  public handleDensityChanged(): void {
    if (this.#grid.editingCell) {
      this.scheduleOverlayPosition();
    }
  }

  public handleGridScroll(): void {
    if (this.#grid.editingCell) {
      this.positionEditingOverlay();
    }
  }

  public handleGridInput(event: Event): void {
    const target = event.target as HTMLElement | null;
    if (!isGridEditorElement(target) || !this.#grid.editingCell) {
      return;
    }

    this.#grid.editingValue = editorStringValue(target as VioletCellEditorLike);
    if (this.#grid.editingError) {
      this.#grid.editingError = "";
      this.#deps.updateInteractionState();
      this.scheduleEditorRestore(this.#editingSession?.id ?? null);
    }
  }

  public handleGridChange(event: Event): void {
    const target = event.target as HTMLElement | null;

    if (isGridEditorElement(target) && this.#grid.editingCell) {
      this.#grid.editingValue = editorStringValue(target as VioletCellEditorLike);
      const cell = this.#deps.presentedCellAt(this.#grid.editingCell);
      if (cell?.editor === "select" || target.dataset.commitOnChange === "true") {
        if (this.commitActiveEdit()) {
          this.#deps.focusActiveCell({ preventScroll: true });
        } else {
          this.refocusActiveEditor();
        }
      }
      return;
    }
  }

  public handleGridFocusOut(event: Event): void {
    const target = event.target as HTMLInputElement | null;
    if (!isGridEditorElement(target)) {
      return;
    }
    const sessionId = this.#editingSession?.id ?? null;
    const relatedTarget = (event as FocusEvent).relatedTarget;
    if (
      this.#isTargetWithinEditingOwnership(relatedTarget) ||
      (this.#editorPointerId !== null &&
        (!relatedTarget || relatedTarget === this.#deps.getScrollContainer()))
    ) {
      return;
    }
    // A concrete outside target is an intentional focus transfer. Resolve it
    // before a pending row refresh can mistake the departure for DOM recycling.
    if (relatedTarget) {
      if (!this.commitActiveEdit()) {
        this.refocusActiveEditor();
      }
      return;
    }
    if (sessionId && this.#presentationRetainingSessionId === sessionId) {
      this.#captureEditorSelection(target, sessionId);
      this.scheduleEditorRestore(sessionId, true);
      return;
    }

    requestAnimationFrame(() => {
      if (!this.#grid.editingCell || !sessionId || this.#editingSession?.id !== sessionId) {
        return;
      }

      const currentEditor = this.getActiveEditorElement();
      if (currentEditor && currentEditor !== target) {
        seedEditorValue(currentEditor, this.#grid.editingValue);
        this.#restoreEditorSelection(currentEditor, sessionId);
        return;
      }

      if (
        this.#presentationRetainingSessionId === sessionId &&
        currentEditor !== target &&
        this.#deps.presentedCellAt(this.#editingSession.location)?.editable
      ) {
        this.#captureEditorSelection(target, sessionId);
        this.scheduleEditorRestore(sessionId, true);
        return;
      }

      if (
        isEditorStillFocusedOrOpen(
          currentEditor,
          this.#grid.shadowRoot,
          this.#editorPointerId,
          (el) => isGridEditorElement(el),
        )
      ) {
        return;
      }
      if (!this.commitActiveEdit()) {
        this.refocusActiveEditor();
      }
    });
  }

  public startEditingCell(location: VioletDataGridCellLocation): void {
    if (this.#grid.editingCell) {
      if (sameEditingLocation(this.#grid.editingCell, location)) {
        this.refocusActiveEditor();
        return;
      }
      if (!this.commitActiveEdit()) {
        this.refocusActiveEditor();
        return;
      }
    }
    const cell = this.#deps.presentedCellAt(location);
    const nextState = beginEditingState(
      location,
      cell,
      cell ? editStringForRawValue(cell.rawValue) : "",
    );
    if (!nextState) {
      this.clearShownReason();
      if (cell?.readonlyReason) {
        this.#shownReason = { location, text: cell.readonlyReason };
        this.#grid.editAnnouncement = cell.readonlyReason;
      }
      return;
    }

    this.#grid.cellSelection = null;
    this.#grid.editAnnouncement = "";
    this.#grid.editingError = "";
    this.#editingSession = {
      id: ++this.#nextEditingSessionId,
      location: { ...location },
    };
    this.#grid.editingValue = nextState.editingValue;
    this.#grid.editingCell = nextState.editingCell;
    this.#grid.$emit("edit-start", location);
  }

  /** Takes down the reason a cell could not be edited, and leaves any other status alone. */
  public clearShownReason(): void {
    if (this.#shownReason && this.#grid.editAnnouncement === this.#shownReason.text) {
      this.#grid.editAnnouncement = "";
    }
    this.#shownReason = null;
  }

  public commitActiveEdit(): boolean {
    const session = this.#currentEditingSession();
    if (!session || this.#resolvingEditingSessionId === session.id) {
      return false;
    }

    const cell = this.#deps.presentedCellAt(session.location);
    if (!cell?.editable || cell.editor === "checkbox") {
      return this.cancelActiveEdit();
    }

    const editor = this.getActiveEditorElement();
    if (editor) {
      this.#grid.editingValue = editorStringValue(editor);
    }

    this.#resolvingEditingSessionId = session.id;
    const resolution = resolveEditingValue(cell, this.#grid.editingValue);
    this.#resolvingEditingSessionId = null;
    if (this.#editingSession?.id !== session.id) {
      return false;
    }
    if (!resolution.valid) {
      this.#grid.editingError = resolution.message;
      this.#deps.updateInteractionState();
      this.scheduleEditorRestore(session.id);
      return false;
    }

    const detail = {
      rowId: session.location.rowId,
      columnId: session.location.columnId,
      value: resolution.value,
    } satisfies VioletDataGridChangeDetail;
    this.#clearEditingSession(session.id);
    this.#grid.$emit("cell-change", detail);
    return true;
  }

  public commitEditingCellAndMove(direction: -1 | 1): void {
    const currentCell = this.#grid.editingCell;
    if (!currentCell) {
      return;
    }

    if (!this.commitActiveEdit()) {
      this.refocusActiveEditor();
      return;
    }

    const nextCell = nextTabLocation(
      this.#grid.presentedRows,
      this.#grid.presentedColumns,
      currentCell,
      direction,
    ) as VioletDataGridCellLocation | null;
    this.#deps.setActiveCell(nextCell ?? currentCell);
    this.#deps.focusActiveCell({ preventScroll: true });
  }

  public cancelActiveEdit(): boolean {
    const session = this.#currentEditingSession();
    if (!session) {
      return false;
    }

    const result = clearEditingState(session.location);
    this.#clearEditingSession(session.id);
    this.#grid.$emit("edit-cancel", result.cancelledCell);
    return true;
  }

  public syncEditingCell(): void {
    const nextState = syncEditingState({
      focusMode: this.#grid.focusMode,
      editingCell: this.#grid.editingCell,
      editingValue: this.#grid.editingValue,
      isEditableLocation: (location) => Boolean(this.#deps.presentedCellAt(location)?.editable),
    });

    if (this.#grid.editingCell && !nextState.editingCell) {
      this.cancelActiveEdit();
      return;
    }
    this.#grid.editingCell = nextState.editingCell as VioletDataGridCellLocation | null;
    this.#grid.editingValue = nextState.editingValue;
    if (this.#editingSession) {
      this.scheduleEditorRestore(this.#editingSession.id);
    }
  }

  public handleEvictedEditor(editingRowEvicted: boolean): void {
    this.#editorRecycleInProgress = true;
    const editingLocation = this.#grid.editingCell;
    const editingCell = editingLocation ? this.#deps.presentedCellAt(editingLocation) : null;
    const editingSessionId = this.#editingSession?.id;
    const committed = this.commitActiveEdit();
    if (!committed && editingSessionId && this.#editingSession?.id === editingSessionId) {
      const columnLabel = editingCell?.columnLabel ?? editingLocation?.columnId ?? "cell";
      const axis = editingRowEvicted ? "row" : "column";
      this.#grid.editAnnouncement = `Unsaved invalid edit in ${columnLabel} was cancelled because its ${axis} left the visible grid.`;
      this.cancelActiveEdit();
    }
    this.#editorRecycleInProgress = false;
  }

  public refocusActiveEditor(): void {
    this.scheduleEditorRestore(this.#editingSession?.id ?? null, true);
  }

  public getActiveEditorElement(): VioletCellEditorLike | null {
    if (!this.#grid.editingCell) {
      return null;
    }

    const rowId = CSS.escape(this.#grid.editingCell.rowId);
    const columnId = CSS.escape(this.#grid.editingCell.columnId);
    return this.#grid.shadowRoot?.querySelector(
      `.cell-editor[data-row-id="${rowId}"][data-column-id="${columnId}"]`,
    ) as VioletCellEditorLike | null;
  }

  public disconnectOverlayResizeObserver(): void {
    if (this.#overlayResizeFrame !== null) {
      cancelAnimationFrame(this.#overlayResizeFrame);
      this.#overlayResizeFrame = null;
    }
    this.#overlayResizeObserver?.disconnect();
    this.#observedOverlayTargets.clear();
  }

  public scheduleOverlayPosition(): void {
    if (this.#overlayResizeFrame !== null) {
      cancelAnimationFrame(this.#overlayResizeFrame);
    }
    this.#overlayResizeFrame = requestAnimationFrame(() => {
      this.#overlayResizeFrame = null;
      if (this.#grid.editingCell) {
        this.positionEditingOverlay();
      }
    });
  }

  /**
   * Flips the editing hint or error overlay above the editing cell when there is
   * not enough room below it inside `.table-scroll`, and bounds its height to the
   * chosen side when a narrow column wraps a long message (#1197).
   */
  public positionEditingOverlay(): void {
    const scrollContainer = this.#deps.getScrollContainer();
    const cell = cellElementForLocationInShadow(this.#grid.shadowRoot, this.#grid.editingCell);
    const overlay =
      cell?.querySelector<HTMLElement>(".cell-editor-error, .cell-editor-hint") ?? null;
    if (!scrollContainer || !cell || !overlay) {
      this.disconnectOverlayResizeObserver();
      return;
    }
    this.#observeOverlayGeometry([scrollContainer, cell, overlay]);
    positionEditingOverlayInViewport(scrollContainer, cell, overlay);
  }

  public scheduleEditorRestore(sessionId: number | null, forceFocus = false, attempt = 0): void {
    if (!sessionId) {
      return;
    }
    Updates.enqueue(() => {
      if (this.#editingSession?.id === sessionId) {
        this.positionEditingOverlay();
      }
    });
    if (this.#editorRestoreFrame !== null) {
      cancelAnimationFrame(this.#editorRestoreFrame);
    }
    this.#editorRestoreFrame = requestAnimationFrame(() => {
      this.#editorRestoreFrame = null;
      if (this.#editingSession?.id !== sessionId) {
        return;
      }
      this.positionEditingOverlay();
      const editor = this.getActiveEditorElement();
      if (!editor) {
        if (this.#presentationRetainingSessionId === sessionId && attempt < 3) {
          this.scheduleEditorRestore(sessionId, forceFocus, attempt + 1);
          return;
        }
        if (this.#presentationRetainingSessionId === sessionId) {
          this.cancelActiveEdit();
        }
        return;
      }
      if (editor === this.#editingEditorElement) {
        // FAST may move the same editor node while rebinding rows. Firefox
        // and WebKit drop focus on that move without replacing the element.
        if (forceFocus || this.#presentationRetainingSessionId === sessionId) {
          editor?.focus?.({ preventScroll: true });
        }
        if (this.#presentationRetainingSessionId === sessionId && attempt < 3) {
          this.scheduleEditorRestore(sessionId, forceFocus, attempt + 1);
          return;
        }
        this.#presentationRetainingSessionId = null;
        return;
      }
      seedEditorValue(editor, this.#grid.editingValue);
      this.#restoreEditorSelection(editor, sessionId);
      this.#editingEditorElement = editor;
      if (this.#presentationRetainingSessionId === sessionId && attempt < 3) {
        this.scheduleEditorRestore(sessionId, true, attempt + 1);
        return;
      }
      this.#presentationRetainingSessionId = null;
    });
  }

  #currentEditingSession(): VioletDataGridEditingSession | null {
    if (!this.#grid.editingCell) {
      return null;
    }
    if (sameEditingLocation(this.#editingSession?.location, this.#grid.editingCell)) {
      return this.#editingSession;
    }
    this.#editingSession = {
      id: ++this.#nextEditingSessionId,
      location: { ...this.#grid.editingCell },
    };
    return this.#editingSession;
  }

  #clearEditingSession(sessionId: number): void {
    if (this.#editingSession?.id !== sessionId) {
      return;
    }
    this.#editingSession = null;
    this.#editingEditorElement = null;
    this.#pendingEditorSelection = null;
    this.#presentationRetainingSessionId = null;
    this.#resolvingEditingSessionId = null;
    this.#clickEntrySessionId = null;
    this.#grid.editingCell = null;
    this.#grid.editingValue = "";
    this.#grid.editingError = "";
  }

  #cancelEditIfSourceTargetInvalidated(): void {
    const location = this.#grid.editingCell;
    if (!location) {
      return;
    }
    const source = this.#sourceEditability(location);
    if (!source?.editable || source.editor === "checkbox") {
      this.cancelActiveEdit();
    }
  }

  /** What the current `rows` and `columns` say, which may not be presented yet. */
  #sourceEditability({ rowId, columnId }: VioletDataGridCellLocation) {
    const row = (this.#grid.rows ?? []).find((candidate) => candidate.id === rowId);
    const column = (this.#grid.columns ?? []).find((candidate) => candidate.id === columnId);
    return row && column
      ? { ...resolveCellEditability(column, row.data), editor: column.editor }
      : null;
  }

  #observeOverlayGeometry(targets: Element[]): void {
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    this.#overlayResizeObserver ??= new ResizeObserver(() => {
      if (this.#grid.editingCell) {
        this.scheduleOverlayPosition();
      }
    });
    syncObservedTargets(this.#overlayResizeObserver, this.#observedOverlayTargets, targets);
  }

  #captureActiveEditorSelection(): void {
    const sessionId = this.#editingSession?.id;
    const editor = this.getActiveEditorElement();
    if (sessionId && editor) {
      this.#captureEditorSelection(editor, sessionId);
    }
  }

  #captureEditorSelection(editor: VioletCellEditorLike, sessionId: number): void {
    if (editor.selectionStart === null || editor.selectionStart === undefined) {
      return;
    }
    this.#pendingEditorSelection = {
      sessionId,
      start: editor.selectionStart,
      end: editor.selectionEnd ?? editor.selectionStart,
      direction: editor.selectionDirection ?? undefined,
    };
  }

  #restoreEditorSelection(editor: VioletCellEditorLike | null, sessionId: number): void {
    if (!editor) {
      return;
    }
    const selection = this.#pendingEditorSelection;
    editor.focus?.({ preventScroll: true });
    if (selection?.sessionId === sessionId && editor.setSelectionRange) {
      editor.setSelectionRange(selection.start, selection.end, selection.direction);
      this.#pendingEditorSelection = null;
      return;
    }
    focusEditorAtEnd(editor);
  }

  #isTargetWithinEditingOwnership(target: EventTarget | null): boolean {
    return isTargetOwnedByActiveEditor(
      this.getActiveEditorElement(),
      this.#grid.editingCell,
      target,
    );
  }
}
