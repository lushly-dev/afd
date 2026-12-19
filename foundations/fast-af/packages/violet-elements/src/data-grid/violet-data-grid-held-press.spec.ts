import type {} from "@vitest/browser-playwright";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cdp, page, server, userEvent } from "vitest/browser";

import "./violet-data-grid.define";
import type { VioletDataGrid } from "./violet-data-grid";

const isChromium = server.browser === "chromium";
const target = { rowId: "birch", columnId: "notes" };
const cellSelector = 'td[data-row-id="birch"][data-column-id="notes"]';

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

async function nextFrames(count = 2): Promise<void> {
  for (let index = 0; index < count; index += 1) await nextFrame();
}

/** Fresh row objects each time, as a consumer that rebuilds its rows from a store passes them. */
function buildRows(revision = 1) {
  return ["Alder", "Birch", "Cedar", "Damson"].map((name) => ({
    id: name.toLowerCase(),
    label: name,
    data: { name: `${name} ${revision}`, notes: `${name} notes` },
  }));
}

async function renderGrid(): Promise<VioletDataGrid> {
  const grid = document.createElement("violet-data-grid") as VioletDataGrid;
  grid.setAttribute("aria-label", "Plants");
  grid.focusMode = "cell";
  grid.selectionMode = "multiple";
  grid.virtualize = true;
  grid.columns = [
    { id: "name", label: "Name", width: "120px", editable: true },
    { id: "notes", label: "Notes", width: "140px", editable: true },
  ];
  grid.rows = buildRows();
  document.body.append(grid);
  await nextFrames(3);
  return grid;
}

function targetCell(grid: VioletDataGrid): HTMLTableCellElement {
  const cell = grid.shadowRoot?.querySelector<HTMLTableCellElement>(cellSelector);
  if (!cell) throw new Error("Expected the editable notes cell.");
  return cell;
}

function centreOf(element: Element): { x: number; y: number } {
  const rect = element.getBoundingClientRect();
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

/** The data cell at a point, as the user sees it. */
function cellAt(grid: VioletDataGrid, point: { x: number; y: number }): Element | null {
  return grid.shadowRoot?.elementFromPoint(point.x, point.y)?.closest("td") ?? null;
}

// CDP sends trusted mouse input with a separate press and release, so a redraw can fall between them.
async function mouse(
  type: "mouseMoved" | "mousePressed" | "mouseReleased",
  point: { x: number; y: number },
  clickCount: number,
): Promise<void> {
  const frame = window.frameElement?.getBoundingClientRect();
  await cdp().send("Input.dispatchMouseEvent", {
    type,
    x: point.x + (frame?.x ?? 0),
    y: point.y + (frame?.y ?? 0),
    button: type === "mouseMoved" ? "none" : "left",
    buttons: type === "mousePressed" ? 1 : 0,
    clickCount,
  });
}

/**
 * Records the trusted pointer and click events the grid receives, with the cell each one hits.
 * A press targets the cell. The grid then captures the pointer, so the events after it target the
 * scroll container, and the cell comes from the point, as the grid resolves it.
 */
function recordEvents(grid: VioletDataGrid): string[] {
  const events: string[] = [];
  for (const type of ["pointerdown", "pointerup", "click", "dblclick"] as const) {
    grid.shadowRoot?.addEventListener(
      type,
      (event) => {
        const mouseEvent = event as MouseEvent;
        expect(event.isTrusted).toBe(true);
        const cell =
          type === "pointerdown"
            ? (event.target as Element).closest("td")
            : cellAt(grid, { x: mouseEvent.clientX, y: mouseEvent.clientY });
        events.push(
          `${type}:${cell?.getAttribute("data-row-id")}/${cell?.getAttribute("data-column-id")}`,
        );
      },
      true,
    );
  }
  return events;
}

function expectEditorFocused(grid: VioletDataGrid): void {
  expect(grid.activeCell).toEqual(target);
  expect(grid.editingCell).toEqual(target);
  const editor = targetCell(grid).querySelector<HTMLInputElement>("input.cell-editor");
  expect(editor?.value).toBe("Birch notes");
  expect(document.activeElement).toBe(grid);
  expect(grid.shadowRoot?.activeElement).toBe(editor);
}

describe("violet-data-grid double-click held across a redraw", () => {
  let size: { width: number; height: number };

  beforeAll(() => {
    size = { width: window.innerWidth, height: window.innerHeight };
  });

  beforeEach(() => {
    document.body.innerHTML = "";
  });

  afterEach(async () => {
    document.body.innerHTML = "";
    await page.viewport(size.width, size.height);
  });

  for (const width of [390, 1280]) {
    for (const redraw of ["interaction", "rows"] as const) {
      // Chromium sends no click when the pressed node leaves the document before the release, even if
      // the same node is put back. FAST's `repeat` used to do that to rows it reused in place.
      it.runIf(isChromium)(
        `opens the editor when ${redraw === "rows" ? "new rows redraw" : "the press itself redraws"} the pressed cell at ${width}px`,
        async () => {
          await page.viewport(width, 720);
          const grid = await renderGrid();
          const point = centreOf(targetCell(grid));
          const events = recordEvents(grid);

          await mouse("mouseMoved", point, 0);
          await mouse("mousePressed", point, 1);
          await mouse("mouseReleased", point, 1);
          await nextFrames();
          expect(grid.editingCell).toBeNull();

          const pressed = targetCell(grid);
          const pressedRow = pressed.closest("tr");
          await mouse("mousePressed", point, 2);
          try {
            if (redraw === "rows") grid.rows = buildRows(2);
            await nextFrames(3);
            expect(pressedRow?.textContent).toContain(redraw === "rows" ? "Birch 2" : "Birch 1");
            expect(targetCell(grid)).toBe(pressed);
            expect(pressed.closest("tr")).toBe(pressedRow);
            expect(cellAt(grid, point)).toBe(pressed);
            expect(grid.activeCell).toEqual(target);
            expect(grid.shadowRoot?.activeElement).toBe(pressed);
          } finally {
            await mouse("mouseReleased", point, 2);
          }
          await nextFrames();
          const press = ["pointerdown", "pointerup", "click"].map((type) => `${type}:birch/notes`);
          expect(events).toEqual([...press, ...press, "dblclick:birch/notes"]);
          expectEditorFocused(grid);
          expect(grid.selectedRowIds).toEqual([]);
        },
      );
    }

    it(`opens the editor on an instant double-click at ${width}px`, async () => {
      await page.viewport(width, 720);
      const grid = await renderGrid();
      await userEvent.dblClick(targetCell(grid));
      await nextFrames();
      expectEditorFocused(grid);
    });

    it(`opens the editor on a click then F2 at ${width}px`, async () => {
      await page.viewport(width, 720);
      const grid = await renderGrid();
      await userEvent.click(targetCell(grid));
      await nextFrames();
      await userEvent.keyboard("{F2}");
      await nextFrames();
      expectEditorFocused(grid);
    });
  }
});
