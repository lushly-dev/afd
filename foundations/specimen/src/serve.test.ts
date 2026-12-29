import fs, { existsSync } from 'node:fs';
import fsp, { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, Server as NetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { loadConfig } from './config.js';
import { type SpecimenServer, serveSpecimens } from './serve.js';
import { optimizerWrites, startBenchServer } from './vite.js';

const roots: string[] = [];
const servers: SpecimenServer[] = [];

afterEach(async () => {
	for (const server of servers.splice(0)) await server.close();
	for (const root of roots.splice(0))
		await rm(root, { recursive: true, force: true, maxRetries: 10 });
});

const specimen = (id: string) => ({
	id,
	title: id,
	module: './probe.js',
	exportName: 'Probe',
});

async function project(
	ids: string[] = ['probe'],
	extra: Record<string, unknown> = {}
): Promise<string> {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'specimen-serve-')));
	roots.push(root);
	await writeFile(join(root, 'probe.js'), "export const Probe = { render: () => 'first' };\n");
	await writeFile(
		join(root, 'specimen.config.json'),
		JSON.stringify({ specimens: ids.map(specimen), ...extra })
	);
	return root;
}

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/**
 * Wait for what an edit causes, however slow the runner: the server watches the project before it
 * resolves, so the event comes; only the test's own timeout ends the wait, and nothing is asserted
 * on a wait that gave up.
 */
async function until(condition: () => boolean): Promise<void> {
	while (!condition()) await pause(25);
}

/**
 * Wait until the server has sent nothing for 300 ms, then forget what it sent. On macOS, FSEvents can
 * report the fixture writes made just before the server started after its watcher is up, and Vite
 * reloads the page for each one. Those echoes are not part of the edit a test counts reloads for.
 * This drops the echoes that arrive before a 300 ms gap, not every echo there could be.
 */
async function settle(sent: unknown[]): Promise<void> {
	for (let seen = -1; seen !== sent.length; ) {
		seen = sent.length;
		await pause(300);
	}
	sent.length = 0;
}

async function serve(options: Parameters<typeof serveSpecimens>[0]): Promise<SpecimenServer> {
	const server = await serveSpecimens(options);
	servers.push(server);
	return server;
}

const fsUrl = (file: string) => `/@fs/${file.split(sep).join('/').replace(/^\//, '')}`;

async function text(url: string): Promise<string> {
	const response = await fetch(url);
	expect(response.status, url).toBe(200);
	return response.text();
}

/** Read `url` until it holds `expected`: the watcher reports an edit a moment after it is written. */
async function eventually(url: string, expected: string): Promise<string> {
	for (;;) {
		const body = await text(url);
		if (body.includes(expected)) return body;
		await pause(25);
	}
}

// A loaded runner can take seconds to report a file event; the waits above end with the test.
describe('serveSpecimens', { timeout: 60_000 }, () => {
	it('serves the index and preview pages on 127.0.0.1 by default', async () => {
		const server = await serve({ root: await project() });
		expect(server.host).toBe('127.0.0.1');
		expect(server.port).toBeGreaterThan(0);
		expect(server.url).toBe(`http://127.0.0.1:${server.port}`);
		for (const page of ['/', '/specimen.html']) {
			expect(await text(`${server.url}${page}`)).toContain('/__specimen_entry__.js');
		}
		expect(await text(`${server.url}/__specimen_catalog__.js`)).toContain('"probe"');
	});

	it('rebuilds a changed source module for its next request', async () => {
		const root = await project();
		const server = await serve({ root });
		const module = `${server.url}${fsUrl(join(root, 'probe.js'))}`;
		expect(await text(module)).toContain("'first'");
		await writeFile(join(root, 'probe.js'), "export const Probe = { render: () => 'second' };\n");
		expect(await eventually(module, "'second'")).toContain("'second'");
	});

	it('reloads an open page once for one save of a module it loaded', async () => {
		const root = await project();
		const server = await startBenchServer(await loadConfig({ root }), {
			reload: { load: () => loadConfig({ root }) },
		});
		try {
			const sent: unknown[] = [];
			const send = server.server.ws.send.bind(server.server.ws);
			server.server.ws.send = ((payload: unknown, ...rest: unknown[]) => {
				sent.push(payload);
				return (send as (...args: unknown[]) => void)(payload, ...rest);
			}) as typeof server.server.ws.send;
			const module = `${server.url}${fsUrl(join(root, 'probe.js'))}`;
			expect(await text(module)).toContain("'first'");
			await settle(sent);
			// One atomic save: a truncate and a write more than 50 ms apart is two saves to chokidar.
			const next = `${root}.probe.js`;
			await writeFile(next, "export const Probe = { render: () => 'second' };\n");
			await rename(next, join(root, 'probe.js'));
			expect(await eventually(module, "'second'")).toContain("'second'");
			const reloads = () =>
				sent.filter((payload) => (payload as { type?: string }).type === 'full-reload').length;
			await until(() => reloads() > 0);
			// Long enough for a second, forwarded copy of the event to arrive if there were one.
			await pause(500);
			expect(reloads()).toBe(1);
		} finally {
			await server.close();
		}
	});

	it('reloads an open page once when a module it loaded is deleted', async () => {
		const root = await project();
		await writeFile(join(root, 'other.js'), "export const other = 'other';\n");
		const server = await startBenchServer(await loadConfig({ root }), {
			reload: { load: () => loadConfig({ root }) },
		});
		try {
			const sent: unknown[] = [];
			const send = server.server.ws.send.bind(server.server.ws);
			server.server.ws.send = ((payload: unknown, ...rest: unknown[]) => {
				sent.push(payload);
				return (send as (...args: unknown[]) => void)(payload, ...rest);
			}) as typeof server.server.ws.send;
			expect(await text(`${server.url}${fsUrl(join(root, 'other.js'))}`)).toContain("'other'");
			await settle(sent);
			await rm(join(root, 'other.js'));
			const reloads = () =>
				sent.filter((payload) => (payload as { type?: string }).type === 'full-reload').length;
			await until(() => reloads() > 0);
			// Long enough for a second, forwarded copy of the deletion to arrive if there were one.
			await pause(500);
			expect(reloads()).toBe(1);
		} finally {
			await server.close();
		}
	});

	it('serves a changed configuration’s catalog, and keeps the last one when a reload fails', async () => {
		const root = await project();
		const errors: Error[] = [];
		const server = await serve({ root, onReloadError: (error) => errors.push(error) });
		const catalog = `${server.url}/__specimen_catalog__.js`;
		expect(await text(catalog)).not.toContain('"added"');
		await writeFile(
			join(root, 'specimen.config.json'),
			JSON.stringify({ specimens: [specimen('probe'), specimen('added')] })
		);
		expect(await eventually(catalog, '"added"')).toContain('"added"');

		// Chokidar drops a second change to one file within 50 ms of the first it reported.
		await pause(100);
		await writeFile(join(root, 'specimen.config.json'), '{ not json');
		await until(() => errors.length > 0);
		expect(errors[0]).toBeInstanceOf(SyntaxError);
		expect(await text(catalog)).toContain('"added"');
	});

	it('fails on a port in use with PORT_IN_USE instead of moving to another', async () => {
		const blocker = createServer();
		await new Promise<void>((done) => blocker.listen(0, '127.0.0.1', done));
		try {
			const address = blocker.address();
			if (!address || typeof address === 'string') throw new Error('No port');
			await expect(serve({ root: await project(), port: address.port })).rejects.toMatchObject({
				code: 'PORT_IN_USE',
				message: `Port ${address.port} is already in use`,
				suggestion: expect.stringContaining('another port'),
			});
		} finally {
			await new Promise((done) => blocker.close(done));
		}
	});

	it('never serves secrets, the repository or the private capture store', async () => {
		const root = await project();
		await mkdir(join(root, '.git'));
		await mkdir(join(root, '.specimen'));
		await writeFile(join(root, '.env'), 'SECRET=hunter2\n');
		await writeFile(join(root, '.env.local'), 'SECRET=hunter2\n');
		await writeFile(join(root, '.npmrc'), '//registry/:_authToken=hunter2\n');
		await writeFile(join(root, 'server.key'), 'hunter2\n');
		await writeFile(join(root, '.git/config'), '[remote] url = https://user:hunter2@x\n');
		await writeFile(join(root, '.specimen/private.json'), '"hunter2"\n');
		await writeFile(join(root, 'plain.txt'), 'plain\n');
		const server = await serve({ root });
		// A harmless file loads raw, so each refusal below is the deny list's, not a miss: on
		// Windows too, with the project on another drive than the working directory (#4159).
		expect(await text(`${server.url}${fsUrl(join(root, 'plain.txt'))}`)).toBe('plain\n');
		for (const file of ['.env', '.env.local', '.npmrc', 'server.key', '.git/config']) {
			for (const query of ['', '?raw']) {
				const response = await fetch(`${server.url}${fsUrl(join(root, file))}${query}`);
				expect(await response.text()).not.toContain('hunter2');
				expect(response.status, `${file}${query}`).not.toBe(200);
			}
		}
		const store = await fetch(`${server.url}${fsUrl(join(root, '.specimen/private.json'))}`);
		expect(await store.text()).not.toContain('hunter2');
		// The project's own sources still load.
		expect(await text(`${server.url}${fsUrl(join(root, 'probe.js'))}`)).toContain("'first'");
	});

	it('serves configured static directories as the static build copies them', async () => {
		const root = await project(['probe'], {
			staticDirs: [{ from: './public', to: '/assets' }, './site'],
		});
		await mkdir(join(root, 'public'));
		await mkdir(join(root, 'site'));
		await writeFile(join(root, 'public/logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
		await writeFile(join(root, 'site/index.html'), 'shadow');
		await writeFile(join(root, 'site/robots.txt'), 'robots');
		const server = await serve({ root });
		const logo = await fetch(`${server.url}/assets/logo.svg`);
		expect(logo.status).toBe(200);
		expect(logo.headers.get('content-type')).toBe('image/svg+xml');
		expect(await logo.text()).toContain('<svg');
		expect(await text(`${server.url}/robots.txt`)).toBe('robots');
		// A directory mounted at the root never shadows the bench's own pages.
		expect(await text(`${server.url}/index.html`)).toContain('/__specimen_entry__.js');
	});

	it('never serves secrets through a static directory either', async () => {
		const root = await project(['probe'], { staticDirs: ['.', { from: './public', to: '/p' }] });
		await mkdir(join(root, '.git'));
		await mkdir(join(root, '.specimen'));
		await mkdir(join(root, 'public'));
		await writeFile(join(root, '.env'), 'SECRET=hunter2\n');
		await writeFile(join(root, 'public/.env.production'), 'SECRET=hunter2\n');
		await writeFile(join(root, 'public/tls.pem'), 'hunter2\n');
		await writeFile(join(root, '.npmrc'), '_authToken=hunter2\n');
		await writeFile(join(root, '.git/config'), 'hunter2\n');
		await writeFile(join(root, '.specimen/private.json'), '"hunter2"\n');
		await writeFile(join(root, 'public/ok.txt'), 'fine');
		const server = await serve({ root });
		for (const path of [
			'/.env',
			'/.npmrc',
			'/.git/config',
			'/.specimen/private.json',
			'/public/.env.production',
			'/p/.env.production',
			'/p/tls.pem',
		]) {
			const response = await fetch(`${server.url}${path}`);
			expect(await response.text(), path).not.toContain('hunter2');
		}
		expect(await text(`${server.url}/p/ok.txt`)).toBe('fine');
	});

	it('refuses a static secret whatever its case, and a Windows alias of one', async () => {
		const root = await project(['probe'], { staticDirs: [{ from: './public', to: '/p' }] });
		await mkdir(join(root, 'public'));
		await writeFile(join(root, 'public/x.PEM'), 'hunter2\n');
		await writeFile(join(root, 'public/.ENV'), 'hunter2\n');
		await writeFile(join(root, 'public/ok~1.txt'), 'hunter2\n');
		await writeFile(join(root, 'public/ok.txt:stream'), 'hunter2\n');
		const server = await serve({ root });
		for (const path of ['/p/x.PEM', '/p/.ENV', '/p/ok~1.txt', '/p/ok.txt:stream']) {
			const response = await fetch(`${server.url}${path}`);
			expect(await response.text(), path).not.toContain('hunter2');
		}
	});

	it('serves a static name with a tilde that is not a short name', async () => {
		const root = await project(['probe'], { staticDirs: [{ from: './public', to: '/p' }] });
		await mkdir(join(root, 'public'));
		await writeFile(join(root, 'public/icon~2x.png'), 'retina');
		const server = await serve({ root });
		const response = await fetch(`${server.url}/p/icon~2x.png`);
		expect(response.headers.get('content-type')).toBe('image/png');
		expect(await response.text()).toBe('retina');
	});

	it('refuses a static symlink whose target is a secret', async () => {
		const root = await project(['probe'], { staticDirs: [{ from: './public', to: '/p' }] });
		await mkdir(join(root, 'public'));
		await writeFile(join(root, 'public/.env'), 'hunter2\n');
		await symlink(join(root, 'public/.env'), join(root, 'public/logo.txt'));
		const server = await serve({ root });
		expect(await (await fetch(`${server.url}/p/logo.txt`)).text()).not.toContain('hunter2');
	});

	it('loads a reloading catalog only once the reload finishes', async () => {
		const root = await project();
		let release!: () => void;
		const gate = new Promise<void>((done) => {
			release = done;
		});
		let loads = 0;
		const server = await startBenchServer(await loadConfig({ root }), {
			reload: {
				load: async () => {
					loads++;
					await gate;
					return loadConfig({ root });
				},
			},
		});
		try {
			await writeFile(
				join(root, 'specimen.config.json'),
				JSON.stringify({ specimens: [specimen('probe'), specimen('added')] })
			);
			await until(() => loads > 0);
			expect(loads).toBe(1);
			let settled = false;
			const pending = text(`${server.url}/__specimen_catalog__.js`).then((body) => {
				settled = true;
				return body;
			});
			await pause(200);
			expect(settled).toBe(false);
			release();
			expect(await pending).toContain('"added"');
		} finally {
			release();
			await server.close();
		}
	});

	it('reloads when a file is added, and keeps reloading after a handler throws', async () => {
		const root = await project();
		let failures = 0;
		const server = await serve({
			root,
			onReloadError: () => {
				failures++;
				throw new Error('a careless handler');
			},
		});
		const catalog = `${server.url}/__specimen_catalog__.js`;
		// The configuration names a module that does not exist yet: the reload fails.
		await writeFile(
			join(root, 'specimen.config.json'),
			JSON.stringify({
				specimens: [specimen('probe'), { ...specimen('later'), module: './later.js' }],
			})
		);
		await until(() => failures > 0);
		expect(failures).toBeGreaterThan(0);
		expect(await text(catalog)).not.toContain('"later"');
		// Adding the module reloads, though the configuration did not change again.
		await writeFile(join(root, 'later.js'), "export const Probe = { render: () => 'later' };\n");
		expect(await eventually(catalog, '"later"')).toContain('"later"');
	});

	it('reloads when a story file that indexed to no stories changes', async () => {
		const root = await project();
		// What discovery reports for a story file saved with an error: read, but no entries.
		await writeFile(join(root, 'broken.stories.js'), 'export default {');
		const loaded = await loadConfig({ root });
		const config = {
			...loaded,
			stories: {
				discovery: {
					entries: [],
					projectTags: [],
					projectAnnotations: [],
					errors: [],
					warnings: [],
					files: ['broken.stories.js'],
				},
			},
		};
		let loads = 0;
		const server = await startBenchServer(config, {
			reload: {
				load: async () => {
					loads++;
					return config;
				},
			},
		});
		try {
			await writeFile(join(root, 'broken.stories.js'), 'export default {};');
			// One save can report more than one change; any reload proves the file is watched.
			await until(() => loads > 0);
			expect(loads).toBeGreaterThan(0);
		} finally {
			await server.close();
		}
	});

	it('refuses an empty host, which would bind every interface', async () => {
		for (const host of ['', '  ']) {
			await expect(serve({ root: '/nonexistent', host })).rejects.toMatchObject({
				code: 'VALIDATION_ERROR',
				suggestion: expect.stringContaining('127.0.0.1'),
			});
		}
	});

	it('refuses a port outside 0 to 65535 before loading anything', async () => {
		for (const port of [-1, 65_536, 1.5]) {
			await expect(serve({ root: '/nonexistent', port })).rejects.toMatchObject({
				code: 'VALIDATION_ERROR',
				suggestion: expect.stringContaining('0 (the default)'),
			});
		}
	});
});

function pathLikeString(target: fs.PathLike): string {
	return typeof target === 'string'
		? target
		: Buffer.isBuffer(target)
			? target.toString('utf8')
			: fileURLToPath(target);
}

function samePath(left: string, right: string): boolean {
	const a = resolve(left);
	const b = resolve(right);
	return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function matchBenchOptimizerRename(
	oldPath: fs.PathLike,
	newPath: fs.PathLike
): { benchRoot: string; from: string; to: string } | undefined {
	const from = resolve(pathLikeString(oldPath));
	const to = resolve(pathLikeString(newPath));
	const fromDir = dirname(from);
	const toDir = dirname(to);
	if (!samePath(fromDir, toDir) || basename(fromDir) !== '.vite') return undefined;
	if (!basename(from).startsWith('deps_temp_') || basename(to) !== 'deps') return undefined;
	const benchRoot = dirname(fromDir);
	if (!basename(benchRoot).startsWith('afd-specimen-')) return undefined;
	return { benchRoot, from, to };
}

async function drainThreadpool(probePath: string, rounds = 16): Promise<void> {
	for (let round = 0; round < rounds; round++) {
		await Promise.all([
			fsp.stat(probePath),
			fsp.stat(probePath),
			fsp.stat(probePath),
			fsp.stat(probePath),
		]);
	}
}

describe('bench cache close lifecycle (#5469)', { timeout: 60_000 }, () => {
	it.each(['non-throwing', 'throwing'] as const)(
		'waits for a pending optimizer rename during public close with a %s reload error handler',
		async (handlerKind) => {
			const origRename = fs.rename;
			const origRenameSync = fs.renameSync;
			const origWriteFileSync = fs.writeFileSync;
			const origFspRm = fsp.rm;
			const origNetClose = NetServer.prototype.close;

			const root = await realpath(await mkdtemp(join(tmpdir(), 'specimen-serve-close-race-')));
			let benchRoot: string | undefined;
			const events: string[] = [];
			const renameStarted = Promise.withResolvers<{
				benchRoot: string;
				from: string;
				to: string;
			}>();
			const releaseRename = Promise.withResolvers<void>();
			const renameFinished = Promise.withResolvers<NodeJS.ErrnoException | null>();
			const httpClosed = Promise.withResolvers<void>();
			let intercepted = false;
			let serverPort: number | undefined;
			let server: SpecimenServer | undefined;
			let closing: Promise<void> | undefined;

			// Intercept the real Vite optimizer commit rename (`<bench>/.vite/deps_temp_* -> deps`)
			// and hold it behind an explicit barrier. On POSIX where Vite calls `renameSync`, route
			// that exact rename through `fs.rename` so both platforms exercise the pending async
			// rename path seen in the Windows trace.
			const barrierRename = ((
				oldPath: fs.PathLike,
				newPath: fs.PathLike,
				callback: fs.NoParamCallback
			) => {
				const matched = !intercepted ? matchBenchOptimizerRename(oldPath, newPath) : undefined;
				if (!matched) return origRename.call(fs, oldPath, newPath, callback);
				intercepted = true;
				benchRoot = matched.benchRoot;
				events.push('rename-start');
				renameStarted.resolve(matched);
				void releaseRename.promise.then(() => {
					origRename.call(fs, oldPath, newPath, (err) => {
						events.push('rename-end');
						renameFinished.resolve(err);
						callback(err);
					});
				});
			}) as typeof fs.rename;

			const barrierRenameSync = ((oldPath: fs.PathLike, newPath: fs.PathLike) => {
				const matched = !intercepted ? matchBenchOptimizerRename(oldPath, newPath) : undefined;
				if (!matched) return origRenameSync.call(fs, oldPath, newPath);
				fs.rename(oldPath, newPath, () => undefined);
			}) as typeof fs.renameSync;

			const observeRm = ((target: fs.PathLike, options?: fs.RmOptions) => {
				if (benchRoot && samePath(pathLikeString(target), benchRoot)) {
					events.push('bench-remove-start');
				}
				return origFspRm.call(fsp, target, options);
			}) as typeof fsp.rm;

			const observeNetClose = function (this: NetServer, callback?: (err?: Error) => void) {
				const address = this.address();
				const isBenchHttp =
					serverPort !== undefined &&
					address !== null &&
					typeof address !== 'string' &&
					address.port === serverPort;
				if (!isBenchHttp) return origNetClose.call(this, callback);
				return origNetClose.call(this, (err?: Error) => {
					httpClosed.resolve();
					callback?.(err);
				});
			} as typeof NetServer.prototype.close;

			fs.rename = barrierRename;
			fs.renameSync = barrierRenameSync;
			fsp.rm = observeRm;
			NetServer.prototype.close = observeNetClose;

			const cleanup = async () => {
				releaseRename.resolve();
				if (closing) await closing.catch(() => undefined);
				if (server) await server.close().catch(() => undefined);
				if (fs.rename === barrierRename) fs.rename = origRename;
				if (fs.renameSync === barrierRenameSync) fs.renameSync = origRenameSync;
				if (fsp.rm === observeRm) fsp.rm = origFspRm;
				if (NetServer.prototype.close === observeNetClose) NetServer.prototype.close = origNetClose;
				if (benchRoot)
					await origFspRm.call(fsp, benchRoot, { recursive: true, force: true, maxRetries: 10 });
				await origFspRm.call(fsp, root, { recursive: true, force: true, maxRetries: 10 });
			};
			onTestFinished(cleanup);

			try {
				await writeFile(
					join(root, 'probe.js'),
					"export const Probe = { render: () => 'first' };\n"
				);
				await writeFile(
					join(root, 'specimen.config.json'),
					JSON.stringify({ specimens: [specimen('probe')] })
				);

				let failures = 0;
				server = await serveSpecimens({
					root,
					onReloadError: () => {
						failures++;
						if (handlerKind === 'throwing') throw new Error('a careless handler');
					},
				});
				serverPort = server.port;

				const catalog = `${server.url}/__specimen_catalog__.js`;
				expect(await text(catalog)).toContain('"probe"');

				// Exercise the reload failure and recovery path for both handler variants.
				await writeFile(
					join(root, 'specimen.config.json'),
					JSON.stringify({
						specimens: [specimen('probe'), { ...specimen('later'), module: './later.js' }],
					})
				);
				await until(() => failures > 0);
				expect(failures).toBeGreaterThan(0);
				expect(await text(catalog)).not.toContain('"later"');

				await writeFile(
					join(root, 'later.js'),
					"export const Probe = { render: () => 'later' };\n"
				);
				expect(await eventually(catalog, '"later"')).toContain('"later"');

				const pending = await renameStarted.promise;
				let closeSettled = false;
				events.push('close-start');
				closing = server.close().then(() => {
					closeSettled = true;
					events.push('close-end');
				});
				server = undefined;

				await httpClosed.promise;
				await drainThreadpool(root);

				// Positive ordering: while the optimizer rename is pending, public close must stay
				// pending and must not remove the bench root or the temp cache directory.
				expect(closeSettled).toBe(false);
				expect(existsSync(pending.benchRoot)).toBe(true);
				expect(existsSync(pending.from)).toBe(true);
				expect(events).toEqual(['rename-start', 'close-start']);

				releaseRename.resolve();
				const renameError = await renameFinished.promise;
				await closing;
				closing = undefined;

				expect(renameError).toBeNull();
				expect(events).toEqual([
					'rename-start',
					'close-start',
					'rename-end',
					'bench-remove-start',
					'close-end',
				]);
				expect(existsSync(pending.benchRoot)).toBe(false);
				// No leaked fs hooks after close restores prior bindings.
				expect(fs.rename).toBe(barrierRename);
				expect(fs.writeFileSync).toBe(origWriteFileSync);
				expect(fsp.rm).toBe(observeRm);
			} finally {
				await cleanup();
			}
		}
	);

	it('waits across an optimizer commit retry gap and unawaited temp cleanup without recreating cache', async () => {
		const origRename = fs.rename;
		const origWriteFileSync = fs.writeFileSync;
		const origFspRm = fsp.rm;

		const root = await realpath(await mkdtemp(join(tmpdir(), 'specimen-serve-commit-gap-')));
		let benchRoot: string | undefined;
		let bench: Awaited<ReturnType<typeof startBenchServer>> | undefined;
		let closing: Promise<void> | undefined;
		const events: string[] = [];
		const viteClosed = Promise.withResolvers<void>();
		const tempRmStarted = Promise.withResolvers<void>();
		const releaseTempRm = Promise.withResolvers<void>();
		const lateRenameStarted = Promise.withResolvers<void>();
		const releaseLateRename = Promise.withResolvers<void>();
		let tempCleanupTarget: string | undefined;
		let injectedLateRename = false;

		const observeRm = ((target: fs.PathLike, options?: fs.RmOptions) => {
			const targetPath = pathLikeString(target);
			if (tempCleanupTarget && samePath(targetPath, tempCleanupTarget)) {
				events.push('temp-rm-start');
				tempRmStarted.resolve();
				return releaseTempRm.promise.then(() =>
					origFspRm.call(fsp, target, options).finally(() => {
						events.push('temp-rm-end');
					})
				);
			}
			if (benchRoot && samePath(targetPath, benchRoot)) {
				events.push('bench-remove-start');
				if (!injectedLateRename) {
					injectedLateRename = true;
					// Simulate a late cache rename beginning while the first removal is in flight.
					const lateFrom = join(benchRoot, '.vite', 'deps_temp_late');
					const lateTo = join(benchRoot, '.vite', 'deps');
					return origFspRm.call(fsp, target, options).then(async () => {
						await mkdir(lateFrom, { recursive: true });
						await writeFile(join(lateFrom, 'package.json'), '{"type":"module"}\n');
						fs.rename(lateFrom, lateTo, () => undefined);
					});
				}
			}
			return origFspRm.call(fsp, target, options);
		}) as typeof fsp.rm;

		const observeLateRename = ((
			oldPath: fs.PathLike,
			newPath: fs.PathLike,
			callback: fs.NoParamCallback
		) => {
			if (
				benchRoot &&
				samePath(pathLikeString(oldPath), join(benchRoot, '.vite', 'deps_temp_late'))
			) {
				events.push('late-rename-start');
				lateRenameStarted.resolve();
				void releaseLateRename.promise.then(() => {
					origRename.call(fs, oldPath, newPath, (err) => {
						events.push('late-rename-end');
						callback(err);
					});
				});
				return;
			}
			return origRename.call(fs, oldPath, newPath, callback);
		}) as typeof fs.rename;

		fsp.rm = observeRm;
		fs.rename = observeLateRename;

		const cleanup = async () => {
			releaseTempRm.resolve();
			releaseLateRename.resolve();
			if (closing) await closing.catch(() => undefined);
			if (bench) await bench.close().catch(() => undefined);
			if (fs.rename === observeLateRename) fs.rename = origRename;
			if (fsp.rm === observeRm) fsp.rm = origFspRm;
			if (benchRoot)
				await origFspRm.call(fsp, benchRoot, { recursive: true, force: true, maxRetries: 10 });
			await origFspRm.call(fsp, root, { recursive: true, force: true, maxRetries: 10 });
		};
		onTestFinished(cleanup);

		try {
			await writeFile(join(root, 'probe.js'), "export const Probe = { render: () => 'first' };\n");
			await writeFile(
				join(root, 'specimen.config.json'),
				JSON.stringify({ specimens: [specimen('probe')] })
			);

			bench = await startBenchServer(await loadConfig({ root }));
			benchRoot = bench.server.config.root;
			const optimizer = bench.server.environments.client.depsOptimizer;
			expect(optimizer).toBeDefined();
			if (!optimizer) throw new Error('Expected client depsOptimizer');

			const origViteClose = bench.server.close.bind(bench.server);
			bench.server.close = async () => {
				await origViteClose();
				events.push('vite-closed');
				viteClosed.resolve();
			};

			// Begin an optimizer commit span (`_metadata.json` written, no active fs.rename, matching
			// Vite's Windows safeRename EACCES/EPERM backoff gap) and an unawaited temp dir cleanup.
			const gapDir = join(benchRoot, '.vite', 'deps_temp_gap');
			tempCleanupTarget = join(benchRoot, '.vite', 'deps_temp_old');
			await mkdir(gapDir, { recursive: true });
			await mkdir(tempCleanupTarget, { recursive: true });
			fs.writeFileSync(join(gapDir, '_metadata.json'), '{}');
			const unawaitedCleanup = fsp.rm(tempCleanupTarget, { recursive: true, force: true });
			await tempRmStarted.promise;

			let closeSettled = false;
			events.push('close-start');
			closing = bench.close().then(() => {
				closeSettled = true;
				events.push('close-end');
			});
			bench = undefined;

			await viteClosed.promise;
			await drainThreadpool(root);

			// Still waiting for both the commit span and the unawaited temp cleanup.
			expect(closeSettled).toBe(false);
			expect(existsSync(benchRoot)).toBe(true);
			expect(events).toEqual(['temp-rm-start', 'close-start', 'vite-closed']);

			// Finish the commit span first; close must still wait for the unawaited temp cleanup.
			events.push('commit-end');
			optimizer.metadata = { ...optimizer.metadata };
			await drainThreadpool(root);
			expect(closeSettled).toBe(false);
			expect(existsSync(benchRoot)).toBe(true);

			// Now finish temp cleanup; first removal triggers a late rename that must also finish
			// and be removed again so no late cache recreation survives.
			releaseTempRm.resolve();
			await unawaitedCleanup;
			await lateRenameStarted.promise;
			expect(closeSettled).toBe(false);

			releaseLateRename.resolve();
			await closing;
			closing = undefined;

			expect(existsSync(benchRoot)).toBe(false);
			expect(events).toEqual([
				'temp-rm-start',
				'close-start',
				'vite-closed',
				'commit-end',
				'temp-rm-end',
				'bench-remove-start',
				'late-rename-start',
				'late-rename-end',
				'bench-remove-start',
				'close-end',
			]);
			expect(fs.rename).toBe(observeLateRename);
			expect(fs.writeFileSync).toBe(origWriteFileSync);
			expect(fsp.rm).toBe(observeRm);
		} finally {
			await cleanup();
		}
	});

	it('keeps cache tracking active across concurrent bench roots until the last tracker disposes', async () => {
		const origRename = fs.rename;
		const origWriteFileSync = fs.writeFileSync;
		const origFspRm = fsp.rm;

		const rootA = await realpath(await mkdtemp(join(tmpdir(), 'specimen-concurrent-a-')));
		const rootB = await realpath(await mkdtemp(join(tmpdir(), 'specimen-concurrent-b-')));
		const tempB = join(rootB, '.vite', 'deps_temp_b');
		const depsB = join(rootB, '.vite', 'deps');
		const renameStarted = Promise.withResolvers<void>();
		const releaseRename = Promise.withResolvers<void>();
		const renameFinished = Promise.withResolvers<NodeJS.ErrnoException | null>();
		const events: string[] = [];

		const barrierRename = ((
			oldPath: fs.PathLike,
			newPath: fs.PathLike,
			callback: fs.NoParamCallback
		) => {
			if (!samePath(pathLikeString(oldPath), tempB)) {
				return origRename.call(fs, oldPath, newPath, callback);
			}
			events.push('rename-b-start');
			renameStarted.resolve();
			void releaseRename.promise.then(() => {
				origRename.call(fs, oldPath, newPath, (err) => {
					events.push('rename-b-end');
					renameFinished.resolve(err);
					callback(err);
				});
			});
		}) as typeof fs.rename;

		fs.rename = barrierRename;

		let writesA: ReturnType<typeof optimizerWrites> | undefined;
		let writesB: ReturnType<typeof optimizerWrites> | undefined;
		let disposingB: Promise<void> | undefined;

		const cleanup = async () => {
			releaseRename.resolve();
			if (disposingB) await disposingB.catch(() => undefined);
			if (writesA) await writesA.dispose().catch(() => undefined);
			if (writesB) await writesB.dispose().catch(() => undefined);
			if (fs.rename === barrierRename) fs.rename = origRename;
			await origFspRm.call(fsp, rootA, { recursive: true, force: true, maxRetries: 10 });
			await origFspRm.call(fsp, rootB, { recursive: true, force: true, maxRetries: 10 });
		};
		onTestFinished(cleanup);

		try {
			await mkdir(tempB, { recursive: true });
			await writeFile(join(tempB, 'package.json'), '{"type":"module"}\n');

			writesA = optimizerWrites(rootA);
			writesB = optimizerWrites(rootB);

			// Hooks must stay installed after the first tracker disposes while the second is active.
			await writesA.dispose();
			writesA = undefined;
			expect(existsSync(rootA)).toBe(false);
			expect(fs.rename).not.toBe(barrierRename);
			expect(fs.writeFileSync).not.toBe(origWriteFileSync);
			expect(fsp.rm).not.toBe(origFspRm);

			fs.rename(tempB, depsB, () => undefined);
			await renameStarted.promise;

			let disposedB = false;
			events.push('dispose-b-start');
			disposingB = writesB.dispose().then(() => {
				disposedB = true;
				events.push('dispose-b-end');
			});
			writesB = undefined;

			await drainThreadpool(rootB);
			expect(disposedB).toBe(false);
			expect(existsSync(rootB)).toBe(true);
			expect(existsSync(tempB)).toBe(true);

			releaseRename.resolve();
			expect(await renameFinished.promise).toBeNull();
			await disposingB;
			disposingB = undefined;

			expect(existsSync(rootB)).toBe(false);
			expect(events).toEqual([
				'rename-b-start',
				'dispose-b-start',
				'rename-b-end',
				'dispose-b-end',
			]);
			// All three process-wide hooks restore once the last tracker disposes.
			expect(fs.rename).toBe(barrierRename);
			expect(fs.writeFileSync).toBe(origWriteFileSync);
			expect(fsp.rm).toBe(origFspRm);
		} finally {
			await cleanup();
		}
	});

	it.each([
		{ mode: 'standalone', code: 'EACCES' },
		{ mode: 'with nested cache cleanup', code: 'EACCES' },
		{ mode: 'with nested cache cleanup', code: 'ENOTEMPTY' },
	] as const)(
		'propagates a genuine bench removal error ($code, $mode) from public close without retrying or leaking hooks',
		async ({ mode, code }) => {
			const origRename = fs.rename;
			const origWriteFileSync = fs.writeFileSync;
			const origFspRm = fsp.rm;

			const root = await realpath(await mkdtemp(join(tmpdir(), 'specimen-serve-real-error-')));
			let benchRoot: string | undefined;
			let server: SpecimenServer | undefined;
			let benchRmCalls = 0;
			const commitObserved = Promise.withResolvers<string>();

			// Capture benchRoot from Vite's initial optimizer `_metadata.json` write, then inject a
			// genuine non-optimizer filesystem error on the first removal of benchRoot. Subsequent
			// calls delegate normally so a spurious retry would silently hide the error.
			const observeWriteFileSync = ((
				file: fs.PathOrFileDescriptor,
				data: string | NodeJS.ArrayBufferView,
				options?: fs.WriteFileOptions
			) => {
				const result = origWriteFileSync.call(fs, file, data, options);
				if (typeof file === 'string' && basename(resolve(file)) === '_metadata.json') {
					const resolvedFile = resolve(file);
					const viteDir = dirname(dirname(resolvedFile));
					const candidate = dirname(viteDir);
					if (basename(viteDir) === '.vite' && basename(candidate).startsWith('afd-specimen-')) {
						benchRoot = candidate;
						commitObserved.resolve(candidate);
					}
				}
				return result;
			}) as typeof fs.writeFileSync;

			const failingRm = (async (target: fs.PathLike, options?: fs.RmOptions) => {
				if (benchRoot && samePath(pathLikeString(target), benchRoot)) {
					benchRmCalls++;
					if (benchRmCalls === 1) {
						if (mode === 'with nested cache cleanup') {
							// Nested cleanup inside `.vite` runs through the installed tracker; it is not
							// a late writer and must not mask a genuine root removal error.
							await fsp.rm(join(benchRoot, '.vite', 'deps_temp_synthetic'), {
								recursive: true,
								force: true,
							});
						}
						throw Object.assign(new Error('bench removal denied'), {
							code,
						});
					}
				}
				return origFspRm.call(fsp, target, options);
			}) as typeof fsp.rm;

			fs.writeFileSync = observeWriteFileSync;
			fsp.rm = failingRm;

			const cleanup = async () => {
				if (server) await server.close().catch(() => undefined);
				if (fs.writeFileSync === observeWriteFileSync) fs.writeFileSync = origWriteFileSync;
				if (fsp.rm === failingRm) fsp.rm = origFspRm;
				if (benchRoot)
					await origFspRm.call(fsp, benchRoot, { recursive: true, force: true, maxRetries: 10 });
				await origFspRm.call(fsp, root, { recursive: true, force: true, maxRetries: 10 });
			};
			onTestFinished(cleanup);

			try {
				await writeFile(
					join(root, 'probe.js'),
					"export const Probe = { render: () => 'first' };\n"
				);
				await writeFile(
					join(root, 'specimen.config.json'),
					JSON.stringify({ specimens: [specimen('probe')] })
				);

				server = await serveSpecimens({ root });
				expect(await text(`${server.url}/__specimen_catalog__.js`)).toContain('"probe"');
				await commitObserved.promise;

				const closing = server.close();
				server = undefined;
				await expect(closing).rejects.toMatchObject({
					code,
					message: 'bench removal denied',
				});
				// Genuine errors propagate immediately without retrying or leaking fs hooks.
				expect(benchRmCalls).toBe(1);
				expect(fs.rename).toBe(origRename);
				expect(fs.writeFileSync).toBe(observeWriteFileSync);
				expect(fsp.rm).toBe(failingRm);
			} finally {
				await cleanup();
			}
		}
	);
});
