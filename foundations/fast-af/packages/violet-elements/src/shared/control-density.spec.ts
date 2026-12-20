import { afterEach, describe, expect, it } from "vitest";

import "../badge/violet-badge.define";
import "../card/violet-card.define";
import "../color-picker/violet-color-picker.define";
import "../color-swatch/violet-color-swatch.define";
import "../data-grid/violet-data-grid-attachment-cell.define";
import "../date-picker/violet-date-picker.define";
import "../date-range-picker/violet-date-range-picker.define";
import "../dialog/violet-dialog.define";
import "../file-upload/violet-file-upload.define";
import "../persona/violet-persona.define";
import "../skeleton/violet-skeleton.define";
import "../spinner/violet-spinner.define";
import "../time-picker/violet-time-picker.define";

import type { VioletColorPicker } from "../color-picker/violet-color-picker";
import type { VioletColorSwatch } from "../color-swatch/violet-color-swatch";
import type { VioletDataGridAttachmentCell } from "../data-grid/violet-data-grid-attachment-cell";

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

type DensityValue = "compact" | "natural" | "comfortable";

type DensityControlElement = HTMLElement & {
  density: DensityValue;
  size: DensityValue;
};

const DENSITY_CONTROLS = [
  { tag: "violet-date-picker", label: "Planting date" },
  { tag: "violet-time-picker", label: "Start time" },
  { tag: "violet-date-range-picker", label: "Harvest window" },
  { tag: "violet-file-upload", label: "Field maps" },
  { tag: "violet-color-picker", label: "Accent color" },
] as const;

const EXPECTED_TARGET_PX: Record<DensityValue, string> = {
  compact: "24px",
  natural: "32px",
  comfortable: "44px",
};

const EXPECTED_LABEL_PX: Record<DensityValue, string> = {
  compact: "12px",
  natural: "13px",
  comfortable: "13px",
};

function readEffectiveTargetSize(host: HTMLElement): string {
  const probe = host.shadowRoot?.querySelector<HTMLElement>(".field") ?? host;
  return getComputedStyle(probe).getPropertyValue("--_target-size").trim();
}

function readTargetSize(host: HTMLElement): string {
  const probe = host.shadowRoot?.querySelector<HTMLElement>(".field") ?? host;
  return getComputedStyle(probe).getPropertyValue("--violet-target-size").trim();
}

function readLabelFontSize(host: HTMLElement): string {
  const label = host.shadowRoot?.querySelector<HTMLElement>(".label");
  if (!label) {
    throw new Error(`Expected .label inside ${host.tagName.toLowerCase()}`);
  }
  return getComputedStyle(label).fontSize;
}

describe("control density and legacy size compatibility (#2120)", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  for (const { tag, label } of DENSITY_CONTROLS) {
    it(`${tag} supports compact, natural and comfortable via canonical density and legacy size`, async () => {
      await customElements.whenDefined(tag);

      // Default element starts at natural (32px on fine pointer) and stamps neither density nor
      // legacy size attributes.
      document.body.innerHTML = `<${tag} label="${label}"></${tag}>`;
      const defaultHost = document.querySelector(tag) as DensityControlElement;
      await nextFrame();
      expect(defaultHost.density).toBe("natural");
      expect(defaultHost.size).toBe("natural");
      expect(defaultHost.hasAttribute("density")).toBe(false);
      expect(defaultHost.hasAttribute("size")).toBe(false);
      expect(readEffectiveTargetSize(defaultHost)).toBe("32px");

      // Canonical `density` attribute and legacy `size` attribute produce identical sizing and typography.
      for (const value of ["compact", "natural", "comfortable"] as const) {
        document.body.innerHTML = `
          <${tag} id="canonical" label="${label}" density="${value}"></${tag}>
          <${tag} id="legacy" label="${label}" size="${value}"></${tag}>
        `;
        const canonical = document.getElementById("canonical") as DensityControlElement;
        const legacy = document.getElementById("legacy") as DensityControlElement;
        await nextFrame();

        expect(canonical.density).toBe(value);
        expect(canonical.size).toBe(value);
        expect(canonical.getAttribute("density")).toBe(value);
        expect(canonical.hasAttribute("size")).toBe(false);
        expect(readTargetSize(canonical)).toBe(EXPECTED_TARGET_PX[value]);
        expect(readLabelFontSize(canonical)).toBe(EXPECTED_LABEL_PX[value]);

        // Measure the hit target, not just the density token. Extra copy belongs below it.
        for (const host of [canonical, legacy]) {
          const root = host.shadowRoot!;
          const control = root.querySelector(".control-frame, .trigger, .browse-button")!;
          const bounds = control.getBoundingClientRect();
          expect(bounds.height).toBe(parseFloat(EXPECTED_TARGET_PX[value]));
          if (tag === "violet-file-upload" || tag === "violet-color-picker") {
            const detail = root.querySelector(".trigger-meta, .button-copy")!;
            const shell = root.querySelector(".surface, .control-shell")!;
            expect(bounds.top).toBe(shell.getBoundingClientRect().top);
            expect(detail.getBoundingClientRect().top).toBeGreaterThanOrEqual(bounds.bottom);
          }
        }

        expect(legacy.size).toBe(value);
        expect(legacy.density).toBe(value);
        expect(legacy.getAttribute("size")).toBe(value);
        expect(legacy.hasAttribute("density")).toBe(false);
        expect(readTargetSize(legacy)).toBe(EXPECTED_TARGET_PX[value]);
        expect(readLabelFontSize(legacy)).toBe(EXPECTED_LABEL_PX[value]);
      }

      // Property writes work for both `density` and legacy `size`.
      document.body.innerHTML = `<${tag} label="${label}"></${tag}>`;
      const dynamic = document.querySelector(tag) as DensityControlElement;
      await nextFrame();

      dynamic.size = "compact";
      await nextFrame();
      expect(dynamic.density).toBe("compact");
      expect(dynamic.getAttribute("size")).toBe("compact");
      expect(dynamic.hasAttribute("density")).toBe(false);
      expect(readTargetSize(dynamic)).toBe("24px");

      // Explicit `density` takes precedence over legacy `size`.
      dynamic.density = "comfortable";
      await nextFrame();
      expect(dynamic.density).toBe("comfortable");
      expect(dynamic.size).toBe("comfortable");
      expect(dynamic.getAttribute("density")).toBe("comfortable");
      expect(readTargetSize(dynamic)).toBe("44px");

      // Removing `density` falls back to legacy `size`, and removing `size` returns to natural.
      dynamic.removeAttribute("density");
      await nextFrame();
      expect(dynamic.density).toBe("compact");
      expect(readTargetSize(dynamic)).toBe("24px");

      dynamic.removeAttribute("size");
      await nextFrame();
      expect(dynamic.density).toBe("natural");
      expect(dynamic.size).toBe("natural");
    });

    it(`${tag} lets explicit density win regardless of HTML attribute order and falls back on invalid density`, async () => {
      await customElements.whenDefined(tag);

      document.body.innerHTML = `
        <${tag} id="density-first" label="${label}" density="comfortable" size="compact"></${tag}>
        <${tag} id="size-first" label="${label}" size="compact" density="comfortable"></${tag}>
        <${tag} id="invalid-density" label="${label}" density="bogus" size="compact"></${tag}>
      `;
      const densityFirst = document.getElementById("density-first") as DensityControlElement;
      const sizeFirst = document.getElementById("size-first") as DensityControlElement;
      const invalidDensity = document.getElementById("invalid-density") as DensityControlElement;
      await nextFrame();

      expect(densityFirst.density).toBe("comfortable");
      expect(readTargetSize(densityFirst)).toBe("44px");

      expect(sizeFirst.density).toBe("comfortable");
      expect(readTargetSize(sizeFirst)).toBe("44px");

      expect(invalidDensity.density).toBe("compact");
      expect(readTargetSize(invalidDensity)).toBe("24px");
    });
  }

  it("aligns violet-color-swatch to T-shirt sm/md/lg sizes while keeping legacy size markup visual parity", async () => {
    await Promise.all([
      customElements.whenDefined("violet-color-swatch"),
      customElements.whenDefined("violet-color-picker"),
    ]);

    document.body.innerHTML = `
      <violet-color-swatch id="default" value="#146ba0"></violet-color-swatch>
      <violet-color-swatch id="sm" value="#146ba0" size="sm"></violet-color-swatch>
      <violet-color-swatch id="md" value="#146ba0" size="md"></violet-color-swatch>
      <violet-color-swatch id="lg" value="#146ba0" size="lg"></violet-color-swatch>
      <violet-color-swatch id="legacy-compact" value="#146ba0" size="compact"></violet-color-swatch>
      <violet-color-swatch id="legacy-natural" value="#146ba0" size="natural"></violet-color-swatch>
      <violet-color-swatch id="legacy-comfortable" value="#146ba0" size="comfortable"></violet-color-swatch>
    `;
    await nextFrame();

    const swatchWidth = (id: string) => {
      const host = document.getElementById(id) as VioletColorSwatch;
      const el = host.shadowRoot?.querySelector<HTMLElement>(".swatch");
      return el ? getComputedStyle(el).inlineSize : "";
    };

    const defaultSwatch = document.getElementById("default") as VioletColorSwatch;
    expect(defaultSwatch.size).toBe("md");
    expect(swatchWidth("default")).toBe("20px");
    expect(swatchWidth("sm")).toBe("16px");
    expect(swatchWidth("md")).toBe("20px");
    expect(swatchWidth("lg")).toBe("24px");

    // Legacy markup values remain visually compatible with the T-shirt scale.
    expect(swatchWidth("legacy-compact")).toBe("16px");
    expect(swatchWidth("legacy-natural")).toBe("20px");
    expect(swatchWidth("legacy-comfortable")).toBe("24px");

    // violet-color-picker maps both density and legacy size onto T-shirt swatch sizes.
    document.body.innerHTML = `<violet-color-picker label="Accent" value="#146ba0"></violet-color-picker>`;
    const picker = document.querySelector("violet-color-picker") as VioletColorPicker;
    await nextFrame();

    const triggerSwatch = () =>
      picker.shadowRoot?.querySelector<VioletColorSwatch>(".trigger violet-color-swatch");
    const headerSwatch = () =>
      picker.shadowRoot?.querySelector<VioletColorSwatch>(".panel-header violet-color-swatch");

    expect(triggerSwatch()?.getAttribute("size")).toBe("md");
    expect(headerSwatch()?.getAttribute("size")).toBe("lg");

    picker.size = "compact";
    await nextFrame();
    expect(triggerSwatch()?.getAttribute("size")).toBe("sm");

    picker.density = "comfortable";
    await nextFrame();
    expect(triggerSwatch()?.getAttribute("size")).toBe("lg");
  });

  it("notifies template bindings on first setAttribute for density and legacy size", async () => {
    await Promise.all([
      customElements.whenDefined("violet-color-swatch"),
      customElements.whenDefined("violet-color-picker"),
    ]);

    document.body.innerHTML = `<violet-color-picker label="Accent" value="#146ba0"></violet-color-picker>`;
    const picker = document.querySelector("violet-color-picker") as VioletColorPicker;
    await nextFrame();
    const triggerSwatch = () =>
      picker.shadowRoot?.querySelector<VioletColorSwatch>(".trigger violet-color-swatch");

    expect(triggerSwatch()?.getAttribute("size")).toBe("md");

    picker.setAttribute("size", "compact");
    await nextFrame();
    expect(triggerSwatch()?.getAttribute("size")).toBe("sm");

    picker.setAttribute("density", "comfortable");
    await nextFrame();
    expect(triggerSwatch()?.getAttribute("size")).toBe("lg");

    picker.removeAttribute("density");
    await nextFrame();
    expect(triggerSwatch()?.getAttribute("size")).toBe("sm");
  });

  it("preserves discrete T-shirt sizes on display primitives and padding on card and dialog", async () => {
    await Promise.all([
      customElements.whenDefined("violet-persona"),
      customElements.whenDefined("violet-badge"),
      customElements.whenDefined("violet-spinner"),
      customElements.whenDefined("violet-skeleton"),
      customElements.whenDefined("violet-card"),
      customElements.whenDefined("violet-dialog"),
    ]);

    document.body.innerHTML = `
      <violet-persona size="xl" initials="JF"></violet-persona>
      <violet-badge size="lg">Active</violet-badge>
      <violet-spinner size="sm" label="Loading"></violet-spinner>
      <violet-skeleton size="lg"></violet-skeleton>
      <violet-card padding="large">Card body</violet-card>
      <violet-dialog padding="small" open>Dialog body</violet-dialog>
    `;
    await nextFrame();

    const persona = document.querySelector("violet-persona") as HTMLElement & { size: string };
    const badge = document.querySelector("violet-badge") as HTMLElement & { size: string };
    const spinner = document.querySelector("violet-spinner") as HTMLElement & { size: string };
    const skeleton = document.querySelector("violet-skeleton") as HTMLElement & { size: string };
    const card = document.querySelector("violet-card") as HTMLElement & { padding: string };
    const dialog = document.querySelector("violet-dialog") as HTMLElement & { padding: string };

    expect(persona.size).toBe("xl");
    expect(getComputedStyle(persona.shadowRoot!.querySelector(".root")!).inlineSize).toBe("64px");

    expect(badge.size).toBe("lg");
    expect(getComputedStyle(badge.shadowRoot!.querySelector(".badge")!).minBlockSize).toBe("24px");

    expect(spinner.size).toBe("sm");
    expect(getComputedStyle(spinner.shadowRoot!.querySelector(".spinner")!).inlineSize).toBe(
      "16px",
    );

    expect(skeleton.size).toBe("lg");
    expect(getComputedStyle(skeleton.shadowRoot!.querySelector(".bar")!).blockSize).toBe("16px");

    expect(card.padding).toBe("large");
    expect(dialog.padding).toBe("small");
  });

  it("migrates internal data-grid attachment cell uploader to density=compact", async () => {
    await customElements.whenDefined("violet-data-grid-attachment-cell");
    document.body.innerHTML = `<violet-data-grid-attachment-cell></violet-data-grid-attachment-cell>`;
    const cell = document.querySelector(
      "violet-data-grid-attachment-cell",
    ) as VioletDataGridAttachmentCell;
    await nextFrame();

    const trigger = cell.shadowRoot?.querySelector<HTMLButtonElement>(".trigger");
    trigger?.click();
    await nextFrame();

    const uploader = cell.shadowRoot?.querySelector<DensityControlElement>("violet-file-upload");
    expect(uploader).not.toBeNull();
    expect(uploader?.getAttribute("density")).toBe("compact");
    expect(uploader?.hasAttribute("size")).toBe(false);
    expect(readTargetSize(uploader!)).toBe("24px");
  });
});
