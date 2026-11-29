/**
 * @fileoverview Browser + axe-core WCAG 2.2 AA accessibility and interactive command-dispatch
 * tests for `health-dashboard-main` across `light`, `dark`, and `high-contrast` Loam themes.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Browser, chromium, type Page } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BROWSER_DIR = fileURLToPath(new URL('.', import.meta.url));
const DASHBOARD_REPORTS_DIR = fileURLToPath(
	new URL('../../../../../health-dashboard/fixtures/reports', import.meta.url)
);
const DASHBOARD_INVALID_DIR = fileURLToPath(
	new URL('../../../../../health-dashboard/fixtures/invalid', import.meta.url)
);

const axeSource = readFileSync(
	createRequire(import.meta.url).resolve('axe-core/axe.min.js'),
	'utf8'
);

interface AxeViolation {
	id: string;
	impact: string | null;
	help: string;
	nodes: { target: string[] }[];
}

const THEMES = ['light', 'dark', 'high-contrast'] as const;

let server: ViteDevServer;
let origin: string;
let browser: Browser;

beforeAll(async () => {
	server = await createServer({
		root: BROWSER_DIR,
		configFile: false,
		server: { host: '127.0.0.1', port: 0, strictPort: false, fs: { strict: false } },
		optimizeDeps: { noDiscovery: true },
		resolve: { preserveSymlinks: false },
	});
	await server.listen();
	const address = server.httpServer?.address();
	if (!address || typeof address === 'string') {
		throw new Error('Failed to start Vite server for Health browser tests');
	}
	origin = `http://127.0.0.1:${address.port}`;
	browser = await chromium.launch();
});

afterAll(async () => {
	await browser?.close();
	await server?.close();
});

async function openTheme(theme: (typeof THEMES)[number]) {
	const context = await browser.newContext({
		viewport: { width: 1280, height: 900 },
		colorScheme: theme === 'dark' ? 'dark' : 'light',
	});
	const page = await context.newPage();
	const errors: string[] = [];
	page.on('pageerror', (error) => errors.push(error.message));
	page.on('console', (message) => {
		if (message.type() === 'error') errors.push(message.text());
	});
	await page.goto(`${origin}/index.html?theme=${theme}`);
	try {
		await page.waitForSelector('html[data-ready="true"]', { timeout: 8_000 });
		await page.waitForFunction(
			() => {
				const el = document.querySelector('health-dashboard-main');
				return Boolean(el?.shadowRoot?.querySelector('h1'));
			},
			undefined,
			{ timeout: 8_000 }
		);
	} catch (cause) {
		throw new Error(`Harness failed to mount (${theme}): ${errors.join(' | ') || String(cause)}`);
	}
	return { context, page, errors };
}

async function runAxe(page: Page): Promise<AxeViolation[]> {
	await page.evaluate(axeSource);
	return page.evaluate(async () => {
		const runner = (
			window as unknown as {
				axe: {
					run: (context: Document, options: object) => Promise<{ violations: AxeViolation[] }>;
				};
			}
		).axe;
		const result = await runner.run(document, {
			runOnly: {
				type: 'tag',
				values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'],
			},
		});
		return result.violations.map(({ id, impact, help, nodes }) => ({
			id,
			impact,
			help,
			nodes: nodes.map((node) => ({ target: node.target })),
		}));
	});
}

describe('P5-B9: health-dashboard-main browser accessibility and AFD command wiring', () => {
	it.each(THEMES)('passes axe with zero violations when empty in %s theme', async (theme) => {
		const { context, page, errors } = await openTheme(theme);
		try {
			expect(errors).toEqual([]);
			expect(await runAxe(page)).toEqual([]);
		} finally {
			await context.close();
		}
	});

	it.each(THEMES)(
		'imports reports, inspects verdicts and measures, surfaces errors, removes reports, and passes axe in %s theme',
		async (theme) => {
			const { context, page, errors } = await openTheme(theme);
			try {
				const mixedJson = readFileSync(
					join(DASHBOARD_REPORTS_DIR, 'mixed-status.report.json'),
					'utf8'
				);
				const measuresJson = readFileSync(
					join(DASHBOARD_REPORTS_DIR, 'with-measures.report.json'),
					'utf8'
				);
				const badVerdictJson = readFileSync(
					join(DASHBOARD_INVALID_DIR, 'verdict-mismatch.json'),
					'utf8'
				);

				// Import mixed-status report via the UI payload action (dispatches health-report-import).
				await page.evaluate(
					async ({ payload, source }) => {
						const el = document.querySelector('health-dashboard-main') as unknown as {
							setSourceInput(v: string): void;
							setPayloadInput(v: string): void;
							importFromText(): Promise<void>;
						};
						el.setSourceInput(source);
						el.setPayloadInput(payload);
						await el.importFromText();
					},
					{ payload: mixedJson, source: 'mixed-status.report.json' }
				);

				await page.waitForFunction(() => {
					const el = document.querySelector('health-dashboard-main');
					return Boolean(el?.shadowRoot?.querySelector('table.outcomes-table tbody tr'));
				});
				expect(await runAxe(page)).toEqual([]);

				// Toggle privacy off, import with-measures report, and verify measures table renders + axe clean.
				await page.evaluate(
					async ({ payload, source }) => {
						const el = document.querySelector('health-dashboard-main') as unknown as {
							setStripPaths(v: boolean): void;
							setSourceInput(v: string): void;
							setPayloadInput(v: string): void;
							importFromText(): Promise<void>;
						};
						el.setStripPaths(false);
						el.setSourceInput(source);
						el.setPayloadInput(payload);
						await el.importFromText();
					},
					{ payload: measuresJson, source: 'with-measures.report.json' }
				);

				await page.waitForFunction(() => {
					const el = document.querySelector('health-dashboard-main');
					return Boolean(el?.shadowRoot?.querySelector('table.measures-table tbody tr'));
				});
				expect(await runAxe(page)).toEqual([]);

				// Submit a mismatched-verdict report and verify error banner renders + axe stays clean.
				await page.evaluate(
					async ({ payload, source }) => {
						const el = document.querySelector('health-dashboard-main') as unknown as {
							setSourceInput(v: string): void;
							setPayloadInput(v: string): void;
							importFromText(): Promise<void>;
						};
						el.setSourceInput(source);
						el.setPayloadInput(payload);
						await el.importFromText();
					},
					{ payload: badVerdictJson, source: 'verdict-mismatch.json' }
				);

				await page.waitForFunction(() => {
					const el = document.querySelector('health-dashboard-main');
					const alert = el?.shadowRoot?.querySelector('.error-banner')?.textContent?.trim() ?? '';
					return alert.length > 0;
				});
				expect(await runAxe(page)).toEqual([]);

				// Remove the active report via the Remove button (dispatches health-report-remove).
				await page.evaluate(() => {
					const el = document.querySelector('health-dashboard-main');
					const btn = el?.shadowRoot?.querySelector<HTMLElement>('.remove-selected');
					btn?.click();
				});
				await page.waitForFunction(() => {
					const el = document.querySelector('health-dashboard-main');
					return (el?.shadowRoot?.querySelectorAll('.report-item').length ?? 0) === 1;
				});
				expect(await runAxe(page)).toEqual([]);

				// Confirm every expected AFD command was invoked through context.client.
				const calledCommands = await page.evaluate(() =>
					(window as unknown as { __healthCalls: Array<{ name: string }> }).__healthCalls.map(
						(entry) => entry.name
					)
				);
				expect(calledCommands).toContain('health-report-list');
				expect(calledCommands).toContain('health-report-import');
				expect(calledCommands).toContain('health-report-get');
				expect(calledCommands).toContain('health-verdict-get');
				expect(calledCommands).toContain('health-report-remove');
				expect(errors).toEqual([]);
			} finally {
				await context.close();
			}
		}
	);

	it('drives actual rendered Violet UI controls end-to-end (import, switch, filter/sort, clear filters, inspect, a11y attributes)', async () => {
		const { context, page, errors } = await openTheme('light');
		try {
			const mixedJson = readFileSync(
				join(DASHBOARD_REPORTS_DIR, 'mixed-status.report.json'),
				'utf8'
			);
			const repoJson = readFileSync(
				join(DASHBOARD_REPORTS_DIR, 'unit-in-repository.report.json'),
				'utf8'
			);

			// Live regions remain in the DOM (visually hidden, not display:none) while empty.
			const emptyLiveDisplay = await page.evaluate(() => {
				const root = document.querySelector('health-dashboard-main')?.shadowRoot;
				const status = root?.querySelector('.status-banner');
				const alert = root?.querySelector('.error-banner');
				return {
					statusPresent: Boolean(status),
					alertPresent: Boolean(alert),
					statusDisplay: status ? getComputedStyle(status).display : null,
					alertDisplay: alert ? getComputedStyle(alert).display : null,
				};
			});
			expect(emptyLiveDisplay.statusPresent).toBe(true);
			expect(emptyLiveDisplay.alertPresent).toBe(true);
			expect(emptyLiveDisplay.statusDisplay).not.toBe('none');
			expect(emptyLiveDisplay.alertDisplay).not.toBe('none');

			// Fill violet-text-field + violet-text-area and click violet-button.import-button.
			const sourceInput = page.locator(
				'health-dashboard-main violet-text-field.source-input input'
			);
			const payloadArea = page.locator(
				'health-dashboard-main violet-text-area.payload-input textarea'
			);
			const importButton = page.locator('health-dashboard-main violet-button.import-button');
			await sourceInput.fill('mixed-status.report.json');
			await payloadArea.fill(mixedJson);
			await importButton.click();

			await page.waitForFunction(() => {
				const el = document.querySelector('health-dashboard-main');
				return Boolean(el?.shadowRoot?.querySelector('table.outcomes-table tbody tr'));
			});

			// Toggle violet-switch.privacy-toggle off, then import unit-in-repository.report.json via UI.
			const privacySwitch = page.locator('health-dashboard-main violet-switch.privacy-toggle');
			await privacySwitch.click();
			await sourceInput.fill('unit-in-repository.report.json');
			await payloadArea.fill(repoJson);
			await importButton.click();

			await page.waitForFunction(() => {
				const el = document.querySelector('health-dashboard-main');
				return (el?.shadowRoot?.querySelectorAll('.report-item').length ?? 0) === 2;
			});

			// Verify non-color selection state, aria-current, aria-pressed, distinct button labels, and path badges.
			const listState = await page.evaluate(() => {
				const root = document.querySelector('health-dashboard-main')?.shadowRoot;
				const items = Array.from(root?.querySelectorAll('.report-item') ?? []);
				return items.map((item) => {
					const inspect = item.querySelector('violet-button.inspect-report');
					const remove = item.querySelector('violet-button.remove-report');
					const inspectButton = inspect?.shadowRoot?.querySelector('button');
					const removeButton = remove?.shadowRoot?.querySelector('button');
					const badges = Array.from(item.querySelectorAll('violet-badge')).map((b) =>
						b.textContent?.trim()
					);
					return {
						selected: item.getAttribute('data-selected'),
						ariaCurrent: item.getAttribute('aria-current'),
						inspectLabel: inspectButton?.getAttribute('aria-label'),
						inspectPressed: inspectButton?.getAttribute('aria-pressed'),
						removeLabel: removeButton?.getAttribute('aria-label'),
						badges,
					};
				});
			});
			expect(listState).toHaveLength(2);
			expect(listState[0]).toMatchObject({
				selected: 'true',
				ariaCurrent: 'true',
				inspectLabel: 'Inspect unit-in-repository.report.json',
				inspectPressed: 'true',
				removeLabel: 'Remove unit-in-repository.report.json',
			});
			expect(listState[0]?.badges).toContain('Local paths present');
			expect(listState[1]).toMatchObject({
				selected: 'false',
				ariaCurrent: null,
				inspectLabel: 'Inspect mixed-status.report.json',
				inspectPressed: 'false',
				removeLabel: 'Remove mixed-status.report.json',
			});
			expect(listState[1]?.badges).toContain('Paths stripped');

			// Click Inspect on the second report via its real accessible button role & name.
			expect(
				await page
					.getByRole('button', { name: 'Remove mixed-status.report.json', exact: true })
					.count()
			).toBe(1);
			await page
				.getByRole('button', { name: 'Inspect mixed-status.report.json', exact: true })
				.click();
			await page.waitForFunction(() => {
				const root = document.querySelector('health-dashboard-main')?.shadowRoot;
				return (
					root?.querySelector('#detail-heading')?.textContent?.trim() === 'mixed-status.report.json'
				);
			});

			// Drive violet-select filter/sort controls directly and trigger empty match -> Clear filters.
			await page.evaluate(() => {
				const root = document.querySelector('health-dashboard-main')?.shadowRoot;
				const statusSelect = root?.querySelector<HTMLElement & { value: string }>(
					'violet-select.filter-status'
				);
				if (statusSelect) {
					statusSelect.value = 'warn';
					statusSelect.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
				}
				const targetSelect = root?.querySelector<HTMLElement & { value: string }>(
					'violet-select.filter-target'
				);
				if (targetSelect) {
					targetSelect.value = 'api-service';
					targetSelect.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
				}
				const sortSelect = root?.querySelector<HTMLElement & { value: string }>(
					'violet-select.sort-outcomes'
				);
				if (sortSelect) {
					sortSelect.value = 'status';
					sortSelect.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
				}
			});

			// No warn outcomes exist on api-service -> Clear filters button appears.
			const clearFilters = page.locator('health-dashboard-main violet-button.clear-filters');
			await clearFilters.waitFor({ state: 'visible' });
			await clearFilters.click();

			await page.waitForFunction(() => {
				const root = document.querySelector('health-dashboard-main')?.shadowRoot;
				return (root?.querySelectorAll('table.outcomes-table tbody tr').length ?? 0) === 21;
			});

			expect(await runAxe(page)).toEqual([]);
			expect(errors).toEqual([]);
		} finally {
			await context.close();
		}
	});
});
