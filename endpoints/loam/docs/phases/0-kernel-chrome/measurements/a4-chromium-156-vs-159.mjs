#!/usr/bin/env node
/**
 * Controlled A4 (2,000 documents, 20,000 links) benchmark comparing Chromium 156 and 159 (#3371).
 *
 * Isolates:
 *   1. Exact A4 rebuild (`IndexedDbAdapter` + `createDocumentIndex`) vs `MemoryAdapter` control,
 *      database reopen, median per-transaction overhead, `getAll` vs `getAllKeys` vs `count` vs
 *      `openCursor` (reading `cursor.value.row`), secondary index vs primary-key range, and a
 *      dedicated unindexed object store.
 *   2. Backend and flag isolation across five rotated configurations: four on-disk profiles
 *      (156 LevelDB, 156 SQLite, 159 LevelDB, 159 SQLite via
 *      `--enable-features=IdbSqliteBackingStore,IdbSqliteOnDiskRollout`, identifying SQLite
 *      positively by the 16-byte `SQLite format 3\0` file header) plus a Chromium 159 incognito
 *      negative control with `--disable-features=IdbSqliteBackingStore,IdbSqliteOnDiskRollout`.
 *   3. Per-record value-read scaling (20,000 copies of integer `42` vs 20,000 links vs 200 chunks
 *      of 100 vs 1 record, plus pure-JS `structuredClone` controls) and IndexedDB read-API
 *      candidates (`getAll`, primary-key range, `durability: 'relaxed'` control, `getAllRecords`,
 *      chunked `getAll`, parallel `readonly` transactions, multi-range single transaction).
 *
 * Prerequisites: `pnpm -F "@lushly-dev/loam-web..." build` and both Chromium binaries installed.
 *
 * Usage:
 *   node endpoints/loam/docs/phases/0-kernel-chrome/measurements/a4-chromium-156-vs-159.mjs \
 *     [--chromium-156 <path>] [--chromium-159 <path>] [--trials 3] [--out <json-path>]
 */

import {
	closeSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { cpus, homedir, loadavg, platform, release, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../../../../..');
const WEB_ROOT = join(REPO, 'endpoints/loam/packages/web');
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'utf8');

function parseArgs(argv) {
	const home = homedir();
	const opts = {
		chromium156: join(
			home,
			'.cache/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-linux64/chrome-headless-shell'
		),
		chromium159: join(
			home,
			'.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell'
		),
		trials: 3,
		out: join(HERE, 'results/a4-chromium-156-vs-159.json'),
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const next = argv[i + 1];
		if (arg === '--chromium-156' && next) {
			opts.chromium156 = next;
			i++;
		} else if (arg === '--chromium-159' && next) {
			opts.chromium159 = next;
			i++;
		} else if (arg === '--trials' && next) {
			opts.trials = Number.parseInt(next, 10);
			i++;
		} else if (arg === '--out' && next) {
			opts.out = resolve(next);
			i++;
		}
	}
	return opts;
}

const OPTS = parseArgs(process.argv.slice(2));
const req = createRequire(join(WEB_ROOT, 'package.json'));
const { build } = await import(req.resolve('vite'));
const { chromium } = req('playwright');
const { zodJitlessByDefault } = await import(join(WEB_ROOT, 'scripts/narrow-zod.mjs'));

const PAGE_SOURCE = `
import {
	createDocumentIndex,
	createReferenceWorkspace,
	LINK_TABLE,
} from '@lushly-dev/loam-kernel/testing';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { IndexedDbAdapter } from '@lushly-dev/local-db/indexeddb';

function settle(request) {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

function openRaw(name, version = 1) {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(name, version);
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

function waitTx(tx) {
	return new Promise((resolve, reject) => {
		tx.oncomplete = () => resolve();
		tx.onabort = () => reject(tx.error ?? new Error('aborted'));
		tx.onerror = () => reject(tx.error ?? new Error('error'));
	});
}

function makeWorkspace() {
	return createReferenceWorkspace({
		seed: 'phase-2',
		size: 1,
		documents: 2_000,
		documentType: { type: 'notes', instance: 'notes' },
		links: 20_000,
	});
}

function makeSeedOps(linked) {
	return [
		...linked.documents.map((record) => ({
			method: 'PUT',
			path: '/document/' + record.id,
			body: record,
		})),
		...linked.links.map((link) => ({
			method: 'PUT',
			path: '/' + LINK_TABLE + '/' + link.id,
			body: link,
		})),
	];
}

async function runPart1() {
	const linked = makeWorkspace();
	const firstDoc = linked.documents[0].id;
	const expectedFound =
		linked.links.filter((l) => l.from === firstDoc || l.to === firstDoc).length +
		linked.links.filter((l) => l.from === firstDoc && l.to === firstDoc).length;
	const seedOps = makeSeedOps(linked);

	// Memory control
	const memStore = new MemoryAdapter();
	await memStore.batch(seedOps);
	const memStart = performance.now();
	const memFound = await createDocumentIndex(memStore).of(firstDoc);
	const a4MemoryMs = performance.now() - memStart;

	// Exact A4 over IndexedDbAdapter (warm connection after batch, matching accelerators.ts)
	const dbName = 'a4-p1-' + Date.now() + '-' + Math.random().toString(36).slice(2);
	const idbStore = new IndexedDbAdapter({ name: dbName });
	const seedStart = performance.now();
	await idbStore.batch(seedOps);
	const idbSeedMs = performance.now() - seedStart;

	const a4Start = performance.now();
	const idbFound = await createDocumentIndex(idbStore).of(firstDoc);
	const a4IdbMs = performance.now() - a4Start;

	const a4SecondStart = performance.now();
	const idbFound2 = await createDocumentIndex(idbStore).of(firstDoc);
	const a4IdbSecondMs = performance.now() - a4SecondStart;

	// Reopen of the populated 22,000-record database inside the live context
	await idbStore.close();
	const openStart = performance.now();
	const rawDb = await openRaw(dbName, 1);
	const reopenMs = performance.now() - openStart;

	// Median per-transaction overhead (10 single-key readonly transactions)
	const txSamples = [];
	for (let i = 0; i < 10; i++) {
		const t0 = performance.now();
		const tx = rawDb.transaction('records', 'readonly');
		const done = waitTx(tx);
		await settle(tx.objectStore('records').get([LINK_TABLE, '__missing__']));
		await done;
		txSamples.push(performance.now() - t0);
	}
	txSamples.sort((a, b) => a - b);
	const txOverheadMedianMs = (txSamples[4] + txSamples[5]) / 2;

	// Phase breakdown of current readTable (index('table').getAll(LINK_TABLE))
	const phaseStart = performance.now();
	const txIdx = rawDb.transaction('records', 'readonly');
	const txIdxDone = waitTx(txIdx);
	const reqStart = performance.now();
	const idxStored = await settle(txIdx.objectStore('records').index('table').getAll(LINK_TABLE));
	const idxReqMs = performance.now() - reqStart;
	const unwrapStart = performance.now();
	const idxRows = idxStored.map((entry) => entry.row);
	const unwrapMs = performance.now() - unwrapStart;
	const tailStart = performance.now();
	await txIdxDone;
	const idxTxTailMs = performance.now() - tailStart;
	const idxTotalMs = performance.now() - phaseStart;

	const mapStart = performance.now();
	const fromMap = new Map();
	const toMap = new Map();
	for (const link of idxRows) {
		let fb = fromMap.get(link.from);
		if (!fb) {
			fb = new Map();
			fromMap.set(link.from, fb);
		}
		fb.set(link.id, link);
		let tb = toMap.get(link.to);
		if (!tb) {
			tb = new Map();
			toMap.set(link.to, tb);
		}
		tb.set(link.id, link);
	}
	const jsMapBuildMs = performance.now() - mapStart;

	// Primary-key range getAll
	const pkRange = IDBKeyRange.bound([LINK_TABLE, ''], [LINK_TABLE, []], false, true);
	const pkStart = performance.now();
	const txPk = rawDb.transaction('records', 'readonly');
	const txPkDone = waitTx(txPk);
	const pkStored = await settle(txPk.objectStore('records').getAll(pkRange));
	await txPkDone;
	const pkTotalMs = performance.now() - pkStart;

	// Key-only reads (no value deserialization)
	const idxKeysStart = performance.now();
	{
		const tx = rawDb.transaction('records', 'readonly');
		const done = waitTx(tx);
		const keys = await settle(tx.objectStore('records').index('table').getAllKeys(LINK_TABLE));
		await done;
		if (keys.length !== 20_000) throw new Error('idxKeys length mismatch');
	}
	const idxGetAllKeysMs = performance.now() - idxKeysStart;

	const pkKeysStart = performance.now();
	{
		const tx = rawDb.transaction('records', 'readonly');
		const done = waitTx(tx);
		const keys = await settle(tx.objectStore('records').getAllKeys(pkRange));
		await done;
		if (keys.length !== 20_000) throw new Error('pkKeys length mismatch');
	}
	const pkGetAllKeysMs = performance.now() - pkKeysStart;

	// Counts
	const idxCountStart = performance.now();
	{
		const tx = rawDb.transaction('records', 'readonly');
		const done = waitTx(tx);
		const n = await settle(tx.objectStore('records').index('table').count(LINK_TABLE));
		await done;
		if (n !== 20_000) throw new Error('idxCount mismatch');
	}
	const idxCountMs = performance.now() - idxCountStart;

	const pkCountStart = performance.now();
	{
		const tx = rawDb.transaction('records', 'readonly');
		const done = waitTx(tx);
		const n = await settle(tx.objectStore('records').count(pkRange));
		await done;
		if (n !== 20_000) throw new Error('pkCount mismatch');
	}
	const pkCountMs = performance.now() - pkCountStart;

	// Cursors (reading cursor.value.row to trigger Blink value deserialization as readCursorPage does)
	const idxCursorStart = performance.now();
	const idxCursorCount = await new Promise((resolve, reject) => {
		const tx = rawDb.transaction('records', 'readonly');
		let count = 0;
		const request = tx.objectStore('records').index('table').openCursor(LINK_TABLE);
		request.onsuccess = () => {
			const cursor = request.result;
			if (!cursor) return;
			if (cursor.value?.row?.id) count++;
			cursor.continue();
		};
		request.onerror = () => reject(request.error);
		tx.oncomplete = () => resolve(count);
		tx.onabort = () => reject(tx.error);
	});
	const idxCursorMs = performance.now() - idxCursorStart;

	const pkCursorStart = performance.now();
	const pkCursorCount = await new Promise((resolve, reject) => {
		const tx = rawDb.transaction('records', 'readonly');
		let count = 0;
		const request = tx.objectStore('records').openCursor(pkRange);
		request.onsuccess = () => {
			const cursor = request.result;
			if (!cursor) return;
			if (cursor.value?.row?.id) count++;
			cursor.continue();
		};
		request.onerror = () => reject(request.error);
		tx.oncomplete = () => resolve(count);
		tx.onabort = () => reject(tx.error);
	});
	const pkCursorMs = performance.now() - pkCursorStart;

	rawDb.close();

	// Dedicated unindexed object store holding raw link objects directly
	const dedName = 'a4-ded-' + Date.now() + '-' + Math.random().toString(36).slice(2);
	const dedDb = await new Promise((resolve, reject) => {
		const request = indexedDB.open(dedName, 1);
		request.onupgradeneeded = () => {
			request.result.createObjectStore('links', { keyPath: 'id' });
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
	{
		const tx = dedDb.transaction('links', 'readwrite');
		const store = tx.objectStore('links');
		for (const link of linked.links) store.put(link);
		tx.commit?.();
		await waitTx(tx);
	}
	const dedStart = performance.now();
	let dedCount = 0;
	{
		const tx = dedDb.transaction('links', 'readonly');
		const done = waitTx(tx);
		const all = await settle(tx.objectStore('links').getAll());
		dedCount = all.length;
		await done;
	}
	const dedGetAllMs = performance.now() - dedStart;
	dedDb.close();

	if (memFound.out.length + memFound.in.length !== expectedFound) throw new Error('memFound mismatch');
	if (idbFound.out.length + idbFound.in.length !== expectedFound) throw new Error('idbFound mismatch');
	if (idbFound2.out.length + idbFound2.in.length !== expectedFound) throw new Error('idbFound2 mismatch');
	if (
		idxStored.length !== 20_000 ||
		pkStored.length !== 20_000 ||
		idxCursorCount !== 20_000 ||
		pkCursorCount !== 20_000 ||
		dedCount !== 20_000
	) {
		throw new Error('record count mismatch');
	}

	return {
		a4MemoryMs,
		idbSeedMs,
		a4IdbMs,
		a4IdbSecondMs,
		reopenMs,
		txOverheadMedianMs,
		idxReqMs,
		idxTxTailMs,
		idxTotalMs,
		unwrapMs,
		jsMapBuildMs,
		pkTotalMs,
		idxGetAllKeysMs,
		pkGetAllKeysMs,
		idxCountMs,
		pkCountMs,
		idxCursorMs,
		pkCursorMs,
		dedGetAllMs,
	};
}

async function runPart2Backend() {
	const linked = makeWorkspace();
	const firstDoc = linked.documents[0].id;
	const expectedFound =
		linked.links.filter((l) => l.from === firstDoc || l.to === firstDoc).length +
		linked.links.filter((l) => l.from === firstDoc && l.to === firstDoc).length;
	const seedOps = makeSeedOps(linked);

	const mem = new MemoryAdapter();
	await mem.batch(seedOps);
	const m0 = performance.now();
	const memFound = await createDocumentIndex(mem).of(firstDoc);
	const a4MemoryMs = performance.now() - m0;

	const dbName = 'a4-p2-' + Date.now() + '-' + Math.random().toString(36).slice(2);
	const idb = new IndexedDbAdapter({ name: dbName });
	await idb.batch(seedOps);

	const a0 = performance.now();
	const idbFound = await createDocumentIndex(idb).of(firstDoc);
	const a4IdbMs = performance.now() - a0;

	const a1 = performance.now();
	const idbFound2 = await createDocumentIndex(idb).of(firstDoc);
	const a4IdbSecondMs = performance.now() - a1;

	await idb.close();
	const db = await openRaw(dbName, 1);
	const pkRange = IDBKeyRange.bound([LINK_TABLE, ''], [LINK_TABLE, []], false, true);

	const i0 = performance.now();
	{
		const tx = db.transaction('records', 'readonly');
		const done = waitTx(tx);
		const rows = await settle(tx.objectStore('records').index('table').getAll(LINK_TABLE));
		await done;
		if (rows.length !== 20_000) throw new Error('part2 idxGetAll length mismatch');
	}
	const idxGetAllMs = performance.now() - i0;

	const p0 = performance.now();
	{
		const tx = db.transaction('records', 'readonly');
		const done = waitTx(tx);
		const rows = await settle(tx.objectStore('records').getAll(pkRange));
		await done;
		if (rows.length !== 20_000) throw new Error('part2 pkGetAll length mismatch');
	}
	const pkGetAllMs = performance.now() - p0;

	db.close();
	if (memFound.out.length + memFound.in.length !== expectedFound) throw new Error('part2 memFound mismatch');
	if (idbFound.out.length + idbFound.in.length !== expectedFound) throw new Error('part2 idbFound mismatch');
	if (idbFound2.out.length + idbFound2.in.length !== expectedFound) throw new Error('part2 idbFound2 mismatch');

	return { a4MemoryMs, a4IdbMs, a4IdbSecondMs, idxGetAllMs, pkGetAllMs };
}

async function benchSimpleStore(name, items, keyPath) {
	const db = await new Promise((resolve, reject) => {
		const request = indexedDB.open(name, 1);
		request.onupgradeneeded = () => {
			if (keyPath) request.result.createObjectStore('s', { keyPath });
			else request.result.createObjectStore('s');
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
	{
		const tx = db.transaction('s', 'readwrite');
		const store = tx.objectStore('s');
		for (let i = 0; i < items.length; i++) {
			if (keyPath) store.put(items[i]);
			else store.put(items[i], i);
		}
		tx.commit?.();
		await waitTx(tx);
	}
	const r0 = performance.now();
	{
		const tx = db.transaction('s', 'readonly');
		const done = waitTx(tx);
		const rows = await settle(tx.objectStore('s').getAll());
		await done;
		if (rows.length !== items.length) throw new Error('simple getAll length mismatch');
	}
	const getAllMs = performance.now() - r0;

	const k0 = performance.now();
	{
		const tx = db.transaction('s', 'readonly');
		const done = waitTx(tx);
		const keys = await settle(tx.objectStore('s').getAllKeys());
		await done;
		if (keys.length !== items.length) throw new Error('simple getAllKeys length mismatch');
	}
	const getAllKeysMs = performance.now() - k0;
	db.close();
	return { getAllMs, getAllKeysMs };
}

async function runPart3ValueAndCandidates() {
	const linked = makeWorkspace();
	const links = linked.links;
	const salt = Date.now() + '-' + Math.random().toString(36).slice(2);

	const scEachStart = performance.now();
	for (let i = 0; i < links.length; i++) structuredClone(links[i]);
	const jsStructuredClone20kCallsMs = performance.now() - scEachStart;

	const scOneStart = performance.now();
	structuredClone(links);
	const jsStructuredClone1ArrayMs = performance.now() - scOneStart;

	const tiny20k = await benchSimpleStore('p3-tiny-' + salt, new Array(20_000).fill(42), null);
	const obj20k = await benchSimpleStore('p3-obj-' + salt, links, 'id');
	const wrapped = links.map((l) => ({ table: LINK_TABLE, id: l.id, row: l }));
	const wrapped20k = await benchSimpleStore('p3-wrap-' + salt, wrapped, ['table', 'id']);
	const chunks200 = [];
	for (let i = 0; i < links.length; i += 100) chunks200.push(links.slice(i, i + 100));
	const chunk200 = await benchSimpleStore('p3-c200-' + salt, chunks200, null);
	const single1 = await benchSimpleStore('p3-one-' + salt, [links], null);

	// Read-API candidates on the exact IndexedDbAdapter layout (2,000 docs + 20,000 links)
	const dbName = 'p3-cand-' + salt;
	const db = await new Promise((resolve, reject) => {
		const request = indexedDB.open(dbName, 1);
		request.onupgradeneeded = () => {
			const store = request.result.createObjectStore('records', { keyPath: ['table', 'id'] });
			store.createIndex('table', 'table');
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
	{
		const tx = db.transaction('records', 'readwrite');
		const store = tx.objectStore('records');
		for (const doc of linked.documents) store.put({ table: 'document', id: doc.id, row: doc });
		for (const link of links) store.put({ table: LINK_TABLE, id: link.id, row: link });
		tx.commit?.();
		await waitTx(tx);
	}
	const pkRange = IDBKeyRange.bound([LINK_TABLE, ''], [LINK_TABLE, []], false, true);

	const c1Start = performance.now();
	{
		const tx = db.transaction('records', 'readonly');
		const done = waitTx(tx);
		const rows = await settle(tx.objectStore('records').index('table').getAll(LINK_TABLE));
		await done;
		if (rows.length !== 20_000) throw new Error('candIdxGetAll length mismatch');
	}
	const candIdxGetAllMs = performance.now() - c1Start;

	const c2Start = performance.now();
	{
		const tx = db.transaction('records', 'readonly');
		const done = waitTx(tx);
		const rows = await settle(tx.objectStore('records').getAll(pkRange));
		await done;
		if (rows.length !== 20_000) throw new Error('candPkRangeGetAll length mismatch');
	}
	const candPkRangeGetAllMs = performance.now() - c2Start;

	// Control: durability is ignored by readonly transactions, included to confirm no effect.
	const c3Start = performance.now();
	{
		const tx = db.transaction('records', 'readonly', { durability: 'relaxed' });
		const done = waitTx(tx);
		const rows = await settle(tx.objectStore('records').index('table').getAll(LINK_TABLE));
		await done;
		if (rows.length !== 20_000) throw new Error('candRelaxedGetAll length mismatch');
	}
	const candRelaxedGetAllMs = performance.now() - c3Start;

	let candPkGetAllRecordsMs = -1;
	let candIdxGetAllRecordsMs = -1;
	if (typeof IDBObjectStore.prototype.getAllRecords === 'function') {
		const c4a = performance.now();
		{
			const tx = db.transaction('records', 'readonly');
			const done = waitTx(tx);
			const rows = await settle(tx.objectStore('records').getAllRecords({ query: pkRange }));
			await done;
			if (rows.length !== 20_000) throw new Error('candPkGetAllRecords length mismatch');
		}
		candPkGetAllRecordsMs = performance.now() - c4a;

		const c4b = performance.now();
		{
			const tx = db.transaction('records', 'readonly');
			const done = waitTx(tx);
			const rows = await settle(
				tx.objectStore('records').index('table').getAllRecords({ query: LINK_TABLE })
			);
			await done;
			if (rows.length !== 20_000) throw new Error('candIdxGetAllRecords length mismatch');
		}
		candIdxGetAllRecordsMs = performance.now() - c4b;
	}

	const c5Start = performance.now();
	{
		const tx = db.transaction('records', 'readonly');
		const done = waitTx(tx);
		const store = tx.objectStore('records');
		let lower = [LINK_TABLE, ''];
		let lowerOpen = false;
		let total = 0;
		for (;;) {
			const range = IDBKeyRange.bound(lower, [LINK_TABLE, []], lowerOpen, true);
			const batch = await settle(store.getAll(range, 2_000));
			total += batch.length;
			if (batch.length < 2_000) break;
			lower = [LINK_TABLE, batch[batch.length - 1].id];
			lowerOpen = true;
		}
		await done;
		if (total !== 20_000) throw new Error('candChunked2000GetAll length mismatch: ' + total);
	}
	const candChunked2000GetAllMs = performance.now() - c5Start;

	const allIds = links.map((l) => l.id).sort();
	const ranges = [
		IDBKeyRange.bound([LINK_TABLE, ''], [LINK_TABLE, allIds[5_000]], false, true),
		IDBKeyRange.bound([LINK_TABLE, allIds[5_000]], [LINK_TABLE, allIds[10_000]], false, true),
		IDBKeyRange.bound([LINK_TABLE, allIds[10_000]], [LINK_TABLE, allIds[15_000]], false, true),
		IDBKeyRange.bound([LINK_TABLE, allIds[15_000]], [LINK_TABLE, []], false, true),
	];

	const c6Start = performance.now();
	{
		const counts = await Promise.all(
			ranges.map(async (range) => {
				const tx = db.transaction('records', 'readonly');
				const done = waitTx(tx);
				const rows = await settle(tx.objectStore('records').getAll(range));
				await done;
				return rows.length;
			})
		);
		if (counts.reduce((a, b) => a + b, 0) !== 20_000) {
			throw new Error('candParallel4Tx length mismatch');
		}
	}
	const candParallel4TxMs = performance.now() - c6Start;

	const c7Start = performance.now();
	{
		const tx = db.transaction('records', 'readonly');
		const done = waitTx(tx);
		const store = tx.objectStore('records');
		const parts = await Promise.all(ranges.map((range) => settle(store.getAll(range))));
		await done;
		if (parts.reduce((a, b) => a + b.length, 0) !== 20_000) {
			throw new Error('candSingleTx4Ranges length mismatch');
		}
	}
	const candSingleTx4RangesMs = performance.now() - c7Start;

	db.close();
	return {
		jsStructuredClone20kCallsMs,
		jsStructuredClone1ArrayMs,
		tiny20kGetAllMs: tiny20k.getAllMs,
		tiny20kKeysMs: tiny20k.getAllKeysMs,
		obj20kGetAllMs: obj20k.getAllMs,
		obj20kKeysMs: obj20k.getAllKeysMs,
		wrapped20kGetAllMs: wrapped20k.getAllMs,
		wrapped20kKeysMs: wrapped20k.getAllKeysMs,
		chunk200GetAllMs: chunk200.getAllMs,
		single1GetAllMs: single1.getAllMs,
		candIdxGetAllMs,
		candPkRangeGetAllMs,
		candRelaxedGetAllMs,
		candPkGetAllRecordsMs,
		candIdxGetAllRecordsMs,
		candChunked2000GetAllMs,
		candParallel4TxMs,
		candSingleTx4RangesMs,
	};
}

window.__a4Bench = { runPart1, runPart2Backend, runPart3ValueAndCandidates };
`;

function walk(dir, base = dir) {
	const out = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...walk(full, base));
		else out.push({ path: full.slice(base.length + 1), fullPath: full, size: statSync(full).size });
	}
	return out;
}

function isSqliteFile(filePath) {
	let fd;
	try {
		fd = openSync(filePath, 'r');
		const buf = Buffer.alloc(SQLITE_MAGIC.length);
		const read = readSync(fd, buf, 0, SQLITE_MAGIC.length, 0);
		return read === SQLITE_MAGIC.length && buf.equals(SQLITE_MAGIC);
	} catch {
		return false;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function summarize(trialsByLabel, refLabel, cmpLabel) {
	const keys = Object.keys(trialsByLabel[refLabel][0].timings);
	const out = {};
	for (const key of keys) {
		const refVals = trialsByLabel[refLabel].map((t) => t.timings[key]);
		const cmpVals = trialsByLabel[cmpLabel].map((t) => t.timings[key]);
		const refMed = median(refVals);
		const cmpMed = median(cmpVals);
		out[key] = {
			[refLabel]: {
				medianMs: Number(refMed.toFixed(2)),
				samplesMs: refVals.map((v) => Number(v.toFixed(2))),
			},
			[cmpLabel]: {
				medianMs: Number(cmpMed.toFixed(2)),
				samplesMs: cmpVals.map((v) => Number(v.toFixed(2))),
			},
			ratio: refMed > 0 ? Number((cmpMed / refMed).toFixed(2)) : null,
		};
	}
	return out;
}

async function bundlePageScript() {
	const dir = mkdtempSync(join(tmpdir(), 'loam-a4-bench-'));
	const entry = join(dir, 'entry.ts');
	writeFileSync(entry, PAGE_SOURCE);
	try {
		const result = await build({
			configFile: false,
			root: WEB_ROOT,
			logLevel: 'silent',
			resolve: {
				alias: [
					{
						find: /^@lushly-dev\/loam-kernel\/testing$/,
						replacement: join(REPO, 'endpoints/loam/packages/kernel/dist/testing.js'),
					},
					{
						find: /^@lushly-dev\/local-db\/indexeddb$/,
						replacement: join(REPO, 'packages/local-db/dist/indexeddb-adapter.js'),
					},
					{
						find: /^@lushly-dev\/local-db$/,
						replacement: join(REPO, 'packages/local-db/dist/index.js'),
					},
				],
			},
			plugins: [zodJitlessByDefault()],
			build: {
				write: false,
				minify: false,
				target: 'es2022',
				lib: { entry, formats: ['iife'], name: 'loamA4Bench', fileName: 'a4-bench' },
				rolldownOptions: { output: { codeSplitting: false } },
			},
		});
		const outputs = Array.isArray(result) ? result : [result];
		const chunk = outputs.flatMap((e) => e.output).find((i) => i.type === 'chunk');
		if (!chunk?.code) throw new Error('Failed to bundle benchmark page');
		return chunk.code;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const bundle = await bundlePageScript();

const server = createServer((_req, res) => {
	res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
	res.end('<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>');
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const origin = `http://127.0.0.1:${server.address().port}`;

async function runIncognito(executablePath, fnName, args = []) {
	const browser = await chromium.launch({ executablePath, args });
	try {
		const version = browser.version();
		const context = await browser.newContext();
		try {
			const page = await context.newPage();
			await page.goto(`${origin}/__a4_bench__`);
			await page.evaluate(bundle);
			const timings = await page.evaluate((name) => window.__a4Bench[name](), fnName);
			return { version, timings };
		} finally {
			await context.close();
		}
	} finally {
		await browser.close();
	}
}

async function runPersistent(executablePath, fnName, args = []) {
	const dir = mkdtempSync(join(tmpdir(), 'loam-a4-profile-'));
	let context;
	try {
		let version = 'unknown';
		let timings;
		try {
			context = await chromium.launchPersistentContext(dir, { executablePath, args });
			version = context.browser()?.version() ?? 'unknown';
			const page = await context.newPage();
			await page.goto(`${origin}/__a4_bench__`);
			await page.evaluate(bundle);
			timings = await page.evaluate((name) => window.__a4Bench[name](), fnName);
		} finally {
			await context?.close();
		}
		const idbEntries = walk(dir).filter((f) => f.path.toLowerCase().includes('indexeddb'));
		const sqliteFiles = idbEntries.filter((f) => isSqliteFile(f.fullPath)).map((f) => f.path);
		const leveldbFiles = idbEntries
			.filter((f) => f.path.includes('.indexeddb.leveldb'))
			.map((f) => f.path);
		const backend =
			sqliteFiles.length > 0 ? 'sqlite' : leveldbFiles.length > 0 ? 'leveldb' : 'unknown';
		return {
			version,
			backend,
			fileCount: idbEntries.length,
			sqliteFiles,
			idbFiles: idbEntries.map((f) => f.path),
			timings,
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

try {
	const part1 = { 'chromium-156': [], 'chromium-159': [] };
	for (let t = 0; t < OPTS.trials; t++) {
		const order =
			t % 2 === 0
				? [
						['chromium-156', OPTS.chromium156],
						['chromium-159', OPTS.chromium159],
					]
				: [
						['chromium-159', OPTS.chromium159],
						['chromium-156', OPTS.chromium156],
					];
		for (const [label, exe] of order) {
			const res = await runIncognito(exe, 'runPart1');
			part1[label].push({ trial: t + 1, ...res });
			console.error(
				`[part1 t${t + 1}] ${label} (${res.version}): a4Idb=${res.timings.a4IdbMs.toFixed(1)}ms a4Mem=${res.timings.a4MemoryMs.toFixed(1)}ms idxGetAll=${res.timings.idxTotalMs.toFixed(1)}ms idxKeys=${res.timings.idxGetAllKeysMs.toFixed(1)}ms idxCur=${res.timings.idxCursorMs.toFixed(1)}ms`
			);
		}
	}

	// Part 2: 4 on-disk configs (156/159 x LevelDB/SQLite) + 159 incognito negative control (SQLite flags disabled)
	const part2 = {
		'156-ondisk-default': [],
		'156-ondisk-sqlite': [],
		'159-ondisk-default': [],
		'159-ondisk-sqlite': [],
		'159-incognito-disable-sqlite': [],
	};
	const SQLITE_ENABLE = ['--enable-features=IdbSqliteBackingStore,IdbSqliteOnDiskRollout'];
	const SQLITE_DISABLE = ['--disable-features=IdbSqliteBackingStore,IdbSqliteOnDiskRollout'];
	for (let t = 0; t < OPTS.trials; t++) {
		const cases = [
			['156-ondisk-default', 'persistent', OPTS.chromium156, []],
			['156-ondisk-sqlite', 'persistent', OPTS.chromium156, SQLITE_ENABLE],
			['159-ondisk-default', 'persistent', OPTS.chromium159, []],
			['159-ondisk-sqlite', 'persistent', OPTS.chromium159, SQLITE_ENABLE],
			['159-incognito-disable-sqlite', 'incognito', OPTS.chromium159, SQLITE_DISABLE],
		];
		const rotated = cases.slice(t % cases.length).concat(cases.slice(0, t % cases.length));
		for (const [label, mode, exe, args] of rotated) {
			const res =
				mode === 'persistent'
					? await runPersistent(exe, 'runPart2Backend', args)
					: {
							...(await runIncognito(exe, 'runPart2Backend', args)),
							backend: 'in-memory',
							fileCount: 0,
							sqliteFiles: [],
							idbFiles: [],
						};
			part2[label].push({ trial: t + 1, ...res });
			console.error(
				`[part2 t${t + 1}] ${label} (${res.version}, ${res.backend}, files=${res.fileCount}): a4Idb=${res.timings.a4IdbMs.toFixed(1)}ms a4Mem=${res.timings.a4MemoryMs.toFixed(1)}ms idx=${res.timings.idxGetAllMs.toFixed(1)}ms pk=${res.timings.pkGetAllMs.toFixed(1)}ms`
			);
		}
	}

	const part3 = { 'chromium-156': [], 'chromium-159': [] };
	for (let t = 0; t < OPTS.trials; t++) {
		const order =
			t % 2 === 0
				? [
						['chromium-156', OPTS.chromium156],
						['chromium-159', OPTS.chromium159],
					]
				: [
						['chromium-159', OPTS.chromium159],
						['chromium-156', OPTS.chromium156],
					];
		for (const [label, exe] of order) {
			const res = await runIncognito(exe, 'runPart3ValueAndCandidates');
			part3[label].push({ trial: t + 1, ...res });
			console.error(
				`[part3 t${t + 1}] ${label} (${res.version}): tiny20k=${res.timings.tiny20kGetAllMs.toFixed(1)}ms tinyKeys=${res.timings.tiny20kKeysMs.toFixed(1)}ms c200=${res.timings.chunk200GetAllMs.toFixed(1)}ms idx=${res.timings.candIdxGetAllMs.toFixed(1)}ms pk=${res.timings.candPkRangeGetAllMs.toFixed(1)}ms`
			);
		}
	}

	const backendSummary = {};
	for (const [label, runs] of Object.entries(part2)) {
		const keys = Object.keys(runs[0].timings);
		backendSummary[label] = {
			version: runs[0].version,
			backend: runs[0].backend,
			mediansMs: Object.fromEntries(
				keys.map((k) => [k, Number(median(runs.map((r) => r.timings[k])).toFixed(2))])
			),
			samples: runs.map((r) => ({
				trial: r.trial,
				backend: r.backend,
				fileCount: r.fileCount,
				sqliteFiles: r.sqliteFiles,
				idbFiles: r.idbFiles,
				timings: Object.fromEntries(
					Object.entries(r.timings).map(([k, v]) => [k, Number(v.toFixed(2))])
				),
			})),
		};
	}

	const report = {
		recordedAt: new Date().toISOString(),
		trials: OPTS.trials,
		environment: {
			platform: platform(),
			release: release(),
			cpuModel: cpus()[0]?.model ?? 'unknown',
			cpuCount: cpus().length,
			loadavgAtEnd: loadavg().map((n) => Number(n.toFixed(2))),
		},
		browsers: {
			'chromium-156': part1['chromium-156'][0].version,
			'chromium-159': part1['chromium-159'][0].version,
		},
		part1IncognitoA4Breakdown: summarize(part1, 'chromium-156', 'chromium-159'),
		part2BackendAndFlagIsolation: backendSummary,
		part3ValueScalingAndCandidates: summarize(part3, 'chromium-156', 'chromium-159'),
	};

	mkdirSync(dirname(OPTS.out), { recursive: true });
	writeFileSync(OPTS.out, `${JSON.stringify(report, null, '\t')}\n`);
	console.log(`Wrote ${OPTS.out}`);
} finally {
	server.close();
}
