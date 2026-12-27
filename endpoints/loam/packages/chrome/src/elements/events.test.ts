import { describe, expect, it, vi } from 'vitest';
import { openContextMenu } from './events.js';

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
