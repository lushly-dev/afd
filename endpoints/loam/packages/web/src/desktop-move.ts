/**
 * @fileoverview The move from IndexedDB (phase 6 specification, 10.5, "The move from IndexedDB"; step 11e): a desktop
 * whose data is in the webview's IndexedDB (`loam-store` and `loam-journal`) moves it to the store file once, verified
 * by count and content before the old store is dropped, and never keeps a copy after the drop (D183). The webview drives
 * it before the kernel exists, so no command runs while it moves, and IndexedDB is not changed until the file has
 * committed. A chunk of its own, which `desktop-store.ts` loads only when IndexedDB holds something to move or check,
 * so a start on a `ready` file with nothing left in IndexedDB never requests it.
 */

import { JOURNAL_DB, LEFTOVER_NOTICE, STORE_DB, wellFormed } from './desktop-store.js';

/** A row as it crosses to the file: the table and id well-formed, the value its `JSON.stringify` text. */
export interface MovedRow {
	table: string;
	id: string;
	value: string;
}

/** A journal entry as it crosses: its `seq` and its `JSON.stringify` text. */
export interface MovedEntry {
	seq: number;
	entry: string;
}

/** `commit`'s counts: rows per table (a table with none absent) and the journal's. */
export interface MoveCounts {
	records: Record<string, number>;
	journal: number;
}

/** `commit`'s digests: SHA-256 of each database's lines, lowercase hex. */
export interface MoveDigests {
	'loam-store': string;
	'loam-journal': string;
}

/** What `moved_from` keeps: the counts and digests the move committed. */
export interface MovedFrom {
	from: 'indexeddb';
	at: string;
	counts: MoveCounts;
	digests: MoveDigests;
}

/** A move that failed, with what the log may say: a table and counts, never a record's words. */
export class MoveFailure extends Error {
	override readonly name = 'MoveFailure';
}

// ─── SHA-256, synchronously ───────────────────────────────────────────────────

/**
 * SHA-256's constants, the first 32 bits of the fractional parts of the square roots of the first 8 primes (`H0`) and
 * the cube roots of the first 64 (`K`), computed rather than written out. Each lies at least 0.005 from a whole
 * number when scaled by 2^32, far beyond any engine's rounding of `Math.sqrt` or `Math.cbrt`.
 */
const PRIMES: number[] = [];
for (let n = 2; PRIMES.length < 64; n++) if (PRIMES.every((p) => n % p)) PRIMES.push(n);
const fraction = (x: number) => ((x - Math.floor(x)) * 2 ** 32) >>> 0;
const K = new Uint32Array(PRIMES.map((p) => fraction(Math.cbrt(p))));
const H0 = new Uint32Array(PRIMES.slice(0, 8).map((p) => fraction(Math.sqrt(p))));

/**
 * SHA-256 of `bytes`, lowercase hex. Synchronous, so that a drop can check a database inside the exclusive transaction
 * that deletes it: an `await` of `crypto.subtle` would let that transaction commit before the answer came.
 */
export function sha256Hex(bytes: Uint8Array): string {
	const h = H0.slice();
	const length = bytes.length;
	const padded = new Uint8Array(Math.ceil((length + 9) / 64) * 64);
	padded.set(bytes);
	padded[length] = 0x80;
	const view = new DataView(padded.buffer);
	view.setUint32(padded.length - 8, Math.floor(length / 0x20000000));
	view.setUint32(padded.length - 4, (length << 3) >>> 0);
	const w = new Uint32Array(64);
	const s = new Uint32Array(8);
	const rotate = (x: number, n: number) => (x >>> n) | (x << (32 - n));
	for (let offset = 0; offset < padded.length; offset += 64) {
		for (let t = 0; t < 16; t++) w[t] = view.getUint32(offset + t * 4);
		for (let t = 16; t < 64; t++) {
			const a = w[t - 15] as number;
			const b = w[t - 2] as number;
			const s0 = rotate(a, 7) ^ rotate(a, 18) ^ (a >>> 3);
			const s1 = rotate(b, 17) ^ rotate(b, 19) ^ (b >>> 10);
			w[t] = (w[t - 16] as number) + s0 + (w[t - 7] as number) + s1;
		}
		s.set(h);
		for (let t = 0; t < 64; t++) {
			const [a, b, c, , e, f, g, hh] = s as unknown as number[];
			const s1 = rotate(e as number, 6) ^ rotate(e as number, 11) ^ rotate(e as number, 25);
			const ch = ((e as number) & (f as number)) ^ (~(e as number) & (g as number));
			const t1 = (hh as number) + s1 + ch + (K[t] as number) + (w[t] as number);
			const s0 = rotate(a as number, 2) ^ rotate(a as number, 13) ^ rotate(a as number, 22);
			const maj =
				((a as number) & (b as number)) ^
				((a as number) & (c as number)) ^
				((b as number) & (c as number));
			s.copyWithin(1, 0, 7);
			s[4] = (s[4] as number) + t1;
			s[0] = t1 + s0 + maj;
		}
		for (let i = 0; i < 8; i++) h[i] = (h[i] as number) + (s[i] as number);
	}
	return [...h].map((word) => word.toString(16).padStart(8, '0')).join('');
}

const encoder = new TextEncoder();
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * `loam-store`'s digest (10.5's step 5): one line per row, `JSON.stringify([table, id, value])` and `\n`, the value
 * its `JSON.stringify` text embedded as a JSON string, in well-formed table, then id, order as JavaScript compares them.
 */
export function storeDigest(rows: readonly MovedRow[]): string {
	const sorted = [...rows].sort((a, b) => compare(a.table, b.table) || compare(a.id, b.id));
	return sha256Hex(
		encoder.encode(
			sorted.map(({ table, id, value }) => `${JSON.stringify([table, id, value])}\n`).join('')
		)
	);
}

/** `loam-journal`'s digest: one line per entry, `JSON.stringify([seq, entry])` and `\n`, in `seq` order. */
export function journalDigest(entries: readonly MovedEntry[]): string {
	const sorted = [...entries].sort((a, b) => a.seq - b.seq);
	return sha256Hex(
		encoder.encode(sorted.map(({ seq, entry }) => `${JSON.stringify([seq, entry])}\n`).join(''))
	);
}

// ─── Reading IndexedDB ────────────────────────────────────────────────────────

/** Each database's one object store, as `IndexedDbAdapter` and `IndexedDbJournalSink` make them. */
const STORE_OF = { [STORE_DB]: 'records', [JOURNAL_DB]: 'entries' } as const;
type Database = keyof typeof STORE_OF;

/** Whether `db` holds exactly the object store its writer makes: anything else is not the move's to read or drop. */
function knownSchema(db: IDBDatabase, name: Database): boolean {
	return db.objectStoreNames.length === 1 && db.objectStoreNames.contains(STORE_OF[name]);
}

/** `loam-store`'s values (`IndexedDbAdapter`'s `{ table, id, row }`) as rows. */
function rowsOf(values: unknown[]): MovedRow[] {
	return (values as Array<{ table: string; id: string; row: unknown }>).map(
		({ table, id, row }) => ({
			table: wellFormed(table),
			id: wellFormed(id),
			value: JSON.stringify(row),
		})
	);
}

/** `loam-journal`'s values (`IndexedDbJournalSink`'s entries, keyed by `seq`) as entries, in `seq` order. */
function entriesOf(values: unknown[]): MovedEntry[] {
	return (values as Array<{ seq: number }>)
		.map((entry) => ({ seq: entry.seq, entry: JSON.stringify(entry) }))
		.sort((a, b) => a.seq - b.seq);
}

/** The count and digest of what a database holds, for its drop's check. */
interface Held {
	count: number;
	digest: string;
}

function heldOf(name: Database, values: unknown[]): Held {
	return {
		count: values.length,
		digest: name === STORE_DB ? storeDigest(rowsOf(values)) : journalDigest(entriesOf(values)),
	};
}

/** Every value of `name`'s object store, read in one transaction. */
function readAll(factory: IDBFactory, name: Database): Promise<unknown[]> {
	return new Promise((resolve, reject) => {
		const fail = (why: string) => reject(new MoveFailure(`${name} could not be read (${why})`));
		let request: IDBOpenDBRequest;
		try {
			request = factory.open(name);
		} catch (error) {
			fail((error as Error)?.name ?? 'open');
			return;
		}
		request.onupgradeneeded = () => request.transaction?.abort();
		request.onblocked = () => fail('blocked');
		request.onerror = (event) => {
			event.preventDefault();
			fail(request.error?.name ?? 'open');
		};
		request.onsuccess = () => {
			const db = request.result;
			if (!knownSchema(db, name)) {
				db.close();
				fail('an object store the move does not know');
				return;
			}
			try {
				const all = db.transaction(STORE_OF[name], 'readonly').objectStore(STORE_OF[name]).getAll();
				all.onsuccess = () => {
					db.close();
					resolve(all.result);
				};
				all.onerror = () => {
					db.close();
					fail(all.error?.name ?? 'read');
				};
			} catch (error) {
				db.close();
				fail((error as Error)?.name ?? 'read');
			}
		};
	});
}

/** What the move reads: the rows and entries of the databases the probe found. */
export interface Source {
	rows: MovedRow[];
	entries: MovedEntry[];
}

/** Reads `loam-store` (when `store`) and `loam-journal` (when `journal`): only the databases the probe found. */
export async function readSource(
	factory: IDBFactory,
	present: { store: boolean; journal: boolean }
): Promise<Source> {
	return {
		rows: present.store ? rowsOf(await readAll(factory, STORE_DB)) : [],
		entries: present.journal ? entriesOf(await readAll(factory, JOURNAL_DB)) : [],
	};
}

/** The counts `commit` takes for `source`. Any string names a table, `__proto__` and `constructor` among them. */
export function countsOf(source: Source): MoveCounts {
	const records = new Map<string, number>();
	for (const { table } of source.rows) records.set(table, (records.get(table) ?? 0) + 1);
	return { records: Object.fromEntries(records), journal: source.entries.length };
}

/** Each database's digest. */
export function digestsOf(source: Source): MoveDigests {
	return { 'loam-store': storeDigest(source.rows), 'loam-journal': journalDigest(source.entries) };
}

// ─── Steps 3 to 5 ─────────────────────────────────────────────────────────────

/** The largest request the host reads (64 MiB), less room for the request's own fields. */
const MAX_PIECE = 64 * 1024 * 1024 - 64 * 1024;

/**
 * `items` in chunks of at most `limit` bytes, and never more than the host reads, as `size` measures them with a
 * separator counted for each, never splitting one: an item alone over the host's bound fails.
 */
export function chunk<T>(items: readonly T[], limit: number, size: (item: T) => number): T[][] {
	const bound = Math.max(1, Math.min(limit, MAX_PIECE));
	const chunks: T[][] = [];
	let current: T[] = [];
	let used = 0;
	for (const item of items) {
		const length = size(item) + 1;
		if (length > MAX_PIECE) throw new MoveFailure('a record is larger than the host takes');
		if (current.length > 0 && used + length > bound) {
			chunks.push(current);
			current = [];
			used = 0;
		}
		current.push(item);
		used += length;
	}
	if (current.length > 0) chunks.push(current);
	return chunks;
}

/** Sends one `store_move` step. */
export type MoveStep = (step: Record<string, unknown>) => Promise<unknown>;
/** One `store_read` op. */
export type StoreRead = (op: Record<string, unknown>) => Promise<unknown>;

const bytes = (text: string): number => encoder.encode(text).length;
const own = (counts: Record<string, number>, table: string): number | undefined =>
	Object.hasOwn(counts, table) ? counts[table] : undefined;

function sameCounts(a: MoveCounts, b: MoveCounts): boolean {
	const tables = new Set([...Object.keys(a.records), ...Object.keys(b.records)]);
	return (
		a.journal === b.journal &&
		[...tables].every((table) => own(a.records, table) === own(b.records, table))
	);
}

/** Counts for the log: tables and numbers, never a record's words. */
export function describe(counts: MoveCounts): string {
	const tables = Object.entries(counts.records)
		.map(([table, count]) => `${JSON.stringify(table)}: ${count}`)
		.join(', ');
	return `{ records: { ${tables} }, journal: ${counts.journal} }`;
}

/**
 * Steps 3 to 5: `begin`, the rows and entries in chunks of `begin`'s `chunkBytes`, then the check (the counts per
 * table and the journal's, and every row and entry read back through `snapshot` and `journal`, the path the kernel will
 * use, each once and equal to its source) and `commit` with the counts and digests. Answers `commit`'s `journalLast`.
 * Throws `MoveFailure` when the check fails; a refusal from the host is thrown as it came.
 */
export async function moveSource(source: Source, move: MoveStep, read: StoreRead): Promise<number> {
	const keyOf = (row: { table: string; id: string }) => JSON.stringify([row.table, row.id]);
	const wanted = new Map(source.rows.map((row) => [keyOf(row), row.value]));
	// Two ids that become one in their well-formed form would leave the file a row short.
	if (wanted.size !== source.rows.length)
		throw new MoveFailure('two ids become one when made well-formed');
	const { chunkBytes } = (await move({ begin: {} })) as { chunkBytes: number };
	for (const puts of chunk(source.rows, chunkBytes, (row) => bytes(JSON.stringify(row)))) {
		await move({ rows: { puts } });
	}
	for (const entries of chunk(source.entries, chunkBytes, (entry) =>
		bytes(JSON.stringify(entry))
	)) {
		await move({ journal: { entries } });
	}
	const counts = countsOf(source);
	const found = (await read({ count: {} })) as MoveCounts;
	if (!sameCounts(found, counts)) {
		throw new MoveFailure(
			`the file holds ${describe(found)} where IndexedDB holds ${describe(counts)}`
		);
	}
	const snapshot = (await read({ snapshot: {} })) as MovedRow[];
	for (const row of snapshot) {
		const key = keyOf(row);
		if (wanted.get(key) !== row.value) {
			throw new MoveFailure(
				`a row of table ${JSON.stringify(row.table)} reads back unlike its source`
			);
		}
		wanted.delete(key);
	}
	if (wanted.size > 0) throw new MoveFailure(`${wanted.size} rows did not read back`);
	const journal = (await read({ journal: {} })) as string[];
	const entries = [...source.entries].sort((a, b) => a.seq - b.seq);
	if (
		journal.length !== entries.length ||
		journal.some((text, index) => text !== entries[index]?.entry)
	) {
		throw new MoveFailure('a journal entry reads back unlike its source');
	}
	const total = source.rows.length + source.entries.length;
	const committed = (await move({
		commit: total === 0 ? { counts } : { counts, digests: digestsOf(source) },
	})) as { journalLast: number };
	return committed.journalLast;
}

// ─── Dropping only what was verified ──────────────────────────────────────────

/** What a drop did: `dropped`; `kept`, holding anything else; or `blocked` by another connection, changing nothing. */
export type Dropped = 'dropped' | 'kept' | 'blocked';

/**
 * Drops `name` only while it holds exactly `expected`, checked inside an exclusive version-change transaction, so no
 * write can land between the check and the drop: the transaction reads the database's one object store, compares its
 * count and digest, and deletes the store; then the emptied shell is deleted. Another connection that will not close
 * (`blocked`) gives up rather than leave a deletion queued to run later, after writes no check saw; the queued upgrade
 * aborts itself if it ever runs. A database with any other object store is `kept`.
 */
export function dropVerified(
	factory: IDBFactory,
	name: Database,
	expected: Held
): Promise<Dropped> {
	return new Promise((resolve) => {
		let settled = false;
		const settle = (answer: Dropped) => {
			if (!settled) {
				settled = true;
				resolve(answer);
			}
		};
		let current: IDBOpenDBRequest;
		try {
			current = factory.open(name);
		} catch {
			settle('kept');
			return;
		}
		let created = false;
		current.onupgradeneeded = () => {
			created = true;
			current.transaction?.abort();
		};
		current.onblocked = () => settle('blocked');
		current.onerror = (event) => {
			event.preventDefault();
			// Gone already, its open aborted before it made anything: nothing to drop.
			settle(created && current.error?.name === 'AbortError' ? 'dropped' : 'kept');
		};
		current.onsuccess = () => {
			const version = current.result.version;
			current.result.close();
			let request: IDBOpenDBRequest;
			try {
				request = factory.open(name, version + 1);
			} catch {
				settle('kept');
				return;
			}
			// Set only once this request's own upgrade has checked the store and deleted it: an open that finds the database
			// at `version + 1` already, made by another, runs no upgrade of ours and drops nothing.
			let removed = false;
			request.onblocked = () => settle('blocked');
			request.onupgradeneeded = () => {
				const transaction = request.transaction as IDBTransaction;
				// The connection that blocked closed after we gave up: change nothing.
				if (settled) {
					transaction.abort();
					return;
				}
				const db = request.result;
				if (!knownSchema(db, name)) {
					transaction.abort();
					settle('kept');
					return;
				}
				const all = transaction.objectStore(STORE_OF[name]).getAll();
				all.onsuccess = () => {
					const held = heldOf(name, all.result);
					if (held.count !== expected.count || held.digest !== expected.digest) {
						transaction.abort();
						settle('kept');
						return;
					}
					db.deleteObjectStore(STORE_OF[name]);
					removed = true;
				};
				all.onerror = () => {
					transaction.abort();
					settle('kept');
				};
			};
			request.onerror = (event) => {
				event.preventDefault();
				settle('kept');
			};
			request.onsuccess = () => {
				request.result.close();
				if (!removed) {
					settle('kept');
					return;
				}
				// The data went with the store, in the transaction that checked it. The empty shell goes too, or the next
				// probe deletes it: by name, which is safe only because nothing else on the shell's origin opens these
				// databases while it boots (one main webview, one instance, every other page on the origin inert).
				try {
					const removal = factory.deleteDatabase(name);
					removal.onsuccess = removal.onerror = removal.onblocked = () => settle('dropped');
				} catch {
					settle('dropped');
				}
			};
		};
	});
}

/** The count and digest of nothing. */
const NOTHING: Held = { count: 0, digest: sha256Hex(new Uint8Array()) };

/** The count and digest `name` held at the move, from `moved_from`. */
function expectedOf(name: Database, movedFrom: MovedFrom): Held {
	return name === STORE_DB
		? {
				count: Object.values(movedFrom.counts.records).reduce((sum, count) => sum + count, 0),
				digest: movedFrom.digests['loam-store'],
			}
		: { count: movedFrom.counts.journal, digest: movedFrom.digests['loam-journal'] };
}

/** Drops each present database while it holds `expected`'s; answers why any was kept, for the log and the notice. */
async function dropAll(
	factory: IDBFactory,
	found: { store: 'absent' | number; journal: 'absent' | number },
	expected: (name: Database) => Held
): Promise<string[]> {
	const kept: string[] = [];
	for (const [name, answer] of [
		[STORE_DB, found.store],
		[JOURNAL_DB, found.journal],
	] as const) {
		if (answer === 'absent') continue;
		if ((await dropVerified(factory, name, expected(name))) === 'kept') {
			kept.push(`${name} holds records the move did not verify`);
		}
	}
	return kept;
}

/**
 * Steps 3 to 6 for the databases the probe found: read the ones holding records, move and check them, commit, and then
 * drop each one present, holding records or empty, only while it holds what was moved. One whose drop is blocked is
 * left for the next start's step 1; one that changed is kept, and answered in `kept`.
 */
export async function moveProfile(
	factory: IDBFactory,
	found: { store: 'absent' | number; journal: 'absent' | number },
	move: MoveStep,
	read: StoreRead
): Promise<{ journalLast: number; kept: string[] }> {
	const source = await readSource(factory, {
		store: found.store !== 'absent' && found.store > 0,
		journal: found.journal !== 'absent' && found.journal > 0,
	});
	const journalLast = await moveSource(source, move, read);
	const kept = await dropAll(factory, found, (name) =>
		name === STORE_DB
			? { count: source.rows.length, digest: storeDigest(source.rows) }
			: { count: source.entries.length, digest: journalDigest(source.entries) }
	);
	return { journalLast, kept };
}

/**
 * Step 2's "nothing to move", once the file has committed: each present database that holds nothing is dropped; one
 * that gained records since the probe is kept, and answered.
 */
export function dropEmpty(
	factory: IDBFactory,
	found: { store: 'absent' | number; journal: 'absent' | number }
): Promise<string[]> {
	return dropAll(factory, found, () => NOTHING);
}

/** The status notice while IndexedDB holds what the move did not verify (10.5's step 1): nothing is dropped. */
export const LEFTOVER_MESSAGE = LEFTOVER_NOTICE;

/**
 * Step 1 on a `ready` file: each IndexedDB database still present is dropped while it is exactly what the move verified
 * (`moved_from`'s count and digest), so a drop interrupted finishes, and an empty one is dropped as nothing. Anything
 * else is kept, with the reason answered for the log and the notice: a database holding records the move did not
 * verify, one with an object store the move does not know, or one that cannot be read. A drop another connection
 * blocks is left for the next start, with no notice, since nothing is at risk.
 */
export async function leftovers(
	factory: IDBFactory,
	found: { store: 'absent' | 'failed' | number; journal: 'absent' | 'failed' | number },
	movedFrom: MovedFrom | null
): Promise<{ reason: string; notice: string } | undefined> {
	const kept: string[] = [];
	for (const [name, answer] of [
		[STORE_DB, found.store],
		[JOURNAL_DB, found.journal],
	] as const) {
		if (answer === 'absent') continue;
		if (answer === 'failed') {
			kept.push(`${name} could not be read`);
			continue;
		}
		const expected = movedFrom ? expectedOf(name, movedFrom) : NOTHING;
		try {
			if ((await dropVerified(factory, name, expected)) === 'kept') {
				kept.push(`${name} holds ${answer} records the move did not verify`);
			}
		} catch (error) {
			kept.push(`${name} could not be checked (${(error as Error)?.name ?? 'error'})`);
		}
	}
	return kept.length > 0
		? { reason: `IndexedDB was kept: ${kept.join('; ')}`, notice: LEFTOVER_MESSAGE }
		: undefined;
}
