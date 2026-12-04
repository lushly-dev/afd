/** The hosted server's own backups (phase 6 specification, 4.1; #3827). */

import { spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { chmod, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ServerConfigV1 } from '@lushly-dev/loam-manifest/server';
import { SqliteAdapter } from '@lushly-dev/local-db/sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	backupIsStale,
	backupsDirectory,
	backupsDirectoryFinding,
	listBackups,
	newestBackup,
	type RunBackupOptions,
	runBackup,
	startBackups,
} from './backup.js';
import { checkHost } from './check.js';
import { withAbsolutePaths } from './config.js';
import { doctorReport } from './doctor.js';
import {
	deploymentFile,
	expectMode,
	fixtureDist,
	loosen,
	temporaryDirectory,
} from './test-support.js';

// The real `spawn`, watched for what the copying process is given.
vi.mock('node:child_process', async (original) => {
	const real = await original<typeof import('node:child_process')>();
	return { ...real, spawn: vi.fn(real.spawn) };
});

// The real `rm`, which one case makes fail.
vi.mock('node:fs/promises', async (original) => {
	const real = await original<typeof import('node:fs/promises')>();
	return { ...real, rm: vi.fn(real.rm) };
});

const HOUR = 3_600_000;
const open: Array<{ close(): void | Promise<void> }> = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const each of open.splice(0).reverse()) await each.close();
});

/** A data directory as a running server holds it: both databases open in WAL mode, with writes not checkpointed. */
async function liveData() {
	const root = await temporaryDirectory();
	const data = join(root, 'data');
	await mkdir(data, { mode: 0o700 });
	const store = new SqliteAdapter({ path: join(data, 'loam.sqlite') });
	open.push(store);
	await store.create('project', { id: 'atlas', name: 'Atlas' });
	const auth = new DatabaseSync(join(data, 'auth.sqlite'));
	open.push(auth);
	auth.exec(
		"PRAGMA journal_mode = WAL; PRAGMA user_version = 7; CREATE TABLE user (id TEXT); INSERT INTO user VALUES ('bea')"
	);
	return { root, data, directory: join(data, 'backups'), store, auth };
}

/** Waits for the file system without moving the fake clock, as `vi.waitFor` would. */
async function until(done: () => boolean): Promise<void> {
	const deadline = performance.now() + 10_000;
	while (!done()) {
		if (performance.now() > deadline) throw new Error('timed out');
		await new Promise((next) => setImmediate(next));
	}
}

const server = (data: string, backups?: ServerConfigV1['backups']): ServerConfigV1 => ({
	server_version: 1,
	origin: 'https://localhost:8443',
	listen: '127.0.0.1:8443',
	data,
	...(backups ? { backups } : {}),
});

describe('a backup set (4.1)', () => {
	it('copies both databases while they are open, with what is only in their WAL, private to the owner', async () => {
		const { data, directory, store, auth } = await liveData();
		const set = await runBackup({ data, directory, keep: 7 });
		expect(readdirSync(directory)).toEqual([set.name]);
		const made = join(directory, set.name);
		expect(readdirSync(made).sort()).toEqual(['auth.sqlite', 'loam.sqlite']);
		expectMode(directory, 0o700, 'backups');
		expectMode(made, 0o700, 'the set');
		for (const file of readdirSync(made)) expectMode(join(made, file), 0o600, file);
		// The server's own connections still write, and the set holds the moment it was made.
		await store.create('project', { id: 'later', name: 'Later' });
		auth.exec("INSERT INTO user VALUES ('cy')");
		const restored = new SqliteAdapter({ path: join(made, 'loam.sqlite') });
		open.push(restored);
		expect((await restored.list('project')).data).toEqual([{ id: 'atlas', name: 'Atlas' }]);
		const people = new DatabaseSync(join(made, 'auth.sqlite'), { readOnly: true });
		open.push(people);
		expect(people.prepare('SELECT id FROM user').all()).toEqual([{ id: 'bea' }]);
		expect(people.prepare('PRAGMA user_version').get()).toEqual({ user_version: 7 });
	});

	it('keeps the newest sets, the one just made always among them, and removes nothing it did not make', async () => {
		const { data, directory } = await liveData();
		await mkdir(directory, { mode: 0o700 });
		await mkdir(join(directory, 'mine'));
		await mkdir(join(directory, '.partial-2026-01-01T00-00-00.000Z'));
		const at = (day: number) => Date.UTC(2026, 11, day);
		for (const day of [1, 2, 3]) await runBackup({ data, directory, keep: 2, now: () => at(day) });
		expect((await listBackups(directory)).map(({ time }) => time)).toEqual([at(3), at(2)]);
		// A clock set back: the set made now is older than both by name, and stays.
		const back = await runBackup({ data, directory, keep: 2, now: () => at(1) });
		expect((await listBackups(directory)).map(({ time }) => time)).toEqual([at(3), back.time]);
		expect(readdirSync(directory)).toContain('mine');
		expect(readdirSync(directory).filter((name) => name.startsWith('.partial-'))).toEqual([]);
	});

	it('is both databases or nothing, and a failure removes no earlier set', async () => {
		const { data, directory, auth } = await liveData();
		const first = await runBackup({ data, directory, keep: 1 });
		auth.close();
		open.splice(open.indexOf(auth), 1);
		await writeFile(
			join(data, 'auth.sqlite'),
			'not a database, and longer than a header is'.repeat(40)
		);
		await expect(runBackup({ data, directory, keep: 1 })).rejects.toThrow(/not a database/);
		expect(readdirSync(directory)).toEqual([first.name]);
		await rm(join(data, 'auth.sqlite'));
		await expect(runBackup({ data, directory, keep: 1 })).rejects.toThrow(/auth\.sqlite/);
		expect(readdirSync(directory)).toEqual([first.name]);
	});

	it('refuses a copy that does not pass integrity_check', async () => {
		const { data, directory, auth } = await liveData();
		// `VACUUM INTO` copies rows as they are, so a row its own table's CHECK refuses is a damage the copy keeps.
		auth.exec(
			'CREATE TABLE checked (n INTEGER CHECK (n > 0)); PRAGMA ignore_check_constraints = ON; INSERT INTO checked VALUES (-1)'
		);
		await expect(runBackup({ data, directory, keep: 7 })).rejects.toThrow(/integrity_check/);
		expect(readdirSync(directory)).toEqual([]);
	});

	it('ends at once when it is aborted, and leaves nothing', async () => {
		const { data, directory } = await liveData();
		const controller = new AbortController();
		controller.abort();
		await expect(
			runBackup({ data, directory, keep: 7, signal: controller.signal })
		).rejects.toThrow(/ended/);
		// Nothing was touched, the directory included.
		expect(existsSync(directory)).toBe(false);
	});

	it('ends a copy in progress when it is aborted, and leaves nothing', async () => {
		const { data, directory, auth } = await liveData();
		// Held exclusively, so the copying process waits at the second database.
		auth.exec('PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE');
		const controller = new AbortController();
		const copying = runBackup({ data, directory, keep: 7, signal: controller.signal });
		const refused = expect(copying).rejects.toThrow(/was ended/);
		const first = () => {
			const partial = existsSync(directory) ? readdirSync(directory)[0] : undefined;
			const file = partial && join(directory, partial, 'loam.sqlite');
			return !!file && existsSync(file) && statSync(file).size > 0;
		};
		await until(first);
		controller.abort();
		await refused;
		expect(readdirSync(directory)).toEqual([]);
	});

	it('ends a copy that takes over an hour, and says so', async () => {
		const { data, directory, auth } = await liveData();
		auth.exec('PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE');
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		vi.mocked(spawn).mockClear();
		const refused = expect(runBackup({ data, directory, keep: 7 })).rejects.toThrow(
			/took over an hour/
		);
		await until(() => vi.mocked(spawn).mock.calls.length === 1);
		await vi.advanceTimersByTimeAsync(HOUR);
		await refused;
		expect(readdirSync(directory)).toEqual([]);
	});

	it("gives the copying process none of the server's environment, and SQLite's temporary files the private set", async () => {
		const { data, directory } = await liveData();
		vi.stubEnv('LOAM_TEST_SECRET', 'never-in-a-child');
		vi.mocked(spawn).mockClear();
		try {
			const set = await runBackup({ data, directory, keep: 7 });
			const options = vi.mocked(spawn).mock.calls[0]?.[2];
			const partial = join(directory, `.partial-${set.name}`);
			const { SystemRoot: _root, ...env } = options?.env ?? {};
			expect(env).toEqual({ SQLITE_TMPDIR: partial, TMPDIR: partial, TEMP: partial, TMP: partial });
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it('does not start without room for the copies and a reserve, since the live databases may share the volume', async () => {
		const { data, directory } = await liveData();
		const first = await runBackup({ data, directory, keep: 1 });
		vi.mocked(spawn).mockClear();
		await expect(
			runBackup({ data, directory, keep: 1, free: async () => 64 * 1024 * 1024 })
		).rejects.toThrow(/has 64 MiB free and a backup needs 65 MiB/);
		expect(spawn).not.toHaveBeenCalled();
		expect(readdirSync(directory)).toEqual([first.name]);
	});

	it('reads only directories as sets, and refuses to write through a link', async () => {
		const { root, data, directory } = await liveData();
		await mkdir(directory, { mode: 0o700 });
		await writeFile(join(directory, '2026-12-03T00-00-00.000Z'), '');
		expect(await listBackups(directory)).toEqual([]);
		const elsewhere = join(root, 'elsewhere');
		await mkdir(elsewhere, { mode: 0o700 });
		const link = join(root, 'link');
		await symlink(elsewhere, link, 'junction');
		await expect(runBackup({ data, directory: link, keep: 1 })).rejects.toThrow(/but a link/);
		expect(readdirSync(elsewhere)).toEqual([]);
	});

	it('makes its set when an old one cannot be removed, says so, and no longer counts the old one', async () => {
		const { data, directory } = await liveData();
		const old = await runBackup({ data, directory, keep: 1, now: () => Date.UTC(2026, 11, 1) });
		vi.mocked(rm).mockRejectedValueOnce(new Error('held open'));
		const failed: string[] = [];
		const set = await runBackup({
			data,
			directory,
			keep: 1,
			onCleanupFailed: (name) => failed.push(name),
		});
		expect(failed).toEqual([`.partial-${old.name}`]);
		expect(await listBackups(directory)).toEqual([set]);
		// The next backup removes what was left.
		const next = await runBackup({ data, directory, keep: 1 });
		expect(readdirSync(directory)).toEqual([next.name]);
	});
});

describe('the schedule (4.1)', () => {
	const policy = { interval_hours: 24, keep: 7 };

	function scheduled(data: string, outcome: () => Promise<void> = async () => {}) {
		const runs: number[] = [];
		const lines: Array<Record<string, unknown>> = [];
		const schedule = startBackups({
			server: server(data),
			backups: policy,
			log: (line) => void lines.push(JSON.parse(line)),
			run: async ({ directory }: RunBackupOptions) => {
				const time = Date.now();
				runs.push(time);
				await outcome();
				const name = new Date(time).toISOString().replaceAll(':', '-');
				await mkdir(join(directory, name), { recursive: true });
				return { name, time };
			},
		});
		open.push(schedule);
		return { runs, lines, schedule };
	}

	it('backs up at once with no set, then every interval, and not again at a restart within it', async () => {
		const data = await temporaryDirectory();
		vi.useFakeTimers({
			toFake: ['setTimeout', 'clearTimeout', 'Date'],
			now: Date.UTC(2026, 11, 3),
		});
		const { runs, lines, schedule } = scheduled(data);
		await vi.advanceTimersByTimeAsync(0);
		await until(() => lines.length === 1);
		expect(lines[0]).toMatchObject({ event: 'backup-made', set: '2026-12-03T00-00-00.000Z' });
		await schedule.close();
		// Restarted ten hours on: the next is due at the interval's end, not now.
		await vi.advanceTimersByTimeAsync(10 * HOUR);
		const again = scheduled(data);
		await vi.advanceTimersByTimeAsync(0);
		await until(() => vi.getTimerCount() === 1);
		await vi.advanceTimersByTimeAsync(13 * HOUR);
		expect(again.runs).toEqual([]);
		await vi.advanceTimersByTimeAsync(HOUR);
		await until(() => again.lines.length === 1);
		expect(again.runs).toEqual([Date.UTC(2026, 11, 4)]);
		expect(runs).toHaveLength(1);
	});

	it('counts from the newest set the clock has reached, so one dated ahead brings no extra at a restart', async () => {
		const data = await temporaryDirectory();
		vi.useFakeTimers({
			toFake: ['setTimeout', 'clearTimeout', 'Date'],
			now: Date.UTC(2026, 11, 3),
		});
		for (const name of ['2027-12-03T00-00-00.000Z', '2026-12-02T23-00-00.000Z'])
			await mkdir(join(data, 'backups', name), { recursive: true });
		const { runs } = scheduled(data);
		await vi.advanceTimersByTimeAsync(0);
		await until(() => vi.getTimerCount() === 1);
		expect(runs).toEqual([]);
		await vi.advanceTimersByTimeAsync(23 * HOUR);
		await until(() => runs.length === 1);
	});

	it('logs a failure with its reason and tries again within the hour', async () => {
		const data = await temporaryDirectory();
		vi.useFakeTimers({
			toFake: ['setTimeout', 'clearTimeout', 'Date'],
			now: Date.UTC(2026, 11, 3),
		});
		let full = true;
		const { lines } = scheduled(data, async () => {
			if (full) throw new Error('database or disk is full');
		});
		await vi.advanceTimersByTimeAsync(0);
		await until(() => lines.length === 1);
		expect(lines[0]).toMatchObject({
			event: 'backup-failed',
			code: 'HOST_BACKUP_FAILED',
			reason: 'database or disk is full',
			suggestion: expect.stringMatching(/Free space/),
		});
		full = false;
		await vi.advanceTimersByTimeAsync(HOUR);
		await until(() => lines.length === 2);
		expect(lines[1]).toMatchObject({ event: 'backup-made' });
	});
});

describe('what `check` and `doctor` say of backups (3.2, 3.8)', () => {
	it('is stale with no set, or past two intervals', () => {
		const policy = { interval_hours: 24 };
		const set = { name: '', time: 0 };
		expect(backupIsStale(undefined, policy, 0)).toBe(true);
		expect(backupIsStale(set, policy, 48 * HOUR)).toBe(false);
		expect(backupIsStale(set, policy, 48 * HOUR + 1)).toBe(true);
	});

	it('is stale however new a set dated after the clock is', () => {
		const ahead = { name: 'ahead', time: 100 * HOUR };
		const old = { name: 'old', time: 0 };
		const now = 49 * HOUR;
		expect(newestBackup([ahead, old], now)).toBe(old);
		expect(newestBackup([ahead], now)).toBeUndefined();
		expect(backupIsStale(newestBackup([ahead, old], now), { interval_hours: 24 }, now)).toBe(true);
	});

	it('doctor warns of sets that are old, ahead of the clock or unreadable', async () => {
		const { root, data, directory } = await liveData();
		const deployment = await deploymentFile(root);
		const warned = async () =>
			(await doctorReport({ server: server(data), deployment })).warnings.find(
				({ code }) => code === 'HOST_BACKUP_STALE'
			)?.message;
		await mkdir(join(directory, '2999-01-01T00-00-00.000Z'), { recursive: true, mode: 0o700 });
		expect(await warned()).toMatch(/dated after this machine's clock/);
		await mkdir(join(directory, '2020-01-01T00-00-00.000Z'));
		expect(await warned()).toMatch(/from 2020-01-01T00:00:00\.000Z, over two intervals ago/);
		await rm(directory, { recursive: true });
		await writeFile(directory, '');
		expect(await warned()).toMatch(/cannot be read/);
	});

	it("refuses another account's directory, however private; Windows reads its ACL instead", async () => {
		const directory = await temporaryDirectory();
		await chmod(directory, 0o700);
		expect(await backupsDirectoryFinding(directory)).toBeUndefined();
		const { geteuid } = process;
		process.geteuid = () => statSync(directory).uid + 1;
		try {
			const finding = await backupsDirectoryFinding(directory);
			if (process.platform === 'win32') expect(finding).toBeUndefined();
			else
				expect(finding).toMatchObject({
					code: 'HOST_SECRET_PERMISSIONS',
					message: expect.stringContaining('owned by another account'),
				});
		} finally {
			process.geteuid = geteuid;
		}
	});

	it("a relative directory is read against `loam.server.toml`'s own", () => {
		const read = withAbsolutePaths(server('data', { directory: 'sets', keep: 3 }), '/etc/loam');
		expect(read.backups).toEqual({ directory: resolve('/etc/loam', 'sets'), keep: 3 });
	});

	it('doctor reports the newest set and writes nothing; it warns when there is none, unless backups are off', async () => {
		const { root, data, directory } = await liveData();
		const deployment = await deploymentFile(root);
		const stale = async (backups?: ServerConfigV1['backups']) => {
			const report = await doctorReport({ server: server(data, backups), deployment });
			return {
				backups: report.backups,
				stale: report.warnings.some(({ code }) => code === 'HOST_BACKUP_STALE'),
			};
		};
		expect(await stale()).toEqual({
			backups: { enabled: true, directory, sets: 0, newest: null },
			stale: true,
		});
		expect(await stale({ enabled: false })).toMatchObject({ stale: false });
		expect(existsSync(directory)).toBe(false);
		const set = await runBackup({ data, directory, keep: 7 });
		expect(await stale()).toEqual({
			backups: { enabled: true, directory, sets: 1, newest: new Date(set.time).toISOString() },
			stale: false,
		});
	});

	it("check refuses a directory that is served, a link, a file, another account's or open to others, the default too", async () => {
		const root = await temporaryDirectory();
		const deployment = await deploymentFile(root);
		const dist = await fixtureDist(root);
		const data = join(root, 'data');
		await mkdir(data, { mode: 0o700 });
		const found = async (backups?: ServerConfigV1['backups']) =>
			(
				await checkHost({ server: server(data, backups), deployment, dist, purpose: 'serve' })
			).refusals
				.filter(({ key }) => key === 'backups.directory')
				.map(({ code }) => code);
		expect(backupsDirectory(server(data))).toBe(join(data, 'backups'));
		expect(await found()).toEqual([]);
		expect(await found({ directory: join(root, 'elsewhere') })).toEqual([]);
		expect(await found({ directory: join(dist, 'backups') })).toEqual(['DEPLOYMENT_PATH_INVALID']);
		expect(await found({ directory: join(data, 'public') })).toEqual(['DEPLOYMENT_PATH_INVALID']);
		const shared = join(root, 'shared');
		await mkdir(shared, { mode: 0o700 });
		expect(await found({ directory: shared })).toEqual([]);
		if (process.platform === 'win32') loosen(shared);
		else await chmod(shared, 0o750);
		expect(await found({ directory: shared })).toEqual(['HOST_SECRET_PERMISSIONS']);
		expect(await found({ directory: shared, enabled: false })).toEqual([]);
		const file = join(root, 'file');
		await writeFile(file, '', { mode: 0o600 });
		expect(await found({ directory: file })).toEqual(['HOST_CONFIG_INVALID']);
		// The default directory too, and a link whose target does not exist yet.
		await symlink(join(data, 'public', 'site'), join(data, 'backups'), 'junction');
		expect(await found()).toContain('HOST_CONFIG_INVALID');
	});
});
