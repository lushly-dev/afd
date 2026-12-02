import {
  attr,
  css,
  FASTElement,
  html,
  type PartialFASTElementDefinition,
  when,
} from "@lushly-dev/fast-element";
import type { VioletAlert } from "../alert/violet-alert";
import { violetSurfaceTokenDefaults } from "../theme/violet-token-defaults";

const styles = css`
    ${violetSurfaceTokenDefaults}

    :host {
        display: block;
        min-inline-size: 0;
    }

    :host([hidden]) {
        display: none;
    }

    .message {
        overflow-wrap: anywhere;
    }

    .undo violet-spinner {
        color: currentColor;
    }
`;

const template = html<VioletUndoNotice>`
    <violet-alert
        class="alert"
        part="alert"
        tone="info"
        announcement="polite"
        ?dismissible="${(x) => x.dismissible && !x.busy}"
        @dismiss="${(x, c) => x.handleDismiss(c.event)}"
    >
        ${when(
          (x) => Boolean(x.heading),
          html<VioletUndoNotice>`<span slot="title" part="heading">${(x) => x.heading}</span>`,
        )}
        <div class="message" part="message" ?hidden="${(x) => !x.message}">${(x) => x.message}</div>
        <violet-button
            class="undo"
            part="undo-button"
            slot="actions"
            appearance="secondary"
            aria-description="${(x) => (x.busy ? "Working" : null)}"
            @click="${(x) => x.handleUndo()}"
        >
            ${when((x) => x.busy, html`<violet-spinner slot="before" size="sm" decorative></violet-spinner>`)}
            ${(x) => x.undoLabel}
        </violet-button>
    </violet-alert>
`;

/**
 * A completed reversible action shown in a polite status notice with an immediate Undo button.
 * It takes plain properties and knows nothing about commands: an application maps a reversible
 * result's summary onto it and invokes its undo action when `undo` fires.
 *
 * @summary Polite status notice with an operable undo button and optional dismiss control, built on violet-alert.
 * @fires undo - Emitted when the undo button is activated, unless busy is set.
 * @fires dismiss - Emitted when the dismiss control is activated, while dismissible is set and busy is not.
 * @csspart alert - The violet-alert surface.
 * @csspart heading - The optional heading text.
 * @csspart message - What changed and can be undone.
 * @csspart undo-button - The undo button.
 */
export class VioletUndoNotice extends FASTElement {
  declare public heading: string;
  declare public message: string;
  declare public undoLabel: string;
  declare public busy: boolean;
  declare public dismissible: boolean;

  public constructor() {
    super();
    this.heading = "";
    this.message = "";
    this.undoLabel = "Undo";
    this.busy = false;
    this.dismissible = false;
  }

  /** Fires `undo`, unless an undo is already under way. */
  public handleUndo(): void {
    if (this.busy) {
      return;
    }
    this.$emit("undo");
  }

  /** Re-emits the inner alert's `dismiss` from this host, suppressing it while busy. */
  public handleDismiss(event: Event): void {
    if (event.target !== this.#alert) {
      return;
    }
    event.stopPropagation();
    if (this.busy || !this.dismissible) {
      return;
    }
    this.$emit("dismiss");
  }

  get #alert(): VioletAlert | null {
    return this.shadowRoot?.querySelector("violet-alert") ?? null;
  }
}

attr(VioletUndoNotice.prototype, "heading");
attr(VioletUndoNotice.prototype, "message");
attr({ attribute: "undo-label" })(VioletUndoNotice.prototype, "undoLabel");
attr({ mode: "boolean" })(VioletUndoNotice.prototype, "busy");
attr({ mode: "boolean" })(VioletUndoNotice.prototype, "dismissible");

/** The FAST definition of `<violet-undo-notice>`; `defineVioletUndoNotice` in `./violet-undo-notice.define` registers it. */
export const violetUndoNoticeDefinition = {
  name: "violet-undo-notice",
  template,
  styles,
} satisfies PartialFASTElementDefinition;
