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
});
