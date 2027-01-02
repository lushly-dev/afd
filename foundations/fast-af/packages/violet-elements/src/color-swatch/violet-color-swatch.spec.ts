import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from "vitest";
import { server } from "vitest/browser";

import { emulateForcedColors, paintedColors, systemColor } from "../../test/forced-colors";
import "./violet-color-swatch.define";
// Type the checks below through the public entries consumers import: the package root
// (`@lushly-dev/violet-elements`) and the `./color-swatch` subpath built from this module.
import type { VioletColorSwatchSize as RootVioletColorSwatchSize } from "../index";
import type { VioletColorSwatch, VioletColorSwatchSize } from "./violet-color-swatch";

async function nextFrame(): Promise<void> {
  await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
}

async function renderSwatch(): Promise<VioletColorSwatch> {
  document.body.innerHTML = "";
  const swatch = document.createElement("violet-color-swatch") as VioletColorSwatch;
  document.body.append(swatch);
  await customElements.whenDefined("violet-color-swatch");
  await nextFrame();
  return swatch;
}

function swatchWidth(swatch: VioletColorSwatch): string {
  const surface = swatch.shadowRoot?.querySelector<HTMLElement>(".swatch");
  return surface ? getComputedStyle(surface).inlineSize : "";
}

describe("violet-color-swatch", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("normalizes shorthand hex colors", async () => {
    const swatch = await renderSwatch();
    swatch.value = "#abc";
    await nextFrame();

    expect(swatch.normalizedValue).toBe("#aabbcc");
  });

  it("uses the provided label for non-decorative output", async () => {
    const swatch = await renderSwatch();
    swatch.value = "#2c5e4b";
    swatch.label = "Mint ink";
    await nextFrame();

    const surface = swatch.shadowRoot?.querySelector(".swatch");
    expect(surface?.getAttribute("aria-label")).toBe("Mint ink");
  });

  // #5200 narrowed the exported union to sm/md/lg while the styles kept the legacy names (#5311).
  it("types all six size names, legacy ones deprecated, and nothing else", () => {
    type SixNames = "sm" | "md" | "lg" | "compact" | "natural" | "comfortable";
    expectTypeOf<VioletColorSwatchSize>().toEqualTypeOf<SixNames>();
    expectTypeOf<RootVioletColorSwatchSize>().toEqualTypeOf<SixNames>();

    const sizes: RootVioletColorSwatchSize[] = [
      "sm",
      "md",
      "lg",
      "compact",
      "natural",
      "comfortable",
    ];
    const assign = (swatch: VioletColorSwatch) => {
      for (const size of sizes) {
        swatch.size = size;
      }
      // @ts-expect-error unsupported sizes stay rejected
      swatch.size = "xl";
      // @ts-expect-error unsupported sizes stay rejected
      swatch.size = "Compact";
      // @ts-expect-error unsupported sizes stay rejected
      swatch.size = "";
    };
    expect(typeof assign).toBe("function");
  });

  it("renders each legacy size like its T-shirt equivalent through the property and the attribute", async () => {
    const pairs = [
      ["compact", "sm", "16px"],
      ["natural", "md", "20px"],
      ["comfortable", "lg", "24px"],
    ] as const satisfies readonly (readonly [
      VioletColorSwatchSize,
      VioletColorSwatchSize,
      string,
    ])[];

    for (const [legacy, tshirt, width] of pairs) {
      const swatch = await renderSwatch();

      swatch.size = tshirt;
      await nextFrame();
      expect(swatch.getAttribute("size")).toBe(tshirt);
      expect(swatchWidth(swatch)).toBe(width);

      // Property write: kept as given and reflected unchanged.
      swatch.size = legacy;
      await nextFrame();
      expect(swatch.size).toBe(legacy);
      expect(swatch.getAttribute("size")).toBe(legacy);
      expect(swatchWidth(swatch)).toBe(width);

      // Attribute write: read back as given.
      swatch.setAttribute("size", tshirt);
      await nextFrame();
      swatch.setAttribute("size", legacy);
      await nextFrame();
      expect(swatch.size).toBe(legacy);
      expect(swatchWidth(swatch)).toBe(width);
    }
  });

  it("defaults to md", async () => {
    const swatch = await renderSwatch();

    expect(swatch.size).toBe("md");
    expect(swatch.getAttribute("size")).toBe("md");
    expect(swatchWidth(swatch)).toBe("20px");
  });

  it("enters the empty state without throwing when the value attribute is removed (#6741)", async () => {
    const swatch = await renderSwatch();
    swatch.setAttribute("value", "#146ba0");
    await nextFrame();

    expect(() => swatch.removeAttribute("value")).not.toThrow();
    await nextFrame();

    expect(swatch.normalizedValue).toBe("");
    expect(swatch.ariaLabel).toBe("No color selected");
    const surface = swatch.shadowRoot?.querySelector<HTMLElement>(".swatch");
    expect(surface?.getAttribute("aria-label")).toBe("No color selected");
    expect(surface?.style.getPropertyValue("--_swatch-color").trim()).toBe("transparent");
  });

  it("normalizes a removed value attribute to an empty string (#6741)", async () => {
    const swatch = await renderSwatch();
    swatch.setAttribute("value", "#146ba0");
    await nextFrame();

    swatch.removeAttribute("value");
    await nextFrame();

    expect(swatch.value).toBe("");
    expect(swatch.hasAttribute("value")).toBe(false);
  });

  it("fills a chosen color solidly with no checkerboard and keeps the checkerboard when empty (#6741)", async () => {
    const swatch = await renderSwatch();
    swatch.size = "lg";

    for (const [value, painted] of [
      ["#c42a1a", "rgb(196, 42, 26)"],
      ["#ffffff", "rgb(255, 255, 255)"],
    ]) {
      swatch.value = value;
      await nextFrame();

      const filledAt = await paintedColors(swatch);
      const filledSamples = [
        filledAt(0.25, 0.25),
        filledAt(0.5, 0.25),
        filledAt(0.75, 0.25),
        filledAt(0.25, 0.5),
        filledAt(0.5, 0.5),
        filledAt(0.75, 0.75),
      ];
      expect(filledSamples).toEqual(Array(filledSamples.length).fill(painted));
    }

    swatch.value = "";
    await nextFrame();
    const emptyAt = await paintedColors(swatch);
    const emptySamples = new Set([
      emptyAt(0.25, 0.25),
      emptyAt(0.5, 0.25),
      emptyAt(0.75, 0.25),
      emptyAt(0.25, 0.5),
      emptyAt(0.5, 0.5),
      emptyAt(0.75, 0.75),
    ]);
    expect(emptySamples.size).toBe(2);
  });
});

describe.runIf(server.browser === "chromium").each(["light", "dark"] as const)(
  "violet-color-swatch under %s forced colours",
  (scheme) => {
    beforeEach(async () => {
      await emulateForcedColors(scheme);
      expect(matchMedia("(forced-colors: active)").matches).toBe(true);
    });

    afterEach(async () => {
      document.body.innerHTML = "";
      await emulateForcedColors("none");
    });

    it("paints its value inside an edge that shows on the page", async () => {
      const swatch = await renderSwatch();

      // The last two match the page in one scheme each, where only the edge shows the swatch.
      for (const [value, painted] of [
        ["#c42a1a", "rgb(196, 42, 26)"],
        ["#ffffff", "rgb(255, 255, 255)"],
        ["#000000", "rgb(0, 0, 0)"],
      ]) {
        swatch.value = value;
        await nextFrame();
        const colorAt = await paintedColors(swatch);
        expect([colorAt(0.3, 0.3), colorAt(0.5, 0.5), colorAt(0.7, 0.3)]).toEqual([
          painted,
          painted,
          painted,
        ]);
        expect(colorAt(0.5, 0)).toBe(systemColor("CanvasText"));
      }
    });

    it("shows a checkerboard, not a color, without a value", async () => {
      const swatch = await renderSwatch();
      const colorAt = await paintedColors(swatch);

      const squares = new Set([colorAt(0.3, 0.3), colorAt(0.7, 0.3), colorAt(0.3, 0.7)]);
      expect(squares).toContain(systemColor("Canvas"));
      expect(squares.size).toBe(2);
    });
  },
);
