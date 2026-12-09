import { claim, person, script } from "@lushly-dev/specimen/evidence";
import { expect, userEvent } from "@lushly-dev/specimen/test";
import type { Meta, StoryObj } from "@lushly-dev/specimen/types";

import "./violet-pagination.define";
import type { VioletPagination } from "./violet-pagination";

type VioletPaginationStoryArgs = {
  label: string;
  page: number;
  pageCount: number;
  siblingCount: number;
  boundaryCount: number;
  disabled: boolean;
};

function renderPagination(args: VioletPaginationStoryArgs): VioletPagination {
  const pagination = document.createElement("violet-pagination") as VioletPagination;
  pagination.label = args.label;
  pagination.page = args.page;
  pagination.pageCount = args.pageCount;
  pagination.siblingCount = args.siblingCount;
  pagination.boundaryCount = args.boundaryCount;
  pagination.disabled = args.disabled;
  return pagination;
}

const meta = {
  title: "Components/Pagination",
  component: "violet-pagination",
  tags: ["autodocs"],
  parameters: {
    docs: {
      description: {
        component:
          "Router-agnostic pagination navigation with current-page semantics and collapsed ranges.",
      },
    },
  },
  argTypes: {
    label: { control: "text" },
    page: { control: { type: "number", min: 1 } },
    pageCount: { control: { type: "number", min: 1 } },
    siblingCount: { control: { type: "number", min: 0 } },
    boundaryCount: { control: { type: "number", min: 0 } },
    disabled: { control: "boolean" },
  },
  render: (args: VioletPaginationStoryArgs) => renderPagination(args),
} satisfies Meta<VioletPaginationStoryArgs>;

export default meta;

type Story = StoryObj<VioletPaginationStoryArgs>;

export const Overview: Story = {
  args: {
    label: "Crop pages",
    page: 4,
    pageCount: 9,
    siblingCount: 1,
    boundaryCount: 1,
    disabled: false,
  },
  play: async ({ canvasElement }) => {
    const pagination = canvasElement.querySelector("violet-pagination") as VioletPagination | null;
    if (!pagination) {
      throw new Error("Expected pagination to render.");
    }

    const button = pagination.shadowRoot?.querySelector(
      '[aria-label="Go to page 5"]',
    ) as HTMLButtonElement | null;
    if (!button) {
      throw new Error("Expected the page 5 button to render.");
    }
    await userEvent.click(button);

    const current = pagination.shadowRoot?.querySelector("[aria-current='page']");
    await expect(pagination.page).toBe(5);
    await expect(current?.textContent?.trim()).toBe("5");
  },
};

export const CompactWindow: Story = {
  args: {
    label: "Orders pages",
    page: 12,
    pageCount: 24,
    siblingCount: 0,
    boundaryCount: 1,
    disabled: false,
  },
};

export const Disabled: Story = {
  args: {
    label: "Archive pages",
    page: 2,
    pageCount: 5,
    siblingCount: 1,
    boundaryCount: 1,
    disabled: true,
  },
};

export const State: Story = {
  args: {
    label: "Search results pages",
    page: 1,
    pageCount: 10,
    siblingCount: 1,
    boundaryCount: 1,
    disabled: false,
  },
  play: async ({ canvasElement }) => {
    const pagination = canvasElement.querySelector("violet-pagination") as VioletPagination;
    const button = (part: string) =>
      pagination.shadowRoot?.querySelector(`[part~="${part}"]`) as HTMLButtonElement;
    await person(pagination, "page", () => userEvent.click(button("next-button")));
    await person(pagination, "page", () =>
      userEvent.click(
        pagination.shadowRoot?.querySelector("[aria-label='Go to page 3']") as HTMLButtonElement,
      ),
    );
    await script(pagination, "page", 7);
    await claim(pagination, "state:page", "marks-the-page", () =>
      expect(button("current-button").textContent?.trim()).toBe("7"),
    );
  },
};
