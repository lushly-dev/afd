/**
 * Moving a document to a project by hand in Chromium (documents specification, 8.1; D265): from its row on the
 * Documents page and from its tab, by keyboard alone; undone from its toast; opened where it went; refused in the
 * dialog; and, for one made outside every project, told first that it cannot come back.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
	agentCall,
	type DeploymentSite,
	deploymentEntry,
	deploymentFile,
	focused,
	openShell,
	packApp,
	serveDeployment,
	settle,
	surfacesIdle,
} from '../harness';
import {
	call,
	chooseMove,
	chosen,
	dialog,
	field,
	moveFrom,
	offered,
	openAtlas,
	POLL,
	placeOf,
	refusal,
	role,
	row,
	tab,
	toast,
} from './move-support';
import { editorIdle, editorView, open, settledAxe, typeInto } from './support';

let browser: Browser;
let site: DeploymentSite;

beforeAll(async () => {
	browser = await chromium.launch();
	site = await serveDeployment({
		config: deploymentFile(deploymentEntry('notes', await packApp('notes'))),
	});
});
afterAll(async () => {
	await site?.close();
	await browser?.close();
});

/** Into the toasts by F6, and on to `name` by Tab. */
async function reachToast(page: Page, name: string) {
	// A toast shows before its link and its Undo do.
	await page
		.locator('loam-toast')
		.locator('.link, .undo')
		.filter({ hasText: name, visible: true })
		.first()
		.waitFor();
	for (let step = 0; step < 12; step++) {
		if ((await focused(page)).tag === 'loam-toast-region') break;
		await page.keyboard.press('F6');
	}
	for (let step = 0; step < 5; step++) {
		await page.keyboard.press('Tab');
		if ((await focused(page)).label === name) return;
	}
	throw new Error(`No ${name} in the toasts by keyboard`);
}

it('moves a document from its row by keyboard alone, and undoes it from the toast (D265)', async () => {
	const { page, ids, errors, violations, context } = await openAtlas(browser, site.root);
	const second = ids.Second as string;
	await moveFrom(page, row(page, second));
	expect(await dialog(page).getByRole('heading').textContent()).toBe('Move Second');
	// Not the one it is in, nor the archived one. Nothing is chosen until the person chooses.
	expect((await offered(page)).map((text) => text.trim())).toEqual([
		'BeaconHarbor Ceramics',
		'Cellar',
	]);
	expect(await chosen(page)).toBe('');
	// A move that can be undone needs no warning.
	expect(await dialog(page).locator('.note').isVisible()).toBe(false);
	await page.keyboard.press('Enter');
	await expect.poll(() => refusal(page), POLL).toBe('Choose a project first.');
	expect((await focused(page)).tag).toBe('input');
	expect(await settledAxe(page)).toEqual([]);

	// Escape leaves it where it was, with focus back on its row.
	await page.keyboard.press('Escape');
	await expect.poll(() => role(page), POLL).toBe('treeitem');
	// The browser gives focus back before the dialog's own close event takes it off the page.
	await expect.poll(() => dialog(page).count(), POLL).toBe(0);
	expect(await placeOf(page, second)).toBe(ids.Atlas);

	// By whose it is, as the Projects page finds one.
	await page.keyboard.press('Shift+F10');
	await chooseMove(page);
	await page.keyboard.type('nobody');
	await expect
		.poll(() => dialog(page).locator('[role="status"]').textContent(), POLL)
		.toBe('No other project matches “nobody”');
	// A search still on its way when Enter is pressed is waited for: the row chosen before it is not where it goes.
	await field(page).fill('cellar');
	await expect.poll(() => chosen(page), POLL).toBe(ids.Cellar);
	await field(page).evaluate((input) => {
		(input as HTMLInputElement).value = 'harbor';
		input.dispatchEvent(new InputEvent('input'));
		(input as HTMLInputElement).form?.requestSubmit();
	});
	await toast(page, 'Second moved to Beacon').waitFor();
	expect(await placeOf(page, second)).toBe(ids.Beacon);
	await expect.poll(() => row(page, second).count(), POLL).toBe(0);
	// Focus goes on to a row that stays.
	await expect.poll(() => role(page), POLL).toBe('treeitem');

	await reachToast(page, 'Undo');
	await page.keyboard.press('Enter');
	await toast(page, 'Second is back in Atlas').waitFor();
	expect(await toast(page, 'Second moved to Beacon').count()).toBe(0);
	// It is the move that was undone: its own news has no Undo.
	expect(await toast(page, 'is back in').getByRole('button', { name: 'Undo' }).isVisible()).toBe(
		false
	);
	expect(await placeOf(page, second)).toBe(ids.Atlas);
	await row(page, second).waitFor();
	expect(errors).toEqual([]);
	expect(violations).toEqual([]);
	await context.close();
});

it('moves a document from its tab by keyboard alone, and opens it where it went (D265)', async () => {
	const { page, ids, errors, context } = await openAtlas(browser, site.root);
	await open(page, ids.First as string, { preview: false });
	await open(page, ids.Third as string, { preview: false });
	await editorIdle(page);
	await moveFrom(page, tab(page));
	// The arrows choose, round either end, and the field says which row.
	await page.keyboard.press('ArrowUp');
	expect(await chosen(page)).toBe(ids.Cellar);
	await page.keyboard.press('ArrowDown');
	expect(await chosen(page)).toBe(ids.Beacon);
	const marked = dialog(page).locator('violet-option[selected]');
	await expect.poll(() => marked.textContent(), POLL).toContain('Beacon');
	expect(await field(page).getAttribute('aria-activedescendant')).toBe(
		await marked.getAttribute('id')
	);
	await page.keyboard.press('Enter');
	await toast(page, 'Third moved to Beacon').waitFor();
	await editorIdle(page);
	expect((await editorView(page))?.[0]?.tabs.map(({ title }) => title)).toEqual(['First']);
	// On the tab that shows now.
	await expect.poll(() => role(page), POLL).toBe('tab');

	await reachToast(page, 'Open');
	await page.keyboard.press('Enter');
	await expect
		.poll(async () => (await editorView(page))?.[0]?.tabs.map(({ title }) => title), POLL)
		.toEqual(['Third']);
	expect((await call<{ scope: object }>(page, 'scope-get')).scope).toMatchObject({
		project: ids.Beacon,
	});
	// From there it is undone all the same, and its tab there closes.
	await toast(page, 'Third moved to Beacon').getByRole('button', { name: 'Undo' }).click();
	await toast(page, 'Third is back in Atlas').waitFor();
	expect(await placeOf(page, ids.Third as string)).toBe(ids.Atlas);
	await editorIdle(page);
	expect((await editorView(page))?.[0]?.tabs ?? []).toEqual([]);
	expect(errors).toEqual([]);
	await context.close();
});

it('moves the last open document, by the mouse, and leaves focus on the page (D265)', async () => {
	const { page, ids, errors, context } = await openAtlas(browser, site.root);
	await open(page, ids.First as string, { preview: false });
	await editorIdle(page);
	await page.locator('loam-editor-group .item button.more').click();
	await page
		.locator('loam-editor-group [role="menuitem"]', { hasText: 'Move to a project' })
		.click();
	await dialog(page).locator('violet-option', { hasText: 'Cellar' }).click();
	// A press chooses, and Move moves.
	expect(await placeOf(page, ids.First as string)).toBe(ids.Atlas);
	await dialog(page).getByRole('button', { name: 'Move' }).click();
	await toast(page, 'First moved to Cellar').waitFor();
	await expect.poll(() => page.locator('loam-documents-section').isVisible(), POLL).toBe(true);
	// No tab is left, so it is where focus goes when what had it has gone.
	await expect.poll(() => focused(page).then(({ tag }) => tag), POLL).toBe('h1');
	expect(errors).toEqual([]);
	await context.close();
});

it('says a refusal in the dialog, with what to do, and lets the person choose again (D265)', async () => {
	const { page, ids, errors, context } = await openAtlas(browser, site.root);
	const first = ids.First as string;
	await moveFrom(page, row(page, first));
	await page.keyboard.type('beacon');
	await expect.poll(() => chosen(page), POLL).toBe(ids.Beacon);
	// Somebody archives it meanwhile.
	await call(page, 'project-archive', { project: 'beacon' });
	await page.keyboard.press('Enter');
	await expect
		.poll(() => refusal(page), POLL)
		.toBe(
			'Beacon is archived, so nothing can be moved into it. Choose another project, or restore Beacon on the Projects page first.'
		);
	expect((await focused(page)).tag).toBe('input');
	// It is offered no more, and the document has not moved.
	expect(await offered(page)).toEqual([]);
	expect(await placeOf(page, first)).toBe(ids.Atlas);
	await field(page).fill('');
	await expect.poll(() => refusal(page), POLL).toBe('');
	await page.keyboard.press('ArrowDown');
	await page.keyboard.press('Enter');
	await toast(page, 'First moved to Cellar').waitFor();

	// An undo that is refused says so where its toast was.
	await call(page, 'project-archive', { project: 'atlas' });
	await toast(page, 'First moved to Cellar').getByRole('button', { name: 'Undo' }).click();
	await toast(
		page,
		'First was not moved back. Atlas is archived, so nothing can be moved into it. Restore Atlas on the Projects page first.'
	).waitFor();
	expect(await placeOf(page, first)).toBe(ids.Cellar);
	expect(errors).toEqual([]);
	await context.close();
});

it('keeps unsaved words, and goes with the project it was opened in (D265)', async () => {
	const { page, ids, errors, context } = await openAtlas(browser, site.root);
	const first = ids.First as string;
	await open(page, first, { preview: false });
	await editorIdle(page);
	const [held] = (
		await call<{ groups: Array<{ tabs: Array<{ id: string }> }> }>(page, 'editor-get')
	).groups.flatMap(({ tabs }) => tabs);
	await typeInto(page, held?.id as string, 'Words of mine');
	await moveFrom(page, tab(page));
	await page.keyboard.press('ArrowDown');
	// Unsaved by the time it is moved.
	await call(page, 'editor-dirty-set', { tab: held?.id, dirty: true });
	await page.keyboard.press('Enter');
	await expect
		.poll(() => refusal(page), POLL)
		.toBe('First has changes that are not saved. Save them where it is open, then move it.');
	// The choice stands, for when it is saved.
	expect(await chosen(page)).toBe(ids.Beacon);
	expect(await placeOf(page, first)).toBe(ids.Atlas);
	expect((await editorView(page))?.[0]?.tabs.map(({ title }) => title)).toEqual(['First']);
	expect(await page.locator('loam-editor-frame textarea').inputValue()).toBe('Words of mine');
	await agentCall(page, 'scope-set', { project: 'cellar' });
	await expect.poll(() => dialog(page).count(), POLL).toBe(0);
	expect(errors).toEqual([]);
	await context.close();
});

it('says first that a document from outside every project cannot come back, and offers no Undo (D265)', async () => {
	// Made while its type was still made outside a project, by the same page.
	const before = await serveDeployment({
		config: deploymentFile(deploymentEntry('notes', await packApp('notes', 'anywhere'))),
	});
	const { page, errors, context } = await openShell(browser, before.root);
	page.setDefaultTimeout(POLL.timeout);
	await surfacesIdle(page);
	const { id: atlas } = await call<{ id: string }>(page, 'project-create', { name: 'Atlas' });
	const make = (title: string) =>
		call<{ id: string }>(page, 'document-create', { type: 'notes', title }).then(({ id }) => id);
	const [old, both] = [await make('Old note'), await make('Kept anywhere')];
	const note = dialog(page).locator('.note');
	const warning =
		'It is in no project now. Once you move it into one, you cannot move it back out.';
	await call(page, 'section-open', { section: 'documents' });

	// While its type is made in both, it can go back, so nothing warns and Undo is offered.
	await moveFrom(page, row(page, both));
	expect(await note.isVisible()).toBe(false);
	await page.keyboard.press('ArrowDown');
	await page.keyboard.press('Enter');
	await toast(page, 'Kept anywhere moved to Atlas').getByRole('button', { name: 'Undo' }).click();
	await toast(page, 'Kept anywhere is back in the workspace').waitFor();

	const path = join(before.out, 'apps', 'notes', 'app-manifest.json');
	const only = async (level: string) => {
		const manifest = JSON.parse(await readFile(path, 'utf8')) as {
			ui: { documents: Array<{ scope_levels: string[] }> };
		};
		for (const type of manifest.ui.documents) type.scope_levels = [level];
		await writeFile(path, JSON.stringify(manifest));
		await page.reload();
		await page.waitForFunction(() => document.documentElement.dataset.loamHost === 'web');
		await page.evaluate(
			() => (document.querySelector('loam-shell') as unknown as { ready: Promise<void> }).ready
		);
		await surfacesIdle(page);
		await settle(page);
		await call(page, 'section-open', { section: 'documents' });
	};
	await only('project');
	await moveFrom(page, row(page, old));
	expect(await note.textContent()).toBe(warning);
	await page.keyboard.press('ArrowDown');
	await page.keyboard.press('Enter');
	await toast(page, 'Old note moved to Atlas').waitFor();
	expect(
		await toast(page, 'Old note moved to Atlas').getByRole('button', { name: 'Undo' }).isVisible()
	).toBe(false);
	expect(await placeOf(page, old)).toBe(atlas);

	// One whose type belongs to the workspace says so, and offers no project.
	await only('workspace');
	await moveFrom(page, row(page, both));
	expect(await note.textContent()).toBe(
		'Every Note belongs to the workspace, so it cannot be moved into a project.'
	);
	expect(await dialog(page).getByRole('button').allTextContents()).toMatchObject([
		expect.stringContaining('Close'),
	]);
	await page.keyboard.press('Enter');
	await expect.poll(() => dialog(page).count(), POLL).toBe(0);
	expect(await placeOf(page, both)).toBeUndefined();
	expect(errors).toEqual([]);
	await context.close();
	await before.close();
});
