import { expect, fn, userEvent } from "@lushly-dev/specimen/test";
import type { Meta, StoryObj } from "@lushly-dev/specimen/types";

import "./violet-undo-notice.define";
import type { VioletUndoNotice } from "./violet-undo-notice";

type UndoNoticeStoryArgs = {
  heading: string;
  message: string;
  undoLabel: string;
  busy: boolean;
  dismissible: boolean;
};

function renderNotice(args: UndoNoticeStoryArgs): HTMLElement {
  const wrapper = document.createElement("div");
  wrapper.style.maxInlineSize = "32rem";
  const notice = document.createElement("violet-undo-notice") as VioletUndoNotice;
  if (args.heading) notice.setAttribute("heading", args.heading);
  notice.setAttribute("message", args.message);
  if (args.undoLabel) notice.setAttribute("undo-label", args.undoLabel);
  notice.busy = args.busy;
  notice.dismissible = args.dismissible;
  wrapper.append(notice);
  return wrapper;
}

const meta = {
  title: "Components/Undo Notice",
  component: "violet-undo-notice",
  tags: ["autodocs"],
  parameters: {
    docs: {
      description: {
        component:
          "A polite status notice for a completed reversible action with an immediate Undo button. It takes plain properties; the application maps a reversible result onto it and runs its undo command when undo fires.",
      },
    },
  },
  args: {
    heading: "",
    message: "Archived 3 completed todos.",
    undoLabel: "Undo",
    busy: false,
    dismissible: false,
  },
  render: renderNotice,
} satisfies Meta<UndoNoticeStoryArgs>;

export default meta;

type Story = StoryObj<UndoNoticeStoryArgs>;

export const Overview: Story = {
  play: async ({ canvasElement }) => {
    const notice = canvasElement.querySelector("violet-undo-notice") as VioletUndoNotice;
    const onUndo = fn();
    notice.addEventListener("undo", onUndo);
    const undo = notice.shadowRoot?.querySelector<HTMLElement>('[part="undo-button"]');
    await expect(undo).toBeTruthy();
    await userEvent.click(undo as HTMLElement);
    await expect(onUndo).toHaveBeenCalledTimes(1);
  },
};

export const Dismissible: Story = {
  args: {
    heading: "Draft deleted",
    message: "Quarterly planting plan was moved to trash.",
    dismissible: true,
  },
  play: async ({ canvasElement }) => {
    const notice = canvasElement.querySelector("violet-undo-notice") as VioletUndoNotice;
    const onDismiss = fn();
    notice.addEventListener("dismiss", onDismiss);
    const alert = notice.shadowRoot?.querySelector<HTMLElement>('[part="alert"]');
    const dismiss = alert?.shadowRoot?.querySelector<HTMLElement>('[part="dismiss-button"]');
    await expect(dismiss).toBeTruthy();
    await userEvent.click(dismiss as HTMLElement);
    await expect(onDismiss).toHaveBeenCalledTimes(1);
  },
};

export const Undoing: Story = {
  args: {
    message: "Archived 3 completed todos.",
    undoLabel: "Undo archive",
    busy: true,
  },
};

export const PatternUndoOffer: Story = {
  parameters: {
    specimen: {
      patternSetup: { library: "afd-defaults", pattern: "undo-offer", setup: "default" },
    },
  },
  args: {
    heading: "",
    message: "Todo marked complete.",
    undoLabel: "Undo",
    busy: false,
    dismissible: false,
  },
};
