/**
 * The parts of the project panel that load after its list (#6078; documents specification, 8.1): the first menu, action, drop
 * or filter asked for before its part has come still does what was asked, and where the part does not load the person is
 * told, nothing is changed, and the next press asks for it again. In every engine, because each decides for itself whether
 * a module that failed to load is fetched again. Then a move to another project from a row in a folder (D265).
 */
import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	type DeploymentSite,
	ENGINE,
	focused,
	kernelCall,
	launchEngine,
	openShell,
	settle,
	surfacesIdle,
} from '../harness';
import {
	dialog,
	focusedRow,
	folder,
	label,
	make,
	newButton,
	openMenu,
	panel,
	row,
	rows,
	said,
	seen,
	servePanel,
	shop,
	show,
} from './folder-support';
import { chooseMove, dialog as moveDialog, placeOf, toast, undoOf } from './move-support';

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

const NOT_LOADED = 'That did not load, so nothing was changed. Try again, or reload the page.';
/** WebKit on Windows takes many times as long as the others over each command. */
const LONG = ENGINE === 'webkit' ? 240_000 : 90_000;
const partOf = (id: string) => id.slice('folder:'.length);
const menu = (page: Page) => panel(page).locator('.menu');
const open = (page: Page) =>
	menu(page).evaluateAll((menus) => menus.some((each) => each.matches(':popover-open')));

/** The part `name` waits until it is let go, or fails `fails` times. */
async function part(page: Page, name: string, fails = 0) {
	let asked = 0;
	let go = () => {};
	const held = new Promise<void>((resolve) => {
		go = resolve;
	});
	await page.route(new RegExp(`/assets/${name}-[\\w-]{8}\\.js$`), async (route) => {
		asked += 1;
		if (asked <= fails) return route.abort();
		if (!fails) await held;
		return route.continue();
	});
	return { go: () => go(), asked: () => asked };
}
/** Shop, with a note in no folder and the folder Fonts, on a page whose part `name` waits or fails. */
async function late(name: string, fails = 0) {
	const opened = await openShell(browser, site.root);
	const { page } = opened;
	page.setDefaultTimeout(30_000);
	await surfacesIdle(page);
	const held = await part(page, name, fails);
	await kernelCall(page, 'project-create', { name: 'Shop' });
	await show(page);
	const sans = `doc:${await make(page, 'notes', 'Sans')}`;
	const fonts = await folder(page, 'Fonts');
	await seen(() => rows(page)).toEqual(['Fonts', 'Sans', 'Trash']);
	return { ...opened, held, sans, fonts };
}
/** The right button down on the row, as macOS and Linux tell of it: before it is let go. */
const rightDown = (page: Page, id: string) =>
	row(page, id).evaluate((item) =>
		item.dispatchEvent(
			new MouseEvent('contextmenu', { bubbles: true, composed: true, cancelable: true, buttons: 2 })
		)
	);
/** Press the filter and type in it; what this answers types on once the part has come, and holds that focus stayed. */
async function goesOn(page: Page) {
	const filter = panel(page).getByRole('searchbox');
	await filter.click();
	await page.keyboard.type('a');
	return async () => {
		await settle(page);
		// Longer than what it would read before it opened.
		await page.waitForTimeout(500);
		await page.keyboard.type('ns');
		expect(await filter.inputValue()).toBe('ans');
		expect(await filter.evaluate((field) => field.matches(':focus'))).toBe(true);
	};
}
const pointer = (page: Page, type: string) =>
	page.evaluate(
		(name) => document.body.dispatchEvent(new PointerEvent(name, { bubbles: true, button: 2 })),
		type
	);

describe(`a part of the project panel that is still on its way, in ${ENGINE}`, {
	timeout: LONG,
}, () => {
	it('opens the menu asked for, by the keyboard and by a button let go of meanwhile', async () => {
		for (const how of ['key', 'let go', 'held'] as const) {
			const { page, held, sans, context, errors } = await late('panel-menu');
			await row(page, sans).focus();
			if (how === 'key') await page.keyboard.press('Shift+F10');
			else await rightDown(page, sans);
			if (how === 'let go') await pointer(page, 'pointerup');
			await settle(page);
			expect(await open(page)).toBe(false);
			held.go();
			if (how === 'held') {
				await menu(page).waitFor({ state: 'attached' });
				await settle(page);
				// Still down, letting go would close it (#5789).
				expect(await open(page)).toBe(false);
				await pointer(page, 'pointerup');
			}
			await seen(() => open(page)).toBe(true);
			await seen(async () => (await focused(page)).role).toBe('menuitem');
			await page.keyboard.press('Escape');
			await seen(() => focusedRow(page)).toBe(sans);
			expect(errors).toEqual([]);
			await context.close();
		}
	});

	it('opens no menu once the person has gone on to something else', async () => {
		const { page, held, sans, context } = await late('panel-menu');
		await row(page, sans).focus();
		await page.keyboard.press('Shift+F10');
		const filter = panel(page).getByRole('searchbox');
		await filter.click();
		held.go();
		await menu(page).waitFor({ state: 'attached' });
		await settle(page);
		expect(await open(page)).toBe(false);
		expect(await filter.evaluate((field) => field.matches(':focus'))).toBe(true);
		// The next is as any other.
		await openMenu(page, sans);
		await context.close();
	});

	it.each([
		['panel-actions', 'rename'],
		['move-document', 'move'],
	])('opens no dialog over what the person has gone on to, from %s', async (name, action) => {
		const { page, held, sans, context, errors } = await late(name);
		await openMenu(page, sans);
		await menu(page).locator(`[data-action="${action}"]`).click();
		await seen(held.asked).toBeGreaterThan(0);
		const stays = await goesOn(page);
		held.go();
		await stays();
		expect(await dialog(page).count()).toBe(0);
		expect(await moveDialog(page).count()).toBe(0);
		expect(errors).toEqual([]);
		await context.close();
	});

	it('opens no New menu over what the person has gone on to', async () => {
		const { page, context } = await openShell(browser, site.root);
		page.setDefaultTimeout(30_000);
		await surfacesIdle(page);
		const held = await part(page, 'new-menu');
		await kernelCall(page, 'project-create', { name: 'Shop' });
		await kernelCall(page, 'scope-set', { project: 'shop' });
		await newButton(page).click();
		await seen(held.asked).toBeGreaterThan(0);
		const stays = await goesOn(page);
		held.go();
		await stays();
		expect(await newButton(page).getAttribute('aria-expanded')).toBe('false');
		await context.close();
	});

	it('does what needs no answer though the person has gone on, and leaves focus there', async () => {
		const { page, held, sans, fonts, context, errors } = await late('panel-actions');
		await openMenu(page, sans);
		await menu(page).locator('[data-action="trash"]').click();
		await seen(held.asked).toBeGreaterThan(0);
		await row(page, fonts).focus();
		held.go();
		await seen(() => rows(page)).toEqual(['Fonts', 'Trash']);
		await seen(() => focusedRow(page)).toBe(fonts);
		expect(errors).toEqual([]);
		await context.close();
	});

	it('opens the menu on the row as it is by then', async () => {
		const { page, held, sans, fonts, context, errors } = await late('panel-menu');
		await label(page, fonts).click();
		const put = (part: string | null) =>
			kernelCall(page, 'document-update', { document: sans.slice('doc:'.length), part });
		await row(page, sans).focus();
		await page.keyboard.press('Shift+F10');
		// Its row is made again there.
		await put(partOf(fonts));
		await seen(() => rows(page)).toEqual(['Fonts', 'Fonts > Sans', 'Trash']);
		await seen(() => focusedRow(page)).toBe(sans);
		held.go();
		await seen(() => open(page)).toBe(true);
		await page.keyboard.press('Escape');
		await seen(() => focusedRow(page)).toBe(sans);
		expect(errors).toEqual([]);
		await context.close();
	});

	it('opens it so for a button let go of later, and not once a key has moved on', async () => {
		const { page, sans, fonts, context, errors } = await late('none-of-them');
		const put = (part: string | null) =>
			kernelCall(page, 'document-update', { document: sans.slice('doc:'.length), part });
		await menu(page).waitFor({ state: 'attached' });
		await row(page, sans).focus();
		await rightDown(page, sans);
		await page.keyboard.press('ArrowUp');
		await seen(() => focusedRow(page)).toBe(fonts);
		await pointer(page, 'pointerup');
		await settle(page);
		expect(await open(page)).toBe(false);
		expect(await focusedRow(page)).toBe(fonts);

		await label(page, fonts).click();
		await put(partOf(fonts));
		await seen(() => rows(page)).toEqual(['Fonts', 'Fonts > Sans', 'Trash']);
		await row(page, sans).focus();
		await rightDown(page, sans);
		await put(null);
		await seen(() => rows(page)).toEqual(['Fonts', 'Sans', 'Trash']);
		await pointer(page, 'pointerup');
		await seen(() => open(page)).toBe(true);
		await page.keyboard.press('Escape');
		await seen(() => focusedRow(page)).toBe(sans);
		expect(errors).toEqual([]);
		await context.close();
	});

	it('does what was asked wherever the person is by then, or says there why it could not', async () => {
		const { page, held, sans, fonts, context, errors } = await late('panel-actions');
		const other = await folder(page, 'Other');
		const brief = `doc:${await make(page, 'notes', 'Brief')}`;
		await row(page, brief).waitFor();
		const read = async (id: string) =>
			(
				(await kernelCall(page, 'document-get', { document: id.slice('doc:'.length) })) as {
					data: { status: string; part?: string };
				}
			).data;
		await kernelCall(page, 'project-create', { name: 'Studio' });
		await show(page);
		await label(page, brief).dragTo(label(page, other));
		await openMenu(page, other);
		await menu(page).locator('[data-action="page"]').click();
		await openMenu(page, sans);
		await menu(page).locator('[data-action="trash"]').click();
		await seen(held.asked).toBeGreaterThan(0);
		// The panel goes with the project's pages, and the next project has one of its own.
		await kernelCall(page, 'section-open', { section: 'account' });
		await seen(() => panel(page).count()).toBe(0);
		await kernelCall(page, 'project-update', {
			project: 'shop',
			parts: [{ id: partOf(fonts), remove: true }],
		});
		await show(page, 'studio');
		held.go();
		await seen(async () => (await read(sans)).status).toBe('trashed');
		await seen(async () => (await read(brief)).part).toBe(partOf(other));
		await settle(page);
		// It is said in its own project alone.
		expect(await said(page)).toBe('');
		expect(await rows(page)).toEqual(['Trash']);
		expect(errors).toEqual([]);
		await context.close();

		const again = await late('panel-actions');
		await label(again.page, again.sans).dragTo(label(again.page, again.fonts));
		await seen(again.held.asked).toBeGreaterThan(0);
		await kernelCall(again.page, 'section-open', { section: 'account' });
		await kernelCall(again.page, 'project-update', {
			project: 'shop',
			parts: [{ id: partOf(again.fonts), remove: true }],
		});
		again.held.go();
		await toast(again.page, 'Sans: Somebody has removed that folder.').waitFor();
		await again.context.close();
	});

	it('does what a menu chose and what was dropped, once it can', async () => {
		const { page, held, sans, fonts, context, errors } = await late('panel-actions');
		await label(page, sans).dragTo(label(page, fonts));
		await settle(page);
		expect(await rows(page)).toEqual(['Fonts', 'Sans', 'Trash']);
		held.go();
		await seen(() => rows(page)).toEqual(['Fonts', 'Fonts > Sans', 'Trash']);
		await seen(() => said(page)).toBe('Put Sans in Fonts');
		expect(errors).toEqual([]);
		await context.close();

		const again = await late('panel-actions');
		await openMenu(again.page, again.sans);
		await menu(again.page).locator('[data-action="rename"]').click();
		// Until then focus is on its row.
		await seen(() => focusedRow(again.page)).toBe(again.sans);
		again.held.go();
		await dialog(again.page).locator('input').waitFor();
		await seen(async () => (await focused(again.page)).tag).toBe('input');
		await again.page.keyboard.press('Escape');
		await seen(() => focusedRow(again.page)).toBe(again.sans);
		expect(again.errors).toEqual([]);
		await again.context.close();
	});
});

describe(`a part of the project panel that does not load, in ${ENGINE}`, {
	timeout: LONG,
}, () => {
	it('is told of and asked for again by the next press: a menu', async () => {
		// Once as the panel shows, which nobody asked for, and once for the press.
		const { page, held, sans, context } = await late('panel-menu', 2);
		await seen(held.asked).toBe(1);
		await settle(page);
		expect(await toast(page, NOT_LOADED).count()).toBe(0);
		await row(page, sans).focus();
		await page.keyboard.press('Shift+F10');
		await toast(page, NOT_LOADED).waitFor();
		expect(await focusedRow(page)).toBe(sans);
		await page.keyboard.press('Shift+F10');
		await seen(() => open(page)).toBe(true);
		await context.close();
	});

	it('is told of and asked for again by the next press: an action and a drop', async () => {
		const { page, sans, fonts, context } = await late('panel-actions', 2);
		await openMenu(page, sans);
		await menu(page).locator('[data-action="trash"]').click();
		await toast(page, NOT_LOADED).waitFor();
		await label(page, sans).dragTo(label(page, fonts));
		await seen(() => toast(page, NOT_LOADED).count()).toBeGreaterThan(0);
		await settle(page);
		expect(await rows(page)).toEqual(['Fonts', 'Sans', 'Trash']);
		await label(page, sans).dragTo(label(page, fonts));
		await seen(() => rows(page)).toEqual(['Fonts', 'Fonts > Sans', 'Trash']);
		await context.close();
	});

	it('is told of and asked for again by the next press: New, on the project’s own page', async () => {
		// The Documents page of an empty project has loaded it already.
		const { page, context } = await openShell(browser, site.root);
		page.setDefaultTimeout(30_000);
		await surfacesIdle(page);
		await part(page, 'new-menu', 1);
		await kernelCall(page, 'project-create', { name: 'Shop' });
		await kernelCall(page, 'scope-set', { project: 'shop' });
		await newButton(page).click();
		await toast(page, NOT_LOADED).waitFor();
		await newButton(page).click();
		await page.locator('loam-new-menu violet-menu-item[data-new="folder"]').waitFor();
		await context.close();
	});

	it('is told of in the list’s own place: a filter, which the next letter asks for again', async () => {
		const { page, context } = await late('panel-actions', 1);
		const filter = panel(page).getByRole('searchbox');
		await filter.fill('san');
		await panel(page).getByText('The documents could not be read').waitFor();
		await filter.fill('sans');
		await seen(() => rows(page)).toEqual(['Sans', 'Trash']);
		await context.close();
	});

	it('leaves the start page saying nothing of a project whose list could not be read (#6307)', async () => {
		const { page, context } = await openShell(browser, site.root);
		page.setDefaultTimeout(30_000);
		await surfacesIdle(page);
		await part(page, 'panel-actions', 1);
		const heading = () => page.locator('loam-main h1').first().textContent();
		await kernelCall(page, 'project-create', { name: 'Empty' });
		await kernelCall(page, 'scope-set', { project: 'empty' });
		await seen(heading).toBe('No documents yet. Press New to make the first one.');
		await panel(page).getByRole('searchbox').fill('san');
		await panel(page).getByText('The documents could not be read').waitFor();
		await seen(heading).toBe('Choose a document');
		expect(await panel(page).getByText('No documents yet').isVisible()).toBe(false);
		await context.close();
	});

	it('leaves rows that cannot be dragged, since nothing would take them, and their menus', async () => {
		const { page, sans, context } = await late('panel-work', 1);
		await settle(page);
		expect(await row(page, sans).getAttribute('draggable')).toBe('false');
		await openMenu(page, sans);
		await context.close();
	});
});

describe(`a move to another project from the project panel, in ${ENGINE}`, {
	timeout: LONG,
}, () => {
	it('is offered once, leaves focus in the folder it came from, and its undo puts it back there', async () => {
		const { page, sans, brief, context, errors } = await shop(browser, site);
		const fonts = await folder(page, 'Fonts');
		const serif = await make(page, 'notes', 'Serif');
		for (const document of [sans, serif])
			await kernelCall(page, 'document-update', { document, part: partOf(fonts) });
		const made = (await kernelCall(page, 'project-create', { name: 'Studio' })) as {
			data: { id: string };
		};
		await show(page);
		const home = await placeOf(page, brief);
		await label(page, fonts).click();
		await seen(() => rows(page)).toEqual([
			'Fonts',
			'Fonts > Sans',
			'Fonts > Serif',
			'Brief',
			'Trash',
		]);
		await row(page, `doc:${sans}`).focus();
		await page.keyboard.press('Shift+F10');
		await seen(() => open(page)).toBe(true);
		expect(await menu(page).locator('[role="menuitem"]').allTextContents()).toEqual([
			'Open beside',
			'Rename',
			'Put in a folder',
			'Move to a project',
			'Links',
			'Trash',
		]);
		await chooseMove(page);
		await page.keyboard.press('ArrowDown');
		await page.keyboard.press('Enter');
		await toast(page, 'Sans moved to Studio').waitFor();
		expect(await placeOf(page, sans)).toBe(made.data.id);
		await seen(() => rows(page)).toEqual(['Fonts', 'Fonts > Serif', 'Brief', 'Trash']);
		await seen(() => focusedRow(page)).toBe(`doc:${serif}`);

		await undoOf(page, 'Sans moved to Studio').click();
		await toast(page, 'Sans is back in Shop').waitFor();
		expect(await placeOf(page, sans)).toBe(home);
		await seen(() => rows(page)).toEqual([
			'Fonts',
			'Fonts > Sans',
			'Fonts > Serif',
			'Brief',
			'Trash',
		]);
		// The last of a folder leaves focus on it.
		await kernelCall(page, 'document-trash', { document: serif });
		await seen(() => row(page, `doc:${serif}`).count()).toBe(0);
		await openMenu(page, `doc:${sans}`);
		await menu(page).locator('[data-action="move"]').click();
		await moveDialog(page).locator('violet-option', { hasText: 'Studio' }).click();
		await moveDialog(page).getByRole('button', { name: 'Move' }).click();
		await seen(() => rows(page)).toEqual(['Fonts', 'Brief', 'Trash']);
		await seen(() => focusedRow(page)).toBe(fonts);
		expect(errors).toEqual([]);
		await context.close();
	});
});
