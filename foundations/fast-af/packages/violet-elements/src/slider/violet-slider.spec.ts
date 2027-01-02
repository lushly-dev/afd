import { afterEach, describe, expect, it } from "vitest";
import { userEvent } from "vitest/browser";

import "./violet-slider.define";
import type { VioletSlider } from "./violet-slider";

/** Layout positions round to device pixels, so geometry is compared to within one pixel. */
function expectWithinPixel(actual: number, expected: number): void {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1);
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

async function renderSlider(
  options: {
    value?: string;
    min?: string;
    max?: string;
    step?: string;
    orientation?: "horizontal" | "vertical";
    invalid?: boolean;
    errorText?: string;
  } = {},
): Promise<VioletSlider> {
  document.body.innerHTML = "";

  const slider = document.createElement("violet-slider") as VioletSlider;
  slider.label = "Moisture threshold";
  slider.supportingText = "Adjust irrigation automation.";
  slider.value = options.value ?? "50";
  slider.min = options.min ?? "0";
  slider.max = options.max ?? "100";
  slider.step = options.step ?? "5";
  slider.orientation = options.orientation ?? "horizontal";
  slider.invalid = options.invalid ?? false;
  slider.errorText = options.errorText ?? "";

  document.body.append(slider);

  await customElements.whenDefined("violet-slider");
  await nextFrame();

  return slider;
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

describe("violet-slider", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("resets a moved slider to its first values", async () => {
    const form = document.createElement("form");
    const slider = document.createElement("violet-slider") as VioletSlider;
    slider.name = "level";
    slider.value = "30";
    form.append(slider);
    document.body.append(form);
    await nextFrame();
    slider.value = "60";
    await nextFrame();
    form.appendChild(slider);
    form.reset();
    await nextFrame();

    expect(form.checkValidity()).toBe(true);
    expect(slider.value).toBe("30");
    expect(slider.shadowRoot?.querySelectorAll("input")[0].value).toBe("30");
    expect(new FormData(form).get("level")).toBe("30");
  });

  it("normalizes programmatic values against min, max, and step", async () => {
    const slider = await renderSlider({
      value: "43",
      min: "10",
      max: "90",
      step: "10",
    });

    expect(slider.value).toBe("40");
    expect(slider.controlStyle).toContain("--_slider-percent");
  });

  it("keeps its fill and ticks in step with its value (Loam's renderer frame tests them under a strict CSP)", async () => {
    const slider = await renderSlider({ value: "30", min: "0", max: "100", step: "10" });
    slider.setAttribute("show-ticks", "");
    const shell = slider.shadowRoot?.querySelector(".control-shell") as HTMLElement;
    const ticks = slider.shadowRoot?.querySelector(".ticks") as HTMLElement;
    expect(shell.style.getPropertyValue("--_slider-percent")).toBe("30%");
    expect(ticks.style.backgroundImage).toContain("linear-gradient");
    slider.value = "70";
    expect(shell.style.getPropertyValue("--_slider-percent")).toBe("70%");
  });

  it("updates value from the native range input and emits commit state", async () => {
    const slider = await renderSlider();
    const input = slider.shadowRoot?.querySelector(
      'input[type="range"]',
    ) as HTMLInputElement | null;

    input!.value = "70";
    input?.dispatchEvent(new Event("input", { bubbles: true }));
    await nextFrame();

    expect(slider.value).toBe("70");

    input!.value = "80";
    input?.dispatchEvent(new Event("change", { bubbles: true }));
    await nextFrame();

    expect(slider.value).toBe("80");
  });

  it("wires vertical orientation and visible error semantics to the native input", async () => {
    const slider = await renderSlider({
      orientation: "vertical",
      invalid: true,
      errorText: "Keep moisture within the target band.",
    });

    const input = slider.shadowRoot?.querySelector(
      'input[type="range"]',
    ) as HTMLInputElement | null;

    expect(input?.getAttribute("aria-orientation")).toBe("vertical");
    expect(input?.getAttribute("aria-invalid")).toBe("true");
    expect(input?.ariaDescribedByElements).toEqual([
      slider.shadowRoot?.getElementById(slider.errorTextId),
    ]);
    expect(slider.shadowRoot?.getElementById(slider.supportingTextId)).toBeNull();
    expect(slider.shadowRoot?.getElementById(slider.errorTextId)?.getAttribute("role")).toBe(
      "alert",
    );
  });

  describe("in right-to-left", () => {
    async function renderRtl(
      value: string,
    ): Promise<{ slider: VioletSlider; input: HTMLInputElement }> {
      const slider = await renderSlider({ value });
      slider.setAttribute("dir", "rtl");
      await nextFrame();
      return { slider, input: slider.shadowRoot?.querySelector(".input") as HTMLInputElement };
    }

    it("moves the value in the visual direction of the arrow keys", async () => {
      const { slider, input } = await renderRtl("50");
      input.focus();

      await userEvent.keyboard("{ArrowRight}");
      expect(slider.value).toBe("45");

      await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");
      expect(slider.value).toBe("55");
    });

    it("mirrors the fill and centres the thumb on the value measured from the right", async () => {
      const { slider } = await renderRtl("25");
      const visual = slider.shadowRoot?.querySelector(".visual") as HTMLElement;
      const fill = slider.shadowRoot?.querySelector(".fill") as HTMLElement;
      const thumb = slider.shadowRoot?.querySelector(".thumb") as HTMLElement;
      const box = visual.getBoundingClientRect();
      const rail =
        (
          slider.shadowRoot?.querySelector(".rail") as HTMLElement | null
        )?.getBoundingClientRect() ?? new DOMRect();
      const thumbBox = thumb.getBoundingClientRect();

      expectWithinPixel(fill.getBoundingClientRect().right, rail.right);
      expectWithinPixel(fill.getBoundingClientRect().width, rail.width * 0.25);
      expectWithinPixel(thumbBox.left + thumbBox.width / 2, box.right - box.width * 0.25);
    });

    it("reads a pointer position from the right edge", async () => {
      const { slider, input } = await renderRtl("50");
      const rect = input.getBoundingClientRect();
      const pointer = {
        bubbles: true,
        composed: true,
        pointerId: 3,
        pointerType: "mouse",
        button: 0,
      };
      const clientX = rect.right - rect.width * 0.2;
      const clientY = rect.top + rect.height / 2;

      input.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, clientX, clientY }));
      document.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientX, clientY }));

      expect(slider.value).toBe("20");
    });
  });

  it("announces a pointer's change once and nothing for a press where the value already is", async () => {
    const slider = await renderSlider({ value: "50", step: "5" });
    const input = slider.shadowRoot?.querySelector("input") as HTMLInputElement;
    const events: string[] = [];
    for (const type of ["input", "change"]) {
      slider.addEventListener(type, (event) =>
        events.push(`${type}:${(event as CustomEvent).detail?.value}`),
      );
    }

    pointerAt(input, "pointerdown", 0.5);
    pointerAt(input, "pointermove", 0.5);
    pointerAt(input, "pointerup", 0.5);
    expect(events).toEqual([]);

    pointerAt(input, "pointerdown", 0.25);
    pointerAt(input, "pointermove", 0.26);
    pointerAt(input, "pointerup", 0.26);
    expect(events).toEqual(["input:25", "change:25"]);
  });

  it("commits nothing for a drag that removal cut off", async () => {
    const slider = await renderSlider({ value: "50", step: "5" });
    const input = slider.shadowRoot?.querySelector("input") as HTMLInputElement;
    const changes: string[] = [];
    slider.addEventListener("change", () => changes.push(slider.value));

    pointerAt(input, "pointerdown", 0.25);
    slider.remove();
    document.body.append(slider);
    await nextFrame();
    pointerAt(input, "pointerdown", 0.25);
    pointerAt(input, "pointerup", 0.25);

    expect(changes).toEqual([]);
  });

  it.each([
    { min: "0", max: "10", step: "4", value: "10", expected: "8" },
    { min: "0.5", max: "5.5", step: "1", value: "1.5", expected: "1.5" },
    { min: "10", max: "2", step: "1", value: "5", expected: "10" },
    { min: "0.1", max: "0.35", step: "0.1", value: "0.35", expected: "0.3" },
    { min: "0", max: "1", step: "0.1", value: "0.15", expected: "0.2" },
    { min: "0", max: "10", step: "0", value: "1.5", expected: "2" },
    { min: "0", max: "10", step: "-2", value: "1.5", expected: "2" },
    { min: "0", max: "10", step: "any", value: "1.5", expected: "1.5" },
  ])(
    "matches the native range input and form value for min=$min max=$max step=$step value=$value",
    async ({ min, max, step, value, expected }) => {
      const form = document.createElement("form");
      const slider = document.createElement("violet-slider") as VioletSlider;
      slider.name = "level";
      slider.min = min;
      slider.max = max;
      slider.step = step;
      slider.value = value;
      form.append(slider);
      document.body.append(form);
      await customElements.whenDefined("violet-slider");
      await nextFrame();

      const input = slider.shadowRoot?.querySelector('input[type="range"]') as HTMLInputElement;
      expect(slider.value).toBe(expected);
      expect(input.value).toBe(expected);
      expect(new FormData(form).get("level")).toBe(expected);

      // Re-normalizing an already-normalized value must be idempotent.
      slider.stepChanged();
      await nextFrame();
      expect(slider.value).toBe(expected);
      expect(input.value).toBe(expected);
      expect(new FormData(form).get("level")).toBe(expected);

      // Connected limit updates sync the native range input before the next render frame.
      slider.min = "0.5";
      slider.max = "5.5";
      slider.step = "1";
      slider.value = "1.5";
      expect(slider.value).toBe("1.5");
      expect(input.value).toBe("1.5");
      expect(new FormData(form).get("level")).toBe("1.5");
      await nextFrame();
      expect(slider.value).toBe("1.5");
      expect(input.value).toBe("1.5");
      expect(new FormData(form).get("level")).toBe("1.5");
    },
  );

  it("places ticks on reachable steps instead of dividing the range past the last step", async () => {
    const slider = await renderSlider({ min: "0", max: "10", step: "4", value: "8" });
    slider.setAttribute("show-ticks", "");
    await nextFrame();

    expect(slider.tickImage).toContain("40%");
    expect(slider.tickImage).toContain("80%");
    expect(slider.tickImage).not.toContain("100%");

    // Horizontal ticks mirror in RTL so asymmetric steps align with thumbs, while vertical stays unmirrored.
    const ticks = slider.shadowRoot?.querySelector(".ticks") as HTMLElement;
    slider.setAttribute("dir", "rtl");
    await nextFrame();
    expect(getComputedStyle(ticks).transform).toBe("matrix(-1, 0, 0, 1, 0, 0)");

    slider.orientation = "vertical";
    await nextFrame();
    expect(getComputedStyle(ticks).transform).toBe("none");

    // An exact decimal multiple (0.3 / 0.1 = 2.9999999999999996 in float) still reaches 100%.
    slider.orientation = "horizontal";
    slider.removeAttribute("dir");
    slider.min = "0";
    slider.max = "0.3";
    slider.step = "0.1";
    slider.value = "0.3";
    await nextFrame();
    expect(slider.value).toBe("0.3");
    expect(slider.tickImage).toContain("100%");
  });

  it.each(["fieldset", "slider"] as const)(
    "ends an active drag and clears pending change when disabled via %s",
    async (source) => {
      const form = document.createElement("form");
      const fieldset = document.createElement("fieldset");
      const slider = document.createElement("violet-slider") as VioletSlider;
      slider.name = "level";
      slider.min = "0";
      slider.max = "100";
      slider.step = "5";
      slider.value = "50";
      fieldset.append(slider);
      form.append(fieldset);
      document.body.append(form);
      await customElements.whenDefined("violet-slider");
      await nextFrame();

      const input = slider.shadowRoot?.querySelector("input") as HTMLInputElement;
      const events: string[] = [];
      for (const type of ["input", "change"]) {
        slider.addEventListener(type, (event) =>
          events.push(`${type}:${(event as CustomEvent).detail?.value}`),
        );
      }

      pointerAt(input, "pointerdown", 0.6);
      expect(slider.value).toBe("60");
      expect(events).toEqual(["input:60"]);

      if (source === "fieldset") {
        fieldset.disabled = true;
      } else {
        slider.disabled = true;
      }

      pointerAt(input, "pointermove", 1);
      pointerAt(input, "pointerup", 1);

      expect(slider.value).toBe("60");
      expect(input.value).toBe("60");
      expect(events).toEqual(["input:60"]);

      if (source === "fieldset") {
        fieldset.disabled = false;
      } else {
        slider.disabled = false;
      }
      await nextFrame();

      expect(new FormData(form).get("level")).toBe("60");

      // A click where the thumb already sits must not flush a stale change from the cut-off drag.
      pointerAt(input, "pointerdown", 0.6);
      pointerAt(input, "pointerup", 0.6);
      expect(events).toEqual(["input:60"]);
    },
  );

  it("does not start a drag if a focus listener disables the fieldset during pointerdown", async () => {
    const form = document.createElement("form");
    const fieldset = document.createElement("fieldset");
    const slider = document.createElement("violet-slider") as VioletSlider;
    slider.name = "level";
    slider.min = "0";
    slider.max = "100";
    slider.step = "5";
    slider.value = "20";
    fieldset.append(slider);
    form.append(fieldset);
    document.body.append(form);
    await customElements.whenDefined("violet-slider");
    await nextFrame();

    const input = slider.shadowRoot?.querySelector("input") as HTMLInputElement;
    const events: string[] = [];
    for (const type of ["input", "change"]) {
      slider.addEventListener(type, (event) =>
        events.push(`${type}:${(event as CustomEvent).detail?.value}`),
      );
    }
    input.addEventListener(
      "focus",
      () => {
        fieldset.disabled = true;
      },
      { once: true },
    );

    pointerAt(input, "pointerdown", 0.4);
    pointerAt(input, "pointermove", 0.8);
    pointerAt(input, "pointerup", 0.8);

    expect(slider.value).toBe("20");
    expect(input.value).toBe("20");
    expect(events).toEqual([]);

    fieldset.disabled = false;
    await nextFrame();
    expect(new FormData(form).get("level")).toBe("20");
    pointerAt(input, "pointerdown", 0.2);
    pointerAt(input, "pointerup", 0.2);
    expect(events).toEqual([]);
  });
});
