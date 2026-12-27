/** An app's status items while the button for one with a command loads, and where it cannot. */
import type { LoamKernel } from '@lushly-dev/loam-kernel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StatusItems } from './status-items.js';

const PART = '../elements/status-action.js';
const ITEMS = [
	{ id: 'total', label: 'Total', command: 'counter-add', priority: 2 },
	{ id: 'state', label: 'State', priority: 1 },
];

interface FakeElement {
	tag: string;
	localName: string;
	dataset: Record<string, string>;
	textContent: string;
	command?: string;
	disabled?: boolean;
	remove(): void;
	replaceWith(next: FakeElement): void;
}

function fakeBar() {
	const shown: FakeElement[] = [];
	const bar = {
		ownerDocument: {
			createElement(tag: string) {
				const element: FakeElement = {
					tag,
					localName: tag,
					dataset: {},
					textContent: '',
					remove: () => {
						if (shown.includes(element)) shown.splice(shown.indexOf(element), 1);
					},
					replaceWith: (next) => void shown.splice(shown.indexOf(element), 1, next),
				};
				return element;
			},
		},
		querySelector: () => null,
		insertBefore: (element: FakeElement) => void shown.push(element),
	};
	return { bar: bar as unknown as HTMLElement, shown };
}

const kernel = {
	call: async () => ({ success: true, data: { statusItems: { total: '3', state: 'Ready' } } }),
	listCommands: () => [{ name: 'counter-add', needsInput: false }],
} as unknown as LoamKernel;

/** `said`, after anything already on its way has come. */
const later = (said: string) =>
	new Promise<string>((resolve) => setTimeout(() => resolve(said), 50));
const tagsOf = (shown: readonly FakeElement[]) =>
	shown.map(({ tag, textContent }) => [tag, textContent]);

describe('an app’s status items', () => {
	afterEach(() => {
		vi.doUnmock(PART);
	});

	it('load the button as their app starts to open, and only for an item with a command', async () => {
		const load = vi.fn(() => ({ defineStatusAction: async () => {} }));
		vi.doMock(PART, load);
		const items = new StatusItems();
		items.prepare();
		items.prepare([{ id: 'state', label: 'State' }]);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(load).not.toHaveBeenCalled();
		items.prepare(ITEMS);
		await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
	});

	it('show their values at once, and take the button when it comes', async () => {
		let defined = () => {};
		const defining = new Promise<void>((resolve) => {
			defined = resolve;
		});
		vi.doMock(PART, () => ({ defineStatusAction: () => defining }));
		const { bar, shown } = fakeBar();
		const items = new StatusItems();
		const again = vi.fn();
		// Read twice before it comes: a read that waited for the button would hold every other read of the app's.
		for (let reads = 0; reads < 2; reads++) {
			const read = items.read(kernel, bar, 'counter', ITEMS, () => true, again);
			expect(await Promise.race([read.then(() => 'read'), later('held')])).toBe('read');
		}
		expect(tagsOf(shown)).toEqual([
			['loam-status-item', 'Ready'],
			['loam-status-item', '3'],
		]);
		expect(again).not.toHaveBeenCalled();
		defined();
		await vi.waitFor(() => expect(again).toHaveBeenCalledTimes(1));
		const text = shown[0];
		await items.read(kernel, bar, 'counter', ITEMS, () => true, again);
		expect(tagsOf(shown)).toEqual([
			['loam-status-item', 'Ready'],
			['loam-status-action', '3'],
		]);
		expect(shown[1]).toMatchObject({ command: 'counter-add', disabled: false });
		// Only what became a button was made again, so a screen reader on the other keeps its place.
		expect(shown[0]).toBe(text);
		expect(again).toHaveBeenCalledTimes(1);
	});

	it('are left alone when the button comes for an app that has gone', async () => {
		let defined = () => {};
		const defining = new Promise<void>((resolve) => {
			defined = resolve;
		});
		vi.doMock(PART, () => ({ defineStatusAction: () => defining }));
		const { bar, shown } = fakeBar();
		const items = new StatusItems();
		const again = vi.fn();
		let current = true;
		const read = items.read(kernel, bar, 'counter', ITEMS, () => current, again);
		expect(await Promise.race([read.then(() => 'read'), later('held')])).toBe('read');
		for (const element of items.elements) element.remove();
		items.clear();
		current = false;
		// The app that took its place is the one asked for again.
		const next = vi.fn();
		await items.read(kernel, bar, 'other', ITEMS, () => true, next);
		const text = [...shown];
		defined();
		await vi.waitFor(() => expect(next).toHaveBeenCalledTimes(1));
		expect(again).not.toHaveBeenCalled();
		expect(shown).toEqual(text);
	});

	it('are not read again when the button comes and their app no longer shows', async () => {
		let defined = () => {};
		const defining = new Promise<void>((resolve) => {
			defined = resolve;
		});
		vi.doMock(PART, () => ({ defineStatusAction: () => defining }));
		const again = vi.fn();
		let current = true;
		await new StatusItems().read(kernel, fakeBar().bar, 'counter', ITEMS, () => current, again);
		current = false;
		defined();
		await later('');
		expect(again).not.toHaveBeenCalled();
	});

	it('are changed in place while the button cannot load, and take it once it does', async () => {
		vi.doMock(PART, () => {
			throw new Error('gone');
		});
		const { bar, shown } = fakeBar();
		const items = new StatusItems();
		const again = vi.fn();
		const read = () => items.read(kernel, bar, 'counter', ITEMS, () => true, again);
		await read();
		expect(tagsOf(shown)).toEqual([
			['loam-status-item', 'Ready'],
			['loam-status-item', '3'],
		]);
		const [text, value] = shown;
		await later('');
		await read();
		expect(shown).toEqual([text, value]);
		expect([shown[0] === text, shown[1] === value]).toEqual([true, true]);
		await later('');
		expect(again).not.toHaveBeenCalled();
		vi.doMock(PART, () => ({ defineStatusAction: async () => {} }));
		await read();
		await vi.waitFor(() => expect(again).toHaveBeenCalledTimes(1));
		await read();
		expect(tagsOf(shown)).toEqual([
			['loam-status-item', 'Ready'],
			['loam-status-action', '3'],
		]);
		expect(shown[0] === text).toBe(true);
		// Made once: a later read changes the values in place, so the button keeps focus.
		const button = shown[1];
		await read();
		expect(shown[1] === button).toBe(true);
	});

	it('are buttons from the first read when the button was already here', async () => {
		vi.doMock(PART, () => ({ defineStatusAction: async () => {} }));
		const { bar, shown } = fakeBar();
		const items = new StatusItems();
		const again = vi.fn();
		items.prepare(ITEMS);
		await later('');
		await items.read(kernel, bar, 'counter', ITEMS, () => true, again);
		expect(tagsOf(shown)).toEqual([
			['loam-status-item', 'Ready'],
			['loam-status-action', '3'],
		]);
		expect(again).not.toHaveBeenCalled();
	});
});
