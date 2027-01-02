import {
  attr,
  css,
  FASTElement,
  html,
  type PartialFASTElementDefinition,
} from "@lushly-dev/fast-element";

import { colorValueConverter, normalizeHexColor } from "../color-picker/violet-color-utils";
import { violetSurfaceTokenDefaults } from "../theme/violet-token-defaults";

export type VioletColorSwatchShape = "square" | "circle";
/**
 * Swatch size on the T-shirt scale: `sm`, `md` (default) or `lg`.
 *
 * `compact`, `natural` and `comfortable` are deprecated spellings kept for compatibility (#5311).
 * They render as `sm`, `md` and `lg` respectively and are read and reflected as written.
 */
export type VioletColorSwatchSize = "sm" | "md" | "lg" | "compact" | "natural" | "comfortable";

const styles = css`
    ${violetSurfaceTokenDefaults}

    :host {
        display: inline-grid;
        color: inherit;
    }

    :host([size="sm"]),
    :host([size="compact"]) {
        --_swatch-size: 1rem;
    }

    :host([size="md"]),
    :host([size="natural"]) {
        --_swatch-size: 1.25rem;
    }

    :host([size="lg"]),
    :host([size="comfortable"]) {
        --_swatch-size: 1.5rem;
    }

    .swatch {
        position: relative;
        inline-size: var(--_swatch-size, 1.25rem);
        block-size: var(--_swatch-size, 1.25rem);
        border: 1px solid var(--_border-subtle);
        border-radius: var(--_radius-md);
        box-shadow: inset 0 0 0 1px color-mix(in srgb, white 24%, transparent);
        overflow: hidden;
        background:
            linear-gradient(var(--_swatch-color, transparent), var(--_swatch-color, transparent)),
            linear-gradient(45deg, color-mix(in srgb, var(--_text-primary) 6%, transparent) 25%, transparent 25%, transparent 75%, color-mix(in srgb, var(--_text-primary) 6%, transparent) 75%),
            linear-gradient(45deg, color-mix(in srgb, var(--_text-primary) 6%, transparent) 25%, transparent 25%, transparent 75%, color-mix(in srgb, var(--_text-primary) 6%, transparent) 75%);
        background-position:
            0 0,
            0 0,
            0.375rem 0.375rem;
        background-size:
            auto,
            0.75rem 0.75rem,
            0.75rem 0.75rem;
    }

    :host([shape="circle"]) .swatch {
        border-radius: var(--_radius-round);
    }

    /*
     * Forced colours remove backgrounds, which here are the value itself, so the swatch opts out.
     * The value lies over the checkerboard, so only a missing one shows it, and the edge takes the
     * text colour, so a swatch that matches the page still shows.
     */
    @media (forced-colors: active) {
        .swatch {
            forced-color-adjust: none;
            border-color: CanvasText;
            box-shadow: none;
            background:
                linear-gradient(var(--_swatch-color), var(--_swatch-color)),
                repeating-conic-gradient(color-mix(in srgb, CanvasText 50%, Canvas) 0% 25%, Canvas 0% 50%) 50% / 0.5rem 0.5rem;
        }
    }
`;

const template = html<VioletColorSwatch>`
    <span
        class="swatch"
        part="swatch"
        role="${(x) => (x.decorative ? "presentation" : "img")}"
        aria-label="${(x) => (x.decorative ? null : x.ariaLabel)}"
        style="${(x) => `--_swatch-color: ${x.normalizedValue || "transparent"};`}"
    ></span>
`;

/**
 * Small reusable color preview swatch.
 *
 * @summary Token-driven color sample used by the Violet color picker and color-adjacent surfaces.
 * @csspart swatch - The rendered swatch surface.
 */
export class VioletColorSwatch extends FASTElement {
  declare public value: string;
  declare public label: string;
  declare public decorative: boolean;
  declare public shape: VioletColorSwatchShape;
  /**
   * Swatch size: `sm`, `md` (default) or `lg`. The deprecated `compact`, `natural` and
   * `comfortable` render as `sm`, `md` and `lg`.
   */
  declare public size: VioletColorSwatchSize;

  public constructor() {
    super();
    this.value = "";
    this.label = "";
    this.decorative = false;
    this.shape = "square";
    this.size = "md";
  }

  public get normalizedValue(): string {
    return normalizeHexColor(this.value) ?? "";
  }

  public get ariaLabel(): string {
    return this.label || this.normalizedValue || "No color selected";
  }
}

attr({ converter: colorValueConverter })(VioletColorSwatch.prototype, "value");
attr(VioletColorSwatch.prototype, "label");
attr({ mode: "boolean" })(VioletColorSwatch.prototype, "decorative");
attr(VioletColorSwatch.prototype, "shape");
attr(VioletColorSwatch.prototype, "size");

/** The FAST definition of `<violet-color-swatch>`; `defineVioletColorSwatch` in `./violet-color-swatch.define` registers it. */
export const violetColorSwatchDefinition = {
  name: "violet-color-swatch",
  template,
  styles,
} satisfies PartialFASTElementDefinition;
