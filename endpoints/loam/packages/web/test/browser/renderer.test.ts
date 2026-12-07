/**
 * P7-A3, the boundary (phase 7 specification, D189, T1 to T3), in each engine `vitest.engines.config.ts` runs as well
 * as Chromium: the built renderer frame (`dist/sandbox/renderer/`), served over HTTPS under `rendererFramePolicy` as
 * every host serves it, with a worker view started as the shell starts one. The worker and a nested worker have no
 * `RTCPeerConnection`, and every exit of 0.3 is refused, with a listener per exit that sees nothing; the frame acts
 * only on its parent's two messages. A handler worker (3.4) starts from `handlers.html` through the shell's own
 * `openHandlerWorker`, with a handlers bundle on the SDK's remote entry, and answers a call whose store request comes
 * back on the call's port. The bootstrap's names are `renderer/test/bundle.test.ts`'s; the desktop's webviews are
 * `desktop/test/renderer.test.ts`'s.
 */
import { createSocket, type Socket } from 'node:dgram';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rendererFramePolicy } from '@lushly-dev/loam-cli/frame-policy';
import { REMOTE_ENTRY_GLOBAL, REMOTE_ENTRY_SOURCE } from '@lushly-dev/loam-sdk/remote-bundle';
import type { Browser, BrowserContext, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bundlePage } from './bundle';
import { DIST, launchEngine, localhostCertificate, newEngineContext } from './harness';

/** The exits of 0.3 that reach a host by URL, each with its own listener. */
const EXITS = [
	'fetch',
	'xhr',
	'websocket',
	'eventsource',
	'importScripts',
	'frameFetch',
	'frameImage',
] as const;
type Exit = (typeof EXITS)[number];

/** An HTTPS listener that counts every connection made to it, before TLS or any request. */
interface Listener {
	url: string;
	connections: number;
	server: Server;
}

let scratch: string;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let shellOrigin = '';
let sandboxOrigin = '';
let shell: Server;
let sandbox: Server;
const listeners = {} as Record<Exit, Listener>;
let webtransport: { socket: Socket; url: string; datagrams: number };
/** Every path the sandbox origin was asked for: only the frame's three files. */
const asked: string[] = [];

/** The frame's files, from the built site, as `writeDeployment` copies them. */
const FRAME = join(DIST, 'sandbox', 'renderer');
const TYPES: Record<string, string> = {
	'index.html': 'text/html; charset=utf-8',
	'bootstrap.js': 'text/javascript; charset=utf-8',
	'kit.js': 'text/javascript; charset=utf-8',
	'handlers.html': 'text/html; charset=utf-8',
	'handlers.js': 'text/javascript; charset=utf-8',
};

function listen(server: Server): Promise<string> {
	return new Promise((done) =>
		server.listen(0, 'localhost', () =>
			done(`https://localhost:${(server.address() as AddressInfo).port}`)
		)
	);
}

/**
 * The probe a worker runs as its own script, under the frame's policy: what of WebRTC exists, and every exit of 0.3
 * tried against its listener. Plain script text, as a draft's bundle is.
 */
function probeSource(targets: Record<string, string>): string {
	return `
const T = ${JSON.stringify(targets)};
const name = (e) => (e && e.name) || String(e);
const within = (promise, ms = 4000) => Promise.race([promise, new Promise((done) => setTimeout(() => done('timeout'), ms))]);
async function probe(where) {
	const out = {};
	for (const k of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCRtpScriptTransformer', 'SharedWorker'])
		out[k] = typeof self[k];
	out.sendBeacon = typeof (self.navigator && self.navigator.sendBeacon);
	out.fetch = await within(fetch(T.fetch + where).then(() => 'loaded', (e) => 'refused ' + name(e)));
	out.xhr = await within(new Promise((done) => {
		try { const x = new XMLHttpRequest(); x.open('GET', T.xhr + where); x.onload = () => done('loaded'); x.onerror = () => done('refused error'); x.send(); }
		catch (e) { done('refused ' + name(e)); }
	}));
	out.websocket = await within(new Promise((done) => {
		try { const s = new WebSocket(T.websocket + where); s.onopen = () => done('open'); s.onerror = () => done('refused error'); }
		catch (e) { done('refused ' + name(e)); }
	}));
	out.eventsource = typeof EventSource === 'undefined' ? 'absent' : await within(new Promise((done) => {
		try { const s = new EventSource(T.eventsource + where); s.onopen = () => done('open'); s.onerror = () => { s.close(); done('refused error'); }; }
		catch (e) { done('refused ' + name(e)); }
	}));
	out.webtransport = typeof WebTransport === 'undefined' ? 'absent' : await within((async () => {
		try { const w = new WebTransport(T.webtransport + where); await w.ready; return 'open'; }
		catch (e) { return 'refused ' + name(e); }
	})());
	try { importScripts(T.importScripts + where); out.importScripts = 'loaded'; } catch (e) { out.importScripts = 'refused ' + name(e); }
	try { (0, eval)('1'); out.eval = 'ran'; } catch (e) { out.eval = 'refused ' + name(e); }
	try { new Function('return 1')(); out.function = 'ran'; } catch (e) { out.function = 'refused ' + name(e); }
	out.dataWorker = await within(new Promise((done) => {
		try { const w = new Worker('data:text/javascript,postMessage(1)'); w.onmessage = () => done('started'); w.onerror = (e) => { e.preventDefault(); done('refused error'); }; }
		catch (e) { done('refused ' + name(e)); }
	}));
	return out;
}
`;
}

/** The view bundle: probes in the worker, then in a nested worker from `blob:`, and reports on the app port. */
function viewSource(targets: Record<string, string>): string {
	const shared = probeSource(targets);
	const nested = `${shared}\nprobe('/nested').then((result) => postMessage(result));`;
	return `${shared}
const NESTED = ${JSON.stringify(nested)};
self.onmessage = async (event) => {
	const app = event.ports[1];
	app.postMessage({ started: { ports: event.ports.length, kind: event.data.kind } });
	const worker = await probe('/worker');
	const inner = await within(new Promise((done) => {
		const w = new Worker(URL.createObjectURL(new Blob([NESTED], { type: 'text/javascript' })));
		w.onmessage = (e) => done(e.data);
		w.onerror = (e) => { e.preventDefault(); done('error ' + e.message); };
	}), 40000);
	app.postMessage({ worker, nested: inner });
};
`;
}

/** Opens the frame in the shell page; `start` posts the worker view as the shell does. */
async function openFrame(id: string): Promise<void> {
	await page.evaluate(
		async ({ src, id }) => {
			const frame = document.createElement('iframe');
			frame.setAttribute('sandbox', 'allow-scripts');
			frame.id = id;
			frame.title = 'Worker view';
			const loaded = new Promise((done) => frame.addEventListener('load', done, { once: true }));
			frame.src = src;
			document.body.append(frame);
			await loaded;
		},
		{ src: `${sandboxOrigin}/sandbox/renderer/index.html`, id }
	);
}

/** Posts a worker view to frame `id` from the shell; returns what its app port hears, by `count` messages or `ms`. */
function startView(id: string, code: string, count: number, ms: number): Promise<unknown[]> {
	return page.evaluate(
		({ id, code, count, ms }) =>
			new Promise<unknown[]>((done) => {
				const heard: unknown[] = [];
				const app = new MessageChannel();
				app.port1.onmessage = (event) => {
					heard.push(event.data);
					if (heard.length === count) done(heard);
				};
				const frame = document.getElementById(id) as HTMLIFrameElement;
				frame.contentWindow?.postMessage({ kind: 'loam.worker-view', code, context: {} }, '*', [
					app.port2,
				]);
				setTimeout(() => done(heard), ms);
			}),
		{ id, code, count, ms }
	);
}

beforeAll(async () => {
	scratch = await mkdtemp(join(tmpdir(), 'loam-renderer-boundary-'));
	const { cert, key } = await localhostCertificate(scratch);
	for (const exit of EXITS) {
		const listener: Listener = {
			url: '',
			connections: 0,
			server: createServer({ cert, key }, (_request, response) => {
				// A connection that got this far is already counted; the answer only lets a control's fetch finish.
				response.writeHead(204, { 'access-control-allow-origin': '*' }).end();
			}),
		};
		listener.server.on('connection', () => {
			listener.connections += 1;
		});
		listener.url = await listen(listener.server);
		listeners[exit] = listener;
	}
	// WebTransport runs over QUIC, so its listener is a UDP socket that counts datagrams.
	const socket = createSocket('udp4');
	await new Promise<void>((done) => socket.bind(0, '127.0.0.1', done));
	webtransport = {
		socket,
		url: `https://localhost:${socket.address().port}`,
		datagrams: 0,
	};
	socket.on('message', () => {
		webtransport.datagrams += 1;
	});
	sandbox = createServer({ cert, key }, async (request, response) => {
		const path = new URL(request.url ?? '/', 'https://localhost').pathname;
		asked.push(path);
		const file = path.startsWith('/sandbox/renderer/')
			? path.slice('/sandbox/renderer/'.length)
			: '';
		const type = TYPES[file];
		if (!type) {
			response.writeHead(404).end();
			return;
		}
		response
			.writeHead(200, {
				'content-type': type,
				'content-security-policy': rendererFramePolicy(sandboxOrigin, shellOrigin),
			})
			.end(await readFile(join(FRAME, file)));
	});
	shell = createServer({ cert, key }, (request, response) => {
		if ((request.url ?? '/') !== '/') {
			response.writeHead(404).end();
			return;
		}
		response
			.writeHead(200, {
				'content-type': 'text/html; charset=utf-8',
				'content-security-policy': `frame-src ${sandboxOrigin}`,
			})
			.end('<!doctype html><html lang="en"><title>Shell</title><body></body></html>');
	});
	sandboxOrigin = await listen(sandbox);
	shellOrigin = await listen(shell);
	browser = await launchEngine();
	context = await newEngineContext(browser, { ignoreHTTPSErrors: true });
	page = await context.newPage();
	await page.goto(`${shellOrigin}/`);
}, 120_000);

afterAll(async () => {
	await context?.close();
	await browser?.close();
	for (const server of [shell, sandbox, ...Object.values(listeners).map((each) => each.server)])
		await new Promise((done) => server?.close(done));
	webtransport?.socket.close();
	if (scratch) await rm(scratch, { recursive: true, force: true });
});

describe('P7-A3: the boundary, over HTTPS', () => {
	it('P7-A3: the frame acts only on its parent’s two messages: a sibling’s, a second and a malformed worker view are ignored', async () => {
		await openFrame('ignoring');
		const quiet = "self.onmessage = (event) => event.ports[1].postMessage('started'); ";
		// A sibling frame, not the parent, posts a well-formed worker view: nothing starts.
		const fromSibling = await page.evaluate(
			({ code }) =>
				new Promise<unknown[]>((done) => {
					const heard: unknown[] = [];
					let posted = false;
					window.addEventListener('message', (event) => {
						const data = event.data as { sibling?: string; heard?: unknown };
						if (data?.sibling === 'posted') posted = true;
						else if (data && 'heard' in data) heard.push(data.heard);
					});
					// The sibling's own script posts, so the frame sees the sibling as the source.
					const sibling = document.createElement('iframe');
					sibling.srcdoc = `<script>
const app = new MessageChannel();
app.port1.onmessage = (event) => parent.postMessage({ heard: event.data }, '*');
parent.document.getElementById('ignoring').contentWindow.postMessage({ kind: 'loam.worker-view', code: ${JSON.stringify(code)}, context: {} }, '*', [app.port2]);
parent.postMessage({ sibling: 'posted' }, '*');
</script>`;
					document.body.append(sibling);
					setTimeout(() => done(posted ? heard : ['the sibling never posted']), 1500);
				}),
			{ code: quiet }
		);
		expect(fromSibling).toEqual([]);
		// The parent posts malformed views and a host context carrying a port: nothing starts.
		const malformed = await page.evaluate(
			({ code }) =>
				new Promise<unknown[]>((done) => {
					const heard: unknown[] = [];
					const target = (document.getElementById('ignoring') as HTMLIFrameElement)
						.contentWindow as Window;
					const port = () => {
						const app = new MessageChannel();
						app.port1.onmessage = (event) => heard.push(event.data);
						return app.port2;
					};
					target.postMessage({ kind: 'loam.worker-view', code: 1, context: {} }, '*', [port()]);
					target.postMessage({ kind: 'loam.worker-view', code, context: {} }, '*', [
						port(),
						port(),
					]);
					target.postMessage({ kind: 'loam.worker-view', code, context: {} }, '*');
					target.postMessage({ kind: 'loam.host-context', context: {} }, '*', [port()]);
					target.postMessage({ kind: 'loam.peer', code, context: {} }, '*', [port()]);
					target.postMessage('loam.worker-view', '*', [port()]);
					setTimeout(() => done(heard), 1500);
				}),
			{ code: quiet }
		);
		expect(malformed).toEqual([]);
		const frame = page.frames().find((each) => each.url().startsWith(sandboxOrigin));
		expect(await frame?.evaluate(() => document.querySelectorAll('main').length)).toBe(0);
		// The parent's own well-formed view starts, once; a second is ignored.
		expect(await startView('ignoring', quiet, 1, 15_000)).toContain('started');
		expect(await startView('ignoring', quiet, 1, 1500)).toEqual([]);
		expect(await frame?.evaluate(() => document.querySelectorAll('main').length)).toBe(1);
	});

	it('P7-A3: the worker and a nested worker have no RTCPeerConnection, every exit of 0.3 is refused, and no listener sees a connection', async () => {
		const targets = {
			...Object.fromEntries(EXITS.map((exit) => [exit, listeners[exit].url])),
			websocket: listeners.websocket.url.replace('https:', 'wss:'),
			webtransport: webtransport.url,
		};
		await openFrame('probing');
		const heard = await startView('probing', viewSource(targets), 2, 55_000);
		expect(heard[0]).toEqual({ started: { ports: 2, kind: 'loam.worker-view' } });
		const report = heard[1] as {
			worker: Record<string, string>;
			nested: Record<string, string> | string;
		};
		expect(report, 'the probe reported').toBeDefined();
		expect(typeof report.nested, `the nested worker started: ${String(report.nested)}`).toBe(
			'object'
		);
		for (const [where, result] of Object.entries(report)) {
			const probed = result as Record<string, string>;
			expect(probed.RTCPeerConnection, where).toBe('undefined');
			expect(probed.webkitRTCPeerConnection, where).toBe('undefined');
			expect(probed.SharedWorker, where).toBe('undefined');
			expect(probed.sendBeacon, where).toBe('undefined');
			for (const exit of [
				'fetch',
				'xhr',
				'websocket',
				'eventsource',
				'webtransport',
				'importScripts',
				'eval',
				'function',
				'dataWorker',
			])
				expect(probed[exit], `${where} ${exit}`).toMatch(/^(refused|absent)/);
		}
		// The frame itself, under the same policy: no request leaves it, and no image loads from another origin.
		const frame = page.frames().find((each) => each.url().includes('/sandbox/renderer/'));
		const fromFrame = await frame?.evaluate(
			async ({ fetchUrl, imageUrl }) => {
				const fetched = await fetch(`${fetchUrl}/frame`).then(
					() => 'loaded',
					(error: Error) => `refused ${error.name}`
				);
				const image = await new Promise<string>((done) => {
					const img = document.createElement('img');
					img.onload = () => done('loaded');
					img.onerror = () => done('refused error');
					img.src = `${imageUrl}/frame.png`;
				});
				return { fetched, image };
			},
			{ fetchUrl: listeners.frameFetch.url, imageUrl: listeners.frameImage.url }
		);
		expect(fromFrame).toEqual({ fetched: 'refused TypeError', image: 'refused error' });
		// No listener saw a connection, and the sandbox origin served only the frame's three files.
		await new Promise((done) => setTimeout(done, 500));
		expect(Object.fromEntries(EXITS.map((exit) => [exit, listeners[exit].connections]))).toEqual(
			Object.fromEntries(EXITS.map((exit) => [exit, 0]))
		);
		expect(webtransport.datagrams).toBe(0);
		expect(new Set(asked)).toEqual(
			new Set([
				'/sandbox/renderer/index.html',
				'/sandbox/renderer/bootstrap.js',
				'/sandbox/renderer/kit.js',
			])
		);
		// The control: the shell, under no `connect-src`, reaches every listener, so a zero above is a refusal.
		for (const exit of EXITS) {
			const answered = await page.evaluate(
				(url) =>
					fetch(`${url}/control`, { mode: 'no-cors' }).then(
						() => 'answered',
						(error: Error) => `failed ${error.message}`
					),
				listeners[exit].url
			);
			expect(answered, exit).toBe('answered');
			expect(listeners[exit].connections, exit).toBeGreaterThan(0);
		}
	});
});

/**
 * A handlers bundle as `app-check` builds one (5.3): the SDK's remote entry as a classic script, then the author's
 * code. Its handler logs, writes through `ctx.store`, and answers with what of WebRTC its worker has.
 */
const HANDLERS_BUNDLE = `${REMOTE_ENTRY_SOURCE};
${REMOTE_ENTRY_GLOBAL}.serveWorkerHandlers({
	async 'item-add'(input, ctx) {
		console.info('adding ' + input.name);
		await ctx.store.put('item:' + input.name, { name: input.name });
		return {
			success: true,
			data: {
				added: input.name,
				RTCPeerConnection: typeof RTCPeerConnection,
				webkitRTCPeerConnection: typeof webkitRTCPeerConnection,
				store: typeof ctx.store,
			},
		};
	},
});
`;

describe('P7-A3: a handler worker, through the shell', () => {
	it('P7-A3: handlers.html started by the shell’s openHandlerWorker reports ready, answers a call whose store write crosses the call’s port, logs to onLog, and its worker has no RTCPeerConnection', async () => {
		await page.addScriptTag({ content: await bundlePage('worker-shell') });
		const heard = await page.evaluate(
			async ({ sandboxOrigin, code }) => {
				const shell = (
					window as unknown as {
						loamTestPage: {
							openHandlerWorker(options: unknown): Promise<{
								ready: Promise<string[]>;
								call(
									request: unknown,
									signal?: AbortSignal,
									onRequest?: (method: string, params: unknown) => Promise<unknown>
								): Promise<unknown>;
								close(): void;
							}>;
						};
					}
				).loamTestPage;
				const within = <T>(promise: Promise<T>, what: string) =>
					Promise.race([
						promise,
						new Promise<never>((_, reject) =>
							setTimeout(() => reject(new Error(`${what} timed out`)), 20_000)
						),
					]);
				const logs: unknown[] = [];
				const admitted: unknown[] = [];
				const requests: Array<{ method: string; params: unknown }> = [];
				const handlers = await shell.openHandlerWorker({
					document,
					sandboxOrigin,
					title: 'groceries handlers',
					code,
					admit: (message: unknown) => {
						admitted.push(message);
						return undefined;
					},
					onLog: (line: unknown) => logs.push(line),
				});
				const frame = document.querySelector('iframe[title="groceries handlers"]');
				const element = {
					sandbox: frame?.getAttribute('sandbox'),
					hidden: (frame as HTMLIFrameElement | null)?.hidden,
					ariaHidden: frame?.getAttribute('aria-hidden'),
					src: (frame as HTMLIFrameElement | null)?.src,
				};
				const ready = await within(handlers.ready, 'ready');
				const result = await within(
					handlers.call(
						{
							callId: 'call-1',
							command: 'item-add',
							input: { name: 'eggs' },
							context: { traceId: 'trace-1', config: {}, grants: ['store'] },
						},
						undefined,
						async (method, params) => {
							requests.push({ method, params });
							return null;
						}
					),
					'the call'
				);
				// The log line is posted before the store request, on the app port: by the answer it has arrived.
				await new Promise((done) => setTimeout(done, 100));
				handlers.close();
				return {
					element,
					ready,
					result,
					requests,
					logs,
					admittedMethods: admitted.map(
						(message) => (message as { method?: string }).method ?? 'reply'
					),
					removed: !document.contains(frame),
				};
			},
			{ sandboxOrigin, code: HANDLERS_BUNDLE }
		);
		expect(heard.element).toEqual({
			sandbox: 'allow-scripts',
			hidden: true,
			ariaHidden: 'true',
			src: `${sandboxOrigin}/sandbox/renderer/handlers.html`,
		});
		expect(heard.ready).toEqual(['item-add']);
		expect(heard.result).toEqual({
			success: true,
			data: {
				added: 'eggs',
				RTCPeerConnection: 'undefined',
				webkitRTCPeerConnection: 'undefined',
				store: 'object',
			},
		});
		expect(heard.requests).toEqual([
			{
				method: 'dev.loam/store',
				params: { callId: 'call-1', op: 'put', key: 'item:eggs', value: { name: 'eggs' } },
			},
		]);
		expect(heard.logs).toEqual([{ level: 'info', text: 'adding eggs' }]);
		// Every JSON-RPC message from the worker passed the kernel's gate: the ready, the store request and the answer.
		expect(heard.admittedMethods).toEqual(['dev.loam/handlers-ready', 'dev.loam/store', 'reply']);
		expect(heard.removed).toBe(true);
		expect(asked).toContain('/sandbox/renderer/handlers.html');
		expect(asked).toContain('/sandbox/renderer/handlers.js');
	});
});
