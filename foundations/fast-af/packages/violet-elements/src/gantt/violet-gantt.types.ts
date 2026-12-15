/** A calendar-day string in strict `YYYY-MM-DD` form. */
export type VioletGanttDate = string;

/** An explicit half-open range of calendar days. */
export interface VioletGanttRange {
  start: VioletGanttDate;
  endExclusive: VioletGanttDate;
}

/** Calendar-day geometry. Instants must be projected by the consumer before rendering. */
export type VioletGanttTime =
  | { kind: "day-range"; start: VioletGanttDate; endExclusive: VioletGanttDate }
  | { kind: "day-point"; at: VioletGanttDate };

export type VioletGanttPresentation = "work" | "window" | "milestone";
export type VioletGanttProvenance = "planned" | "derived" | "actual" | "advisory";
export type VioletGanttScale = "day" | "week" | "month";
export type VioletGanttDensity = "compact" | "natural" | "comfortable";

/** Supported calendar-day values and maximum rendered viewport span. */
export const VIOLET_GANTT_DATE_LIMITS = Object.freeze({
  min: "0000-01-01",
  max: "9999-12-30",
  endExclusive: "9999-12-31",
  maxViewportDays: 36_600,
} as const);

/** A stable, domain-neutral logical row. `itemIds` controls item order within the row. */
export interface VioletGanttRow {
  id: string;
  parentId?: string;
  label: string;
  itemIds: readonly string[];
  description?: string;
}

/**
 * A read-only item. Work represents a scheduled interval, window an availability or
 * estimated interval, and milestone a calendar-day point. A null time is unscheduled.
 */
export interface VioletGanttItem {
  id: string;
  rowId: string;
  label: string;
  time: VioletGanttTime | null;
  presentation: VioletGanttPresentation;
  provenance: VioletGanttProvenance;
  note?: string;
  readOnlyReason?: string;
}

/** The controlled range and presentation scale. Range ends are always exclusive. */
export interface VioletGanttViewport extends VioletGanttRange {
  scale: VioletGanttScale;
}

/** Consumer-owned surface status. */
export interface VioletGanttStatus {
  kind: "ready" | "loading" | "empty" | "error";
  message?: string;
}

export interface VioletGanttItemSelectionChangeDetail {
  itemId: string | null;
}

export interface VioletGanttItemActivateDetail {
  itemId: string;
}

export interface VioletGanttRowInspectDetail {
  rowId: string;
}

export interface VioletGanttExpandedChangeDetail {
  expandedRowIds: readonly string[];
}

export interface VioletGanttViewportChangeDetail {
  viewport: VioletGanttViewport;
  reason: "pan" | "today" | "fit" | "programmatic" | "resize";
}

export interface PendingViewportFillRequest {
  source: VioletGanttViewport;
  requestedDays: number;
}

export interface PresentedRow {
  row: VioletGanttRow;
  logicalIndex: number;
  level: number;
  positionInSet: number;
  setSize: number;
  parentId: string | null;
  hasChildren: boolean;
  expanded: boolean;
}

export interface RenderedDay {
  date: VioletGanttDate;
  label: string;
  title: string;
  style: string;
  gridStyle: string;
  gridBoundary: boolean;
}

export interface RenderedItem {
  item: VioletGanttItem;
  style: string;
  className: string;
  partName: string;
  selected: boolean;
  active: boolean;
  title: string;
  elementId: string;
}

export interface RenderedRow extends PresentedRow {
  style: string;
  indentStyle: string;
  items: RenderedItem[];
  tabIndex: string;
  activeDescendant: string | null;
  overflowCount: number;
  singleItemOverflow: boolean;
}

export interface RowLayout {
  top: number;
  height: number;
  laneCapacity: number;
}

export interface GanttViewportDays {
  start: number;
  endExclusive: number;
  count: number;
}

export interface CachedViewportResolution {
  start: unknown;
  endExclusive: unknown;
  scale: unknown;
  days: GanttViewportDays | null;
  error: string;
}

export interface GanttStyleFormatters {
  axisContextStyle(leftPx: number): string;
  dayStyle(leftPx: number, dayWidthPx: number, labelWidthPx: number): string;
  dayGridStyle(leftPx: number): string;
  itemStyle(
    leftPx: number,
    topPx: number,
    heightPx: number,
    geometryWidthPx: number,
    inlineSizePx: number,
  ): string;
  rowStyle(topPx: number, heightPx: number): string;
  rowIndentStyle(indentPx: number): string;
}

export const HEADER_HEIGHT = 52;
export const OVERSCAN_ROWS = 5;
export const OVERSCAN_DAYS = 2;
export const DEFAULT_NAME_COLUMN_WIDTH = 256;
export const ITEM_LANE_HEIGHT = 24;
export const ITEM_LANE_BREATHING_ROOM = 12;
export const MAX_VISIBLE_ITEM_LANES = 6;
export const POINT_LABEL_MAX_WIDTH = 192;
export const MILLISECONDS_PER_DAY = 86_400_000;

export const SCALE_DAY_WIDTH: Record<VioletGanttScale, number> = {
  day: 40,
  week: 16,
  month: 4,
};

export const DENSITY_ROW_HEIGHT: Record<VioletGanttDensity, number> = {
  compact: 36,
  natural: 64,
  comfortable: 76,
};
