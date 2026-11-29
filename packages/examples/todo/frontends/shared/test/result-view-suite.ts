// biome-ignore-all lint/performance/useDomNodeTextContent: innerText() here is Playwright's locator method, which reads the rendered text the tests assert

/**
 * @fileoverview Browser test for the todo example's MCP Apps `ui://todo/result-view` resource.
 *
 * Fetches the live `ui://todo/result-view` HTML and real `tools/call` results from the built
 * TypeScript backend over `/mcp`, mounts the document in `<iframe sandbox="allow-scripts" srcdoc>`
 * under MCP Apps' default CSP, drives the `postMessage` bridge (`ui/initialize`,
 * `ui/notifications/initialized`, `host-context-changed`, `tool-input`, `tool-result`), and
 * asserts success state, error state (code/message in summary + suggestion in body), theme preset
 * updates, zero `securitypolicyviolation` events and zero page errors.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { type Browser, chromium, type Frame, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BACKEND = fileURLToPath(
	new URL('../../../backends/typescript/dist/server.js', import.meta.url)
);

const RESULT_VIEW_URI = 'ui://todo/result-view';
const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
const MODERN_PROTOCOL = '2026-07-28';

/** MCP Apps default Content-Security-Policy (connect-src 'none', inline script/style only). */
const MCP_APPS_DEFAULT_CSP =
	"default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' data:; connect-src 'none'";

const MCP_META = {
	'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL,
	'io.modelcontextprotocol/clientCapabilities': {},
	'io.modelcontextprotocol/clientInfo': { name: 'todo-result-view-browser-test', version: '0' },
};

const HOST_HARNESS_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>MCP Apps Host Harness</title>
</head>
<body>
<div id="mount"></div>
<script>
window.__host = {
	received: [],
	initializedPromise: null,
	mount(html, theme) {
		const mount = document.getElementById('mount');
		mount.textContent = '';
		this.received = [];
		let resolveInitialized;
		this.initializedPromise = new Promise((resolve) => {
			resolveInitialized = resolve;
		});
		const iframe = document.createElement('iframe');
		iframe.id = 'view-frame';
		iframe.setAttribute('sandbox', 'allow-scripts');
		iframe.srcdoc = html;
		window.addEventListener('message', (event) => {
			if (event.source !== iframe.contentWindow) return;
			const message = event.data;
			if (!message || typeof message !== 'object') return;
			this.received.push(message);
			if (message.method === 'ui/initialize' && message.id !== undefined) {
				iframe.contentWindow.postMessage({
					jsonrpc: '2.0',
					id: message.id,
					result: {
						protocolVersion: '2026-01-26',
						hostInfo: { name: 'afd-test-host', version: '1.0.0' },
						hostCapabilities: {},
						hostContext: { theme, platform: 'web', displayMode: 'inline' },
					},
				}, '*');
			} else if (message.method === 'ui/notifications/initialized') {
				resolveInitialized(true);
			}
		});
		mount.appendChild(iframe);
		this.iframe = iframe;
	},
	sendNotification(method, params) {
		this.iframe.contentWindow.postMessage({ jsonrpc: '2.0', method, params }, '*');
	},
};
</script>
</body>
</html>`;

interface HostWindow {
	__cspViolations?: Array<{ blockedURI: string; violatedDirective: string }>;
	__host: {
		received: Array<{ method?: string; id?: unknown; params?: Record<string, unknown> }>;
		initializedPromise: Promise<boolean>;
		mount(html: string, theme: 'light' | 'dark'): void;
		sendNotification(method: string, params: Record<string, unknown>): void;
	};
}

function freePort(): Promise<number> {
	return new Promise((done, fail) => {
		const server = createNetServer();
		server.once('error', fail);
		server.listen(0, '127.0.0.1', () => {
			const address = server.address();
			server.close(() => done(typeof address === 'object' && address ? address.port : 0));
		});
	});
}

async function mcpPost(
	backendUrl: string,
	method: string,
	params: Record<string, unknown> = {}
): Promise<Record<string, unknown>> {
	const res = await fetch(`${backendUrl}/mcp`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Accept: 'application/json, text/event-stream',
			'MCP-Protocol-Version': MODERN_PROTOCOL,
			'Mcp-Method': method,
			...(typeof params.name === 'string'
				? { 'Mcp-Name': params.name }
				: typeof params.uri === 'string'
					? { 'Mcp-Name': params.uri }
					: {}),
		},
		body: JSON.stringify({
			jsonrpc: '2.0',
			id: 1,
			method,
			params: { ...params, _meta: MCP_META },
		}),
	});
	if (!res.ok) {
		throw new Error(`MCP ${method} failed with HTTP ${res.status}: ${await res.text()}`);
	}
	const text = await res.text();
	const data = /^data: (.*)$/m.exec(text)?.[1];
	const parsed = JSON.parse(data ?? text) as {
		result?: Record<string, unknown>;
		error?: { code: number; message: string };
	};
	if (parsed.error) {
		throw new Error(`MCP ${method} error ${parsed.error.code}: ${parsed.error.message}`);
	}
	return parsed.result ?? {};
}

/** Runs the strict-CSP Chromium suite against the built TypeScript todo backend's `ui://` view. */
export function describeResultView(): void {
	let browser: Browser;
	let backend: ChildProcess;
	let hostServer: Server;
	let backendUrl: string;
	let hostUrl: string;
	let viewHtml: string;

	beforeAll(async () => {
		if (!existsSync(BACKEND)) {
			throw new Error('Build the TypeScript backend first: pnpm --dir backends/typescript build');
		}

		hostServer = createHttpServer((_request, response) => {
			response.writeHead(200, {
				'Content-Type': 'text/html; charset=utf-8',
				'Content-Security-Policy': MCP_APPS_DEFAULT_CSP,
			});
			response.end(HOST_HARNESS_HTML);
		});
		const hostPort = await freePort();
		await new Promise<void>((ready) => hostServer.listen(hostPort, '127.0.0.1', ready));
		hostUrl = `http://127.0.0.1:${hostPort}/`;

		const backendPort = await freePort();
		backend = spawn(process.execPath, [BACKEND], {
			env: {
				...process.env,
				TRANSPORT: 'http',
				HOST: '127.0.0.1',
				PORT: String(backendPort),
				TODO_STORE_TYPE: 'memory',
				ALLOWED_ORIGINS: `http://127.0.0.1:${hostPort}`,
			},
			stdio: 'ignore',
		});
		backendUrl = `http://127.0.0.1:${backendPort}`;
		for (let attempt = 0; ; attempt++) {
			try {
				if ((await fetch(`${backendUrl}/health`)).ok) break;
			} catch {}
			if (attempt > 80) throw new Error('The backend did not start');
			await new Promise((wait) => setTimeout(wait, 125));
		}

		const readResult = await mcpPost(backendUrl, 'resources/read', { uri: RESULT_VIEW_URI });
		const contents = (readResult.contents ?? []) as Array<{
			uri: string;
			mimeType?: string;
			text?: string;
		}>;
		expect(contents).toHaveLength(1);
		expect(contents[0]?.mimeType).toBe(MCP_APP_MIME_TYPE);
		viewHtml = contents[0]?.text ?? '';
		expect(viewHtml.length).toBeGreaterThan(10_000);

		browser = await chromium.launch();
	});

	afterAll(async () => {
		await browser?.close();
		backend?.kill();
		await new Promise((done) => hostServer?.close(() => done(undefined)));
	});

	async function openHarness(theme: 'light' | 'dark'): Promise<{
		page: Page;
		frame: Frame;
		pageErrors: string[];
		consoleErrors: string[];
		collectCspViolations(): Promise<Array<{ blockedURI: string; violatedDirective: string }>>;
	}> {
		const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
		const page = await context.newPage();
		const pageErrors: string[] = [];
		const consoleErrors: string[] = [];

		// Runs before any script in both the host page and the sandboxed srcdoc iframe.
		await page.addInitScript(() => {
			const list: Array<{ blockedURI: string; violatedDirective: string }> = [];
			(globalThis as unknown as HostWindow).__cspViolations = list;
			document.addEventListener('securitypolicyviolation', (event) => {
				list.push({
					blockedURI: event.blockedURI,
					violatedDirective: event.violatedDirective,
				});
			});
		});

		page.on('pageerror', (error) => {
			pageErrors.push(error.message);
		});
		page.on('console', (message) => {
			if (message.type() === 'error') {
				consoleErrors.push(message.text());
			}
		});

		await page.goto(hostUrl);
		await page.evaluate(
			({ html, initialTheme }) => {
				(globalThis as unknown as HostWindow).__host.mount(html, initialTheme);
			},
			{ html: viewHtml, initialTheme: theme }
		);

		await page.evaluate(() => (globalThis as unknown as HostWindow).__host.initializedPromise);

		const frame = page.frames().find((candidate) => candidate !== page.mainFrame());
		if (!frame) throw new Error('Expected sandboxed srcdoc child frame');

		return {
			page,
			frame,
			pageErrors,
			consoleErrors,
			async collectCspViolations() {
				const hostViolations = await page.evaluate(
					() => (globalThis as unknown as HostWindow).__cspViolations ?? []
				);
				const frameViolations = await frame.evaluate(
					() => (globalThis as unknown as HostWindow).__cspViolations ?? []
				);
				return [...hostViolations, ...frameViolations];
			},
		};
	}

	describe('todo MCP Apps ui:// result view', () => {
		it('renders a live todo-list success result and applies hostContext.theme under strict CSP', async () => {
			await mcpPost(backendUrl, 'tools/call', {
				name: 'todo-create',
				arguments: { title: 'Water the seedlings', priority: 'high' },
			});
			await mcpPost(backendUrl, 'tools/call', {
				name: 'todo-create',
				arguments: { title: 'Label the seed packets', priority: 'low' },
			});
			const callResult = await mcpPost(backendUrl, 'tools/call', {
				name: 'todo-list',
				arguments: {},
			});

			const harness = await openHarness('dark');
			try {
				// Handshake completed with ui/initialize followed by ui/notifications/initialized.
				const methods = await harness.page.evaluate(() =>
					(globalThis as unknown as HostWindow).__host.received.map((entry) => entry.method)
				);
				expect(methods).toContain('ui/initialize');
				expect(methods).toContain('ui/notifications/initialized');

				// Theme preset applied from ui/initialize hostContext.theme and runtime sheet adopted.
				await expect
					.poll(() =>
						harness.frame.evaluate(() => ({
							preset: document.documentElement.getAttribute('data-violet-theme'),
							sheets: document.adoptedStyleSheets.length,
							defined: customElements.get('violet-tool-result-card') !== undefined,
						}))
					)
					.toEqual({ preset: 'dark', sheets: 1, defined: true });

				// tool-input transitions card to executing.
				await harness.page.evaluate(() => {
					(globalThis as unknown as HostWindow).__host.sendNotification(
						'ui/notifications/tool-input',
						{ arguments: {} }
					);
				});
				await expect
					.poll(() => harness.frame.locator('violet-tool-result-card').getAttribute('state'))
					.toBe('executing');

				// tool-result transitions card to output-available and renders the todos.
				await harness.page.evaluate((payload) => {
					(globalThis as unknown as HostWindow).__host.sendNotification(
						'ui/notifications/tool-result',
						payload
					);
				}, callResult);

				const card = harness.frame.locator('violet-tool-result-card');
				await expect.poll(() => card.getAttribute('state')).toBe('output-available');
				await expect.poll(() => card.getAttribute('expanded')).not.toBeNull();
				await expect.poll(() => card.locator('[slot="summary"]').innerText()).toContain('2 todos');
				await expect.poll(() => card.innerText()).toContain('Water the seedlings');
				await expect.poll(() => card.innerText()).toContain('Label the seed packets');

				// host-context-changed updates data-violet-theme via applyVioletThemePreset.
				await harness.page.evaluate(() => {
					(globalThis as unknown as HostWindow).__host.sendNotification(
						'ui/notifications/host-context-changed',
						{ theme: 'light' }
					);
				});
				await expect
					.poll(() =>
						harness.frame.evaluate(() => document.documentElement.getAttribute('data-violet-theme'))
					)
					.toBe('light');

				// Verify a subsequent tool-input transitions a reused view back to executing.
				await harness.page.evaluate(() => {
					(globalThis as unknown as HostWindow).__host.sendNotification(
						'ui/notifications/tool-input',
						{ arguments: { completed: false } }
					);
				});
				await expect.poll(() => card.getAttribute('state')).toBe('executing');
				await expect.poll(() => card.locator('[slot="summary"]').innerText()).toContain('pending');

				// Verify the built-in theme loaded into the adopted stylesheet with zero CSP/page errors.
				await expect
					.poll(() =>
						harness.frame.evaluate(() => (document.adoptedStyleSheets[0]?.cssRules.length ?? 0) > 0)
					)
					.toBe(true);
				expect(await harness.collectCspViolations()).toEqual([]);
				expect(harness.pageErrors).toEqual([]);
				expect(harness.consoleErrors).toEqual([]);
			} finally {
				await harness.page.context().close();
			}
		});

		it('renders a live CommandResult error with code/message in summary and suggestion in body under strict CSP', async () => {
			const errorCallResult = await mcpPost(backendUrl, 'tools/call', {
				name: 'todo-get',
				arguments: { id: 'todo-does-not-exist' },
			});
			const structuredError = (
				errorCallResult.structuredContent as {
					error?: { code?: string; message?: string; suggestion?: string };
				}
			)?.error;
			expect(structuredError?.code).toBe('NOT_FOUND');
			expect(structuredError?.message).toBeTruthy();
			expect(structuredError?.suggestion).toBeTruthy();

			const harness = await openHarness('light');
			try {
				await harness.page.evaluate(() => {
					(globalThis as unknown as HostWindow).__host.sendNotification(
						'ui/notifications/tool-input',
						{ arguments: { id: 'todo-does-not-exist' } }
					);
				});
				await harness.page.evaluate((payload) => {
					(globalThis as unknown as HostWindow).__host.sendNotification(
						'ui/notifications/tool-result',
						payload
					);
				}, errorCallResult);

				const card = harness.frame.locator('violet-tool-result-card');
				await expect.poll(() => card.getAttribute('state')).toBe('output-error');
				await expect.poll(() => card.getAttribute('expanded')).not.toBeNull();
				await expect
					.poll(() => card.locator('[slot="summary"]').innerText())
					.toBe(`${structuredError?.code}: ${structuredError?.message}`);
				await expect
					.poll(() => card.locator('.result-suggestion').innerText())
					.toBe(`Suggestion: ${structuredError?.suggestion}`);
				await expect
					.poll(() =>
						harness.frame.evaluate(() => document.documentElement.getAttribute('data-violet-theme'))
					)
					.toBe('light');

				expect(await harness.collectCspViolations()).toEqual([]);
				expect(harness.pageErrors).toEqual([]);
				expect(harness.consoleErrors).toEqual([]);
			} finally {
				await harness.page.context().close();
			}
		});

		it("enforces connect-src 'none' inside the sandboxed srcdoc iframe", async () => {
			const harness = await openHarness('light');
			try {
				expect(await harness.collectCspViolations()).toEqual([]);
				await harness.frame.evaluate(async () => {
					await fetch('https://example.invalid/blocked').catch(() => {});
				});
				await expect
					.poll(async () =>
						(await harness.collectCspViolations()).map((entry) => entry.violatedDirective)
					)
					.toContain('connect-src');
			} finally {
				await harness.page.context().close();
			}
		});
	});
}
