import {
  attr,
  css,
  FASTElement,
  type FASTElementExtension,
  html,
  observable,
  type PartialFASTElementDefinition,
  when,
} from "@lushly-dev/fast-element";
import type { VioletCalendar } from "../calendar/violet-calendar";
import { formatDisplayDate } from "../date-time/violet-date-utils";
import {
  findEnclosingDialog,
  hideManualPopover,
  isDialogOpen,
  observeEnclosingDialog,
  showManualPopover,
} from "../foundations/violet-popover-layer";
import {
  controlDensityExtensions,
  installControlDensity,
  type VioletControlDensity,
  violetControlDensityStyles,
} from "../shared/control-density";
import { HostDescribedByController, resolveShadowCaptions } from "../shared/described-by";
import { disabledContentStyles, disabledStyles } from "../shared/disabled-styles";
import { resolveFieldErrorText } from "../shared/field-error";
import { violetFieldTokenDefaults } from "../theme/violet-token-defaults";

export type VioletDateRangePickerDensity = VioletControlDensity;
/** @deprecated Use `VioletDateRangePickerDensity` instead. */
export type VioletDateRangePickerSize = VioletControlDensity;

let violetDateRangePickerCount = 0;
const revertingOpen = new WeakSet<VioletDateRangePicker>();

const styles = css`
    ${violetFieldTokenDefaults}
    ${violetControlDensityStyles}

    :host {
        position: relative;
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
        margin-block-end: var(--_space-field-gap);
    }

    .control-shell {
        position: relative;
        display: grid;
    }

    .control-shell.open {
        z-index: var(--_layer-raised);
    }

    .trigger {
        box-sizing: border-box;
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr) auto;
        align-items: center;
        gap: var(--_space-inline-sm);
        inline-size: 100%;
        block-size: var(--_target-size);
        min-block-size: var(--_target-size);
        padding-inline: max(var(--_space-inline-md), calc(var(--_target-size) * 0.375));
        border: 1px solid var(--_border-subtle);
        border-radius: var(--_radius-md);
        background: var(--_field-background);
        color: var(--_field-text);
        box-shadow: var(--_field-shadow);
        cursor: pointer;
        font-family: inherit;
        font-size: var(--_control-body-size);
        line-height: var(--_type-body-line);
        text-align: start;
        transition:
            border-color var(--_duration-fast) var(--_easing-standard),
            box-shadow var(--_duration-base) var(--_easing-standard);
    }

    .trigger:hover {
        box-shadow: var(--_field-shadow-hover);
    }

    .trigger:focus-visible,
    .control-shell.open .trigger {
        outline: none;
        border-color: var(--_field-border-focus);
        box-shadow: var(--_field-shadow-focus);
    }

    :host([disabled]) .trigger {
        ${disabledStyles}
    }

    :host([disabled]) .trigger > * {
        ${disabledContentStyles}
    }

    :host([invalid]) .trigger {
        border-color: var(--_danger-border);
    }

    .segment {
        min-inline-size: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .segment.placeholder {
        color: var(--_field-placeholder);
    }

    .separator {
        color: var(--_text-muted);
    }

    .icon {
        display: inline-grid;
        place-items: center;
        color: var(--_text-muted);
    }

    .icon violet-icon {
        --violet-icon-size: max(0.9rem, calc(var(--_target-size) * 0.33));
    }

    .panel {
        box-sizing: border-box;
        position: fixed;
        inset: unset;
        margin: 0;
        z-index: var(--_layer-popover);
        inline-size: var(--_panel-inline-size, auto);
        max-inline-size: calc(100vw - 8px);
        padding: 0;
        border: 0;
        overflow: visible;
        background: transparent;
        color: inherit;
        /* The calendar inside is the popup: it takes the floating surface and shadow. */
        --violet-calendar-background: var(--_surface-floating);
        --violet-calendar-shadow: var(--_shadow-floating);
    }

    .panel[hidden] {
        display: none;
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
        .trigger {
            border-color: ButtonText;
        }

        .trigger:focus-visible,
        .control-shell.open .trigger {
            outline: 2px solid Highlight;
            outline-offset: 1px;
        }

        :host([disabled]) .trigger {
            border-color: GrayText;
        }
    }
`;

const template = html<VioletDateRangePicker>`
    <div class="field" part="field">
        ${when(
          (x) => Boolean(x.label),
          html<VioletDateRangePicker>`<div class="label" part="label" id="${(x) => x.labelId}">${(x) => x.label}</div>`,
        )}
        <div class="${(x) => `control-shell${x.open ? " open" : ""}`}" part="control-shell">
            <button
                id="${(x) => x.triggerId}"
                class="trigger"
                part="trigger"
                type="button"
                ?disabled="${(x) => x.disabled}"
                aria-haspopup="dialog"
                aria-expanded="${(x) => String(x.open)}"
                aria-controls="${(x) => x.panelId}"
                aria-labelledby="${(x) => x.labelledBy}"
                aria-invalid="${(x) => (!x.disabled && x.invalid ? "true" : "false")}"
                @click="${(x) => x.handleTriggerClick()}"
                @keydown="${(x, c) => x.handleTriggerKeydown(c.event as KeyboardEvent)}"
            >
                <span class="${(x) => `segment${x.start ? "" : " placeholder"}`}">${(x) => x.startDisplay}</span>
                <span class="separator" aria-hidden="true">-</span>
                <span class="${(x) => `segment${x.end ? "" : " placeholder"}`}">${(x) => x.endDisplay}</span>
                <span class="icon" aria-hidden="true">
                    <violet-icon icon="system/calendar" decorative></violet-icon>
                </span>
            </button>

            <div
                id="${(x) => x.panelId}"
                class="panel"
                part="panel"
                popover="manual"
                hidden
                @keydown="${(x, c) => x.handlePanelKeydown(c.event as KeyboardEvent)}"
            >
                <violet-calendar
                    selection-mode="range"
                    locale="${(x) => x.locale}"
                    start="${(x) => x.start}"
                    end="${(x) => x.end}"
                    min="${(x) => x.min}"
                    max="${(x) => x.max}"
                    ?disabled="${(x) => x.disabled}"
                    @input="${(x, c) => x.handleCalendarInput(c.event)}"
                    @change="${(x, c) => x.handleCalendarChange(c.event as CustomEvent<{ start?: string; end?: string }>)}"
                ></violet-calendar>
            </div>
        </div>
        ${when(
          (x) => Boolean(x.supportingText) && !x.displayErrorText,
          html<VioletDateRangePicker>`<p class="supporting" part="supporting-text" id="${(x) => x.supportingId}">${(x) => x.supportingText}</p>`,
        )}
        ${when(
          (x) => Boolean(x.displayErrorText),
          html<VioletDateRangePicker>`<p class="error" part="error-message" id="${(x) => x.errorId}" role="alert">${(x) => x.displayErrorText}</p>`,
        )}
    </div>
`;

/**
 * Shared-calendar date range picker.
 *
 * @summary Violet range picker for selecting a start and end date from one calendar surface.
 * @attr {"compact" | "natural" | "comfortable"} [density="natural"] - Presentation density for the date range field.
 * @attr {"compact" | "natural" | "comfortable"} size - Deprecated alias for `density`.
 * @fires input - Emitted when a person's pick changes the partial or complete range. Detail: `{ start, end }`, an empty date as `""`.
 * @fires change - Emitted with `input`, with the same detail.
 * @fires open-change - Emitted when the calendar popup opens or closes. Detail: `{ open }`, with a person's `reason`: `"trigger"`, `"keyboard"`, `"selection"` or `"light-dismiss"`. A script's change has none.
 * @csspart error-message - Error message element shown while invalid.
 */
export class VioletDateRangePicker extends FASTElement {
  @observable
  declare public open: boolean;

  declare public label: string;
  declare public supportingText: string;
  declare public errorText: string;
  declare public start: string;
  declare public end: string;
  declare public min: string;
  declare public max: string;
  declare public locale: string;
  declare public required: boolean;
  declare public disabled: boolean;
  declare public invalid: boolean;
  /**
   * Presentation density for the date range field.
   * @default "natural"
   */
  declare public density: VioletDateRangePickerDensity;
  /**
   * Deprecated alias for `density`.
   * @deprecated Use `density` instead.
   */
  declare public size: VioletDateRangePickerSize;

  #stopDialogObserver: (() => void) | null = null;
  #cause: string | undefined = undefined;

  readonly #handleViewportChange = () => {
    if (this.open && !this.panelElement?.hidden) {
      this.#positionPanel();
    }
  };

  readonly #handleDocumentPointerDown = (event: PointerEvent) => {
    if (!this.open || this.panelElement?.hidden) {
      return;
    }

    if (event.composedPath().includes(this)) {
      return;
    }

    this.#hide("light-dismiss");
  };

  readonly #describedBy = new HostDescribedByController(
    this,
    () => this.shadowRoot?.querySelector(".trigger") as HTMLButtonElement | null,
    () => resolveShadowCaptions(this.shadowRoot, this.describedBy),
  );

  public readonly triggerId: string;
  public readonly labelId: string;
  public readonly supportingId: string;
  public readonly errorId: string;
  public readonly panelId: string;

  public constructor() {
    super();
    this.open = false;
    this.label = "";
    this.supportingText = "";
    this.errorText = "";
    this.start = "";
    this.end = "";
    this.min = "";
    this.max = "";
    this.locale = "";
    this.required = false;
    this.disabled = false;
    this.invalid = false;

    violetDateRangePickerCount += 1;
    this.triggerId = `violet-date-range-picker-trigger-${violetDateRangePickerCount}`;
    this.labelId = `violet-date-range-picker-label-${violetDateRangePickerCount}`;
    this.supportingId = `violet-date-range-picker-supporting-${violetDateRangePickerCount}`;
    this.errorId = `violet-date-range-picker-error-${violetDateRangePickerCount}`;
    this.panelId = `violet-date-range-picker-panel-${violetDateRangePickerCount}`;
  }

  public connectedCallback(): void {
    if (this.disabled && this.open) {
      this.open = false;
      this.removeAttribute("open");
    }
    super.connectedCallback();
    this.ownerDocument.addEventListener("pointerdown", this.#handleDocumentPointerDown, true);
    window.addEventListener("resize", this.#handleViewportChange);
    window.addEventListener("scroll", this.#handleViewportChange, true);
    this.#applyOpenState(false);
    this.#describedBy.connect();
  }

  public disconnectedCallback(): void {
    this.#describedBy.disconnect();
    this.#stopDialogObserver?.();
    this.#stopDialogObserver = null;
    this.ownerDocument.removeEventListener("pointerdown", this.#handleDocumentPointerDown, true);
    window.removeEventListener("resize", this.#handleViewportChange);
    window.removeEventListener("scroll", this.#handleViewportChange, true);
    this.#cause = undefined;
    super.disconnectedCallback();
  }

  public get value(): { start: string | null; end: string | null } {
    return {
      start: this.start || null,
      end: this.end || null,
    };
  }

  /** The label, then the trigger's own visible dates, so the name contains them (WCAG 2.5.3). */
  public get labelledBy(): string {
    return this.label ? `${this.labelId} ${this.triggerId}` : this.triggerId;
  }

  public get describedBy(): string {
    return this.displayErrorText ? this.errorId : this.supportingText ? this.supportingId : "";
  }

  public get displayErrorText(): string {
    return resolveFieldErrorText({
      invalid: this.invalid,
      disabled: this.disabled,
      errorText: this.errorText,
    });
  }

  public get startDisplay(): string {
    return this.start ? formatDisplayDate(this.locale, this.start) : "Start date";
  }

  public get endDisplay(): string {
    return this.end ? formatDisplayDate(this.locale, this.end) : "End date";
  }

  public openChanged(): void {
    if (revertingOpen.has(this)) {
      return;
    }
    if (this.open && this.disabled) {
      revertingOpen.add(this);
      try {
        this.open = false;
        this.removeAttribute("open");
      } finally {
        revertingOpen.delete(this);
      }
      return;
    }
    this.#applyOpenState(true);
  }

  public supportingTextChanged(): void {
    this.#describedBy.schedule();
  }

  public errorTextChanged(): void {
    this.#describedBy.schedule();
  }

  public invalidChanged(): void {
    this.#describedBy.schedule();
  }

  public disabledChanged(): void {
    if (this.calendarElement) {
      this.calendarElement.disabled = this.disabled;
    }
    this.#describedBy.schedule();
    if (this.disabled && this.open) {
      this.#hide();
    }
  }

  /**
   * Shows or hides the panel for `open`. Only a change announces itself and moves focus into the
   * calendar; connecting applies the state quietly.
   */
  #applyOpenState(changed: boolean): void {
    if (!this.$fastController.isConnected) {
      return;
    }

    const panel = this.panelElement;
    if (!panel) {
      return;
    }

    this.#stopDialogObserver?.();
    this.#stopDialogObserver = null;

    if (this.open) {
      const enclosingDialog = findEnclosingDialog(this);
      const showAndPosition = (repromote: boolean): void => {
        showManualPopover(panel, repromote);
        this.#positionPanel();
      };

      if (enclosingDialog) {
        this.#stopDialogObserver = observeEnclosingDialog(enclosingDialog, (dialogOpen) => {
          if (!this.open || !this.$fastController.isConnected) {
            return;
          }
          if (dialogOpen) {
            showAndPosition(true);
          } else {
            hideManualPopover(panel);
          }
        });
      }

      if (!enclosingDialog || isDialogOpen(enclosingDialog)) {
        showAndPosition(false);
        if (changed) {
          requestAnimationFrame(() => {
            if (this.open && !this.panelElement?.hidden) {
              (
                this.calendarElement?.shadowRoot?.querySelector(
                  '[tabindex="0"]',
                ) as HTMLElement | null
              )?.focus();
            }
          });
        }
      } else {
        hideManualPopover(panel);
      }
    } else {
      hideManualPopover(panel);
    }

    if (changed) {
      const reason = this.#cause;
      this.#cause = undefined;
      this.$emit("open-change", reason ? { open: this.open, reason } : { open: this.open });
    }
  }

  public handleTriggerClick(): void {
    if (this.disabled) {
      return;
    }
    this.open ? this.#hide("trigger") : this.#show("trigger");
  }

  public toggleOpen(): void {
    this.open ? this.#hide() : this.#show();
  }

  public show(): void {
    this.#show();
  }

  public hide(): void {
    this.#hide();
  }

  #show(reason?: string): void {
    if (this.disabled || this.open) {
      return;
    }

    this.#cause = reason;
    this.open = true;
    this.#cause = undefined;
  }

  #hide(reason?: string): void {
    if (!this.open) {
      return;
    }

    this.#cause = reason;
    this.open = false;
    this.#cause = undefined;
  }

  public handleTriggerKeydown(event: KeyboardEvent): boolean {
    if (this.disabled) {
      return true;
    }

    if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      this.#show("trigger");
      return false;
    }

    if (event.key === "Escape" && this.open) {
      event.preventDefault();
      this.#hide("keyboard");
      return false;
    }

    // Let every other key (Tab, ...) keep its default action.
    return true;
  }

  /**
   * Dismisses the popup when Escape is pressed from anywhere inside the calendar and returns
   * focus to the trigger. A handled Escape is stopped so it does not also close an ancestor
   * dialog; Escape while closed and every other key are left alone.
   */
  public handlePanelKeydown(event: KeyboardEvent): boolean {
    if (event.key === "Escape" && this.open) {
      event.preventDefault();
      event.stopPropagation();
      this.#hide("keyboard");
      (this.shadowRoot?.getElementById(this.triggerId) as HTMLButtonElement | null)?.focus();
      return false;
    }

    return true;
  }

  /** The picker emits its own `input`; keep the calendar's composed one from escaping the shadow root. */
  public handleCalendarInput(event: Event): true {
    event.stopPropagation();
    return true;
  }

  public handleCalendarChange(event: CustomEvent<{ start?: string; end?: string }>): void {
    event.stopPropagation();
    if (this.disabled) {
      return;
    }
    const start = event.detail?.start ?? "";
    const end = event.detail?.end ?? "";
    if (start === this.start && end === this.end) {
      return;
    }
    this.start = start;
    this.end = end;
    // The detail reads as the properties do, an empty date as "".
    this.$emit("input", { start: this.start, end: this.end });
    this.$emit("change", { start: this.start, end: this.end });

    if (this.start && this.end) {
      this.#hide("selection");
      (this.shadowRoot?.getElementById(this.triggerId) as HTMLButtonElement | null)?.focus();
    }
  }

  public checkValidity(): boolean {
    if (this.invalid) {
      return false;
    }

    if (this.required && (!this.start || !this.end)) {
      return false;
    }

    if (this.start && this.end && this.start > this.end) {
      return false;
    }

    return true;
  }

  private get panelElement(): HTMLElement | null {
    return this.shadowRoot?.querySelector(".panel") as HTMLElement | null;
  }

  private get calendarElement(): VioletCalendar | null {
    return this.shadowRoot?.querySelector("violet-calendar") as VioletCalendar | null;
  }

  #positionPanel(): void {
    const panel = this.panelElement;
    const trigger = this.shadowRoot?.querySelector(".trigger") as HTMLElement | null;
    if (!panel || !trigger) {
      return;
    }

    const rect = trigger.getBoundingClientRect();
    const inlineSize = Math.max(rect.width, 320);
    panel.style.inlineSize = `${inlineSize}px`;
    panel.style.left = `${Math.max(4, Math.min(rect.left, window.innerWidth - inlineSize - 4))}px`;
    panel.style.top = `${Math.max(4, Math.min(rect.bottom + 4, window.innerHeight - 360))}px`;
  }
}

attr({ mode: "boolean" })(VioletDateRangePicker.prototype, "open");
attr(VioletDateRangePicker.prototype, "label");
attr({ attribute: "supporting-text" })(VioletDateRangePicker.prototype, "supportingText");
attr({ attribute: "error-text" })(VioletDateRangePicker.prototype, "errorText");
attr(VioletDateRangePicker.prototype, "start");
attr(VioletDateRangePicker.prototype, "end");
attr(VioletDateRangePicker.prototype, "min");
attr(VioletDateRangePicker.prototype, "max");
attr(VioletDateRangePicker.prototype, "locale");
attr({ mode: "boolean" })(VioletDateRangePicker.prototype, "required");
attr({ mode: "boolean" })(VioletDateRangePicker.prototype, "disabled");
attr({ mode: "boolean" })(VioletDateRangePicker.prototype, "invalid");
installControlDensity(VioletDateRangePicker.prototype);

/** The FAST definition of `<violet-date-range-picker>`; `defineVioletDateRangePicker` in `./violet-date-range-picker.define` registers it. */
export const violetDateRangePickerDefinition = {
  name: "violet-date-range-picker",
  template,
  styles,
  shadowOptions: {
    delegatesFocus: true,
  },
} satisfies PartialFASTElementDefinition;

/** The FAST extensions `<violet-date-range-picker>` is defined with. */
export const violetDateRangePickerExtensions: FASTElementExtension[] = controlDensityExtensions;
