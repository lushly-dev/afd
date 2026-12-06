/**
 * @fileoverview The host context in the renderer frame (phase 7 specification, 4.6): the theme as `color-scheme`, the
 * tokens as custom properties on the root with `style.setProperty`, and the shell's faces and the frame's base sheet
 * as constructable stylesheets, so the frame needs no `style-src` (0.5). The context comes from the parent, the shell;
 * the frame still takes only custom properties with plain values and only `@font-face` rules from it.
 */

import type { RendererHostContext } from './protocol.js';

/** A token's custom property name, as `dev.loam/tokens` carries it. */
const PROPERTY = /^--[a-z0-9-]{1,128}$/;
/** A token's value loads nothing: no `url()`, `image()` or `image-set()`, and no `@` or escapes. */
const LOADS = /url\(|image(-set)?\(|@|\\/i;

/**
 * The frame's own sheet, on Violet's tokens: the page's surface and type, and the view focus ring of design.md's
 * second-type decision (`color.focus.ring`, `Highlight` under forced colors).
 */
const BASE_CSS = `
:root {
	background: var(--violet-color-surface-page);
	color: var(--violet-color-text-primary);
	font-family: var(--violet-font-family-body);
	font-size: var(--violet-type-body-size);
	line-height: var(--violet-type-body-line);
	font-weight: var(--violet-type-body-weight);
}
body {
	margin: 0;
	padding: var(--violet-space-layout-page);
}
h1, h2, h3 {
	font-family: var(--violet-font-family-heading);
}
:focus-visible {
	outline: var(--violet-size-focus-ring-width) solid var(--violet-color-focus-ring);
	outline-offset: 1px;
}
@media (forced-colors: active) {
	:root {
		background: Canvas;
		color: CanvasText;
	}
	:focus-visible {
		outline-color: Highlight;
	}
}
`;

let base: CSSStyleSheet | undefined;
let faces: CSSStyleSheet | undefined;

/** Applies a host context to `document`; anything missing or malformed is left as it was. */
export function applyHostContext(
	document: Document,
	context: RendererHostContext | undefined
): void {
	if (!context || typeof context !== 'object') return;
	const root = document.documentElement;
	if (context.theme === 'light' || context.theme === 'dark') root.style.colorScheme = context.theme;
	const tokens = context['dev.loam/tokens'];
	if (tokens && typeof tokens === 'object')
		for (const [name, value] of Object.entries(tokens))
			if (
				PROPERTY.test(name) &&
				typeof value === 'string' &&
				value.length <= 1024 &&
				!LOADS.test(value)
			)
				root.style.setProperty(name, value);
	if (!base) {
		base = new CSSStyleSheet();
		base.replaceSync(BASE_CSS);
	}
	const fonts = context.styles?.css?.fonts;
	if (typeof fonts === 'string') {
		const sheet = new CSSStyleSheet();
		try {
			sheet.replaceSync(fonts);
		} catch {
			return;
		}
		// Only faces: any other rule the text held is dropped, last first so the indices hold.
		for (let index = sheet.cssRules.length - 1; index >= 0; index -= 1)
			if (!(sheet.cssRules[index] instanceof CSSFontFaceRule)) sheet.deleteRule(index);
		faces = sheet;
	}
	document.adoptedStyleSheets = faces ? [base, faces] : [base];
}
