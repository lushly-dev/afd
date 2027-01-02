import {
  attr,
  css,
  FASTElement,
  html,
  observable,
  type PartialFASTElementDefinition,
} from "@lushly-dev/fast-element";

import {
  bindOverlayAnchor,
  createAnchorName,
  LazyFallbackPositionController,
  needsInlineFallback,
} from "../shared/overlay-anchor";
import { violetSurfaceTokenDefaults } from "../theme/violet-token-defaults";

let violetTeachingTipId = 0;

const styles = css`
    ${violetSurfaceTokenDefaults}

    :host {
        display: inline-block;
        position: relative;

        --_tip-border-width: var(--violet-teaching-tip-border-width, var(--_card-border-width, 1px));
        --_tip-padding: var(--violet-teaching-tip-padding, var(--_space-md));
        --_tip-max-width: var(--violet-teaching-tip-max-width, 320px);
        --_tip-radius: var(--violet-teaching-tip-radius, var(--_radius-lg));
        --_tip-gap: var(--violet-teaching-tip-gap, var(--_space-sm));
        --_tip-background: var(--violet-teaching-tip-background, var(--_surface-card));
        --_tip-shadow: var(--violet-teaching-tip-shadow, var(--_shadow-floating));
        --_tip-border-color: var(--violet-teaching-tip-border-color, var(--_border-subtle));
    }

    .anchor {
        display: inline-block;
    }

    .tip {
        box-sizing: border-box;
        position: fixed;
        inset: unset;
        margin: 0;
        padding: 0;
        border: var(--_tip-border-width) solid var(--_tip-border-color);
        border-radius: var(--_tip-radius);
        background: var(--_tip-background);
        box-shadow: var(--_tip-shadow);
        color: inherit;
        font-family: inherit;
        max-inline-size: var(--_tip-max-width);
        inline-size: var(--_tip-max-width);
        z-index: var(--_layer-popover);

        opacity: 0;
        transform: scale(0.96);
        transition:
            opacity var(--_duration-fast) var(--_easing-standard),
            transform var(--_duration-fast) var(--_easing-standard),
            display var(--_duration-fast) var(--_easing-standard) allow-discrete,
            overlay var(--_duration-fast) var(--_easing-standard) allow-discrete;
    }

    .tip:popover-open {
        opacity: 1;
        transform: scale(1);

        @starting-style {
            opacity: 0;
            transform: scale(0.96);
        }
    }

    @supports (anchor-name: --violet-anchor) and (position-area: block-end center) and (position-try-fallbacks: flip-block) {
        :host([positioning="above"]) .tip {
            position-area: block-start center;
            margin-block-end: var(--_tip-gap);
            position-try-fallbacks: flip-block;
        }

        :host([positioning="below"]) .tip,
        :host(:not([positioning])) .tip {
            position-area: block-end center;
            margin-block-start: var(--_tip-gap);
            position-try-fallbacks: flip-block;
        }

        :host([positioning="before"]) .tip {
            position-area: center self-inline-start;
            margin-inline-end: var(--_tip-gap);
            position-try-fallbacks: flip-inline;
        }

        :host([positioning="after"]) .tip {
            position-area: center self-inline-end;
            margin-inline-start: var(--_tip-gap);
            position-try-fallbacks: flip-inline;
        }
    }

    .header {
        display: flex;
        align-items: center;
        gap: var(--_space-sm);
        padding: var(--_tip-padding);
        padding-block-end: 0;
    }

    .header[hidden] {
        display: none;
    }

    .title {
        flex: 1;
        font-weight: 600;
        font-size: 13px;
        min-inline-size: 0;
    }

    .close-button {
        flex-shrink: 0;
        margin-inline-start: auto;
    }

    .body {
        padding: var(--_tip-padding);
        font-size: 12px;
        line-height: 16px;
    }

    .footer {
        display: flex;
        align-items: center;
        gap: var(--_space-sm);
        padding: var(--_tip-padding);
        padding-block-start: 0;
    }

    .footer[hidden] {
        display: none;
    }

    .step-indicator {
        font-size: 11px;
        color: var(--_text-secondary);
        margin-inline-end: auto;
    }

    .step-indicator[hidden] {
        display: none;
    }

    @media (forced-colors: active) {
        .tip {
            forced-color-adjust: none;
            border: var(--_tip-border-width) solid ButtonText;
            background: Canvas;
            box-shadow: none;
        }
    }
`;

const template = html<VioletTeachingTip>`
    <span class="anchor" part="anchor">
        <slot @slotchange="${(x) => x.handleSlotChange()}"></slot>
    </span>
    <div
        class="tip"
        part="tip"
        id="${(x) => x.tipId}"
        role="dialog"
        aria-labelledby="${(x) => (x.hasTitle ? x.titleId : undefined)}"
        aria-label="${(x) => (x.hasTitle ? undefined : "Teaching tip")}"
        popover="auto"
    >
        <div class="header" part="header" ?hidden="${(x) => !x.hasTitle && x.noCloseButton}">
            <span class="title" part="title" id="${(x) => x.titleId}">
                <slot name="title" @slotchange="${(x) => x.handleTitleSlotChange()}"></slot>
            </span>
            <violet-icon-button
                class="close-button"
                part="close-button"
                ?hidden="${(x) => x.noCloseButton}"
                appearance="quiet"
                label="Dismiss tip"
                @click="${(x) => x.handleCloseClick()}"
            >
                <violet-icon icon="system/close" decorative></violet-icon>
            </violet-icon-button>
        </div>
        <div class="body" part="body">
            <slot name="body">${(x) => x.content}</slot>
        </div>
        <div class="footer" part="footer" ?hidden="${(x) => !x.hasFooter && !x.totalSteps}">
            <span
                class="step-indicator"
                part="step-indicator"
                ?hidden="${(x) => !x.totalSteps}"
            >${(x) => (x.totalSteps ? `${x.currentStep} of ${x.totalSteps}` : "")}</span>
            <slot name="footer" @slotchange="${(x) => x.handleFooterSlotChange()}"></slot>
        </div>
    </div>
`;

/**
 * Violet reusable teaching tip.
 *
 * @summary Positioned onboarding overlay anchored to a trigger element with title,
 *          body content, optional step indicators, and a close button.
 * @fires open-change - Emitted when the teaching tip opens or closes. Detail: `{ open }`, with `reason` `"close-button"` or `"light-dismiss"` (Escape or a press outside) when a person closed it. A script's change has none.
 * @fires dismiss - Emitted after `open-change` when a person closed the teaching tip; not when a script did.
 * @slot - Trigger element that the teaching tip anchors to.
 * @slot title - Teaching tip title text.
 * @slot body - Teaching tip body content (alternative to the content attribute).
 * @slot footer - Action buttons area (e.g., Next, Back, Done).
 * @csspart anchor - The wrapper around the trigger slot.
 * @csspart tip - The teaching tip popup element.
 * @csspart header - Header section wrapper.
 * @csspart title - Title text wrapper.
 * @csspart close-button - The dismiss button.
 * @csspart body - Body section wrapper.
 * @csspart footer - Footer section wrapper.
 * @csspart step-indicator - The step counter text.
 */
export class VioletTeachingTip extends FASTElement {
  @observable
  declare public hasTitle: boolean;

  @observable
  declare public hasFooter: boolean;

  declare public content: string;
  declare public positioning: string;
  declare public open: boolean;
  declare public anchor: string;
  declare public noCloseButton: boolean;
  declare public currentStep: number;
  declare public totalSteps: number;

  public readonly tipId: string;
  public readonly titleId: string;
  public readonly anchorName: string;

  #triggerElement: Element | null = null;
  #externalAnchor: HTMLElement | null = null;
  #externalListenersAttached = false;
  #fallbackPosition = new LazyFallbackPositionController();
  /**
   * Why `open` is about to change: a person's reason, `null` for a script's write, or
   * `undefined` when nothing is pending. The `toggle` that follows carries it out.
   */
  #cause: string | null | undefined = undefined;

  public constructor() {
    super();
    this.hasTitle = false;
    this.hasFooter = false;
    this.content = "";
    this.positioning = "below";
    this.open = false;
    this.noCloseButton = false;
    this.currentStep = 0;
    this.totalSteps = 0;

    const id = violetTeachingTipId;
    violetTeachingTipId += 1;
    this.tipId = `violet-teaching-tip-${id}`;
    this.titleId = `violet-teaching-tip-title-${id}`;
    this.anchorName = createAnchorName("violet-teaching-tip", id);
  }

  get #tipElement(): HTMLElement | null {
    return this.shadowRoot?.querySelector(".tip") ?? null;
  }

  get #internalAnchorElement(): HTMLElement | null {
    return this.shadowRoot?.querySelector(".anchor") ?? null;
  }

  get #activeAnchorElement(): HTMLElement | null {
    return this.#externalAnchor ?? this.#internalAnchorElement;
  }

  public show(): void {
    this.open = true;
  }

  public hide(): void {
    this.open = false;
  }

  /** A person's press of the close button. */
  public handleCloseClick(): void {
    if (this.open && this.#tipElement?.matches(":popover-open")) {
      this.#cause = "close-button";
    }
    this.hide();
  }

  public connectedCallback(): void {
    super.connectedCallback();

    const tip = this.#tipElement;
    if (tip) {
      tip.addEventListener("beforetoggle", this.#returnFocus);
      tip.addEventListener("toggle", this.#handleToggle);
    }

    this.#resolveExternalAnchor();
    this.#syncAnchoring();
    this.#syncTriggerAria();

    if (this.open) {
      // Connecting already open is a script's opening.
      this.#cause = null;
      this.#showTip();
    }
  }

  public disconnectedCallback(): void {
    super.disconnectedCallback();

    const tip = this.#tipElement;
    if (tip) {
      tip.removeEventListener("beforetoggle", this.#returnFocus);
      tip.removeEventListener("toggle", this.#handleToggle);
    }

    this.#fallbackPosition.stop(tip);
    this.#detachExternalListeners();
    this.#cause = undefined;
  }

  public openChanged(): void {
    if (!this.$fastController.isConnected) {
      return;
    }

    // FAST calls this inside the setter a person's path uses too, so a reason set first stays. A
    // write the tip already matches, as `toggle` makes, will bring no `toggle` to carry a cause.
    const showing = this.#tipElement?.matches(":popover-open") ?? false;
    if (this.#cause === undefined && showing !== this.open) {
      this.#cause = null;
    }

    if (this.open) {
      this.#showTip();
    } else {
      this.#hideTip();
    }

    this.#syncTriggerAria();
  }

  public positioningChanged(): void {
    if (this.$fastController.isConnected && this.open) {
      if (this.#externalAnchor) {
        this.#fallbackPosition.update();
      } else {
        this.#startFallbackPosition();
      }
    }
  }

  public anchorChanged(): void {
    if (!this.$fastController.isConnected) {
      return;
    }

    this.#detachExternalListeners();
    this.#resolveExternalAnchor();
    this.#syncAnchoring();
    if (!this.#externalListenersAttached) {
      this.handleSlotChange();
    } else {
      this.#syncTriggerAria();
    }
    if (this.open) {
      this.#startFallbackPosition();
    }
  }

  public handleSlotChange(): void {
    if (this.#externalListenersAttached) {
      return;
    }
    const slot = this.shadowRoot?.querySelector("slot:not([name])") as HTMLSlotElement | null;
    const assigned = slot?.assignedElements({ flatten: true }) ?? [];
    if (this.#triggerElement instanceof HTMLElement) {
      this.#clearTriggerAria(this.#triggerElement);
    }
    this.#triggerElement = assigned[0] ?? null;
    this.#syncTriggerAria();
  }

  public handleTitleSlotChange(): void {
    const slot = this.shadowRoot?.querySelector('slot[name="title"]') as HTMLSlotElement | null;
    this.hasTitle = (slot?.assignedNodes({ flatten: true }) ?? []).some((node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        return Boolean(node.textContent?.trim());
      }
      return true;
    });
  }

  public handleFooterSlotChange(): void {
    const slot = this.shadowRoot?.querySelector('slot[name="footer"]') as HTMLSlotElement | null;
    this.hasFooter = (slot?.assignedNodes({ flatten: true }) ?? []).some((node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        return Boolean(node.textContent?.trim());
      }
      return true;
    });
  }

  #returnFocus = (event: Event): void => {
    if (
      (event as ToggleEvent).newState === "closed" &&
      this.#tipElement?.matches(":focus-within") &&
      this.#triggerElement instanceof HTMLElement
    ) {
      this.#triggerElement.focus({ preventScroll: true });
    }
  };

  #handleToggle = (event: Event): void => {
    const toggle = event as ToggleEvent;
    // Toggles queued in one task merge into one; one that ends where it began announces nothing,
    // but `open` follows the surface, which a script's open and close in that task left as it was.
    if (toggle.oldState === toggle.newState) {
      this.open = toggle.newState === "open";
      this.#cause = undefined;
      return;
    }
    const isOpen = toggle.newState === "open";
    // A close the browser made with nothing pending: Escape or a press outside.
    // An opening with nothing pending is a script's, as on connecting already open.
    if (this.#cause === undefined) {
      this.#cause = isOpen ? null : "light-dismiss";
    }
    this.open = isOpen;
    if (isOpen) {
      this.#syncAnchoring();
      this.#startFallbackPosition();
    } else {
      this.#fallbackPosition.stop(this.#tipElement);
    }
    this.#syncTriggerAria();
    const reason = this.#cause;
    this.#cause = undefined;
    this.$emit("open-change", reason ? { open: isOpen, reason } : { open: isOpen });
    if (!isOpen && reason) {
      this.$emit("dismiss");
    }
  };

  #syncAnchoring(): void {
    bindOverlayAnchor(
      this.#internalAnchorElement,
      this.#externalAnchor,
      this.#tipElement,
      this.anchorName,
    );
  }

  #startFallbackPosition(): void {
    this.#fallbackPosition.start(
      () => this.#activeAnchorElement,
      () => this.#tipElement,
      () => [
        this.positioning,
        "below",
        "center",
        getComputedStyle(this).getPropertyValue("--_tip-gap"),
        this,
        8,
      ],
      Boolean(this.#externalAnchor) || needsInlineFallback(this, this.positioning),
    );
  }

  #resolveExternalAnchor(): void {
    if (!this.anchor) {
      return;
    }

    const external = document.getElementById(this.anchor);
    if (!(external instanceof HTMLElement)) {
      return;
    }

    if (this.#triggerElement instanceof HTMLElement && this.#triggerElement !== external) {
      this.#clearTriggerAria(this.#triggerElement);
    }
    this.#externalAnchor = external;
    this.#triggerElement = external;
    this.#externalListenersAttached = true;
  }

  #detachExternalListeners(): void {
    if (!this.#externalListenersAttached || !this.#externalAnchor) {
      return;
    }

    this.#clearTriggerAria(this.#externalAnchor);
    if (this.#triggerElement === this.#externalAnchor) {
      this.#triggerElement = null;
    }
    this.#externalAnchor = null;
    this.#externalListenersAttached = false;
  }

  #syncTriggerAria(): void {
    if (!(this.#triggerElement instanceof HTMLElement)) {
      return;
    }

    this.#triggerElement.setAttribute("aria-haspopup", "dialog");
    this.#triggerElement.setAttribute("aria-expanded", String(this.open));

    // The tip is in this shadow root, where an id from the trigger's tree cannot reach it.
    // Where shadow roots support a reference target, name this host and let its shadow root
    // forward the reference to the tip; elsewhere set no aria-controls rather than one that
    // points at nothing.
    const root = this.shadowRoot as (ShadowRoot & { referenceTarget?: string | null }) | null;
    if (root && "referenceTarget" in ShadowRoot.prototype) {
      root.referenceTarget = this.tipId;
      if (!this.id) {
        this.id = `${this.tipId}-host`;
      }
      this.#triggerElement.setAttribute("aria-controls", this.id);
    } else {
      this.#triggerElement.removeAttribute("aria-controls");
    }
  }

  #clearTriggerAria(element: HTMLElement): void {
    element.removeAttribute("aria-haspopup");
    element.removeAttribute("aria-expanded");
    element.removeAttribute("aria-controls");
  }

  #showTip(): void {
    const tip = this.#tipElement;
    if (!tip) {
      return;
    }

    try {
      tip.showPopover();
    } catch {
      tip.toggleAttribute("popover-open", true);
      tip.style.display = "block";
    }
    this.#syncAnchoring();
    this.#startFallbackPosition();
  }

  #hideTip(): void {
    const tip = this.#tipElement;
    if (!tip) {
      return;
    }

    this.#fallbackPosition.stop(tip);
    try {
      tip.hidePopover();
    } catch {
      tip.removeAttribute("popover-open");
      tip.style.display = "";
    }
  }
}

export type VioletTeachingTipPositioning = "above" | "below" | "before" | "after";

attr(VioletTeachingTip.prototype, "content");
attr(VioletTeachingTip.prototype, "positioning");
attr({ mode: "boolean" })(VioletTeachingTip.prototype, "open");
attr(VioletTeachingTip.prototype, "anchor");
attr({ attribute: "no-close-button", mode: "boolean" })(
  VioletTeachingTip.prototype,
  "noCloseButton",
);
attr({
  attribute: "current-step",
  converter: {
    fromView: (val: string) => Number.parseInt(val, 10) || 0,
    toView: (val: number) => String(val),
  },
})(VioletTeachingTip.prototype, "currentStep");
attr({
  attribute: "total-steps",
  converter: {
    fromView: (val: string) => Number.parseInt(val, 10) || 0,
    toView: (val: number) => String(val),
  },
})(VioletTeachingTip.prototype, "totalSteps");

/** The FAST definition of `<violet-teaching-tip>`; `defineVioletTeachingTip` in `./violet-teaching-tip.define` registers it. */
export const violetTeachingTipDefinition = {
  name: "violet-teaching-tip",
  template,
  styles,
} satisfies PartialFASTElementDefinition;
