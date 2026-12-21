/**
 * New's menu by pointer in Firefox and WebKit (#4572): the panel of `loam-new-menu`, laid over the sidebar's New document
 * button, opens below the button, and a click on one of its entries chooses it. Chromium's, and the menu by keyboard,
 * are P2-D8's (`documents/new.test.ts`), which `vitest.browser.config.ts` runs; `vitest.engines.config.ts` runs this
 * file in Firefox and WebKit.
 */
import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	type DeploymentSite,
	deploymentEntry,
	deploymentFile,
	ENGINE,
	journal,
	launchEngine,
	openShell,
	packApp,
	serveDeployment,
	settle,
	surfacesIdle,
} from '../harness';

let browser: Browser;
let site: DeploymentSite;
beforeAll(async () => {
	site = await serveDeployment({
		config: deploymentFile(deploymentEntry('notes', await packApp('notes'))),
	});
	browser = await launchEngine();
}, 120_000);
afterAll(async () => {
	await browser?.close();
	await site?.close();
});

const newButton = (page: Page) => page.locator('loam-documents-sidebar .new > button');
const entry = (page: Page, name: string) =>
	page.locator('loam-new-menu violet-menu-item').filter({ hasText: name });

describe(`New by pointer in ${ENGINE}`, () => {
	it('the panel opens below New, and a click on an entry chooses it (#4572)', async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		await surfacesIdle(page);
		await page.locator('loam-rail').getByRole('button', { name: 'Documents', exact: true }).click();
		await newButton(page).click();
		await expect.poll(() => newButton(page).getAttribute('aria-expanded')).toBe('true');
		const item = entry(page, 'Blank note');
		await item.waitFor();
		// Below the button, not over it: the panel is anchored to the button's box.
		const button = await newButton(page).boundingBox();
		const box = await item.boundingBox();
		expect(button && box && box.y >= button.y + button.height).toBe(true);
		// What the page's own hit test finds at the entry's centre: the entry, not what lies under the panel.
		const centre = {
			x: (box?.x ?? 0) + (box?.width ?? 0) / 2,
			y: (box?.y ?? 0) + (box?.height ?? 0) / 2,
		};
		await page.evaluate(() => {
			const seen = window as unknown as { pressedOn?: string };
			window.addEventListener(
				'pointerdown',
				(event) => {
					const target = event.composedPath()[0];
					const root = target instanceof Node ? target.getRootNode() : null;
					seen.pressedOn =
						root instanceof ShadowRoot
							? root.host.localName
							: String((target as Element)?.localName);
				},
				{ capture: true, once: true }
			);
		});
		await page.mouse.click(centre.x, centre.y);
		expect(await page.evaluate(() => (window as unknown as { pressedOn?: string }).pressedOn)).toBe(
			'violet-menu-item'
		);
		await expect
			.poll(async () =>
				(await journal(page))
					.filter((each) => each.command === 'document-create')
					.map((each) => each.input)
			)
			.toEqual([expect.objectContaining({ type: 'notes', template: 'blank' })]);
		await expect.poll(() => newButton(page).getAttribute('aria-expanded')).toBe('false');
		await settle(page);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});
});
