import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import { IndexedDbAdapter } from '@lushly-dev/local-db/indexeddb';
import { IDBFactory, IDBObjectStore, IDBTransaction } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { createKernel } from '../kernel.js';
import {
	createFixedEnvironment,
	createSteppingClock,
	documentsDeployment,
	documentsPorts,
	replayKernel,
} from '../testing.js';
import { PAGEHIDE_SAVE_TABLE, stagedSaveId } from './pagehide-saves.js';

const BEA = 'mock-user-bea@example.com';
const CAL = 'mock-user-cal@example.com';

const docOptions = () => ({
	host: 'test' as const,
	storeKind: 'indexeddb' as const,
	deployment: documentsDeployment(),
	ports: documentsPorts(),
});

describe('pagehide editor save staging (#3399)', () => {
	it('stages a dirty editor save synchronously before any IndexedDB event and replays it on reload with zero replay differences', async () => {
		const factory = new IDBFactory();
		const journal = new MemoryJournalSink();
		const clock = createSteppingClock();
		const store1 = new IndexedDbAdapter({ name: 'editor-pagehide-local', indexedDB: factory });
		const first = await createKernel({
			store: store1,
			journal,
			clock,
			auth: new MockAuthAdapter({ clock: { now: clock } }),
			environment: createFixedEnvironment(),
			...docOptions(),
		});
		const created = await first.call<{ id: string; scope: { workspace: string } }>(
			'document-create',
			{ type: 'probe', title: 'Draft' }
		);
		expect(created.success).toBe(true);
		const doc = created.data;
		if (!doc || !first.pagehideSaves) throw new Error('expected document and pagehideSaves');

		// Stage on `pagehide` before unload: the blind-write POST must request and commit synchronously.
		const put = vi.spyOn(IDBObjectStore.prototype, 'put');
		const commit = vi.spyOn(IDBTransaction.prototype, 'commit');
		try {
			const staged = first.pagehideSaves.stage([
				{
					document: doc.id,
					scope: doc.scope,
					instance: 'probe',
					command: 'probe-content-set',
					input: { document: doc.id, text: 'Recovered from pagehide' },
				},
			]);
			expect(put).toHaveBeenCalledTimes(1);
			expect(commit).toHaveBeenCalledTimes(1);
			await staged;
		} finally {
			vi.restoreAllMocks();
		}

		// Simulate reload: the first kernel never ran `probe-content-set`, so only the staged row landed.
		expect(
			(await first.call<{ content: { text: string } }>('probe-content-get', { document: doc.id }))
				.data?.content?.text
		).toBe('');
		await first.dispose();
		await store1.close();

		// Next boot: stage B drains the staged save through the real command pipeline and clears the row.
		const store2 = new IndexedDbAdapter({ name: 'editor-pagehide-local', indexedDB: factory });
		const second = await createKernel({
			store: store2,
			journal,
			clock,
			auth: new MockAuthAdapter({ clock: { now: clock } }),
			environment: createFixedEnvironment(),
			...docOptions(),
		});
		const read = await second.call<{ content: { text: string } }>('probe-content-get', {
			document: doc.id,
		});
		expect(read.success).toBe(true);
		expect(read.data?.content?.text).toBe('Recovered from pagehide');
		expect((await store2.list(PAGEHIDE_SAVE_TABLE)).data).toEqual([]);

		// Journal replay reproduces the recovered state with zero differences.
		const entries = await journal.read();
		expect(entries.some((entry) => entry.command === 'probe-content-set')).toBe(true);
		const { report } = await replayKernel(entries, docOptions());
		expect(report.diverged).toBe(false);

		await second.dispose();
		await store2.close();
	});

	it('isolates staged saves by person in provider mode and drains only when the owner signs in (#3157)', async () => {
		const factory = new IDBFactory();
		const journal = new MemoryJournalSink();
		const clock = createSteppingClock();
		const identity = {
			mode: 'provider' as const,
			organization: 'acme',
			path: 'api/auth',
			methods: ['passkey' as const, 'password' as const],
		};
		const membership = {
			mode: 'provider' as const,
			members: new Map([
				[BEA, 'owner' as const],
				[CAL, 'member' as const],
			]),
			digest: 'test-members',
		};
		const auth1 = new MockAuthAdapter({ clock: { now: clock } });
		const store1 = new IndexedDbAdapter({ name: 'editor-pagehide-provider', indexedDB: factory });
		const first = await createKernel({
			store: store1,
			journal,
			clock,
			auth: auth1,
			identity,
			membership,
			environment: createFixedEnvironment(),
			...docOptions(),
		});
		expect(
			(
				await first.call('auth-sign-in', {
					method: 'credentials',
					email: 'bea@example.com',
					password: 'x',
				})
			).success
		).toBe(true);
		const created = await first.call<{ id: string; scope: { workspace: string } }>(
			'document-create',
			{ type: 'probe', title: 'Bea Note' }
		);
		expect(created.success).toBe(true);
		const doc = created.data;
		if (!doc || !first.pagehideSaves) throw new Error('expected document and pagehideSaves');
		await first.pagehideSaves.stage([
			{
				document: doc.id,
				scope: doc.scope,
				instance: 'probe',
				command: 'probe-content-set',
				input: { document: doc.id, text: 'Bea private draft' },
				person: BEA,
			},
		]);
		await first.dispose();
		await store1.close();

		// Cal signs in on reload: Bea's staged draft is NOT drained or deleted.
		const auth2 = new MockAuthAdapter({ clock: { now: clock } });
		await auth2.signIn({ method: 'credentials', email: 'cal@example.com', password: 'x' });
		const store2 = new IndexedDbAdapter({ name: 'editor-pagehide-provider', indexedDB: factory });
		const second = await createKernel({
			store: store2,
			journal,
			clock,
			auth: auth2,
			identity,
			membership,
			environment: createFixedEnvironment(),
			...docOptions(),
		});
		expect(
			(await second.call<{ content: { text: string } }>('probe-content-get', { document: doc.id }))
				.data?.content?.text
		).toBe('');
		expect((await store2.list(PAGEHIDE_SAVE_TABLE)).data).toHaveLength(1);

		// Once Bea signs in, Bea's staged draft drains and is cleared.
		expect(
			(
				await second.call('auth-sign-in', {
					method: 'credentials',
					email: 'bea@example.com',
					password: 'x',
				})
			).success
		).toBe(true);
		// Let the follow-up drain finish and verify.
		await second.pagehideSaves?.drain();
		expect(
			(await second.call<{ content: { text: string } }>('probe-content-get', { document: doc.id }))
				.data?.content?.text
		).toBe('Bea private draft');
		expect((await store2.list(PAGEHIDE_SAVE_TABLE)).data).toEqual([]);

		await second.dispose();
		await store2.close();
	});

	it('refuses and drops tampered non-document commands and clears staged saves on clear()', async () => {
		const factory = new IDBFactory();
		const store = new IndexedDbAdapter({ name: 'editor-pagehide-tampered', indexedDB: factory });
		const clock = createSteppingClock();
		const first = await createKernel({
			store,
			journal: new MemoryJournalSink(),
			clock,
			auth: new MockAuthAdapter({ clock: { now: clock } }),
			environment: createFixedEnvironment(),
			...docOptions(),
		});
		const created = await first.call<{ id: string; scope: { workspace: string } }>(
			'document-create',
			{ type: 'probe', title: 'Keep' }
		);
		expect(created.success).toBe(true);
		const doc = created.data;
		if (!doc || !first.pagehideSaves) throw new Error('expected document and pagehideSaves');

		// Stage a real save and then clear it (as when a live save succeeds on the same page).
		await first.pagehideSaves.stage([
			{
				document: doc.id,
				scope: doc.scope,
				instance: 'probe',
				command: 'probe-content-set',
				input: { document: doc.id, text: 'Cleared' },
			},
		]);
		await first.pagehideSaves.clear([doc.id]);
		expect((await store.list(PAGEHIDE_SAVE_TABLE)).data).toEqual([]);

		// Plant a tampered row trying to run a shell mutation (`document-trash`).
		await store.create(PAGEHIDE_SAVE_TABLE, {
			id: stagedSaveId(doc.scope.workspace, undefined, doc.id),
			workspace: doc.scope.workspace,
			scope: doc.scope,
			document: doc.id,
			instance: 'probe',
			command: 'document-trash',
			input: { document: doc.id },
			stagedAt: 1,
		});
		await first.pagehideSaves.drain();
		// Tampered row was dropped and the document was NOT trashed.
		expect((await store.list(PAGEHIDE_SAVE_TABLE)).data).toEqual([]);
		const got = await first.call<{ status: string }>('document-get', {
			document: doc.id,
		});
		expect(got.data?.status).toBe('active');

		await first.dispose();
		await store.close();
	});
});
