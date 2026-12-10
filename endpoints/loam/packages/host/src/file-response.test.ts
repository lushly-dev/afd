import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
	failReadPath: null as string | null,
	holdReadPath: null as string | null,
	onHoldReached: null as (() => void) | null,
	releaseHold: null as (() => void) | null,
	unclosedStreams: 0,
	unclosedHandles: 0,
}));

vi.mock('node:fs', async (importOriginal) => {
	const actual = await importOriginal<typeof import('node:fs')>();
	return {
		...actual,
		createReadStream: vi.fn((filePath: string, opts?: unknown) => {
			if (state.failReadPath && String(filePath) === state.failReadPath) {
				const fake = new EventEmitter() as unknown as ReturnType<typeof actual.createReadStream>;
				(
					fake as unknown as { destroyed: boolean; pipe: () => unknown; destroy: () => void }
				).destroyed = false;
				(fake as unknown as { pipe: () => unknown }).pipe = () => {
					queueMicrotask(() => {
						const err = new Error(`EACCES: ${filePath}`) as NodeJS.ErrnoException;
						err.code = 'EACCES';
						fake.emit('error', err);
					});
					return fake;
				};
				(fake as unknown as { destroy: () => void }).destroy = () => {
					(fake as unknown as { destroyed: boolean }).destroyed = true;
				};
				return fake;
			}
			const s = actual.createReadStream(filePath, opts as never);
			if (state.holdReadPath && String(filePath) === state.holdReadPath) {
				state.unclosedStreams += 1;
				s.once('close', () => {
					state.unclosedStreams -= 1;
				});
			}
			return s;
		}),
	};
});

vi.mock('node:fs/promises', async (importOriginal) => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...actual,
		stat: vi.fn(async (filePath: string, opts?: unknown) => {
			if (state.holdReadPath && String(filePath) === state.holdReadPath) {
				state.onHoldReached?.();
				await new Promise<void>((resolve) => {
					state.releaseHold = resolve;
				});
			}
			return actual.stat(filePath, opts as never);
		}),
		open: vi.fn(async (filePath: string, flags?: unknown, mode?: unknown) => {
			if (state.failReadPath && String(filePath) === state.failReadPath) {
				const err = new Error(
					`EACCES: permission denied, open '${filePath}'`
				) as NodeJS.ErrnoException;
				err.code = 'EACCES';
				throw err;
			}
			if (state.holdReadPath && String(filePath) === state.holdReadPath) {
				state.onHoldReached?.();
				await new Promise<void>((resolve) => {
					state.releaseHold = resolve;
				});
			}
			const handle = await actual.open(filePath, flags as never, mode as never);
			if (state.holdReadPath && String(filePath) === state.holdReadPath) {
				state.unclosedHandles += 1;
				const origClose = handle.close.bind(handle);
				handle.close = async () => {
					state.unclosedHandles -= 1;
					return origClose();
				};
			}
			return handle;
		}),
	};
});

import { createLoamHost } from './host.js';
import { boundAddresses } from './testing-only.js';

const SHELL_HOST = 'localhost:8443';
const SHELL_PAGE =
	"<!doctype html><html><head><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'\"></head><body><script type=\"module\" src=\"/assets/index.js\"></script></body></html>";

describe('static fileResponse error parity and disconnect cleanup', () => {
	const dirs: string[] = [];
	const hosts: Array<{ close(): Promise<void> }> = [];

	afterEach(async () => {
		state.failReadPath = null;
		state.holdReadPath = null;
		state.onHoldReached = null;
		state.releaseHold = null;
		state.unclosedStreams = 0;
		state.unclosedHandles = 0;
		for (const h of hosts.splice(0)) await h.close();
		for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
	});

	async function startHost() {
		const root = await mkdtemp(join(tmpdir(), 'loam-file-resp-'));
		dirs.push(root);
		const dist = join(root, 'dist');
		await mkdir(join(dist, 'assets'), { recursive: true });
		await writeFile(join(dist, 'index.html'), SHELL_PAGE);
		await writeFile(join(dist, 'assets', 'index.js'), 'console.log(1);\n');
		const deployment = join(root, 'deployment.toml');
		await writeFile(deployment, 'deployment_version = 4\n\n[host]\nkind = "hosted"\n\n[apps]\n');
		const data = join(root, 'data');
		const host = await createLoamHost({
			server: {
				server_version: 1,
				origin: `https://${SHELL_HOST}`,
				listen: '127.0.0.1:0',
				data,
			},
			deployment,
			dist,
		});
		hosts.push(host);
		await host.listen();
		return {
			port: boundAddresses(host).shell.port,
			assetFile: join(data, 'public', 'site', 'assets', 'index.js'),
		};
	}

	function send(port: number, method: 'GET' | 'HEAD', path: string): Promise<number> {
		return new Promise((resolve, reject) => {
			const req = httpRequest(
				{ host: '127.0.0.1', port, method, path, headers: { host: SHELL_HOST } },
				(res) => {
					res.resume();
					res.on('end', () => resolve(res.statusCode ?? 0));
				}
			);
			req.on('error', reject);
			req.end();
		});
	}

	it('returns 500 for both HEAD and GET when a static file cannot be opened', async () => {
		const { port, assetFile } = await startHost();
		state.failReadPath = assetFile;
		expect(await send(port, 'HEAD', '/assets/index.js')).toBe(500);
		expect(await send(port, 'GET', '/assets/index.js')).toBe(500);
	});
});
