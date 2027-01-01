import { afterEach, describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";

import "./violet-data-grid.define";
import type { VioletDataGrid } from "./violet-data-grid";

type Pixel = [number, number, number];

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

/** A grid whose first row is selected, with a host-styled header. */
async function renderGrid(stickyHeader = true): Promise<VioletDataGrid> {
  const grid = document.createElement("violet-data-grid") as VioletDataGrid;
  grid.setAttribute("aria-label", "Plants");
  grid.focusMode = "cell";
  grid.stickyHeader = stickyHeader;
  grid.selectionMode = "multiple";
  grid.selectedRowIds = ["0"];
  grid.columns = [
    { id: "name", label: "Name", width: "140px", editable: true },
    { id: "bed", label: "Bed", width: "120px" },
    { id: "notes", label: "Notes", width: "120px" },
  ];
  grid.rows = ["Alder", "Birch", "Cedar", "Dogwood"].map((name, index) => ({
    id: String(index),
    data: { name, bed: "North", notes: "Shade" },
  }));
  const hostStyle = document.createElement("style");
  hostStyle.textContent = "violet-data-grid::part(header-cell) { z-index: 2; }";
  document.body.append(hostStyle, grid);
  await nextFrame();
  await nextFrame();
  return grid;
}

async function renderScrollableGrid(dir = "ltr") {
  const grid = await renderGrid(false);
  grid.dir = dir;
  const scroll = grid.shadowRoot!.querySelector<HTMLElement>(".table-scroll")!;
  scroll.style.width = "360px";
  scroll.style.height = "155px";
  await nextFrame();
  expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);
  expect(scroll.scrollWidth).toBeGreaterThan(scroll.clientWidth);
  await userEvent.click(cell(grid, 0, "name"));
  return { grid, scroll };
}

function cell(grid: VioletDataGrid, row: number, column: string): HTMLElement {
  return grid.shadowRoot!.querySelector<HTMLElement>(
    `td[data-row-id="${row}"][data-column-id="${column}"]`,
  )!;
}

/** Reads what the browser painted, so a header lying over the ring counts as no ring. */
async function paintedPixels(grid: VioletDataGrid): Promise<(x: number, y: number) => Pixel> {
  const base64 = await page.elementLocator(grid).screenshot({ save: false });
  const image = new Image();
  image.src = `data:image/png;base64,${base64}`;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  const context = canvas.getContext("2d")!;
  context.drawImage(image, 0, 0);
  const box = grid.getBoundingClientRect();
  const scale = image.width / box.width;
  return (x, y) => {
    const data = context.getImageData(
      Math.floor((x - box.left) * scale),
      Math.floor((y - box.top) * scale),
      1,
      1,
    ).data;
    return [data[0]!, data[1]!, data[2]!];
  };
}

function luminance(pixel: Pixel): number {
  const [red, green, blue] = pixel.map((value) => {
    const channel = value / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }) as Pixel;
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrast(first: Pixel, second: Pixel): number {
  const [low, high] = [luminance(first), luminance(second)].sort((a, b) => a - b);
  return (high! + 0.05) / (low! + 0.05);
}

/** The painted color 1px inside each edge of the cell, and the cell's own background. */
async function ringOf(grid: VioletDataGrid, target: HTMLElement) {
  const at = await paintedPixels(grid);
  const box = target.getBoundingClientRect();
  const left = box.left + target.clientLeft;
  const top = box.top + target.clientTop;
  const right = left + target.clientWidth;
  const bottom = top + target.clientHeight;
  // Off-center, clear of the cell's text and of the fill handle in its corner.
  const x = left + target.clientWidth * 0.6;
  const y = top + target.clientHeight * 0.3;
  return {
    background: at(x, top + 5),
    edges: {
      top: at(x, top + 1),
      right: at(right - 1, y),
      bottom: at(x, bottom - 1),
      left: at(left + 1, y),
    },
  };
}

describe("violet-data-grid active cell ring", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it.each(["ltr", "rtl"])("keeps keyboard focus inside the %s scrollport", async (dir) => {
    const { grid, scroll } = await renderScrollableGrid(dir);
    const start = scroll.scrollLeft;
    for (const column of ["bed", "notes"]) {
      await userEvent.keyboard(dir === "rtl" ? "{ArrowLeft}" : "{ArrowRight}");
      await nextFrame();
      const target = cell(grid, 0, column);
      expect(grid.shadowRoot!.activeElement).toBe(target);
      const left = scroll.getBoundingClientRect().left + scroll.clientLeft;
      const box = target.getBoundingClientRect();
      expect(box.left).toBeGreaterThanOrEqual(left);
      expect(box.right).toBeLessThanOrEqual(left + scroll.clientWidth);
      if (column === "bed") {
        expect(scroll.scrollLeft).toBe(start);
      }
    }
  });

  it.each(["ltr", "rtl"])("clears a reserved scrollbar gutter in %s", async (dir) => {
    const { grid, scroll } = await renderScrollableGrid(dir);
    // Cross the edge at an interior column so the scroll range extends past the gutter.
    scroll.style.width = "280px";
    scroll.style.scrollbarGutter = "stable";
    const innerWidth = scroll.offsetWidth - 2; // Two 1px borders.
    if (scroll.clientWidth === innerWidth) {
      // Overlay platforms can ignore stable gutters. Model a 15px classic scrollbar there.
      Object.defineProperty(scroll, "clientWidth", { value: innerWidth - 15 });
      if (dir === "rtl") {
        Object.defineProperty(scroll, "clientLeft", { value: scroll.clientLeft + 15 });
      }
    }
    expect(scroll.clientWidth).toBeLessThan(innerWidth);
    await userEvent.keyboard(dir === "rtl" ? "{ArrowLeft}" : "{ArrowRight}");
    await nextFrame();
    const target = cell(grid, 0, "bed");
    expect(grid.shadowRoot!.activeElement).toBe(target);
    const left = scroll.getBoundingClientRect().left + scroll.clientLeft;
    const box = target.getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(left);
    expect(box.right).toBeLessThanOrEqual(left + scroll.clientWidth);
  });

  it("keeps keyboard focus above the horizontal scrollbar without virtualization", async () => {
    const { grid, scroll } = await renderScrollableGrid();
    for (const row of [1, 2, 3]) {
      await userEvent.keyboard("{ArrowDown}");
      await nextFrame();
      const target = cell(grid, row, "name");
      expect(grid.shadowRoot!.activeElement).toBe(target);
      const top = scroll.getBoundingClientRect().top + scroll.clientTop;
      expect(target.getBoundingClientRect().bottom).toBeLessThanOrEqual(top + scroll.clientHeight);
    }
  });

  it("paints all four edges under a sticky header, in one color for pointer, keyboard and editing", async () => {
    const grid = await renderGrid();
    // A theme's ring that clears 3:1 only when it is opaque; at 82% it does not.
    grid.style.setProperty("--violet-color-focus-ring", "#5f86a0");
    const name = cell(grid, 0, "name");

    // The grid focuses the cell from script, which browsers show as keyboard focus unless the
    // pointer last focused something else.
    const before = document.createElement("div");
    before.tabIndex = 0;
    before.textContent = "Before the grid";
    grid.before(before);
    await userEvent.click(before);
    await userEvent.click(name);
    await nextFrame();
    expect(name.closest("tr")?.dataset.selected).toBe("true");
    expect(name.matches(":focus-visible")).toBe(false);
    const pointer = await ringOf(grid, name);

    await userEvent.keyboard("{ArrowRight}{ArrowLeft}");
    await nextFrame();
    expect(name.matches(":focus-visible")).toBe(true);
    const keyboard = await ringOf(grid, name);

    await userEvent.keyboard("{F2}");
    await nextFrame();
    expect(name.querySelector(".cell-editor")).not.toBeNull();
    const editing = await ringOf(grid, name);

    for (const ring of [pointer, keyboard, editing]) {
      for (const [edge, color] of Object.entries(ring.edges)) {
        expect(contrast(color, ring.background), edge).toBeGreaterThanOrEqual(3);
        expect(color, edge).toEqual(keyboard.edges.top);
      }
    }
  });
});
