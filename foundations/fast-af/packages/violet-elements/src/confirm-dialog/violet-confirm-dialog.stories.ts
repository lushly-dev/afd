import { claim, person, script } from "@lushly-dev/specimen/evidence";
import { expect, fn, userEvent, waitFor } from "@lushly-dev/specimen/test";
import type { Meta, StoryObj } from "@lushly-dev/specimen/types";

import "../button/violet-button.define";
import "./violet-confirm-dialog.define";
import type { VioletConfirmDialog } from "./violet-confirm-dialog";

type ConfirmDialogStoryArgs = {
  heading: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
  destructive: boolean;
  busy: boolean;
  errorMessage: string;
  openerLabel: string;
  initiallyOpen: boolean;
};

/** An opener that shows the dialog, and the dialog: open from the start when initiallyOpen is set. */
function renderConfirm(args: ConfirmDialogStoryArgs): HTMLElement {
  const wrapper = document.createElement("div");
  const opener = document.createElement("violet-button");
  opener.setAttribute("appearance", "secondary");
  opener.textContent = args.openerLabel;
  const dialog = document.createElement("violet-confirm-dialog") as VioletConfirmDialog;
  dialog.setAttribute("heading", args.heading);
  dialog.setAttribute("message", args.message);
  dialog.setAttribute("confirm-label", args.confirmLabel);
  dialog.setAttribute("cancel-label", args.cancelLabel);
  dialog.destructive = args.destructive;
  dialog.busy = args.busy;
  if (args.errorMessage) dialog.setAttribute("error-message", args.errorMessage);
  opener.addEventListener("click", () => dialog.show());
  wrapper.append(opener);
  if (!args.initiallyOpen) {
    wrapper.append(dialog);
    return wrapper;
  }
  // Connect it already open once the opener is mounted and focused, as a click would leave it, so
  // focus returns there; opening on connect also skips the fade-in an accessibility check would catch.
  dialog.open = true;
  queueMicrotask(() => {
    opener.focus();
    wrapper.append(dialog);
  });
  return wrapper;
}

const meta = {
  title: "Components/Confirm Dialog",
  component: "violet-confirm-dialog",
  tags: ["autodocs"],
  parameters: {
    docs: {
      description: {
        component:
          "A modal confirmation before an action runs. Cancel has focus when it opens and Escape cancels; busy and error-message show the action running and failing while the dialog stays open.",
      },
    },
  },
  args: {
    heading: "Delete member permanently?",
    message: "This permanently deletes Ada's member record and their planting history.",
    confirmLabel: "Delete permanently",
    cancelLabel: "Cancel",
    destructive: true,
    busy: false,
    errorMessage: "",
    openerLabel: "Remove member",
    initiallyOpen: true,
  },
  render: renderConfirm,
} satisfies Meta<ConfirmDialogStoryArgs>;

export default meta;

type Story = StoryObj<ConfirmDialogStoryArgs>;

export const Overview: Story = {
  play: async ({ canvasElement }) => {
    const dialog = canvasElement.querySelector("violet-confirm-dialog") as VioletConfirmDialog;
    await waitFor(() => expect(dialog.open).toBe(true));
    const onConfirm = fn();
    dialog.addEventListener("confirm", onConfirm);
    const confirm = dialog.shadowRoot?.querySelector<HTMLElement>('[part="confirm-button"]');
    await userEvent.click(confirm as HTMLElement);
    await expect(onConfirm).toHaveBeenCalledTimes(1);
    await expect(dialog.open).toBe(true);
  },
};

export const Closed: Story = {
  args: { initiallyOpen: false },
};

export const Busy: Story = {
  args: { busy: true },
};

export const Failed: Story = {
  args: {
    errorMessage:
      "The member could not be deleted: the server refused the request. Try again later.",
  },
};

export const NotDestructive: Story = {
  args: {
    heading: "Publish the spring plan?",
    message: "Everyone on the team will see the plan and its schedule.",
    confirmLabel: "Publish",
    cancelLabel: "Not now",
    destructive: false,
    openerLabel: "Publish plan",
  },
};

export const PatternDestructiveConfirm: Story = {
  parameters: {
    specimen: {
      patternSetup: { library: "afd-defaults", pattern: "destructive-confirm", setup: "default" },
    },
  },
};

/** A script's open and close echo with no reason; Cancel and Escape carry theirs, and confirming changes nothing. */
export const State: Story = {
  args: { initiallyOpen: false },
  play: async ({ canvasElement }) => {
    const dialog = canvasElement.querySelector("violet-confirm-dialog") as VioletConfirmDialog;
    const part = (name: string) =>
      dialog.shadowRoot?.querySelector<HTMLElement>(`[part="${name}"]`) as HTMLElement;
    await script(dialog, "open", true);
    await person(dialog, "open", () => userEvent.click(part("cancel-button")));
    await script(dialog, "open", true);
    await person(dialog, "open", () => userEvent.keyboard("{Escape}"));
    await script(dialog, "open", true);
    await person(dialog, "open", () => userEvent.click(part("confirm-button")));
    await script(dialog, "open", false);
    await claim(dialog, "state:open", "closes-the-native-dialog", async () => {
      const inner = dialog.shadowRoot?.querySelector("violet-dialog") as HTMLElement;
      const native = inner.shadowRoot?.querySelector("dialog") as HTMLDialogElement;
      await waitFor(() => expect(native.open).toBe(false));
      // Its fade-out ends, or is cancelled, before the page is checked.
      await Promise.allSettled(
        native.getAnimations({ subtree: true }).map((animation) => animation.finished),
      );
    });
  },
};
