import {
  attr,
  css,
  FASTElement,
  html,
  type PartialFASTElementDefinition,
} from "@lushly-dev/fast-element";

import {
  bindOverlayAnchor,
  createAnchorName,
  LazyFallbackPositionController,
  needsInlineFallback,
} from "../shared/overlay-anchor";
import { TriggerPress } from "../shared/trigger-press";
import { violetSurfaceTokenDefaults } from "../theme/violet-token-defaults";

let violetPopoverId = 0;

const styles = css`
    ${violetSurfaceTokenDefaults}

    :host {
        display: inline-block;
        position: relative;

        --_popover-padding: var(--violet-popover-padding, var(--_space-md));
        --_popover-min-inline: var(--violet-popover-min-inline-size, 16rem);
        --_popover-max-inline: var(--violet-popover-max-inline-size, min(24rem, calc(100vw - 24px)));
        --_popover-radius: var(--violet-popover-radius, var(--_radius-lg));
        --_popover-background: var(--violet-popover-background, var(--_surface-floating));
        --_popover-shadow: var(--violet-popover-shadow, var(--_shadow-floating));
        /* What floats is its surface and shadow. The edge is kept, clear, for forced colours. */
        --_popover-border: var(--violet-popover-border, transparent);
        --_popover-gap: var(--violet-popover-gap, var(--_space-sm));
    }

    .anchor {
        display: inline-block;
    }

    .surface {
        box-sizing: border-box;
        position: fixed;
        inset: unset;
        margin: 0;
        min-inline-size: var(--_popover-min-inline);
        max-inline-size: var(--_popover-max-inline);
        padding: var(--_popover-padding);
        border: 1px solid var(--_popover-border);
        border-radius: var(--_popover-radius);
        background: var(--_popover-background);
        box-shadow: var(--_popover-shadow);
        color: inherit;
        font-family: inherit;
        z-index: var(--_layer-popover);

        opacity: 0;
        transform: translateY(calc(var(--_space-sm) * -0.5)) scale(0.98);
        transition: opacity, transform, display allow-discrete, overlay allow-discrete;
        transition-duration: var(--_duration-fast);
        transition-timing-function: var(--_easing-standard);
    }

    .surface:popover-open {
        opacity: 1;
        transform: translateY(0) scale(1);

        @starting-style {
            opacity: 0;
            transform: translateY(calc(var(--_space-sm) * -0.5)) scale(0.98);
        }
    }

    @supports (anchor-name: --a) and (position-area: block-end center) and (position-try-fallbacks: flip-block) {
        .surface {
            position-area: block-end center;
            margin-block-start: var(--_popover-gap);
            position-try-fallbacks: flip-block;
        }

        :host([positioning="above"]) .surface {
            position-area: block-start center;
            margin-block: 0 var(--_popover-gap);
        }

        :host([positioning="before"]) .surface {
            position-area: center self-inline-start;
            margin-block-start: 0;
            margin-inline-end: var(--_popover-gap);
            position-try-fallbacks: flip-inline;
        }

        :host([positioning="after"]) .surface {
            position-area: center self-inline-end;
            margin-block-start: 0;
            margin-inline-start: var(--_popover-gap);
            position-try-fallbacks: flip-inline;
        }
    }

    .surface::backdrop {
        background: transparent;
    }

    @media (forced-colors: active) {
        .surface {
            forced-color-adjust: none;
            background: Canvas;
            color: CanvasText;
            border-color: ButtonText;
            box-shadow: none;
        }
    }
`;

const template = html<VioletPopover>`<span class="anchor" part="anchor"><slot name="trigger" @pointerdown="${(x) => x.handleTriggerPointerDown()}" @click="${(x, c) => x.handleTriggerClick(c.event as MouseEvent)}"></slot></span><div class="surface" part="surface" id="${(x) => x.surfaceId}" popover="auto" @toggle="${(x, c) => x.handleToggle(c.event as ToggleEvent)}"><slot></slot></div>`;

/**
 * Generic anchored floating surface.
 *
 * @summary Token-driven popover surface built on the native HTML Popover API.
 * @fires open-change - Emitted when the popover opens or closes. Detail: `{ open }`, with `reason` `"trigger"` for its trigger or anchor, or `"light-dismiss"` for Escape or a press outside. A script's change has none.
 * @slot trigger - Optional trigger element that toggles the popover.
 * @slot - Popover body content.
 * @csspart anchor - The wrapper around the trigger slot used as the anchor.
 * @csspart surface - The floating surface container.
 */
export class VioletPopover extends FASTElement {
  declare public open: boolean;
  declare public positioning: string;
  declare public anchor: string;

  public readonly surfaceId: string;
  public readonly anchorName: string;

  #externalAnchor: HTMLElement | null = null;
  #fallbackPosition = new LazyFallbackPositionController();
  /**
   * Why `open` is about to change: a person's reason, `null` for a script's write, or
   * `undefined` when nothing is pending. Set just before a call that changes it; the `toggle`
   * that follows carries it out.
   */
  #cause: string | null | undefined = undefined;
  #triggerPress = new TriggerPress();

  public constructor() {
    super();
    const id = violetPopoverId;
    violetPopoverId += 1;
    this.surfaceId = `violet-popover-${id}`;
    this.anchorName = createAnchorName("violet-popover", id);
    this.open = false;
    this.positioning = "below";
    this.anchor = "";
  }

  public connectedCallback(): void {
    super.connectedCallback();
    this.#surface?.addEventListener("beforetoggle", this.#returnFocus);
    this.#resolveExternalAnchor();
    this.#syncAnchoring();

    if (this.open) {
      this.show();
    }
  }

  public disconnectedCallback(): void {
    this.#surface?.removeEventListener("beforetoggle", this.#returnFocus);
    super.disconnectedCallback();
    this.#fallbackPosition.stop(this.#surface);
    this.#detachExternalAnchor();
    this.#cause = undefined;
    this.#triggerPress.reset();
  }

  public openChanged(): void {
    if (!this.$fastController.isConnected) {
      return;
    }

    if (this.open) {
      this.show();
    } else {
      this.hide();
    }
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

    this.#detachExternalAnchor();
    this.#resolveExternalAnchor();
    this.#syncAnchoring();
    if (this.open) {
      this.#startFallbackPosition();
    }
  }

  public show(): void {
    const surface = this.#surface;
    if (!surface || surface.matches(":popover-open")) {
      return;
    }
    this.#scriptCause();
    surface.showPopover();
  }

  public hide(): void {
    const surface = this.#surface;
    if (surface?.matches(":popover-open")) {
      this.#scriptCause();
      surface.hidePopover();
    }
  }

  public toggle(): void {
    const surface = this.#surface;
    if (!surface) {
      return;
    }
    this.#scriptCause();
    surface.togglePopover();
  }

  /** Returns `true` so the template's binding keeps the press's default: focus and mouse events. */
  public handleTriggerPointerDown(): boolean {
    this.#triggerPress.down(this.#surface);
    return true;
  }

  public handleTriggerClick(event?: MouseEvent): void {
    this.#triggerToggle(event);
  }

  #returnFocus = (event: Event): void => {
    // The queued toggle arrives after hiding has cleared focus, including in slotted content.
    if ((event as ToggleEvent).newState === "closed" && this.#surface?.matches(":focus-within")) {
      const slot = this.shadowRoot?.querySelector<HTMLSlotElement>('slot[name="trigger"]');
      const trigger = this.#externalAnchor ?? slot?.assignedElements({ flatten: true })[0];
      if (trigger instanceof HTMLElement) {
        trigger.focus({ preventScroll: true });
      }
    }
  };

  public handleToggle(event: ToggleEvent): void {
    // Toggles queued in one task merge into one; one that ends where it began announces nothing,
    // but `open` follows the surface, which a script's open and close in that task left as it was.
    if (event.oldState === event.newState) {
      this.open = event.newState === "open";
      this.#cause = undefined;
      return;
    }
    const isOpen = event.newState === "open";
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
      this.#fallbackPosition.stop(this.#surface);
    }
    const reason = this.#cause;
    this.#cause = undefined;
    this.$emit("open-change", reason ? { open: isOpen, reason } : { open: isOpen });
  }

  /** A script's write, unless a person's reason is already pending. */
  #scriptCause(): void {
    if (this.#cause === undefined) {
      this.#cause = null;
    }
  }

  #startFallbackPosition(): void {
    this.#fallbackPosition.start(
      () => this.#externalAnchor ?? this.#el(".anchor"),
      () => this.#surface,
      () => [
        this.positioning,
        "below",
        "center",
        getComputedStyle(this).getPropertyValue("--_popover-gap"),
        this,
        8,
      ],
      // CSS anchor-name is tree-scoped, so an external light-DOM anchor cannot be
      // resolved by position-anchor inside this shadow root; use the geometry fallback.
      Boolean(this.#externalAnchor) || needsInlineFallback(this, this.positioning),
    );
  }

  #el(selector: string): HTMLElement | null {
    return this.shadowRoot?.querySelector(selector) ?? null;
  }

  get #surface(): HTMLElement | null {
    return this.#el(".surface");
  }

  #syncAnchoring(): void {
    bindOverlayAnchor(this.#el(".anchor"), this.#externalAnchor, this.#surface, this.anchorName);
  }

  #resolveExternalAnchor(): void {
    if (!this.anchor) {
      return;
    }

    const element = document.getElementById(this.anchor);
    if (!(element instanceof HTMLElement)) {
      return;
    }

    this.#externalAnchor = element;
    element.addEventListener("pointerdown", this.#onTriggerPointerDown);
    element.addEventListener("click", this.#onTriggerClick);
  }

  #detachExternalAnchor(): void {
    if (!this.#externalAnchor) {
      return;
    }

    this.#externalAnchor.removeEventListener("pointerdown", this.#onTriggerPointerDown);
    this.#externalAnchor.removeEventListener("click", this.#onTriggerClick);
    this.#externalAnchor = null;
  }

  readonly #onTriggerPointerDown = (): void => {
    this.handleTriggerPointerDown();
  };

  readonly #onTriggerClick = (event: MouseEvent): void => {
    this.#triggerToggle(event);
  };

  /**
   * A person's click of its trigger or external anchor: toggles `open`, or confirms the close the
   * pointer press that made the click has already made.
   */
  #triggerToggle(event?: MouseEvent): void {
    const surface = this.#surface;
    if (!surface || !this.isConnected) {
      this.#triggerPress.reset();
      return;
    }
    // A pointer press that began open has already light-dismissed the surface; the close is the
    // trigger's. While `open` is still true that close's `toggle` is pending and takes the reason.
    if (this.#triggerPress.closedBy(event, surface)) {
      if (this.open) {
        this.#cause = "trigger";
      }
      return;
    }
    this.#cause = "trigger";
    this.toggle();
  }
}

attr({ mode: "boolean" })(VioletPopover.prototype, "open");
attr(VioletPopover.prototype, "positioning");
attr(VioletPopover.prototype, "anchor");

/** The FAST definition of `<violet-popover>`; `defineVioletPopover` in `./violet-popover.define` registers it. */
export const violetPopoverDefinition = {
  name: "violet-popover",
  template,
  styles,
} satisfies PartialFASTElementDefinition;
