import {
  type CachedViewportResolution,
  type GanttStyleFormatters,
  type GanttViewportDays,
  ITEM_LANE_BREATHING_ROOM,
  ITEM_LANE_HEIGHT,
  MAX_VISIBLE_ITEM_LANES,
  MILLISECONDS_PER_DAY,
  OVERSCAN_DAYS,
  POINT_LABEL_MAX_WIDTH,
  type PresentedRow,
  type RenderedDay,
  type RenderedItem,
  type RenderedRow,
  type RowLayout,
  VIOLET_GANTT_DATE_LIMITS,
  type VioletGanttDate,
  type VioletGanttItem,
  type VioletGanttRange,
  type VioletGanttRow,
  type VioletGanttScale,
  type VioletGanttStatus,
  type VioletGanttTime,
  type VioletGanttViewport,
} from "./violet-gantt.types";
import {
  ganttClippedGeometry,
  ganttDateToDay,
  ganttDayToDate,
  ganttTimeBounds,
  ganttTimeIntersects,
} from "./violet-gantt-geometry";

const dateTimeFormatCache = new Map<string, Intl.DateTimeFormat>();

/** Reuses `Intl.DateTimeFormat` instances; constructing one per label per scroll frame is costly. */
export function cachedDateTimeFormat(
  locale: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const key = `${locale}|${JSON.stringify(options)}`;
  let formatter = dateTimeFormatCache.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, options);
    dateTimeFormatCache.set(key, formatter);
  }
  return formatter;
}

export function isSupportedGanttDay(day: number): boolean {
  const min = ganttDateToDay(VIOLET_GANTT_DATE_LIMITS.min) ?? 0;
  const max = ganttDateToDay(VIOLET_GANTT_DATE_LIMITS.max) ?? 0;
  return day >= min && day <= max;
}

export function isSupportedGanttViewport(
  start: VioletGanttDate,
  endExclusive: VioletGanttDate,
): boolean {
  const startDay = ganttDateToDay(start);
  const endDay = ganttDateToDay(endExclusive);
  return (
    startDay !== null &&
    endDay !== null &&
    isSupportedGanttDay(startDay) &&
    endDay > startDay &&
    endDay <= (ganttDateToDay(VIOLET_GANTT_DATE_LIMITS.endExclusive) ?? endDay) &&
    endDay - startDay <= VIOLET_GANTT_DATE_LIMITS.maxViewportDays
  );
}

export function sameGanttViewport(
  first: VioletGanttViewport | null | undefined,
  second: VioletGanttViewport | null | undefined,
): boolean {
  return (
    first?.start === second?.start &&
    first?.endExclusive === second?.endExclusive &&
    first?.scale === second?.scale
  );
}

/**
 * Parses and validates the viewport. Pure and memoised on the viewport
 * fields, so render paths can read it per row without reparsing dates or
 * writing observables; `viewportChanged` publishes the error.
 */
export function resolveGanttViewport(
  viewport: VioletGanttViewport | null | undefined,
  cached: CachedViewportResolution | null,
): CachedViewportResolution {
  if (
    cached &&
    cached.start === viewport?.start &&
    cached.endExclusive === viewport?.endExclusive &&
    cached.scale === viewport?.scale
  ) {
    return cached;
  }
  const start = ganttDateToDay(viewport?.start ?? "");
  const endExclusive = ganttDateToDay(viewport?.endExclusive ?? "");
  const min = ganttDateToDay(VIOLET_GANTT_DATE_LIMITS.min) ?? 0;
  const endLimit = ganttDateToDay(VIOLET_GANTT_DATE_LIMITS.endExclusive) ?? 0;
  const count = start === null || endExclusive === null ? 0 : endExclusive - start;
  const validScale = viewport && ["day", "week", "month"].includes(viewport.scale);
  const invalid =
    start === null ||
    endExclusive === null ||
    count <= 0 ||
    count > VIOLET_GANTT_DATE_LIMITS.maxViewportDays ||
    start < min ||
    endExclusive > endLimit ||
    !validScale;
  return {
    start: viewport?.start,
    endExclusive: viewport?.endExclusive,
    scale: viewport?.scale,
    days: invalid ? null : { start, endExclusive, count },
    error: invalid
      ? `Viewport must be a half-open YYYY-MM-DD range within ${VIOLET_GANTT_DATE_LIMITS.min}–${
          VIOLET_GANTT_DATE_LIMITS.endExclusive
        }, spanning at most ${VIOLET_GANTT_DATE_LIMITS.maxViewportDays.toLocaleString()} days.`
      : "",
  };
}

export function centeredGanttViewport(day: number, count: number): VioletGanttRange | null {
  const min = ganttDateToDay(VIOLET_GANTT_DATE_LIMITS.min);
  const endLimit = ganttDateToDay(VIOLET_GANTT_DATE_LIMITS.endExclusive);
  if (
    min === null ||
    endLimit === null ||
    count <= 0 ||
    count > endLimit - min ||
    day < min ||
    day >= endLimit
  )
    return null;
  const preferredStart = day - Math.floor(count / 2);
  const start = Math.max(min, Math.min(preferredStart, endLimit - count));
  return {
    start: ganttDayToDate(start),
    endExclusive: ganttDayToDate(start + count),
  };
}

export function computeFitItemsRange(
  itemsByRowId: ReadonlyMap<string, readonly VioletGanttItem[]>,
): VioletGanttRange | null {
  let first = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  for (const items of itemsByRowId.values()) {
    for (const item of items) {
      if (!item.time) continue;
      const bounds = ganttTimeBounds(item.time);
      if (!bounds) continue;
      first = Math.min(first, bounds.start);
      last = Math.max(last, bounds.point ? bounds.start + 1 : bounds.endExclusive);
    }
  }
  if (!Number.isFinite(first) || !Number.isFinite(last)) return null;
  const paddedStart = Math.max(ganttDateToDay(VIOLET_GANTT_DATE_LIMITS.min) ?? first, first - 1);
  const paddedEnd = Math.min(
    ganttDateToDay(VIOLET_GANTT_DATE_LIMITS.endExclusive) ?? last,
    last + 1,
  );
  const start = ganttDayToDate(paddedStart);
  const endExclusive = ganttDayToDate(paddedEnd);
  if (!isSupportedGanttViewport(start, endExclusive)) return null;
  return { start, endExclusive };
}

export function validGanttRowText(row: VioletGanttRow): boolean {
  return Boolean(
    row &&
      typeof row.id === "string" &&
      row.id.length > 0 &&
      typeof row.label === "string" &&
      (row.parentId === undefined || typeof row.parentId === "string") &&
      (row.description === undefined || typeof row.description === "string") &&
      Array.isArray(row.itemIds) &&
      row.itemIds.every((id) => typeof id === "string"),
  );
}

export function validGanttItemText(item: VioletGanttItem): boolean {
  return Boolean(
    item &&
      typeof item.id === "string" &&
      item.id.length > 0 &&
      typeof item.rowId === "string" &&
      item.rowId.length > 0 &&
      typeof item.label === "string" &&
      (item.note === undefined || typeof item.note === "string") &&
      (item.readOnlyReason === undefined || typeof item.readOnlyReason === "string") &&
      ["work", "window", "milestone"].includes(item.presentation) &&
      ["planned", "derived", "actual", "advisory"].includes(item.provenance),
  );
}

export function validGanttItemTime(item: VioletGanttItem): boolean {
  if (!item.time) return true;
  if (typeof item.time !== "object") return false;
  if (item.time.kind === "day-point" && typeof item.time.at !== "string") return false;
  if (
    item.time.kind === "day-range" &&
    (typeof item.time.start !== "string" || typeof item.time.endExclusive !== "string")
  )
    return false;
  if (item.time.kind !== "day-point" && item.time.kind !== "day-range") return false;
  const bounds = ganttTimeBounds(item.time);
  if (!bounds || !isSupportedGanttDay(bounds.start)) return false;
  if (!bounds.point && !isSupportedGanttDay(bounds.endExclusive - 1)) return false;
  return item.presentation === "milestone" ? bounds.point : !bounds.point;
}

export function isValidGanttStatus(status: VioletGanttStatus | null | undefined): boolean {
  return Boolean(
    status &&
      typeof status === "object" &&
      ["ready", "loading", "empty", "error"].includes(status.kind) &&
      (status.message === undefined || typeof status.message === "string"),
  );
}

export interface BuildGanttDataModelResult {
  rowById: Map<string, VioletGanttRow>;
  itemsByRowId: Map<string, VioletGanttItem[]>;
  presentedRows: PresentedRow[];
  usedItemIds: Set<string>;
  validationMessage: string;
  activeRowId: string | null;
  activeItemId: string | null;
  pendingFocusRowId: string | null;
}

export function buildGanttDataModel(options: {
  rows: readonly VioletGanttRow[];
  items: readonly VioletGanttItem[];
  expandedRowIds: readonly string[];
  previousRows: ReadonlyMap<string, VioletGanttRow>;
  previousActiveRowId: string | null;
  currentActiveItemId: string | null;
  pendingFocusRowId: string | null;
}): BuildGanttDataModelResult {
  const errors: string[] = [];
  const candidateRows = new Map<string, VioletGanttRow>();
  for (const row of Array.isArray(options.rows) ? options.rows : []) {
    if (!validGanttRowText(row) || candidateRows.has(row.id)) {
      errors.push("duplicate, empty, or non-text row data");
      continue;
    }
    candidateRows.set(row.id, row);
  }

  const hierarchyState = new Map<string, "valid" | "invalid">();
  for (const rowId of candidateRows.keys()) {
    if (hierarchyState.has(rowId)) continue;
    const chain: string[] = [];
    const local = new Set<string>();
    let currentId: string | null = rowId;
    let result: "valid" | "invalid" = "valid";
    while (currentId) {
      const known = hierarchyState.get(currentId);
      if (known) {
        result = known;
        break;
      }
      if (local.has(currentId)) {
        result = "invalid";
        break;
      }
      const current = candidateRows.get(currentId);
      if (!current) {
        result = "invalid";
        break;
      }
      local.add(currentId);
      chain.push(currentId);
      currentId = current.parentId ?? null;
    }
    for (const id of chain) hierarchyState.set(id, result);
    if (result === "invalid") errors.push("orphan or cyclic row identity");
  }

  const rowById = new Map([...candidateRows].filter(([id]) => hierarchyState.get(id) === "valid"));
  const children = new Map<string | null, VioletGanttRow[]>();
  for (const row of rowById.values()) {
    const parentId = row.parentId ?? null;
    const siblings = children.get(parentId) ?? [];
    siblings.push(row);
    children.set(parentId, siblings);
  }
  const expanded = new Set(
    Array.isArray(options.expandedRowIds)
      ? options.expandedRowIds.filter((id) => typeof id === "string")
      : [],
  );
  const presentedRows: PresentedRow[] = [];
  const roots = children.get(null) ?? [];
  const stack = roots
    .map((row, index) => ({
      row,
      level: 1,
      positionInSet: index + 1,
      setSize: roots.length,
    }))
    .reverse();
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    const { row, level, positionInSet, setSize } = current;
    const childRows = children.get(row.id) ?? [];
    const isExpanded = expanded.has(row.id);
    presentedRows.push({
      row,
      logicalIndex: presentedRows.length,
      level,
      positionInSet,
      setSize,
      parentId: row.parentId ?? null,
      hasChildren: childRows.length > 0,
      expanded: isExpanded,
    });
    if (isExpanded) {
      for (let index = childRows.length - 1; index >= 0; index -= 1) {
        const child = childRows[index];
        if (!child) continue;
        stack.push({
          row: child,
          level: level + 1,
          positionInSet: index + 1,
          setSize: childRows.length,
        });
      }
    }
  }

  const rawItemById = new Map<string, VioletGanttItem>();
  for (const item of Array.isArray(options.items) ? options.items : []) {
    if (!validGanttItemText(item) || rawItemById.has(item.id)) {
      errors.push("duplicate, empty, or non-text item data");
      continue;
    }
    rawItemById.set(item.id, item);
  }
  const itemsByRowId = new Map<string, VioletGanttItem[]>();
  const usedItemIds = new Set<string>();
  for (const row of rowById.values()) {
    const rowItems: VioletGanttItem[] = [];
    const rowItemIds = new Set<string>();
    for (const itemId of row.itemIds ?? []) {
      if (rowItemIds.has(itemId)) {
        errors.push("duplicate row item identity");
        continue;
      }
      rowItemIds.add(itemId);
      const item = rawItemById.get(itemId);
      if (!item || item.rowId !== row.id) {
        errors.push("orphan or mismatched item identity");
        continue;
      }
      if (!validGanttItemTime(item)) {
        errors.push("invalid item date or presentation");
        continue;
      }
      usedItemIds.add(item.id);
      rowItems.push(item);
    }
    itemsByRowId.set(row.id, rowItems);
  }
  if (usedItemIds.size !== rawItemById.size) errors.push("unreferenced item identity");

  const validationMessage = errors.length
    ? `${errors.length} invalid timeline record${errors.length === 1 ? " was" : "s were"} omitted.`
    : "";

  let activeRowId = options.previousActiveRowId;
  if (activeRowId && !presentedRows.some((row) => row.row.id === activeRowId)) {
    let ancestor = options.previousRows.get(activeRowId)?.parentId ?? null;
    while (ancestor && !presentedRows.some((row) => row.row.id === ancestor))
      ancestor = options.previousRows.get(ancestor)?.parentId ?? null;
    activeRowId = ancestor ?? presentedRows[0]?.row.id ?? null;
  } else if (!activeRowId) {
    activeRowId = presentedRows[0]?.row.id ?? null;
  }
  if (!presentedRows.length) activeRowId = null;

  const activeItems = activeRowId ? (itemsByRowId.get(activeRowId) ?? []) : [];
  const activeItemId = activeItems.some((item) => item.id === options.currentActiveItemId)
    ? options.currentActiveItemId
    : null;
  const pendingFocusRowId =
    options.pendingFocusRowId &&
    presentedRows.some((row) => row.row.id === options.pendingFocusRowId)
      ? options.pendingFocusRowId
      : null;

  return {
    rowById,
    itemsByRowId,
    presentedRows,
    usedItemIds,
    validationMessage,
    activeRowId,
    activeItemId,
    pendingFocusRowId,
  };
}

export function buildGanttRowLayouts(
  presentedRows: readonly PresentedRow[],
  itemsByRowId: ReadonlyMap<string, readonly VioletGanttItem[]>,
  range: GanttViewportDays | null,
  minimumHeight: number,
): { rowLayouts: RowLayout[]; bodyHeight: number } {
  let totalHeight = 0;
  const rowLayouts = presentedRows.map((row) => {
    const items = (itemsByRowId.get(row.row.id) ?? []).filter(
      (item) =>
        !item.time || (range && ganttTimeIntersects(item.time, range.start, range.endExclusive)),
    );
    const visibleLaneCount = Math.min(MAX_VISIBLE_ITEM_LANES, Math.max(1, items.length));
    const renderedHeight = Math.max(
      minimumHeight,
      visibleLaneCount * ITEM_LANE_HEIGHT + ITEM_LANE_BREATHING_ROOM,
    );
    const layout = {
      top: totalHeight,
      height: renderedHeight,
      laneCapacity: visibleLaneCount,
    };
    totalHeight += renderedHeight;
    return layout;
  });
  return { rowLayouts, bodyHeight: totalHeight };
}

export function ganttRowIndexAtOffset(
  rowLayouts: readonly RowLayout[],
  bodyHeight: number,
  offset: number,
): number {
  if (rowLayouts.length === 0) return -1;
  const target = Math.max(0, Math.min(offset, Math.max(0, bodyHeight - 1)));
  let low = 0;
  let high = rowLayouts.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const layout = rowLayouts[middle];
    if (layout && layout.top + layout.height <= target) low = middle + 1;
    else high = middle;
  }
  return Math.min(low, rowLayouts.length - 1);
}

export function keyboardItemsForGanttRow(
  row: PresentedRow,
  itemsByRowId: ReadonlyMap<string, readonly VioletGanttItem[]>,
  range: GanttViewportDays | null,
): VioletGanttItem[] {
  if (!range) return [];
  return (itemsByRowId.get(row.row.id) ?? []).filter(
    (item) => !item.time || ganttTimeIntersects(item.time, range.start, range.endExclusive),
  );
}

export function horizontalGanttDayWindow(
  range: GanttViewportDays,
  dayWidth: number,
  viewportWidth: number,
  nameColumnWidth: number,
  scrollLeft: number,
): { start: number; endExclusive: number } {
  const available = Math.max(dayWidth, viewportWidth - nameColumnWidth);
  const first = Math.max(0, Math.floor(scrollLeft / dayWidth) - OVERSCAN_DAYS);
  const last = Math.min(
    range.count,
    Math.ceil((scrollLeft + available) / dayWidth) + OVERSCAN_DAYS,
  );
  return {
    start: range.start + first,
    endExclusive: range.start + Math.max(first + 1, last),
  };
}

export function ganttDayLabelSpan(scale: VioletGanttScale, day: number): number {
  if (scale === "week") return 7;
  if (scale !== "month") return 1;
  const date = new Date(day * MILLISECONDS_PER_DAY);
  const nextMonth = new Date(date.getTime());
  nextMonth.setUTCFullYear(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
  return Math.max(1, Math.round((nextMonth.getTime() - date.getTime()) / MILLISECONDS_PER_DAY));
}

export function ganttDayLabel(
  scale: VioletGanttScale,
  dayWidth: number,
  locale: string,
  day: number,
  firstVisibleDay: number,
): string {
  const date = new Date(day * MILLISECONDS_PER_DAY);
  if (scale === "month")
    return day >= firstVisibleDay &&
      (date.getUTCDate() === 1 ||
        (day === firstVisibleDay && ganttDayLabelSpan(scale, day) * dayWidth >= 24))
      ? cachedDateTimeFormat(locale, {
          month: "short",
          timeZone: "UTC",
        }).format(date)
      : "";
  if (scale === "week")
    return date.getUTCDay() === 1
      ? cachedDateTimeFormat(locale, {
          month: "short",
          day: "numeric",
          timeZone: "UTC",
        }).format(date)
      : "";
  return cachedDateTimeFormat(locale, {
    day: "numeric",
    timeZone: "UTC",
  }).format(date);
}

export function isGanttGridBoundary(scale: VioletGanttScale, day: number): boolean {
  if (scale === "day") return true;
  const date = new Date(day * MILLISECONDS_PER_DAY);
  return scale === "week" ? date.getUTCDay() === 1 : date.getUTCDate() === 1;
}

export function ganttFullDayLabel(locale: string, day: number): string {
  return cachedDateTimeFormat(locale, {
    dateStyle: "full",
    timeZone: "UTC",
  }).format(new Date(day * MILLISECONDS_PER_DAY));
}

export function ganttMonthYearLabel(scale: VioletGanttScale, locale: string, day: number): string {
  return cachedDateTimeFormat(locale, {
    ...(scale === "month" ? {} : { month: "long" as const }),
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(day * MILLISECONDS_PER_DAY));
}

/** Spoken-friendly dates ("Mar 3 – 7, 2028 (5 days)") instead of raw ISO and exclusive ends. */
export function ganttItemTimeLabel(locale: string, time: VioletGanttTime | null): string {
  if (!time) return "Unscheduled";
  const formatter = cachedDateTimeFormat(locale, {
    dateStyle: "medium",
    timeZone: "UTC",
  });
  if (time.kind === "day-point") {
    const day = ganttDateToDay(time.at);
    return day === null ? time.at : formatter.format(new Date(day * MILLISECONDS_PER_DAY));
  }
  const start = ganttDateToDay(time.start);
  const endExclusive = ganttDateToDay(time.endExclusive);
  if (start === null || endExclusive === null || endExclusive <= start)
    return `${time.start} to ${time.endExclusive}`;
  const days = endExclusive - start;
  const first = new Date(start * MILLISECONDS_PER_DAY);
  const range =
    days === 1
      ? formatter.format(first)
      : formatter.formatRange(first, new Date((endExclusive - 1) * MILLISECONDS_PER_DAY));
  return `${range} (${days} ${days === 1 ? "day" : "days"})`;
}

export function ganttItemLabel(locale: string, item: VioletGanttItem): string {
  const time = ganttItemTimeLabel(locale, item.time);
  const reason = item.readOnlyReason ? `. Read only: ${item.readOnlyReason}` : ". Read only.";
  return `${item.label}. ${item.presentation}. ${time}. ${
    item.provenance
  }${reason}${item.note ? ` ${item.note}` : ""}`;
}

export function buildRenderedGanttDays(options: {
  range: GanttViewportDays;
  scale: VioletGanttScale;
  dayWidth: number;
  viewportWidth: number;
  nameColumnWidth: number;
  scrollLeft: number;
  locale: string;
  styles: Pick<GanttStyleFormatters, "axisContextStyle" | "dayStyle" | "dayGridStyle">;
}): {
  renderedDays: RenderedDay[];
  axisContextLabel: string;
  axisContextStyle: string;
} {
  const { range, scale, dayWidth, viewportWidth, nameColumnWidth, scrollLeft, locale, styles } =
    options;
  const chartViewportWidth = Math.max(dayWidth, viewportWidth - nameColumnWidth);
  const firstDay = Math.max(0, Math.floor(scrollLeft / dayWidth) - OVERSCAN_DAYS);
  const lastDay = Math.min(
    range.count,
    Math.ceil((scrollLeft + chartViewportWidth) / dayWidth) + OVERSCAN_DAYS,
  );
  const firstVisibleDay = Math.min(
    range.endExclusive - 1,
    range.start + Math.max(0, Math.floor(scrollLeft / dayWidth)),
  );
  const lastVisibleDay = Math.min(
    range.endExclusive - 1,
    range.start + Math.ceil((scrollLeft + chartViewportWidth) / dayWidth) - 1,
  );
  let axisContextLabel = ganttMonthYearLabel(scale, locale, firstVisibleDay);
  if (scale === "month") {
    const lastYear = ganttMonthYearLabel(scale, locale, lastVisibleDay);
    if (lastYear !== axisContextLabel) axisContextLabel += ` – ${lastYear}`;
  }
  const axisContextStyle = styles.axisContextStyle(scrollLeft + 8);
  const renderedDays = Array.from({ length: Math.max(0, lastDay - firstDay) }, (_, offset) => {
    const index = firstDay + offset;
    const day = range.start + index;
    const date = ganttDayToDate(day);
    const labelSpan = Math.min(ganttDayLabelSpan(scale, day), range.endExclusive - day);
    const gridBoundary = isGanttGridBoundary(scale, day);
    return {
      date,
      label: ganttDayLabel(scale, dayWidth, locale, day, firstVisibleDay),
      title: ganttFullDayLabel(locale, day),
      style: styles.dayStyle(index * dayWidth, dayWidth, labelSpan * dayWidth),
      gridStyle: styles.dayGridStyle(index * dayWidth),
      gridBoundary,
    };
  });
  return { renderedDays, axisContextLabel, axisContextStyle };
}

export interface BuildRenderedGanttRowOptions {
  row: PresentedRow;
  tabStopRowId: string | undefined;
  layout: RowLayout | undefined;
  defaultRowHeight: number;
  range: GanttViewportDays | null;
  itemsByRowId: ReadonlyMap<string, readonly VioletGanttItem[]>;
  dayWidth: number;
  chartWidth: number;
  viewportWidth: number;
  nameColumnWidth: number;
  scrollLeft: number;
  selectedItemId: string | null;
  activeRowId: string | null;
  activeItemId: string | null;
  locale: string;
  elementIdForItem: (itemId: string) => string;
  styles: Pick<GanttStyleFormatters, "itemStyle" | "rowStyle" | "rowIndentStyle">;
}

export function buildRenderedGanttRow(options: BuildRenderedGanttRowOptions): RenderedRow {
  const {
    row,
    layout,
    defaultRowHeight,
    range,
    itemsByRowId,
    dayWidth,
    chartWidth,
    viewportWidth,
    nameColumnWidth,
    scrollLeft,
    selectedItemId,
    activeRowId,
    activeItemId,
    locale,
    elementIdForItem,
    styles,
  } = options;
  const resolvedLayout = layout ?? {
    top: row.logicalIndex * defaultRowHeight,
    height: defaultRowHeight,
    laneCapacity: 1,
  };
  let items: RenderedItem[] = [];
  let overflowCount = 0;
  let singleItemOverflow = false;
  if (range) {
    const visible = horizontalGanttDayWindow(
      range,
      dayWidth,
      viewportWidth,
      nameColumnWidth,
      scrollLeft,
    );
    const sourceItems = itemsByRowId.get(row.row.id) ?? [];
    const geometries = sourceItems.flatMap((item) => {
      if (!item.time) {
        return scrollLeft <= 220
          ? [
              {
                item,
                left: 8,
                width: Math.min(180, Math.max(80, item.label.length * 7 + 92)),
                point: false,
                clippedStart: false,
                clippedEnd: false,
                unscheduled: true,
              },
            ]
          : [];
      }
      if (!visible || !ganttTimeIntersects(item.time, visible.start, visible.endExclusive))
        return [];
      const geometry = ganttClippedGeometry(item.time, range.start, range.endExclusive, dayWidth);
      return geometry ? [{ item, ...geometry, unscheduled: false }] : [];
    });
    const rowHeight = layout?.height ?? defaultRowHeight;
    const itemCapacity = layout?.laneCapacity ?? 1;
    let mounted = geometries.slice(0, itemCapacity);
    const activeIndex = geometries.findIndex(
      (geometry) => geometry.item.id === activeItemId && row.row.id === activeRowId,
    );
    const activeGeometry = geometries[activeIndex];
    if (activeIndex >= itemCapacity && itemCapacity > 0 && activeGeometry)
      mounted = [...mounted.slice(0, -1), activeGeometry];
    const laneTop = Math.max(2, (rowHeight - mounted.length * ITEM_LANE_HEIGHT) / 2);
    items = mounted.map((geometry, index) => {
      const item = geometry.item;
      const selected = item.id === selectedItemId;
      const active = item.id === activeItemId && row.row.id === activeRowId;
      const preferredWidth = geometry.point
        ? Math.min(POINT_LABEL_MAX_WIDTH, Math.max(120, item.label.length * 7 + 24))
        : Math.max(ITEM_LANE_HEIGHT, geometry.width);
      const pointAfterSpace = chartWidth - (geometry.left - 6);
      const pointBeforeSpace = geometry.left + 6;
      const labelBefore =
        geometry.point && preferredWidth > pointAfterSpace && pointBeforeSpace > pointAfterSpace;
      const width = geometry.point
        ? Math.max(
            ITEM_LANE_HEIGHT,
            Math.min(preferredWidth, labelBefore ? pointBeforeSpace : pointAfterSpace),
          )
        : preferredWidth;
      const left = geometry.point
        ? labelBefore
          ? Math.max(0, pointBeforeSpace - width)
          : geometry.left - 6
        : geometry.left;
      const narrowInterval =
        !geometry.point && !geometry.unscheduled && geometry.width < ITEM_LANE_HEIGHT;
      const className = [
        "item",
        item.presentation === "milestone" ? "milestone" : "",
        labelBefore ? "label-before" : "",
        narrowInterval ? "narrow-interval" : "",
        geometry.unscheduled ? "unscheduled" : "",
        geometry.clippedStart ? "clipped-start" : "",
        geometry.clippedEnd ? "clipped-end" : "",
      ]
        .filter(Boolean)
        .join(" ");
      const partName = [
        "item",
        item.presentation,
        geometry.unscheduled ? "unscheduled" : "",
        selected ? "selection" : "",
      ]
        .filter(Boolean)
        .join(" ");
      return {
        item,
        style: styles.itemStyle(
          left,
          laneTop + index * ITEM_LANE_HEIGHT,
          ITEM_LANE_HEIGHT,
          Math.max(2, geometry.width),
          width,
        ),
        className,
        partName,
        selected,
        active,
        title: ganttItemLabel(locale, item),
        elementId: elementIdForItem(item.id),
      };
    });
    const mountedIds = new Set(items.map((item) => item.item.id));
    const keyboardItems = keyboardItemsForGanttRow(row, itemsByRowId, range);
    overflowCount = keyboardItems.reduce(
      (count, item) => count + (mountedIds.has(item.id) ? 0 : 1),
      0,
    );
    singleItemOverflow = overflowCount === 1 && keyboardItems.length === 1;
  }
  const activeItem = items.find((item) => item.item.id === activeItemId);
  return {
    ...row,
    style: styles.rowStyle(resolvedLayout.top, resolvedLayout.height),
    indentStyle: styles.rowIndentStyle(Math.max(0, row.level - 1) * 16),
    items,
    tabIndex: options.tabStopRowId === row.row.id ? "0" : "-1",
    activeDescendant: activeItem?.elementId ?? null,
    overflowCount,
    singleItemOverflow,
  };
}
