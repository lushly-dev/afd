/**
 * The shell's side of a worker app (phase 7 specification, 3.2 to 3.4): the handler worker's hidden renderer frame and
 * its app port, and a worker view's start, app port and host context. Over a fake document and frame, since neither
 * touches more of them than this; the ports are real `MessageChannel`s, the worker's end driven by the test. The
 * engines' half is P7-A3's in `web/test/browser/renderer.test.ts`.
 */

import type { FrameAdmit, WorkerViewBroker } from '@lushly-dev/loam-kernel';
import { describe, expect, it, vi } from 'vitest';
import { openHandlerWorker } from './handler-worker.js';
import { WorkerView } from './renderer-frame.js';

const ORIGIN = 'https://sandbox.test';

interface Posted {
	message: unknown;
	target: string;
	ports: MessagePort[];
}

function fakeDocument() {
	const posted: Posted[] = [];
	const attributes = new Map<string, string>();
	let onLoad: (() => void) | undefined;
	const frame = {
		hidden: false,
		title: '',
		src: '',
		removed: false,
		setAttribute: (name: string, value: string) => attributes.set(name, value),
		addEventListener: (type: string, listener: () => void) => {
			if (type === 'load') onLoad = listener;
		},
		contentWindow: {
			postMessage: (message: unknown, target: string, ports: MessagePort[] = []) =>
				posted.push({ message, target, ports }),
		},
		remove() {
			frame.removed = true;
		},
		focus() {},
	};
	const appended: unknown[] = [];
	const document = {
		createElement: () => frame,
		body: { append: (element: unknown) => appended.push(element) },
	} as unknown as Document;
	return { document, frame, attributes, posted, appended, load: () => onLoad?.() };
}

/** The worker's end of a port: what it hears, and a way to post. */
function workerEnd(port: MessagePort) {
	const heard: Array<{ data: unknown; ports: readonly MessagePort[] }> = [];
	port.onmessage = (event) => heard.push({ data: event.data, ports: event.ports });
	return {
		heard,
		post: (message: unknown, transfer: MessagePort[] = []) => port.postMessage(message, transfer),
	};
}

const REFUSED = {
	code: 'INPUT_TOO_LARGE',
	rpcCode: -32600,
	message: 'A message from the frame is over 65536 bytes of JSON, so it was dropped',
	suggestion: 'Send less',
};

describe('a handler worker in a page (3.4)', () => {
	it('is a hidden renderer frame under allow-scripts alone, sent its bundle and the app port only once it loads', () => {
		const page = fakeDocument();
		openHandlerWorker({
			document: page.document,
			sandboxOrigin: ORIGIN,
			title: 'groceries handlers',
			code: 'self.code = 1;',
		});
		expect(Object.fromEntries(page.attributes)).toEqual({
			sandbox: 'allow-scripts',
			referrerpolicy: 'no-referrer',
			'aria-hidden': 'true',
			tabindex: '-1',
		});
		expect(page.frame.hidden).toBe(true);
		expect(page.frame.src).toBe(`${ORIGIN}/sandbox/renderer/handlers.html`);
		expect(page.appended).toEqual([page.frame]);
		expect(page.posted).toEqual([]);
		page.load();
		page.load();
		expect(page.posted).toHaveLength(1);
		expect(page.posted[0]?.message).toEqual({
			kind: 'loam.worker-handlers',
			code: 'self.code = 1;',
		});
		expect(page.posted[0]?.target).toBe('*');
		expect(page.posted[0]?.ports).toHaveLength(1);
	});

	it('speaks 6.3 on the app port: ready, a call on its own port with its store requests, and logs raw to onLog', async () => {
		const page = fakeDocument();
		const onLog = vi.fn();
		const handlers = openHandlerWorker({
			document: page.document,
			sandboxOrigin: ORIGIN,
			title: 'groceries handlers',
			code: '',
			onLog,
		});
		page.load();
		const app = workerEnd(page.posted[0]?.ports[0] as MessagePort);
		app.post({ log: { level: 'info', text: 'started' } });
		app.post({
			jsonrpc: '2.0',
			method: 'dev.loam/handlers-ready',
			params: { sdk: 1, commands: ['item-add'] },
		});
		await expect(handlers.ready).resolves.toEqual(['item-add']);
		expect(onLog).toHaveBeenCalledWith({ level: 'info', text: 'started' });

		const onRequest = vi.fn(async (method: string, params: unknown) => ({ method, params }));
		const answered = handlers.call(
			{ callId: 'c1', command: 'item-add', input: { name: 'eggs' }, context: {} },
			undefined,
			onRequest
		);
		await vi.waitFor(() => expect(app.heard).toHaveLength(1));
		const request = app.heard[0] as {
			data: { id: number; method: string; params: unknown };
			ports: MessagePort[];
		};
		expect(request.data).toMatchObject({
			jsonrpc: '2.0',
			method: 'dev.loam/handler-call',
			params: { callId: 'c1' },
		});
		expect(request.ports).toHaveLength(1);
		const call = workerEnd(request.ports[0] as MessagePort);
		call.post({
			jsonrpc: '2.0',
			id: 1,
			method: 'dev.loam/store',
			params: { callId: 'c1', op: 'put', key: 'k', value: 1 },
		});
		await vi.waitFor(() => expect(call.heard).toHaveLength(1));
		expect(onRequest).toHaveBeenCalledWith('dev.loam/store', {
			callId: 'c1',
			op: 'put',
			key: 'k',
			value: 1,
		});
		expect(call.heard[0]?.data).toMatchObject({
			jsonrpc: '2.0',
			id: 1,
			result: { method: 'dev.loam/store' },
		});
		app.post({
			jsonrpc: '2.0',
			id: request.data.id,
			result: { success: true, data: { added: 'eggs' } },
		});
		await expect(answered).resolves.toEqual({ success: true, data: { added: 'eggs' } });

		handlers.close();
		expect(page.frame.removed).toBe(true);
		await expect(handlers.ready).resolves.toEqual(['item-add']);
	});

	it("gates every JSON-RPC message from the worker with the kernel's admit, on the app port and a call's port", async () => {
		const page = fakeDocument();
		const admit = vi.fn<FrameAdmit>((message) =>
			JSON.stringify(message).includes('pad') ? REFUSED : undefined
		);
		const onLog = vi.fn();
		const handlers = openHandlerWorker({
			document: page.document,
			sandboxOrigin: ORIGIN,
			title: 'x handlers',
			code: '',
			admit,
			onLog,
		});
		const shared = vi.fn(async () => ({}));
		handlers.onRequest(shared);
		page.load();
		const app = workerEnd(page.posted[0]?.ports[0] as MessagePort);
		app.post({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { pad: 1 } });
		await vi.waitFor(() => expect(app.heard).toHaveLength(1));
		expect(app.heard[0]?.data).toMatchObject({
			id: 9,
			error: { code: -32600, data: { code: 'INPUT_TOO_LARGE' } },
		});
		expect(shared).not.toHaveBeenCalled();
		// A log is no JSON-RPC, and goes to the kernel's own limits raw.
		app.post({ log: { level: 'warn', text: 'pad' } });
		await vi.waitFor(() => expect(onLog).toHaveBeenCalledWith({ level: 'warn', text: 'pad' }));

		const onRequest = vi.fn(async () => ({}));
		const pending = handlers.call(
			{ callId: 'c2', command: 'x', input: {}, context: {} },
			undefined,
			onRequest
		);
		await vi.waitFor(() => expect(app.heard).toHaveLength(2));
		const call = workerEnd(app.heard[1]?.ports[0] as MessagePort);
		call.post({ jsonrpc: '2.0', id: 1, method: 'dev.loam/store', params: { pad: 1 } });
		await vi.waitFor(() => expect(call.heard).toHaveLength(1));
		expect(call.heard[0]?.data).toMatchObject({ id: 1, error: { code: -32600 } });
		expect(onRequest).not.toHaveBeenCalled();
		handlers.close();
		// A call still waiting when the kernel closes the worker fails as a frame's does.
		await expect(pending).rejects.toThrow(/gone/);
	});

	it('P7-A4: a worker the renderer could not start rejects ready with APP_WORKER_UNAVAILABLE', async () => {
		const page = fakeDocument();
		const handlers = openHandlerWorker({
			document: page.document,
			sandboxOrigin: ORIGIN,
			title: 'x handlers',
			code: '',
		});
		page.load();
		const app = workerEnd(page.posted[0]?.ports[0] as MessagePort);
		app.post({ jsonrpc: '2.0', method: 'dev.loam/worker-unavailable' });
		await expect(handlers.ready).rejects.toMatchObject({ code: 'APP_WORKER_UNAVAILABLE' });
		handlers.close();
	});

	it('closes before it loads: the frame goes, nothing is sent, and ready rejects', async () => {
		const page = fakeDocument();
		const handlers = openHandlerWorker({
			document: page.document,
			sandboxOrigin: ORIGIN,
			title: 'x',
			code: '',
		});
		handlers.close();
		page.load();
		expect(page.frame.removed).toBe(true);
		expect(page.posted).toEqual([]);
		await expect(handlers.ready).rejects.toThrow(/closed/);
	});
});

function broker(overrides: Partial<WorkerViewBroker> = {}): WorkerViewBroker {
	return {
		sandboxOrigin: ORIGIN,
		code: async () => '',
		call: vi.fn(async (name: unknown) => ({ success: true, data: { name } }) as never),
		log: vi.fn(),
		...overrides,
	};
}

describe('a worker view in the shell (3.3)', () => {
	const context = {
		theme: 'dark' as const,
		'dev.loam/tokens': { '--violet-color-surface-page': '#000' },
	};

	it('starts the renderer frame once it loads with its bundle, the host context and the app port alone', () => {
		const page = fakeDocument();
		const onStarted = vi.fn();
		const view = new WorkerView({
			document: page.document,
			broker: broker(),
			sandboxOrigin: ORIGIN,
			title: 'Groceries',
			code: 'view();',
			context,
			onStarted,
		});
		expect(view.frame).toBe(page.frame);
		expect(Object.fromEntries(page.attributes)).toEqual({
			sandbox: 'allow-scripts',
			referrerpolicy: 'no-referrer',
		});
		expect(page.frame.src).toBe(`${ORIGIN}/sandbox/renderer/index.html`);
		// Before the start, the start carries the latest context.
		const later = { ...context, theme: 'light' as const };
		view.hostContext(later);
		expect(page.posted).toEqual([]);
		page.load();
		expect(onStarted).toHaveBeenCalledTimes(1);
		expect(page.posted).toHaveLength(1);
		expect(page.posted[0]?.message).toEqual({
			kind: 'loam.worker-view',
			code: 'view();',
			context: later,
		});
		expect(page.posted[0]?.target).toBe('*');
		expect(page.posted[0]?.ports).toHaveLength(1);
		view.hostContext(context);
		expect(page.posted[1]).toEqual({
			message: { kind: 'loam.host-context', context },
			target: '*',
			ports: [],
		});
		view.close();
		expect(page.frame.removed).toBe(true);
	});

	it('answers { id, call } through the broker, sends { log } to it, and ignores anything else', async () => {
		const page = fakeDocument();
		const brokered = broker({
			call: vi.fn(async (name: unknown, input: unknown, options?: { level?: unknown }) => ({
				success: true,
				data: { name, input, options },
			})) as never,
		});
		const view = new WorkerView({
			document: page.document,
			broker: brokered,
			sandboxOrigin: ORIGIN,
			title: 'Groceries',
			code: '',
			context,
		});
		page.load();
		const app = workerEnd(page.posted[0]?.ports[0] as MessagePort);
		app.post({ id: 1, call: { name: 'item-add', input: { name: 'eggs' } } });
		app.post({ id: 2, call: { name: 'document-list', input: {}, level: 'workspace' } });
		app.post({ log: { level: 'error', text: 'oops' } });
		app.post({ id: 'x', call: { name: 'item-add' } });
		app.post({ id: 3 });
		app.post('item-add');
		await vi.waitFor(() => expect(app.heard).toHaveLength(2));
		expect(app.heard.map((each) => each.data)).toEqual([
			{
				id: 1,
				result: { success: true, data: { name: 'item-add', input: { name: 'eggs' }, options: {} } },
			},
			{
				id: 2,
				result: {
					success: true,
					data: { name: 'document-list', input: {}, options: { level: 'workspace' } },
				},
			},
		]);
		expect(brokered.log).toHaveBeenCalledWith({ level: 'error', text: 'oops' });
		expect(brokered.call).toHaveBeenCalledTimes(2);
		view.close();
	});

	it('P7-A4: hands the broker the whole message, so it can measure it against messageBytes', async () => {
		const page = fakeDocument();
		const call = vi.fn(async () => ({ success: true, data: {} }));
		const view = new WorkerView({
			document: page.document,
			broker: broker({ call: call as never }),
			sandboxOrigin: ORIGIN,
			title: 'Groceries',
			code: '',
			context,
		});
		page.load();
		const app = workerEnd(page.posted[0]?.ports[0] as MessagePort);
		const message = {
			id: 5,
			call: { name: 'item-add', input: { name: 'eggs' } },
			pad: 'x'.repeat(10),
		};
		app.post(message);
		await vi.waitFor(() => expect(app.heard).toHaveLength(1));
		expect(call).toHaveBeenCalledWith('item-add', { name: 'eggs' }, {}, message);
		view.close();
	});

	it("answers a broker's coded refusal as a failed result, so the worker never waits", async () => {
		const page = fakeDocument();
		const view = new WorkerView({
			document: page.document,
			broker: broker({
				call: async () => {
					throw { code: 'APP_PREVIEW_UNCONFIRMED', message: 'Not yet', suggestion: 'Confirm it' };
				},
			}),
			sandboxOrigin: ORIGIN,
			title: 'Groceries',
			code: '',
			context,
		});
		page.load();
		const app = workerEnd(page.posted[0]?.ports[0] as MessagePort);
		app.post({ id: 4, call: { name: 'toast-show', input: {} } });
		await vi.waitFor(() => expect(app.heard).toHaveLength(1));
		expect(app.heard[0]?.data).toEqual({
			id: 4,
			result: {
				success: false,
				error: { code: 'APP_PREVIEW_UNCONFIRMED', message: 'Not yet', suggestion: 'Confirm it' },
			},
		});
		view.close();
	});
});
