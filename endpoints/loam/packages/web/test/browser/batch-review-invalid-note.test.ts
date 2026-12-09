/**
 * F9a review finding 29: invalid phase renders `invalidReason` in `primaryNote` with `data-invalid="true"`.
 */

import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openShell, serveDist } from './harness';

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

describe('F9a browser: invalid phase primaryNote (finding 29)', () => {
	it('finding 29: shows invalidReason in primaryNote with data-invalid="true"', async () => {
		const opened = await openShell(browser, site.origin, {
			viewport: { width: 1280, height: 900 },
			reducedMotion: 'reduce',
		});
		try {
			const { page } = opened;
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
				const el = document.createElement('loam-batch-review');
				el.setAttribute('heading', 'Review 20 replies');
				main.append(el);
				document.body.append(main);
			});
			await raf(page);

			const batch = {
				batch: 'rs_invalid',
				copy: 1,
				revision: 1,
				readAt: T0,
				verbs: { act: 'Send', done: 'Sent', item: 'reply', items: 'replies' },
				irreversible: true,
				shared: [
					{
						key: 'sharedText',
						label: 'Your shared text',
						text: 'Thanks.',
						lines: 'body',
						source: 'yours',
					},
				],
				items: Array.from({ length: 20 }, (_, i) => ({
					id: i + 1,
					order: i + 1,
					title: {
						key: 'to',
						label: 'To',
						text: `sender${i + 1}@example.org`,
						lines: 'one',
						source: 'from mail',
					},
					state: 'ready',
					choosable: true,
					differs: false,
					compareTo: 'sharedText',
					fields: [
						{
							key: 'sharedText',
							label: 'Reply text',
							text: 'Thanks.',
							lines: 'body',
							source: 'yours',
						},
					],
					writer: 'You',
				})),
				ceiling: { head: 11, perItem: 12, perDone: 1, entries: '/replyset/replies' },
			};

			await page.evaluate(async (b) => {
				const el = document.querySelector('loam-batch-review') as HTMLElement & {
					batch: unknown;
					previews: unknown[];
					handlePrimary(): Promise<void>;
				};
				el.batch = b;
				await el.handlePrimary();
				el.previews = [
					{
						part: 1,
						ids: Array.from({ length: 15 }, (_, i) => i + 1),
						copy: 1,
						revision: 1,
						readAt: Date.UTC(2026, 11, 9, 10, 42),
						raw: {
							replyset: {
								replies: Array.from({ length: 15 }, (_, i) => ({
									id: i + 1,
									text: i === 0 ? 'x'.repeat(70_000) : 'ok',
								})),
							},
						},
						items: [],
					},
				];
			}, batch);
			await raf(page);

			const note = await page.evaluate(() => {
				const el = document
					.querySelector('loam-batch-review')
					?.shadowRoot?.querySelector('[data-ref="primaryNote"]');
				return {
					text: el?.textContent?.trim() ?? '',
					invalidAttr: el?.getAttribute('data-invalid'),
				};
			});
			expect(note.text).toContain('Shorten it or your shared text');
			expect(note.invalidAttr).toBe('true');
		} finally {
			await opened.context.close();
		}
	});
});
