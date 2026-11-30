/**
 * P6-D8 (phase 6 specification, 10.5, "Conformance and tests"), against the real Rust store through `store_harness`:
 * `DesktopStoreAdapter` passes `runDataAdapterContract`, every case; `list` answers exactly `queryRows`' over generated
 * rows and parameters; `DesktopJournalSink` passes `IndexedDbJournalSink`'s cases; and the boot puts a new profile on
 * the file while a profile whose IndexedDB holds records stays there until step 11e.
 */
import type { JournalRecord } from '@lushly-dev/afd-core';
import { IndexedDbAdapter } from '@lushly-dev/local-db/indexeddb';
import { queryRows, type Row } from '@lushly-dev/local-db/support';
import { runDataAdapterContract } from '@lushly-dev/local-db/testing';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it } from 'vitest';
import {
	DesktopJournalSink,
	DesktopStoreAdapter,
	LOCKED_NOTICE,
	openDesktopStore,
	probeDatabase,
	STORE_STALE,
	UNAVAILABLE_NOTICE,
} from '../../../web/src/desktop-store.ts';
import { readyLease, StoreHarness } from './harness.ts';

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

describe('P6-D8: the boot on the file, for a profile whose IndexedDB holds nothing (step 11d)', () => {
	it('boots a new profile on the file, creating neither IndexedDB database', async () => {
		const harness = started();
		const factory = new IDBFactory();
		const boot = await openDesktopStore(harness.invoke, { indexedDB: factory });
		if (!boot || 'notice' in boot) throw new Error('expected the file');
		expect(await databases(factory)).toEqual([]);
		expect(await probeDatabase(factory, 'loam-store', 'records')).toBe('absent');
		await boot.store.create('notes', { id: 'n1' });
		await boot.journal.append(record('note-create'));
		expect(await boot.localWorkspace.persistence).toBe('persistent');
		// The next page load reads the same file, `ready`, with the journal's last `seq`.
		await harness.pageLoad();
		const reloaded = await openDesktopStore(harness.invoke, { indexedDB: factory });
		if (!reloaded || 'notice' in reloaded) throw new Error('expected the file');
		expect(reloaded.journal.journalLast).toBe(1);
		expect(await reloaded.store.get('notes', 'n1')).toEqual({ id: 'n1' });
		expect((await reloaded.journal.append(record('next'))).seq).toBe(2);
	});

	it('stays on IndexedDB while it holds records, leaving the file empty for the move', async () => {
		const harness = started();
		const factory = await seededIndexedDb();
		expect(await openDesktopStore(harness.invoke, { indexedDB: factory })).toBeUndefined();
		await harness.pageLoad();
		const opened = (await harness.invoke('store_open', {})) as { state: string };
		expect(opened.state).toBe('empty');
		const store = new IndexedDbAdapter({ name: 'loam-store', indexedDB: factory });
		expect(await store.get('settings', 'theme')).toEqual({ id: 'theme', value: 'dark' });
		await store.close();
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
		expect(await openDesktopStore(harness.invoke, { indexedDB: factory })).toBeUndefined();
		await harness.pageLoad();
		expect(((await harness.invoke('store_open', {})) as { state: string }).state).toBe('empty');
		// Empty databases hold nothing: the profile boots on the file.
		const empty = new IDBFactory();
		await new IndexedDbAdapter({ name: 'loam-store', indexedDB: empty }).health();
		expect(await probeDatabase(empty, 'loam-store', 'records')).toBe(0);
		const fresh = started();
		expect(await openDesktopStore(fresh.invoke, { indexedDB: empty })).toHaveProperty('store');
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
		).toBeUndefined();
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
		).toBeUndefined();
		expect(reloads).toBe(1);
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
		if (!boot || 'notice' in boot) throw new Error('expected the file');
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
		// A host without the store's commands, or an answer that is not the store's: IndexedDB, as before step 11d.
		expect(
			await openDesktopStore(async () => {
				throw 'Command store_open not found';
			})
		).toBeUndefined();
		// With an empty IndexedDB, where the boot would otherwise make the file ready through the fake.
		for (const answer of [true, {}]) {
			expect(
				await openDesktopStore(async () => answer, { indexedDB: new IDBFactory() })
			).toBeUndefined();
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
});
