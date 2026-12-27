/**
 * New while what it needs is still on its way (documents specification, 7), in Chromium: what is chosen is made in the project
 * the person was in, from each of the ways in, and a press opens the menu of its own project, by its own key.
 */
import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	type DeploymentSite,
	focused,
	kernelCall,
	launchEngine,
	openShell,
	settle,
	surfacesIdle,
} from '../harness';
import { newButton, panel, seen, servePanel, show } from './folder-support';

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

/** Shop, which is open, and Other. */
async function shops() {
	const opened = await openShell(browser, site.root);
	const { page } = opened;
	await surfacesIdle(page);
	await kernelCall(page, 'project-create', { name: 'Other' });
	await kernelCall(page, 'project-create', { name: 'Shop' });
	await show(page);
	return opened;
}
const item = (page: Page, id: string) =>
	page.locator(`loam-new-menu violet-menu-item[data-new="${id}"]`);
const isOpen = async (page: Page) =>
	(await newButton(page).getAttribute('aria-expanded')) === 'true';
const count = async (page: Page, project: string) =>
	((await kernelCall(page, 'document-list', { project })) as { data: { total: number } }).data
		.total;
/** The next answer to `new-list` waits until what this answers is called; the ones after it do not. */
async function holdOffer(page: Page) {
	await page.evaluate(() => {
		const held = window as unknown as { offer?: () => void };
		const { kernel } = document.querySelector('loam-shell') as unknown as {
			kernel: { call(name: string, ...rest: unknown[]): Promise<unknown> };
		};
		const call = kernel.call.bind(kernel);
		kernel.call = async (name, ...rest) => {
			const answer = await call(name, ...rest);
			if (name === 'new-list' && !held.offer)
				await new Promise<void>((resolve) => {
					held.offer = resolve;
				});
			return answer;
		};
	});
	return {
		waits: () => page.evaluate(() => 'offer' in window),
		go: () => page.evaluate(() => (window as unknown as { offer(): void }).offer()),
	};
}

describe('New, chosen before its code has come', { timeout: 90_000 }, () => {
	it.each(['the menu', 'the palette', 'the Documents page'])(
		'makes it in the project the person was in, from %s',
		async (way) => {
			const { page, context, errors } = await shops();
			let asked = false;
			let go = () => {};
			const held = new Promise<void>((resolve) => {
				go = resolve;
			});
			await page.route(/\/assets\/run-new-[\w-]{8}\.js$/, async (route) => {
				asked = true;
				await held;
				return route.continue();
			});
			if (way === 'the menu') {
				await newButton(page).click();
				await item(page, 'notes/blank').click();
			} else if (way === 'the palette') {
				await kernelCall(page, 'palette-open');
				await page.locator('loam-palette input.field').fill('new');
				await page.locator('loam-palette violet-option', { hasText: 'New: Note' }).click();
			} else
				await page
					.locator('loam-documents-section')
					.getByRole('button', { name: 'New Note' })
					.click();
			await seen(() => asked).toBe(true);
			await show(page, 'other');
			go();
			await seen(async () => (await count(page, 'shop')) + (await count(page, 'other'))).toBe(1);
			expect(await count(page, 'shop')).toBe(1);
			expect(errors).toEqual([]);
			await context.close();
		}
	);
});

describe('New, pressed while it reads what it offers', { timeout: 60_000 }, () => {
	it('opens for a press in the next project, though the one before still reads', async () => {
		const { page, context, errors } = await shops();
		const offer = await holdOffer(page);
		await newButton(page).click();
		await seen(offer.waits).toBe(true);
		await show(page, 'other');
		await newButton(page).click();
		await seen(() => isOpen(page)).toBe(true);
		await offer.go();
		await settle(page);
		expect(await isOpen(page)).toBe(true);
		expect(errors).toEqual([]);
		await context.close();
	});

	it('opens by the last key', async () => {
		const { page, context } = await shops();
		const offer = await holdOffer(page);
		await newButton(page).focus();
		await page.keyboard.press('ArrowDown');
		await seen(offer.waits).toBe(true);
		await page.keyboard.press('ArrowUp');
		await settle(page);
		await offer.go();
		await seen(() => isOpen(page)).toBe(true);
		// Folder is the last.
		await seen(async () => (await focused(page)).role).toBe('menuitem');
		expect(
			await panel(page)
				.locator('loam-new-menu')
				.evaluate((menu) => {
					const at = menu.shadowRoot?.activeElement as HTMLElement | null;
					return at?.dataset.new;
				})
		).toBe('folder');
		await context.close();
	});
});
