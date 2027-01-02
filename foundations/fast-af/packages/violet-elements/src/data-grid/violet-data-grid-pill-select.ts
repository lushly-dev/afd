import {
  attr,
  css,
  FASTElement,
  html,
  observable,
  type PartialFASTElementDefinition,
  repeat,
  Updates,
  when,
} from "@lushly-dev/fast-element";
import { resolveFieldErrorText } from "../shared/field-error";
import { violetFieldTokenDefaults } from "../theme/violet-token-defaults";
import type { VioletDataGridEditorOption } from "./violet-data-grid";
import { safeCssValue } from "./violet-data-grid-css";

let violetDataGridPillSelectInstanceCount = 0;

type PanelFocusTarget = "search" | "first" | "last" | "selected";

function isComposingKeyboardEvent(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

const styles = css`
    ${violetFieldTokenDefaults}

    :host {
        position: relative;
        display: inline-grid;
        inline-size: fit-content;
        min-inline-size: 0;
        max-inline-size: 100%;
        color: var(--_text-primary);
        font-family: var(--violet-data-grid-font-family, var(--violet-font-family, var(--violet-font-family-body)));

        --_surface-page: var(--violet-color-surface-page, #f4f0ea);
        --_surface-card: var(--violet-color-surface-card, #f8f9f3);
        --_surface-floating: var(--violet-color-surface-floating, #ffffff);
        --_surface-subtle: var(--violet-color-surface-subtle, #e9e5de);
        --_border-subtle: var(--violet-color-border-subtle, rgba(24, 27, 26, 0.10));
        --_border-strong: var(--violet-color-border-strong, #6b7d6e);
        --_text-primary: var(--violet-color-text-primary, #181b1a);
        --_text-secondary: var(--violet-color-text-secondary, #48534b);
        --_text-muted: var(--violet-color-text-muted, #5e6460);
        --_focus-ring: var(--violet-color-focus-ring, #28769e);
        --_radius-sm: var(--violet-radius-inset, 4px);
        --_radius-md: var(--violet-radius-control, 8px);
        --_shadow-floating: var(--violet-shadow-floating, 0 0 0 1px rgba(24, 27, 26, 0.08), 0 4px 12px -2px rgba(24, 27, 26, 0.12), 0 18px 40px -8px rgba(24, 27, 26, 0.20));
        --_pill-font-size: var(--violet-data-grid-pill-font-size, 0.8125rem);
        --_size-font-md: var(--violet-type-body-size, 14px);
        --_size-font-sm: var(--violet-type-caption-size, 12px);
    }

    .root {
        position: relative;
        display: grid;
        inline-size: fit-content;
        min-inline-size: 0;
        max-inline-size: 100%;
    }

    .trigger {
        display: inline-flex;
        align-items: center;
        justify-content: flex-start;
        inline-size: fit-content;
        min-inline-size: 0;
        max-inline-size: 100%;
        min-block-size: 1.75rem;
        padding: 0;
        border: none;
        background: transparent;
        color: inherit;
        font: inherit;
        text-align: start;
        cursor: pointer;
    }

    .trigger:focus-visible {
        outline: none;
    }

    .pill {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 0.3125rem;
        inline-size: fit-content;
        min-inline-size: 0;
        max-inline-size: 100%;
        min-block-size: 1.5rem;
        padding-inline: 0.625rem 0.5625rem;
        border: 1px solid transparent;
        border-radius: 999px;
        box-sizing: border-box;
        font-size: var(--_pill-font-size);
        font-weight: 400;
        line-height: 1;
    }

    .pill-label {
        min-inline-size: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .pill[data-empty="true"] {
        background: var(--_surface-subtle);
        border-color: color-mix(in srgb, var(--_border-subtle) 85%, transparent);
        color: var(--_text-secondary);
    }

    .caret {
        inline-size: 0.375rem;
        block-size: 0.375rem;
        flex: 0 0 auto;
        margin-inline-start: 0.0625rem;
        /* Physical edges: rotated, they draw a downward chevron, which must not mirror in right-to-left. */
        border-right: 1.25px solid currentColor;
        border-bottom: 1.25px solid currentColor;
        transform: translateY(-2.5px) rotate(45deg);
        opacity: 0.78;
    }

    /*
     * A manual popover, so the list opens in the top layer: a grid's scroller does not clip it, and
     * its sticky header and pinned columns do not cover it. The rules replace the popover's UA
     * defaults, and positionPanel() sets its place.
     */
    .panel {
        position: fixed;
        inset: unset;
        margin: 0;
        box-sizing: border-box;
        gap: 0.5rem;
        inline-size: calc(min(16rem, max(12rem, var(--_root-inline-size, 0px))) + 1rem + 2px);
        max-inline-size: calc(100vw - 16px);
        max-block-size: calc(100vh - 16px);
        overflow: auto;
        min-inline-size: 0;
        padding: 0.5rem;
        color: var(--_text-primary);
        border: 1px solid color-mix(in srgb, var(--_border-strong) 50%, transparent);
        border-radius: var(--_radius-md);
        background: var(--_surface-floating);
        box-shadow: var(--_shadow-floating);
    }

    .panel:popover-open {
        display: grid;
    }

    .search {
        inline-size: 100%;
        min-inline-size: 0;
        padding: 0.5rem 0.625rem;
        border: 1px solid var(--_field-border);
        border-radius: calc(var(--_radius-md) - 2px);
        background: var(--_field-background);
        color: var(--_field-text);
        font: inherit;
        font-size: var(--_size-font-md);
        outline: none;
        box-sizing: border-box;
    }

    .search:hover {
        border-color: var(--_field-border-hover);
    }

    .search:focus-visible {
        border-color: var(--_field-border-focus);
        box-shadow: var(--_field-shadow-focus);
    }

    .options {
        display: grid;
        gap: 0.375rem;
        max-block-size: 12rem;
        overflow: auto;
        padding: 0.125rem;
    }

    .option {
        display: grid;
        grid-template-columns: minmax(0, max-content) auto;
        align-items: center;
        justify-content: start;
        gap: 0.625rem;
        padding: 0;
        border: none;
        background: transparent;
        color: inherit;
        font: inherit;
        text-align: start;
        cursor: pointer;
    }

    /* The current choice's check, drawn from physical edges so it does not mirror in right-to-left. */
    .option[aria-selected="true"]::after {
        content: "";
        inline-size: 0.3125rem;
        block-size: 0.625rem;
        margin-inline-end: 0.25rem;
        border-right: 2px solid currentColor;
        border-bottom: 2px solid currentColor;
        transform: translateY(-1px) rotate(45deg);
    }

    .option:focus-visible {
        outline: none;
    }

    .option:focus-visible .option-pill {
        box-shadow: 0 0 0 2px var(--_focus-ring);
        /* Forced colors drop the shadow and draw this outline. */
        outline: 2px solid transparent;
    }

    .option-pill {
        display: inline-flex;
        align-items: center;
        min-inline-size: 0;
        max-inline-size: 100%;
        min-block-size: 1.625rem;
        padding-inline: 0.75rem;
        border: 1px solid transparent;
        border-radius: 999px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-size: var(--_pill-font-size);
        font-weight: 400;
        line-height: 1;
    }

    .empty {
        padding: 0.5rem 0.25rem 0.25rem;
        color: var(--_text-secondary);
        font-size: var(--_size-font-sm);
    }

    .error-text {
        display: block;
        color: var(--_danger-text);
        font-size: var(--_control-caption-size);
        line-height: var(--_type-caption-line);
        margin-block-start: var(--_space-field-gap);
    }

    :host([error-announcement="external"]) .error-text {
        position: absolute;
        inline-size: 1px;
        block-size: 1px;
        padding: 0;
        margin: -1px;
        overflow: hidden;
        clip: rect(0 0 0 0);
        white-space: nowrap;
        border: 0;
    }
`;

const template = html<VioletDataGridPillSelect>`
    <div
        class="root"
        part="base"
        @focusout="${(x, c) => x.handleFocusOut(c.event as FocusEvent)}"
    >
        <button
            class="trigger"
            type="button"
            part="trigger"
            aria-label="${(x) => x.triggerLabel}"
            aria-haspopup="listbox"
            aria-controls="${(x) => x.panelId}"
            aria-expanded="${(x) => String(x.open)}"
            aria-invalid="${(x) => (x.invalid ? "true" : null)}"
            aria-describedby="${(x) => (x.displayErrorText ? x.errorTextId : null)}"
            aria-errormessage="${(x) => (x.displayErrorText ? x.errorTextId : null)}"
            @mousedown="${(x) => x.handleTriggerMouseDown()}"
            @click="${(x) => x.handleTriggerClick()}"
            @keydown="${(x, c) => x.handleTriggerKeydown(c.event as KeyboardEvent)}"
        >
            <span
                class="pill"
                part="pill"
                data-empty="${(x) => String(!x.selectedOption)}"
                style="${(x) => x.selectedOptionStyle}"
            >
                <span class="pill-label">${(x) => x.selectedLabel}</span>
                <span class="caret" part="caret" aria-hidden="true"></span>
            </span>
        </button>

        ${when(
          (x) => Boolean(x.displayErrorText),
          html<VioletDataGridPillSelect>`
                <span
                    class="error-text"
                    part="error-message"
                    role="${(x) => (x.errorAnnouncement === "self" ? "alert" : null)}"
                    id="${(x) => x.errorTextId}"
                >
                    ${(x) => x.displayErrorText}
                </span>
            `,
        )}

        ${when(
          (x) => x.open,
          html<VioletDataGridPillSelect>`
                <div class="panel" id="${(x) => x.panelId}" part="panel" popover="manual">
                    ${when(
                      (x) => !x.noSearch,
                      html<VioletDataGridPillSelect>`
                            <input
                                class="search"
                                part="search"
                                type="search"
                                placeholder="Find an option"
                                aria-label="Find an option"
                                :value="${(x) => x.filterQuery}"
                                @input="${(x, c) => x.handleSearchInput(c.event)}"
                                @keydown="${(x, c) => x.handleSearchKeydown(c.event as KeyboardEvent)}"
                            />
                        `,
                    )}
                    <div class="options" part="options" role="listbox" aria-label="${(x) => x.controlLabel || x.placeholder || "Options"}" @keydown="${(x, c) => x.handleListKeydown(c.event as KeyboardEvent)}">
                        ${repeat(
                          (x) => x.filteredOptions,
                          html<VioletDataGridEditorOption, VioletDataGridPillSelect>`
                                <button
                                    class="option"
                                    type="button"
                                    part="option"
                                    tabindex="-1"
                                    role="option"
                                    aria-selected="${(x, c) => String(c.parent.value === x.value)}"
                                    data-option-value="${(x) => x.value}"
                                    @click="${(x, c) => c.parent.selectOption(x.value)}"
                                    @keydown="${(x, c) => c.parent.handleOptionKeydown(c.event as KeyboardEvent, x.value)}"
                                >
                                    <span class="option-pill" part="option-pill" style="${(x, c) => c.parent.optionStyle(x)}">
                                        ${(x) => x.label}
                                    </span>
                                </button>
                            `,
                        )}
                        ${when(
                          (x) => x.filteredOptions.length === 0,
                          html<VioletDataGridPillSelect>`
                                <div class="empty">No matching options</div>
                            `,
                        )}
                    </div>
                </div>
            `,
        )}
    </div>
`;

/**
 * Compact single-select editor for grid cells.
 *
 * @summary Grid-native pill selector with searchable options and keyboard navigation.
 * @fires input - Emitted when the selected option changes.
 * @fires change - Emitted when the selected option is committed.
 * @attr error-announcement - Selects whether this component or an integrating surface announces validation errors.
 * @csspart base - Root wrapper for the pill select.
 * @csspart error-message - Accessible validation error message.
 * @csspart trigger - Trigger button that opens the option list.
 * @csspart pill - Visible selected-value pill.
 * @csspart caret - Caret icon inside the pill.
 * @csspart panel - Floating option panel.
 * @csspart search - Search input inside the panel.
 * @csspart options - Listbox-style option container.
 * @csspart option - Interactive option row.
 * @csspart option-pill - Styled pill surface for each option.
 */
export class VioletDataGridPillSelect extends FASTElement {
  declare public value: string;

  declare public controlLabel: string;

  declare public placeholder: string;

  /** Marks the focused trigger as invalid. */
  declare public invalid: boolean;

  /** Validation explanation exposed from the focused trigger. */
  declare public errorText: string;

  /** Owns live announcement unless an integrating surface provides the alert. */
  declare public errorAnnouncement: "self" | "external";

  /**
   * Opens the list when focus arrives, so a grid cell's edit starts on its choices. Choosing the
   * current option again also emits `change`, and Escape in the list also reaches the grid. The
   * open list covers a column's `editorHint`.
   */
  declare public openOnFocus: boolean;

  /** Leaves out the search box; the list then opens with focus on the current option. */
  declare public noSearch: boolean;

  declare public options: VioletDataGridEditorOption[];

  declare public open: boolean;

  declare public filterQuery: string;

  private readonly instanceId = ++violetDataGridPillSelectInstanceCount;

  /** What takes focus once the opening list is drawn. */
  #focusTarget: PanelFocusTarget | null = null;

  /** Whether the press on the trigger began with the list closed, so its click must not close it. */
  #pressedClosed = false;

  #followFrame = 0;

  /** Sees the trigger leave every scroller around it, in any shadow root. */
  #triggerVisibility: IntersectionObserver | null = null;

  // Focus moving between this element's own parts never reaches the host, so this is an arrival.
  readonly #handleFocusIn = () => {
    if (this.openOnFocus && !this.open) {
      this.openPanel("search");
    }
  };

  readonly #handleDocumentPointerDown = (event: PointerEvent) => {
    if (!this.open) {
      return;
    }

    const path = event.composedPath();
    if (path.includes(this)) {
      return;
    }

    this.close();
  };

  readonly #handleFocusOut = (event: FocusEvent) => {
    this.handleFocusOut(event);
  };

  public constructor() {
    super();
    this.options = [];
    this.invalid = false;
    this.errorText = "";
    this.errorAnnouncement = "self";
    this.openOnFocus = false;
    this.noSearch = false;
    this.open = false;
    this.filterQuery = "";
  }

  public connectedCallback(): void {
    super.connectedCallback();
    this.addEventListener("focusin", this.#handleFocusIn);
    this.addEventListener("focusout", this.#handleFocusOut);
    this.ownerDocument.addEventListener("pointerdown", this.#handleDocumentPointerDown, true);
    this.openChanged();
  }

  public disconnectedCallback(): void {
    this.ownerDocument.removeEventListener("pointerdown", this.#handleDocumentPointerDown, true);
    this.removeEventListener("focusin", this.#handleFocusIn);
    this.removeEventListener("focusout", this.#handleFocusOut);
    // A moved element closes its list. An edit that goes on has its focus, and so its list, restored.
    this.open = false;
    this.filterQuery = "";
    super.disconnectedCallback();
  }

  public get selectedOption(): VioletDataGridEditorOption | null {
    return this.options.find((option) => option.value === this.value) ?? null;
  }

  public get selectedLabel(): string {
    return this.selectedOption?.label || this.value || this.placeholder || "Select an option";
  }

  public get triggerLabel(): string {
    return this.controlLabel ? `${this.controlLabel}: ${this.selectedLabel}` : this.selectedLabel;
  }

  public get selectedOptionStyle(): string {
    return this.selectedOption ? this.optionStyle(this.selectedOption) : "";
  }

  public get filteredOptions(): VioletDataGridEditorOption[] {
    const query = this.filterQuery.trim().toLowerCase();
    if (!query) {
      return this.options;
    }

    return this.options.filter((option) => {
      const haystack = [option.label, option.value, ...(option.keywords ?? [])]
        .join(" ")
        .toLowerCase();
      return haystack.includes(query);
    });
  }

  public get panelId(): string {
    return `${this.localName}-panel-${this.instanceId}`;
  }

  public get displayErrorText(): string {
    return resolveFieldErrorText({
      invalid: this.invalid,
      errorText: this.errorText,
    });
  }

  public get errorTextId(): string {
    return `${this.localName}-error-${this.instanceId}`;
  }

  /** Opens the list and moves focus into it: to the search box, or to the current option without one. */
  public show(): void {
    this.openPanel("search");
  }

  /** Closes the list, returning focus to the trigger when it was in the list. */
  public hide(): void {
    this.close();
  }

  /** Keeps focus in an open list when the trigger is pressed. */
  public handleTriggerMouseDown(): boolean {
    this.#pressedClosed = !this.open;
    return this.#pressedClosed;
  }

  public handleTriggerClick(): void {
    const openedByPress = this.#pressedClosed;
    this.#pressedClosed = false;
    if (this.open && !openedByPress) {
      this.close();
      return;
    }

    this.openPanel("search");
  }

  public handleTriggerKeydown(event: KeyboardEvent): boolean {
    if (isComposingKeyboardEvent(event)) {
      return true;
    }

    if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      this.openPanel(this.value ? "selected" : "first");
      return false;
    }

    if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      this.openPanel(this.value ? "selected" : "last");
      return false;
    }

    if (event.key === "Escape" && this.open) {
      return this.closeOnEscape(event);
    }

    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      this.open ? this.close() : this.openPanel("search");
      return false;
    }

    return true;
  }

  public handleSearchInput(event: Event): boolean {
    event.stopPropagation();
    const target = event.target as HTMLInputElement | null;
    this.filterQuery = target?.value ?? "";
    return true;
  }

  public handleSearchKeydown(event: KeyboardEvent): boolean {
    if (isComposingKeyboardEvent(event)) {
      return true;
    }

    if (event.key === "Escape") {
      return this.closeOnEscape(event);
    }

    if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      this.focusOptionByIndex(0);
      return false;
    }

    if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      this.focusOptionByIndex(this.filteredOptions.length - 1);
      return false;
    }

    return true;
  }

  public handleOptionKeydown(event: KeyboardEvent, value: string): boolean {
    if (isComposingKeyboardEvent(event)) {
      return true;
    }

    const currentIndex = this.filteredOptions.findIndex((option) => option.value === value);

    if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      this.focusOptionByIndex(Math.min(currentIndex + 1, this.filteredOptions.length - 1));
      return false;
    }

    if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      if (currentIndex <= 0) {
        this.focusSearch();
        return false;
      }

      this.focusOptionByIndex(currentIndex - 1);
      return false;
    }

    if (event.key === "Home") {
      event.preventDefault();
      event.stopPropagation();
      this.focusOptionByIndex(0);
      return false;
    }

    if (event.key === "End") {
      event.preventDefault();
      event.stopPropagation();
      this.focusOptionByIndex(this.filteredOptions.length - 1);
      return false;
    }

    if (event.key === "Escape") {
      return this.closeOnEscape(event);
    }

    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      this.selectOption(value);
      return false;
    }

    if (
      this.noSearch &&
      event.key.length === 1 &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      this.focusNextOptionStartingWith(event.key, currentIndex);
    }

    return true;
  }

  /** A long list, or a press between options, can put focus on the list itself. */
  public handleListKeydown(event: KeyboardEvent): boolean {
    return event.key === "Escape" && this.open ? this.closeOnEscape(event) : true;
  }

  public handleFocusOut(event: FocusEvent): boolean {
    const relatedTarget = event.relatedTarget as Node | null;
    if (relatedTarget && (relatedTarget === this || this.shadowRoot?.contains(relatedTarget))) {
      return true;
    }

    this.close();
    return true;
  }

  public openChanged(): void {
    this.triggerElement()?.setAttribute("tabindex", this.open ? "-1" : "0");
    this.stopFollowingTrigger();
    if (this.open && this.$fastController.isConnected) {
      void Updates.next().then(() => this.presentPanel());
    }
  }

  public selectOption(value: string): void {
    const changed = this.value !== value;
    this.value = value;
    this.closeToTrigger();
    if (changed) {
      this.$emit("input");
    }
    if (changed || this.openOnFocus) {
      this.$emit("change");
    }
  }

  public optionStyle(option: VioletDataGridEditorOption): string {
    const style = this.resolveOptionVisuals(option);
    return `background:${style.background};color:${style.foreground};border-color:${style.borderColor};`;
  }

  private close(): void {
    if (this.panelElement()?.contains(this.shadowRoot?.activeElement ?? null)) {
      this.focusTrigger();
    }
    this.#focusTarget = null;
    this.open = false;
    this.filterQuery = "";
  }

  /** Without scrolling: a press elsewhere closes the list, and the page must not move under it. */
  private focusTrigger(): void {
    this.triggerElement()?.focus({ preventScroll: true });
  }

  /** Moves focus before the list and its focused control are removed, so it never leaves this element. */
  private closeToTrigger(): void {
    this.focusTrigger();
    this.close();
  }

  private closeOnEscape(event: KeyboardEvent): boolean {
    event.preventDefault();
    if (!this.openOnFocus) {
      event.stopPropagation();
    }
    this.closeToTrigger();
    return false;
  }

  private openPanel(focusTarget: PanelFocusTarget): void {
    this.#focusTarget = focusTarget;
    if (this.open) {
      this.presentPanel();
      return;
    }
    this.open = true;
  }

  /** Shows the drawn list beside the trigger, with the current option in view, and focuses it. */
  private presentPanel(): void {
    const panel = this.panelElement();
    if (!this.open || !panel?.isConnected) {
      return;
    }
    if (!panel.matches(":popover-open")) {
      panel.showPopover();
    }
    if (!this.#followFrame) {
      this.followTrigger();
    }
    this.optionElements()
      .find((option) => option.dataset.optionValue === this.value)
      ?.scrollIntoView({ block: "nearest" });

    const focusTarget = this.#focusTarget;
    this.#focusTarget = null;
    switch (focusTarget) {
      case "search":
        this.noSearch
          ? this.focusOptionByIndex(this.selectedOptionIndex())
          : this.focusSearch(true);
        break;
      case "first":
        this.focusOptionByIndex(0);
        break;
      case "last":
        this.focusOptionByIndex(this.filteredOptions.length - 1);
        break;
      case "selected":
        this.focusOptionByIndex(this.selectedOptionIndex());
        break;
    }
  }

  /** Puts the list below the trigger, above it when only that side has room, and in the viewport. */
  private positionPanel(): void {
    const panel = this.panelElement();
    const root = this.shadowRoot?.querySelector<HTMLElement>(".root");
    const trigger = this.triggerElement();
    if (!panel?.matches(":popover-open") || !root || !trigger) {
      return;
    }
    const margin = 8;
    const gap = 6;
    const { clientWidth, clientHeight } = this.ownerDocument.documentElement;
    const anchor = trigger.getBoundingClientRect();
    panel.style.setProperty("--_root-inline-size", `${root.offsetWidth}px`);
    const { width, height } = panel.getBoundingClientRect();
    const start = getComputedStyle(this).direction === "rtl" ? anchor.right - width : anchor.left;
    panel.style.left = `${Math.max(margin, Math.min(start, clientWidth - width - margin))}px`;

    const below = anchor.bottom + gap;
    const above = anchor.top - gap;
    if (below + height > clientHeight - margin && above - height >= margin) {
      // Held by its lower edge, so a search that shortens the list leaves it beside the trigger.
      panel.style.top = "auto";
      panel.style.bottom = `${clientHeight - above}px`;
      return;
    }
    panel.style.bottom = "auto";
    panel.style.top = `${Math.max(margin, Math.min(below, clientHeight - height - margin))}px`;
  }

  /**
   * Keeps the list beside the trigger while it is open. Each frame reads where the trigger is,
   * because scroll events of an outer shadow root, such as a dialog's body, do not reach this
   * element, and a changed search or option list resizes the panel.
   */
  private followTrigger(): void {
    this.stopFollowingTrigger();
    const follow = () => {
      this.positionPanel();
      this.#followFrame = requestAnimationFrame(follow);
    };
    follow();

    const trigger = this.triggerElement();
    if (!trigger) {
      return;
    }
    let seen = false;
    this.#triggerVisibility = new IntersectionObserver((entries) => {
      const visible = entries.at(-1)?.isIntersecting ?? false;
      if (seen && !visible) {
        this.close();
      }
      seen ||= visible;
    });
    this.#triggerVisibility.observe(trigger);
  }

  private stopFollowingTrigger(): void {
    cancelAnimationFrame(this.#followFrame);
    this.#followFrame = 0;
    this.#triggerVisibility?.disconnect();
    this.#triggerVisibility = null;
  }

  private focusSearch(selectText = false): void {
    const search = this.searchElement();
    search?.focus();
    if (selectText) {
      search?.select();
    }
  }

  /** Type-ahead for a list with no search box: each press moves to the next match, wrapping round. */
  private focusNextOptionStartingWith(key: string, currentIndex: number): void {
    const options = this.filteredOptions;
    const next = options
      .map((_, offset) => (currentIndex + 1 + offset) % options.length)
      .find((index) => options[index].label.trim().toLowerCase().startsWith(key.toLowerCase()));
    if (next !== undefined) {
      this.focusOptionByIndex(next);
    }
  }

  private focusOptionByIndex(index: number): void {
    const options = this.optionElements();
    if (!options.length) {
      this.noSearch ? this.focusTrigger() : this.focusSearch();
      return;
    }

    const clampedIndex = Math.max(0, Math.min(index, options.length - 1));
    options[clampedIndex]?.focus();
  }

  private triggerElement(): HTMLButtonElement | null {
    return this.shadowRoot?.querySelector(".trigger") as HTMLButtonElement | null;
  }

  private panelElement(): HTMLElement | null {
    return this.shadowRoot?.querySelector<HTMLElement>(".panel") ?? null;
  }

  private searchElement(): HTMLInputElement | null {
    return this.shadowRoot?.querySelector(".search") as HTMLInputElement | null;
  }

  private optionElements(): HTMLButtonElement[] {
    return Array.from(this.shadowRoot?.querySelectorAll<HTMLButtonElement>(".option") ?? []);
  }

  private selectedOptionIndex(): number {
    const selectedIndex = this.filteredOptions.findIndex((option) => option.value === this.value);
    return selectedIndex >= 0 ? selectedIndex : 0;
  }

  private resolveOptionVisuals(option: VioletDataGridEditorOption): {
    background: string;
    foreground: string;
    borderColor: string;
  } {
    if (option.background || option.foreground || option.borderColor) {
      return {
        background: safeCssValue("background", option.background) ?? "var(--_surface-subtle)",
        foreground: safeCssValue("color", option.foreground) ?? "var(--_text-primary)",
        borderColor: safeCssValue("border-color", option.borderColor) ?? "transparent",
      };
    }

    switch (option.tone) {
      case "teal":
        return {
          background: "#0b7280",
          foreground: "#ffffff",
          borderColor: "transparent",
        };
      case "green":
        return {
          background: "#176c27",
          foreground: "#ffffff",
          borderColor: "transparent",
        };
      case "olive":
        return {
          background: "#547d46",
          foreground: "#f5fbf2",
          borderColor: "transparent",
        };
      case "gold":
        return {
          background: "#8b6b24",
          foreground: "#fff7de",
          borderColor: "transparent",
        };
      case "blue":
        return {
          background: "#416b89",
          foreground: "#ffffff",
          borderColor: "transparent",
        };
      case "gray":
        return {
          background: "#606672",
          foreground: "#f6f7fa",
          borderColor: "transparent",
        };
      default:
        return {
          background: "color-mix(in srgb, var(--_surface-subtle) 90%, white)",
          foreground: "var(--_text-primary)",
          borderColor: "color-mix(in srgb, var(--_border-subtle) 80%, transparent)",
        };
    }
  }
}

attr(VioletDataGridPillSelect.prototype, "value");
attr({ attribute: "control-label" })(VioletDataGridPillSelect.prototype, "controlLabel");
attr(VioletDataGridPillSelect.prototype, "placeholder");
attr({ mode: "boolean" })(VioletDataGridPillSelect.prototype, "invalid");
attr({ attribute: "error-text" })(VioletDataGridPillSelect.prototype, "errorText");
attr({ attribute: "error-announcement" })(VioletDataGridPillSelect.prototype, "errorAnnouncement");
attr({ attribute: "open-on-focus", mode: "boolean" })(
  VioletDataGridPillSelect.prototype,
  "openOnFocus",
);
attr({ attribute: "no-search", mode: "boolean" })(VioletDataGridPillSelect.prototype, "noSearch");
observable(VioletDataGridPillSelect.prototype, "options");
observable(VioletDataGridPillSelect.prototype, "open");
observable(VioletDataGridPillSelect.prototype, "filterQuery");

/** The FAST definition of `<violet-data-grid-pill-select>`; `defineVioletDataGridPillSelect` in `./violet-data-grid-pill-select.define` registers it. */
export const violetDataGridPillSelectDefinition = {
  name: "violet-data-grid-pill-select",
  template,
  styles,
  shadowOptions: {
    delegatesFocus: true,
  },
} satisfies PartialFASTElementDefinition;
