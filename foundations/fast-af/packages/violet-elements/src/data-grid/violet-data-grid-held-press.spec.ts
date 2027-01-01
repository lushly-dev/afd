import type {} from "@vitest/browser-playwright";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cdp, commands, page, server, userEvent } from "vitest/browser";

import "./violet-data-grid.define";
import type { VioletDataGrid, VioletDataGridColumn } from "./violet-data-grid";

const isChromium = server.browser === "chromium";
const target = { rowId: "birch", columnId: "notes" };
const cellSelector = 'td[data-row-id="birch"][data-column-id="notes"]';
const unitTarget = { rowId: "birch", columnId: "unit" };
const unitSelector = 'td[data-row-id="birch"][data-column-id="unit"]';

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

async function nextFrames(count = 2): Promise<void> {
  for (let index = 0; index < count; index += 1) await nextFrame();
}

/** Fresh row objects each time, as a consumer that rebuilds its rows from a store passes them. */
function buildRows(revision = 1) {
  return ["Alder", "Birch", "Cedar", "Damson"].map((name) => ({
    id: name.toLowerCase(),
    label: name,
    data: { name: `${name} ${revision}`, notes: `${name} notes`, unit: "kg" },
  }));
}

const nameColumn: VioletDataGridColumn = {
  id: "name",
  label: "Name",
  width: "120px",
  editable: true,
};
const textColumns: VioletDataGridColumn[] = [
  nameColumn,
  { id: "notes", label: "Notes", width: "140px", editable: true },
];
const selectColumns: VioletDataGridColumn[] = [
  nameColumn,
  {
    id: "unit",
    label: "Unit",
    width: "100px",
    editable: true,
    editor: "select",
    editorOptions: [
      { label: "Grams", value: "g" },
      { label: "Kilograms", value: "kg" },
    ],
  },
];

async function renderGrid(columns = textColumns): Promise<VioletDataGrid> {
  const grid = document.createElement("violet-data-grid") as VioletDataGrid;
  grid.setAttribute("aria-label", "Plants");
  grid.focusMode = "cell";
  grid.selectionMode = "multiple";
  grid.virtualize = true;
  grid.columns = columns;
  grid.rows = buildRows();
  document.body.append(grid);
  await nextFrames(3);
  return grid;
}

function targetCell(grid: VioletDataGrid, selector = cellSelector): HTMLTableCellElement {
  const cell = grid.shadowRoot?.querySelector<HTMLTableCellElement>(selector);
  if (!cell) throw new Error(`Expected the editable cell ${selector}.`);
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
  expectCellEditorFocused(grid, target, cellSelector, "input.cell-editor", "Birch notes");
}

function expectSelectFocused(grid: VioletDataGrid): void {
  expectCellEditorFocused(grid, unitTarget, unitSelector, "select.cell-editor", "kg");
}

function expectCellEditorFocused(
  grid: VioletDataGrid,
  location: typeof target,
  cell: string,
  editorSelector: string,
  value: string,
): void {
  expect(grid.activeCell).toEqual(location);
  expect(grid.editingCell).toEqual(location);
  const editor = targetCell(grid, cell).querySelector<HTMLInputElement | HTMLSelectElement>(
    editorSelector,
  );
  expect(editor?.value).toBe(value);
  expect(document.activeElement).toBe(grid);
  expect(grid.shadowRoot?.activeElement).toBe(editor);
}

describe("violet-data-grid press held across a redraw", () => {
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

    for (const redraw of ["interaction", "rows"] as const) {
      // A select opens on one click: the press activates the cell and the click opens the editor.
      // Without that click it never opened, so an instant click worked and a held one did not.
      it.runIf(isChromium)(
        `opens a select editor from one press held while ${redraw === "rows" ? "new rows redraw" : "the press itself redraws"} the inactive cell at ${width}px`,
        async () => {
          await page.viewport(width, 720);
          const grid = await renderGrid(selectColumns);
          const pressed = targetCell(grid, unitSelector);
          const pressedRow = pressed.closest("tr");
          const point = centreOf(pressed);
          expect(cellAt(grid, point)).toBe(pressed);
          expect(grid.activeCell).toBeNull();
          const events = recordEvents(grid);

          await mouse("mouseMoved", point, 0);
          await mouse("mousePressed", point, 1);
          try {
            if (redraw === "rows") grid.rows = buildRows(2);
            await nextFrames(3);
            expect(pressedRow?.textContent).toContain(redraw === "rows" ? "Birch 2" : "Birch 1");
            expect(targetCell(grid, unitSelector)).toBe(pressed);
            expect(pressed.closest("tr")).toBe(pressedRow);
            // The press sets activeCell at once; the attribute shows that its redraw was drawn.
            expect(grid.activeCell).toEqual(unitTarget);
            expect(pressed.getAttribute("data-active")).toBe("true");
            expect(cellAt(grid, point)).toBe(pressed);
            expect(grid.editingCell).toBeNull();
          } finally {
            await mouse("mouseReleased", point, 1);
          }
          await nextFrames();
          expect(events).toEqual(
            ["pointerdown", "pointerup", "click"].map((type) => `${type}:birch/unit`),
          );
          expectSelectFocused(grid);
          expect(grid.selectedRowIds).toEqual([]);
        },
      );
    }

    it(`opens a select editor on an instant single click at ${width}px`, async () => {
      await page.viewport(width, 720);
      const grid = await renderGrid(selectColumns);
      await userEvent.click(targetCell(grid, unitSelector));
      await nextFrames();
      expectSelectFocused(grid);
    });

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

describe("violet-data-grid double-click across a layout shift", () => {
  const hold = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  /** Moves the table down by one row, as a toolbar that wraps above it does. */
  async function moveDownOneRow(grid: VioletDataGrid): Promise<void> {
    const spacer = document.createElement("div");
    spacer.style.height = `${targetCell(grid, "td[data-row-id]").closest("tr")?.getBoundingClientRect().height}px`;
    grid.before(spacer);
    await nextFrames();
  }

  beforeEach(() => {
    document.body.innerHTML = "";
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  const shifts = [
    "while the first press is held",
    "between the presses",
    "while the second press is held",
  ];
  for (const columns of [textColumns, selectColumns]) {
    const editor = columns === textColumns ? "text" : "select";
    for (const holdMs of [0, 50]) {
      for (const shift of shifts) {
        it(`opens no ${editor} editor on another row when the rows move ${shift} (${holdMs} ms hold)`, async () => {
          const grid = await renderGrid(columns);
          const columnId = columns[1].id;
          const cell = (rowId: string) =>
            targetCell(grid, `td[data-row-id="${rowId}"][data-column-id="${columnId}"]`);
          const point = centreOf(cell("birch"));
          for (const count of [1, 2]) {
            await commands.mouseButton("down", point, count);
            await hold(holdMs);
            if (shift === shifts[count === 1 ? 0 : 2]) await moveDownOneRow(grid);
            await commands.mouseButton("up", point, count);
            if (count === 1 && shift === shifts[1]) await moveDownOneRow(grid);
          }
          await nextFrames();
          expect(cellAt(grid, point)).toBe(cell("alder"));
          // A select opens on the first press, so its editor may still be on the pressed row.
          if (editor === "text") expect(grid.editingCell).toBeNull();
          else expect(grid.editingCell?.rowId).not.toBe("alder");
        });
      }
    }
  }

  for (const holdMs of [0, 40, 60]) {
    it(`opens the editor when both presses land on one cell (${holdMs} ms hold)`, async () => {
      const grid = await renderGrid();
      const point = centreOf(targetCell(grid));
      for (const count of [1, 2]) {
        await commands.mouseButton("down", point, count);
        await hold(holdMs);
        await commands.mouseButton("up", point, count);
      }
      await nextFrames();
      expectEditorFocused(grid);
    });
  }

  it("opens no editor when the first press was outside the grid", async () => {
    const grid = await renderGrid();
    const button = document.createElement("button");
    button.textContent = "Filter";
    button.style.cssText = "position: fixed; z-index: 1;";
    const point = centreOf(targetCell(grid));
    // An earlier press on the same cell must not count as the first half of the double-click.
    await commands.mouseButton("down", point, 1);
    await commands.mouseButton("up", point, 1);
    await hold(400);
    button.style.left = `${point.x - 10}px`;
    button.style.top = `${point.y - 10}px`;
    document.body.append(button);
    await nextFrames();
    await commands.mouseButton("down", point, 1);
    await commands.mouseButton("up", point, 1);
    button.remove();
    await nextFrames();
    await commands.mouseButton("down", point, 2);
    await commands.mouseButton("up", point, 2);
    await nextFrames();
    expect(grid.editingCell).toBeNull();
  });

  async function doubleClick(point: { x: number; y: number }, between = async () => {}) {
    await commands.mouseButton("down", point, 1);
    await commands.mouseButton("up", point, 1);
    await between();
    await commands.mouseButton("down", point, 2);
    await commands.mouseButton("up", point, 2);
    await nextFrames();
  }

  // CDP sends no pointer move with the release, which the grid would take for a drag.
  it.runIf(isChromium)(
    "opens no editor when two separate clicks resolve to a cell pressed once",
    async () => {
      const grid = await renderGrid();
      const point = centreOf(targetCell(grid));
      await mouse("mouseMoved", point, 0);
      await mouse("mousePressed", point, 1);
      await moveDownOneRow(grid);
      await mouse("mouseReleased", point, 1);
      await mouse("mousePressed", point, 1);
      await mouse("mouseReleased", point, 1);
      await nextFrames();
      expect(grid.activeCell?.rowId).toBe("alder");
      expect(grid.editingCell).toBeNull();
    },
  );

  it("opens no editor when the grid is added between the presses", async () => {
    const grid = await renderGrid();
    const point = centreOf(targetCell(grid));
    grid.remove();
    await doubleClick(point, async () => {
      document.body.append(grid);
      await nextFrames(3);
    });
    expect(grid.activeCell).toEqual(target);
    expect(grid.editingCell).toBeNull();
  });

  it("opens the editor on a double-click inside a closed shadow root", async () => {
    const grid = await renderGrid();
    const host = document.createElement("div");
    document.body.append(host);
    host.attachShadow({ mode: "closed" }).append(grid);
    await nextFrames(3);
    await doubleClick(centreOf(targetCell(grid)));
    expect(grid.editingCell).toEqual(target);
  });

  it("opens the editor on a scripted double-click after a press elsewhere", async () => {
    const grid = await renderGrid();
    await userEvent.click(targetCell(grid, 'td[data-row-id="alder"]'));
    const { x, y } = centreOf(targetCell(grid));
    targetCell(grid).dispatchEvent(
      new MouseEvent("dblclick", {
        bubbles: true,
        composed: true,
        detail: 2,
        clientX: x,
        clientY: y,
      }),
    );
    await nextFrames();
    expect(grid.editingCell).toEqual(target);
  });
});
