/**
 * P6-D8 on the desktop (phase 6 specification, 10.5 and section 19), step 11d's cases: a new profile on the store
 * file, its journal replayed from it and a reload restoring from it, `Export local workspace` round-tripped,
 * `loam-desktop store backup` while the app runs read by `SqliteAdapter` with `readOnly`, the automatic backup at
 * each start (D182) with its retention, its leftover `.partial` and its failure, and `store.lock` held by another
 * process. The move from IndexedDB is step 11e's.
 */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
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
import { binary, type Desktop, openDesktop, pageText, writeData } from './harness';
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
		const journaled = journal.prepare('SELECT count(*) AS n FROM journal').get() as { n: number };
		journal.close();
		expect(journaled.n).toBe(entries.length);
		const replayed = await replayKernel(entries as never);
		expect(replayed.report.diverged).toBe(false);
		expect(replayed.layout).toMatchObject({ sidebar: { open: false }, panel: { open: true } });

		// The layout's write is debounced by 300 ms (phase 0); a reload inside it can cut the write off.
		await new Promise((resolve) => setTimeout(resolve, 800));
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
