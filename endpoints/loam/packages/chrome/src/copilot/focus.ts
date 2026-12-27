/** @fileoverview The keyboard's place in the copilot once its pane opens (phase 5 specification, 3.2). */

import { deepActiveElement } from '../elements/events.js';
import type { LoamShell } from '../elements/shell.js';
import type { LoamSidePart } from '../elements/side-part.js';

/**
 * Focus the copilot's message box once it can take focus. The composer's own field arrives in its own time, so this
 * tries until focus lands, for a few seconds at most, and stops once the pane closes or focus has left `from`: where
 * the person put it, it stays.
 */
export async function focusCopilot(shell: LoamShell, from: Element | null): Promise<void> {
	const until = performance.now() + 5000;
	const pane = shell.shadowRoot?.querySelector<LoamSidePart>('loam-agents');
	let held = from;
	let opening = shell.presentation.agents === 'drawer';
	while (performance.now() < until) {
		if (!shell.isConnected || shell.presentation.agents === 'closed') return;
		if (opening && pane?.frame.closest('dialog')) {
			// A drawer (5.3) moves its content into itself as it opens, and focus with it.
			opening = false;
			held = pane.entered ?? null;
		}
		if (!opening) {
			if (deepActiveElement(shell.ownerDocument) !== held) return;
			const panel = pane?.querySelector(':scope > loam-copilot-panel') as {
				focusInput?(): boolean;
			} | null;
			if (panel?.focusInput?.()) return;
		}
		// A timer, not a frame: a page the browser does not paint runs no frames.
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}
