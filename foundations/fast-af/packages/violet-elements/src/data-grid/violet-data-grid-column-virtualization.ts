import type { VirtualItem } from "@tanstack/virtual-core";

import type { VioletDataGridBounds, VioletPresentedColumn } from "./violet-data-grid-types";

export const DEFAULT_COLUMN_OVERSCAN = 3;
export const MIN_COLUMNS_FOR_HORIZONTAL_VIRTUALIZATION = 12;

export interface FixedColumnWidthMetrics {
  widths: number[];
  prefixSums: number[];
  totalWidth: number;
}

export interface HostColumnSizing {
  rootFontSizePx: number;
  /** Parsed host `--violet-data-grid-default-column-width`, `undefined` if unset, or `null` if set to an unparseable value. */
  customDefaultColumnWidthPx: number | null | undefined;
  defaultColumnWidthPx: number | null;
  selectionColumnWidthPx: number;
}

export interface RenderedColumnWindow {
  startIndex: number;
  endIndex: number;
  renderedColumns: VioletPresentedColumn[];
  horizontalPaddingStart: number;
  horizontalPaddingEnd: number;
  isColumnVirtualized: boolean;
}

const DEFAULT_WIDTH_VAR_FALLBACK_RE =
  /^var\(\s*--violet-data-grid-default-column-width(?:\s*,\s*([^)]+))?\)$/u;
const PX_RE = /^(\d+(?:\.\d+)?)px$/u;
const REM_RE = /^(\d+(?:\.\d+)?)rem$/u;

/**
 * Parse a raw fixed CSS length (`px` or `rem`) into an exact pixel number.
 * Returns `null` for `em`, `%`, `fr`, `calc()`, `minmax()`, or intrinsic values
 * whose resolved track width depends on element font size or layout context.
 */
export function parseCssFixedLengthPx(raw: string, rootFontSizePx: number): number | null {
  const trimmed = raw.trim();
  const pxMatch = PX_RE.exec(trimmed);
  if (pxMatch) {
    const px = Number.parseFloat(pxMatch[1]);
    return Number.isFinite(px) && px > 0 ? px : null;
  }
  const remMatch = REM_RE.exec(trimmed);
  if (remMatch) {
    const units = Number.parseFloat(remMatch[1]);
    const px = units * rootFontSizePx;
    return Number.isFinite(px) && px > 0 ? px : null;
  }
  return null;
}

/**
 * Parse a column CSS width string into an exact pixel number when it uses
 * deterministic fixed units (`px`, `rem`, or `var(--violet-data-grid-default-column-width, ...)`).
 * Returns `null` for `em`, percentage, `fr`, `calc()`, `minmax()`, or an unresolved
 * custom default width so column virtualization cleanly falls back to rendering all columns.
 */
export function parseColumnWidthPx(
  rawWidth: string | undefined,
  rootFontSizePx: number,
  defaultColumnWidthPx: number | null,
  customDefaultColumnWidthPx?: number | null | undefined,
): number | null {
  if (!rawWidth) {
    return defaultColumnWidthPx;
  }
  const trimmed = rawWidth.trim();
  const varMatch = DEFAULT_WIDTH_VAR_FALLBACK_RE.exec(trimmed);
  if (varMatch) {
    if (customDefaultColumnWidthPx !== undefined) {
      return customDefaultColumnWidthPx;
    }
    if (varMatch[1]) {
      return parseCssFixedLengthPx(varMatch[1], rootFontSizePx);
    }
    return defaultColumnWidthPx;
  }
  return parseCssFixedLengthPx(trimmed, rootFontSizePx);
}

export function resolveFixedColumnWidthsPx(
  columns: readonly VioletPresentedColumn[],
  rootFontSizePx: number,
  defaultColumnWidthPx: number | null,
  customDefaultColumnWidthPx?: number | null | undefined,
): FixedColumnWidthMetrics | null {
  if (columns.length < MIN_COLUMNS_FOR_HORIZONTAL_VIRTUALIZATION) {
    return null;
  }
  const widths = new Array<number>(columns.length);
  const prefixSums = new Array<number>(columns.length + 1);
  prefixSums[0] = 0;
  for (let i = 0; i < columns.length; i += 1) {
    const px = parseColumnWidthPx(
      columns[i].width,
      rootFontSizePx,
      defaultColumnWidthPx,
      customDefaultColumnWidthPx,
    );
    if (px === null) {
      return null;
    }
    widths[i] = px;
    prefixSums[i + 1] = prefixSums[i] + px;
  }
  return {
    widths,
    prefixSums,
    totalWidth: prefixSums[columns.length],
  };
}

/**
 * Updates a single column's pixel width and recomputes subsequent prefix sums
 * in place so live column resize stays synchronized with horizontal virtualization.
 */
export function updateColumnMetricWidth(
  metrics: FixedColumnWidthMetrics,
  columnIndex: number,
  widthPx: number,
): boolean {
  if (
    columnIndex < 0 ||
    columnIndex >= metrics.widths.length ||
    !Number.isFinite(widthPx) ||
    widthPx <= 0
  ) {
    return false;
  }
  if (metrics.widths[columnIndex] === widthPx) {
    return false;
  }
  metrics.widths[columnIndex] = widthPx;
  for (let i = columnIndex; i < metrics.widths.length; i += 1) {
    metrics.prefixSums[i + 1] = metrics.prefixSums[i] + metrics.widths[i];
  }
  metrics.totalWidth = metrics.prefixSums[metrics.widths.length];
  return true;
}

export function resolveHostColumnSizing(host: Element): HostColumnSizing {
  let rootFontSizePx = 16;
  let defaultColumnWidthPx: number | null = 12 * rootFontSizePx;
  let selectionColumnWidthPx = 3.25 * rootFontSizePx;
  let customDefaultColumnWidthPx: number | null | undefined;
  if (typeof getComputedStyle === "function") {
    const rootStyle = host.ownerDocument?.documentElement
      ? getComputedStyle(host.ownerDocument.documentElement)
      : null;
    const parsedRoot = rootStyle ? Number.parseFloat(rootStyle.fontSize) : Number.NaN;
    if (Number.isFinite(parsedRoot) && parsedRoot > 0) {
      rootFontSizePx = parsedRoot;
      defaultColumnWidthPx = 12 * rootFontSizePx;
      selectionColumnWidthPx = 3.25 * rootFontSizePx;
    }
    const hostStyle = getComputedStyle(host);
    const customDefault = hostStyle
      .getPropertyValue("--violet-data-grid-default-column-width")
      .trim();
    if (customDefault) {
      const parsed = parseCssFixedLengthPx(customDefault, rootFontSizePx);
      customDefaultColumnWidthPx = parsed;
      defaultColumnWidthPx = parsed;
    }
  }
  return {
    rootFontSizePx,
    customDefaultColumnWidthPx,
    defaultColumnWidthPx,
    selectionColumnWidthPx,
  };
}

export function computeRenderedColumnWindow(options: {
  virtualize: boolean;
  columns: VioletPresentedColumn[];
  metrics: FixedColumnWidthMetrics | null;
  virtualItems: readonly VirtualItem[];
}): RenderedColumnWindow {
  const { virtualize, columns, metrics, virtualItems } = options;
  if (
    !virtualize ||
    !metrics ||
    metrics.widths.length !== columns.length ||
    virtualItems.length === 0 ||
    virtualItems.length >= columns.length
  ) {
    return {
      startIndex: 0,
      endIndex: columns.length,
      renderedColumns: columns,
      horizontalPaddingStart: 0,
      horizontalPaddingEnd: 0,
      isColumnVirtualized: false,
    };
  }
  const rawStart = virtualItems[0].index;
  const rawEnd = virtualItems[virtualItems.length - 1].index + 1;
  if (rawStart >= columns.length || rawEnd <= 0) {
    return {
      startIndex: 0,
      endIndex: columns.length,
      renderedColumns: columns,
      horizontalPaddingStart: 0,
      horizontalPaddingEnd: 0,
      isColumnVirtualized: false,
    };
  }
  const startIndex = Math.max(0, rawStart);
  const endIndex = Math.min(columns.length, rawEnd);
  const horizontalPaddingStart = metrics.prefixSums[startIndex] ?? 0;
  const horizontalPaddingEnd = Math.max(
    0,
    metrics.totalWidth - (metrics.prefixSums[endIndex] ?? metrics.totalWidth),
  );
  return {
    startIndex,
    endIndex,
    renderedColumns: columns.slice(startIndex, endIndex),
    horizontalPaddingStart,
    horizontalPaddingEnd,
    isColumnVirtualized: startIndex > 0 || endIndex < columns.length,
  };
}

/**
 * Synthesizes a viewport-relative DOMRect for a logical cell bounds when one or
 * both corner cells have been unmounted by vertical or horizontal virtualization.
 */
export function computeLogicalBoundsRect(options: {
  bounds: VioletDataGridBounds;
  startCellRect: DOMRect | null;
  endCellRect: DOMRect | null;
  startHeaderRect?: DOMRect | null;
  endHeaderRect?: DOMRect | null;
  scrollContainer: HTMLDivElement | null;
  columnMetrics: FixedColumnWidthMetrics | null;
  selectionColumnWidthPx: number;
  headerHeightPx: number;
  estimatedRowHeight: number;
  rowStartOffset: (rowIndex: number) => number;
  rowEndOffset: (rowIndex: number) => number;
  rtl: boolean;
}): DOMRect | null {
  const {
    bounds,
    startCellRect,
    endCellRect,
    startHeaderRect = null,
    endHeaderRect = null,
    scrollContainer,
    columnMetrics,
    selectionColumnWidthPx,
    headerHeightPx,
    rowStartOffset,
    rowEndOffset,
    rtl,
  } = options;

  if (startCellRect && endCellRect) {
    const left = Math.min(startCellRect.left, endCellRect.left);
    const right = Math.max(startCellRect.right, endCellRect.right);
    const top = Math.min(startCellRect.top, endCellRect.top);
    const bottom = Math.max(startCellRect.bottom, endCellRect.bottom);
    return new DOMRect(left, top, Math.max(0, right - left), Math.max(0, bottom - top));
  }

  if (!scrollContainer) {
    return startCellRect ?? endCellRect;
  }

  const scrollerRect = scrollContainer.getBoundingClientRect();
  let left: number | null = null;
  let right: number | null = null;
  if (columnMetrics && bounds.columnEnd < columnMetrics.widths.length) {
    const logicalStart = selectionColumnWidthPx + columnMetrics.prefixSums[bounds.columnStart];
    const logicalEnd = selectionColumnWidthPx + columnMetrics.prefixSums[bounds.columnEnd + 1];
    if (rtl) {
      const scrollMagnitude = Math.abs(scrollContainer.scrollLeft);
      right = scrollerRect.right + scrollMagnitude - logicalStart;
      left = scrollerRect.right + scrollMagnitude - logicalEnd;
    } else {
      left = scrollerRect.left - scrollContainer.scrollLeft + logicalStart;
      right = scrollerRect.left - scrollContainer.scrollLeft + logicalEnd;
    }
  } else if (startHeaderRect && endHeaderRect) {
    left = Math.min(startHeaderRect.left, endHeaderRect.left);
    right = Math.max(startHeaderRect.right, endHeaderRect.right);
  } else if (startCellRect || endCellRect || startHeaderRect || endHeaderRect) {
    const first = startCellRect ?? startHeaderRect ?? endCellRect ?? endHeaderRect;
    const second = endCellRect ?? endHeaderRect ?? startCellRect ?? startHeaderRect;
    left = first && second ? Math.min(first.left, second.left) : (first?.left ?? null);
    right = first && second ? Math.max(first.right, second.right) : (second?.right ?? null);
  }

  if (left === null || right === null) {
    return null;
  }

  const top =
    startCellRect?.top ??
    scrollerRect.top + headerHeightPx - scrollContainer.scrollTop + rowStartOffset(bounds.rowStart);
  const bottom =
    endCellRect?.bottom ??
    scrollerRect.top + headerHeightPx - scrollContainer.scrollTop + rowEndOffset(bounds.rowEnd);
  return new DOMRect(
    Math.min(left, right),
    Math.min(top, bottom),
    Math.abs(right - left),
    Math.abs(bottom - top),
  );
}

export function spacerWidthStyle(px: number): string {
  return `width:${px}px;inline-size:${px}px;min-inline-size:${px}px;max-inline-size:${px}px;`;
}
