import {
  attr,
  css,
  FASTElement,
  html,
  type PartialFASTElementDefinition,
  when,
} from "@lushly-dev/fast-element";
import { isRtl, stepRangeInputInVisualDirection } from "../foundations/violet-direction";
import { installFormDisabled } from "../foundations/violet-form-disabled";
import { HostDescribedByController, resolveShadowCaptions } from "../shared/described-by";
import { disabledStyles } from "../shared/disabled-styles";
import { resolveFieldErrorText } from "../shared/field-error";
import { violetFieldTokenDefaults } from "../theme/violet-token-defaults";

export type VioletRangeSliderOrientation = "horizontal" | "vertical";

let violetRangeSliderCount = 0;

const styles = css`
    ${violetFieldTokenDefaults}

    :host {
        display: grid;

        /* The rail is a well, filled to the value; the thumb is the end of the fill, in its colour. */
        --_selection-fill: var(--violet-color-control-selected-foreground, #1b5f80);
        --_rail-background: color-mix(in srgb, var(--violet-color-text-primary, #181b1a) 10%, transparent);
        --_danger-border: var(--violet-color-state-danger-border, transparent);
        --_radius-full: var(--violet-radius-round, 9999px);
        --_thumb-size: calc(var(--_target-size) * 0.5);
        --_track-size: calc(var(--_target-size) * 0.125);
        --_control-block-size: var(--_target-size);
        --_vertical-track-size: calc(var(--_target-size) * 4);
        --_tick-size: 6px;
        --_tick-color: var(--violet-color-border-strong, #6b7d6e);
        --_start-percent: 25%;
        --_end-percent: 75%;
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
        margin-block-end: var(--_space-field-gap);
    }

    .control-shell {
        position: relative;
        display: grid;
        align-items: center;
        inline-size: 100%;
        min-inline-size: 0;
        block-size: var(--_control-block-size);
        border-radius: var(--_radius-md);
    }

    :host([orientation="vertical"]) .control-shell {
        justify-items: center;
        inline-size: var(--_target-size);
        block-size: var(--_vertical-track-size);
    }

    .input {
        position: absolute;
        inset: 0;
        margin: 0;
        inline-size: 100%;
        block-size: 100%;
        appearance: none;
        -webkit-appearance: none;
        background: transparent;
        border: 0;
        opacity: 0;
        cursor: pointer;
        touch-action: none;
        pointer-events: none;
    }

    .input-start {
        pointer-events: auto;
        clip-path: inset(0 calc(100% - var(--_mid-percent)) 0 0);
    }

    .input-end {
        pointer-events: auto;
        clip-path: inset(0 0 0 var(--_mid-percent));
    }

    /*
     * In right-to-left the start thumb is on the right, so each input takes the other half. :dir()
     * follows the dir attribute; a direction set only through the CSS property is not supported.
     */
    :host(:dir(rtl):not([orientation="vertical"])) .input-start {
        clip-path: inset(0 0 0 calc(100% - var(--_mid-percent)));
    }

    :host(:dir(rtl):not([orientation="vertical"])) .input-end {
        clip-path: inset(0 var(--_mid-percent) 0 0);
    }

    :host([orientation="vertical"]) .input {
        writing-mode: vertical-lr;
        direction: rtl;
    }

    :host([orientation="vertical"]) .input-start {
        clip-path: inset(calc(100% - var(--_mid-percent)) 0 0 0);
    }

    :host([orientation="vertical"]) .input-end {
        clip-path: inset(0 0 var(--_mid-percent) 0);
    }

    .visual {
        position: relative;
        display: grid;
        align-items: center;
        inline-size: 100%;
        block-size: 100%;
        pointer-events: none;
    }

    :host([orientation="vertical"]) .visual {
        justify-items: center;
    }

    .rail {
        position: relative;
        inline-size: 100%;
        block-size: var(--_track-size);
        border-radius: var(--_radius-full);
        background: var(--_rail-background);
        overflow: hidden;
    }

    :host([orientation="vertical"]) .rail {
        inline-size: var(--_track-size);
        block-size: 100%;
    }

    .fill {
        position: absolute;
        inset-inline-start: var(--_start-percent);
        inset-block-start: 0;
        inline-size: calc(var(--_end-percent) - var(--_start-percent));
        block-size: 100%;
        border-radius: inherit;
        background: var(--_selection-fill);
    }

    :host([orientation="vertical"]) .fill {
        inset-inline-start: 0;
        inset-block-start: auto;
        inset-block-end: var(--_start-percent);
        inline-size: 100%;
        block-size: calc(var(--_end-percent) - var(--_start-percent));
    }

    .ticks {
        display: none;
        position: absolute;
        inset-inline: 0;
        block-size: var(--_tick-size);
        inset-block-start: calc(50% - var(--_track-size) / 2 - var(--_tick-size) - 2px);
        pointer-events: none;
    }

    :host([show-ticks]) .ticks {
        display: block;
    }

    :host([orientation="vertical"]) .ticks {
        inset-block: 0;
        inset-inline: auto;
        inset-inline-start: calc(50% - var(--_track-size) / 2 - var(--_tick-size) - 2px);
        inline-size: var(--_tick-size);
        block-size: auto;
    }

    .thumb {
        position: absolute;
        inset-block-start: 50%;
        inline-size: var(--_thumb-size);
        block-size: var(--_thumb-size);
        box-sizing: border-box;
        /* The edge is inside the size and clear; it shows only in forced colours. */
        border: 1px solid transparent;
        border-radius: var(--_radius-full);
        background: var(--_selection-fill);
        box-shadow: var(--_shadow-control);
        /* A logical margin centres the thumb on its position, so it stays centred when right-to-left mirrors it. */
        margin-inline-start: calc(var(--_thumb-size) / -2);
        transform: translateY(-50%);
        transition:
            transform var(--_duration-base) var(--_easing-standard),
            box-shadow var(--_duration-base) var(--_easing-standard);
    }

    .thumb-start {
        inset-inline-start: var(--_start-percent);
    }

    .thumb-end {
        inset-inline-start: var(--_end-percent);
    }

    :host([orientation="vertical"]) .thumb {
        inset-inline-start: 50%;
        inset-block-start: auto;
        transform: translateY(50%);
    }

    :host([orientation="vertical"]) .thumb-start {
        inset-block-end: var(--_start-percent);
    }

    :host([orientation="vertical"]) .thumb-end {
        inset-block-end: var(--_end-percent);
    }

    .control-shell:has(.input-start:focus-visible) .thumb-start {
        box-shadow:
            0 0 0 2px var(--_surface-page),
            0 0 0 4px var(--_focus-ring);
    }

    .control-shell:has(.input-end:focus-visible) .thumb-end {
        box-shadow:
            0 0 0 2px var(--_surface-page),
            0 0 0 4px var(--_focus-ring);
    }

    :host([disabled]) .input,
    :host(:disabled) .input {
        cursor: not-allowed;
    }

    :host([disabled]) .control-shell,
    :host(:disabled) .control-shell {
        cursor: not-allowed;
    }

    :host([disabled]) .visual,
    :host(:disabled) .visual {
        ${disabledStyles}
    }

    :host([disabled]) .rail,
    :host(:disabled) .rail {
        background: color-mix(in srgb, var(--_rail-background) 55%, var(--_surface-page));
    }

    :host([disabled]) .fill,
    :host(:disabled) .fill {
        background: color-mix(in srgb, var(--_selection-fill) 55%, var(--_surface-page));
    }

    :host([disabled]) .thumb,
    :host(:disabled) .thumb {
        box-shadow: none;
    }

    :host([invalid]) .rail {
        outline: 1px solid var(--_danger-border);
        outline-offset: -1px;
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

    @media (forced-colors: active) {
        .rail {
            forced-color-adjust: none;
            background: ButtonText;
        }

        .fill {
            background: Highlight;
        }

        .thumb {
            background: HighlightText;
            border: 1px solid Highlight;
            box-shadow: none;
        }

        :host([disabled]) .rail,
        :host(:disabled) .rail {
            background: GrayText;
        }

        :host([disabled]) .fill,
        :host(:disabled) .fill {
            background: GrayText;
        }

        :host([disabled]) .thumb,
        :host(:disabled) .thumb {
            border-color: GrayText;
            background: Canvas;
        }
    }
`;

// As on violet-slider, cancel native touch handling on both inputs. Only the pointer
// handlers should translate a touch position into a value.
const template = html<VioletRangeSlider>`
    <div class="field" part="field">
        ${when(
          (x) => Boolean(x.label),
          html<VioletRangeSlider>`
                <label id="${(x) => x.labelId}" class="label" part="label" for="${(x) => x.inputStartId}">${(x) => x.label}</label>
            `,
        )}
        <span id="${(x) => x.labelStartId}" hidden>${(x) => x.labelStart}</span>
        <span id="${(x) => x.labelEndId}" hidden>${(x) => x.labelEnd}</span>
        <div class="control-shell" part="control-shell">
            <input
                id="${(x) => x.inputStartId}"
                class="input input-start"
                part="input-start"
                type="range"
                min="${(x) => x.min}"
                max="${(x) => x.max}"
                step="${(x) => x.step}"
                name="${(x) => x.name}"
                :value="${(x) => x.value}"
                ?disabled="${(x) => x.effectiveDisabled}"
                ?required="${(x) => x.required}"
                aria-labelledby="${(x) => x.thumbLabelledBy("start")}"
                aria-valuemin="${(x) => x.min}"
                aria-valuemax="${(x) => x.valueEnd}"
                aria-valuenow="${(x) => x.valueStart}"
                aria-invalid="${(x) => (!x.effectiveDisabled && x.invalid ? "true" : "false")}"
                aria-orientation="${(x) => x.orientation}"
                @pointerdown="${(x, c) => x.handlePointerDown(c.event as PointerEvent, "start")}"
                @touchstart="${() => false}"
                @keydown="${(x, c) => x.handleKeyDown(c.event as KeyboardEvent)}"
                @input="${(x, c) => x.handleInput(c.event)}"
                @change="${(x, c) => x.handleCommit(c.event)}"
            />
            <input
                id="${(x) => x.inputEndId}"
                class="input input-end"
                part="input-end"
                type="range"
                min="${(x) => x.min}"
                max="${(x) => x.max}"
                step="${(x) => x.step}"
                name="${(x) => x.name}"
                :value="${(x) => x.valueEnd}"
                ?disabled="${(x) => x.effectiveDisabled}"
                aria-labelledby="${(x) => x.thumbLabelledBy("end")}"
                aria-valuemin="${(x) => x.valueStart}"
                aria-valuemax="${(x) => x.max}"
                aria-valuenow="${(x) => x.valueEnd}"
                aria-invalid="${(x) => (!x.effectiveDisabled && x.invalid ? "true" : "false")}"
                aria-orientation="${(x) => x.orientation}"
                @pointerdown="${(x, c) => x.handlePointerDown(c.event as PointerEvent, "end")}"
                @touchstart="${() => false}"
                @keydown="${(x, c) => x.handleKeyDown(c.event as KeyboardEvent)}"
                @input="${(x, c) => x.handleInput(c.event)}"
                @change="${(x, c) => x.handleCommit(c.event)}"
            />
            <div class="visual" part="visual" aria-hidden="true">
                <div class="ticks" part="ticks"></div>
                <div class="rail" part="rail">
                    <div class="fill" part="fill"></div>
                </div>
                <div class="thumb thumb-start" part="thumb-start"></div>
                <div class="thumb thumb-end" part="thumb-end"></div>
            </div>
        </div>
        ${when(
          (x) => Boolean(x.supportingText) && !x.displayErrorText,
          html<VioletRangeSlider>`
                <p class="supporting" id="${(x) => x.supportingTextId}" part="supporting-text">${(x) => x.supportingText}</p>
            `,
        )}
        ${when(
          (x) => Boolean(x.displayErrorText),
          html<VioletRangeSlider>`
                <p class="error" id="${(x) => x.errorTextId}" part="error-message" role="alert">${(x) => x.displayErrorText}</p>
            `,
        )}
    </div>
`;

/**
 * Violet reusable range slider primitive with two thumbs.
 *
 * @summary Token-driven native-first dual-thumb range input with Violet rail, fill, thumbs, label, and supporting/error text.
 * @fires input - Emitted when either thumb value changes while dragging or using the keyboard.
 * @fires change - Emitted when either thumb value is committed.
 * @csspart field - Field wrapper.
 * @csspart label - Slider label text.
 * @csspart control-shell - Slider control wrapper.
 * @csspart input-start - Native range input for the lower thumb.
 * @csspart input-end - Native range input for the upper thumb.
 * @csspart visual - Visual wrapper for the custom rail and thumbs.
 * @csspart rail - Resting slider rail.
 * @csspart fill - Active filled portion of the rail between the two thumbs.
 * @csspart ticks - Tick marks along the rail.
 * @csspart thumb-start - Lower thumb.
 * @csspart thumb-end - Upper thumb.
 * @csspart supporting-text - Supporting helper text.
 * @csspart error-message - Visible error text.
 */
export class VioletRangeSlider extends FASTElement {
  public static readonly formAssociated = true;

  readonly #internals: ElementInternals;
  #defaultValueStart: string;
  #defaultValueEnd: string;
  #activeThumb: "start" | "end" | null;
  #activePointerId: number | null;
  /** An `input` has announced an edit that no `change` has committed yet. */
  #commitPending = false;

  public readonly inputStartId: string;
  public readonly inputEndId: string;
  public readonly supportingTextId: string;
  public readonly errorTextId: string;
  public readonly labelId: string;
  public readonly labelStartId: string;
  public readonly labelEndId: string;

  declare public label: string;
  declare public supportingText: string;
  declare public errorText: string;
  declare public valueStart: string;
  declare public valueEnd: string;
  declare public min: string;
  declare public max: string;
  declare public step: string;
  declare public name: string;
  declare public labelStart: string;
  declare public labelEnd: string;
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
  declare public showTicks: boolean;
  declare public orientation: VioletRangeSliderOrientation;

  public constructor() {
    super();
    this.#internals = this.attachInternals();
    violetRangeSliderCount += 1;
    this.inputStartId = `violet-range-slider-${violetRangeSliderCount}-start`;
    this.inputEndId = `violet-range-slider-${violetRangeSliderCount}-end`;
    this.supportingTextId = `violet-range-slider-${violetRangeSliderCount}-supporting`;
    this.errorTextId = `violet-range-slider-${violetRangeSliderCount}-error`;
    this.labelId = `violet-range-slider-${violetRangeSliderCount}-label`;
    this.labelStartId = `violet-range-slider-${violetRangeSliderCount}-label-start`;
    this.labelEndId = `violet-range-slider-${violetRangeSliderCount}-label-end`;
    this.#defaultValueStart = "";
    this.#defaultValueEnd = "";
    this.#activeThumb = null;
    this.#activePointerId = null;
    this.label = "";
    this.supportingText = "";
    this.errorText = "";
    this.valueStart = "25";
    this.valueEnd = "75";
    this.min = "0";
    this.max = "100";
    this.step = "1";
    this.name = "";
    this.labelStart = "Minimum";
    this.labelEnd = "Maximum";
    this.required = false;
    this.disabled = false;
    this.invalid = false;
    this.showTicks = false;
    this.orientation = "horizontal";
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

  readonly #describedBy = new HostDescribedByController(
    this,
    () => [this.#inputStartControl, this.#inputEndControl],
    () => resolveShadowCaptions(this.shadowRoot, this.describedByIds),
  );

  public connectedCallback(): void {
    super.connectedCallback();
    this.#defaultValueStart = this.getAttribute("value-start") ?? this.valueStart;
    this.#defaultValueEnd = this.getAttribute("value-end") ?? this.valueEnd;
    this.#syncHostAttributes();
    this.#syncValues();
    this.#syncFormState();
    this.#describedBy.connect();
  }

  public formResetCallback(): void {
    this.valueStart = this.#defaultValueStart || this.min || "0";
    this.valueEnd = this.#defaultValueEnd || this.max || "100";
    this.#syncValues();
    this.#syncFormState();
  }

  public valueStartChanged(): void {
    if (this.$fastController.isConnected) {
      this.#syncValues();
      this.#syncFormState();
    }
  }

  public valueEndChanged(): void {
    if (this.$fastController.isConnected) {
      this.#syncValues();
      this.#syncFormState();
    }
  }

  public minChanged(): void {
    if (this.$fastController.isConnected) {
      this.#syncValues();
      this.#syncFormState();
    }
  }

  public maxChanged(): void {
    if (this.$fastController.isConnected) {
      this.#syncValues();
      this.#syncFormState();
    }
  }

  public stepChanged(): void {
    if (this.$fastController.isConnected) {
      this.#syncValues();
    }
  }

  public disabledChanged(): void {
    if (this.$fastController.isConnected) {
      this.#syncHostAttributes();
      this.#describedBy.schedule();
      this.#syncFormState();
    }
  }

  private supportingTextChanged(): void {
    this.#describedBy.schedule();
  }

  public errorTextChanged(): void {
    if (this.$fastController.isConnected) {
      this.#describedBy.schedule();
      this.#syncFormState();
    }
  }

  public invalidChanged(): void {
    if (this.$fastController.isConnected) {
      this.#syncHostAttributes();
      this.#describedBy.schedule();
      this.#syncFormState();
    }
  }

  public orientationChanged(): void {
    if (this.$fastController.isConnected) {
      this.#syncHostAttributes();
      this.#syncStyles();
    }
  }

  public get displayErrorText(): string {
    return resolveFieldErrorText({
      invalid: this.invalid,
      disabled: this.effectiveDisabled,
      errorText: this.errorText,
    });
  }

  public get validationMessageText(): string {
    return this.displayErrorText;
  }

  /**
   * A thumb's name: the visible label, when there is one, then the thumb's own label, so a
   * screen reader says "Price Minimum" and voice control can use the visible label (WCAG 2.5.3).
   */
  public thumbLabelledBy(thumb: "start" | "end"): string {
    const own = thumb === "start" ? this.labelStartId : this.labelEndId;
    return this.label ? `${this.labelId} ${own}` : own;
  }

  public get describedByIds(): string {
    return this.displayErrorText
      ? this.errorTextId
      : this.supportingText
        ? this.supportingTextId
        : "";
  }

  public get value(): string {
    return this.valueStart;
  }

  public get controlStyle(): string {
    return `--_start-percent: ${this.startPercent}; --_end-percent: ${this.endPercent}; --_mid-percent: ${this.midPercent};`;
  }

  public get tickStyle(): string {
    const image = this.tickImage;
    return image ? `background-image: ${image};` : "";
  }

  /** The ticks' `linear-gradient`, or `""` when the range takes none. */
  public get tickImage(): string {
    const min = this.minAsNumber;
    const max = this.maxAsNumber;
    const step = this.stepAsNumber;
    const range = max - min;

    if (range <= 0 || step <= 0) {
      return "";
    }

    const count = Math.round(range / step);
    if (count < 2 || count > 50) {
      return "";
    }

    const stops: string[] = [];
    for (let i = 0; i <= count; i++) {
      const pct = (i / count) * 100;
      if (i === 0) {
        stops.push(`var(--_tick-color) 0`, `var(--_tick-color) 1px`, `transparent 1px`);
      } else if (i === count) {
        stops.push(
          `transparent calc(100% - 1px)`,
          `var(--_tick-color) calc(100% - 1px)`,
          `var(--_tick-color) 100%`,
        );
      } else {
        stops.push(
          `transparent calc(${pct}% - 0.5px)`,
          `var(--_tick-color) calc(${pct}% - 0.5px)`,
          `var(--_tick-color) calc(${pct}% + 0.5px)`,
          `transparent calc(${pct}% + 0.5px)`,
        );
      }
    }

    const dir = this.orientation === "vertical" ? "to top" : "to right";
    return `linear-gradient(${dir}, ${stops.join(", ")})`;
  }

  /**
   * Keeps ArrowLeft and ArrowRight moving the thumb in their visual direction in right-to-left,
   * which WebKit's native range input does not do. Returns true to leave other keys to the input.
   */
  public handleKeyDown(event: KeyboardEvent): boolean {
    const input = event.currentTarget as HTMLInputElement | null;
    if (!input || this.orientation === "vertical") {
      return true;
    }
    return !stepRangeInputInVisualDirection(event, input);
  }

  public handleInput(event: Event): void {
    // The native `input` is composed and would reach the host as a second event; this element emits its own.
    event.stopPropagation();
    this.#handleThumbEvent(event, "input");
  }

  public handleCommit(event: Event): void {
    this.#handleThumbEvent(event, "change");
  }

  #handleThumbEvent(event: Event, phase: "input" | "change"): void {
    const input = event.currentTarget as HTMLInputElement | null;
    if (!input) return;

    const newValue = input.value;
    const numNew = Number.parseFloat(newValue);
    const isStart = input.classList.contains("input-start");
    const before = this.#rangeKey();

    if (isStart) {
      const numEnd = this.valueEndAsNumber;
      if (numNew > numEnd) {
        this.valueStart = String(numEnd);
        input.value = String(numEnd);
      } else {
        this.valueStart = newValue;
      }
    } else {
      const numStart = this.valueStartAsNumber;
      if (numNew < numStart) {
        this.valueEnd = String(numStart);
        input.value = String(numStart);
      } else {
        this.valueEnd = newValue;
      }
    }

    // A thumb held at the other moves the native input and not the value: nothing to announce.
    if (phase === "change" || this.#rangeKey() !== before) {
      this.#announce(phase);
    }
  }

  #rangeKey(): string {
    return `${this.valueStart}\u0000${this.valueEnd}`;
  }

  /**
   * `input` for each edit that changed either end, and `change` only to commit edits an `input`
   * announced, as a native range input does: a press or drag that leaves both ends as they were
   * announces nothing.
   */
  #announce(phase: "input" | "change"): void {
    if (phase === "input") {
      this.#commitPending = true;
      this.$emit("input", { valueStart: this.valueStart, valueEnd: this.valueEnd });
    } else if (this.#commitPending) {
      this.#commitPending = false;
      this.$emit("change", { valueStart: this.valueStart, valueEnd: this.valueEnd });
    }
  }

  public handlePointerDown(event: PointerEvent, thumb: "start" | "end"): void {
    if (this.effectiveDisabled || !this.#isPrimaryPointer(event)) {
      return;
    }

    event.preventDefault();
    this.#activeThumb = thumb;
    this.#activePointerId = event.pointerId;

    const input = thumb === "start" ? this.#inputStartControl : this.#inputEndControl;
    input?.focus({ preventScroll: true });

    this.#teardownPointerListeners();
    this.ownerDocument.addEventListener("pointermove", this.#handlePointerMove);
    this.ownerDocument.addEventListener("pointerup", this.#handlePointerEnd);
    this.ownerDocument.addEventListener("pointercancel", this.#handlePointerEnd);
    this.#syncPointerValue(event);
  }

  public disconnectedCallback(): void {
    this.#describedBy.disconnect();
    this.#teardownPointerListeners();
    // A drag cut off by removal commits nothing, so no stale `change` follows a later press.
    this.#commitPending = false;
    super.disconnectedCallback();
  }

  #syncValues(): void {
    this.valueStart = this.#normalizeValue(this.valueStart);
    this.valueEnd = this.#normalizeValue(this.valueEnd);

    // Ensure start <= end
    const numStart = Number.parseFloat(this.valueStart);
    const numEnd = Number.parseFloat(this.valueEnd);
    if (Number.isFinite(numStart) && Number.isFinite(numEnd) && numStart > numEnd) {
      this.valueStart = this.valueEnd;
    }

    const inputStart = this.#inputStartControl;
    if (inputStart && inputStart.value !== this.valueStart) {
      inputStart.value = this.valueStart;
    }

    const inputEnd = this.#inputEndControl;
    if (inputEnd && inputEnd.value !== this.valueEnd) {
      inputEnd.value = this.valueEnd;
    }
    this.#syncStyles();
  }

  /**
   * Writes the fill's positions and the ticks through the CSSOM, never a `style` attribute, which
   * a content security policy without `style-src 'unsafe-inline'` refuses (Loam's renderer frame,
   * #4884).
   */
  #syncStyles(): void {
    const root = this.shadowRoot;
    const shell = root?.querySelector<HTMLElement>(".control-shell");
    if (shell) {
      shell.style.setProperty("--_start-percent", this.startPercent);
      shell.style.setProperty("--_end-percent", this.endPercent);
      shell.style.setProperty("--_mid-percent", this.midPercent);
    }
    const ticks = root?.querySelector<HTMLElement>(".ticks");
    if (ticks) {
      ticks.style.backgroundImage = this.tickImage;
    }
  }

  #syncFormState(): void {
    if (this.effectiveDisabled) {
      this.#internals.setFormValue(null);
      this.#internals.setValidity({});
      return;
    }

    const formData = new FormData();
    const baseName = this.name || "range";
    formData.append(`${baseName}-start`, this.valueStart);
    formData.append(`${baseName}-end`, this.valueEnd);
    this.#internals.setFormValue(formData);

    if (this.invalid) {
      this.#internals.setValidity(
        { customError: true },
        this.displayErrorText || "Please choose a valid range.",
      );
      return;
    }

    this.#internals.setValidity({});
  }

  #syncHostAttributes(): void {
    this.#reflectBooleanAttribute("disabled", this.disabled);
    this.#reflectBooleanAttribute("invalid", this.invalid);

    const nextOrientation = this.orientation === "vertical" ? "vertical" : "horizontal";
    if (this.getAttribute("orientation") !== nextOrientation) {
      this.setAttribute("orientation", nextOrientation);
    }
  }

  #reflectBooleanAttribute(name: string, value: boolean): void {
    if (this.hasAttribute(name) !== value) {
      this.toggleAttribute(name, value);
    }
  }

  #normalizeValue(rawValue: string): string {
    const min = this.minAsNumber;
    const max = this.maxAsNumber;
    const step = this.stepAsNumber;
    const parsed = Number.parseFloat(rawValue);
    const fallback = Number.isFinite(parsed) ? parsed : min;
    const clamped = Math.min(max, Math.max(min, fallback));

    if (!Number.isFinite(step) || step <= 0) {
      return String(clamped);
    }

    const stepped = Math.round((clamped - min) / step) * step + min;
    const precision = this.#decimalPlaces(step);
    return String(Number(stepped.toFixed(precision)));
  }

  #decimalPlaces(value: number): number {
    const [, fraction = ""] = String(value).split(".");
    return fraction.length;
  }

  #isPrimaryPointer(event: PointerEvent): boolean {
    return event.pointerType !== "mouse" || event.button === 0;
  }

  get #inputStartControl(): HTMLInputElement | null {
    return this.shadowRoot?.querySelector(".input-start") ?? null;
  }

  get #inputEndControl(): HTMLInputElement | null {
    return this.shadowRoot?.querySelector(".input-end") ?? null;
  }

  /** Moves the active thumb to the pointer, announcing `input` if that changed either end. */
  #syncPointerValue(event: PointerEvent): void {
    const thumb = this.#activeThumb;
    if (!thumb) return;

    const input = thumb === "start" ? this.#inputStartControl : this.#inputEndControl;
    if (!input) return;

    const nextValue = this.#valueFromPointer(event, input);
    if (nextValue === null) return;

    const before = this.#rangeKey();
    if (thumb === "start") {
      const numEnd = this.valueEndAsNumber;
      const numNext = Number.parseFloat(nextValue);
      const clamped = numNext > numEnd ? String(numEnd) : nextValue;
      if (this.valueStart !== clamped) {
        this.valueStart = clamped;
      }
      if (input.value !== this.valueStart) {
        input.value = this.valueStart;
      }
    } else {
      const numStart = this.valueStartAsNumber;
      const numNext = Number.parseFloat(nextValue);
      const clamped = numNext < numStart ? String(numStart) : nextValue;
      if (this.valueEnd !== clamped) {
        this.valueEnd = clamped;
      }
      if (input.value !== this.valueEnd) {
        input.value = this.valueEnd;
      }
    }

    if (this.#rangeKey() !== before) {
      this.#announce("input");
    }
  }

  #valueFromPointer(event: PointerEvent, input: HTMLInputElement): string | null {
    const rect = input.getBoundingClientRect();
    const min = this.minAsNumber;
    const max = this.maxAsNumber;

    if (rect.width <= 0 || rect.height <= 0 || max <= min) {
      return null;
    }

    // In right-to-left the minimum is on the right, so a horizontal ratio is measured from that edge.
    const ratio =
      this.orientation === "vertical"
        ? 1 - (event.clientY - rect.top) / rect.height
        : isRtl(this)
          ? (rect.right - event.clientX) / rect.width
          : (event.clientX - rect.left) / rect.width;

    const boundedRatio = Math.min(1, Math.max(0, ratio));
    const rawValue = min + boundedRatio * (max - min);
    return this.#normalizeValue(String(rawValue));
  }

  #handlePointerMove = (event: PointerEvent): void => {
    if (event.pointerId !== this.#activePointerId) {
      return;
    }

    event.preventDefault();
    this.#syncPointerValue(event);
  };

  #handlePointerEnd = (event: PointerEvent): void => {
    if (event.pointerId !== this.#activePointerId) {
      return;
    }

    event.preventDefault();
    // A cancelled pointer has no final position. Commit only what the person saw.
    if (event.type === "pointerup") this.#syncPointerValue(event);
    this.#announce("change");

    this.#activeThumb = null;
    this.#activePointerId = null;
    this.#teardownPointerListeners();
  };

  #teardownPointerListeners(): void {
    this.ownerDocument.removeEventListener("pointermove", this.#handlePointerMove);
    this.ownerDocument.removeEventListener("pointerup", this.#handlePointerEnd);
    this.ownerDocument.removeEventListener("pointercancel", this.#handlePointerEnd);
  }

  get minAsNumber(): number {
    const parsed = Number.parseFloat(this.min);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  get maxAsNumber(): number {
    const parsed = Number.parseFloat(this.max);
    return Number.isFinite(parsed) ? parsed : 100;
  }

  get stepAsNumber(): number {
    const parsed = Number.parseFloat(this.step);
    return Number.isFinite(parsed) ? parsed : 1;
  }

  get valueStartAsNumber(): number {
    const parsed = Number.parseFloat(this.valueStart);
    return Number.isFinite(parsed) ? parsed : this.minAsNumber;
  }

  get valueEndAsNumber(): number {
    const parsed = Number.parseFloat(this.valueEnd);
    return Number.isFinite(parsed) ? parsed : this.maxAsNumber;
  }

  get startPercent(): string {
    const min = this.minAsNumber;
    const max = this.maxAsNumber;

    if (max <= min) {
      return "0%";
    }

    const ratio = (this.valueStartAsNumber - min) / (max - min);
    const percent = Math.min(1, Math.max(0, ratio)) * 100;
    return `${percent}%`;
  }

  get endPercent(): string {
    const min = this.minAsNumber;
    const max = this.maxAsNumber;

    if (max <= min) {
      return "100%";
    }

    const ratio = (this.valueEndAsNumber - min) / (max - min);
    const percent = Math.min(1, Math.max(0, ratio)) * 100;
    return `${percent}%`;
  }

  get midPercent(): string {
    const min = this.minAsNumber;
    const max = this.maxAsNumber;

    if (max <= min) {
      return "50%";
    }

    const startRatio = (this.valueStartAsNumber - min) / (max - min);
    const endRatio = (this.valueEndAsNumber - min) / (max - min);
    const midRatio = (startRatio + endRatio) / 2;
    const percent = Math.min(1, Math.max(0, midRatio)) * 100;
    return `${percent}%`;
  }
}

attr(VioletRangeSlider.prototype, "label");
attr({ attribute: "supporting-text" })(VioletRangeSlider.prototype, "supportingText");
attr({ attribute: "error-text" })(VioletRangeSlider.prototype, "errorText");
attr({ attribute: "value-start" })(VioletRangeSlider.prototype, "valueStart");
attr({ attribute: "value-end" })(VioletRangeSlider.prototype, "valueEnd");
attr(VioletRangeSlider.prototype, "min");
attr(VioletRangeSlider.prototype, "max");
attr(VioletRangeSlider.prototype, "step");
attr(VioletRangeSlider.prototype, "name");
attr({ attribute: "label-start" })(VioletRangeSlider.prototype, "labelStart");
attr({ attribute: "label-end" })(VioletRangeSlider.prototype, "labelEnd");
attr({ mode: "boolean" })(VioletRangeSlider.prototype, "required");
attr({ mode: "boolean" })(VioletRangeSlider.prototype, "disabled");
installFormDisabled(VioletRangeSlider.prototype);
attr({ mode: "boolean" })(VioletRangeSlider.prototype, "invalid");
attr({ attribute: "show-ticks", mode: "boolean" })(VioletRangeSlider.prototype, "showTicks");
attr(VioletRangeSlider.prototype, "orientation");

/** The FAST definition of `<violet-range-slider>`; `defineVioletRangeSlider` in `./violet-range-slider.define` registers it. */
export const violetRangeSliderDefinition = {
  name: "violet-range-slider",
  template,
  styles,
  shadowOptions: {
    delegatesFocus: true,
  },
} satisfies PartialFASTElementDefinition;
