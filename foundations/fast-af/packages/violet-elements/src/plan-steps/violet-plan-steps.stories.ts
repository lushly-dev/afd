import { expect } from "@lushly-dev/specimen/test";
import type { Meta, StoryObj } from "@lushly-dev/specimen/types";

import "./violet-plan-steps.define";
import type { VioletPlanStep, VioletPlanSteps } from "./violet-plan-steps";

type PlanStepsStoryArgs = {
  label: string;
  steps: VioletPlanStep[];
};

function renderPlan(args: PlanStepsStoryArgs): HTMLElement {
  const wrapper = document.createElement("div");
  wrapper.style.maxInlineSize = "32rem";
  const plan = document.createElement("violet-plan-steps") as VioletPlanSteps;
  if (args.label) plan.setAttribute("label", args.label);
  plan.steps = args.steps;
  wrapper.append(plan);
  return wrapper;
}

const meta = {
  title: "Components/Plan Steps",
  component: "violet-plan-steps",
  tags: ["autodocs"],
  parameters: {
    docs: {
      description: {
        component:
          "The steps of a multi-step plan, each named with its state, under a polite status line. It takes plain properties; the application maps a result's plan onto steps.",
      },
    },
  },
  args: {
    label: "Import plan",
    steps: [
      { id: "fetch", label: "Fetch sources", status: "complete" },
      { id: "validate", label: "Validate records", status: "in_progress" },
      { id: "save", label: "Save results", status: "pending" },
    ],
  },
  render: renderPlan,
} satisfies Meta<PlanStepsStoryArgs>;

export default meta;

type Story = StoryObj<PlanStepsStoryArgs>;

export const Overview: Story = {
  play: async ({ canvasElement }) => {
    const plan = canvasElement.querySelector("violet-plan-steps") as VioletPlanSteps;
    const summary = plan.shadowRoot?.querySelector('[part="summary"]');
    await expect(summary?.getAttribute("role")).toBe("status");
    await expect(summary?.textContent).toBe("1 of 3 steps done. Now: Validate records");
  },
};

export const Failed: Story = {
  args: {
    steps: [
      { id: "fetch", label: "Fetch sources", status: "complete" },
      {
        id: "validate",
        label: "Validate records",
        status: "failed",
        detail: "Row 4 has no id.",
      },
      { id: "save", label: "Save results", status: "skipped" },
    ],
  },
};

export const Complete: Story = {
  args: {
    steps: [
      { id: "fetch", label: "Fetch sources", status: "complete" },
      { id: "validate", label: "Validate records", status: "complete" },
      { id: "save", label: "Save results", status: "complete" },
    ],
  },
};

export const PatternProgressAndPlan: Story = {
  parameters: {
    specimen: {
      patternSetup: { library: "afd-defaults", pattern: "progress-and-plan", setup: "default" },
    },
  },
  args: {
    label: "Plan",
    steps: [
      { id: "fetch", label: "Fetch the quarterly planting records", status: "complete" },
      { id: "validate", label: "Validate every record", status: "in_progress" },
      { id: "save", label: "Save the merged schedule", status: "pending" },
    ],
  },
};
