import {
  attr,
  css,
  FASTElement,
  html,
  observable,
  type PartialFASTElementDefinition,
} from "@lushly-dev/fast-element";

import { deepActiveElement } from "../shared/active-element";
import {
  bindOverlayAnchor,
  createAnchorName,
  LazyFallbackPositionController,
} from "../shared/overlay-anchor";
import { TriggerPress } from "../shared/trigger-press";
import { violetActionTokenDefaults } from "../theme/violet-token-defaults";
import type { VioletMenuItem } from "./violet-menu-item";

let violetMenuId = 0;

/* ------------------------------------------------------------------ */
/*  Styles                                                            */
/* ------------------------------------------------------------------ */

const styles = css`
    ${violetActionTokenDefaults}

    :host {
        display: inline-flex;
        vertical-align: middle;
        --_panel-min-inline: var(--violet-menu-min-inline-size, 180px);
        --_panel-max-inline: var(--violet-menu-max-inline-size, 320px);
        --_panel-max-block: var(--violet-menu-max-height, 360px);
        --_panel-padding: var(--violet-menu-padding, var(--_space-inline-sm));
        --_panel-radius: var(--violet-menu-radius, var(--violet-radius-floating, 12px));
        --_panel-gap: var(--violet-menu-gap, var(--_space-inline-sm));
        --_panel-background: var(--violet-menu-background, var(--violet-color-surface-floating, #ffffff));
        /* The action block has no floating shadow: a menu is the one action component with a panel. */
        --_shadow-floating: var(--violet-shadow-floating, 0 0 0 1px rgba(24, 27, 26, 0.08), 0 4px 12px -2px rgba(24, 27, 26, 0.12), 0 18px 40px -8px rgba(24, 27, 26, 0.20));
        --_panel-shadow: var(--violet-menu-shadow, var(--_shadow-floating));
        /* The panel floats on its surface and shadow. The edge is kept, clear, for forced colours. */
        --_panel-border-color: var(--violet-menu-border-color, transparent);
    }

    .anchor {
        display: inline-flex;
    }

    .panel {
        box-sizing: border-box;
        position: fixed;
        min-inline-size: var(--_panel-min-inline);
        max-inline-size: var(--_panel-max-inline);
        max-block-size: min(var(--_panel-max-block), 80vh);
        overflow-y: auto;
        overscroll-behavior: contain;
        /* Override popover UA defaults (inset:0 margin:auto) */
        inset: unset;
        margin: 0;
        padding: var(--_panel-padding);
        border: thin solid var(--_panel-border-color);
        border-radius: var(--_panel-radius);
        background: var(--_panel-background);
        box-shadow: var(--_panel-shadow);
        color: inherit;
        font-family: inherit;
        font-size: var(--_control-type-size);
        line-height: var(--_type-body-line);
        z-index: var(--_layer-popover);
    }

    @supports (anchor-name: --violet-anchor) and (position-area: block-end span-inline-end) and (position-try-fallbacks: flip-block) {
        .panel {
            position-area: block-end span-inline-end;
            margin-block-start: var(--_panel-gap);
            position-try-fallbacks: flip-block, flip-inline, flip-block flip-inline;
        }
    }

    .panel::backdrop {
        background: transparent;
    }

    /* Separator styling for slotted <hr> elements */
    ::slotted(hr) {
        border: none;
        block-size: 1px;
        margin: var(--_space-inline-sm);
        background: var(--_border-subtle);
    }

    @media (forced-colors: active) {
        .panel {
            forced-color-adjust: none;
            border-color: ButtonText;
            background: Canvas;
            color: ButtonText;
        }
    }
`;

/* ------------------------------------------------------------------ */
/*  Template                                                          */
/* ------------------------------------------------------------------ */

const template = html<VioletMenu>`
    <span class="anchor" part="anchor">
        <slot
            name="trigger"
            @pointerdown="${(x) => x.handleTriggerPointerDown()}"
            @click="${(x, c) => x.handleTriggerClick(c.event as MouseEvent)}"
            @keydown="${(x, c) => x.handleTriggerKeydown(c.event as KeyboardEvent)}"
        ></slot>
    </span>
    <div
        class="panel"
        part="panel"
        id="${(x) => x.panelId}"
        popover="auto"
        role="menu"
        aria-label="${(x) => x.label || null}"
        @keydown="${(x, c) => x.handlePanelKeydown(c.event as KeyboardEvent)}"
        @toggle="${(x, c) => x.handleToggle(c.event as ToggleEvent)}"
    >
        <slot @slotchange="${(x) => x.handleItemsSlotChange()}"></slot>
    </div>
`;

/* ------------------------------------------------------------------ */
/*  Component                                                         */
/* ------------------------------------------------------------------ */

/**
 * Violet reusable menu primitive.
 *
 * Combines a trigger button (slotted) with a floating action menu panel.
 * Uses the native HTML Popover API for light dismiss, Escape handling,
 * top-layer rendering, and focus return. CSS Anchor Positioning places
 * the panel relative to the trigger with automatic flip fallbacks.
 * Full WAI-ARIA APG Menu Button keyboard navigation is implemented.
 *
 * @summary Token-driven action menu with popover, anchor positioning, and full keyboard support.
 * @fires open-change - Emitted when the menu opens or closes. Detail: `{ open }`, with a person's `reason`: `"trigger"` (its click or arrow key), `"keyboard"` (Escape or Tab), `"invoke"` or `"light-dismiss"`. A script's change has none.
 * @slot trigger - The button element that toggles the menu. Must be a focusable element.
 * @slot - Menu content: `<violet-menu-item>` elements and optional `<hr>` separators.
 * @csspart anchor - Wrapper around the trigger slot used as the anchor.
 * @csspart panel - Floating menu panel container.
 */
export class VioletMenu extends FASTElement {
  /**
   * Whether the menu is currently open.
   */
  @observable
  declare public open: boolean;

  /**
   * Accessible label for the menu panel. Falls back to the trigger's
   * text content when not set.
   */
  declare public label: string;

  /**
   * Unique ID for the menu panel, used for anchor positioning.
   */
  public readonly panelId: string;
  public readonly anchorName: string;

  #id: number;
  #wiredItems: VioletMenuItem[] = [];
  #activeIndex = -1;
  #activeItem: VioletMenuItem | undefined;
  #recoveredFocus = false;
  /** What had focus as the menu last opened or closed. */
  #focusedAtToggle: Element | null = null;
  #searchBuffer = "";
  #searchTimer = 0;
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
    this.#id = violetMenuId;
    violetMenuId += 1;
    this.panelId = `violet-menu-panel-${this.#id}`;
    this.anchorName = createAnchorName("violet-menu", this.#id);
    this.open = false;
    this.label = "";
  }

  /* -------------------------------------------------------------- */
  /*  Lifecycle                                                     */
  /* -------------------------------------------------------------- */

  public connectedCallback(): void {
    super.connectedCallback();
    this.#panel?.addEventListener("beforetoggle", this.#handleBeforeToggle);
    this.#panel?.addEventListener("focusin", this.#handleFocusIn);
    this.#wireItemEvents(this.#items);
    this.#syncAnchoring();
    // FAST restores pre-upgrade properties before the controller is connected.
    this.openChanged();
  }

  public disconnectedCallback(): void {
    // Removing the host dismisses its native popover without a closing toggle.
    // Reset silently so reconnecting syncs the trigger to the closed panel.
    this.open = false;
    this.#wireItemEvents([]);
    this.#activeItem = undefined;
    this.#focusedAtToggle = null;
    this.#clearTypeAhead();
    this.#fallbackPosition.stop(this.#panel);
    this.#cause = undefined;
    this.#triggerPress.reset();
    super.disconnectedCallback();
  }

  /* -------------------------------------------------------------- */
  /*  Public API                                                    */
  /* -------------------------------------------------------------- */

  /**
   * Toggle the menu open/closed.
   */
  public toggle(): void {
    const panel = this.#panel;
    if (!panel) {
      return;
    }
    this.#scriptCause();
    panel.togglePopover();
  }

  /**
   * Show the menu.
   */
  public show(): void {
    const panel = this.#panel;
    if (!panel || panel.matches(":popover-open")) {
      return;
    }
    this.#scriptCause();
    panel.showPopover();
  }

  /**
   * Hide the menu.
   */
  public hide(): void {
    const panel = this.#panel;
    if (panel?.matches(":popover-open")) {
      this.#scriptCause();
      panel.hidePopover();
    }
  }

  /* -------------------------------------------------------------- */
  /*  Event handlers                                                */
  /* -------------------------------------------------------------- */

  /**
   * Handles pointerdown on the trigger slot: notes whether the press begins with the menu open.
   * Returns `true` so the template's binding keeps the press's default: focus and mouse events.
   */
  public handleTriggerPointerDown(): boolean {
    this.#triggerPress.down(this.#panel);
    return true;
  }

  /**
   * Handles click on the trigger slot. Toggles the menu, unless the pointer press that made the
   * click has already light-dismissed it, which is then the trigger's close (#4623).
   */
  public handleTriggerClick(event?: MouseEvent): void {
    const panel = this.#panel;
    if (!panel) {
      this.#triggerPress.reset();
      return;
    }
    if (this.#triggerPress.closedBy(event, panel)) {
      if (this.open) {
        this.#cause = "trigger";
      }
      return;
    }
    this.#cause = "trigger";
    panel.togglePopover();
  }

  /**
   * Handles keydown on the trigger. Opens the menu with arrow keys.
   * Returns `true` for other keys so the template binding keeps their default action.
   */
  public handleTriggerKeydown(event: KeyboardEvent): boolean {
    switch (event.key) {
      case "Tab":
        // Focus may still be on the trigger before the first animation frame.
        this.#close("keyboard");
        return true;
      case "ArrowDown":
        event.preventDefault();
        this.#openAndFocus("first");
        return false;
      case "ArrowUp":
        event.preventDefault();
        this.#openAndFocus("last");
        return false;
    }

    return true;
  }

  /**
   * Handles keydown inside the menu panel.
   * Returns `true` for keys it leaves to the browser, such as Tab.
   */
  public handlePanelKeydown(event: KeyboardEvent): boolean {
    const items = this.#items;
    if (items.length === 0) {
      return true;
    }

    // A key can arrive before slotchange updates the position.
    const focused = items.find((item) => item.matches(":focus-within"));
    if (focused) {
      this.#trackFocus(focused, items.indexOf(focused));
    }

    switch (event.key) {
      case "ArrowDown": {
        event.preventDefault();
        this.#focusItem(this.#nextIndex(this.#activeIndex, 1, items));
        return false;
      }

      case "ArrowUp": {
        event.preventDefault();
        this.#focusItem(this.#nextIndex(this.#activeIndex, -1, items));
        return false;
      }

      case "Home": {
        event.preventDefault();
        this.#focusItem(0);
        return false;
      }

      case "End": {
        event.preventDefault();
        this.#focusItem(items.length - 1);
        return false;
      }

      case "Enter":
      case " ": {
        event.preventDefault();
        if (focused && !focused.disabled && !this.#recoveredFocus) {
          focused.$emit("invoke");
          this.#close("invoke");
        }
        return false;
      }

      case "Escape": {
        event.preventDefault();
        this.#close("keyboard");
        this.#trigger?.focus();
        return false;
      }

      case "Tab": {
        // Let Tab close the menu and move focus naturally.
        // Don't prevent default.
        this.#close("keyboard");
        return true;
      }

      default: {
        // Type-ahead: single printable character
        if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
          this.#handleTypeAhead(event.key, items);
          break;
        }
        return true;
      }
    }

    return false;
  }

  /**
   * Handles the native popover `toggle` event.
   */
  public handleToggle(event: ToggleEvent): void {
    // A move hides the panel but can leave its opening toggle queued. Replaying
    // that stale state through openChanged would show the panel again.
    if (event.newState === "open" && !this.#panel?.matches(":popover-open")) {
      return;
    }
    // Toggles queued in one task merge into one; one that ends where it began announces nothing,
    // but `open` follows the surface, which a script's open and close in that task left as it was.
    // A close and a reopening merged so still owe the reopened menu its first-item focus (#5676),
    // unless focus has left for somewhere else since, as a Tab on a busy page takes it.
    if (event.oldState === event.newState) {
      this.open = event.newState === "open";
      this.#cause = undefined;
      if (this.open) {
        this.#focusFirstOnNextFrame();
      }
      return;
    }
    const isOpen = event.newState === "open";
    // A close the browser made with nothing pending: a press outside.
    // An opening with nothing pending is a script's, as on connecting already open.
    if (this.#cause === undefined) {
      this.#cause = isOpen ? null : "light-dismiss";
    }
    this.open = isOpen;

    if (isOpen) {
      this.#syncAnchoring();
      this.#positionPanel();
      this.#focusFirstOnNextFrame();
    } else {
      this.#fallbackPosition.stop(this.#panel);
    }

    this.#syncTriggerAria();
    const reason = this.#cause;
    this.#cause = undefined;
    this.$emit("open-change", reason ? { open: isOpen, reason } : { open: isOpen });
  }

  /**
   * Handles slotchange on the default slot (menu items).
   */
  public handleItemsSlotChange(): void {
    const items = this.#items;
    this.#wireItemEvents(items);
    if (!this.#activeItem || !this.#panel?.matches(":popover-open")) {
      return;
    }
    const index = items.indexOf(this.#activeItem);
    if (index !== -1) {
      this.#activeIndex = index;
      return;
    }

    // Recover the old position without letting a pending Enter activate its new occupant.
    const replacement = Math.min(this.#activeIndex, items.length - 1);
    this.#activeItem = undefined;
    this.#activeIndex = -1;
    if (replacement >= 0 && deepActiveElement() === document.body) {
      this.#focusItem(replacement, true);
    }
  }

  /* -------------------------------------------------------------- */
  /*  Property change handlers                                      */
  /* -------------------------------------------------------------- */

  public openChanged(): void {
    if (!this.$fastController.isConnected) {
      return;
    }

    const panel = this.#panel;
    if (!panel) {
      return;
    }

    const isCurrentlyOpen = panel.matches(":popover-open");
    if (this.open && !isCurrentlyOpen) {
      this.#scriptCause();
      panel.showPopover();
    } else if (!this.open && isCurrentlyOpen) {
      this.#scriptCause();
      panel.hidePopover();
    }

    this.#syncTriggerAria();
  }

  /* -------------------------------------------------------------- */
  /*  Private helpers                                                */
  /* -------------------------------------------------------------- */

  get #panel(): HTMLElement | null {
    return this.shadowRoot?.querySelector(".panel") ?? null;
  }

  get #trigger(): HTMLElement | null {
    const slot = this.shadowRoot?.querySelector('slot[name="trigger"]') as HTMLSlotElement | null;
    const assigned = slot?.assignedElements({ flatten: true }) ?? [];
    return (assigned[0] as HTMLElement) ?? null;
  }

  /**
   * Returns all `violet-menu-item` children (including disabled, per APG).
   */
  get #items(): VioletMenuItem[] {
    return Array.from(this.querySelectorAll("violet-menu-item"));
  }

  get #anchorElement(): HTMLElement | null {
    return this.shadowRoot?.querySelector(".anchor") ?? null;
  }

  #syncAnchoring(): void {
    bindOverlayAnchor(this.#anchorElement, null, this.#panel, this.anchorName);
  }

  /**
   * Positions the panel below (or above) the trigger using the shared overlay
   * strategy: CSS Anchor Positioning when supported, fixed geometry fallback otherwise.
   */
  #positionPanel(): void {
    this.#fallbackPosition.start(
      () => this.#trigger ?? this.#anchorElement ?? this,
      () => this.#panel,
      () => [
        "below",
        "below",
        "start",
        getComputedStyle(this).getPropertyValue("--_panel-gap"),
        this,
        4,
      ],
    );
  }

  /**
   * Syncs aria-haspopup and aria-expanded on the trigger element.
   */
  #syncTriggerAria(): void {
    const trigger = this.#trigger;
    if (!trigger) {
      return;
    }

    trigger.setAttribute("aria-haspopup", "menu");
    trigger.setAttribute("aria-expanded", String(this.open));

    // The panel is in this shadow root, where an id from the trigger's tree cannot reach it.
    // Where shadow roots support a reference target, name this host and let its shadow root
    // forward the reference to the panel; elsewhere set no aria-controls rather than one that
    // points at nothing (the menu button pattern makes it optional).
    const root = this.shadowRoot as (ShadowRoot & { referenceTarget?: string | null }) | null;
    if (root && "referenceTarget" in ShadowRoot.prototype) {
      root.referenceTarget = this.panelId;
      if (!this.id) {
        this.id = `${this.panelId}-host`;
      }
      trigger.setAttribute("aria-controls", this.id);
    } else {
      trigger.removeAttribute("aria-controls");
    }
  }

  /** A script's write, unless a person's reason is already pending. */
  #scriptCause(): void {
    if (this.#cause === undefined) {
      this.#cause = null;
    }
  }

  /** A person's close, with its reason. */
  #close(reason: string): void {
    const panel = this.#panel;
    if (panel?.matches(":popover-open")) {
      this.#cause = reason;
      panel.hidePopover();
    }
  }

  /**
   * Starts each opening and each close with no active item and no type-ahead. `beforetoggle` is
   * not queued as `toggle` is, so this holds for a reopening in the same task too (#5676).
   */
  #handleBeforeToggle = (): void => {
    this.#activeIndex = -1;
    this.#activeItem = undefined;
    this.#recoveredFocus = false;
    this.#clearTypeAhead();
    this.#focusedAtToggle = deepActiveElement();
  };

  /** Whether focus has moved since the menu opened, to an element outside the menu. */
  #focusLeft(): boolean {
    const focused = deepActiveElement();
    return (
      focused !== this.#focusedAtToggle &&
      focused !== document.body &&
      !this.matches(":focus-within")
    );
  }

  /**
   * Focuses the first item on the next frame, so the panel is rendered, unless a keyboard open
   * (or a key pressed since) already placed focus; the toggle event is async and would otherwise
   * override it.
   */
  #focusFirstOnNextFrame(): void {
    requestAnimationFrame(() => {
      if (this.open && this.#activeIndex === -1 && !this.#focusLeft()) {
        this.#focusItem(0);
      }
    });
  }

  /**
   * Opens the menu and focuses the first or last item.
   */
  #openAndFocus(position: "first" | "last"): void {
    const panel = this.#panel;
    if (!panel) {
      return;
    }

    const items = this.#items;
    if (panel.matches(":popover-open")) {
      // The panel is open but focus is still on the trigger (for example, a pointer open
      // whose deferred first-item focus has not landed): move through the items instead of
      // dropping the key.
      const direction = position === "first" ? 1 : -1;
      this.#focusItem(
        this.#activeIndex === -1
          ? position === "first"
            ? 0
            : items.length - 1
          : this.#nextIndex(this.#activeIndex, direction, items),
      );
      return;
    }

    this.#cause = "trigger";
    panel.showPopover();

    // Focus synchronously, so a key pressed before the next frame already reaches the panel.
    // handleToggle's deferred first-item focus then sees an active item and stands down.
    this.#focusItem(position === "first" ? 0 : items.length - 1);
  }

  /**
   * Moves focus to the item at the given index.
   */
  #focusItem(index: number, recovered = false): void {
    const items = this.#items;
    if (index < 0 || index >= items.length) {
      return;
    }

    const item = items[index];
    this.#trackFocus(item, index);
    if (recovered) {
      this.#recoveredFocus = true;
    }
    item.focus();
  }

  #trackFocus(item: VioletMenuItem, index: number): void {
    if (item !== this.#activeItem) {
      this.#recoveredFocus = false;
    }
    this.#activeItem = item;
    this.#activeIndex = index;
  }

  #handleFocusIn = (event: Event): void => {
    const items = this.#items;
    const index = items.findIndex((item) => item === event.target);
    if (index >= 0) {
      this.#trackFocus(items[index], index);
    }
  };

  /**
   * Returns the next valid index in the given direction (wrapping).
   */
  #nextIndex(current: number, direction: 1 | -1, items: VioletMenuItem[]): number {
    const len = items.length;
    if (len === 0) {
      return -1;
    }

    let next = current + direction;
    if (next < 0) {
      next = len - 1;
    } else if (next >= len) {
      next = 0;
    }

    return next;
  }

  /**
   * Type-ahead: matches items by their label text.
   * Characters typed within 500ms are buffered together.
   */
  #handleTypeAhead(char: string, items: VioletMenuItem[]): void {
    if (!/[\p{L}\p{N}]/u.test(char)) {
      return;
    }

    if (this.#searchTimer) {
      clearTimeout(this.#searchTimer);
    }

    const isFreshSearch = this.#searchBuffer.length === 0;
    this.#searchBuffer += char.toLowerCase();

    this.#searchTimer = window.setTimeout(() => {
      this.#clearTypeAhead();
    }, 500);

    const startIndex = isFreshSearch ? this.#activeIndex + 1 : Math.max(this.#activeIndex, 0);
    for (let i = 0; i < items.length; i++) {
      const index = (startIndex + i) % items.length;
      const item = items[index];
      if (item && item.labelText.toLowerCase().startsWith(this.#searchBuffer)) {
        this.#focusItem(index);
        return;
      }
    }
  }

  #clearTypeAhead(): void {
    this.#searchBuffer = "";
    if (this.#searchTimer) {
      clearTimeout(this.#searchTimer);
      this.#searchTimer = 0;
    }
  }

  #wireItemEvents(items: VioletMenuItem[]): void {
    for (const item of this.#wiredItems) {
      item.removeEventListener("invoke", this.#handleItemInvoke);
    }
    this.#wiredItems = items;
    for (const item of items) {
      item.addEventListener("invoke", this.#handleItemInvoke);
    }
  }

  #handleItemInvoke = (event: Event): void => {
    // A moved item can fire before slotchange. Its original path also survives
    // an action removing its own item during dispatch.
    if (!event.composedPath().includes(this)) {
      return;
    }
    // Preserve a destination opened by the action (for example a dialog),
    // but return menu focus to its trigger when the action stays in place.
    const root = this.getRootNode() as Document | ShadowRoot;
    const restoreTrigger = this.contains(root.activeElement) || this.matches(":focus-within");
    this.#close("invoke");
    if (restoreTrigger) {
      this.#trigger?.focus();
    }
  };
}

attr(VioletMenu.prototype, "label");

/** The FAST definition of `<violet-menu>`; `defineVioletMenu` in `./violet-menu.define` registers it. */
export const violetMenuDefinition = {
  name: "violet-menu",
  template,
  styles,
} satisfies PartialFASTElementDefinition;
