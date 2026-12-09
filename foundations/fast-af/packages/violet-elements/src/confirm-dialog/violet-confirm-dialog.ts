import {
  attr,
  css,
  FASTElement,
  html,
  observable,
  type PartialFASTElementDefinition,
  when,
} from "@lushly-dev/fast-element";
import type { VioletDialog } from "../dialog/violet-dialog";
import { violetSurfaceTokenDefaults } from "../theme/violet-token-defaults";

const styles = css`
    ${violetSurfaceTokenDefaults}

    :host {
        display: contents;
    }

    .message {
        margin: 0;
        overflow-wrap: anywhere;
    }

    .error {
        margin-block-start: var(--_space-md);
    }

    .error[hidden] {
        display: none;
    }

    .footer {
        display: flex;
        flex-wrap: wrap;
        justify-content: flex-end;
        gap: var(--_space-sm);
    }

    .confirm violet-spinner {
        color: currentColor;
    }
`;

const template = html<VioletConfirmDialog>`
    <violet-dialog
        class="dialog"
        part="dialog"
        type="alert"
        no-close-button
        :returnFocusTo="${(x) => x.returnFocusTo}"
        ?open="${(x) => x.open}"
        @open-change="${(x, c) => x.handleOpenChange(c.event as CustomEvent<{ open: boolean; reason?: string }>)}"
        @request-close="${(x, c) => x.handleRequestClose(c.event)}"
    >
        ${when(
          (x) => Boolean(x.heading),
          html<VioletConfirmDialog>`<span slot="title" part="heading">${(x) => x.heading}</span>`,
        )}
        <p class="message" part="message" ?hidden="${(x) => !x.message}">${(x) => x.message}</p>
        <violet-alert
            class="error"
            part="error"
            tone="danger"
            announcement="assertive"
            ?hidden="${(x) => !x.errorMessage}"
        >${(x) => x.errorMessage}</violet-alert>
        <div class="footer" slot="footer" part="footer">
            <violet-button
                class="cancel"
                part="cancel-button"
                appearance="secondary"
                ?disabled="${(x) => x.busy}"
                @click="${(x) => x.handleCancel()}"
            >${(x) => x.cancelLabel}</violet-button>
            <violet-button
                class="confirm"
                part="confirm-button"
                appearance="${(x) => (x.destructive ? "danger" : "primary")}"
                aria-description="${(x) => (x.busy ? "Working" : null)}"
                @click="${(x) => x.handleConfirm()}"
            >
                ${when((x) => x.busy, html`<violet-spinner slot="before" size="sm" decorative></violet-spinner>`)}
                ${(x) => x.confirmLabel}
            </violet-button>
        </div>
    </violet-dialog>
`;

/**
 * A modal confirmation before an action runs, with busy and error states for the action itself.
 * It takes plain properties and knows nothing about commands: the application opens it, runs the
 * action on `confirm`, sets busy while it runs, then closes it or sets error-message.
 *
 * @summary Confirmation dialog that focuses Cancel, cancels on Escape, and shows busy and error states, built on violet-dialog.
 * @fires confirm - Emitted when the confirm button is activated, unless busy is set. The dialog stays open.
 * @fires cancel - Emitted when the person cancels with the Cancel button or Escape; the dialog closes.
 * @fires open-change - Emitted when the dialog opens or closes. Detail: `{ open }`, with `reason` (`"cancel"` for the Cancel button, `"keyboard"` for Escape) when a person closed it, after `cancel`; a confirm leaves it open and emits none.
 * @csspart dialog - The violet-dialog surface.
 * @csspart heading - The dialog's title, which names it.
 * @csspart message - The consequences of confirming.
 * @csspart error - The error shown when the action failed.
 * @csspart footer - The action row.
 * @csspart cancel-button - The Cancel button, focused when the dialog opens.
 * @csspart confirm-button - The confirm button.
 */
export class VioletConfirmDialog extends FASTElement {
  declare public open: boolean;
  declare public heading: string;
  declare public message: string;
  declare public confirmLabel: string;
  declare public cancelLabel: string;
  declare public destructive: boolean;
  declare public busy: boolean;
  declare public errorMessage: string;

  /** Passed to the inner violet-dialog: where focus goes on close. Set it before opening. */
  declare public returnFocusTo: HTMLElement | null;

  /**
   * Why `open` is about to change: a person's reason, `null` for a script's write, or
   * `undefined` when nothing is pending. The inner dialog's `open-change` carries it out.
   */
  #cause: string | null | undefined = undefined;

  public constructor() {
    super();
    this.open = false;
    this.heading = "";
    this.message = "";
    this.confirmLabel = "Confirm";
    this.cancelLabel = "Cancel";
    this.destructive = false;
    this.busy = false;
    this.errorMessage = "";
    this.returnFocusTo = null;
  }

  public show(): void {
    this.open = true;
  }

  public hide(): void {
    this.open = false;
  }

  public openChanged(): void {
    if (this.$fastController.isConnected && this.#cause === undefined) {
      this.#cause = null;
    }
  }

  public disconnectedCallback(): void {
    super.disconnectedCallback();
    this.#cause = undefined;
  }

  /** Focuses Cancel on open; a close the host did not ask for is a cancel. */
  public handleOpenChange(event: CustomEvent<{ open: boolean; reason?: string }>): void {
    if (event.target !== this.#dialog) {
      return;
    }
    // confirm and cancel are this element's events; the inner dialog's stay inside it.
    event.stopPropagation();
    if (event.detail.open) {
      this.#focusCancel();
      // A script's opening; a reopening while busy (below) changed nothing and has no cause.
      if (this.#cause !== undefined) {
        this.#announce(true);
      }
      return;
    }
    if (!this.open) {
      // The inner dialog's close echoes a script's write.
      if (this.#cause !== undefined) {
        this.#announce(false);
      }
      return;
    }
    if (this.busy) {
      // Showing it again changes nothing, so no cause left by a write that changed nothing either
      // may announce it.
      this.#cause = undefined;
      // A close while the action runs, such as a second Escape the browser no longer lets the
      // dialog refuse, is not a cancel: show it again once violet-dialog has finished closing and
      // returned focus to its opener, so the opener is still the one focus goes back to.
      queueMicrotask(() => {
        if (this.open && this.isConnected) {
          this.#dialog?.show();
        }
      });
      return;
    }
    // A person's close: the Cancel button's pending cause, or the inner dialog's reason. The
    // cause is settled before `cancel`, so a listener's reopening is announced as a script's.
    const reason =
      event.detail.reason ?? (typeof this.#cause === "string" ? this.#cause : "cancel");
    this.#cause = reason;
    this.open = false;
    this.#cause = undefined;
    this.$emit("cancel");
    this.$emit("open-change", { open: false, reason });
  }

  /**
   * Escape closes the dialog, except while the action runs. Returns true so the FAST event binding
   * leaves the event's default alone, which it would otherwise prevent.
   */
  public handleRequestClose(event: Event): boolean {
    if (event.target !== this.#dialog) {
      return true;
    }
    event.stopPropagation();
    if (this.busy) {
      event.preventDefault();
    }
    return true;
  }

  /**
   * Closes through the inner dialog, as Escape does: handleOpenChange fires `cancel` from inside
   * its close, which then returns focus to the opener even when a listener removed this element.
   */
  public handleCancel(): void {
    const dialog = this.#dialog;
    if (this.busy || !this.open || !dialog?.open) {
      return;
    }
    this.#cause = "cancel";
    dialog.hide();
  }

  public handleConfirm(): void {
    if (this.busy || !this.open) {
      return;
    }
    this.$emit("confirm");
  }

  #announce(open: boolean): void {
    const reason = this.#cause;
    this.#cause = undefined;
    this.$emit("open-change", reason ? { open, reason } : { open });
  }

  /**
   * Focuses Cancel, and again on the next frame when it did not take: a dialog opened in the task
   * that connected it reaches here before the button has rendered the control it delegates to.
   */
  #focusCancel(): void {
    // Cancel is disabled while busy, so the dialog shown again then focuses the confirm button.
    const cancel = this.busy ? this.#confirmButton : this.#cancelButton;
    cancel?.focus();
    if (!cancel || this.shadowRoot?.activeElement === cancel) {
      return;
    }
    requestAnimationFrame(() => {
      if (this.open && this.isConnected && this.shadowRoot?.activeElement !== cancel) {
        cancel.focus();
      }
    });
  }

  get #dialog(): VioletDialog | null {
    return this.shadowRoot?.querySelector("violet-dialog") ?? null;
  }

  get #confirmButton(): HTMLElement | null {
    return this.shadowRoot?.querySelector<HTMLElement>(".confirm") ?? null;
  }

  get #cancelButton(): HTMLElement | null {
    return this.shadowRoot?.querySelector<HTMLElement>(".cancel") ?? null;
  }
}

attr({ mode: "boolean" })(VioletConfirmDialog.prototype, "open");
attr(VioletConfirmDialog.prototype, "heading");
attr(VioletConfirmDialog.prototype, "message");
attr({ attribute: "confirm-label" })(VioletConfirmDialog.prototype, "confirmLabel");
attr({ attribute: "cancel-label" })(VioletConfirmDialog.prototype, "cancelLabel");
attr({ mode: "boolean" })(VioletConfirmDialog.prototype, "destructive");
attr({ mode: "boolean" })(VioletConfirmDialog.prototype, "busy");
attr({ attribute: "error-message" })(VioletConfirmDialog.prototype, "errorMessage");

/** The FAST definition of `<violet-confirm-dialog>`; `defineVioletConfirmDialog` in `./violet-confirm-dialog.define` registers it. */
export const violetConfirmDialogDefinition = {
  name: "violet-confirm-dialog",
  template,
  styles,
} satisfies PartialFASTElementDefinition;
observable(VioletConfirmDialog.prototype, "returnFocusTo");
