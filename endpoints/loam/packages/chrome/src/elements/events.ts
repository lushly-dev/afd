/**
 * @fileoverview What the parts ask the shell to do. Parts hold no kernel; they dispatch a
 * `loam-action` event, and `loam-shell` turns it into a command.
 */

import { focusPart, tabbables } from './focus.js';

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
 * cross-importing or exceeding `editor`'s ceiling. An `anchor` that may be made again meanwhile, as a row of a list, is
 * asked for as the menu opens. `prepare` returns the element to focus after opening,
 * `null`/`undefined` to focus nothing, or `false` to abort.
 */
export function openContextMenu(
	menu: HTMLElement,
	at: HTMLElement | (() => HTMLElement | null),
	anchorName: string,
	event: Event | undefined,
	prepare: () => HTMLElement | null | undefined | false
): void {
	pendingContextMenus.get(menu)?.();
	const show = () => {
		const anchor = typeof at === 'function' ? at() : at;
		if (!menu.isConnected || !anchor?.isConnected) return;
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

/** Cancel any deferred `openContextMenu` waiting on pointer release for `menu`. */
export function cancelContextMenu(menu: HTMLElement | null | undefined): void {
	if (menu) pendingContextMenus.get(menu)?.();
}

/** Focus `element` if it is connected, visible, and actually accepts focus. */
function tryFocus(element: HTMLElement | null | undefined): boolean {
	if (!element?.isConnected || element.checkVisibility?.({ checkVisibilityCSS: true }) === false)
		return false;
	element.focus();
	const active = deepActiveElement(element.ownerDocument);
	return active === element || (active !== null && element.matches(':focus-within'));
}

/** Walk the composed tree from `node` to find an enclosing top-layer modal `<dialog>`. */
function enclosingModal(node: Node | null): HTMLDialogElement | null {
	let current: Node | null = node;
	while (current) {
		const el = current as Partial<HTMLDialogElement>;
		if (el.localName === 'dialog' && el.matches?.(':modal')) return el as HTMLDialogElement;
		current =
			(current as Partial<Element>).assignedSlot ??
			current.parentNode ??
			(current as Partial<ShadowRoot>).host ??
			null;
	}
	return null;
}

/** Focus `main`, or `panel` when a maximized panel has made `main` inert. */
export function focusMain(
	shell: { readonly shadowRoot: ShadowRoot | null },
	main: HTMLElement
): void {
	const target = main.inert ? shell.shadowRoot?.querySelector<HTMLElement>('loam-panel') : main;
	if (target) focusPart(target);
}

/** Focus an enclosing modal's control, else the active section's heading in `loam-main`, else `main`/`panel`. */
function focusSectionHeading(doc: Document, menu: HTMLElement): void {
	const modal = enclosingModal(menu);
	if (modal) {
		const first = typeof HTMLElement === 'function' ? tabbables(modal)[0] : undefined;
		if (first) first.focus();
		else focusPart(modal);
		return;
	}
	const shell = doc.querySelector('loam-shell');
	const main = shell?.shadowRoot?.querySelector<HTMLElement>('loam-main');
	if (!shell || !main) return;
	if (!main.inert) {
		for (const child of main.children) {
			const section = child as HTMLElement & { focusHeading?: () => void };
			if (
				section.hidden ||
				typeof section.focusHeading !== 'function' ||
				section.checkVisibility?.({ checkVisibilityCSS: true }) === false
			)
				continue;
			section.focusHeading();
			const active = deepActiveElement(doc);
			if (active && active !== doc.body && active !== doc.documentElement) return;
		}
	}
	focusMain(shell, main);
}

/**
 * Close a `popover="auto"` context menu and return focus (#6137). Always hides an open popover. With
 * `onlyIfLost`, focus moves only when it is still in `menu` or nowhere, never stealing it from a control or
 * another menu the person moved to. Tries each candidate in order, skipping gone, hidden, disabled, or inert
 * ones, then falls back to an enclosing modal or the active section's heading (or `main`).
 */
export function closeContextMenu(
	menu: HTMLElement,
	candidates: Iterable<HTMLElement | null | undefined>,
	onlyIfLost = false
): void {
	if (!onlyIfLost || !menu.isConnected) pendingContextMenus.get(menu)?.();
	const doc = menu.ownerDocument;
	const active = onlyIfLost ? deepActiveElement(doc) : null;
	const lost =
		!onlyIfLost ||
		active === null ||
		active === doc.body ||
		active === doc.documentElement ||
		menu.contains(active) ||
		menu.matches(':focus-within');
	if (menu.matches(':popover-open')) menu.hidePopover();
	if (!lost) return;
	for (const candidate of candidates) {
		if (tryFocus(candidate)) return;
	}
	focusSectionHeading(doc, menu);
}
