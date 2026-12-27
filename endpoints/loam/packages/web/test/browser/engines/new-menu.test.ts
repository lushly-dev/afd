/**
 * New's menu by pointer in Firefox and WebKit (#4572): the panel of `loam-new-menu`, laid over the sidebar's New document
 * button, opens below the button, and a click on one of its entries chooses it. Chromium's, and the menu by keyboard,
 * are P2-D8's (`documents/new.test.ts`), which `vitest.browser.config.ts` runs; `vitest.engines.config.ts` runs this
 * file in Firefox and WebKit.
 */
import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest';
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
		config: deploymentFile(deploymentEntry('notes', await packApp('notes', 'anywhere'))),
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

/**
 * If the test fails, print what the page saw of New's press, and what became of it 5 s later (#5490): Playwright's
 * click resolves even when no event reached the page, so a lost press, a menu that opens late or never, and one that
 * closes at once all leave the same `aria-expanded`. It only listens, and asserts nothing.
 */
async function traceOnFailure(page: Page): Promise<void> {
	await page.evaluate(() => {
		const seen: string[] = [];
		const trace: { seen: string[]; holder?: Element } = { seen };
		(window as unknown as { newTrace: typeof trace }).newTrace = trace;
		const note = (what: string) => seen.push(`${Math.round(performance.now())} ms: ${what}`);
		for (const type of ['pointerdown', 'pointerup', 'click'])
			window.addEventListener(
				type,
				(event) => {
					const path = event.composedPath() as Element[];
					const on = path.find(({ localName }) => localName === 'button') ?? (path[0] as Element);
					note(`${type} on ${on.localName} "${on.ariaLabel ?? on.textContent?.trim()}"`);
				},
				{ capture: true }
			);
		const shows = (event: Event) => note(`panel ${(event as ToggleEvent).newState}`);
		const observer = new MutationObserver((records) => {
			for (const { type, oldValue, addedNodes } of records) {
				if (type === 'attributes') note(`aria-expanded was ${oldValue}`);
				for (const added of addedNodes) {
					note('menu added');
					// `beforetoggle`, since an open and a close in one task merge into a `toggle` that changes nothing.
					const menu = (added as Element).shadowRoot?.querySelector('violet-menu');
					const panel = menu?.shadowRoot?.querySelector('[popover]');
					panel?.addEventListener('beforetoggle', shows);
				}
			}
		});
		// The documents sidebar, which holds New, comes with a later press: watched from the frame it is there.
		const watch = () => {
			const sidebar = document
				.querySelector('loam-shell')
				?.shadowRoot?.querySelector('loam-documents-sidebar');
			const holder = sidebar?.shadowRoot?.querySelector('.new');
			if (!holder) {
				requestAnimationFrame(watch);
				return;
			}
			trace.holder = holder;
			note('New is there');
			observer.observe(holder, {
				subtree: true,
				childList: true,
				attributeFilter: ['aria-expanded'],
				attributeOldValue: true,
			});
		};
		watch();
	});
	const print = async (when: string) => {
		const at = await page.evaluate(() => `${Math.round(performance.now())} ms`);
		const expanded = await newButton(page)
			.getAttribute('aria-expanded', { timeout: 5_000 })
			.catch(() => 'not read');
		// A replaced sidebar has a new button, which nothing here watches.
		const seen = await page.evaluate(() => {
			const { seen, holder } = (
				window as unknown as { newTrace: { seen: string[]; holder?: Element } }
			).newTrace;
			return holder?.isConnected === false ? [...seen, 'New was replaced or removed'] : seen;
		});
		console.error(
			[`New's press, ${when} (${at}, aria-expanded ${expanded}):`, ...seen].join('\n  ')
		);
	};
	// A page that has gone must not add its own error to the test's.
	onTestFailed(async () => {
		try {
			await print('at the failure');
			await page.waitForTimeout(5_000);
			await print('5 s later');
		} catch (error) {
			console.error(`New's press could not be read: ${error}`);
		}
	});
}

describe(`New by pointer in ${ENGINE}`, () => {
	it('the panel opens below New, and a click on an entry chooses it (#4572)', async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		await traceOnFailure(page);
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
