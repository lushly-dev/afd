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

async function waitForUiSettled(page: Page): Promise<void> {
	await page.waitForFunction(() => {
		const el = document.querySelector('health-dashboard-main') as unknown as {
			busy?: boolean;
		} | null;
		return Boolean(el && !el.busy);
	});
	await page.evaluate(
		() =>
			new Promise<void>((resolve) =>
				requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
			)
	);
}

async function importReport(page: Page, source: string, payload: string): Promise<void> {
	await page.evaluate(
		async ({ name, body }) => {
			const el = document.querySelector('health-dashboard-main') as unknown as {
				setSourceInput(v: string): void;
				setPayloadInput(v: string): void;
				importFromText(): Promise<void>;
			};
			el.setSourceInput(name);
			el.setPayloadInput(body);
			await el.importFromText();
		},
		{ name: source, body: payload }
	);
	await waitForUiSettled(page);
}

async function failNextCommand(
	page: Page,
	commandName: string,
	error: { code: string; message: string; suggestion: string },
	matchId?: string
): Promise<void> {
	await page.evaluate(
		({ name, err, id }) => {
			const el = document.querySelector('health-dashboard-main') as unknown as {
				context: {
					client: { call: (cmd: string, input?: unknown) => Promise<unknown> };
				};
			};
			const prevCall = el.context.client.call.bind(el.context.client);
			let armed = true;
			el.context.client.call = async (cmd: string, input?: unknown) => {
				const inputId = (input as { id?: string } | undefined)?.id;
				if (armed && cmd === name && (id === undefined || inputId === id)) {
					armed = false;
					return { success: false, error: err };
				}
				return prevCall(cmd, input);
			};
		},
		{ name: commandName, err: error, id: matchId }
	);
}

async function readUiState(page: Page) {
	return page.evaluate(() => {
		const root = document.querySelector('health-dashboard-main')?.shadowRoot;
		return {
			status: root?.querySelector('.status-banner')?.textContent?.trim() ?? '',
			error: root?.querySelector('.error-banner')?.textContent?.trim() ?? '',
			detailHeading: root?.querySelector('#detail-heading')?.textContent?.trim() ?? null,
			removeSelectedButton: Boolean(root?.querySelector('.remove-selected')),
			reportTitles: Array.from(root?.querySelectorAll('.report-title') ?? []).map((n) =>
				n.textContent?.trim()
			),
		};
	});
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

	it('clears an earlier error on a successful refresh while still showing an error from refresh itself', async () => {
		const { context, page, errors } = await openTheme('light');
		try {
			const mixedJson = readFileSync(
				join(DASHBOARD_REPORTS_DIR, 'mixed-status.report.json'),
				'utf8'
			);
			const badVerdictJson = readFileSync(
				join(DASHBOARD_INVALID_DIR, 'verdict-mismatch.json'),
				'utf8'
			);

			await waitForUiSettled(page);
			await importReport(page, 'mixed-status.report.json', mixedJson);
			await importReport(page, 'verdict-mismatch.json', badVerdictJson);
			expect((await readUiState(page)).error.length).toBeGreaterThan(0);

			// Pressing Refresh succeeds and clears the earlier error.
			await page.locator('health-dashboard-main violet-button.refresh-button').click();
			await waitForUiSettled(page);
			expect(await readUiState(page)).toMatchObject({
				error: '',
				detailHeading: 'mixed-status.report.json',
				reportTitles: ['mixed-status.report.json'],
			});

			// A failure during Refresh itself must still be shown.
			await failNextCommand(page, 'health-report-list', {
				code: 'LIST_UNAVAILABLE',
				message: 'Could not list reports right now.',
				suggestion: 'Retry refresh.',
			});
			await page.locator('health-dashboard-main violet-button.refresh-button').click();
			await waitForUiSettled(page);
			expect((await readUiState(page)).error).toContain('Could not list reports right now.');

			// A following successful Refresh clears that error as well.
			await page.locator('health-dashboard-main violet-button.refresh-button').click();
			await waitForUiSettled(page);
			expect((await readUiState(page)).error).toBe('');
			expect(errors).toEqual([]);
		} finally {
			await context.close();
		}
	});

	it('hides the removed report and clears the success banner when the post-remove list read fails', async () => {
		const { context, page, errors } = await openTheme('light');
		try {
			const mixedJson = readFileSync(
				join(DASHBOARD_REPORTS_DIR, 'mixed-status.report.json'),
				'utf8'
			);

			await waitForUiSettled(page);
			await importReport(page, 'mixed-status.report.json', mixedJson);

			// Fail the health-report-list call triggered after health-report-remove succeeds.
			await failNextCommand(page, 'health-report-list', {
				code: 'LIST_FAILED',
				message: 'List read failed after removal.',
				suggestion: 'Press Refresh to retry.',
			});
			await page.locator('health-dashboard-main violet-button.remove-selected').click();
			await waitForUiSettled(page);

			const state = await readUiState(page);
			expect(state.detailHeading).toBeNull();
			expect(state.removeSelectedButton).toBe(false);
			expect(state.reportTitles).toEqual([]);
			expect(state.status).toBe('');
			expect(state.error).toContain('List read failed after removal.');
			expect(errors).toEqual([]);
		} finally {
			await context.close();
		}
	});

	it('closes a gone open report when refreshing into an unreadable next report', async () => {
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

			await waitForUiSettled(page);
			await importReport(page, 'first.report.json', mixedJson);
			await importReport(page, 'second.report.json', repoJson);

			const ids = await page.evaluate(async () => {
				const el = document.querySelector('health-dashboard-main') as unknown as {
					reports: Array<{ id: string; source: string }>;
					inspectReport(id: string): Promise<void>;
				};
				const first = el.reports.find((item) => item.source === 'first.report.json');
				const second = el.reports.find((item) => item.source === 'second.report.json');
				if (!first || !second) throw new Error('Expected both imported reports');
				await el.inspectReport(first.id);
				return { firstId: first.id, secondId: second.id };
			});
			await waitForUiSettled(page);

			// Remove the open report externally, and make reading the remaining report fail.
			await page.evaluate(
				async ({ firstId }) => {
					const el = document.querySelector('health-dashboard-main') as unknown as {
						context: { client: { call: (name: string, input?: unknown) => Promise<unknown> } };
					};
					await el.context.client.call('health-report-remove', { id: firstId });
				},
				{ firstId: ids.firstId }
			);
			await failNextCommand(
				page,
				'health-report-get',
				{
					code: 'READ_FAILED',
					message: 'Next report could not be read.',
					suggestion: 'Retry later.',
				},
				ids.secondId
			);

			await page.locator('health-dashboard-main violet-button.refresh-button').click();
			await waitForUiSettled(page);

			const state = await readUiState(page);
			expect(state.detailHeading).toBeNull();
			expect(state.reportTitles).toEqual(['second.report.json']);
			expect(state.status).toBe('');
			expect(state.error).toContain('Next report could not be read.');
			expect(errors).toEqual([]);
		} finally {
			await context.close();
		}
	});

	it('clears an older success message whenever a later remove, detail read, or refresh fails', async () => {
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

			await waitForUiSettled(page);
			await importReport(page, 'first.report.json', mixedJson);
			await importReport(page, 'second.report.json', repoJson);
			expect((await readUiState(page)).status).toContain('Imported second.report.json');

			// 1. A failed remove clears the prior import success message.
			await failNextCommand(page, 'health-report-remove', {
				code: 'REMOVE_FAILED',
				message: 'Could not remove right now.',
				suggestion: 'Retry.',
			});
			await page.locator('health-dashboard-main violet-button.remove-selected').click();
			await waitForUiSettled(page);
			const afterRemoveError = await readUiState(page);
			expect(afterRemoveError.status).toBe('');
			expect(afterRemoveError.error).toContain('Could not remove right now.');

			// 2. Remove succeeds ("Removed second.report.json."), then a failed verdict read on Inspect clears it.
			await page.locator('health-dashboard-main violet-button.remove-selected').click();
			await waitForUiSettled(page);
			expect((await readUiState(page)).status).toContain('Removed second.report.json');

			await failNextCommand(page, 'health-verdict-get', {
				code: 'VERDICT_FAILED',
				message: 'Verdict calculation failed.',
				suggestion: 'Retry.',
			});
			await page.getByRole('button', { name: 'Inspect first.report.json', exact: true }).click();
			await waitForUiSettled(page);
			const afterVerdictError = await readUiState(page);
			expect(afterVerdictError.status).toBe('');
			expect(afterVerdictError.error).toContain('Verdict calculation failed.');

			// 3. After a fresh success message, a failed standalone Refresh clears it too.
			await importReport(page, 'third.report.json', repoJson);
			expect((await readUiState(page)).status).toContain('Imported third.report.json');
			await failNextCommand(page, 'health-report-list', {
				code: 'REFRESH_FAILED',
				message: 'Refresh list failed.',
				suggestion: 'Retry.',
			});
			await page.locator('health-dashboard-main violet-button.refresh-button').click();
			await waitForUiSettled(page);
			const afterRefreshError = await readUiState(page);
			expect(afterRefreshError.status).toBe('');
			expect(afterRefreshError.error).toContain('Refresh list failed.');
			expect(errors).toEqual([]);
		} finally {
			await context.close();
		}
	});

	it('prunes an externally deleted report when Remove returns not-found', async () => {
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

			await waitForUiSettled(page);
			await importReport(page, 'first.report.json', mixedJson);
			await importReport(page, 'second.report.json', repoJson);

			const secondId = await page.evaluate(() => {
				const el = document.querySelector('health-dashboard-main') as unknown as {
					reports: Array<{ id: string; source: string }>;
				};
				const second = el.reports.find((item) => item.source === 'second.report.json');
				if (!second) throw new Error('Expected second.report.json');
				return second.id;
			});

			// Delete the currently open report externally, then click Remove -> prunes list & detail view.
			await page.evaluate(
				async ({ id }) => {
					const el = document.querySelector('health-dashboard-main') as unknown as {
						context: { client: { call: (name: string, input?: unknown) => Promise<unknown> } };
					};
					await el.context.client.call('health-report-remove', { id });
				},
				{ id: secondId }
			);
			await page.locator('health-dashboard-main violet-button.remove-selected').click();
			await waitForUiSettled(page);

			const state = await readUiState(page);
			expect(state.detailHeading).toBeNull();
			expect(state.removeSelectedButton).toBe(false);
			expect(state.reportTitles).toEqual(['first.report.json']);
			expect(state.status).toBe('');
			expect(state.error).toContain('was not found in this scope');
			expect(errors).toEqual([]);
		} finally {
			await context.close();
		}
	});

	it('prunes a missing report when health-verdict-get returns not-found alongside a report read error', async () => {
		const { context, page, errors } = await openTheme('light');
		try {
			const mixedJson = readFileSync(
				join(DASHBOARD_REPORTS_DIR, 'mixed-status.report.json'),
				'utf8'
			);

			await waitForUiSettled(page);
			await importReport(page, 'first.report.json', mixedJson);

			const firstId = await page.evaluate(() => {
				const el = document.querySelector('health-dashboard-main') as unknown as {
					reports: Array<{ id: string; source: string }>;
				};
				const first = el.reports[0];
				if (!first) throw new Error('Expected first.report.json');
				return first.id;
			});

			// Delete externally, fail health-report-get generically while health-verdict-get returns not-found.
			await page.evaluate(
				async ({ id }) => {
					const el = document.querySelector('health-dashboard-main') as unknown as {
						context: { client: { call: (name: string, input?: unknown) => Promise<unknown> } };
					};
					await el.context.client.call('health-report-remove', { id });
				},
				{ id: firstId }
			);
			await failNextCommand(
				page,
				'health-report-get',
				{
					code: 'READ_TRANSIENT',
					message: 'Temporary report read failure.',
					suggestion: 'Retry.',
				},
				firstId
			);
			await page.getByRole('button', { name: 'Inspect first.report.json', exact: true }).click();
			await waitForUiSettled(page);

			const state = await readUiState(page);
			expect(state.detailHeading).toBeNull();
			expect(state.reportTitles).toEqual([]);
			expect(state.status).toBe('');
			expect(state.error).toContain('Temporary report read failure.');
			expect(errors).toEqual([]);
		} finally {
			await context.close();
		}
	});

	it('disables action buttons from the moment a file is chosen through file reading until import completes', async () => {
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

			await waitForUiSettled(page);
			await importReport(page, 'seed.report.json', mixedJson);
			await page.evaluate((textPayload) => {
				const el = document.querySelector('health-dashboard-main') as unknown as {
					setPayloadInput(v: string): void;
				};
				el.setPayloadInput(textPayload);
			}, repoJson);
			await waitForUiSettled(page);

			// Pause both File.prototype.text() and health-report-import to inspect button states in each phase.
			await page.evaluate(
				({ filePayload }) => {
					const el = document.querySelector('health-dashboard-main') as unknown as {
						context: { client: { call: (name: string, input?: unknown) => Promise<unknown> } };
					};
					const originalCall = el.context.client.call.bind(el.context.client);
					let releaseImport!: () => void;
					const importGate = new Promise<void>((resolve) => {
						releaseImport = resolve;
					});
					let importStarted!: () => void;
					const importStartedPromise = new Promise<void>((resolve) => {
						importStarted = resolve;
					});
					el.context.client.call = async (name: string, input?: unknown) => {
						if (name === 'health-report-import') {
							importStarted();
							await importGate;
						}
						return originalCall(name, input);
					};

					const originalText = File.prototype.text;
					let releaseRead!: (text: string) => void;
					const readPromise = new Promise<string>((resolve) => {
						releaseRead = resolve;
					});
					File.prototype.text = () => {
						File.prototype.text = originalText;
						return readPromise;
					};

					(
						window as unknown as {
							__fileTest: {
								releaseRead: () => void;
								releaseImport: () => void;
								waitImportStarted: () => Promise<void>;
							};
						}
					).__fileTest = {
						releaseRead: () => releaseRead(filePayload),
						releaseImport,
						waitImportStarted: () => importStartedPromise,
					};

					const fileInput = document
						.querySelector('health-dashboard-main')
						?.shadowRoot?.querySelector<HTMLInputElement>('input.file-input');
					if (!fileInput) throw new Error('Missing file input');
					const dt = new DataTransfer();
					dt.items.add(new File([filePayload], 'picked.report.json', { type: 'application/json' }));
					fileInput.files = dt.files;
					fileInput.dispatchEvent(new Event('change', { bubbles: true }));
				},
				{ filePayload: repoJson }
			);

			const readButtonStates = () =>
				page.evaluate(() => {
					const el = document.querySelector('health-dashboard-main') as unknown as {
						busy: boolean;
						shadowRoot: ShadowRoot | null;
					};
					const root = el.shadowRoot;
					const isDisabled = (selector: string) => {
						const btn = root?.querySelector<HTMLElement & { disabled?: boolean }>(selector);
						const inner = btn?.shadowRoot?.querySelector('button');
						return Boolean(btn?.disabled && inner?.disabled);
					};
					return {
						busy: el.busy,
						pickFile: isDisabled('.pick-file'),
						importButton: isDisabled('.import-button'),
						refreshButton: isDisabled('.refresh-button'),
						inspectReport: isDisabled('.inspect-report'),
						removeReport: isDisabled('.remove-report'),
						removeSelected: isDisabled('.remove-selected'),
					};
				});

			const allDisabled = {
				busy: true,
				pickFile: true,
				importButton: true,
				refreshButton: true,
				inspectReport: true,
				removeReport: true,
				removeSelected: true,
			};

			// Confirm every action button is off while reading the file.
			await page.evaluate(
				() =>
					new Promise<void>((resolve) =>
						requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
					)
			);
			expect(await readButtonStates()).toEqual(allDisabled);

			// Finish reading the file; buttons must remain off while health-report-import runs.
			await page.evaluate(async () => {
				const ctrl = (
					window as unknown as {
						__fileTest: { releaseRead: () => void; waitImportStarted: () => Promise<void> };
					}
				).__fileTest;
				ctrl.releaseRead();
				await ctrl.waitImportStarted();
				await new Promise<void>((resolve) =>
					requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
				);
			});
			expect(await readButtonStates()).toEqual(allDisabled);

			// Finish the import; buttons must come back on and the picked file must be open.
			await page.evaluate(() => {
				(
					window as unknown as { __fileTest: { releaseImport: () => void } }
				).__fileTest.releaseImport();
			});
			await waitForUiSettled(page);

			expect(await readUiState(page)).toMatchObject({ detailHeading: 'picked.report.json' });
			expect(await readButtonStates()).toEqual({
				busy: false,
				pickFile: false,
				importButton: true, // payloadInput was cleared on successful import
				refreshButton: false,
				inspectReport: false,
				removeReport: false,
				removeSelected: false,
			});

			// A rejected file read must re-enable buttons, show the error, and clear the prior status message.
			await page.evaluate(() => {
				const originalText = File.prototype.text;
				File.prototype.text = () => {
					File.prototype.text = originalText;
					return Promise.reject(new Error('Disk read failed'));
				};
				const fileInput = document
					.querySelector('health-dashboard-main')
					?.shadowRoot?.querySelector<HTMLInputElement>('input.file-input');
				if (!fileInput) throw new Error('Missing file input');
				const dt = new DataTransfer();
				dt.items.add(new File(['{}'], 'broken.report.json', { type: 'application/json' }));
				fileInput.files = dt.files;
				fileInput.dispatchEvent(new Event('change', { bubbles: true }));
			});
			await waitForUiSettled(page);

			const afterReadFailure = await readUiState(page);
			expect((await readButtonStates()).pickFile).toBe(false);
			expect(afterReadFailure.status).toBe('');
			expect(afterReadFailure.error).toContain(
				'Could not read broken.report.json: Disk read failed'
			);
			expect(errors).toEqual([]);
		} finally {
			await context.close();
		}
	});

	it('disables Clear filters while reading a chosen file and importing', async () => {
		const { context, page, errors } = await openTheme('light');
		try {
			const mixedJson = readFileSync(
				join(DASHBOARD_REPORTS_DIR, 'mixed-status.report.json'),
				'utf8'
			);

			await waitForUiSettled(page);
			await importReport(page, 'seed.report.json', mixedJson);
			await page.evaluate(() => {
				const el = document.querySelector('health-dashboard-main') as unknown as {
					setStatusFilter(v: string): void;
					setTargetFilter(v: string): void;
				};
				el.setStatusFilter('warn');
				el.setTargetFilter('api-service');
			});
			await waitForUiSettled(page);

			await page.evaluate(() => {
				const originalText = File.prototype.text;
				let releaseRead!: (text: string) => void;
				const readPromise = new Promise<string>((resolve) => {
					releaseRead = resolve;
				});
				File.prototype.text = () => {
					File.prototype.text = originalText;
					return readPromise;
				};
				(window as unknown as { __releaseRead: (v: string) => void }).__releaseRead = releaseRead;
				const fileInput = document
					.querySelector('health-dashboard-main')
					?.shadowRoot?.querySelector<HTMLInputElement>('input.file-input');
				if (!fileInput) throw new Error('Missing file input');
				const dt = new DataTransfer();
				dt.items.add(new File(['{}'], 'slow.report.json', { type: 'application/json' }));
				fileInput.files = dt.files;
				fileInput.dispatchEvent(new Event('change', { bubbles: true }));
			});

			await page.evaluate(
				() =>
					new Promise<void>((resolve) =>
						requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
					)
			);
			const clearFiltersDisabledWhileBusy = await page.evaluate(() => {
				const btn = document
					.querySelector('health-dashboard-main')
					?.shadowRoot?.querySelector<HTMLElement & { disabled?: boolean }>('.clear-filters');
				const inner = btn?.shadowRoot?.querySelector('button');
				return Boolean(btn?.disabled && inner?.disabled);
			});
			expect(clearFiltersDisabledWhileBusy).toBe(true);

			await page.evaluate(() => {
				(window as unknown as { __releaseRead: (v: string) => void }).__releaseRead('{}');
			});
			await waitForUiSettled(page);

			const clearFiltersDisabledAfter = await page.evaluate(() => {
				const btn = document
					.querySelector('health-dashboard-main')
					?.shadowRoot?.querySelector<HTMLElement & { disabled?: boolean }>('.clear-filters');
				return Boolean(btn?.disabled);
			});
			expect(clearFiltersDisabledAfter).toBe(false);
			expect(errors).toEqual([]);
		} finally {
			await context.close();
		}
	});

	it('blocks overlapping actions immediately when a file is chosen before disabled bindings flush', async () => {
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

			await waitForUiSettled(page);
			await importReport(page, 'seed.report.json', mixedJson);
			const seedId = await page.evaluate((textPayload) => {
				const el = document.querySelector('health-dashboard-main') as unknown as {
					selectedId: string | null;
					setPayloadInput(v: string): void;
				};
				el.setPayloadInput(textPayload);
				return el.selectedId;
			}, repoJson);
			if (!seedId) throw new Error('Expected seed report to be selected');
			await waitForUiSettled(page);

			const callsDuringFileRead = await page.evaluate(
				async ({ filePayload, existingId }) => {
					const el = document.querySelector('health-dashboard-main') as unknown as {
						context: { client: { call: (name: string, input?: unknown) => Promise<unknown> } };
						importFromText(): Promise<void>;
						removeReport(id: string): Promise<void>;
						refresh(): Promise<void>;
					};
					const originalCall = el.context.client.call.bind(el.context.client);
					const calls: string[] = [];
					el.context.client.call = async (name: string, input?: unknown) => {
						calls.push(name);
						return originalCall(name, input);
					};

					const originalText = File.prototype.text;
					let releaseRead!: (text: string) => void;
					const readPromise = new Promise<string>((resolve) => {
						releaseRead = resolve;
					});
					File.prototype.text = () => {
						File.prototype.text = originalText;
						return readPromise;
					};
					(window as unknown as { __finishRead: () => void }).__finishRead = () =>
						releaseRead(filePayload);

					const fileInput = document
						.querySelector('health-dashboard-main')
						?.shadowRoot?.querySelector<HTMLInputElement>('input.file-input');
					if (!fileInput) throw new Error('Missing file input');
					const dt = new DataTransfer();
					dt.items.add(new File([filePayload], 'picked.report.json', { type: 'application/json' }));
					fileInput.files = dt.files;
					fileInput.dispatchEvent(new Event('change', { bubbles: true }));

					// Invoke other public actions synchronously before FAST flushes disabled attributes.
					await el.importFromText();
					await el.removeReport(existingId);
					await el.refresh();
					return [...calls];
				},
				{ filePayload: repoJson, existingId: seedId }
			);
			expect(callsDuringFileRead).toEqual([]);

			await page.evaluate(() => {
				(window as unknown as { __finishRead: () => void }).__finishRead();
			});
			await waitForUiSettled(page);
			expect(await readUiState(page)).toMatchObject({ detailHeading: 'picked.report.json' });
			expect(errors).toEqual([]);
		} finally {
			await context.close();
		}
	});
});
