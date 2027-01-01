/// <reference types="vite/client" />
/**
 * @fileoverview What the inspector's browser tests load: the app's real elements, Violet's own
 * controls and Loam's theme.
 */
import themeCss from '@lushly-dev/loam-theme/loam-theme.css?inline';
import '@lushly-dev/violet-elements/badge/define';
import '@lushly-dev/violet-elements/button/define';
import '@lushly-dev/violet-elements/empty-state/define';
import '@lushly-dev/violet-elements/text-field/define';
import { defineVioletElements } from '../src/elements/index.js';

const sheet = new CSSStyleSheet();
sheet.replaceSync(themeCss);
document.adoptedStyleSheets = [sheet];
document.documentElement.dataset.loamTheme = 'light';
await defineVioletElements({ registry: customElements } as never);
