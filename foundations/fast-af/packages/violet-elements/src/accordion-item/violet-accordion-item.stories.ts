import { claim, person, script } from "@lushly-dev/specimen/evidence";
import { expect, userEvent, waitFor } from "@lushly-dev/specimen/test";
import type { Meta, StoryObj } from "@lushly-dev/specimen/types";

import "../accordion/violet-accordion.define";
import "./violet-accordion-item.define";
import type { VioletAccordionItem } from "./violet-accordion-item";

type VioletAccordionItemStoryArgs = {
  expanded: boolean;
  disabled: boolean;
};

function renderItem(args: VioletAccordionItemStoryArgs): HTMLElement {
  const wrapper = document.createElement("div");
  wrapper.style.maxInlineSize = "42rem";

  const item = document.createElement("violet-accordion-item");
  if (args.expanded) {
    item.setAttribute("expanded", "");
  }
  if (args.disabled) {
    item.setAttribute("disabled", "");
  }

  const heading = document.createElement("span");
  heading.slot = "heading";
  heading.textContent = "Propagation planning";

  item.append(
    heading,
    "Coordinate sowing windows, propagation media, and bench allocation before crop launch.",
  );
  wrapper.append(item);
  return wrapper;
}

const meta = {
  title: "Components/Accordion Item",
  component: "violet-accordion-item",
  tags: ["autodocs"],
  parameters: {
    docs: {
      description: {
        component:
          "Standalone accordion item primitive with a slotted heading trigger and expandable panel body.",
      },
    },
  },
  argTypes: {
    expanded: { control: "boolean" },
    disabled: { control: "boolean" },
  },
  render: (args: VioletAccordionItemStoryArgs) => renderItem(args),
} satisfies Meta<VioletAccordionItemStoryArgs>;

export default meta;

type Story = StoryObj<VioletAccordionItemStoryArgs>;

export const Overview: Story = {
  args: {
    expanded: false,
    disabled: false,
  },
  play: async ({ canvasElement }) => {
    const item = canvasElement.querySelector("violet-accordion-item");
    const trigger = item?.shadowRoot?.querySelector(".trigger") as HTMLButtonElement | null;
    if (!item || !trigger) {
      throw new Error("Expected violet-accordion-item to render.");
    }

    await userEvent.click(trigger);

    await waitFor(() => {
      expect(item.hasAttribute("expanded")).toBe(true);
    });
  },
};

export const Expanded: Story = {
  args: {
    expanded: true,
    disabled: false,
  },
};

export const Disabled: Story = {
  args: {
    expanded: false,
    disabled: true,
  },
};

const triggerOf = (item: Element) =>
  item.shadowRoot?.querySelector(".trigger") as HTMLButtonElement;

export const State: Story = {
  args: { expanded: false, disabled: false },
  play: async ({ canvasElement }) => {
    const item = canvasElement.querySelector("violet-accordion-item") as VioletAccordionItem;
    await person(item, "expanded", () => userEvent.click(triggerOf(item)));
    await person(item, "expanded", () => userEvent.click(triggerOf(item)));
    await script(item, "expanded", true);
    await claim(item, "state:expanded", "shows-the-panel", () =>
      expect(item.shadowRoot?.querySelector(".panel")?.hasAttribute("hidden")).toBe(false),
    );
  },
};

/** In a single-expand accordion, opening one item collapses the open one, which announces it. */
export const StateInSingleAccordion: Story = {
  args: { expanded: false, disabled: false },
  render: () => {
    const accordion = document.createElement("violet-accordion");
    accordion.setAttribute("expand-mode", "single");
    accordion.style.maxInlineSize = "42rem";
    accordion.innerHTML = `
        <violet-accordion-item expanded>
            <span slot="heading">Propagation planning</span>
            Coordinate sowing windows and bench allocation.
        </violet-accordion-item>
        <violet-accordion-item>
            <span slot="heading">Irrigation</span>
            Set moisture thresholds and automation windows.
        </violet-accordion-item>
    `;
    return accordion;
  },
  play: async ({ canvasElement }) => {
    const [first, second] = Array.from(
      canvasElement.querySelectorAll("violet-accordion-item"),
    ) as VioletAccordionItem[];
    await person(first, "expanded", () => userEvent.click(triggerOf(second)));
    await expect(second.expanded).toBe(true);
    await script(first, "expanded", true);
    await claim(first, "state:expanded", "shows-the-panel", () =>
      expect(first.shadowRoot?.querySelector(".panel")?.hasAttribute("hidden")).toBe(false),
    );
  },
};
