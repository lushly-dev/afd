/**
 * Synchronous browser storage mirror tests for `createPagehideSaves` and `wirePagehideSaves`
 * (#3556): verifies recovery when an IndexedDB `pagehide` transaction is aborted on reload,
 * synchronous `clear()`, store-vs-mirror merge by `stagedAt` and dual cleanup, mirror-only stale
 * cleanup, quota-failure fallback, corrupt/mismatched/empty-id cleanup, `disposed` during
 * `store.list()`, default prefix isolation, `provider` person isolation, and `wirePagehideSaves`
 * gating.
 */

import { success } from '@lushly-dev/afd-core';
import type { DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import { type DataAdapter, MemoryAdapter, type TypedBatchOperation } from '@lushly-dev/local-db';
import { describe, expect, it, vi } from 'vitest';
import { DOCUMENT_TABLE } from '../documents/document-types.js';
import {
	createPagehideSaves,
	PAGEHIDE_SAVE_TABLE,
	type PagehideSyncStorageV1,
	type StagedEditorSaveV1,
	stagedSaveId,
	wirePagehideSaves,
} from './pagehide-saves.js';

function memorySyncStorage(): PagehideSyncStorageV1 & { map: Map<string, string> } {
	const map = new Map<string, string>();
	return {
		map,
		get length() {
			return map.size;
		},
		key(index: number) {
			return [...map.keys()][index] ?? null;
		},
		getItem(key: string) {
			return map.get(key) ?? null;
		},
		setItem(key: string, value: string) {
			map.set(key, value);
		},
		removeItem(key: string) {
			map.delete(key);
		},
	};
}

function makeApps() {
	return {
		summaries: () => [{ instance: 'probe', state: 'ready' }],
		owners: new Map([['probe-content-set', { instance: 'probe' }]]),
	} as unknown as ReturnType<Parameters<typeof createPagehideSaves>[0]['apps']>;
}

const DOC: DocumentRecordV1 = {
	id: 'doc_1',
	workspace: 'personal',
	type: 'probe',
	instance: 'probe',
	title: 'Probe',
	scope: { workspace: 'personal' },
	scopeKey: 'w',
	owner: 'local',
	tags: [],
	status: 'active',
	trashedAt: null,
	trashedFrom: null,
	contentVersion: 1,
	binding: {
		model: 'command',
		selection: 'text-range',
		locator: 'text-range',
		conflict: 'last-writer-wins',
	},
	epoch: 0,
	createdAt: 100,
	updatedAt: 100,
	createdBy: 'local',
	updatedBy: 'local',
};

const DOC_CHECK = {
	chained: (_cmd: string, input: unknown) => (input as { document?: string }).document,
} as never;

function makeStagedRow(
	overrides: Partial<StagedEditorSaveV1> & { text: string }
): StagedEditorSaveV1 {
	const { text, ...rest } = overrides;
	const workspace = rest.workspace ?? 'personal';
	const document = rest.document ?? 'doc_1';
	return {
		id: rest.id ?? stagedSaveId(workspace, rest.person, document),
		workspace,
		scope: rest.scope ?? { workspace },
		...(rest.person !== undefined ? { person: rest.person } : {}),
		document,
		instance: rest.instance ?? 'probe',
		command: rest.command ?? 'probe-content-set',
		input: rest.input ?? { document, text },
		stagedAt: rest.stagedAt ?? 200,
	};
}

describe('pagehide-saves synchronous storage mirror (#3556)', () => {
	it('recovers and drains a draft from syncStorage when DataAdapter.batch drops during pagehide', async () => {
		const backing = new MemoryAdapter();
		await backing.create(DOCUMENT_TABLE, DOC);
		// Simulate Chromium tearing down an IndexedDB transaction before commit on pagehide.
		const droppingStore: DataAdapter = new Proxy(backing, {
			get(target, prop, receiver) {
				if (prop === 'batchTyped') {
					return (_ops: readonly TypedBatchOperation[]) =>
						Promise.reject(new Error('Transaction aborted on unload'));
				}
				return Reflect.get(target, prop, receiver);
			},
		});
		const syncStorage = memorySyncStorage();
		let now = 200;
		const ran: Array<{ name: string; input: unknown }> = [];
		const errors: unknown[] = [];

		const first = createPagehideSaves({
			store: droppingStore,
			syncStorage,
			syncPrefix: 'loam.editor-pagehide-save:test:',
			workspace: () => 'personal',
			provider: false,
			person: () => undefined,
			disabled: false,
			documents: DOC_CHECK,
			apps: makeApps,
			runNow: async (_iface, name, input) => {
				ran.push({ name, input });
				return success({ ok: true });
			},
			now: () => now,
			reportError: (cause) => errors.push(cause),
		});

		await first.stage([
			{
				document: 'doc_1',
				scope: { workspace: 'personal' },
				instance: 'probe',
				command: 'probe-content-set',
				input: { document: 'doc_1', text: 'Survived Chromium teardown' },
			},
		]);
		// DataAdapter dropped the write, but syncStorage captured it synchronously.
		expect((await backing.list(PAGEHIDE_SAVE_TABLE)).data).toEqual([]);
		expect(syncStorage.map.size).toBe(1);

		// Next boot drains from syncStorage and removes the mirrored key without calling store.remove.
		const removeSpy = vi.spyOn(backing, 'remove');
		errors.length = 0;
		now = 300;
		const second = createPagehideSaves({
			store: backing,
			syncStorage,
			syncPrefix: 'loam.editor-pagehide-save:test:',
			workspace: () => 'personal',
			provider: false,
			person: () => undefined,
			disabled: false,
			documents: DOC_CHECK,
			apps: makeApps,
			runNow: async (_iface, name, input) => {
				ran.push({ name, input });
				return success({ ok: true });
			},
			now: () => now,
			reportError: (cause) => errors.push(cause),
		});

		await second.drain();
		expect(ran).toEqual([
			{
				name: 'probe-content-set',
				input: { document: 'doc_1', text: 'Survived Chromium teardown' },
			},
		]);
		expect(syncStorage.map.size).toBe(0);
		expect(removeSpy).not.toHaveBeenCalled();
		expect(errors).toEqual([]);
	});

	it('merges store vs mirror by newest stagedAt (equal, sync > store, store > sync), cleans both, and drops stale mirror-only rows without store.remove', async () => {
		const prefix = 'loam.editor-pagehide-save:merge:';
		const id = stagedSaveId('personal', undefined, 'doc_1');

		const runMergeCase = async (
			storeRow: StagedEditorSaveV1 | null,
			mirrorRow: StagedEditorSaveV1 | null,
			docUpdatedAt = 100
		) => {
			const backing = new MemoryAdapter();
			await backing.create(DOCUMENT_TABLE, { ...DOC, updatedAt: docUpdatedAt });
			if (storeRow) await backing.create(PAGEHIDE_SAVE_TABLE, storeRow);
			const syncStorage = memorySyncStorage();
			if (mirrorRow) syncStorage.map.set(prefix + mirrorRow.id, JSON.stringify(mirrorRow));
			const removeSpy = vi.spyOn(backing, 'remove');
			const ran: unknown[] = [];
			const errors: unknown[] = [];
			const saves = createPagehideSaves({
				store: backing,
				syncStorage,
				syncPrefix: prefix,
				workspace: () => 'personal',
				provider: false,
				person: () => undefined,
				disabled: false,
				documents: DOC_CHECK,
				apps: makeApps,
				runNow: async (_iface, _name, input) => {
					ran.push(input);
					return success({ ok: true });
				},
				now: () => 500,
				reportError: (cause) => errors.push(cause),
			});
			await saves.drain();
			return {
				ran,
				errors,
				remainingStore: (await backing.list(PAGEHIDE_SAVE_TABLE)).data,
				remainingMirror: syncStorage.map.size,
				removeCalls: removeSpy.mock.calls.length,
			};
		};

		// 1. Equal stagedAt in both (normal reload): runs once and removes from both stores.
		const equalCase = await runMergeCase(
			makeStagedRow({ id, stagedAt: 250, text: 'Same draft' }),
			makeStagedRow({ id, stagedAt: 250, text: 'Same draft' })
		);
		expect(equalCase.ran).toEqual([{ document: 'doc_1', text: 'Same draft' }]);
		expect(equalCase.remainingStore).toEqual([]);
		expect(equalCase.remainingMirror).toBe(0);
		expect(equalCase.removeCalls).toBe(1);
		expect(equalCase.errors).toEqual([]);

		// 2. Newer mirror beats older store row and cleans both.
		const syncNewer = await runMergeCase(
			makeStagedRow({ id, stagedAt: 200, text: 'Older store' }),
			makeStagedRow({ id, stagedAt: 300, text: 'Newer mirror' })
		);
		expect(syncNewer.ran).toEqual([{ document: 'doc_1', text: 'Newer mirror' }]);
		expect(syncNewer.remainingStore).toEqual([]);
		expect(syncNewer.remainingMirror).toBe(0);
		expect(syncNewer.removeCalls).toBe(1);

		// 3. Newer store row beats older leftover mirror (e.g. if both setItem and removeItem threw) and cleans both.
		const storeNewer = await runMergeCase(
			makeStagedRow({ id, stagedAt: 350, text: 'Newer store' }),
			makeStagedRow({ id, stagedAt: 200, text: 'Older leftover mirror' })
		);
		expect(storeNewer.ran).toEqual([{ document: 'doc_1', text: 'Newer store' }]);
		expect(storeNewer.remainingStore).toEqual([]);
		expect(storeNewer.remainingMirror).toBe(0);
		expect(storeNewer.removeCalls).toBe(1);

		// 4. Stale mirror-only row (updatedAt > stagedAt): removed from mirror without touching store.remove.
		const staleMirror = await runMergeCase(
			null,
			makeStagedRow({ id, stagedAt: 150, text: 'Stale mirror' }),
			200
		);
		expect(staleMirror.ran).toEqual([]);
		expect(staleMirror.remainingMirror).toBe(0);
		expect(staleMirror.removeCalls).toBe(0);
		expect(staleMirror.errors).toEqual([]);
	});

	it('clears syncStorage on clear(), drops old mirror on QuotaExceededError, cleans corrupt/mismatched/empty-id keys, and isolates persons', async () => {
		const backing = new MemoryAdapter();
		await backing.create(DOCUMENT_TABLE, DOC);
		const syncStorage = memorySyncStorage();
		const prefix = 'loam.editor-pagehide-save:test:';
		let activePerson: string | undefined = 'usr_bea';
		let now = 200;
		const ran: Array<{ input: unknown }> = [];
		const errors: unknown[] = [];

		const make = (storage: PagehideSyncStorageV1) =>
			createPagehideSaves({
				store: backing,
				syncStorage: storage,
				syncPrefix: prefix,
				workspace: () => 'personal',
				provider: true,
				person: () => activePerson,
				disabled: false,
				documents: DOC_CHECK,
				apps: makeApps,
				runNow: async (_iface, _name, input) => {
					ran.push({ input });
					return success({ ok: true });
				},
				now: () => now,
				reportError: (cause) => errors.push(cause),
			});

		const beaSaves = make(syncStorage);
		await beaSaves.stage([
			{
				document: 'doc_1',
				scope: { workspace: 'personal' },
				person: 'usr_bea',
				instance: 'probe',
				command: 'probe-content-set',
				input: { document: 'doc_1', text: 'Will be cleared' },
			},
		]);
		expect(syncStorage.map.size).toBe(1);
		await beaSaves.clear(['doc_1'], 'usr_bea');
		expect(syncStorage.map.size).toBe(0);

		// Stage older v1 to both, then stage v2 under QuotaExceededError so only backing gets v2 and old mirror is dropped.
		now = 250;
		await beaSaves.stage([
			{
				document: 'doc_1',
				scope: { workspace: 'personal' },
				person: 'usr_bea',
				instance: 'probe',
				command: 'probe-content-set',
				input: { document: 'doc_1', text: 'Old v1' },
			},
		]);
		const quotaStorage: PagehideSyncStorageV1 = {
			get length() {
				return syncStorage.length;
			},
			key: (i) => syncStorage.key(i),
			getItem: (k) => syncStorage.getItem(k),
			setItem: () => {
				throw new Error('QuotaExceededError');
			},
			removeItem: (k) => syncStorage.removeItem(k),
		};
		now = 300;
		await make(quotaStorage).stage([
			{
				document: 'doc_1',
				scope: { workspace: 'personal' },
				person: 'usr_bea',
				instance: 'probe',
				command: 'probe-content-set',
				input: { document: 'doc_1', text: 'Newer v2 in IDB' },
			},
		]);
		// Old mirror was removed on QuotaExceededError so it cannot shadow v2.
		expect(syncStorage.map.has(prefix + stagedSaveId('personal', 'usr_bea', 'doc_1'))).toBe(false);

		// Plant corrupted JSON, mismatched-id, and empty-id (k === prefix) entries; all are cleaned up without errors.
		syncStorage.map.set(`${prefix}corrupt`, '{not json');
		syncStorage.map.set(
			`${prefix}mismatch`,
			JSON.stringify({ id: 'other', workspace: 'personal' })
		);
		syncStorage.map.set(prefix, JSON.stringify({ id: '', workspace: 'personal' }));

		// Person isolation: Ada does not drain Bea's draft.
		activePerson = 'usr_ada';
		await beaSaves.drain();
		expect(ran).toEqual([]);
		expect(syncStorage.map.has(`${prefix}corrupt`)).toBe(false);
		expect(syncStorage.map.has(`${prefix}mismatch`)).toBe(false);
		expect(syncStorage.map.has(prefix)).toBe(false);

		// Bea signs back in and drains v2.
		activePerson = 'usr_bea';
		await beaSaves.drain();
		expect(ran).toEqual([{ input: { document: 'doc_1', text: 'Newer v2 in IDB' } }]);
		expect(errors).toEqual([]);
	});

	it('isolates default syncPrefix from other store prefixes', async () => {
		const backing = new MemoryAdapter();
		const syncStorage = memorySyncStorage();
		const otherStoreKey = `loam.${PAGEHIDE_SAVE_TABLE}:other-store:${stagedSaveId('personal', undefined, 'doc_1')}`;
		syncStorage.map.set(
			otherStoreKey,
			JSON.stringify(makeStagedRow({ text: 'Other store draft' }))
		);

		// Calling createPagehideSaves without syncPrefix must not match or delete another store's keys.
		const defaultSaves = createPagehideSaves({
			store: backing,
			syncStorage,
			workspace: () => 'personal',
			provider: false,
			person: () => undefined,
			disabled: false,
			documents: { chained: () => 'doc_1' } as never,
			apps: makeApps,
			runNow: async () => success({ ok: true }),
			now: () => 200,
			reportError: () => {},
		});
		await defaultSaves.drain();
		expect(syncStorage.map.has(otherStoreKey)).toBe(true);
	});

	it('skips syncStorage when disposed while store.list() is in flight', async () => {
		const backing = new MemoryAdapter();
		const syncStorage = memorySyncStorage();
		let disposed = false;
		const keySpy = vi.fn((i: number) => syncStorage.key(i));
		const removeSpy = vi.fn((k: string) => syncStorage.removeItem(k));
		const observedSync: PagehideSyncStorageV1 = {
			get length() {
				return syncStorage.length;
			},
			key: keySpy,
			getItem: (k) => syncStorage.getItem(k),
			setItem: (k, v) => syncStorage.setItem(k, v),
			removeItem: removeSpy,
		};
		const prefix = 'loam.editor-pagehide-save:dispose-race:';
		syncStorage.map.set(`${prefix}corrupt`, '{not json');
		const disposingStore: DataAdapter = new Proxy(backing, {
			get(target, prop, receiver) {
				if (prop === 'list') {
					return async (table: string) => {
						const res = await target.list(table);
						disposed = true;
						return res;
					};
				}
				return Reflect.get(target, prop, receiver);
			},
		});
		const racedSaves = createPagehideSaves({
			store: disposingStore,
			syncStorage: observedSync,
			syncPrefix: prefix,
			workspace: () => 'personal',
			provider: false,
			person: () => undefined,
			disabled: false,
			disposed: () => disposed,
			documents: { chained: () => 'doc_1' } as never,
			apps: makeApps,
			runNow: async () => success({ ok: true }),
			now: () => 200,
			reportError: () => {},
		});
		await racedSaves.drain();
		expect(keySpy).not.toHaveBeenCalled();
		expect(removeSpy).not.toHaveBeenCalled();
		expect(syncStorage.map.has(`${prefix}corrupt`)).toBe(true);
	});

	it('wires browserSyncStorage in wirePagehideSaves only for enabled indexeddb stores, scopes by store.name, and tolerates SecurityError', async () => {
		const globalRecord = globalThis as Record<string, unknown>;
		const hadWindow = Object.hasOwn(globalRecord, 'window');
		const prevWindow = globalRecord.window;
		const syncStorage = memorySyncStorage();
		syncStorage.map.set('unrelated-app-key', 'keep-me');

		const sampleEntry = {
			document: 'doc_1',
			scope: { workspace: 'personal' },
			instance: 'probe',
			command: 'probe-content-set',
			input: { document: 'doc_1', text: 'Wired draft' },
		};
		const baseDeps = (overrides: Record<string, unknown>) => ({
			store: new MemoryAdapter(),
			storeKind: 'indexeddb',
			scope: { workspace: { id: 'personal' } },
			apps: makeApps,
			runNow: async () => success({ ok: true }),
			clock: { now: () => 200 },
			...overrides,
		});

		try {
			globalRecord.window = { localStorage: syncStorage };

			// 1. Enabled indexeddb store with custom name mirrors under encoded store.name prefix.
			const namedStore = Object.assign(new MemoryAdapter(), { name: 'loam:store/1' });
			const named = wirePagehideSaves(
				baseDeps({ store: namedStore }),
				{ chained: () => 'doc_1' } as never,
				() => undefined,
				() => {}
			);
			await named.store.stage([sampleEntry]);
			const namedKey = `loam.${PAGEHIDE_SAVE_TABLE}:${encodeURIComponent('loam:store/1')}:${stagedSaveId('personal', undefined, 'doc_1')}`;
			expect(syncStorage.map.has(namedKey)).toBe(true);
			expect(syncStorage.map.get('unrelated-app-key')).toBe('keep-me');

			// 2. IndexedDB store without `.name` falls back to `'default'` prefix.
			const unnamed = wirePagehideSaves(
				baseDeps({}),
				{ chained: () => 'doc_1' } as never,
				() => undefined,
				() => {}
			);
			await unnamed.store.stage([sampleEntry]);
			const defaultKey = `loam.${PAGEHIDE_SAVE_TABLE}:default:${stagedSaveId('personal', undefined, 'doc_1')}`;
			expect(syncStorage.map.has(defaultKey)).toBe(true);

			// 3. Non-indexeddb (`memory`, `sqlite`) and disabled (`replaying`, `gated`, no `runNow`) never mirror.
			syncStorage.map.clear();
			for (const overrides of [
				{ storeKind: 'memory' },
				{ storeKind: 'sqlite' },
				{ internals: { replaying: true } },
				{ gated: true },
				{ runNow: undefined },
			]) {
				const wired = wirePagehideSaves(
					baseDeps(overrides),
					{ chained: () => 'doc_1' } as never,
					() => undefined,
					() => {}
				);
				await wired.store.stage([sampleEntry]);
				expect(syncStorage.map.size).toBe(0);
			}

			// 4. `window.localStorage` getter throwing SecurityError degrades cleanly to store-only.
			globalRecord.window = {
				get localStorage() {
					throw new Error('SecurityError');
				},
			};
			const fallbackStore = new MemoryAdapter();
			const fallback = wirePagehideSaves(
				baseDeps({ store: fallbackStore }),
				{ chained: () => 'doc_1' } as never,
				() => undefined,
				() => {}
			);
			await fallback.store.stage([sampleEntry]);
			expect((await fallbackStore.list(PAGEHIDE_SAVE_TABLE)).data).toHaveLength(1);
		} finally {
			if (hadWindow) {
				globalRecord.window = prevWindow;
			} else {
				delete globalRecord.window;
			}
		}
	});
});
