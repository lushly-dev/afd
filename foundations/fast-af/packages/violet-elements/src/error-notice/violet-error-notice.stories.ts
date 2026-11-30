import { expect, fn, userEvent } from "@lushly-dev/specimen/test";
import type { Meta, StoryObj } from "@lushly-dev/specimen/types";

import "./violet-error-notice.define";
import type { VioletErrorNotice } from "./violet-error-notice";

type ErrorNoticeStoryArgs = {
  heading: string;
  message: string;
  suggestion: string;
  retryable: boolean;
  retryLabel: string;
  busy: boolean;
};

function renderNotice(args: ErrorNoticeStoryArgs): HTMLElement {
  const wrapper = document.createElement("div");
  wrapper.style.maxInlineSize = "32rem";
  const notice = document.createElement("violet-error-notice") as VioletErrorNotice;
  if (args.heading) notice.setAttribute("heading", args.heading);
  notice.setAttribute("message", args.message);
  if (args.suggestion) notice.setAttribute("suggestion", args.suggestion);
  if (args.retryLabel) notice.setAttribute("retry-label", args.retryLabel);
  notice.retryable = args.retryable;
  notice.busy = args.busy;
  wrapper.append(notice);
  return wrapper;
}

const meta = {
  title: "Components/Error Notice",
  component: "violet-error-notice",
  tags: ["autodocs"],
  parameters: {
    docs: {
      description: {
        component:
          "A failure with what went wrong, what to do next and an optional retry. It takes plain properties; the application maps a failed result's message, suggestion and retryable flag onto it.",
      },
    },
  },
  args: {
    heading: "Could not save the planting plan",
    message: "The nursery's stock service did not answer in time.",
    suggestion: "Check your connection, then retry. Your changes are kept.",
    retryable: true,
    retryLabel: "Retry",
    busy: false,
  },
  render: renderNotice,
} satisfies Meta<ErrorNoticeStoryArgs>;

export default meta;

type Story = StoryObj<ErrorNoticeStoryArgs>;

export const Overview: Story = {
  play: async ({ canvasElement }) => {
    const notice = canvasElement.querySelector("violet-error-notice") as VioletErrorNotice;
    const onRetry = fn();
    notice.addEventListener("retry", onRetry);
    const retry = notice.shadowRoot?.querySelector<HTMLElement>('[part="retry-button"]');
    await expect(retry).toBeTruthy();
    await userEvent.click(retry as HTMLElement);
    await expect(onRetry).toHaveBeenCalledTimes(1);
  },
};

export const NotRetryable: Story = {
  args: {
    heading: "",
    message: "Todo todo-42 not found",
    suggestion: "Use todo-list to see available todos",
    retryable: false,
  },
};

export const Retrying: Story = {
  args: { busy: true, retryLabel: "Try again" },
};

export const PatternErrorRecovery: Story = {
  parameters: {
    specimen: {
      patternSetup: { library: "afd-defaults", pattern: "error-recovery", setup: "default" },
    },
  },
  args: {
    heading: "",
    message: "Todo todo-42 not found",
    suggestion: "Use todo-list to see available todos",
    retryable: true,
    retryLabel: "Retry",
    busy: false,
  },
};
