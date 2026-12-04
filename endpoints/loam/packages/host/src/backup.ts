/**
 * @fileoverview The hosted server's own backups (phase 6 specification, 4.1; #3827): while `start` serves, a set of
 * `loam.sqlite` and `auth.sqlite` every `[backups] interval_hours`, the newest `keep` of them kept.
 *
 * - **A process of its own makes each copy,** so a large database never holds the event loop, and stopping the server
 *   ends it at once. It opens each database read-only, as `doctor` does, never takes the data directory's lock, and
 *   copies with `VACUUM INTO`: one read transaction, which in WAL mode holds up no writer, so each copy is a whole
 *   database at one moment.
 * - **A set is both databases or nothing.** It is written in a directory `listBackups` never reads, each copy passes
 *   `integrity_check` and is synced, and the directory is renamed last. Only after that are older sets removed.
 * - **The live databases come first.** A backup that would take the volume's last space is not started: they may share it.
 * - **A failure never stops the server.** It is one `backup-failed` line in the log, tried again within the hour, and
 *   `doctor` warns once the newest set is too old (`HOST_BACKUP_STALE`).
 */

import { type ChildProcess, spawn } from 'node:child_process';
import type { Dirent, Stats } from 'node:fs';
import {
	chmod,
	lstat,
	mkdir,
	open,
	readdir,
	rename,
	rm,
	stat,
	statfs,
	writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import type { ServerBackupsV1, ServerConfigV1 } from '@lushly-dev/loam-manifest/server';
import { restrictAclsAsync } from './acl.js';
import type { HostFinding } from './errors.js';
import { type HostLogWriter, logHostEvent } from './log.js';
import { privateModeFinding } from './secrets.js';

/** What a hosted workspace needs to be restored (section 4's Backups), in the order a set copies them. */
export const BACKUP_FILES = ['loam.sqlite', 'auth.sqlite'] as const;

const BACKUPS_DIRECTORY = 'backups';
const HOUR_MS = 3_600_000;
/** A copy still running after this is ended as failed. */
const COPY_TIMEOUT_MS = HOUR_MS;
/** What a backup leaves free beside the copies, for the server's own writes while it runs. */
const FREE_RESERVE_BYTES = 64 * 1024 * 1024;

/** What the log and the specification's section 16 say to do about `HOST_BACKUP_FAILED`. */
const FAILED_SUGGESTION =
	'Free space on the backups volume or fix the directory the reason names; the server tries again within the hour.';

/** Windows refuses to remove a file another process (a virus scanner, say) still holds open for a moment. */
const RM_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } as const;

/** A set's directory: the moment it was started, in UTC, with the `:` a Windows name cannot hold as `-`. */
const SET_NAME = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2}\.\d{3})Z$/;
const PARTIAL_PREFIX = '.partial-';

const setName = (time: number) => new Date(time).toISOString().replaceAll(':', '-');

/** Where the sets go: `[backups] directory`, or `backups/` in the data directory. */
export function backupsDirectory(server: ServerConfigV1): string {
	return server.backups?.directory ?? join(server.data, BACKUPS_DIRECTORY);
}

export interface BackupSet {
	/** The set's directory, by name. */
	name: string;
	/** When it was started, in milliseconds since the epoch. */
	time: number;
}

/** The complete sets in `directory`, newest first; a missing directory holds none, and any other name is not read. */
export async function listBackups(directory: string): Promise<BackupSet[]> {
	let entries: Dirent[];
	try {
		entries = await readdir(directory, { withFileTypes: true });
	} catch (cause) {
		if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return [];
		throw cause;
	}
	const sets: BackupSet[] = [];
	for (const entry of entries) {
		const { name } = entry;
		const parts = SET_NAME.exec(name);
		if (!parts || !entry.isDirectory()) continue;
		const time = Date.parse(`${parts[1]}T${parts[2]}:${parts[3]}:${parts[4]}Z`);
		if (!Number.isNaN(time)) sets.push({ name, time });
	}
	return sets.sort((a, b) => b.time - a.time);
}

/** The newest of `sets` (newest first) not dated after `now`: one a clock set ahead dated says nothing of its age. */
export function newestBackup(sets: readonly BackupSet[], now: number): BackupSet | undefined {
	return sets.find(({ time }) => time <= now);
}

/**
 * What keeps `directory` from holding a backup, if it exists: it must be a directory itself, not a link to one, owned by
 * the server's account and private to it. Read at the check, and again before each backup. Windows' ACL is the check's
 * own (`accessFindings`), and there each set is made private by itself.
 */
export async function backupsDirectoryFinding(directory: string): Promise<HostFinding | undefined> {
	const key = 'backups.directory';
	let info: Stats;
	try {
		info = await lstat(directory);
	} catch (cause) {
		const { code } = cause as NodeJS.ErrnoException;
		if (code === 'ENOENT') return undefined;
		return {
			code: 'HOST_CONFIG_INVALID',
			key,
			message: `\`${directory}\`, where backups go, cannot be read (${code}).`,
			suggestion: "Name a directory the server's account can reach.",
		};
	}
	if (!info.isDirectory())
		return {
			code: 'HOST_CONFIG_INVALID',
			key,
			message: `\`${directory}\`, where backups go, is not a directory${info.isSymbolicLink() ? ' but a link' : ''}.`,
			suggestion: 'Name the directory itself in `[backups] directory`, or move what is there.',
		};
	if (process.platform === 'win32') return undefined;
	const account = process.geteuid?.();
	if (account !== undefined && info.uid !== account)
		return {
			code: 'HOST_SECRET_PERMISSIONS',
			key,
			message: `\`${directory}\`, where backups go, is owned by another account (uid ${info.uid}).`,
			suggestion: `Run \`chown ${account} ${directory}\`, or name a directory the server's account owns.`,
		};
	return privateModeFinding(directory, key, 'directory');
}

/** The newest set older than this is stale: two intervals, so one failure that the next run repairs warns of nothing. */
export function backupIsStale(
	newest: BackupSet | undefined,
	backups: Pick<ServerBackupsV1, 'interval_hours'>,
	now: number
): boolean {
	return newest === undefined || now - newest.time > 2 * backups.interval_hours * HOUR_MS;
}

/**
 * The copying process's whole program, run from its source text: it may name nothing outside itself. It copies each
 * `[from, to]` of its one argument, checks the copy and syncs it, and prints why it stopped if it did.
 */
function copyProgram(): void {
	const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
	const { closeSync, fsyncSync, openSync } = process.getBuiltinModule('node:fs');
	const pairs = JSON.parse(process.argv[1] as string) as Array<[string, string]>;
	try {
		for (const [from, to] of pairs) {
			const source = new DatabaseSync(from, { readOnly: true });
			try {
				source.exec('PRAGMA busy_timeout = 10000');
				source.prepare('VACUUM INTO ?').run(to);
			} finally {
				source.close();
			}
			// Not read-only: `integrity_check` on a read-only connection passes a row its table's CHECK refuses.
			const copy = new DatabaseSync(to);
			try {
				const rows = copy.prepare('PRAGMA integrity_check').all();
				if (rows.length !== 1 || rows[0]?.integrity_check !== 'ok')
					throw new Error('the copy did not pass integrity_check');
			} finally {
				copy.close();
			}
			// `VACUUM INTO` leaves its file to the operating system's cache. Windows syncs only a handle that can write.
			const handle = openSync(to, 'r+');
			try {
				fsyncSync(handle);
			} finally {
				closeSync(handle);
			}
		}
	} catch (cause) {
		const { errstr, message } = cause as { errstr?: string; message?: string };
		process.stdout.write(errstr ?? message ?? 'unknown');
		process.exitCode = 1;
	}
}

/** Runs `copyProgram` in a process of its own, ended when `signal` aborts. */
async function copyDatabases(
	pairs: Array<[string, string]>,
	partial: string,
	signal: AbortSignal
): Promise<void> {
	const child: ChildProcess = spawn(
		process.execPath,
		['--no-warnings', '-e', `(${copyProgram.toString()})()`, '--', JSON.stringify(pairs)],
		{
			stdio: ['ignore', 'pipe', 'ignore'],
			// None of the server's environment, which may hold its secrets; Windows needs its own root to start a process.
			// SQLite's temporary files hold rows too, so they go in the private set, not the machine's shared directory.
			env: {
				...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
				SQLITE_TMPDIR: partial,
				TMPDIR: partial,
				TEMP: partial,
				TMP: partial,
			},
			windowsHide: true,
		}
	);
	const stop = () => child.kill('SIGKILL');
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		stop();
	}, COPY_TIMEOUT_MS);
	signal.addEventListener('abort', stop, { once: true });
	if (signal.aborted) stop();
	try {
		let reason = '';
		child.stdout?.setEncoding('utf8').on('data', (text: string) => {
			reason = (reason + text).slice(0, 200);
		});
		const code = await new Promise<number | null>((done, fail) => {
			child.once('error', fail);
			child.once('close', done);
		});
		if (timedOut) throw new Error('the copy took over an hour and was ended');
		if (code !== 0) throw new Error(reason || 'the copying process was ended');
	} finally {
		clearTimeout(timer);
		signal.removeEventListener('abort', stop);
	}
}

/** Flushes a directory's entries; Windows has no such call, and some network file systems refuse it. */
async function syncDirectory(path: string): Promise<void> {
	if (process.platform === 'win32') return;
	const handle = await open(path, 'r');
	try {
		await handle.sync();
	} catch (cause) {
		if (!['EINVAL', 'ENOTSUP'].includes((cause as NodeJS.ErrnoException).code ?? '')) throw cause;
	} finally {
		await handle.close();
	}
}

const fileBytes = (path: string): Promise<number> =>
	stat(path).then(
		({ size }) => size,
		() => 0
	);

/** The bytes an unprivileged process may still write in `directory`; unlimited where the file system does not say. */
async function freeBytes(directory: string): Promise<number> {
	const { bavail, blocks, bsize } = await statfs(directory);
	return blocks === 0 ? Number.POSITIVE_INFINITY : bavail * bsize;
}

const mebibytes = (bytes: number) => `${Math.ceil(bytes / 1024 / 1024)} MiB`;

/** Refuses a backup the volume has no room for: the live databases may share it, and their writes would fail first. */
async function requireSpace(data: string, directory: string, free: typeof freeBytes) {
	let size = 0;
	for (const file of BACKUP_FILES)
		size += (await fileBytes(join(data, file))) + (await fileBytes(join(data, `${file}-wal`)));
	const needed = Math.ceil(size * 1.1) + FREE_RESERVE_BYTES;
	const available = await free(directory);
	if (available < needed)
		throw new Error(
			`the backups volume has ${mebibytes(available)} free and a backup needs ${mebibytes(needed)}`
		);
}

export interface RunBackupOptions {
	data: string;
	directory: string;
	keep: number;
	signal?: AbortSignal;
	now?: () => number;
	/** Told of each old set or leftover that could not be removed; the set made is good all the same. */
	onCleanupFailed?: (name: string, cause: unknown) => void;
	/** For a unit: the free space on the volume that holds `directory`. */
	free?: (directory: string) => Promise<number>;
}

/** Makes one set and removes the ones past `keep`; on any failure nothing it wrote stays, and no set is removed. */
export async function runBackup(options: RunBackupOptions): Promise<BackupSet> {
	const { data, directory, keep } = options;
	const signal = options.signal ?? new AbortController().signal;
	const ended = () => {
		if (signal.aborted) throw new Error('the backup was ended');
	};
	const remove = async (name: string) => {
		try {
			await rm(join(directory, name), RM_OPTIONS);
		} catch (cause) {
			options.onCleanupFailed?.(name, cause);
		}
	};
	ended();
	const created = await mkdir(directory, { recursive: true, mode: 0o700 });
	if (created !== undefined && process.platform === 'win32') {
		// The next start's check reads this directory's ACL. One left open by a failure would be refused, so it goes.
		try {
			await restrictAclsAsync([directory], signal);
		} catch (cause) {
			await rm(directory, RM_OPTIONS).catch(() => {});
			throw cause;
		}
	}
	// Again, not only at the check: the directory may have been made, replaced or opened since.
	const finding = await backupsDirectoryFinding(directory);
	if (finding) throw new Error(finding.message);
	// What a run the process did not outlive left behind.
	for (const name of await readdir(directory))
		if (name.startsWith(PARTIAL_PREFIX)) await remove(name);
	await requireSpace(data, directory, options.free ?? freeBytes);
	ended();
	const time = (options.now ?? Date.now)();
	const set: BackupSet = { name: setName(time), time };
	const partial = join(directory, `${PARTIAL_PREFIX}${set.name}`);
	await mkdir(partial, { mode: 0o700 });
	try {
		// Each set by itself and before it holds anything, so nothing depends on what `directory` grants there.
		if (process.platform === 'win32') await restrictAclsAsync([partial], signal);
		const pairs: Array<[string, string]> = [];
		for (const file of BACKUP_FILES) {
			const from = join(data, file);
			// SQLite says only that it cannot open the file; this names the one that is missing.
			await stat(from);
			const to = join(partial, file);
			// Private before it holds anything: `VACUUM INTO` fills an empty file.
			await writeFile(to, '', { mode: 0o600, flag: 'wx' });
			pairs.push([from, to]);
		}
		ended();
		await copyDatabases(pairs, partial, signal);
		for (const [, to] of pairs) await chmod(to, 0o600);
		await syncDirectory(partial);
		await rename(partial, join(directory, set.name));
		await syncDirectory(directory);
	} catch (cause) {
		await rm(partial, RM_OPTIONS).catch(() => {});
		throw cause;
	}
	// The set just made always stays, even beside ones a clock set ahead dated later.
	const others = (await listBackups(directory)).filter(({ name }) => name !== set.name);
	for (const old of others.slice(Math.max(0, keep - 1))) {
		// No longer a set before any of it goes, so a removal cut short never leaves half of one under a set's name.
		const leaving = `${PARTIAL_PREFIX}${old.name}`;
		try {
			await rename(join(directory, old.name), join(directory, leaving));
		} catch (cause) {
			options.onCleanupFailed?.(old.name, cause);
			continue;
		}
		await remove(leaving);
	}
	return set;
}

const reasonOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

export interface BackupSchedule {
	/** Ends a copy in progress, removes what it wrote, and schedules no other. */
	close(): Promise<void>;
}

/**
 * Backs up whenever the newest set is an interval old: at once when there is none or it is older, so a server restarted
 * more often than its interval still makes its sets, and one restarted in a loop makes no extra.
 */
export function startBackups(options: {
	server: ServerConfigV1;
	backups: Pick<ServerBackupsV1, 'interval_hours' | 'keep'>;
	log?: HostLogWriter;
	/** For a unit: the copy itself. */
	run?: (options: RunBackupOptions) => Promise<BackupSet>;
}): BackupSchedule {
	const { server, backups, log } = options;
	const run = options.run ?? runBackup;
	const directory = backupsDirectory(server);
	const interval = backups.interval_hours * HOUR_MS;
	const stopping = new AbortController();
	let timer: NodeJS.Timeout | undefined;
	let running: Promise<void> = Promise.resolve();

	const schedule = (delay: number) => {
		if (stopping.signal.aborted) return;
		timer = setTimeout(() => {
			running = tick();
		}, delay);
		timer.unref();
	};
	const tick = async (): Promise<void> => {
		try {
			const now = Date.now();
			const newest = newestBackup(await listBackups(directory), now);
			if (stopping.signal.aborted) return;
			const age = newest ? now - newest.time : Number.POSITIVE_INFINITY;
			if (age < interval) return schedule(interval - age);
			const started = performance.now();
			const set = await run({
				data: server.data,
				directory,
				keep: backups.keep,
				signal: stopping.signal,
				onCleanupFailed: (name, cause) => {
					if (log)
						logHostEvent(log, 'backup-cleanup-failed', {
							name,
							reason: reasonOf(cause),
							suggestion: 'Remove that directory by hand; the new backup is complete.',
						});
				},
			});
			if (log)
				logHostEvent(log, 'backup-made', {
					set: set.name,
					ms: Math.round(performance.now() - started),
				});
			schedule(interval);
		} catch (cause) {
			if (stopping.signal.aborted) return;
			if (log)
				logHostEvent(log, 'backup-failed', {
					code: 'HOST_BACKUP_FAILED',
					reason: reasonOf(cause),
					suggestion: FAILED_SUGGESTION,
				});
			schedule(Math.min(interval, HOUR_MS));
		}
	};
	schedule(0);
	return {
		async close() {
			stopping.abort();
			clearTimeout(timer);
			await running;
		},
	};
}
