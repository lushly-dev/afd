import {
  attr,
  css,
  FASTElement,
  html,
  type PartialFASTElementDefinition,
  when,
} from "@lushly-dev/fast-element";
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

    .message,
    .suggestion {
        margin: 0;
        overflow-wrap: anywhere;
    }

    .suggestion {
        color: var(--_text-secondary);
    }

    .retry violet-spinner {
        color: currentColor;
    }
`;

const template = html<VioletErrorNotice>`
    <violet-alert class="alert" part="alert" tone="danger" announcement="assertive">
        ${when(
          (x) => Boolean(x.heading),
          html<VioletErrorNotice>`<span slot="title" part="heading">${(x) => x.heading}</span>`,
        )}
        <p class="message" part="message" ?hidden="${(x) => !x.message}">${(x) => x.message}</p>
        <p class="suggestion" part="suggestion" ?hidden="${(x) => !x.suggestion}">${(x) => x.suggestion}</p>
        ${when(
          (x) => x.retryable,
          html<VioletErrorNotice>`
                <violet-button
                    class="retry"
                    part="retry-button"
                    slot="actions"
                    appearance="secondary"
                    aria-description="${(x) => (x.busy ? "Working" : null)}"
                    @click="${(x) => x.handleRetry()}"
                >
                    ${when((x) => x.busy, html`<violet-spinner slot="before" size="sm" decorative></violet-spinner>`)}
                    ${(x) => x.retryLabel}
                </violet-button>
            `,
        )}
    </violet-alert>
`;

/**
 * A failure shown with what went wrong, what to do next and, when it can be retried, a retry
 * button. It takes plain properties and knows nothing about where the failure came from: an
 * application maps a failed result's message, suggestion and retryable flag onto it.
 *
 * @summary Error notice with a message, a recovery suggestion and an optional retry action, built on violet-alert.
 * @fires retry - Emitted when the retry button is activated, unless busy is set.
 * @csspart alert - The violet-alert surface.
 * @csspart heading - The optional heading text.
 * @csspart message - What failed.
 * @csspart suggestion - What the person can do next.
 * @csspart retry-button - The retry button, shown while retryable is set.
 */
export class VioletErrorNotice extends FASTElement {
  declare public heading: string;
  declare public message: string;
  declare public suggestion: string;
  declare public retryable: boolean;
  declare public retryLabel: string;
  declare public busy: boolean;

  public constructor() {
    super();
    this.heading = "";
    this.message = "";
    this.suggestion = "";
    this.retryable = false;
    this.retryLabel = "Retry";
    this.busy = false;
  }

  /** Fires `retry`, unless a retry is already under way. */
  public handleRetry(): void {
    if (this.busy) {
      return;
    }
    this.$emit("retry");
  }
}

attr(VioletErrorNotice.prototype, "heading");
attr(VioletErrorNotice.prototype, "message");
attr(VioletErrorNotice.prototype, "suggestion");
attr({ mode: "boolean" })(VioletErrorNotice.prototype, "retryable");
attr({ attribute: "retry-label" })(VioletErrorNotice.prototype, "retryLabel");
attr({ mode: "boolean" })(VioletErrorNotice.prototype, "busy");

/** The FAST definition of `<violet-error-notice>`; `defineVioletErrorNotice` in `./violet-error-notice.define` registers it. */
export const violetErrorNoticeDefinition = {
  name: "violet-error-notice",
  template,
  styles,
} satisfies PartialFASTElementDefinition;
