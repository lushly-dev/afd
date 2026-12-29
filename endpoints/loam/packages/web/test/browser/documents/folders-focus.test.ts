/**
 * What happens beside the plain path in the project panel (#6078; documents specification, 8.1), in Chromium: where focus goes
 * when the row somebody acted on no longer shows, and that it stays where the person puts it meanwhile; what a filter shows of
 * more than one page; what a refused form does; and what a person who has gone to another project leaves undone.
 */
import type { Browser, Locator, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentCall, type DeploymentSite, kernelCall, launchEngine, settle } from '../harness';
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
	update,
} from './folder-support';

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
const put = (page: Page, document: string, id: string) =>
	kernelCall(page, 'document-update', { document, part: partOf(id) });
/** Choose `action` in the row's menu. */
async function choose(page: Page, id: string, action: string): Promise<void> {
	await openMenu(page, id);
	await panel(page).locator(`.menu [data-action="${action}"]`).click();
}
const filterOf = (page: Page) => panel(page).getByRole('searchbox', { name: 'Filter documents' });
const button = (page: Page, name: string) => dialog(page).getByRole('button', { name });
const select = (page: Page) => dialog(page).getByRole('combobox', { name: 'Folder' });
const focused = (field: Locator) =>
	field.evaluate((element) => element === (element.getRootNode() as ShadowRoot).activeElement);
const folders = async (page: Page) =>
	((await update(page, [])).data?.parts ?? []).map(({ title }) => title);
/** `count` pages in the folder, or in none, made at once. */
const fill = (page: Page, id: string | null, count: number) =>
	page.evaluate(
		async ({ part, count }) => {
			const { kernel } = document.querySelector('loam-shell') as unknown as {
				kernel: { call(name: string, input: unknown): Promise<unknown> };
			};
			for (let at = 0; at < count; at++)
				await kernel.call('document-create', {
					type: 'notes',
					title: `Page ${String(at).padStart(3, '0')}`,
					...(part && { part }),
				});
		},
		{ part: id && partOf(id), count }
	);
/** Hold the answers to the panel's own calls of `command`, which are done by then, until what this answers is called. */
async function holdAnswers(page: Page, command: string): Promise<() => Promise<void>> {
	await panel(page).evaluate((host, command) => {
		const held = host as unknown as {
			kernel: Record<string | symbol, unknown> & {
				call(name: string, ...rest: unknown[]): Promise<unknown>;
			};
			release?: () => void;
			waits?: boolean;
			/** What the panel asked for once it had the answer. */
			asked?: string[];
		};
		const { kernel } = held;
		const wait = new Promise<void>((resolve) => {
			held.release = resolve;
		});
		type Call = (name: string, ...rest: unknown[]) => Promise<unknown>;
		const holding =
			(call: Call): Call =>
			async (name, ...rest) => {
				held.asked?.push(name);
				const answer = await call(name, ...rest);
				if (name === command) {
					held.waits = true;
					await wait;
					held.asked = [];
				}
				return answer;
			};
		held.kernel = new Proxy(kernel, {
			get(target, key) {
				if (key === 'call') return holding((name, ...rest) => target.call(name, ...rest));
				// What a row's action calls by, since it is the person's alone.
				if (key === 'personCall') return () => holding((target.personCall as () => Call)());
				const value = target[key];
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});
	}, command);
	return async () => {
		const waits = () =>
			panel(page).evaluate((host) => (host as unknown as { waits?: boolean }).waits);
		await seen(waits).toBe(true);
	};
}
const release = (page: Page) =>
	panel(page).evaluate((host) => (host as unknown as { release(): void }).release());

describe('focus in the project panel', { timeout: 90_000 }, () => {
	it('goes near the row that moved, when the filter does not find it where it went', async () => {
		const { page, sans, context, errors } = await shop(browser, site);
		const fonts = await folder(page, 'Fonts');
		await folder(page, 'Photos');
		await put(page, sans, fonts);
		const filter = panel(page).getByRole('searchbox', { name: 'Filter documents' });
		// Shown because its folder has the word: in another it is not found.
		await filter.fill('font');
		await seen(() => rows(page)).toEqual(['Fonts', 'Fonts > Sans', 'Trash']);
		await choose(page, `doc:${sans}`, 'put');
		await select(page).selectOption({ label: 'Photos' });
		await button(page, 'Save').click();
		await seen(() => rows(page)).toEqual(['Fonts', 'Trash']);
		await seen(() => focusedRow(page)).toBe(fonts);
		await filter.fill('');
		await seen(() => rows(page)).toEqual(['Fonts', 'Photos', 'Brief', 'Trash']);
		expect(errors).toEqual([]);
		await context.close();
	});

	it('goes to the folder a row went to, when it is past the 200 that shows first', async () => {
		const { page, brief, context } = await shop(browser, site);
		const photos = await folder(page, 'Photos');
		await fill(page, photos, 201);
		await kernelCall(page, 'document-rename', { document: brief, title: 'Zebra' });
		await seen(() => label(page, `doc:${brief}`).textContent()).toBe('Zebra');
		await choose(page, `doc:${brief}`, 'put');
		await select(page).selectOption({ label: 'Photos' });
		await button(page, 'Save').click();
		await seen(() => row(page, `more:${partOf(photos)}`).count()).toBe(1);
		await seen(() => dialog(page).isVisible()).toBe(false);
		await seen(() => focusedRow(page)).toBe(photos);
		expect(await row(page, `doc:${brief}`).count()).toBe(0);
		await context.close();
	});

	it('goes on at the first row that Show more adds', async () => {
		const { page, brief, context } = await shop(browser, site);
		const photos = await folder(page, 'Photos');
		await fill(page, photos, 201);
		await label(page, photos).click();
		await row(page, `more:${partOf(photos)}`).waitFor();
		const ids = () =>
			panel(page)
				.locator('violet-tree-item[data-id^="doc:"]')
				.evaluateAll((all) => all.map((each) => (each as HTMLElement).dataset.id));
		const before = new Set(await ids());
		expect(before.size).toBe(202);
		// It has no menu, and does not open its folder's.
		const more = row(page, `more:${partOf(photos)}`);
		await more.click({ button: 'right' });
		await more.focus();
		await page.keyboard.press('Shift+F10');
		await settle(page);
		expect(
			await panel(page)
				.locator('.menu')
				.evaluate((menu) => menu.matches(':popover-open'))
		).toBe(false);
		await more.focus();
		await page.keyboard.press('Enter');
		await seen(async () => (await ids()).length).toBe(203);
		const [first] = (await ids()).filter((id) => !before.has(id));
		await seen(() => focusedRow(page)).toBe(first);

		// A redraw of so many looks its rows up once, not once for each that focus could go to.
		const looks = () =>
			panel(page)
				.locator('loam-tree')
				.evaluate((tree) => {
					const root = tree.shadowRoot as ShadowRoot & { looks?: number };
					if (root.looks === undefined) {
						const look = root.querySelector.bind(root);
						root.looks = 0;
						root.querySelector = ((selector: string) => {
							if (/data-id/.test(selector)) root.looks = (root.looks ?? 0) + 1;
							return look(selector);
						}) as typeof root.querySelector;
					}
					return root.looks;
				});
		await looks();
		await kernelCall(page, 'document-rename', { document: brief, title: 'Brief two' });
		await seen(() => label(page, `doc:${brief}`).textContent()).toBe('Brief two');
		await settle(page);
		expect(await looks()).toBeLessThan(10);
		await context.close();
	});

	it('stays where the person presses, outside the tree, to close a row’s menu', async () => {
		const { page, sans, context } = await shop(browser, site);
		const filter = filterOf(page);
		await openMenu(page, `doc:${sans}`);
		await filter.click();
		await seen(() => panel(page).locator('.menu').isVisible()).toBe(false);
		await settle(page);
		expect(await focused(filter)).toBe(true);
		await context.close();
	});

	it('stays in a row’s menu opened in the moment a dialog closes', async () => {
		const { page, sans, context } = await shop(browser, site);
		const id = await folder(page, 'Fonts');
		await put(page, sans, id);
		await seen(() => rows(page)).toEqual(['Fonts', 'Brief', 'Trash']);
		await choose(page, id, 'remove');
		await button(page, 'Remove folder').waitFor();
		// The keys come before the browser says that the dialog is closed.
		await panel(page).evaluate((host, id) => {
			const { tree } = host as unknown as { tree: { first(ids: string[]): HTMLElement } };
			host.shadowRoot?.querySelector('dialog')?.close();
			tree
				.first([id])
				.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true }));
		}, id);
		await settle(page);
		const item = panel(page).locator('.menu [data-action="rename"]');
		expect(await item.isVisible()).toBe(true);
		expect(await focused(item)).toBe(true);
		await context.close();
	});

	it('stays where the person puts it while a drop is under way', async () => {
		const { page, sans, context } = await shop(browser, site);
		const photos = await folder(page, 'Photos');
		await row(page, photos).waitFor();
		const filter = filterOf(page);
		const waiting = await holdAnswers(page, 'document-update');
		await label(page, `doc:${sans}`).dragTo(label(page, photos));
		await waiting();
		await filter.focus();
		await release(page);
		await seen(() => said(page)).toBe('Put Sans in Photos');
		await settle(page);
		expect(await focused(filter)).toBe(true);
		await context.close();
	});

	it('stays on the row the person goes to while a drop is under way', async () => {
		const { page, sans, brief, context } = await shop(browser, site);
		const photos = await folder(page, 'Photos');
		await row(page, photos).waitFor();
		const waiting = await holdAnswers(page, 'document-update');
		await label(page, `doc:${sans}`).dragTo(label(page, photos));
		await waiting();
		await seen(() => rows(page)).toEqual(['Photos', 'Brief', 'Trash']);
		await row(page, `doc:${brief}`).focus();
		await page.keyboard.press('ArrowDown');
		await seen(() => focusedRow(page)).toBe('trash');
		await release(page);
		await seen(() => said(page)).toBe('Put Sans in Photos');
		await settle(page);
		expect(await focusedRow(page)).toBe('trash');
		await context.close();
	});

	it('stays on the row the person goes to while Show more is under way', async () => {
		const { page, context } = await shop(browser, site);
		const photos = await folder(page, 'Photos');
		await fill(page, photos, 201);
		await label(page, photos).click();
		const more = row(page, `more:${partOf(photos)}`);
		await more.waitFor();
		await settle(page);
		const reads = await holdAnswers(page, 'document-list');
		await more.focus();
		await page.keyboard.press('Enter');
		await reads();
		await page.keyboard.press('Home');
		await seen(() => focusedRow(page)).toBe(photos);
		await release(page);
		await seen(() => more.count()).toBe(0);
		await settle(page);
		expect(await focusedRow(page)).toBe(photos);
		await context.close();
	});

	it('goes to the folder that somebody else puts the row in, also when that is closed', async () => {
		const { page, sans, brief, context } = await shop(browser, site);
		const photos = await folder(page, 'Photos');
		await row(page, photos).waitFor();
		// The nearest row is Trash, just below it.
		await row(page, `doc:${sans}`).focus();
		await agentCall(page, 'document-update', { document: sans, part: partOf(photos) });
		await seen(() => rows(page)).toEqual(['Photos', 'Brief', 'Trash']);
		await seen(() => focusedRow(page)).toBe(photos);

		// So does a menu that was open for it, as it closes.
		await openMenu(page, `doc:${brief}`);
		await agentCall(page, 'document-update', { document: brief, part: partOf(photos) });
		await seen(() => rows(page)).toEqual(['Photos', 'Trash']);
		await page.keyboard.press('Escape');
		await seen(() => focusedRow(page)).toBe(photos);
		await context.close();
	});

	it('stays where the person puts it while Show more is under way', async () => {
		const { page, context } = await shop(browser, site);
		const photos = await folder(page, 'Photos');
		const filter = filterOf(page);
		await fill(page, photos, 201);
		await label(page, photos).click();
		const more = row(page, `more:${partOf(photos)}`);
		await more.waitFor();
		await settle(page);
		const waiting = await holdAnswers(page, 'document-list');
		await more.focus();
		await page.keyboard.press('Enter');
		await waiting();
		await filter.focus();
		await release(page);
		await seen(() => more.count()).toBe(0);
		await settle(page);
		expect(await focused(filter)).toBe(true);
		await context.close();
	});

	it('goes back to New when nothing was made', async () => {
		const { page, context } = await shop(browser, site);
		await newButton(page).click();
		await page.locator('loam-new-menu violet-menu-item[data-new="folder"]').click();
		await dialog(page).locator('input').waitFor();
		await page.keyboard.press('Escape');
		await seen(() => focused(newButton(page))).toBe(true);
		await context.close();
	});

	it('stays on a document whose folder somebody removes, and near a row that goes while its menu is open', async () => {
		const { page, sans, context } = await shop(browser, site);
		const fonts = await folder(page, 'Fonts');
		await put(page, sans, fonts);
		await label(page, fonts).click();
		await seen(() => rows(page)).toEqual(['Fonts', 'Fonts > Sans', 'Brief', 'Trash']);
		await row(page, `doc:${sans}`).focus();
		await update(page, [{ id: partOf(fonts), remove: true }]);
		await seen(() => rows(page)).toEqual(['Brief', 'Sans', 'Trash']);
		await seen(() => focusedRow(page)).toBe(`doc:${sans}`);

		await page.keyboard.press('Shift+F10');
		await panel(page).locator('.menu [role="menuitem"]').first().waitFor();
		await kernelCall(page, 'document-trash', { document: sans });
		await seen(() => rows(page)).toEqual(['Brief', 'Trash']);
		await settle(page);
		// The menu is still open, and what the keyboard does is still its own.
		const menu = panel(page).locator('.menu');
		expect(await menu.evaluate((each) => each.matches(':popover-open'))).toBe(true);
		expect(await focused(menu.locator('[role="menuitem"]').first())).toBe(true);
		await page.keyboard.press('ArrowDown');
		expect(await focused(menu.locator('[role="menuitem"]').nth(1))).toBe(true);
		await page.keyboard.press('Escape');
		await seen(() => focusedRow(page)).toBe('trash');
		await context.close();
	});
});

describe('a menu of a row that changes while it is open', { timeout: 60_000 }, () => {
	const isOpen = (page: Page) =>
		panel(page)
			.locator('.menu')
			.evaluate((menu) => menu.matches(':popover-open'));
	const pick = (page: Page, action: string) =>
		panel(page).locator(`.menu [data-action="${action}"]`).click();

	it('does what is chosen though the row has left the list, or says why it cannot', async () => {
		const { page, sans, brief, context, errors } = await shop(browser, site);
		const photos = await folder(page, 'Photos');
		await row(page, photos).waitFor();
		// Into a folder that is closed.
		await openMenu(page, `doc:${sans}`);
		await put(page, sans, photos);
		await seen(() => rows(page)).toEqual(['Photos', 'Brief', 'Trash']);
		await pick(page, 'rename');
		await dialog(page).getByRole('textbox', { name: 'Title' }).fill('Serif');
		await button(page, 'Save').click();
		await seen(() => dialog(page).isVisible()).toBe(false);
		await label(page, photos).click();
		await seen(() => rows(page)).toEqual(['Photos', 'Photos > Serif', 'Brief', 'Trash']);
		await label(page, photos).click();

		await openMenu(page, `doc:${brief}`);
		await put(page, brief, photos);
		await seen(() => rows(page)).toEqual(['Photos', 'Trash']);
		await pick(page, 'move');
		await page.locator('loam-move-document dialog').waitFor();
		await page.keyboard.press('Escape');
		await put(page, brief, photos);
		await kernelCall(page, 'document-update', { document: brief, part: null });

		await openMenu(page, `doc:${brief}`);
		await kernelCall(page, 'document-trash', { document: brief });
		await seen(() => rows(page)).toEqual(['Photos', 'Trash']);
		await pick(page, 'rename');
		await dialog(page).getByRole('textbox', { name: 'Title' }).fill('Plan');
		await button(page, 'Save').click();
		await seen(() => dialog(page).getByRole('alert').textContent()).toBe(
			'The title was not changed: It is in Trash. Restore it there first.'
		);
		expect(errors).toEqual([]);
		await context.close();
	});

	it('closes when the person is in another project, or is another person', async () => {
		const { page, sans, context, errors } = await shop(browser, site);
		await kernelCall(page, 'project-create', { name: 'Other' });
		await show(page);
		await openMenu(page, `doc:${sans}`);
		await kernelCall(page, 'scope-set', { project: 'other' });
		await seen(() => isOpen(page)).toBe(false);
		await kernelCall(page, 'auth-sign-in', {
			method: 'credentials',
			email: 'ines@example.com',
			password: 'x',
		});
		await show(page);
		await openMenu(page, `doc:${sans}`);
		await kernelCall(page, 'auth-sign-out');
		await seen(() => isOpen(page)).toBe(false);
		expect(errors).toEqual([]);
		await context.close();
	});
});

describe('a filter of the project panel', { timeout: 60_000 }, () => {
	it('opens a folder that comes to hold what is looked for, and leaves one the person closed', async () => {
		const { page, sans, context } = await shop(browser, site);
		const fonts = await folder(page, 'Fonts');
		const photos = await folder(page, 'Photos');
		await put(page, sans, fonts);
		await panel(page).getByRole('searchbox').fill('san');
		await seen(() => rows(page)).toEqual(['Fonts', 'Fonts > Sans', 'Trash']);
		await label(page, fonts).click();
		await seen(() => rows(page)).toEqual(['Fonts', 'Trash']);
		// Somebody else makes one.
		const sandy = await make(page, 'notes', 'Sandy');
		await put(page, sandy, photos);
		await seen(() => rows(page)).toEqual(['Fonts', 'Photos', 'Photos > Sandy', 'Trash']);
		// An agent changes the page's colors, or the order of this list: neither is about what the person closed here.
		await kernelCall(page, 'view-state-set', { id: 'loam.appearance', state: { theme: 'dark' } });
		await settle(page);
		expect(await rows(page)).toEqual(['Fonts', 'Photos', 'Photos > Sandy', 'Trash']);
		await kernelCall(page, 'view-state-set', { id: 'loam.documents', state: { sort: 'recent' } });
		await seen(() => panel(page).getByRole('combobox', { name: 'Sort by' }).inputValue()).toBe(
			'recent'
		);
		expect(await rows(page)).toEqual(['Fonts', 'Photos', 'Photos > Sandy', 'Trash']);
		await context.close();
	});

	it('shows a folder whose first match is past the 200 read first, once Show more reads it', async () => {
		const { page, sans, context } = await shop(browser, site);
		const zoo = await folder(page, 'Zoo');
		await fill(page, null, 200);
		await put(page, sans, zoo);
		await kernelCall(page, 'document-rename', { document: sans, title: 'Page 999' });
		await filterOf(page).fill('page');
		await seen(() => said(page)).toBe('201 found');
		expect(await row(page, zoo).count()).toBe(0);
		await row(page, 'more:').focus();
		await page.keyboard.press('Enter');
		await seen(async () => (await rows(page)).slice(0, 3)).toEqual([
			'Zoo',
			'Zoo > Page 999',
			'Page 000',
		]);
		await seen(() => focusedRow(page)).toBe(zoo);
		expect(await row(page, 'more:').count()).toBe(0);
		await context.close();
	});

	it('counts each document once, though its folder has the words too', async () => {
		const { page, sans, context } = await shop(browser, site);
		const pages = await folder(page, 'Pages');
		await fill(page, pages, 260);
		await put(page, sans, pages);
		await filterOf(page).fill('page');
		// All 260 of that name, and the other one its folder holds.
		await seen(() => said(page)).toBe('261 found');
		await row(page, `more:${partOf(pages)}`).waitFor();
		// All that was not read is the folder's own to show.
		expect(await row(page, 'more:').count()).toBe(0);
		await context.close();
	});
});

/**
 * Whether the panel's read of this folder alone is refused, or with `null` that of what is in none, or with `undefined`
 * that of whether the project has any.
 */
const refuse = (page: Page, part: string | null | undefined, on: boolean) =>
	panel(page).evaluate(
		(host, { on, part }) => {
			const held = host as unknown as { kernel: object; real?: object };
			held.real ??= held.kernel;
			held.kernel = new Proxy(held.real, {
				get(target, key) {
					const value = (target as Record<string | symbol, unknown>)[key];
					if (typeof value !== 'function') return value;
					return (name: string, input: { part?: string }, ...rest: unknown[]) =>
						on && key === 'call' && name === 'document-list' && input.part === part
							? Promise.resolve({ success: false, error: { code: 'DOWN', message: 'Down' } })
							: value.call(target, name, input, ...rest);
				},
			});
		},
		{ on, part }
	);

describe('a folder whose documents cannot be read', { timeout: 60_000 }, () => {
	it('says so in its place, is not counted as empty, and is read again by a press', async () => {
		const { page, sans, context, errors } = await shop(browser, site);
		const fonts = await folder(page, 'Fonts');
		await put(page, sans, fonts);
		await seen(() => rows(page)).toEqual(['Fonts', 'Brief', 'Trash']);
		await refuse(page, partOf(fonts), true);
		await filterOf(page).fill('fonts');
		await seen(() => rows(page)).toEqual([
			'Fonts',
			'Fonts > Could not be read. Try again',
			'Trash',
		]);
		await seen(() => said(page)).toBe('1 found. Some documents could not be read');
		await filterOf(page).fill('');
		await seen(() => rows(page)).toEqual(['Fonts', 'Brief', 'Trash']);
		await label(page, fonts).click();
		await seen(() => rows(page)).toEqual([
			'Fonts',
			'Fonts > Could not be read. Try again',
			'Brief',
			'Trash',
		]);
		await seen(() => said(page)).toBe('Some documents could not be read');
		await refuse(page, partOf(fonts), false);
		await row(page, `more:${partOf(fonts)}`).focus();
		await page.keyboard.press('Enter');
		await seen(() => rows(page)).toEqual(['Fonts', 'Fonts > Sans', 'Brief', 'Trash']);
		await seen(() => focusedRow(page)).toBe(`doc:${sans}`);
		expect(errors).toEqual([]);
		await context.close();
	});
});

describe('a list that cannot be read', { timeout: 60_000 }, () => {
	it('closes the menu of a row it no longer shows, and focus does not go nowhere', async () => {
		const { page, sans, brief, context, errors } = await shop(browser, site);
		const menu = panel(page).locator('.menu');
		await openMenu(page, `doc:${sans}`);
		await refuse(page, null, true);
		await kernelCall(page, 'document-update', { document: brief, tags: ['print'] });
		await panel(page).getByText('Down').waitFor();
		expect(await rows(page)).toEqual([]);
		await seen(() => menu.isVisible()).toBe(false);
		// Its row had it, and neither that nor another is in sight.
		const focus = () =>
			page.evaluate(() => {
				let element = document.activeElement;
				while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
				return element?.localName;
			});
		await seen(focus).toMatch(/^(h1|loam-main)$/);
		await refuse(page, null, false);
		await kernelCall(page, 'document-update', { document: brief, tags: [] });
		await seen(() => rows(page)).toEqual(['Brief', 'Sans', 'Trash']);
		expect(errors).toEqual([]);
		await context.close();
	});

	it('is so also where it is not known whether the project has any document, and main says nothing of that (#6307)', async () => {
		const { page, sans, brief, context, errors } = await shop(browser, site);
		const heading = () => page.locator('loam-main #landing-heading').textContent();
		await kernelCall(page, 'document-trash', { document: brief });
		await kernelCall(page, 'document-trash', { document: sans });
		await seen(heading).toBe('No documents yet. Press New to make the first one.');
		await refuse(page, undefined, true);
		await kernelCall(page, 'document-restore', { document: sans });
		await seen(() => rows(page)).toEqual(['Sans', 'Trash']);
		await kernelCall(page, 'document-trash', { document: sans });
		await panel(page).getByText('Down').waitFor();
		await seen(heading).toBe('Choose a document');
		await refuse(page, undefined, false);
		await kernelCall(page, 'document-restore', { document: sans });
		await seen(() => rows(page)).toEqual(['Sans', 'Trash']);
		expect(errors).toEqual([]);
		await context.close();
	});
});

describe('the open folders a person keeps', { timeout: 60_000 }, () => {
	it('stay theirs when somebody changes a view while the list is read', async () => {
		const { page, sans, context } = await shop(browser, site);
		const fonts = await folder(page, 'Fonts');
		const photos = await folder(page, 'Photos');
		const open = async () =>
			(
				(await kernelCall(page, 'view-state-get', { id: 'loam.documents' })) as {
					data: { state: { open: string[] } };
				}
			).data.state.open;
		await label(page, fonts).click();
		await seen(open).toEqual([partOf(fonts)]);
		await settle(page);
		const waiting = await holdAnswers(page, 'document-type-list');
		await kernelCall(page, 'document-rename', { document: sans, title: 'Serif' });
		await waiting();
		await agentCall(page, 'view-state-set', { id: 'loam.appearance', state: { theme: 'dark' } });
		await release(page);
		await seen(() => label(page, `doc:${sans}`).textContent()).toBe('Serif');
		await settle(page);
		await label(page, photos).click();
		await seen(open).toEqual([partOf(fonts), partOf(photos)]);
		await context.close();
	});
});

describe('a dialog of the project panel', { timeout: 60_000 }, () => {
	it('is not closed by an earlier one whose answer comes late', async () => {
		const { page, sans, brief, context, errors } = await shop(browser, site);
		const fonts = await folder(page, 'Fonts');
		await put(page, sans, fonts);
		await seen(() => rows(page)).toEqual(['Fonts', 'Brief', 'Trash']);
		await settle(page);
		const waiting = await holdAnswers(page, 'document-list');
		await choose(page, fonts, 'remove');
		await waiting();
		await choose(page, `doc:${brief}`, 'rename');
		const title = dialog(page).getByRole('textbox', { name: 'Title' });
		await title.fill('Plan');
		await release(page);
		await settle(page);
		expect(await title.inputValue()).toBe('Plan');
		expect(await focused(title)).toBe(true);
		await button(page, 'Save').click();
		await seen(() => rows(page)).toEqual(['Fonts', 'Plan', 'Trash']);
		expect(await folders(page)).toEqual(['Fonts']);
		expect(errors).toEqual([]);
		await context.close();
	});

	it('goes no further once it is cancelled, and says what it had done by then', async () => {
		const { page, sans, context, errors } = await shop(browser, site);
		const photos = await folder(page, 'Photos');
		await row(page, photos).waitFor();
		const waiting = await holdAnswers(page, 'project-update');
		await choose(page, `doc:${sans}`, 'put');
		await select(page).selectOption({ label: 'A new folder' });
		await dialog(page).getByRole('textbox', { name: 'Name' }).fill('Fonts');
		await button(page, 'Save').click();
		await waiting();
		await button(page, 'Cancel').click();
		await choose(page, `doc:${sans}`, 'put');
		await select(page).selectOption({ label: 'Photos' });
		await button(page, 'Save').click();
		await seen(() => said(page)).toBe('Put Sans in Photos');
		await release(page);
		await seen(() => said(page)).toBe('Made the folder Fonts. Sans was not put in it');
		await settle(page);
		expect(await rows(page)).toEqual(['Fonts', 'Photos', 'Photos > Sans', 'Brief', 'Trash']);
		expect(errors).toEqual([]);
		await context.close();
	});

	it('tells two folders of one name apart', async () => {
		const { page, sans, context } = await shop(browser, site);
		await folder(page, 'Photos');
		const second = await folder(page, 'Photos');
		await row(page, second).waitFor();
		await choose(page, `doc:${sans}`, 'put');
		await seen(() => select(page).locator('option').allTextContents()).toEqual([
			'No folder',
			'Photos',
			'Photos (2)',
			'A new folder',
		]);
		await select(page).selectOption({ label: 'Photos (2)' });
		await button(page, 'Save').click();
		await seen(() => rows(page)).toEqual(['Photos', 'Photos', 'Photos > Sans', 'Brief', 'Trash']);
		expect(await row(page, second).locator('violet-tree-item').count()).toBe(1);
		await context.close();
	});

	it('says where it put a document by the name the folder has by then', async () => {
		const { page, sans, context } = await shop(browser, site);
		const fonts = await folder(page, 'Fonts');
		await row(page, fonts).waitFor();
		await choose(page, `doc:${sans}`, 'put');
		await select(page).selectOption({ label: 'Fonts' });
		await update(page, [{ id: partOf(fonts), title: 'Photos' }]);
		await seen(() => label(page, fonts).textContent()).toBe('Photos');
		await button(page, 'Save').click();
		await seen(() => said(page)).toMatch(/^Put Sans in/);
		expect(await said(page)).toBe('Put Sans in Photos');
		await context.close();
	});

	it('says why, to a person, when somebody has removed the folder or moved the document', async () => {
		const { page, sans, context, errors } = await shop(browser, site);
		const fonts = await folder(page, 'Fonts');
		const film = await folder(page, 'Film');
		await row(page, film).waitFor();
		const alert = () => dialog(page).getByRole('alert').textContent();
		await choose(page, `doc:${sans}`, 'put');
		await select(page).selectOption({ label: 'Fonts' });
		await update(page, [{ id: partOf(fonts), remove: true }]);
		await button(page, 'Save').click();
		await seen(alert).toBe('It was not moved: Somebody has removed that folder. Choose another.');
		expect(await select(page).locator('option').allTextContents()).toEqual([
			'No folder',
			'Film',
			'A new folder',
		]);
		expect(await focused(select(page))).toBe(true);
		await select(page).selectOption({ label: 'Film' });
		await button(page, 'Save').click();
		await seen(() => said(page)).toBe('Put Sans in Film');

		await kernelCall(page, 'project-create', { name: 'Other' });
		await show(page);
		const type = await folder(page, 'Type');
		await row(page, type).waitFor();
		await choose(page, `doc:${sans}`, 'put');
		await select(page).selectOption({ label: 'Type' });
		await kernelCall(page, 'document-move', { document: sans, project: 'other' });
		await button(page, 'Save').click();
		await seen(alert).toBe(
			'It was not moved: It is in another project now. Open that project to change it.'
		);
		await button(page, 'Cancel').click();

		await choose(page, type, 'rename');
		await update(page, [{ id: partOf(type), remove: true }]);
		await dialog(page).getByRole('textbox', { name: 'Name' }).fill('Letters');
		await button(page, 'Save').click();
		await seen(alert).toBe(
			'The name was not changed: Somebody has removed that folder. Press New to make another.'
		);
		expect(errors).toEqual([]);
		await context.close();
	});

	it('goes back to the field that is wrong', async () => {
		const { page, sans, context } = await shop(browser, site);
		await folder(page, 'Photos');
		await choose(page, `doc:${sans}`, 'put');
		await select(page).selectOption({ label: 'A new folder' });
		const name = dialog(page).getByRole('textbox', { name: 'Name' });
		await name.fill('  ');
		await button(page, 'Save').click();
		await seen(() => dialog(page).getByRole('alert').textContent()).toContain(
			'The folder was not made'
		);
		await seen(() => focused(name)).toBe(true);
		await context.close();
	});

	it('makes one folder however often it is saved, when the document cannot go in it', async () => {
		const { page, sans, context, errors } = await shop(browser, site);
		await folder(page, 'Photos');
		await choose(page, `doc:${sans}`, 'put');
		await select(page).selectOption({ label: 'A new folder' });
		const name = dialog(page).getByRole('textbox', { name: 'Name' });
		// Somebody puts the document in the trash, so it goes into nothing: the folder is there, and chosen.
		await kernelCall(page, 'document-trash', { document: sans });
		await name.fill('Fonts');
		await button(page, 'Save').click();
		await seen(() => dialog(page).getByRole('alert').textContent()).toContain('It was not moved');
		expect(await folders(page)).toEqual(['Photos', 'Fonts']);
		expect(await select(page).locator('option:checked').textContent()).toBe('Fonts');
		expect(await name.isVisible()).toBe(false);
		expect(await focused(select(page))).toBe(true);
		await kernelCall(page, 'document-restore', { document: sans });
		await button(page, 'Save').click();
		await seen(() => rows(page)).toEqual(['Fonts', 'Fonts > Sans', 'Photos', 'Brief', 'Trash']);
		expect(await folders(page)).toEqual(['Photos', 'Fonts']);
		expect(errors).toEqual([]);
		await context.close();
	});

	it('asks before it removes a folder that holds something, and not for an empty one', async () => {
		const { page, sans, brief, context } = await shop(browser, site);
		const fonts = await folder(page, 'Fonts');
		const photos = await folder(page, 'Photos');
		await put(page, sans, fonts);
		await put(page, brief, fonts);
		await seen(() => rows(page)).toEqual(['Fonts', 'Photos', 'Trash']);
		await choose(page, photos, 'remove');
		await seen(() => rows(page)).toEqual(['Fonts', 'Trash']);
		await seen(() => said(page)).toBe('Removed the folder Photos');
		expect(await dialog(page).count()).toBe(0);
		await choose(page, fonts, 'remove');
		await dialog(page)
			.getByText('Remove the folder Fonts? Its 2 documents stay in the project.')
			.waitFor();
		await button(page, 'Cancel').click();
		await seen(() => focusedRow(page)).toBe(fonts);
		expect(await folders(page)).toEqual(['Fonts']);
		await choose(page, fonts, 'remove');
		// Somebody else removes it first, so what was asked is done.
		await button(page, 'Remove folder').waitFor();
		await update(page, [{ id: partOf(fonts), remove: true }]);
		await button(page, 'Remove folder').click();
		await seen(() => dialog(page).isVisible()).toBe(false);
		await seen(() => rows(page)).toEqual(['Brief', 'Sans', 'Trash']);
		await seen(() => focusedRow(page)).toBe('trash');
		await context.close();
	});

	it('asks for a folder whose documents the list does not show, and counts them', async () => {
		const { page, sans, brief, context } = await shop(browser, site);
		const fonts = await folder(page, 'Fonts');
		await put(page, sans, fonts);
		await kernelCall(page, 'document-trash', { document: sans });
		await seen(() => rows(page)).toEqual(['Fonts', 'Brief', 'Trash']);
		await choose(page, fonts, 'remove');
		await dialog(page)
			.getByText(
				'Remove the folder Fonts? Its one document stays in the project. It is archived or in Trash.'
			)
			.waitFor();
		await button(page, 'Cancel').click();
		await put(page, brief, fonts);
		await kernelCall(page, 'document-update', { document: brief, status: 'archived' });
		await seen(() => rows(page)).toEqual(['Fonts', 'Trash']);
		await choose(page, fonts, 'remove');
		await dialog(page)
			.getByText(
				'Remove the folder Fonts? Its 2 documents stay in the project. All of them are archived or in Trash.'
			)
			.waitFor();
		await button(page, 'Cancel').click();
		await kernelCall(page, 'document-restore', { document: sans });
		await seen(() => row(page, fonts).locator('violet-tree-item').count()).toBeLessThan(2);
		await choose(page, fonts, 'remove');
		await dialog(page)
			.getByText(
				'Remove the folder Fonts? Its 2 documents stay in the project. 1 of them is archived or in Trash.'
			)
			.waitFor();
		expect(await folders(page)).toEqual(['Fonts']);
		await context.close();
	});

	it('does no more once the person is in another project', async () => {
		const { page, sans, context, errors } = await shop(browser, site);
		await kernelCall(page, 'project-create', { name: 'Other' });
		await show(page);
		const waiting = await holdAnswers(page, 'project-update');
		await choose(page, `doc:${sans}`, 'put');
		await dialog(page).getByRole('textbox', { name: 'Name' }).fill('Fonts');
		await button(page, 'Save').click();
		await waiting();
		await show(page, 'other');
		await release(page);
		await settle(page);
		// The folder was made before they left, and they are told. The move is not even asked for.
		await page
			.locator('loam-toast', {
				hasText: 'Put Sans in a folder: Made the folder Fonts. Sans was not put in it',
			})
			.waitFor();
		expect(await folders(page)).toEqual(['Fonts']);
		const asked = await panel(page).evaluate(
			(host) => (host as unknown as { asked?: string[] }).asked
		);
		expect(asked).not.toContain('document-update');
		const { data } = (await kernelCall(page, 'document-list', { project: 'shop', part: null })) as {
			data: { documents: { title: string }[] };
		};
		expect(data.documents.map(({ title }) => title)).toContain('Sans');
		expect(await rows(page)).toEqual(['Trash']);
		expect(await said(page)).toBe('');
		expect(errors).toEqual([]);
		await context.close();
	});
});
