import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { server, userEvent } from "vitest/browser";

import {
  assertHostDescribedByLifecycle,
  assertLateSupportingTextDescribedBy,
} from "../../test/described-by";
import { emulateForcedColors, paintedColors, systemColor } from "../../test/forced-colors";
import "./violet-color-picker.define";
import "../theme/violet-theme.define";
import { loadVioletBuiltInTheme } from "../theme/violet-theme-runtime";
import type { VioletColorPicker } from "./violet-color-picker";

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function renderPicker(initial = "#146ba0"): Promise<VioletColorPicker> {
  document.body.innerHTML = "";
  const form = document.createElement("form");
  const picker = document.createElement("violet-color-picker") as VioletColorPicker;
  picker.label = "Accent color";
  picker.name = "accent-color";
  picker.value = initial;
  form.append(picker);
  document.body.append(form);
  await customElements.whenDefined("violet-color-picker");
  await nextFrame();
  return picker;
}

async function renderEmptyPicker(): Promise<VioletColorPicker> {
  document.body.innerHTML = "";
  const picker = document.createElement("violet-color-picker") as VioletColorPicker;
  picker.label = "Accent color";
  picker.name = "accent-color";
  picker.value = "";
  document.body.append(picker);
  await customElements.whenDefined("violet-color-picker");
  await nextFrame();
  return picker;
}

function trackEvents(picker: VioletColorPicker): Array<{ type: string; value: string }> {
  const events: Array<{ type: string; value: string }> = [];
  for (const type of ["input", "change"]) {
    picker.addEventListener(type, (event) => {
      // Native input events from the hex field are composed; only the picker's own events carry a detail.
      const detail = (event as CustomEvent<{ value: string } | null>).detail;
      if (event.target === picker && detail && typeof detail === "object") {
        events.push({ type, value: detail.value });
      }
    });
  }
  return events;
}

/** Opens the editor from the keyboard; the picker focuses and selects its hex field. */
async function openEditor(picker: VioletColorPicker): Promise<HTMLInputElement> {
  const input = picker.shadowRoot?.querySelector(".hex-input") as HTMLInputElement;
  (picker.shadowRoot!.querySelector(".trigger") as HTMLButtonElement).focus();
  await userEvent.keyboard("{Enter}");
  await nextFrame();
  await nextFrame();
  expect(picker.shadowRoot?.activeElement).toBe(input);
  return input;
}

describe("violet-color-picker", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("names the trigger by its label and every text it shows", async () => {
    const picker = await renderPicker();
    const trigger = picker.shadowRoot?.querySelector(".trigger");
    const shown = [picker.valueId, picker.metaId].map((id) =>
      picker.shadowRoot?.getElementById(id)?.textContent?.trim(),
    );

    // The value and the hint beside it are both visible, so both are part of the name (WCAG 2.5.3).
    expect(trigger?.getAttribute("aria-labelledby")?.split(" ").slice(-2)).toEqual([
      picker.valueId,
      picker.metaId,
    ]);
    expect(shown.every(Boolean)).toBe(true);
  });

  it("describes its trigger by the host's aria-describedby targets and its own caption", async () => {
    const picker = await renderPicker();
    await assertHostDescribedByLifecycle({
      host: picker,
      getControls: (el) => [el.shadowRoot?.querySelector(".trigger") as HTMLButtonElement],
      supportingText: "Choose an accent color.",
      errorText: "Pick a contrasting color.",
      axMatcher: (node) =>
        node.role?.value === "button" && Boolean(node.name?.value?.startsWith("Accent color")),
    });
  });

  it("links supporting text added after connection to its trigger", async () => {
    await assertLateSupportingTextDescribedBy(
      () => {
        const picker = document.createElement("violet-color-picker") as VioletColorPicker;
        picker.label = "Accent color";
        picker.value = "#146ba0";
        return picker;
      },
      {
        getControls: (el) => [el.shadowRoot?.querySelector(".trigger") as HTMLButtonElement],
        supportingText: "Choose an accent color.",
        axMatcher: (node) =>
          node.role?.value === "button" && Boolean(node.name?.value?.startsWith("Accent color")),
      },
    );
  });

  it("submits its selected color through form-associated state", async () => {
    const picker = await renderPicker();
    const form = picker.closest("form") as HTMLFormElement;

    const formData = new FormData(form);
    expect(formData.get("accent-color")).toBe("#146ba0");
  });

  it("exposes AFD Refined default presets and seeds empty sliders from AFD blue ink", async () => {
    const picker = await renderEmptyPicker();

    expect(picker.presets).toEqual([
      "#181b1a",
      "#2c5e4b",
      "#a3ebcd",
      "#146ba0",
      "#c42a1a",
      "#f96e5b",
      "#92400e",
      "#6b7d6e",
    ]);
    expect({ hue: picker.hue, saturation: picker.saturation, lightness: picker.lightness }).toEqual(
      {
        hue: 203,
        saturation: 78,
        lightness: 35,
      },
    );
  });

  it("accepts a valid hex color from the editor input", async () => {
    const picker = await renderPicker();
    const hexInput = picker.shadowRoot?.querySelector(".hex-input") as HTMLInputElement | null;

    expect(hexInput).toBeTruthy();
    hexInput!.value = "#2c5e4b";
    hexInput!.dispatchEvent(new Event("input", { bubbles: true }));
    hexInput!.dispatchEvent(new Event("change", { bubbles: true }));
    await nextFrame();

    expect(picker.value).toBe("#2c5e4b");
  });

  it("applies a suggested swatch preset", async () => {
    const picker = await renderPicker();
    picker.applyPreset("#2c5e4b");
    await nextFrame();

    expect(picker.value).toBe("#2c5e4b");
  });

  it("keeps the hex field in sync when channel sliders change the color", async () => {
    const picker = await renderPicker();
    const hueInput = picker.shadowRoot?.querySelector(
      `#${picker.hueInputId}`,
    ) as HTMLInputElement | null;
    const hexInput = picker.shadowRoot?.querySelector(".hex-input") as HTMLInputElement | null;

    expect(hueInput).toBeTruthy();
    expect(hexInput).toBeTruthy();

    hueInput!.value = "120";
    hueInput!.dispatchEvent(new Event("input", { bubbles: true }));
    await nextFrame();

    expect(picker.value).not.toBe("#146ba0");
    expect(hexInput!.value).toBe(picker.value);
  });

  it("treats an empty required field as invalid", async () => {
    const picker = await renderPicker();
    picker.required = true;
    picker.value = "";
    await nextFrame();

    expect(picker.checkValidity()).toBe(false);
  });

  it("keeps empty state visually empty until a color is selected", async () => {
    const picker = await renderEmptyPicker();

    expect(picker.value).toBe("");
    expect(picker.hexDraft).toBe("");
    expect(picker.currentSelectedColor).toBe("");
    expect(picker.panelTitleText).toBe("No color selected");
  });

  it("keeps an empty editor empty after closing and reopening", async () => {
    const picker = await renderEmptyPicker();
    const input = picker.shadowRoot?.querySelector(".hex-input") as HTMLInputElement;

    picker.toggleOpen();
    await nextFrame();
    await nextFrame();
    input.value = "not a color";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    picker.close();
    await nextFrame();
    await nextFrame();
    picker.toggleOpen();
    await nextFrame();
    await nextFrame();

    expect(picker.open).toBe(true);
    expect(picker.value).toBe("");
    expect(input.value).toBe("");
  });

  it("emits nothing when the hex field is focused and blurred without an edit", async () => {
    const picker = await renderPicker();
    picker.value = "#1670CA";
    await nextFrame();
    const events = trackEvents(picker);

    const input = await openEditor(picker);
    await userEvent.tab();
    expect(picker.shadowRoot?.activeElement).not.toBe(input);

    expect(events).toEqual([]);
    expect(picker.value).toBe("#1670CA");
  });

  it("emits nothing when the hex field is retyped with the same color in another case", async () => {
    const picker = await renderPicker();
    picker.value = "#1670CA";
    await nextFrame();
    const events = trackEvents(picker);

    await openEditor(picker);
    await userEvent.keyboard("#1670CA{Enter}");
    await userEvent.tab();

    // The draft only matches the current color once all six digits are typed, so nothing is emitted.
    expect(events).toEqual([]);
    expect(picker.value).toBe("#1670CA");
  });

  it("previews a typed color at six digits and expands shorthand on commit", async () => {
    const picker = await renderPicker();
    const events = trackEvents(picker);

    const input = await openEditor(picker);
    await userEvent.keyboard("#167");
    expect(input.value).toBe("#167");
    expect(picker.value).toBe("#146ba0");
    await userEvent.keyboard("0ca");
    expect(input.value).toBe("#1670ca");
    expect(picker.value).toBe("#1670ca");

    await userEvent.clear(input);
    await userEvent.keyboard("#246{Enter}");
    await nextFrame();
    expect(picker.value).toBe("#224466");
    expect(input.value).toBe("#224466");
    expect(events).toEqual([
      { type: "input", value: "#1670ca" },
      { type: "input", value: "#224466" },
      { type: "change", value: "#224466" },
    ]);
  });

  it("does not overwrite a same-frame hex edit on the next animation frame (#2382)", async () => {
    const picker = await renderPicker();
    const input = await openEditor(picker);

    // Enter a valid 6-digit hex (updates `picker.value`) and immediately edit in the same frame.
    input.value = "#1670ca";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(picker.value).toBe("#1670ca");

    input.value = "#24";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    await nextFrame();
    await nextFrame();

    expect(input.value).toBe("#24");

    // Programmatic value updates display the normalized hex value in the field.
    picker.value = "#ABC";
    await nextFrame();
    expect(input.value).toBe("#aabbcc");
  });

  it("emits change once when an edited hex field is committed and blurred", async () => {
    const picker = await renderPicker();
    const events = trackEvents(picker);

    const input = await openEditor(picker);
    await userEvent.keyboard("#2c5e4b{Enter}");
    await userEvent.tab();
    expect(picker.shadowRoot?.activeElement).not.toBe(input);

    expect(events).toEqual([
      { type: "input", value: "#2c5e4b" },
      { type: "change", value: "#2c5e4b" },
    ]);
    expect(picker.value).toBe("#2c5e4b");
  });

  it("does not emit change when a preset matches the current color", async () => {
    const picker = await renderPicker();
    picker.value = "#146BA0";
    await nextFrame();
    const events = trackEvents(picker);

    picker.applyPreset("#146ba0");

    expect(events).toEqual([]);
  });

  it("restores the last selected color after an invalid hex commit", async () => {
    const picker = await renderPicker();
    const input = picker.shadowRoot?.querySelector(".hex-input") as HTMLInputElement;

    input.value = "not a color";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await nextFrame();

    expect(picker.value).toBe("#146ba0");
    expect(input.value).toBe("#146ba0");
  });

  it("moves Hue by 1 per arrow key from #181b1a and #2c5e4b, keeps 360, and preserves hue across lightness extremes (#6741)", async () => {
    const picker = await renderPicker("#181b1a");
    await openEditor(picker);
    const hueInput = picker.shadowRoot?.querySelector(`#${picker.hueInputId}`) as HTMLInputElement;
    const lightnessInput = picker.shadowRoot?.querySelector(
      `#${picker.lightnessInputId}`,
    ) as HTMLInputElement;

    const initialDarkHue = picker.hue;
    hueInput.focus();
    await userEvent.keyboard("{ArrowRight}");
    await nextFrame();
    expect(picker.hue).toBe(initialDarkHue + 1);
    expect(hueInput.value).toBe(String(initialDarkHue + 1));

    await userEvent.keyboard("{ArrowLeft}");
    await nextFrame();
    expect(picker.hue).toBe(initialDarkHue);
    expect(hueInput.value).toBe(String(initialDarkHue));

    await userEvent.keyboard("{ArrowLeft}");
    await nextFrame();
    expect(picker.hue).toBe(initialDarkHue - 1);
    expect(hueInput.value).toBe(String(initialDarkHue - 1));

    picker.value = "#2c5e4b";
    await nextFrame();
    const initialMintHue = picker.hue;
    hueInput.focus();
    await userEvent.keyboard("{ArrowRight}");
    await nextFrame();
    expect(picker.hue).toBe(initialMintHue + 1);
    expect(hueInput.value).toBe(String(initialMintHue + 1));

    // Moving Hue to 360 stays at 360 rather than wrapping back to 0.
    hueInput.value = "360";
    hueInput.dispatchEvent(new Event("input", { bubbles: true }));
    hueInput.dispatchEvent(new Event("change", { bubbles: true }));
    await nextFrame();
    expect(picker.hue).toBe(360);
    expect(hueInput.value).toBe("360");

    // Moving Lightness to 0 or 100 and back preserves the chosen hue and saturation.
    picker.value = "#146ba0";
    await nextFrame();
    const chosenHue = picker.hue;
    const chosenSaturation = picker.saturation;
    const chosenLightness = picker.lightness;

    lightnessInput.value = "0";
    lightnessInput.dispatchEvent(new Event("input", { bubbles: true }));
    lightnessInput.dispatchEvent(new Event("change", { bubbles: true }));
    await nextFrame();
    expect(picker.hue).toBe(chosenHue);
    expect(picker.saturation).toBe(chosenSaturation);
    expect(hueInput.value).toBe(String(chosenHue));
    expect(picker.value).toBe("#000000");

    lightnessInput.value = "100";
    lightnessInput.dispatchEvent(new Event("input", { bubbles: true }));
    lightnessInput.dispatchEvent(new Event("change", { bubbles: true }));
    await nextFrame();
    expect(picker.hue).toBe(chosenHue);
    expect(picker.saturation).toBe(chosenSaturation);
    expect(hueInput.value).toBe(String(chosenHue));
    expect(picker.value).toBe("#ffffff");

    lightnessInput.value = String(chosenLightness);
    lightnessInput.dispatchEvent(new Event("input", { bubbles: true }));
    lightnessInput.dispatchEvent(new Event("change", { bubbles: true }));
    await nextFrame();
    expect(picker.hue).toBe(chosenHue);
    expect(picker.saturation).toBe(chosenSaturation);
    expect(picker.value).toBe("#14699f");
  });

  it("keeps preserved slider positions when blurring the unedited hex field (#6741)", async () => {
    const picker = await renderPicker("#146ba0");
    const hexInput = await openEditor(picker);
    const hueInput = picker.shadowRoot?.querySelector(`#${picker.hueInputId}`) as HTMLInputElement;
    const lightnessInput = picker.shadowRoot?.querySelector(
      `#${picker.lightnessInputId}`,
    ) as HTMLInputElement;

    const chosenHue = picker.hue;
    const chosenSaturation = picker.saturation;
    const chosenLightness = picker.lightness;

    lightnessInput.value = "0";
    lightnessInput.dispatchEvent(new Event("input", { bubbles: true }));
    lightnessInput.dispatchEvent(new Event("change", { bubbles: true }));
    await nextFrame();

    // Closing, reopening (auto-focusing the hex field), and tabbing out must not reset hue/saturation.
    picker.close();
    await nextFrame();
    await nextFrame();
    await openEditor(picker);
    await userEvent.tab();
    await nextFrame();
    expect(picker.hue).toBe(chosenHue);
    expect(picker.saturation).toBe(chosenSaturation);
    expect(hueInput.value).toBe(String(chosenHue));

    lightnessInput.value = String(chosenLightness);
    lightnessInput.dispatchEvent(new Event("input", { bubbles: true }));
    lightnessInput.dispatchEvent(new Event("change", { bubbles: true }));
    await nextFrame();
    expect(picker.value).toBe("#14699f");

    // Blurring the unedited hex field at Hue 360 keeps 360 instead of snapping to 0.
    hueInput.value = "360";
    hueInput.dispatchEvent(new Event("input", { bubbles: true }));
    hueInput.dispatchEvent(new Event("change", { bubbles: true }));
    await nextFrame();
    hexInput.focus();
    await userEvent.tab();
    await nextFrame();
    expect(picker.hue).toBe(360);
    expect(hueInput.value).toBe("360");
  });

  it("enters the empty state without throwing when the value attribute is removed (#6741)", async () => {
    const picker = await renderPicker("#146ba0");
    const form = picker.closest("form") as HTMLFormElement;
    const hexInput = picker.shadowRoot?.querySelector(".hex-input") as HTMLInputElement;
    picker.required = true;

    expect(() => picker.removeAttribute("value")).not.toThrow();
    await nextFrame();

    expect(picker.value).toBe("");
    expect(picker.hasAttribute("value")).toBe(false);
    expect(picker.currentSelectedColor).toBe("");
    expect(picker.hexDraft).toBe("");
    expect(hexInput.value).toBe("");
    expect(picker.panelTitleText).toBe("No color selected");
    expect(picker.triggerValueText).toBe("Choose color");
    expect(new FormData(form).get("accent-color")).toBeNull();
    expect(picker.checkValidity()).toBe(false);
  });

  it("marks a non-hex value invalid, omits it from form submission, and does not show Selected color (#6741)", async () => {
    const picker = await renderPicker("#146ba0");
    const form = picker.closest("form") as HTMLFormElement;

    picker.value = "red";
    await nextFrame();

    expect(picker.validity.badInput).toBe(true);
    expect(picker.validity.valid).toBe(false);
    expect(picker.checkValidity()).toBe(false);
    expect(form.checkValidity()).toBe(false);
    expect(new FormData(form).get("accent-color")).toBeNull();
    expect(picker.panelTitleText).toBe("No color selected");

    picker.required = true;
    await nextFrame();
    expect(picker.checkValidity()).toBe(false);

    picker.value = "#2c5e4b";
    await nextFrame();
    expect(picker.validity.badInput).toBe(false);
    expect(picker.checkValidity()).toBe(true);
    expect(picker.panelTitleText).toBe("Selected color");
    expect(new FormData(form).get("accent-color")).toBe("#2c5e4b");
  });

  it("reverts a previewed too-long hex entry back to the last committed color on blur or close and emits input (#6741)", async () => {
    const picker = await renderPicker("#146ba0");
    const events = trackEvents(picker);

    const input = await openEditor(picker);
    await userEvent.keyboard("#2c5e4b80");
    await userEvent.tab();
    await nextFrame();

    expect(picker.value).toBe("#146ba0");
    expect(input.value).toBe("#146ba0");
    expect(events).toEqual([
      { type: "input", value: "#2c5e4b" },
      { type: "input", value: "#146ba0" },
    ]);

    // Closing the popover directly while hexDraft holds an invalid entry after a 6-digit preview
    // (without blurring the hex field first) also reverts via #handleBeforeToggle.
    events.length = 0;
    input.value = "#2c5e4b";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.value = "#2c5e4b80";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(picker.value).toBe("#2c5e4b");

    picker.close();
    await nextFrame();
    await nextFrame();

    expect(picker.value).toBe("#146ba0");
    expect(input.value).toBe("#146ba0");
    expect(events).toEqual([
      { type: "input", value: "#2c5e4b" },
      { type: "input", value: "#146ba0" },
    ]);
  });

  it("focuses the trigger on a failed submit of an empty required picker (#6741)", async () => {
    document.body.innerHTML =
      '<form><button type="button">Before</button><violet-color-picker label="Accent color" name="accent-color" required></violet-color-picker><button type="submit">Save</button></form>';
    await customElements.whenDefined("violet-color-picker");
    await nextFrame();
    const form = document.querySelector("form") as HTMLFormElement;
    const before = form.querySelector('button[type="button"]') as HTMLButtonElement;
    const submit = form.querySelector('button[type="submit"]') as HTMLButtonElement;
    const picker = form.querySelector("violet-color-picker") as VioletColorPicker;
    const trigger = picker.shadowRoot?.querySelector(".trigger") as HTMLButtonElement;

    let submitted = false;
    let invalidCount = 0;
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      submitted = true;
    });
    picker.addEventListener("invalid", () => {
      invalidCount += 1;
    });

    before.focus();
    expect(document.activeElement).toBe(before);
    form.requestSubmit();
    expect(submitted).toBe(false);
    expect(invalidCount).toBe(1);
    expect(document.activeElement).toBe(picker);
    expect(picker.shadowRoot?.activeElement).toBe(trigger);

    before.focus();
    expect(document.activeElement).toBe(before);
    await userEvent.click(submit);
    expect(submitted).toBe(false);
    expect(invalidCount).toBe(2);
    expect(document.activeElement).toBe(picker);
    expect(picker.shadowRoot?.activeElement).toBe(trigger);

    before.focus();
    expect(document.activeElement).toBe(before);
    expect(picker.reportValidity()).toBe(false);
    expect(document.activeElement).toBe(picker);
    expect(picker.shadowRoot?.activeElement).toBe(trigger);
  });

  it.each(["#146ba0", ""])(
    "restores the initial color %s and hex draft on form reset",
    async (initial) => {
      const picker = await renderPicker(initial);
      picker.required = true;
      const form = picker.closest("form") as HTMLFormElement;
      const input = picker.shadowRoot?.querySelector(".hex-input") as HTMLInputElement;

      picker.value = "#2c5e4b";
      await nextFrame();
      form.appendChild(picker);
      form.reset();
      await nextFrame();
      expect(form.checkValidity()).toBe(Boolean(initial));

      expect(picker.value).toBe(initial);
      expect(input.value).toBe(initial);
      expect(picker.panelTitleText).toBe(initial ? "Selected color" : "No color selected");
      expect(new FormData(form).get("accent-color")).toBe(initial || null);
    },
  );

  describe("closed panel", () => {
    it("is not laid out and ignores pointer events while closed", async () => {
      const picker = await renderPicker();
      const panel = picker.shadowRoot?.querySelector(".panel") as HTMLElement;
      const trigger = picker.shadowRoot?.querySelector(".trigger") as HTMLElement;

      expect(panel.matches(":popover-open")).toBe(false);
      expect(getComputedStyle(panel).display).toBe("none");
      expect(panel.getBoundingClientRect().width).toBe(0);

      // Whatever sits at the trigger's centre must not be the panel.
      const rect = trigger.getBoundingClientRect();
      const hit = picker.shadowRoot?.elementFromPoint(
        rect.left + rect.width / 2,
        rect.top + rect.height / 2,
      );
      expect(panel.contains(hit as Node)).toBe(false);
    });

    it("opens from a real pointer click on the trigger and lays out the panel", async () => {
      const picker = await renderPicker();
      const panel = picker.shadowRoot?.querySelector(".panel") as HTMLElement;
      const trigger = picker.shadowRoot?.querySelector(".trigger") as HTMLElement;

      await userEvent.click(trigger);
      await nextFrame();
      await nextFrame();

      expect(picker.open).toBe(true);
      expect(getComputedStyle(panel).display).toBe("grid");
    });

    it("keeps the open/close transition on opacity and display", async () => {
      const picker = await renderPicker();
      const panel = picker.shadowRoot?.querySelector(".panel") as HTMLElement;
      const style = getComputedStyle(panel);

      expect(style.transitionProperty).toContain("opacity");
      expect(style.transitionProperty).toContain("display");
      expect(style.transitionBehavior).toContain("allow-discrete");
    });
  });

  describe("popup open lifecycle (#4978)", () => {
    async function afterOpenChange(
      picker: HTMLElement,
      act: () => void | Promise<void>,
    ): Promise<void> {
      const done = new Promise<void>((resolve) => {
        picker.addEventListener("open-change", () => resolve(), { once: true });
      });
      await act();
      await done;
      // Let handleToggle's post-open requestAnimationFrame settle before subsequent focus changes.
      await nextFrame();
      await nextFrame();
    }

    it.each(["close", "toggleOpen", "open"] as const)(
      "discards unfinished text when %s closes and immediately reopens the editor",
      async (method) => {
        const picker = method === "close" ? await renderEmptyPicker() : await renderPicker();
        const panel = picker.shadowRoot!.querySelector<HTMLElement>(".panel")!;
        const input = picker.shadowRoot!.querySelector<HTMLInputElement>(".hex-input")!;
        await afterOpenChange(picker, () => picker.toggleOpen());
        input.value = "not a color";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        expect(picker.hexDraft).toBe("not a color");

        const changes: Event[] = [];
        picker.addEventListener("open-change", (event) => changes.push(event));
        const toggled = new Promise<Event>((resolve) => {
          panel.addEventListener("toggle", resolve, { once: true });
        });
        if (method === "open") {
          picker.open = false;
          picker.open = true;
        } else {
          picker[method]();
          picker.toggleOpen();
        }

        expect(input.value).toBe(picker.currentSelectedColor);
        expect(picker.hexDraft).toBe(picker.currentSelectedColor);
        input.value = "#24";
        input.dispatchEvent(new Event("input", { bubbles: true }));

        expect(await toggled).toMatchObject({ oldState: "open", newState: "open" });
        expect(changes).toEqual([]);
        expect(input.value).toBe("#24");
        expect(picker.hexDraft).toBe("#24");
      },
    );

    it("keeps valid shorthand for the blur that follows closing", async () => {
      const picker = await renderPicker();
      const input = await openEditor(picker);
      await userEvent.keyboard("#246");
      await afterOpenChange(picker, () => {
        picker.close();
        // Some browsers restore focus immediately, others defer the blur.
        input.blur();
      });
      expect(picker.value).toBe("#224466");
      expect(input.value).toBe("#224466");
    });

    it("discards unfinished text on an outside click and reports light-dismiss", async () => {
      const picker = await renderPicker();
      const outside = document.createElement("button");
      document.body.prepend(outside);
      await afterOpenChange(picker, () => picker.toggleOpen());
      // Keep blur from clearing the draft before native light dismissal.
      picker.shadowRoot!.querySelector<HTMLInputElement>(".channel-input")!.focus();
      const input = picker.shadowRoot!.querySelector<HTMLInputElement>(".hex-input")!;
      input.value = "not a color";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      const atClose: string[] = [];
      picker.shadowRoot!.querySelector(".panel")!.addEventListener("beforetoggle", () => {
        atClose.push(input.value);
      });
      const changes: unknown[] = [];
      picker.addEventListener("open-change", (event) =>
        changes.push((event as CustomEvent).detail),
      );

      await afterOpenChange(picker, () => userEvent.click(outside));
      expect(atClose).toEqual(["#146ba0"]);
      expect(changes).toEqual([{ open: false, reason: "light-dismiss" }]);
      expect(input.value).toBe("#146ba0");
      expect(picker.hexDraft).toBe("#146ba0");
    });

    it("opens and closes via the open property and echoes open-change without a reason", async () => {
      const picker = await renderPicker();
      const panel = picker.shadowRoot?.querySelector(".panel") as HTMLElement;
      const events: Array<{ open: boolean; reason?: string; hasReason: boolean }> = [];
      picker.addEventListener("open-change", (event) => {
        const detail = (event as CustomEvent<{ open: boolean; reason?: string }>).detail;
        events.push({ ...detail, hasReason: Object.hasOwn(detail, "reason") });
      });

      await afterOpenChange(picker, () => {
        picker.open = true;
      });
      expect(picker.open).toBe(true);
      expect(panel.matches(":popover-open")).toBe(true);

      // Re-assigning the current state emits nothing.
      picker.open = true;
      await nextFrame();
      await nextFrame();

      await afterOpenChange(picker, () => {
        picker.open = false;
      });
      expect(picker.open).toBe(false);
      expect(panel.matches(":popover-open")).toBe(false);

      // Script methods echo without a reason too.
      await afterOpenChange(picker, () => {
        picker.toggleOpen();
      });
      await afterOpenChange(picker, () => {
        picker.close();
      });

      expect(events).toEqual([
        { open: true, hasReason: false },
        { open: false, hasReason: false },
        { open: true, hasReason: false },
        { open: false, hasReason: false },
      ]);
    });

    it("includes reason trigger on trigger activation and light-dismiss on Escape", async () => {
      const picker = await renderPicker();
      const trigger = picker.shadowRoot?.querySelector(".trigger") as HTMLButtonElement;
      const events: Array<{ open: boolean; reason?: string }> = [];
      picker.addEventListener("open-change", (event) => {
        events.push((event as CustomEvent<{ open: boolean; reason?: string }>).detail);
      });

      await afterOpenChange(picker, () => userEvent.click(trigger));
      expect(picker.open).toBe(true);

      await afterOpenChange(picker, () => userEvent.keyboard("{Escape}"));
      expect(picker.open).toBe(false);

      // Pointer re-click on the open trigger closes with reason trigger instead of reopening.
      await afterOpenChange(picker, () => userEvent.click(trigger));
      expect(picker.open).toBe(true);
      await afterOpenChange(picker, () => userEvent.click(trigger));
      expect(picker.open).toBe(false);

      // Keyboard toggle close from trigger carries reason trigger.
      await afterOpenChange(picker, () => {
        picker.open = true;
      });
      trigger.focus();
      expect(picker.shadowRoot?.activeElement).toBe(trigger);
      await afterOpenChange(picker, () => userEvent.keyboard("{Enter}"));
      expect(picker.open).toBe(false);

      expect(events).toEqual([
        { open: true, reason: "trigger" },
        { open: false, reason: "light-dismiss" },
        { open: true, reason: "trigger" },
        { open: false, reason: "trigger" },
        { open: true },
        { open: false, reason: "trigger" },
      ]);
    });

    it("emits nothing when open and close merge in one task", async () => {
      const picker = await renderPicker();
      const events: Array<{ open: boolean; reason?: string }> = [];
      picker.addEventListener("open-change", (event) => {
        events.push((event as CustomEvent<{ open: boolean; reason?: string }>).detail);
      });

      picker.open = true;
      picker.open = false;
      await nextFrame();
      await nextFrame();

      expect(picker.open).toBe(false);
      expect(events).toEqual([]);
    });
  });

  it.each(["light", "dark", "high-contrast"])(
    "keeps the hex input resting and focus borders at >= 3:1 in %s (#657)",
    async (preset) => {
      await loadVioletBuiltInTheme();
      document.body.innerHTML = "";
      const theme = document.createElement("violet-theme");
      theme.setAttribute("preset", preset);
      const picker = document.createElement("violet-color-picker") as VioletColorPicker;
      picker.label = "Accent color";
      picker.value = "#146ba0";
      theme.append(picker);
      document.body.append(theme);
      await customElements.whenDefined("violet-color-picker");
      await nextFrame();
      await nextFrame();

      const parseRgba = (color: string): [number, number, number, number] => {
        const nums = (color.match(/[\d.]+/g) ?? []).map(Number);
        return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0, nums[3] ?? 1];
      };
      const composite = (
        fg: [number, number, number, number],
        bg: [number, number, number, number],
      ): [number, number, number] => [
        fg[0] * fg[3] + bg[0] * (1 - fg[3]),
        fg[1] * fg[3] + bg[1] * (1 - fg[3]),
        fg[2] * fg[3] + bg[2] * (1 - fg[3]),
      ];
      const luminance = (rgb: [number, number, number]): number => {
        const [r = 0, g = 0, b = 0] = rgb.map((v) => {
          const c = v / 255;
          return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        });
        return r * 0.2126 + g * 0.7152 + b * 0.0722;
      };
      const contrast = (fgColor: string, bgColor: string, backdropColor: string): number => {
        const bg = composite(parseRgba(bgColor), parseRgba(backdropColor));
        const fg = composite(parseRgba(fgColor), [bg[0], bg[1], bg[2], 1]);
        const l1 = luminance(fg);
        const l2 = luminance(bg);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };

      const hexInput = await openEditor(picker);
      const panel = picker.shadowRoot?.querySelector(".panel") as HTMLElement;
      const panelBg = getComputedStyle(panel).backgroundColor;
      hexInput.style.transition = "none";

      // Focused via keyboard openEditor() -> :focus-visible matches.
      expect(hexInput.matches(":focus-visible")).toBe(true);
      const focused = getComputedStyle(hexInput);
      const focusedBorder = focused.borderTopColor;
      expect(contrast(focusedBorder, focused.backgroundColor, panelBg)).toBeGreaterThanOrEqual(3);

      // Blur to check resting border.
      hexInput.blur();
      await nextFrame();
      const resting = getComputedStyle(hexInput);
      const restingBorder = resting.borderTopColor;
      expect(restingBorder).not.toBe(focusedBorder);
      expect(contrast(restingBorder, resting.backgroundColor, panelBg)).toBeGreaterThanOrEqual(3);

      // Hover over resting input.
      await userEvent.hover(hexInput);
      await nextFrame();
      expect(hexInput.matches(":hover")).toBe(true);
      const hovered = getComputedStyle(hexInput);
      expect(
        contrast(hovered.borderTopColor, hovered.backgroundColor, panelBg),
      ).toBeGreaterThanOrEqual(3);
      await userEvent.unhover(hexInput);
    },
  );
});

describe.runIf(server.browser === "chromium")("violet-color-picker under forced colours", () => {
  beforeEach(async () => {
    await emulateForcedColors("dark");
    expect(matchMedia("(forced-colors: active)").matches).toBe(true);
  });

  afterEach(async () => {
    document.body.innerHTML = "";
    await emulateForcedColors("none");
  });

  function presets(picker: VioletColorPicker): HTMLButtonElement[] {
    return [...(picker.shadowRoot?.querySelectorAll<HTMLButtonElement>(".preset-button") ?? [])];
  }

  /** The chosen mark and the focus mark of a part: its edge, and its outline when it has one. */
  function marks(element: Element): { edge: string; outline: string } {
    const style = getComputedStyle(element);
    return {
      edge: `${style.borderTopWidth} ${style.borderTopColor}`,
      outline:
        style.outlineStyle === "none" ? "none" : `${style.outlineWidth} ${style.outlineColor}`,
    };
  }

  it("marks only the chosen preset, and keeps that mark apart from keyboard focus", async () => {
    const picker = await renderPicker("#2c5e4b");
    await openEditor(picker);
    const [first, chosen, third] = presets(picker);
    expect(chosen.getAttribute("aria-pressed")).toBe("true");
    const plain = `3px ${systemColor("Canvas")}`;
    const pressed = `3px ${systemColor("Highlight")}`;
    const focus = `2px ${systemColor("CanvasText")}`;

    expect(presets(picker).map(marks)).toEqual(
      presets(picker).map((preset) => ({
        edge: preset === chosen ? pressed : plain,
        outline: "none",
      })),
    );

    picker.shadowRoot?.querySelectorAll<HTMLElement>(".channel-input")[2].focus();
    await userEvent.tab();
    expect(picker.shadowRoot?.activeElement).toBe(first);
    expect(marks(first)).toEqual({ edge: plain, outline: focus });

    await userEvent.tab();
    expect(picker.shadowRoot?.activeElement).toBe(chosen);
    expect(marks(chosen)).toEqual({ edge: pressed, outline: focus });
    expect(marks(third)).toEqual({ edge: plain, outline: "none" });
  });

  it("outlines the trigger, the hex field and each slider on keyboard focus", async () => {
    const picker = await renderPicker();
    const trigger = picker.shadowRoot?.querySelector(".trigger") as HTMLElement;
    const focus = `2px ${systemColor("Highlight")}`;

    await userEvent.tab();
    expect(picker.shadowRoot?.activeElement).toBe(trigger);
    expect(marks(trigger).outline).toBe(focus);

    const hex = await openEditor(picker);
    expect(marks(hex).outline).toBe(focus);
    expect(marks(trigger).outline).toBe("none");

    for (const slider of picker.shadowRoot?.querySelectorAll(".channel-input") ?? []) {
      expect(marks(slider).outline).toBe("none");
      await userEvent.tab();
      expect(picker.shadowRoot?.activeElement).toBe(slider);
      expect(marks(slider).outline).toBe(focus);
    }

    // The trigger can hold focus while the panel is open, where another rule clears its outline.
    trigger.focus();
    expect(picker.open).toBe(true);
    expect(trigger.matches(":focus-visible")).toBe(true);
    expect(marks(trigger).outline).toBe(focus);
  });

  it("paints each slider's colors along its track", async () => {
    const picker = await renderPicker("#146ba0");
    await openEditor(picker);
    const panel = picker.shadowRoot?.querySelector(".panel") as HTMLElement;
    await vi.waitFor(() => expect(getComputedStyle(panel).opacity).toBe("1"));

    // Off the thumb, which sits at 57%, 78% and 35% for this color.
    const points = [
      [0.17, 0.33, 0.83],
      [0.1, 0.4, 0.6],
      [0.1, 0.5, 0.9],
    ];
    const sliders = [...(picker.shadowRoot?.querySelectorAll(".channel-input") ?? [])];
    expect(sliders).toHaveLength(points.length);
    for (const [index, slider] of sliders.entries()) {
      const colorAt = await paintedColors(slider);
      const colors = new Set(points[index].map((x) => colorAt(x, 0.5)));
      expect(colors.size).toBe(3);
      expect(colors).not.toContain(systemColor("Canvas"));
    }
  });
});
