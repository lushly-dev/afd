/**
 * P6-D8 on the desktop (phase 6 specification, 10.5 and section 19), step 11d's cases: a new profile on the store
 * file, its journal replayed from it and a reload restoring from it, `Export local workspace` round-tripped,
 * `loam-desktop store backup` while the app runs read by `SqliteAdapter` with `readOnly`, the automatic backup at
 * each start (D182) with its retention, its leftover `.partial` and its failure, and `store.lock` held by another
 * process; and from step 11e the move from IndexedDB: the A4 workspace moved, a move interrupted after a chunk and
 * after `committed`, and a record IndexedDB gained afterwards kept with the notice.
 */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { replayKernel } from '@lushly-dev/loam-kernel/testing';
import { SqliteAdapter } from '@lushly-dev/local-db/sqlite';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { bundlePage } from './bundle';
import { binary, type Desktop, openDesktop, pageText, reloadPage, writeData } from './harness';
import { connectionFile } from './inbound';

const RESULTS = fileURLToPath(new URL('../test-results/', import.meta.url));
const opened: Desktop[] = [];
const directories: string[] = [];
// One app at a time: single instance turns a second launch away while an earlier case's app still runs.
afterEach(async () => {
	await Promise.all(opened.splice(0).map((desktop) => desktop.close()));
});
afterAll(async () => {
	await Promise.all(opened.splice(0).map((desktop) => desktop.close()));
	for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

async function start(data?: string, raw = false): Promise<Desktop> {
	const desktop = await openDesktop({ ...(data ? { data } : {}), raw });
	opened.push(desktop);
	if (!data) directories.push(desktop.data);
	return desktop;
}

async function stop(desktop: Desktop): Promise<void> {
	opened.splice(opened.indexOf(desktop), 1);
	await desktop.close();
}

const storeFile = (data: string) => join(data, 'loam.sqlite');
const backups = (data: string) => join(data, 'backups');
const COPY = /^loam-\d{8}T\d{9}Z\.sqlite$/;
const copies = (data: string) =>
	existsSync(backups(data))
		? readdirSync(backups(data))
				.filter((name) => COPY.test(name))
				.sort()
		: [];

/** Every record of a store file, read as a tool outside the app reads it. */
function records(path: string): Array<{ tbl: string; id: string; value: string }> {
	const database = new DatabaseSync(path, { readOnly: true });
	try {
		return database.prepare('SELECT tbl, id, value FROM records ORDER BY tbl, id').all() as Array<{
			tbl: string;
			id: string;
			value: string;
		}>;
	} finally {
		database.close();
	}
}

function integrity(path: string): string {
	const database = new DatabaseSync(path, { readOnly: true });
	try {
		return (database.prepare('PRAGMA integrity_check').get() as { integrity_check: string })
			.integrity_check;
	} finally {
		database.close();
	}
}

/**
 * Wait until the shell's own boot calls are journaled, and answer the journal's head. `ready()` ends at the
 * `loam-stage-b` mark, before stage B imports `loam-project-links`, whose `project-list` is the last call an empty
 * profile's boot journals: it can land, and move `lastProjectedJournalSeq`, between any two later reads (#3617). An open
 * panel reads on after it, so the head must also have stood still for a second.
 * `after` is the head the page before a reload left, so its `project-list` never stands for this page's.
 */
async function bootJournaled(desktop: Desktop, after = 0): Promise<number> {
	let head = 0;
	let last = -1;
	await desktop.browser.waitUntil(
		async () => {
			const urlBooted = await desktop.browser.execute(
				() =>
					(document.querySelector('loam-shell') as unknown as { urlBooted?: boolean } | null)
						?.urlBooted === true
			);
			if (!urlBooted) return false;
			const database = new DatabaseSync(storeFile(desktop.data), { readOnly: true });
			try {
				const rows = database
					.prepare('SELECT seq, entry FROM journal WHERE seq > ? ORDER BY seq')
					.all(after) as Array<{ seq: number; entry: string }>;
				head = rows.at(-1)?.seq ?? after;
				const still = head === last;
				last = head;
				return (
					still &&
					rows.some(
						({ entry }) => (JSON.parse(entry) as { command: string }).command === 'project-list'
					)
				);
			} finally {
				database.close();
			}
		},
		{
			timeout: 30_000,
			interval: 1_000,
			timeoutMsg:
				"the shell's boot never set urlBooted, journaled its project-list and stopped journaling",
		}
	);
	return head;
}

/** The IndexedDB databases the webview holds, by `indexedDB.databases()` and by the move's probe, which finds one by name. */
function webviewDatabases(
	desktop: Desktop
): Promise<{ listed: string[]; probed: Record<string, string> }> {
	return desktop.browser.execute(async () => {
		const listed = (await indexedDB.databases()).map(({ name }) => String(name)).sort();
		const probed: Record<string, string> = {};
		for (const name of ['loam-store', 'loam-journal']) {
			probed[name] = await new Promise<string>((resolve) => {
				let upgraded = false;
				const request = indexedDB.open(name);
				request.onupgradeneeded = () => {
					upgraded = true;
					request.transaction?.abort();
				};
				request.onerror = (event) => {
					event.preventDefault();
					resolve(upgraded ? 'absent' : 'failed');
				};
				request.onsuccess = () => {
					request.result.close();
					resolve('present');
				};
			});
		}
		return { listed, probed };
	}) as Promise<{ listed: string[]; probed: Record<string, string> }>;
}

describe('P6-D8: the store file on the desktop (step 11d)', () => {
	it('P6-D8: a new profile boots on the file, journals and replays from it, restores a reload from it, and exports it', async () => {
		const desktop = await start();
		expect((await desktop.call('shell-info-get')).data).toMatchObject({ store: 'sqlite' });
		expect(existsSync(storeFile(desktop.data))).toBe(true);
		expect(await webviewDatabases(desktop)).toEqual({
			listed: expect.not.arrayContaining(['loam-store', 'loam-journal']),
			probed: { 'loam-store': 'absent', 'loam-journal': 'absent' },
		});

		await bootJournaled(desktop);

		// Phase 0's layout scenario, journaled into the file and replayed from it with no difference.
		expect((await desktop.call('layout-set', { sidebar: { open: false } })).success).toBe(true);
		expect((await desktop.call('layout-set', { panel: { open: true } })).success).toBe(true);
		const before = (await desktop.call('layout-get')).data;
		const entries = (await desktop.browser.execute(async () => {
			const shell = document.querySelector('loam-shell') as unknown as {
				journal: { read(): Promise<unknown[]> };
			};
			return shell.journal.read();
		})) as Array<{ command: string; seq: number }>;
		expect(entries.map((entry) => entry.command)).toEqual(expect.arrayContaining(['layout-set']));
		const journal = new DatabaseSync(storeFile(desktop.data), { readOnly: true });
		// Up to the last entry read: the open panel's own reads may be journaled after it.
		const journaled = journal
			.prepare('SELECT count(*) AS n FROM journal WHERE seq <= ?')
			.get(entries.at(-1)?.seq ?? 0) as { n: number };
		journal.close();
		expect(journaled.n).toBe(entries.length);
		const replayed = await replayKernel(entries as never);
		expect(replayed.report.diverged).toBe(false);
		expect(replayed.layout).toMatchObject({ sidebar: { open: false }, panel: { open: true } });

		// The layout's write is debounced by 300 ms (phase 0); a reload inside it can cut the write off.
		await new Promise((resolve) => setTimeout(resolve, 800));
		const left = await bootJournaled(desktop);
		await desktop.browser.refresh();
		await desktop.ready();
		expect((await desktop.call('layout-get')).data).toEqual(before);
		expect((await desktop.call('shell-info-get')).data).toMatchObject({ store: 'sqlite' });

		// `Export local workspace`: the file the page saves, captured as its `Blob` (the shell's policy lets no `blob:`
		// fetch through) and never downloaded.
		await desktop.browser.execute(() => {
			const holder = window as unknown as { __loamExported?: Promise<string> };
			URL.createObjectURL = (blob: Blob | MediaSource) => {
				holder.__loamExported = (blob as Blob).text();
				return 'about:blank';
			};
			HTMLAnchorElement.prototype.click = () => undefined;
		});
		// The export is a snapshot and the file is read after it, so nothing may be journaled between the two.
		const head = await bootJournaled(desktop, left);
		const exported = await desktop.call('workspace-export');
		expect(exported).toMatchObject({ success: true, data: { filename: 'loam-workspace.json' } });
		const text = (await desktop.browser.execute(
			() => (window as unknown as { __loamExported?: Promise<string> }).__loamExported ?? ''
		)) as string;
		const backup = JSON.parse(text) as {
			format: string;
			version: number;
			records: Array<{ table: string; id: string; row: unknown }>;
		};
		expect(backup).toMatchObject({ format: 'loam-workspace', version: 1 });
		const stored = records(storeFile(desktop.data));
		// The snapshot holds the projection of every entry journaled before it, the shell's own last one included.
		expect(backup.records.find(({ table }) => table === 'event_meta')?.row).toMatchObject({
			lastProjectedJournalSeq: head,
		});
		expect(backup.records.map(({ table, id, row }) => [table, id, row])).toEqual(
			stored.map(({ tbl, id, value }) => [tbl, id, JSON.parse(value)])
		);
		expect((await desktop.call('storage-persistence-get')).data).toEqual({ status: 'persistent' });
	});

	it('P6-D8: loam-desktop store backup copies the running app’s store, which SqliteAdapter reads with readOnly', async () => {
		const desktop = await start();
		expect((await desktop.call('layout-set', { sidebar: { open: false } })).success).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 800));
		const env = { ...process.env, LOAM_DESKTOP_DATA_DIR: desktop.data };
		const path = execFileSync(binary(), ['store', 'path'], { env, encoding: 'utf8' }).trim();
		expect(path).toBe(storeFile(desktop.data));
		const out = join(desktop.data, 'copy.sqlite');
		const report = JSON.parse(
			execFileSync(binary(), ['store', 'backup', '--out', out], { env, encoding: 'utf8' })
		) as { path: string; bytes: number; records: number; journal: number };
		expect(report.records).toBeGreaterThan(0);
		expect(report.journal).toBeGreaterThan(0);
		expect(integrity(out)).toBe('ok');
		// The live file and its copy, read by a tool outside the page, as the person's script would.
		const live = new SqliteAdapter({ path: storeFile(desktop.data), readOnly: true });
		const copy = new SqliteAdapter({ path: out, readOnly: true });
		try {
			expect((await copy.list('settings')).total).toBeGreaterThan(0);
			expect(await copy.list('settings')).toEqual(await live.list('settings'));
			await expect(live.create('settings', { id: 'x' })).rejects.toMatchObject({
				code: 'STORAGE_ERROR',
			});
		} finally {
			live.close();
			copy.close();
		}
		// An existing `--out` is refused and left as it was.
		writeFileSync(join(desktop.data, 'taken'), 'mine');
		expect(() =>
			execFileSync(binary(), ['store', 'backup', '--out', join(desktop.data, 'taken')], {
				env,
				stdio: 'pipe',
			})
		).toThrow();
		expect(existsSync(join(desktop.data, 'taken'))).toBe(true);
	});

	it('P6-D8: each start of a ready file copies it, keeps five, deletes a leftover .partial, and boots past a failed copy with the notice', async () => {
		// The first start makes the file: nothing to copy.
		const first = await start();
		const data = first.data;
		expect((await first.call('layout-set', { sidebar: { open: false } })).success).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 800));
		await stop(first);
		expect(copies(data)).toEqual([]);
		const left = records(storeFile(data));

		// The second start copies what the first run left, checked and equal to the store.
		await stop(await start(data));
		expect(copies(data)).toHaveLength(1);
		const copy = join(backups(data), copies(data)[0] as string);
		expect(integrity(copy)).toBe('ok');
		expect(records(copy)).toEqual(left);

		// A `.partial` a crash left is deleted at the next start; nothing else in the folder is touched.
		const partial = join(backups(data), 'loam-20000101T000000000Z.sqlite.partial');
		writeFileSync(partial, 'torn');
		writeFileSync(join(backups(data), 'notes.txt'), 'mine');
		await stop(await start(data));
		expect(existsSync(partial)).toBe(false);
		expect(existsSync(join(backups(data), 'notes.txt'))).toBe(true);
		expect(copies(data)).toHaveLength(2);

		// A sixth copy leaves five, the newest.
		const made = [...copies(data)];
		for (let run = 0; run < 4; run++) {
			await stop(await start(data));
			made.push(...copies(data).filter((name) => !made.includes(name)));
		}
		expect(made).toHaveLength(6);
		expect(copies(data)).toEqual(made.slice(1));

		// `backups/` made unwritable: the app starts anyway, keeps the older copies and shows the notice.
		const kept = copies(data);
		unwritable(backups(data), true);
		try {
			const failed = await start(data);
			await failed.browser.waitUntil(
				async () => (await pageText(failed.browser)).includes('could not back up its store'),
				{ timeout: 20_000 }
			);
			expect(failed.stderr.lines.join('\n')).toContain('DESKTOP_STORE_BACKUP_FAILED');
			expect((await failed.call('shell-info-get')).data).toMatchObject({ store: 'sqlite' });
			await stop(failed);
		} finally {
			unwritable(backups(data), false);
		}
		expect(copies(data)).toEqual(kept);
		expect(readdirSync(backups(data)).some((name) => name.endsWith('.partial'))).toBe(false);
	});

	it("P6-D8: records a cold start on a ready file of 10,000 records, beside section 14's row, logged and not enforced", async () => {
		const data = await writeData();
		directories.push(data);
		storeFile10k(storeFile(data));
		const desktop = await start(data);
		expect(copies(data)).toHaveLength(1);
		expect((await desktop.call('shell-info-get')).data).toMatchObject({ store: 'sqlite' });
		const bytes = statSync(storeFile(data)).size;
		mkdirSync(RESULTS, { recursive: true });
		writeFileSync(
			join(RESULTS, `store-cold-start-${process.platform}.json`),
			`${JSON.stringify({ platform: process.platform, records: 10_000, bytes, coldStartMs: desktop.coldStartMs }, null, '\t')}\n`
		);
		process.stderr.write(
			`P6-D8 on ${process.platform}: cold start on a ready file of 10,000 records (${bytes} bytes, its copy made) ${desktop.coldStartMs.toFixed(0)} ms, recorded only\n`
		);
	});

	it('P6-D8: a file not yet ready gets no copy at its start', async () => {
		const data = await writeData();
		directories.push(data);
		emptyStoreFile(storeFile(data));
		const desktop = await start(data);
		expect(existsSync(backups(data))).toBe(false);
		// Its IndexedDB holds nothing, so this start made it ready.
		expect((await desktop.call('shell-info-get')).data).toMatchObject({ store: 'sqlite' });
	});

	it('P6-D8: with store.lock held by another process the app shows the notice, answers DESKTOP_STORE_LOCKED and writes no inbound.json', async () => {
		const data = await writeData();
		directories.push(data);
		const helper = await holdLock(join(data, 'store.lock'));
		// The running process's `host-setup` profile: a process without the lock must not sweep it.
		const setupProfile = join(data, '.setup-webview-0123456789abcdef');
		mkdirSync(setupProfile);
		const before = readdirSync(data).sort();
		try {
			const desktop = await start(data, true);
			await desktop.browser.waitUntil(
				async () =>
					(await desktop.browser.execute(
						() => document.documentElement.dataset.loamHost ?? null
					)) === 'store',
				{ timeout: 30_000 }
			);
			expect(await pageText(desktop.browser)).toContain('Loam is open in another window');
			const answer = await desktop.browser.execute(async () => {
				const internals = (
					window as unknown as {
						__TAURI_INTERNALS__: { invoke(command: string, args: unknown): Promise<unknown> };
					}
				).__TAURI_INTERNALS__;
				try {
					return JSON.stringify(await internals.invoke('store_open', {}));
				} catch (error) {
					return JSON.stringify(error);
				}
			});
			expect(JSON.parse(answer as string)).toMatchObject({ code: 'DESKTOP_STORE_LOCKED' });
			expect(existsSync(connectionFile(data))).toBe(false);
			expect(existsSync(storeFile(data))).toBe(false);
			await stop(desktop);
			// Nothing reconciled, swept or written at start or exit: no `desktop-state` lock, no store file, the
			// other process's `host-setup` profile kept.
			expect(readdirSync(data).sort()).toEqual(before);
			expect(existsSync(setupProfile)).toBe(true);
		} finally {
			helper.kill();
		}
	});
});

/** A `ready` store file of 10,000 small records, as a profile in use holds. */
function storeFile10k(path: string): void {
	emptyStoreFile(path);
	const database = new DatabaseSync(path);
	database.exec('BEGIN');
	const put = database.prepare('INSERT INTO records (tbl, id, value) VALUES (?, ?, ?)');
	for (let index = 0; index < 10_000; index++) {
		const id = `n${String(index).padStart(5, '0')}`;
		put.run('notes', id, JSON.stringify({ id, title: `Note ${index}`, body: 'x'.repeat(200) }));
	}
	database.exec("UPDATE desktop_meta SET value = 'ready' WHERE key = 'store_state'");
	database.exec('COMMIT');
	database.close();
}

/** A store file in the state `empty`, as the host makes one before the shell's first commit. */
function emptyStoreFile(path: string): void {
	const database = new DatabaseSync(path);
	database.exec(`CREATE TABLE records (tbl TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (tbl, id)) WITHOUT ROWID;
		CREATE TABLE journal (seq INTEGER PRIMARY KEY, entry TEXT NOT NULL);
		CREATE TABLE desktop_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
		INSERT INTO desktop_meta (key, value) VALUES ('store_state', 'empty');
		PRAGMA user_version = 1;`);
	database.close();
}

/** Makes `directory` refuse new files: mode 0500 on POSIX, a deny-write ACL on Windows (the read-only attribute does not stop a file being created). */
function unwritable(directory: string, on: boolean): void {
	if (process.platform === 'win32') {
		const user = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
		execFileSync(
			'icacls',
			on ? [directory, '/deny', `${user}:(WD,AD)`] : [directory, '/remove:d', user],
			{
				stdio: 'ignore',
			}
		);
	} else {
		chmodSync(directory, on ? 0o500 : 0o700);
	}
}

/** A helper process holding `store.lock` as the Rust host does, until it is killed. */
async function holdLock(path: string): Promise<ChildProcess> {
	mkdirSync(join(path, '..'), { recursive: true });
	const script = `const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(${JSON.stringify(path)});
db.exec("PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = DELETE; CREATE TABLE IF NOT EXISTS holder (id INTEGER PRIMARY KEY CHECK (id = 1), at TEXT NOT NULL); INSERT OR REPLACE INTO holder (id, at) VALUES (1, 'helper')");
console.log('held');
setInterval(() => {}, 1000);`;
	const scripts = mkdtempSync(join(tmpdir(), 'loam-lock-'));
	directories.push(scripts);
	const file = join(scripts, 'hold.cjs');
	writeFileSync(file, script);
	const child = spawn(process.execPath, [file], { stdio: ['ignore', 'pipe', 'inherit'] });
	await new Promise<void>((resolve, reject) => {
		const lines = createInterface({ input: child.stdout as NodeJS.ReadableStream });
		lines.on('line', (line) => {
			if (line.trim() === 'held') resolve();
		});
		child.once('exit', (code) => reject(new Error(`the lock helper exited ${code}`)));
	});
	return child;
}

/** What the seed page answers: the A4 tables' counts and digests, by 10.5's rule. */
interface Seeded {
	counts: Record<string, number>;
	digests: Record<string, string>;
}

/**
 * One session whose webview IndexedDB holds a profile to move, as a desktop on IndexedDB before step 11d would. The
 * suite cannot seed IndexedDB across a relaunch: under `msedgedriver` WebView2 runs each session on a profile of its own
 * (the app's `data/webview` stays empty), so it is done in one session. The store file starts `empty` with a stray row,
 * so the new profile's zero-count `commit` is refused and aborted, and the shell boots on IndexedDB with the move's
 * notice, the kernel writing its own records and journal there; the seed page adds the A4 workspace; the next page load
 * finds IndexedDB holding records and moves it.
 */
async function profileOnIndexedDb(): Promise<{ desktop: Desktop; seeded: Seeded }> {
	const data = await writeData();
	directories.push(data);
	emptyStoreFile(storeFile(data));
	const stray = new DatabaseSync(storeFile(data));
	stray.exec(`INSERT INTO records (tbl, id, value) VALUES ('stray', 'x', '{}')`);
	stray.close();
	const desktop = await start(data);
	expect((await desktop.call('shell-info-get')).data).toMatchObject({ store: 'indexeddb' });
	await desktop.browser.waitUntil(
		async () => (await pageText(desktop.browser)).includes('could not move this workspace'),
		{ timeout: 20_000 }
	);
	await desktop.browser.setTimeout({ script: 120_000 });
	await desktop.browser.execute(await bundlePage('seed'));
	const seeded = (await desktop.browser.execute(async () =>
		(window as unknown as { loamSeed(kind: string): Promise<unknown> }).loamSeed('a4')
	)) as Seeded;
	// Every record of the A4 workspace reached IndexedDB: the move is checked against all of it.
	expect(seeded.counts).toEqual({ 'd52-a4-document': 2_000, 'd52-a4-document-link': 20_000 });
	return { desktop, seeded };
}

/** `moved_from` as the file keeps it. */
function movedFrom(data: string): {
	from: string;
	counts: { records: Record<string, number>; journal: number };
	digests: Record<string, string>;
} | null {
	const database = new DatabaseSync(storeFile(data), { readOnly: true });
	try {
		const row = database.prepare("SELECT value FROM desktop_meta WHERE key = 'moved_from'").get() as
			| { value: string }
			| undefined;
		return JSON.parse(row?.value ?? 'null');
	} finally {
		database.close();
	}
}

/** The file's digest of `table`'s rows, by 10.5's rule, for comparing with the seed page's. */
function tableDigest(data: string, table: string): string {
	const database = new DatabaseSync(storeFile(data), { readOnly: true });
	try {
		const rows = database
			.prepare('SELECT tbl, id, value FROM records WHERE tbl = ?')
			.all(table) as Array<{ tbl: string; id: string; value: string }>;
		rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
		return createHash('sha256')
			.update(
				rows.map(({ tbl, id, value }) => `${JSON.stringify([tbl, id, value])}\n`).join(''),
				'utf8'
			)
			.digest('hex');
	} finally {
		database.close();
	}
}

/** The lines the app logged that end with `text`. */
const logged = (desktop: Desktop, text: string) =>
	desktop.stderr.lines.filter((line) => line.trimEnd().endsWith(text)).length;

/** Waits until the app has logged `text` `times` times. */
async function untilLogged(desktop: Desktop, text: string, times = 1): Promise<void> {
	const until = Date.now() + 120_000;
	while (logged(desktop, text) < times) {
		if (Date.now() > until) throw new Error(`the app never logged "${text}" ${times} times`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** Reloads the page at once, ending its lease mid-move as a crash ends it, and waits for the next shell. */
function interrupt(desktop: Desktop): Promise<void> {
	return reloadPage(desktop);
}

/** Expects the A4 tables in the file equal to what the seed page wrote, and IndexedDB gone. */
async function expectMoved(desktop: Desktop, seeded: Seeded): Promise<void> {
	expect((await desktop.call('shell-info-get')).data).toMatchObject({ store: 'sqlite' });
	const moved = movedFrom(desktop.data);
	expect(moved?.from).toBe('indexeddb');
	for (const [table, count] of Object.entries(seeded.counts)) {
		expect(moved?.counts.records[table], table).toBe(count);
		expect(tableDigest(desktop.data, table), table).toBe(seeded.digests[table]);
	}
	expect(moved?.counts.journal).toBeGreaterThan(0);
	const { listed, probed } = await webviewDatabases(desktop);
	expect(listed).not.toContain('loam-store');
	expect(listed).not.toContain('loam-journal');
	expect(probed).toEqual({ 'loam-store': 'absent', 'loam-journal': 'absent' });
}

describe('P6-D8: the move from IndexedDB on the desktop (step 11e)', () => {
	it('P6-D8: moves the A4 workspace from IndexedDB, its counts and content equal, IndexedDB gone and moved_from set', async () => {
		const { desktop, seeded } = await profileOnIndexedDb();
		await interrupt(desktop);
		await expectMoved(desktop, seeded);
		expect(logged(desktop, 'store move: committed')).toBe(1);
		// The kernel's journal continues from the moved one's last entry.
		const last = (await desktop.browser.execute(async () => {
			const shell = document.querySelector('loam-shell') as unknown as {
				journal: { read(range: object): Promise<Array<{ seq: number }>> };
			};
			return shell.journal.read({ last: 1 });
		})) as Array<{ seq: number }>;
		expect(last[0]?.seq).toBeGreaterThanOrEqual(movedFrom(desktop.data)?.counts.journal ?? 0);
	});

	it('P6-D8: a move interrupted after chunk 3 begins again and completes; interrupted after committed, it does not move twice', async () => {
		process.env.LOAM_DESKTOP_STORE_CHUNK_BYTES = String(16 * 1024);
		let desktop: Desktop;
		let seeded: Seeded;
		try {
			({ desktop, seeded } = await profileOnIndexedDb());
		} finally {
			delete process.env.LOAM_DESKTOP_STORE_CHUNK_BYTES;
		}
		// The reload that starts the move, then another as soon as chunk 3 is written: the lease ends mid-move.
		const reload = () => desktop.browser.execute(() => location.reload()).catch(() => undefined);
		void reload();
		await untilLogged(desktop, 'store move: chunk 3 written');
		void reload();
		// The next page load begins again; interrupted again the moment it has committed, before or during the drop.
		await untilLogged(desktop, 'store move: committed');
		await interrupt(desktop);
		expect(logged(desktop, 'store move: begun')).toBe(2);
		await expectMoved(desktop, seeded);
		expect(logged(desktop, 'store move: begun')).toBe(2);
		expect(logged(desktop, 'store move: committed')).toBe(1);
	});

	it('P6-D8: a record added to IndexedDB after the move is kept at the next start, with the notice', async () => {
		const { desktop, seeded } = await profileOnIndexedDb();
		await interrupt(desktop);
		await expectMoved(desktop, seeded);
		await desktop.browser.execute(await bundlePage('seed'));
		await desktop.browser.execute(async () =>
			(window as unknown as { loamSeed(kind: string): Promise<unknown> }).loamSeed('later')
		);
		await interrupt(desktop);
		await desktop.browser.waitUntil(
			async () => (await pageText(desktop.browser)).includes('kept any data it could not verify'),
			{ timeout: 20_000 }
		);
		const { listed } = await webviewDatabases(desktop);
		expect(listed).toContain('loam-store');
		expect((await desktop.call('shell-info-get')).data).toMatchObject({ store: 'sqlite' });
	});
});
