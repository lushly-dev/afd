import type { PartialFASTElementDefinition } from "@lushly-dev/fast-element";
import { attr, FASTElement, lengthOf, observable, Updates } from "@lushly-dev/fast-element";

import type { VirtualItem } from "@tanstack/virtual-core";
import { styles } from "./violet-data-grid.styles";
import { template } from "./violet-data-grid.template";
import {
  normalizePastedText as normalizeGridPastedText,
  VioletDataGridClipboardController,
} from "./violet-data-grid-clipboard";
import { VioletDataGridDescriptionController } from "./violet-data-grid-descriptions";
import {
  sameEditingLocation,
  VioletDataGridEditSessionController,
} from "./violet-data-grid-edit-session";
import {
  clampFillBoundsToEditableTargets as clampEditableFillBounds,
  VioletDataGridFillController,
} from "./violet-data-grid-fill";
import { VioletDataGridFocusController } from "./violet-data-grid-focus";
import { createCellSelection as createNavigationCellSelection } from "./violet-data-grid-navigation";
import {
  locationFromMouseEventInShadow,
  VioletDataGridPointerController,
} from "./violet-data-grid-pointer";
import { sanitizeForId, VioletDataGridRenderSyncController } from "./violet-data-grid-render-sync";
import { VioletDataGridResizeController } from "./violet-data-grid-resize";
import { rowSelectionExtent, summarizeRows, withRowSelected } from "./violet-data-grid-selection";
import type {
  VioletCellEditorLike,
  VioletCheckboxLike,
  VioletDataGridAlignment,
  VioletDataGridBounds,
  VioletDataGridCellEditorTemplate,
  VioletDataGridCellLocation,
  VioletDataGridCellRange,
  VioletDataGridCellTemplate,
  VioletDataGridCellTemplateContext,
  VioletDataGridChangeDetail,
  VioletDataGridColumn,
  VioletDataGridColumnWidthDetail,
  VioletDataGridCopyDetail,
  VioletDataGridDensity,
  VioletDataGridEditor,
  VioletDataGridEditorOption,
  VioletDataGridFillDetail,
  VioletDataGridFillDirection,
  VioletDataGridFilterState,
  VioletDataGridFocusMode,
  VioletDataGridPasteDetail,
  VioletDataGridRow,
  VioletDataGridSelectionMode,
  VioletDataGridSort,
  VioletDataGridSortDirection,
  VioletDataGridSortMode,
  VioletPresentedCell,
  VioletPresentedColumn,
  VioletPresentedRow,
  VioletRenderedRow,
  VioletTextFieldLike,
} from "./violet-data-grid-types";
import {
  booleanCellValue as normalizeBooleanCellValue,
  resolveEditingValue,
} from "./violet-data-grid-values";

export {
  resolveCellEditability,
  type VioletDataGridCellEditability,
} from "./violet-data-grid-editability";
export type {
  VioletDataGridAlignment,
  VioletDataGridBounds,
  VioletDataGridCellEditorTemplate,
  VioletDataGridCellLocation,
  VioletDataGridCellRange,
  VioletDataGridCellTemplate,
  VioletDataGridCellTemplateContext,
  VioletDataGridChangeDetail,
  VioletDataGridColumn,
  VioletDataGridColumnWidthDetail,
  VioletDataGridCopyDetail,
  VioletDataGridDensity,
  VioletDataGridEditor,
  VioletDataGridEditorOption,
  VioletDataGridFillDetail,
  VioletDataGridFillDirection,
  VioletDataGridFilterState,
  VioletDataGridFocusMode,
  VioletDataGridPasteDetail,
  VioletDataGridRow,
  VioletDataGridSelectionMode,
  VioletDataGridSort,
  VioletDataGridSortDirection,
  VioletDataGridSortMode,
};

/**
 * Violet reusable data grid component.
 *
 * @summary Semantic table-first data grid for FAST-AF and Violet.
 * @fires sort-change - Emitted when the user changes sort intent.
 * @fires selection-change - Emitted when row selection changes.
 * @fires filter-change - Emitted when the built-in filter input changes.
 * @fires active-cell-change - Emitted when the active cell changes in cell focus mode.
 * @fires cell-selection-change - Emitted when the rectangular cell selection changes.
 * @fires cell-copy - Emitted when an active cell or current range is copied as tab-separated text (quotes cells containing tabs, newlines or quotes and writes a blank single-cell row as `""`).
 * @fires cell-copy-error - Emitted when writing to the clipboard fails or the async clipboard API is unavailable; detail includes the copy payload and `error`.
 * @fires cell-paste - Emitted when pasted text is mapped onto editable cells.
 * @fires cell-fill - Emitted when an autofill drag, or `fillSelection()`, maps source cells onto a larger target range.
 * @fires column-width-change - Emitted when a column width is resized or autosized.
 * @fires edit-start - Emitted when a cell enters edit mode.
 * @fires edit-cancel - Emitted when a cell edit is cancelled.
 * @fires cell-change - Emitted when a cell edit is committed.
 * @remarks In cell focus mode the table exposes `role="grid"` with `aria-multiselectable="true"` and
 * `role="gridcell"` on body cells, using roving `tabindex` on real cells so the grid adds one Tab stop
 * regardless of row count, selection columns or checkbox columns. Arrow keys, Home and End move focus
 * between cells (including selection cells, which toggle with Space); ArrowUp from the first row moves
 * focus to the column header (and ArrowLeft/Home reaches select-all), ArrowDown returns to the first row,
 * and Shift+Tab returns to the active cell. When the active virtualized row unmounts, `.table-scroll`
 * becomes the single Tab stop and focusing it scrolls the active cell back into view. In row focus mode
 * native table semantics are kept, headers share one roving Tab stop (including select-all) and interactive
 * selection/checkbox controls in the body share at most one roving Tab stop. Enter or Space on a sortable
 * header sorts it. Column resizers are not Tab stops: Ctrl+Alt+R on any column header, or on the active
 * cell in cell focus mode, moves focus to that column's resizer. ArrowLeft/ArrowRight resize it (Shift for
 * larger steps), Enter autosizes it and Escape returns focus to where it came from.
 * Virtualized mode uses TanStack Virtual core. The density-aware estimate bootstraps layout,
 * then rendered rows are measured so theme target sizes and expanded cell controls remain aligned.
 * @slot - Optional default slot rendered above the table region.
 * @slot toolbar - Optional toolbar content rendered alongside grid metadata.
 * @slot empty - Content rendered when no rows are available.
 * @slot loading - Content rendered while the grid is busy.
 * @csspart toolbar - Toolbar wrapper for filter and toolbar actions.
 * @csspart table - Root semantic table element.
 * @csspart head - Table head region.
 * @csspart body - Table body region.
 * @csspart header-row - Header row wrapper.
 * @csspart header-cell - Header cell surface.
 * @csspart selection-header-cell - The selection column's header cell (also a header-cell part).
 * @csspart row - Body row wrapper.
 * @csspart current-row - The row `current-row-id` names (also a row part).
 * @csspart cell - Body cell surface.
 * @csspart active-cell - Active cell state hook.
 * @csspart fill-preview-cell - Autofill preview cell hook.
 * @csspart selected-cell - Selected range cell state hook.
 * @csspart selected-range-edge - Selected range boundary hook.
 * @csspart edit-status - Visible live status for edit lifecycle feedback.
 * @csspart empty-state - Empty-state container.
 * @csspart loading-state - Busy/loading overlay container.
 * @cssproperty --violet-data-grid-default-column-width - Width used when a column has no explicit width.
 * @cssproperty --violet-data-grid-virtualized-max-block-size - Optional maximum virtual viewport height;
 * set to `none` when the grid should fill a definite-height parent.
 * @cssproperty --violet-data-grid-row-hover-background - Color over every cell of the row under the
 * pointer. Transparent by default. Hover lies over current, which lies over selected; a cell's own
 * active, range or fill color replaces all three.
 * @cssproperty --violet-data-grid-row-current-background - Color over every cell of the current row.
 * Transparent by default.
 * @cssproperty --violet-data-grid-row-selected-background - Color over every cell of a selected row.
 * Transparent by default.
 * @cssproperty --violet-data-grid-row-current-line - Color of the line under the current row.
 * Defaults to the strong border color.
 */
export class VioletDataGrid extends FASTElement {
  #internals: ElementInternals;

  /**
   * Selection behavior for the grid.
   * Uses reflected primitive attribute state for HTML configuration.
   */
  declare public selectionMode: VioletDataGridSelectionMode;

  /**
   * Verb for what a single-selection radio does, such as "Open": radios are named
   * "<selection-label> <row label>" and the selection column header "<selection-label>". Only
   * with `selection-mode="single"`.
   */
  declare public selectionLabel: string | null;

  /**
   * Identifier of the row in hand, such as one open in a side panel. The grid draws a line under it,
   * gives it `aria-current="true"` and describes it when focus arrives. It is separate from
   * `selectedRowIds`, and the grid never sets it.
   */
  declare public currentRowId: string | null;

  /** Words a screen reader hears when focus arrives in the current row: "Current row" by default. */
  declare public currentRowLabel: string | null;

  /**
   * Marks each cell that cannot be edited with `aria-readonly="true"`, so a screen reader can tell
   * it from one that can. Only with `focus-mode="cell"`.
   */
  declare public announceReadonly: boolean;

  /**
   * Enables sticky table headers.
   */
  declare public stickyHeader: boolean;

  /**
   * Marks the grid as busy and shows the loading overlay.
   */
  declare public busy: boolean;

  /**
   * Enables windowed row rendering for large data sets.
   */
  declare public virtualize: boolean;

  /**
   * Density variant for the grid row spacing.
   */
  declare public density: VioletDataGridDensity;

  /**
   * With `cell`, arrow keys move between cells and `editable` cells open an editor. With `row`, the
   * default, they move only between selection controls and editable checkboxes, which still toggle,
   * and no cell opens an editor.
   */
  declare public focusMode: VioletDataGridFocusMode;

  /**
   * Sorting behavior for the grid.
   * Local mode reorders rows in the component, external mode only reflects sort state and emits intent.
   */
  declare public sortMode: VioletDataGridSortMode;

  /**
   * Column definitions for the grid.
   */
  declare public columns: VioletDataGridColumn[];

  /**
   * Optional persisted width overrides keyed by column identifier.
   */
  declare public columnWidths: Record<string, string>;

  /**
   * Row data for the grid.
   */
  declare public rows: VioletDataGridRow[];

  /**
   * Shows a filter field in the toolbar. The grid does not filter: when the text changes it
   * emits `filter-change` with the text as `query`, and the application sets `rows` to the ones that
   * match.
   */
  declare public showFilter: boolean;

  /**
   * Current sort descriptor.
   */
  declare public sort: VioletDataGridSort | null;

  /**
   * Optional built-in filter state.
   */
  declare public filterState: VioletDataGridFilterState;

  /**
   * Controlled or uncontrolled selected row identifiers.
   */
  declare public selectedRowIds: string[];

  declare public presentedColumns: VioletPresentedColumn[];
  declare public renderedColumns: VioletPresentedColumn[];
  declare public horizontalPaddingStart: number;
  declare public horizontalPaddingEnd: number;

  declare public presentedRows: VioletPresentedRow[];

  declare public renderedRows: VioletRenderedRow[];

  /**
   * Currently active data cell when cell focus mode is enabled.
   */
  declare public activeCell: VioletDataGridCellLocation | null;

  /**
   * Current rectangular cell selection when range selection is active.
   */
  declare public cellSelection: VioletDataGridCellRange | null;

  /**
   * Cell currently being edited.
   */
  declare public editingCell: VioletDataGridCellLocation | null;

  declare public editingValue: string;

  /** Accessible validation explanation for the active editor. */
  declare public editingError: string;

  /** Visible live feedback for terminal edit lifecycle events. */
  declare public editAnnouncement: string;

  /** Live feedback from the built-in single-pointer fill actions. */
  declare public fillAnnouncement: string;

  declare public fillPreview: VioletDataGridCellRange | null;

  /**
   * Initial row-height estimate used before mounted rows are measured.
   * Defaults to the active density target (24px compact, 32px natural, 44px comfortable).
   */
  declare public estimatedRowHeight: number;

  /**
   * Number of rows to render outside the viewport in virtualized mode.
   */
  declare public overscanCount: number;

  declare public virtualPaddingStart: number;

  declare public virtualPaddingEnd: number;

  declare public virtualTotalSize: number;

  declare public hasToolbarSlotContent: boolean;

  /**
   * Column whose header holds the header row's roving Tab stop in row focus mode.
   * Falls back to the first column while unset or no longer presented.
   */
  declare public headerFocusColumnId: string | null;

  /**
   * True while the select-all checkbox holds the header row's roving Tab stop in row focus mode.
   */
  declare public headerFocusSelection: boolean;

  /**
   * Forwarded `aria-label` from the host element to the semantic table/grid.
   */
  declare public hostAriaLabel: string | null;

  /**
   * Row identifier whose selection cell holds active grid focus in cell focus mode.
   * Kept separate from `activeCell` so `activeCell` always names a data column.
   */
  declare public focusedSelectionRowId: string | null;

  /**
   * Row and optional checkbox column whose control holds the body's roving Tab stop in row mode.
   */
  declare public rowModeFocusRowId: string | null;
  declare public rowModeFocusColumnId: string | null;

  /**
   * Currently mounted row id used for row-mode roving focus fallback under virtualization.
   */
  declare public rowModeMountedRowId: string | null;

  /**
   * True while the cell-mode roving target row is currently mounted in `renderedRows`.
   * Tracked as an observable because `renderedRows` is mutated via `splice`.
   */
  declare public rovingCellMounted: boolean;

  private readonly instanceId = ++violetDataGridInstanceCount;
  readonly #renderSync: VioletDataGridRenderSyncController;
  readonly #focus: VioletDataGridFocusController;
  readonly #descriptions: VioletDataGridDescriptionController;
  readonly #editSession: VioletDataGridEditSessionController;
  readonly #pointer: VioletDataGridPointerController;
  readonly #fill: VioletDataGridFillController;
  readonly #resize: VioletDataGridResizeController;
  readonly #clipboard: VioletDataGridClipboardController;
  #automaticEstimatedRowHeight = true;
  #settingAutomaticEstimatedRowHeight = false;
  #hostAriaObserver: MutationObserver | null = null;

  public constructor() {
    super();
    this.#internals = this.attachInternals();
    this.#renderSync = new VioletDataGridRenderSyncController(this, {
      instanceId: this.instanceId,
      getScrollContainer: () => this.#getScrollContainer(),
      isEditorRecycleInProgress: () => this.#editSession.isRecycleInProgress,
      getFillSessionSourceRange: () => this.#fill.sessionSourceRange,
      rovingCellTarget: () => this.#focus.rovingCellTarget(),
      currentFillSourceRange: () => this.#fill.currentFillSourceRange(),
      currentFillSourceBounds: () => this.#fill.currentFillSourceBounds(),
      focusedSelectionControl: () => this.#focus.focusedSelectionControl(),
      getFocusGeneration: () => this.#focus.focusGeneration,
      syncEditingCell: () => this.#editSession.syncEditingCell(),
      handleEvictedEditor: (rowEvicted) => this.#editSession.handleEvictedEditor(rowEvicted),
      scheduleRecycleFocusRestore: () => this.#focus.scheduleRecycleFocusRestore(),
      syncRowModeMountedRowId: (rows) => this.#focus.syncRowModeMountedRowId(rows),
      restoreSelectionControlFocus: (focused) => this.#focus.restoreSelectionControlFocus(focused),
      recheckCellFocusAfterRender: (had, gen, spliced) =>
        this.#focus.recheckCellFocusAfterRender(had, gen, spliced),
      recheckPendingColumnFocusAfterRender: () =>
        this.#focus.recheckPendingColumnFocusAfterRender(),
      recheckRowModeFocusAfterRender: () => this.#focus.recheckRowModeFocusAfterRender(),
      syncCustomCellWidgetTabIndexes: () => this.#focus.syncCustomCellWidgetTabIndexes(),
      syncHostStates: () => this.#syncHostStates(),
    });

    this.#editSession = new VioletDataGridEditSessionController(this, {
      getScrollContainer: () => this.#getScrollContainer(),
      presentedCellAt: (loc) => this.#renderSync.presentedCellAt(loc),
      updateInteractionState: () => this.#renderSync.updateInteractionState(),
      setActiveCell: (loc) => this.#focus.setActiveCell(loc),
      focusActiveCell: (opts) => this.#focus.focusActiveCell(opts),
    });

    this.#focus = new VioletDataGridFocusController(this, {
      getRowIndexById: () => this.#renderSync.rowIndexById,
      getColumnIndexById: () => this.#renderSync.columnIndexById,
      hasColumnMetrics: () => this.#renderSync.columnMetrics !== null,
      hasCustomCellTemplates: () => this.#renderSync.hasCustomCellTemplates,
      getRowVirtualizerScrollOffset: () => this.#renderSync.rowVirtualizerScrollOffset,
      getSuppressNextGridClick: () => this.#pointer.suppressNextGridClick,
      setSuppressNextGridClick: (v) => {
        this.#pointer.suppressNextGridClick = v;
      },
      getLastCellClickLocation: () => this.#pointer.lastCellClickLocation,
      setLastCellClickLocation: (v) => {
        this.#pointer.lastCellClickLocation = v;
      },
      getLastCellClickTimestamp: () => this.#pointer.lastCellClickTimestamp,
      setLastCellClickTimestamp: (v) => {
        this.#pointer.lastCellClickTimestamp = v;
      },
      getScrollContainer: () => this.#getScrollContainer(),
      isValidCellLocation: (loc): loc is VioletDataGridCellLocation =>
        this.#renderSync.isValidCellLocation(loc),
      presentedCellAt: (loc) => this.#renderSync.presentedCellAt(loc),
      scrollToRowIndex: (idx) => this.#renderSync.scrollToRowIndex(idx),
      scrollToColumnIndex: (idx) => this.#renderSync.scrollToColumnIndex(idx),
      syncRenderedRows: () => this.#renderSync.syncRenderedRows(),
      updateInteractionState: () => this.#renderSync.updateInteractionState(),
      refocusActiveEditor: () => this.#editSession.refocusActiveEditor(),
      commitEditingCellAndMove: (step) => this.#editSession.commitEditingCellAndMove(step),
      startEditingCell: (loc) => this.#editSession.startEditingCell(loc),
      commitCheckboxCellToggle: (loc, checked) => this.commitCheckboxCellToggle(loc, checked),
      toggleRowSelectionFromKeyboard: (rowId) => this.#toggleRowSelectionFromKeyboard(rowId),
      scheduleNativeCopyFallback: () => this.#clipboard.scheduleNativeCopyFallback(),
      locationFromMouseEvent: (e) => this.locationFromMouseEvent(e),
    });

    this.#descriptions = new VioletDataGridDescriptionController(this, {
      getRowIndexById: () => this.#renderSync.rowIndexById,
      getColumnIndexById: () => this.#renderSync.columnIndexById,
      getScrollContainer: () => this.#getScrollContainer(),
      cellTextAt: (loc) => this.#renderSync.cellTextAt(loc),
      columnAccessoryText: (id, data, key) => this.#renderSync.columnAccessoryText(id, data, key),
      updateInteractionState: () => this.#renderSync.updateInteractionState(),
    });

    this.#pointer = new VioletDataGridPointerController(this, {
      getScrollContainer: () => this.#getScrollContainer(),
      setEditorPointerId: (id) => this.#editSession.setEditorPointerId(id),
      isFillPointerEvent: (id) => this.#fill.isFillPointerEvent(id),
      beginFillDrag: (e) => this.#fill.beginFillDrag(e),
      handleFillPointerMove: (e) => this.#fill.handleFillPointerMove(e),
      handleFillPointerUp: () => this.#fill.handleFillPointerUp(),
      endFillDrag: (suppress) => this.#fill.endFillDrag(suppress),
      setActiveCell: (loc) => this.#focus.setActiveCell(loc),
      focusActiveCell: (opts) => this.#focus.focusActiveCell(opts),
      createCellSelection: (a, f) =>
        createNavigationCellSelection(a, f) as VioletDataGridCellRange | null,
      updateInteractionState: () => this.#renderSync.updateInteractionState(),
    });

    this.#fill = new VioletDataGridFillController(this, {
      getScrollContainer: () => this.#getScrollContainer(),
      getColumnMetrics: () => this.#renderSync.columnMetrics,
      getSelectionColumnWidthPx: () => this.#renderSync.selectionColumnWidthPx,
      headerCellElement: (id) => this.#resize.headerCellElement(id),
      boundsForRange: (range) => this.#renderSync.boundsForRange(range),
      normalizedCellSelection: () => this.#renderSync.normalizedCellSelection(),
      visualSelectionBounds: () => this.#renderSync.visualSelectionBounds(),
      cellIndicesFor: (loc) => this.#renderSync.cellIndicesFor(loc),
      locationWithinBounds: (loc, bounds) => this.#renderSync.locationWithinBounds(loc, bounds),
      createCellSelection: (a, f) =>
        createNavigationCellSelection(a, f) as VioletDataGridCellRange | null,
      focusActiveCell: (opts) => this.#focus.focusActiveCell(opts),
      setSuppressNextGridClick: (suppress) => {
        this.#pointer.suppressNextGridClick = suppress;
      },
      rowStartOffset: (idx) => this.#renderSync.rowStartOffset(idx),
      rowEndOffset: (idx) => this.#renderSync.rowEndOffset(idx),
    });

    this.#resize = new VioletDataGridResizeController(this, {
      getColumnIndexById: () => this.#renderSync.columnIndexById,
      cellTextAt: (loc) => this.#renderSync.cellTextAt(loc),
      updateLiveColumnMetricWidth: (id, width) =>
        this.#renderSync.updateLiveColumnMetricWidth(id, width),
      returnFocusFromColumnResizer: (id) => this.#focus.returnFocusFromColumnResizer(id),
    });

    this.#clipboard = new VioletDataGridClipboardController(this, {
      normalizedCellSelection: () => this.#renderSync.normalizedCellSelection(),
      cellTextAt: (loc) => this.#renderSync.cellTextAt(loc),
      cellIndicesFor: (loc) => this.#renderSync.cellIndicesFor(loc),
    });

    this.selectionMode = "none";
    this.currentRowId = null;
    this.currentRowLabel = null;
    this.announceReadonly = false;
    this.stickyHeader = false;
    this.busy = false;
    this.virtualize = false;
    this.density = "natural";
    this.focusMode = "row";
    this.sortMode = "local";
    this.columns = [];
    this.columnWidths = {};
    this.rows = [];
    this.showFilter = false;
    this.sort = null;
    this.filterState = {};
    this.selectedRowIds = [];
    this.presentedColumns = [];
    this.renderedColumns = [];
    this.horizontalPaddingStart = 0;
    this.horizontalPaddingEnd = 0;
    this.presentedRows = [];
    this.renderedRows = [];
    this.activeCell = null;
    this.cellSelection = null;
    this.editingCell = null;
    this.editingValue = "";
    this.editingError = "";
    this.editAnnouncement = "";
    this.fillPreview = null;
    this.fillAnnouncement = "";
    this.#settingAutomaticEstimatedRowHeight = true;
    this.estimatedRowHeight = this.#rowHeightForDensity(this.density);
    this.#settingAutomaticEstimatedRowHeight = false;
    this.overscanCount = 5;
    this.virtualPaddingStart = 0;
    this.virtualPaddingEnd = 0;
    this.virtualTotalSize = 0;
    this.hasToolbarSlotContent = false;
    this.headerFocusColumnId = null;
    this.headerFocusSelection = false;
    this.hostAriaLabel = null;
    this.focusedSelectionRowId = null;
    this.rowModeFocusRowId = null;
    this.rowModeFocusColumnId = null;
    this.rowModeMountedRowId = null;
    this.rovingCellMounted = false;
  }

  public connectedCallback(): void {
    this.hostAriaLabel = this.getAttribute("aria-label");
    this.#renderSync.refreshPresentation();
    super.connectedCallback();
    this.#hostAriaObserver ??= new MutationObserver(() => {
      this.hostAriaLabel = this.getAttribute("aria-label");
    });
    this.#hostAriaObserver.observe(this, { attributes: true, attributeFilter: ["aria-label"] });
    this.#focus.connect();
    this.#editSession.connect();
    this.#renderSync.connect();
    this.hasToolbarSlotContent = this.querySelector('[slot="toolbar"]') !== null;
    this.#syncHostStates();
    this.#renderSync.scheduleVirtualizerUpdate();
  }

  public disconnectedCallback(): void {
    this.#editSession.disconnect();
    this.#hostAriaObserver?.disconnect();
    this.#hostAriaObserver = null;
    this.#focus.disconnect();
    this.#descriptions.endVisit();
    this.#renderSync.disconnect();
    super.disconnectedCallback();
  }

  public selectionModeChanged(): void {
    if (this.selectionMode === "none") {
      this.focusedSelectionRowId = null;
      this.headerFocusSelection = false;
      this.selectedRowIds = [];
    } else {
      if (this.selectionMode !== "multiple") {
        this.headerFocusSelection = false;
      }

      if (this.selectionMode === "single" && this.selectedRowIds.length > 1) {
        this.selectedRowIds = this.selectedRowIds.slice(0, 1);
      }
    }

    this.#renderSync.bumpColumnRevision();
    this.#renderSync.schedulePresentationRefresh();
  }

  public currentRowIdChanged(): void {
    if (this.focusMode === "cell") this.#renderSync.updateInteractionState();
  }

  public presentedRowsChanged(): void {
    if (this.presentedRows.length === 0) this.#descriptions.endVisit();
  }

  public announceReadonlyChanged(): void {
    this.#editSession.retainForPresentationChange();
    this.#renderSync.bumpColumnRevision();
    this.#renderSync.schedulePresentationRefresh();
  }

  public stickyHeaderChanged(): void {
    this.#syncHostStates();
  }

  public busyChanged(): void {
    this.#syncHostStates();
  }

  public virtualizeChanged(): void {
    this.#syncHostStates();
    this.#renderSync.syncRenderedRows();
    this.#renderSync.scheduleVirtualizerUpdate();
  }

  public focusModeChanged(): void {
    this.#focus.clearPendingRowModeFocus();
    if (this.focusMode !== "cell") {
      this.cancelActiveEdit();
      this.focusedSelectionRowId = null;
      this.activeCell = null;
      this.cellSelection = null;
      this.fillPreview = null;
      this.#renderSync.bumpColumnRevision();
      this.#renderSync.schedulePresentationRefresh();
      Updates.enqueue(() => this.#focus.syncCustomCellWidgetTabIndexes());
      return;
    }

    this.headerFocusSelection = false;
    if (!this.activeCell && this.presentedRows.length > 0 && this.presentedColumns.length > 0) {
      this.activeCell = this.#focus.firstCellLocation();
    }
    this.#renderSync.bumpColumnRevision();
    this.#renderSync.schedulePresentationRefresh();
    Updates.enqueue(() => this.#focus.syncCustomCellWidgetTabIndexes());
  }

  public sortModeChanged(): void {
    this.#renderSync.schedulePresentationRefresh();
  }

  public columnsChanged(): void {
    this.#editSession.retainForPresentationChange();
    this.#renderSync.invalidateCachesOnColumnsChange();
    this.#renderSync.schedulePresentationRefresh();
  }

  public columnWidthsChanged(): void {
    this.#renderSync.bumpColumnRevision();
    this.#renderSync.schedulePresentationRefresh();
  }

  public rowsChanged(): void {
    if (this.rows.length === 0) {
      this.editAnnouncement = "";
    }
    this.#editSession.retainForPresentationChange();
    this.#renderSync.invalidateCachesOnRowsChange();
    this.#renderSync.schedulePresentationRefresh();
  }

  public showFilterChanged(): void {
    this.#syncHostStates();
  }

  public sortChanged(): void {
    this.commitActiveEdit();
    this.#clearRangeSelectionState();
    this.#renderSync.schedulePresentationRefresh();
  }

  public selectedRowIdsChanged(): void {
    this.#renderSync.handleSelectedRowIdsChanged();
  }

  public activeCellChanged(): void {
    if (this.focusMode !== "cell") {
      return;
    }

    if (this.activeCell && this.focusedSelectionRowId !== null) {
      this.focusedSelectionRowId = null;
    }

    this.#renderSync.updateInteractionState();
    this.#focus.ensureActiveCellVisible();
    this.$emit("active-cell-change", this.activeCell);
  }

  public focusedSelectionRowIdChanged(): void {
    if (this.focusMode !== "cell") {
      return;
    }

    this.#renderSync.updateInteractionState();
    if (this.focusedSelectionRowId) {
      this.#focus.ensureRovingRowVisible();
    }
  }

  public cellSelectionChanged(): void {
    if (this.focusMode !== "cell") {
      return;
    }

    this.#renderSync.updateInteractionState();
    this.$emit("cell-selection-change", this.cellSelection);
  }

  public editingCellChanged(): void {
    this.#editSession.handleEditingCellChanged();
  }

  public fillPreviewChanged(): void {
    if (this.focusMode !== "cell") {
      return;
    }

    this.#renderSync.updateInteractionState();
  }

  public estimatedRowHeightChanged(): void {
    if (!this.#settingAutomaticEstimatedRowHeight) {
      this.#automaticEstimatedRowHeight = false;
    }
    this.#renderSync.syncRenderedRows();
    this.#renderSync.scheduleVirtualizerUpdate();
  }

  public densityChanged(): void {
    if (this.#automaticEstimatedRowHeight) {
      this.#settingAutomaticEstimatedRowHeight = true;
      this.estimatedRowHeight = this.#rowHeightForDensity(this.density);
      this.#settingAutomaticEstimatedRowHeight = false;
    }

    this.#renderSync.syncRenderedRows();
    this.#renderSync.scheduleVirtualizerUpdate();
    this.#editSession.handleDensityChanged();
  }

  public overscanCountChanged(): void {
    this.#renderSync.syncRenderedRows();
    this.#renderSync.scheduleVirtualizerUpdate();
  }

  public get hasRows(): boolean {
    return this.presentedRows.length > 0;
  }

  public get columnSpan(): number {
    return (
      (this.selectionMode === "none" ? 0 : 1) +
      (this.virtualize && this.horizontalPaddingStart > 0 ? 1 : 0) +
      lengthOf(this.renderedColumns) +
      (this.virtualize && this.horizontalPaddingEnd > 0 ? 1 : 0)
    );
  }

  public get logicalRowCount(): number {
    return this.presentedRows.length + 1;
  }

  public get logicalColumnCount(): number {
    return this.presentedColumns.length + (this.selectionMode === "none" ? 0 : 1);
  }

  public get selectionHeaderId(): string {
    return `${this.localName}-selection-header-${this.instanceId}`;
  }

  public columnHeaderIdFor(columnId: string): string {
    return `${this.localName}-header-${this.instanceId}-${sanitizeForId(columnId)}`;
  }

  public get filterQuery(): string {
    return this.filterState.query ?? "";
  }

  public get showsBuiltInFilter(): boolean {
    return this.showFilter;
  }

  public get shouldShowToolbar(): boolean {
    return this.focusMode === "cell" || this.showsBuiltInFilter || this.hasToolbarSlotContent;
  }

  public get activeCellLabelId(): string {
    return `${this.localName}-active-cell-${this.instanceId}`;
  }

  public get activeCellDescribeId(): string {
    return `${this.localName}-active-cell-describe-${this.instanceId}`;
  }

  public get activeCellDescribeText(): string {
    return this.#descriptions.activeCellDescribeText();
  }

  public get activeCellDescribedBy(): string | null {
    return this.#descriptions.activeCellDescribedBy();
  }

  public get currentRowDescribeId(): string {
    return `${this.localName}-current-row-describe-${this.instanceId}`;
  }

  /** Describes a selection cell, or a control in a row, by the current row's words. */
  public rowStopDescribedByFor(
    rowId: string,
    kind: "cell" | "control",
    columnId: string | null = null,
  ): string | null {
    return this.#descriptions.rowStopDescribedBy(rowId, { kind, columnId });
  }

  public columnAriaColIndexFor(columnId: string): number {
    const index = this.#renderSync.columnIndexById.get(columnId) ?? 0;
    return index + (this.selectionMode === "none" ? 1 : 2);
  }

  public isSelectionCellActive(rowId: string): boolean {
    return (
      this.focusMode === "cell" &&
      this.selectionMode !== "none" &&
      this.focusedSelectionRowId === rowId
    );
  }

  public get hasSelectAllHeaderControl(): boolean {
    return this.selectionMode === "multiple" && this.presentedRows.length > 0;
  }

  public get selectionHeaderCellTabIndex(): string | null {
    return this.focusMode === "cell" && this.selectionMode === "single" ? "-1" : null;
  }

  public get selectAllTabIndex(): string {
    if (this.focusMode === "cell") {
      return "-1";
    }
    return this.headerFocusSelection && this.hasSelectAllHeaderControl ? "0" : "-1";
  }

  public override focus(options?: FocusOptions): void {
    if (this.#focus.focus(options)) {
      return;
    }
    super.focus(options);
  }

  public get scrollContainerTabIndex(): string {
    return this.#focus.scrollContainerTabIndex();
  }

  public selectionCellTabIndexFor(rowId: string): string | null {
    return this.#focus.selectionCellTabIndexFor(rowId);
  }

  public cellTabIndexFor(rowId: string, columnId: string): string | null {
    return this.#focus.cellTabIndexFor(rowId, columnId);
  }

  public cellAriaSelectedFor(cell: VioletPresentedCell): string | null {
    if (this.focusMode !== "cell") {
      return null;
    }

    if (cell.selected) {
      return "true";
    }

    return this.cellSelection ? "false" : null;
  }

  public cellAriaDescribedByFor(cell: VioletPresentedCell): string | null {
    return cell.active ? this.activeCellDescribedBy : null;
  }

  public rowSelectionControlTabIndexFor(rowId: string): number {
    return this.#focus.rowSelectionControlTabIndexFor(rowId);
  }

  public cellCheckboxTabIndexFor(rowId: string, columnId: string): number {
    return this.#focus.cellCheckboxTabIndexFor(rowId, columnId);
  }

  public get activeCellDescription(): string {
    return this.#descriptions.activeCellDescription();
  }

  public get rowSummary(): string {
    return summarizeRows(this, this.#renderSync.rowIndexById);
  }

  public get selectionHeaderLabel(): string {
    if (this.selectionMode === "multiple") {
      return "Select rows";
    }

    // Named for what its radios do ("Open"), the same verb that begins each radio's name.
    return this.selectionLabel?.trim() || "Selected row";
  }

  public get selectionControlName(): string {
    return `${this.localName}-selection-${this.instanceId}`;
  }

  public get allRowsSelected(): boolean {
    return rowSelectionExtent(this, this.#renderSync.selectedRowIdSet) === "all";
  }

  public get partiallySelected(): boolean {
    return rowSelectionExtent(this, this.#renderSync.selectedRowIdSet) === "some";
  }

  public sortStateFor(columnId: string): string {
    if (!this.sort || this.sort.columnId !== columnId) {
      return "none";
    }

    return this.sort.direction;
  }

  public sortDirectionFor(columnId: string): string {
    if (!this.sort || this.sort.columnId !== columnId) {
      return "ascending";
    }

    return this.sort.direction;
  }

  public isSortedColumn(columnId: string): boolean {
    return this.sort?.columnId === columnId;
  }

  public sortIconNameFor(columnId: string): string {
    return this.sortDirectionFor(columnId) === "descending"
      ? "system/sort-descending"
      : "system/sort-ascending";
  }

  public isRowSelected(rowId: string): boolean {
    void this.selectedRowIds;
    return this.#renderSync.selectedRowIdSet.has(rowId);
  }

  public selectionLabelFor(rowId: string, rowLabel?: string): string {
    const name = rowLabel?.trim() || rowId;
    const verb = this.selectionLabel?.trim();
    if (verb && this.selectionMode === "single") {
      return `${verb} ${name}`;
    }
    return `Select row ${name}`;
  }

  public handleToolbarSlotChange(event: Event): void {
    const slot = event.target as HTMLSlotElement | null;
    this.hasToolbarSlotContent = Boolean(slot?.assignedNodes({ flatten: true }).length);
  }

  public handleFilterInput(event: Event): void {
    const input = event.currentTarget as VioletTextFieldLike | null;
    if (this.editingCell && !this.commitActiveEdit()) {
      if (input) {
        input.value = this.filterState.query ?? "";
      }
      this.#editSession.refocusActiveEditor();
      return;
    }
    const nextState: VioletDataGridFilterState = {
      ...this.filterState,
      query: input?.value ?? "",
    };

    this.#clearRangeSelectionState();
    this.filterState = nextState;
    this.$emit("filter-change", nextState);
  }

  public handleSelectionControlPointerDown(event: PointerEvent): void {
    event.stopPropagation();
  }

  public handleSelectionControlClick(event: Event): void {
    event.stopPropagation();
  }

  public handleToggleAllCheckboxClick(event: Event): void {
    event.stopPropagation();
    const nextChecked = !this.allRowsSelected;
    this.#applyCheckboxToggleVisual(event.currentTarget as VioletCheckboxLike | null, nextChecked);
    this.#updateSelection(nextChecked ? this.presentedRows.map((row) => row.id) : []);
  }

  public handleRowCheckboxClick(rowId: string, event: Event): void {
    event.stopPropagation();
    const checkbox = event.currentTarget as VioletCheckboxLike | null;
    const nextChecked = !(checkbox?.checked ?? false);
    this.#applyCheckboxToggleVisual(checkbox, nextChecked);
    this.#updateSelection(withRowSelected(this.selectedRowIds, rowId, nextChecked));
  }

  public handleCellCheckboxClick(rowId: string, columnId: string, event: Event): void {
    event.stopPropagation();
    const location = { rowId, columnId };
    if (
      this.editingCell &&
      !sameEditingLocation(this.editingCell, location) &&
      !this.commitActiveEdit()
    ) {
      this.#editSession.refocusActiveEditor();
      return;
    }
    const cell = this.#renderSync.presentedCellAt(location);
    if (!cell?.editable || cell.editor !== "checkbox") {
      return;
    }
    const nextChecked = !normalizeBooleanCellValue(cell.rawValue);
    this.commitCheckboxCellToggle(
      location,
      nextChecked,
      event.currentTarget as VioletCheckboxLike | null,
    );
  }

  public handleGridFocus(event?: FocusEvent): void {
    this.#focus.handleGridFocus(event);
  }

  public handleGridFocusIn(event: FocusEvent): void {
    this.#focus.handleGridFocusIn(event);
    this.#descriptions.handleFocusIn(event);
  }

  /**
   * Returns true to let the browser perform the key's default action.
   *
   * FAST cancels the default action of any `@event` binding whose expression
   * does not return exactly `true` (`HTMLBindingDirective.handleEvent`). A
   * `void` return therefore cancels every keystroke, including characters and
   * Backspace typed into an open cell editor. Return false only for keys this
   * handler consumes.
   */
  public handleGridKeydown(event: KeyboardEvent): boolean {
    return this.#focus.handleGridKeydown(event);
  }

  public handleGridClick(event: Event): boolean {
    return this.#editSession.trackClickEntry(() => this.#focus.handleGridClick(event));
  }

  public handleGridDoubleClick(event: MouseEvent): boolean {
    // A double click opens the session itself when the grid suppressed its click (the fill handle).
    return this.#editSession.trackClickEntry(() => this.#focus.handleGridDoubleClick(event));
  }

  public handleGridPointerDown(event: PointerEvent): boolean {
    return this.#pointer.handleGridPointerDown(event);
  }

  public handleGridPointerMove(event: PointerEvent): void {
    this.#pointer.handleGridPointerMove(event);
  }

  public handleGridPointerUp(event: PointerEvent): void {
    this.#pointer.handleGridPointerUp(event);
  }

  public handleGridPointerCancel(event: PointerEvent): void {
    this.#pointer.handleGridPointerCancel(event);
  }

  public handleGridInput(event: Event): void {
    this.#editSession.handleGridInput(event);
  }

  public handleGridChange(event: Event): void {
    this.#editSession.handleGridChange(event);
  }

  public handleGridPaste(event: ClipboardEvent): boolean {
    return this.#clipboard.handleGridPaste(event);
  }

  public handleGridFocusOut(event: Event): void {
    this.#editSession.handleGridFocusOut(event);
    this.#descriptions.handleFocusOut(event as FocusEvent);
  }

  public async handleCopyRequest(): Promise<void> {
    return this.#clipboard.handleCopyRequest();
  }

  /** Handles the native `copy` event, writing TSV through `clipboardData`. */
  public handleGridCopy(event: ClipboardEvent): boolean {
    return this.#clipboard.handleGridCopy(event);
  }

  public handleSortRequest(columnId: string): void {
    if (this.editingCell && !this.commitActiveEdit()) {
      this.#editSession.refocusActiveEditor();
      return;
    }
    const currentDirection = this.sort?.columnId === columnId ? this.sort.direction : null;
    let nextSort: VioletDataGridSort | null;

    if (currentDirection === null) {
      nextSort = { columnId, direction: "ascending" };
    } else if (currentDirection === "ascending") {
      nextSort = { columnId, direction: "descending" };
    } else {
      nextSort = null;
    }

    this.sort = nextSort;
    this.$emit("sort-change", nextSort);
  }

  public handleColumnResizePointerDown(columnId: string, event: PointerEvent): void {
    this.#resize.handleColumnResizePointerDown(columnId, event);
  }

  public handleColumnResizePointerMove(event: PointerEvent): void {
    this.#resize.handleColumnResizePointerMove(event);
  }

  public handleColumnResizePointerUp(event: PointerEvent): void {
    this.#resize.handleColumnResizePointerUp(event);
  }

  public handleColumnResizePointerCancel(event: PointerEvent): void {
    this.#resize.handleColumnResizePointerCancel(event);
  }

  public handleColumnResizeKeyDown(columnId: string, event: KeyboardEvent): boolean {
    return this.#resize.handleColumnResizeKeyDown(columnId, event);
  }

  /**
   * Tab index for a column header's focus target: its sort button, or the header cell when it is not
   * sortable. Row focus mode keeps one header in the tab order; cell focus mode keeps none, because the
   * grid itself is the Tab stop.
   */
  public columnHeaderTabIndexFor(columnId: string): string {
    return this.#focus.columnHeaderTabIndexFor(columnId);
  }

  public handleSelectionHeaderFocus(event: FocusEvent): void {
    this.#focus.handleSelectionHeaderFocus(event);
  }

  public handleSelectionHeaderKeydown(event: KeyboardEvent): boolean {
    return this.#focus.handleSelectionHeaderKeydown(event);
  }

  public handleColumnHeaderFocus(columnId: string, event: FocusEvent): void {
    this.#focus.handleColumnHeaderFocus(columnId, event);
  }

  /**
   * Handles keydown on a column header: the arrow keys, Home and End move between headers, ArrowDown
   * returns to the first row in cell focus mode, Shift+Tab returns to the active cell in cell focus mode,
   * and Ctrl+Alt+R moves focus to the column's resizer. Enter and Space reach the sort button natively.
   */
  public handleColumnHeaderKeydown(columnId: string, event: KeyboardEvent): boolean {
    return this.#focus.handleColumnHeaderKeydown(columnId, event);
  }

  public handleColumnResizeDoubleClick(columnId: string, event: Event): void {
    this.#resize.handleColumnResizeDoubleClick(columnId, event);
  }

  public handleToggleAll(event: Event): void {
    const input = event.currentTarget as VioletCheckboxLike | null;
    const nextSelected = input?.checked ? this.presentedRows.map((row) => row.id) : [];
    this.#updateSelection(nextSelected);
  }

  public handleRowSelection(rowId: string, event: Event): void {
    if (this.selectionMode === "none") {
      return;
    }

    const input = event.currentTarget as HTMLInputElement | VioletCheckboxLike | null;
    const checked = Boolean(input?.checked);

    if (this.selectionMode === "single") {
      this.#updateSelection(checked ? [rowId] : []);
      return;
    }

    this.#updateSelection(withRowSelected(this.selectedRowIds, rowId, checked));
  }

  public handleCellPointerActivate(rowId: string, columnId: string, extendRange = false): void {
    if (this.focusMode !== "cell") {
      return;
    }

    this.editAnnouncement = "";
    this.fillAnnouncement = "";
    this.focusedSelectionRowId = null;
    this.#focus.setActiveCell({ rowId, columnId }, { extendRange });
    this.#focus.focusActiveCell({ preventScroll: true });
  }

  /**
   * Commit the active edit synchronously.
   *
   * Returns true only when one session resolves. False means either there
   * was no edit or validation retained the same session; inspect
   * `editingCell` before and after when the distinction matters.
   */
  public commitActiveEdit(): boolean {
    return this.commitEditingCell();
  }

  /** Cancel the active edit synchronously and emit `edit-cancel` once. */
  public cancelActiveEdit(): boolean {
    return this.#editSession.cancelActiveEdit();
  }

  /**
   * Fills from the current cell selection, or the active cell, without dragging (WCAG 2.5.7).
   * The source extends `count` rows or columns in `direction` and the new cells are filled exactly as
   * dragging the fill handle there would: the target stops at the first strip with a read-only
   * cell, the source tiles across it, `cell-fill` is emitted with the same detail, and the filled
   * range becomes the cell selection. Consumers can call it from a row or cell menu.
   * @returns The emitted `cell-fill` detail, or `null` when nothing was filled.
   */
  public fillSelection(
    direction: VioletDataGridFillDirection,
    count = 1,
  ): VioletDataGridFillDetail | null {
    return this.#fill.fillSelection(direction, count);
  }

  public canFillSelection(direction: VioletDataGridFillDirection): boolean {
    return this.#fill.canFillSelection(direction);
  }

  public handleFillAction(direction: VioletDataGridFillDirection): void {
    this.#fill.handleFillAction(direction);
  }

  public handleGridScroll(): void {
    this.#editSession.handleGridScroll();
    if (this.virtualize && this.focusMode === "row") {
      this.#focus.syncRowModeMountedRowId(this.renderedRows);
    }
  }

  public shouldShowFillHandleForCell(rowId: string, columnId: string): boolean {
    return this.#fill.shouldShowFillHandleForCell(rowId, columnId);
  }

  public isActiveCell(rowId: string, columnId: string): boolean {
    return (
      !this.focusedSelectionRowId &&
      this.activeCell?.rowId === rowId &&
      this.activeCell?.columnId === columnId
    );
  }

  public cellIdFor(rowId: string, columnId: string): string {
    return `${this.localName}-cell-${this.instanceId}-${sanitizeForId(rowId)}-${sanitizeForId(columnId)}`;
  }

  public cellEditorErrorIdFor(rowId: string, columnId: string): string {
    return `${this.cellIdFor(rowId, columnId)}-edit-error`;
  }

  public cellEditorHintIdFor(rowId: string, columnId: string): string {
    return `${this.cellIdFor(rowId, columnId)}-edit-hint`;
  }

  #applyCheckboxToggleVisual(checkbox: VioletCheckboxLike | null, checked: boolean): void {
    if (!checkbox) return;
    checkbox.checked = checked;
    if ("indeterminate" in checkbox) checkbox.indeterminate = false;
  }

  #updateSelection(nextSelectedRowIds: string[]): void {
    const uniqueSelected = [...new Set(nextSelectedRowIds)];
    this.selectedRowIds = uniqueSelected;
    this.$emit("selection-change", { selectedRowIds: uniqueSelected });
  }

  #clearRangeSelectionState(): void {
    // Row selection is keyed by row id, so it intentionally survives sort and
    // filter changes; only the positional range/fill state is reset here.
    if (this.cellSelection) {
      this.cellSelection = null;
    }

    if (this.fillPreview) {
      this.fillPreview = null;
    }
  }

  #toggleRowSelectionFromKeyboard(rowId: string): void {
    if (this.selectionMode === "none" || !this.#renderSync.rowIndexById.has(rowId)) {
      return;
    }

    if (this.selectionMode === "single") {
      this.#updateSelection([rowId]);
      return;
    }

    const selected = this.selectedRowIds.includes(rowId);
    this.#updateSelection(withRowSelected(this.selectedRowIds, rowId, !selected));
  }

  private commitCheckboxCellToggle(
    location: VioletDataGridCellLocation,
    checked: boolean,
    checkbox: VioletCheckboxLike | null = null,
  ): void {
    const cell = this.#renderSync.presentedCellAt(location);
    if (!cell?.editable || cell.editor !== "checkbox") {
      return;
    }

    const result = resolveEditingValue(cell, checked);
    this.#applyCheckboxToggleVisual(
      checkbox,
      result.valid ? checked : normalizeBooleanCellValue(cell.rawValue),
    );
    if (!result.valid) return;
    this.$emit("cell-change", {
      rowId: location.rowId,
      columnId: location.columnId,
      value: result.value,
    } satisfies VioletDataGridChangeDetail);
  }

  private startEditingCell(location: VioletDataGridCellLocation): void {
    this.#editSession.startEditingCell(location);
  }

  private commitEditingCell(): boolean {
    return this.#editSession.commitActiveEdit();
  }

  private getActiveEditorElement(): VioletCellEditorLike | null {
    return this.#editSession.getActiveEditorElement();
  }

  private currentFillSourceRange(): VioletDataGridCellRange | null {
    return this.#fill.currentFillSourceRange();
  }

  // biome-ignore lint/correctness/noUnusedPrivateClassMembers: exercised directly by violet-data-grid.spec.ts
  private clampFillBoundsToEditableTargets(
    expandedBounds: VioletDataGridBounds,
    sourceBounds: VioletDataGridBounds,
  ): VioletDataGridBounds {
    return clampEditableFillBounds(this.presentedRows, expandedBounds, sourceBounds);
  }

  private copyDetailForCurrentSelection(): VioletDataGridCopyDetail | null {
    return this.#clipboard.copyDetailForCurrentSelection();
  }

  // biome-ignore lint/correctness/noUnusedPrivateClassMembers: exercised directly by violet-data-grid.spec.ts
  private normalizePastedText(text: string): string {
    return normalizeGridPastedText(text);
  }

  private pasteOriginLocation(): VioletDataGridCellLocation | null {
    return this.#clipboard.pasteOriginLocation();
  }

  private pasteDetailForText(text: string): VioletDataGridPasteDetail | null {
    return this.#clipboard.pasteDetailForText(text);
  }

  private locationFromMouseEvent(event: MouseEvent): VioletDataGridCellLocation | null {
    return locationFromMouseEventInShadow(this.shadowRoot, event);
  }

  private recycleFocusedRowIfNeeded(
    nextRows: Set<number> | readonly { item: VirtualItem }[],
    colStart = 0,
    colEnd = this.presentedColumns.length,
    focusedCell: HTMLTableCellElement | null = null,
  ): void {
    this.#renderSync.recycleFocusedRowIfNeeded(nextRows, colStart, colEnd, focusedCell);
  }

  #syncHostStates(): void {
    this.#toggleState("busy", this.busy);
    this.#toggleState("sticky-header", this.stickyHeader);
    this.#toggleState("virtualize", this.virtualize);
    this.#toggleState("empty", !(this.presentedRows?.length ?? 0));
    this.#internals.ariaBusy = this.busy ? "true" : "false";
  }

  #getScrollContainer(): HTMLDivElement | null {
    return this.shadowRoot?.querySelector(".table-scroll") as HTMLDivElement | null;
  }

  #rowHeightForDensity(density: VioletDataGridDensity): number {
    switch (density) {
      case "compact":
        return 24;
      case "comfortable":
        return 44;
      default:
        return 32;
    }
  }

  #toggleState(name: string, enabled: boolean): void {
    if (enabled) {
      this.#internals.states.add(name);
      return;
    }

    this.#internals.states.delete(name);
  }
}

let violetDataGridInstanceCount = 0;

attr({ attribute: "selection-mode" })(VioletDataGrid.prototype, "selectionMode");
attr({ attribute: "selection-label" })(VioletDataGrid.prototype, "selectionLabel");
attr({ attribute: "current-row-id" })(VioletDataGrid.prototype, "currentRowId");
attr({ attribute: "current-row-label" })(VioletDataGrid.prototype, "currentRowLabel");
attr({ attribute: "announce-readonly", mode: "boolean" })(
  VioletDataGrid.prototype,
  "announceReadonly",
);
attr({ attribute: "sticky-header", mode: "boolean" })(VioletDataGrid.prototype, "stickyHeader");
attr({ mode: "boolean" })(VioletDataGrid.prototype, "busy");
attr({ mode: "boolean" })(VioletDataGrid.prototype, "virtualize");
attr({ attribute: "show-filter", mode: "boolean" })(VioletDataGrid.prototype, "showFilter");
attr(VioletDataGrid.prototype, "density");
attr({ attribute: "focus-mode" })(VioletDataGrid.prototype, "focusMode");
attr({ attribute: "sort-mode" })(VioletDataGrid.prototype, "sortMode");
observable(VioletDataGrid.prototype, "columns");
observable(VioletDataGrid.prototype, "columnWidths");
observable(VioletDataGrid.prototype, "rows");
observable(VioletDataGrid.prototype, "sort");
observable(VioletDataGrid.prototype, "filterState");
observable(VioletDataGrid.prototype, "selectedRowIds");
observable(VioletDataGrid.prototype, "presentedColumns");
observable(VioletDataGrid.prototype, "renderedColumns");
observable(VioletDataGrid.prototype, "horizontalPaddingStart");
observable(VioletDataGrid.prototype, "horizontalPaddingEnd");
observable(VioletDataGrid.prototype, "presentedRows");
observable(VioletDataGrid.prototype, "renderedRows");
observable(VioletDataGrid.prototype, "activeCell");
observable(VioletDataGrid.prototype, "cellSelection");
observable(VioletDataGrid.prototype, "editingCell");
observable(VioletDataGrid.prototype, "editingValue");
observable(VioletDataGrid.prototype, "editingError");
observable(VioletDataGrid.prototype, "editAnnouncement");
observable(VioletDataGrid.prototype, "fillPreview");
observable(VioletDataGrid.prototype, "fillAnnouncement");
observable(VioletDataGrid.prototype, "estimatedRowHeight");
observable(VioletDataGrid.prototype, "overscanCount");
observable(VioletDataGrid.prototype, "virtualPaddingStart");
observable(VioletDataGrid.prototype, "virtualPaddingEnd");
observable(VioletDataGrid.prototype, "virtualTotalSize");
observable(VioletDataGrid.prototype, "hasToolbarSlotContent");
observable(VioletDataGrid.prototype, "headerFocusColumnId");
observable(VioletDataGrid.prototype, "headerFocusSelection");
observable(VioletDataGrid.prototype, "hostAriaLabel");
observable(VioletDataGrid.prototype, "focusedSelectionRowId");
observable(VioletDataGrid.prototype, "rowModeFocusRowId");
observable(VioletDataGrid.prototype, "rowModeFocusColumnId");
observable(VioletDataGrid.prototype, "rowModeMountedRowId");
observable(VioletDataGrid.prototype, "rovingCellMounted");

/** The FAST definition of `<violet-data-grid>`; `defineVioletDataGrid` in `./violet-data-grid.define` registers it. */
export const violetDataGridDefinition = {
  name: "violet-data-grid",
  template,
  styles,
  shadowOptions: {
    delegatesFocus: true,
  },
} satisfies PartialFASTElementDefinition;
