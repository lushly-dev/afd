import {
  attr,
  css,
  FASTElement,
  html,
  Observable,
  observable,
  type PartialFASTElementDefinition,
  when,
} from "@lushly-dev/fast-element";
import { installFormDisabled } from "../foundations/violet-form-disabled";
import {
  findOriginatingOption,
  getEnabledOptions,
  getNextEnabledIndex,
  getOwnedOptions,
  getSelectedOption,
  isOptionDisabled,
  normalizeMatchText,
  resolveActiveOption,
  syncOptionSelection,
} from "../listbox/violet-selection-helpers";
import type { VioletOption } from "../option/violet-option";
import { HostDescribedByController, resolveShadowCaptions } from "../shared/described-by";
import { disabledContentStyles, disabledStyles } from "../shared/disabled-styles";
import { resolveFieldErrorText } from "../shared/field-error";
import { violetFieldTokenDefaults } from "../theme/violet-token-defaults";

let violetComboboxCount = 0;

const styles = css`
    ${violetFieldTokenDefaults}

    :host {
        position: relative;
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        min-inline-size: 0;
    }

    .field {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        min-inline-size: 0;
        gap: 0;
    }

    .control-shell {
        position: relative;
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        min-inline-size: 0;
    }

    .control-shell.open {
        z-index: var(--_layer-raised);
    }

    .label {
        color: var(--_text-secondary);
        font-size: var(--_control-label-size);
        font-weight: var(--_type-label-weight);
        line-height: var(--_type-label-line);
        margin-block-end: var(--_space-field-gap);
    }

    .control-frame {
        box-sizing: border-box;
        display: flex;
        align-items: center;
        gap: var(--_space-inline-sm);
        inline-size: 100%;
        min-inline-size: 0;
        min-block-size: var(--_target-size);
        padding-inline: max(var(--_space-inline-md), calc(var(--_target-size) * 0.375));
        border: 1px solid var(--_border-subtle);
        border-radius: var(--_radius-md);
        background: var(--_field-background);
        color: var(--_field-text);
        box-shadow: var(--_field-shadow);
        transition:
            border-color var(--_duration-fast) var(--_easing-standard),
            box-shadow var(--_duration-base) var(--_easing-standard);
    }

    .control-frame:hover {
        box-shadow: var(--_field-shadow-hover);
    }

    .control-frame:focus-within,
    .control-shell.open .control-frame {
        border-color: var(--_field-border-focus);
        box-shadow: var(--_field-shadow-focus);
    }

    :host([disabled]) .control-frame,
    :host(:disabled) .control-frame {
        ${disabledStyles}
    }

    :host(:is([disabled], :disabled)) :is(.input, .caret) {
        ${disabledContentStyles}
    }

    :host([invalid]) .control-frame {
        border-color: var(--_danger-border);
    }

    .input {
        flex: 1 1 auto;
        min-inline-size: 0;
        border: 0;
        background: transparent;
        color: inherit;
        font: inherit;
        font-size: var(--_control-body-size);
        line-height: 1;
        outline: none;
    }

    .input::placeholder {
        color: var(--_field-placeholder);
    }

    .caret {
        inline-size: 0.4375rem;
        block-size: 0.4375rem;
        flex: 0 0 auto;
        margin-inline-end: 2px;
        /* Physical edges: rotated, they draw a downward chevron, which must not mirror in right-to-left. */
        border-right: 1.5px solid currentColor;
        border-bottom: 1.5px solid currentColor;
        color: var(--_text-muted);
        transform: translateY(-1px) rotate(45deg);
        pointer-events: none;
    }

    /*
     * The panel is a manual popover, so it opens in the top layer, which an ancestor's
     * containment, transform or overflow does not reach (#712). The rules below replace the
     * popover's UA defaults (inset: 0, margin: auto).
     */
    .panel {
        box-sizing: border-box;
        position: fixed;
        inset: unset;
        margin: 0;
        z-index: var(--_layer-popover);
        inline-size: var(--_panel-inline-size, auto);
        max-inline-size: calc(100vw - 8px);
        max-block-size: min(18rem, 60vh);
        padding: var(--_space-inline-sm);
        /* The list floats on its surface and shadow. The edge is kept, clear, for forced colours. */
        border: thin solid transparent;
        border-radius: var(--_radius-lg);
        overflow: hidden;
        background: var(--_surface-floating);
        box-shadow: var(--_shadow-floating);
        color: inherit;
    }

    .panel[hidden] {
        display: none;
    }

    .listbox {
        /* The keys are in this list while it is open, so its active row draws its ring at >= 3:1. */
        --_option-active-ring: var(--_focus-ring);
        display: grid;
        gap: 2px;
        max-block-size: inherit;
        overflow: auto;
    }

    .empty {
        padding: var(--_space-inline-sm) var(--_space-inline-md);
        color: var(--_text-muted);
        font-size: var(--_control-caption-size);
        line-height: var(--_type-caption-line);
    }

    .supporting,
    .error {
        margin: 0;
        font-size: var(--_control-caption-size);
        line-height: var(--_type-caption-line);
    }

    .supporting {
        color: var(--_text-muted);
        margin-block-start: var(--_space-field-gap);
    }

    .error {
        color: var(--_danger-text);
        margin-block-start: var(--_space-field-gap);
    }

    .control-shell.open ~ .supporting,
    .control-shell.open ~ .error {
        visibility: hidden;
    }

    @media (forced-colors: active) {
        .control-frame {
            border-color: ButtonText;
        }

        .control-frame:focus-within,
        .control-shell.open .control-frame {
            outline: 2px solid Highlight;
            outline-offset: 1px;
        }

        :host([disabled]) .control-frame,
        :host(:disabled) .control-frame {
            border-color: GrayText;
        }
    }
`;

const template = html<VioletCombobox>`
    <div class="field" part="field">
        ${when(
          (x) => Boolean(x.label),
          html<VioletCombobox>`
                <div class="label" part="label" id="${(x) => x.labelId}">${(x) => x.label}</div>
            `,
        )}
        <div class="control-shell" part="control-shell">
            <div class="control-frame" part="control-frame" @click="${(x) => x.handleControlClick()}">
                <input
                    id="${(x) => x.inputId}"
                    class="input"
                    part="input"
                    type="text"
                    name="${(x) => x.name}"
                    placeholder="${(x) => x.placeholder}"
                    :value="${(x) => x.value}"
                    ?disabled="${(x) => x.effectiveDisabled}"
                    ?required="${(x) => x.required}"
                    role="combobox"
                    autocomplete="off"
                    aria-autocomplete="list"
                    aria-expanded="false"
                    aria-controls="${(x) => x.listboxId}"
                    aria-labelledby="${(x) => (x.label ? x.labelId : null)}"
                    aria-invalid="${(x) => (!x.effectiveDisabled && x.invalid ? "true" : "false")}"
                    @focus="${(x) => x.handleInputFocus()}"
                    @focusout="${(x, c) => x.handleFocusOut(c.event as FocusEvent)}"
                    @input="${(x, c) => x.handleInput(c.event)}"
                    @change="${(x, c) => x.handleCommit(c.event)}"
                    @keydown="${(x, c) => x.handleKeydown(c.event as KeyboardEvent)}"
                />
                <span class="caret" part="caret" aria-hidden="true"></span>
            </div>

            <div class="panel" part="panel" popover="manual" hidden>
                <div
                    id="${(x) => x.listboxId}"
                    class="listbox"
                    part="listbox"
                    role="listbox"
                    aria-label="${(x) => x.label || x.placeholder || "Options"}"
                >
                    <slot
                        @slotchange="${(x) => x.handleSlotChange()}"
                        @request-select="${(x, c) => x.handleRequestSelect(c.event as CustomEvent<{ value?: string }>)}"
                    ></slot>
                </div>
                ${when(
                  (x) => x.visibleOptions.length === 0,
                  html<VioletCombobox>`
                        <div class="empty" part="empty-state">No matching options</div>
                    `,
                )}
            </div>
        </div>

        ${when(
          (x) => Boolean(x.supportingText) && !x.displayErrorText,
          html<VioletCombobox>`
                <p class="supporting" part="supporting-text" id="${(x) => x.supportingId}">${(x) => x.supportingText}</p>
            `,
        )}
        ${when(
          (x) => Boolean(x.displayErrorText),
          html<VioletCombobox>`
                <p class="error" part="error-message" id="${(x) => x.errorId}" role="alert">${(x) => x.displayErrorText}</p>
            `,
        )}
    </div>
`;

/**
 * Violet reusable combobox primitive.
 *
 * @summary Editable field that filters a popup list of options as the user types; the form receives the chosen option's value.
 * @slot - The options: violet-option and violet-option-group elements.
 * @fires input - Emitted when a person types or chooses. Detail: `{ value }`, the text, when a keystroke keeps the choice; `{ value, selectedOptionValue }` when the choice changes, with `label` when an option is chosen. `selectedValue` is a deprecated copy.
 * @fires change - Emitted with `input` when the choice changes, with the same detail, and when typed text is committed, with `{ value }`; a commit that changes nothing emits nothing. `selectedValue` is a deprecated copy of `selectedOptionValue`.
 * @fires open-change - Emitted when the popup list opens or closes. Detail: `{ open }`, with a person's `reason`: `"trigger"`, `"input"`, `"keyboard"`, `"selection"` or `"light-dismiss"`. A script's change has none.
 * @csspart field - Field wrapper.
 * @csspart label - Label text element.
 * @csspart control-shell - Wrapper around the input frame and the popup panel.
 * @csspart control-frame - Framed wrapper around the input and the caret.
 * @csspart input - Native text input.
 * @csspart caret - Decorative open indicator.
 * @csspart panel - Popup panel.
 * @csspart listbox - The popup list that holds the slotted options.
 * @csspart empty-state - Shown when no option matches the text.
 * @csspart supporting-text - Supporting text element.
 * @csspart error-message - Error text element.
 */
export class VioletCombobox extends FASTElement {
  public static readonly formAssociated = true;

  readonly #internals: ElementInternals;
  #defaultValue?: string;
  #defaultSelectedOptionValue: string | null;
  #defaultExplicitEmpty = false;
  #selectedOption: VioletOption | null = null;
  #committedValue: string | null = null;
  #activeOption: VioletOption | null = null;
  #pendingInitialEmptyValue = false;
  // Markup can still resolve a late option. Restored text never implies a choice.
  #pendingSource: "markup" | "restore" | null = null;
  #syncingActive = false;
  #syncingSelection = false;
  /** The text and choice the last `change` carried, so a commit that changes neither is quiet. */
  #lastCommitted = "";
  /** A native `change` that focus leaving fired with the list open, left for `focusout` to settle. */
  #commitOnFocusOut = false;
  /** The input has focus, from its `focus` to its `focusout`, so its losing focus can be seen. */
  #inputFocused = false;
  #cause: string | undefined = undefined;

  readonly #handleViewportChange = () => {
    if (this.open) {
      this.#positionPanel();
    }
  };

  readonly #handleDocumentPointerDown = (event: PointerEvent) => {
    if (!this.open) {
      return;
    }

    if (event.composedPath().includes(this)) {
      return;
    }

    this.#dismiss("light-dismiss");
  };

  // The slot's slotchange misses options nested in groups and edits to an
  // option's label or value, so watch the light DOM for both (#1377).
  // The host's own attributes are left to their change callbacks.
  readonly #optionsObserver = new MutationObserver((records) => {
    if (records.some((record) => record.target !== this)) {
      this.handleSlotChange();
    }
  });

  readonly #describedBy = new HostDescribedByController(
    this,
    () => this.#input,
    () => resolveShadowCaptions(this.shadowRoot, this.describedBy),
  );

  @observable
  declare public open: boolean;

  @observable
  declare public validationMessageText: string;

  @observable
  declare public activeValue: string;

  @observable
  declare public selectedOptionValue: string;

  declare public label: string;
  declare public placeholder: string;
  declare public supportingText: string;
  declare public errorText: string;
  declare public value: string;
  declare public name: string;
  declare public required: boolean;
  declare public disabled: boolean;

  /**
   * True while an ancestor `<fieldset disabled>` disables the control.
   */
  declare public fieldsetDisabled: boolean;

  /**
   * Author `disabled` or fieldset-disabled.
   */
  declare public readonly effectiveDisabled: boolean;
  declare public invalid: boolean;
  declare public openOnFocus: boolean;

  public readonly inputId: string;
  public readonly labelId: string;
  public readonly listboxId: string;
  public readonly supportingId: string;
  public readonly errorId: string;

  public constructor() {
    super();
    this.#internals = this.attachInternals();
    this.#defaultSelectedOptionValue = null;
    this.open = false;
    this.validationMessageText = "";
    this.label = "";
    this.placeholder = "";
    this.supportingText = "";
    this.errorText = "";
    this.value = "";
    this.activeValue = "";
    this.selectedOptionValue = "";
    this.name = "";
    this.required = false;
    this.disabled = false;
    this.invalid = false;
    this.openOnFocus = false;

    violetComboboxCount += 1;
    this.inputId = `violet-combobox-input-${violetComboboxCount}`;
    this.labelId = `violet-combobox-label-${violetComboboxCount}`;
    this.listboxId = `violet-combobox-listbox-${violetComboboxCount}`;
    this.supportingId = `violet-combobox-supporting-${violetComboboxCount}`;
    this.errorId = `violet-combobox-error-${violetComboboxCount}`;
  }

  public connectedCallback(): void {
    super.connectedCallback();
    this.ownerDocument.addEventListener("pointerdown", this.#handleDocumentPointerDown, true);
    window.addEventListener("resize", this.#handleViewportChange);
    window.addEventListener("scroll", this.#handleViewportChange, true);
    this.#optionsObserver.observe(this, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["value", "label", "disabled"],
    });
    if (this.#defaultValue === undefined) {
      this.#defaultExplicitEmpty = this.getAttribute("value") === "";
      this.#pendingInitialEmptyValue = this.#defaultExplicitEmpty;
    }
    this.#syncOptions(this.#defaultValue === undefined || this.#pendingSource === "markup");
    if (this.#defaultValue === undefined) {
      this.#defaultValue = this.getAttribute("value") ?? this.value;
      this.#defaultSelectedOptionValue = this.#selectedOption?.value ?? null;
      if (!this.#selectedOption && this.hasAttribute("value")) {
        this.#pendingSource = "markup";
      }
    }
    this.#lastCommitted = this.#committedKey();
    this.#syncFormState();
    this.#applyOpenState(false);
    this.#describedBy.connect();
  }

  public disconnectedCallback(): void {
    this.#optionsObserver.disconnect();
    this.#describedBy.disconnect();
    this.ownerDocument.removeEventListener("pointerdown", this.#handleDocumentPointerDown, true);
    window.removeEventListener("resize", this.#handleViewportChange);
    window.removeEventListener("scroll", this.#handleViewportChange, true);
    // Firefox and WebKit fire no focusout for a focused element that is removed.
    this.#inputFocused = false;
    this.#commitOnFocusOut = false;
    this.#cause = undefined;
    super.disconnectedCallback();
  }

  public get options(): VioletOption[] {
    return getOwnedOptions(this);
  }

  public get form(): HTMLFormElement | null {
    return this.#internals.form;
  }

  public get validity(): ValidityState {
    return this.#internals.validity;
  }

  public get validationMessage(): string {
    return this.#internals.validationMessage;
  }

  public get willValidate(): boolean {
    return this.#internals.willValidate;
  }

  public checkValidity(): boolean {
    return this.#internals.checkValidity();
  }

  public reportValidity(): boolean {
    return this.#internals.reportValidity();
  }

  public get visibleOptions(): VioletOption[] {
    Observable.track(this, "visibleOptions");
    const query = normalizeMatchText(this.value.trim());
    if (!query) {
      return this.options;
    }

    return this.options.filter((option) => normalizeMatchText(option.labelText).includes(query));
  }

  public get activeOptionId(): string {
    return this.#activeOption && this.visibleOptions.includes(this.#activeOption)
      ? this.#activeOption.optionId
      : "";
  }

  public get describedBy(): string {
    if (this.displayErrorText) {
      return this.errorId;
    }
    return this.supportingText ? this.supportingId : "";
  }

  public get displayErrorText(): string {
    Observable.track(this, "displayErrorText");
    const missing = this.required && this.#selectedOption === null && !this.value.trim();
    return resolveFieldErrorText({
      invalid: this.invalid,
      disabled: this.effectiveDisabled,
      errorText: this.errorText,
      fallbackValidationMessage: missing ? "Please choose an option." : "",
    });
  }

  public formStateRestoreCallback(state: File | string | FormData | null): void {
    if (state instanceof FormData) {
      const text = state.get("text");
      const choice = state.get("choice");
      if (typeof text !== "string" || (choice !== null && typeof choice !== "string")) {
        return;
      }
      this.#pendingInitialEmptyValue = false;
      this.#setSelectedOption(null);
      this.value = text;
      this.#committedValue = choice;
      this.#pendingSource = "restore";
      this.#syncOptions(false);
      this.#lastCommitted = this.#committedKey();
    } else if (typeof state === "string") {
      // Older states contain only the submitted string. Keep their option lookup.
      this.#setSelectedOption(null);
      this.options.forEach((option) => {
        option.selected = false;
      });
      this.#pendingInitialEmptyValue = state === "";
      this.value = state;
      this.handleSlotChange();
      this.#lastCommitted = this.#committedKey();
    }
  }

  public formResetCallback(): void {
    this.#setSelectedOption(null);
    this.#applyActiveOption(null);
    this.open = false;
    this.options.forEach((option) => {
      option.selected = false;
    });
    if (this.#defaultSelectedOptionValue !== null) {
      const option = getSelectedOption(this.options, this.#defaultSelectedOptionValue);
      this.#pendingInitialEmptyValue = option === null && this.#defaultSelectedOptionValue === "";
      if (option) {
        this.#setSelectedOption(option);
        this.value = option.labelText;
      } else {
        this.value = this.#defaultValue ?? "";
      }
    } else if (this.#defaultExplicitEmpty) {
      this.#pendingInitialEmptyValue = true;
      this.value = "";
    } else {
      this.#pendingInitialEmptyValue = false;
      // An explicit value attribute can supply a default to an initially blank field.
      this.value = this.#defaultValue || (this.getAttribute("value") ?? "");
    }
    this.handleSlotChange();
    this.#lastCommitted = this.#committedKey();
  }

  public handleSlotChange(): void {
    this.#syncOptions(this.#pendingSource !== "restore");
  }

  // Only initialization and option changes infer a choice from the displayed text.
  #syncOptions(inferChoice: boolean): void {
    const options = this.options;
    // While the panel is open with no active selection, the user is filtering; do not
    // auto-select a newly arrived option or overwrite their filter query.
    const filteringOpen =
      this.open && this.#selectedOption === null && this.#committedValue === null;
    const currentSelected =
      this.#selectedOption &&
      options.includes(this.#selectedOption) &&
      !isOptionDisabled(this.#selectedOption) &&
      (this.#selectedOption.value === this.#committedValue ||
        !this.#selectedOption.hasAttribute("value"))
        ? this.#selectedOption
        : null;
    let selected: VioletOption | null = currentSelected;
    const hadSelection = currentSelected !== null || this.#committedValue !== null;

    if (!selected && this.#committedValue !== null && !filteringOpen) {
      selected = getSelectedOption(options, this.#committedValue);
    }

    if (inferChoice && !selected && !filteringOpen) {
      const lookupValue =
        this.value !== "" ? this.value : this.#pendingInitialEmptyValue ? "" : null;
      selected = getSelectedOption(options, lookupValue);
      if (!selected && normalizeMatchText(this.value) !== "") {
        selected =
          options.find(
            (option) =>
              !isOptionDisabled(option) &&
              normalizeMatchText(option.labelText ?? option.textContent ?? "") ===
                normalizeMatchText(this.value),
          ) ?? null;
      }
    }

    if (selected) {
      this.#pendingInitialEmptyValue = false;
      const restoring = this.#pendingSource === "restore";
      const newChoice = this.#selectedOption !== selected && !restoring;
      this.#setSelectedOption(selected);
      if (restoring && this.value !== selected.labelText) {
        // The first slotchange can follow restoration of a separately edited label.
        this.#pendingSource = "restore";
      }

      if (
        (inferChoice || newChoice) &&
        (!this.open ||
          hadSelection ||
          !this.value ||
          this.value === selected.value ||
          normalizeMatchText(this.value) === normalizeMatchText(selected.labelText))
      ) {
        this.value = selected.labelText;
      }
      // Options arriving late resolve a script's choice: that is the committed state, not news.
      if (!this.open) {
        this.#lastCommitted = this.#committedKey();
      }
    } else if (
      this.#selectedOption !== null ||
      (this.#pendingSource !== "restore" &&
        (this.#committedValue !== null || (!this.open && !this.value)))
    ) {
      const before = this.#committedKey();
      this.#setSelectedOption(null);
      // Options dropping the choice is not a person's edit; a person's uncommitted text stays
      // theirs to commit, so the last commit moves only with what this change itself altered.
      if (!this.open && this.#committedKey() !== before) {
        this.#lastCommitted = this.#committedKey();
      }
    }

    const visible = this.visibleOptions;
    const nextActive = resolveActiveOption(
      visible,
      this.#activeOption,
      this.activeValue,
      visible[0] ?? null,
    );
    if (nextActive === this.#activeOption) {
      this.#syncVisibleState();
    } else {
      this.#applyActiveOption(nextActive);
    }

    this.#syncFormState();
    Observable.notify(this, "visibleOptions");
  }

  public handleInputFocus(): void {
    this.#inputFocused = true;
    this.#commitOnFocusOut = false;
    if (!this.effectiveDisabled && this.openOnFocus) {
      this.#show("trigger");
    }
  }

  public handleControlClick(): boolean {
    if (!this.effectiveDisabled) {
      this.#input?.focus();
      this.#show("trigger");
    }
    return true;
  }

  public handleFocusOut(event: FocusEvent): boolean {
    const next = event.relatedTarget as Node | null;
    const commit = this.#commitOnFocusOut;
    this.#commitOnFocusOut = false;
    this.#inputFocused = false;
    const dismissed =
      this.open && next && !this.contains(next) && !this.shadowRoot?.contains(next)
        ? this.#dismiss("light-dismiss")
        : false;
    // A close that puts the text back announces it; one that leaves the text as it was leaves
    // the person's edit for this commit.
    if (commit && !dismissed) {
      this.#commitText();
    }
    return true;
  }

  public handleInput(event: Event): void {
    // The native `input` is composed and would reach the host as a second event; this element emits its own.
    event.stopPropagation();
    const control = event.currentTarget as HTMLInputElement | null;
    this.#pendingInitialEmptyValue = false;
    this.value = control?.value ?? "";
    if (!this.open) {
      this.#cause = "input";
      this.open = true;
      this.#cause = undefined;
    }

    const chosenBefore = this.selectedOptionValue;
    const selectedLabel = this.#selectedOption?.labelText ?? "";
    if (
      !this.#selectedOption ||
      normalizeMatchText(selectedLabel) !== normalizeMatchText(this.value)
    ) {
      this.#setSelectedOption(null);
    }

    this.#applyActiveOption(this.visibleOptions[0] ?? null);
    this.#syncFormState();
    if (this.selectedOptionValue !== chosenBefore) {
      // The keystroke that leaves no option chosen announces the choice with the text.
      const detail = this.#detail();
      this.$emit("input", detail);
      this.#announceCommit("change", detail);
      return;
    }
    // Any other keystroke changes only the text, so its `input` names only `value`.
    this.$emit("input", { value: this.value });
  }

  public handleCommit(event: Event): void {
    const control = event.currentTarget as HTMLInputElement | null;
    this.value = control?.value ?? "";
    this.#syncFormState();
    // Focus leaving fires the native `change` before `focusout`. With the list open, focus moving
    // out of the combobox closes it and puts its text back, so `focusout` settles the commit:
    // committing here first would announce text about to be discarded (#4576).
    // `:focus` also needs the window to have system focus, so ask the shadow root instead.
    if (this.open && this.#inputFocused && control && this.shadowRoot?.activeElement !== control) {
      this.#commitOnFocusOut = true;
      return;
    }
    this.#commitText();
  }

  /**
   * Commits the typed text since the last `change`; a choice is announced as it is made, so the
   * commit names only `value`, and a commit that changes nothing is quiet.
   */
  #commitText(): void {
    if (this.#committedKey() !== this.#lastCommitted) {
      this.#announceCommit("change", { value: this.value });
    }
  }

  public handleKeydown(event: KeyboardEvent): boolean {
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        if (event.altKey) {
          this.#show("trigger");
        } else {
          this.#show("trigger");
          this.#moveActive(1);
        }
        return false;
      case "ArrowUp":
        event.preventDefault();
        if (event.altKey) {
          if (this.open) {
            this.#dismiss("keyboard");
          }
        } else {
          this.#show("trigger");
          this.#moveActive(-1);
        }
        return false;
      case "Enter":
        if (
          this.open &&
          this.#activeOption &&
          this.visibleOptions.includes(this.#activeOption) &&
          !isOptionDisabled(this.#activeOption)
        ) {
          event.preventDefault();
          this.#selectOption(this.#activeOption);
          return false;
        }
        break;
      case "Tab":
        // Focus is leaving: close without blocking the native focus move.
        if (this.open) {
          this.#dismiss("keyboard");
        }
        break;
      case "Escape":
        if (this.open) {
          event.preventDefault();
          this.#dismiss("keyboard");
          return false;
        }
        break;
    }

    // Unhandled keys (typing, Tab, ...) must keep their native default action.
    return true;
  }

  /**
   * Takes a slotted option's `request-select` at the slot and stops it there, so the option's
   * own event never leaves the list; returns `true` so the template keeps its default.
   */
  public handleRequestSelect(event: CustomEvent<{ value?: string }>): true {
    event.stopPropagation();
    const origin = findOriginatingOption(event, this.options);
    if (origin) {
      this.#selectOption(origin);
      return true;
    }
    const nextValue = event.detail?.value ?? "";
    this.selectValue(nextValue);
    return true;
  }

  public valueChanged(): void {
    if (this.#pendingSource === "restore" && this.#selectedOption === null) {
      this.#committedValue = null;
    }
    this.#pendingSource = null;
    if (this.value !== "") {
      this.#pendingInitialEmptyValue = false;
    }
    if (this.$fastController.isConnected) {
      const visible = this.visibleOptions;
      if (this.#activeOption && !visible.includes(this.#activeOption)) {
        this.#applyActiveOption(visible[0] ?? null);
      } else {
        this.#syncVisibleState();
      }
      this.#syncFormState();
    }
    Observable.notify(this, "visibleOptions");
  }

  public activeValueChanged(): void {
    if (this.#syncingActive || !this.$fastController.isConnected) {
      return;
    }
    this.#activeOption =
      this.visibleOptions.find(
        (option) => option.value === this.activeValue && !isOptionDisabled(option),
      ) ?? null;
    this.#syncVisibleState();
  }

  public selectedOptionValueChanged(): void {
    if (this.#syncingSelection) {
      return;
    }
    this.#pendingSource = null;
    this.#committedValue = this.selectedOptionValue === "" ? null : this.selectedOptionValue;
    if (this.$fastController.isConnected) {
      this.#selectedOption =
        this.#committedValue === null
          ? null
          : getSelectedOption(this.options, this.#committedValue);
      // A script's choice shows its option's text, and clearing it clears the text; a value
      // no option has yet keeps the text until the options arrive (handleSlotChange).
      if (this.#selectedOption || this.#committedValue === null) {
        this.value = this.#selectedOption?.labelText ?? "";
      }
      this.#lastCommitted = this.#committedKey();
      this.#syncVisibleState();
      this.#syncFormState();
    }
  }

  public requiredChanged(): void {
    this.#syncFormState();
  }

  public disabledChanged(): void {
    this.#syncFormState();
  }

  public invalidChanged(): void {
    this.#syncFormState();
  }

  public errorTextChanged(): void {
    this.#syncFormState();
  }

  public supportingTextChanged(): void {
    this.#describedBy.schedule();
  }

  public openChanged(): void {
    this.#applyOpenState(true);
  }

  #applyOpenState(changed: boolean): void {
    if (!this.$fastController.isConnected) {
      return;
    }

    const shell = this.#controlShell;
    const panel = this.#panel;
    const input = this.#input;

    shell?.classList.toggle("open", this.open);
    panel?.toggleAttribute("hidden", !this.open);
    if (panel?.isConnected && panel.matches(":popover-open") !== this.open) {
      this.open ? panel.showPopover() : panel.hidePopover();
    }
    // Placed as it opens, so nothing reads or paints it at the top layer's origin first.
    if (this.open) {
      this.#positionPanel();
    }
    input?.setAttribute("aria-expanded", String(this.open));

    if (this.open) {
      requestAnimationFrame(() => {
        if (this.open) {
          this.#positionPanel();
        }
      });
    }

    if (changed) {
      const reason = this.#cause;
      this.#cause = undefined;
      this.$emit("open-change", reason ? { open: this.open, reason } : { open: this.open });
    }
  }

  public show(): void {
    this.#show();
  }

  public hide(commitSelection: boolean): void {
    this.#hide(commitSelection);
  }

  #show(reason?: string): void {
    if (this.effectiveDisabled) {
      return;
    }

    const wasOpen = this.open;
    if (!wasOpen) {
      this.#cause = reason;
      this.open = true;
      this.#cause = undefined;
    }
    const visible = this.visibleOptions;
    // Keep the keyboard-driven active option when the panel is already open (repeated ArrowUp/Down).
    const activeStillVisible = this.#activeOption !== null && visible.includes(this.#activeOption);
    if (!wasOpen || !activeStillVisible) {
      const selectedVisible =
        this.#selectedOption !== null && visible.includes(this.#selectedOption)
          ? this.#selectedOption
          : null;
      this.#applyActiveOption(selectedVisible ?? visible[0] ?? null);
    } else {
      this.#syncVisibleState();
    }
  }

  #hide(commitSelection: boolean, reason?: string): void {
    if (this.open) {
      this.#cause = reason;
      this.open = false;
      this.#cause = undefined;
    }

    if (commitSelection) {
      this.value = this.#selectedOption?.labelText ?? "";
      // The binding updates the input on the next frame; write it now, so the native `change`
      // that focus leaving fires commits this text, not the text it replaced.
      const input = this.#input;
      if (input && input.value !== this.value) {
        input.value = this.value;
      }
    }

    this.#syncVisibleState();
    this.#syncFormState();
    Observable.notify(this, "visibleOptions");
  }

  /**
   * A person's close: Escape, Tab, Alt+ArrowUp, focus leaving or a press outside. It puts back
   * the chosen option's label, or clears text no option matched, which is a person's edit of
   * `value`, so a text it changes is announced and committed.
   */
  #dismiss(reason: string): boolean {
    const before = this.value;
    this.#hide(true, reason);
    if (this.value === before) {
      return false;
    }
    this.$emit("input", { value: this.value });
    this.#announceCommit("change", { value: this.value });
    return true;
  }

  public selectValue(nextValue: string): void {
    const option =
      getEnabledOptions(this.options).find((candidate) => candidate.value === nextValue) ?? null;
    if (!option) {
      return;
    }

    this.#selectOption(option);
  }

  #selectOption(option: VioletOption): void {
    this.#pendingInitialEmptyValue = false;
    // Announced by what it changes: the choice, with the text, or only the text; choosing the
    // option already chosen, with its text shown, changes neither and announces nothing.
    const choiceChanged = this.selectedOptionValue !== option.value;
    const unchanged = !choiceChanged && this.value === option.labelText;
    this.#setSelectedOption(option);
    this.value = option.labelText;
    this.#applyActiveOption(option);
    this.#hide(false, "selection");
    this.#syncVisibleState();
    this.#syncFormState();
    if (unchanged) {
      return;
    }
    const detail = choiceChanged
      ? { ...this.#detail(), label: option.labelText }
      : { value: this.value };
    this.$emit("input", detail);
    this.#announceCommit("change", detail);
  }

  /**
   * The detail of `input` and `change` when the choice changes: the text, and the chosen option's
   * value. `selectedValue` is its deprecated name, kept for listeners written for
   * 0.2.0-preview.8; Violet 1.0 removes it (#5130).
   */
  #detail(): { value: string; selectedOptionValue: string; selectedValue: string } {
    const { value, selectedOptionValue } = this;
    return { value, selectedOptionValue, selectedValue: selectedOptionValue };
  }

  #committedKey(): string {
    return `${this.value}\u0000${this.selectedOptionValue}`;
  }

  #announceCommit(type: "change", detail: object): void {
    this.#lastCommitted = this.#committedKey();
    this.$emit(type, detail);
  }

  #setSelectedOption(option: VioletOption | null): void {
    this.#pendingSource = null;
    this.#selectedOption = option;
    this.#committedValue = option ? option.value : null;
    this.#syncingSelection = true;
    try {
      this.selectedOptionValue = option?.value ?? "";
    } finally {
      this.#syncingSelection = false;
    }
  }

  #applyActiveOption(option: VioletOption | null): void {
    this.#activeOption = option;
    this.#syncVisibleState();
    this.#syncingActive = true;
    try {
      this.activeValue = option?.value ?? "";
    } finally {
      this.#syncingActive = false;
    }
  }

  #moveActive(step: 1 | -1): void {
    const options = this.visibleOptions;
    const currentIndex = this.#activeOption ? options.indexOf(this.#activeOption) : -1;
    const nextIndex = getNextEnabledIndex(
      options,
      currentIndex < 0 ? (step === 1 ? -1 : 0) : currentIndex,
      step,
    );
    this.#applyActiveOption(nextIndex >= 0 ? (options[nextIndex] ?? null) : null);
    this.#scrollActiveIntoView();
  }

  #scrollActiveIntoView(): void {
    this.#activeOption?.shadowRoot
      ?.querySelector('[part="control"]')
      ?.scrollIntoView({ block: "nearest" });
  }

  #syncVisibleState(): void {
    const visible = new Set(this.visibleOptions);

    for (const option of this.options) {
      option.hidden = !visible.has(option);
    }

    const active =
      this.#activeOption && visible.has(this.#activeOption) ? this.#activeOption : null;
    syncOptionSelection(this.options, this.#selectedOption ? [this.#selectedOption] : [], active);
    this.#syncActiveDescendant();
  }

  #syncActiveDescendant(): void {
    const input = this.#input;
    if (!input) {
      return;
    }

    input.ariaActiveDescendantElement =
      this.open && this.#activeOption && this.visibleOptions.includes(this.#activeOption)
        ? this.#activeOption
        : null;
  }

  #positionPanel(): void {
    const panel = this.#panel;
    const frame = this.#controlFrame;
    if (!panel || !frame) {
      return;
    }

    const rect = frame.getBoundingClientRect();
    const viewportPadding = 4;
    const gap = -1;

    let left = rect.left;
    let top = rect.bottom + gap;
    const width = Math.min(rect.width, window.innerWidth - viewportPadding * 2);

    panel.style.width = `${width}px`;
    panel.style.left = `${Math.max(viewportPadding, left)}px`;
    panel.style.top = `${Math.max(viewportPadding, top)}px`;

    requestAnimationFrame(() => {
      const panelRect = panel.getBoundingClientRect();

      if (panelRect.right > window.innerWidth - viewportPadding) {
        left = Math.max(viewportPadding, window.innerWidth - panelRect.width - viewportPadding);
      }

      if (panelRect.bottom > window.innerHeight - viewportPadding) {
        top = Math.max(viewportPadding, rect.top - panelRect.height + 1);
      }

      panel.style.left = `${left}px`;
      panel.style.top = `${top}px`;
    });
  }

  get #controlShell(): HTMLElement | null {
    return this.shadowRoot?.querySelector(".control-shell") ?? null;
  }

  get #panel(): HTMLElement | null {
    return this.shadowRoot?.querySelector(".panel") ?? null;
  }

  get #controlFrame(): HTMLElement | null {
    return this.shadowRoot?.querySelector(".control-frame") ?? null;
  }

  get #input(): HTMLInputElement | null {
    return this.shadowRoot?.querySelector('input[role="combobox"]') ?? null;
  }

  get #submittedValue(): string | null {
    if (this.effectiveDisabled) {
      return null;
    }
    if (this.#selectedOption) {
      return this.#selectedOption.value;
    }
    if (this.#pendingSource === "restore" && this.#committedValue !== null) {
      return this.#committedValue;
    }
    return this.value || null;
  }

  #syncFormState(): void {
    if (!this.$fastController.isConnected) {
      return;
    }

    const control = this.shadowRoot?.querySelector(
      'input[role="combobox"]',
    ) as HTMLInputElement | null;
    const nextErrorText = this.displayErrorText;
    const message = nextErrorText || (this.errorText ?? "").trim() || "Please choose an option.";
    const submittedValue = this.#submittedValue;
    const invalid = !this.effectiveDisabled && this.invalid;

    if (this.validationMessageText !== nextErrorText) {
      this.validationMessageText = nextErrorText;
      Observable.notify(this, "displayErrorText");
      this.#describedBy.schedule();
    }
    this.#internals.ariaInvalid = invalid ? "true" : "false";
    // A missing choice means free text. An empty string is a real option value.
    const state = new FormData();
    state.set("text", this.value);
    if (this.#committedValue !== null) {
      state.set("choice", this.#committedValue);
    }
    this.#internals.setFormValue(submittedValue, state);

    if (this.effectiveDisabled) {
      this.#internals.setValidity({});
      return;
    }

    if (this.invalid) {
      this.#internals.setValidity({ customError: true }, message, control ?? undefined);
      return;
    }

    if (this.required && this.#selectedOption === null && !this.value.trim()) {
      this.#internals.setValidity({ valueMissing: true }, message, control ?? undefined);
      return;
    }

    this.#internals.setValidity({});
  }
}

attr(VioletCombobox.prototype, "label");
attr(VioletCombobox.prototype, "placeholder");
attr({ attribute: "supporting-text" })(VioletCombobox.prototype, "supportingText");
attr({ attribute: "error-text" })(VioletCombobox.prototype, "errorText");
// fromView: typed text must not be reflected back into the DOM `value` attribute.
attr({ mode: "fromView" })(VioletCombobox.prototype, "value");
attr(VioletCombobox.prototype, "name");
attr({ mode: "boolean" })(VioletCombobox.prototype, "required");
attr({ mode: "boolean" })(VioletCombobox.prototype, "disabled");
installFormDisabled(VioletCombobox.prototype);
attr({ mode: "boolean" })(VioletCombobox.prototype, "invalid");
attr({ mode: "boolean" })(VioletCombobox.prototype, "open");
attr({ attribute: "open-on-focus", mode: "boolean" })(VioletCombobox.prototype, "openOnFocus");

/** The FAST definition of `<violet-combobox>`; `defineVioletCombobox` in `./violet-combobox.define` registers it. */
export const violetComboboxDefinition = {
  name: "violet-combobox",
  template,
  styles,
  shadowOptions: {
    delegatesFocus: true,
  },
} satisfies PartialFASTElementDefinition;
