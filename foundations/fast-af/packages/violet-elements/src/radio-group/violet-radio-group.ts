import {
  attr,
  css,
  FASTElement,
  html,
  observable,
  type PartialFASTElementDefinition,
  Updates,
  when,
} from "@lushly-dev/fast-element";
import { logicalArrowKey } from "../foundations/violet-direction";
import { installFormDisabled } from "../foundations/violet-form-disabled";
import type { VioletRadio } from "../radio/violet-radio";
import { elementRegistry } from "../shared/element-registry";
import { resolveFieldErrorText } from "../shared/field-error";
import { violetFieldTokenDefaults } from "../theme/violet-token-defaults";

export type VioletRadioGroupOrientation = "horizontal" | "vertical";

const styles = css`
    ${violetFieldTokenDefaults}

    :host {
        display: grid;
    }

    .field {
        display: grid;
        gap: 0;
    }

    .label {
        color: var(--_text-secondary);
        font-size: var(--_control-label-size);
        font-weight: var(--_type-label-weight);
        line-height: var(--_type-label-line);
        margin-block-end: var(--_space-stack-2xs);
    }

    .group {
        display: flex;
        flex-wrap: wrap;
        gap: var(--_space-stack-sm) calc(var(--_space-inline-md) * 2);
        align-items: start;
        min-inline-size: 0;
    }

    :host([orientation="vertical"]) .group {
        flex-direction: column;
        align-items: stretch;
        /* Each row carries its own inset, so rows stack without a gap. */
        gap: 0;
    }

    .supporting {
        margin: 0;
        color: var(--_text-muted);
        font-size: var(--_control-caption-size);
        line-height: var(--_type-caption-line);
        margin-block-start: var(--_space-stack-xs);
    }

    .error {
        margin: 0;
        color: var(--_danger-text);
        font-size: var(--_control-caption-size);
        line-height: var(--_type-caption-line);
        margin-block-start: var(--_space-stack-xs);
    }
`;

const template = html<VioletRadioGroup>`
    <div class="field" part="field">
        ${when(
          (x) => Boolean(x.label),
          html<VioletRadioGroup>`
                <div class="label" part="label">${(x) => x.label}</div>
            `,
        )}
        <div class="group" part="group">
            <slot
                @slotchange="${(x) => x.handleSlotChange()}"
                @change="${(x, c) => x.handleRadioChange(c.event)}"
            ></slot>
        </div>
        ${when(
          (x) => Boolean(x.supportingText) && !x.displayErrorText,
          html<VioletRadioGroup>`
                <p class="supporting" part="supporting-text">${(x) => x.supportingText}</p>
            `,
        )}
        ${when(
          (x) => Boolean(x.displayErrorText),
          html<VioletRadioGroup>`
                <p class="error" part="error-message" role="alert">${(x) => x.displayErrorText}</p>
            `,
        )}
    </div>
`;

/**
 * Violet reusable radio group primitive.
 *
 * @summary Token-driven form-associated radio group with roving focus and optional label/supporting text.
 * @fires change - Emitted when a person selects a different radio. Detail: { value }.
 * @slot - Radio options rendered inside the group.
 * @csspart field - Field wrapper.
 * @csspart label - Group label text element.
 * @csspart group - Layout wrapper for slotted radios.
 * @csspart supporting-text - Supporting text element.
 * @csspart error-message - Error message element shown while invalid.
 */
export class VioletRadioGroup extends FASTElement {
  public static readonly formAssociated = true;

  readonly #internals: ElementInternals;
  #defaultValue?: string;
  #pendingDefaultValue?: string;
  #synchronizing: boolean;
  #awaitingRadioDefinition: boolean;

  @observable
  declare public radios: VioletRadio[];

  @observable
  declare public validationMessageText: string;

  /**
   * Optional field label.
   */
  declare public label: string;

  /**
   * Optional supporting text shown below the group.
   */
  declare public supportingText: string;

  /**
   * Optional visible error copy used when the group is invalid.
   */
  declare public errorText: string;

  /**
   * Selected radio value.
   */
  declare public value: string;

  /**
   * Native group name forwarded to child radios and form submission.
   */
  declare public name: string;

  /**
   * Disables the radio group and child radios.
   */
  declare public disabled: boolean;

  /**
   * True while an ancestor `<fieldset disabled>` disables the control.
   */
  declare public fieldsetDisabled: boolean;

  /**
   * Author `disabled` or fieldset-disabled.
   */
  declare public readonly effectiveDisabled: boolean;

  /**
   * Marks the group invalid.
   */
  declare public invalid: boolean;

  /**
   * Marks the group required.
   */
  declare public required: boolean;

  /**
   * Layout orientation for the group.
   */
  declare public orientation: VioletRadioGroupOrientation;

  public constructor() {
    super();
    this.#internals = this.attachInternals();
    this.#internals.role = "radiogroup";
    this.#synchronizing = false;
    this.#awaitingRadioDefinition = false;
    this.radios = [];
    this.validationMessageText = "";
    this.label = "";
    this.supportingText = "";
    this.errorText = "";
    this.value = "";
    this.name = "";
    this.disabled = false;
    this.invalid = false;
    this.required = false;
    this.orientation = "vertical";
  }

  public connectedCallback(): void {
    super.connectedCallback();
    this.addEventListener("keydown", this.handleKeydown as EventListener);
    this.#pendingDefaultValue ??= this.value;
    this.handleSlotChange();
    this.#syncAccessibilityState();
    this.#syncFormState();
  }

  public disconnectedCallback(): void {
    this.removeEventListener("keydown", this.handleKeydown as EventListener);
    super.disconnectedCallback();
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

  public formStateRestoreCallback(state: File | string | FormData | null): void {
    if (typeof state === "string") {
      this.value = state;
    }
  }

  public formResetCallback(): void {
    this.value = this.#defaultValue ?? this.#pendingDefaultValue ?? "";
    this.#synchronizeRadios();
  }

  public handleSlotChange(): void {
    this.radios = this.#ownedRadios();
    this.#synchronizeRadios({ adoptChecked: true });
  }

  public radiosChanged(): void {
    this.#synchronizeRadios({ adoptChecked: true });
  }

  public labelChanged(): void {
    this.#scheduleAccessibilitySync();
  }

  public supportingTextChanged(): void {
    this.#scheduleAccessibilitySync();
  }

  public errorTextChanged(): void {
    this.#syncFormState();
  }

  public valueChanged(): void {
    if (this.#synchronizing) {
      return;
    }

    this.#synchronizeRadios();
  }

  public nameChanged(): void {
    this.#synchronizeRadios();
  }

  public disabledChanged(): void {
    this.#synchronizeRadios();
  }

  public invalidChanged(): void {
    this.#syncAccessibilityState();
    this.#syncFormState();
  }

  public requiredChanged(): void {
    this.#syncAccessibilityState();
    this.#syncFormState();
  }

  public orientationChanged(): void {
    this.#syncAccessibilityState();
  }

  #ownedRadios(): VioletRadio[] {
    return Array.from(this.querySelectorAll("violet-radio")).filter(
      (radio): radio is VioletRadio => radio.closest("violet-radio-group") === this,
    );
  }

  /**
   * The radio the value names. Only when the radios change does a radio already checked, as in
   * markup, give the value; a value a script writes, `""` included, is taken as written.
   */
  #selectedRadio(adoptChecked: boolean, radios: VioletRadio[]): VioletRadio | null {
    if (this.value) {
      const matchingValue = radios.find((radio) => radio.value === this.value);
      if (matchingValue) {
        return matchingValue;
      }
    }

    return adoptChecked ? (radios.find((radio) => radio.checked) ?? null) : null;
  }

  #enabledRadios(radios: VioletRadio[] = this.radios): VioletRadio[] {
    return radios.filter(
      (radio) => typeof radio.setGroupDisabled === "function" && !radio.effectiveDisabled,
    );
  }

  #synchronizeRadios(
    options: { focusTarget?: VioletRadio | null; adoptChecked?: boolean } = {},
  ): void {
    if (!this.$fastController.isConnected) {
      return;
    }

    this.#synchronizing = true;
    try {
      const registry = elementRegistry(this);
      const readyRadios: VioletRadio[] = [];
      let hasPendingRadios = false;

      for (const radio of this.radios) {
        // Radios may not be upgraded yet when the group connects; upgrade them now, and skip any
        // that still lack the API (a later slotchange or definition re-synchronizes once ready).
        // The group's own registry upgrades them, so a scoped group gets its scoped radios (#4280).
        registry.upgrade(radio);
        if (typeof radio.setGroupDisabled !== "function") {
          hasPendingRadios = true;
          continue;
        }
        radio.setGroupDisabled(this.effectiveDisabled);
        if (this.name) {
          radio.name = this.name;
        }
        readyRadios.push(radio);
      }

      if (
        hasPendingRadios &&
        !this.#awaitingRadioDefinition &&
        typeof registry.whenDefined === "function" &&
        !registry.get("violet-radio")
      ) {
        this.#awaitingRadioDefinition = true;
        const groupRef = new WeakRef(this);
        void registry.whenDefined("violet-radio").then(() => {
          const group = groupRef.deref();
          if (!group) {
            return;
          }
          group.#awaitingRadioDefinition = false;
          if (group.$fastController.isConnected) {
            group.handleSlotChange();
          }
        });
      }

      const radiosReady = readyRadios.length > 0 && !hasPendingRadios;
      const selectedRadio = this.#selectedRadio(options.adoptChecked === true, readyRadios);
      const enabledRadios = this.#enabledRadios(readyRadios);
      const focusTarget =
        (!options.focusTarget ||
        !readyRadios.includes(options.focusTarget) ||
        options.focusTarget.effectiveDisabled
          ? null
          : options.focusTarget) ??
        (selectedRadio && !selectedRadio.effectiveDisabled ? selectedRadio : null) ??
        enabledRadios[0] ??
        null;

      for (const radio of readyRadios) {
        radio.setCheckedFromGroup(Boolean(selectedRadio) && radio === selectedRadio);
        radio.setManagedTabIndex(focusTarget && radio === focusTarget ? 0 : -1);
      }

      if (selectedRadio) {
        this.value = selectedRadio.value;
      } else if (radiosReady || (!hasPendingRadios && this.#defaultValue !== undefined)) {
        this.value = "";
      }

      if (radiosReady) {
        this.#defaultValue ??= this.value;
      }
    } finally {
      this.#synchronizing = false;
    }

    this.#syncAccessibilityState();
    this.#syncFormState();
  }

  #selectRadio(radio: VioletRadio, options: { emitChange?: boolean; focus?: boolean } = {}): void {
    if (!this.radios.includes(radio) || radio.effectiveDisabled) {
      return;
    }

    const previousValue = this.value;
    this.value = radio.value;
    this.#synchronizeRadios({ focusTarget: radio });

    if (options.focus) {
      radio.focus();
    }

    if (options.emitChange && this.value !== previousValue) {
      this.$emit("change", { value: this.value });
    }
  }

  #radioFromEvent(event: Event): VioletRadio | null {
    const composedPath = event.composedPath();
    for (const item of composedPath) {
      if (item instanceof HTMLElement && item.tagName.toLowerCase() === "violet-radio") {
        return item as VioletRadio;
      }
    }

    return null;
  }

  public get displayErrorText(): string {
    return resolveFieldErrorText({
      invalid: this.invalid,
      disabled: this.effectiveDisabled,
      errorText: this.errorText,
      fallbackValidationMessage: this.required && !this.value ? "Please select an option." : "",
    });
  }

  #syncAccessibilityState(): void {
    this.#internals.ariaDisabled = this.effectiveDisabled ? "true" : "false";
    this.#internals.ariaOrientation = this.orientation;
    this.#internals.ariaRequired = this.required ? "true" : "false";

    const labelElement = this.shadowRoot?.querySelector(".label");
    const supportingElement = this.shadowRoot?.querySelector(".supporting");
    const errorElement = this.shadowRoot?.querySelector(".error");

    if (labelElement instanceof Element && !this.getAttribute("aria-label")) {
      this.#internals.ariaLabelledByElements = [labelElement];
      this.#internals.ariaLabel = null;
    } else {
      this.#internals.ariaLabelledByElements = null;
      this.#internals.ariaLabel = this.getAttribute("aria-label") || this.label || null;
    }

    const captionElement =
      errorElement instanceof Element
        ? errorElement
        : supportingElement instanceof Element
          ? supportingElement
          : null;
    this.#internals.ariaDescribedByElements = captionElement ? [captionElement] : null;
    this.#internals.ariaErrorMessageElements =
      errorElement instanceof Element ? [errorElement] : null;
  }

  #scheduleAccessibilitySync(): void {
    // Attribute change callbacks run before FAST queues template binding updates, so a
    // nested enqueue guarantees the caption swap has patched the shadow DOM first.
    Updates.enqueue(() => Updates.enqueue(() => this.#syncAccessibilityState()));
  }

  #syncFormState(): void {
    this.#internals.setFormValue(this.effectiveDisabled || !this.value ? null : this.value);

    if (this.effectiveDisabled) {
      this.validationMessageText = "";
      this.#internals.setValidity({});
      this.#internals.ariaInvalid = "false";
      this.#scheduleAccessibilitySync();
      return;
    }

    if (this.invalid) {
      this.validationMessageText = this.displayErrorText;
      this.#internals.setValidity(
        { customError: true },
        this.displayErrorText || "Please select a valid option.",
      );
      this.#internals.ariaInvalid = "true";
      this.#scheduleAccessibilitySync();
      return;
    }

    this.validationMessageText = "";

    if (this.required && !this.value) {
      this.#internals.setValidity(
        { valueMissing: true },
        (this.errorText ?? "").trim() || "Please select an option.",
      );
      this.#internals.ariaInvalid = "false";
      this.#scheduleAccessibilitySync();
      return;
    }

    this.validationMessageText = "";
    this.#internals.setValidity({});
    this.#internals.ariaInvalid = "false";
    this.#scheduleAccessibilitySync();
  }

  /**
   * A radio's own `change` stops at the group's slot, so only the group's `change` leaves the
   * host. Stopped in a listener on the host, it would still reach the host's other listeners.
   */
  handleRadioChange = (event: Event): true => {
    if ((event.target as Element | null)?.localName === "violet-radio") {
      event.stopPropagation();
    }
    const radio = this.#radioFromEvent(event);
    if (!radio) {
      return true;
    }

    if (!this.#synchronizing) {
      this.#selectRadio(radio, { emitChange: true, focus: false });
    }
    return true;
  };

  handleKeydown = (event: KeyboardEvent): void => {
    const currentRadio = this.#radioFromEvent(event);
    if (!currentRadio || this.effectiveDisabled) {
      return;
    }

    const enabledRadios = this.#enabledRadios();
    if (!enabledRadios.length) {
      return;
    }

    const currentIndex = enabledRadios.indexOf(currentRadio);

    switch (logicalArrowKey(event.key, this)) {
      case "ArrowDown":
      case "ArrowRight": {
        event.preventDefault();
        const nextIndex = currentIndex >= 0 ? (currentIndex + 1) % enabledRadios.length : 0;
        this.#selectRadio(enabledRadios[nextIndex]!, { emitChange: true, focus: true });
        break;
      }
      case "ArrowUp":
      case "ArrowLeft": {
        event.preventDefault();
        const nextIndex =
          currentIndex >= 0
            ? (currentIndex - 1 + enabledRadios.length) % enabledRadios.length
            : enabledRadios.length - 1;
        this.#selectRadio(enabledRadios[nextIndex]!, { emitChange: true, focus: true });
        break;
      }
      case "Home": {
        event.preventDefault();
        this.#selectRadio(enabledRadios[0]!, { emitChange: true, focus: true });
        break;
      }
      case "End": {
        event.preventDefault();
        this.#selectRadio(enabledRadios[enabledRadios.length - 1]!, {
          emitChange: true,
          focus: true,
        });
        break;
      }
      case " ":
      case "Enter": {
        event.preventDefault();
        this.#selectRadio(currentRadio, { emitChange: true, focus: true });
        break;
      }
      default:
        break;
    }
  };
}

attr(VioletRadioGroup.prototype, "label");
attr({ attribute: "supporting-text" })(VioletRadioGroup.prototype, "supportingText");
attr({ attribute: "error-text" })(VioletRadioGroup.prototype, "errorText");
attr(VioletRadioGroup.prototype, "value");
attr(VioletRadioGroup.prototype, "name");
attr({ mode: "boolean" })(VioletRadioGroup.prototype, "disabled");
installFormDisabled(VioletRadioGroup.prototype);
attr({ mode: "boolean" })(VioletRadioGroup.prototype, "invalid");
attr({ mode: "boolean" })(VioletRadioGroup.prototype, "required");
attr(VioletRadioGroup.prototype, "orientation");

/** The FAST definition of `<violet-radio-group>`; `defineVioletRadioGroup` in `./violet-radio-group.define` registers it. */
export const violetRadioGroupDefinition = {
  name: "violet-radio-group",
  template,
  styles,
  shadowOptions: {
    delegatesFocus: true,
  },
} satisfies PartialFASTElementDefinition;
