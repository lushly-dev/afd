import { afterEach, describe, expect, it } from "vitest";
import { userEvent } from "vitest/browser";

import "../theme/violet-theme.define";
import { loadVioletBuiltInTheme } from "../theme/violet-theme-runtime";
import "./violet-data-grid.define";
import { resolveCellEditability, type VioletDataGrid } from "./violet-data-grid";

type Plant = { name: string; bed: string; tracked: boolean };

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function settle(): Promise<void> {
  await nextFrame();
  await nextFrame();
}

async function renderGrid(
  options: Partial<
    Pick<
      VioletDataGrid,
      | "announceReadonly"
      | "currentRowId"
      | "currentRowLabel"
      | "focusMode"
      | "selectedRowIds"
      | "selectionMode"
      | "stickyHeader"
      | "virtualize"
    >
  > & { rowCount?: number; style?: string } = {},
): Promise<VioletDataGrid> {
  const { rowCount = 3, style, ...properties } = options;
  document.body.innerHTML = `<button id="before" type="button">Before</button>`;
  const grid = document.createElement("violet-data-grid") as VioletDataGrid;
  if (style) {
    grid.style.cssText = style;
  }
  const names = ["currant", "romanesco", "tomato"];
  Object.assign(grid, {
    columns: [
      {
        id: "name",
        label: "Plant",
        width: "160px",
        editable: true,
        describe: (row: Plant) => (row.name === "romanesco" ? "in active propagation" : undefined),
      },
      { id: "bed", label: "Bed", width: "120px" },
      { id: "tracked", label: "Tracked", width: "100px", editable: true, editor: "checkbox" },
    ],
    rows: Array.from({ length: rowCount }, (_, index) => {
      const name = names[index] ?? `plant-${index}`;
      return { id: name, label: name, data: { name, bed: `Bed ${index}`, tracked: false } };
    }),
    ...properties,
  });
  document.body.append(grid);
  const after = document.createElement("button");
  after.id = "after";
  after.type = "button";
  after.textContent = "After";
  document.body.append(after);
  await customElements.whenDefined("violet-data-grid");
  await settle();
  return grid;
}

function cell(grid: VioletDataGrid, rowId: string, columnId: string): HTMLTableCellElement {
  const target = grid.shadowRoot?.querySelector<HTMLTableCellElement>(
    `td[data-row-id="${rowId}"][data-column-id="${columnId}"]`,
  );
  if (!target) {
    throw new Error(`Expected a cell for ${rowId}/${columnId}.`);
  }
  return target;
}

function row(grid: VioletDataGrid, rowId: string): HTMLTableRowElement {
  return cell(grid, rowId, "name").closest("tr") as HTMLTableRowElement;
}

function currentRows(grid: VioletDataGrid): string[] {
  return [...(grid.shadowRoot?.querySelectorAll("tr[aria-current]") ?? [])].map((element) => {
    expect(element.getAttribute("aria-current")).toBe("true");
    return element.querySelector<HTMLElement>("td[data-row-id]")?.dataset.rowId ?? "";
  });
}

/** What the grid's focused element is described by, in order. */
function description(grid: VioletDataGrid): string[] {
  const focused = grid.shadowRoot?.activeElement;
  const ids = focused?.getAttribute("aria-describedby")?.split(/\s+/) ?? [];
  const texts = ids.map((id) => grid.shadowRoot?.getElementById(id)?.textContent?.trim() ?? "?");
  // A checkbox hands the description on to the input that really has focus.
  const input = focused?.shadowRoot?.activeElement;
  if (input && "ariaDescribedByElements" in input) {
    expect(
      ((input.ariaDescribedByElements as Element[] | null) ?? []).map((element) =>
        element.textContent?.trim(),
      ),
    ).toEqual(texts);
  }
  return texts;
}

function focusedStop(grid: VioletDataGrid): string {
  const focused = grid.shadowRoot?.activeElement;
  const owner = focused?.closest<HTMLElement>("td");
  return `${owner?.dataset.rowId ?? owner?.dataset.selectionRowId}/${owner?.dataset.columnId ?? "selection"}`;
}

async function press(keys: string): Promise<void> {
  await userEvent.keyboard(keys);
  await settle();
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("violet-data-grid current row", () => {
  it("marks only the row the application names, with selection off and on", async () => {
    const grid = await renderGrid({ selectionMode: "none", currentRowId: "romanesco" });

    expect(currentRows(grid)).toEqual(["romanesco"]);
    expect(row(grid, "romanesco").part.contains("current-row")).toBe(true);
    expect(row(grid, "currant").getAttribute("part")).toBe("row");

    grid.setAttribute("current-row-id", "tomato");
    grid.selectionMode = "multiple";
    grid.selectedRowIds = ["currant"];
    await settle();
    expect(currentRows(grid)).toEqual(["tomato"]);
    expect(row(grid, "currant").getAttribute("aria-selected")).toBe("true");
    expect(row(grid, "tomato").getAttribute("aria-selected")).toBe("false");

    grid.currentRowId = null;
    await settle();
    expect(currentRows(grid)).toEqual([]);
    expect(row(grid, "tomato").getAttribute("part")).toBe("row");
  });

  it("gives the words on arrival in the row and not on a sideways move", async () => {
    const grid = await renderGrid({
      focusMode: "cell",
      selectionMode: "multiple",
      currentRowId: "tomato",
    });
    // A row made current after it was drawn is described like one drawn as current.
    grid.currentRowId = "romanesco";
    cell(grid, "currant", "name").focus();
    await settle();
    expect(description(grid)).toEqual([]);

    await press("{ArrowDown}");
    expect(focusedStop(grid)).toBe("romanesco/name");
    expect(description(grid)).toEqual(["in active propagation", "Current row"]);

    await press("{ArrowRight}");
    expect(focusedStop(grid)).toBe("romanesco/bed");
    expect(description(grid)).toEqual([]);

    // Back on the cell where focus arrived: still the same visit.
    await press("{ArrowLeft}");
    expect(description(grid)).toEqual(["in active propagation"]);
    await press("{ArrowLeft}");
    expect(focusedStop(grid)).toBe("romanesco/selection");
    expect(description(grid)).toEqual([]);

    await press("{ArrowDown}");
    expect(description(grid)).toEqual([]);
    await press("{ArrowUp}");
    expect(focusedStop(grid)).toBe("romanesco/selection");
    expect(description(grid)).toEqual(["Current row"]);
  });

  it("gives the words again when focus returns from outside the grid or its header", async () => {
    const grid = await renderGrid({
      focusMode: "cell",
      currentRowId: "currant",
      currentRowLabel: "Ligne en cours",
    });
    cell(grid, "currant", "name").focus();
    await settle();
    expect(description(grid)).toEqual(["Ligne en cours"]);
    await press("{ArrowRight}");
    expect(description(grid)).toEqual([]);

    (document.getElementById("after") as HTMLElement).focus();
    await settle();
    await userEvent.tab({ shift: true });
    await settle();
    expect(focusedStop(grid)).toBe("currant/bed");
    expect(description(grid)).toEqual(["Ligne en cours"]);

    // Focus can also leave for nothing, as a click on the page does.
    await press("{ArrowLeft}");
    cell(grid, "currant", "name").blur();
    await settle();
    (document.getElementById("after") as HTMLElement).focus();
    await userEvent.tab({ shift: true });
    await settle();
    expect(focusedStop(grid)).toBe("currant/name");
    expect(description(grid)).toEqual(["Ligne en cours"]);

    await press("{ArrowRight}");
    await press("{ArrowRight}");
    await press("{ArrowUp}");
    expect(grid.shadowRoot?.activeElement?.closest("thead")).not.toBeNull();
    await press("{ArrowDown}");
    expect(focusedStop(grid)).toBe("currant/tracked");
    expect(description(grid)).toEqual(["Ligne en cours"]);
  });

  it("gives the words again after the focused rows are emptied and filled", async () => {
    const grid = await renderGrid({ focusMode: "cell", currentRowId: "currant" });
    cell(grid, "currant", "name").focus();
    await settle();
    await press("{ArrowRight}");
    expect(description(grid)).toEqual([]);

    const rows = grid.rows;
    grid.rows = [];
    await settle();
    (document.getElementById("after") as HTMLElement).focus();
    grid.rows = rows;
    await settle();
    await userEvent.tab({ shift: true });
    await settle();
    expect(focusedStop(grid).split("/")[0]).toBe("currant");
    expect(description(grid)).toContain("Current row");
  });

  it("describes the cell focus arrived in when the application then makes its row current", async () => {
    const grid = await renderGrid({ focusMode: "cell" });
    grid.addEventListener("active-cell-change", () => {
      requestAnimationFrame(() => {
        grid.currentRowId = grid.activeCell?.rowId ?? null;
      });
    });
    cell(grid, "currant", "bed").focus();
    await settle();
    await press("{ArrowDown}");
    expect(currentRows(grid)).toEqual(["romanesco"]);
    expect(description(grid)).toEqual(["Current row"]);
    await press("{ArrowRight}");
    expect(description(grid)).toEqual([]);
  });

  it("does not repeat the words when an editor in the cell closes", async () => {
    const grid = await renderGrid({ focusMode: "cell", currentRowId: "tomato" });
    cell(grid, "tomato", "name").focus();
    await settle();
    expect(description(grid)).toEqual(["Current row"]);

    await press("{F2}");
    await press("x");
    const editor = grid.shadowRoot?.activeElement;
    expect(editor instanceof HTMLInputElement && editor.value).toBe("tomatox");
    // Gone before focus returns, since a screen reader can read the cell at once.
    expect(cell(grid, "tomato", "name").hasAttribute("aria-describedby")).toBe(false);
    await press("{Escape}");
    expect(focusedStop(grid)).toBe("tomato/name");
    expect(description(grid)).toEqual([]);
  });

  it.each(["single", "multiple"] as const)(
    "describes row mode's %s selection control and checkbox cells",
    async (selectionMode) => {
      const grid = await renderGrid({ selectionMode, currentRowId: "tomato" });
      grid.currentRowId = "romanesco";
      const first = grid.shadowRoot?.querySelector<HTMLElement>(
        "tbody .selection-radio, tbody .selection-checkbox",
      );
      first?.focus();
      await settle();
      expect(focusedStop(grid)).toBe("currant/selection");
      expect(description(grid)).toEqual([]);

      await press("{ArrowDown}");
      expect(focusedStop(grid)).toBe("romanesco/selection");
      expect(description(grid)).toEqual(["Current row"]);
      await press("{ArrowRight}");
      expect(focusedStop(grid)).toBe("romanesco/tracked");
      expect(description(grid)).toEqual([]);

      await press("{ArrowDown}");
      await press("{ArrowUp}");
      expect(focusedStop(grid)).toBe("romanesco/tracked");
      expect(description(grid)).toEqual(["Current row"]);
    },
  );

  it("keeps the mark and the visit when a virtualized current row leaves and returns", async () => {
    const grid = await renderGrid({
      focusMode: "cell",
      virtualize: true,
      rowCount: 200,
      currentRowId: "romanesco",
      style: "--violet-data-grid-virtualized-max-block-size: 200px",
    });
    cell(grid, "romanesco", "name").focus();
    await settle();
    await press("{ArrowRight}");
    expect(description(grid)).toEqual([]);

    const scroller = grid.shadowRoot?.querySelector(".table-scroll") as HTMLElement;
    scroller.scrollTop = 4000;
    await settle();
    await settle();
    expect(currentRows(grid)).toEqual([]);
    scroller.scrollTop = 0;
    await settle();
    await settle();
    expect(currentRows(grid)).toEqual(["romanesco"]);
    await press("{ArrowRight}");
    expect(focusedStop(grid)).toBe("romanesco/tracked");
    expect(description(grid)).toEqual([]);
    await press("{ArrowUp}");
    await press("{ArrowDown}");
    expect(description(grid)).toEqual(["Current row"]);
  });
});

describe("violet-data-grid row colours", () => {
  const tokens = [
    "--violet-color-surface-page: rgb(255, 255, 255)",
    "--violet-data-grid-row-hover-background: rgb(1, 1, 1)",
    "--violet-data-grid-row-selected-background: rgb(2, 2, 2)",
    "--violet-data-grid-row-current-background: rgb(3, 3, 3)",
    "--violet-data-grid-row-current-line: rgb(4, 4, 4)",
  ].join(";");

  /** Tints like the ones the component's guide and story show. */
  const ROW_TINTS = [
    "--violet-data-grid-row-hover-background: color-mix(in srgb, var(--violet-color-text-primary) 6%, transparent)",
    "--violet-data-grid-row-selected-background: color-mix(in srgb, var(--violet-color-control-selected-background) 10%, transparent)",
    "--violet-data-grid-row-current-background: color-mix(in srgb, var(--violet-color-control-selected-background) 14%, transparent)",
  ].join(";");

  /** The colours a cell paints over its base, top layer first. */
  function layers(target: HTMLElement): string[] {
    const image = getComputedStyle(target).backgroundImage;
    return [...image.matchAll(/linear-gradient\((.+?\)), \1\)/gu)]
      .map((match) => match[1] ?? "")
      .filter((colour) => colour !== "rgba(0, 0, 0, 0)");
  }

  function contrast(a: number[], b: number[]): number {
    const luminance = (colour: number[]) =>
      colour
        .map((channel) => channel / 255)
        .map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4))
        .reduce((sum, value, index) => sum + value * ([0.2126, 0.7152, 0.0722][index] ?? 0), 0);
    const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
    return (light + 0.05) / (dark + 0.05);
  }

  function selectionCell(grid: VioletDataGrid, rowId: string): HTMLElement {
    return row(grid, rowId).querySelector(".selection-cell") as HTMLElement;
  }

  it("layers hover over current over selected on every cell, below a cell's own state", async () => {
    const grid = await renderGrid({
      focusMode: "cell",
      selectionMode: "multiple",
      selectedRowIds: ["romanesco", "tomato"],
      currentRowId: "romanesco",
      style: tokens,
    });
    const hovered = matchMedia("(hover: hover)").matches ? ["rgb(1, 1, 1)"] : [];

    await userEvent.hover(document.getElementById("before") as HTMLElement);
    for (const target of [selectionCell(grid, "romanesco"), cell(grid, "romanesco", "bed")]) {
      expect(layers(target)).toEqual(["rgb(3, 3, 3)", "rgb(2, 2, 2)"]);
      expect(getComputedStyle(target).backgroundColor).toBe("rgb(255, 255, 255)");
    }
    expect(layers(cell(grid, "tomato", "bed"))).toEqual(["rgb(2, 2, 2)"]);
    expect(layers(cell(grid, "currant", "bed"))).toEqual([]);

    await userEvent.hover(cell(grid, "romanesco", "bed"));
    expect(layers(selectionCell(grid, "romanesco"))).toEqual([
      ...hovered,
      "rgb(3, 3, 3)",
      "rgb(2, 2, 2)",
    ]);

    cell(grid, "romanesco", "name").focus();
    await press("{Shift>}{ArrowRight}{/Shift}");
    expect(layers(cell(grid, "romanesco", "name"))).toEqual([]);
    expect(layers(cell(grid, "romanesco", "bed"))).toEqual([]);
    expect(layers(cell(grid, "romanesco", "tracked"))).toContain("rgb(3, 3, 3)");
  });

  it("draws an unbroken 2px line under the whole current row, apart from the focus ring", async () => {
    const grid = await renderGrid({
      focusMode: "cell",
      selectionMode: "multiple",
      currentRowId: "romanesco",
      style: tokens,
    });
    const cells = [...row(grid, "romanesco").querySelectorAll<HTMLElement>("td")];
    expect(cells).toHaveLength(4);
    for (const target of cells) {
      const line = getComputedStyle(target, "::before");
      expect(line.backgroundColor).toBe("rgb(4, 4, 4)");
      expect(line.height).toBe("2px");
      expect(line.bottom).toBe("0px");
      // Covers the cell's own divider, so the line has no gaps.
      const style = getComputedStyle(target);
      expect(Number.parseFloat(line.width)).toBe(
        target.clientWidth + Number.parseFloat(style.borderRightWidth),
      );
    }
    expect(getComputedStyle(cell(grid, "currant", "bed"), "::before").content).toBe("none");

    cell(grid, "romanesco", "bed").focus();
    await settle();
    expect(getComputedStyle(cell(grid, "romanesco", "bed"), "::after").bottom).toBe("2px");
  });

  it.each(["light", "dark"] as const)(
    "keeps the default line at 3:1 and text at 4.5:1 over every mix of row colours in %s",
    async (preset) => {
      const grid = await renderGrid({
        focusMode: "cell",
        selectionMode: "multiple",
        selectedRowIds: ["romanesco"],
        currentRowId: "romanesco",
        style: ROW_TINTS,
      });
      await loadVioletBuiltInTheme();
      const theme = document.createElement("violet-theme");
      theme.setAttribute("preset", preset);
      document.body.append(theme);
      theme.append(grid);
      await expect
        .poll(() => getComputedStyle(theme).getPropertyValue("--violet-color-surface-page").trim())
        .not.toBe("");
      await settle();

      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      const context = canvas.getContext("2d") as CanvasRenderingContext2D;
      /** What the browser shows for colours painted one over another, bottom first. */
      const painted = (...colours: string[]): number[] => {
        for (const colour of colours) {
          context.fillStyle = colour;
          context.fillRect(0, 0, 1, 1);
        }
        return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
      };
      const hovers = matchMedia("(hover: hover)").matches;

      for (const hover of [false, true]) {
        await userEvent.hover(
          hover ? cell(grid, "romanesco", "bed") : (document.getElementById("before") as Element),
        );
        for (const target of [selectionCell(grid, "romanesco"), cell(grid, "romanesco", "bed")]) {
          const style = getComputedStyle(target);
          const tints = layers(target);
          expect(tints).toHaveLength(hover && hovers ? 3 : 2);
          const stack = [style.backgroundColor, ...tints.reverse()];
          const surface = painted("white", ...stack);
          const line = painted(
            "white",
            ...stack,
            getComputedStyle(target, "::before").backgroundColor,
          );
          const text = painted("white", ...stack, style.color);
          const state = `${preset}${hover ? " hovered" : ""} ${target.className}`;
          expect.soft(contrast(line, surface), `${state} line`).toBeGreaterThanOrEqual(3);
          expect.soft(contrast(text, surface), `${state} text`).toBeGreaterThanOrEqual(4.5);
        }
      }
    },
  );

  it("paints no row colour and no line until the application asks", async () => {
    const grid = await renderGrid({ selectionMode: "multiple", selectedRowIds: ["romanesco"] });
    await userEvent.hover(cell(grid, "romanesco", "bed"));
    for (const target of row(grid, "romanesco").querySelectorAll<HTMLElement>("td")) {
      expect(layers(target)).toEqual([]);
      expect(getComputedStyle(target, "::before").content).toBe("none");
      expect(getComputedStyle(target).backgroundColor).toBe(
        getComputedStyle(cell(grid, "currant", "bed")).backgroundColor,
      );
    }
  });
});

describe("violet-data-grid announce-readonly", () => {
  const readonlyCells = (grid: VioletDataGrid): string[] =>
    [...(grid.shadowRoot?.querySelectorAll<HTMLElement>("[aria-readonly]") ?? [])].map(
      (element) => {
        expect(element.getAttribute("aria-readonly")).toBe("true");
        return `${element.dataset.rowId}/${element.dataset.columnId}`;
      },
    );

  it("marks only cells that cannot be edited, in cell mode, when switched on", async () => {
    const grid = await renderGrid({ focusMode: "cell", selectionMode: "multiple", rowCount: 2 });
    expect(readonlyCells(grid)).toEqual([]);

    grid.setAttribute("announce-readonly", "");
    await settle();
    expect(readonlyCells(grid)).toEqual(["currant/bed", "romanesco/bed"]);

    // The same cells, redrawn for a column that can now be edited, drop the attribute.
    grid.columns = grid.columns.map((column) => ({ ...column, editable: column.id !== "name" }));
    await settle();
    expect(readonlyCells(grid)).toEqual(["currant/name", "romanesco/name"]);

    grid.focusMode = "row";
    await settle();
    expect(readonlyCells(grid)).toEqual([]);
    grid.focusMode = "cell";
    grid.announceReadonly = false;
    await settle();
    expect(readonlyCells(grid)).toEqual([]);
  });

  it("answers from the function applications can call", () => {
    const data = { name: "Alder" };
    expect(resolveCellEditability({ editable: true }, data)).toEqual({
      editable: true,
      reason: null,
    });
    expect(resolveCellEditability({}, data)).toEqual({ editable: false, reason: null });
  });
});
