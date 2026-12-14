import { claim, person, script } from "@lushly-dev/specimen/evidence";
import { expect, userEvent, waitFor } from "@lushly-dev/specimen/test";
import type { Meta, StoryObj } from "@lushly-dev/specimen/types";

import "./violet-date-picker.define";
import type { VioletDatePicker } from "./violet-date-picker";

type Story = StoryObj<VioletDatePicker>;

const meta: Meta<VioletDatePicker> = {
  title: "Components/Date Picker",
  component: "violet-date-picker",
  tags: ["autodocs"],
  parameters: {
    docs: {
      story: {
        inline: false,
        height: "360px",
      },
      description: {
        component:
          "Locale-aware date field composed from the Violet field shell and shared calendar primitive. It preserves ISO date values while using a calendar popup for selection.",
      },
    },
  },
  args: {
    label: "Planting date",
    supportingText: "Choose when this plan should begin.",
    value: "2026-03-23",
    min: "2026-03-01",
    max: "2026-04-15",
    locale: "en-US",
    name: "planting-date",
    required: false,
    invalid: false,
    disabled: false,
    density: "natural",
    errorText: "",
  },
  argTypes: {
    label: { control: "text" },
    supportingText: { control: "text", name: "supporting-text" },
    errorText: { control: "text", name: "error-text" },
    value: { control: "text" },
    min: { control: "text" },
    max: { control: "text" },
    locale: { control: "text" },
    name: { control: "text" },
    density: { control: "radio", options: ["compact", "natural", "comfortable"] },
    required: { control: "boolean" },
    invalid: { control: "boolean" },
    disabled: { control: "boolean" },
  },
  render: (args) => {
    const label = args.label ? `label="${args.label}"` : "";
    const supporting = args.supportingText ? `supporting-text="${args.supportingText}"` : "";
    const error = args.errorText ? `error-text="${args.errorText}"` : "";
    const value = args.value ? `value="${args.value}"` : "";
    const min = args.min ? `min="${args.min}"` : "";
    const max = args.max ? `max="${args.max}"` : "";
    const locale = args.locale ? `locale="${args.locale}"` : "";
    const name = args.name ? `name="${args.name}"` : "";
    const density = args.density ? `density="${args.density}"` : "";
    const required = args.required ? "required" : "";
    const invalid = args.invalid ? "invalid" : "";
    const disabled = args.disabled ? "disabled" : "";

    return `
            <form style="min-block-size: 20rem; max-inline-size: 20rem;">
                <violet-date-picker ${label} ${supporting} ${error} ${value} ${min} ${max} ${locale} ${name} ${density} ${required} ${invalid} ${disabled}></violet-date-picker>
            </form>
        `;
  },
};

export default meta;

export const Overview: Story = {
  play: async ({ canvasElement }) => {
    const form = canvasElement.querySelector("form");
    const picker = canvasElement.querySelector("violet-date-picker") as VioletDatePicker | null;
    const input = picker?.shadowRoot?.querySelector(
      'input[type="date"]',
    ) as HTMLInputElement | null;

    await expect(input?.value).toBe("2026-03-23");
    await expect(picker?.checkValidity()).toBe(true);

    const formData = new FormData(form as HTMLFormElement);
    await expect(formData.get("planting-date")).toBe("2026-03-23");
  },
};

export const Empty: Story = {
  args: {
    value: "",
    supportingText: "Choose a harvest start date.",
  },
};

export const Compact: Story = {
  args: {
    density: "compact",
  },
};

export const Natural: Story = {
  args: {
    density: "natural",
  },
};

export const Comfortable: Story = {
  args: {
    density: "comfortable",
  },
};

export const Invalid: Story = {
  args: {
    value: "",
    required: true,
    invalid: true,
    errorText: "Please choose a date.",
  },
  play: async ({ canvasElement }) => {
    const picker = canvasElement.querySelector("violet-date-picker") as VioletDatePicker | null;
    await expect(picker?.checkValidity()).toBe(false);
  },
};

export const Disabled: Story = {
  args: {
    disabled: true,
    value: "2026-03-23",
    supportingText: "Date editing is inherited from the parent plan.",
  },
};

export const State: Story = {
  play: async ({ canvasElement }) => {
    const picker = canvasElement.querySelector("violet-date-picker") as VioletDatePicker;
    const toggle = picker.shadowRoot?.querySelector(".toggle") as HTMLButtonElement;
    const panel = picker.shadowRoot?.querySelector(".panel") as HTMLElement;
    const pick = async (iso: string) => {
      await person(picker, "open", () => userEvent.click(toggle));
      await waitFor(() => expect(picker.open).toBe(true));
      const calendar = picker.shadowRoot?.querySelector("violet-calendar") as HTMLElement;
      await person(picker, "value", () =>
        userEvent.click(
          calendar.shadowRoot?.querySelector(`[data-date="${iso}"]`) as HTMLButtonElement,
        ),
      );
      await waitFor(() => expect(picker.open).toBe(false));
    };
    await pick("2026-03-25");
    // Picking the chosen day again only closes the calendar.
    await pick("2026-03-25");
    await person(picker, "open", () => userEvent.click(toggle));
    await person(picker, "open", () => userEvent.keyboard("{Escape}"));
    await script(picker, "open", true);
    await claim(picker, "state:open", "shows-the-calendar", () => {
      expect(panel.hidden).toBe(false);
      expect(toggle).toHaveAttribute("aria-expanded", "true");
    });
    await script(picker, "open", true);
    await script(picker, "open", false);
    await claim(picker, "state:open", "hides-the-calendar", () => {
      expect(panel.hidden).toBe(true);
      expect(toggle).toHaveAttribute("aria-expanded", "false");
    });
    await script(picker, "value", "2026-04-02");
    const input = picker.shadowRoot?.querySelector<HTMLInputElement>('input[type="date"]');
    await claim(picker, "state:value", "shows-the-date", () =>
      expect(input?.value).toBe("2026-04-02"),
    );
  },
};
