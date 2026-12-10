/**
 * Regression test for F8e finding ID 7: `OverlaySurfaces.#anyModal` includes `shell.tasksOpen`
 * (holding toasts while the tasks panel is open) and `#renderModal` closes `<loam-task-panel>`
 * before showing `<loam-modal>`.
 */
import type { LoamKernel } from '@lushly-dev/loam-kernel';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@lushly-dev/fast-element', () => ({
	css: () => '',
	html: () => ({}),
	attr: () => () => {},
	observable: () => {},
	when: () => ({}),
	ref: () => () => {},
	FASTElement: class {},
	Updates: { next: () => Promise.resolve() },
}));

class FakeEl {
	children: FakeEl[] = [];
	dataset: Record<string, string> = {};
	get childElementCount() {
		return this.children.length;
	}
	append(...nodes: FakeEl[]) {
		this.children.push(...nodes);
	}
	remove() {}
	addEventListener() {}
	removeEventListener() {}
	matches() {
		return false;
	}
	querySelector() {
		return null;
	}
}
vi.stubGlobal('HTMLElement', FakeEl);
vi.stubGlobal('customElements', { get: () => undefined });

import { OverlaySurfaces } from '../apps/overlay-surfaces.js';

describe('F8e ID 7: OverlaySurfaces modal coordination with tasks panel', () => {
	it('holds toasts while tasksOpen is true and closes tasks panel before loam-modal.show()', async () => {
		const modalShow = vi.fn(async () => {});
		const modalEl = Object.assign(new FakeEl(), {
			isOpen: false,
			overlayId: '',
			show: modalShow,
			hide: vi.fn(() => true),
			refuse: vi.fn(),
		});
		const regionEl = Object.assign(new FakeEl(), { announce: vi.fn() });
		const doc = {
			activeElement: null,
			createElement: (tag: string) =>
				tag === 'loam-modal' ? modalEl : tag === 'loam-toast-region' ? regionEl : new FakeEl(),
		};
		const shadowRoot = new FakeEl();

		let overlays: unknown[] = [
			{
				overlayId: 'ovl_toast_1',
				kind: 'toast',
				owner: 'shell',
				input: { message: 'Saved', tone: 'info' },
			},
		];
		const order: string[] = [];
		const shell = {
			ownerDocument: doc,
			shadowRoot,
			tasksOpen: true,
			closeTasks: vi.fn((restoreFocus?: boolean) => {
				order.push(`closeTasks:${String(restoreFocus)}`);
				shell.tasksOpen = false;
			}),
			base: 'http://loam.test/',
			layout: { compact: { drawer: null } },
			presentation: { sidebar: 'inline', inspector: 'closed', panel: 'closed' },
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
		};
		const kernel = {
			call: vi.fn(async (name: string) =>
				name === 'overlay-list'
					? { success: true, data: { overlays } }
					: { success: true, data: {} }
			),
		} as unknown as LoamKernel;

		const surfaces = new OverlaySurfaces(shell as never, kernel);
		surfaces.attach();

		await surfaces.read();
		expect(regionEl.childElementCount).toBe(0);
		expect(surfaces.waiting).toBe(true);

		shell.tasksOpen = false;
		await surfaces.read();
		expect(regionEl.childElementCount).toBe(1);

		shell.tasksOpen = true;
		overlays = [
			{
				overlayId: 'ovl_modal_1',
				kind: 'modal',
				owner: 'shell',
				input: { title: 'Confirm?', body: 'Proceed' },
			},
		];
		modalShow.mockImplementation(async () => {
			order.push('modal.show');
		});
		await surfaces.read();
		expect(order).toEqual(['closeTasks:false', 'modal.show']);
		surfaces.dispose();
	});
});
