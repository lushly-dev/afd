import { claim, person, script } from "@lushly-dev/specimen/evidence";
import { expect, userEvent, waitFor } from "@lushly-dev/specimen/test";
import type { Meta, StoryObj } from "@lushly-dev/specimen/types";

import "./violet-color-picker.define";
import type { VioletColorPicker } from "./violet-color-picker";

type VioletColorPickerStoryArgs = {
  value: string;
  density: "compact" | "natural" | "comfortable";
  disabled: boolean;
  required: boolean;
  invalid?: boolean;
};

function renderPicker(args: VioletColorPickerStoryArgs): HTMLElement {
  const surface = document.createElement("div");
  surface.style.maxInlineSize = "22rem";
  surface.style.paddingBlockEnd = "16rem";

  const form = document.createElement("form");
  const picker = document.createElement("violet-color-picker") as VioletColorPicker;
  picker.label = "Accent color";
  picker.supportingText = "Choose a color for chart or status highlights.";
  picker.errorText = "Select a color before continuing.";
  picker.name = "accent-color";
  picker.value = args.value;
  picker.density = args.density;
  picker.disabled = args.disabled;
  picker.required = args.required;
  picker.invalid = Boolean(args.invalid);

  form.append(picker);
  surface.append(form);
  return surface;
}

const meta = {
  title: "Components/Color Picker",
  component: "violet-color-picker",
  tags: ["autodocs"],
  parameters: {
    docs: {
      story: {
        inline: false,
        height: "480px",
      },
      description: {
        component:
          "Token-driven Violet color picker with a swatch trigger, textual hex value, suggested presets, and HSL channel controls in a popover panel.",
      },
    },
  },
  argTypes: {
    value: { control: "text" },
    density: {
      control: "radio",
      options: ["compact", "natural", "comfortable"],
    },
    disabled: { control: "boolean" },
    required: { control: "boolean" },
  },
  render: (args: VioletColorPickerStoryArgs) => renderPicker(args),
} satisfies Meta<VioletColorPickerStoryArgs>;

export default meta;

type Story = StoryObj<VioletColorPickerStoryArgs>;

async function openPickerForReview(canvasElement: HTMLElement): Promise<VioletColorPicker> {
  const picker = canvasElement.querySelector("violet-color-picker") as VioletColorPicker | null;

  if (!picker) {
    throw new Error("Expected violet-color-picker to render.");
  }

  const trigger = picker.shadowRoot?.querySelector(".trigger") as HTMLButtonElement | null;
  const panel = picker.shadowRoot?.querySelector(".panel") as HTMLElement | null;

  if (!trigger || !panel) {
    throw new Error("Expected color picker trigger and panel to render.");
  }

  await userEvent.click(trigger);

  await waitFor(() => {
    expect(picker.open).toBe(true);
    expect(getComputedStyle(panel).opacity).toBe("1");
  });

  return picker;
}

export const Overview: Story = {
  args: {
    value: "#146ba0",
    density: "natural",
    disabled: false,
    required: false,
  },
  play: async ({ canvasElement }) => {
    const picker = await openPickerForReview(canvasElement);
    const form = picker.closest("form");

    if (!form) {
      throw new Error("Expected color picker to render inside a form.");
    }

    expect(new FormData(form).get("accent-color")).toBe("#146ba0");
    expect(picker.checkValidity()).toBe(true);
  },
};

export const Disabled: Story = {
  args: {
    value: "#146ba0",
    density: "natural",
    disabled: true,
    required: false,
  },
  play: async ({ canvasElement }) => {
    const picker = canvasElement.querySelector("violet-color-picker") as VioletColorPicker | null;
    const trigger = picker?.shadowRoot?.querySelector(".trigger") as HTMLButtonElement | null;

    expect(picker?.disabled).toBe(true);
    expect(trigger?.disabled).toBe(true);
  },
};

export const Empty: Story = {
  args: {
    value: "",
    density: "natural",
    disabled: false,
    required: false,
  },
  play: async ({ canvasElement }) => {
    await openPickerForReview(canvasElement);
  },
};

export const Invalid: Story = {
  args: {
    value: "",
    density: "natural",
    disabled: false,
    required: true,
    invalid: true,
  },
  play: async ({ canvasElement }) => {
    const picker = await openPickerForReview(canvasElement);
    expect(picker.invalid).toBe(true);
    expect(picker.checkValidity()).toBe(false);
  },
};

export const HexInteraction: Story = {
  args: {
    value: "#146ba0",
    density: "natural",
    disabled: false,
    required: false,
  },
  play: async ({ canvasElement }) => {
    const picker = await openPickerForReview(canvasElement);
    const hexInput = picker.shadowRoot?.querySelector(".hex-input") as HTMLInputElement | null;

    if (!hexInput) {
      throw new Error("Expected color picker hex input to render.");
    }
    hexInput.focus();
    hexInput.select();
    await userEvent.keyboard("#2c5e4b");
    hexInput.dispatchEvent(new Event("change", { bubbles: true }));

    await waitFor(() => {
      expect(picker.value).toBe("#2c5e4b");
    });
  },
};

/**
 * Focusing and leaving the hex field without an edit emits neither `input` nor `change`, and keeps the
 * author's value as set, even when its case differs from the normalized lowercase hex.
 */
export const HexBlurWithoutEdit: Story = {
  args: {
    value: "#1670CA",
    density: "natural",
    disabled: false,
    required: false,
  },
  play: async ({ canvasElement }) => {
    const picker = await openPickerForReview(canvasElement);
    const hexInput = picker.shadowRoot?.querySelector(".hex-input") as HTMLInputElement | null;
    const events: string[] = [];
    picker.addEventListener("change", (event) => {
      if (event.target === picker) {
        events.push("change");
      }
    });

    if (!hexInput) {
      throw new Error("Expected color picker hex input to render.");
    }
    hexInput.focus();
    await userEvent.tab();

    await waitFor(() => {
      expect(picker.shadowRoot?.activeElement).not.toBe(hexInput);
    });
    await expect(events).toEqual([]);
    await expect(picker.value).toBe("#1670CA");
  },
};

export const State: Story = {
  args: { value: "#146ba0", density: "natural", disabled: false, required: false },
  play: async ({ canvasElement }) => {
    const picker = canvasElement.querySelector("violet-color-picker") as VioletColorPicker;
    const trigger = picker.shadowRoot?.querySelector(".trigger") as HTMLButtonElement;
    const panel = picker.shadowRoot?.querySelector(".panel") as HTMLElement;
    const preset = (color: string) =>
      picker.shadowRoot?.querySelector(`.preset-button[aria-label="Use ${color}"]`) as HTMLElement;
    await person(picker, "open", () => userEvent.click(trigger));
    await person(picker, "value", () => userEvent.click(preset("#c42a1a")));
    await person(picker, "value", () => userEvent.click(preset("#c42a1a")));
    await person(picker, "open", () => userEvent.keyboard("{Escape}"));
    await script(picker, "open", true);
    await claim(picker, "state:open", "shows-the-panel", async () => {
      await waitFor(() => expect(panel.matches(":popover-open")).toBe(true));
    });
    await script(picker, "open", true);
    await script(picker, "open", false);
    await claim(picker, "state:open", "hides-the-panel", async () => {
      await waitFor(() => expect(panel.matches(":popover-open")).toBe(false));
      await Promise.allSettled(panel.getAnimations().map((animation) => animation.finished));
    });
    await script(picker, "value", "#2c5e4b");
    await claim(picker, "state:value", "shows-the-color", () =>
      expect(picker.shadowRoot?.getElementById(picker.valueId)).toHaveTextContent("#2c5e4b"),
    );
  },
};
