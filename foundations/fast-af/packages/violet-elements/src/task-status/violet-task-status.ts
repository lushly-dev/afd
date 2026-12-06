import {
  attr,
  css,
  FASTElement,
  html,
  type PartialFASTElementDefinition,
  Updates,
  when,
} from "@lushly-dev/fast-element";
import { violetSurfaceTokenDefaults } from "../theme/violet-token-defaults";

/** The state of a long-running task, with the values of an MCP task's status. */
export type VioletTaskState = "working" | "input_required" | "completed" | "failed" | "cancelled";

const stateText: Record<VioletTaskState, string> = {
  working: "Working",
  input_required: "Needs input",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
};

const styles = css`
    ${violetSurfaceTokenDefaults}

    :host {
        display: block;
        min-inline-size: 0;
        color: var(--_text-primary);
        --_task-marker-size: 20px;
        --_task-success: var(--violet-color-state-success-text, #2c5e4b);
        --_task-warning: var(--violet-color-state-warning-text, #92400e);
        --_task-danger: var(--violet-color-state-danger-text, #c42a1a);
    }

    :host([hidden]) {
        display: none;
    }

    .frame {
        display: flex;
        flex-wrap: wrap;
        align-items: flex-start;
        gap: var(--_space-sm);
    }

    .marker {
        flex: none;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        inline-size: var(--_task-marker-size);
        block-size: var(--_body-line);
        color: var(--_text-secondary);
        --violet-icon-size: 16px;
    }

    .frame[data-state="completed"] .marker {
        color: var(--_task-success);
    }

    .frame[data-state="input_required"] .marker {
        color: var(--_task-warning);
    }

    .frame[data-state="failed"] .marker {
        color: var(--_task-danger);
    }

    .status {
        flex: 1 1 12rem;
        display: grid;
        min-inline-size: 0;
        font-size: var(--_body-size);
        line-height: var(--_body-line);
        overflow-wrap: anywhere;
    }

    .heading {
        font-weight: 600;
    }

    .state {
        font-weight: 500;
    }

    .message {
        font-size: var(--_caption-size);
        line-height: var(--_caption-line);
        color: var(--_text-secondary);
    }

    [hidden] {
        display: none;
    }

    .status:focus-visible {
        outline: 2px solid var(--_focus-ring);
        outline-offset: 2px;
        border-radius: var(--_radius-sm);
    }

    .actions {
        display: flex;
        flex-wrap: wrap;
        gap: var(--_space-sm);
        margin-inline-start: auto;
    }
`;

const template = html<VioletTaskStatus>`
    <div class="frame" part="frame" data-state="${(x) => x.current}">
        <span class="marker" part="marker" aria-hidden="true">
            ${(x) => x.marker}
        </span>
        <div class="status" part="status" role="status" tabindex="-1">
            ${when((x) => Boolean(x.heading), html<VioletTaskStatus>`<span class="heading" part="heading">${(x) => x.heading}</span>`)}
            <span class="state" part="state">${(x) => stateText[x.current]}</span>
            <span class="message" part="message" ?hidden="${(x) => !x.message}">${(x) => x.message}</span>
        </div>
        ${when(
          (x) => x.current === "input_required" || x.canCancel,
          html<VioletTaskStatus>`
            <div class="actions" part="actions">
                ${when(
                  (x) => x.current === "input_required",
                  html<VioletTaskStatus>`<violet-button
                      part="respond-button"
                      appearance="primary"
                      @click="${(x) => x.handleRespond()}"
                  >${(x) => x.respondLabel}</violet-button>`,
                )}
                ${when(
                  (x) => x.canCancel,
                  html<VioletTaskStatus>`<violet-button
                      part="cancel-button"
                      appearance="secondary"
                      @click="${(x) => x.handleCancel()}"
                  >${(x) => x.cancelLabel}</violet-button>`,
                )}
            </div>
          `,
        )}
    </div>
`;

const spinner = html`<violet-spinner size="sm" decorative></violet-spinner>`;
const icons: Record<Exclude<VioletTaskState, "working">, ReturnType<typeof html>> = {
  input_required: html`<violet-icon icon="system/warning" decorative></violet-icon>`,
  completed: html`<violet-icon icon="system/checkmark" decorative></violet-icon>`,
  failed: html`<violet-icon icon="system/dismiss" decorative></violet-icon>`,
  cancelled: html`<violet-icon icon="system/stop" decorative></violet-icon>`,
};

/**
 * The state of a long-running task in a polite status region: working, needing input, completed,
 * failed or cancelled, with an optional heading and status message. While input is required it
 * offers a respond button, and while the task is active and cancellable a cancel button. It takes
 * plain properties and knows nothing about commands or tasks: an application maps a task's status
 * and status message onto it and acts on its events.
 *
 * @summary Polite status region for a task's state and message, with respond and cancel actions.
 * @fires respond - Emitted when the respond button, shown while state is input_required, is activated.
 * @fires task-cancel - Emitted when the cancel button, shown while cancellable and working or input_required, is activated.
 * @csspart frame - The row holding the marker, the status and the actions; its data-state attribute holds the state shown.
 * @csspart marker - The decorative state marker: a spinner or an icon.
 * @csspart status - The polite role=status region holding the heading, the state and the message; it takes focus when the focused action button goes away.
 * @csspart heading - The optional heading, such as the task's name.
 * @csspart state - The state, in words.
 * @csspart message - The optional status message.
 * @csspart actions - The wrapper of the action buttons, present only when one is shown.
 * @csspart respond-button - The respond button.
 * @csspart cancel-button - The cancel button.
 */
export class VioletTaskStatus extends FASTElement {
  declare public state: VioletTaskState;
  declare public heading: string;
  declare public message: string;
  declare public cancellable: boolean;
  declare public cancelLabel: string;
  declare public respondLabel: string;

  public constructor() {
    super();
    this.state = "working";
    this.heading = "";
    this.message = "";
    this.cancellable = false;
    this.cancelLabel = "Cancel";
    this.respondLabel = "Provide input";
  }

  /** The state shown: an unknown state value shows as working. */
  public get current(): VioletTaskState {
    return Object.hasOwn(stateText, this.state) ? this.state : "working";
  }

  /** Whether the cancel button shows: cancellable, while the task is still active. */
  public get canCancel(): boolean {
    return this.cancellable && (this.current === "working" || this.current === "input_required");
  }

  /** The state's marker: a spinner while working, an icon otherwise. */
  public get marker() {
    const current = this.current;
    return current === "working" ? spinner : icons[current];
  }

  /** Fires `respond`, while input is required. */
  public handleRespond(): void {
    if (this.current === "input_required") {
      this.$emit("respond");
    }
  }

  /**
   * Fires `task-cancel`, while the task can be cancelled. It is not named `cancel`, which would
   * reach an enclosing native dialog and close it.
   */
  public handleCancel(): void {
    if (this.canCancel) {
      this.$emit("task-cancel");
    }
  }

  /** Keeps focus when the state removes the focused action button. */
  public stateChanged(): void {
    this.keepFocus();
  }

  /** Keeps focus when cancellable is cleared while the cancel button has it. */
  public cancellableChanged(): void {
    this.keepFocus();
  }

  /**
   * After the template has caught up, moves focus from an action button that went away to the
   * button left, or to the status region, so it does not fall back to the document. Focus the
   * application moved elsewhere in the meantime, such as into a dialog, stays there.
   */
  private keepFocus(): void {
    const root = this.shadowRoot;
    const focused = root?.activeElement as HTMLElement | null | undefined;
    const part = focused?.getAttribute("part");
    if (!root || !focused || (part !== "respond-button" && part !== "cancel-button")) {
      return;
    }
    Updates.enqueue(() =>
      Updates.enqueue(() => {
        const active = document.activeElement;
        if (focused.isConnected || (active && active !== document.body)) {
          return;
        }
        const next =
          root.querySelector<HTMLElement>('[part="respond-button"], [part="cancel-button"]') ??
          root.querySelector<HTMLElement>('[part="status"]');
        next?.focus();
      }),
    );
  }
}

attr(VioletTaskStatus.prototype, "state");
attr(VioletTaskStatus.prototype, "heading");
attr(VioletTaskStatus.prototype, "message");
attr({ mode: "boolean" })(VioletTaskStatus.prototype, "cancellable");
attr({ attribute: "cancel-label" })(VioletTaskStatus.prototype, "cancelLabel");
attr({ attribute: "respond-label" })(VioletTaskStatus.prototype, "respondLabel");

/** The FAST definition of `<violet-task-status>`; `defineVioletTaskStatus` in `./violet-task-status.define` registers it. */
export const violetTaskStatusDefinition = {
  name: "violet-task-status",
  template,
  styles,
} satisfies PartialFASTElementDefinition;
