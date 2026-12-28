import { describe, expect, it, vi } from 'vitest';
import { closeContextMenu, openContextMenu } from './context-menu.js';

interface FakeWindow extends EventTarget {
	listenerCount(type: string): number;
}

function makeWindow(): FakeWindow {
	const target = new EventTarget();
	const counts = new Map<string, number>();
	const add = target.addEventListener.bind(target);
	const remove = target.removeEventListener.bind(target);
	target.addEventListener = ((
		type: string,
		listener: EventListenerOrEventListenerObject | null,
		options?: boolean | AddEventListenerOptions
	) => {
		counts.set(type, (counts.get(type) ?? 0) + 1);
		add(type, listener, options);
	}) as typeof target.addEventListener;
	target.removeEventListener = ((
		type: string,
		listener: EventListenerOrEventListenerObject | null,
		options?: boolean | EventListenerOptions
	) => {
		counts.set(type, Math.max(0, (counts.get(type) ?? 0) - 1));
		remove(type, listener, options);
	}) as typeof target.removeEventListener;
	return Object.assign(target, {
		listenerCount: (type: string) => counts.get(type) ?? 0,
	});
}

function makeElement(win: FakeWindow, options: { open?: boolean; connected?: boolean } = {}) {
	const styles = new Map<string, string>();
	let open = options.open ?? false;
	const showPopover = vi.fn(() => {
		open = true;
	});
	const focus = vi.fn();
	const element = {
		isConnected: options.connected ?? true,
		ownerDocument: { defaultView: win },
		style: {
			setProperty: (name: string, value: string) => styles.set(name, value),
			removeProperty: (name: string) => {
				styles.delete(name);
			},
			getPropertyValue: (name: string) => styles.get(name) ?? '',
		},
		matches: (selector: string) => selector === ':popover-open' && open,
		showPopover,
		focus,
	};
	return { element: element as unknown as HTMLElement, raw: element, styles, showPopover, focus };
}

const flushTask = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

const pointerEvent = (type: string, init: { button?: number; buttons?: number } = {}) =>
	Object.assign(new Event(type), { button: init.button ?? 0, buttons: init.buttons ?? 0 });

describe('openContextMenu (#5789)', () => {
	it('opens synchronously for Windows right-click (buttons === 0), keyboard, click, and missing events', () => {
		const win = makeWindow();
		const menu = makeElement(win);
		const first = makeElement(win);
		const second = makeElement(win);
		const item = makeElement(win);

		for (const event of [
			pointerEvent('contextmenu', { button: 2, buttons: 0 }),
			new Event('keydown'),
			new Event('click'),
			undefined,
		]) {
			const anchor = event?.type === 'click' ? second : first;
			openContextMenu(menu.element, anchor.element, '--test-menu', event, () => item.element);
		}

		expect(menu.showPopover).toHaveBeenCalledTimes(1);
		expect(item.focus).toHaveBeenCalledTimes(4);
		expect(first.styles.get('anchor-name')).toBe('--test-menu');
		expect(second.styles.has('anchor-name')).toBe(false);
		expect(menu.styles.get('position-anchor')).toBe('--test-menu');
		expect(win.listenerCount('pointerup')).toBe(0);
	});

	it('waits for pointer release when contextmenu fires with buttons held (right-click and Ctrl+click)', async () => {
		for (const press of [
			{ button: 2, buttons: 2 },
			{ button: 0, buttons: 1 },
		]) {
			const win = makeWindow();
			const menu = makeElement(win);
			const anchor = makeElement(win);
			const item = makeElement(win);
			const prepare = vi.fn(() => item.element);

			openContextMenu(
				menu.element,
				anchor.element,
				'--test-menu',
				pointerEvent('contextmenu', press),
				prepare
			);

			// Still held: must not open yet, even after a task boundary.
			await flushTask();
			expect(prepare).not.toHaveBeenCalled();
			expect(menu.showPopover).not.toHaveBeenCalled();

			// Releasing the button yields one task, then opens and cleans up all listeners.
			win.dispatchEvent(pointerEvent('pointerup', { button: press.button, buttons: 0 }));
			expect(menu.showPopover).not.toHaveBeenCalled();
			await flushTask();
			expect(prepare).toHaveBeenCalledTimes(1);
			expect(menu.showPopover).toHaveBeenCalledTimes(1);
			expect(item.focus).toHaveBeenCalledTimes(1);
			for (const type of ['pointerup', 'pointercancel', 'pointerdown', 'keydown', 'blur']) {
				expect(win.listenerCount(type)).toBe(0);
			}
		}
	});

	it('cancels a pending open on Escape, blur, pointercancel, pointerdown, post-pointerup abort, or a newer open', async () => {
		for (const abort of [
			(win: FakeWindow) =>
				win.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' })),
			(win: FakeWindow) => win.dispatchEvent(new Event('blur')),
			(win: FakeWindow) => win.dispatchEvent(new Event('pointercancel')),
			(win: FakeWindow) =>
				win.dispatchEvent(pointerEvent('pointerdown', { button: 0, buttons: 1 })),
		]) {
			const win = makeWindow();
			const menu = makeElement(win);
			const anchor = makeElement(win);
			const prepare = vi.fn(() => null);

			openContextMenu(
				menu.element,
				anchor.element,
				'--test-menu',
				pointerEvent('contextmenu', { button: 2, buttons: 2 }),
				prepare
			);
			// Non-Escape keys (e.g. Control key-repeat during macOS Ctrl+click) do not cancel.
			win.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Control' }));
			abort(win);
			win.dispatchEvent(pointerEvent('pointerup', { button: 2, buttons: 0 }));
			await flushTask();
			expect(prepare).not.toHaveBeenCalled();
			expect(menu.showPopover).not.toHaveBeenCalled();
			for (const type of ['pointerup', 'pointercancel', 'pointerdown', 'keydown', 'blur']) {
				expect(win.listenerCount(type)).toBe(0);
			}
		}

		// Cancelling after pointerup has queued the MessageChannel task still aborts before open runs.
		for (const abort of [
			(win: FakeWindow) =>
				win.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' })),
			(win: FakeWindow) => win.dispatchEvent(new Event('blur')),
			(win: FakeWindow) =>
				win.dispatchEvent(pointerEvent('pointerdown', { button: 0, buttons: 1 })),
		]) {
			const win = makeWindow();
			const menu = makeElement(win);
			const anchor = makeElement(win);
			const prepare = vi.fn(() => null);

			openContextMenu(
				menu.element,
				anchor.element,
				'--test-menu',
				pointerEvent('contextmenu', { button: 2, buttons: 2 }),
				prepare
			);
			win.dispatchEvent(pointerEvent('pointerup', { button: 2, buttons: 0 }));
			abort(win);
			await flushTask();
			expect(prepare).not.toHaveBeenCalled();
			expect(menu.showPopover).not.toHaveBeenCalled();
			for (const type of ['pointerup', 'pointercancel', 'pointerdown', 'keydown', 'blur']) {
				expect(win.listenerCount(type)).toBe(0);
			}
		}

		// A newer open cancels a pending one for the same menu.
		const win = makeWindow();
		const menu = makeElement(win);
		const anchor = makeElement(win);
		const stale = vi.fn(() => null);
		const fresh = vi.fn(() => null);
		openContextMenu(
			menu.element,
			anchor.element,
			'--test-menu',
			pointerEvent('contextmenu', { button: 2, buttons: 2 }),
			stale
		);
		openContextMenu(menu.element, anchor.element, '--test-menu', new Event('keydown'), fresh);
		win.dispatchEvent(pointerEvent('pointerup', { button: 2, buttons: 0 }));
		await flushTask();
		expect(stale).not.toHaveBeenCalled();
		expect(fresh).toHaveBeenCalledTimes(1);
	});

	it('aborts if anchor disconnects before release or prepare returns false', async () => {
		const win = makeWindow();
		const menu = makeElement(win);
		const anchor = makeElement(win);
		const prepare = vi.fn(() => null);

		openContextMenu(
			menu.element,
			anchor.element,
			'--test-menu',
			pointerEvent('contextmenu', { button: 2, buttons: 2 }),
			prepare
		);
		anchor.raw.isConnected = false;
		win.dispatchEvent(pointerEvent('pointerup', { button: 2, buttons: 0 }));
		await flushTask();
		expect(prepare).not.toHaveBeenCalled();
		expect(menu.showPopover).not.toHaveBeenCalled();

		anchor.raw.isConnected = true;
		openContextMenu(menu.element, anchor.element, '--test-menu', undefined, () => false);
		expect(menu.showPopover).not.toHaveBeenCalled();
		expect(anchor.styles.has('anchor-name')).toBe(false);
	});
});

interface FakeDoc {
	body: object;
	documentElement: object;
	activeElement: object | null;
	querySelector: (selector: string) => unknown;
	defaultView: FakeWindow;
}

function makeFocusElement(
	doc: FakeDoc,
	options: {
		connected?: boolean;
		visible?: boolean;
		acceptsFocus?: boolean;
		open?: boolean;
		contains?: (el: unknown) => boolean;
		focusWithin?: boolean;
	} = {}
) {
	let open = options.open ?? false;
	const attrs = new Map<string, string>();
	const listeners = new Map<string, Array<(event?: Event) => void>>();
	const hidePopover = vi.fn(() => {
		open = false;
	});
	const showPopover = vi.fn(() => {
		open = true;
	});
	const focus = vi.fn(() => {
		if (options.acceptsFocus !== false) raw.ownerDocument.activeElement = raw;
	});
	const raw = {
		isConnected: options.connected ?? true,
		ownerDocument: doc,
		style: {
			setProperty: () => undefined,
			removeProperty: () => undefined,
		},
		checkVisibility: () => options.visible ?? true,
		contains: (el: unknown) => options.contains?.(el) ?? el === raw,
		matches: (selector: string) => {
			if (selector === ':popover-open') return open;
			if (selector === ':focus-within') return options.focusWithin ?? doc.activeElement === raw;
			return false;
		},
		setAttribute: (name: string, value: string) => attrs.set(name, value),
		removeAttribute: (name: string) => attrs.delete(name),
		getAttribute: (name: string) => attrs.get(name) ?? null,
		addEventListener: (type: string, listener: (event?: Event) => void) => {
			const list = listeners.get(type) ?? [];
			list.push(listener);
			listeners.set(type, list);
		},
		removeEventListener: (type: string, listener: (event?: Event) => void) => {
			const list = listeners.get(type);
			if (!list) return;
			const at = list.indexOf(listener);
			if (at >= 0) list.splice(at, 1);
		},
		dispatchBlur: () => {
			for (const listener of [...(listeners.get('blur') ?? [])]) listener(new Event('blur'));
		},
		dispatchTab: () => {
			const event = Object.assign(new Event('keydown'), { key: 'Tab' });
			for (const listener of [...(listeners.get('keydown') ?? [])]) listener(event);
		},
		hidePopover,
		showPopover,
		focus,
	};
	return { element: raw as unknown as HTMLElement, raw, attrs, hidePopover, showPopover, focus };
}

describe('closeContextMenu (#6137)', () => {
	it('leaves focus untouched on light dismiss when focus moved outside the menu', () => {
		const win = makeWindow();
		const doc: FakeDoc = {
			body: {},
			documentElement: {},
			activeElement: null,
			querySelector: () => null,
			defaultView: win,
		};
		const menu = makeFocusElement(doc, { open: false });
		const field = makeFocusElement(doc);
		const tab = makeFocusElement(doc);
		doc.activeElement = field.raw;

		closeContextMenu(menu.element, [tab.element], true);

		expect(tab.focus).not.toHaveBeenCalled();
		expect(doc.activeElement).toBe(field.raw);
	});

	it('hides a still-open popover when closing with onlyIfLost and focus moved outside the menu', () => {
		const win = makeWindow();
		const doc: FakeDoc = {
			body: {},
			documentElement: {},
			activeElement: null,
			querySelector: () => null,
			defaultView: win,
		};
		const menu = makeFocusElement(doc, { open: true });
		const field = makeFocusElement(doc);
		const tab = makeFocusElement(doc);
		doc.activeElement = field.raw;

		closeContextMenu(menu.element, [tab.element], true);

		expect(menu.hidePopover).toHaveBeenCalledTimes(1);
		expect(tab.focus).not.toHaveBeenCalled();
		expect(doc.activeElement).toBe(field.raw);
	});

	it('skips gone, hidden, and non-focusable candidates and focuses the first usable one', () => {
		const win = makeWindow();
		const doc: FakeDoc = {
			body: {},
			documentElement: {},
			activeElement: null,
			querySelector: () => null,
			defaultView: win,
		};
		doc.activeElement = doc.body;
		const menu = makeFocusElement(doc, { open: true });
		const gone = makeFocusElement(doc, { connected: false });
		const hidden = makeFocusElement(doc, { visible: false });
		const inert = makeFocusElement(doc, { acceptsFocus: false });
		const fallback = makeFocusElement(doc);

		closeContextMenu(menu.element, [gone.element, hidden.element, inert.element, fallback.element]);

		expect(menu.hidePopover).toHaveBeenCalledTimes(1);
		expect(gone.focus).not.toHaveBeenCalled();
		expect(hidden.focus).not.toHaveBeenCalled();
		expect(inert.focus).toHaveBeenCalledTimes(1);
		expect(fallback.focus).toHaveBeenCalledTimes(1);
		expect(doc.activeElement).toBe(fallback.raw);
	});

	it('falls back to loam-main (or loam-panel when main is inert) when every candidate is unavailable', () => {
		const win = makeWindow();
		const main = makeFocusElement(null as unknown as FakeDoc);
		const panel = makeFocusElement(null as unknown as FakeDoc);
		const doc: FakeDoc = {
			body: {},
			documentElement: {},
			activeElement: null,
			querySelector: (selector: string) =>
				selector === 'loam-shell'
					? {
							shadowRoot: {
								querySelector: (part: string) =>
									part === 'loam-main' ? main.raw : part === 'loam-panel' ? panel.raw : null,
							},
						}
					: null,
			defaultView: win,
		};
		main.raw.ownerDocument = doc;
		panel.raw.ownerDocument = doc;
		Object.assign(main.raw, { children: [], inert: false });
		doc.activeElement = doc.body;

		const menu = makeFocusElement(doc);
		closeContextMenu(menu.element, [null], true);
		expect(main.focus).toHaveBeenCalledTimes(1);
		expect(main.attrs.get('tabindex')).toBe('-1');
		main.raw.dispatchBlur();
		expect(main.attrs.has('tabindex')).toBe(false);

		// When main is inert (maximized panel), focuses loam-panel instead.
		Object.assign(main.raw, { inert: true });
		doc.activeElement = doc.body;
		closeContextMenu(menu.element, [], true);
		expect(panel.focus).toHaveBeenCalledTimes(1);
		expect(panel.attrs.get('tabindex')).toBe('-1');
		panel.raw.dispatchBlur();
		expect(panel.attrs.has('tabindex')).toBe(false);
	});

	it('clears tabindex="-1" on Tab keydown and immediately when fallback focus is refused', () => {
		const win = makeWindow();
		const main = makeFocusElement(null as unknown as FakeDoc);
		const doc: FakeDoc = {
			body: {},
			documentElement: {},
			activeElement: null,
			querySelector: (selector: string) =>
				selector === 'loam-shell'
					? {
							shadowRoot: {
								querySelector: (part: string) => (part === 'loam-main' ? main.raw : null),
							},
						}
					: null,
			defaultView: win,
		};
		main.raw.ownerDocument = doc;
		Object.assign(main.raw, { children: [], inert: false });
		doc.activeElement = doc.body;

		const menu = makeFocusElement(doc);
		closeContextMenu(menu.element, [null], true);
		expect(main.focus).toHaveBeenCalledTimes(1);
		expect(main.attrs.get('tabindex')).toBe('-1');
		main.raw.dispatchTab();
		expect(main.attrs.has('tabindex')).toBe(false);

		const blocked = makeFocusElement(doc, { acceptsFocus: false });
		Object.assign(blocked.raw, { children: [], inert: false });
		doc.querySelector = (selector: string) =>
			selector === 'loam-shell'
				? {
						shadowRoot: {
							querySelector: (part: string) => (part === 'loam-main' ? blocked.raw : null),
						},
					}
				: null;
		doc.activeElement = doc.body;
		closeContextMenu(menu.element, [], true);
		expect(blocked.focus).toHaveBeenCalledTimes(1);
		expect(blocked.attrs.has('tabindex')).toBe(false);
	});

	it('keeps fallback focus inside an enclosing modal dialog instead of escaping to loam-main', () => {
		const win = makeWindow();
		const main = makeFocusElement(null as unknown as FakeDoc);
		const doc: FakeDoc = {
			body: {},
			documentElement: {},
			activeElement: null,
			querySelector: (selector: string) =>
				selector === 'loam-shell'
					? {
							shadowRoot: {
								querySelector: (part: string) => (part === 'loam-main' ? main.raw : null),
							},
						}
					: null,
			defaultView: win,
		};
		main.raw.ownerDocument = doc;
		Object.assign(main.raw, { children: [], inert: false });
		const dialog = makeFocusElement(doc);
		Object.assign(dialog.raw, {
			localName: 'dialog',
			childNodes: [],
			matches: (selector: string) => selector === ':modal',
		});
		const slot = { parentNode: dialog.raw, childNodes: [] };
		const sidebar = { assignedSlot: slot, parentNode: null };
		const menu = makeFocusElement(doc);
		Object.assign(menu.raw, { parentNode: sidebar });
		doc.activeElement = doc.body;

		closeContextMenu(menu.element, [null], true);

		expect(dialog.focus).toHaveBeenCalledTimes(1);
		expect(main.focus).not.toHaveBeenCalled();
	});

	it('preserves a pending open on light dismiss while connected, and cancels it on explicit close or disconnect', async () => {
		const win = makeWindow();
		const doc: FakeDoc = {
			body: {},
			documentElement: {},
			activeElement: null,
			querySelector: () => null,
			defaultView: win,
		};
		doc.activeElement = doc.body;
		const menu = makeFocusElement(doc);
		const anchor = makeFocusElement(doc);
		const item = makeFocusElement(doc);
		const prepare = vi.fn(() => item.element);

		// Light dismiss while connected does not cancel a newly queued contextmenu on the same menu.
		openContextMenu(
			menu.element,
			anchor.element,
			'--test-menu',
			pointerEvent('contextmenu', { button: 2, buttons: 2 }),
			prepare
		);
		closeContextMenu(menu.element, [], true);
		win.dispatchEvent(pointerEvent('pointerup', { button: 2, buttons: 0 }));
		await flushTask();
		expect(prepare).toHaveBeenCalledTimes(1);

		// Explicit close cancels a pending open.
		const cancelled = vi.fn(() => item.element);
		openContextMenu(
			menu.element,
			anchor.element,
			'--test-menu',
			pointerEvent('contextmenu', { button: 2, buttons: 2 }),
			cancelled
		);
		closeContextMenu(menu.element, [], false);
		win.dispatchEvent(pointerEvent('pointerup', { button: 2, buttons: 0 }));
		await flushTask();
		expect(cancelled).not.toHaveBeenCalled();

		// Disconnect cancels a pending open even with onlyIfLost: true.
		const disconnected = vi.fn(() => item.element);
		openContextMenu(
			menu.element,
			anchor.element,
			'--test-menu',
			pointerEvent('contextmenu', { button: 2, buttons: 2 }),
			disconnected
		);
		menu.raw.isConnected = false;
		closeContextMenu(menu.element, [], true);
		win.dispatchEvent(pointerEvent('pointerup', { button: 2, buttons: 0 }));
		await flushTask();
		expect(disconnected).not.toHaveBeenCalled();
	});
});
