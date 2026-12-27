/**
 * Right-click context menus in Firefox and WebKit (#5789): on macOS and Linux, `contextmenu` fires while
 * the secondary button is still down, before `pointerup`. Opening a `popover="auto"` menu during
 * `contextmenu` must survive the button release that follows, while a later press outside still closes it
 * and returns focus where it was. Shift+F10 and the pointer's own More button keep their behaviour.
 */
import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createNote, editorIdle, open } from '../documents/support';
import {
	type DeploymentSite,
	deploymentEntry,
	deploymentFile,
	ENGINE,
	launchEngine,
	openShell,
	packApp,
	serveDeployment,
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

const focusedOn = (page: Page) =>
	page.evaluate(() => {
		let element: Element | null = document.activeElement;
		const chain: Element[] = [];
		while (element) {
			chain.push(element);
			element = element.shadowRoot?.activeElement ?? null;
		}
		const last = chain.at(-1);
		const named = [...chain].reverse().find((each) => each.textContent?.trim());
		return {
			tag: last?.localName ?? '',
			role: last?.getAttribute('role') ?? null,
			label: last?.getAttribute('aria-label') ?? '',
			text: named?.textContent?.trim() ?? '',
			inTabMenu:
				last !== undefined &&
				chain.some((each) => each.localName === 'loam-editor-group') &&
				last.closest('.menu') !== null,
			inTreeMenu:
				last !== undefined &&
				chain.some((each) => each.localName === 'loam-tree') &&
				last.closest('.menu') !== null,
		};
	});

const isPopoverOpen = (page: Page, selector: string) =>
	page.locator(selector).evaluate((element) => element.matches(':popover-open'));

const settleFrames = (page: Page) =>
	page.evaluate(async () => {
		for (let i = 0; i < 3; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
	});

const documentsSection = async (page: Page) => {
	await page.locator('loam-rail').getByRole('button', { name: 'Documents', exact: true }).click();
	await page.locator('loam-documents-sidebar loam-tree').waitFor();
};

/** Click an inert spot in the title bar so light-dismiss runs without focusing another control. */
const clickOutside = async (page: Page) => {
	const box = await page.locator('loam-titlebar .mark').boundingBox();
	expect(box).not.toBeNull();
	await page.mouse.click(
		(box?.x ?? 0) + (box?.width ?? 0) / 2,
		(box?.y ?? 0) + (box?.height ?? 0) / 2
	);
};

describe(`Context menus on pointer release in ${ENGINE} (#5789)`, () => {
	it('a documents tree row menu stays open after right-click release, closes on press outside, and returns focus', async () => {
		const opened = await openShell(browser, site.origin);
		try {
			const { page } = opened;
			await surfacesIdle(page);
			const id = await createNote(page, 'Draft');
			await documentsSection(page);

			const row = page.locator(
				`loam-documents-sidebar loam-tree violet-tree-item[data-id="recent:${id}"]`
			);
			await row.waitFor();
			await row.focus();

			// Right-click the row: press down and let go.
			await row.locator(':scope > .label').click({ button: 'right' });
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(true);
			await expect.poll(async () => (await focusedOn(page)).role).toBe('menuitem');
			expect(
				await page.locator('loam-documents-sidebar loam-tree .menu').getAttribute('aria-label')
			).toBe('Actions for Draft');

			// A press outside closes it and focus goes back to the row.
			await clickOutside(page);
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(false);
			await expect.poll(async () => (await focusedOn(page)).text).toContain('Draft');

			// Shift+F10 and the row's More button still work.
			await row.focus();
			await page.keyboard.press('Shift+F10');
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(true);
			await page.keyboard.press('Escape');
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(false);
			await expect.poll(async () => (await focusedOn(page)).text).toContain('Draft');

			await row.locator(':scope > button.more').click();
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(true);
			await page.keyboard.press('Escape');
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(false);

			expect(opened.errors).toEqual([]);
		} finally {
			await opened.context.close();
		}
	});

	it('a document tab menu stays open after right-click release, closes on press outside, and returns focus', async () => {
		const opened = await openShell(browser, site.origin);
		try {
			const { page } = opened;
			await surfacesIdle(page);
			const alpha = await createNote(page, 'Alpha');
			const beta = await createNote(page, 'Beta');
			await open(page, alpha);
			await open(page, beta);
			await editorIdle(page);

			const alphaTab = page.locator('loam-editor-group [role="tab"]', { hasText: 'Alpha' });
			await alphaTab.waitFor();
			await alphaTab.focus();
			expect(await focusedOn(page)).toMatchObject({ role: 'tab', label: 'Alpha' });

			// Right-click Alpha's tab: press down and let go.
			await alphaTab.click({ button: 'right' });
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(true);
			await expect.poll(async () => (await focusedOn(page)).role).toBe('menuitem');
			expect(await page.locator('loam-editor-group .menu').getAttribute('aria-label')).toBe(
				'Actions for Alpha'
			);

			// A press outside closes it and focus goes back to where it was (Alpha's tab).
			await clickOutside(page);
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(false);
			await expect.poll(() => focusedOn(page)).toMatchObject({ role: 'tab', label: 'Alpha' });

			// Holding the right button down past any short timer still leaves the menu open once released.
			const alphaBox = await alphaTab.boundingBox();
			expect(alphaBox).not.toBeNull();
			await page.mouse.move(
				(alphaBox?.x ?? 0) + (alphaBox?.width ?? 0) / 2,
				(alphaBox?.y ?? 0) + (alphaBox?.height ?? 0) / 2
			);
			await page.mouse.down({ button: 'right' });
			await page.waitForTimeout(200);
			await page.mouse.up({ button: 'right' });
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(true);
			await clickOutside(page);
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(false);
			await expect.poll(() => focusedOn(page)).toMatchObject({ role: 'tab', label: 'Alpha' });

			// Shift+F10 and the tab's own menu button still work; More returns focus to what had it (Alpha).
			await alphaTab.focus();
			await page.keyboard.press('Shift+F10');
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(true);
			await page.keyboard.press('Escape');
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(false);
			await expect.poll(() => focusedOn(page)).toMatchObject({ role: 'tab', label: 'Alpha' });

			await alphaTab.focus();
			await page.locator('loam-editor-group .item', { hasText: 'Beta' }).locator('.more').click();
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(true);
			await page.keyboard.press('Escape');
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(false);
			await expect.poll(() => focusedOn(page)).toMatchObject({ role: 'tab', label: 'Alpha' });

			expect(opened.errors).toEqual([]);
		} finally {
			await opened.context.close();
		}
	});

	it('clicking a text field after right-clicking a tab or row keeps focus in the field so typing reaches it (#6137)', async () => {
		const opened = await openShell(browser, site.origin);
		try {
			const { page } = opened;
			await surfacesIdle(page);
			const alpha = await createNote(page, 'Alpha');
			await open(page, alpha);
			await editorIdle(page);

			const tab = page.locator('loam-editor-group [role="tab"]', { hasText: 'Alpha' });
			const textarea = page.locator('loam-editor-frame[data-tab="t1"] textarea');
			const row = page.locator(
				`loam-documents-sidebar loam-tree violet-tree-item[data-id="recent:${alpha}"]`
			);
			await tab.waitFor();
			await textarea.waitFor();
			await row.waitFor();

			await tab.click({ button: 'right' });
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(true);
			await textarea.click();
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(false);
			await settleFrames(page);
			expect((await focusedOn(page)).tag).toBe('textarea');
			await page.keyboard.type('from tab');
			expect(await textarea.inputValue()).toContain('from tab');

			await row.locator(':scope > .label').click({ button: 'right' });
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(true);
			await textarea.click();
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(false);
			await settleFrames(page);
			expect((await focusedOn(page)).tag).toBe('textarea');
			await page.keyboard.type(' and row');
			expect(await textarea.inputValue()).toContain('from tab and row');

			expect(opened.errors).toEqual([]);
		} finally {
			await opened.context.close();
		}
	});

	it('right-clicking a row while a tab menu is open (and vice versa) keeps focus in the new menu for arrows and Escape (#6137)', async () => {
		const opened = await openShell(browser, site.origin);
		try {
			const { page } = opened;
			await surfacesIdle(page);
			const alpha = await createNote(page, 'Alpha');
			await open(page, alpha);
			await editorIdle(page);

			const tab = page.locator('loam-editor-group [role="tab"]', { hasText: 'Alpha' });
			const row = page.locator(
				`loam-documents-sidebar loam-tree violet-tree-item[data-id="recent:${alpha}"]`
			);
			await tab.waitFor();
			await row.waitFor();

			// Tab menu -> right-click row.
			await tab.click({ button: 'right' });
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(true);
			await row.locator(':scope > .label').click({ button: 'right' });
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(true);
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(false);
			await settleFrames(page);
			const firstRowItem = await focusedOn(page);
			expect(firstRowItem).toMatchObject({ role: 'menuitem', inTreeMenu: true });

			await page.keyboard.press('ArrowDown');
			const secondRowItem = await focusedOn(page);
			expect(secondRowItem).toMatchObject({ role: 'menuitem', inTreeMenu: true });
			expect(secondRowItem.text).not.toBe(firstRowItem.text);

			await page.keyboard.press('Escape');
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(false);
			await settleFrames(page);
			expect((await focusedOn(page)).text).toContain('Alpha');

			// Row menu -> right-click tab.
			await row.locator(':scope > .label').click({ button: 'right' });
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(true);
			await tab.click({ button: 'right' });
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(true);
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(false);
			await settleFrames(page);
			const firstTabItem = await focusedOn(page);
			expect(firstTabItem).toMatchObject({ role: 'menuitem', inTabMenu: true });

			await page.keyboard.press('ArrowDown');
			const secondTabItem = await focusedOn(page);
			expect(secondTabItem).toMatchObject({ role: 'menuitem', inTabMenu: true });
			expect(secondTabItem.text).not.toBe(firstTabItem.text);

			await page.keyboard.press('Escape');
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(false);
			await settleFrames(page);
			expect(await focusedOn(page)).toMatchObject({ role: 'tab', label: 'Alpha' });

			expect(opened.errors).toEqual([]);
		} finally {
			await opened.context.close();
		}
	});
});
