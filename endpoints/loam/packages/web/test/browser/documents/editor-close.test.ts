/**
 * The person's own close of a document tab (documents specification, 5.5 and 5.8; #5557): what they type while it saves
 * is saved too, or keeps its tab; and focus moves only when the closed tab or its editor held it.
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
} from '../harness';
import { createNote, editorIdle, editorView, open, typeInto } from './support';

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

/** The note's stored text, as an agent reads it. */
const stored = async (page: Page, document: string) =>
	((await agentCall(page, 'notes-content-get', { document })) as { data?: { text: string } }).data
		?.text;

/** Every open tab's accessible name, in order, through every group. */
const names = async (page: Page) =>
	((await editorView(page)) ?? []).flatMap((group) => group.tabs.map((tab) => tab.name));

/** The draft in the editor of `tab`. */
const draft = async (page: Page, tab: string) =>
	((await editorView(page)) ?? [])
		.flatMap((group) => group.editors)
		.find((editor) => editor.tab === tab)?.text;

/** The tab or the editor holding focus, as `tab t1` or `textarea t2`, or `body`. */
const focused = (page: Page) =>
	page.evaluate(() => {
		let element: Element | null = document.activeElement;
		let tab: string | undefined;
		for (; element?.shadowRoot?.activeElement; element = element.shadowRoot.activeElement) {
			tab ??=
				element.shadowRoot.activeElement.closest<HTMLElement>('loam-editor-frame')?.dataset.tab;
		}
		const own = (element as HTMLElement | null)?.dataset.tab;
		return own ? `tab ${own}` : `${element?.localName}${tab ? ` ${tab}` : ''}`;
	});

const item = (page: Page, tab: string) =>
	page.locator(`loam-editor-group .item[data-tab="${tab}"]`);

/** Press the × of `tab`, which shows on hover while its tab is not active. */
async function pressClose(page: Page, tab: string): Promise<void> {
	await item(page, tab).hover();
	await item(page, tab).locator('.close').click();
}

const answer = (page: Page, label: string) =>
	page.locator('loam-modal dialog[open] button', { hasText: label }).click();

type Saves = Window & { saves?: number; release?: () => void };

/**
 * Count the saves of `tab`'s editor, each a real write of the draft as the save began. `how`: those numbered in
 * `rejects`, or all, reject and write nothing; the first to write then waits for {@link release} before it answers; or an edit follows every
 * write before it answers, so the draft is `newer` each time. Its autosave timer never fires: every save is the close's.
 */
async function watchSaves(
	page: Page,
	tab: string,
	how: { rejects?: number[] | 'all'; hold?: boolean; newer?: boolean }
): Promise<void> {
	await page.evaluate(
		({ tab, how }) => {
			const shell = document.querySelector('loam-shell') as unknown as {
				editor: {
					lifecycle: [
						unknown,
						Map<string, HTMLElement & { autosaveMs: number; save(): Promise<void> }>,
					];
				};
			};
			const frame = shell.editor.lifecycle[1].get(tab);
			if (!frame) throw new Error(`No frame for ${tab}`);
			frame.autosaveMs = 3_600_000;
			const page = window as Saves;
			const save = frame.save.bind(frame);
			let { hold } = how;
			page.saves = 0;
			frame.save = async () => {
				page.saves = (page.saves ?? 0) + 1;
				if (how.rejects === 'all' || how.rejects?.includes(page.saves))
					throw Object.assign(new Error('Refused'), { code: 'TEST_REFUSED' });
				await save();
				if (hold) {
					hold = false;
					await new Promise<void>((resolve) => {
						page.release = resolve;
					});
				}
				if (!how.newer) return;
				const area = frame
					.querySelector('loam-mount')
					?.shadowRoot?.querySelector('notes-editor')
					?.shadowRoot?.querySelector('violet-text-area') as HTMLElement & { value: string };
				area.value += '+';
				area.dispatchEvent(new CustomEvent('input', { detail: { value: area.value } }));
			};
		},
		{ tab, how }
	);
}

const saves = (page: Page) => page.evaluate(() => (window as Saves).saves);
const held = (page: Page) =>
	expect.poll(() => page.evaluate(() => !!(window as Saves).release)).toBe(true);
const release = (page: Page) => page.evaluate(() => (window as Saves).release?.());

/** A note open in tab `t1`, its saves watched, and typed into. */
async function typed(
	page: Page,
	text: string,
	how: Parameters<typeof watchSaves>[2]
): Promise<string> {
	const note = await createNote(page, 'One');
	await open(page, note);
	await watchSaves(page, 't1', how);
	await typeInto(page, 't1', text);
	return note;
}

describe('P2-D5: typing while the person’s own close saves (#5557)', () => {
	it('saves what is typed while the close saves, then closes', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		const note = await typed(page, 'Before', { hold: true });
		await pressClose(page, 't1');
		await held(page);
		await page.keyboard.type(', and after');
		await release(page);
		await expect.poll(() => names(page)).toEqual([]);
		expect(await stored(page, note)).toBe('Before, and after');
		expect(await saves(page)).toBe(2);
		await editorIdle(page);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('saves what is typed while the prompt’s Save runs, then closes', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		const note = await typed(page, 'Before', { rejects: [1], hold: true });
		await pressClose(page, 't1');
		await answer(page, 'Save');
		await held(page);
		await typeInto(page, 't1', ', and after');
		await release(page);
		await expect.poll(() => names(page)).toEqual([]);
		// Its caret is where the click put it, so the later text may land anywhere in the draft.
		expect((await stored(page, note))?.length).toBe('Before, and after'.length);
		expect(await stored(page, note)).toContain(', and after');
		expect(await saves(page)).toBe(3);
		await editorIdle(page);
		await opened.context.close();
	});

	it.each([
		{ by: 'the close’s own saves', rejects: [], saved: 3 },
		{ by: 'the prompt’s Save', rejects: [1], saved: 3 },
		{ by: 'the prompt’s Save, which runs after the third is rejected', rejects: [3], saved: 4 },
	])(
		'keeps the tab, unsaved, when its editor is newer after three saves by $by',
		async ({ rejects, saved }) => {
			const opened = await openShell(browser, site.root);
			const { page } = opened;
			const note = await typed(page, 'Draft', { rejects, newer: true });
			await pressClose(page, 't1');
			if (rejects.length) await answer(page, 'Save');
			await expect.poll(() => saves(page)).toBe(saved);
			await editorIdle(page);
			expect(await names(page)).toEqual(['One, unsaved']);
			expect(await saves(page)).toBe(saved);
			const written = saved - rejects.length;
			expect(await draft(page, 't1')).toBe(`Draft${'+'.repeat(written)}`);
			expect(await stored(page, note)).toBe(`Draft${'+'.repeat(written - 1)}`);
			expect(await focused(page)).toBe('textarea t1');
			// Still the tab's own editor: once nothing follows a save, its close saves the rest.
			await page.evaluate(() => {
				const shell = document.querySelector('loam-shell') as unknown as {
					editor: { lifecycle: [unknown, Map<string, { save?: unknown }>] };
				};
				delete shell.editor.lifecycle[1].get('t1')?.save;
			});
			await pressClose(page, 't1');
			await expect.poll(() => names(page)).toEqual([]);
			expect(await stored(page, note)).toBe(`Draft${'+'.repeat(written)}`);
			await opened.context.close();
		}
	);
});

describe('P2-D5: a close overtaken by a change of scope (#5557)', () => {
	it('keeps the tab when its editor leaves with later typing not yet saved', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await kernelCall(page, 'project-create', { name: 'Atlas' });
		const note = await typed(page, 'Before', { hold: true });
		await pressClose(page, 't1');
		await held(page);
		await page.keyboard.type(', and after');
		await kernelCall(page, 'scope-set', { project: 'atlas' });
		await kernelCall(page, 'section-open', { section: 'documents' });
		await editorIdle(page);
		await release(page);
		await editorIdle(page);
		// Its leave saves what is newer; the close, which did not, discards nothing.
		await kernelCall(page, 'scope-set', { project: null });
		await kernelCall(page, 'section-open', { section: 'documents' });
		await editorIdle(page);
		expect(await names(page)).toEqual(['One']);
		expect(await stored(page, note)).toBe('Before, and after');
		await opened.context.close();
	});
});

describe('P2-D5: focus after the person’s own close (#5557)', () => {
	/** One, in the first group, and Two, which holds the caret, in the same group or beside it. */
	async function caretInTwo(page: Page, beside: boolean): Promise<void> {
		await open(page, await createNote(page, 'One'));
		if (beside) await open(page, await createNote(page, 'Three'));
		await open(page, await createNote(page, 'Two'), beside ? { group: 'beside' } : {});
		await typeInto(page, beside ? 't3' : 't2', 'Two');
	}

	it.each([
		{ how: 'its ×', beside: false },
		{ how: 'its ×', beside: true },
		{ how: 'its menu', beside: false },
		{ how: 'its menu', beside: true },
	])(
		'leaves the caret in the open note when $how closes an inactive tab (beside: $beside)',
		async ({ how, beside }) => {
			const opened = await openShell(browser, site.root);
			const { page } = opened;
			await caretInTwo(page, beside);
			const two = beside ? 't3' : 't2';
			if (how === 'its ×') await pressClose(page, 't1');
			else {
				await item(page, 't1').hover();
				await item(page, 't1').locator('.more').click();
				await page
					.locator('loam-editor-group [role="menuitem"]:visible', { hasText: /^Close$/ })
					.click();
			}
			await expect
				.poll(async () => (await names(page)).some((name) => name.startsWith('One')))
				.toBe(false);
			await editorIdle(page);
			expect(await focused(page)).toBe(`textarea ${two}`);
			await page.keyboard.type(' goes on');
			expect(await draft(page, two)).toBe('Two goes on');
			await opened.context.close();
		}
	);

	it('leaves the caret in the open note when the prompt discards an inactive tab', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await open(page, await createNote(page, 'One'));
		await watchSaves(page, 't1', { rejects: 'all' });
		await typeInto(page, 't1', 'Thrown away');
		await open(page, await createNote(page, 'Two'));
		await typeInto(page, 't2', 'Two');
		await pressClose(page, 't1');
		await answer(page, 'Discard');
		await expect.poll(async () => (await names(page)).length).toBe(1);
		await editorIdle(page);
		await page.keyboard.type(' goes on');
		expect(await draft(page, 't2')).toBe('Two goes on');
		await opened.context.close();
	});

	it('moves focus to the next tab when the closed tab’s editor held it', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await open(page, await createNote(page, 'One'));
		await open(page, await createNote(page, 'Two'));
		await typeInto(page, 't2', 'Two');
		await pressClose(page, 't2');
		await expect.poll(async () => (await names(page)).length).toBe(1);
		await editorIdle(page);
		expect(await focused(page)).toBe('tab t1');
		await opened.context.close();
	});

	it('moves focus to the next tab when it fell to the page while the close saved', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await open(page, await createNote(page, 'One'));
		await open(page, await createNote(page, 'Two'));
		await watchSaves(page, 't2', { hold: true });
		await typeInto(page, 't2', 'Two');
		await pressClose(page, 't2');
		await held(page);
		await page.locator('loam-editor-frame[data-tab="t2"] textarea').blur();
		expect(await focused(page)).toBe('body');
		await release(page);
		await expect.poll(async () => (await names(page)).length).toBe(1);
		await editorIdle(page);
		expect(await focused(page)).toBe('tab t1');
		await opened.context.close();
	});
});
