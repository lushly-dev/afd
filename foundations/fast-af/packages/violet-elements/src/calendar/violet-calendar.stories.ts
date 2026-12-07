import { claim, person, script } from "@lushly-dev/specimen/evidence";
import { expect, userEvent } from "@lushly-dev/specimen/test";
import type { Meta, StoryObj } from "@lushly-dev/specimen/types";

import "./violet-calendar.define";
import type { VioletCalendar } from "./violet-calendar";

type Story = StoryObj<VioletCalendar>;

const meta: Meta<VioletCalendar> = {
  title: "Components/Calendar",
  component: "violet-calendar",
  tags: ["autodocs"],
  parameters: {
    docs: {
      description: {
        component:
          "Reusable month-grid calendar primitive used by the Violet date picker family. It supports single-date and range selection, keyboard navigation, and locale-aware weekday and month labels.",
      },
    },
  },
  render: (args) => {
    const selectionMode = args.selectionMode ? `selection-mode="${args.selectionMode}"` : "";
    const locale = args.locale ? `locale="${args.locale}"` : "";
    const value = args.value ? `value="${args.value}"` : "";
    const start = args.start ? `start="${args.start}"` : "";
    const end = args.end ? `end="${args.end}"` : "";
    const min = args.min ? `min="${args.min}"` : "";
    const max = args.max ? `max="${args.max}"` : "";
    const disabled = args.disabled ? "disabled" : "";

    return `
            <div style="max-inline-size: 20rem;">
                <violet-calendar ${selectionMode} ${locale} ${value} ${start} ${end} ${min} ${max} ${disabled}></violet-calendar>
            </div>
        `;
  },
};

export default meta;

export const Overview: Story = {
  args: {
    locale: "en-US",
    value: "2026-03-23",
  },
  play: async ({ canvasElement }) => {
    const calendar = canvasElement.querySelector("violet-calendar");
    await expect(
      calendar?.shadowRoot?.querySelector(".heading")?.textContent?.trim().length,
    ).toBeGreaterThan(0);
  },
};

export const RangeSelection: Story = {
  args: {
    selectionMode: "range",
    locale: "en-US",
    start: "2026-03-20",
    end: "2026-03-24",
  },
};

export const Constrained: Story = {
  args: {
    locale: "en-US",
    value: "2026-03-23",
    min: "2026-03-18",
    max: "2026-03-28",
  },
};

export const Disabled: Story = {
  args: {
    locale: "en-US",
    value: "2026-03-23",
    disabled: true,
  },
  play: async ({ canvasElement }) => {
    const calendar = canvasElement.querySelector("violet-calendar");
    const buttons = [...(calendar?.shadowRoot?.querySelectorAll("button") ?? [])];
    await expect(buttons.length).toBeGreaterThan(0);
    await expect(buttons.filter((button) => !button.disabled)).toEqual([]);
  },
};

const dayIn = (calendar: HTMLElement, iso: string) =>
  calendar.shadowRoot?.querySelector(`[data-date="${iso}"]`) as HTMLButtonElement;

export const State: Story = {
  args: { locale: "en-US", value: "2026-03-23" },
  play: async ({ canvasElement }) => {
    const calendar = canvasElement.querySelector("violet-calendar") as VioletCalendar;
    await person(calendar, "value", () => userEvent.click(dayIn(calendar, "2026-03-12")));
    await person(calendar, "value", () => userEvent.click(dayIn(calendar, "2026-03-12")));
    await script(calendar, "value", "2026-03-18");
    await claim(calendar, "state:value", "marks-the-day", () =>
      expect(dayIn(calendar, "2026-03-18").classList.contains("selected")).toBe(true),
    );
  },
};

export const StateRange: Story = {
  args: { selectionMode: "range", locale: "en-US", start: "2026-03-20", end: "2026-03-24" },
  play: async ({ canvasElement }) => {
    const calendar = canvasElement.querySelector("violet-calendar") as VioletCalendar;
    // A new start clears the end, so one emission holds both.
    await person(calendar, "start", () => userEvent.click(dayIn(calendar, "2026-03-10")));
    await person(calendar, "end", () => userEvent.click(dayIn(calendar, "2026-03-12")));
    await script(calendar, "start", "2026-03-05");
    await claim(calendar, "state:start", "marks-the-start", () =>
      expect(dayIn(calendar, "2026-03-05").classList.contains("range-start")).toBe(true),
    );
    await script(calendar, "end", "2026-03-16");
    await claim(calendar, "state:end", "marks-the-end", () =>
      expect(dayIn(calendar, "2026-03-16").classList.contains("range-end")).toBe(true),
    );
  },
};
