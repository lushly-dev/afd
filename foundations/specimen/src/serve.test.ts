import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';
import { type SpecimenServer, serveSpecimens } from './serve.js';
import { startBenchServer } from './vite.js';

const roots: string[] = [];
const servers: SpecimenServer[] = [];

afterEach(async () => {
	for (const server of servers.splice(0)) await server.close();
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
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
