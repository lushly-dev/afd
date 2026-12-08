/**
 * P7-C1's browser half (phase 7 specification, 13.1, D229): the shell's two kit editors, over Hello's version 5
 * manifest, which declares `hello-notes` (text) and `hello-guests` (a table of name, party, seating and arrived) and
 * ships no editor code for either. Both draw, save through `document-content-set` 1,000 ms after the last change,
 * mark the tab unsaved until the save answers, keep the person's text beside the stored one on a stale save, refuse a
 * value the schema refuses in its own field, and pass axe.
 */

import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	axe,
	type DeploymentSite,
	deploymentEntry,
	deploymentFile,
	kernelCall,
	openShell,
	packApp,
	serveDeployment,
} from '../harness';
import { editorIdle, open, settledAxe } from './support';

let browser: Browser;
let site: DeploymentSite;

beforeAll(async () => {
	browser = await chromium.launch();
	site = await serveDeployment({
		config: deploymentFile(deploymentEntry('hello', await packApp('hello', 'kit'))),
	});
});

afterAll(async () => {
	await site?.close();
	await browser?.close();
});

interface Read {
	revision: number;
	content: string | { rows: Array<Record<string, unknown>> };
}

const read = async (page: Page, document: string) =>
	((await kernelCall(page, 'document-content-get', { document })) as { data?: Read }).data;

const create = async (page: Page, type: string, title: string) =>
	((await kernelCall(page, 'document-create', { type, title })) as { data?: { id: string } }).data
		?.id as string;

/** The first tab's unsaved mark, as the kernel holds it. */
const dirtyOf = async (page: Page) =>
	(
		(await kernelCall(page, 'editor-get')) as {
			data?: { groups: Array<{ tabs: Array<{ dirty: boolean }> }> };
		}
	).data?.groups[0]?.tabs[0]?.dirty;

/** The kit editor of the shown frame. */
const EDITOR = 'loam-editor-frame:not([hidden]) > .kit';

describe("P7-C1: the shell's kit editors (13.1)", () => {
	it('P7-C1: the text editor draws, saves 1,000 ms after the last change with the tab unsaved until then, and keeps the text beside a stale save', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		const notes = await create(page, 'hello-notes', 'Plans');
		await open(page, notes);
		const editor = page.locator(EDITOR);
		await expect.poll(() => editor.evaluate((node) => node.localName)).toBe('loam-kit-text-editor');
		await editor.locator('textarea').click();
		await page.keyboard.type('Buy seeds');
		await expect.poll(() => dirtyOf(page)).toBe(true);
		// Nothing is written until the second after the last change.
		expect((await read(page, notes))?.revision).toBe(0);
		await expect
			.poll(async () => (await read(page, notes))?.content, { timeout: 5_000 })
			.toBe('Buy seeds');
		await expect.poll(() => dirtyOf(page)).toBe(false);
		expect((await settledAxe(page)).map((violation) => violation.id)).toEqual([]);

		// Another write lands while the person's change is unsaved: theirs is kept, the stored one shown beside.
		await editor.locator('textarea').click();
		await page.keyboard.type(' and soil');
		const stored = (await read(page, notes)) as Read;
		await kernelCall(page, 'document-content-set', {
			document: notes,
			expectedRevision: stored.revision,
			content: 'Elsewhere',
		});
		await expect
			.poll(() => editor.locator('.theirs').evaluate((node) => (node as HTMLTextAreaElement).value))
			.toBe('Elsewhere');
		expect(
			await editor.locator('.text').evaluate((node) => (node as HTMLTextAreaElement).value)
		).toBe('Buy seeds and soil');
		await expect.poll(() => editor.locator('.status').textContent()).toContain('changed elsewhere');
		expect((await read(page, notes))?.content).toBe('Elsewhere');
		expect((await settledAxe(page)).map((violation) => violation.id)).toEqual([]);
		// The next change saves over the stored revision; nothing is merged.
		await editor.locator('.text textarea').click();
		await page.keyboard.type('!');
		await expect
			.poll(async () => (await read(page, notes))?.content, { timeout: 5_000 })
			.toBe('Buy seeds and soil!');
		// A move to another group connects the editor again: what was typed since the last save stays.
		await editor.locator('.text textarea').click();
		await page.keyboard.type(' Later');
		const tab = (
			(await kernelCall(page, 'editor-get')) as {
				data: { groups: Array<{ tabs: Array<{ id: string }> }> };
			}
		).data.groups[0]?.tabs[0]?.id;
		await kernelCall(page, 'editor-move', { tab, group: 'new' });
		await editorIdle(page);
		expect(
			await page.locator(`${EDITOR} .text`).evaluate((node) => (node as HTMLTextAreaElement).value)
		).toBe('Buy seeds and soil! Later');
		await expect
			.poll(async () => (await read(page, notes))?.content, { timeout: 5_000 })
			.toBe('Buy seeds and soil! Later');
		await editorIdle(page);
		expect(opened.violations).toEqual([]);
		await page.context().close();
	});

	it('P7-C1: the table editor draws a column per property, adds, edits and deletes rows, and refuses a value the schema refuses in its field', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		const guests = await create(page, 'hello-guests', 'Guests');
		await open(page, guests);
		const editor = page.locator(EDITOR);
		await expect
			.poll(() => editor.evaluate((node) => node.localName))
			.toBe('loam-kit-table-editor');
		const grid = editor.locator('violet-data-grid.table');
		// An empty table names its columns, which the grid draws only with a row.
		await expect
			.poll(() => editor.locator('.columns').textContent())
			.toContain('Columns: Name, Party, Seating, Arrived');
		expect((await settledAxe(page)).map((violation) => violation.id)).toEqual([]);
		await editor.locator('violet-button.add').click();
		await expect
			.poll(() => grid.locator('th[scope="col"] .header-label').allTextContents())
			.toEqual(['Name', 'Party', 'Seating', 'Arrived']);
		await expect.poll(() => dirtyOf(page)).toBe(true);
		await expect
			.poll(async () => (await read(page, guests))?.content, { timeout: 5_000 })
			.toEqual({ rows: [{ name: '' }] });
		// A name, typed into its cell's field.
		await grid.locator('td[data-column-id="name"]').first().dblclick();
		const field = grid.locator('input.cell-editor');
		await field.fill('Ada');
		await field.press('Enter');
		await expect
			.poll(async () => (await read(page, guests))?.content, { timeout: 5_000 })
			.toEqual({ rows: [{ name: 'Ada' }] });
		// A party of 40 is over the schema's 12: the field shows it invalid and nothing is saved.
		await grid.locator('td[data-column-id="party"]').first().dblclick();
		await field.fill('40');
		await field.press('Enter');
		await expect.poll(() => field.getAttribute('aria-invalid')).toBe('true');
		expect(await grid.locator('.cell-editor-error').textContent()).toContain('at most 12');
		// The grid's open cell editor is its own 20 px input inside the row's cell, which axe's target size
		// refuses in Violet's grid as in this one; the follow-up row in section 20 names it. Every other rule holds.
		await settledAxe(page);
		expect((await axe(page, ['target-size'])).map((violation) => violation.id)).toEqual([]);
		await field.fill('3');
		await field.press('Enter');
		await expect
			.poll(async () => (await read(page, guests))?.content, { timeout: 5_000 })
			.toEqual({ rows: [{ name: 'Ada', party: 3 }] });
		expect((await settledAxe(page)).map((violation) => violation.id)).toEqual([]);
		// Delete row removes the active cell's row.
		await grid.locator('td[data-column-id="name"]').first().click();
		await editor.locator('violet-button.delete').click();
		await expect
			.poll(async () => (await read(page, guests))?.content, { timeout: 5_000 })
			.toEqual({ rows: [] });
		await expect.poll(() => dirtyOf(page)).toBe(false);
		expect((await settledAxe(page)).map((violation) => violation.id)).toEqual([]);
		await editorIdle(page);
		// The grid binds its column widths as `style` attributes, which the shell's `style-src 'self'` refuses; the
		// table draws with the default widths. The follow-up row in section 20 names it; nothing else is refused.
		expect(opened.violations.filter((each) => !each.includes('style-src-attr'))).toEqual([]);
		await page.context().close();
	});
});
