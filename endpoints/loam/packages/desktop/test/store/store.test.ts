/**
 * P6-D8 (phase 6 specification, 10.5, "Conformance and tests"), against the real Rust store through `store_harness`:
 * `DesktopStoreAdapter` passes `runDataAdapterContract`, every case; `list` answers exactly `queryRows`' over generated
 * rows and parameters; `DesktopJournalSink` passes `IndexedDbJournalSink`'s cases; and the boot puts a new profile on
 * the file while a profile whose IndexedDB holds records stays there until step 11e.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { JournalRecord } from '@lushly-dev/afd-core';
import { IndexedDbJournalSink } from '@lushly-dev/afd-core/journal-indexeddb';
import { IndexedDbAdapter } from '@lushly-dev/local-db/indexeddb';
import { queryRows, type Row } from '@lushly-dev/local-db/support';
import { runDataAdapterContract } from '@lushly-dev/local-db/testing';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it } from 'vitest';
import {
	chunk,
	dropVerified,
	journalDigest,
	LEFTOVER_MESSAGE,
	sha256Hex,
	storeDigest,
} from '../../../web/src/desktop-move.ts';
import {
	DesktopJournalSink,
	DesktopStoreAdapter,
	LOCKED_NOTICE,
	MISSING,
	MOVE_FAILED_MESSAGE,
	MOVE_FAILED_NOTICE,
	openDesktopStore,
	probeDatabase,
	REFUSED_NOTICE,
	STORE_STALE,
	UNAVAILABLE_NOTICE,
} from '../../../web/src/desktop-store.ts';
import { readyLease, StoreHarness } from './harness.ts';

/** Tauri's refusals of `store_open`, which `src-tauri/tests/store_open_refusals.rs` checks against Tauri itself. */
const REFUSALS = (
	JSON.parse(
		readFileSync(new URL('../../src-tauri/tests/store-open-refusals.json', import.meta.url), 'utf8')
	) as { refusals: Array<{ name: string; text: string; boot: 'indexedDB' | 'notice' }> }
).refusals;

const harnesses: StoreHarness[] = [];
afterEach(async () => {
	await Promise.all(harnesses.splice(0).map((harness) => harness.dispose()));
});

function started(dir?: string): StoreHarness {
	const harness = StoreHarness.start(dir);
	harnesses.push(harness);
	return harness;
}

describe('P6-D8: the store file', () => {
	runDataAdapterContract('DesktopStoreAdapter', async () => {
		const harness = StoreHarness.start();
		const lease = await readyLease(harness);
		return {
			adapter: new DesktopStoreAdapter({ invoke: harness.invoke, lease }),
			dispose: () => harness.dispose(),
		};
	});

	it('keeps every overlapping write: the chain is the adapter’s isolation', async () => {
		const harness = started();
		const store = new DesktopStoreAdapter({
			invoke: harness.invoke,
			lease: await readyLease(harness),
		});
		await store.create('counters', { id: 'c', hits: 0 });
		const writes = Array.from({ length: 25 }, (_, index) =>
			index % 2 === 0
				? store.update('counters', 'c', { [`u${index}`]: index })
				: store.batch([{ method: 'PATCH', path: '/counters/c', body: { [`b${index}`]: index } }])
		);
		await Promise.all(writes);
		const row = (await store.get<Record<string, number>>('counters', 'c')) ?? {};
		for (let index = 0; index < 25; index++) {
			expect(row[index % 2 === 0 ? `u${index}` : `b${index}`]).toBe(index);
		}
	});

	it('runs createOnly over the batch’s own writes, and one of two overlapping createOnly POSTs wins', async () => {
		const harness = started();
		const store = new DesktopStoreAdapter({
			invoke: harness.invoke,
			lease: await readyLease(harness),
		});
		const taken = await store.batch([
			{ method: 'POST', path: '/users', body: { id: 'u1' } },
			{ method: 'POST', path: '/users', body: { id: 'u1', name: 'second' }, createOnly: true },
		]);
		expect(taken.results.map((result) => result.status)).toEqual([424, 409]);
		expect(await store.get('users', 'u1')).toBeNull();
		await store.create('users', { id: 'u2', name: 'first' });
		const freed = await store.batch([
			{ method: 'DELETE', path: '/users/u2' },
			{ method: 'POST', path: '/users', body: { id: 'u2', name: 'again' }, createOnly: true },
		]);
		expect(freed.results.map((result) => result.status)).toEqual([204, 201]);
		expect(await store.get('users', 'u2')).toEqual({ id: 'u2', name: 'again' });
		// Two writers taking the same id at once: the chain runs them in turn, so one creates and one meets the first.
		const raced = await Promise.all(
			['a', 'b'].map((name) =>
				store.batch([
					{ method: 'POST', path: '/users', body: { id: 'u3', name }, createOnly: true },
				])
			)
		);
		expect(raced.map((result) => result.results[0]?.status).sort()).toEqual([201, 409]);
		expect(await store.get('users', 'u3')).toEqual({ id: 'u3', name: 'a' });
	});

	it('stores what JavaScript wrote byte for byte, a lone surrogate and key order included', async () => {
		const harness = started();
		const lease = await readyLease(harness);
		const store = new DesktopStoreAdapter({ invoke: harness.invoke, lease });
		await store.create('t', { id: 'x', z: 1, a: '\ud800', m: [1, { y: 2, b: 3 }] });
		const text = await harness.invoke('store_read', {
			lease,
			op: { get: { table: 't', id: 'x' } },
		});
		expect(text).toBe(JSON.stringify({ id: 'x', z: 1, a: '\ud800', m: [1, { y: 2, b: 3 }] }));
		expect(await store.get('t', 'x')).toEqual({
			id: 'x',
			z: 1,
			a: '\ud800',
			m: [1, { y: 2, b: 3 }],
		});
		// A table name or id holding a lone surrogate is stored in its well-formed form, and read the same way.
		await store.create('t\udc00', { id: 'i\ud800' });
		expect(await store.get('t\udc00', 'i\ud800')).toEqual({ id: 'i\ud800' });
		expect(await store.get('t�', 'i�')).toEqual({ id: 'i\ud800' });
	});

	it('rejects a write after its lease ended as STORAGE_ERROR, and says so once', async () => {
		const harness = started();
		const lease = await readyLease(harness);
		let stale = 0;
		const store = new DesktopStoreAdapter({
			invoke: harness.invoke,
			lease,
			onStale: () => stale++,
		});
		await store.create('t', { id: 'before' });
		await harness.pageLoad();
		await expect(store.create('t', { id: 'after' })).rejects.toMatchObject({
			status: 500,
			code: 'STORAGE_ERROR',
		});
		await expect(store.get('t', 'before')).rejects.toMatchObject({ code: 'STORAGE_ERROR' });
		expect(stale).toBe(2);
		const next = (await harness.invoke('store_open', {})) as { lease: string; state: string };
		expect(next.state).toBe('ready');
		const reloaded = new DesktopStoreAdapter({ invoke: harness.invoke, lease: next.lease });
		expect(await reloaded.get('t', 'after')).toBeNull();
		expect(await reloaded.get('t', 'before')).toEqual({ id: 'before' });
	});

	it('exports the workspace over the snapshot, in IndexedDB’s format', async () => {
		const harness = started();
		const store = new DesktopStoreAdapter({
			invoke: harness.invoke,
			lease: await readyLease(harness),
		});
		await store.create('b', { id: '2', v: 2 });
		await store.create('a', { id: '1', v: 1 });
		expect(await store.snapshot()).toEqual([
			{ table: 'a', id: '1', row: { id: '1', v: 1 } },
			{ table: 'b', id: '2', row: { id: '2', v: 2 } },
		]);
	});
});

/** A small, seeded generator, so a failing case can be run again. */
function random(seed: number) {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const KEYS = [
	'a',
	'n',
	'k\u0000x',
	'k',
	'\ud800',
	'__proto__',
	'constructor',
	'toString',
	'q"\\',
	'missing',
];
const VALUES: unknown[] = [
	'5',
	'x',
	'',
	'true',
	'null',
	'undefined',
	'\u0000',
	'a\u0000b',
	'\ud800',
	'�',
	'[object Object]',
	'1,2',
	5,
	-5,
	0,
	1.5,
	1e21,
	2 ** 53,
	-(2 ** 53),
	2 ** 53 - 1,
	true,
	false,
	null,
	{},
	{ x: 1 },
	[5],
	[1, 2],
	[],
];
const PARAM_VALUES: Array<string | number | boolean | undefined> = [
	'5',
	'x',
	'',
	'true',
	'null',
	'undefined',
	'\u0000',
	'a\u0000b',
	'\ud800',
	'�',
	'[object Object]',
	'1,2',
	'1e+21',
	'9007199254740992',
	5,
	1.5,
	0,
	true,
	false,
	undefined,
];

describe('P6-D8: the pushed-down list', () => {
	it('answers exactly queryRows over generated rows and parameters, both paths, every JSON type', async () => {
		const harness = started();
		const store = new DesktopStoreAdapter({
			invoke: harness.invoke,
			lease: await readyLease(harness),
		});
		const next = random(1928);
		const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)] as T;
		const rows: Row[] = [];
		for (let index = 0; index < 120; index++) {
			const row: Row = { id: `r${String(index).padStart(3, '0')}` };
			for (const key of KEYS) if (next() < 0.5) row[key] = pick(VALUES);
			// `__proto__` as an own key, as `JSON.parse` makes it.
			const stored = JSON.parse(JSON.stringify(row)) as Row;
			rows.push(stored);
			await store.create('items', stored);
		}
		await store.create('other', { id: 'r000', a: '5' });
		const stored = JSON.parse(JSON.stringify(rows)) as Row[];
		// Every key against every value, first: each JSON type meets each string form.
		for (const key of KEYS) {
			for (const value of PARAM_VALUES) {
				const params = { [key]: value };
				const wanted = queryRows(stored, params);
				expect(await store.list('items', params), JSON.stringify(params)).toEqual({
					data: wanted.rows,
					total: wanted.total,
				});
			}
		}
		let paged = 0;
		for (let index = 0; index < 400; index++) {
			const params: Record<string, string | number | boolean | undefined> = {};
			const keys = Math.floor(next() * 3);
			for (let key = 0; key < keys; key++) params[pick(KEYS)] = pick(PARAM_VALUES);
			if (next() < 0.25) params.sort = pick(['a', 'n', 'id', 'missing']);
			if (next() < 0.25) params.order = 'desc';
			if (next() < 0.4) params.limit = pick([0, 1, 3, 10, -1, 2.5, 1000]);
			if (next() < 0.4) params.offset = pick([0, 1, 5, -2, 1.5, 200]);
			const wanted = queryRows(stored, params);
			const answer = await store.list('items', params);
			expect(answer, JSON.stringify(params)).toEqual({ data: wanted.rows, total: wanted.total });
			if (params.limit !== undefined && !params.sort) paged++;
		}
		expect(paged).toBeGreaterThan(20);
		// More keys than SQL takes: the rest are `queryRows`', and nothing is paged in SQL.
		const many: Record<string, string | number> = { limit: 2 };
		for (let key = 0; key < 20; key++) many[`f${key}`] = 'x';
		const wide: Row[] = stored.map((row, index) => ({
			...row,
			...(index % 3 === 0 ? {} : { f19: 'x' }),
		}));
		const widened = started();
		const wider = new DesktopStoreAdapter({
			invoke: widened.invoke,
			lease: await readyLease(widened),
		});
		for (const row of wide) {
			for (let key = 0; key < 19; key++) row[`f${key}`] = 'x';
			await wider.create('items', row);
		}
		const wanted = queryRows(JSON.parse(JSON.stringify(wide)) as Row[], many);
		expect(wanted.total).toBeGreaterThan(2);
		expect(await wider.list('items', many)).toEqual({ data: wanted.rows, total: wanted.total });
	});
});

function record(command: string, data: unknown = command): JournalRecord {
	return {
		timestamp: '2026-01-01T00:00:00.000Z',
		command,
		input: { command },
		contextDigest: { hash: 'sha256:00' },
		result: { success: true, data },
		durationMs: 0,
	};
}

describe('P6-D8: DesktopJournalSink, as IndexedDbJournalSink', () => {
	async function sink(harness: StoreHarness) {
		const lease = await readyLease(harness);
		return new DesktopJournalSink({ invoke: harness.invoke, lease }, 0);
	}

	it('assigns seq from 1 and reads entries back in order', async () => {
		const journal = await sink(started());
		const a = await journal.append(record('a'));
		const b = await journal.append(record('b'));
		expect([a.seq, b.seq]).toEqual([1, 2]);
		expect((await journal.read()).map((entry) => [entry.seq, entry.command])).toEqual([
			[1, 'a'],
			[2, 'b'],
		]);
	});

	it('keeps concurrent appends in order', async () => {
		const journal = await sink(started());
		const names = Array.from({ length: 20 }, (_, index) => `c${index}`);
		const stored = await Promise.all(names.map((name) => journal.append(record(name))));
		expect(stored.map((entry) => entry.seq)).toEqual(names.map((_, index) => index + 1));
		expect((await journal.read()).map((entry) => entry.command)).toEqual(names);
	});

	it('continues an existing journal after a reopen and reads inclusive ranges', async () => {
		const first = started();
		const journal = await sink(first);
		await journal.append(record('a'));
		await first.close();
		// One directory: the second harness disposes of it.
		harnesses.splice(harnesses.indexOf(first), 1);
		const harness = started(first.dir);
		const opened = (await harness.invoke('store_open', {})) as {
			lease: string;
			journalLast: number;
		};
		expect(opened.journalLast).toBe(1);
		const reopened = new DesktopJournalSink(
			{ invoke: harness.invoke, lease: opened.lease },
			opened.journalLast
		);
		expect((await reopened.append(record('b'))).seq).toBe(2);
		await reopened.append(record('c'));
		await reopened.append(record('d'));
		const commands = async (range: Parameters<typeof reopened.read>[0]) =>
			(await reopened.read(range)).map((entry) => entry.command);
		expect(await commands({ from: 2, to: 3 })).toEqual(['b', 'c']);
		expect(await commands({ from: 3 })).toEqual(['c', 'd']);
		expect(await commands({ to: 1 })).toEqual(['a']);
		expect(await commands({ from: 1.5, to: 2.5 })).toEqual(['b']);
		expect(await commands({ from: 3, to: 2 })).toEqual([]);
		expect(await commands({ from: Number.NaN })).toEqual([]);
		expect(await commands({ from: 9 })).toEqual([]);
		// Endless bounds past every entry hold none.
		expect(await commands({ from: Number.POSITIVE_INFINITY })).toEqual([]);
		expect(await commands({ to: Number.NEGATIVE_INFINITY })).toEqual([]);
		expect(
			await commands({ from: Number.NEGATIVE_INFINITY, to: Number.POSITIVE_INFINITY })
		).toEqual(['a', 'b', 'c', 'd']);
	});

	it('reads the last entries of a range', async () => {
		const journal = await sink(started());
		for (const command of ['a', 'b', 'c', 'd', 'e']) await journal.append(record(command));
		const commands = async (range: Parameters<typeof journal.read>[0]) =>
			(await journal.read(range)).map((entry) => entry.command);
		expect(await commands({ last: 2 })).toEqual(['d', 'e']);
		expect(await commands({ last: 2, to: 3 })).toEqual(['b', 'c']);
		expect(await commands({ last: 3, from: 4 })).toEqual(['d', 'e']);
		expect(await commands({ last: 2, from: 1.5, to: 3.5 })).toEqual(['b', 'c']);
		expect(await commands({ last: 9 })).toEqual(['a', 'b', 'c', 'd', 'e']);
		expect(await commands({ last: 0 })).toEqual([]);
		expect(await commands({ last: 1, from: 9 })).toEqual([]);
		await expect(journal.read({ last: -1 })).rejects.toThrow(RangeError);
		await expect(journal.read({ last: 1.5 })).rejects.toThrow(RangeError);
	});

	it('stores entries as JSON values, and reads the appends started before the read', async () => {
		const journal = await sink(started());
		void journal.append(record('dated', { at: new Date(0), skipped: undefined }));
		void journal.append(record('b'));
		const entries = await journal.read();
		expect(entries.map((entry) => entry.command)).toEqual(['dated', 'b']);
		expect(entries[0]?.result).toEqual({ success: true, data: { at: '1970-01-01T00:00:00.000Z' } });
	});

	it('refuses a seq that is not the next, advancing only when a write commits', async () => {
		const harness = started();
		const lease = await readyLease(harness);
		const behind = new DesktopJournalSink({ invoke: harness.invoke, lease }, 0);
		const ahead = new DesktopJournalSink({ invoke: harness.invoke, lease }, 0);
		await ahead.append(record('a'));
		await expect(behind.append(record('b'))).rejects.toMatchObject({
			code: 'DESKTOP_JOURNAL_CONFLICT',
		});
		expect(behind.journalLast).toBe(0);
		expect((await ahead.read()).map((entry) => entry.command)).toEqual(['a']);
	});

	it('assigns consecutive seq numbers with seq first when re-appending an entry and after reopening (#6853)', async () => {
		const firstHarness = started();
		const journal = await sink(firstHarness);
		const first = await journal.append(record('a'));
		const second = await journal.append(first);
		const withTrailingSeq = { ...record('c'), seq: 99 } as JournalRecord;
		const third = await journal.append(withTrailingSeq);

		await firstHarness.close();
		harnesses.splice(harnesses.indexOf(firstHarness), 1);
		const reopenedHarness = started(firstHarness.dir);
		const opened = (await reopenedHarness.invoke('store_open', {})) as {
			lease: string;
			journalLast: number;
		};
		expect(opened.journalLast).toBe(3);

		const reopened = new DesktopJournalSink(
			{ invoke: reopenedHarness.invoke, lease: opened.lease },
			opened.journalLast
		);
		const fourth = await reopened.append(second);

		expect([first.seq, second.seq, third.seq, fourth.seq]).toEqual([1, 2, 3, 4]);
		expect([first, second, third, fourth].map((entry) => Object.keys(entry)[0])).toEqual([
			'seq',
			'seq',
			'seq',
			'seq',
		]);
		expect(reopened.journalLast).toBe(4);
		const stored = await reopened.read();
		expect(stored.map((entry) => [entry.seq, entry.command])).toEqual([
			[1, 'a'],
			[2, 'a'],
			[3, 'c'],
			[4, 'a'],
		]);
		expect(stored.map((entry) => Object.keys(entry)[0])).toEqual(['seq', 'seq', 'seq', 'seq']);
	});

	it('releases settled entries from appending while reads still wait for pending writes after a rejection (#6853)', async () => {
		const journal = await sink(started());
		await journal.append(record('a'));

		const appending = () => (journal as unknown as { appending: Promise<unknown> }).appending;
		expect(await appending()).toBeUndefined();

		const unserializable: JournalRecord = {
			...record('bad'),
			input: { big: 1n },
		};
		const failed = journal.append(unserializable);
		failed.catch(() => {});
		const pending = journal.append(record('after-rejection'));

		const entries = await journal.read();
		await expect(failed).rejects.toThrow(TypeError);
		expect((await pending).seq).toBe(2);
		expect(journal.journalLast).toBe(2);
		expect(entries.map((entry) => [entry.seq, entry.command])).toEqual([
			[1, 'a'],
			[2, 'after-rejection'],
		]);
		expect(await appending()).toBeUndefined();
	});
});

/** IndexedDB holding one record in `loam-store`, as the browser host's adapter writes it. */
async function seededIndexedDb(): Promise<IDBFactory> {
	const factory = new IDBFactory();
	const store = new IndexedDbAdapter({ name: 'loam-store', indexedDB: factory });
	await store.create('settings', { id: 'theme', value: 'dark' });
	await store.close();
	return factory;
}

async function databases(factory: IDBFactory): Promise<string[]> {
	return (await factory.databases()).map(({ name }) => String(name)).sort();
}

describe('P6-D8: the boot on the file (steps 11d and 11e)', () => {
	it('boots a new profile on the file, creating neither IndexedDB database', async () => {
		const harness = started();
		const factory = new IDBFactory();
		const boot = await openDesktopStore(harness.invoke, { indexedDB: factory });
		if (!('store' in boot)) throw new Error('expected the file');
		expect(await databases(factory)).toEqual([]);
		expect(await probeDatabase(factory, 'loam-store', 'records')).toBe('absent');
		await boot.store.create('notes', { id: 'n1' });
		await boot.journal.append(record('note-create'));
		expect(await boot.localWorkspace.persistence).toBe('persistent');
		// The next page load reads the same file, `ready`, with the journal's last `seq`.
		await harness.pageLoad();
		const reloaded = await openDesktopStore(harness.invoke, { indexedDB: factory });
		if (!('store' in reloaded)) throw new Error('expected the file');
		expect(reloaded.journal.journalLast).toBe(1);
		expect(await reloaded.store.get('notes', 'n1')).toEqual({ id: 'n1' });
		expect((await reloaded.journal.append(record('next'))).seq).toBe(2);
	});

	it('finds a database by name, deletes one with no object store, and fails a probe otherwise', async () => {
		const factory = new IDBFactory();
		expect(await probeDatabase(factory, 'loam-store', 'records')).toBe('absent');
		expect(await databases(factory)).toEqual([]);
		// A shell an aborted probe or another program left: no object store, deleted and read as absent.
		await new Promise<void>((resolve) => {
			const request = factory.open('loam-journal', 3);
			request.onsuccess = () => {
				request.result.close();
				resolve();
			};
		});
		expect(await probeDatabase(factory, 'loam-journal', 'entries')).toBe('absent');
		expect(await databases(factory)).toEqual([]);
		// A database with object stores, but not the one it should have: the probe fails, and the file is not made ready.
		await new Promise<void>((resolve) => {
			const request = factory.open('loam-store', 1);
			request.onupgradeneeded = () => request.result.createObjectStore('elsewhere');
			request.onsuccess = () => {
				request.result.close();
				resolve();
			};
		});
		expect(await probeDatabase(factory, 'loam-store', 'records')).toBe('failed');
		const harness = started();
		expect(await openDesktopStore(harness.invoke, { indexedDB: factory })).toEqual({
			indexedDB: true,
			notice: MOVE_FAILED_MESSAGE,
		});
		await harness.pageLoad();
		expect(((await harness.invoke('store_open', {})) as { state: string }).state).toBe('empty');
		// Empty databases hold nothing: the profile boots on the file.
		const empty = new IDBFactory();
		await new IndexedDbAdapter({ name: 'loam-store', indexedDB: empty }).health();
		expect(await probeDatabase(empty, 'loam-store', 'records')).toBe(0);
		const fresh = started();
		expect(await openDesktopStore(fresh.invoke, { indexedDB: empty })).toHaveProperty('store');
		// ...and the empty database is dropped once the file has committed, so no later start loads the move to check it.
		expect(await databases(empty)).toEqual([]);
	});

	it('reloads when the commit landed but its answer was lost, rather than writing to IndexedDB', async () => {
		const harness = started();
		let reloads = 0;
		// The commit reaches the host and commits; its answer never reaches the page.
		const invoke = async (command: string, args: Record<string, unknown>) => {
			const answer = await harness.invoke(command, args);
			if ((args.step as { commit?: unknown } | undefined)?.commit) throw new Error('lost');
			return answer;
		};
		const boot = await openDesktopStore(invoke, {
			indexedDB: new IDBFactory(),
			reload: () => reloads++,
		});
		expect(boot).toEqual({ notice: expect.objectContaining({ heading: 'Loam is reloading' }) });
		expect(reloads).toBe(1);
		// The next page load finds the file `ready` and boots on it.
		await harness.pageLoad();
		const next = await openDesktopStore(harness.invoke, { indexedDB: new IDBFactory() });
		expect(next).toHaveProperty('store');
		// A commit the host refused leaves the file `empty`, and IndexedDB stays the store, as before.
		const refusedHarness = started();
		const refusing = async (command: string, args: Record<string, unknown>) => {
			if ((args.step as { commit?: unknown } | undefined)?.commit)
				throw { code: 'DESKTOP_STORE_MOVE_FAILED' };
			return refusedHarness.invoke(command, args);
		};
		expect(
			await openDesktopStore(refusing, { indexedDB: new IDBFactory(), reload: () => reloads++ })
		).toEqual({ indexedDB: true, notice: MOVE_FAILED_MESSAGE });
		expect(reloads).toBe(1);
		// A file that refuses every write (a full disk, a read-only file): the commit and the abort both fail, the file
		// stays `empty`, and the run boots on IndexedDB rather than reloading again and again.
		const fullHarness = started();
		const full = async (command: string, args: Record<string, unknown>) => {
			if (command === 'store_move')
				throw { code: 'DESKTOP_STORE_MOVE_FAILED', message: 'write failed' };
			return fullHarness.invoke(command, args);
		};
		expect(
			await openDesktopStore(full, { indexedDB: new IDBFactory(), reload: () => reloads++ })
		).toEqual({ indexedDB: true, notice: MOVE_FAILED_MESSAGE });
		expect(reloads).toBe(1);
		// The commit lands, and then neither the abort nor the empty write is answered: whether the file is `ready` is not
		// known, so the run is on neither store, and the notice stands in place of the kernel.
		const silentHarness = started();
		let silent = false;
		const silence = async (command: string, args: Record<string, unknown>) => {
			if (silent) throw new Error('lost');
			const answer = await silentHarness.invoke(command, args);
			if ((args.step as { commit?: unknown } | undefined)?.commit) {
				silent = true;
				throw new Error('lost');
			}
			return answer;
		};
		expect(
			await openDesktopStore(silence, { indexedDB: new IDBFactory(), reload: () => reloads++ })
		).toEqual({ notice: MOVE_FAILED_NOTICE });
		expect(reloads).toBe(1);
		await silentHarness.pageLoad();
		expect(((await silentHarness.invoke('store_open', {})) as { state: string }).state).toBe(
			'ready'
		);
	});

	it('aborts a moving file before its zero-count commit', async () => {
		const harness = started();
		const opened = (await harness.invoke('store_open', {})) as { lease: string };
		await harness.invoke('store_move', { lease: opened.lease, step: { begin: {} } });
		await harness.invoke('store_move', {
			lease: opened.lease,
			step: { rows: { puts: [{ table: 'stray', id: 'x', value: '{}' }] } },
		});
		await harness.pageLoad();
		const boot = await openDesktopStore(harness.invoke, { indexedDB: new IDBFactory() });
		if (!('store' in boot)) throw new Error('expected the file');
		expect(await boot.store.list('stray')).toEqual({ data: [], total: 0 });
		expect(harness.stderr).toContain('loam-desktop: store move: aborted');
	});

	it('with sharedWebviewStore opens no IndexedDB database at all', async () => {
		const harness = started();
		// The harness's host never sets it; the shell reads it from `store_open`.
		const invoke = async (command: string, args: Record<string, unknown>) => {
			const answer = await harness.invoke(command, args);
			return command === 'store_open'
				? { ...(answer as object), sharedWebviewStore: true }
				: answer;
		};
		const opened: string[] = [];
		const factory = new Proxy(await seededIndexedDb(), {
			get(target, key) {
				if (key === 'open' || key === 'deleteDatabase') {
					return (name: string) => {
						opened.push(name);
						throw new Error('another data directory’s store');
					};
				}
				const value = Reflect.get(target, key) as unknown;
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});
		const boot = await openDesktopStore(invoke, { indexedDB: factory });
		expect(boot).toHaveProperty('store');
		expect(opened).toEqual([]);
		// And on a `ready` file, step 1 checks nothing either.
		await harness.pageLoad();
		expect(await openDesktopStore(invoke, { indexedDB: factory })).toHaveProperty('store');
		expect(opened).toEqual([]);
	});

	it('shows the host’s refusals in place of the kernel', async () => {
		for (const [code, notice] of [
			['DESKTOP_STORE_LOCKED', LOCKED_NOTICE],
			['DESKTOP_STORE_UNAVAILABLE', UNAVAILABLE_NOTICE],
		] as const) {
			const refused = async () => {
				throw { code, message: 'refused' };
			};
			expect(await openDesktopStore(refused)).toEqual({ notice });
		}
		// The store's own refusals still stop the boot: the origin check, `STORAGE_ERROR`, and an error with no code.
		for (const thrown of [
			'DESKTOP_ORIGIN_REFUSED',
			{ code: 'STORAGE_ERROR' },
			new Error('broken'),
		]) {
			await expect(
				openDesktopStore(
					async () => {
						throw thrown;
					},
					{ indexedDB: new IDBFactory() }
				)
			).rejects.toBeInstanceOf(Error);
		}
		// A second `store_open` in one page load: never the boot's to recover from.
		const harness = started();
		await harness.invoke('store_open', {});
		await expect(openDesktopStore(harness.invoke)).rejects.toMatchObject({ code: STORE_STALE });
	});

	it('#3551: stays on IndexedDB only for the refusal of an unregistered store_open, of each Tauri gives', async () => {
		// Each refusal Tauri gives `store_open`, as `src-tauri/tests/store_open_refusals.rs` pins it (#3551): only a
		// handler without the command stays on IndexedDB, as before step 11d; an ACL's refusal (which reads the same
		// whether the handler has the command or not) or a capability's is the notice, since IndexedDB could take writes
		// a `ready` file never sees.
		const outcomes: Record<string, unknown> = {};
		for (const { name, text } of REFUSALS) {
			outcomes[name] = await openDesktopStore(
				async () => {
					throw text;
				},
				{ indexedDB: new IDBFactory() }
			);
		}
		expect(outcomes).toEqual({
			unregistered: { indexedDB: true },
			'not-in-manifest': { notice: REFUSED_NOTICE },
			'not-granted': { notice: REFUSED_NOTICE },
			'release-acl': { notice: REFUSED_NOTICE },
		});
		expect(REFUSALS.filter(({ boot }) => boot === 'indexedDB').map(({ text }) => text)).toEqual([
			MISSING,
		]);
	});

	it('#3551: reads that refusal only as the string Tauri rejects with, and any other as the notice', async () => {
		// Any other refusal with no code of the store's is the notice: the same words for another command, or not as the
		// string Tauri rejects with.
		for (const thrown of [
			'store_open not allowed',
			'Command store_read not found',
			'Command store_open not found.',
			{ code: 'Command store_open not found' },
			{ code: 'PLUGIN_ERROR', message: 'Command store_open not found' },
		]) {
			expect(
				await openDesktopStore(async () => {
					throw thrown;
				})
			).toEqual({ notice: REFUSED_NOTICE });
		}
	});

	it('#3551: shows the notice for an answer unlike the store’s, sending nothing after store_open', async () => {
		// An answer that is not the store's, with an empty IndexedDB where the boot would otherwise make the file ready
		// through the fake: the notice too, and nothing but `store_open` is sent.
		const store = { lease: 'l', state: 'ready', journalLast: 0, sharedWebviewStore: false };
		for (const answer of [
			true,
			{},
			null,
			{ lease: 'l' },
			{ state: 'ready' },
			{ ...store, state: 'other' },
			{ ...store, state: 'empty', journalLast: undefined, sharedWebviewStore: true },
			{ ...store, journalLast: '0' },
			{ ...store, sharedWebviewStore: undefined },
		]) {
			const sent: string[] = [];
			const invoke = async (command: string) => {
				sent.push(command);
				return command === 'store_open' ? answer : null;
			};
			expect(
				await openDesktopStore(invoke, { indexedDB: new IDBFactory() }),
				JSON.stringify(answer)
			).toEqual({ notice: REFUSED_NOTICE });
			expect(sent).toEqual(['store_open']);
		}
	});
});

/** The Web Locks API, as much of it as `IndexedDbJournalSink` needs to append, in Node. */
const locks = {
	request: async (name: string, options: unknown, callback?: (lock: unknown) => unknown) =>
		(callback ?? (options as (lock: unknown) => unknown))({ name, mode: 'exclusive' }),
} as unknown as LockManager;

/** A profile on IndexedDB as the browser host left it: records in three tables and three journal entries. */
async function seededProfile(factory = new IDBFactory()) {
	const store = new IndexedDbAdapter({ name: 'loam-store', indexedDB: factory });
	await store.create('settings', { id: 'theme', value: 'dark' });
	await store.create('document', { id: 'd1', title: 'First', tags: ['a'], nested: { z: 1, a: 2 } });
	await store.create('document', { id: 'd\ud800', title: 'Lone surrogate id' });
	await store.create('app-notes', { id: 'p~x~k', value: '\u0000 and "quotes"' });
	const rows = await store.snapshot();
	await store.close();
	const sink = new IndexedDbJournalSink({ name: 'loam-journal', indexedDB: factory, locks });
	for (const command of ['a', 'b', 'c']) await sink.append(record(command));
	const entries = await sink.read();
	await sink.close();
	return { factory, rows, entries };
}

/** Wraps `invoke` so that, from the first call `dies` picks, every call fails as a page that died would. */
function dying(
	invoke: (command: string, args: Record<string, unknown>) => Promise<unknown>,
	dies: (
		command: string,
		args: Record<string, unknown>,
		calls: number
	) => 'before' | 'after' | false
) {
	let dead = false;
	let calls = 0;
	return async (command: string, args: Record<string, unknown>) => {
		if (dead) throw new Error('the page is gone');
		const when = dies(command, args, ++calls);
		if (when === 'before') {
			dead = true;
			throw new Error('the page is gone');
		}
		const answer = await invoke(command, args);
		if (when === 'after') {
			dead = true;
			throw new Error('the page is gone');
		}
		return answer;
	};
}

const stepOf = (args: Record<string, unknown>) =>
	Object.keys((args.step as Record<string, unknown> | undefined) ?? {})[0];

/** Expects the file to hold exactly the seeded profile, read as the kernel reads it. */
async function expectMoved(
	boot: Awaited<ReturnType<typeof openDesktopStore>>,
	seeded: Awaited<ReturnType<typeof seededProfile>>
) {
	if (!('store' in boot)) throw new Error(`expected the file, got ${JSON.stringify(boot)}`);
	expect(await boot.store.snapshot()).toEqual(
		seeded.rows.map(({ table, id, row }) => ({
			table: table.toWellFormed(),
			id: id.toWellFormed(),
			row,
		}))
	);
	expect(await boot.journal.read()).toEqual(seeded.entries);
	expect(boot.journal.journalLast).toBe(3);
}

describe('P6-D8: the move from IndexedDB (step 11e)', () => {
	it('moves a profile, checks it, commits moved_from, drops IndexedDB, and the journal continues', async () => {
		const harness = started();
		const seeded = await seededProfile();
		const boot = await openDesktopStore(harness.invoke, { indexedDB: seeded.factory });
		await expectMoved(boot, seeded);
		expect(await databases(seeded.factory)).toEqual([]);
		if (!('store' in boot)) return;
		expect((await boot.journal.append(record('after'))).seq).toBe(4);
		expect(boot.notices).toEqual([]);
		// `moved_from` keeps the counts and digests, which the next page load reads, and IndexedDB is not recreated.
		await harness.pageLoad();
		const opened = (await harness.invoke('store_open', {})) as {
			state: string;
			movedFrom: { counts: unknown; digests: Record<string, string> };
		};
		expect(opened.state).toBe('ready');
		expect(opened.movedFrom.counts).toEqual({
			records: { 'app-notes': 1, document: 2, settings: 1 },
			journal: 3,
		});
		expect(opened.movedFrom.digests['loam-store']).toMatch(/^[0-9a-f]{64}$/);
		expect(harness.stderr).toEqual(
			expect.arrayContaining([
				'loam-desktop: store move: begun',
				'loam-desktop: store move: committed',
			])
		);
	});

	it('finds a database by name that indexedDB.databases() does not list, and moves it in many chunks', async () => {
		const seeded = await seededProfile();
		const store = new IndexedDbAdapter({ name: 'loam-store', indexedDB: seeded.factory });
		for (let index = 0; index < 60; index++)
			await store.create('bulk', { id: `b${index}`, text: 'x'.repeat(200) });
		const rows = await store.snapshot();
		await store.close();
		const hidden = new Proxy(seeded.factory, {
			get(target, key) {
				if (key === 'databases') return async () => [];
				const value = Reflect.get(target, key) as unknown;
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});
		process.env.LOAM_DESKTOP_STORE_CHUNK_BYTES = '2048';
		const harness = (() => {
			try {
				return started();
			} finally {
				delete process.env.LOAM_DESKTOP_STORE_CHUNK_BYTES;
			}
		})();
		const boot = await openDesktopStore(harness.invoke, { indexedDB: hidden });
		await expectMoved(boot, { ...seeded, rows });
		expect(harness.stderr.filter((line) => line.includes('written')).length).toBeGreaterThan(3);
		expect(await databases(seeded.factory)).toEqual([]);
	});

	it.each([
		[
			'after begin',
			(_command: string, args: Record<string, unknown>) =>
				stepOf(args) === 'rows' ? 'before' : false,
		],
		[
			'after a chunk',
			(_: string, args: Record<string, unknown>) => (stepOf(args) === 'journal' ? 'before' : false),
		],
		[
			'after the check',
			(_: string, args: Record<string, unknown>) => (stepOf(args) === 'commit' ? 'before' : false),
		],
	] as const)(
		'an interruption %s leaves IndexedDB whole, and the next start moves it',
		async (_, dies) => {
			const harness = started();
			const seeded = await seededProfile();
			const first = await openDesktopStore(dying(harness.invoke, dies), {
				indexedDB: seeded.factory,
			});
			// The page is gone, so no answer says whether the file is `ready`: it boots on neither store.
			expect(first).toEqual({ notice: MOVE_FAILED_NOTICE });
			expect(await databases(seeded.factory)).toEqual(['loam-journal', 'loam-store']);
			await harness.pageLoad();
			await expectMoved(
				await openDesktopStore(harness.invoke, { indexedDB: seeded.factory }),
				seeded
			);
			expect(await databases(seeded.factory)).toEqual([]);
		}
	);

	it('an interruption after commit, or a drop another connection blocks, is finished at the next start, with no second move', async () => {
		const harness = started();
		const seeded = await seededProfile();
		// The commit lands; the page dies before its answer arrives, and before any drop.
		const first = await openDesktopStore(
			dying(harness.invoke, (_, args) => (stepOf(args) === 'commit' ? 'after' : false)),
			{ indexedDB: seeded.factory }
		);
		expect('store' in first).toBe(false);
		expect(await databases(seeded.factory)).toEqual(['loam-journal', 'loam-store']);
		await harness.pageLoad();
		const begun = harness.stderr.filter((line) => line.endsWith('store move: begun')).length;
		// Step 1: each database equal to `moved_from`'s is dropped. Here another connection to `loam-journal`, which does
		// not close when asked, blocks its drop: the drop gives up, and leaves nothing queued to run once it closes.
		const holder = await new Promise<IDBDatabase>((resolve) => {
			const request = seeded.factory.open('loam-journal');
			request.onsuccess = () => resolve(request.result);
		});
		const second = await openDesktopStore(harness.invoke, { indexedDB: seeded.factory });
		await expectMoved(second, seeded);
		if ('store' in second) expect(second.notices).toEqual([]);
		expect(await databases(seeded.factory)).toEqual(['loam-journal']);
		// What that connection writes after the drop gave up is not erased when it closes.
		await new Promise<void>((resolve, reject) => {
			const transaction = holder.transaction('entries', 'readwrite');
			transaction.objectStore('entries').put({ seq: 99, command: 'late' });
			transaction.oncomplete = () => resolve();
			transaction.onerror = () => reject(transaction.error);
		});
		holder.close();
		await new Promise((resolve) => setTimeout(resolve, 50));
		const late = new IndexedDbJournalSink({
			name: 'loam-journal',
			indexedDB: seeded.factory,
			locks,
		});
		expect((await late.read()).map(({ seq }) => seq)).toEqual([1, 2, 3, 99]);
		await late.close();
		// The next start keeps it, unlike what was moved, with the notice; the file is as it was.
		await harness.pageLoad();
		const third = await openDesktopStore(harness.invoke, { indexedDB: seeded.factory });
		await expectMoved(third, seeded);
		if ('store' in third) expect(third.notices).toEqual([LEFTOVER_MESSAGE]);
		expect(await databases(seeded.factory)).toEqual(['loam-journal']);
		expect(harness.stderr.filter((line) => line.endsWith('store move: begun')).length).toBe(begun);
	});

	it('a crash mid-move or after the commit, the app killed and started again, moves once and finishes the drop', async () => {
		for (const at of ['rows', 'commit'] as const) {
			const seeded = await seededProfile();
			// Not in `harnesses`: it is killed here, and the next process owns the directory.
			const crashed = StoreHarness.start();
			const boot = await openDesktopStore(
				dying(crashed.invoke, (_, args) => (stepOf(args) === at ? 'after' : false)),
				{ indexedDB: seeded.factory, reload: () => undefined }
			);
			expect('store' in boot, at).toBe(false);
			await crashed.kill();
			expect(await databases(seeded.factory)).toEqual(['loam-journal', 'loam-store']);
			const restarted = started(crashed.dir);
			await expectMoved(
				await openDesktopStore(restarted.invoke, { indexedDB: seeded.factory }),
				seeded
			);
			expect(await databases(seeded.factory), at).toEqual([]);
			expect(restarted.stderr.filter((line) => line.endsWith('store move: begun')).length, at).toBe(
				at === 'rows' ? 1 : 0
			);
		}
	});

	it('a row that reads back changed fails the check: aborted, IndexedDB unchanged, and the run stays on IndexedDB', async () => {
		const harness = started();
		const seeded = await seededProfile();
		// A copy changed on its way, as IPC would carry it: the page's own rows are left as they are.
		const tampering = async (command: string, args: Record<string, unknown>) => {
			const rows = (args.step as { rows?: { puts: Array<{ value: string }> } } | undefined)?.rows;
			if (!rows) return harness.invoke(command, args);
			const puts = rows.puts.map((put, index) =>
				index === 0 ? { ...put, value: '{"changed":true}' } : put
			);
			return harness.invoke(command, { ...args, step: { rows: { puts } } });
		};
		expect(await openDesktopStore(tampering, { indexedDB: seeded.factory })).toEqual({
			indexedDB: true,
			notice: MOVE_FAILED_MESSAGE,
		});
		expect(await databases(seeded.factory)).toEqual(['loam-journal', 'loam-store']);
		const store = new IndexedDbAdapter({ name: 'loam-store', indexedDB: seeded.factory });
		expect(await store.snapshot()).toEqual(seeded.rows);
		await store.close();
		await harness.pageLoad();
		expect(((await harness.invoke('store_open', {})) as { state: string }).state).toBe('empty');
		expect(harness.stderr).toContain('loam-desktop: store move: aborted');
	});

	it('keeps a record IndexedDB gained after the move, with the notice, and drops nothing', async () => {
		const harness = started();
		const seeded = await seededProfile();
		await expectMoved(
			await openDesktopStore(harness.invoke, { indexedDB: seeded.factory }),
			seeded
		);
		// An older bundle wrote IndexedDB again after the move (10.3's `cli` mode).
		const older = new IndexedDbAdapter({ name: 'loam-store', indexedDB: seeded.factory });
		await older.create('settings', { id: 'later', value: 'kept' });
		await older.close();
		await harness.pageLoad();
		const next = await openDesktopStore(harness.invoke, { indexedDB: seeded.factory });
		if (!('store' in next)) throw new Error('expected the file');
		expect(next.notices).toEqual([LEFTOVER_MESSAGE]);
		expect(await databases(seeded.factory)).toEqual(['loam-store']);
		const kept = new IndexedDbAdapter({ name: 'loam-store', indexedDB: seeded.factory });
		expect(await kept.get('settings', 'later')).toEqual({ id: 'later', value: 'kept' });
		await kept.close();
	});

	it('fails a move where two ids become one when made well-formed, changing nothing', async () => {
		const harness = started();
		const factory = new IDBFactory();
		const store = new IndexedDbAdapter({ name: 'loam-store', indexedDB: factory });
		await store.create('document', { id: 'd\ud800', title: 'one' });
		await store.create('document', { id: 'd\udc00', title: 'two' });
		await store.close();
		expect(await openDesktopStore(harness.invoke, { indexedDB: factory })).toEqual({
			indexedDB: true,
			notice: MOVE_FAILED_MESSAGE,
		});
		expect(await databases(factory)).toEqual(['loam-store']);
		await harness.pageLoad();
		expect(((await harness.invoke('store_open', {})) as { state: string }).state).toBe('empty');
	});

	it('moves tables named as members of Object.prototype', async () => {
		const harness = started();
		const factory = new IDBFactory();
		const store = new IndexedDbAdapter({ name: 'loam-store', indexedDB: factory });
		for (const table of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
			await store.create(table, { id: 'x' });
			await store.create(table, { id: 'y' });
		}
		await store.close();
		const boot = await openDesktopStore(harness.invoke, { indexedDB: factory });
		if (!('store' in boot)) throw new Error(`expected the file, got ${JSON.stringify(boot)}`);
		expect(await boot.store.list('__proto__')).toMatchObject({ total: 2 });
		expect(await databases(factory)).toEqual([]);
		await harness.pageLoad();
		const opened = (await harness.invoke('store_open', {})) as {
			movedFrom: { counts: { records: Record<string, number> } };
		};
		expect(Object.entries(opened.movedFrom.counts.records).sort()).toEqual([
			['__proto__', 2],
			['constructor', 2],
			['hasOwnProperty', 2],
			['toString', 2],
		]);
	});

	it('neither moves nor drops a database with an object store the move does not know', async () => {
		const factory = new IDBFactory();
		await new Promise<void>((resolve) => {
			const request = factory.open('loam-store', 1);
			request.onupgradeneeded = () => {
				request.result
					.createObjectStore('records', { keyPath: ['table', 'id'] })
					.put({ table: 'notes', id: 'n1', row: { id: 'n1' } });
				request.result.createObjectStore('elsewhere');
			};
			request.onsuccess = () => {
				request.result.close();
				resolve();
			};
		});
		const harness = started();
		expect(await openDesktopStore(harness.invoke, { indexedDB: factory })).toEqual({
			indexedDB: true,
			notice: MOVE_FAILED_MESSAGE,
		});
		// On a `ready` file too, step 1 keeps it, with the notice.
		const ready = started();
		await readyLease(ready);
		await ready.pageLoad();
		const boot = await openDesktopStore(ready.invoke, { indexedDB: factory });
		if (!('store' in boot)) throw new Error('expected the file');
		expect(boot.notices).toEqual([LEFTOVER_MESSAGE]);
		expect(await databases(factory)).toEqual(['loam-store']);
	});

	it('on a ready file with no moved_from, keeps records IndexedDB gained and drops an empty database', async () => {
		const harness = started();
		await readyLease(harness);
		await harness.pageLoad();
		// An older bundle wrote IndexedDB after the new profile's file was made `ready`, and opened an empty journal.
		const factory = new IDBFactory();
		const older = new IndexedDbAdapter({ name: 'loam-store', indexedDB: factory });
		await older.create('notes', { id: 'n1' });
		await older.close();
		const journal = new IndexedDbJournalSink({ name: 'loam-journal', indexedDB: factory, locks });
		await journal.read();
		await journal.close();
		expect(await databases(factory)).toEqual(['loam-journal', 'loam-store']);
		const boot = await openDesktopStore(harness.invoke, { indexedDB: factory });
		if (!('store' in boot)) throw new Error('expected the file');
		expect(boot.notices).toEqual([LEFTOVER_MESSAGE]);
		expect(await databases(factory)).toEqual(['loam-store']);
	});

	it('keeps a database step 1 cannot read, with the notice', async () => {
		const harness = started();
		await readyLease(harness);
		await harness.pageLoad();
		const factory = new IDBFactory();
		await new Promise<void>((resolve) => {
			const request = factory.open('loam-store', 2);
			request.onupgradeneeded = () => request.result.createObjectStore('elsewhere');
			request.onsuccess = () => {
				request.result.close();
				resolve();
			};
		});
		const boot = await openDesktopStore(harness.invoke, { indexedDB: factory });
		if (!('store' in boot)) throw new Error('expected the file');
		expect(boot.notices).toEqual([LEFTOVER_MESSAGE]);
		expect(await databases(factory)).toEqual(['loam-store']);
	});

	it('chunks within the bound, a separator counted for each item', () => {
		expect(chunk([1, 2, 3, 4, 5], 20, () => 9).map((piece) => piece.length)).toEqual([2, 2, 1]);
		// A limit above what the host reads is held to it.
		const big = chunk([1, 2, 3], Number.MAX_SAFE_INTEGER, () => 30 * 1024 * 1024);
		expect(big.map((piece) => piece.length)).toEqual([2, 1]);
		expect(() => chunk([1], 1024, () => 64 * 1024 * 1024)).toThrow('larger than the host takes');
	});

	it('hashes as SHA-256 does, at every padding boundary', () => {
		for (const length of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 100_003]) {
			const input = new Uint8Array(length).map((_, index) => (index * 31 + length) & 0xff);
			expect(sha256Hex(input), String(length)).toBe(
				createHash('sha256').update(input).digest('hex')
			);
		}
	});

	it('drops nothing when another open reached the version its drop asks for first', async () => {
		const seeded = await seededProfile();
		const expected = {
			count: seeded.rows.length,
			digest: storeDigest(
				seeded.rows.map(({ table, id, row }) => ({
					table: table.toWellFormed(),
					id: id.toWellFormed(),
					value: JSON.stringify(row),
				}))
			),
		};
		// Just before the drop's own versioned open, another asks for that version and adds a store: it is queued
		// first, so the drop's open finds the version made and runs no upgrade of its own.
		const racing = new Proxy(seeded.factory, {
			get(target, key) {
				if (key === 'open') {
					return (name: string, version?: number) => {
						if (version !== undefined) {
							const other = target.open(name, version);
							other.onupgradeneeded = () => other.result.createObjectStore('raced');
							other.onsuccess = () => other.result.close();
						}
						return target.open(name, version);
					};
				}
				const value = Reflect.get(target, key) as unknown;
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});
		expect(await dropVerified(racing, 'loam-store', expected)).toBe('kept');
		expect(await databases(seeded.factory)).toEqual(['loam-journal', 'loam-store']);
		const store = new IndexedDbAdapter({ name: 'loam-store', indexedDB: seeded.factory });
		await expect(store.snapshot()).rejects.toThrow();
		await store.close();
		// Without the race, the same drop removes the database.
		const clean = await seededProfile();
		expect(await dropVerified(clean.factory, 'loam-store', expected)).toBe('dropped');
		expect(await databases(clean.factory)).toEqual(['loam-journal']);
	});

	it('reads a database with an empty store of its own and another store as failed, never as empty', async () => {
		const factory = new IDBFactory();
		await new Promise<void>((resolve) => {
			const request = factory.open('loam-store', 1);
			request.onupgradeneeded = () => {
				request.result.createObjectStore('records', { keyPath: ['table', 'id'] });
				request.result.createObjectStore('elsewhere').put('kept', 'k');
			};
			request.onsuccess = () => {
				request.result.close();
				resolve();
			};
		});
		expect(await probeDatabase(factory, 'loam-store', 'records')).toBe('failed');
		const harness = started();
		expect(await openDesktopStore(harness.invoke, { indexedDB: factory })).toEqual({
			indexedDB: true,
			notice: MOVE_FAILED_MESSAGE,
		});
		await harness.pageLoad();
		expect(((await harness.invoke('store_open', {})) as { state: string }).state).toBe('empty');
	});

	it('keeps a record written between the move’s read and its drop, with the notice, on this very start', async () => {
		const harness = started();
		const seeded = await seededProfile();
		// The commit answers; then, before the drop, something writes IndexedDB again.
		const writing = async (command: string, args: Record<string, unknown>) => {
			const answer = await harness.invoke(command, args);
			if ((args.step as { commit?: unknown } | undefined)?.commit) {
				const late = new IndexedDbAdapter({ name: 'loam-store', indexedDB: seeded.factory });
				await late.create('settings', { id: 'late', value: 'kept' });
				await late.close();
			}
			return answer;
		};
		const boot = await openDesktopStore(writing, { indexedDB: seeded.factory });
		await expectMoved(boot, seeded);
		if ('store' in boot) expect(boot.notices).toEqual([LEFTOVER_MESSAGE]);
		expect(await databases(seeded.factory)).toEqual(['loam-store']);
		// And an empty database that gains a record after the zero-count commit, likewise.
		const fresh = started();
		const factory = new IDBFactory();
		const empty = new IndexedDbAdapter({ name: 'loam-store', indexedDB: factory });
		await empty.health();
		await empty.close();
		const filling = async (command: string, args: Record<string, unknown>) => {
			const answer = await fresh.invoke(command, args);
			if ((args.step as { commit?: unknown } | undefined)?.commit) {
				const late = new IndexedDbAdapter({ name: 'loam-store', indexedDB: factory });
				await late.create('settings', { id: 'late' });
				await late.close();
			}
			return answer;
		};
		const next = await openDesktopStore(filling, { indexedDB: factory });
		if (!('store' in next)) throw new Error('expected the file');
		expect(next.notices).toEqual([LEFTOVER_MESSAGE]);
		expect(await databases(factory)).toEqual(['loam-store']);
	});

	it('on a ready file, keeps whatever IndexedDB holds when IndexedDB cannot be reached, with the notice', async () => {
		const harness = started();
		await readyLease(harness);
		await harness.pageLoad();
		const refusing = {
			get indexedDB(): IDBFactory {
				throw new DOMException('refused', 'SecurityError');
			},
		};
		const boot = await openDesktopStore(harness.invoke, refusing);
		if (!('store' in boot)) throw new Error('expected the file');
		expect(boot.notices).toEqual([LEFTOVER_MESSAGE]);
	});

	it('digests each database as 10.5 says, so the webview and the drop agree', async () => {
		const rows = [
			{ table: 'b', id: '2', value: '{"id":"2"}' },
			{ table: 'a', id: '1', value: '{"id":"1"}' },
		];
		const lines = '["a","1","{\\"id\\":\\"1\\"}"]\n["b","2","{\\"id\\":\\"2\\"}"]\n';
		const expected = createHash('sha256').update(lines, 'utf8').digest('hex');
		expect(await storeDigest(rows)).toBe(expected);
		expect(
			await journalDigest([
				{ seq: 2, entry: '{"seq":2}' },
				{ seq: 1, entry: '{"seq":1}' },
			])
		).toBe(
			createHash('sha256')
				.update('[1,"{\\"seq\\":1}"]\n[2,"{\\"seq\\":2}"]\n', 'utf8')
				.digest('hex')
		);
	});
});
