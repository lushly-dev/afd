/**
 * F9a browser tests for `loam-batch-review` in Chromium (Mail step F9, section 12):
 * - axe in three themes (light, dark, high-contrast)
 * - keyboard model O3 (one Tab stop, Up/Down, Space, Home/End, Alt+ArrowDown/Up)
 * - focus kept when a row leaves and when rows reorder
 * - `aria-busy` set while loading and cleared when first batch arrives
 * - whole text unmarked past 48 KiB
 * - forced-colors marks (`ins.diff-add`, `del.diff-del`)
 * - specimens captured in both densities
 */

import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentCall, axe, openShell, serveDist } from './harness';

const raf = (page: Page) =>
	page.evaluate(
		() =>
			new Promise<void>((resolve) =>
				requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
			)
	);

const DIST_ASSETS = fileURLToPath(new URL('../../dist/assets/', import.meta.url));
const T0 = Date.UTC(2026, 11, 9, 10, 42);

let browser: Browser;
let site: Awaited<ReturnType<typeof serveDist>>;
let moduleChunks: string[];

beforeAll(async () => {
	site = await serveDist();
	const files = readdirSync(DIST_ASSETS);
	const find = (pattern: RegExp, label: string) => {
		const hit = files.find((f) => pattern.test(f));
		if (!hit) throw new Error(`Expected built assets/${label} chunk in dist/assets`);
		return `/assets/${hit}`;
	};
	moduleChunks = [
		find(/^violet-option\.define-.*\.js$/, 'violet-option.define-*.js'),
		find(/^violet-listbox\.define-.*\.js$/, 'violet-listbox.define-*.js'),
		find(/^batch-review-.*\.js$/, 'batch-review-*.js'),
	];
	browser = await chromium.launch();
}, 60_000);

afterAll(async () => {
	await browser?.close();
	await site?.close();
});

function sampleBatch(
	count = 5,
	options: {
		differs?: number[];
		revision?: number;
		readAt?: number;
		orderMap?: Record<number, number>;
		bodyOf?: (id: number) => string;
		titleOf?: (id: number) => string;
		warningOf?: (id: number) => string | undefined;
		dropIds?: number[];
	} = {}
) {
	const diffSet = new Set(options.differs ?? [2, 4]);
	const drop = new Set(options.dropIds ?? []);
	const sharedText = 'Thanks for writing in. Thursday at 14:00 is confirmed for your spot.';
	const items = [];
	for (let id = 1; id <= count; id += 1) {
		if (drop.has(id)) continue;
		const differs = diffSet.has(id);
		const warning = options.warningOf
			? options.warningOf(id)
			: id === 2
				? 'Reply-To address differs from From'
				: undefined;
		items.push({
			id,
			order: options.orderMap?.[id] ?? id,
			title: {
				key: 'to',
				label: 'To',
				text: options.titleOf?.(id) ?? `sender${id}@example.org`,
				lines: 'one',
				source: 'from mail',
			},
			state: 'ready',
			choosable: true,
			differs,
			compareTo: 'sharedText',
			fields: [
				{
					key: 'sharedText',
					label: 'Reply text',
					text:
						options.bodyOf?.(id) ??
						(differs
							? `Thanks for writing in. Friday at 15:00 is confirmed for item ${id}.`
							: sharedText),
					lines: 'body',
					source: differs ? 'from the agent' : 'yours',
				},
			],
			writer: differs ? 'Copilot' : 'You',
			...(warning ? { warning } : {}),
		});
	}
	return {
		batch: 'rs_test',
		copy: 1,
		revision: options.revision ?? 1,
		readAt: options.readAt ?? T0,
		verbs: { act: 'Send', done: 'Sent', item: 'reply', items: 'replies' },
		irreversible: true,
		shared: [
			{ key: 'from', label: 'From', text: 'me@example.com', lines: 'one', source: 'from mail' },
			{
				key: 'sharedText',
				label: 'Your shared text',
				text: sharedText,
				lines: 'body',
				source: 'yours',
			},
		],
		items,
		ceiling: { head: 11, perItem: 12, perDone: 1, entries: '/replyset/replies' },
	};
}

async function openHarnessPage(
	options: {
		theme?: 'light' | 'dark' | 'high-contrast';
		density?: 'comfortable' | 'compact';
		forcedColors?: 'active' | 'none';
	} = {}
): Promise<{ page: Page; close: () => Promise<void> }> {
	const opened = await openShell(browser, site.origin, {
		viewport: { width: 1280, height: 900 },
		reducedMotion: 'reduce',
		...(options.forcedColors ? { forcedColors: options.forcedColors } : {}),
	});
	const { page } = opened;
	if (options.theme || options.density) {
		await agentCall(page, 'appearance-set', {
			theme: options.theme ?? 'light',
			density: options.density ?? 'comfortable',
		});
	}
	// Load violet-option, violet-listbox and the lazy batch-review chunk as native ES modules.
	for (const chunk of moduleChunks) {
		await page.addScriptTag({ type: 'module', url: `${site.origin}${chunk}` });
	}
	await page.evaluate(async () => {
		await Promise.all([
			customElements.whenDefined('violet-option'),
			customElements.whenDefined('violet-listbox'),
			customElements.whenDefined('loam-batch-review'),
		]);
		const shell = document.querySelector('loam-shell');
		if (shell) shell.remove();
		const main = document.createElement('main');
		const h1 = document.createElement('h1');
		h1.textContent = 'Reply sets';
		const h2 = document.createElement('h2');
		h2.textContent = 'Review replies';
		const el = document.createElement('loam-batch-review');
		el.setAttribute('heading', 'Review 5 replies');
		main.append(h1, h2, el);
		document.body.append(main);
	});
	await raf(page);
	return { page, close: () => opened.context.close() };
}

describe('F9a browser: loam-batch-review', () => {
	for (const theme of ['light', 'dark', 'high-contrast'] as const) {
		it(`passes axe in ${theme} theme`, async () => {
			const { page, close } = await openHarnessPage({ theme });
			try {
				await page.evaluate((batch) => {
					const el = document.querySelector('loam-batch-review') as HTMLElement & {
						batch: unknown;
					};
					el.batch = batch;
				}, sampleBatch(6));
				await raf(page);
				expect(await axe(page)).toEqual([]);
			} finally {
				await close();
			}
		});
	}

	it('supports O3 keyboard model (Up/Down, Space, Home/End, Alt+ArrowDown/Up) and keeps focus on reorder and row removal', async () => {
		const { page, close } = await openHarnessPage();
		try {
			await page.evaluate(
				(batch) => {
					const el = document.querySelector('loam-batch-review') as HTMLElement & {
						batch: unknown;
					};
					el.batch = batch;
				},
				sampleBatch(5, { differs: [2, 4] })
			);
			await raf(page);

			await page.evaluate(() => {
				const el = document.querySelector('loam-batch-review');
				const lb = el?.shadowRoot?.querySelector('violet-listbox');
				const ctrl = lb?.shadowRoot?.querySelector('[part="control"]') as HTMLElement | null;
				ctrl?.focus();
			});
			await raf(page);

			const activeTitle = () =>
				page.evaluate(() => {
					const el = document.querySelector('loam-batch-review');
					return el?.shadowRoot
						?.querySelector('[data-ref="detailPane"]')
						?.getAttribute('aria-label');
				});

			expect(await activeTitle()).toBe('sender1@example.org');

			await page.keyboard.press('ArrowDown');
			await raf(page);
			expect(await activeTitle()).toBe('sender2@example.org');

			await page.keyboard.press('Space');
			await raf(page);
			const chosenAfterSpace = await page.evaluate(() => {
				const el = document.querySelector('loam-batch-review') as HTMLElement & {
					chosenIds: number[];
				};
				return el.chosenIds;
			});
			expect(chosenAfterSpace).not.toContain(2);

			await page.keyboard.press('End');
			await raf(page);
			expect(await activeTitle()).toBe('sender5@example.org');
			await page.keyboard.press('Home');
			await raf(page);
			expect(await activeTitle()).toBe('sender1@example.org');

			await page.keyboard.press('Alt+ArrowDown');
			await raf(page);
			expect(await activeTitle()).toBe('sender2@example.org');
			await page.keyboard.press('Alt+ArrowDown');
			await raf(page);
			expect(await activeTitle()).toBe('sender4@example.org');
			await page.keyboard.press('Alt+ArrowUp');
			await raf(page);
			expect(await activeTitle()).toBe('sender2@example.org');

			// Reorder items while listbox has focus -> focus stays in listbox
			await page.evaluate(
				(batch) => {
					const el = document.querySelector('loam-batch-review') as HTMLElement & {
						batch: unknown;
					};
					el.batch = batch;
				},
				sampleBatch(5, { revision: 2, orderMap: { 1: 5, 2: 4, 3: 3, 4: 2, 5: 1 } })
			);
			await raf(page);

			const focusInListboxAfterReorder = await page.evaluate(() => {
				const el = document.querySelector('loam-batch-review');
				const lb = el?.shadowRoot?.querySelector('violet-listbox');
				const ctrl = lb?.shadowRoot?.querySelector('[part="control"]');
				return el?.shadowRoot?.activeElement === lb && lb?.shadowRoot?.activeElement === ctrl;
			});
			expect(focusInListboxAfterReorder).toBe(true);

			// Remove the active row (id 2) -> focus stays in listbox, moves to neighbour, status announces why
			await page.evaluate(
				(batch) => {
					const el = document.querySelector('loam-batch-review') as HTMLElement & {
						batch: unknown;
					};
					el.batch = batch;
				},
				sampleBatch(5, { revision: 3, dropIds: [2] })
			);
			await raf(page);

			const afterLeave = await page.evaluate(() => {
				const el = document.querySelector('loam-batch-review');
				const lb = el?.shadowRoot?.querySelector('violet-listbox');
				const ctrl = lb?.shadowRoot?.querySelector('[part="control"]');
				return {
					focused: el?.shadowRoot?.activeElement === lb && lb?.shadowRoot?.activeElement === ctrl,
					detailLabel: el?.shadowRoot
						?.querySelector('[data-ref="detailPane"]')
						?.getAttribute('aria-label'),
					status: el?.shadowRoot?.querySelector('[data-ref="status"]')?.textContent?.trim(),
				};
			});
			expect(afterLeave.focused).toBe(true);
			// In the reordered list [5, 4, 3, 2, 1], the next surviving neighbour after 2 is 1.
			expect(afterLeave.detailLabel).toBe('sender1@example.org');
			expect(afterLeave.status).toContain('left the list');
		} finally {
			await close();
		}
	});

	it('sets aria-busy while loading and clears it when the first batch arrives', async () => {
		const { page, close } = await openHarnessPage();
		try {
			await page.evaluate(() => {
				const el = document.querySelector('loam-batch-review') as HTMLElement & {
					loading: boolean;
				};
				el.loading = true;
			});
			await raf(page);

			const busyWhileLoading = await page.evaluate(() =>
				document
					.querySelector('loam-batch-review')
					?.shadowRoot?.querySelector('.batch-review')
					?.getAttribute('aria-busy')
			);
			expect(busyWhileLoading).toBe('true');

			await page.evaluate((batch) => {
				const el = document.querySelector('loam-batch-review') as HTMLElement & {
					loading: boolean;
					batch: unknown;
				};
				el.loading = false;
				el.batch = batch;
			}, sampleBatch(3));
			await raf(page);

			const busyAfterBatch = await page.evaluate(() =>
				document
					.querySelector('loam-batch-review')
					?.shadowRoot?.querySelector('.batch-review')
					?.getAttribute('aria-busy')
			);
			expect(busyAfterBatch).toBeNull();
		} finally {
			await close();
		}
	});

	it('shows whole text unmarked past 48 KiB and keeps diff marks under forced colors', async () => {
		// 1) Past 48 KiB -> unmarked with note
		{
			const { page, close } = await openHarnessPage();
			try {
				await page.evaluate(
					(batch) => {
						const el = document.querySelector('loam-batch-review') as HTMLElement & {
							batch: unknown;
						};
						el.batch = batch;
					},
					sampleBatch(1, { differs: [1], bodyOf: () => 'x'.repeat(49_200) })
				);
				await raf(page);

				const detail = await page.evaluate(() => {
					const pane = document
						.querySelector('loam-batch-review')
						?.shadowRoot?.querySelector('[data-ref="detailPane"]');
					return {
						insCount: pane?.querySelectorAll('ins').length ?? 0,
						delCount: pane?.querySelectorAll('del').length ?? 0,
						note: pane?.querySelector('.diff-note')?.textContent ?? '',
						textLen: pane?.querySelector('.field-text')?.textContent?.length ?? 0,
					};
				});
				expect(detail.insCount).toBe(0);
				expect(detail.delCount).toBe(0);
				expect(detail.note).toContain('48 KiB');
				expect(detail.textLen).toBe(49_200);
			} finally {
				await close();
			}
		}

		// 2) Forced colors: ins/del keep underline / line-through
		{
			const { page, close } = await openHarnessPage({
				theme: 'high-contrast',
				forcedColors: 'active',
			});
			try {
				await page.evaluate(
					(batch) => {
						const el = document.querySelector('loam-batch-review') as HTMLElement & {
							batch: unknown;
						};
						el.batch = batch;
					},
					sampleBatch(2, { differs: [1] })
				);
				await raf(page);

				const marks = await page.evaluate(() => {
					const pane = document
						.querySelector('loam-batch-review')
						?.shadowRoot?.querySelector('[data-ref="detailPane"]');
					const ins = pane?.querySelector('ins.diff-add');
					const del = pane?.querySelector('del.diff-del');
					return {
						hasIns: Boolean(ins),
						hasDel: Boolean(del),
						insDeco: ins ? getComputedStyle(ins).textDecorationLine : '',
						delDeco: del ? getComputedStyle(del).textDecorationLine : '',
					};
				});
				expect(marks.hasIns).toBe(true);
				expect(marks.hasDel).toBe(true);
				expect(marks.insDeco).toContain('underline');
				expect(marks.delDeco).toContain('line-through');
			} finally {
				await close();
			}
		}
	});

	it('renders cleanly and meets target-size floor (>= 24px) in both comfortable and compact densities', async () => {
		for (const density of ['comfortable', 'compact'] as const) {
			const { page, close } = await openHarnessPage({ theme: 'light', density });
			try {
				await page.evaluate((batch) => {
					const el = document.querySelector('loam-batch-review') as HTMLElement & {
						batch: unknown;
					};
					el.batch = batch;
				}, sampleBatch(6));
				await raf(page);
				const heights = await page.evaluate(() => {
					const root = document.querySelector('loam-batch-review')?.shadowRoot;
					const primary =
						root?.querySelector('[data-ref="primary"]')?.getBoundingClientRect().height ?? 0;
					const row = root?.querySelector('.row-inner')?.getBoundingClientRect().height ?? 0;
					return { primary, row };
				});
				expect(heights.primary).toBeGreaterThanOrEqual(24);
				expect(heights.row).toBeGreaterThanOrEqual(24);
				expect(await axe(page)).toEqual([]);
			} finally {
				await close();
			}
		}
	});

	it('finding 11: keeps focus on detail pane Edit button across periodic reads', async () => {
		const { page, close } = await openHarnessPage();
		try {
			await page.evaluate((batch) => {
				const el = document.querySelector('loam-batch-review') as HTMLElement & {
					batch: unknown;
				};
				el.batch = batch;
			}, sampleBatch(4));
			await raf(page);

			await page.evaluate(() => {
				const btn = document
					.querySelector('loam-batch-review')
					?.shadowRoot?.querySelector('[data-ref="detailPane"] button') as HTMLElement | null;
				btn?.focus();
			});
			await raf(page);

			const isEditFocused = () =>
				page.evaluate(() => {
					const root = document.querySelector('loam-batch-review')?.shadowRoot;
					const active = root?.activeElement as HTMLElement | null;
					const pane = root?.querySelector('[data-ref="detailPane"]');
					return Boolean(active && pane?.contains(active) && active.textContent?.trim() === 'Edit');
				});
			expect(await isEditFocused()).toBe(true);

			// Same-minute periodic read (2s later)
			await page.evaluate(
				(batch) => {
					const el = document.querySelector('loam-batch-review') as HTMLElement & {
						batch: unknown;
					};
					el.batch = batch;
				},
				sampleBatch(4, { revision: 1, readAt: T0 + 2_000 })
			);
			await raf(page);
			expect(await isEditFocused()).toBe(true);

			// Next-minute periodic read (70s later, updates "as of HH:MM")
			await page.evaluate(
				(batch) => {
					const el = document.querySelector('loam-batch-review') as HTMLElement & {
						batch: unknown;
					};
					el.batch = batch;
				},
				sampleBatch(4, { revision: 1, readAt: T0 + 70_000 })
			);
			await raf(page);
			expect(await isEditFocused()).toBe(true);
		} finally {
			await close();
		}
	});

	it('finding 28: supports O3 type-ahead on titles even on selected rows and renders row warnings cleanly', async () => {
		const { page, close } = await openHarnessPage();
		try {
			const titles = [
				'alpha@example.org',
				'bravo@example.org',
				'charlie@example.org',
				'delta@example.org',
				'echo@example.org',
			];
			await page.evaluate(
				(batch) => {
					const el = document.querySelector('loam-batch-review') as HTMLElement & {
						batch: unknown;
					};
					el.batch = batch;
				},
				sampleBatch(5, {
					titleOf: (id) => titles[id - 1] ?? `sender${id}@example.org`,
				})
			);
			await raf(page);

			const hasWarning = await page.evaluate(() => {
				const warns = document
					.querySelector('loam-batch-review')
					?.shadowRoot?.querySelectorAll('.row-warning:not([hidden])');
				return (warns?.length ?? 0) > 0;
			});
			expect(hasWarning).toBe(true);

			await page.evaluate(() => {
				const el = document.querySelector('loam-batch-review');
				const lb = el?.shadowRoot?.querySelector('violet-listbox');
				const ctrl = lb?.shadowRoot?.querySelector('[part="control"]') as HTMLElement | null;
				ctrl?.focus();
			});
			await raf(page);

			await page.keyboard.press('d');
			await raf(page);
			const activeTitle = await page.evaluate(() =>
				document
					.querySelector('loam-batch-review')
					?.shadowRoot?.querySelector('[data-ref="detailPane"]')
					?.getAttribute('aria-label')
			);
			expect(activeTitle).toBe('delta@example.org');
		} finally {
			await close();
		}
	});
});
