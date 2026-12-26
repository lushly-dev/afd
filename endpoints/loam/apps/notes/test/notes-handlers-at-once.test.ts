import type { AppCallContextV1, AppStoreV1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { handlers } from '../src/handlers.js';

function asyncStore(): AppStoreV1 {
	const data = new Map<string, unknown>();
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

function makeContext(store: AppStoreV1, n = 1): AppCallContextV1 {
	return {
		traceId: `tr-${n}`,
		store,
		now: () => 1_700_000_000_000 + n,
		config: {},
		scope: { workspace: 'w1' },
		client: { call: async () => ({ success: true, data: { out: [] } }) } as never,
	};
}

const DOC = 'doc_000000000001';

describe('notes concurrent writes', () => {
	it('control: sequential text-only update keeps embeds added by the prior write', async () => {
		const store = asyncStore();
		await handlers['notes-content-set'](
			{ document: DOC, text: 'Initial', embeds: [] },
			makeContext(store, 1)
		);
		await handlers['notes-content-set'](
			{ document: DOC, text: 'With embed', embeds: ['doc_embed000001'] },
			makeContext(store, 2)
		);
		const second = await handlers['notes-content-set'](
			{ document: DOC, text: 'Agent edit' },
			makeContext(store, 3)
		);
		const held = (await handlers['notes-content-get']({ document: DOC }, makeContext(store, 4)))
			.data as { text: string; embeds: string[] };
		expect(held).toMatchObject({ text: 'Agent edit', embeds: ['doc_embed000001'] });
		expect(second.undoArgs).toEqual({
			document: DOC,
			text: 'With embed',
			embeds: ['doc_embed000001'],
		});
	});

	it('keeps embeds when a text-only notes-content-set arrives alongside an embed write', async () => {
		const store = asyncStore();
		await handlers['notes-content-set'](
			{ document: DOC, text: 'Initial', embeds: [] },
			makeContext(store, 1)
		);
		const [first, second] = await Promise.all([
			handlers['notes-content-set'](
				{ document: DOC, text: 'With embed', embeds: ['doc_embed000001'] },
				makeContext(store, 2)
			),
			handlers['notes-content-set']({ document: DOC, text: 'Agent edit' }, makeContext(store, 3)),
		]);
		expect([first.success, second.success]).toEqual([true, true]);
		const held = (await handlers['notes-content-get']({ document: DOC }, makeContext(store, 4)))
			.data as { text: string; embeds: string[] };
		expect(held.embeds, 'embeds were dropped by concurrent text-only write').toEqual([
			'doc_embed000001',
		]);
	});

	it('undoes a write that arrived alongside another to what that one stored', async () => {
		const store = asyncStore();
		const [, second] = await Promise.all([
			handlers['notes-content-set'](
				{ document: DOC, text: 'With embed', embeds: ['doc_embed000001'] },
				makeContext(store, 1)
			),
			handlers['notes-content-set']({ document: DOC, text: 'Agent edit' }, makeContext(store, 2)),
		]);
		expect(second.undoArgs).toEqual({
			document: DOC,
			text: 'With embed',
			embeds: ['doc_embed000001'],
		});
	});

	it('keeps an import’s embeds when a text-only write arrives alongside it, and the import’s undo', async () => {
		const store = asyncStore();
		const [, imported, edited] = await Promise.all([
			handlers['notes-content-set']({ document: DOC, text: 'Initial' }, makeContext(store, 1)),
			handlers['notes-import'](
				{ document: DOC, content: { text: 'Imported', embeds: ['doc_embed000001'] } },
				makeContext(store, 2)
			),
			handlers['notes-content-set']({ document: DOC, text: 'Agent edit' }, makeContext(store, 3)),
		]);
		expect(imported.undoArgs).toEqual({ document: DOC, text: 'Initial', embeds: [] });
		expect(edited.data).toMatchObject({ text: 'Agent edit', embeds: ['doc_embed000001'] });
	});

	it('writes after one the kernel gave up on', async () => {
		const store = asyncStore();
		const hung = { ...store, get: () => new Promise<undefined>(() => {}) };
		const caller = new AbortController();
		void handlers['notes-content-set'](
			{ document: DOC, text: 'Hung' },
			{ ...makeContext(hung, 1), signal: caller.signal }
		);
		const next = handlers['notes-content-set'](
			{ document: DOC, text: 'Kept' },
			makeContext(store, 2)
		);
		caller.abort();
		expect((await next).data).toMatchObject({ text: 'Kept' });
	});

	it('writes after one that failed', async () => {
		const store = asyncStore();
		const failing = { ...store, put: () => Promise.reject(new Error('full')) };
		const [first, second] = await Promise.allSettled([
			handlers['notes-content-set']({ document: DOC, text: 'Lost' }, makeContext(failing, 1)),
			handlers['notes-content-set']({ document: DOC, text: 'Kept' }, makeContext(store, 2)),
		]);
		expect([first.status, second.status]).toEqual(['rejected', 'fulfilled']);
		const held = await handlers['notes-content-get']({ document: DOC }, makeContext(store, 3));
		expect(held.data).toMatchObject({ text: 'Kept' });
	});
});
