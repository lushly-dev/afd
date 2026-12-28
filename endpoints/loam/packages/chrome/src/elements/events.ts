/**
 * @fileoverview What the parts ask the shell to do. Parts hold no kernel; they dispatch a
 * `loam-action` event, and `loam-shell` turns it into a command.
 */

import { focusPart } from './focus.js';

/** A part the person opens and closes: an app's three, and the agents' pane, which is the shell's (#5767). */
export type ShellPart = 'sidebar' | 'inspector' | 'panel' | 'agents';

export type ChromeAction =
	| { action: 'palette-open' }
	| { action: 'new-app' }
	| { action: 'toggle'; part: ShellPart }
	| { action: 'close'; part: ShellPart }
	| { action: 'maximize'; maximized: boolean }
	| { action: 'sign-in' }
	| { action: 'sign-out' }
	| { action: 'invitations' }
	/** The persona button opens on the last item with ArrowUp. */
	| { action: 'account-menu'; key?: string }
	/** The title bar's inbox button: the inbox section (phase 4 specification, 10.3). */
	| { action: 'inbox' }
	/** The title bar's running tasks indicator: the background tasks panel (Mail step F8e, §9.1). */
	| { action: 'task-panel' };

export const ACTION_EVENT = 'loam-action';

export function dispatchAction(target: EventTarget, detail: ChromeAction): void {
	target.dispatchEvent(new CustomEvent(ACTION_EVENT, { detail, bubbles: true, composed: true }));
}

/** The focused element, through open shadow roots. */
export function deepActiveElement(doc: Document = document): Element | null {
	let active = doc.activeElement;
	while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
	return active;
}

/** What the shell's close prompt asks about (phase 4 specification, 7.3): its tab, scope and document. */
export interface AskedClose {
	tab: string;
	scope?: { workspace: string; project?: string };
	document?: string;
}

/** An answer the kernel accepted: the overlay and the result it closed with, and what a close prompt asked about. */
export type AnsweredListener = (overlayId: string, result: string, asked?: AskedClose) => void;

const answered = new WeakMap<object, Set<AnsweredListener>>();

/** Hear the answers the kernel accepted for the shell `host`'s questions, as the editor's discard waits for its own. In
 * first paint, so neither the `surfaces` nor the `editor` chunk imports the other's (phase 4's step 4 review). */
export function hearAnswers(host: object, listener: AnsweredListener): () => void {
	const held = answered.get(host) ?? new Set();
	answered.set(host, held);
	held.add(listener);
	return () => held.delete(listener);
}

/** Tell `host`'s listeners an answer the kernel accepted; only the renderer, from `overlay-dismiss`'s result, does. */
export function tellAnswered(
	host: object,
	overlayId: string,
	result: string,
	asked?: AskedClose
): void {
	for (const listener of [...(answered.get(host) ?? [])]) listener(overlayId, result, asked);
}

/** Focus `main`, or `panel` when a maximized panel has made `main` inert. */
export function focusMain(
	shell: { readonly shadowRoot: ShadowRoot | null },
	main: HTMLElement
): void {
	const target = main.inert ? shell.shadowRoot?.querySelector<HTMLElement>('loam-panel') : main;
	if (target) focusPart(target);
}
