import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { server, userEvent } from "vitest/browser";

import "../all";
import { emulateForcedColors, paintedColors, systemColor } from "../../test/forced-colors";

/** Each field with a bordered frame that takes `invalid`, the part that draws its edge, and the content inside it. */
const FIELDS: readonly [markup: string, edge: string, content: string][] = [
  ["<violet-text-field value='A'></violet-text-field>", ".control-frame", ".control"],
  ["<violet-text-area value='A'></violet-text-area>", ".control-frame", ".control"],
  [
    "<violet-select value='a'><violet-option value='a'>A</violet-option></violet-select>",
    ".trigger",
    ".value",
  ],
  [
    "<violet-combobox value='a'><violet-option value='a'>A</violet-option></violet-combobox>",
    ".control-frame",
    ".input",
  ],
  ["<violet-date-picker value='2027-01-01'></violet-date-picker>", ".control-frame", ".input"],
  ["<violet-time-picker value='09:30'></violet-time-picker>", ".control-frame", ".input"],
  ["<violet-checkbox>A</violet-checkbox>", ".box", ".checkmark"],
  ["<violet-checkbox checked>A</violet-checkbox>", ".box", ".checkmark"],
  ["<violet-color-picker value='#2c5e4b'></violet-color-picker>", ".trigger", ".trigger-copy"],
  ["<violet-date-range-picker></violet-date-range-picker>", ".trigger", ".segment"],
];

function part(host: Element, selector: string): Element {
  const element = host.shadowRoot?.querySelector(selector);
  if (!element) {
    throw new Error(`${host.localName} has no ${selector}`);
  }
  return element;
}

async function mount(markup: string): Promise<HTMLElement> {
  document.body.innerHTML = `<div style="position: absolute; inset: 20px auto auto 20px; inline-size: 240px">${markup}</div>`;
  const host = document.body.querySelector<HTMLElement>("div > *")!;
  await settled(host);
  return host;
}

/** Waits for the element to redraw and for its edge and focus transitions to end. */
async function settled(host: Element): Promise<void> {
  for (let frame = 0; frame < 3; frame += 1) {
    await new Promise(requestAnimationFrame);
  }
  await vi.waitFor(() =>
    expect(host.shadowRoot?.getAnimations().filter((a) => a.playState === "running")).toEqual([]),
  );
}

/** The colours painted along a pixel row of the top edge, between its rounded corners. */
async function topEdge(edge: Element, row = 0): Promise<Set<string>> {
  const colorAt = await paintedColors(edge);
  const y = (row + 0.5) / edge.getBoundingClientRect().height;
  return new Set(Array.from({ length: 60 }, (_, index) => colorAt(0.25 + index / 120, y)));
}

/** The gaps in a broken edge show the page, so the mark does not rest on a colour. */
function expectBroken(edge: Set<string>): void {
  expect(edge).toContain(systemColor("ButtonText"));
  expect(edge).toContain(systemColor("Canvas"));
}

/** The ring that shows keyboard focus, which fields draw as an outline or a shadow. */
function ring(edge: Element): string {
  const { outlineStyle, outlineWidth, outlineColor, outlineOffset, boxShadow } =
    getComputedStyle(edge);
  return [outlineStyle, outlineWidth, outlineColor, outlineOffset, boxShadow].join(" ");
}

function boxes(...elements: Element[]): unknown[] {
  return elements.map((element) => element.getBoundingClientRect().toJSON());
}

describe.runIf(server.browser === "chromium").each(["light", "dark"] as const)(
  "invalid fields under %s forced colours",
  (scheme) => {
    beforeEach(async () => {
      await emulateForcedColors(scheme);
      expect(matchMedia("(forced-colors: active)").matches).toBe(true);
    });

    afterEach(async () => {
      document.body.innerHTML = "";
      await emulateForcedColors("none");
    });

    it.each(FIELDS)("breaks the edge of %s without moving it", async (markup, edgeName, inner) => {
      const host = await mount(markup);
      const edge = part(host, edgeName);
      const valid = await topEdge(edge);
      const before = boxes(edge, part(host, inner));
      expect(valid.size).toBe(1);

      host.setAttribute("invalid", "");
      await settled(host);
      expectBroken(await topEdge(edge));
      expect(boxes(edge, part(host, inner))).toEqual(before);
    });

    it.each(FIELDS)("shows focus and the broken edge of %s together", async (markup, edgeName) => {
      const host = await mount(markup);
      const edge = part(host, edgeName);
      const resting = ring(edge);
      await userEvent.tab();
      await settled(host);
      const focused = ring(edge);
      expect(focused).not.toBe(resting);
      expect((await topEdge(edge)).size).toBe(1);

      host.setAttribute("invalid", "");
      await settled(host);
      expect(ring(edge)).toBe(focused);
      expectBroken(await topEdge(edge));
    });

    it.each(FIELDS)(
      "keeps %s broken and usable under the pointer",
      async (markup, edgeName, inner) => {
        const host = await mount(markup);
        const edge = part(host, edgeName);
        const { x, y, width, height } = part(host, inner).getBoundingClientRect();
        const hit = () => host.shadowRoot!.elementFromPoint(x + width / 2, y + height / 2);
        const target = hit();
        host.setAttribute("invalid", "");
        await userEvent.hover(host);
        await settled(host);
        expect(hit()).toBe(target);
        expectBroken(await topEdge(edge));
      },
    );

    it.each(FIELDS.filter(([markup]) => /select|combobox|date|color/.test(markup)))(
      "keeps the broken edge of %s while its panel is open",
      async (markup, edgeName) => {
        const host = await mount(markup);
        host.setAttribute("invalid", "");
        Object.assign(host, { open: true });
        await settled(host);
        expect(part(host, ".control-shell").matches(".open")).toBe(true);
        expectBroken(await topEdge(part(host, edgeName)));
      },
    );

    it.each(FIELDS)("leaves an unavailable %s as it is", async (markup, edgeName) => {
      const host = await mount(markup);
      const edge = part(host, edgeName);
      const disable = [() => host.setAttribute("disabled", "")];
      // The date range picker does not follow its fieldset.
      if (host.localName !== "violet-date-range-picker") {
        disable.push(() => {
          host.removeAttribute("disabled");
          const fieldset = document.createElement("fieldset");
          fieldset.disabled = true;
          host.replaceWith(fieldset);
          fieldset.append(host);
        });
      }
      for (const apply of disable) {
        apply();
        host.removeAttribute("invalid");
        await settled(host);
        // The unavailable outline is a double line, so a mark under it shows in the second row.
        const valid = await topEdge(edge, 1);
        host.setAttribute("invalid", "");
        await settled(host);
        expect(await topEdge(edge, 1)).toEqual(valid);
      }
    });

    it("leaves the grid's pill select, whose trigger draws no edge, as it is", async () => {
      const host = await mount("<violet-data-grid-pill-select></violet-data-grid-pill-select>");
      host.setAttribute("invalid", "");
      await settled(host);
      expect(getComputedStyle(part(host, ".trigger"), "::after").content).toBe("none");
    });
  },
);

describe("invalid fields in normal colours", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it.each(FIELDS)("adds only the edge colour to %s", async (markup, edgeName) => {
    const host = await mount(markup);
    const edge = part(host, edgeName);
    const read = () => {
      const { borderTopColor, ...rest } = Object.fromEntries(
        ["borderTopColor", "borderTopStyle", "borderTopWidth", "position", "boxShadow"].map(
          (name) => [name, getComputedStyle(edge)[name as "position"]],
        ),
      );
      return { borderTopColor, rest, after: getComputedStyle(edge, "::after").content };
    };
    const valid = read();
    host.setAttribute("invalid", "");
    await settled(host);
    const invalid = read();
    expect(invalid.borderTopColor).not.toBe(valid.borderTopColor);
    expect(invalid.rest).toEqual(valid.rest);
    expect(invalid.after).toBe("none");
  });
});
