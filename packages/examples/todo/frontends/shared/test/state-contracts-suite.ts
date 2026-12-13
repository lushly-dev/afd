/**
 * @fileoverview Controls phase C6 Chromium suite (#4227): binds every `control` entry in
 * `@lushly-dev/violet-elements/state-contracts.json` to a mounted element with `bindControl`,
 * writes a value of its declared `kind` through a `ControlRegistry`, reads it back and restores it.
 */

import { createServer as createNetServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { type Browser, chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { HarnessResult } from './state-contracts-harness.ts';

interface ViteServerLike {
	listen(): Promise<ViteServerLike>;
	close(): Promise<void>;
	resolvedUrls?: { local: string[] } | null;
}

export type CreateViteServer = (config: {
	root: string;
	configFile: false;
	logLevel: 'silent' | 'warn';
	server: { host: string; port: number; strictPort: boolean };
	optimizeDeps: { noDiscovery: boolean; include: string[] };
	plugins: Array<{
		name: string;
		configureServer(server: {
			middlewares: {
				use(
					handler: (
						req: { url?: string },
						res: {
							setHeader(name: string, value: string): void;
							end(body: string): void;
						},
						next: () => void
					) => void
				): void;
			};
		}): void;
	}>;
}) => Promise<ViteServerLike>;

const SHARED_ROOT = fileURLToPath(new URL('..', import.meta.url));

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

/** Runs the C6 `state-contracts.json` + `bindControl` verification suite in Chromium. */
export function describeStateContracts(createServer: CreateViteServer): void {
	let browser: Browser;
	let server: ViteServerLike;
	let pageUrl: string;

	beforeAll(async () => {
		const port = await freePort();
		server = await createServer({
			root: SHARED_ROOT,
			configFile: false,
			logLevel: 'warn',
			server: { host: '127.0.0.1', port, strictPort: true },
			optimizeDeps: { noDiscovery: true, include: [] },
			plugins: [
				{
					name: 'state-contracts-harness-html',
					configureServer(vite) {
						vite.middlewares.use((req, res, next) => {
							if (req.url === '/' || req.url === '/index.html') {
								res.setHeader('Content-Type', 'text/html; charset=utf-8');
								res.end(
									'<!doctype html><html><body><script type="module" src="/test/state-contracts-harness.ts"></script></body></html>\n'
								);
								return;
							}
							next();
						});
					},
				},
			],
		});
		await server.listen();
		pageUrl = server.resolvedUrls?.local[0] ?? `http://127.0.0.1:${port}/`;
		browser = await chromium.launch();
	});

	afterAll(async () => {
		await browser?.close();
		await server?.close();
	});

	describe('violet-elements state-contracts.json with bindControl', () => {
		it('binds every control entry, writes a value of its kind, reads it back and restores it', async () => {
			const context = await browser.newContext();
			const page = await context.newPage();
			const pageErrors: string[] = [];
			const consoleErrors: string[] = [];
			page.on('pageerror', (error) => pageErrors.push(error.message));
			page.on('console', (message) => {
				if (message.type() === 'error') consoleErrors.push(message.text());
			});

			try {
				await page.goto(pageUrl);
				await page.waitForFunction(
					() => typeof window.__runStateContractsHarness === 'function',
					undefined,
					{ timeout: 15_000 }
				);
				const result = await page.evaluate(async () => {
					const run = window.__runStateContractsHarness;
					if (!run) throw new Error('State contracts harness did not load');
					return (await run()) as HarnessResult;
				});

				expect(pageErrors).toEqual([]);
				expect(consoleErrors).toEqual([]);
				expect(result.contractVersion).toBe(1);
				expect(result.contractLibrary).toBe('violet-elements');
				expect(result.fixtureTags).toEqual(result.declaredControlTags);
				expect(result.checks.length).toBeGreaterThanOrEqual(14);

				for (const check of result.checks) {
					expect(check.label.length, `${check.tag} label`).toBeGreaterThan(0);
					expect(
						check.setSuccess,
						`${check.tag} control-set${check.setError ? `: ${check.setError}` : ''}`
					).toBe(true);
					expect(check.readBackValue, `${check.tag} read-back`).toEqual(check.writtenValue);
					expect(check.revChanged, `${check.tag} rev bumped`).toBe(true);
					expect(check.eventCountOnSet, `${check.tag} dispatched declared event on set`).toBe(1);
					expect(
						check.restoreSuccess,
						`${check.tag} control-restore${check.restoreError ? `: ${check.restoreError}` : ''}`
					).toBe(true);
					expect(
						check.eventCountOnRestore,
						`${check.tag} dispatched declared event on restore`
					).toBe(1);
					expect(check.restoredValue, `${check.tag} restored value`).toEqual(check.initialValue);
				}

				expect(result.tagBinding.boundCount).toBe(result.declaredControlTags.length + 3);
				expect(result.tagBinding.multiListboxKind).toBe('choices');
				expect(result.tagBinding.multiListboxSetOk).toBe(true);
				expect(result.tagBinding.multiListboxReadBack).toEqual(['low', 'high']);
				expect(result.tagBinding.multiListboxRestored).toEqual([]);
				expect(result.tagBinding.passwordSecretBeforeToggle).toBe(true);
				expect(result.tagBinding.passwordSecretAfterToggle).toBe(true);
				expect(result.tagBinding.passwordSetForbidden).toBe(true);
				expect(result.tagBinding.emailFormat).toBe('email');
				expect(result.tagBinding.emailInvalidRejected).toBe(true);
			} finally {
				await context.close();
			}
		});
	});
}
