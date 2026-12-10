import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
	holdReadPath: null as string | null,
	onHoldReached: null as (() => void) | null,
	releaseHold: null as (() => void) | null,
	heldOnce: false,
	streamsCreated: 0,
	unclosedStreams: 0,
	unclosedHandles: 0,
}));

vi.mock('node:fs', async (importOriginal) => {
	const actual = await importOriginal<typeof import('node:fs')>();
	return {
		...actual,
		createReadStream: vi.fn((filePath: string, opts?: unknown) => {
			const s = actual.createReadStream(filePath, opts as never);
			if (state.holdReadPath && String(filePath) === state.holdReadPath) {
				state.streamsCreated += 1;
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
			if (state.holdReadPath && !state.heldOnce && String(filePath) === state.holdReadPath) {
				state.heldOnce = true;
				state.onHoldReached?.();
				await new Promise<void>((resolve) => {
					state.releaseHold = resolve;
				});
			}
			return actual.stat(filePath, opts as never);
		}),
		open: vi.fn(async (filePath: string, flags?: unknown, mode?: unknown) => {
			if (state.holdReadPath && !state.heldOnce && String(filePath) === state.holdReadPath) {
				state.heldOnce = true;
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
				const origStream = handle.createReadStream.bind(handle);
				handle.createReadStream = ((opts?: unknown) => {
					state.streamsCreated += 1;
					return origStream(opts as never);
				}) as typeof handle.createReadStream;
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

describe('static fileResponse client-disconnect cleanup', () => {
	const dirs: string[] = [];
	const hosts: Array<{ close(): Promise<void> }> = [];

	afterEach(async () => {
		state.holdReadPath = null;
		state.onHoldReached = null;
		state.releaseHold = null;
		state.heldOnce = false;
		state.streamsCreated = 0;
		state.unclosedStreams = 0;
		state.unclosedHandles = 0;
		for (const h of hosts.splice(0)) await h.close();
		for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
	});

	it('does not start a file stream or leak an open file descriptor when the client disconnects before streaming starts', async () => {
		const root = await mkdtemp(join(tmpdir(), 'loam-file-disc-'));
		dirs.push(root);
		const dist = join(root, 'dist');
		await mkdir(join(dist, 'assets'), { recursive: true });
		await writeFile(join(dist, 'index.html'), SHELL_PAGE);
		// Larger than highWaterMark (16 KiB) so piping to a destroyed response pauses with the FD open.
		await writeFile(join(dist, 'assets', 'index.js'), `// ${'x'.repeat(256 * 1024)}\n`);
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
		const port = boundAddresses(host).shell.port;
		state.holdReadPath = join(data, 'public', 'site', 'assets', 'index.js');

		const reached = new Promise<void>((resolve) => {
			state.onHoldReached = resolve;
		});
		const req = httpRequest({
			host: '127.0.0.1',
			port,
			method: 'GET',
			path: '/assets/index.js',
			headers: { host: SHELL_HOST },
		});
		req.on('error', () => {});
		req.end();
		await reached;
		req.destroy();
		await new Promise((r) => setTimeout(r, 80));
		state.releaseHold?.();
		await new Promise((r) => setTimeout(r, 80));
		expect(state.heldOnce).toBe(true);
		expect(state.streamsCreated).toBe(0);
		expect(state.unclosedStreams).toBe(0);
		expect(state.unclosedHandles).toBe(0);
	});
});
