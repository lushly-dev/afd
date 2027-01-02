import {
  attr,
  css,
  FASTElement,
  html,
  observable,
  type PartialFASTElementDefinition,
  repeat,
} from "@lushly-dev/fast-element";
import {
  addDays,
  addMonths,
  addYears,
  buildMonthGrid,
  clampDate,
  compareIsoDates,
  daysInMonth,
  formatIsoDate,
  getMonthLabel,
  getWeekdayLabels,
  parseIsoDate,
  resolveWeekStart,
  type VioletCalendarCell,
} from "../date-time/violet-date-utils";
import { logicalArrowKey } from "../foundations/violet-direction";
import { disabledContentStyles, disabledStyles } from "../shared/disabled-styles";
import { violetSurfaceTokenDefaults } from "../theme/violet-token-defaults";

export type VioletCalendarSelectionMode = "single" | "range";

const styles = css`
    ${violetSurfaceTokenDefaults}

    :host {
        display: grid;
        inline-size: min(100%, var(--violet-calendar-inline-size, 18rem));
        color: var(--_text-primary);
        --_calendar-radius: var(--_radius-lg);
        --_calendar-background: var(--violet-calendar-background, var(--_surface-card));
        --_calendar-shadow: var(--violet-calendar-shadow, var(--_shadow-card));
        --_calendar-cell-size: clamp(2rem, 6vw, 2.25rem);
        --_calendar-accent: var(--violet-color-control-selected-foreground, #1b5f80);
        --_calendar-accent-soft: color-mix(in srgb, var(--_calendar-accent) 16%, transparent);
        --_calendar-selected-background: var(--violet-color-control-selected-background, #c0daeb);
        --_calendar-selected-border: var(--violet-color-control-selected-border, rgba(27, 95, 128, 0.5));
    }

    .root {
        display: grid;
        gap: var(--_space-md);
        padding: var(--_space-md);
        /* The shadow is the edge. The border is kept, clear, for forced colours. */
        border: 1px solid transparent;
        border-radius: var(--_calendar-radius);
        background: var(--_calendar-background);
        box-shadow: var(--_calendar-shadow);
    }

    .header {
        display: grid;
        grid-template-columns: auto minmax(0, 1fr) auto;
        align-items: center;
        gap: var(--_space-sm);
    }

    .heading {
        justify-self: center;
        font-size: var(--_body-size);
        font-weight: 500;
        line-height: var(--_body-line);
    }

    .nav {
        box-sizing: border-box;
        display: inline-grid;
        place-items: center;
        inline-size: var(--_calendar-cell-size);
        block-size: var(--_calendar-cell-size);
        border: 1px solid transparent;
        border-radius: var(--_radius-md);
        background: transparent;
        color: inherit;
        font: inherit;
        cursor: pointer;
        transition:
            border-color var(--_duration-fast) var(--_easing-standard),
            background-color var(--_duration-fast) var(--_easing-standard);
    }

    .nav:hover:not(:disabled) {
        background: var(--_surface-hover);
    }

    .weekday-row,
    .week {
        display: grid;
        grid-template-columns: repeat(7, minmax(0, 1fr));
        gap: 2px;
    }

    .weekday {
        display: grid;
        place-items: center;
        block-size: calc(var(--_calendar-cell-size) * 0.75);
        color: var(--_text-muted);
        font-size: var(--_caption-size);
        line-height: var(--_caption-line);
    }

    .day-cell {
        display: grid;
    }

    .day-cell.range {
        background: var(--_calendar-accent-soft);
    }

    .day-button {
        box-sizing: border-box;
        display: inline-grid;
        place-items: center;
        inline-size: 100%;
        block-size: var(--_calendar-cell-size);
        padding: 0;
        border: 1px solid transparent;
        border-radius: var(--_radius-md);
        background: transparent;
        color: inherit;
        cursor: pointer;
        font: inherit;
        font-size: var(--_body-size);
        font-variant-numeric: tabular-nums;
        line-height: 1;
    }

    .day-button.current-month {
        color: var(--_text-primary);
    }

    .day-button.other-month {
        color: var(--_text-muted);
    }

    .day-button:hover:not(:disabled) {
        background: color-mix(in srgb, var(--_calendar-accent) 10%, transparent);
    }

    /* Chosen is ink on the selected fill, as a checked checkbox is. */
    .day-button.selected,
    .day-button.range-start,
    .day-button.range-end {
        background: var(--_calendar-selected-background);
        color: var(--_calendar-accent);
        box-shadow: inset 0 0 0 1px var(--_calendar-selected-border);
        font-weight: 500;
    }

    /* After the chosen day, so a chosen day that has focus still shows its ring. */
    .nav:focus-visible,
    .day-button:focus-visible {
        outline: none;
        border-color: color-mix(in srgb, var(--_focus-ring) 48%, var(--_border-subtle));
        box-shadow: 0 0 0 2px color-mix(in srgb, var(--_focus-ring) 35%, transparent);
    }

    .day-button.today:not(.selected):not(.range-start):not(.range-end) {
        border-color: color-mix(in srgb, var(--_calendar-accent) 35%, transparent);
    }

    .nav:disabled,
    .day-button:disabled {
        ${disabledStyles}
        ${disabledContentStyles}
    }

    @media (forced-colors: active) {
        .root,
        .nav,
        .day-button {
            forced-color-adjust: none;
            background: Canvas;
            color: CanvasText;
            border-color: ButtonText;
            box-shadow: none;
        }

        .day-button.selected,
        .day-button.range-start,
        .day-button.range-end {
            background: Highlight;
            color: HighlightText;
            border-color: Highlight;
            box-shadow: none;
        }

        .day-cell.range {
            background: Canvas;
        }
    }
`;

const template = html<VioletCalendar>`
    <div class="root" part="root">
        <div class="header" part="header">
            <button class="nav" part="previous-month" type="button" ?disabled="${(x) => x.disabled}" aria-label="Previous month" @click="${(x) => x.showPreviousMonth()}">
                &lsaquo;
            </button>
            <div class="heading" part="heading" aria-live="polite">${(x) => x.monthLabel}</div>
            <button class="nav" part="next-month" type="button" ?disabled="${(x) => x.disabled}" aria-label="Next month" @click="${(x) => x.showNextMonth()}">
                &rsaquo;
            </button>
        </div>
        <div class="weekday-row" part="weekday-row">
            ${repeat(
              (x) => x.weekdayLabels,
              html<{ short: string; long: string }>`
                    <div class="weekday" part="weekday" abbr="${(x) => x.long}" aria-label="${(x) => x.long}">${(x) => x.short}</div>
                `,
            )}
        </div>
        <div
            class="grid"
            part="grid"
            role="grid"
            aria-label="${(x) => x.monthLabel}"
            @focusin="${(x, c) => x.handleGridFocusIn(c.event)}"
            @click="${(x, c) => x.handleGridClick(c.event)}"
            @keydown="${(x, c) => x.handleGridKeydown(c.event as KeyboardEvent)}"
        >
            ${repeat(
              (x) => x.weeks,
              html<VioletCalendarCell[]>`
                    <div class="week" part="week" role="row">
                        ${repeat(
                          (x) => x,
                          html<VioletCalendarCell>`
                                <div class="${(x) => `day-cell${x.inRange ? " range" : ""}`}" part="day-cell" role="gridcell" aria-selected="${(x) => String(x.selected)}">
                                    <button
                                        class="${(x) =>
                                          [
                                            "day-button",
                                            x.currentMonth ? "current-month" : "other-month",
                                            x.selected ? "selected" : "",
                                            x.rangeStart ? "range-start" : "",
                                            x.rangeEnd ? "range-end" : "",
                                            x.today ? "today" : "",
                                          ]
                                            .filter(Boolean)
                                            .join(" ")}"
                                        part="day-button"
                                        type="button"
                                        data-date="${(x) => x.iso}"
                                        tabindex="${(x) => String(x.tabIndex)}"
                                        ?disabled="${(x) => x.disabled}"
                                        aria-label="${(x) => x.label}"
                                    >
                                        ${(x) => x.day}
                                    </button>
                                </div>
                            `,
                        )}
                    </div>
                `,
            )}
        </div>
    </div>
`;

/**
 * Calendar grid primitive for date and range selection.
 *
 * @summary Locale-aware month calendar with keyboard navigation and single/range selection support.
 * @fires input - Emitted when a person's pick changes the selection. Detail: `{ value }` or `{ start, end }`, read as the properties are (an empty end is `""`).
 * @fires change - Emitted with `input`, with the same detail; picking the chosen day again emits neither.
 * @fires pick - Emitted for every day a person picks, the chosen one included. Detail: `{ date }`. Not composed.
 * @csspart root - Calendar surface wrapper.
 * @csspart header - Header row with title and nav buttons.
 * @csspart previous-month - Previous month navigation button.
 * @csspart next-month - Next month navigation button.
 * @csspart heading - Visible month and year label.
 * @csspart weekday-row - Weekday header row.
 * @csspart weekday - Weekday header cell.
 * @csspart grid - Calendar grid wrapper.
 * @csspart week - One calendar week row.
 * @csspart day-cell - Grid cell wrapper for a day.
 * @csspart day-button - Interactive day button.
 */
export class VioletCalendar extends FASTElement {
  declare public monthDate: Date;
  declare public focusedDate: string;
  declare public weekStartDay: number;

  declare public selectionMode: VioletCalendarSelectionMode;
  declare public locale: string;
  declare public value: string;
  declare public start: string;
  declare public end: string;
  declare public min: string;
  declare public max: string;
  declare public disabled: boolean;
  declare public disabledDates: ((iso: string) => boolean) | null;

  public constructor() {
    super();
    const today = new Date();
    this.monthDate = new Date(today.getFullYear(), today.getMonth(), 1, 12, 0, 0, 0);
    this.focusedDate = formatIsoDate(
      new Date(today.getFullYear(), today.getMonth(), today.getDate(), 12, 0, 0, 0),
    );
    this.locale = "";
    this.selectionMode = "single";
    this.value = "";
    this.start = "";
    this.end = "";
    this.min = "";
    this.max = "";
    this.disabled = false;
    this.disabledDates = null;
    this.weekStartDay = -1;
  }

  public connectedCallback(): void {
    super.connectedCallback();
    this.#syncMonthFromValue();
    this.#syncFocusedDate();
  }

  public get resolvedLocale(): string {
    return this.locale || document.documentElement.lang || navigator.language || "en-US";
  }

  public get resolvedWeekStartDay(): number {
    return resolveWeekStart(
      this.resolvedLocale,
      this.weekStartDay >= 0 ? this.weekStartDay : undefined,
    );
  }

  public get weekdayLabels(): Array<{ short: string; long: string }> {
    return getWeekdayLabels(this.resolvedLocale, this.resolvedWeekStartDay);
  }

  public get monthLabel(): string {
    return getMonthLabel(this.resolvedLocale, this.monthDate);
  }

  public get weeks(): VioletCalendarCell[][] {
    return buildMonthGrid({
      locale: this.resolvedLocale,
      monthDate: this.monthDate,
      weekStartDay: this.resolvedWeekStartDay,
      value: this.selectionMode === "single" ? this.value : "",
      start: this.selectionMode === "range" ? this.start : "",
      end: this.selectionMode === "range" ? this.end : "",
      focused: this.focusedDate,
      min: this.min,
      max: this.max,
      disabledDate: this.disabled ? () => true : this.disabledDates,
    });
  }

  public valueChanged(): void {
    if (this.selectionMode === "single") {
      this.#syncMonthFromValue();
      this.#syncFocusedDate();
    }
  }

  public startChanged(): void {
    if (this.selectionMode === "range") {
      this.#syncMonthFromValue();
      this.#syncFocusedDate();
    }
  }

  public endChanged(): void {
    if (this.selectionMode === "range") {
      this.#syncFocusedDate();
    }
  }

  public selectionModeChanged(): void {
    this.#syncMonthFromValue();
    this.#syncFocusedDate();
  }

  public minChanged(): void {
    this.#ensureFocusedDateVisible();
  }

  public maxChanged(): void {
    this.#ensureFocusedDateVisible();
  }

  public disabledDatesChanged(): void {
    this.#ensureFocusedDateVisible();
  }

  public localeChanged(): void {
    this.$emit("locale-change", { locale: this.resolvedLocale });
  }

  public showPreviousMonth(): void {
    this.monthDate = addMonths(this.monthDate, -1);
    this.#ensureFocusedDateVisible();
  }

  public showNextMonth(): void {
    this.monthDate = addMonths(this.monthDate, 1);
    this.#ensureFocusedDateVisible();
  }

  public handleDayFocus(iso: string): void {
    this.focusedDate = iso;
  }

  public handleDayFocusEvent(event: Event): void {
    const target = event.currentTarget as HTMLElement | null;
    const iso = target?.getAttribute("data-date") ?? "";
    if (iso) {
      this.handleDayFocus(iso);
    }
  }

  public handleGridFocusIn(event: Event): void {
    const target = event.target as HTMLElement | null;
    const iso = target?.closest("[data-date]")?.getAttribute("data-date") ?? "";
    if (iso) {
      this.handleDayFocus(iso);
    }
  }

  public handleDaySelect(iso: string): void {
    if (this.disabled || this.#isDisabledDate(iso)) {
      return;
    }

    this.focusedDate = iso;
    if (this.selectionMode === "range") {
      const previous = `${this.start}\u0000${this.end}`;
      if (!this.start || (this.start && this.end)) {
        this.start = iso;
        this.end = "";
      } else if (compareIsoDates(iso, this.start) < 0) {
        this.start = iso;
        this.end = "";
      } else {
        this.end = iso;
      }

      // The detail reads as the properties do, an empty end as "".
      if (`${this.start}\u0000${this.end}` !== previous) {
        this.$emit("input", { start: this.start, end: this.end });
        this.$emit("change", { start: this.start, end: this.end });
      }
    } else if (this.value !== iso) {
      this.value = iso;
      this.$emit("input", { value: this.value });
      this.$emit("change", { value: this.value });
    }
    // Every pick, the chosen day again included, so a picker can close on it.
    this.$emit("pick", { date: iso }, { composed: false });
  }

  public handleDaySelectEvent(event: Event): void {
    const target = event.currentTarget as HTMLElement | null;
    const iso = target?.getAttribute("data-date") ?? "";
    if (iso) {
      this.handleDaySelect(iso);
    }
  }

  public handleGridClick(event: Event): void {
    const target = event.target as HTMLElement | null;
    const iso = target?.closest("[data-date]")?.getAttribute("data-date") ?? "";
    if (iso) {
      this.handleDaySelect(iso);
    }
  }

  public handleGridKeydown(event: KeyboardEvent): boolean {
    if (this.disabled) {
      return true;
    }

    const current =
      parseIsoDate(this.focusedDate) ??
      parseIsoDate(this.value) ??
      parseIsoDate(this.start) ??
      new Date();
    let next: Date | null = null;
    let stepDays = 0;

    switch (logicalArrowKey(event.key, this)) {
      case "ArrowLeft":
        next = addDays(current, -1);
        stepDays = -1;
        break;
      case "ArrowRight":
        next = addDays(current, 1);
        stepDays = 1;
        break;
      case "ArrowUp":
        next = addDays(current, -7);
        stepDays = -7;
        break;
      case "ArrowDown":
        next = addDays(current, 7);
        stepDays = 7;
        break;
      case "Home":
        next = addDays(current, -((current.getDay() - this.resolvedWeekStartDay + 7) % 7));
        stepDays = 1;
        break;
      case "End":
        next = addDays(current, 6 - ((current.getDay() - this.resolvedWeekStartDay + 7) % 7));
        stepDays = -1;
        break;
      case "PageUp":
        next = event.shiftKey ? addYears(current, -1) : addMonths(current, -1);
        break;
      case "PageDown":
        next = event.shiftKey ? addYears(current, 1) : addMonths(current, 1);
        break;
      case "Enter":
      case " ":
        event.preventDefault();
        this.handleDaySelect(this.focusedDate);
        return false;
      default:
        return true;
    }

    event.preventDefault();
    const clamped = clampDate(next ?? current, this.min, this.max);
    const targetIso = this.#resolveKeyboardTarget(clamped, stepDays);
    const targetDate = parseIsoDate(targetIso) ?? clamped;
    this.focusedDate = targetIso;
    this.monthDate = new Date(targetDate.getFullYear(), targetDate.getMonth(), 1, 12, 0, 0, 0);
    requestAnimationFrame(() => this.#focusActiveDay());
    return false;
  }

  #syncMonthFromValue(): void {
    const selected = parseIsoDate(
      this.selectionMode === "range" ? this.start || this.end : this.value,
    );
    if (selected) {
      this.monthDate = new Date(selected.getFullYear(), selected.getMonth(), 1, 12, 0, 0, 0);
    }
  }

  #syncFocusedDate(): void {
    if (!this.monthDate) {
      return;
    }
    const today = new Date();
    const todayIso = formatIsoDate(
      new Date(today.getFullYear(), today.getMonth(), today.getDate(), 12, 0, 0, 0),
    );
    const candidates =
      this.selectionMode === "range"
        ? [this.end, this.start, this.focusedDate, todayIso]
        : [this.value, this.focusedDate, todayIso];
    this.focusedDate = this.#resolveFocusedDate(candidates);
  }

  #ensureFocusedDateVisible(): void {
    if (!this.monthDate) {
      return;
    }
    const firstOfMonth = formatIsoDate(
      new Date(this.monthDate.getFullYear(), this.monthDate.getMonth(), 1, 12, 0, 0, 0),
    );
    this.focusedDate = this.#resolveFocusedDate([this.focusedDate, firstOfMonth]);
  }

  #resolveKeyboardTarget(clamped: Date, stepDays: number): string {
    const clampedIso = formatIsoDate(clamped);
    if (!this.#isDisabledDate(clampedIso)) {
      return clampedIso;
    }

    if (stepDays !== 0) {
      let probe = clamped;
      for (let attempt = 0; attempt < 42; attempt += 1) {
        const stepped = clampDate(addDays(probe, stepDays), this.min, this.max);
        const steppedIso = formatIsoDate(stepped);
        if (steppedIso === formatIsoDate(probe)) {
          break;
        }
        if (!this.#isDisabledDate(steppedIso)) {
          return steppedIso;
        }
        probe = stepped;
      }
      return this.#resolveFocusedDate([this.focusedDate]);
    }

    const targetMonth = new Date(clamped.getFullYear(), clamped.getMonth(), 1, 12, 0, 0, 0);
    const resolved = this.#resolveFocusedDate([clampedIso], targetMonth);
    return this.#isDisabledDate(resolved) ? this.#resolveFocusedDate([this.focusedDate]) : resolved;
  }

  #resolveFocusedDate(candidates: string[], monthDate: Date = this.monthDate): string {
    for (const candidate of candidates) {
      if (candidate && this.#isFocusableInMonth(candidate, monthDate)) {
        return candidate;
      }
    }

    const inMonth = this.#findFirstEnabledDateInMonth(monthDate);
    if (inMonth) {
      return inMonth;
    }

    const inGrid = this.#findFirstEnabledDateInGrid(monthDate);
    if (inGrid) {
      return inGrid;
    }

    return formatIsoDate(new Date(monthDate.getFullYear(), monthDate.getMonth(), 1, 12, 0, 0, 0));
  }

  #isInMonth(iso: string, monthDate: Date): boolean {
    const parsed = parseIsoDate(iso);
    return Boolean(
      parsed &&
        parsed.getFullYear() === monthDate.getFullYear() &&
        parsed.getMonth() === monthDate.getMonth(),
    );
  }

  #isFocusableInMonth(iso: string, monthDate: Date): boolean {
    return this.#isInMonth(iso, monthDate) && !this.#isDisabledDate(iso);
  }

  #findFirstEnabledDateInMonth(monthDate: Date): string | null {
    const year = monthDate.getFullYear();
    const month = monthDate.getMonth();
    const totalDays = daysInMonth(year, month);
    for (let day = 1; day <= totalDays; day += 1) {
      const iso = formatIsoDate(new Date(year, month, day, 12, 0, 0, 0));
      if (!this.#isDisabledDate(iso)) {
        return iso;
      }
    }
    return null;
  }

  #findFirstEnabledDateInGrid(monthDate: Date): string | null {
    const firstOfMonth = new Date(monthDate.getFullYear(), monthDate.getMonth(), 1, 12, 0, 0, 0);
    const weekdayOffset = (firstOfMonth.getDay() - this.resolvedWeekStartDay + 7) % 7;
    const gridStart = addDays(firstOfMonth, -weekdayOffset);
    for (let offset = 0; offset < 42; offset += 1) {
      const iso = formatIsoDate(addDays(gridStart, offset));
      if (!this.#isDisabledDate(iso)) {
        return iso;
      }
    }
    return null;
  }

  #focusActiveDay(): void {
    const button = this.shadowRoot?.querySelector(
      `[data-date="${this.focusedDate}"]`,
    ) as HTMLButtonElement | null;
    button?.focus();
  }

  #isDisabledDate(iso: string): boolean {
    return Boolean(
      (this.min && iso < this.min) || (this.max && iso > this.max) || this.disabledDates?.(iso),
    );
  }
}

observable(VioletCalendar.prototype, "monthDate");
observable(VioletCalendar.prototype, "focusedDate");
observable(VioletCalendar.prototype, "weekStartDay");
observable(VioletCalendar.prototype, "disabledDates");
attr({ attribute: "selection-mode" })(VioletCalendar.prototype, "selectionMode");
attr(VioletCalendar.prototype, "locale");
attr(VioletCalendar.prototype, "value");
attr(VioletCalendar.prototype, "start");
attr(VioletCalendar.prototype, "end");
attr(VioletCalendar.prototype, "min");
attr(VioletCalendar.prototype, "max");
attr({ mode: "boolean" })(VioletCalendar.prototype, "disabled");

/** The FAST definition of `<violet-calendar>`; `defineVioletCalendar` in `./violet-calendar.define` registers it. */
export const violetCalendarDefinition = {
  name: "violet-calendar",
  template,
  styles,
} satisfies PartialFASTElementDefinition;
