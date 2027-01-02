import { afterEach, describe, expect, it } from "vitest";
import { userEvent } from "vitest/browser";

import "./violet-data-grid.define";
import {
  resolveCellEditability,
  type VioletDataGrid,
  type VioletDataGridColumn,
  type VioletDataGridFillDetail,
  type VioletDataGridPasteDetail,
  type VioletDataGridRow,
} from "./violet-data-grid";

interface Plant {
  sun: string;
  organic: boolean;
  locked: boolean;
}

const REASON = "This fact has no original to correct.";

const unlocked = (plant: Plant) => !plant.locked || { editable: false, reason: REASON };

const sun: VioletDataGridColumn<Plant> = { id: "sun", label: "Sun", editableFor: unlocked };
const organic: VioletDataGridColumn<Plant> = {
  id: "organic",
  label: "Organic",
  editor: "checkbox",
  editableFor: unlocked,
};

function plant(id: string, locked = false): VioletDataGridRow<Plant> {
  return { id, label: id, data: { sun: `${id} sun`, organic: false, locked } };
}

const plants = [plant("kale"), plant("leek", true), plant("pea"), plant("beet")];

async function settle(): Promise<void> {
  await new Promise(requestAnimationFrame);
  await new Promise(requestAnimationFrame);
}

async function renderGrid(
  options: Partial<Omit<VioletDataGrid, "columns" | "rows">> & {
    columns?: VioletDataGridColumn<Plant>[];
    rows?: VioletDataGridRow<Plant>[];
  } = {},
): Promise<VioletDataGrid> {
  const grid = document.createElement("violet-data-grid") as VioletDataGrid;
  grid.setAttribute("aria-label", "Plants");
  Object.assign(grid, { focusMode: "cell", columns: [sun], rows: plants, ...options });
  document.body.append(grid);
  await settle();
  return grid;
}

function cell(grid: VioletDataGrid, rowId: string, columnId = "sun"): HTMLTableCellElement {
  return grid.shadowRoot!.querySelector<HTMLTableCellElement>(
    `td[data-row-id="${rowId}"][data-column-id="${columnId}"]`,
  )!;
}

function checkbox(grid: VioletDataGrid, rowId: string, columnId = "organic"): HTMLElement {
  return cell(grid, rowId, columnId).querySelector<HTMLElement>("violet-checkbox")!;
}

function status(grid: VioletDataGrid): string {
  return grid.shadowRoot!.querySelector(".edit-status")!.textContent!.trim();
}

function description(element: Element): string {
  return (element.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .map((id) => (element.getRootNode() as ShadowRoot).getElementById(id)?.textContent?.trim())
    .filter(Boolean)
    .join(" ");
}

const fillHandle = (grid: VioletDataGrid) =>
  grid.shadowRoot!.querySelector('[data-fill-handle="true"]');

function record<Detail>(grid: VioletDataGrid, type: string): Detail[] {
  const details: Detail[] = [];
  grid.addEventListener(type, (event) => details.push((event as CustomEvent<Detail>).detail));
  return details;
}

function paste(grid: VioletDataGrid, text: string): void {
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", text);
  const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true, composed: true });
  Object.defineProperty(event, "clipboardData", { value: clipboardData });
  cell(grid, "kale").dispatchEvent(event);
}

const range = (from: string, to: string) => ({
  anchor: { rowId: from, columnId: "sun" },
  focus: { rowId: to, columnId: "sun" },
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("resolveCellEditability", () => {
  const { data } = plant("kale");
  it.each<[Partial<VioletDataGridColumn<Plant>>, boolean, string | null]>([
    [{}, false, null],
    [{ editable: false }, false, null],
    [{ editable: true }, true, null],
    [{ editableFor: () => true }, true, null],
    [{ editableFor: () => false }, false, null],
    [{ editableFor: () => ({ editable: true, reason: "ignored" }) }, true, null],
    [{ editableFor: () => ({ editable: false }) }, false, null],
    [{ editableFor: () => ({ editable: false, reason: "  " }) }, false, null],
    [{ editable: true, editableFor: () => ({ editable: false, reason: REASON }) }, false, REASON],
    [{ editable: false, editableFor: () => true }, false, null],
  ])("case %#", (column, expected, reason) => {
    expect(resolveCellEditability(column, data)).toEqual({ editable: expected, reason });
  });
});

describe("violet-data-grid editable for each row", () => {
  it("opens an editor only in the rows its column allows", async () => {
    const grid = await renderGrid();
    const starts = record(grid, "edit-start");

    await userEvent.dblClick(cell(grid, "leek"));
    await settle();
    expect(grid.editingCell).toBeNull();
    await userEvent.keyboard("{Enter}{F2}");
    await settle();
    expect(starts).toEqual([]);

    await userEvent.dblClick(cell(grid, "pea"));
    await settle();
    expect(starts).toEqual([{ rowId: "pea", columnId: "sun" }]);
  });

  it("pastes around a cell its row locks", async () => {
    const grid = await renderGrid();
    const pastes = record<VioletDataGridPasteDetail>(grid, "cell-paste");
    grid.activeCell = { rowId: "kale", columnId: "sun" };
    paste(grid, "one\ntwo\nthree");
    grid.cellSelection = range("kale", "pea");
    paste(grid, "same");

    expect(pastes.map(({ changes }) => changes.map(({ rowId, value }) => [rowId, value]))).toEqual([
      [
        ["kale", "one"],
        ["pea", "three"],
      ],
      [
        ["kale", "same"],
        ["pea", "same"],
      ],
    ]);
  });

  it("stops a fill at a cell its row locks", async () => {
    const grid = await renderGrid();
    const fills = record<VioletDataGridFillDetail>(grid, "cell-fill");
    grid.activeCell = { rowId: "kale", columnId: "sun" };
    await settle();
    expect(grid.fillSelection("down", 3)).toBeNull();
    await userEvent.dragAndDrop(fillHandle(grid)!, cell(grid, "beet"));
    await settle();
    expect(fills).toEqual([]);

    grid.cellSelection = null;
    grid.activeCell = { rowId: "beet", columnId: "sun" };
    expect(grid.fillSelection("up", 3)?.changes).toEqual([
      { rowId: "pea", columnId: "sun", value: "beet sun" },
    ]);
  });

  it("offers the fill handle only when the range holds a cell that can change", async () => {
    const grid = await renderGrid();
    grid.activeCell = { rowId: "leek", columnId: "sun" };
    await settle();
    expect(fillHandle(grid)).toBeNull();

    grid.cellSelection = range("leek", "pea");
    await settle();
    expect(fillHandle(grid)?.closest("td")).toBe(cell(grid, "pea"));
  });

  it("cancels an open edit when new row data locks its cell", async () => {
    const grid = await renderGrid();
    const cancels = record(grid, "edit-cancel");
    await userEvent.dblClick(cell(grid, "pea"));
    await settle();
    expect(grid.editingCell).not.toBeNull();

    Object.assign(grid, { rows: [plant("kale"), plant("leek", true), plant("pea", true)] });
    await settle();
    expect(grid.editingCell).toBeNull();
    expect(cancels).toEqual([{ rowId: "pea", columnId: "sun" }]);
  });
});

describe("violet-data-grid reason a cell cannot be edited", () => {
  it("describes the locked cell, and shows the reason when someone tries to edit it", async () => {
    const grid = await renderGrid({ columns: [{ ...sun, describe: () => "From a seed packet" }] });
    expect(cell(grid, "leek").title).toBe(REASON);
    expect(cell(grid, "pea").hasAttribute("title")).toBe(false);

    await userEvent.click(cell(grid, "leek"));
    await settle();
    expect(description(cell(grid, "leek"))).toBe(`From a seed packet, ${REASON}`);
    expect(status(grid)).toBe("");

    for (const key of ["{Enter}", "{F2}"]) {
      await userEvent.keyboard(key);
      await settle();
      expect(status(grid), key).toBe(REASON);
      await userEvent.keyboard("{ArrowDown}");
      await settle();
      expect(status(grid), "the reason outlived the cell it was about").toBe("");
      expect(description(cell(grid, "pea"))).toBe("From a seed packet");
      await userEvent.keyboard("{ArrowUp}");
    }

    await userEvent.dblClick(cell(grid, "leek"));
    await settle();
    expect(status(grid)).toBe(REASON);
  });

  it("gives the reason for a locked checkbox and does not toggle it", async () => {
    const grid = await renderGrid({ columns: [organic] });
    const changes = record(grid, "cell-change");
    grid.activeCell = { rowId: "leek", columnId: "organic" };
    grid.focus();
    for (const key of ["{Enter}", " "]) {
      grid.editAnnouncement = "";
      await userEvent.keyboard(key);
      await settle();
      expect(status(grid), key).toBe(REASON);
    }
    expect(changes).toEqual([]);

    await userEvent.keyboard("{ArrowDown} ");
    expect(changes).toEqual([{ rowId: "pea", columnId: "organic", value: true }]);
  });

  it("says nothing for a locked cell without a reason", async () => {
    const grid = await renderGrid({
      columns: [{ ...sun, editableFor: (row) => !row.locked }],
    });
    await userEvent.dblClick(cell(grid, "leek"));
    await settle();
    expect(grid.editingCell).toBeNull();
    expect(status(grid)).toBe("");
    expect(cell(grid, "leek").hasAttribute("title")).toBe(false);
    expect(cell(grid, "leek").hasAttribute("aria-describedby")).toBe(false);
  });
});

describe("violet-data-grid reason after the grid changes", () => {
  it("describes the active cell by its new answer when the rows change under it", async () => {
    const grid = await renderGrid();
    await userEvent.click(cell(grid, "pea"));
    await settle();
    const pea = (...args: Parameters<typeof plant>) => [plant("kale"), plant(...args)];
    expect(description(cell(grid, "pea"))).toBe("");
    grid.rows = pea("pea", true);
    await settle();
    expect(description(cell(grid, "pea"))).toBe(REASON);
    grid.rows = pea("pea");
    await settle();
    expect(description(cell(grid, "pea"))).toBe("");
  });

  const other = "Locked by the harvest log.";
  it.each<[string, Partial<Record<keyof VioletDataGrid, unknown>>, string]>([
    ["the same answer", { rows: [plant("leek", true)] }, REASON],
    ["an open row", { rows: [plant("leek")] }, ""],
    ["no such row", { rows: [plant("kale")] }, ""],
    [
      "another reason",
      { columns: [{ ...sun, editableFor: () => ({ editable: false, reason: other }) }] },
      "",
    ],
    ["another active cell", { activeCell: { rowId: "kale", columnId: "sun" } }, ""],
    ["row focus mode", { focusMode: "row" }, ""],
  ])("takes the shown reason down when it no longer holds: %s", async (_, change, expected) => {
    const grid = await renderGrid();
    await userEvent.dblClick(cell(grid, "leek"));
    await settle();
    expect(status(grid)).toBe(REASON);
    Object.assign(grid, change);
    await settle();
    expect(status(grid)).toBe(expected);
  });
});

describe("violet-data-grid checkbox its row locks", () => {
  const input = (grid: VioletDataGrid, rowId: string) =>
    checkbox(grid, rowId).shadowRoot!.querySelector("input")!;
  const focusedRow = (grid: VioletDataGrid) =>
    grid.shadowRoot!.activeElement?.closest("td")?.dataset.rowId;

  it.each(["row", "cell"] as const)("gives the reason on a click (%s mode)", async (focusMode) => {
    const grid = await renderGrid({ focusMode, columns: [organic] });
    const changes = record(grid, "cell-change");
    await userEvent.click(checkbox(grid, "leek"));
    await settle();
    expect(status(grid)).toBe(REASON);
    expect(input(grid, "leek").checked).toBe(false);
    expect(changes).toEqual([]);

    await userEvent.click(checkbox(grid, "pea"));
    await settle();
    expect(status(grid)).toBe("");
    expect(changes).toEqual([{ rowId: "pea", columnId: "organic", value: true }]);
  });

  it("takes the reason down when the next locked checkbox gives none", async () => {
    const quiet = { ...organic, id: "quiet", editableFor: () => false };
    const grid = await renderGrid({ columns: [organic, quiet] });
    await userEvent.click(checkbox(grid, "leek"));
    await settle();
    expect(status(grid)).toBe(REASON);
    await userEvent.click(checkbox(grid, "leek", "quiet"));
    await settle();
    expect(status(grid)).toBe("");
  });

  it("takes the reason down when another checkbox is toggled from the keyboard", async () => {
    const grid = await renderGrid({ columns: [organic] });
    const changes = record(grid, "cell-change");
    grid.activeCell = { rowId: "kale", columnId: "organic" };
    await settle();
    await userEvent.click(checkbox(grid, "leek"));
    await settle();
    expect(status(grid)).toBe(REASON);
    cell(grid, "kale", "organic").focus();
    await userEvent.keyboard(" ");
    await settle();
    expect(changes).toEqual([{ rowId: "kale", columnId: "organic", value: true }]);
    expect(status(grid)).toBe("");
  });

  it("is reached by the arrow keys in row mode, and gives the reason on Space", async () => {
    const grid = await renderGrid({ focusMode: "row", columns: [organic] });
    checkbox(grid, "kale").focus();
    await userEvent.keyboard("{ArrowDown}");
    await settle();
    expect(focusedRow(grid)).toBe("leek");
    expect(input(grid, "leek").getAttribute("aria-disabled")).toBe("true");
    expect(description(checkbox(grid, "leek"))).toBe(REASON);
    expect(status(grid)).toBe("");

    await userEvent.keyboard(" ");
    await settle();
    expect(status(grid)).toBe(REASON);
    await userEvent.keyboard("{ArrowDown}");
    await settle();
    expect(focusedRow(grid)).toBe("pea");
    expect(input(grid, "pea").hasAttribute("aria-disabled")).toBe(false);
    expect(status(grid)).toBe("");
  });

  it.each(["leek", "pea"])(
    "draws the focus ring of the checkbox in row %s at its mark",
    async (rowId) => {
      const grid = await renderGrid({ focusMode: "row", columns: [organic] });
      input(grid, rowId).focus({ focusVisible: true } as FocusOptions);
      const shadow = checkbox(grid, rowId).shadowRoot!;
      const ring = getComputedStyle(shadow.querySelector(".control-shell")!, "::before");
      const frame = shadow.querySelector(".control-shell")!.getBoundingClientRect();
      const mark = shadow.querySelector(".box")!.getBoundingClientRect();
      expect(ring.boxShadow).not.toBe("none");
      expect(Number.parseFloat(ring.width)).toBeCloseTo(mark.width, 1);
      expect(Number.parseFloat(ring.height)).toBeCloseTo(mark.height, 1);
      expect(Number.parseFloat(ring.top)).toBeCloseTo(mark.top - frame.top, 0);
    },
  );

  it("keeps focus when new rows lock the focused checkbox", async () => {
    const grid = await renderGrid({ focusMode: "row", columns: [organic] });
    checkbox(grid, "pea").focus();
    grid.rows = plants.map(({ id }) => plant(id, id === "pea"));
    await settle();
    expect(focusedRow(grid)).toBe("pea");
    await userEvent.keyboard("{ArrowDown}");
    await settle();
    expect(focusedRow(grid)).toBe("beet");
  });

  it("keeps the Tab stop in the body when every mounted row is locked", async () => {
    const grid = await renderGrid({
      focusMode: "row",
      virtualize: true,
      columns: [organic],
      rows: Array.from({ length: 100 }, (_, index) => plant(`row-${index}`, index < 70)),
    });
    await settle();
    const stop = grid.shadowRoot!.querySelector<HTMLElement>('.cell-checkbox[tabindex="0"]')!;
    expect(stop.closest("td")!.dataset.rowId).toBe("row-0");
    stop.focus();
    expect(focusedRow(grid)).toBe("row-0");
  });

  it("stays disabled in a column that is never editable", async () => {
    const grid = await renderGrid({ columns: [{ ...organic, editable: false }] });
    expect(input(grid, "leek").disabled).toBe(true);
    expect(input(grid, "leek").hasAttribute("aria-disabled")).toBe(false);
  });
});

describe("violet-data-grid no-fill", () => {
  it("removes the fill controls and brings them back, and leaves fillSelection alone", async () => {
    const grid = await renderGrid();
    grid.activeCell = { rowId: "pea", columnId: "sun" };
    await settle();
    const parts = () => [
      fillHandle(grid) !== null,
      grid.shadowRoot!.querySelector(".fill-actions") !== null,
    ];
    expect(parts()).toEqual([true, true]);

    grid.setAttribute("no-fill", "");
    await settle();
    expect(parts()).toEqual([false, false]);
    expect(grid.fillSelection("down")?.changes).toEqual([
      { rowId: "beet", columnId: "sun", value: "pea sun" },
    ]);

    grid.removeAttribute("no-fill");
    await settle();
    expect(parts()).toEqual([true, true]);
  });

  it("ends a fill drag that is under way", async () => {
    const grid = await renderGrid();
    const fills = record(grid, "cell-fill");
    grid.activeCell = { rowId: "pea", columnId: "sun" };
    await settle();
    const pointer = (target: Element, type: string) => {
      const { x, y, width, height } = target.getBoundingClientRect();
      target.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          composed: true,
          cancelable: true,
          pointerId: 1,
          button: 0,
          buttons: type === "pointerup" ? 0 : 1,
          clientX: x + width / 2,
          clientY: y + height / 2,
        }),
      );
    };
    pointer(fillHandle(grid)!, "pointerdown");
    pointer(cell(grid, "beet"), "pointermove");
    await settle();
    expect(grid.fillPreview).not.toBeNull();

    grid.noFill = true;
    await settle();
    expect(grid.fillPreview).toBeNull();
    pointer(cell(grid, "beet"), "pointerup");
    await settle();
    expect(fills).toEqual([]);
  });
});
