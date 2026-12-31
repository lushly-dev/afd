import type { ViewTemplate } from "@lushly-dev/fast-element";
import {
  attr,
  css,
  FASTElement,
  html,
  type PartialFASTElementDefinition,
} from "@lushly-dev/fast-element";
import { hiddenStyles } from "../shared/hidden-styles";
import { resolveVioletIcon } from "./icon-registry";

const fallbackSvg =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M5 5L19 19"/><path d="M19 5L5 19"/></svg>';
const iconTemplateCache = new Map<string, ViewTemplate>();

function getIconTemplate(svg: string): ViewTemplate {
  let template = iconTemplateCache.get(svg);

  if (!template) {
    template = html`${html.partial(svg)}`;
    iconTemplateCache.set(svg, template);
  }

  return template;
}

const template = html<VioletIcon>`<span class="glyph" part="glyph"
    role="${(x) => (x.decorative ? "presentation" : "img")}"
    aria-label="${(x) => (x.decorative ? null : x.label || x.icon)}"
    aria-hidden="${(x) => x.decorative}">${(x) => getIconTemplate(resolveVioletIcon(x.icon)?.svg ?? fallbackSvg)}</span>`;

/**
 * Violet reusable icon primitive.
 *
 * @summary Token-driven icon renderer backed by the registered Violet icon registry.
 * @csspart glyph - Inline wrapper containing the rendered SVG.
 */
export class VioletIcon extends FASTElement {
  /**
   * Registry name for the icon, using source-prefixed ids such as system/search.
   */
  declare public icon: string;

  /**
   * Optional accessible label when the icon is not decorative.
   */
  declare public label: string;

  /**
   * Marks the icon decorative when it should be hidden from assistive technology.
   */
  declare public decorative: boolean;

  public constructor() {
    super();
    this.icon = "system/search";
    this.label = "";
    this.decorative = false;
  }
}

attr(VioletIcon.prototype, "icon");
attr(VioletIcon.prototype, "label");
attr({ mode: "boolean" })(VioletIcon.prototype, "decorative");

/** The FAST definition of `<violet-icon>`; `defineVioletIcon` in `./violet-icon.define` registers it. */
export const violetIconDefinition = {
  name: "violet-icon",
  template,
  styles: css`
    ${hiddenStyles}

    :host {
        inline-size: var(--violet-icon-size, 1em);
        block-size: var(--violet-icon-size, 1em);
        aspect-ratio: 1;
        flex: none;
    }

    :host,
    .glyph {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        color: inherit;
    }

    .glyph,
    .glyph svg {
        inline-size: 100%;
        block-size: 100%;
    }

    .glyph svg {
        display: block;
    }
`,
} satisfies PartialFASTElementDefinition;
