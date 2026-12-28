/**
 * View-state choices made just before the window closes, inside the 300 ms debounce (#6193):
 * changing the documents list order and sidebar width, closing the page at once without waiting
 * for the debounce or calling `kernel.flush()`, and finding both choices on the next visit in
 * Firefox and WebKit (`vitest.engines.config.ts`).
 */
import type { Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { make, panel, rows, seen, servePanel, shop, show } from '../documents/folder-support';
import {
	closeAndRelease,
	type DeploymentSite,
	ENGINE,
	kernelCall,
	launchEngine,
	layoutOf,
	openShell,
	surfacesIdle,
} from '../harness';

let browser: Browser;
let site: DeploymentSite;
beforeAll(async () => {
	site = await servePanel();
	browser = await launchEngine();
}, 120_000);
afterAll(async () => {
	await browser?.close();
	await site?.close();
});

describe(`view-state on immediate page close in ${ENGINE}`, {
	timeout: ENGINE === 'webkit' ? 180_000 : 60_000,
}, () => {
	it('keeps the documents list order and sidebar width when the page closes at once (#6193)', async () => {
		const opened = await shop(browser, site);
		const { page, context } = opened;
		await make(page, 'checklist', 'Zebra');
		await seen(() => rows(page)).toEqual(['Brief', 'Sans', 'Zebra', 'Trash']);

		// Change the sidebar width first, then the documents list order right before closing so the
		// order change immediately precedes `pagehide` well inside the 300 ms debounce even on slow
		// WebKit runners, never calling `kernel.flush()` or waiting for the debounce timer.
		await kernelCall(page, 'layout-set', { sidebar: { width: 333 } });
		await page.evaluate(() => {
			const shell = document.querySelector('loam-shell') as unknown as {
				kernel: { subscribe(fn: (event: { command: string }) => void): () => void };
			};
			(window as unknown as { __viewStateSaved?: Promise<void> }).__viewStateSaved = new Promise(
				(resolve) => {
					const off = shell.kernel.subscribe((event) => {
						if (event.command === 'view-state-set') {
							off();
							resolve();
						}
					});
				}
			);
		});

		const sort = panel(page).getByRole('combobox', { name: 'Sort by' });
		await sort.selectOption('type');
		await page.evaluate(
			() => (window as unknown as { __viewStateSaved: Promise<void> }).__viewStateSaved
		);
		expect(opened.errors).toEqual([]);

		// Close immediately — only `pagehide` runs.
		await closeAndRelease(opened, site.root);

		const again = await openShell(browser, site.root, {}, context);
		await surfacesIdle(again.page);
		await show(again.page);
		await seen(() => rows(again.page)).toEqual(['Brief', 'Zebra', 'Sans', 'Trash']);
		await seen(() =>
			panel(again.page).getByRole('combobox', { name: 'Sort by' }).inputValue()
		).toBe('type');
		expect((await layoutOf(again.page)).sidebar.width).toBe(333);
		expect(again.errors).toEqual([]);
		await context.close();
	});
});
