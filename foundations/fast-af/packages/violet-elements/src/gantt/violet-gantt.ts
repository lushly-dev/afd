import {
  attr,
  FASTElement,
  observable,
  type PartialFASTElementDefinition,
  Updates,
} from "@lushly-dev/fast-element";
import { violetGanttStyles } from "./violet-gantt.styles";
import { template } from "./violet-gantt.template";
import {
  type CachedViewportResolution,
  DEFAULT_NAME_COLUMN_WIDTH,
  DENSITY_ROW_HEIGHT,
  type GanttStyleFormatters,
  type GanttViewportDays,
  HEADER_HEIGHT,
  OVERSCAN_ROWS,
  type PendingViewportFillRequest,
  type PresentedRow,
  type RenderedDay,
  type RenderedRow,
  type RowLayout,
  SCALE_DAY_WIDTH,
  VIOLET_GANTT_DATE_LIMITS,
  type VioletGanttDate,
  type VioletGanttDensity,
  type VioletGanttExpandedChangeDetail,
  type VioletGanttItem,
  type VioletGanttItemActivateDetail,
  type VioletGanttItemSelectionChangeDetail,
  type VioletGanttPresentation,
  type VioletGanttProvenance,
  type VioletGanttRange,
  type VioletGanttRow,
  type VioletGanttRowInspectDetail,
  type VioletGanttScale,
  type VioletGanttStatus,
  type VioletGanttTime,
  type VioletGanttViewport,
  type VioletGanttViewportChangeDetail,
} from "./violet-gantt.types";
import {
  ganttDateToDay,
  ganttDayToDate,
  ganttTimeBounds,
  ganttTimeIntersects,
} from "./violet-gantt-geometry";
import {
  findFocusedGanttRowId,
  type GanttKeyboardHost,
  handleGanttClick,
  handleGanttFocusIn,
  handleGanttKeydown,
  isGanttTimelineFocused,
  toggleGanttExpandedRowIds,
} from "./violet-gantt-keyboard";
import {
  buildGanttDataModel,
  buildGanttRowLayouts,
  buildRenderedGanttDays,
  buildRenderedGanttRow,
  centeredGanttViewport,
  computeFitItemsRange,
  ganttRowIndexAtOffset,
  isSupportedGanttDay,
  isSupportedGanttViewport,
  isValidGanttStatus,
  keyboardItemsForGanttRow,
  resolveGanttViewport,
  sameGanttViewport,
} from "./violet-gantt-model";

export type {
  VioletGanttDate,
  VioletGanttDensity,
  VioletGanttExpandedChangeDetail,
  VioletGanttItem,
  VioletGanttItemActivateDetail,
  VioletGanttItemSelectionChangeDetail,
  VioletGanttPresentation,
  VioletGanttProvenance,
  VioletGanttRange,
  VioletGanttRow,
  VioletGanttRowInspectDetail,
  VioletGanttScale,
  VioletGanttStatus,
  VioletGanttTime,
  VioletGanttViewport,
  VioletGanttViewportChangeDetail,
};
export { VIOLET_GANTT_DATE_LIMITS };

const GANTT_STYLE_FORMATTERS: GanttStyleFormatters = {
  axisContextStyle: (leftPx) => `--_axis-context-left:${leftPx}px;`,
  dayStyle: (leftPx, dayWidthPx, labelWidthPx) =>
    `--_day-left:${leftPx}px;--_day-width:${dayWidthPx}px;--_day-label-width:${labelWidthPx}px;`,
  dayGridStyle: (leftPx) => `--_grid-left:${leftPx}px;`,
  itemStyle: (leftPx, topPx, heightPx, geometryWidthPx, inlineSizePx) =>
    `--_item-left:${leftPx}px;--_item-top:${topPx}px;--_item-height:${heightPx}px;--_item-geometry-width:${geometryWidthPx}px;inline-size:${inlineSizePx}px;`,
  rowStyle: (topPx, heightPx) => `--_row-top:${topPx}px;--_row-height:${heightPx}px;`,
  rowIndentStyle: (indentPx) => `--_row-indent:${indentPx}px;`,
};

let ganttInstanceId = 0;

function centeredDayScrollLeft(
  day: number,
  range: GanttViewportDays,
  dayWidth: number,
  viewportWidth: number,
  nameColumnWidth: number,
): number {
  const available = Math.max(dayWidth, viewportWidth - nameColumnWidth);
  return (day - range.start) * dayWidth - available / 2 + dayWidth / 2;
}

/**
 * Read-only, virtualized calendar-day Gantt foundation.
 *
 * @summary Renders controlled hierarchical rows and read-only day ranges, windows, milestones, and unscheduled items.
 * @remarks Dates are strict `YYYY-MM-DD` values and range ends are exclusive. Supported dates are
 * 0000-01-01 through 9999-12-30, with 9999-12-31 as the final exclusive boundary;
 * a viewport may span at most 36,600 days. Invalid, duplicate,
 * orphaned, cyclic, mismatched, or unsupported records are omitted and reported in the visible status.
 * The host must fill a definite-height parent. Density sets a 36px compact, 64px natural, or
 * 76px comfortable minimum; rows grow in 24px item lanes, capped at six visible lanes with
 * overflow controls for the remainder. The component is presentational and intentionally not form-associated.
 * @fires item-selection-change - Requests a controlled item selection. Detail: `{ itemId }`.
 * @fires item-activate - Activates or inspects an item. Detail: `{ itemId }`.
 * @fires row-inspect - Activates or inspects a row without selecting its children. Detail: `{ rowId }`.
 * @fires expanded-change - Requests controlled expansion state. Detail: `{ expandedRowIds }`.
 * @fires viewport-change - Requests a controlled viewport. Detail: `{ viewport, reason }`.
 * @slot toolbar - Consumer-owned presentation controls such as zoom, fit, Today, and pan actions.
 * @csspart root - Outer component surface.
 * @csspart toolbar - Optional consumer toolbar region.
 * @csspart viewport - The one shared vertical and horizontal scroll viewport.
 * @csspart canvas - Virtual treegrid canvas.
 * @csspart header - Sticky header row.
 * @csspart name-header - Sticky name column header.
 * @csspart time-header - Time-axis header.
 * @csspart axis-context - Persistent year context at month scale, month and year at finer scales.
 * @csspart day - A mounted, visible calendar-day header.
 * @csspart body - Virtual row body.
 * @csspart row - A mounted logical row.
 * @csspart row-header - Sticky row-name cell.
 * @csspart row-label - Row inspection action.
 * @csspart chart - Time-axis cell for a row.
 * @csspart item - A read-only scheduled item.
 * @csspart window - A read-only availability or estimated interval.
 * @csspart milestone - A read-only calendar-day point.
 * @csspart unscheduled - A read-only item without calendar geometry.
 * @csspart overflow - Reports items beyond visible lane capacity beside pointer-accessible cycling controls.
 * @csspart selection - The controlled selected item.
 * @csspart status - Loading, empty, error, or invalid-data status.
 * @cssproperty --violet-gantt-name-column-width - Sticky row-name column width; defaults to 16rem.
 * @cssproperty --violet-gantt-name-column-width-narrow - Name width below the 34rem container breakpoint; defaults to 10rem.
 * @cssproperty --violet-gantt-work-background - Scheduled interval background.
 * @cssproperty --violet-gantt-work-foreground - Scheduled interval text color.
 * @cssproperty --violet-gantt-window-background - Window background.
 * @cssproperty --violet-gantt-window-foreground - Window text color.
 * @cssproperty --violet-gantt-actual-border - Non-color-only underline for actual provenance.
 * @cssproperty --violet-gantt-advisory-border - Leading edge for advisory provenance, paired with a glyph.
 * @cssproperty --violet-gantt-selection-ring - Controlled selection ring.
 */
export class VioletGantt extends FASTElement {
  /** Controlled logical rows. */
  declare public rows: readonly VioletGanttRow[];

  /** Controlled read-only items. */
  declare public items: readonly VioletGanttItem[];

  /** Controlled expanded group row identities. */
  declare public expandedRowIds: readonly string[];

  /** Controlled selected item identity. Selection does not move keyboard focus. */
  declare public selectedItemId: string | null;

  /** Controlled half-open viewport and scale. */
  declare public viewport: VioletGanttViewport;

  /** Consumer-owned surface status. */
  declare public status: VioletGanttStatus;

  /** Explicit consumer-supplied calendar day for `showToday`; null disables the action. */
  declare public today: VioletGanttDate | null;

  /** Count of presented logical rows; observable so `aria-rowcount` tracks row and expansion changes. */
  declare public presentedRowCount: number;

  /** Mounted rows for the current measured viewport plus overscan. */
  declare public renderedRows: RenderedRow[];

  /** Mounted day headers for the horizontal viewport plus overscan. */
  declare public renderedDays: RenderedDay[];

  /** Visible calendar context for the leading day in the horizontal window. */
  declare public axisContextLabel: string;

  declare public axisContextStyle: string;

  declare public validationMessage: string;
  declare public viewportError: string;
  declare public activeRowId: string | null;
  declare public activeItemId: string | null;
  declare public viewportWidth: number;
  declare public viewportHeight: number;
  declare public scrollTop: number;
  declare public scrollLeft: number;
  declare public hasToolbarContent: boolean;

  /** Density controls the minimum logical row height; rows grow to fit visible item lanes. */
  declare public density: VioletGanttDensity;

  /** BCP 47 locale used only for visible calendar labels. */
  declare public locale: string;

  /** Accessible name for the treegrid. */
  declare public ariaLabel: string;

  readonly #instanceId = ++ganttInstanceId;
  #presentedRows: PresentedRow[] = [];
  #rowLayouts: RowLayout[] = [];
  #bodyHeight = 0;
  #rowById = new Map<string, VioletGanttRow>();
  #itemsByRowId = new Map<string, VioletGanttItem[]>();
  #itemElementIdById = new Map<string, string>();
  #nextItemElementId = 0;
  #resizeObserver: ResizeObserver | null = null;
  #renderFrame: number | null = null;
  #focusFrame: number | null = null;
  #pendingFocusRowId: string | null = null;
  #pendingRevealDay: number | null = null;
  /** Where the scroll element goes once a re-anchored viewport's chart width reaches the DOM. */
  #pendingScrollLeft: number | null = null;
  /** Where the scroll element was left when `#pendingScrollLeft` began waiting. */
  #clampedScrollLeft: number | null = null;
  #pendingViewportFillRequest: PendingViewportFillRequest | null = null;
  #nameColumnWidthCache: number | null = null;
  #viewportDaysCache: CachedViewportResolution | null = null;

  public constructor() {
    super();
    this.rows = [];
    this.items = [];
    this.expandedRowIds = [];
    this.selectedItemId = null;
    this.viewport = {
      start: "2026-01-01",
      endExclusive: "2026-02-01",
      scale: "day",
    };
    this.status = { kind: "ready" };
    this.today = null;
    this.presentedRowCount = 0;
    this.renderedRows = [];
    this.renderedDays = [];
    this.axisContextLabel = "";
    this.axisContextStyle = "";
    this.validationMessage = "";
    this.viewportError = "";
    this.activeRowId = null;
    this.activeItemId = null;
    this.viewportWidth = 0;
    this.viewportHeight = 0;
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this.hasToolbarContent = false;
    this.density = "natural";
    this.locale = "";
    this.ariaLabel = "Timeline";
  }

  public connectedCallback(): void {
    super.connectedCallback();
    this.handleToolbarSlotChange();
    this.#rebuildData();
    const viewport = this.#scrollElement;
    if (viewport) {
      this.#resizeObserver = new ResizeObserver((entries) => {
        const rect = entries[0]?.contentRect;
        if (!rect) {
          return;
        }
        this.viewportWidth = rect.width;
        this.viewportHeight = rect.height;
        this.#nameColumnWidthCache = null;
        this.#rebuildRowLayouts();
        this.#scheduleRenderWindow();
      });
      this.#resizeObserver.observe(viewport);
      this.viewportWidth = viewport.clientWidth;
      this.viewportHeight = viewport.clientHeight;
      this.#rebuildRowLayouts();
    }
    this.#renderWindow();
  }

  public disconnectedCallback(): void {
    this.#resizeObserver?.disconnect();
    this.#resizeObserver = null;
    if (this.#renderFrame !== null) cancelAnimationFrame(this.#renderFrame);
    if (this.#focusFrame !== null) cancelAnimationFrame(this.#focusFrame);
    this.#renderFrame = null;
    this.#focusFrame = null;
    super.disconnectedCallback();
  }

  public rowsChanged(): void {
    this.#rebuildData();
  }
  public itemsChanged(): void {
    this.#rebuildData();
  }
  public expandedRowIdsChanged(): void {
    this.#rebuildData();
  }
  public selectedItemIdChanged(): void {
    this.#scheduleRenderWindow();
  }
  public viewportChanged(previous?: VioletGanttViewport): void {
    this.viewportError = this.#resolveViewport().error;
    const pending = this.#pendingViewportFillRequest;
    if (pending && !sameGanttViewport(this.viewport, pending.source)) {
      this.#pendingViewportFillRequest = null;
    }
    this.#rebuildRowLayouts();
    if (this.#applyPendingDateReveal(true)) return;
    this.#reanchorScroll(previous);
    this.#scheduleRenderWindow();
  }
  public statusChanged(): void {
    this.#scheduleRenderWindow();
  }
  public localeChanged(): void {
    this.#scheduleRenderWindow();
  }
  public densityChanged(): void {
    this.#rebuildRowLayouts();
    this.#scheduleRenderWindow();
  }

  public get instructionsId(): string {
    return `violet-gantt-instructions-${this.#instanceId}`;
  }
  public get rowHeight(): number {
    return DENSITY_ROW_HEIGHT[this.density] ?? DENSITY_ROW_HEIGHT.natural;
  }
  public get dayWidth(): number {
    return SCALE_DAY_WIDTH[this.viewport?.scale] ?? SCALE_DAY_WIDTH.day;
  }
  public get logicalRowCount(): number {
    return this.presentedRowCount + 1;
  }
  public get chartWidth(): number {
    const range = this.#viewportDays;
    return Math.max(0, (range?.count ?? 0) * this.dayWidth);
  }
  public get gridStyle(): string {
    return `--_gantt-chart-width:${this.chartWidth}px;--_gantt-day-width:${this.dayWidth}px;`;
  }
  public get bodyStyle(): string {
    void this.renderedRows;
    return `--_gantt-body-height:${this.#bodyHeight}px;`;
  }
  public get effectiveStatusKind(): VioletGanttStatus["kind"] {
    if (this.viewportError) return "error";
    return this.#resolvedStatusKind;
  }
  public get statusText(): string {
    if (this.viewportError) return this.viewportError;
    const kind = this.#resolvedStatusKind;
    if (kind !== "ready") {
      if (!isValidGanttStatus(this.status)) return "Invalid timeline status.";
      const message = typeof this.status.message === "string" ? this.status.message : "";
      return (
        message ||
        (
          {
            loading: "Loading timeline…",
            empty: "No timeline items.",
            error: "Timeline unavailable.",
          } as const
        )[kind]
      );
    }
    return this.validationMessage;
  }
  public get shouldShowStatus(): boolean {
    return Boolean(
      this.viewportError || this.#resolvedStatusKind !== "ready" || this.validationMessage,
    );
  }

  public handleScroll(): void {
    const viewport = this.#scrollElement;
    if (!viewport) return;
    this.scrollTop = viewport.scrollTop;
    // The `scroll` a clamped move fires keeps its pending move; any other scroll supersedes it.
    if (this.#pendingScrollLeft === null || viewport.scrollLeft !== this.#clampedScrollLeft) {
      this.#pendingScrollLeft = null;
      this.scrollLeft = viewport.scrollLeft;
    }
    this.#scheduleRenderWindow();
  }

  public handleToolbarSlotChange(event?: Event): void {
    const slot =
      event?.currentTarget instanceof HTMLSlotElement
        ? event.currentTarget
        : (this.shadowRoot?.querySelector('slot[name="toolbar"]') as HTMLSlotElement | null);
    this.hasToolbarContent = (slot?.assignedNodes({ flatten: true }) ?? []).some((node) => {
      if (node.nodeType === Node.TEXT_NODE) return Boolean(node.textContent?.trim());
      return true;
    });
  }

  public handleFocusIn(event: FocusEvent): void {
    handleGanttFocusIn(this.#keyboardHost(), event);
  }

  public handleClick(event: Event): void {
    handleGanttClick(this.#keyboardHost(), event);
  }

  public handleKeydown(event: KeyboardEvent): void {
    handleGanttKeydown(this.#keyboardHost(), event);
  }

  /** Focuses and reveals an item when its logical row and date are in the current viewport. */
  public focusItem(itemId: string): boolean {
    const rowIndex = this.#presentedRows.findIndex((row) =>
      this.#itemsByRowId.get(row.row.id)?.some((item) => item.id === itemId),
    );
    if (rowIndex < 0) return false;
    const row = this.#presentedRows[rowIndex];
    if (!row) return false;
    const item = this.#itemsByRowId.get(row.row.id)?.find((candidate) => candidate.id === itemId);
    const range = this.#viewportDays;
    if (
      !item ||
      !range ||
      (item.time && !ganttTimeIntersects(item.time, range.start, range.endExclusive))
    )
      return false;
    this.#pendingRevealDay = null;
    this.activeItemId = itemId;
    this.#focusRow(rowIndex, true);
    this.#revealItem(item);
    return true;
  }

  /** Scrolls to a date in the current viewport, or requests a centered viewport when outside it. */
  public scrollToDate(date: VioletGanttDate): boolean {
    const day = ganttDateToDay(date);
    const range = this.#viewportDays;
    if (day === null || !range || !isSupportedGanttDay(day)) return false;
    if (day < range.start || day >= range.endExclusive) {
      const centered = centeredGanttViewport(day, range.count);
      if (!centered) return false;
      this.#pendingRevealDay = day;
      this.#emitViewport({ ...centered, scale: this.viewport.scale }, "programmatic");
      this.#applyPendingDateReveal();
      return true;
    }
    this.#pendingRevealDay = null;
    const viewport = this.#scrollElement;
    if (viewport) {
      this.#nameColumnWidthCache = null;
      const viewportWidth = viewport.clientWidth || this.viewportWidth;
      if (
        this.#scrollChartTo(
          centeredDayScrollLeft(day, range, this.dayWidth, viewportWidth, this.#nameColumnWidth),
        )
      )
        this.#scheduleRenderWindow();
    }
    return true;
  }

  /** Requests the same viewport span shifted by a number of calendar days. */
  public panBy(days: number): boolean {
    const range = this.#viewportDays;
    if (!range || !Number.isSafeInteger(days)) return false;
    const start = ganttDayToDate(range.start + days);
    const endExclusive = ganttDayToDate(range.endExclusive + days);
    if (!isSupportedGanttViewport(start, endExclusive)) return false;
    this.#pendingRevealDay = null;
    this.#emitViewport({ start, endExclusive, scale: this.viewport.scale }, "pan");
    return true;
  }

  /** Requests a viewport centered on the explicit consumer-supplied `today`; no-op when absent or invalid. */
  public showToday(): boolean {
    if (typeof this.today !== "string" || !this.today) return false;
    const day = ganttDateToDay(this.today);
    const range = this.#viewportDays;
    if (day === null || !range || !isSupportedGanttDay(day)) return false;
    const centered = centeredGanttViewport(day, range.count);
    if (!centered) return false;
    this.#pendingRevealDay = day;
    this.#emitViewport({ ...centered, scale: this.viewport.scale }, "today");
    this.#applyPendingDateReveal();
    return true;
  }

  /** Requests the smallest supported day range containing every valid scheduled item. */
  public fitItems(): boolean {
    const fit = computeFitItemsRange(this.#itemsByRowId);
    if (!fit) return false;
    this.#pendingRevealDay = null;
    this.#emitViewport({ ...fit, scale: this.viewport.scale }, "fit");
    return true;
  }

  #keyboardHost(): GanttKeyboardHost {
    const self = this;
    return {
      element: this,
      presentedRows: this.#presentedRows,
      renderedRows: this.renderedRows,
      rowLayouts: this.#rowLayouts,
      rowHeight: this.rowHeight,
      viewportHeight: this.viewportHeight,
      get activeRowId() {
        return self.activeRowId;
      },
      set activeRowId(value) {
        self.activeRowId = value;
      },
      get activeItemId() {
        return self.activeItemId;
      },
      set activeItemId(value) {
        self.activeItemId = value;
      },
      itemsForRow: (rowId) => this.#itemsByRowId.get(rowId),
      keyboardItemsForRow: (row) =>
        keyboardItemsForGanttRow(row, this.#itemsByRowId, this.#viewportDays),
      rowIndexAtOffset: (offset) =>
        ganttRowIndexAtOffset(this.#rowLayouts, this.#bodyHeight, offset),
      requestExpanded: (rowId) => this.#requestExpanded(rowId),
      focusRow: (index, preserveItem) => this.#focusRow(index, preserveItem),
      scheduleFocus: (rowId) => this.#scheduleFocus(rowId),
      scheduleRenderWindow: () => this.#scheduleRenderWindow(),
      revealItem: (item) => this.#revealItem(item),
      emitRowInspect: (detail) => this.$emit("row-inspect", detail),
      emitItemSelectionChange: (detail) => this.$emit("item-selection-change", detail),
      emitItemActivate: (detail) => this.$emit("item-activate", detail),
    };
  }

  #emitViewport(
    viewport: VioletGanttViewport,
    reason: VioletGanttViewportChangeDetail["reason"],
  ): void {
    this.$emit("viewport-change", {
      viewport,
      reason,
    } satisfies VioletGanttViewportChangeDetail);
  }

  #requestViewportFill(range: GanttViewportDays): void {
    if (this.#resolvedStatusKind === "loading" || this.#resolvedStatusKind === "error") return;
    const viewport = this.#scrollElement;
    if (!viewport) return;
    const available = viewport.clientWidth - this.#nameColumnWidth;
    if (available <= 0) return;
    const requestedDays = Math.ceil(available / this.dayWidth);
    if (requestedDays <= range.count) return;

    const pending = this.#pendingViewportFillRequest;
    if (
      pending &&
      sameGanttViewport(this.viewport, pending.source) &&
      pending.requestedDays >= requestedDays
    )
      return;

    const endLimit = ganttDateToDay(VIOLET_GANTT_DATE_LIMITS.endExclusive);
    if (endLimit === null) return;
    const requestedEnd = Math.min(
      range.start + VIOLET_GANTT_DATE_LIMITS.maxViewportDays,
      range.start + requestedDays,
      endLimit,
    );
    if (requestedEnd <= range.endExclusive) return;
    const endExclusive = ganttDayToDate(requestedEnd);
    if (!isSupportedGanttViewport(this.viewport.start, endExclusive)) return;

    this.#pendingViewportFillRequest = {
      source: { ...this.viewport },
      requestedDays,
    };
    this.#emitViewport({ ...this.viewport, endExclusive }, "resize");
  }

  #applyPendingDateReveal(clearOnMismatch = false): boolean {
    const day = this.#pendingRevealDay;
    if (day === null) return false;
    const range = this.#viewportDays;
    if (!range || day < range.start || day >= range.endExclusive) {
      if (clearOnMismatch && range) this.#pendingRevealDay = null;
      return false;
    }
    const viewport = this.#scrollElement;
    if (!viewport) return false;
    this.#nameColumnWidthCache = null;
    const viewportWidth = viewport.clientWidth || this.viewportWidth;
    this.#scrollChartTo(
      centeredDayScrollLeft(day, range, this.dayWidth, viewportWidth, this.#nameColumnWidth),
    );
    this.#pendingRevealDay = null;
    this.#renderWindow();
    return true;
  }

  /**
   * Keeps the window inside the chart after a viewport change (#4016, #4017). A scale change
   * keeps the leading visible date; any change leaves the scroll offset no further right than
   * the new chart allows. The scroll element does not fire `scroll` for this, and until the
   * window is rendered again the previous window's cells still widen its scroll area, so the
   * offset is rendered first and the element moved after that render reaches the DOM, where the
   * browser applies its exact bound and the offset is read back.
   */
  #reanchorScroll(previous: VioletGanttViewport | undefined): void {
    const range = this.#viewportDays;
    const previousStart = previous ? ganttDateToDay(previous.start) : null;
    if (!previous || !range || previousStart === null || !this.$fastController.isConnected) return;
    const previousDayWidth = SCALE_DAY_WIDTH[previous.scale] ?? SCALE_DAY_WIDTH.day;
    const target =
      previousDayWidth === this.dayWidth
        ? this.scrollLeft
        : (previousStart + this.scrollLeft / previousDayWidth - range.start) * this.dayWidth;
    const available = Math.max(this.dayWidth, this.viewportWidth - this.#nameColumnWidth);
    const rendered = Math.max(0, Math.min(target, this.chartWidth - available));
    if (rendered === this.scrollLeft && target === this.scrollLeft) return;
    this.scrollLeft = rendered;
    this.#pendingScrollLeft = Math.max(0, target);
    this.#clampedScrollLeft = this.#scrollElement?.scrollLeft ?? null;
  }

  /** Moves the scroll element to a re-anchored offset once the window rendered for it is in the DOM. */
  #applyPendingScroll(): void {
    if (this.#pendingScrollLeft === null) return;
    void Updates.next().then(() => {
      const left = this.#pendingScrollLeft;
      const viewport = this.#scrollElement;
      this.#pendingScrollLeft = null;
      if (left === null || !viewport || !this.$fastController.isConnected) return;
      viewport.scrollLeft = left;
      if (viewport.scrollLeft === this.scrollLeft) return;
      this.scrollLeft = viewport.scrollLeft;
      this.#scheduleRenderWindow();
    });
  }

  /**
   * Moves the scroll element to `left`, superseding any pending re-anchor, and returns whether it
   * had an element to move. Until the window is rendered for a new viewport, the element is
   * still sized for the previous chart: it may clamp the move (a zoom in) or allow one past the
   * new chart's end (a zoom out or shrink). Then, or at the end of the chart, where the computed
   * bound may differ from the browser's by the name column's measurement, the window is rendered
   * within the new chart and the element moved again after that render, where the browser's
   * bound wins.
   */
  #scrollChartTo(left: number): boolean {
    const viewport = this.#scrollElement;
    if (!viewport) return false;
    const target = Math.max(0, left);
    viewport.scrollLeft = target;
    const viewportWidth = viewport.clientWidth || this.viewportWidth;
    const available = Math.max(this.dayWidth, viewportWidth - this.#nameColumnWidth);
    const end = Math.max(0, this.chartWidth - available);
    if (Math.abs(viewport.scrollLeft - target) < 1 && target <= end) {
      this.#pendingScrollLeft = null;
      this.scrollLeft = viewport.scrollLeft;
      return true;
    }
    // Clamped by a chart not yet widened, or past the end of one not yet narrowed.
    this.scrollLeft = Math.min(target, end);
    this.#pendingScrollLeft = target;
    this.#clampedScrollLeft = viewport.scrollLeft;
    return true;
  }

  #requestExpanded(rowId: string): void {
    this.$emit("expanded-change", {
      expandedRowIds: toggleGanttExpandedRowIds(this.expandedRowIds, rowId),
    } satisfies VioletGanttExpandedChangeDetail);
  }

  #rebuildRowLayouts(): void {
    const { rowLayouts, bodyHeight } = buildGanttRowLayouts(
      this.#presentedRows,
      this.#itemsByRowId,
      this.#viewportDays,
      this.rowHeight,
    );
    this.#rowLayouts = rowLayouts;
    this.#bodyHeight = bodyHeight;
    this.#clampVerticalScroll();
  }

  #clampVerticalScroll(): void {
    const viewport = this.#scrollElement;
    const viewportHeight = viewport?.clientHeight ?? this.viewportHeight;
    if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) return;
    const maximum = Math.max(0, HEADER_HEIGHT + this.#bodyHeight - viewportHeight);
    const next = Math.max(0, Math.min(viewport?.scrollTop ?? this.scrollTop, maximum));
    if (viewport && viewport.scrollTop !== next) viewport.scrollTop = next;
    this.scrollTop = next;
  }

  #focusRow(index: number, preserveItem = false): void {
    const row = this.#presentedRows[index];
    const layout = this.#rowLayouts[index];
    if (!row || !layout) return;
    this.activeRowId = row.row.id;
    this.#pendingFocusRowId = row.row.id;
    if (!preserveItem) this.activeItemId = null;
    const viewport = this.#scrollElement;
    if (viewport) {
      const visibleTop = viewport.scrollTop;
      const visibleBottom = viewport.scrollTop + Math.max(0, viewport.clientHeight - HEADER_HEIGHT);
      if (layout.top < visibleTop) viewport.scrollTop = layout.top;
      else if (layout.top + layout.height > visibleBottom)
        viewport.scrollTop = layout.top + layout.height - (viewport.clientHeight - HEADER_HEIGHT);
      this.scrollTop = viewport.scrollTop;
    }
    this.#renderWindow();
    this.#scheduleFocus(row.row.id);
  }

  #scheduleFocus(rowId: string): void {
    this.#pendingFocusRowId = rowId;
    if (this.#focusFrame !== null) cancelAnimationFrame(this.#focusFrame);
    this.#focusFrame = requestAnimationFrame(() => {
      this.#focusFrame = null;
      void Updates.next().then(() => {
        if (this.#pendingFocusRowId !== rowId || !this.$fastController.isConnected) return;
        const rows = this.shadowRoot?.querySelectorAll<HTMLElement>(".row[data-row-id]") ?? [];
        const row = [...rows].find((candidate) => candidate.dataset.rowId === rowId);
        if (row) {
          row.focus();
          this.#pendingFocusRowId = null;
        }
      });
    });
  }

  #scheduleRenderWindow(): void {
    this.#nameColumnWidthCache = null;
    if (!this.$fastController.isConnected || this.#renderFrame !== null) return;
    this.#renderFrame = requestAnimationFrame(() => {
      this.#renderFrame = null;
      this.#renderWindow();
    });
  }

  #renderWindow(): void {
    this.#nameColumnWidthCache = null;
    const range = this.#viewportDays;
    if (!range) {
      this.renderedRows = [];
      this.renderedDays = [];
      this.axisContextLabel = "";
      this.axisContextStyle = "";
      return;
    }
    const availableHeight = Math.max(this.rowHeight, this.viewportHeight - HEADER_HEIGHT);
    const focusedRowId = findFocusedGanttRowId(this.shadowRoot);
    const retainedRowId = this.#pendingFocusRowId ?? focusedRowId;
    const firstVisibleRow = ganttRowIndexAtOffset(
      this.#rowLayouts,
      this.#bodyHeight,
      this.scrollTop,
    );
    const lastVisibleRow = ganttRowIndexAtOffset(
      this.#rowLayouts,
      this.#bodyHeight,
      this.scrollTop + availableHeight,
    );
    // Keep the active item intact while the chart is unfocused. Only move the Tab stop.
    const tabStopRowId =
      retainedRowId ??
      this.#presentedRows
        .slice(firstVisibleRow, lastVisibleRow + 1)
        .find((row) => row.row.id === this.activeRowId)?.row.id ??
      this.#presentedRows[firstVisibleRow]?.row.id;
    const firstRow = Math.max(0, firstVisibleRow - OVERSCAN_ROWS);
    const lastRow = Math.min(this.#presentedRows.length, lastVisibleRow + 1 + OVERSCAN_ROWS);
    const rowIndexes = new Set(
      Array.from({ length: Math.max(0, lastRow - firstRow) }, (_, offset) => firstRow + offset),
    );
    const focusedIndex = retainedRowId
      ? this.#presentedRows.findIndex((row) => row.row.id === retainedRowId)
      : -1;
    if (focusedIndex >= 0) rowIndexes.add(focusedIndex);
    const nameColumnWidth = this.#nameColumnWidth;
    const locale = this.resolvedLocale;
    this.renderedRows = [...rowIndexes]
      .sort((a, b) => a - b)
      .flatMap((index) => {
        const row = this.#presentedRows[index];
        return row
          ? [
              buildRenderedGanttRow({
                row,
                layout: this.#rowLayouts[row.logicalIndex],
                defaultRowHeight: this.rowHeight,
                range,
                itemsByRowId: this.#itemsByRowId,
                dayWidth: this.dayWidth,
                chartWidth: this.chartWidth,
                viewportWidth: this.viewportWidth,
                nameColumnWidth,
                scrollLeft: this.scrollLeft,
                selectedItemId: this.selectedItemId,
                activeRowId: this.activeRowId,
                tabStopRowId,
                activeItemId: this.activeItemId,
                locale,
                elementIdForItem: (itemId) => this.#elementIdForItem(itemId),
                styles: GANTT_STYLE_FORMATTERS,
              }),
            ]
          : [];
      });
    if (this.#pendingFocusRowId) {
      this.#scheduleFocus(this.#pendingFocusRowId);
    } else if (focusedIndex >= 0 && this.shadowRoot?.activeElement instanceof HTMLElement) {
      // The repeat recycles nodes by position. Restore the record without undoing the scroll.
      const focused = this.shadowRoot.activeElement;
      const { action, direction, itemId } = focused.dataset;
      Updates.enqueue(() => {
        const root = this.shadowRoot;
        if (!root || this.#pendingFocusRowId || !this.isConnected) return;
        const removed =
          !focused.isConnected && this.ownerDocument.activeElement === this.ownerDocument.body;
        if (root.activeElement !== focused && !removed) return;
        const row = root.querySelector<HTMLElement>('.row[tabindex="0"]');
        if (!row || row.dataset.rowId !== focusedRowId) return;
        const control =
          action || itemId
            ? [...row.querySelectorAll<HTMLElement>("[data-action], [data-item-id]")].find(
                ({ dataset }) =>
                  dataset.action === action &&
                  dataset.direction === direction &&
                  dataset.itemId === itemId,
              )
            : null;
        (control ?? row).focus({ preventScroll: true });
      });
    }

    const daysWindow = buildRenderedGanttDays({
      range,
      scale: this.viewport.scale,
      dayWidth: this.dayWidth,
      viewportWidth: this.viewportWidth,
      nameColumnWidth,
      scrollLeft: this.scrollLeft,
      locale,
      styles: GANTT_STYLE_FORMATTERS,
    });
    this.axisContextLabel = daysWindow.axisContextLabel;
    this.axisContextStyle = daysWindow.axisContextStyle;
    this.renderedDays = daysWindow.renderedDays;
    this.#requestViewportFill(range);
    this.#applyPendingScroll();
  }

  #revealItem(item: VioletGanttItem): void {
    const viewport = this.#scrollElement;
    const range = this.#viewportDays;
    if (!viewport || !range) return;
    let moved = false;
    if (!item.time) {
      moved = this.#scrollChartTo(0);
    } else {
      const bounds = ganttTimeBounds(item.time);
      if (bounds) {
        const left = (bounds.start - range.start) * this.dayWidth;
        const available = Math.max(this.dayWidth, this.viewportWidth - this.#nameColumnWidth);
        if (left < this.scrollLeft || left > this.scrollLeft + available - this.dayWidth) {
          moved = this.#scrollChartTo(left - available / 2);
        }
      }
    }
    // Left in place, the window stays where a pending re-anchor put it (#4016).
    if (!moved && this.#pendingScrollLeft === null) this.scrollLeft = viewport.scrollLeft;
    this.#renderWindow();
  }

  #elementIdForItem(itemId: string): string {
    const existing = this.#itemElementIdById.get(itemId);
    if (existing) return existing;
    const next = `violet-gantt-${this.#instanceId}-item-${++this.#nextItemElementId}`;
    this.#itemElementIdById.set(itemId, next);
    return next;
  }

  #rebuildData(): void {
    const restoreTimelineFocus = isGanttTimelineFocused(this.shadowRoot, this.#scrollElement);
    const model = buildGanttDataModel({
      rows: this.rows,
      items: this.items,
      expandedRowIds: this.expandedRowIds,
      previousRows: this.#rowById,
      previousActiveRowId: this.activeRowId,
      currentActiveItemId: this.activeItemId,
      pendingFocusRowId: this.#pendingFocusRowId,
    });
    for (const id of this.#itemElementIdById.keys()) {
      if (!model.usedItemIds.has(id)) this.#itemElementIdById.delete(id);
    }

    this.#rowById = model.rowById;
    this.#itemsByRowId = model.itemsByRowId;
    this.#presentedRows = model.presentedRows;
    this.presentedRowCount = model.presentedRows.length;
    this.#rebuildRowLayouts();
    this.validationMessage = model.validationMessage;
    this.activeRowId = model.activeRowId;
    this.activeItemId = model.activeItemId;
    this.#pendingFocusRowId = model.pendingFocusRowId;

    if (restoreTimelineFocus && this.$fastController.isConnected && this.activeRowId)
      this.#scheduleFocus(this.activeRowId);
    if (this.$fastController.isConnected) this.#renderWindow();
    else this.#scheduleRenderWindow();
  }

  get #resolvedStatusKind(): VioletGanttStatus["kind"] {
    return isValidGanttStatus(this.status) ? this.status.kind : "error";
  }

  get #viewportDays(): GanttViewportDays | null {
    return this.#resolveViewport().days;
  }

  #resolveViewport(): CachedViewportResolution {
    const resolved = resolveGanttViewport(this.viewport, this.#viewportDaysCache);
    this.#viewportDaysCache = resolved;
    return resolved;
  }

  /** Measured once per render frame instead of once per row. */
  get #nameColumnWidth(): number {
    if (this.#nameColumnWidthCache === null) {
      const header = this.shadowRoot?.querySelector<HTMLElement>(".name-header");
      const measured = header?.getBoundingClientRect().width ?? 0;
      this.#nameColumnWidthCache = measured > 0 ? measured : DEFAULT_NAME_COLUMN_WIDTH;
    }
    return this.#nameColumnWidthCache;
  }

  get resolvedLocale(): string {
    return this.locale || document.documentElement.lang || navigator.language || "en-US";
  }

  get #scrollElement(): HTMLDivElement | null {
    return this.shadowRoot?.querySelector(".viewport") as HTMLDivElement | null;
  }
}

attr(VioletGantt.prototype, "density");
attr(VioletGantt.prototype, "locale");
attr({ attribute: "aria-label", mode: "fromView" })(VioletGantt.prototype, "ariaLabel");
observable(VioletGantt.prototype, "rows");
observable(VioletGantt.prototype, "items");
observable(VioletGantt.prototype, "expandedRowIds");
observable(VioletGantt.prototype, "selectedItemId");
observable(VioletGantt.prototype, "viewport");
observable(VioletGantt.prototype, "status");
observable(VioletGantt.prototype, "today");
observable(VioletGantt.prototype, "presentedRowCount");
observable(VioletGantt.prototype, "renderedRows");
observable(VioletGantt.prototype, "renderedDays");
observable(VioletGantt.prototype, "axisContextLabel");
observable(VioletGantt.prototype, "axisContextStyle");
observable(VioletGantt.prototype, "validationMessage");
observable(VioletGantt.prototype, "viewportError");
observable(VioletGantt.prototype, "activeRowId");
observable(VioletGantt.prototype, "activeItemId");
observable(VioletGantt.prototype, "viewportWidth");
observable(VioletGantt.prototype, "viewportHeight");
observable(VioletGantt.prototype, "scrollTop");
observable(VioletGantt.prototype, "scrollLeft");
observable(VioletGantt.prototype, "hasToolbarContent");

/** The FAST definition of `<violet-gantt>`; `defineVioletGantt` in `./violet-gantt.define` registers it. */
export const violetGanttDefinition = {
  name: "violet-gantt",
  template,
  styles: violetGanttStyles,
} satisfies PartialFASTElementDefinition;
