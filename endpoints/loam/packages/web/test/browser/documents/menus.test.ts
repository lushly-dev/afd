/**
 * Document menus in Chromium (menus specification, sections 6 to 8 and 12; D245 to D249):
 * M-1 to M-8 and M-19 to M-24 against real `checklist` (manifest v6) and `notes` apps on a
 * real sandboxed deployment.
 */

import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	agentCall,
	type DeploymentSite,
	deploymentEntry,
	deploymentFile,
	journal,
	kernelCall,
	openShell,
	packApp,
	serveDeployment,
	surfacesIdle,
} from '../harness';
import { checklistFrame, createNote, editorIdle, entriesOf } from './support';

let browser: Browser;
let site: DeploymentSite;

beforeAll(async () => {
	browser = await chromium.launch();
	const [hello, notes, checklist] = await Promise.all([
		packApp('hello'),
		packApp('notes', 'anywhere'),
		packApp('checklist', 'anywhere'),
	]);
	site = await serveDeployment({
		sandbox: true,
		config: deploymentFile(
			deploymentEntry('hello', hello),
			deploymentEntry('notes', notes),
			deploymentEntry('checklist', checklist)
		),
	});
}, 120_000);

afterAll(async () => {
	await site?.close();
	await browser?.close();
});

interface DeepFocusInfo {
	tag: string;
	role: string | null;
	label: string;
	text: string;
	dataId: string | null;
	dataTab: string | null;
	inRowMenu: boolean;
	inTabMenu: boolean;
	inTree: boolean;
	inSwitcher: boolean;
}

const focusInfo = (page: Page): Promise<DeepFocusInfo> =>
	page.evaluate(() => {
		let el: Element | null = document.activeElement;
		const chain: Element[] = [];
		while (el) {
			chain.push(el);
			el = el.shadowRoot?.activeElement ?? null;
		}
		const leaf = chain.at(-1) as HTMLElement | null;
		return {
			tag: leaf?.localName ?? '',
			role: leaf?.getAttribute('role') ?? null,
			label: leaf?.getAttribute('aria-label') ?? '',
			text: leaf?.textContent?.trim() ?? '',
			dataId: leaf?.dataset?.id ?? null,
			dataTab: leaf?.dataset?.tab ?? null,
			inRowMenu:
				leaf !== null &&
				chain.some((node) => node.localName === 'loam-tree') &&
				leaf.closest('.menu') !== null,
			inTabMenu:
				leaf !== null &&
				chain.some((node) => node.localName === 'loam-editor-group') &&
				leaf.closest('.menu') !== null,
			inTree: chain.some((node) => node.localName === 'violet-tree'),
			inSwitcher: chain.some(
				(node) => node.localName === 'loam-project-switcher' || node.localName === 'violet-listbox'
			),
		};
	});

const isPopoverOpen = (page: Page, selector: string) =>
	page.locator(selector).evaluate((el) => el.matches(':popover-open'));

async function setupAtlasChecklist(page: Page): Promise<{ checklistId: string; noteId: string }> {
	await surfacesIdle(page);
	await kernelCall(page, 'project-create', { name: 'Atlas' });
	await kernelCall(page, 'scope-set', { project: 'atlas' });
	const created = (await kernelCall(page, 'document-create', {
		type: 'checklist',
		title: 'Launch checklist',
	})) as { data: { id: string } };
	const checklistId = created.data.id;
	const added = (await kernelCall(page, 'checklist-item-add', {
		document: checklistId,
		text: 'Book the venue',
	})) as { data: { item: { id: string } } };
	await kernelCall(page, 'checklist-item-toggle', {
		document: checklistId,
		item: added.data.item.id,
	});
	const noteId = await createNote(page, 'Roadmap');
	await kernelCall(page, 'document-open', { document: checklistId });
	await editorIdle(page);
	return { checklistId, noteId };
}

describe('Document menus (docs/menus/spec.md)', () => {
	it('M-1, M-2, M-3, M-4: Shift+F10 opens row menu with From Checklist group, arrows wrap past separator/heading, Enter runs checklist-reset nested in journal', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		try {
			const { checklistId } = await setupAtlasChecklist(page);
			const row = page.locator(
				`loam-documents-sidebar loam-tree violet-tree-item[data-id="doc:${checklistId}"]`
			);
			const menu = page.locator('loam-documents-sidebar loam-tree .menu');
			await row.waitFor();

			// M-1: Shift+F10 opens "Actions for Launch checklist", focus on Open beside, separator + From Checklist after Trash.
			await row.focus();
			await page.keyboard.press('Shift+F10');
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(true);
			await menu.locator('[role="group"][aria-label="From Checklist"]').waitFor();

			expect(await menu.getAttribute('aria-label')).toBe('Actions for Launch checklist');
			expect((await focusInfo(page)).text).toBe('Open beside');

			const structure = await menu.evaluate((el) =>
				[...el.children].map((child) => ({
					role: child.getAttribute('role'),
					label: child.getAttribute('aria-label') ?? child.textContent?.trim(),
					items:
						child.getAttribute('role') === 'group'
							? [...child.querySelectorAll('[role="menuitem"]')].map((m) => m.textContent?.trim())
							: undefined,
				}))
			);
			const trashIdx = structure.findIndex((node) => node.label === 'Trash');
			expect(trashIdx).toBeGreaterThan(-1);
			expect(structure[trashIdx + 1]).toMatchObject({ role: 'separator' });
			expect(structure[trashIdx + 2]).toMatchObject({
				role: 'group',
				label: 'From Checklist',
				items: ['Untick every item'],
			});

			// M-3: navigate to Trash, press ArrowDown -> moves directly to Untick every item past separator & heading.
			for (let i = 0; i < trashIdx; i++) await page.keyboard.press('ArrowDown');
			expect((await focusInfo(page)).text).toBe('Trash');
			await page.keyboard.press('ArrowDown');
			expect((await focusInfo(page)).text).toBe('Untick every item');

			// M-2: press ArrowDown on last entry -> wraps to Open beside; ArrowUp goes back to Untick every item.
			await page.keyboard.press('ArrowDown');
			expect((await focusInfo(page)).text).toBe('Open beside');
			await page.keyboard.press('ArrowUp');
			expect((await focusInfo(page)).text).toBe('Untick every item');

			// M-4: Enter closes menu, returns focus to row, journals menu-run with nested checklist-reset, unticks all items.
			await page.keyboard.press('Enter');
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(false);
			await expect.poll(async () => (await focusInfo(page)).dataId).toBe(`doc:${checklistId}`);

			await expect
				.poll(async () => {
					const items = (
						(await agentCall(page, 'checklist-get', { document: checklistId })) as {
							data?: { items: Array<{ done: boolean }> };
						}
					).data?.items;
					return items?.every((item) => !item.done);
				})
				.toBe(true);

			const entries = await entriesOf(page);
			const menuRun = entries.find((e) => e.command === 'menu-run');
			const reset = entries.find(
				(e) => e.command === 'checklist-reset' && e.context?.parent === menuRun?.traceId
			);
			expect(menuRun).toBeDefined();
			expect(reset).toBeDefined();
			expect(opened.errors).toEqual([]);
		} finally {
			await opened.context.close();
		}
	}, 90_000);

	it('M-5, M-6, M-7: tab menu opens via ContextMenu with From Checklist after Copy for an agent, Escape returns focus to tab with no journal entry, pointer More returns focus to editor', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		try {
			await setupAtlasChecklist(page);
			const tab = page.locator('loam-editor-group [role="tab"][aria-selected="true"]').first();
			const menu = page.locator('loam-editor-group .menu');
			await tab.waitFor();

			const beforeCount = (await journal(page)).length;

			// M-5: ContextMenu key opens "Actions for Launch checklist" with From Checklist after Copy for an agent.
			await tab.focus();
			await page.keyboard.press('ContextMenu');
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(true);
			await menu.locator('[role="group"][aria-label="From Checklist"]').waitFor();

			expect(await menu.getAttribute('aria-label')).toBe('Actions for Launch checklist');
			const structure = await menu.evaluate((el) =>
				[...el.children].map((child) => ({
					role: child.getAttribute('role'),
					label: child.getAttribute('aria-label') ?? child.textContent?.trim(),
					items:
						child.getAttribute('role') === 'group'
							? [...child.querySelectorAll('[role="menuitem"]')].map((m) => m.textContent?.trim())
							: undefined,
				}))
			);
			const copyIdx = structure.findIndex((node) => node.label === 'Copy for an agent');
			expect(copyIdx).toBeGreaterThan(-1);
			expect(structure[copyIdx + 1]).toMatchObject({ role: 'separator' });
			expect(structure[copyIdx + 2]).toMatchObject({
				role: 'group',
				label: 'From Checklist',
				items: ['Untick every item'],
			});

			// M-6: Escape closes tab menu, focuses tab, and journals no menu or app command
			// (`loam-tab-menu` on main since #6397 calls `document-get` in `tab-changes.ts`).
			await page.keyboard.press('Escape');
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(false);
			expect((await focusInfo(page)).role).toBe('tab');
			const afterEscape = (await journal(page)).slice(beforeCount);
			expect(afterEscape.filter((entry) => entry.command !== 'document-get')).toEqual([]);

			// M-7: focus inside checklist editor frame, click tab's More button, press Escape -> focus returns to editor.
			const frame = await checklistFrame(page, 'Launch checklist');
			await frame.locator('input').first().focus();
			await page.locator('loam-editor-group .more').first().click();
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(true);
			await menu.locator('[role="group"][aria-label="From Checklist"]').waitFor();
			await page.keyboard.press('Escape');
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(false);
			await expect
				.poll(async () =>
					page.evaluate(() => {
						let el: Element | null = document.activeElement;
						while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
						return el?.localName ?? '';
					})
				)
				.toBe('iframe');
			expect(opened.errors).toEqual([]);
		} finally {
			await opened.context.close();
		}
	}, 90_000);

	it('M-8: delayed menu-list renders shell items immediately and appends From Checklist without moving focus, and stale answers for a replaced document are ignored', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		try {
			const { checklistId, noteId } = await setupAtlasChecklist(page);
			const row = page.locator(
				`loam-documents-sidebar loam-tree violet-tree-item[data-id="doc:${checklistId}"]`
			);
			const noteRow = page.locator(
				`loam-documents-sidebar loam-tree violet-tree-item[data-id="doc:${noteId}"]`
			);
			const menu = page.locator('loam-documents-sidebar loam-tree .menu');
			await row.waitFor();
			await noteRow.waitFor();

			// Hold menu-list unanswered until we explicitly release it.
			await page.evaluate(() => {
				const shell = document.querySelector('loam-shell') as unknown as {
					kernel: { call(name: string, ...args: unknown[]): Promise<unknown> };
				};
				const original = shell.kernel.call.bind(shell.kernel);
				let holds = 0;
				shell.kernel.call = async (name, ...args) => {
					if (name === 'menu-list' && holds < 2) {
						const tag = `release-menu-list-${++holds}`;
						await new Promise<void>((resolve) =>
							document.addEventListener(tag, () => resolve(), { once: true })
						);
						if (holds === 2) shell.kernel.call = original;
					}
					return original(name, ...args);
				};
			});

			await row.focus();
			await page.keyboard.press('Shift+F10');
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(true);
			expect((await focusInfo(page)).text).toBe('Open beside');
			expect(await menu.locator('[role="group"]').count()).toBe(0);

			// Move focus among shell items while menu-list is still pending.
			await page.keyboard.press('ArrowDown');
			expect((await focusInfo(page)).text).toBe('Rename');

			// Release first menu-list: group appears, focus stays on Rename.
			await page.evaluate(() => document.dispatchEvent(new Event('release-menu-list-1')));
			await menu.locator('[role="group"][aria-label="From Checklist"]').waitFor();
			expect((await focusInfo(page)).text).toBe('Rename');
			await page.keyboard.press('Escape');

			// Stale answer guard: open checklist menu (held), dismiss and open note row menu, then release checklist answer.
			await row.focus();
			await page.keyboard.press('Shift+F10');
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(true);
			await page.keyboard.press('Escape');
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(false);
			await noteRow.focus();
			await page.keyboard.press('Shift+F10');
			await expect.poll(() => menu.getAttribute('aria-label')).toBe('Actions for Roadmap');
			await page.evaluate(() => document.dispatchEvent(new Event('release-menu-list-2')));
			await page.waitForTimeout(100);
			// Checklist's stale answer must NOT appear in Roadmap's menu, and focus stays in Roadmap's menu.
			expect(await menu.locator('[role="group"]').count()).toBe(0);
			expect((await focusInfo(page)).text).toBe('Open beside');
			expect(opened.errors).toEqual([]);
		} finally {
			await opened.context.close();
		}
	}, 90_000);

	it('M-19, M-20, M-24: Tab dismisses out of tree, outside click focuses target, Mod+Alt+P opens project switcher', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		try {
			const { checklistId, noteId } = await setupAtlasChecklist(page);
			await kernelCall(page, 'document-open', { document: noteId });
			await editorIdle(page);
			const row = page.locator(
				`loam-documents-sidebar loam-tree violet-tree-item[data-id="doc:${checklistId}"]`
			);
			await row.waitFor();

			// M-19: Tab closes menu and leaves the tree.
			await row.focus();
			await page.keyboard.press('Shift+F10');
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(true);
			await page.keyboard.press('Tab');
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(false);
			expect((await focusInfo(page)).inTree).toBe(false);

			// M-20: clicking the note's textarea dismisses row menu and keeps focus in textarea.
			await row.focus();
			await page.keyboard.press('Shift+F10');
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(true);
			const textarea = page.locator('loam-editor-frame:not([hidden]) textarea').first();
			await textarea.click();
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(false);
			expect((await focusInfo(page)).tag).toBe('textarea');

			// M-24: Mod+Alt+P closes row menu and puts focus in the project switcher.
			await row.focus();
			await page.keyboard.press('Shift+F10');
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(true);
			const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
			await page.keyboard.press(`${mod}+Alt+p`);
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(false);
			await expect.poll(async () => (await focusInfo(page)).inSwitcher).toBe(true);
			expect(opened.errors).toEqual([]);
		} finally {
			await opened.context.close();
		}
	}, 90_000);

	it('M-21, M-22, M-23: row trashed keeps menu open and refuses app entry with MENU_ENTRY_UNAVAILABLE, editor-close closes tab menu, disabled app gives warning toast', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		try {
			const { checklistId, noteId } = await setupAtlasChecklist(page);
			await kernelCall(page, 'document-open', { document: noteId });
			await editorIdle(page);

			const row = page.locator(
				`loam-documents-sidebar loam-tree violet-tree-item[data-id="doc:${checklistId}"]`
			);
			const rowMenu = page.locator('loam-documents-sidebar loam-tree .menu');
			await row.waitFor();

			// M-23: disable checklist while row menu is open -> choosing Untick every item shows a warning toast.
			await row.focus();
			await page.keyboard.press('Shift+F10');
			await rowMenu.locator('[role="group"][aria-label="From Checklist"]').waitFor();
			await kernelCall(page, 'workspace-app-set', { instance: 'checklist', enabled: false });
			await rowMenu.locator('[data-menu-entry="checklist:checklist-reset"]').click();
			const warningToast = page.locator('loam-toast[tone="warning"]');
			await warningToast.waitFor({ state: 'visible' });
			expect(await warningToast.getAttribute('message')).toContain('Open the menu again');
			// Re-enable checklist so we can verify M-22 & M-21 cleanly.
			await kernelCall(page, 'workspace-app-set', { instance: 'checklist', enabled: true });

			// M-22: tab menu open -> editor-close closes that tab -> menu closes and focus goes to remaining tab.
			const checklistTab = page.locator('loam-editor-group [role="tab"]', {
				hasText: 'Launch checklist',
			});
			await checklistTab.focus();
			await page.keyboard.press('Shift+F10');
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(true);
			const tabId = await checklistTab.getAttribute('data-tab');
			await agentCall(page, 'editor-close', { tab: tabId });
			await editorIdle(page);
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(false);
			await expect.poll(async () => (await focusInfo(page)).role).toBe('tab');

			// M-22 (last tab): closing the last remaining tab while its menu is open closes menu and focuses section (not body).
			const lastTab = page.locator('loam-editor-group [role="tab"]').first();
			await lastTab.focus();
			await page.keyboard.press('Shift+F10');
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(true);
			const lastTabId = await lastTab.getAttribute('data-tab');
			await agentCall(page, 'editor-close', { tab: lastTabId });
			await editorIdle(page);
			await expect
				.poll(async () => {
					const active = await focusInfo(page);
					return active.tag !== '' && active.tag !== 'body';
				})
				.toBe(true);

			// M-21: row menu open -> document-trash removes row -> following #6192 (staff decision 2026-12-28),
			// the menu stays open, choosing Untick every item closes it to the nearest row, shows a warning toast
			// (MENU_ENTRY_UNAVAILABLE), and runs nothing.
			const dismissWarning = page.locator('loam-toast[tone="warning"] button:visible').last();
			if ((await dismissWarning.count()) > 0) await dismissWarning.click();
			await expect.poll(() => page.locator('loam-toast[tone="warning"]').count()).toBe(0);

			await row.focus();
			await page.keyboard.press('Shift+F10');
			await rowMenu.locator('[role="group"][aria-label="From Checklist"]').waitFor();
			await agentCall(page, 'document-trash', { document: checklistId });
			await row.waitFor({ state: 'detached' });
			expect(await isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu')).toBe(true);
			await rowMenu.locator('[data-menu-entry="checklist:checklist-reset"]').click();
			await expect
				.poll(() => isPopoverOpen(page, 'loam-documents-sidebar loam-tree .menu'))
				.toBe(false);
			await expect.poll(async () => (await focusInfo(page)).dataId).toBe(`doc:${noteId}`);
			const trashWarning = page.locator('loam-toast[tone="warning"]');
			await trashWarning.waitFor({ state: 'visible' });
			expect(await trashWarning.getAttribute('message')).toContain('Open the menu again');
			const journalAfterTrash = await entriesOf(page);
			const lastRun = [...journalAfterTrash].reverse().find((e) => e.command === 'menu-run');
			expect(lastRun?.result.success).toBe(false);
			expect((lastRun?.result.error as { code?: string } | undefined)?.code).toBe(
				'MENU_ENTRY_UNAVAILABLE'
			);
			expect(
				journalAfterTrash.some(
					(e) => e.command === 'checklist-reset' && e.context?.parent === lastRun?.traceId
				)
			).toBe(false);
			expect(opened.errors).toEqual([]);
		} finally {
			await opened.context.close();
		}
	}, 90_000);

	it('tab menu delayed chunk: Escape cancels a delayed tab-menu chunk open', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		try {
			await setupAtlasChecklist(page);

			// Hold the lazy tab-menu chunk while pressing Shift+F10 then Escape; releasing it must NOT reopen the menu.
			site.hold(/\/assets\/tab-menu-/);
			const tab = page.locator('loam-editor-group [role="tab"][aria-selected="true"]').first();
			await tab.waitFor();
			await tab.focus();
			await page.keyboard.press('Shift+F10');
			await expect.poll(() => site.held.some((p) => /\/assets\/tab-menu-/.test(p))).toBe(true);
			await page.keyboard.press('Escape');
			site.release();
			await page.waitForTimeout(150);
			const openCount = await page.locator('loam-editor-group .menu:popover-open').count();
			expect(openCount).toBe(0);
			expect(opened.errors).toEqual([]);
		} finally {
			site.release();
			await opened.context.close();
		}
	}, 90_000);

	it('tab menu reconnect: disconnect+reconnect keeps light-dismiss focus return', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		try {
			await setupAtlasChecklist(page);

			const tab = page.locator('loam-editor-group [role="tab"][aria-selected="true"]').first();
			await tab.waitFor();
			await tab.focus();
			await page.keyboard.press('Shift+F10');
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(true);
			await page.keyboard.press('Escape');
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(false);

			await page.evaluate(() => {
				const area = document
					.querySelector('loam-shell')
					?.shadowRoot?.querySelector('loam-main loam-editor-area');
				const group = area?.querySelector('loam-editor-group');
				if (area && group) {
					group.remove();
					area.append(group);
				}
			});
			const reconnectedTab = page
				.locator('loam-editor-group [role="tab"][aria-selected="true"]')
				.first();
			await reconnectedTab.focus();
			await page.keyboard.press('Shift+F10');
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(true);
			// Light dismiss by clicking a non-focusable area on the tab strip -> toggle handler must run and return focus to tab.
			const stripBox = await page.locator('loam-editor-group .strip').boundingBox();
			expect(stripBox).not.toBeNull();
			await page.mouse.click(
				(stripBox?.x ?? 0) + (stripBox?.width ?? 0) - 12,
				(stripBox?.y ?? 0) + (stripBox?.height ?? 0) / 2
			);
			await expect.poll(() => isPopoverOpen(page, 'loam-editor-group .menu')).toBe(false);
			await expect.poll(async () => (await focusInfo(page)).role).toBe('tab');
			expect(opened.errors).toEqual([]);
		} finally {
			await opened.context.close();
		}
	}, 90_000);
});
