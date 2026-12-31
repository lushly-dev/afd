import { afterEach, expect, it } from "vitest";

import "./violet-data-grid.define";
import type {
  VioletDataGrid,
  VioletDataGridColumn,
  VioletDataGridPasteDetail,
  VioletDataGridRow,
} from "./violet-data-grid";

interface Plant {
  days: number;
}

const columns: VioletDataGridColumn<Plant>[] = [
  {
    id: "days",
    label: "Days to maturity",
    editable: true,
    // An editor shows this error and keeps the draft (`resolveEditingValue`).
    parse: (value) => {
      const days = Number.parseInt(String(value), 10);
      if (Number.isNaN(days)) throw new Error("Use a number followed by days.");
      return days;
    },
  },
];
const rows: VioletDataGridRow<Plant>[] = [
  { id: "kale", data: { days: 55 } },
  { id: "leek", data: { days: 120 } },
];

async function renderGrid(column = columns[0]!, plants = rows) {
  const grid = document.createElement("violet-data-grid") as VioletDataGrid;
  grid.setAttribute("aria-label", "Plants");
  grid.focusMode = "cell";
  Object.assign(grid, { columns: [column], rows: plants });
  document.body.append(grid);
  await new Promise(requestAnimationFrame);
  await new Promise(requestAnimationFrame);
  grid.activeCell = { rowId: "kale", columnId: "days" };
  await new Promise(requestAnimationFrame);

  return grid;
}

async function paste(text: string, grid?: VioletDataGrid) {
  grid ??= await renderGrid();
  const changes: unknown[] = [];
  grid.addEventListener("cell-paste", (event) =>
    changes.push(...(event as CustomEvent<VioletDataGridPasteDetail>).detail.changes),
  );
  const errors: string[] = [];
  const onError = (event: ErrorEvent) => {
    event.preventDefault();
    errors.push(event.message);
  };
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", text);
  const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true, composed: true });
  Object.defineProperty(event, "clipboardData", { value: clipboardData });

  window.addEventListener("error", onError);
  grid.shadowRoot?.querySelector('td[data-row-id="kale"]')?.dispatchEvent(event);
  window.removeEventListener("error", onError);
  return { changes, errors };
}

afterEach(() => {
  document.body.innerHTML = "";
});

it("control: pastes every value the column's parse accepts", async () => {
  expect(await paste("60 days\n90 days")).toEqual({
    errors: [],
    changes: [
      { rowId: "kale", columnId: "days", value: 60 },
      { rowId: "leek", columnId: "days", value: 90 },
    ],
  });
});

it("keeps the valid cells of a paste when a column's parse rejects one", async () => {
  const { changes, errors } = await paste("60 days\nsoon");
  expect.soft(errors, "the paste handler threw the column's validation error").toEqual([]);
  expect(changes).toContainEqual({ rowId: "kale", columnId: "days", value: 60 });
  expect(await paste("soon\n90 days")).toEqual({
    errors: [],
    changes: [{ rowId: "leek", columnId: "days", value: 90 }],
  });
});

it("continues a numeric fill after a target rejects the source value", async () => {
  const grid = await renderGrid(
    {
      ...columns[0]!,
      editor: "number",
      parse(value, row) {
        if (row.days === 120) throw new Error("Locked growing period");
        return Number(value);
      },
    },
    [...rows, { id: "pea", data: { days: 70 } }],
  );
  expect(grid.fillSelection("down", 2)?.changes).toEqual([
    { rowId: "pea", columnId: "days", value: 55 },
  ]);
});

it("leaves a rejected checkbox toggle unchanged", async () => {
  const grid = await renderGrid({
    ...columns[0]!,
    editor: "checkbox",
    parse() {
      throw new Error("Cannot toggle");
    },
  });
  const changes: Event[] = [];
  grid.addEventListener("cell-change", (event) => changes.push(event));
  const checkbox = grid.shadowRoot!.querySelector<HTMLElement & { checked: boolean }>(
    'td[data-row-id="kale"] violet-checkbox',
  )!;
  const before = checkbox.checked;
  checkbox.click();
  expect(checkbox.checked).toBe(before);
  expect(changes).toEqual([]);
});

it("skips only rejecting targets when pasting one value across a range", async () => {
  const grid = await renderGrid({
    ...columns[0]!,
    parse(value, row) {
      if (row.days === 55) throw new Error("Locked growing period");
      return Number(value);
    },
  });
  grid.cellSelection = {
    anchor: { rowId: "kale", columnId: "days" },
    focus: { rowId: "leek", columnId: "days" },
  };
  expect(await paste("60", grid)).toEqual({
    errors: [],
    changes: [{ rowId: "leek", columnId: "days", value: 60 }],
  });
});
