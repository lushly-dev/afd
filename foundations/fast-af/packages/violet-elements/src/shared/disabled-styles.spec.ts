import { afterEach, describe, expect, it } from "vitest";
import { cdp, server } from "vitest/browser";

import "../all";

const FADE = 0.55;

/**
 * Each unavailable control, the parts that fade, and the parts that must not: those that draw a
 * focus ring or hold a popup or message.
 */
const CONTROLS: readonly [markup: string, faded: string[], solid: string[]][] = [
  ["<violet-button disabled>A</violet-button>", [".label"], [".control"]],
  ["<violet-icon-button disabled label='A'>+</violet-icon-button>", [".icon"], [".control"]],
  ["<violet-menu-item disabled>A</violet-menu-item>", [".label"], [".control"]],
  ["<violet-option disabled>A</violet-option>", [".label"], [".control", ".description"]],
  [
    "<violet-accordion-item disabled>A</violet-accordion-item>",
    [".heading-content", ".indicator"],
    [".trigger", ".panel"],
  ],
  ["<violet-tab disabled>A</violet-tab>", [".label"], [".surface"]],
  [
    "<violet-tab disabled aria-selected='true' data-appearance='closed'>A</violet-tab>",
    [".label", ".indicator"],
    [".surface"],
  ],
  ["<violet-tree-item disabled>A</violet-tree-item>", [".label", ".meta"], [".row", ".group"]],
  ["<violet-segment disabled>A</violet-segment>", [".button"], []],
  [
    "<violet-pagination disabled page-count='20'></violet-pagination>",
    [".button", ".ellipsis"],
    [],
  ],
  ["<violet-calendar disabled></violet-calendar>", [".nav", ".day-button"], [".root"]],
  [
    "<violet-text-field disabled supporting-text='A'></violet-text-field>",
    [".control"],
    [".control-frame", ".supporting"],
  ],
  [
    "<violet-text-area disabled supporting-text='A'></violet-text-area>",
    [".control"],
    [".control-frame", ".supporting"],
  ],
  ["<violet-select disabled></violet-select>", [".value", ".caret"], [".trigger", ".panel"]],
  [
    "<violet-combobox disabled></violet-combobox>",
    [".input", ".caret"],
    [".control-frame", ".panel"],
  ],
  [
    "<violet-date-picker disabled></violet-date-picker>",
    [".input", ".toggle", ".icon"],
    [".control-frame", ".panel"],
  ],
  [
    "<violet-date-range-picker disabled></violet-date-range-picker>",
    [".segment", ".icon"],
    [".trigger", ".panel"],
  ],
  ["<violet-time-picker disabled></violet-time-picker>", [".input", ".icon"], [".control-frame"]],
  [
    "<violet-color-picker disabled></violet-color-picker>",
    [".trigger-copy", ".trigger-icon"],
    [".trigger", ".control-shell"],
  ],
  [
    "<violet-file-upload disabled appearance='dropzone'></violet-file-upload>",
    [".leading-icon", ".dropzone-title"],
    [".surface", ".dropzone-message", ".browse-button"],
  ],
  [
    "<violet-file-upload disabled appearance='button'></violet-file-upload>",
    [],
    [".surface", ".trigger-copy", ".summary", ".browse-button"],
  ],
  ["<violet-checkbox disabled>A</violet-checkbox>", [".box", ".label"], [".supporting"]],
  [
    "<violet-checkbox aria-disabled='true'>A</violet-checkbox>",
    [".box", ".label"],
    [".control-shell", ".supporting"],
  ],
  ["<violet-radio disabled>A</violet-radio>", [".control", ".label"], [".supporting"]],
  ["<violet-switch disabled>A</violet-switch>", [".track", ".label"], [".supporting"]],
  ["<violet-slider disabled></violet-slider>", [".rail", ".thumb"], [".control-shell"]],
  ["<violet-range-slider disabled></violet-range-slider>", [".rail", ".thumb"], [".control-shell"]],
  ["<violet-data-grid-rating disabled></violet-data-grid-rating>", [".star"], [".control"]],
  ...["attachment-cell", "multi-picker", "persona-picker", "reference-picker"].map(
    (name): [string, string[], string[]] => [
      `<violet-data-grid-${name} disabled></violet-data-grid-${name}>`,
      [".selection"],
      [".trigger"],
    ],
  ),
];

async function mount(markup: string): Promise<HTMLElement> {
  document.body.innerHTML = markup;
  for (let frame = 0; frame < 3; frame += 1) {
    await new Promise(requestAnimationFrame);
  }
  return document.body.firstElementChild as HTMLElement;
}

function part(host: Element, selector: string): Element {
  const element = host.shadowRoot?.querySelector(selector);
  if (!element) {
    throw new Error(`${host.localName} has no ${selector}`);
  }
  return element;
}

/** What is left of an element's colour after its own opacity and that of everything around it. */
function shown(element: Element): number {
  let opacity = 1;
  for (let node: Element | null = element; node; ) {
    opacity *= Number(getComputedStyle(node).opacity);
    const root = node.getRootNode();
    node =
      node.assignedSlot ?? node.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
  }
  return opacity;
}

async function emulateForcedColors(active: boolean): Promise<void> {
  const session = cdp() as unknown as { send(method: string, params: object): Promise<unknown> };
  await session.send("Emulation.setEmulatedMedia", {
    features: [{ name: "forced-colors", value: active ? "active" : "none" }],
  });
}

describe("unavailable controls", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it.each(CONTROLS)(
    "fades the content of %s once and nothing else",
    async (markup, faded, solid) => {
      const host = await mount(markup);
      for (const selector of faded) {
        expect(shown(part(host, selector)), selector).toBeCloseTo(FADE);
      }
      for (const selector of solid) {
        expect(shown(part(host, selector)), selector).toBe(1);
      }
      for (const element of host.shadowRoot!.querySelectorAll("*")) {
        expect(getComputedStyle(element).backgroundImage).not.toContain(
          "repeating-linear-gradient",
        );
      }
    },
  );

  it("fades an unavailable option in an unavailable list once", async () => {
    const list = await mount(`<violet-listbox disabled>
      <violet-option>A</violet-option><violet-option disabled>B</violet-option>
      <violet-option-group disabled label="C"><violet-option>D</violet-option></violet-option-group>
    </violet-listbox>`);
    for (const option of list.querySelectorAll("violet-option")) {
      expect(shown(part(option, ".label")), option.textContent!).toBeCloseTo(FADE);
    }
    const group = list.querySelector("violet-option-group")!;
    expect(shown(part(group, ".label")), "a group's heading is not a control").toBe(1);

    list.removeAttribute("disabled");
    await new Promise(requestAnimationFrame);
    const [a, b, d] = list.querySelectorAll("violet-option");
    expect(shown(part(a, ".label"))).toBe(1);
    for (const host of [b, d]) {
      expect(shown(part(host, ".label")), host.textContent!).toBeCloseTo(FADE);
    }
  });

  it("fades slotted icons, and keeps a tree leaf's toggle hidden", async () => {
    for (const [tag, slot] of [
      ["text-field", "before"],
      ["text-area", "before"],
      ["button", "before"],
      ["menu-item", "after"],
      ["tree-item", "start"],
    ]) {
      const host = await mount(`<violet-${tag} disabled><i slot="${slot}">i</i></violet-${tag}>`);
      expect(shown(host.querySelector("i")!), tag).toBeCloseTo(FADE);
    }
    const leaf = await mount("<violet-tree-item disabled>A</violet-tree-item>");
    expect(shown(part(leaf, ".toggle"))).toBe(0);
  });

  it("keeps the current page solid in a pager that is available", async () => {
    const pager = await mount("<violet-pagination page-count='3'></violet-pagination>");
    expect(shown(part(pager, "[aria-current=page]"))).toBe(1);
    expect(shown(part(pager, ".button[disabled]:not([aria-current])"))).toBeCloseTo(FADE);
    pager.setAttribute("disabled", "");
    await new Promise(requestAnimationFrame);
    expect(shown(part(pager, "[aria-current=page]"))).toBeCloseTo(FADE);
  });

  it("fades an unavailable file explorer row's content, not the row", async () => {
    const explorer = await mount("<violet-file-explorer></violet-file-explorer>");
    Object.assign(explorer, {
      items: [{ id: "a", name: "a.env", kind: "file", meta: "Restricted", disabled: true }],
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    for (const selector of [".row-icon", ".name", ".meta"]) {
      expect(shown(part(explorer, `.row[aria-disabled] ${selector}`)), selector).toBeCloseTo(FADE);
    }
    expect(shown(part(explorer, ".row[aria-disabled]"))).toBe(1);
  });

  it("fades a data grid's unavailable fill actions", async () => {
    const grid = await mount("<violet-data-grid></violet-data-grid>");
    const action = document.createElement("button");
    action.className = "fill-action";
    action.disabled = true;
    grid.shadowRoot!.append(action);
    expect(shown(action)).toBeCloseTo(FADE);
  });

  it.each(["button", "checkbox", "switch"])(
    "draws no ring on a faded %s disabled while it has focus",
    async (name) => {
      const host = await mount(`<violet-${name}>A</violet-${name}>`);
      const control = part(host, "button, input") as HTMLElement;
      control.focus({ focusVisible: true } as FocusOptions);
      expect(control.matches(":focus-visible")).toBe(true);
      host.setAttribute("disabled", "");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(control.matches(":focus-visible")).toBe(false);
    },
  );

  it.each([
    ["radio", "disabled", ":host", ".control"],
    ["checkbox", "aria-disabled", ".input", ".box"],
  ])(
    "keeps the ring of a %s made %s while it has focus solid",
    async (name, attribute, focused, markSelector) => {
      const host = await mount(`<violet-${name}>A</violet-${name}>`);
      const control = focused === ":host" ? host : (part(host, focused) as HTMLElement);
      control.focus({ focusVisible: true } as FocusOptions);
      host.setAttribute(attribute, "true");
      await new Promise(requestAnimationFrame);
      expect(control.matches(":focus-visible")).toBe(true);
      for (const selector of [markSelector, ".label"]) {
        expect(shown(part(host, selector)), selector).toBeCloseTo(FADE);
      }
      expect(getComputedStyle(part(host, markSelector)).boxShadow).toBe("none");
      const shell = part(host, ".control-shell");
      const ring = getComputedStyle(shell, "::before");
      expect(shown(shell) * Number(ring.opacity)).toBe(1);
      expect(ring.boxShadow).not.toBe("none");
      const mark = part(host, markSelector).getBoundingClientRect();
      const frame = shell.getBoundingClientRect();
      const ringAt = [ring.left, ring.top, ring.width, ring.height].map(Number.parseFloat);
      const markAt = [mark.left - frame.left, mark.top - frame.top, mark.width, mark.height];
      for (const [index, value] of ringAt.entries()) {
        expect(value).toBeCloseTo(markAt[index], 0);
      }
    },
  );

  it.each(["", "rtl"])(
    "sizes an inline checkbox's ring to its mark, not its label %s",
    async (dir) => {
      const checkbox = await mount(
        `<violet-checkbox inline dir="${dir}">Water the tomatoes</violet-checkbox>`,
      );
      (part(checkbox, ".input") as HTMLElement).focus({ focusVisible: true } as FocusOptions);
      const shell = part(checkbox, ".control-shell");
      const frame = shell.getBoundingClientRect();
      const mark = part(checkbox, ".box").getBoundingClientRect();
      expect(frame.width, "the label widens the shell").toBeGreaterThan(mark.width * 2);
      const ring = getComputedStyle(shell, "::before");
      expect(ring.boxShadow).not.toBe("none");
      const ringAt = [ring.left, ring.top, ring.width, ring.height].map(Number.parseFloat);
      const markAt = [mark.left - frame.left, mark.top - frame.top, mark.width, mark.height];
      for (const [index, value] of ringAt.entries()) {
        expect(value).toBeCloseTo(markAt[index], 0);
      }
    },
  );

  if (server.browser === "chromium") {
    it("leaves the state to system colours in forced colours", async () => {
      await emulateForcedColors(true);
      try {
        for (const [markup, faded] of CONTROLS) {
          const host = await mount(markup);
          for (const selector of faded) {
            expect(shown(part(host, selector)), `${markup} ${selector}`).toBe(1);
          }
        }
      } finally {
        await emulateForcedColors(false);
      }
    });
  }
});
