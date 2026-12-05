import { expect, fn, userEvent } from "@lushly-dev/specimen/test";
import type { Meta, StoryObj } from "@lushly-dev/specimen/types";

import "./violet-task-status.define";
import type { VioletTaskState, VioletTaskStatus } from "./violet-task-status";

type TaskStatusStoryArgs = {
  state: VioletTaskState;
  heading: string;
  message: string;
  cancellable: boolean;
  cancelLabel: string;
  respondLabel: string;
};

function renderTask(args: TaskStatusStoryArgs): HTMLElement {
  const wrapper = document.createElement("div");
  wrapper.style.maxInlineSize = "32rem";
  const task = document.createElement("violet-task-status") as VioletTaskStatus;
  task.setAttribute("state", args.state);
  if (args.heading) task.setAttribute("heading", args.heading);
  if (args.message) task.setAttribute("message", args.message);
  if (args.cancelLabel) task.setAttribute("cancel-label", args.cancelLabel);
  if (args.respondLabel) task.setAttribute("respond-label", args.respondLabel);
  task.cancellable = args.cancellable;
  wrapper.append(task);
  return wrapper;
}

const meta = {
  title: "Components/Task Status",
  component: "violet-task-status",
  tags: ["autodocs"],
  parameters: {
    docs: {
      description: {
        component:
          "The state of a long-running task in a polite status region, with respond and cancel actions. It takes plain properties; the application maps a task's status and status message onto it.",
      },
    },
  },
  argTypes: {
    state: {
      control: "select",
      options: ["working", "input_required", "completed", "failed", "cancelled"],
    },
  },
  args: {
    state: "working",
    heading: "Import contacts",
    message: "Reading 1,240 rows.",
    cancellable: true,
    cancelLabel: "Cancel",
    respondLabel: "Provide input",
  },
  render: renderTask,
} satisfies Meta<TaskStatusStoryArgs>;

export default meta;

type Story = StoryObj<TaskStatusStoryArgs>;

export const Overview: Story = {
  play: async ({ canvasElement }) => {
    const task = canvasElement.querySelector("violet-task-status") as VioletTaskStatus;
    const onCancel = fn();
    task.addEventListener("task-cancel", onCancel);
    const cancel = task.shadowRoot?.querySelector<HTMLElement>('[part="cancel-button"]');
    await expect(cancel).toBeTruthy();
    await userEvent.click(cancel as HTMLElement);
    await expect(onCancel).toHaveBeenCalledTimes(1);
  },
};

export const InputRequired: Story = {
  args: {
    state: "input_required",
    message: "Choose which list to merge into.",
    respondLabel: "Choose list",
  },
  play: async ({ canvasElement }) => {
    const task = canvasElement.querySelector("violet-task-status") as VioletTaskStatus;
    const onRespond = fn();
    task.addEventListener("respond", onRespond);
    const respond = task.shadowRoot?.querySelector<HTMLElement>('[part="respond-button"]');
    await expect(respond).toBeTruthy();
    await userEvent.click(respond as HTMLElement);
    await expect(onRespond).toHaveBeenCalledTimes(1);
  },
};

export const CustomCancel: Story = {
  args: { cancelLabel: "Stop import" },
};

export const Completed: Story = {
  args: { state: "completed", message: "Imported 1,240 contacts." },
};

export const Failed: Story = {
  args: { state: "failed", message: "The file could not be read." },
};

export const Cancelled: Story = {
  args: { state: "cancelled", message: "Stopped after 300 rows." },
};

export const PatternProgressAndPlan: Story = {
  parameters: {
    specimen: {
      patternSetup: { library: "afd-defaults", pattern: "progress-and-plan", setup: "default" },
    },
  },
  args: {
    state: "working",
    heading: "Import contacts",
    message: "Reading 1,240 rows from the shared planting spreadsheet.",
    cancellable: true,
    cancelLabel: "Cancel",
    respondLabel: "Provide input",
  },
};
