/**
 * Shared step-snapping, limit-clamping, and tick-mark calculations for
 * `violet-slider` and `violet-range-slider`.
 */

function decimalPlaces(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }

  const text = value.toString().toLowerCase();
  const [coefficient = "", exponentPart] = text.split("e");
  const exponent = exponentPart ? Number.parseInt(exponentPart, 10) : 0;
  const fraction = coefficient.split(".")[1] ?? "";
  return Math.max(0, fraction.length - exponent);
}

function roundToPrecision(value: number, precision: number): number {
  const rounded = precision >= 0 && precision <= 100 ? Number(value.toFixed(precision)) : value;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function stepValueAt(min: number, step: number, index: number, precision: number): number {
  return roundToPrecision(min + index * step, precision);
}

/**
 * Parses a slider `step` attribute to match HTML `<input type="range">`:
 * `"any"` (case-insensitive) disables stepping (`null`), while missing, invalid,
 * or non-positive values fall back to the default step `1`.
 */
export function parseSliderStep(rawStep: string | null | undefined): number | null {
  if (typeof rawStep === "string" && rawStep.trim().toLowerCase() === "any") {
    return null;
  }
  const parsed = Number.parseFloat(rawStep ?? "");
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

/**
 * Effective upper bound matching HTML `<input type="range">`, where a `max`
 * below `min` collapses the range to `min`.
 */
export function effectiveSliderMax(min: number, max: number): number {
  return Math.max(min, max);
}

/**
 * Largest whole step index `k >= 0` whose stepped value does not exceed `effectiveSliderMax(min, max)`.
 */
export function maxSliderStepIndex(min: number, max: number, step: number): number {
  const upper = effectiveSliderMax(min, max);
  if (!Number.isFinite(min) || !Number.isFinite(upper) || !Number.isFinite(step) || step <= 0) {
    return 0;
  }

  const range = upper - min;
  if (range <= 0) {
    return 0;
  }

  const precision = Math.max(decimalPlaces(min), decimalPlaces(step));
  let count = Math.floor(range / step);
  if (!Number.isFinite(count) || count < 0) {
    return 0;
  }

  // Binary floating-point division can sit just below an exact multiple (e.g. 0.3 / 0.1)
  // or slightly above it; verify the boundary against the rounded step value.
  if (count < Number.MAX_SAFE_INTEGER && stepValueAt(min, step, count + 1, precision) <= upper) {
    count += 1;
  } else if (count > 0 && stepValueAt(min, step, count, precision) > upper) {
    count -= 1;
  }

  return count;
}

/**
 * Clamps `rawValue` to `[min, effectiveSliderMax(min, max)]` and snaps it to the nearest
 * reachable step from `min` that stays within those limits (ties round upward, matching
 * HTML `<input type="range">`). Pass `step = null` for `step="any"`. Idempotent when run twice.
 */
export function normalizeSliderValue(
  rawValue: string,
  min: number,
  max: number,
  step: number | null,
): string {
  const upper = effectiveSliderMax(min, max);
  const parsed = Number.parseFloat(rawValue);
  const fallback = Number.isFinite(parsed) ? parsed : min;
  const clamped = Math.min(upper, Math.max(min, fallback));

  if (step === null) {
    return String(Object.is(clamped, -0) ? 0 : clamped);
  }

  const effectiveStep = Number.isFinite(step) && step > 0 ? step : 1;
  const maxIndex = maxSliderStepIndex(min, upper, effectiveStep);
  const precision = Math.max(decimalPlaces(min), decimalPlaces(effectiveStep));
  let lowIndex = Math.min(maxIndex, Math.max(0, Math.floor((clamped - min) / effectiveStep)));
  if (lowIndex < maxIndex && stepValueAt(min, effectiveStep, lowIndex + 1, precision) <= clamped) {
    lowIndex += 1;
  } else if (lowIndex > 0 && stepValueAt(min, effectiveStep, lowIndex, precision) > clamped) {
    lowIndex -= 1;
  }

  const lowValue = stepValueAt(min, effectiveStep, lowIndex, precision);
  if (lowIndex === maxIndex) {
    return String(lowValue);
  }

  const highValue = stepValueAt(min, effectiveStep, lowIndex + 1, precision);
  const distancePrecision = Math.max(precision, decimalPlaces(clamped));
  const distanceToLow = roundToPrecision(clamped - lowValue, distancePrecision);
  const distanceToHigh = roundToPrecision(highValue - clamped, distancePrecision);
  return String(distanceToHigh <= distanceToLow ? highValue : lowValue);
}

/**
 * Builds the `linear-gradient` tick image for the reachable steps in `[min, max]`,
 * or `""` when the range is continuous (`step = null`) or has fewer than 2 or more than 50 step intervals.
 */
export function buildSliderTickImage(
  min: number,
  max: number,
  step: number | null,
  orientation: "horizontal" | "vertical",
): string {
  if (step === null) {
    return "";
  }

  const range = max - min;
  const effectiveStep = Number.isFinite(step) && step > 0 ? step : 1;
  if (!Number.isFinite(range) || range <= 0) {
    return "";
  }

  const count = maxSliderStepIndex(min, max, effectiveStep);
  if (count < 2 || count > 50) {
    return "";
  }

  const precision = Math.max(decimalPlaces(min), decimalPlaces(effectiveStep));
  const stops: string[] = [];
  for (let i = 0; i <= count; i++) {
    const value = stepValueAt(min, effectiveStep, i, precision);
    const pct = ((value - min) / range) * 100;
    if (i === 0) {
      stops.push(`var(--_tick-color) 0`, `var(--_tick-color) 1px`, `transparent 1px`);
    } else if (value >= max || pct >= 100) {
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

  const dir = orientation === "vertical" ? "to top" : "to right";
  return `linear-gradient(${dir}, ${stops.join(", ")})`;
}

function syncRangeAttribute(
  input: HTMLInputElement,
  name: "min" | "max" | "step",
  value: string | null | undefined,
): void {
  if (value == null) {
    if (input.hasAttribute(name)) {
      input.removeAttribute(name);
    }
  } else if (input.getAttribute(name) !== value) {
    input.setAttribute(name, value);
  }
}

/**
 * Keeps the shadow `<input type="range">` limits in sync before writing `input.value`,
 * so synchronous property updates never clamp against stale bounds.
 */
export function syncRangeInputLimits(
  input: HTMLInputElement,
  min: string | null | undefined,
  max: string | null | undefined,
  step: string | null | undefined,
): void {
  syncRangeAttribute(input, "min", min);
  syncRangeAttribute(input, "max", max);
  syncRangeAttribute(input, "step", step);
}
