/** @fileoverview Where focus goes when what held it has gone (design.md, "Focus"). */

import { Updates } from '@lushly-dev/fast-element';
import { focusPart } from '../elements/focus.js';
import type { LoamShell } from '../elements/shell.js';

/**
 * A property of `loam-main`, so this module shares nothing with the `sections` chunk (2.4), which holds the rest:
 * the element focus was on when a person's choice asked for the projects section's heading. Once loaded, the
 * chunk answers each mark as it is set; until then its sync takes the mark when it appends the section, and drops
 * it when the state leaves the section.
 */
export const FOCUS_SECTION_FROM = 'loamFocusFrom';

/**
 * Main's `h1`, wherever it is once the next update has rendered: the landing's, or what an app or a section
 * renders; main itself when it has none. Where a person's own choice left an app (phase 2 specification,
 * 7.8): the switcher's list, and the status bar's project item. When the state is the projects section, focus
 * moves once, to its heading, even when the section renders late: never to the landing's, or a leaving app's,
 * on the way, and not from where the person put it meanwhile (#3918).
 */
export function focusMainHeading(shell: LoamShell | null): void {
	const main = shell?.shadowRoot?.querySelector<HTMLElement>('loam-main');
	void Updates.next().then(async () => {
		// The kernel answers a read with a result, never a throw.
		const state = await shell?.readState();
		if (main && state?.section === 'projects' && !state.active) {
			const marks = main as unknown as Record<string, unknown>;
			let from = document.activeElement;
			while (from?.shadowRoot?.activeElement) from = from.shadowRoot.activeElement;
			marks[FOCUS_SECTION_FROM] = from;
			return;
		}
		const heading =
			main?.querySelector<HTMLElement>('h1') ?? main?.shadowRoot?.querySelector<HTMLElement>('h1');
		if (!heading) {
			main?.focus();
			return;
		}
		heading.tabIndex = -1;
		heading.focus();
	});
}

/** Main, or the panel when a maximized panel has made main inert, and `focus()` would do nothing. */
export function focusFallback(shell: LoamShell): void {
	const main = shell.shadowRoot?.querySelector<HTMLElement>('loam-main');
	const target = main?.inert ? shell.shadowRoot?.querySelector<HTMLElement>('loam-panel') : main;
	if (target) focusPart(target);
}
