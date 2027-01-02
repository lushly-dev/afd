import { Updates } from "@lushly-dev/fast-element";

import type { VioletDataGrid } from "./violet-data-grid";
import {
  dispatchGridClick,
  dispatchGridDoubleClick,
  dispatchGridFocusIn,
  dispatchGridKeydown,
  type GridCellEventDispatchDeps,
  type GridCellFocusActions,
} from "./violet-data-grid-cell-keyboard";
import { sameEditingLocation } from "./violet-data-grid-edit-session";
import {
  findFocusedSelectionControl,
  isGridCellElementNode,
  mergePendingCellFocusRecovery,
  type PendingCellFocusRecovery,
  reapplyActiveCellFocusAfterUpdate,
  resolvePendingRowModeFocusTarget,
  resolvePostRenderCellFocus,
  restoreSelectionControlFocusInShadow,
  scrollCellIntoScrollContainer,
  scrollGridLocationIntoView,
  suspendRovingCellTabStops,
} from "./violet-data-grid-focus-recovery";
import {
  buildHeaderKeyboardHost,
  columnHeaderFocusTargetInShadow,
  columnResizerInShadow,
  type HeaderKeyboardHost,
  handleColumnHeaderKeydownEvent,
  handleSelectionHeaderKeydownEvent,
  selectionHeaderFocusTargetInShadow,
} from "./violet-data-grid-header-nav";
import {
  createCellSelection as createNavigationCellSelection,
  firstCellLocation as resolveNavigationFirstCellLocation,
  nextCellLocationForKey as resolveNextCellLocationForKey,
} from "./violet-data-grid-navigation";
import {
  dispatchRowModeBodyKeydown,
  dispatchSelectionCellKeydown,
  focusRowModeControlInShadow,
  handleCustomCellWidgetKeydownEvent,
  resolveDataCellTabIndex,
  resolveRovingCellTarget,
  resolveRowModeBodyTargetState,
  resolveRowModeMountedRowId,
  resolveScrollContainerTabIndex,
  resolveSelectionCellTabIndex,
  rowModeInteractiveColumnsFor,
  syncCustomCellWidgetTabIndexesInShadow,
  syncVirtualScrollOffsetIfStale,
  type VioletRovingCellTarget,
} from "./violet-data-grid-roving-focus";
import type {
  VioletDataGridCellLocation,
  VioletDataGridCellRange,
  VioletFocusedSelectionControl,
  VioletRenderedRow,
} from "./violet-data-grid-types";
import {
  focusPendingColumnTarget,
  resolveHeaderTabStopColumnId,
  restoreFocusAfterRecycleFrame,
} from "./violet-data-grid-window";

export type { VioletRovingCellTarget };

export interface FocusControllerDeps extends GridCellEventDispatchDeps {
  getRowIndexById(): ReadonlyMap<string, number>;
  hasColumnMetrics(): boolean;
  hasCustomCellTemplates(): boolean;
  getRowVirtualizerScrollOffset(): number | null;
  isValidCellLocation(
    location: VioletDataGridCellLocation | null,
  ): location is VioletDataGridCellLocation;
  scrollToRowIndex(rowIndex: number): void;
  scrollToColumnIndex(colIndex: number): void;
  syncRenderedRows(): void;
  updateInteractionState(): void;
  toggleRowSelectionFromKeyboard(rowId: string): void;
}

export class VioletDataGridFocusController {
  readonly #grid: VioletDataGrid;
  readonly #deps: FocusControllerDeps;
  #columnResizeReturnTarget: HTMLElement | null = null;
  #pendingColumnFocus: {
    kind: "header" | "resizer";
    columnId: string;
    focusGeneration: number;
  } | null = null;
  #pendingColumnFocusRevision = 0;
  #editorRecycleFocusFrame: number | null = null;
  #focusGeneration = 0;
  #gridCellFocusGeneration = 0;
  #selectionControlFocusRevision = 0;
  #cellFocusRecoveryRevision = 0;
  #pendingCellFocusRecovery: PendingCellFocusRecovery | null = null;
  #pendingCellFocusRevision = 0;
  #pendingGridFocus = false;
  #pendingRowModeFocus: {
    rowId: string;
    columnId: string | null;
    focusGeneration: number;
  } | null = null;
  #pendingRowModeFocusRevision = 0;
  #managedCustomWidgetTabIndexes = new WeakMap<HTMLElement, string | null>();
  #parkingFocusOnScrollContainer = false;

  readonly #handleFocusIntent = (event: Event): void => {
    if (
      event.type === "focusin" &&
      this.#parkingFocusOnScrollContainer &&
      this.#grid.shadowRoot?.activeElement === this.#deps.getScrollContainer()
    ) {
      return;
    }
    this.#focusGeneration += 1;
    if (event.type === "focusin" && isGridCellElementNode(this.#grid.shadowRoot?.activeElement)) {
      this.#gridCellFocusGeneration = this.#focusGeneration;
    }
  };

  public constructor(grid: VioletDataGrid, deps: FocusControllerDeps) {
    this.#grid = grid;
    this.#deps = deps;
  }

  public get focusGeneration(): number {
    return this.#focusGeneration;
  }

  public connect(): void {
    this.#grid.ownerDocument.addEventListener("focusin", this.#handleFocusIntent, true);
    this.#grid.shadowRoot?.addEventListener("focusin", this.#handleFocusIntent, true);
    this.#grid.ownerDocument.addEventListener("pointerdown", this.#handleFocusIntent, true);
  }

  public disconnect(): void {
    this.#grid.ownerDocument.removeEventListener("focusin", this.#handleFocusIntent, true);
    this.#grid.shadowRoot?.removeEventListener("focusin", this.#handleFocusIntent, true);
    this.#grid.ownerDocument.removeEventListener("pointerdown", this.#handleFocusIntent, true);
    if (this.#editorRecycleFocusFrame !== null) {
      cancelAnimationFrame(this.#editorRecycleFocusFrame);
      this.#editorRecycleFocusFrame = null;
    }
    this.#selectionControlFocusRevision += 1;
    this.#cellFocusRecoveryRevision += 1;
    this.#pendingCellFocusRevision += 1;
    this.#pendingColumnFocusRevision += 1;
    this.#pendingColumnFocus = null;
    this.#pendingGridFocus = false;
    this.#pendingCellFocusRecovery = null;
  }

  public clearPendingRowModeFocus(): void {
    this.#pendingRowModeFocus = null;
  }

  public focus(options?: FocusOptions): boolean {
    this.#focusGeneration += 1;
    if (this.#grid.focusMode === "cell") {
      this.#ensureInitialActiveCell();
      return this.focusActiveCell({ preventScroll: options?.preventScroll ?? false });
    }
    return false;
  }

  public firstCellLocation(): VioletDataGridCellLocation | null {
    return resolveNavigationFirstCellLocation(
      this.#grid.presentedRows,
      this.#grid.presentedColumns,
    ) as VioletDataGridCellLocation | null;
  }

  public rovingCellTarget(): VioletRovingCellTarget {
    return resolveRovingCellTarget({
      focusMode: this.#grid.focusMode,
      selectionMode: this.#grid.selectionMode,
      presentedRows: this.#grid.presentedRows,
      rowIndexById: this.#deps.getRowIndexById(),
      focusedSelectionRowId: this.#grid.focusedSelectionRowId,
      activeCell: this.#grid.activeCell,
      isValidCellLocation: (loc) => this.#deps.isValidCellLocation(loc),
      firstCellLocation: () => this.firstCellLocation(),
    });
  }

  public scrollContainerTabIndex(): string {
    return resolveScrollContainerTabIndex(
      this.#grid.focusMode,
      this.#grid.presentedRows.length,
      this.rovingCellTarget(),
      this.#grid.rovingCellMounted,
    );
  }

  public selectionCellTabIndexFor(rowId: string): string | null {
    return resolveSelectionCellTabIndex(
      this.#grid.focusMode,
      this.#grid.selectionMode,
      this.rovingCellTarget(),
      rowId,
    );
  }

  public cellTabIndexFor(rowId: string, columnId: string): string | null {
    return resolveDataCellTabIndex(this.#grid.focusMode, this.rovingCellTarget(), rowId, columnId);
  }

  public rowSelectionControlTabIndexFor(rowId: string): number {
    if (this.#grid.focusMode !== "row") return -1;
    const target = this.#resolveRowModeBodyTarget();
    return target && target.rowId === rowId && target.columnId === null ? 0 : -1;
  }

  public cellCheckboxTabIndexFor(rowId: string, columnId: string): number {
    if (this.#grid.focusMode !== "row") return -1;
    const target = this.#resolveRowModeBodyTarget();
    return target && target.rowId === rowId && target.columnId === columnId ? 0 : -1;
  }

  public columnHeaderTabIndexFor(columnId: string): string {
    if (
      this.#grid.focusMode === "cell" ||
      (this.#grid.headerFocusSelection && this.#grid.hasSelectAllHeaderControl)
    ) {
      return "-1";
    }
    void this.#grid.horizontalPaddingStart;
    void this.#grid.horizontalPaddingEnd;
    const tabStopColumnId = resolveHeaderTabStopColumnId({
      presentedColumns: this.#grid.presentedColumns,
      renderedColumns: this.#grid.renderedColumns,
      headerFocusColumnId: this.#grid.headerFocusColumnId,
      virtualize: this.#grid.virtualize,
    });
    return columnId === tabStopColumnId ? "0" : "-1";
  }

  public handleGridFocus(event?: FocusEvent): void {
    if (
      this.#grid.focusMode !== "cell" ||
      this.#parkingFocusOnScrollContainer ||
      (event && event.target !== this.#deps.getScrollContainer())
    ) {
      return;
    }
    this.#ensureInitialActiveCell();
    this.focusActiveCell({ preventScroll: true });
  }

  public handleGridFocusIn(event: FocusEvent): void {
    dispatchGridFocusIn(this.#grid, (rowId) => this.setFocusedSelectionRow(rowId), event);
  }

  public handleGridKeydown(event: KeyboardEvent): boolean {
    return dispatchGridKeydown(this.#grid, this.#deps, this.#focusActions(), event);
  }

  public handleGridClick(event: Event): boolean {
    return dispatchGridClick(this.#grid, this.#deps, this.#focusActions(), event);
  }

  public handleGridDoubleClick(event: MouseEvent): boolean {
    return dispatchGridDoubleClick(this.#grid, this.#deps, event);
  }

  public handleSelectionHeaderFocus(event: FocusEvent): void {
    if (
      this.#grid.hasSelectAllHeaderControl &&
      event.target === this.#selectionHeaderFocusTarget()
    ) {
      this.#grid.headerFocusSelection = true;
      this.#syncVirtualScrollIfStale();
    }
  }

  public handleSelectionHeaderKeydown(event: KeyboardEvent): boolean {
    return handleSelectionHeaderKeydownEvent(this.#headerKeyboardHost(), event);
  }

  public handleColumnHeaderFocus(columnId: string, event: FocusEvent): void {
    if (event.target === columnHeaderFocusTargetInShadow(this.#grid.shadowRoot, columnId)) {
      this.#grid.headerFocusSelection = false;
      this.#grid.headerFocusColumnId = columnId;
      this.#syncVirtualScrollIfStale();
    }
  }

  public handleColumnHeaderKeydown(columnId: string, event: KeyboardEvent): boolean {
    return handleColumnHeaderKeydownEvent(this.#headerKeyboardHost(), columnId, event);
  }

  public setActiveCell(
    location: VioletDataGridCellLocation,
    options: { extendRange?: boolean } = {},
  ): void {
    const extendRange = options.extendRange ?? false;

    if (!sameEditingLocation(this.#grid.activeCell, location)) {
      this.#grid.editAnnouncement = "";
    }

    this.#grid.focusedSelectionRowId = null;

    if (extendRange) {
      const anchor = this.#grid.cellSelection?.anchor ?? this.#grid.activeCell ?? location;
      this.#grid.cellSelection = createNavigationCellSelection(
        anchor,
        location,
      ) as VioletDataGridCellRange | null;
    } else if (this.#grid.cellSelection) {
      this.#grid.cellSelection = null;
    }

    this.#grid.activeCell = location;
    this.#deps.updateInteractionState();
  }

  public setFocusedSelectionRow(rowId: string): void {
    if (this.#grid.selectionMode === "none" || !this.#deps.getRowIndexById().has(rowId)) {
      return;
    }
    this.#grid.editAnnouncement = "";
    this.#grid.fillAnnouncement = "";
    if (this.#grid.cellSelection) {
      this.#grid.cellSelection = null;
    }
    this.#grid.focusedSelectionRowId = rowId;
    this.#deps.updateInteractionState();
  }

  public focusActiveCell(
    options: { preventScroll?: boolean; scrollIntoView?: boolean } = {},
  ): boolean {
    const preventScroll = options.preventScroll ?? true;
    const revision = ++this.#pendingCellFocusRevision;
    let cell = this.getActiveGridCellElement();
    if (!cell && this.#grid.focusMode === "cell" && this.rovingCellTarget()) {
      this.#syncVirtualScrollIfStale();
      cell = this.getActiveGridCellElement();
    }
    if (cell) {
      this.#pendingGridFocus = false;
      if (options.scrollIntoView) {
        scrollCellIntoScrollContainer(
          cell,
          this.#deps.getScrollContainer(),
          false,
          this.#grid.stickyHeader,
        );
      }
      cell.focus({ preventScroll });
      // Capture generation after `cell.focus()` so our own synchronous `focusin` does not
      // make the post-update re-check treat our own focus move as an outside departure.
      const focusGeneration = this.#focusGeneration;
      // Re-apply focus after FAST's `Updates` microtask in case `renderedRows.splice`
      // replaced the `<tr>`/`<td>` DOM nodes right after this synchronous call.
      Updates.enqueue(() => {
        if (
          revision !== this.#pendingCellFocusRevision ||
          !this.#grid.$fastController.isConnected ||
          this.#grid.editingCell ||
          this.#focusGeneration !== focusGeneration
        ) {
          return;
        }
        reapplyActiveCellFocusAfterUpdate({
          grid: this.#grid,
          ownerDocument: this.#grid.ownerDocument,
          shadowRoot: this.#grid.shadowRoot,
          current: this.getActiveGridCellElement(),
          preventScroll,
        });
      });
      return true;
    }

    if (this.#grid.focusMode === "cell" && this.rovingCellTarget()) {
      this.#pendingGridFocus = true;
      this.ensureRovingRowVisible();
      if (!this.#pendingGridFocus) {
        return true;
      }
      if (this.#grid.shadowRoot?.activeElement !== this.#deps.getScrollContainer()) {
        this.parkFocusOnScrollContainer();
      }
    }
    return false;
  }

  public ensureActiveCellVisible(): void {
    const activeCell = this.#grid.activeCell;
    if (!activeCell) return;
    scrollGridLocationIntoView({
      virtualize: this.#grid.virtualize,
      stickyHeader: this.#grid.stickyHeader,
      rowIndex: this.#deps.getRowIndexById().get(activeCell.rowId),
      colIndex: this.#deps.getColumnIndexById().get(activeCell.columnId),
      hasColumnMetrics: this.#deps.hasColumnMetrics(),
      scrollToRowIndex: (idx) => this.#deps.scrollToRowIndex(idx),
      scrollToColumnIndex: (idx) => this.#deps.scrollToColumnIndex(idx),
      getCellElement: () => this.getActiveCellElement(),
      getScrollContainer: () => this.#deps.getScrollContainer(),
    });
  }

  public ensureRovingRowVisible(): void {
    if (this.#grid.focusedSelectionRowId) {
      scrollGridLocationIntoView({
        virtualize: this.#grid.virtualize,
        stickyHeader: this.#grid.stickyHeader,
        rowIndex: this.#deps.getRowIndexById().get(this.#grid.focusedSelectionRowId),
        scrollToRowIndex: (idx) => this.#deps.scrollToRowIndex(idx),
        getCellElement: () => this.#selectionCellElementForRow(this.#grid.focusedSelectionRowId),
        getScrollContainer: () => this.#deps.getScrollContainer(),
      });
      return;
    }

    this.ensureActiveCellVisible();
  }

  public parkFocusOnScrollContainer(): void {
    const scrollContainer = this.#deps.getScrollContainer();
    if (!scrollContainer) {
      return;
    }
    this.#parkingFocusOnScrollContainer = true;
    try {
      scrollContainer.focus({ preventScroll: true });
    } finally {
      this.#parkingFocusOnScrollContainer = false;
    }
  }

  public focusColumnHeader(columnId: string): boolean {
    return this.#focusOrScrollToColumnTarget(
      "header",
      columnId,
      columnHeaderFocusTargetInShadow(this.#grid.shadowRoot, columnId),
    );
  }

  public focusColumnResizer(columnId: string, returnTarget: HTMLElement | null): boolean {
    this.#columnResizeReturnTarget = returnTarget;
    return this.#focusOrScrollToColumnTarget(
      "resizer",
      columnId,
      columnResizerInShadow(this.#grid.shadowRoot, columnId),
    );
  }

  public returnFocusFromColumnResizer(columnId: string): void {
    const returnTarget = this.#columnResizeReturnTarget;
    this.#columnResizeReturnTarget = null;
    const fallback =
      columnHeaderFocusTargetInShadow(this.#grid.shadowRoot, columnId) ??
      this.#deps.getScrollContainer();
    (returnTarget?.isConnected ? returnTarget : fallback)?.focus({ preventScroll: true });
  }

  public getActiveCellElement(): HTMLTableCellElement | null {
    const activeCell = this.#grid.activeCell;
    if (!activeCell) return null;
    return this.#grid.shadowRoot?.getElementById(
      this.#grid.cellIdFor(activeCell.rowId, activeCell.columnId),
    ) as HTMLTableCellElement | null;
  }

  public getActiveGridCellElement(): HTMLTableCellElement | null {
    return this.#grid.focusedSelectionRowId
      ? this.#selectionCellElementForRow(this.#grid.focusedSelectionRowId)
      : this.getActiveCellElement();
  }

  public focusedSelectionControl(): VioletFocusedSelectionControl | null {
    return findFocusedSelectionControl(this.#grid.shadowRoot, this.#focusGeneration);
  }

  public syncRowModeMountedRowId(rows: readonly VioletRenderedRow[]): void {
    const scroller = this.#deps.getScrollContainer();
    this.#grid.rowModeMountedRowId = resolveRowModeMountedRowId(
      rows,
      this.#grid.rowModeFocusRowId,
      this.#grid.virtualize,
      scroller?.scrollTop ?? 0,
      Math.max(0, scroller?.clientHeight ?? 0),
    );
  }

  public restoreSelectionControlFocus(focused: VioletFocusedSelectionControl | null): void {
    if (!focused) return;
    const revision = ++this.#selectionControlFocusRevision;
    Updates.enqueue(() => {
      if (
        revision !== this.#selectionControlFocusRevision ||
        !this.#grid.$fastController.isConnected
      )
        return;
      restoreSelectionControlFocusInShadow({
        grid: this.#grid,
        ownerDocument: this.#grid.ownerDocument,
        shadowRoot: this.#grid.shadowRoot,
        scrollContainer: this.#deps.getScrollContainer(),
        focused,
        focusGeneration: this.#focusGeneration,
        virtualize: this.#grid.virtualize,
        focusMode: this.#grid.focusMode,
        rowModeMountedRowId: this.#grid.rowModeMountedRowId,
      });
    });
  }

  public recheckPendingColumnFocusAfterRender(): void {
    if (!this.#pendingColumnFocus) return;
    const revision = ++this.#pendingColumnFocusRevision;
    Updates.enqueue(() => {
      if (
        revision !== this.#pendingColumnFocusRevision ||
        !this.#grid.$fastController.isConnected ||
        !this.#pendingColumnFocus
      ) {
        return;
      }
      const outcome = focusPendingColumnTarget({
        grid: this.#grid,
        ownerDocument: this.#grid.ownerDocument,
        shadowRoot: this.#grid.shadowRoot,
        pending: this.#pendingColumnFocus,
        focusGeneration: this.#focusGeneration,
        getHeaderTarget: (id) => columnHeaderFocusTargetInShadow(this.#grid.shadowRoot, id),
        getResizerTarget: (id) => columnResizerInShadow(this.#grid.shadowRoot, id),
      });
      if (outcome !== "waiting") this.#pendingColumnFocus = null;
    });
  }

  public recheckRowModeFocusAfterRender(): void {
    const pending = this.#pendingRowModeFocus;
    if (!pending || this.#grid.focusMode !== "row") return;
    const revision = ++this.#pendingRowModeFocusRevision;
    Updates.enqueue(() => {
      const current = this.#pendingRowModeFocus;
      if (
        revision !== this.#pendingRowModeFocusRevision ||
        !this.#grid.$fastController.isConnected ||
        this.#grid.focusMode !== "row" ||
        !current
      ) {
        return;
      }
      const outcome = resolvePendingRowModeFocusTarget({
        grid: this.#grid,
        ownerDocument: this.#grid.ownerDocument,
        shadowRoot: this.#grid.shadowRoot,
        pending: current,
        focusGeneration: this.#focusGeneration,
        focusControl: (rowId, columnId) =>
          focusRowModeControlInShadow(this.#grid.shadowRoot, rowId, columnId, {
            preventScroll: false,
          }),
      });
      if (outcome === "clear") this.#pendingRowModeFocus = null;
    });
  }

  public recheckCellFocusAfterRender(
    hadGridCellFocus: boolean,
    focusGeneration: number,
    didSpliceRenderedRows: boolean,
  ): void {
    if (
      this.#grid.focusMode !== "cell" ||
      (!hadGridCellFocus &&
        !didSpliceRenderedRows &&
        !this.#pendingGridFocus &&
        !this.#pendingCellFocusRecovery)
    ) {
      return;
    }

    const pending = mergePendingCellFocusRecovery(
      this.#pendingCellFocusRecovery,
      hadGridCellFocus,
      focusGeneration,
    );
    this.#pendingCellFocusRecovery = pending;

    const revision = ++this.#cellFocusRecoveryRevision;
    Updates.enqueue(() => {
      if (revision !== this.#cellFocusRecoveryRevision) return;
      this.#pendingCellFocusRecovery = null;
      if (!this.#grid.$fastController.isConnected || this.#grid.editingCell) return;
      resolvePostRenderCellFocus({
        grid: this.#grid,
        ownerDocument: this.#grid.ownerDocument,
        shadowRoot: this.#grid.shadowRoot,
        pendingGridFocus: this.#pendingGridFocus,
        pending,
        focusGeneration: this.#focusGeneration,
        gridCellFocusGeneration: this.#gridCellFocusGeneration,
        activeCell: this.getActiveGridCellElement(),
        clearPendingGridFocus: () => {
          this.#pendingGridFocus = false;
        },
        ensureCellVisible: (cell) => {
          scrollCellIntoScrollContainer(
            cell,
            this.#deps.getScrollContainer(),
            false,
            this.#grid.stickyHeader,
          );
        },
        parkFocusOnScrollContainer: () => this.parkFocusOnScrollContainer(),
      });
    });
  }

  public scheduleRecycleFocusRestore(): void {
    if (this.#editorRecycleFocusFrame !== null) {
      cancelAnimationFrame(this.#editorRecycleFocusFrame);
    }
    const focusGeneration = this.#focusGeneration;
    this.#editorRecycleFocusFrame = requestAnimationFrame(() => {
      this.#editorRecycleFocusFrame = null;
      restoreFocusAfterRecycleFrame({
        grid: this.#grid,
        ownerDocument: this.#grid.ownerDocument,
        isConnected: this.#grid.$fastController.isConnected,
        hasEditingCell: Boolean(this.#grid.editingCell),
        focusGeneration: this.#focusGeneration,
        capturedFocusGeneration: focusGeneration,
        getActiveGridCellElement: () => this.getActiveGridCellElement(),
        parkFocusOnScrollContainer: () => this.parkFocusOnScrollContainer(),
      });
    });
  }

  public syncCustomCellWidgetTabIndexes(): void {
    if (!this.#grid.$fastController.isConnected) {
      return;
    }
    syncCustomCellWidgetTabIndexesInShadow(
      this.#grid.shadowRoot,
      this.#grid.focusMode,
      this.#managedCustomWidgetTabIndexes,
      this.#deps.hasCustomCellTemplates(),
    );
  }

  #ensureInitialActiveCell(): void {
    if (
      !this.#grid.focusedSelectionRowId &&
      !this.#grid.activeCell &&
      this.#grid.presentedRows.length > 0 &&
      this.#grid.presentedColumns.length > 0
    ) {
      this.#grid.activeCell = this.firstCellLocation();
    }
  }

  #syncVirtualScrollIfStale(): void {
    syncVirtualScrollOffsetIfStale(
      this.#grid.virtualize,
      this.#deps.getScrollContainer(),
      this.#deps.getRowVirtualizerScrollOffset(),
      () => Updates.process(),
    );
  }

  #selectionCellElementForRow(rowId: string | null): HTMLTableCellElement | null {
    return rowId
      ? (this.#grid.shadowRoot?.querySelector<HTMLTableCellElement>(
          `td.selection-cell[data-selection-row-id="${CSS.escape(rowId)}"]`,
        ) ?? null)
      : null;
  }

  #selectionHeaderFocusTarget(): HTMLElement | null {
    return selectionHeaderFocusTargetInShadow(
      this.#grid.shadowRoot,
      this.#grid.hasSelectAllHeaderControl,
      this.#grid.focusMode,
      this.#grid.selectionMode,
    );
  }

  #pageRows(): number | undefined {
    const scroll = this.#deps.getScrollContainer();
    if (!this.#grid.virtualize || !this.#grid.stickyHeader || !scroll) return undefined;
    const headerHeight = scroll.querySelector("thead")?.offsetHeight ?? 0;
    const rowHeight = this.getActiveCellElement()?.offsetHeight || this.#grid.estimatedRowHeight;
    return Math.max(1, Math.floor((scroll.clientHeight - headerHeight) / rowHeight));
  }

  #focusActions(): GridCellFocusActions {
    return {
      handleRowModeBodyKeydown: (e) => this.#handleRowModeBodyKeydown(e),
      handleCustomCellWidgetKeydown: (w, e) => this.#handleCustomCellWidgetKeydown(w, e),
      handleSelectionCellKeydown: (e, t, m) => this.#handleSelectionCellKeydown(e, t, m),
      focusColumnResizer: (id, target) => this.focusColumnResizer(id, target),
      getActiveGridCellElement: () => this.getActiveGridCellElement(),
      getActiveCellElement: () => this.getActiveCellElement(),
      columnHeaderFocusTargetFor: (id) =>
        columnHeaderFocusTargetInShadow(this.#grid.shadowRoot, id),
      focusColumnHeader: (id) => this.focusColumnHeader(id),
      setFocusedSelectionRow: (rowId) => this.setFocusedSelectionRow(rowId),
      nextCellLocationForKey: (e, key) =>
        resolveNextCellLocationForKey({
          rows: this.#grid.presentedRows,
          columns: this.#grid.presentedColumns,
          activeCell: this.#grid.activeCell,
          key: key ?? e.key,
          pageRows:
            !e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "PageDown" || e.key === "PageUp")
              ? this.#pageRows()
              : undefined,
          metaKey: e.ctrlKey || e.metaKey,
        }) as VioletDataGridCellLocation | null,
      setActiveCell: (loc, opts) => this.setActiveCell(loc, opts),
      focusActiveCell: (opts) => this.focusActiveCell(opts),
    };
  }

  #resolveRowModeBodyTarget(): { rowId: string; columnId: string | null } | null {
    void this.#grid.horizontalPaddingStart;
    void this.#grid.horizontalPaddingEnd;
    const mountedColumnIds =
      this.#grid.virtualize && this.#deps.hasColumnMetrics()
        ? new Set(this.#grid.renderedColumns.map((column) => column.id))
        : null;
    return resolveRowModeBodyTargetState({
      focusMode: this.#grid.focusMode,
      presentedRows: this.#grid.presentedRows,
      columns: rowModeInteractiveColumnsFor(this.#grid.selectionMode, this.#grid.presentedColumns),
      rowIndexById: this.#deps.getRowIndexById(),
      rowModeFocusRowId: this.#grid.rowModeFocusRowId,
      rowModeFocusColumnId: this.#grid.rowModeFocusColumnId,
      rowModeMountedRowId: this.#grid.rowModeMountedRowId,
      virtualize: this.#grid.virtualize,
      mountedColumnIds,
    });
  }

  #headerKeyboardHost(): HeaderKeyboardHost {
    return buildHeaderKeyboardHost(this.#grid, {
      focusColumnHeader: (id) => this.focusColumnHeader(id),
      focusColumnResizer: (id, target) => this.focusColumnResizer(id, target),
      temporarilySuspendRovingCellTabStop: () => this.#temporarilySuspendRovingCellTabStop(),
      setActiveCell: (loc) => this.setActiveCell(loc),
      focusActiveCell: (opts) => {
        this.#ensureInitialActiveCell();
        return this.focusActiveCell(opts);
      },
      setFocusedSelectionRow: (rowId) => this.setFocusedSelectionRow(rowId),
      syncVirtualizerScrollIfStale: () => this.#syncVirtualScrollIfStale(),
    });
  }

  #focusOrScrollToColumnTarget(
    kind: "header" | "resizer",
    columnId: string,
    mounted: HTMLElement | null,
  ): boolean {
    if (mounted) {
      this.#pendingColumnFocus = null;
      mounted.focus();
      return true;
    }
    const colIndex = this.#deps.getColumnIndexById().get(columnId);
    if (!this.#grid.virtualize || !this.#deps.hasColumnMetrics() || colIndex === undefined) {
      return false;
    }
    this.#pendingColumnFocus = { kind, columnId, focusGeneration: this.#focusGeneration };
    this.#deps.scrollToColumnIndex(colIndex);
    this.#deps.syncRenderedRows();
    this.recheckPendingColumnFocusAfterRender();
    return true;
  }

  #handleSelectionCellKeydown(
    event: KeyboardEvent,
    target: HTMLElement | null,
    moveDomFocus: boolean,
  ): boolean {
    return dispatchSelectionCellKeydown(
      this.#grid,
      {
        getRowIndexById: () => this.#deps.getRowIndexById(),
        toggleRowSelectionFromKeyboard: (rowId) => this.#deps.toggleRowSelectionFromKeyboard(rowId),
        focusColumnHeader: (id) => this.focusColumnHeader(id),
        setFocusedSelectionRow: (rowId) => this.setFocusedSelectionRow(rowId),
        setActiveCell: (loc) => this.setActiveCell(loc),
        focusActiveCell: (opts) => this.focusActiveCell(opts),
      },
      event,
      target,
      moveDomFocus,
    );
  }

  #handleRowModeBodyKeydown(event: KeyboardEvent): boolean {
    return dispatchRowModeBodyKeydown(
      this.#grid,
      {
        getRowIndexById: () => this.#deps.getRowIndexById(),
        getColumnIndexById: () => this.#deps.getColumnIndexById(),
        hasColumnMetrics: () => this.#deps.hasColumnMetrics(),
        getFocusGeneration: () => this.#focusGeneration,
        scrollToRowIndex: (idx) => this.#deps.scrollToRowIndex(idx),
        scrollToColumnIndex: (idx) => this.#deps.scrollToColumnIndex(idx),
        setPendingRowModeFocus: (pending) => {
          this.#pendingRowModeFocus = pending;
        },
      },
      event,
    );
  }

  #temporarilySuspendRovingCellTabStop(): void {
    suspendRovingCellTabStops(this.#grid.shadowRoot, () =>
      this.#grid.$fastController.isConnected && this.#grid.focusMode === "cell"
        ? this.getActiveGridCellElement()
        : null,
    );
  }

  #handleCustomCellWidgetKeydown(widget: HTMLElement, event: KeyboardEvent): boolean {
    return handleCustomCellWidgetKeydownEvent(
      {
        setActiveCell: (location) => this.setActiveCell(location),
        focusActiveCell: (options) => this.focusActiveCell(options),
        temporarilySuspendRovingCellTabStop: () => this.#temporarilySuspendRovingCellTabStop(),
      },
      widget,
      event,
    );
  }
}
