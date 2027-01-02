import { afterEach, describe, expect, it } from "vitest";
import { userEvent } from "vitest/browser";

import "./violet-range-slider.define";
import type { VioletRangeSlider } from "./violet-range-slider";

/** Layout positions round to device pixels, so geometry is compared to within one pixel. */
function expectWithinPixel(actual: number, expected: number): void {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1);
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

/** The text a thumb's aria-labelledby names, in order, as its accessible name is built. */
function thumbName(slider: VioletRangeSlider, thumb: "start" | "end"): string {
  const root = slider.shadowRoot as ShadowRoot;
  const input = root.querySelector(`.input-${thumb}`) as HTMLInputElement;
  expect(input.hasAttribute("aria-label")).toBe(false);
  return (input.getAttribute("aria-labelledby") ?? "")
    .split(" ")
    .map((id) => root.getElementById(id)?.textContent?.trim() ?? `missing #${id}`)
    .join(" ");
}

async function renderRangeSlider(markup: string): Promise<VioletRangeSlider> {
  document.body.innerHTML = markup;
  await customElements.whenDefined("violet-range-slider");
  await nextFrame();
  return document.querySelector("violet-range-slider") as VioletRangeSlider;
}

/** A primary pointer's press or release at a fraction of the input's width. */
function pointerAt(
  input: HTMLInputElement,
  type: "pointerdown" | "pointermove" | "pointerup",
  fraction: number,
): void {
  const rect = input.getBoundingClientRect();
  const init = {
    bubbles: true,
    composed: true,
    pointerId: 9,
    pointerType: "mouse",
    button: 0,
    clientX: rect.left + rect.width * fraction,
    clientY: rect.top + rect.height / 2,
  };
  (type === "pointerdown" ? input : document).dispatchEvent(new PointerEvent(type, init));
}

describe("violet-range-slider", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it.each([
    ["40", "70"],
    ["5", "10"], // The edited end is below the original start.
  ])("resets a moved range slider from %s–%s to its first values", async (start, end) => {
    const form = document.createElement("form");
    const slider = document.createElement("violet-range-slider") as VioletRangeSlider;
    slider.name = "level";
    slider.valueStart = "20";
    slider.valueEnd = "80";
    form.append(slider);
    document.body.append(form);
    await nextFrame();
    slider.valueStart = start;
    slider.valueEnd = end;
    await nextFrame();
    form.appendChild(slider);
    form.reset();
    await nextFrame();

    expect(form.checkValidity()).toBe(true);
    expect(slider.valueStart).toBe("20");
    expect(slider.shadowRoot?.querySelectorAll("input")[0].value).toBe("20");
    expect(new FormData(form).get("level-start")).toBe("20");
    expect(slider.valueEnd).toBe("80");
    expect(slider.shadowRoot?.querySelectorAll("input")[1].value).toBe("80");
    expect(new FormData(form).get("level-end")).toBe("80");
  });

  it("names each thumb with the visible label followed by its own label", async () => {
    const slider = await renderRangeSlider(
      `<violet-range-slider label="Price"></violet-range-slider>`,
    );
    expect(thumbName(slider, "start")).toBe("Price Minimum");
    expect(thumbName(slider, "end")).toBe("Price Maximum");

    slider.labelStart = "From";
    slider.labelEnd = "To";
    await nextFrame();
    expect(thumbName(slider, "start")).toBe("Price From");
    expect(thumbName(slider, "end")).toBe("Price To");
  });

  it("names each thumb by its own label when there is no visible label", async () => {
    const slider = await renderRangeSlider(`<violet-range-slider></violet-range-slider>`);
    expect(thumbName(slider, "start")).toBe("Minimum");
    expect(thumbName(slider, "end")).toBe("Maximum");
  });

  describe("in right-to-left", () => {
    async function renderRtl(): Promise<VioletRangeSlider> {
      return renderRangeSlider(
        `<div dir="rtl"><violet-range-slider label="Band" value-start="20" value-end="70" step="5"></violet-range-slider></div>`,
      );
    }

    function part(slider: VioletRangeSlider, selector: string): HTMLElement {
      return slider.shadowRoot?.querySelector(selector) as HTMLElement;
    }

    it("moves each thumb in the visual direction of the arrow keys", async () => {
      const slider = await renderRtl();

      part(slider, ".input-start").focus();
      await userEvent.keyboard("{ArrowLeft}");
      expect(slider.valueStart).toBe("25");

      part(slider, ".input-end").focus();
      await userEvent.keyboard("{ArrowRight}");
      expect(slider.valueEnd).toBe("65");
    });

    it("mirrors the fill and places the start thumb on the right", async () => {
      const slider = await renderRtl();
      const box = part(slider, ".visual").getBoundingClientRect();
      const centre = (element: HTMLElement) => {
        const rect = element.getBoundingClientRect();
        return rect.left + rect.width / 2;
      };

      expectWithinPixel(centre(part(slider, ".thumb-start")), box.right - box.width * 0.2);
      expectWithinPixel(centre(part(slider, ".thumb-end")), box.right - box.width * 0.7);
      const fill = part(slider, ".fill").getBoundingClientRect();
      expectWithinPixel(fill.right, box.right - box.width * 0.2);
      expectWithinPixel(fill.left, box.right - box.width * 0.7);
    });

    it("gives each thumb's input the half of the track its thumb is on", async () => {
      const slider = await renderRtl();
      const box = part(slider, ".control-shell").getBoundingClientRect();
      const y = box.top + box.height / 2;
      const hit = (ratioFromRight: number) =>
        slider.shadowRoot?.elementFromPoint(box.right - box.width * ratioFromRight, y);

      expect(hit(0.1)).toBe(part(slider, ".input-start"));
      expect(hit(0.9)).toBe(part(slider, ".input-end"));
    });

    it("reads a pointer position from the right edge", async () => {
      const slider = await renderRtl();
      const input = part(slider, ".input-start");
      const rect = input.getBoundingClientRect();
      const pointer = {
        bubbles: true,
        composed: true,
        pointerId: 5,
        pointerType: "mouse",
        button: 0,
      };
      const clientX = rect.right - rect.width * 0.1;
      const clientY = rect.top + rect.height / 2;

      input.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, clientX, clientY }));
      document.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientX, clientY }));

      expect(slider.valueStart).toBe("10");
    });
  });

  it("announces a thumb's pointer change once and nothing for a press where it already is", async () => {
    const slider = await renderRangeSlider(
      `<violet-range-slider value-start="25" value-end="75" step="5"></violet-range-slider>`,
    );
    const start = slider.shadowRoot?.querySelector(".input-start") as HTMLInputElement;
    const events: string[] = [];
    for (const type of ["input", "change"]) {
      slider.addEventListener(type, (event) => {
        const detail = (event as CustomEvent).detail;
        events.push(`${type}:${detail?.valueStart}-${detail?.valueEnd}`);
      });
    }

    pointerAt(start, "pointerdown", 0.25);
    pointerAt(start, "pointerup", 0.25);
    expect(events).toEqual([]);

    pointerAt(start, "pointerdown", 0.4);
    pointerAt(start, "pointermove", 0.41);
    pointerAt(start, "pointerup", 0.41);
    expect(events).toEqual(["input:40-75", "change:40-75"]);
  });

  it("keeps its fill and ticks in step with its values under a strict CSP", async () => {
    const defineUrl = new URL("./violet-range-slider.define.ts", import.meta.url).href;
    const frame = document.createElement("iframe");
    frame.style.width = "400px";
    frame.style.height = "200px";
    frame.srcdoc = [
      "<!doctype html>",
      "<html><head>",
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${window.location.origin}; style-src 'none'">`,
      "</head><body>",
      `<script type="module" src="${defineUrl}"></script>`,
      "</body></html>",
    ].join("");
    const loaded = new Promise<void>((resolve) =>
      frame.addEventListener("load", () => resolve(), { once: true }),
    );
    document.body.append(frame);
    await loaded;

    const frameDocument = frame.contentDocument!;
    const frameWindow = frame.contentWindow!;
    await frameWindow.customElements.whenDefined("violet-range-slider");
    const frameRaf = () =>
      new Promise<void>((resolve) => {
        frameWindow.requestAnimationFrame(() => resolve());
      });

    // Confirm the policy is live: an inline style attribute is refused and fires a violation event.
    const probeViolation = new Promise<SecurityPolicyViolationEvent>((resolve) => {
      frameDocument.addEventListener("securitypolicyviolation", resolve, { once: true });
    });
    const probe = frameDocument.createElement("div");
    probe.setAttribute("style", "--inline-probe: 1px");
    frameDocument.body.append(probe);
    await probeViolation;
    expect(frameWindow.getComputedStyle(probe).getPropertyValue("--inline-probe")).toBe("");
    probe.remove();

    const violations: string[] = [];
    frameDocument.addEventListener("securitypolicyviolation", (event) => {
      violations.push(event.violatedDirective);
    });

    frameDocument.body.innerHTML = `<violet-range-slider value-start="20" value-end="80" min="0" max="100" step="10" show-ticks></violet-range-slider>`;
    await frameRaf();

    const slider = frameDocument.querySelector("violet-range-slider") as VioletRangeSlider;
    const root = slider.shadowRoot as ShadowRoot;
    const shell = root.querySelector(".control-shell") as HTMLElement;
    const rail = root.querySelector(".rail") as HTMLElement;
    const fill = root.querySelector(".fill") as HTMLElement;
    const ticks = root.querySelector(".ticks") as HTMLElement;

    expect(shell.style.getPropertyValue("--_start-percent")).toBe("20%");
    expect(shell.style.getPropertyValue("--_end-percent")).toBe("80%");
    expect(shell.style.getPropertyValue("--_mid-percent")).toBe("50%");
    const railBox = rail.getBoundingClientRect();
    expect(railBox.width).toBeGreaterThan(0);
    const initialFill = fill.getBoundingClientRect();
    expectWithinPixel(initialFill.left, railBox.left + railBox.width * 0.2);
    expectWithinPixel(initialFill.right, railBox.left + railBox.width * 0.8);
    expect(frameWindow.getComputedStyle(ticks).backgroundImage).toContain("linear-gradient");

    slider.valueStart = "10";
    slider.valueEnd = "60";
    await frameRaf();
    expect(shell.style.getPropertyValue("--_start-percent")).toBe("10%");
    expect(shell.style.getPropertyValue("--_end-percent")).toBe("60%");
    expect(shell.style.getPropertyValue("--_mid-percent")).toBe("35%");
    const updatedFill = fill.getBoundingClientRect();
    expectWithinPixel(updatedFill.left, railBox.left + railBox.width * 0.1);
    expectWithinPixel(updatedFill.right, railBox.left + railBox.width * 0.6);

    slider.orientation = "vertical";
    await frameRaf();
    expect(frameWindow.getComputedStyle(ticks).backgroundImage).toContain("to top");
    // Drain queued violation tasks before asserting no CSP violations fired.
    await new Promise<void>((resolve) => {
      frameWindow.setTimeout(resolve, 0);
    });
    expect(violations).toEqual([]);
  });

  it.each([
    {
      min: "0",
      max: "10",
      step: "4",
      valueStart: "4",
      valueEnd: "10",
      expectedStart: "4",
      expectedEnd: "8",
    },
    {
      min: "0.5",
      max: "5.5",
      step: "1",
      valueStart: "1.5",
      valueEnd: "4.5",
      expectedStart: "1.5",
      expectedEnd: "4.5",
    },
    {
      min: "10",
      max: "2",
      step: "1",
      valueStart: "5",
      valueEnd: "8",
      expectedStart: "10",
      expectedEnd: "10",
    },
    {
      min: "0",
      max: "10",
      step: "0",
      valueStart: "1.5",
      valueEnd: "4.5",
      expectedStart: "2",
      expectedEnd: "5",
    },
    {
      min: "0",
      max: "10",
      step: "any",
      valueStart: "1.5",
      valueEnd: "4.5",
      expectedStart: "1.5",
      expectedEnd: "4.5",
    },
  ])(
    "matches native range inputs and form values for min=$min max=$max step=$step ($valueStart–$valueEnd)",
    async ({ min, max, step, valueStart, valueEnd, expectedStart, expectedEnd }) => {
      const form = document.createElement("form");
      const slider = document.createElement("violet-range-slider") as VioletRangeSlider;
      slider.name = "band";
      slider.min = min;
      slider.max = max;
      slider.step = step;
      slider.valueStart = valueStart;
      slider.valueEnd = valueEnd;
      form.append(slider);
      document.body.append(form);
      await customElements.whenDefined("violet-range-slider");
      await nextFrame();

      const inputStart = slider.shadowRoot?.querySelector(".input-start") as HTMLInputElement;
      const inputEnd = slider.shadowRoot?.querySelector(".input-end") as HTMLInputElement;
      const data = new FormData(form);

      expect(slider.valueStart).toBe(expectedStart);
      expect(slider.valueEnd).toBe(expectedEnd);
      expect(inputStart.value).toBe(expectedStart);
      expect(inputEnd.value).toBe(expectedEnd);
      expect(data.get("band-start")).toBe(expectedStart);
      expect(data.get("band-end")).toBe(expectedEnd);

      if (Number(max) <= Number(min)) {
        const fill = slider.shadowRoot?.querySelector(".fill") as HTMLElement;
        expect(slider.startPercent).toBe("0%");
        expect(slider.endPercent).toBe("0%");
        expect(fill.getBoundingClientRect().width).toBe(0);
      }

      // Connected limit updates sync both native inputs before the next render frame.
      slider.min = "0.5";
      slider.max = "5.5";
      slider.step = "1";
      slider.valueStart = "1.5";
      slider.valueEnd = "4.5";
      expect(slider.valueStart).toBe("1.5");
      expect(slider.valueEnd).toBe("4.5");
      expect(inputStart.value).toBe("1.5");
      expect(inputEnd.value).toBe("4.5");
      expect(new FormData(form).get("band-start")).toBe("1.5");
      expect(new FormData(form).get("band-end")).toBe("4.5");
      await nextFrame();
      expect(inputStart.value).toBe("1.5");
      expect(inputEnd.value).toBe("4.5");
    },
  );

  it("places ticks on reachable steps instead of dividing the range past the last step", async () => {
    const slider = await renderRangeSlider(
      `<violet-range-slider min="0" max="10" step="4" value-start="4" value-end="8" show-ticks></violet-range-slider>`,
    );

    expect(slider.tickImage).toContain("40%");
    expect(slider.tickImage).toContain("80%");
    expect(slider.tickImage).not.toContain("100%");

    const ticks = slider.shadowRoot?.querySelector(".ticks") as HTMLElement;
    slider.setAttribute("dir", "rtl");
    await nextFrame();
    expect(getComputedStyle(ticks).transform).toBe("matrix(-1, 0, 0, 1, 0, 0)");

    slider.orientation = "vertical";
    await nextFrame();
    expect(getComputedStyle(ticks).transform).toBe("none");
  });

  it.each(["fieldset", "slider"] as const)(
    "ends an active drag and clears pending change when disabled via %s",
    async (source) => {
      const form = document.createElement("form");
      const fieldset = document.createElement("fieldset");
      const slider = document.createElement("violet-range-slider") as VioletRangeSlider;
      slider.name = "band";
      slider.min = "0";
      slider.max = "100";
      slider.step = "5";
      slider.valueStart = "20";
      slider.valueEnd = "80";
      fieldset.append(slider);
      form.append(fieldset);
      document.body.append(form);
      await customElements.whenDefined("violet-range-slider");
      await nextFrame();

      const start = slider.shadowRoot?.querySelector(".input-start") as HTMLInputElement;
      const events: string[] = [];
      for (const type of ["input", "change"]) {
        slider.addEventListener(type, (event) => {
          const detail = (event as CustomEvent).detail;
          events.push(`${type}:${detail?.valueStart}-${detail?.valueEnd}`);
        });
      }

      pointerAt(start, "pointerdown", 0.4);
      expect(slider.valueStart).toBe("40");
      expect(events).toEqual(["input:40-80"]);

      if (source === "fieldset") {
        fieldset.disabled = true;
      } else {
        slider.disabled = true;
      }

      pointerAt(start, "pointermove", 0.7);
      pointerAt(start, "pointerup", 0.7);

      expect(slider.valueStart).toBe("40");
      expect(start.value).toBe("40");
      expect(events).toEqual(["input:40-80"]);

      if (source === "fieldset") {
        fieldset.disabled = false;
      } else {
        slider.disabled = false;
      }
      await nextFrame();

      const data = new FormData(form);
      expect(data.get("band-start")).toBe("40");
      expect(data.get("band-end")).toBe("80");

      // A click where the thumb already sits must not flush a stale change from the cut-off drag.
      pointerAt(start, "pointerdown", 0.4);
      pointerAt(start, "pointerup", 0.4);
      expect(events).toEqual(["input:40-80"]);
    },
  );

  it("does not start a drag if a focus listener disables the fieldset during pointerdown", async () => {
    const form = document.createElement("form");
    const fieldset = document.createElement("fieldset");
    const slider = document.createElement("violet-range-slider") as VioletRangeSlider;
    slider.name = "band";
    slider.min = "0";
    slider.max = "100";
    slider.step = "5";
    slider.valueStart = "20";
    slider.valueEnd = "80";
    fieldset.append(slider);
    form.append(fieldset);
    document.body.append(form);
    await customElements.whenDefined("violet-range-slider");
    await nextFrame();

    const start = slider.shadowRoot?.querySelector(".input-start") as HTMLInputElement;
    const events: string[] = [];
    for (const type of ["input", "change"]) {
      slider.addEventListener(type, (event) => {
        const detail = (event as CustomEvent).detail;
        events.push(`${type}:${detail?.valueStart}-${detail?.valueEnd}`);
      });
    }
    start.addEventListener(
      "focus",
      () => {
        fieldset.disabled = true;
      },
      { once: true },
    );

    pointerAt(start, "pointerdown", 0.4);
    pointerAt(start, "pointermove", 0.7);
    pointerAt(start, "pointerup", 0.7);

    expect(slider.valueStart).toBe("20");
    expect(start.value).toBe("20");
    expect(events).toEqual([]);

    fieldset.disabled = false;
    await nextFrame();
    expect(new FormData(form).get("band-start")).toBe("20");
    pointerAt(start, "pointerdown", 0.2);
    pointerAt(start, "pointerup", 0.2);
    expect(events).toEqual([]);
  });

  it("refreshes form keys when name changes or is removed while connected", async () => {
    const form = document.createElement("form");
    const slider = document.createElement("violet-range-slider") as VioletRangeSlider;
    slider.name = "price";
    slider.min = "0";
    slider.max = "100";
    slider.valueStart = "20";
    slider.valueEnd = "80";
    form.append(slider);
    document.body.append(form);
    await customElements.whenDefined("violet-range-slider");
    await nextFrame();

    expect(Array.from(new FormData(form).entries())).toEqual([
      ["price-start", "20"],
      ["price-end", "80"],
    ]);

    slider.name = "budget";
    expect(Array.from(new FormData(form).entries())).toEqual([
      ["budget-start", "20"],
      ["budget-end", "80"],
    ]);

    slider.setAttribute("name", "cost");
    expect(Array.from(new FormData(form).entries())).toEqual([
      ["cost-start", "20"],
      ["cost-end", "80"],
    ]);

    slider.removeAttribute("name");
    expect(Array.from(new FormData(form).entries())).toEqual([
      ["range-start", "20"],
      ["range-end", "80"],
    ]);

    slider.name = "limit";
    slider.name = "";
    expect(Array.from(new FormData(form).entries())).toEqual([
      ["range-start", "20"],
      ["range-end", "80"],
    ]);
  });
});
