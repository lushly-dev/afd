import {
  attr,
  css,
  FASTElement,
  html,
  observable,
  type PartialFASTElementDefinition,
  repeat,
  when,
} from "@lushly-dev/fast-element";
import { violetSurfaceTokenDefaults } from "../theme/violet-token-defaults";

/** The state of one step of a plan, with the values of an AFD plan step's status. */
export type VioletPlanStepStatus = "pending" | "in_progress" | "complete" | "failed" | "skipped";

/** One step of a plan, in plain text. */
export interface VioletPlanStep {
  /** Identifies the step among the plan's steps. */
  id: string;
  /** What the step does, shown as its name. */
  label: string;
  /** Its current state: an unknown value shows as pending. */
  status: VioletPlanStepStatus;
  /** An optional line under the label, such as a failure's reason. */
  detail?: string;
}

const statusText: Record<VioletPlanStepStatus, string> = {
  pending: "Pending",
  in_progress: "In progress",
  complete: "Done",
  failed: "Failed",
  skipped: "Skipped",
};

function statusOf(step: VioletPlanStep): VioletPlanStepStatus {
  return Object.hasOwn(statusText, step.status) ? step.status : "pending";
}

const styles = css`
    ${violetSurfaceTokenDefaults}

    :host {
        display: grid;
        gap: var(--_space-stack-xs);
        min-inline-size: 0;
        color: var(--_text-primary);
        --_plan-marker-size: 20px;
        --_plan-success: var(--violet-color-state-success-text, #2c5e4b);
        --_plan-danger: var(--violet-color-state-danger-text, #c42a1a);
    }

    :host([hidden]) {
        display: none;
    }

    .summary {
        margin: 0;
        font-size: var(--_caption-size);
        line-height: var(--_caption-line);
        color: var(--_text-secondary);
        overflow-wrap: anywhere;
    }

    .steps {
        display: grid;
        gap: var(--_space-stack-xs);
        margin: 0;
        padding: 0;
        list-style: none;
    }

    .step {
        display: grid;
        grid-template-columns: var(--_plan-marker-size) minmax(0, 1fr);
        column-gap: var(--_space-sm);
        align-items: start;
    }

    .marker {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        inline-size: var(--_plan-marker-size);
        block-size: var(--_plan-marker-size);
        border-radius: 50%;
        font-size: var(--_caption-size);
        line-height: 1;
        color: var(--_text-secondary);
        box-shadow: inset 0 0 0 1px currentColor;
        --violet-icon-size: 14px;
    }

    .step[data-status="in_progress"] .marker,
    .step[data-status="complete"] .marker,
    .step[data-status="failed"] .marker {
        box-shadow: none;
    }

    .step[data-status="complete"] .marker {
        color: var(--_plan-success);
    }

    .step[data-status="failed"] .marker {
        color: var(--_plan-danger);
    }

    .text {
        display: grid;
        min-inline-size: 0;
        font-size: var(--_body-size);
        line-height: var(--_body-line);
    }

    .heading {
        display: flex;
        flex-wrap: wrap;
        column-gap: var(--_space-sm);
        align-items: baseline;
    }

    .label {
        overflow-wrap: anywhere;
    }

    .step[data-status="in_progress"] .label {
        font-weight: 600;
    }

    .step[data-status="skipped"] .label {
        color: var(--_text-secondary);
        text-decoration: line-through;
    }

    .state,
    .detail {
        font-size: var(--_caption-size);
        line-height: var(--_caption-line);
        color: var(--_text-secondary);
        overflow-wrap: anywhere;
    }

    .step[data-status="failed"] .state {
        color: var(--_plan-danger);
    }
`;

const stepTemplate = html<VioletPlanStep, VioletPlanSteps>`
    <li
        class="step"
        part="step"
        data-status="${(x) => statusOf(x)}"
        aria-current="${(x) => (statusOf(x) === "in_progress" ? "step" : null)}"
    >
        <span class="marker" part="marker" aria-hidden="true">
            ${(x, c) => c.parent.markerFor(x, c.index)}
        </span>
        <span class="text">
            <span class="heading">
                <span class="label" part="step-label">${(x) => x.label}</span>
                <span class="state" part="step-state">${(x) => statusText[statusOf(x)]}</span>
            </span>
            ${when((x) => Boolean(x.detail), html<VioletPlanStep>`<span class="detail" part="step-detail">${(x) => x.detail}</span>`)}
        </span>
    </li>
`;

const template = html<VioletPlanSteps>`
    <p class="summary" part="summary" role="status">${(x) => x.summary}</p>
    <ol class="steps" part="steps" aria-label="${(x) => x.label}">
        ${repeat((x) => x.steps, stepTemplate, { positioning: true })}
    </ol>
`;

const spinner = html`<violet-spinner size="sm" decorative></violet-spinner>`;
const checkmark = html`<violet-icon icon="system/checkmark" decorative></violet-icon>`;
const cross = html`<violet-icon icon="system/dismiss" decorative></violet-icon>`;

/**
 * The steps of a multi-step plan, each named with its state, under a polite status line that
 * counts what is done and names the step under way or the one that failed. It takes plain
 * properties and knows nothing about commands: an application maps a result's plan onto `steps`,
 * assigning a new array whenever a step changes.
 *
 * @summary An ordered list of plan steps with their states under a polite status summary.
 * @csspart summary - The status line, a polite role=status region.
 * @csspart steps - The ordered list of steps, named by label.
 * @csspart step - One step; its data-status attribute holds its state.
 * @csspart marker - A step's decorative marker: its number, a spinner, a check or a cross.
 * @csspart step-label - A step's name.
 * @csspart step-state - A step's state, in words.
 * @csspart step-detail - A step's optional detail line.
 */
export class VioletPlanSteps extends FASTElement {
  declare public label: string;
  declare public steps: VioletPlanStep[];

  public constructor() {
    super();
    this.label = "Plan";
    this.steps = [];
  }

  /** The status line: how many steps are done, then the step that failed or the one under way. */
  public get summary(): string {
    const steps = this.steps ?? [];
    if (steps.length === 0) {
      return "";
    }
    const done = steps.filter((step) => statusOf(step) === "complete").length;
    const count = `${done} of ${steps.length} ${steps.length === 1 ? "step" : "steps"} done`;
    const failed = steps.find((step) => statusOf(step) === "failed");
    if (failed) {
      return `${count}. Failed: ${failed.label}`;
    }
    const current = steps.find((step) => statusOf(step) === "in_progress");
    return current ? `${count}. Now: ${current.label}` : count;
  }

  /** The marker of the step at `index`: a spinner, a check, a cross, a dash or its number. */
  public markerFor(step: VioletPlanStep, index: number) {
    switch (statusOf(step)) {
      case "in_progress":
        return spinner;
      case "complete":
        return checkmark;
      case "failed":
        return cross;
      case "skipped":
        return "–";
      default:
        return String(index + 1);
    }
  }
}

attr(VioletPlanSteps.prototype, "label");
observable(VioletPlanSteps.prototype, "steps");

/** The FAST definition of `<violet-plan-steps>`; `defineVioletPlanSteps` in `./violet-plan-steps.define` registers it. */
export const violetPlanStepsDefinition = {
  name: "violet-plan-steps",
  template,
  styles,
} satisfies PartialFASTElementDefinition;
