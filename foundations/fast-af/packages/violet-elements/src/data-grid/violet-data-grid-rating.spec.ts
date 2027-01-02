import { html, Updates } from "@lushly-dev/fast-element";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cdp, server, userEvent } from "vitest/browser";

import "./violet-data-grid.define";
import "./violet-data-grid-rating.define";
import type { VioletDataGrid } from "./violet-data-grid";
import type { VioletDataGridRating } from "./violet-data-grid-rating";
import {
  normalizeRatingMax,
  parseRatingValue,
  serializeRatingValue,
} from "./violet-data-grid-rating-values";

async function renderRating(
  overrides: Partial<{
    rating: number | null;
    max: number;
    readonly: boolean;
    disabled: boolean;
  }> = {},
): Promise<VioletDataGridRating> {
  document.body.innerHTML = "";

  const element = document.createElement("violet-data-grid-rating") as VioletDataGridRating;
  element.max = overrides.max ?? 5;
  element.rating = overrides.rating === undefined ? 2 : overrides.rating;
  element.readonly = overrides.readonly ?? false;
  element.disabled = overrides.disabled ?? false;
  element.setAttribute("aria-label", "Quality rating");
  document.body.append(element);

  await customElements.whenDefined("violet-data-grid-rating");
  await Updates.next();

  return element;
}

/** Emulates a forced-colours theme through the DevTools protocol, which only Chromium offers. */
async function emulateForcedColors(active: boolean): Promise<void> {
  const session = cdp() as unknown as { send(method: string, params?: object): Promise<unknown> };
  await session.send("Emulation.setEmulatedMedia", {
    features: [
      { name: "forced-colors", value: active ? "active" : "none" },
      { name: "prefers-color-scheme", value: active ? "dark" : "light" },
    ],
  });
}

/** What a system colour resolves to in the current colour scheme. */
function systemColor(name: string): string {
  const probe = document.createElement("span");
  probe.style.color = name;
  document.body.append(probe);
  const value = getComputedStyle(probe).color;
  probe.remove();
  return value;
}

/** How each star is drawn: its fill, `none` for an outline, and its edge. */
function drawnStars(element: Element): { fill: string; edge: string }[] {
  return [...(element.shadowRoot?.querySelectorAll(".star-shape path") ?? [])].map((shape) => {
    const style = getComputedStyle(shape);
    return { fill: style.fill, edge: style.stroke };
  });
}

/** A 3 of 5 rating drawn in one system colour: 3 filled stars, then 2 outlined ones. */
function threeOfFive(color: string): { fill: string; edge: string }[] {
  const edge = systemColor(color);
  return [edge, edge, edge, "none", "none"].map((fill) => ({ fill, edge }));
}

describe("violet-data-grid-rating", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("emits input and change when a rating is selected", async () => {
    const element = await renderRating();
    const inputSpy = vi.fn();
    const changeSpy = vi.fn();

    element.addEventListener("input", inputSpy);
    element.addEventListener("change", changeSpy);

    element.selectRating(4);
    await Updates.next();

    expect(element.rating).toBe(4);
    expect(element.value).toBe("4");
    expect(inputSpy).toHaveBeenCalledTimes(1);
    expect(changeSpy).toHaveBeenCalledTimes(1);
  });

  it("clears the rating when the same star is clicked again", async () => {
    const element = await renderRating({
      rating: 3,
    });
    const star = element.shadowRoot?.querySelector<HTMLElement>('.star[data-index="3"]');

    if (!star) throw new Error("Expected a rendered star.");
    await userEvent.click(star);
    await Updates.next();

    expect(element.rating).toBeNull();
    expect(element.value).toBe("");
  });

  it("supports arrow keys, end, and delete on the control", async () => {
    const element = await renderRating({
      rating: 1,
    });
    const control = element.shadowRoot?.querySelector<HTMLElement>(".control");

    if (!control) throw new Error("Expected the rating control.");
    element.focus();
    expect(element.shadowRoot?.activeElement).toBe(control);

    await userEvent.keyboard("{ArrowRight}");
    await Updates.next();
    expect(element.rating).toBe(2);
    expect(control.getAttribute("aria-valuenow")).toBe("2");

    await userEvent.keyboard("{End}");
    await Updates.next();
    expect(element.rating).toBe(5);

    await userEvent.keyboard("{Delete}");
    await Updates.next();
    expect(element.rating).toBeNull();
    expect(control.getAttribute("aria-valuetext")).toBe("No rating, out of 5");
  });

  it("ignores selection changes in readonly mode", async () => {
    const element = await renderRating({
      rating: 4,
      readonly: true,
    });

    element.selectRating(2);
    await Updates.next();

    expect(element.rating).toBe(4);
    expect(element.shadowRoot?.querySelector(".control")?.getAttribute("role")).toBe("img");
    expect(element.shadowRoot?.querySelector(".control")?.getAttribute("aria-label")).toBe(
      "Quality rating: 4 of 5",
    );
    expect(element.shadowRoot?.querySelector("[tabindex]")).toBeNull();
  });

  it("honors readonly when it is provided as an attribute", async () => {
    document.body.innerHTML = "";

    const element = document.createElement("violet-data-grid-rating") as VioletDataGridRating;
    element.setAttribute("readonly", "");
    element.rating = 3;
    document.body.append(element);

    await customElements.whenDefined("violet-data-grid-rating");
    await Updates.next();

    expect(element.readonly).toBe(true);
    expect(element.shadowRoot?.querySelector(".control")?.getAttribute("role")).toBe("img");
  });

  it("preserves native Tab and Shift+Tab navigation and unhandled keys", async () => {
    const element = await renderRating();
    const before = document.createElement("button");
    const after = document.createElement("button");
    before.textContent = "Before rating";
    after.textContent = "After rating";
    document.body.prepend(before);
    document.body.append(after);
    element.focus();

    const control = element.shadowRoot?.querySelector<HTMLElement>(".control");
    if (!control) throw new Error("Expected the rating control.");
    const printable = new KeyboardEvent("keydown", {
      key: "a",
      bubbles: true,
      composed: true,
      cancelable: true,
    });
    control.dispatchEvent(printable);
    expect(printable.defaultPrevented).toBe(false);

    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(after);
    element.focus();
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    expect(document.activeElement).toBe(before);
    expect(element.rating).toBe(2);
  });

  it("updates readonly/disabled displays, labels, and scale reactively without emitting edits", async () => {
    const element = await renderRating({ rating: null });
    const changeSpy = vi.fn();
    element.addEventListener("change", changeSpy);
    expect(element.shadowRoot?.querySelector(".control")?.getAttribute("aria-valuenow")).toBe("0");

    element.readonly = true;
    element.rating = 4;
    element.setAttribute("aria-label", "Updated rating");
    await Updates.next();
    const display = element.shadowRoot?.querySelector<HTMLElement>(".control");
    expect(display?.getAttribute("role")).toBe("img");
    expect(display?.getAttribute("aria-label")).toBe("Updated rating: 4 of 5");
    expect(display?.hasAttribute("tabindex")).toBe(false);
    expect(element.shadowRoot?.querySelectorAll('.star[data-filled="true"]')).toHaveLength(4);
    expect(element.shadowRoot?.querySelectorAll('.star[aria-hidden="true"]')).toHaveLength(5);

    element.max = 3;
    await Updates.next();
    expect(element.rating).toBe(3);
    expect(display?.getAttribute("aria-label")).toBe("Updated rating: 3 of 3");
    expect(element.shadowRoot?.querySelectorAll(".star")).toHaveLength(3);

    element.readonly = false;
    element.disabled = true;
    await Updates.next();
    expect(element.shadowRoot?.querySelector(".control")?.getAttribute("aria-disabled")).toBe(
      "true",
    );
    element.selectRating(1);
    expect(element.rating).toBe(3);
    element.disabled = false;
    await Updates.next();
    expect(element.shadowRoot?.querySelector(".control")?.getAttribute("role")).toBe("slider");
    element.removeAttribute("aria-label");
    await Updates.next();
    expect(element.shadowRoot?.querySelector(".control")?.getAttribute("aria-label")).toBe(
      "Rating",
    );
    expect(changeSpy).not.toHaveBeenCalled();
  });

  it("reacts to readonly attribute removal and re-adding it", async () => {
    const element = await renderRating({ readonly: true });
    element.removeAttribute("readonly");
    await Updates.next();
    expect(element.shadowRoot?.querySelector(".control")?.getAttribute("role")).toBe("slider");
    element.setAttribute("readonly", "");
    await Updates.next();
    expect(element.shadowRoot?.querySelector(".control")?.getAttribute("role")).toBe("img");
  });

  it("ignores clicks on the rating summary even inside an ancestor with data-index", async () => {
    document.body.innerHTML = "";
    const row = document.createElement("div");
    row.dataset.index = "4";
    const element = document.createElement("violet-data-grid-rating") as VioletDataGridRating;
    element.max = 5;
    element.rating = 2;
    element.setAttribute("aria-label", "Quality rating");
    row.append(element);
    document.body.append(row);

    await customElements.whenDefined("violet-data-grid-rating");
    await Updates.next();

    const inputSpy = vi.fn();
    const changeSpy = vi.fn();
    element.addEventListener("input", inputSpy);
    element.addEventListener("change", changeSpy);

    const summary = element.shadowRoot?.querySelector<HTMLElement>(".summary");
    if (!summary) throw new Error("Expected a rendered rating summary.");
    await userEvent.click(summary);
    await Updates.next();

    expect(element.rating).toBe(2);
    expect(inputSpy).not.toHaveBeenCalled();
    expect(changeSpy).not.toHaveBeenCalled();

    const fourthStar = element.shadowRoot?.querySelector<HTMLElement>('.star[data-index="4"]');
    if (!fourthStar) throw new Error("Expected the fourth star.");
    await userEvent.click(fourthStar);
    await Updates.next();

    expect(element.rating).toBe(4);
    expect(inputSpy).toHaveBeenCalledTimes(1);
    expect(changeSpy).toHaveBeenCalledTimes(1);
  });
});

describe.runIf(server.browser === "chromium")(
  "violet-data-grid-rating under forced colours",
  () => {
    beforeEach(async () => {
      await emulateForcedColors(true);
      expect(matchMedia("(forced-colors: active)").matches).toBe(true);
    });

    afterEach(async () => {
      document.body.innerHTML = "";
      await emulateForcedColors(false);
    });

    it.each([
      ["editable", {}],
      ["read-only", { readonly: true }],
      ["disabled", { disabled: true }],
      ["read-only and disabled", { readonly: true, disabled: true }],
    ])("fills 3 stars and outlines 2 for a 3 of 5 %s rating", async (_state, overrides) => {
      const element = await renderRating({ rating: 3, ...overrides });

      expect(drawnStars(element)).toEqual(threeOfFive("CanvasText"));
    });

    it("keeps empty stars outlined while the pointer is over the control", async () => {
      const element = await renderRating({ rating: 3 });
      const star = element.shadowRoot?.querySelector<HTMLElement>('.star[data-index="5"]');
      if (!star) throw new Error("Expected a rendered star.");

      await userEvent.hover(star);

      expect(star.matches(".control:hover .star")).toBe(true);
      await vi.waitFor(() => expect(drawnStars(element)).toEqual(threeOfFive("CanvasText")));
    });

    it("draws keyboard focus as Canvas in a Highlight ring, so it shows on any row", async () => {
      const element = await renderRating({ rating: 3 });
      const control = element.shadowRoot?.querySelector(".control") as HTMLElement;

      await userEvent.tab();

      expect(control.matches(":focus-visible")).toBe(true);
      const style = getComputedStyle(control);
      expect(style.backgroundColor).toBe(systemColor("Canvas"));
      expect(style.outlineStyle).toBe("solid");
      expect(style.outlineColor).toBe(systemColor("Highlight"));
      expect(drawnStars(element)).toEqual(threeOfFive("CanvasText"));
    });

    it("draws the stars in the text colour of a selected row and of its current cell", async () => {
      const grid = document.createElement("violet-data-grid") as VioletDataGrid;
      Object.assign(grid, {
        columns: [
          {
            id: "display",
            label: "Display",
            width: "160px",
            cellTemplate: html`
              <violet-data-grid-rating readonly :rating="${() => 3}"></violet-data-grid-rating>
            `,
          },
          {
            id: "editor",
            label: "Editor",
            width: "160px",
            cellTemplate: html`
              <violet-data-grid-rating :rating="${() => 3}"></violet-data-grid-rating>
            `,
          },
        ],
        rows: [
          { id: "a", data: {} },
          { id: "b", data: {} },
        ],
        focusMode: "cell",
        selectionMode: "multiple",
        selectedRowIds: ["a"],
        virtualize: false,
      });
      document.body.append(grid);
      const ratings = await vi.waitFor(() => {
        const found = [
          ...(grid.shadowRoot?.querySelectorAll<HTMLElement>("violet-data-grid-rating") ?? []),
        ];
        expect(found).toHaveLength(4);
        return found.slice(0, 2);
      });

      for (const rating of ratings) {
        const cell = rating.closest("td") as HTMLElement;
        expect(getComputedStyle(cell).backgroundColor).toBe(systemColor("Highlight"));
        expect(drawnStars(rating)).toEqual(threeOfFive("HighlightText"));
      }

      // The editable form keeps those colours under the pointer.
      const editor = ratings[1] as HTMLElement;
      const control = editor.shadowRoot?.querySelector(".control") as HTMLElement;
      await userEvent.hover(control);
      expect(control.matches(":hover")).toBe(true);
      // Longer than the stars' colour transition, which would hide a wrong colour at its start.
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(drawnStars(editor)).toEqual(threeOfFive("HighlightText"));

      for (const rating of ratings) {
        const cell = rating.closest("td") as HTMLElement;
        // The cell's own padding, so the click sets no star.
        await userEvent.click(cell, { position: { x: 3, y: 3 } });
        await vi.waitFor(() => expect(cell.dataset.active).toBe("true"));
        expect(cell.closest("tr")?.dataset.selected).toBe("true");
        expect(getComputedStyle(cell).backgroundColor).toBe(systemColor("Canvas"));
        await vi.waitFor(() => expect(drawnStars(rating)).toEqual(threeOfFive("CanvasText")));
      }
    });
  },
);

describe("rating values", () => {
  it("normalizes scales and preserves empty serialization", () => {
    expect(normalizeRatingMax(Number.NaN)).toBe(5);
    expect(normalizeRatingMax(12)).toBe(10);
    expect(normalizeRatingMax(0)).toBe(1);
    expect(parseRatingValue(" ")).toBeNull();
    expect(parseRatingValue("invalid")).toBeNull();
    expect(parseRatingValue(-1)).toBeNull();
    expect(parseRatingValue(8, 3)).toBe(3);
    expect(parseRatingValue(2.6)).toBe(3);
    expect(serializeRatingValue(null)).toBe("");
    expect(serializeRatingValue(8, 3)).toBe("3");
  });
});
