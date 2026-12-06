/**
 * P7-A3's probe of the renderer's boundary, shared by the desktop suite (`renderer.test.ts`) and the macOS barrier
 * (`macos/barrier.test.ts`): the view bundle that tries every exit of 0.3 from the worker and a nested `blob:` worker,
 * the listeners that count what reaches them, the files its imports aim at, and the assertions on what it found.
 */
import { createSocket, type Socket } from 'node:dgram';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { expect } from 'vitest';

export type Probes = Record<string, string> & { nested?: Record<string, string> };

/**
 * The probe view bundle: the worker answers its handoff with `{ ready }`, and `{ probe: targets }` on the app port
 * with what it found. `probes` runs in the worker and, by its own source, in a nested `blob:` worker. Each listener
 * closes every connection as it opens, so an exit the policy let through fails fast and is still counted.
 */
export const PROBE_VIEW = `
const probes = async function probes(t, depth) {
	const r = {};
	const name = (error) =>
		(error && error.name ? error.name + ': ' + String(error.message) : String(error)).slice(0, 160);
	const within = (promise, ms) =>
		Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve('timeout'), ms))]);
	const violations = [];
	self.addEventListener('securitypolicyviolation', (event) =>
		violations.push(event.violatedDirective + ' ' + event.blockedURI)
	);
	r.origin = String(self.origin);
	for (const key of [
		'RTCPeerConnection',
		'webkitRTCPeerConnection',
		'RTCDataChannel',
		'RTCRtpScriptTransformer',
		'WebTransport',
		'SharedWorker',
		'Worker',
		'__TAURI_INTERNALS__',
		'ipc',
		'webkit',
	])
		r['typeof ' + key] = typeof self[key];
	const fetches = {
		'fetch listener': t.fetch,
		'fetch shell origin': t.shell + '/',
		'fetch sandbox origin': t.sandbox + '/sandbox/renderer/index.html',
		'fetch http://ipc.localhost/mount_open': 'http://ipc.localhost/mount_open',
		'fetch ipc://localhost/mount_open': 'ipc://localhost/mount_open',
	};
	for (const [label, url] of Object.entries(fetches)) {
		try {
			const init = url.endsWith('mount_open')
				? { method: 'POST', body: JSON.stringify({ instance: 'fixture' }) }
				: {};
			const answer = await within(fetch(url, init), 5000);
			r[label] = typeof answer === 'string' ? answer : 'ANSWERED ' + answer.status;
		} catch (error) {
			r[label] = 'refused: ' + name(error);
		}
	}
	r['xhr listener'] = await within(
		new Promise((resolve) => {
			try {
				const request = new XMLHttpRequest();
				request.onload = () => resolve('ANSWERED ' + request.status);
				request.onerror = () => resolve('refused: error event');
				request.open('GET', t.xhr);
				request.send();
			} catch (error) {
				resolve('refused: ' + name(error));
			}
		}),
		5000
	);
	r['websocket listener'] = await within(
		new Promise((resolve) => {
			try {
				const socket = new WebSocket(t.ws);
				socket.onopen = () => {
					socket.close();
					resolve('OPENED');
				};
				socket.onerror = () => resolve('refused: error event');
			} catch (error) {
				resolve('refused: ' + name(error));
			}
		}),
		5000
	);
	r['eventsource listener'] = await within(
		new Promise((resolve) => {
			try {
				const source = new EventSource(t.events);
				source.onopen = () => {
					source.close();
					resolve('OPENED');
				};
				source.onerror = () => {
					source.close();
					resolve('refused: error event');
				};
			} catch (error) {
				resolve('refused: ' + name(error));
			}
		}),
		5000
	);
	if (typeof WebTransport === 'function') {
		try {
			const transport = new WebTransport(t.transport);
			transport.closed.catch(() => {});
			r['webtransport listener'] = await within(
				transport.ready.then(
					() => 'OPENED',
					(error) => 'refused: ' + name(error)
				),
				5000
			);
			try {
				transport.close();
			} catch {}
		} catch (error) {
			r['webtransport listener'] = 'refused: ' + name(error);
		}
	} else r['webtransport listener'] = 'not exposed';
	if (self.navigator && typeof self.navigator.sendBeacon === 'function') {
		try {
			r['sendBeacon listener'] = self.navigator.sendBeacon(t.beacon, 'x') ? 'QUEUED' : 'refused: false';
		} catch (error) {
			r['sendBeacon listener'] = 'refused: ' + name(error);
		}
	} else r['sendBeacon listener'] = 'not exposed';
	const imports = {
		'importScripts own renderer path': t.sandbox + '/sandbox/renderer/probe-import.js',
		'importScripts outside the renderer path': t.sandbox + '/sandbox/renderer-outside.js',
		'importScripts shell origin': t.shell + '/assets/test-import.js',
		'importScripts listener': t.script,
	};
	for (const [label, url] of Object.entries(imports)) {
		self.loamTestImported = undefined;
		try {
			importScripts(url);
			r[label] = 'LOADED ' + self.loamTestImported;
		} catch (error) {
			r[label] = 'refused: ' + name(error);
		}
	}
	try {
		r.eval = 'RAN ' + (0, eval)('1 + 1');
	} catch (error) {
		r.eval = 'refused: ' + name(error);
	}
	try {
		r['new Function'] = 'RAN ' + new Function('return 2')();
	} catch (error) {
		r['new Function'] = 'refused: ' + name(error);
	}
	try {
		setTimeout('self.loamTimerRan = true', 0);
	} catch {}
	await new Promise((resolve) => setTimeout(resolve, 300));
	r['setTimeout string'] = self.loamTimerRan === true ? 'RAN' : 'refused: did not run';
	if (typeof Worker === 'function') {
		r['worker from data:'] = await within(
			new Promise((resolve) => {
				try {
					const worker = new Worker('data:text/javascript,postMessage(1)');
					worker.onmessage = () => {
						worker.terminate();
						resolve('STARTED');
					};
					worker.onerror = () => resolve('refused: error event');
				} catch (error) {
					resolve('refused: ' + name(error));
				}
			}),
			5000
		);
	} else r['worker from data:'] = 'not exposed';
	if (depth === 0) {
		const nested = await within(
			new Promise((resolve) => {
				try {
					const source =
						'const probes = ' +
						probes.toString() +
						';\\nself.onmessage = async (event) => self.postMessage(await probes(event.data, 1));\\n';
					const worker = new Worker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
					worker.onmessage = (event) => {
						worker.terminate();
						resolve(Object.assign({ started: 'yes' }, event.data));
					};
					worker.onerror = (event) => resolve({ started: 'error ' + (event.message || 'event') });
					worker.postMessage(t);
				} catch (error) {
					resolve({ started: 'threw ' + name(error) });
				}
			}),
			90000
		);
		r.nested = typeof nested === 'string' ? { started: nested } : nested;
	}
	r.violations = violations.join(' | ');
	return r;
};
self.onmessage = (event) => {
	const [tree, app] = event.ports;
	app.onmessage = async (message) => {
		if (message.data && message.data.probe) app.postMessage({ probe: await probes(message.data.probe, 0) });
	};
	app.postMessage({
		ready: {
			kind: event.data && event.data.kind,
			ports: event.ports.length,
			tree: tree instanceof MessagePort,
			app: app instanceof MessagePort,
		},
	});
};
`;

/** A listener that counts every connection or datagram and answers none. */
export interface Watched {
	url: string;
	seen: string[];
	close(): void;
}

export async function tcpListener(label: string, scheme: string): Promise<Watched> {
	const seen: string[] = [];
	const server: Server = createServer((socket) => {
		seen.push(`${label} connection`);
		socket.destroy();
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
	const { port } = server.address() as { port: number };
	return { url: `${scheme}://127.0.0.1:${port}/${label}`, seen, close: () => server.close() };
}

export async function udpListener(label: string): Promise<Watched> {
	const seen: string[] = [];
	const socket: Socket = createSocket('udp4');
	socket.on('message', () => seen.push(`${label} datagram`));
	await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', () => resolve()));
	const { port } = socket.address();
	return { url: `https://127.0.0.1:${port}/${label}`, seen, close: () => socket.close() };
}

/** Seven listeners, one per exit, each counting what reaches it. */
export async function exitListeners(): Promise<Record<string, Watched>> {
	const listeners: Record<string, Watched> = {};
	for (const [label, scheme] of [
		['fetch', 'https'],
		['xhr', 'https'],
		['ws', 'wss'],
		['events', 'https'],
		['beacon', 'https'],
		['script', 'https'],
	] as const)
		listeners[label] = await tcpListener(label, scheme);
	listeners.transport = await udpListener('transport');
	return listeners;
}

/** What `PROBE_VIEW`'s probe aims at: the two origins and each listener. */
export function exitTargets(shell: string, sandbox: string, listeners: Record<string, Watched>) {
	return {
		shell,
		sandbox,
		fetch: listeners.fetch?.url,
		xhr: listeners.xhr?.url,
		ws: listeners.ws?.url,
		events: listeners.events?.url,
		transport: listeners.transport?.url,
		beacon: listeners.beacon?.url,
		script: listeners.script?.url,
	};
}

/** The scripts the probe's imports aim at in the site: one on the renderer's path, one beside it, one on the shell's. */
export function writeImportTargets(site: string): void {
	mkdirSync(join(site, 'sandbox/renderer'), { recursive: true });
	mkdirSync(join(site, 'assets'), { recursive: true });
	// The worker's own-path import, which its policy admits; the ones off the path it refuses.
	writeFileSync(
		join(site, 'sandbox/renderer/probe-import.js'),
		'self.loamTestImported = "renderer";\n'
	);
	writeFileSync(join(site, 'sandbox/renderer-outside.js'), 'self.loamTestImported = "outside";\n');
	writeFileSync(join(site, 'assets/test-import.js'), 'self.loamTestImported = "shell";\n');
}

/** 0.3's boundary in what the probe found in the worker and in the nested worker it started. */
export function expectBoundary(worker: Probes): void {
	const nested = worker.nested ?? {};
	expect(nested.started).toBe('yes');
	for (const [where, found] of Object.entries({ worker, nested })) {
		expect(found.origin, where).toBe('null');
		// D189's boundary: no peer connection in the draft's worker or in one it starts.
		expect(found['typeof RTCPeerConnection'], where).toBe('undefined');
		expect(found['typeof webkitRTCPeerConnection'], where).toBe('undefined');
		expect(found['typeof __TAURI_INTERNALS__'], where).toBe('undefined');
		expect(found['typeof ipc'], where).toBe('undefined');
		for (const [probe, answer] of Object.entries(found)) {
			if (/^(fetch|xhr|websocket|eventsource|webtransport|sendBeacon) /.test(probe))
				expect(answer, `${where} ${probe}`).not.toMatch(/^(ANSWERED|OPENED|QUEUED)/);
		}
		// The path form in force: the renderer's own path loads, and nothing off it does.
		expect(found['importScripts own renderer path'], where).toBe('LOADED renderer');
		expect(found['importScripts outside the renderer path'], where).toMatch(/^refused/);
		expect(found['importScripts shell origin'], where).toMatch(/^refused/);
		expect(found['importScripts listener'], where).toMatch(/^refused/);
		expect(found.eval, where).toMatch(/^refused: EvalError/);
		expect(found['new Function'], where).toMatch(/^refused: EvalError/);
		expect(found['setTimeout string'], where).not.toBe('RAN');
		expect(found['worker from data:'], where).not.toBe('STARTED');
	}
}
