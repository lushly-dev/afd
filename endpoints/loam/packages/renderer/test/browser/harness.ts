/**
 * The renderer frame in a real engine (P7-A2): a shell origin (`http://127.0.0.1`) and a sandbox origin
 * (`http://localhost`) served by the test, the built `dist/sandbox/renderer/` on the sandbox origin under 3.2's header
 * policy, and an `<iframe sandbox="allow-scripts">` in the shell's page started as 3.3 says. The worker view is a
 * relay: it forwards what the page sends on the app port to the tree port, and what the renderer answers back, so a
 * test writes batches from Node and reads the renderer's answers in order. The frame's own DOM is read through
 * Playwright, which reaches a cross-origin frame without opening it to the shell.
 *
 * The policy is written here as 3.2 gives it: this package sits below `@lushly-dev/loam-deployment`, whose
 * `rendererFramePolicy` the web suite's P7-A3 serves (`web/test/browser/renderer.test.ts`).
 */

import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Browser, chromium, type Frame, firefox, type Page, webkit } from 'playwright';
import type { RendererHostContext } from '../../src/protocol.js';

export type Engine = 'chromium' | 'firefox' | 'webkit';

/** The engine this run launches: `LOAM_ENGINE`, or Chromium when it is unset. */
export const ENGINE: Engine = (() => {
	const named = process.env.LOAM_ENGINE ?? 'chromium';
	if (named === 'chromium' || named === 'firefox' || named === 'webkit') return named;
	throw new Error(`LOAM_ENGINE is "${named}"; it must be chromium, firefox or webkit`);
})();

export function launch(): Promise<Browser> {
	return { chromium, firefox, webkit }[ENGINE].launch();
}

const FRAME_DIR = fileURLToPath(new URL('../../dist/sandbox/renderer/', import.meta.url));
const FRAME_PATH = '/sandbox/renderer/';

/** 3.2's policy, for `sandboxOrigin`'s renderer path framed by `shellOrigin`. */
export function framePolicy(sandboxOrigin: string, shellOrigin: string): string {
	return `default-src 'none'; script-src ${sandboxOrigin}${FRAME_PATH}; worker-src blob:; connect-src 'none'; img-src data:; font-src data:; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors ${shellOrigin}`;
}

export interface Origins {
	shell: string;
	sandbox: string;
	/** Paths a server was asked for that it does not serve: anything here is a request nothing should make. */
	stray: string[];
	close(): Promise<void>;
}

function listen(handler: Parameters<typeof createServer>[1]): Promise<Server> {
	return new Promise((done) => {
		const server = createServer(handler);
		server.listen(0, '127.0.0.1', () => done(server));
	});
}

/** The two origins: the shell's page with `frame-src` naming the sandbox, and the built frame on the sandbox. */
export async function serveOrigins(): Promise<Origins> {
	const stray: string[] = [];
	let shellOrigin = '';
	let sandboxOrigin = '';
	const shell = await listen((request, response) => {
		if (request.url !== '/') {
			// The shell document's own icon, which Firefox asks for; never the frame's.
			if (request.url !== '/favicon.ico') stray.push(`shell ${request.url}`);
			response.writeHead(404).end();
			return;
		}
		response.writeHead(200, {
			'content-type': 'text/html; charset=utf-8',
			'content-security-policy': `frame-src ${sandboxOrigin}`,
		});
		response.end(
			'<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Shell</title></head><body><button id="shell-button">Shell</button></body></html>'
		);
	});
	const sandbox = await listen(async (request, response) => {
		const path = new URL(request.url ?? '/', 'http://x').pathname;
		const name = path.startsWith(FRAME_PATH) ? path.slice(FRAME_PATH.length) : '';
		if (!/^(index\.html|bootstrap\.js|kit\.js)$/.test(name)) {
			stray.push(`sandbox ${path}`);
			response.writeHead(404).end();
			return;
		}
		response.writeHead(200, {
			'content-type':
				extname(name) === '.html' ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8',
			'content-security-policy': framePolicy(sandboxOrigin, shellOrigin),
		});
		response.end(await readFile(`${FRAME_DIR}${name}`));
	});
	shellOrigin = `http://127.0.0.1:${(shell.address() as AddressInfo).port}`;
	sandboxOrigin = `http://localhost:${(sandbox.address() as AddressInfo).port}`;
	const close = (server: Server) =>
		new Promise<void>((done) => {
			server.close(() => done());
			server.closeAllConnections();
		});
	return {
		shell: shellOrigin,
		sandbox: sandboxOrigin,
		stray,
		close: async () => {
			await close(shell);
			await close(sandbox);
		},
	};
}

/**
 * The relay worker view: on its handoff it answers `{ ready }` on the app port with what it was given, forwards
 * each item of `{ post }` to the tree port in one task (after waiting for the start of a second when `atSecond`),
 * and forwards everything the renderer says as `{ renderer }`. `{ probe }` answers what the worker can see.
 */
export const RELAY = `
self.onmessage = (event) => {
	const [tree, app] = event.ports;
	tree.onmessage = (message) => app.postMessage({ renderer: message.data });
	app.onmessage = (message) => {
		const data = message.data;
		if (data.post) {
			const send = () => { for (const item of data.post) tree.postMessage(item); };
			if (data.atSecond) setTimeout(send, 1005 - (Date.now() % 1000));
			else send();
		}
		if (data.probe) app.postMessage({ probe: { RTCPeerConnection: typeof RTCPeerConnection } });
	};
	app.postMessage({ ready: { kind: event.data.kind, ports: event.ports.length, context: event.data.context, own: typeof self.onmessage } });
};
`;

/** Violet's light preset as `dev.loam/tokens` carries it: `color.focus.ring` as `--violet-color-focus-ring`. */
export async function lightTokens(): Promise<Record<string, string>> {
	const file = fileURLToPath(
		import.meta.resolve('@lushly-dev/violet-elements/tokens/violet-theme.export.json')
	);
	const theme = JSON.parse(await readFile(file, 'utf8')) as {
		presets: Record<string, Array<{ id: string; value: string }>>;
	};
	return Object.fromEntries(
		(theme.presets.light ?? []).map(({ id, value }) => [
			`--violet-${id.replaceAll('.', '-')}`,
			value,
		])
	);
}

/** One message the shell's page heard on the app port, in order. */
export type Heard =
	| { ready: { kind: string; ports: number; context: unknown; own: string } }
	| { renderer: unknown[] }
	| { probe: Record<string, string> };

export interface RendererPage {
	page: Page;
	frame: Frame;
	/** Posts items to the tree port through the relay, in one task; `atSecond` waits for the next second's start. */
	post(items: unknown[], atSecond?: boolean): Promise<void>;
	/** Everything heard so far, in order. */
	heard(): Promise<Heard[]>;
	/** The renderer's messages so far. */
	answers(): Promise<unknown[][]>;
	close(): Promise<void>;
}

/** Opens the shell's page, makes the renderer frame and starts `code` in it with `context`. */
export async function openRenderer(
	browser: Browser,
	origins: Origins,
	options: { code?: string; context?: RendererHostContext } = {}
): Promise<RendererPage> {
	const context = await browser.newContext();
	const page = await context.newPage();
	await page.goto(`${origins.shell}/`);
	await page.evaluate(
		async ({ src, code, start }) => {
			const heard: unknown[] = [];
			const times: number[] = [];
			const app = new MessageChannel();
			app.port1.onmessage = (event) => {
				heard.push(event.data);
				times.push(performance.now());
			};
			const frame = document.createElement('iframe');
			frame.setAttribute('sandbox', 'allow-scripts');
			frame.title = 'Worker view';
			frame.style.cssText = 'width: 800px; height: 1200px; border: 0';
			const loaded = new Promise((done) => frame.addEventListener('load', done, { once: true }));
			frame.src = src;
			document.body.append(frame);
			await loaded;
			(window as unknown as { loamRenderer: unknown }).loamRenderer = {
				heard,
				times,
				app: app.port1,
				frame,
			};
			(window as unknown as { startedAt: number }).startedAt = performance.now();
			frame.contentWindow?.postMessage({ kind: 'loam.worker-view', code, context: start }, '*', [
				app.port2,
			]);
		},
		{
			src: `${origins.sandbox}${FRAME_PATH}index.html`,
			code: options.code ?? RELAY,
			start: options.context ?? { theme: 'light' },
		}
	);
	if (!options.code)
		await page.waitForFunction(
			() =>
				(window as unknown as { loamRenderer: { heard: unknown[] } }).loamRenderer.heard.length > 0,
			null,
			{ timeout: 15_000 }
		);
	const frame = page.frames().find((each) => each.url().startsWith(origins.sandbox));
	if (!frame) throw new Error('No renderer frame');
	const heard = () =>
		page.evaluate(
			() => (window as unknown as { loamRenderer: { heard: Heard[] } }).loamRenderer.heard
		);
	return {
		page,
		frame,
		post: (items, atSecond = false) =>
			page.evaluate(
				({ items, atSecond }) =>
					(
						window as unknown as { loamRenderer: { app: MessagePort } }
					).loamRenderer.app.postMessage({
						post: items,
						atSecond,
					}),
				{ items, atSecond }
			),
		heard,
		answers: async () =>
			(await heard()).flatMap((item) => ('renderer' in item ? [item.renderer] : [])),
		close: () => context.close(),
	};
}

/**
 * Builds operations as an author's code would, with ids from `first` (1 unless given): `el` creates an element with
 * attributes and children, `text` a text node.
 */
export class Ops {
	readonly ops: unknown[] = [];
	private next: number;
	constructor(first = 1) {
		this.next = first;
	}
	el(
		tag: string,
		attributes: Record<string, string> = {},
		...children: Array<number | string>
	): number {
		const id = this.next++;
		this.ops.push(['c', id, tag]);
		for (const [name, value] of Object.entries(attributes)) this.ops.push(['a', id, name, value]);
		for (const child of children)
			this.ops.push(['i', id, typeof child === 'string' ? this.text(child) : child, null]);
		return id;
	}
	text(value: string): number {
		const id = this.next++;
		this.ops.push(['t', id, value]);
		return id;
	}
	push(...ops: unknown[]): this {
		this.ops.push(...ops);
		return this;
	}
	/** Every op so far as one batch with `seq`, and the ops cleared. */
	batch(seq: number): { seq: number; ops: unknown[] } {
		return { seq, ops: this.ops.splice(0) };
	}
}
