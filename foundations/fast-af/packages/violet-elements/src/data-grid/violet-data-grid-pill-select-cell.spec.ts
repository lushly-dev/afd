import { html } from "@lushly-dev/fast-element";
import { afterEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";

import "./violet-data-grid.define";
import "./violet-data-grid-pill-select.define";
import { clickAt } from "../../test/mouse-button";
import type {
  VioletDataGrid,
  VioletDataGridCellTemplateContext,
  VioletDataGridChangeDetail,
  VioletDataGridColumn,
  VioletDataGridEditorOption,
  VioletDataGridRow,
} from "./violet-data-grid";
import type { VioletDataGridPillSelect } from "./violet-data-grid-pill-select";

type PlantRow = { name: string; sun: string };

const sunOptions: VioletDataGridEditorOption[] = [
  { value: "full", label: "Full sun", tone: "gold" },
  { value: "part", label: "Part sun", tone: "olive" },
  { value: "shade", label: "Shade", tone: "blue" },
];

const editorTemplate = html<VioletDataGridCellTemplateContext<PlantRow>>`
    <violet-data-grid-pill-select
        class="cell-editor"
        data-cell-editor="custom"
        data-commit-on-change="true"
        data-row-id="${(x) => x.rowId}"
        data-column-id="${(x) => x.columnId}"
        control-label="Sun"
        open-on-focus
        no-search
        :value="${(x) => x.editValue ?? x.text}"
        :options="${(x) => x.editorOptions ?? []}"
    ></violet-data-grid-pill-select>
`;

const columns: VioletDataGridColumn<PlantRow>[] = [
  { id: "name", label: "Plant", value: (row) => row.name },
  {
    id: "sun",
    label: "Sun",
    editable: true,
    editor: "custom",
    value: (row) => row.sun,
    editorTemplate,
    editorOptions: sunOptions,
  },
];

const rows: VioletDataGridRow<PlantRow>[] = Array.from({ length: 12 }, (_, index) => ({
  id: `row-${index}`,
  label: `Plant ${index}`,
  data: { name: `Plant ${index}`, sun: "part" },
}));

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function settle(): Promise<void> {
  for (let frame = 0; frame < 4; frame += 1) {
    await nextFrame();
  }
}

async function renderGrid(): Promise<{
  grid: VioletDataGrid;
  changes: VioletDataGridChangeDetail[];
  cancels: () => number;
}> {
  const grid = document.createElement("violet-data-grid") as VioletDataGrid;
  grid.ariaLabel = "Plants";
  grid.focusMode = "cell";
  grid.stickyHeader = true;
  grid.columns = columns as VioletDataGridColumn[];
  grid.rows = rows;
  // Short enough that the list cannot fit between the header and the bottom edge.
  grid.virtualize = true;
  grid.style.setProperty("--violet-data-grid-virtualized-max-block-size", "160px");
  grid.style.marginBlockStart = "150px";
  const changes: VioletDataGridChangeDetail[] = [];
  let cancels = 0;
  grid.addEventListener("cell-change", (event) => {
    changes.push((event as CustomEvent<VioletDataGridChangeDetail>).detail);
  });
  grid.addEventListener("edit-cancel", () => {
    cancels += 1;
  });
  document.body.append(grid);
  await settle();
  return { grid, changes, cancels: () => cancels };
}

function sunCell(grid: VioletDataGrid, rowId: string): HTMLTableCellElement {
  const cell = grid.shadowRoot?.querySelector<HTMLTableCellElement>(
    `td[data-row-id="${rowId}"][data-column-id="sun"]`,
  );
  if (!cell) throw new Error(`Expected the sun cell of ${rowId}.`);
  return cell;
}

async function editByKey(grid: VioletDataGrid, key: "Enter" | "F2"): Promise<void> {
  grid.activeCell = { rowId: "row-0", columnId: "sun" };
  await settle();
  grid.shadowRoot?.querySelector<HTMLElement>(".table-scroll")?.focus();
  await userEvent.keyboard(`{${key}}`);
}

async function openedEditor(grid: VioletDataGrid): Promise<VioletDataGridPillSelect> {
  return vi.waitFor(() => {
    const editor = grid.shadowRoot?.querySelector<VioletDataGridPillSelect>(
      "violet-data-grid-pill-select.cell-editor",
    );
    expect(editor?.open).toBe(true);
    expect(editor?.shadowRoot?.activeElement?.getAttribute("role")).toBe("option");
    return editor as VioletDataGridPillSelect;
  });
}

function activeOption(editor: VioletDataGridPillSelect): string | null {
  return editor.shadowRoot?.activeElement?.getAttribute("data-option-value") ?? null;
}

/** Every option is what a pointer over its middle would hit, so nothing clips or covers it. */
function expectEveryOptionReachable(editor: VioletDataGridPillSelect): void {
  const options = [...(editor.shadowRoot?.querySelectorAll<HTMLElement>(".option") ?? [])];
  expect(options).toHaveLength(sunOptions.length);
  for (const option of options) {
    const rect = option.getBoundingClientRect();
    const hit = editor.shadowRoot?.elementFromPoint(rect.left + 12, rect.top + rect.height / 2);
    expect(hit?.closest(".option")).toBe(option);
  }
}

describe("violet-data-grid-pill-select as a cell editor", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  for (const entry of ["Enter", "F2", "double click"] as const) {
    it(`opens on its choices, with the current one focused, after ${entry}`, async () => {
      const { grid } = await renderGrid();
      if (entry === "double click") {
        await userEvent.dblClick(sunCell(grid, "row-0"));
      } else {
        await editByKey(grid, entry);
      }

      const editor = await openedEditor(grid);
      await settle();
      expect(editor.open).toBe(true);
      expect(activeOption(editor)).toBe("part");
      expectEveryOptionReachable(editor);
    });
  }

  it("keeps the list open and focused when a double click's second press lands on the pill", async () => {
    const { grid } = await renderGrid();
    const rect = sunCell(grid, "row-0").getBoundingClientRect();
    const point = { x: rect.left + 24, y: rect.top + rect.height / 2 };
    grid.activeCell = { rowId: "row-0", columnId: "sun" };
    await settle();

    await clickAt(point, 1);
    const editor = await openedEditor(grid);
    await clickAt(point, 2);
    await settle();

    expect(editor.open).toBe(true);
    expect(activeOption(editor)).toBe("part");
  });

  it("shows every choice beside the grid's bottom edge and over its sticky header", async () => {
    const { grid } = await renderGrid();
    const scroller = grid.shadowRoot?.querySelector<HTMLElement>(".table-scroll") as HTMLElement;
    const scrollerRect = scroller.getBoundingClientRect();
    const cells = grid.shadowRoot?.querySelectorAll<HTMLTableCellElement>(
      'td[data-column-id="sun"]',
    );
    const lastVisible = [...(cells ?? [])]
      .filter((cell) => cell.getBoundingClientRect().bottom <= scrollerRect.bottom)
      .at(-1) as HTMLTableCellElement;

    await userEvent.dblClick(lastVisible);
    const editor = await openedEditor(grid);
    const panel = editor.shadowRoot?.querySelector<HTMLElement>(".panel") as HTMLElement;
    expect(panel.getBoundingClientRect().bottom).toBeGreaterThan(scrollerRect.bottom);
    expectEveryOptionReachable(editor);

    // With no room below, the same list opens upward, across the sticky header.
    await userEvent.keyboard("{Escape}");
    await settle();
    const top = window.innerHeight - 160;
    grid.style.marginBlockStart = `${top}px`;
    await settle();
    await userEvent.dblClick(sunCell(grid, "row-0"));
    const flipped = await openedEditor(grid);
    const flippedPanel = flipped.shadowRoot?.querySelector<HTMLElement>(".panel") as HTMLElement;
    const header = grid.shadowRoot?.querySelector("thead") as HTMLElement;
    expect(flippedPanel.getBoundingClientRect().top).toBeLessThan(
      header.getBoundingClientRect().bottom,
    );
    expectEveryOptionReachable(flipped);
  });

  it("commits a new choice and returns to the cell", async () => {
    const { grid, changes } = await renderGrid();
    await editByKey(grid, "F2");
    await openedEditor(grid);
    await userEvent.keyboard("{ArrowDown}{Enter}");
    await settle();

    expect(changes).toEqual([{ rowId: "row-0", columnId: "sun", value: "shade" }]);
    expect(grid.editingCell).toBeNull();
    expect(grid.shadowRoot?.activeElement).toBe(sunCell(grid, "row-0"));
  });

  it("ends the edit when the current choice is chosen again", async () => {
    const { grid, changes } = await renderGrid();
    await editByKey(grid, "F2");
    const editor = await openedEditor(grid);
    await userEvent.click(editor.shadowRoot?.activeElement as HTMLElement);
    await settle();

    expect(grid.editingCell).toBeNull();
    expect(changes).toEqual([{ rowId: "row-0", columnId: "sun", value: "part" }]);
    expect(grid.shadowRoot?.activeElement).toBe(sunCell(grid, "row-0"));
  });

  it("cancels the edit with one Escape", async () => {
    const { grid, changes, cancels } = await renderGrid();
    await editByKey(grid, "F2");
    await openedEditor(grid);
    await userEvent.keyboard("{ArrowDown}{Escape}");
    await settle();

    expect(grid.editingCell).toBeNull();
    expect(cancels()).toBe(1);
    expect(changes).toEqual([]);
    expect(grid.shadowRoot?.activeElement).toBe(sunCell(grid, "row-0"));
  });

  it("keeps the list beside its cell when the grid scrolls", async () => {
    const { grid } = await renderGrid();
    await userEvent.dblClick(sunCell(grid, "row-1"));
    const editor = await openedEditor(grid);
    const trigger = editor.shadowRoot?.querySelector<HTMLElement>(".trigger") as HTMLElement;
    const panel = editor.shadowRoot?.querySelector<HTMLElement>(".panel") as HTMLElement;
    const gap = () => panel.getBoundingClientRect().top - trigger.getBoundingClientRect().bottom;
    const before = gap();
    const triggerTop = trigger.getBoundingClientRect().top;

    const scroller = grid.shadowRoot?.querySelector<HTMLElement>(".table-scroll") as HTMLElement;
    scroller.scrollTop = 20;
    await settle();

    expect(trigger.getBoundingClientRect().top).toBeCloseTo(triggerTop - 20, 0);
    expect(gap()).toBeCloseTo(before, 0);
  });

  it("leaves the value as it was when another cell is pressed", async () => {
    const { grid, changes } = await renderGrid();
    await editByKey(grid, "F2");
    await openedEditor(grid);
    await userEvent.click(
      grid.shadowRoot?.querySelector('td[data-row-id="row-0"][data-column-id="name"]') as Element,
    );
    await settle();

    expect(grid.editingCell).toBeNull();
    expect(changes.every((change) => change.value === "part")).toBe(true);
    expect(grid.activeCell).toEqual({ rowId: "row-0", columnId: "name" });
  });

  it("keeps the edit on its choices when the rows are refreshed", async () => {
    const { grid, changes } = await renderGrid();
    await editByKey(grid, "F2");
    await openedEditor(grid);
    grid.rows = [
      { id: "new", label: "New", data: { name: "New", sun: "full" } },
      ...rows.map((row) => ({ ...row })),
    ];
    await settle();

    const editor = await openedEditor(grid);
    expect(activeOption(editor)).toBe("part");
    expect(changes).toEqual([]);
  });
});
