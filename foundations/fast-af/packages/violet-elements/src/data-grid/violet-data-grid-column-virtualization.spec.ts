import { html } from "@lushly-dev/fast-element";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { VioletDataGrid, VioletDataGridColumn, VioletDataGridRow } from "./violet-data-grid";
import { defineVioletDataGrid } from "./violet-data-grid.define";
import {
  computeLogicalBoundsRect,
  parseColumnWidthPx,
  resolveFixedColumnWidthsPx,
} from "./violet-data-grid-column-virtualization";
import { resolveRowModeBodyTargetState } from "./violet-data-grid-roving-focus";
import { evaluateWindowEviction } from "./violet-data-grid-window";

type WideRow = Record<string, string | number | boolean>;

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function nextFrames(count = 2): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await nextFrame();
  }
}

function createWideColumns(
  count = 40,
  options: { width?: string; editable?: boolean; withCustomTemplateOnCol?: number } = {},
): VioletDataGridColumn<WideRow>[] {
  const width = options.width ?? "120px";
  return Array.from({ length: count }, (_, idx) => {
    const id = `col${idx}`;
    const col: VioletDataGridColumn<WideRow> = {
      id,
      label: `Column ${idx}`,
      width,
      sortable: true,
      editable: options.editable ?? true,
      value: (row) => row[id],
    };
    if (options.withCustomTemplateOnCol === idx) {
      col.cellTemplate = html`<button type="button" class="custom-btn" data-col="${(x) => x.columnId}">${(x) => x.text}</button>`;
    }
    return col;
  });
}

function createWideRows(rowCount = 60, colCount = 40): VioletDataGridRow<WideRow>[] {
  return Array.from({ length: rowCount }, (_, r) => {
    const data: WideRow = {};
    for (let c = 0; c < colCount; c += 1) {
      data[`col${c}`] = `R${r}C${c}`;
    }
    return { id: `row-${r}`, label: `Row ${r}`, data };
  });
}

describe("violet-data-grid 2D column virtualization & Round 4 hardening", () => {
  const mounted: HTMLElement[] = [];

  beforeAll(() => {
    defineVioletDataGrid();
  });

  afterEach(() => {
    while (mounted.length > 0) {
      mounted.pop()?.remove();
    }
  });

  async function mountWideGrid(
    options: {
      colCount?: number;
      rowCount?: number;
      width?: string;
      dir?: "ltr" | "rtl";
      focusMode?: "cell" | "row";
      selectionMode?: "none" | "single" | "multiple";
      withCustomTemplateOnCol?: number;
      defaultWidthCssVar?: string;
    } = {},
  ): Promise<VioletDataGrid> {
    const container = document.createElement("div");
    container.style.width = "640px";
    container.style.height = "320px";
    if (options.dir) {
      container.dir = options.dir;
    }
    const grid = document.createElement("violet-data-grid") as VioletDataGrid;
    grid.style.width = "640px";
    grid.style.height = "320px";
    grid.style.setProperty("--violet-data-grid-virtualized-max-block-size", "320px");
    if (options.defaultWidthCssVar) {
      grid.style.setProperty("--violet-data-grid-default-column-width", options.defaultWidthCssVar);
    }
    grid.virtualize = true;
    grid.focusMode = options.focusMode ?? "cell";
    grid.selectionMode = options.selectionMode ?? "none";
    const colCount = options.colCount ?? 40;
    grid.columns = createWideColumns(colCount, {
      width: options.width,
      withCustomTemplateOnCol: options.withCustomTemplateOnCol,
    }) as VioletDataGridColumn[];
    grid.rows = createWideRows(options.rowCount ?? 60, colCount);
    container.appendChild(grid);
    document.body.appendChild(container);
    mounted.push(container);
    await nextFrames(4);
    return grid;
  }

  it("parses only deterministic px/rem widths and rejects em, %, calc, and unresolved custom defaults", () => {
    expect(parseColumnWidthPx("120px", 16, 192)).toBe(120);
    expect(parseColumnWidthPx("10rem", 16, 192)).toBe(160);
    expect(parseColumnWidthPx("10em", 16, 192)).toBeNull();
    expect(parseColumnWidthPx("20%", 16, 192)).toBeNull();
    expect(parseColumnWidthPx("calc(100px + 2rem)", 16, 192)).toBeNull();
    expect(
      parseColumnWidthPx("var(--violet-data-grid-default-column-width, 10rem)", 16, 192, undefined),
    ).toBe(160);
    // When host sets --violet-data-grid-default-column-width to an unparseable calc(...), customDefault is null:
    expect(
      parseColumnWidthPx("var(--violet-data-grid-default-column-width, 12rem)", 16, null, null),
    ).toBeNull();
    expect(resolveFixedColumnWidthsPx([], 16, 192)).toBeNull();
  });

  it("falls back cleanly to rendering all columns when host custom default width is unparseable (calc)", async () => {
    const grid = await mountWideGrid({
      colCount: 20,
      width: "var(--violet-data-grid-default-column-width, 12rem)",
      defaultWidthCssVar: "calc(8rem + 20px)",
    });
    expect(grid.renderedColumns.length).toBe(20);
  });

  it("virtualizes wide fixed-width columns and preserves overlapping td & custom widget DOM identity on horizontal scroll", async () => {
    const grid = await mountWideGrid({ colCount: 40, withCustomTemplateOnCol: 4 });
    const scroller = grid.shadowRoot!.querySelector<HTMLDivElement>(".table-scroll")!;

    expect(grid.renderedColumns.length).toBeLessThan(40);
    // Public full logical row contract is preserved even when renderedRows[0].cells is windowed
    expect(grid.renderedRows[0].cells.length).toBe(grid.renderedColumns.length);
    expect(grid.renderedRows[0].row.cells.length).toBe(40);

    const col4CellBefore = grid.shadowRoot!.querySelector<HTMLTableCellElement>(
      'td[data-row-id="row-0"][data-column-id="col4"]',
    );
    const col4BtnBefore = col4CellBefore?.querySelector<HTMLButtonElement>("button.custom-btn");
    expect(col4CellBefore).not.toBeNull();
    expect(col4BtnBefore).not.toBeNull();

    // Scroll right by 2 columns (240px) so col4 stays inside the overlapping window
    scroller.scrollLeft = 240;
    scroller.dispatchEvent(new Event("scroll"));
    await nextFrames(3);

    const col4CellAfter = grid.shadowRoot!.querySelector<HTMLTableCellElement>(
      'td[data-row-id="row-0"][data-column-id="col4"]',
    );
    const col4BtnAfter = col4CellAfter?.querySelector<HTMLButtonElement>("button.custom-btn");
    expect(col4CellAfter).toBe(col4CellBefore);
    expect(col4BtnAfter).toBe(col4BtnBefore);

    // Header and first body row column ids stay aligned 1:1
    const thIds = Array.from(grid.shadowRoot!.querySelectorAll("thead th[data-column-id]")).map(
      (el) => el.getAttribute("data-column-id"),
    );
    const tdIds = Array.from(
      grid
        .shadowRoot!.querySelectorAll("tbody tr[data-row-index]")[0]!
        .querySelectorAll("td[data-column-id]"),
    ).map((el) => el.getAttribute("data-column-id"));
    expect(tdIds).toEqual(thIds);
  });

  it("preserves custom cellTemplate DOM nodes when toggling fill handle on active cell", async () => {
    const grid = await mountWideGrid({ colCount: 16, withCustomTemplateOnCol: 2 });
    const btnBefore = grid.shadowRoot!.querySelector<HTMLButtonElement>(
      'td[data-row-id="row-0"][data-column-id="col2"] button.custom-btn',
    );
    expect(btnBefore).not.toBeNull();

    grid.activeCell = { rowId: "row-0", columnId: "col2" };
    await nextFrames(2);

    const cell = grid.shadowRoot!.querySelector<HTMLTableCellElement>(
      'td[data-row-id="row-0"][data-column-id="col2"]',
    )!;
    expect(cell.querySelector(".fill-handle")).not.toBeNull();
    expect(cell.querySelector("button.custom-btn")).toBe(btnBefore);
  });

  it("supports RTL horizontal virtualization with negative scrollLeft", async () => {
    const grid = await mountWideGrid({ colCount: 40, dir: "rtl" });
    const scroller = grid.shadowRoot!.querySelector<HTMLDivElement>(".table-scroll")!;
    expect(grid.renderedColumns[0]?.id).toBe("col0");

    // In RTL, advancing horizontally sets negative scrollLeft
    scroller.scrollLeft = -2400;
    scroller.dispatchEvent(new Event("scroll"));
    await nextFrames(3);

    const mountedIds = grid.renderedColumns.map((col) => col.id);
    expect(mountedIds).not.toContain("col0");
    expect(mountedIds.some((id) => Number(id.slice(3)) >= 18)).toBe(true);
  });

  it("navigates headers with End and Home across unmounted columns and keeps a mounted row-mode header tab stop", async () => {
    const grid = await mountWideGrid({ colCount: 40, focusMode: "row" });
    const scroller = grid.shadowRoot!.querySelector<HTMLDivElement>(".table-scroll")!;
    const firstHeader = grid.shadowRoot!.querySelector<HTMLElement>(
      'th[data-column-id="col0"] .header-button',
    )!;
    firstHeader.focus();
    firstHeader.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    await nextFrames(4);

    const lastHeader = grid.shadowRoot!.querySelector<HTMLElement>(
      'th[data-column-id="col39"] .header-button',
    );
    expect(lastHeader).not.toBeNull();
    expect(grid.shadowRoot!.activeElement).toBe(lastHeader);

    // Scrolling right past col0 in row mode still leaves a mounted tabindex="0" header
    scroller.scrollLeft = 2000;
    scroller.dispatchEvent(new Event("scroll"));
    await nextFrames(3);
    const tabbableHeaders = grid.shadowRoot!.querySelectorAll('thead [tabindex="0"]');
    expect(tabbableHeaders.length).toBeGreaterThan(0);
  });

  it("does not show two active rings when focusing the selection column", async () => {
    const grid = await mountWideGrid({
      colCount: 16,
      selectionMode: "multiple",
      focusMode: "cell",
    });
    grid.activeCell = { rowId: "row-0", columnId: "col0" };
    await nextFrames(2);
    grid.focusedSelectionRowId = "row-0";
    await nextFrames(2);

    const activeElements = grid.shadowRoot!.querySelectorAll('tbody td[data-active="true"]');
    expect(activeElements.length).toBe(1);
    expect(activeElements[0]!.classList.contains("selection-cell")).toBe(true);
  });

  it("commits an open editor when scrolled horizontally out of the column window", async () => {
    const grid = await mountWideGrid({ colCount: 40, focusMode: "cell" });
    const changes: Array<{ rowId: string; columnId: string; value: unknown }> = [];
    grid.addEventListener("cell-change", (e) => changes.push((e as CustomEvent).detail));

    grid.activeCell = { rowId: "row-0", columnId: "col0" };
    await nextFrames(2);
    const cell0 = grid.shadowRoot!.querySelector<HTMLTableCellElement>(
      'td[data-row-id="row-0"][data-column-id="col0"]',
    )!;
    cell0.focus();
    cell0.dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true, composed: true }));
    await nextFrames(2);

    const editor = grid.shadowRoot!.querySelector<HTMLInputElement>("input.cell-editor")!;
    expect(editor).not.toBeNull();
    editor.value = "Updated";
    editor.dispatchEvent(new Event("input", { bubbles: true, composed: true }));

    const scroller = grid.shadowRoot!.querySelector<HTMLDivElement>(".table-scroll")!;
    scroller.scrollLeft = 2400;
    scroller.dispatchEvent(new Event("scroll"));
    await nextFrames(3);

    expect(grid.editingCell).toBeNull();
    expect(changes).toEqual([{ rowId: "row-0", columnId: "col0", value: "Updated" }]);
  });

  it("writes live column resize widths only to col and th, never leaving inline widths on body tds", async () => {
    const grid = await mountWideGrid({ colCount: 20, focusMode: "cell" });
    const resizer = grid.shadowRoot!.querySelector<HTMLButtonElement>(
      '[data-column-resizer="col1"]',
    )!;
    resizer.focus();
    resizer.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await nextFrames(2);

    const td = grid.shadowRoot!.querySelector<HTMLTableCellElement>(
      'td[data-row-id="row-0"][data-column-id="col1"]',
    )!;
    expect(td.style.width).toBe("");
    const col = grid.shadowRoot!.querySelector<HTMLElement>('col[data-column-id="col1"]')!;
    expect(col.style.width).not.toBe("");
  });

  it("preserves enumerable own cells property on presentedRows entries when spread or serialized", async () => {
    const grid = await mountWideGrid({ colCount: 16 });
    const row = grid.presentedRows[0]!;
    expect(Object.keys(row)).toContain("cells");
    const cloned = { ...row };
    expect(cloned.cells.length).toBe(16);
    expect(cloned.cells[0]?.text).toBe("R0C0");
  });

  it("falls back to selection column (null) when a focused row-mode checkbox column scrolls out of view", () => {
    const target = resolveRowModeBodyTargetState({
      focusMode: "row",
      presentedRows: [{ id: "r0", label: "Row 0", data: {}, cells: [] }],
      columns: [null, "checkA", "checkB"],
      rowIndexById: new Map([["r0", 0]]),
      rowModeFocusRowId: "r0",
      rowModeFocusColumnId: "checkA",
      rowModeMountedRowId: "r0",
      virtualize: true,
      mountedColumnIds: new Set(["otherCol"]),
    });
    expect(target).toEqual({ rowId: "r0", columnId: null });
  });

  it("detects horizontal eviction of focused header controls inside th[data-column-id]", () => {
    const th = document.createElement("th");
    th.dataset.columnId = "col0";
    const button = document.createElement("button");
    th.appendChild(button);
    const result = evaluateWindowEviction({
      nextRows: [{ item: { index: 0, start: 0, end: 32, size: 32, key: "r0", lane: 0 } }],
      colStart: 20,
      colEnd: 30,
      hasColumnVirtualization: true,
      editingRowIndex: undefined,
      editingColIndex: undefined,
      focusedCell: null,
      shadowActiveElement: button,
      columnIndexById: new Map([["col0", 0]]),
    });
    expect(result.focusedEvicted).toBe(true);
  });

  it("derives full multi-column width from mounted headers when only one fill corner is mounted without column metrics", () => {
    const scroller = document.createElement("div");
    const rect = computeLogicalBoundsRect({
      bounds: { rowStart: 0, rowEnd: 5, columnStart: 0, columnEnd: 1 },
      startCellRect: new DOMRect(100, 40, 100, 32),
      endCellRect: null,
      startHeaderRect: new DOMRect(100, 0, 100, 40),
      endHeaderRect: new DOMRect(200, 0, 100, 40),
      scrollContainer: scroller,
      columnMetrics: null,
      selectionColumnWidthPx: 0,
      headerHeightPx: 40,
      estimatedRowHeight: 32,
      rowStartOffset: (idx) => idx * 32,
      rowEndOffset: (idx) => (idx + 1) * 32,
      rtl: false,
    });
    expect(rect).not.toBeNull();
    expect(rect!.left).toBe(100);
    expect(rect!.width).toBe(200);
  });

  it("updates virtual spacer colspan when column count changes with fewer than 12 columns and renders cleanly when columns shrink while scrolled right", async () => {
    const grid = await mountWideGrid({ colCount: 4, rowCount: 40 });
    const scroller = grid.shadowRoot!.querySelector<HTMLDivElement>(".table-scroll")!;
    scroller.scrollTop = 320;
    scroller.dispatchEvent(new Event("scroll"));
    await nextFrames(3);

    const spacerTd = grid.shadowRoot!.querySelector<HTMLTableCellElement>(
      "tbody tr.virtual-spacer-row td",
    )!;
    expect(spacerTd.getAttribute("colspan")).toBe("4");

    grid.columns = createWideColumns(6) as VioletDataGridColumn[];
    await nextFrames(3);
    expect(spacerTd.getAttribute("colspan")).toBe("6");

    // Shrink wide columns while scrolled far right: never renders an empty column slice
    grid.columns = createWideColumns(40) as VioletDataGridColumn[];
    grid.rows = createWideRows(40, 40);
    await nextFrames(3);
    scroller.scrollLeft = 3600;
    scroller.dispatchEvent(new Event("scroll"));
    await nextFrames(3);
    grid.columns = createWideColumns(6) as VioletDataGridColumn[];
    await nextFrames(3);
    expect(grid.renderedColumns.length).toBe(6);
  });

  it("restores default column width style when cancelling live resize on a column without explicit width", async () => {
    const grid = await mountWideGrid({ colCount: 14, focusMode: "cell" });
    grid.columns = Array.from({ length: 14 }, (_, idx) => ({
      id: `col${idx}`,
      label: `Column ${idx}`,
      value: (row: WideRow) => row[`col${idx}`],
    })) as VioletDataGridColumn[];
    await nextFrames(3);

    const resizer = grid.shadowRoot!.querySelector<HTMLButtonElement>(
      '[data-column-resizer="col1"]',
    )!;
    resizer.dispatchEvent(
      new PointerEvent("pointerdown", { button: 0, pointerId: 7, clientX: 200, bubbles: true }),
    );
    resizer.dispatchEvent(
      new PointerEvent("pointermove", { pointerId: 7, clientX: 280, bubbles: true }),
    );
    resizer.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 7, bubbles: true }));
    await nextFrames(2);

    const col = grid.shadowRoot!.querySelector<HTMLElement>('col[data-column-id="col1"]')!;
    expect(col.style.width).toContain("--violet-data-grid-default-column-width");
  });

  it("suppresses border-inline-end on virtual column spacers and the last visible column", async () => {
    const grid = await mountWideGrid({ colCount: 4, rowCount: 10 });
    expect(grid.shadowRoot!.querySelectorAll(".virtual-col-spacer").length).toBe(0);
    const lastRealHeader = grid.shadowRoot!.querySelector<HTMLElement>(
      'thead th[data-column-id="col3"]',
    )!;
    expect(getComputedStyle(lastRealHeader).borderRightWidth).toBe("0px");

    // In a horizontally virtualized grid scrolled to the middle, mounted spacers have no border
    const wide = await mountWideGrid({ colCount: 40, rowCount: 20 });
    const scroller = wide.shadowRoot!.querySelector<HTMLDivElement>(".table-scroll")!;
    scroller.scrollLeft = 1800;
    scroller.dispatchEvent(new Event("scroll"));
    await nextFrames(3);
    const spacers = wide.shadowRoot!.querySelectorAll<HTMLElement>("thead th.virtual-col-spacer");
    expect(spacers.length).toBe(2);
    for (const spacer of spacers) {
      expect(getComputedStyle(spacer).borderRightWidth).toBe("0px");
    }
  });

  it("clamps long unwrapped cell text to declared column width without inflating scrollWidth", async () => {
    const grid = await mountWideGrid({ colCount: 40, rowCount: 20 });
    const longNote = "Synthetic field note with long unwrapped observation text. ".repeat(30);
    grid.rows = Array.from({ length: 20 }, (_, r) => ({
      id: `row-${r}`,
      data: Object.fromEntries(
        Array.from({ length: 40 }, (_, c) => [`col${c}`, c === 2 ? longNote : `R${r}C${c}`]),
      ),
    }));
    await nextFrames(3);

    const scroller = grid.shadowRoot!.querySelector<HTMLDivElement>(".table-scroll")!;
    const col2Cell = grid.shadowRoot!.querySelector<HTMLTableCellElement>(
      'tbody td[data-column-id="col2"]',
    )!;
    // 40 columns × 120px = 4800px; long unwrapped text must not inflate scrollWidth or col2 width.
    expect(Math.abs(col2Cell.getBoundingClientRect().width - 120)).toBeLessThanOrEqual(1);
    expect(Math.abs(scroller.scrollWidth - 40 * 120)).toBeLessThanOrEqual(4);
  });

  it("tracks dynamic dir=rtl toggles when scrolling horizontally", async () => {
    const grid = await mountWideGrid({ colCount: 40, rowCount: 20 });
    const scroller = grid.shadowRoot!.querySelector<HTMLDivElement>(".table-scroll")!;
    grid.dir = "rtl";
    scroller.scrollLeft = 0;
    await nextFrames(3);

    const maxScroll = scroller.scrollWidth - scroller.clientWidth;
    scroller.scrollLeft = -Math.round(maxScroll * 0.5);
    scroller.dispatchEvent(new Event("scroll"));
    await nextFrames(3);

    const scrollRect = scroller.getBoundingClientRect();
    const viewportLeft = scrollRect.left + scroller.clientLeft;
    const viewportRight = viewportLeft + scroller.clientWidth;
    const headerRects = [
      ...grid.shadowRoot!.querySelectorAll<HTMLElement>("thead th[data-column-id]"),
    ].map((el) => el.getBoundingClientRect());
    expect(headerRects.length).toBeGreaterThan(0);
    expect(Math.min(...headerRects.map((r) => r.left))).toBeLessThanOrEqual(viewportLeft + 1);
    expect(Math.max(...headerRects.map((r) => r.right))).toBeGreaterThanOrEqual(viewportRight - 1);
    expect(grid.renderedColumns[0]!.id).not.toBe("col0");
  });
});
