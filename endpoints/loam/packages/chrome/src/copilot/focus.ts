/**
 * @fileoverview The keyboard's place in the copilot once its pane opens (phase 5 specification, 3.2), and a message another
 * page offers there (#5769).
 */

import { deepActiveElement } from '../elements/events.js';
import type { LoamShell } from '../elements/shell.js';
import type { LoamSidePart } from '../elements/side-part.js';
import type { LoamCopilotPanel } from './panel.js';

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

/**
 * Open the copilot with `text`, about `project`, in its message box, for the person to change and send, and focus there.
 * Answers what to tell them when the text is not in it: they were writing something else, which stays, the copilot works
 * in another project, or the panel did not open. Stops once `wanted` says no more.
 */
export async function askCopilot(
	shell: LoamShell,
	text: string,
	project: string | undefined,
	wanted: () => boolean
): Promise<string> {
	if (shell.presentation.agents === 'closed') await shell.toggle('agents');
	const until = performance.now() + 5000;
	while (wanted() && performance.now() < until) {
		const panel = shell.shadowRoot?.querySelector<LoamCopilotPanel>(
			'loam-agents > loam-copilot-panel'
		);
		const kept = await panel?.at?.(project, wanted);
		if (!wanted()) break;
		if (kept === 'working')
			return 'The copilot is still busy in another project: let it finish or stop it there, then ask again';
		const drafted = kept === 'writing' ? false : panel?.draft?.(text);
		if (drafted !== undefined) {
			panel?.front();
			panel?.focusInput();
			return drafted ? '' : 'You have a message half written: send it or clear it, then ask again';
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return wanted() ? 'The copilot did not open: ask it in its panel' : '';
}
