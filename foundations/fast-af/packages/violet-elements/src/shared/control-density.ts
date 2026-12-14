import {
  css,
  type ElementStyles,
  FASTElement,
  type FASTElementExtension,
  Observable,
} from "@lushly-dev/fast-element";

import { observeAttribute, reflectStringAttribute } from "../listbox/violet-selection-helpers";

export type VioletControlDensity = "compact" | "natural" | "comfortable";

const VALID_DENSITIES = new Set<string>(["compact", "natural", "comfortable"]);

export function isControlDensity(value: unknown): value is VioletControlDensity {
  return typeof value === "string" && VALID_DENSITIES.has(value);
}

/**
 * Shared density token rules for field-based picker and upload controls.
 *
 * Legacy `size="compact|natural|comfortable"` rules are declared first so an explicit
 * `density` attribute always takes precedence when both attributes are present.
 */
export const violetControlDensityStyles: ElementStyles = css`
    :host([size="compact"]) {
        --violet-target-size: var(--violet-size-target-compact, 24px);
        --violet-control-label-size: calc(var(--violet-type-label-size, 13px) - 1px);
        --violet-control-body-size: calc(var(--violet-type-body-size, 14px) - 1px);
        --violet-control-caption-size: calc(var(--violet-type-caption-size, 12px) - 1px);
    }

    :host([size="natural"]) {
        --violet-target-size: var(--violet-size-target-natural, 32px);
        --violet-control-label-size: var(--violet-type-label-size, 13px);
        --violet-control-body-size: var(--violet-type-body-size, 14px);
        --violet-control-caption-size: var(--violet-type-caption-size, 12px);
    }

    :host([size="comfortable"]) {
        --violet-target-size: var(--violet-size-target-comfortable, 44px);
        --violet-control-label-size: var(--violet-type-label-size, 13px);
        --violet-control-body-size: var(--violet-type-body-size, 14px);
        --violet-control-caption-size: var(--violet-type-caption-size, 12px);
    }

    :host([density="compact"]) {
        --violet-target-size: var(--violet-size-target-compact, 24px);
        --violet-control-label-size: calc(var(--violet-type-label-size, 13px) - 1px);
        --violet-control-body-size: calc(var(--violet-type-body-size, 14px) - 1px);
        --violet-control-caption-size: calc(var(--violet-type-caption-size, 12px) - 1px);
    }

    :host([density="natural"]) {
        --violet-target-size: var(--violet-size-target-natural, 32px);
        --violet-control-label-size: var(--violet-type-label-size, 13px);
        --violet-control-body-size: var(--violet-type-body-size, 14px);
        --violet-control-caption-size: var(--violet-type-caption-size, 12px);
    }

    :host([density="comfortable"]) {
        --violet-target-size: var(--violet-size-target-comfortable, 44px);
        --violet-control-label-size: var(--violet-type-label-size, 13px);
        --violet-control-body-size: var(--violet-type-body-size, 14px);
        --violet-control-caption-size: var(--violet-type-caption-size, 12px);
    }
`;

interface ControlDensityState {
  density: string | null | undefined;
  size: string | null | undefined;
  reflectingDensity: boolean;
  reflectingSize: boolean;
}

const densityStates = new WeakMap<HTMLElement, ControlDensityState>();

function stateOf(element: HTMLElement): ControlDensityState {
  let state = densityStates.get(element);
  if (!state) {
    state = {
      density: undefined,
      size: undefined,
      reflectingDensity: false,
      reflectingSize: false,
    };
    densityStates.set(element, state);
  }
  return state;
}

function readRawAttribute(
  element: HTMLElement,
  stateValue: string | null | undefined,
  attributeName: "density" | "size",
): string | null {
  return stateValue !== undefined ? stateValue : element.getAttribute(attributeName);
}

function resolveDensityValues(
  rawDensity: string | null | undefined,
  rawSize: string | null | undefined,
): VioletControlDensity {
  if (isControlDensity(rawDensity)) {
    return rawDensity;
  }
  if (isControlDensity(rawSize)) {
    return rawSize;
  }
  return "natural";
}

function resolveDensity(element: HTMLElement): VioletControlDensity {
  const state = stateOf(element);
  return resolveDensityValues(
    readRawAttribute(element, state.density, "density"),
    readRawAttribute(element, state.size, "size"),
  );
}

function notifyDensityChange(element: HTMLElement): void {
  Observable.notify(element, "density");
  Observable.notify(element, "size");
}

type AttributeChangedCallback = (
  this: HTMLElement,
  name: string,
  oldValue: string | null,
  newValue: string | null,
) => void;

/**
 * FAST extensions that observe `density` and the deprecated `size` alias on controls using
 * `installControlDensity`.
 */
export const controlDensityExtensions: FASTElementExtension[] = [
  observeAttribute("density"),
  observeAttribute("size"),
];

/**
 * Installs `density` and deprecated `size` alias accessors plus `attributeChangedCallback`
 * handling on a FASTElement prototype.
 *
 * Neither attribute is reflected until explicitly written, so clean markup stays free of
 * redundant attributes and legacy `size="..."` markup is never overridden by a default
 * `density="natural"`. Reading either property tracks both observables and resolves in precedence
 * order: valid `density` -> valid legacy `size` -> `"natural"`.
 */
export function installControlDensity(prototype: object): void {
  const target = prototype as { attributeChangedCallback?: AttributeChangedCallback };
  const originalAttributeChanged =
    target.attributeChangedCallback ??
    (FASTElement.prototype.attributeChangedCallback as AttributeChangedCallback);

  function readEffectiveDensity(this: HTMLElement): VioletControlDensity {
    Observable.track(this, "density");
    Observable.track(this, "size");
    return resolveDensity(this);
  }

  Object.defineProperty(prototype, "density", {
    configurable: true,
    enumerable: true,
    get: readEffectiveDensity,
    set(this: HTMLElement, value: VioletControlDensity | null | undefined): void {
      const state = stateOf(this);
      const previous = resolveDensity(this);
      const normalized = value === null || value === undefined ? null : String(value);
      state.density = normalized;
      state.reflectingDensity = true;
      try {
        reflectStringAttribute(this, "density", normalized);
      } finally {
        state.reflectingDensity = false;
      }
      if (previous !== resolveDensity(this)) {
        notifyDensityChange(this);
      }
    },
  });

  Object.defineProperty(prototype, "size", {
    configurable: true,
    enumerable: true,
    get: readEffectiveDensity,
    set(this: HTMLElement, value: VioletControlDensity | null | undefined): void {
      const state = stateOf(this);
      const previous = resolveDensity(this);
      const normalized = value === null || value === undefined ? null : String(value);
      state.size = normalized;
      state.reflectingSize = true;
      try {
        reflectStringAttribute(this, "size", normalized);
      } finally {
        state.reflectingSize = false;
      }
      if (previous !== resolveDensity(this)) {
        notifyDensityChange(this);
      }
    },
  });

  Object.defineProperty(prototype, "attributeChangedCallback", {
    configurable: true,
    writable: true,
    value(this: HTMLElement, name: string, oldValue: string | null, newValue: string | null): void {
      if (name === "density") {
        const state = stateOf(this);
        if (!state.reflectingDensity) {
          const currentSize = readRawAttribute(this, state.size, "size");
          const previous = resolveDensityValues(oldValue, currentSize);
          state.density = newValue;
          if (previous !== resolveDensityValues(newValue, currentSize)) {
            notifyDensityChange(this);
          }
        }
        return;
      }

      if (name === "size") {
        const state = stateOf(this);
        if (!state.reflectingSize) {
          const currentDensity = readRawAttribute(this, state.density, "density");
          const previous = resolveDensityValues(currentDensity, oldValue);
          state.size = newValue;
          if (previous !== resolveDensityValues(currentDensity, newValue)) {
            notifyDensityChange(this);
          }
        }
        return;
      }

      originalAttributeChanged.call(this, name, oldValue, newValue);
    },
  });
}
