import {
  attr,
  css,
  FASTElement,
  html,
  type PartialFASTElementDefinition,
} from "@lushly-dev/fast-element";
import { hiddenStyles } from "../shared/hidden-styles";

import {
  VIOLET_THEME_PRESET_ATTRIBUTE,
  VIOLET_THEME_ROOT_ATTRIBUTE,
  type VioletThemePreset,
} from "./violet-theme-css";
import { isShadowRoot } from "./violet-theme-nodes";
import {
  getVioletThemeDefaultPreset,
  getVioletThemePresets,
  installVioletTheme,
  isVioletThemePreset,
} from "./violet-theme-runtime";

const styles = css`
    ${hiddenStyles}

    :host {
        display: contents;
    }
`;

const template = html<VioletTheme>`
    <slot></slot>
`;

const presetUpdated = new WeakSet<VioletTheme>();

/**
 * Violet optional scoped theme host.
 *
 * @summary Applies the shared Violet runtime token layer to a subtree without requiring a global provider wrapper.
 * @slot - Descendant content that should inherit Violet token values from this scope.
 */
export class VioletTheme extends FASTElement {
  /**
   * Selects which preset of the installed Violet theme set this scoped host exposes. Any name the
   * set has works; the built-in set has light, dark, high-contrast and high-contrast-dark.
   */
  @attr
  declare public preset: VioletThemePreset;

  public connectedCallback(): void {
    super.connectedCallback();
    const rootNode = this.getRootNode();
    installVioletTheme(isShadowRoot(rootNode) ? rootNode : this.ownerDocument);
    this.setAttribute(VIOLET_THEME_ROOT_ATTRIBUTE, "");
    this.applyPreset();
  }

  public presetChanged(): void {
    presetUpdated.add(this);
    if (!this.$fastController.isConnected) {
      return;
    }

    this.applyPreset();
  }

  /**
   * Writes the preset as given: a name the installed set lacks is kept, not mapped to the default,
   * so it applies as soon as a set that has it is installed, and a warning names the known ones.
   */
  private applyPreset(): void {
    // Prefer the property over the attribute when defined or after a preset change: FAST's @attr
    // setter invokes presetChanged() synchronously before queued attribute reflection runs.
    const selected =
      presetUpdated.has(this) || this.preset !== undefined
        ? this.preset
        : this.getAttribute("preset");
    const preset = selected || getVioletThemeDefaultPreset();
    if (!isVioletThemePreset(preset)) {
      console.warn(
        `violet-theme: the preset '${preset}' is not in the installed theme set (${getVioletThemePresets().join(", ")})`,
      );
    }
    this.setAttribute(VIOLET_THEME_PRESET_ATTRIBUTE, preset);
  }
}

/** The FAST definition of `<violet-theme>`; `defineVioletTheme` in `./violet-theme.define` registers it. */
export const violetThemeDefinition = {
  name: "violet-theme",
  template,
  styles,
} satisfies PartialFASTElementDefinition;
