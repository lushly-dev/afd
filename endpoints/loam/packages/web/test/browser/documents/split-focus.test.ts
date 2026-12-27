/**
 * Split groups and the compact drawer across a change of width, and where focus goes when what held it is hidden or
 * gone (documents specification, 5.2 and 5.8; #5558): never the page's body.
 */

import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
	agentCall,
	type DeploymentSite,
	deploymentEntry,
	deploymentFile,
	kernelCall,
	layoutOf,
	openShell,
	packApp,
	serveDeployment,
} from '../harness';
import { createNote, editorIdle, open, typeInto } from './support';

const NARROW = { width: 390, height: 844 };
const WIDE = { width: 1280, height: 844 };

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

/** A shell at `viewport`, closed after `run`, whose page reported no error. */
async function at(viewport: typeof WIDE, run: (page: Page) => Promise<void>): Promise<void> {
	const opened = await openShell(browser, site.root, { viewport });
	try {
		await run(opened.page);
		expect(opened.errors).toEqual([]);
	} finally {
		await opened.context.close();
	}
}

/**
 * What holds focus: `tab t1`, `editor t1`, `main`, `body`, or the element's name. Read after two frames, since the
 * browser takes focus from a hidden element only as it renders.
 */
const focused = (page: Page) =>
	page.evaluate(async () => {
		for (let frame = 0; frame < 2; frame++)
			await new Promise((resolve) => requestAnimationFrame(resolve));
		let element = document.activeElement as HTMLElement | null;
		let editor: string | undefined;
		while (element?.shadowRoot?.activeElement) {
			element = element.shadowRoot.activeElement as HTMLElement;
			editor ??= element.closest<HTMLElement>('loam-editor-frame')?.dataset.tab;
		}
		if (editor) return `editor ${editor}`;
		if (element?.dataset.tab) return `tab ${element.dataset.tab}`;
		return element?.localName === 'loam-main' ? 'main' : (element?.localName ?? 'body');
	});

/** Each group's active tab, as shown or hidden, in order. */
const groups = (page: Page) =>
	page.evaluate(() =>
		[
			...(document
				.querySelector('loam-shell')
				?.shadowRoot?.querySelectorAll<
					HTMLElement & { activeTab?: { id: string }; compact: boolean }
				>('loam-editor-group') ?? []),
		].map((group) => `${group.activeTab?.id} ${group.checkVisibility() ? 'shown' : 'hidden'}`)
	);

/** Whether the tab menu, then the sidebar's row menu of `title`, offers `Open beside`. */
async function offersBeside(page: Page, tab: string, title: string): Promise<boolean[]> {
	const offered: boolean[] = [];
	const read = async (menu: string) => {
		await page.keyboard.press('Shift+F10');
		const items = page.locator(`${menu} [role="menuitem"]:visible`);
		await items.first().waitFor();
		offered.push((await items.allTextContents()).some((each) => each.trim() === 'Open beside'));
		await page.keyboard.press('Escape');
	};
	await page.locator(`loam-editor-group button.tab[data-tab="${tab}"]`).focus();
	await read('loam-editor-group');
	const narrow = (await page.evaluate(() => window.innerWidth)) < 640;
	if (narrow) {
		await kernelCall(page, 'layout-set', { compact: { drawer: 'sidebar' } });
		await page.locator('loam-sidebar dialog:modal:focus-within').waitFor();
	}
	await row(page, title).focus();
	await read('loam-documents-sidebar');
	if (narrow) {
		await kernelCall(page, 'layout-set', { compact: { drawer: null } });
		// Closed, the drawer has given focus back to the tab.
		await expect.poll(() => focused(page)).toBe(`tab ${tab}`);
	}
	return offered;
}

/** The sidebar's row of `title`, under Recent. */
const row = (page: Page, title: string) =>
	page.locator('loam-documents-sidebar [role="treeitem"]', { hasText: title }).last();

/** One note in `t1` and another beside it in `t2`, the active group's. */
async function twoGroups(page: Page): Promise<void> {
	const one = await createNote(page, 'First note');
	const two = await createNote(page, 'Second note');
	await open(page, one);
	await open(page, two, { group: 'beside' });
}

it('shows only the active group once the window narrows past 640 pixels, moving focus out of the one it hides, and both again once it widens', async () => {
	await at(WIDE, async (page) => {
		await twoGroups(page);
		await typeInto(page, 't1', 'A draft');
		expect(await focused(page)).toBe('editor t1');
		await kernelCall(page, 'editor-activate', { tab: 't2' });
		await page.locator('loam-editor-frame[data-tab="t1"] textarea').focus();
		expect(await groups(page)).toEqual(['t1 shown', 't2 shown']);
		await page.setViewportSize(NARROW);
		await expect.poll(() => groups(page)).toEqual(['t1 hidden', 't2 shown']);
		await editorIdle(page);
		expect(await focused(page)).toBe('tab t2');
		expect(await offersBeside(page, 't2', 'First note')).toEqual([false, false]);
		await page.locator('loam-editor-frame[data-tab="t2"] textarea').focus();
		await page.setViewportSize(WIDE);
		await expect.poll(() => groups(page)).toEqual(['t1 shown', 't2 shown']);
		await editorIdle(page);
		expect(await focused(page)).toBe('editor t2');
		expect(await offersBeside(page, 't2', 'First note')).toEqual([true, true]);
	});
});

it('shows both groups and offers Open beside once a window that opened narrow widens past 640 pixels', async () => {
	await at(NARROW, async (page) => {
		await twoGroups(page);
		expect(await groups(page)).toEqual(['t1 hidden', 't2 shown']);
		await page.setViewportSize(WIDE);
		await expect.poll(() => groups(page)).toEqual(['t1 shown', 't2 shown']);
		await editorIdle(page);
		expect(await offersBeside(page, 't2', 'First note')).toEqual([true, true]);
	});
});

/**
 * The person opens the sidebar's drawer, then `title` from its tree, by the keyboard. `late`: the drawer closes only once
 * the document has rendered, else as soon as it is opened; either can come first.
 */
async function openFromDrawer(page: Page, title: string, late: boolean): Promise<void> {
	await page.keyboard.press('ControlOrMeta+B');
	// Modal, so its own first focus is over before the row takes it.
	await page.locator('loam-sidebar dialog:modal:focus-within').waitFor();
	if (late)
		await page.evaluate(() => {
			const { kernel } = document.querySelector('loam-shell') as unknown as {
				kernel: { call(name: string, ...rest: unknown[]): Promise<unknown> };
			};
			const call = kernel.call.bind(kernel);
			kernel.call = async (name, ...rest) => {
				if (name === 'layout-set')
					await new Promise<void>((resolve) => {
						(window as Window & { close?: () => void }).close = resolve;
					});
				return call(name, ...rest);
			};
		});
	await row(page, title).focus();
	await page.keyboard.press('Enter');
	if (late) {
		await page
			.locator('loam-editor-group button.tab', { hasText: title })
			.waitFor({ state: 'attached' });
		await editorIdle(page);
		await page.evaluate(() => (window as Window & { close?: () => void }).close?.());
	}
	await expect.poll(async () => (await layoutOf(page)).compact.drawer).toBe(null);
	await editorIdle(page);
}

for (const late of [false, true]) {
	const when = late ? 'once it has rendered' : 'as it opens';

	it(`leaves focus in the editor area after a document opens from the drawer, itself opened from a row of the list, and the drawer closes ${when}`, async () => {
		await at(NARROW, async (page) => {
			await createNote(page, 'From the list');
			await kernelCall(page, 'section-open', { section: 'documents' });
			await page.locator('loam-documents-section tbody a').first().focus();
			await openFromDrawer(page, 'From the list', late);
			await expect.poll(() => focused(page)).toBe('editor t1');
		});
	});

	it(`leaves focus in the editor area after a document opens from the drawer, itself opened from another’s editor, and the drawer closes ${when}`, async () => {
		await at(NARROW, async (page) => {
			await open(page, await createNote(page, 'Under the drawer'));
			await createNote(page, 'In its place');
			await page.locator('loam-editor-frame[data-tab="t1"] textarea').focus();
			await openFromDrawer(page, 'In its place', late);
			expect(await groups(page)).toEqual(['t2 shown']);
			// Closed first, the drawer gives focus back to the editor the render then hides: to the tab that shows (5.8).
			await expect.poll(() => focused(page)).toMatch(late ? /^editor t2$/ : /^(tab|editor) t2$/);
		});
	});
}

for (const from of ['tab', 'editor']) {
	it(`focuses the tab that stays when a tab moves onto the group that already holds its document, with focus on the ${from}`, async () => {
		await at(WIDE, async (page) => {
			const note = await createNote(page, 'In three groups');
			await open(page, note);
			await open(page, await createNote(page, 'Left behind'));
			await open(page, note, { group: 'beside' });
			await open(page, note, { group: 'beside' });
			const tabs = await groups(page);
			expect(tabs).toHaveLength(3);
			const stays = tabs[2]?.split(' ')[0];
			await kernelCall(page, 'editor-activate', { tab: 't1' });
			await editorIdle(page);
			const item = page.locator('loam-editor-group .item[data-tab="t1"]');
			if (from === 'tab') {
				await item.locator('.tab').focus();
				await page.keyboard.press('Shift+F10');
			} else {
				await page.locator('loam-editor-frame[data-tab="t1"] textarea').focus();
				await item.locator('.more').click();
			}
			await page
				.locator('loam-editor-group [role="menuitem"]:visible', { hasText: 'Move to a new group' })
				.click();
			await editorIdle(page);
			await expect.poll(() => focused(page)).toBe(`tab ${stays}`);
		});
	});
}

it('keeps focus in the editor area when an agent’s open hides the editor in use', async () => {
	await at(WIDE, async (page) => {
		await open(page, await createNote(page, 'In use'));
		const other = await createNote(page, 'An agent’s');
		await page.locator('loam-editor-frame[data-tab="t1"] textarea').focus();
		await agentCall(page, 'document-open', { document: other });
		await editorIdle(page);
		expect(await groups(page)).toEqual(['t2 shown']);
		expect(await focused(page)).toBe('tab t2');
	});
});

it('leaves focus in a dialog that shows, once the drawer opened from it closes', async () => {
	await at(NARROW, async (page) => {
		await open(page, await createNote(page, 'Behind'));
		await kernelCall(page, 'dialog-open', { title: 'Still asking' });
		await page.locator('loam-modal dialog[open] button').first().focus();
		await kernelCall(page, 'layout-set', { compact: { drawer: 'sidebar' } });
		await page.locator('loam-sidebar dialog:modal:focus-within').waitFor();
		await kernelCall(page, 'layout-set', { compact: { drawer: null } });
		await editorIdle(page);
		await page.waitForTimeout(500);
		expect(
			await page.locator('loam-modal dialog[open]').evaluate((it) => it.matches(':focus-within'))
		).toBe(true);
	});
});

/** Whether `tab`'s whole item is in the strip's view. */
const inView = (page: Page, tab: string) =>
	page.locator(`loam-editor-group .item[data-tab="${tab}"]`).evaluate((item) => {
		const view = item.closest('.strip')?.getBoundingClientRect() as DOMRect;
		const box = item.getBoundingClientRect();
		return box.left >= view.left - 1 && box.right <= view.right + 1;
	});

for (const active of [true, false]) {
	it(`keeps ${active ? 'the active' : 'an inactive'} tab in view when the person pins it at the far end of a scrolled strip`, async () => {
		await at(NARROW, async (page) => {
			for (let index = 1; index <= 6; index++)
				await open(page, await createNote(page, `A note with a long title ${index}`));
			if (!active) {
				await kernelCall(page, 'editor-activate', { tab: 't1' });
				await editorIdle(page);
			}
			await page.locator(`loam-editor-frame[data-tab="${active ? 't6' : 't1'}"] textarea`).focus();
			const item = page.locator('loam-editor-group .item[data-tab="t6"]');
			await item.locator('.tab').hover();
			expect(await inView(page, 't6')).toBe(true);
			await item.locator('.more').click();
			await page
				.locator('loam-editor-group [role="menuitem"]:visible', { hasText: 'Pin' })
				.first()
				.click();
			await editorIdle(page);
			expect(await inView(page, 't6')).toBe(true);
		});
	});
}

it('leaves the strip where the person scrolled it when an agent pins a tab whose menu they had dismissed', async () => {
	await at(NARROW, async (page) => {
		for (let index = 1; index <= 6; index++)
			await open(page, await createNote(page, `A note with a long title ${index}`));
		await kernelCall(page, 'editor-activate', { tab: 't3' });
		await editorIdle(page);
		await page.locator('loam-editor-frame[data-tab="t3"] textarea').focus();
		const item = page.locator('loam-editor-group .item[data-tab="t6"]');
		await item.locator('.tab').hover();
		await item.locator('.more').click();
		await page.locator('loam-editor-group [role="menuitem"]:visible').first().waitFor();
		await page.keyboard.press('Escape');
		const strip = page.locator('loam-editor-group .strip');
		const before = await strip.evaluate((it) => it.scrollLeft);
		expect(before).toBeGreaterThan(0);
		await agentCall(page, 'editor-pin', { tab: 't6', pinned: true });
		await editorIdle(page);
		expect(await strip.evaluate((it) => it.scrollLeft)).toBe(before);
	});
});
