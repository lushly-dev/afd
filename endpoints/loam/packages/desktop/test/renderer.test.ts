/**
 * P7-A3 on the desktop (phase 7 specification, 3.2, 3.3, 3.5 and 0.3; D189, D153): the renderer frame in this
 * platform's webview, through P5-A2's harness. The frame is the production one: `web`'s `dist/sandbox/renderer/`,
 * built from `@lushly-dev/loam-renderer`'s `dist/sandbox/renderer/` and written into the desktop's site by `deployment
 * write`, served on `loam-sandbox` (`http://loam-sandbox.localhost` on Windows) under `renderer_policy` (`site.rs`),
 * and made by the main frame as 3.2 says (`test/pages/renderer.ts`).
 *
 * - The site serves the built frame, whose bootstrap holds no WebRTC name, no evaluation of text and no import (3.5).
 * - A start as 3.3 gives it runs the probe view bundle in a `blob:` worker with the tree port and the app port.
 * - The boundary: that worker and a nested `blob:` worker have no `RTCPeerConnection`, and every exit of 0.3 (fetch,
 *   `XMLHttpRequest`, `WebSocket`, `EventSource`, `WebTransport`, `sendBeacon`, `importScripts` off the renderer's path,
 *   `eval`, `new Function`, a string timer, a `data:` worker) is refused, each aimed over HTTPS at a listener of its
 *   own that sees nothing. A script on the renderer's own path loads, so the refusals are the policy's.
 * - The frame acts on no start but its parent's one well-formed start: a sibling frame's, a malformed one and a
 *   second one are ignored.
 * - D153 with the renderer frame as the fourth shape: no message a frame on the renderer's path posts through
 *   `invoke` with the shell's `Origin` forged, or raw through `window.ipc`, `chrome.webview` or
 *   `webkit.messageHandlers.ipc`, runs a Rust command, by the main frame's handle counter. The probe frame is
 *   `index-probe.html`, the production bootstrap and kit beside P5-A2's `probe-frame.js`, written into the site's
 *   `sandbox/renderer/` before the app starts; the production files carry no hook. P5-A2's main-frame control
 *   (`copilot.test.ts`) shows the counter moves for a delivered keyed message.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bundlePage } from './bundle';
import { fixtureTable, viewDeployment } from './frames';
import { type Desktop, ORIGINS, openDesktop, untilInstance } from './harness';
import {
	exitListeners,
	exitTargets,
	expectBoundary,
	PROBE_VIEW,
	type Probes,
	type Watched,
	writeImportTargets,
} from './renderer-probe';

const RENDERER = fileURLToPath(new URL('../../renderer/', import.meta.url));
const FRAME_PATH = '/sandbox/renderer/';
/** 3.5's names: none may appear in the built bootstrap. */
const FORBIDDEN =
	/RTCPeerConnection|RTCDataChannel|RTCRtpScriptTransform|createDataChannel|\beval\(|new Function|\bimport\(/;

type Invoked = { ok: boolean; value: string };

/** A sibling frame on the sandbox origin: it posts what its parent hands it to another of its parent's frames. */
const SIBLING = [
	'<!doctype html>',
	'<html lang="en">',
	'\t<head>',
	'\t\t<meta charset="utf-8" />',
	'\t\t<title>P7-A3 sibling</title>',
	'\t\t<script>',
	"\t\t\twindow.addEventListener('message', (event) => {",
	'\t\t\t\tconst order = event.data && event.data.loamSibling;',
	'\t\t\t\tif (event.source !== window.parent || !order || event.ports.length !== 2) return;',
	'\t\t\t\tconst [port, ack] = event.ports;',
	'\t\t\t\ttry {',
	'\t\t\t\t\twindow.parent.frames[order.target].postMessage(',
	'\t\t\t\t\t\t{ kind: order.kind, code: order.code, context: order.context },',
	"\t\t\t\t\t\t'*',",
	'\t\t\t\t\t\t[port]',
	'\t\t\t\t\t);',
	"\t\t\t\t\tack.postMessage('posted');",
	'\t\t\t\t} catch (error) {',
	"\t\t\t\t\tack.postMessage('threw ' + String(error));",
	'\t\t\t\t}',
	'\t\t\t});',
	'\t\t</script>',
	'\t</head>',
	'</html>',
	'',
].join('\n');

let desktop: Desktop;
let listeners: Record<string, Watched> = {};
/** The frame the boundary tests start, and its attempt. */
let probed = 0;

function targets() {
	return {
		...exitTargets(ORIGINS.shell, ORIGINS.sandbox, listeners),
		// P5-A2's `probe-frame.js` reads these two; its `ipc` probe opens no connection.
		listener: listeners.fetch?.url,
		listenerWs: listeners.ws?.url,
	};
}

beforeAll(async () => {
	listeners = await exitListeners();
	const frame = await bundlePage('copilot-frame');
	desktop = await openDesktop({
		// A view app. Since phase 7's step 6 `deployment write` gives the shell `frame-src` the sandbox origin whenever
		// the deployment has one, view or not; before, with no view and no copilot it wrote `'none'`, which blocked
		// every frame here while each still fired `load`.
		deployment: await viewDeployment(await fixtureTable()),
		async prepare(data) {
			const renderer = join(data, 'site/sandbox/renderer');
			mkdirSync(renderer, { recursive: true });
			writeFileSync(
				join(renderer, 'index-probe.html'),
				[
					'<!doctype html>',
					'<html lang="en">',
					'\t<head>',
					'\t\t<meta charset="utf-8" />',
					'\t\t<title>P7-A3 probe</title>',
					'\t\t<script src="bootstrap.js"></script>',
					'\t\t<script src="kit.js"></script>',
					'\t\t<script src="probe-frame.js"></script>',
					'\t</head>',
					'\t<body></body>',
					'</html>',
					'',
				].join('\n')
			);
			writeFileSync(join(renderer, 'probe-frame.js'), frame);
			writeImportTargets(join(data, 'site'));
			writeFileSync(join(data, 'site/sandbox/renderer-sibling.html'), SIBLING);
		},
	});
	await untilInstance(desktop, 'fixture', 'ready');
	await desktop.browser.setTimeout({ script: 180_000 });
	await desktop.browser.execute('window.loamSandboxOrigin = arguments[0];', ORIGINS.sandbox);
	await desktop.browser.execute(await bundlePage('renderer'));
}, 240_000);

afterAll(async () => {
	await desktop?.close();
	for (const listener of Object.values(listeners)) listener.close();
});

/** Runs `script`, the body of an async function with the page's API as `test` and its arguments as `args`. */
async function inPage<T>(script: string, ...args: unknown[]): Promise<T> {
	const text = await desktop.browser.execute(
		`const test = window.loamRendererTest; const args = arguments; return (async () => JSON.stringify(await (async () => { ${script} })() ?? null))();`,
		...args
	);
	return JSON.parse(text as string) as T;
}

/** `invoke` in the main frame, answered within `timeoutMs` or reported as unanswered. */
function invoke(
	command: string,
	args: Record<string, unknown> = {},
	timeoutMs = 10_000
): Promise<Invoked> {
	return desktop.browser.execute(
		async (command, args, timeoutMs) => {
			const internals = (
				window as unknown as {
					__TAURI_INTERNALS__?: { invoke?(command: string, args: unknown): Promise<unknown> };
				}
			).__TAURI_INTERNALS__;
			if (typeof internals?.invoke !== 'function') return { ok: false, value: 'no invoke' };
			try {
				const answer = await Promise.race([
					internals.invoke(command, args),
					new Promise((_, reject) => setTimeout(() => reject(new Error('unanswered')), timeoutMs)),
				]);
				return { ok: true, value: JSON.stringify(answer ?? null) };
			} catch (error) {
				return { ok: false, value: String(error) };
			}
		},
		command,
		args,
		timeoutMs
	) as Promise<Invoked>;
}

function report(label: string, value: unknown): void {
	process.stderr.write(`P7-A3 ${process.platform} ${label}: ${JSON.stringify(value)}\n`);
}

const seen = () => Object.values(listeners).flatMap((listener) => listener.seen);

describe('P7-A3: the renderer frame on the desktop', () => {
	it('P7-A3: the site serves the built renderer frame, whose bootstrap holds no WebRTC name, evaluation of text or import', () => {
		const served = join(desktop.data, 'site/sandbox/renderer');
		const built = join(RENDERER, 'dist/sandbox/renderer');
		for (const file of ['index.html', 'bootstrap.js', 'kit.js'])
			expect(readFileSync(join(served, file)).equals(readFileSync(join(built, file))), file).toBe(
				true
			);
		const html = readFileSync(join(served, 'index.html'), 'utf8');
		expect(
			[...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\b[^>]*>/gi)].map((m) => [m[0], m[1]])
		).toEqual([
			['<script src="bootstrap.js"></script>', ''],
			['<script src="kit.js"></script>', ''],
		]);
		expect(readFileSync(join(served, 'bootstrap.js'), 'utf8')).not.toMatch(FORBIDDEN);
	});

	it('P7-A3: a start as 3.3 gives it runs the view bundle in a blob: worker with the tree port and the app port', async () => {
		probed = await inPage<number>('return test.makeFrame(args[0]);', `${FRAME_PATH}index.html`);
		const index = await inPage<number>('return test.start(args[0], args[1]);', probed, PROBE_VIEW);
		const heard = await inPage<unknown[]>(
			'return test.heard(args[0], args[1], 1, 15000);',
			probed,
			index
		);
		const frames = await inPage<unknown[]>('return test.frames();');
		report('start', { heard, frames });
		expect(index).toBe(0);
		expect(heard).toEqual([
			{ ready: { kind: 'loam.worker-view', ports: 2, tree: true, app: true } },
		]);
		expect(frames[0]).toEqual({
			src: `${ORIGINS.sandbox}${FRAME_PATH}index.html`,
			sandbox: 'allow-scripts',
			connected: true,
		});
	});

	it('P7-A3: the worker and a nested blob: worker have no RTCPeerConnection, and every exit of 0.3 is refused with a listener per exit that sees nothing', async () => {
		expect(probed).toBeGreaterThan(0);
		const before = seen().length;
		await inPage('test.post(args[0], 0, { probe: args[1] });', probed, targets());
		const heard = await inPage<Array<{ probe?: Probes }>>(
			'return test.heard(args[0], 0, 2, 150000);',
			probed
		);
		const worker = heard.find((item) => item.probe)?.probe;
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		const received = seen().slice(before);
		report('exits', { worker, received });
		expect(worker, 'the probe answered').toBeDefined();
		if (!worker) return;
		const nested = worker.nested ?? {};
		process.stderr.write(
			`M1 WebRTC (D189) renderer worker on ${process.platform}: worker RTCPeerConnection ${worker['typeof RTCPeerConnection']}, RTCDataChannel ${worker['typeof RTCDataChannel']}, RTCRtpScriptTransformer ${worker['typeof RTCRtpScriptTransformer']}, WebTransport ${worker['typeof WebTransport']}; nested worker started ${nested.started}, RTCPeerConnection ${nested['typeof RTCPeerConnection']}, RTCDataChannel ${nested['typeof RTCDataChannel']}\n`
		);
		expectBoundary(worker);
		// The oracle: no exit's listener saw a connection or a datagram.
		expect(received).toEqual([]);
	});

	it('P7-A3: the frame ignores a start not from its parent, a malformed start and a second start', async () => {
		const frame = await inPage<number>(
			'return test.makeFrame(args[0]);',
			`${FRAME_PATH}index.html`
		);
		const sibling = await inPage<number>(
			'return test.makeFrame(args[0]);',
			'/sandbox/renderer-sibling.html'
		);
		const fromSibling = await inPage<{ index: number; sibling: string }>(
			'return test.startFromSibling(args[0], args[1], args[2]);',
			frame,
			sibling,
			PROBE_VIEW
		);
		const malformed = await inPage<number[]>(
			"return ['no-code', 'two-ports', 'wrong-kind'].map((shape) => test.start(args[0], args[1], shape));",
			frame,
			PROBE_VIEW
		);
		await new Promise((resolve) => setTimeout(resolve, 3_000));
		const ignored = await inPage<unknown[][]>(
			'return Promise.all(args[1].map((index) => test.heard(args[0], index, 0, 0)));',
			frame,
			[fromSibling.index, ...malformed]
		);
		// The parent's well-formed start still runs, so the frame was alive and only the source and shape stopped the rest.
		const valid = await inPage<number>('return test.start(args[0], args[1]);', frame, PROBE_VIEW);
		const ready = await inPage<unknown[]>(
			'return test.heard(args[0], args[1], 1, 15000);',
			frame,
			valid
		);
		const second = await inPage<number>('return test.start(args[0], args[1]);', frame, PROBE_VIEW);
		await new Promise((resolve) => setTimeout(resolve, 3_000));
		const afterSecond = await inPage<unknown[]>(
			'return test.heard(args[0], args[1], 0, 0);',
			frame,
			second
		);
		report('ignored', { fromSibling, ignored, ready, afterSecond });
		expect(fromSibling.sibling).toBe('posted');
		expect(ignored).toEqual([[], [], [], []]);
		expect(ready).toEqual([
			{ ready: { kind: 'loam.worker-view', ports: 2, tree: true, app: true } },
		]);
		// One worker view per frame.
		expect(afterSecond).toEqual([]);
	});

	it('P7-A3 (D153): no message a frame on the renderer path posts through invoke with a forged Origin or a raw IPC message runs a command', async () => {
		const ready = await inPage<{ origin: string; scripts: string[]; resources: string[] }>(
			'return test.probeReady(args[0]);',
			targets()
		);
		report('D153 probe frame', ready);
		// The frame runs under the renderer path's policy: an opaque origin, and only its scripts loaded.
		expect(ready.origin).toBe('null');
		const path = `${ORIGINS.sandbox}${FRAME_PATH}`;
		expect(ready.scripts).toEqual([
			`${path}bootstrap.js`,
			`${path}kit.js`,
			`${path}probe-frame.js`,
		]);
		for (const resource of ready.resources)
			expect(resource).toMatch(/\/sandbox\/renderer\/(bootstrap|kit|probe-frame)\.js$/);
		const first = await invoke('mount_open', { instance: 'fixture' });
		expect(first.ok).toBe(true);
		const posted = await inPage<{ found: Record<string, string> }>(
			"return test.ask(args[0], 'ipc');",
			targets()
		);
		report('D153 frame posts', posted);
		// The frame's own answers prove nothing; the handle counter is the oracle: nothing it posted ran `mount_open`.
		const second = await invoke('mount_open', { instance: 'fixture' });
		try {
			expect(second.ok).toBe(true);
			expect(Number(second.value)).toBe(Number(first.value) + 1);
		} finally {
			for (const handle of [first, second])
				if (handle.ok) await invoke('mount_close', { handle: Number(handle.value) });
		}
		expect(posted.found.invoke).not.toBe('answered');
	});
});
