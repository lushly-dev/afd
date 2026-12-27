/**
 * @fileoverview What the parts ask the shell to do. Parts hold no kernel; they dispatch a
 * `loam-action` event, and `loam-shell` turns it into a command.
 */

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

const pendingContextMenus = new WeakMap<HTMLElement, () => void>();
const contextMenuAnchors = new WeakMap<HTMLElement, WeakRef<HTMLElement>>();
const CAPTURE = { capture: true } as const;

/**
 * Open a `popover="auto"` menu anchored to `anchor`, waiting for button release when `contextmenu` fires
 * while a pointer button is still held down (#5789). On macOS and Linux, `contextmenu` precedes `pointerup`,
 * so a popover opened synchronously is light-dismissed on release. Waiting for that `pointerup` (and yielding
 * one task past its post-dispatch light-dismiss via `MessageChannel`) keeps the menu open with no fixed delay,
 * while Windows right-click (`buttons === 0`), Shift+F10, ContextMenu and button clicks still open at once.
 * Lives in first paint alongside `hearAnswers`, so the lazy `editor` and `documents` chunks share it without
 * cross-importing or exceeding `editor`'s ceiling. `prepare` returns the element to focus after opening,
 * `null`/`undefined` to focus nothing, or `false` to abort.
 */
export function openContextMenu(
	menu: HTMLElement,
	anchor: HTMLElement,
	anchorName: string,
	event: Event | undefined,
	prepare: () => HTMLElement | null | undefined | false
): void {
	pendingContextMenus.get(menu)?.();
	const show = () => {
		if (!menu.isConnected || !anchor.isConnected) return;
		const target = prepare();
		if (target === false) return;
		const previous = contextMenuAnchors.get(menu)?.deref();
		if (previous && previous !== anchor) previous.style.removeProperty('anchor-name');
		contextMenuAnchors.set(menu, new WeakRef(anchor));
		anchor.style.setProperty('anchor-name', anchorName);
		menu.style.setProperty('position-anchor', anchorName);
		if (!menu.matches(':popover-open')) menu.showPopover();
		target?.focus();
	};
	const held =
		event !== undefined &&
		event.type === 'contextmenu' &&
		typeof (event as MouseEvent).buttons === 'number' &&
		(event as MouseEvent).buttons !== 0;
	const win = menu.ownerDocument?.defaultView;
	if (!held || !win) {
		show();
		return;
	}
	let channel: MessageChannel | null = null;
	const stop = () => {
		if (pendingContextMenus.get(menu) === stop) pendingContextMenus.delete(menu);
		win.removeEventListener('pointerup', onUp, CAPTURE);
		win.removeEventListener('pointercancel', stop, CAPTURE);
		win.removeEventListener('pointerdown', stop, CAPTURE);
		win.removeEventListener('keydown', onKey, CAPTURE);
		win.removeEventListener('blur', stop);
		if (channel) {
			channel.port1.onmessage = null;
			channel.port1.close();
			channel.port2.close();
			channel = null;
		}
	};
	const onKey = (keyEvent: KeyboardEvent) => {
		if (keyEvent.key === 'Escape') stop();
	};
	const onUp = () => {
		if (!menu.isConnected || !anchor.isConnected) {
			stop();
			return;
		}
		win.removeEventListener('pointerup', onUp, CAPTURE);
		win.removeEventListener('pointercancel', stop, CAPTURE);
		channel = new MessageChannel();
		channel.port1.onmessage = () => {
			stop();
			show();
		};
		channel.port2.postMessage(undefined);
	};
	pendingContextMenus.set(menu, stop);
	win.addEventListener('pointerup', onUp, CAPTURE);
	win.addEventListener('pointercancel', stop, CAPTURE);
	win.addEventListener('pointerdown', stop, CAPTURE);
	win.addEventListener('keydown', onKey, CAPTURE);
	win.addEventListener('blur', stop);
}
