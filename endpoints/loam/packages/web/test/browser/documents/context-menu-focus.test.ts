/**
 * Context-menu focus return and fallbacks in Chromium (#6137): closing a tab's or document row's menu
 * returns focus only when focus is still in the menu or nowhere, never stealing it from a text field or
 * another menu, and falls back to the tab, another tab or row, or the section's heading when what held
 * focus is gone or hidden.
 */

import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	agentCall,
	type DeploymentSite,
	deploymentEntry,
	deploymentFile,
	kernelCall,
	openShell,
	packApp,
	serveDeployment,
	surfacesIdle,
} from '../harness';
import { createNote, editorIdle, open } from './support';

let browser: Browser;
let site: DeploymentSite;

beforeAll(async () => {
	browser = await chromium.launch();
	site = await serveDeployment({
		config: deploymentFile(
			deploymentEntry('hello', await packApp('hello')),
			deploymentEntry('notes', await packApp('notes', 'anywhere'))
		),
	});
});

afterAll(async () => {
	await site?.close();
	await browser?.close();
});

interface FocusInfo {
	tag: string;
	role: string | null;
	label: string;
	text: string;
	inTabMenu: boolean;
	inTreeMenu: boolean;
	inProjectsHeading: boolean;
	inDocumentsHeading: boolean;
}

const settleFrames = (page: Page) =>
	page.evaluate(async () => {
		for (let i = 0; i < 3; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
	});

const focusedOn = (page: Page): Promise<FocusInfo> =>
	page.evaluate(() => {
		let element: Element | null = document.activeElement;
		const chain: Element[] = [];
		while (element) {
			chain.push(element);
			element = element.shadowRoot?.activeElement ?? null;
		}
		const last = chain.at(-1) ?? null;
		const named = [...chain].reverse().find((each) => each.textContent?.trim());
		const inTabMenu =
			last !== null &&
			chain.some((each) => each.localName === 'loam-editor-group') &&
			last.closest('.menu') !== null;
		const inTreeMenu =
			last !== null &&
			chain.some((each) => each.localName === 'loam-tree') &&
			last.closest('.menu') !== null;
		const inProjectsHeading =
			last?.localName === 'h1' && chain.some((each) => each.localName === 'loam-projects-section');
		const inDocumentsHeading =
			last?.localName === 'h1' && chain.some((each) => each.localName === 'loam-documents-section');
		return {
			tag: last?.localName ?? '',
			role: last?.getAttribute('role') ?? null,
			label: last?.getAttribute('aria-label') ?? '',
			text: named?.textContent?.trim() ?? '',
			inTabMenu,
			inTreeMenu,
			inProjectsHeading,
			inDocumentsHeading,
		};
	});

const isPopoverOpen = (page: Page, selector: string) =>
	page.locator(selector).evaluate((element) => element.matches(':popover-open'));

async function withShell(run: (page: Page) => Promise<void>): Promise<void> {
	const opened = await openShell(browser, site.origin);
	try {
		await surfacesIdle(opened.page);
		await run(opened.page);
		expect(opened.errors).toEqual([]);
	} finally {
		await opened.context.close();
	}
}

describe('Context menu focus return and fallback (#6137)', () => {
	it('step 1: clicking a text field after right-clicking a tab or row keeps focus in the field so typing reaches it', async () => {
		await withShell(async (page) => {
			const alpha = await createNote(page, 'Alpha');
			await open(page, alpha);
			await editorIdle(page);

			const tab = page.locator('loam-editor-group [role="tab"]', { hasText: 'Alpha' });
			const textarea = page.locator('loam-editor-frame[data-tab="t1"] textarea');
			const row = page.locator(
				`loam-documents-sidebar loam-tree violet-tree-item[data-id="doc:${alpha}"]`
			);
			await tab.waitFor();
			await textarea.waitFor();
			await row.waitFor();

			// Right-click a tab, then click into the note's text field and type.
			await tab.click({ button: 'right' });
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(true);
			await textarea.click();
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(false);
			await settleFrames(page);
			expect((await focusedOn(page)).tag).toBe('textarea');
			await page.keyboard.type('from tab');
			expect(await textarea.inputValue()).toContain('from tab');

			// Right-click a document row, then click into the note's text field and type.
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
		});
	});

	it('step 2: right-clicking a row while a tab menu is open (and vice versa) keeps focus in the new menu for arrows and Escape', async () => {
		await withShell(async (page) => {
			const alpha = await createNote(page, 'Alpha');
			await open(page, alpha);
			await editorIdle(page);

			const tab = page.locator('loam-editor-group [role="tab"]', { hasText: 'Alpha' });
			const row = page.locator(
				`loam-documents-sidebar loam-tree violet-tree-item[data-id="doc:${alpha}"]`
			);
			await tab.waitFor();
			await row.waitFor();

			// Tab menu -> right-click document row.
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
		});
	});

	it('step 3: pressing More on a tab from the New menu or project switcher, then Escape, falls back to the tab', async () => {
		await withShell(async (page) => {
			const alpha = await createNote(page, 'Alpha');
			await open(page, alpha);
			await editorIdle(page);

			const tabItem = page.locator('loam-editor-group .item[data-tab="t1"]');
			await tabItem.waitFor();

			// From the New menu -> More on a tab -> Escape.
			await page.locator('loam-documents-sidebar .new button').click();
			await page.locator('loam-new-menu violet-menu-item').first().waitFor({ state: 'visible' });
			await tabItem.hover();
			await tabItem.locator('.more').click();
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(true);
			await page.keyboard.press('Escape');
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(false);
			await settleFrames(page);
			expect(await focusedOn(page)).toMatchObject({ role: 'tab', label: 'Alpha' });

			// From the project switcher -> More on a tab -> Escape.
			await page.locator('loam-project-switcher button').first().click();
			await page.locator('loam-project-list violet-listbox').waitFor({ state: 'visible' });
			await tabItem.hover();
			await tabItem.locator('.more').click();
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(true);
			await page.keyboard.press('Escape');
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(false);
			await settleFrames(page);
			expect(await focusedOn(page)).toMatchObject({ role: 'tab', label: 'Alpha' });
		});
	});

	it('step 4: pressing Escape after an agent closes the menu tab or trashes the menu row falls back to a remaining tab or row', async () => {
		await withShell(async (page) => {
			const alpha = await createNote(page, 'Alpha');
			const beta = await createNote(page, 'Beta');
			await open(page, alpha);
			await open(page, beta);
			await editorIdle(page);

			// Tab menu -> agent closes that tab -> Escape -> focus goes to remaining tab Beta.
			const alphaTab = page.locator('loam-editor-group [role="tab"]', { hasText: 'Alpha' });
			await alphaTab.click({ button: 'right' });
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(true);

			await agentCall(page, 'editor-close', { tab: 't1' });
			await editorIdle(page);

			await page.keyboard.press('Escape');
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(false);
			await settleFrames(page);
			expect(await focusedOn(page)).toMatchObject({ role: 'tab', label: 'Beta' });

			// Row menu -> agent trashes that document -> Escape -> focus goes to a remaining tree row.
			const alphaRow = page.locator(
				`loam-documents-sidebar loam-tree violet-tree-item[data-id="doc:${alpha}"]`
			);
			await alphaRow.waitFor();
			await alphaRow.locator(':scope > .label').click({ button: 'right' });
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(true);

			await agentCall(page, 'document-trash', { document: alpha });
			await alphaRow.waitFor({ state: 'detached' });

			await page.keyboard.press('Escape');
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(false);
			await settleFrames(page);
			const afterTrash = await focusedOn(page);
			expect(afterTrash.tag).toBe('violet-tree-item');
			expect(afterTrash.text).toContain('Beta');
		});
	});

	it('step 4 (split close): closing the only tab of a split group while its menu is open moves focus to the remaining group tab', async () => {
		await withShell(async (page) => {
			const alpha = await createNote(page, 'Alpha');
			const beta = await createNote(page, 'Beta');
			await open(page, alpha);
			await open(page, beta, { group: 'beside' });
			await editorIdle(page);

			const betaTab = page.locator('loam-editor-group [role="tab"]', { hasText: 'Beta' });
			await betaTab.focus();
			await page.keyboard.press('Shift+F10');
			await expect
				.poll(() => isPopoverOpen(page, 'loam-editor-group:nth-of-type(2) .menu'))
				.toBe(true);

			await agentCall(page, 'editor-close', { tab: 't2' });
			await editorIdle(page);
			await settleFrames(page);
			expect(await focusedOn(page)).toMatchObject({ role: 'tab', label: 'Alpha' });
		});
	});

	it('step 4 (split move): moving the only tab of a split group while its menu is open follows the tab to its new group', async () => {
		await withShell(async (page) => {
			const alpha = await createNote(page, 'Alpha');
			const beta = await createNote(page, 'Beta');
			await open(page, alpha);
			await open(page, beta, { group: 'beside' });
			await editorIdle(page);

			const betaTab = page.locator('loam-editor-group [role="tab"]', { hasText: 'Beta' });
			await betaTab.click({ button: 'right' });
			await expect
				.poll(() => isPopoverOpen(page, 'loam-editor-group:nth-of-type(2) .menu'))
				.toBe(true);

			await agentCall(page, 'editor-move', { tab: 't2', group: 'g1' });
			await editorIdle(page);
			await settleFrames(page);
			expect(await focusedOn(page)).toMatchObject({ role: 'tab', label: 'Beta' });
		});
	});

	it('step 4 (nearest row): trashing a non-first document row while its menu is open focuses the nearest sibling row on Escape', async () => {
		await withShell(async (page) => {
			const alpha = await createNote(page, 'Alpha');
			const beta = await createNote(page, 'Beta');
			await createNote(page, 'Gamma');
			await open(page, alpha);
			await open(page, beta);
			await editorIdle(page);

			const rows = page.locator(
				'loam-documents-sidebar loam-tree violet-tree-item[data-id^="doc:"]'
			);
			await expect.poll(() => rows.count()).toBe(3);
			const middleId = await rows.nth(1).getAttribute('data-id');
			const expectedNeighborTitle = (
				await rows.nth(2).locator(':scope > .label').textContent()
			)?.trim();
			const docId = (middleId ?? '').replace(/^doc:/, '');
			const targetRow = page.locator(
				`loam-documents-sidebar loam-tree violet-tree-item[data-id="${middleId}"]`
			);
			await targetRow.locator(':scope > .label').click({ button: 'right' });
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(true);

			await agentCall(page, 'document-trash', { document: docId });
			await targetRow.waitFor({ state: 'detached' });

			await page.keyboard.press('Escape');
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(false);
			await settleFrames(page);
			const afterTrash = await focusedOn(page);
			expect(afterTrash.tag).toBe('violet-tree-item');
			expect(afterTrash.text).toContain(expectedNeighborTitle ?? '');
		});
	});

	it('step 5: closing every tab while a tab menu is open moves focus to the Documents section heading', async () => {
		await withShell(async (page) => {
			const alpha = await createNote(page, 'Alpha');
			await open(page, alpha);
			await editorIdle(page);

			const alphaTab = page.locator('loam-editor-group [role="tab"]', { hasText: 'Alpha' });
			await alphaTab.click({ button: 'right' });
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(true);

			await agentCall(page, 'editor-close', { tab: 't1' });
			await editorIdle(page);
			await page.locator('loam-documents-section h1').waitFor({ state: 'visible' });
			await settleFrames(page);

			expect(await focusedOn(page)).toMatchObject({
				tag: 'h1',
				inDocumentsHeading: true,
			});
		});
	});

	it('step 6: opening another section while a row menu is open moves focus to the new section heading (cold and warm)', async () => {
		// Cold: fresh shell where `sections` has not loaded before `section-open`.
		await withShell(async (page) => {
			const alpha = await createNote(page, 'Alpha');
			await open(page, alpha);
			await editorIdle(page);

			const alphaRow = page.locator(
				`loam-documents-sidebar loam-tree violet-tree-item[data-id="doc:${alpha}"]`
			);
			await alphaRow.waitFor();
			await alphaRow.locator(':scope > .label').click({ button: 'right' });
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(true);

			await agentCall(page, 'section-open', { section: 'projects' });
			await page.locator('loam-projects-section h1').waitFor({ state: 'visible' });
			await expect
				.poll(() => focusedOn(page))
				.toMatchObject({
					tag: 'h1',
					inProjectsHeading: true,
				});

			// Warm: `sections` is already loaded when switching back from documents.
			await open(page, alpha);
			await editorIdle(page);
			await alphaRow.waitFor();
			await alphaRow.locator(':scope > .label').click({ button: 'right' });
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(true);

			await agentCall(page, 'section-open', { section: 'projects' });
			await page.locator('loam-projects-section h1').waitFor({ state: 'visible' });
			await expect
				.poll(() => focusedOn(page))
				.toMatchObject({
					tag: 'h1',
					inProjectsHeading: true,
				});
		});
	});

	it('step 6 (project): with the project gone under an open row menu, focus goes to a heading or main, not nowhere (#6078)', async () => {
		await withShell(async (page) => {
			await kernelCall(page, 'project-create', { name: 'Atlas' });
			await kernelCall(page, 'scope-set', { project: null });
			const alpha = await createNote(page, 'Alpha');
			await open(page, alpha);
			await editorIdle(page);
			const row = page.locator(
				`loam-documents-sidebar loam-tree violet-tree-item[data-id="doc:${alpha}"]`
			);
			await row.locator(':scope > .label').click({ button: 'right' });
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(true);

			await agentCall(page, 'scope-set', { project: 'atlas' });
			await row.waitFor({ state: 'detached' });
			await settleFrames(page);
			expect(await isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu')).toBe(false);
			expect((await focusedOn(page)).tag).toMatch(/^(h1|loam-main)$/);
		});
	});
});
