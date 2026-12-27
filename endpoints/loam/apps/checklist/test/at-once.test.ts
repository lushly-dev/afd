/**
 * Regressions for #6062: concurrent checklist mutations on one document must keep every item,
 * tick, removal, and the `MAX_ITEMS` bound at handler level (where `serveHandlers` dispatches
 * concurrently). The `createAppTestKernel` cases pin existing behaviour (the kernel already
 * chains document `instance_commands` via `documents.serial`) and verify `replay()` determinism.
 */

import { fileURLToPath } from 'node:url';
import { readAppManifest } from '@lushly-dev/loam-cli';
import type { AppCallContextV1, AppStoreV1 } from '@lushly-dev/loam-sdk';
import { createAppTestKernel } from '@lushly-dev/loam-testing';
import { describe, expect, it } from 'vitest';
import { type ChecklistItemV1, handlers, MAX_ITEMS } from '../src/handlers.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

interface Read {
	items: ChecklistItemV1[];
	done: number;
	item?: ChecklistItemV1;
}

function asyncStore(initial?: Record<string, unknown>): AppStoreV1 {
	const data = new Map<string, unknown>(Object.entries(initial ?? {}));
	const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
	return {
		async get<T>(key: string) {
			await tick();
			const value = data.get(key);
			return value === undefined ? undefined : (structuredClone(value) as T);
		},
		async put(key: string, value: unknown) {
			await tick();
			data.set(key, structuredClone(value));
		},
		async delete(key: string) {
			await tick();
			data.delete(key);
		},
		async list() {
			await tick();
			return [...data.entries()].map(([key, value]) => ({ key, value: structuredClone(value) }));
		},
	};
}

function makeContext(store: AppStoreV1, seed = 1): AppCallContextV1 {
	let s = seed >>> 0;
	const random = () => {
		s = (s + 0x6d2b79f5) | 0;
		let t = Math.imul(s ^ (s >>> 15), 1 | s);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	return {
		traceId: `tr-${seed}`,
		store,
		random,
		now: () => 1_700_000_000_000 + seed,
		config: {},
		scope: { workspace: 'w1' },
		client: { call: async () => ({ success: false }) } as never,
	};
}

const DOC = 'doc_000000000001';

describe('checklist concurrent mutations', () => {
	it('control: keeps both added items when one follows the other', async () => {
		const store = asyncStore();
		await handlers['checklist-item-add']({ document: DOC, text: 'Milk' }, makeContext(store, 1));
		await handlers['checklist-item-add']({ document: DOC, text: 'Bread' }, makeContext(store, 2));
		const read = (await handlers['checklist-get']({ document: DOC }, makeContext(store, 3)))
			.data as Read;
		expect(read.items.map((i) => i.text)).toEqual(['Milk', 'Bread']);
	});

	it('keeps both added items when two checklist-item-add calls arrive together', async () => {
		const store = asyncStore();
		const results = await Promise.all([
			handlers['checklist-item-add']({ document: DOC, text: 'Milk' }, makeContext(store, 1)),
			handlers['checklist-item-add']({ document: DOC, text: 'Bread' }, makeContext(store, 2)),
		]);
		expect(results.map((r) => r.success)).toEqual([true, true]);
		const read = (await handlers['checklist-get']({ document: DOC }, makeContext(store, 3)))
			.data as Read;
		expect(
			read.items.map((i) => i.text),
			'one added item is lost'
		).toEqual(['Milk', 'Bread']);
	});

	it('keeps both ticks when two checklist-item-toggle calls arrive together', async () => {
		const store = asyncStore();
		const a = (
			await handlers['checklist-item-add']({ document: DOC, text: 'Milk' }, makeContext(store, 1))
		).data?.item.id as string;
		const b = (
			await handlers['checklist-item-add']({ document: DOC, text: 'Bread' }, makeContext(store, 2))
		).data?.item.id as string;
		const results = await Promise.all([
			handlers['checklist-item-toggle']({ document: DOC, item: a }, makeContext(store, 3)),
			handlers['checklist-item-toggle']({ document: DOC, item: b }, makeContext(store, 4)),
		]);
		expect(results.map((r) => r.success)).toEqual([true, true]);
		const read = (await handlers['checklist-get']({ document: DOC }, makeContext(store, 5)))
			.data as Read;
		expect(read.done, 'one toggle is lost').toBe(2);
	});

	it('keeps both removal and toggle when checklist-item-remove and checklist-item-toggle arrive together', async () => {
		const store = asyncStore();
		const a = (
			await handlers['checklist-item-add']({ document: DOC, text: 'Milk' }, makeContext(store, 1))
		).data?.item.id as string;
		const b = (
			await handlers['checklist-item-add']({ document: DOC, text: 'Bread' }, makeContext(store, 2))
		).data?.item.id as string;
		const results = await Promise.all([
			handlers['checklist-item-remove']({ document: DOC, item: a }, makeContext(store, 3)),
			handlers['checklist-item-toggle']({ document: DOC, item: b }, makeContext(store, 4)),
		]);
		expect(results.map((r) => r.success)).toEqual([true, true]);
		const read = (await handlers['checklist-get']({ document: DOC }, makeContext(store, 5)))
			.data as Read;
		expect(read.items, 'either removal or toggle is lost').toEqual([
			{ id: b, text: 'Bread', done: true },
		]);
	});

	it('refuses the second checklist-item-add with CHECKLIST_FULL at the last free place (MAX_ITEMS - 1)', async () => {
		const existing: ChecklistItemV1[] = Array.from({ length: MAX_ITEMS - 1 }, (_, index) => ({
			id: `itm_${String(index).padStart(10, '0')}`,
			text: `Item ${index}`,
			done: false,
		}));
		const store = asyncStore({ [`doc/${DOC}`]: { items: existing } });
		const [first, second] = await Promise.all([
			handlers['checklist-item-add']({ document: DOC, text: 'Last' }, makeContext(store, 1)),
			handlers['checklist-item-add']({ document: DOC, text: 'Overflow' }, makeContext(store, 2)),
		]);
		expect(first.success).toBe(true);
		expect(second.success).toBe(false);
		expect(second.error?.code).toBe('CHECKLIST_FULL');
		const read = (await handlers['checklist-get']({ document: DOC }, makeContext(store, 3)))
			.data as Read;
		expect(read.items).toHaveLength(MAX_ITEMS);
		expect(read.items.at(-1)?.text).toBe('Last');
	});

	it('recovers the per-document queue when a queued store write rejects', async () => {
		const base = asyncStore();
		let failNextPut = true;
		const store: AppStoreV1 = {
			...base,
			async put(key: string, value: unknown) {
				if (failNextPut) {
					failNextPut = false;
					throw new Error('QUOTA_EXCEEDED');
				}
				return base.put(key, value);
			},
		};
		const [first, second] = await Promise.allSettled([
			handlers['checklist-item-add']({ document: DOC, text: 'Fails' }, makeContext(store, 1)),
			handlers['checklist-item-add']({ document: DOC, text: 'Succeeds' }, makeContext(store, 2)),
		]);
		expect(first.status).toBe('rejected');
		expect(second.status).toBe('fulfilled');
		if (second.status === 'fulfilled') expect(second.value.success).toBe(true);
		const read = (await handlers['checklist-get']({ document: DOC }, makeContext(store, 3)))
			.data as Read;
		expect(read.items.map((i) => i.text)).toEqual(['Succeeds']);
	});
});

async function kernelWithChecklist() {
	const { kernel, replay } = await createAppTestKernel({
		scope: { project: 'atlas' },
		manifest: await readAppManifest(ROOT),
		definition: () => import('../src/app.js'),
	});
	const created = await kernel.call<{ id: string }>('document-create', {
		type: 'checklist',
		title: 'Groceries',
	});
	return { kernel, replay, document: created.data?.id as string };
}

describe('checklist concurrent mutations through createAppTestKernel', () => {
	it('keeps both added items through createAppTestKernel when two checklist-item-add calls arrive together', async () => {
		const { kernel, replay, document } = await kernelWithChecklist();
		const results = await Promise.all([
			kernel.call<Read>('checklist-item-add', { document, text: 'Milk' }),
			kernel.call<Read>('checklist-item-add', { document, text: 'Bread' }),
		]);
		expect(results.map((r) => r.success)).toEqual([true, true]);
		const read = (await kernel.call<Read>('checklist-get', { document })).data as Read;
		expect(
			read.items.map((i) => i.text),
			'one added item is lost'
		).toEqual(['Milk', 'Bread']);
		const { report } = await replay();
		expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
	});

	it('keeps both ticks through createAppTestKernel when two checklist-item-toggle calls arrive together', async () => {
		const { kernel, document } = await kernelWithChecklist();
		const a = (await kernel.call<Read>('checklist-item-add', { document, text: 'Milk' })).data?.item
			?.id as string;
		const b = (await kernel.call<Read>('checklist-item-add', { document, text: 'Bread' })).data
			?.item?.id as string;
		const results = await Promise.all([
			kernel.call<Read>('checklist-item-toggle', { document, item: a }),
			kernel.call<Read>('checklist-item-toggle', { document, item: b }),
		]);
		expect(results.map((r) => r.success)).toEqual([true, true]);
		const read = (await kernel.call<Read>('checklist-get', { document })).data as Read;
		expect(read.done, 'one toggle is lost').toBe(2);
	});

	it('keeps both removal and toggle through createAppTestKernel when checklist-item-remove and checklist-item-toggle arrive together', async () => {
		const { kernel, document } = await kernelWithChecklist();
		const a = (await kernel.call<Read>('checklist-item-add', { document, text: 'Milk' })).data?.item
			?.id as string;
		const b = (await kernel.call<Read>('checklist-item-add', { document, text: 'Bread' })).data
			?.item?.id as string;
		const results = await Promise.all([
			kernel.call<Read>('checklist-item-remove', { document, item: a }),
			kernel.call<Read>('checklist-item-toggle', { document, item: b }),
		]);
		expect(results.map((r) => r.success)).toEqual([true, true]);
		const read = (await kernel.call<Read>('checklist-get', { document })).data as Read;
		expect(read.items, 'either removal or toggle is lost').toEqual([
			{ id: b, text: 'Bread', done: true },
		]);
	});
});
