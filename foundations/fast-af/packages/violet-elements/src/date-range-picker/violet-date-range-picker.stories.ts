import { claim, person, script } from "@lushly-dev/specimen/evidence";
import { expect, userEvent, waitFor } from "@lushly-dev/specimen/test";
import type { Meta, StoryObj } from "@lushly-dev/specimen/types";

import "./violet-date-range-picker.define";
import type { VioletDateRangePicker } from "./violet-date-range-picker";

type Story = StoryObj<VioletDateRangePicker>;

const meta: Meta<VioletDateRangePicker> = {
  title: "Components/Date Range Picker",
  component: "violet-date-range-picker",
  tags: ["autodocs"],
  parameters: {
    docs: {
      story: {
        inline: false,
        height: "360px",
      },
      description: {
        component:
          "Shared-calendar date range picker that keeps canonical start and end ISO dates while presenting one range-selection surface.",
      },
    },
  },
  args: {
    label: "Harvest window",
    supportingText: "Choose the planned harvest period for this crop plan.",
    start: "2026-03-20",
    end: "2026-03-27",
    min: "2026-03-01",
    max: "2026-04-30",
    locale: "en-US",
    required: false,
    invalid: false,
    disabled: false,
    density: "natural",
    errorText: "",
  },
  argTypes: {
    density: { control: "radio", options: ["compact", "natural", "comfortable"] },
  },
  render: (args) => {
    const label = args.label ? `label="${args.label}"` : "";
    const supporting = args.supportingText ? `supporting-text="${args.supportingText}"` : "";
    const error = args.errorText ? `error-text="${args.errorText}"` : "";
    const start = args.start ? `start="${args.start}"` : "";
    const end = args.end ? `end="${args.end}"` : "";
    const min = args.min ? `min="${args.min}"` : "";
    const max = args.max ? `max="${args.max}"` : "";
    const locale = args.locale ? `locale="${args.locale}"` : "";
    const density = args.density ? `density="${args.density}"` : "";
    const required = args.required ? "required" : "";
    const invalid = args.invalid ? "invalid" : "";
    const disabled = args.disabled ? "disabled" : "";

    return `
            <div style="min-block-size: 22rem; max-inline-size: 24rem;">
                <violet-date-range-picker ${label} ${supporting} ${error} ${start} ${end} ${min} ${max} ${locale} ${density} ${required} ${invalid} ${disabled}></violet-date-range-picker>
            </div>
        `;
  },
};

export default meta;

export const Overview: Story = {
  play: async ({ canvasElement }) => {
    const picker = canvasElement.querySelector(
      "violet-date-range-picker",
    ) as VioletDateRangePicker | null;
    await expect(picker?.start).toBe("2026-03-20");
    await expect(picker?.end).toBe("2026-03-27");
  },
};

export const Empty: Story = {
  args: {
    start: "",
    end: "",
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
    start: "",
    end: "",
    required: true,
    invalid: true,
    errorText: "Please choose a harvest window.",
  },
  play: async ({ canvasElement }) => {
    const picker = canvasElement.querySelector(
      "violet-date-range-picker",
    ) as VioletDateRangePicker | null;
    await expect(picker?.checkValidity()).toBe(false);
  },
};

export const Disabled: Story = {
  args: {
    disabled: true,
    start: "2026-03-20",
    end: "2026-03-27",
    supportingText: "This range is inherited from the parent greenhouse template.",
  },
};

export const State: Story = {
  play: async ({ canvasElement }) => {
    const picker = canvasElement.querySelector("violet-date-range-picker") as VioletDateRangePicker;
    const trigger = picker.shadowRoot?.querySelector(".trigger") as HTMLButtonElement;
    const panel = picker.shadowRoot?.querySelector(".panel") as HTMLElement;
    const calendar = picker.shadowRoot?.querySelector("violet-calendar");
    const day = (iso: string) =>
      calendar?.shadowRoot?.querySelector(`[data-date="${iso}"]`) as HTMLButtonElement;
    await person(picker, "open", () => userEvent.click(trigger));
    await waitFor(() => expect(picker.open).toBe(true));
    // A new start clears the end, so one emission holds both.
    await person(picker, "start", () => userEvent.click(day("2026-03-10")));
    // Completing the range closes the calendar with reason selection.
    await person(picker, "end", () => userEvent.click(day("2026-03-12")));
    await waitFor(() => expect(picker.open).toBe(false));
    await person(picker, "open", () => userEvent.click(trigger));
    await person(picker, "open", () => userEvent.keyboard("{Escape}"));
    await script(picker, "open", true);
    await claim(picker, "state:open", "shows-the-calendar", () => {
      expect(panel.hidden).toBe(false);
      expect(trigger).toHaveAttribute("aria-expanded", "true");
    });
    await script(picker, "open", true);
    await script(picker, "open", false);
    await claim(picker, "state:open", "hides-the-calendar", () => {
      expect(panel.hidden).toBe(true);
      expect(trigger).toHaveAttribute("aria-expanded", "false");
    });
    await script(picker, "start", "2026-03-05");
    await claim(picker, "state:start", "shows-the-start", () =>
      expect(trigger).toHaveTextContent("Mar 5, 2026"),
    );
    await script(picker, "end", "2026-03-16");
    await claim(picker, "state:end", "shows-the-end", () =>
      expect(trigger).toHaveTextContent("Mar 16, 2026"),
    );
  },
};
