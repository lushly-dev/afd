/** How a host and `doctor` meet the backups (phase 6 specification, 4.1; #3827): who starts them, and what stops for them. */

import { lstat, mkdir, open, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ServerConfigV1 } from '@lushly-dev/loam-manifest/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type BackupSchedule, runBackup, startBackups } from './backup.js';
import { runBootstrap } from './bootstrap.js';
import { doctorReport } from './doctor.js';
import { createLoamHost, type LoamHost } from './host.js';
import { HOST_INTERNALS } from './internal.js';
import { acquireDataLock } from './lock.js';
import { deploymentFile, fixtureDist, temporaryDirectory } from './test-support.js';

vi.mock('./backup.js', async (original) => ({
	...(await original<typeof import('./backup.js')>()),
	startBackups: vi.fn(),
}));
vi.mock('node:fs/promises', async (original) => {
	const real = await original<typeof import('node:fs/promises')>();
	return {
		...real,
		lstat: vi.fn(real.lstat),
		open: vi.fn(real.open),
		readdir: vi.fn(real.readdir),
	};
});

const PROVIDER =
	'[workspace]\nid = "acme"\n\n[identity]\nmode = "provider"\norganization = "acme"\nmethods = ["passkey", "password"]\n\n';

const hosts: LoamHost[] = [];
afterEach(async () => {
	for (const host of hosts.splice(0)) await host.close();
	vi.mocked(startBackups).mockReset();
	// Back to the real ones.
	for (const mock of [lstat, open, readdir]) vi.mocked(mock as typeof open).mockReset();
});

async function bootstrapped(backups?: ServerConfigV1['backups']) {
	const root = await temporaryDirectory();
	const deployment = await deploymentFile(root, PROVIDER);
	const secret = join(root, 'auth-secret');
	await writeFile(secret, 'a'.repeat(48), { mode: 0o600 });
	const server: ServerConfigV1 = {
		server_version: 1,
		origin: 'https://localhost:8443',
		listen: '127.0.0.1:0',
		data: join(root, 'data'),
		auth: { secret_file: secret },
		mail: { transport: 'sink' },
		...(backups ? { backups } : {}),
	};
	await runBootstrap({
		form: 'server',
		server,
		deployment,
		slug: 'acme',
		name: 'Acme',
		ownerEmail: 'owner@acme.example',
	});
	return { server, deployment, dist: await fixtureDist(root) };
}

async function listening(
	config: Awaited<ReturnType<typeof bootstrapped>>,
	internals: { start?: true; drainMs?: number }
): Promise<LoamHost> {
	const host = await createLoamHost({ ...config, [HOST_INTERNALS]: internals });
	hosts.push(host);
	await host.listen();
	return host;
}

describe("the host's backups (4.1)", () => {
	it('start alone makes them, and only while they are enabled', async () => {
		vi.mocked(startBackups).mockReturnValue({ close: async () => {} });
		const config = await bootstrapped();
		const started = await listening(config, { start: true });
		expect(vi.mocked(startBackups).mock.calls.map(([options]) => options.backups)).toMatchObject([
			{ enabled: true, interval_hours: 24, keep: 7 },
		]);
		await started.close();
		vi.mocked(startBackups).mockClear();
		const other = await listening(config, {});
		await other.close();
		const off = { ...config, server: { ...config.server, backups: { enabled: false } } };
		await (await listening(off, { start: true })).close();
		expect(startBackups).not.toHaveBeenCalled();
	});

	it('holds the data lock until a copy in progress has ended', async () => {
		let end!: () => void;
		const close = vi.fn(() => new Promise<void>((done) => (end = done)));
		vi.mocked(startBackups).mockReturnValue({ close } satisfies BackupSchedule);
		const config = await bootstrapped();
		const host = await listening(config, { start: true });
		let closed = false;
		const closing = host.close().then(() => {
			closed = true;
		});
		await new Promise((next) => setTimeout(next, 200));
		expect(close).toHaveBeenCalledOnce();
		expect(closed).toBe(false);
		expect(() => acquireDataLock(config.server.data)).toThrow();
		end();
		await closing;
		acquireDataLock(config.server.data).release();
	});

	it("closes within the drain's deadline when a backup never ends", async () => {
		vi.mocked(startBackups).mockReturnValue({ close: () => new Promise(() => {}) });
		const config = await bootstrapped();
		const host = await listening(config, { start: true, drainMs: 300 });
		const started = performance.now();
		await host.close();
		expect(performance.now() - started).toBeLessThan(5_000);
		acquireDataLock(config.server.data).release();
	});
});

describe('a volume that refuses to flush a directory (4.1)', () => {
	it.each([
		['EINVAL', true],
		['EIO', false],
	])(
		'%s: the set is made: %s, and always on Windows, which has no such flush',
		async (code, makes) => {
			const data = await temporaryDirectory();
			for (const file of ['loam.sqlite', 'auth.sqlite']) {
				const database = new DatabaseSync(join(data, file));
				database.exec('CREATE TABLE t (id TEXT)');
				database.close();
			}
			const real = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
			vi.mocked(open).mockImplementation(async (...args) => {
				const handle = await real.open(...args);
				handle.sync = async () => {
					throw Object.assign(new Error('no flush'), { code });
				};
				return handle;
			});
			const made = runBackup({ data, directory: join(data, 'backups'), keep: 1 });
			if (makes || process.platform === 'win32')
				await expect(made).resolves.toMatchObject({ time: expect.any(Number) });
			else await expect(made).rejects.toThrow(/no flush/);
		}
	);
});

describe('doctor beside a running backup (4.1)', () => {
	it('passes over what is removed while it walks the data directory', async () => {
		const root = await temporaryDirectory();
		const deployment = await deploymentFile(root);
		const data = join(root, 'data');
		await mkdir(join(data, 'backups', 'gone-directory'), { recursive: true, mode: 0o700 });
		for (const name of ['gone-file', 'kept'])
			await writeFile(join(data, 'backups', name), 'four', { mode: 0o600 });
		await writeFile(join(data, 'gone-top'), '');
		const real = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
		const gone = () => Object.assign(new Error('ENOENT: gone'), { code: 'ENOENT' });
		vi.mocked(lstat).mockImplementation((async (path: string) => {
			if (/gone-(file|top)$/.test(path)) throw gone();
			return real.lstat(path);
		}) as unknown as typeof lstat);
		vi.mocked(readdir).mockImplementation((async (path: string, options?: never) => {
			if (path.endsWith('gone-directory')) throw gone();
			return real.readdir(path, options);
		}) as unknown as typeof readdir);
		// A refusal as a value, so that a failure here prints no file system error of its own.
		const files = await doctorReport({
			server: {
				server_version: 1,
				origin: 'https://localhost:8443',
				listen: '127.0.0.1:8443',
				data,
			},
			deployment,
		}).then(
			(report) => report.files,
			() => 'refused'
		);
		expect(files).toEqual([{ path: 'backups/', bytes: 4 }]);
	});
});
