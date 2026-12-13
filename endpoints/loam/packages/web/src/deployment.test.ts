import type { HandlerFrame } from '@lushly-dev/loam-kernel';
import { describe, expect, it, vi } from 'vitest';
import { loadedDeployment, readOrNotice } from './deployment.js';
import { webPorts } from './ports.js';

const page = {} as Document;
/** The deployment's root, from the entry's URL, which a deep link does not move (phase 2 specification, 6.2). */
const BASE = 'https://shell.example/loam/';
const noView = () => Promise.reject(new Error('No view chunk here'));
const noMount = () => Promise.reject(new Error('No mount chunk here'));
const EMPTY = {
	deployment_version: 2,
	generation: 'test',
	workspace: { id: 'personal', name: 'Personal' },
	sandbox_origin: null,
};

describe('readOrNotice', () => {
	it('gives the kernel a checked projection and its ports', async () => {
		const read = await readOrNotice(
			{
				...EMPTY,
				apps: [{ instance: 'hello', app: 'hello', package: 'apps/hello/' }],
			},
			page,
			BASE,
			noView,
			noMount
		);
		if ('refused' in read) throw new Error(read.refused);
		expect(read.deployment.apps[0]?.instance).toBe('hello');
		expect(read.ports.baseUrl).toBe(BASE);
	});

	it('refuses a projection holding a key that must never reach a page', async () => {
		const read = await readOrNotice(
			{
				...EMPTY,
				apps: [{ instance: 'x', app: 'x', package: 'apps/x/', url: 'http://secret' }],
			},
			page,
			BASE,
			noView,
			noMount
		);
		if (!('refused' in read)) throw new Error('expected a refusal');
		expect(read.refused).toContain('DEPLOYMENT_INVALID');
		expect(read.refused).not.toContain('http://secret');
	});

	it('refuses what did not parse', async () => {
		expect('refused' in (await readOrNotice(undefined, page, BASE, noView, noMount))).toBe(true);
		// Version 1 is not read: `dist` and its projection are written together.
		const v1 = { deployment_version: 1, sandbox_origin: null, apps: [] };
		expect('refused' in (await readOrNotice(v1, page, BASE, noView, noMount))).toBe(true);
	});

	it('clears loadedDeployment() when a subsequent readOrNotice call is refused', async () => {
		const ok = await readOrNotice(
			{
				...EMPTY,
				apps: [{ instance: 'hello', app: 'hello', package: 'apps/hello/' }],
			},
			page,
			BASE,
			noView,
			noMount
		);
		expect('refused' in ok).toBe(false);
		expect(loadedDeployment()?.deployment.apps[0]?.instance).toBe('hello');
		expect('refused' in (await readOrNotice(undefined, page, BASE, noView, noMount))).toBe(true);
		expect(loadedDeployment()).toBeUndefined();
	});
});

describe('webPorts', () => {
	it('opens a handler frame from the view chunk, on the sandbox origin, only when asked', async () => {
		const frame = {} as HandlerFrame;
		const openHandlerFrame = vi.fn(() => frame);
		const loadView = vi.fn(async () => ({ openHandlerFrame, openHandlerWorker: vi.fn() }));
		const ports = webPorts(page, BASE, 'https://sandbox.example', loadView, noMount);
		expect(loadView).not.toHaveBeenCalled();
		await expect(ports.openHandlerFrame('hello', '<p>')).resolves.toBe(frame);
		expect(openHandlerFrame).toHaveBeenCalledWith({
			document: page,
			sandboxOrigin: 'https://sandbox.example',
			title: 'hello handlers',
			html: '<p>',
		});
	});

	it("opens a worker app's handler worker from the view chunk, with the kernel's gate and log (phase 7, 3.4)", async () => {
		const frame = {} as HandlerFrame;
		const openHandlerWorker = vi.fn(async () => frame);
		const loadView = vi.fn(async () => ({ openHandlerFrame: vi.fn(), openHandlerWorker }));
		const ports = webPorts(page, BASE, 'https://sandbox.example', loadView, noMount);
		expect(loadView).not.toHaveBeenCalled();
		const admit = vi.fn(() => undefined);
		const onLog = vi.fn();
		await expect(
			ports.openHandlerWorker?.('groceries', 'self.x = 1;', { admit, onLog })
		).resolves.toBe(frame);
		expect(openHandlerWorker).toHaveBeenCalledWith({
			document: page,
			sandboxOrigin: 'https://sandbox.example',
			title: 'groceries handlers',
			code: 'self.x = 1;',
			admit,
			onLog,
		});
		await expect(
			webPorts(page, BASE, null, loadView, noMount).openHandlerWorker?.('x', '', {})
		).rejects.toThrow(/sandbox origin/);
	});

	it("forwards the kernel's frame gate to the view chunk (phase 4's section 11)", async () => {
		const frame = {} as HandlerFrame;
		const openHandlerFrame = vi.fn(() => frame);
		const ports = webPorts(
			page,
			BASE,
			'https://sandbox.example',
			async () => ({ openHandlerFrame, openHandlerWorker: vi.fn() }),
			noMount
		);
		const admit = vi.fn(() => undefined);
		await ports.openHandlerFrame('hello', '<p>', admit);
		expect(openHandlerFrame).toHaveBeenCalledWith(expect.objectContaining({ admit }));
	});

	it('loads the mount chunk only when asked, and rejects what cannot be served', async () => {
		const ports = webPorts(page, BASE, null, noView, noMount);
		await expect(ports.openHandlerFrame('x', '')).rejects.toThrow(/sandbox origin/);
		await expect(ports.mountTransport({} as never, '')).rejects.toThrow(/No mount chunk/);
		const fetched = globalThis.fetch;
		globalThis.fetch = (async () => new Response('', { status: 404 })) as typeof fetch;
		try {
			await expect(ports.fetchJson('https://shell.example/x.json')).rejects.toThrow(/404/);
			await expect(ports.fetchText('https://shell.example/x.html')).rejects.toThrow(/404/);
		} finally {
			globalThis.fetch = fetched;
		}
	});

	it('preserves raw UTF-8 BOM bytes in fetchBytes/bounded fetchText and enforces maxBytes (#1)', async () => {
		const ports = webPorts(page, BASE, null, noView, noMount);
		const payload = new TextEncoder().encode('{"ok":true}');
		const bomPayload = new Uint8Array(3 + payload.byteLength);
		bomPayload.set([0xef, 0xbb, 0xbf], 0);
		bomPayload.set(payload, 3);

		const released = vi.spyOn(ReadableStreamDefaultReader.prototype, 'releaseLock');
		const fetched = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith('bom.json')) return new Response(bomPayload);
			if (url.endsWith('huge.json')) return new Response(new Uint8Array(64));
			return new Response(new Uint8Array([0xff, 0xfe]));
		}) as typeof fetch;
		try {
			const raw = await ports.fetchBytes?.('https://shell.example/bom.json', { maxBytes: 1024 });
			expect(Array.from(raw?.subarray(0, 3) ?? [])).toEqual([0xef, 0xbb, 0xbf]);
			expect(raw?.byteLength).toBe(bomPayload.byteLength);

			const text = await ports.fetchText('https://shell.example/bom.json', { maxBytes: 1024 });
			expect(text.charCodeAt(0)).toBe(0xfeff);

			await expect(
				ports.fetchBytes?.('https://shell.example/huge.json', { maxBytes: 32 })
			).rejects.toThrow(/exceeds 32 bytes/);
			await expect(
				ports.fetchText('https://shell.example/bad-utf8.json', { maxBytes: 32 })
			).rejects.toThrow();
			// WebKit before 2.55.1 can hang in `releaseLock()` (#4432), so bounded reads keep the lock held.
			expect(released).not.toHaveBeenCalled();
		} finally {
			released.mockRestore();
			globalThis.fetch = fetched;
		}
	});
});
