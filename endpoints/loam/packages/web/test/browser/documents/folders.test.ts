/**
 * The project panel's list and its folders (#6078; documents specification, 8.1) in Chromium, Firefox and WebKit
 * (`vitest.engines.config.ts`): documents of every type in one list, a folder made, filled by dragging, from a row's menu and
 * by the keyboard alone, and removed without what is in it; each person's own order and open folders; the filter; and an
 * empty project, an archived one, and one of a few hundred documents.
 */
import type { Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	agentCall,
	type DeploymentSite,
	ENGINE,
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
	leave,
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
	update,
} from './folder-support';
import { settledAxe } from './support';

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

const partOf = (id: string) => id.slice('folder:'.length);
/** Drag Sans over the folder Photos while somebody else puts it there: that is closed, so its row goes. */
async function leavesWhileDragged({ page, sans }: Awaited<ReturnType<typeof shop>>) {
	const fonts = await folder(page, 'Fonts');
	const photos = await folder(page, 'Photos');
	await row(page, photos).waitFor();
	const over = async (id: string) => {
		const box = await label(page, id).boundingBox();
		if (!box) throw new Error(`${id} does not show`);
		// Twice, as a drag begins with the first move.
		await page.mouse.move(box.x + 8, box.y + box.height / 2, { steps: 4 });
		await page.mouse.move(box.x + 12, box.y + box.height / 2, { steps: 4 });
	};
	await over(`doc:${sans}`);
	await page.mouse.down();
	await over(photos);
	await seen(() => panel(page).locator('[data-drop]').count()).toBe(1);
	await kernelCall(page, 'document-update', { document: sans, part: partOf(photos) });
	await seen(() => rows(page)).toEqual(['Fonts', 'Photos', 'Brief', 'Trash']);
	const placeOf = async () => {
		const read = await kernelCall(page, 'document-get', { document: sans });
		return (read as { data: { part?: string } }).data.part;
	};
	return { fonts, photos, over, placeOf };
}

describe(`the project panel in ${ENGINE}`, {
	timeout: ENGINE === 'webkit' ? 180_000 : 60_000,
}, () => {
	it('makes a folder from New, takes documents of any type dragged into it and out of it, and shows it so on another visit', async () => {
		const opened = await shop(browser, site);
		const { page, sans, brief, context } = opened;
		// Each with its type's icon, and its type in its name.
		expect(await row(page, `doc:${sans}`).getAttribute('aria-label')).toBe('Sans, Note');
		expect(await row(page, `doc:${brief}`).getAttribute('aria-label')).toBe('Brief, Checklist');
		await newButton(page).click();
		await page.locator('loam-new-menu violet-menu-item[data-new="folder"]').click();
		await dialog(page).getByRole('textbox', { name: 'Name' }).fill('Fonts');
		await dialog(page).getByRole('button', { name: 'Make folder' }).click();
		await seen(() => rows(page)).toEqual(['Fonts', 'Brief', 'Sans', 'Trash']);
		const id = (await panel(page)
			.locator('violet-tree-item[data-id^="folder:"]')
			.getAttribute('data-id')) as string;
		await seen(() => focusedRow(page)).toBe(id);
		await seen(() => said(page)).toBe('Made the folder Fonts');

		await label(page, `doc:${sans}`).dragTo(label(page, id));
		await seen(() => rows(page)).toEqual(['Fonts', 'Fonts > Sans', 'Brief', 'Trash']);
		await seen(() => said(page)).toBe('Put Sans in Fonts');
		// On a row in the folder, which is in the folder too.
		await label(page, `doc:${brief}`).dragTo(label(page, `doc:${sans}`));
		await seen(() => rows(page)).toEqual(['Fonts', 'Fonts > Brief', 'Fonts > Sans', 'Trash']);
		// Trash takes nothing: that is its row's own action.
		await label(page, `doc:${brief}`).dragTo(label(page, 'trash'));
		await settle(page);
		expect(await rows(page)).toEqual(['Fonts', 'Fonts > Brief', 'Fonts > Sans', 'Trash']);
		// Nor does what is above the list.
		for (const above of [newButton(page), panel(page).getByRole('searchbox')]) {
			await label(page, `doc:${brief}`).dragTo(above);
			await settle(page);
			expect(await rows(page)).toEqual(['Fonts', 'Fonts > Brief', 'Fonts > Sans', 'Trash']);
		}
		expect(await panel(page).getByRole('searchbox').inputValue()).toBe('');
		// The list below its rows, or any row in no folder, is no folder.
		const box = await panel(page).boundingBox();
		await label(page, `doc:${brief}`).dragTo(panel(page), {
			targetPosition: { x: 40, y: (box?.height ?? 0) - 10 },
		});
		await seen(() => rows(page)).toEqual(['Fonts', 'Fonts > Sans', 'Brief', 'Trash']);
		await seen(() => said(page)).toBe('Took Brief out of its folder');
		expect(await panel(page).locator('[data-drop], [data-dragged]').count()).toBe(0);
		expect(opened.errors).toEqual([]);

		await leave(opened, site.root);
		const again = await openShell(browser, site.root, {}, context);
		await surfacesIdle(again.page);
		await show(again.page);
		await seen(() => rows(again.page)).toEqual(['Fonts', 'Fonts > Sans', 'Brief', 'Trash']);
		await context.close();
	});

	it('puts a row where it is let go of, though it has left the list meanwhile', async () => {
		const opened = await shop(browser, site);
		const { page, sans, context, errors } = opened;
		const { fonts, placeOf, over } = await leavesWhileDragged(opened);
		await over(fonts);
		await page.mouse.up();
		await seen(placeOf).toBe(partOf(fonts));
		await seen(() => said(page)).toBe('Put Sans in Fonts');
		await seen(() => rows(page)).toEqual(['Fonts', 'Fonts > Sans', 'Photos', 'Brief', 'Trash']);
		expect(await row(page, `doc:${sans}`).getAttribute('data-dragged')).toBe(null);
		expect(errors).toEqual([]);
		await context.close();
	});

	it('takes a row out of the folder it was put in while it was dragged, though that is closed', async () => {
		const opened = await shop(browser, site);
		const { page, brief, context } = opened;
		const { placeOf, over } = await leavesWhileDragged(opened);
		await over(`doc:${brief}`);
		await page.mouse.up();
		await seen(placeOf).toBeFalsy();
		await seen(() => rows(page)).toEqual(['Fonts', 'Photos', 'Brief', 'Sans', 'Trash']);
		await context.close();
	});

	it('ends a drag with its own row, and takes nothing else that is dragged over the list', async () => {
		const opened = await shop(browser, site);
		const { page, context, errors } = opened;
		const { fonts, photos, placeOf, over } = await leavesWhileDragged(opened);
		await page.mouse.move(900, 500, { steps: 4 });
		await page.mouse.up();
		await settle(page);
		await page.evaluate(() => {
			const link = document.createElement('a');
			link.id = 'elsewhere';
			link.href = 'https://example.com/';
			link.textContent = 'Elsewhere';
			link.style.cssText = 'position:fixed;inset:50% auto auto 60%;z-index:9';
			document.body.append(link);
		});
		const link = await page.locator('#elsewhere').boundingBox();
		if (!link) throw new Error('the link does not show');
		await page.mouse.move(link.x + 5, link.y + 5);
		await page.mouse.down();
		await over(fonts);
		await settle(page);
		expect(await panel(page).locator('[data-drop]').count()).toBe(0);
		await page.mouse.up();
		await settle(page);
		expect(await placeOf()).toBe(partOf(photos));
		expect(errors).toEqual([]);
		await context.close();
	});

	it('does the same by the keyboard alone, and removing a folder keeps what is in it', async () => {
		const { page, sans, brief, context, errors } = await shop(browser, site);
		await newButton(page).focus();
		await page.keyboard.press('ArrowUp');
		await page.locator('loam-new-menu violet-menu-item[data-new="folder"]').waitFor();
		// Folder is the last, which ArrowUp starts on.
		await seen(() => newButton(page).getAttribute('aria-expanded')).toBe('true');
		await page.keyboard.press('End');
		await page.keyboard.press('Enter');
		await dialog(page).locator('input').waitFor();
		await page.keyboard.type('Fonts');
		await page.keyboard.press('Enter');
		await seen(async () => (await focusedRow(page))?.startsWith('folder:')).toBe(true);
		const id = (await focusedRow(page)) as string;
		const menu = panel(page).locator('.menu');
		const choose = async (action: string) => {
			await page.keyboard.press('Shift+F10');
			await menu.locator(`[data-action="${action}"]`).waitFor();
			const at = await menu
				.locator('[role="menuitem"]')
				.evaluateAll(
					(items, action) =>
						items.findIndex((item) => (item as HTMLElement).dataset.action === action),
					action
				);
			for (let step = 0; step < at; step++) await page.keyboard.press('ArrowDown');
			await page.keyboard.press('Enter');
		};
		await row(page, `doc:${sans}`).focus();
		await choose('put');
		const select = dialog(page).getByRole('combobox', { name: 'Folder' });
		await select.waitFor();
		await select.focus();
		// Type-ahead, which every engine's list has.
		await page.keyboard.press('F');
		await seen(() => select.evaluate((held) => (held as HTMLSelectElement).value)).toBe(
			id.slice('folder:'.length)
		);
		await dialog(page).getByRole('button', { name: 'Save' }).focus();
		await page.keyboard.press('Enter');
		await seen(() => rows(page)).toEqual(['Fonts', 'Fonts > Sans', 'Brief', 'Trash']);
		await seen(() => focusedRow(page)).toBe(`doc:${sans}`);

		await row(page, id).focus();
		await choose('rename');
		await dialog(page).locator('input').waitFor();
		await page.keyboard.press('ControlOrMeta+a');
		await page.keyboard.type('Typefaces');
		await page.keyboard.press('Enter');
		await seen(() => rows(page)).toEqual(['Typefaces', 'Typefaces > Sans', 'Brief', 'Trash']);
		await seen(() => focusedRow(page)).toBe(id);
		// Open, it still says what it is.
		expect(await row(page, id).getAttribute('aria-description')).toBe('Folder');
		await choose('remove');
		await dialog(page)
			.getByText('Remove the folder Typefaces? Its one document stays in the project.')
			.waitFor();
		// Enter as it opens changes nothing, and focus is back on the row.
		await page.keyboard.press('Enter');
		await seen(() => focusedRow(page)).toBe(id);
		expect(await rows(page)).toEqual(['Typefaces', 'Typefaces > Sans', 'Brief', 'Trash']);
		await choose('remove');
		await dialog(page).getByRole('button', { name: 'Remove folder' }).focus();
		await page.keyboard.press('Enter');
		await seen(() => rows(page)).toEqual(['Brief', 'Sans', 'Trash']);
		await seen(() => said(page)).toBe('Removed the folder Typefaces');
		await seen(() => focusedRow(page)).toBe(`doc:${brief}`);
		expect(errors).toEqual([]);
		await context.close();
	});

	it('gives each row its menu by the pointer, and makes a folder where a document is put', async () => {
		const { page, sans, context, errors } = await shop(browser, site);
		await openMenu(page, `doc:${sans}`);
		await panel(page).locator('.menu [data-action="put"]').click();
		// With no folder yet, the first is named here.
		await dialog(page).getByRole('textbox', { name: 'Name' }).fill('Fonts');
		await dialog(page).getByRole('button', { name: 'Save' }).click();
		await seen(() => rows(page)).toEqual(['Fonts', 'Fonts > Sans', 'Brief', 'Trash']);
		const id = (await row(page, `doc:${sans}`).getAttribute('data-parent')) as string;
		await openMenu(page, id);
		expect(await panel(page).locator('.menu [role="menuitem"]').allTextContents()).toEqual([
			'Rename',
			'Show on the project’s page',
			'Remove folder',
		]);
		await panel(page).locator('.menu [data-action="page"]').click();
		await seen(() => said(page)).toBe('Fonts shows on the project’s page');
		expect((await update(page, [])).data?.parts).toEqual([
			{ id: id.slice('folder:'.length), title: 'Fonts', ready: false },
		]);
		// A name it cannot have is refused beside the field.
		await openMenu(page, id);
		await panel(page).locator('.menu [data-action="rename"]').click();
		await dialog(page).locator('input').fill('  ');
		await dialog(page).getByRole('button', { name: 'Save' }).click();
		await seen(() => dialog(page).getByRole('alert').textContent()).toContain(
			'The name was not changed'
		);
		await page.keyboard.press('Escape');
		expect(errors).toEqual([]);
		await context.close();
	});

	it('shows two people the same folders, and each their own order and open ones', async () => {
		const { page, sans, context } = await shop(browser, site);
		const sort = panel(page).getByRole('combobox', { name: 'Sort by' });
		const as = async (name: string) => {
			await kernelCall(page, 'auth-sign-in', {
				method: 'credentials',
				email: `${name}@example.com`,
				password: 'x',
			});
			await show(page);
		};
		await as('ines');
		const id = await folder(page, 'Fonts');
		await kernelCall(page, 'document-update', { document: sans, part: id.slice('folder:'.length) });
		await label(page, id).click();
		await sort.selectOption('type');
		await seen(() => rows(page)).toEqual(['Fonts', 'Fonts > Sans', 'Brief', 'Trash']);
		await settle(page);
		await kernelCall(page, 'auth-sign-out');
		await as('tom');
		await seen(() => rows(page)).toEqual(['Fonts', 'Brief', 'Trash']);
		await seen(() => sort.inputValue()).toBe('title');
		await kernelCall(page, 'auth-sign-out');
		await as('ines');
		await seen(() => rows(page)).toEqual(['Fonts', 'Fonts > Sans', 'Brief', 'Trash']);
		await seen(() => sort.inputValue()).toBe('type');
		await context.close();
	});

	it('sorts by name, date and type, remembered on another visit', async () => {
		const opened = await shop(browser, site);
		const { page, brief, context } = opened;
		await make(page, 'checklist', 'Zebra');
		const sort = panel(page).getByRole('combobox', { name: 'Sort by' });
		expect(await sort.locator('option').allTextContents()).toEqual([
			'Name',
			'Date changed',
			'Type',
		]);
		await seen(() => rows(page)).toEqual(['Brief', 'Sans', 'Zebra', 'Trash']);
		await sort.selectOption('type');
		await seen(() => rows(page)).toEqual(['Brief', 'Zebra', 'Sans', 'Trash']);
		await kernelCall(page, 'document-rename', { document: brief, title: 'Brief two' });
		await sort.selectOption('recent');
		await seen(() => rows(page)).toEqual(['Brief two', 'Zebra', 'Sans', 'Trash']);
		await settle(page);
		await leave(opened, site.root);
		const again = await openShell(browser, site.root, {}, context);
		await surfacesIdle(again.page);
		await show(again.page);
		await seen(() => rows(again.page)).toEqual(['Brief two', 'Zebra', 'Sans', 'Trash']);
		await context.close();
	});

	it('filters by name, in folders too, and leaves the folders open or closed as they were', async () => {
		const { page, sans, context } = await shop(browser, site);
		const id = await folder(page, 'Fonts');
		await kernelCall(page, 'document-update', { document: sans, part: id.slice('folder:'.length) });
		await folder(page, 'Photos');
		await seen(() => rows(page)).toEqual(['Fonts', 'Photos', 'Brief', 'Trash']);
		const filter = panel(page).getByRole('searchbox', { name: 'Filter documents' });
		await filter.fill('SAN');
		await seen(() => rows(page)).toEqual(['Fonts', 'Fonts > Sans', 'Trash']);
		await seen(() => said(page)).toBe('1 found');
		// A folder of that name shows what it holds.
		await filter.fill('font');
		await seen(() => rows(page)).toEqual(['Fonts', 'Fonts > Sans', 'Trash']);
		await filter.fill('nowhere');
		await panel(page)
			.locator('p.empty', { hasText: 'Nothing here is called “nowhere”.' })
			.waitFor();
		expect(await rows(page)).toEqual(['Trash']);
		await seen(() => said(page)).toBe('Nothing here is called “nowhere”.');
		await filter.fill('');
		await seen(() => rows(page)).toEqual(['Fonts', 'Photos', 'Brief', 'Trash']);
		await seen(() => said(page)).toBe('');
		await context.close();
	});

	it('says what to do in an empty project, and offers no change in an archived one', async () => {
		const { page, sans, context, errors } = await shop(browser, site);
		await kernelCall(page, 'project-create', { name: 'Empty' });
		await show(page, 'empty');
		await panel(page).getByText('No documents yet. Press New to make the first one.').waitFor();
		expect(await rows(page)).toEqual(['Trash']);

		await show(page);
		const id = await folder(page, 'Fonts');
		await row(page, id).waitFor();
		await kernelCall(page, 'project-archive', { project: 'shop' });
		// Archiving it leaves it; its row in All projects opens it again, to read.
		await show(page);
		await panel(page).getByText('This project is archived.').waitFor();
		expect(await newButton(page).isVisible()).toBe(false);
		expect(await row(page, `doc:${sans}`).getAttribute('draggable')).toBe('false');
		await row(page, `doc:${sans}`).focus();
		await page.keyboard.press('Shift+F10');
		expect(await panel(page).locator('.menu [role="menuitem"]').allTextContents()).toEqual([
			'Open beside',
			'Links',
		]);
		await page.keyboard.press('Escape');
		expect(await row(page, id).locator(':scope > .more').count()).toBe(0);
		// Restored, it is as it was, and focus is where it was.
		await row(page, id).focus();
		await kernelCall(page, 'project-restore', { project: 'shop' });
		await seen(() => newButton(page).isVisible()).toBe(true);
		await seen(() => row(page, id).locator(':scope > .more').count()).toBe(1);
		await seen(() => focusedRow(page)).toBe(id);
		expect(errors).toEqual([]);
		await context.close();
	});

	it("heads the start page with the panel's words in an empty project, not a choice of documents (#6307)", async () => {
		const { page, errors, context } = await openShell(browser, site.root);
		page.setDefaultTimeout(30_000);
		await surfacesIdle(page);
		const heading = () => page.locator('loam-main h1').first().textContent();
		const none = 'No documents yet. Press New to make the first one.';
		await kernelCall(page, 'project-create', { name: 'Full' });
		await kernelCall(page, 'scope-set', { project: 'full' });
		await make(page, 'notes', 'Sans');
		await kernelCall(page, 'project-create', { name: 'Empty' });
		await kernelCall(page, 'scope-set', { project: 'empty' });
		await panel(page).getByText(none).waitFor();
		await seen(heading).toBe(none);
		expect(await settledAxe(page)).toEqual([]);
		// It is the project's, whatever the filter finds, and also when what comes does not match the filter.
		const filter = panel(page).getByRole('searchbox', { name: 'Filter documents' });
		await filter.fill('nowhere');
		await seen(() => said(page)).toBe('Nothing here is called “nowhere”.');
		expect(await heading()).toBe(none);
		const brief = await make(page, 'notes', 'Brief');
		await seen(heading).toBe('Choose a document');
		expect(await rows(page)).toEqual(['Trash']);
		await kernelCall(page, 'document-trash', { document: brief });
		await seen(heading).toBe(none);
		await filter.fill('');
		await panel(page).getByText(none).waitFor();
		// A folder is no document, and one in a folder that is closed is.
		const part = (await folder(page, 'Fonts', 'empty')).slice('folder:'.length);
		await seen(() => rows(page)).toEqual(['Fonts', 'Trash']);
		expect(await heading()).toBe(none);
		await kernelCall(page, 'document-restore', { document: brief });
		await kernelCall(page, 'document-update', { document: brief, part });
		await settle(page);
		await seen(() => rows(page)).toEqual(['Fonts', 'Trash']);
		await seen(heading).toBe('Choose a document');
		await kernelCall(page, 'document-trash', { document: brief });
		await seen(heading).toBe(none);
		await kernelCall(page, 'scope-set', { project: 'full' });
		await seen(() => rows(page)).toEqual(['Sans', 'Trash']);
		await seen(heading).toBe('Choose a document');
		// One that is archived has no New to press.
		await kernelCall(page, 'scope-set', { project: 'empty' });
		await seen(heading).toBe(none);
		await kernelCall(page, 'project-archive', { project: 'empty' });
		await seen(heading).toBe('Choose a project');
		await kernelCall(page, 'scope-set', { project: 'empty' });
		await seen(heading).toBe(
			'This project is archived. Restore it on its page to change what is in it.'
		);
		await kernelCall(page, 'scope-set', { project: null });
		await seen(heading).toBe('Choose a project');
		expect(errors).toEqual([]);
		await context.close();
	});

	it('keeps long names on one line each, and more than 200 documents 200 at a time', async () => {
		const { page, context } = await shop(browser, site);
		const long = 'A very long name for a document about the winter shop and its opening day';
		const id = await folder(page, long);
		await page.evaluate(async () => {
			const { kernel } = document.querySelector('loam-shell') as unknown as {
				kernel: { call(name: string, input: unknown): Promise<unknown> };
			};
			for (let at = 0; at < 205; at++)
				await kernel.call('document-create', {
					type: 'notes',
					title: `Page ${String(at).padStart(3, '0')}`,
				});
		});
		const pages = panel(page).locator('violet-tree-item[data-id^="doc:"]');
		await seen(() => pages.count()).toBe(200);
		expect((await label(page, id).boundingBox())?.height).toBeLessThanOrEqual(28);
		expect(await panel(page).evaluate((host) => host.scrollWidth <= host.clientWidth)).toBe(true);
		await label(page, 'more:').click();
		await seen(() => pages.count()).toBe(207);
		expect(await row(page, 'more:').count()).toBe(0);
		// The filter says how many there are, more than the list shows at a time.
		await panel(page).getByRole('searchbox').fill('page');
		await seen(() => said(page)).toBe('205 found');
		await context.close();
	}, 120_000);

	it('shows which agent works in a document on its row, and no violation', async () => {
		const { page, sans, context } = await shop(browser, site);
		await folder(page, 'Fonts');
		// The person's own calls are not an agent's.
		await kernelCall(page, 'document-rename', { document: sans, title: 'Serif' });
		await seen(() => row(page, `doc:${sans}`).getAttribute('aria-label')).toBe('Serif, Note');
		await agentCall(page, 'notes-content-set', { document: sans, text: 'Written' });
		await seen(() => row(page, `doc:${sans}`).getAttribute('aria-label')).toMatch(
			/^Serif, Note, .+ is working here$/
		);
		expect(await row(page, `doc:${sans}`).locator(':scope > .mark').isVisible()).toBe(true);
		// The rest needs less than the minute it shows for, which WebKit does not manage.
		if (ENGINE !== 'chromium') return void (await context.close());
		expect(await settledAxe(page)).toEqual([]);
		// Whoever looks into another project and comes back still sees it.
		await kernelCall(page, 'project-create', { name: 'Other' });
		await show(page, 'other');
		await seen(() => rows(page)).toEqual(['Trash']);
		await show(page);
		await seen(() => row(page, `doc:${sans}`).getAttribute('aria-label')).toMatch(
			/ is working here$/
		);
		// So does whoever opens their account, where the panel is taken away.
		await kernelCall(page, 'section-open', { section: 'account' });
		await seen(() => panel(page).count()).toBe(0);
		await show(page);
		await seen(() => row(page, `doc:${sans}`).getAttribute('aria-label')).toMatch(
			/ is working here$/
		);
		await context.close();
	});
});
