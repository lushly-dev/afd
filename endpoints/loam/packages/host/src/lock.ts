/**
 * @fileoverview The data directory's lock (phase 6 specification, section 4): the operating system's,
 * on `lock.sqlite`. `PRAGMA locking_mode = EXCLUSIVE` with the rollback journal (never WAL, whose shared
 * memory would not hold an exclusive lock across processes) and a busy timeout of 0, one write, and the
 * connection kept open for the process's life. A second process opens the file without error and meets
 * `SQLITE_BUSY` on its first statement. The lock ends with the process however it ends, so nothing is
 * ever stale. `.lock` beside it is informational: nothing reads it as a rule.
 *
 * On POSIX, closing any descriptor to a file drops every lock the process holds on it, SQLite's
 * included. So this process never closes a descriptor to a lock file that may already exist, and a
 * second attempt in the same process is refused from memory before it touches the file system.
 */

import {
	chmodSync,
	closeSync,
	openSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HostError } from './errors.js';

export const LOCK_FILE = 'lock.sqlite';
export const LOCK_INFO_FILE = '.lock';

/** `.lock`'s contents: who holds the directory, for `doctor` and people. */
export interface LockInfo {
	pid: number;
	startedAt: string;
	host: string;
	/** Effective `site.base_path` of the live server when started, read by `loam-host health` (3.8). */
	basePath?: string;
}

export interface DataLock {
	readonly info: LockInfo;
	/** Closes the connection, which releases the lock, and removes `.lock` if it is still this one's. */
	release(): void;
}

/**
 * What the holder runs, in order, on a connection with a busy timeout of 0, and keeps open. The first that
 * reads the file (the journal mode) meets `SQLITE_BUSY` in a second process; the write makes the lock
 * exclusive for as long as the connection lives.
 */
export const LOCK_STATEMENTS: readonly string[] = Object.freeze([
	'PRAGMA busy_timeout = 0',
	'PRAGMA locking_mode = EXCLUSIVE',
	'PRAGMA journal_mode = DELETE',
	'CREATE TABLE IF NOT EXISTS holder (id INTEGER PRIMARY KEY CHECK (id = 1), at TEXT NOT NULL)',
	"INSERT OR REPLACE INTO holder (id, at) VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
]);

/** SQLite's `SQLITE_BUSY` and `SQLITE_LOCKED`, as `node:sqlite` reports them in `errcode`. */
const LOCKED_CODES = new Set([5, 6]);

function lockedError(data: string): HostError {
	return new HostError([
		{
			code: 'HOST_DATA_LOCKED',
			key: data,
			message: 'Another process holds this data directory.',
			suggestion:
				'Stop the other `loam-host` first; `loam-host doctor` names the holder `.lock` reports.',
		},
	]);
}

/** The `realpath` of each data directory this process holds. */
const held = new Set<string>();

/** Takes the lock on `<data>/lock.sqlite`, or throws `HOST_DATA_LOCKED`. */
export function acquireDataLock(data: string, options?: { basePath?: string }): DataLock {
	const directory = realpathSync(data);
	if (held.has(directory)) throw lockedError(data);
	const path = join(directory, LOCK_FILE);
	// Created 0600 before SQLite opens it, so it and its journal, which copies its mode, stay private.
	// Only a file this call created is closed: no lock can be held on it yet.
	try {
		closeSync(openSync(path, 'wx', 0o600));
	} catch (cause) {
		if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
	}
	chmodSync(path, 0o600);
	let database: DatabaseSync;
	try {
		database = new DatabaseSync(path, { timeout: 0 });
	} catch (cause) {
		if (LOCKED_CODES.has((cause as { errcode?: number }).errcode ?? -1)) throw lockedError(data);
		throw cause;
	}
	try {
		for (const statement of LOCK_STATEMENTS) database.exec(statement);
	} catch (cause) {
		database.close();
		if (LOCKED_CODES.has((cause as { errcode?: number }).errcode ?? -1)) throw lockedError(data);
		throw cause;
	}
	const info: LockInfo = {
		pid: process.pid,
		startedAt: new Date().toISOString(),
		host: hostname(),
		...(options?.basePath ? { basePath: options.basePath } : {}),
	};
	held.add(directory);
	const infoPath = join(directory, LOCK_INFO_FILE);
	// Removed first, since a mode applies only when a file is created.
	rmSync(infoPath, { force: true });
	writeFileSync(infoPath, `${JSON.stringify(info)}\n`, { mode: 0o600, flag: 'wx' });
	let released = false;
	return {
		info,
		release() {
			if (released) return;
			released = true;
			if (readLockInfo(directory)?.pid === info.pid) rmSync(infoPath, { force: true });
			database.close();
			held.delete(directory);
		},
	};
}

/** `.lock` as written, or `null`; never opens `lock.sqlite`, so it cannot race a server taking it. */
export function readLockInfo(data: string): LockInfo | null {
	try {
		const parsed = JSON.parse(
			readFileSync(join(data, LOCK_INFO_FILE), 'utf8')
		) as Partial<LockInfo>;
		const basePath =
			typeof parsed.basePath === 'string' &&
			parsed.basePath.startsWith('/') &&
			parsed.basePath.endsWith('/') &&
			!parsed.basePath.includes('..')
				? parsed.basePath
				: undefined;
		return typeof parsed.pid === 'number' &&
			typeof parsed.startedAt === 'string' &&
			typeof parsed.host === 'string'
			? {
					pid: parsed.pid,
					startedAt: parsed.startedAt,
					host: parsed.host,
					...(basePath ? { basePath } : {}),
				}
			: null;
	} catch {
		return null;
	}
}
