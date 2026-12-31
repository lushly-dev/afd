import { afterEach, expect, it } from "vitest";
import "./violet-data-grid.define";
import type { VioletDataGrid, VioletDataGridPasteDetail } from "./violet-data-grid";

afterEach(() => {
  document.body.innerHTML = "";
});

async function roundTrip(values: string[][], externalText?: string) {
  const grid = document.createElement("violet-data-grid") as VioletDataGrid;
  grid.setAttribute("aria-label", "Plants");
  grid.focusMode = "cell";
  const columns = values[0]!.map((_, i) => ({ id: String(i), label: String(i), editable: true }));
  const rows = [...values, ...values.map((row) => row.map(() => "stored"))].map((row, i) => ({
    id: String(i),
    data: { ...row },
  }));
  Object.assign(grid, { rows, columns });
  document.body.append(grid);
  await new Promise(requestAnimationFrame);
  await new Promise(requestAnimationFrame);

  const data = new DataTransfer();
  function select(start: number) {
    const anchor = { rowId: String(start), columnId: "0" };
    grid.activeCell = anchor;
    grid.cellSelection =
      values.length === 1 && columns.length === 1
        ? null
        : {
            anchor,
            focus: { rowId: String(start + values.length - 1), columnId: columns.at(-1)!.id },
          };
  }
  function dispatch(type: string) {
    const event = new ClipboardEvent(type, { bubbles: true, cancelable: true, composed: true });
    Object.defineProperty(event, "clipboardData", { value: data });
    grid.shadowRoot!.querySelector("td[data-row-id]")!.dispatchEvent(event);
  }
  select(0);
  if (externalText === undefined) dispatch("copy");
  else data.setData("text/plain", externalText);
  select(values.length);
  const changes: unknown[] = [];
  grid.addEventListener("cell-paste", (event) => {
    changes.push(...(event as CustomEvent<VioletDataGridPasteDetail>).detail.changes);
  });
  dispatch("paste");
  return changes;
}

it("preserves trailing blanks when copying and pasting a grid selection", async () => {
  for (const values of [
    [["A"], [""]],
    [["A"], [""], [""]],
    [
      ["A", "B"],
      ["C", ""],
    ],
    [[""]],
  ]) {
    expect
      .soft(await roundTrip(values))
      .toEqual(
        values.flatMap((row, i) =>
          row.map((value, j) => ({ rowId: String(values.length + i), columnId: String(j), value })),
        ),
      );
  }
});

it("fills a range from a spreadsheet value with a final newline and ignores empty text", async () => {
  expect(await roundTrip([[""], [""]], "A\n")).toEqual([
    { rowId: "2", columnId: "0", value: "A" },
    { rowId: "3", columnId: "0", value: "A" },
  ]);
  expect(await roundTrip([[""]], "")).toEqual([]);
});
