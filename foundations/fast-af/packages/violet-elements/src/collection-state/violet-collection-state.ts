import {
  attr,
  css,
  FASTElement,
  html,
  type PartialFASTElementDefinition,
  when,
} from "@lushly-dev/fast-element";
import { violetSurfaceTokenDefaults } from "../theme/violet-token-defaults";

export type VioletCollectionStateValue = "loading" | "ready" | "empty" | "error";

const states = new Set<string>(["loading", "ready", "empty", "error"]);

const styles = css`
    ${violetSurfaceTokenDefaults}

    :host {
        display: block;
        min-inline-size: 0;
    }

    :host([hidden]) {
        display: none;
    }

    .status {
        position: absolute;
        inline-size: 1px;
        block-size: 1px;
        overflow: hidden;
        clip-path: inset(50%);
        white-space: nowrap;
    }

    .content[hidden] {
        display: none;
    }
`;

const template = html<VioletCollectionState>`
    ${when(
      (x) => x.current !== "empty",
      html<VioletCollectionState>`<span class="status" part="status" role="status">${(x) => (x.current === "loading" ? x.loadingLabel : "")}</span>`,
    )}
    ${when(
      (x) => x.current === "loading",
      html<VioletCollectionState>`
            <div class="loading" part="loading">
                <violet-skeleton shape="text" lines="3" animated></violet-skeleton>
            </div>
        `,
    )}
    ${when(
      (x) => x.current === "empty",
      html<VioletCollectionState>`
            <div class="empty" part="empty">
                <slot name="empty">
                    <violet-empty-state
                        heading="${(x) => x.emptyHeading}"
                        message="${(x) => x.emptyMessage}"
                        appearance="plain"
                    ></violet-empty-state>
                </slot>
            </div>
        `,
    )}
    ${when(
      (x) => x.current === "error",
      html<VioletCollectionState>`
            <violet-error-notice
                part="error"
                heading="${(x) => x.errorHeading}"
                message="${(x) => x.errorMessage}"
                suggestion="${(x) => x.suggestion}"
                retry-label="${(x) => x.retryLabel}"
                ?retryable="${(x) => x.retryable}"
                ?busy="${(x) => x.busy}"
                @retry="${(x, c) => x.handleRetry(c.event)}"
            ></violet-error-notice>
        `,
    )}
    <div class="content" part="content" ?hidden="${(x) => x.current !== "ready"}">
        <slot></slot>
    </div>
`;

/**
 * The region a list or search fills, in one of four states: loading, ready (its content shown),
 * empty or error. Empty and error look and announce differently, so nothing matched never reads
 * as a failure. It takes plain properties: the application maps a read's result onto state and
 * the copy, and puts the list itself in the default slot.
 *
 * @summary Loading, ready, empty and error states for a collection, built on violet-skeleton, violet-empty-state and violet-error-notice.
 * @fires retry - Emitted when the error state's retry button is activated, unless busy is set.
 * @slot - The collection, shown only in the ready state.
 * @slot empty - Replaces the default empty state, for example to add an action.
 * @csspart status - A visually hidden status region, present in every state but empty, holding loading-label while loading.
 * @csspart loading - The loading placeholder.
 * @csspart empty - The empty state.
 * @csspart error - The error notice.
 * @csspart content - The wrapper of the default slot.
 */
export class VioletCollectionState extends FASTElement {
  declare public state: VioletCollectionStateValue;
  declare public loadingLabel: string;
  declare public emptyHeading: string;
  declare public emptyMessage: string;
  declare public errorHeading: string;
  declare public errorMessage: string;
  declare public suggestion: string;
  declare public retryable: boolean;
  declare public retryLabel: string;
  declare public busy: boolean;

  public constructor() {
    super();
    this.state = "ready";
    this.loadingLabel = "Loading";
    this.emptyHeading = "Nothing here yet";
    this.emptyMessage = "";
    this.errorHeading = "";
    this.errorMessage = "";
    this.suggestion = "";
    this.retryable = false;
    this.retryLabel = "Retry";
    this.busy = false;
  }

  /** The state shown: an unknown state value shows the content, as ready does. */
  public get current(): VioletCollectionStateValue {
    return states.has(this.state) ? this.state : "ready";
  }

  /** The error notice's retry, sent on from the collection state itself. */
  public handleRetry(event: Event): void {
    event.stopPropagation();
    this.$emit("retry");
  }
}

attr(VioletCollectionState.prototype, "state");
attr({ attribute: "loading-label" })(VioletCollectionState.prototype, "loadingLabel");
attr({ attribute: "empty-heading" })(VioletCollectionState.prototype, "emptyHeading");
attr({ attribute: "empty-message" })(VioletCollectionState.prototype, "emptyMessage");
attr({ attribute: "error-heading" })(VioletCollectionState.prototype, "errorHeading");
attr({ attribute: "error-message" })(VioletCollectionState.prototype, "errorMessage");
attr(VioletCollectionState.prototype, "suggestion");
attr({ mode: "boolean" })(VioletCollectionState.prototype, "retryable");
attr({ attribute: "retry-label" })(VioletCollectionState.prototype, "retryLabel");
attr({ mode: "boolean" })(VioletCollectionState.prototype, "busy");

/** The FAST definition of `<violet-collection-state>`; `defineVioletCollectionState` in `./violet-collection-state.define` registers it. */
export const violetCollectionStateDefinition = {
  name: "violet-collection-state",
  template,
  styles,
} satisfies PartialFASTElementDefinition;
