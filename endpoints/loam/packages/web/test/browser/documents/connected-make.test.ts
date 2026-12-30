/**
 * Making, renaming, trashing and deleting a document that a connected app keeps, on the page (D271; documents specification,
 * 7 and 8.1), against a real server that does the work, refuses it, is slow, or never says that it did it: New and its
 * second list by mouse, keyboard and touch, and the menus of the row and the tab.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appPack } from '@lushly-dev/loam-cli';
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
	type DocumentServer,
	type Piece,
	startDocumentServer,
} from '../../mounted/document-server';
import { untilInstance } from '../../mounted/support';
import {
	axe,
	type DeploymentSite,
	deploymentEntry,
	kernelCall,
	openShell,
	packApp,
	type ShellPage,
	serveDeployment,
	settle,
	surfacesIdle,
} from '../harness';
import { newButton, panel, seen } from './folder-support';
import { editorIdle, editorView } from './support';

let browser: Browser;
let directory: string;
let app: DocumentServer;
let site: DeploymentSite;

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), 'loam-connected-make-'));
	app = await startDocumentServer();
	const packed = await appPack({
		dir: fileURLToPath(new URL('../../mounted/apps/stationer', import.meta.url)),
		out: join(directory, 'package'),
	});
	if (!packed.out) throw new Error(JSON.stringify(packed.report.refusals));
	site = await serveDeployment({
		mounts: true,
		config: [
			'deployment_version = 4',
			'',
			'[apps.stationer]',
			'app = "stationer"',
			`package = ${JSON.stringify(packed.out)}`,
			'transport = "http"',
			`url = ${JSON.stringify(app.url)}`,
			'audience = "person"',
			'',
			deploymentEntry('notes', await packApp('notes', 'anywhere')),
		].join('\n'),
	});
	browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
	await browser?.close();
	await site?.close();
	await app?.stop();
	await rm(directory, { recursive: true, force: true });
});

beforeEach(() => {
	app.changes = { asked: [], drops: false };
	app.listGate = undefined;
});

const call = async <T>(page: Page, name: string, input: unknown = {}): Promise<T> => {
	const answer = (await kernelCall(page, name, input)) as {
		success: boolean;
		data?: T;
		error?: unknown;
	};
	expect(answer.success, `${name}: ${JSON.stringify(answer.error)}`).toBe(true);
	return answer.data as T;
};

interface Begun extends ShellPage {
	project: string;
}

interface Kept {
	id: string;
	title: string;
	status: string;
	source?: { id: string; kind?: string; goneAt: number | null; removed?: string };
}

/** What Loam has listed of the project, whatever its status. */
const listed = async (page: Page, project: string, status = 'active') =>
	(await call<{ documents: Kept[] }>(page, 'document-list', { project, status })).documents;

/** A project of the name with these in the app, its panel open. */
async function begin(
	name: string,
	{
		cards = [],
		labels = [],
		...options
	}: { cards?: Piece[]; labels?: Piece[] } & NonNullable<Parameters<typeof openShell>[2]> = {}
): Promise<Begun> {
	const opened = await openShell(browser, site.origin, options);
	const { page } = opened;
	page.setDefaultTimeout(20_000);
	await untilInstance(page, 'stationer', 'ready');
	await surfacesIdle(page);
	const { id: project } = await call<{ id: string }>(page, 'project-create', { name });
	app.cards.set(project, cards);
	app.labels.set(project, labels);
	await call(page, 'scope-set', { project });
	await call(page, 'section-open', { section: 'documents' });
	await editorIdle(page);
	await seen(async () => (await listed(page, project)).length).toBe(cards.length + labels.length);
	await settle(page);
	return { ...opened, project };
}

const entry = (page: Page, type: string) =>
	page.locator(`loam-new-menu violet-menu-item[data-new="${type}"]`);
const kinds = (page: Page) => page.locator('loam-new-kinds violet-menu-item');
const kind = (page: Page, name: string) =>
	page.locator(`loam-new-menu violet-menu-item[data-new="stationer-card/${name}"]`);
const control = (page: Page, type: string) => entry(page, type).locator('[role="menuitem"]');

/** The words of what has focus: of the item, for one in a menu. */
const focused = (page: Page) =>
	page.evaluate(() => {
		let element = document.activeElement;
		let named = element?.textContent?.trim();
		while (element?.shadowRoot?.activeElement) {
			element = element.shadowRoot.activeElement;
			named = element.textContent?.trim() || named;
		}
		return named ?? '';
	});

/** The panel's rows of documents, as each is read out. */
const rows = (page: Page) =>
	panel(page)
		.locator('violet-tree-item[data-id^="doc:"]')
		.evaluateAll((items) => items.map((item) => item.getAttribute('aria-label') ?? ''));
const row = (page: Page, title: string) =>
	panel(page).locator('violet-tree-item[data-id^="doc:"]', { hasText: title });
const tabs = async (page: Page) =>
	(await editorView(page))?.flatMap(({ tabs }) => tabs.map(({ title }) => title));
const toast = (page: Page, words: string) => page.locator('loam-toast', { hasText: words });
const dialog = (page: Page) => page.locator('loam-change-document dialog');

/** Open New by its button, and wait for its list. */
async function openNew(page: Page): Promise<void> {
	await newButton(page).click();
	await entry(page, 'notes/blank').waitFor();
}
/** Choose the kind in New's second list with the pointer. */
async function choose(page: Page, name = 'postcard'): Promise<void> {
	await openNew(page);
	await entry(page, 'stationer-card').click();
	await kind(page, name).click();
}

/** Hold every answer of the app until the returned release. */
function hold(): () => void {
	let release = () => {};
	app.changes.gate = new Promise((resolve) => {
		release = resolve;
	});
	return () => {
		app.changes.gate = undefined;
		release();
	};
}

/** The items of the menu of the row, or of the active tab, as they show once the app's own have come. */
async function rowMenu(page: Page, title: string): Promise<string[]> {
	await row(page, title).focus();
	await page.keyboard.press('Shift+F10');
	const items = panel(page).locator('[role="menuitem"]:visible');
	await items.first().waitFor();
	return (await items.allTextContents()).map((name) => name.trim());
}
const rowItem = (page: Page, name: string) =>
	panel(page).getByRole('menuitem', { name, exact: true });
async function openTabMenu(page: Page, title: string): Promise<void> {
	await page.locator('loam-editor-group').getByRole('tab', { name: title }).click({
		button: 'right',
	});
	await page.locator('loam-editor-group .menu:popover-open').waitFor();
}
const tabItem = (page: Page, name: string) =>
	page.locator('loam-editor-group .menu').getByRole('menuitem', { name, exact: true });

describe('D271: New with a type of several kinds', () => {
	it('opens its second list by keyboard, goes back to its entry, and makes what is chosen', async () => {
		const { page, context, project } = await begin('Atlas');
		await newButton(page).focus();
		await page.keyboard.press('Enter');
		// By name, with a type of one kind by its own.
		await expect
			.poll(() => page.locator('loam-new-menu violet-menu-item:visible').allTextContents())
			.toEqual(['Card', 'Label', 'Note', 'Folder']);
		await expect.poll(() => focused(page)).toBe('Card');
		await expect
			.poll(() => control(page, 'stationer-card').getAttribute('aria-expanded'))
			.toBe('false');
		expect(await control(page, 'stationer-card').getAttribute('aria-haspopup')).toBe('menu');
		for (const key of ['ArrowRight', 'Enter', ' ']) {
			await page.keyboard.press(key);
			await expect.poll(() => focused(page)).toBe('Postcard');
			await expect
				.poll(() => control(page, 'stationer-card').getAttribute('aria-expanded'))
				.toBe('true');
			expect(await kinds(page).allTextContents()).toEqual(['Postcard', 'Gift card']);
			await page.keyboard.press(key === 'Enter' ? 'Escape' : 'ArrowLeft');
			await expect.poll(() => focused(page)).toBe('Card');
			await expect.poll(() => kinds(page).first().isVisible()).toBe(false);
			// The first list is still there, and still New's.
			expect(await newButton(page).getAttribute('aria-expanded')).toBe('true');
		}
		await page.keyboard.press('ArrowRight');
		await expect.poll(() => focused(page)).toBe('Postcard');
		expect(await page.locator('loam-new-kinds violet-menu').ariaSnapshot()).toBe(
			['- menu "Card":', '  - menuitem "Postcard"', '  - menuitem "Gift card"'].join('\n')
		);
		expect(await axe(page)).toEqual([]);
		// A letter goes to the kind that begins with it, and moves nothing in the first list.
		await page.keyboard.press('g');
		await expect.poll(() => focused(page)).toBe('Gift card');
		// Letters pressed soon after each other are one word.
		await page.waitForTimeout(600);
		await page.keyboard.press('p');
		await expect.poll(() => focused(page)).toBe('Postcard');
		// Tab closes both and goes on from New.
		await page.keyboard.press('Tab');
		await expect.poll(() => newButton(page).getAttribute('aria-expanded')).toBe('false');
		await expect.poll(() => kinds(page).first().isVisible()).toBe(false);
		expect(['Postcard', 'Card', '']).not.toContain(await focused(page));
		await newButton(page).focus();
		await page.keyboard.press('Enter');
		await expect.poll(() => focused(page)).toBe('Card');
		await page.keyboard.press('ArrowRight');
		await expect.poll(() => focused(page)).toBe('Postcard');
		await page.keyboard.press('ArrowDown');
		await expect.poll(() => focused(page)).toBe('Gift card');
		await page.keyboard.press('Enter');
		await expect.poll(() => tabs(page)).toEqual(['Gift card']);
		await expect.poll(() => rows(page)).toEqual(['Gift card, Gift card']);
		expect(await newButton(page).getAttribute('aria-expanded')).toBe('false');
		expect(app.changes.asked).toEqual([
			{
				command: 'card-create',
				project,
				input: { title: 'Gift card', kind: 'gift-card', request: expect.any(String) },
			},
		]);
		expect((await listed(page, project)).map(({ source }) => source)).toMatchObject([
			{ id: app.cards.get(project)?.[0]?.id, kind: 'gift-card', goneAt: null },
		]);
		// Focus is in the new document's tab, and not left behind.
		await expect
			.poll(() =>
				page.evaluate(
					() => document.querySelector('loam-shell')?.shadowRoot?.activeElement?.localName
				)
			)
			.toBe('loam-connected-document');
		await context.close();
	});

	it('opens it beside the first by the pointer, and the same press closes it', async () => {
		const { page, context } = await begin('Beacon');
		await openNew(page);
		const card = entry(page, 'stationer-card');
		await card.click();
		await kind(page, 'postcard').waitFor();
		const [one, two] = [await card.boundingBox(), await kind(page, 'postcard').boundingBox()];
		expect((two?.x ?? 0) >= (one?.x ?? 0) + (one?.width ?? 0)).toBe(true);
		await card.click();
		await expect.poll(() => kind(page, 'postcard').isVisible()).toBe(false);
		expect(await card.isVisible()).toBe(true);
		await card.click();
		await kind(page, 'postcard').click();
		await expect.poll(() => tabs(page)).toEqual(['Postcard']);
		await expect.poll(() => rows(page)).toEqual(['Postcard, Postcard']);
		// Its kind's own icon, in the list.
		await expect
			.poll(() => row(page, 'Postcard').locator('violet-icon').first().getAttribute('icon'))
			.toBe('system/calendar');
		// And with its kind's name on the project's page.
		await kernelCall(page, 'section-open', { section: 'projects' });
		const listed = page.locator('loam-projects-section [aria-labelledby="card-documents"] li');
		await listed.getByRole('img', { name: 'Postcard' }).waitFor();
		expect(await listed.locator('violet-icon').getAttribute('icon')).toBe('system/calendar');
		await context.close();
	});

	it('opens it by touch, and in a narrow window in the first list’s place with Back', async () => {
		const { page, context } = await begin('Cygnus', {
			hasTouch: true,
			viewport: { width: 390, height: 800 },
		});
		const sidebar = page.locator('loam-shell loam-sidebar');
		if (!(await sidebar.isVisible()))
			await page.locator('loam-titlebar [data-toggle="sidebar"]').tap();
		await newButton(page).tap();
		await entry(page, 'stationer-card').tap();
		await kind(page, 'postcard').waitFor();
		const items = page.locator('loam-new-menu violet-menu-item:visible');
		expect(await items.allTextContents()).toEqual(['Back', 'Postcard', 'Gift card']);
		const list = page.locator('loam-new-menu violet-menu').first().locator('[role="menu"]').first();
		await expect.poll(() => list.getAttribute('aria-label')).toBe('Card');
		await expect.poll(() => focused(page)).toBe('Postcard');
		expect(await axe(page)).toEqual([]);
		await items.filter({ hasText: 'Back' }).tap();
		await expect.poll(() => items.allTextContents()).toEqual(['Card', 'Label', 'Note', 'Folder']);
		await expect.poll(() => focused(page)).toBe('Card');
		// By keyboard too, where Escape goes back once, and then closes New.
		await page.keyboard.press('ArrowRight');
		await expect.poll(() => focused(page)).toBe('Postcard');
		await page.keyboard.press('Escape');
		await expect.poll(() => focused(page)).toBe('Card');
		await page.keyboard.press('Escape');
		await expect.poll(() => newButton(page).getAttribute('aria-expanded')).toBe('false');
		await newButton(page).tap();
		await entry(page, 'stationer-card').tap();
		await kind(page, 'gift-card').tap();
		await expect.poll(() => tabs(page)).toEqual(['Gift card']);
		await context.close();
	});

	it('has every kind on the Documents page and in the search', async () => {
		const { page, context, project } = await begin('Dorado');
		await page
			.locator('loam-documents-section')
			.getByRole('button', { name: 'New Postcard' })
			.click();
		await expect.poll(() => tabs(page)).toEqual(['Postcard']);
		await page.keyboard.press('Control+k');
		await page.locator('loam-palette input.field').fill('new gift');
		await page.locator('loam-palette violet-option', { hasText: 'New: Gift card' }).click();
		await expect.poll(() => tabs(page)).toContain('Gift card');
		expect(app.cards.get(project)?.map(({ kind }) => kind)).toEqual(['postcard', 'gift-card']);
		await context.close();
	});
});

describe('D271: New with long names, and with many', () => {
	const LONG = 'Handwritten invitation to the summer opening of the pottery studio by the harbor';
	const UNBROKEN = 'Einladungskartenumschlagsgestaltungsvorlagensammlung'.repeat(2).slice(0, 80);
	interface Offer {
		id: string;
		title: string;
		icon?: string;
		editorKind?: 'mounted';
		kinds: Array<{ title: string; icon?: string }>;
		unavailable?: string;
	}
	/** What the page is told that it can make, in place of what the apps here do. */
	const offers = (page: Page, types: Offer[]) =>
		page.evaluate((types) => {
			const { kernel } = document.querySelector('loam-shell') as unknown as {
				kernel: { call(name: string, ...rest: unknown[]): Promise<unknown> };
			};
			const real = kernel.call.bind(kernel);
			const full = types.map(({ kinds, icon = 'system/document', ...type }) => ({
				...type,
				icon,
				instance: 'stationer',
				scopeLevels: ['project'],
				templates: kinds.map((kind, at) => ({ id: `k${at}`, icon, ...kind })),
			}));
			const answers: Record<string, unknown> = {
				'document-type-list': { types: full },
				'new-list': {
					items: full.flatMap(({ id: type, templates, unavailable }) =>
						templates.map(({ id: template, ...kind }) => ({
							kind: 'document',
							type,
							template,
							...kind,
							...(unavailable ? { unavailable } : {}),
						}))
					),
				},
			};
			kernel.call = async (name, ...rest) =>
				name in answers
					? { success: true, data: structuredClone(answers[name]) }
					: real(name, ...rest);
		}, types);
	/** What of the open lists is cut off: by the window, or by the list it is in, sideways. */
	const cut = (page: Page) =>
		page.locator('loam-new-menu').evaluate((menu) => {
			const within = (root: ParentNode): Element[] =>
				[...root.querySelectorAll('*')].flatMap((each) => [
					each,
					...(each.shadowRoot ? within(each.shadowRoot) : []),
				]);
			const all = within(menu.shadowRoot as ShadowRoot);
			const panels = all.filter((each) => each.matches('[role="menu"]:popover-open'));
			const width = document.documentElement.clientWidth;
			return [
				...panels.flatMap((panel) => {
					const { left, right } = panel.getBoundingClientRect();
					return left < 0 || right > width ? [`a list from ${left} to ${right} of ${width}`] : [];
				}),
				...all
					.filter((each) => each.matches('[role="menu"]:popover-open, [role="menuitem"]'))
					.filter(({ scrollWidth, clientWidth }) => scrollWidth > clientWidth)
					.map((each) => `${each.role} ${each.scrollWidth} over ${each.clientWidth}`),
			];
		});
	const TYPES: Offer[] = [
		{
			id: 'long',
			title: LONG,
			icon: 'system/image',
			kinds: [{ title: 'A', icon: 'system/calendar' }, { title: LONG }, { title: UNBROKEN }],
		},
		{ id: 'one', title: UNBROKEN, kinds: [{ title: 'Only' }] },
		{
			id: 'lost',
			title: LONG.slice(12),
			kinds: [{ title: 'A' }, { title: 'B' }],
			unavailable: 'Stationer is not connected',
		},
		{
			id: 'gone',
			title: LONG.slice(24),
			kinds: [{ title: 'Only' }],
			unavailable: 'Stationer is not connected',
		},
	];

	it.each([
		['a wide window', { viewport: { width: 1280, height: 800 } }, true],
		// A page at 200 % has half the window's width and height to lay out in, and twice its pixels.
		['200 % zoom', { viewport: { width: 640, height: 400 }, deviceScaleFactor: 2 }, undefined],
		['a window of 320', { viewport: { width: 320, height: 640 } }, false],
	] as const)('shows every name and reason whole in %s', async (_name, options, beside) => {
		const { page, context } = await begin(`Norma ${options.viewport.width}`, options);
		await offers(page, TYPES);
		if (!(await newButton(page).isVisible()))
			await page.locator('loam-titlebar [data-toggle="sidebar"]').click();
		await newButton(page).click();
		const long = entry(page, 'long');
		await long.waitFor();
		expect(await cut(page)).toEqual([]);
		// The reason is on a line of its own, under the name, and heard after it.
		for (const [type, name] of [
			['lost', LONG.slice(12)],
			['gone/k0', LONG.slice(24)],
		] as const) {
			const line = entry(page, type);
			expect(await line.textContent()).toBe(`${name}. Stationer is not connected`);
			const [of, why] = [
				await line.boundingBox(),
				await line.getByText('Stationer is not connected', { exact: true }).boundingBox(),
			];
			expect((why?.y ?? 0) - (of?.y ?? 0)).toBeGreaterThan(20);
			expect(why?.height).toBeLessThan(24);
		}
		// Its own icon, since its kinds have several.
		expect(await long.locator('violet-icon').first().getAttribute('icon')).toBe('system/image');
		expect(await axe(page)).toEqual([]);
		await long.click();
		await entry(page, 'long/k1').waitFor();
		expect(await cut(page)).toEqual([]);
		if (beside !== undefined)
			expect(await entry(page, 'one/k0').isVisible(), 'the first list too').toBe(beside);
		await context.close();
	});

	it('opens the list of a type whose only kind has another name, and not of one that has none', async () => {
		const { page, context } = await begin('Osprey');
		await offers(page, [
			{ id: 'print', title: 'Print', editorKind: 'mounted', kinds: [{ title: 'Poster' }] },
			{ id: 'clip', title: 'Clip', editorKind: 'mounted', kinds: [{ title: 'Clip' }] },
		]);
		await newButton(page).focus();
		await page.keyboard.press('Enter');
		await expect
			.poll(() => page.locator('loam-new-menu violet-menu-item:visible').allTextContents())
			.toEqual(['Clip', 'Print', 'Folder']);
		expect(await control(page, 'clip/k0').getAttribute('aria-haspopup')).toBeNull();
		await page.keyboard.press('ArrowDown');
		await expect.poll(() => focused(page)).toBe('Print');
		await page.keyboard.press('Enter');
		await expect.poll(() => focused(page)).toBe('Poster');
		expect(await kinds(page).allTextContents()).toEqual(['Poster']);
		expect(await axe(page)).toEqual([]);
		await page.keyboard.press('ArrowLeft');
		await expect.poll(() => focused(page)).toBe('Print');
		await context.close();
	});

	it('says whose a kind is where search and the Documents page have two of one name', async () => {
		const { page, context } = await begin('Puffin');
		const kinds = [{ title: 'Poster' }];
		await offers(page, [
			{ id: 'print', title: 'Print', editorKind: 'mounted', kinds },
			{ id: 'signs', title: 'Signs', editorKind: 'mounted', kinds },
			{ id: 'clip', title: 'Clip', editorKind: 'mounted', kinds: [{ title: 'Reel' }] },
		]);
		await call(page, 'section-open', { section: 'projects' });
		await call(page, 'section-open', { section: 'documents' });
		const buttons = page.locator('loam-documents-section').getByRole('button', { name: /^New / });
		await expect
			.poll(() => buttons.allTextContents())
			.toEqual(['New Reel', 'New Poster (Print)', 'New Poster (Signs)']);
		await page.keyboard.press('Control+k');
		await page.locator('loam-palette input.field').fill('new poster');
		const found = page.locator('loam-palette violet-option', { hasText: 'New: ' });
		await expect.poll(() => found.count()).toBe(2);
		expect(await found.nth(0).textContent()).toContain('New: Poster (Print)');
		expect(await found.nth(1).textContent()).toContain('New: Poster (Signs)');
		await context.close();
	});

	it('takes the first list’s place where the second is too wide to stand beside it', async () => {
		const { page, context } = await begin('Volans', { viewport: { width: 640, height: 400 } });
		const open = async (kinds: string[]) => {
			await offers(page, [{ id: 'all', title: 'All', kinds: kinds.map((title) => ({ title })) }]);
			await newButton(page).click();
			await entry(page, 'all').click();
			await entry(page, 'all/k1').waitFor();
			const back = await page
				.locator('loam-new-menu violet-menu-item:visible', { hasText: 'Back' })
				.count();
			await page.keyboard.press('Escape');
			await page.keyboard.press('Escape');
			await expect.poll(() => newButton(page).getAttribute('aria-expanded')).toBe('false');
			return back;
		};
		expect(await open(['One', 'Two'])).toBe(0);
		expect(await open([LONG, UNBROKEN])).toBe(1);
		await context.close();
	});

	it('is walked by keyboard to the last of a hundred, and to the last of a type’s hundred kinds', async () => {
		const { page, context } = await begin('Octans');
		const names = Array.from({ length: 100 }, (_, at) => `Form ${String(at + 1).padStart(3, '0')}`);
		await offers(page, [
			{ id: 'all', title: 'All forms', kinds: names.map((title) => ({ title })) },
			...names.map((title, at) => ({ id: `t${at}`, title, kinds: [{ title }] })),
		]);
		await newButton(page).focus();
		await page.keyboard.press('Enter');
		await expect.poll(() => focused(page)).toBe('All forms');
		await page.keyboard.press('ArrowRight');
		await expect.poll(() => focused(page)).toBe('Form 001');
		await page.keyboard.press('End');
		await expect.poll(() => focused(page)).toBe('Form 100');
		const seenWhole = (type: string) =>
			entry(page, type).evaluate((line) => {
				const { top, bottom } = line.getBoundingClientRect();
				return top >= 0 && bottom <= innerHeight;
			});
		await expect.poll(() => seenWhole('all/k99')).toBe(true);
		expect(await cut(page)).toEqual([]);
		await page.keyboard.press('ArrowLeft');
		await expect.poll(() => focused(page)).toBe('All forms');
		await page.keyboard.press('ArrowUp');
		await expect.poll(() => focused(page)).toBe('Folder');
		await page.keyboard.press('ArrowUp');
		await expect.poll(() => focused(page)).toBe('Form 100');
		await expect.poll(() => seenWhole('t99/k0')).toBe(true);
		await context.close();
	});
});

describe('D271: what New says when the app does not make it', () => {
	it('is the app’s own words, as text, where it refused', async () => {
		const { page, context, project } = await begin('Eridanus');
		app.changes.refusal = { code: 'FULL', message: '<b>No room</b> for more cards.' };
		await choose(page);
		await toast(page, 'Postcard could not be created. <b>No room</b> for more cards.').waitFor();
		expect(await listed(page, project)).toEqual([]);
		expect(await tabs(page)).toEqual([]);
		await context.close();
	});

	it.each([
		['with a key', 'card'],
		['with none', 'label'],
	] as const)('makes no second one of a type %s, once its answer was lost', async (_name, type) => {
		const title = type === 'card' ? 'Postcard' : 'Label';
		const { page, context, project } = await begin(`Fornax ${type}`);
		const make = async () => {
			if (type === 'card') return choose(page);
			await openNew(page);
			await entry(page, 'stationer-label/blank').click();
		};
		app.changes.drops = true;
		// The list that Loam asks for by itself comes only after the person has pressed again.
		let release = () => {};
		app.listGate = new Promise((resolve) => {
			release = resolve;
		});
		await make();
		await toast(
			page,
			`Stationer did not say whether it made ${title}. Look in Fornax ${type} before you make another.`
		).waitFor();
		app.changes.drops = false;
		release();
		app.listGate = undefined;
		await make();
		await expect.poll(() => tabs(page)).toEqual([title]);
		await seen(async () => (await listed(page, project)).length).toBe(1);
		expect(app[`${type}s`].get(project)).toHaveLength(1);
		if (type === 'label')
			await toast(page, `Stationer had made ${title}. It is open now.`).waitFor();
		await context.close();
	});

	it.each([
		['notes/blank', 'Blank note'],
		['stationer-label/blank', 'Label'],
	])('numbers three documents made from New for %s', async (type, title) => {
		const { page, context, project } = await begin('Orion');
		const expected = [title, `${title} 2`, `${title} 3`];
		for (let count = 1; count <= 3; count++) {
			await openNew(page);
			await entry(page, type).click();
			await expect.poll(() => tabs(page)).toHaveLength(count);
		}
		expect(await tabs(page)).toEqual(expected);
		expect((await listed(page, project)).map((doc) => doc.title).sort()).toEqual(expected);
		await context.close();
	});

	it.each(['notes/blank', 'stationer-label/blank'])(
		'keeps focus in New while %s opens its tab',
		async (type) => {
			const { page, context } = await begin('Lagoon');
			await page.evaluate(() => {
				type Call = (name: string, ...args: unknown[]) => Promise<unknown>;
				const { kernel } = document.querySelector('loam-shell') as unknown as {
					kernel: { personCall(): Call };
				};
				const personCall = kernel.personCall.bind(kernel);
				kernel.personCall = () => {
					const call = personCall();
					return async (name, ...args) => {
						if (name === 'document-open')
							await new Promise<void>((resolve) => {
								window.addEventListener('open-tab', () => resolve(), { once: true });
								document.body.dataset.waiting = '';
							});
						return call(name, ...args);
					};
				};
			});
			await openNew(page);
			await entry(page, type).click();
			await page.locator('body[data-waiting]').waitFor();
			await openNew(page);
			await expect.poll(() => focused(page)).toBe('Card');
			await page.evaluate(() => window.dispatchEvent(new Event('open-tab')));
			await page.locator('loam-editor-frame').waitFor();
			await editorIdle(page);
			await settle(page);
			expect(await focused(page)).toBe('Card');
			expect(await newButton(page).getAttribute('aria-expanded')).toBe('true');
			await context.close();
		}
	);

	it('says that it is being made, and leaves who has gone on where they are', async () => {
		const { page, context, project } = await begin('Gemini');
		const release = hold();
		await choose(page);
		await toast(page, 'Making Postcard').waitFor();
		// Something else, meanwhile.
		await panel(page).locator('input').first().click();
		release();
		await toast(page, 'Postcard was made in Gemini').waitFor();
		await expect.poll(() => toast(page, 'Making Postcard').count()).toBe(0);
		expect(await tabs(page)).toEqual([]);
		expect(
			await panel(page)
				.locator('input')
				.first()
				.evaluate((at) => at.matches(':focus'))
		).toBe(true);
		await expect.poll(() => rows(page)).toEqual(['Postcard, Postcard']);
		expect(await listed(page, project)).toHaveLength(1);
		await context.close();
	});

	// Two windows are the kernel's own test (`connected-make.test.ts`): a browser opens Loam in one tab at a time.
	it('is still there once a list that began before it is answered', async () => {
		const { page, context, project } = await begin('Hydra');
		let release = () => {};
		app.listGate = new Promise((resolve) => {
			release = resolve;
		});
		// The app has read what it holds, and has yet to answer.
		const late = kernelCall(page, 'document-sync', { project });
		await expect.poll(() => app.listing).toBeGreaterThan(0);
		await choose(page);
		await expect.poll(() => tabs(page)).toEqual(['Postcard']);
		release();
		app.listGate = undefined;
		expect(await late).toMatchObject({ success: true });
		await expect.poll(() => rows(page)).toEqual(['Postcard, Postcard']);
		expect(await listed(page, project)).toMatchObject([
			{ title: 'Postcard', source: { goneAt: null } },
		]);
		await context.close();
	});
});

describe('D271: New while the app cannot be asked', () => {
	it('shows its types and why they cannot be chosen, and nothing of an app that is off', async () => {
		const { page, context } = await begin('Indus');
		await app.stop();
		try {
			await page.reload();
			await page.waitForFunction(() => document.documentElement.dataset.loamHost === 'web');
			await untilInstance(page, 'stationer', 'failed');
			await surfacesIdle(page);
			await openNew(page);
			const card = entry(page, 'stationer-card');
			expect(await card.textContent()).toBe('Card. Stationer is not connected');
			expect(await control(page, 'stationer-card').getAttribute('aria-disabled')).toBe('true');
			await page.keyboard.press('Escape');
			// Nor is it offered where nobody could say why.
			expect(
				await page
					.locator('loam-documents-section')
					.getByRole('button', { name: /^New / })
					.allTextContents()
			).toEqual(['New Note']);
			await call(page, 'workspace-app-set', { instance: 'stationer', enabled: false });
			await openNew(page);
			expect(
				await page.locator('loam-new-menu violet-menu-item:visible').allTextContents()
			).toEqual(['Note', 'Folder']);
			await call(page, 'workspace-app-set', { instance: 'stationer', enabled: true });
		} finally {
			await app.start();
		}
		await context.close();
	});
});

describe('D271: the menus of a document that a connected app keeps', () => {
	const CARD: Piece = { id: 'sea', title: 'By the sea', kind: 'postcard' };
	const LABEL: Piece = { id: 'jam', title: 'Plum jam' };

	it('renames it, trashes it and brings it back, by its app', async () => {
		const { page, context, project } = await begin('Lepus', { cards: [{ ...CARD }] });
		expect(await rowMenu(page, 'By the sea')).toEqual([
			'Open beside',
			'Rename',
			'Put in a folder',
			'Links',
			'Move to trash',
		]);
		await rowItem(page, 'Rename').click();
		await dialog(page).waitFor();
		await expect.poll(() => focused(page)).toBe('');
		app.changes.refusal = { code: 'TAKEN', message: 'Another card has that title.' };
		await dialog(page).locator('input').fill('By the lake');
		await page.keyboard.press('Enter');
		await expect
			.poll(() => dialog(page).getByRole('alert').textContent())
			.toBe('The title was not changed. Another card has that title.');
		expect(await axe(page)).toEqual([]);
		app.changes.refusal = undefined;
		await page.keyboard.press('Enter');
		await expect.poll(() => dialog(page).count()).toBe(0);
		await expect.poll(() => rows(page)).toEqual(['By the lake, Postcard']);
		expect(app.cards.get(project)?.[0]?.title).toBe('By the lake');
		await expect.poll(() => focused(page)).toContain('By the lake');

		await rowMenu(page, 'By the lake');
		await rowItem(page, 'Move to trash').click();
		await toast(page, 'By the lake moved to Trash').waitFor();
		expect(await dialog(page).count()).toBe(0);
		await expect.poll(() => rows(page)).toEqual([]);
		expect(app.cards.get(project)).toEqual([]);
		// Nothing is left without focus.
		await expect
			.poll(() => page.evaluate(() => document.activeElement?.localName))
			.not.toBe('body');

		const [gone] = await listed(page, project, 'trashed');
		expect(gone?.source?.removed).toBe('trash');
		const section = page.locator('loam-documents-section');
		const status = section.locator('violet-select[data-ref="status"]');
		await status.locator('button.trigger').click();
		await status.locator('violet-option[value="trashed"]').click();
		await section.getByRole('button', { name: 'Restore By the lake' }).click();
		await expect.poll(() => rows(page)).toEqual(['By the lake, Postcard']);
		expect(app.cards.get(project)).toHaveLength(1);
		await context.close();
	});

	it('asks once before it deletes one that its app cannot bring back', async () => {
		const { page, context, project } = await begin('Kappa', { labels: [{ ...LABEL }] });
		expect((await rowMenu(page, 'Plum jam')).at(-1)).toBe('Delete');
		await rowItem(page, 'Delete').click();
		await expect
			.poll(() => dialog(page).locator('#heading, #text').allTextContents())
			.toEqual(['Delete Plum jam?', "Stationer deletes it, and Loam can't bring it back."]);
		// What cannot be undone is not one key away.
		await expect.poll(() => focused(page)).toBe('Cancel');
		expect(await axe(page)).toEqual([]);
		await page.keyboard.press('Enter');
		await expect.poll(() => dialog(page).count()).toBe(0);
		await expect.poll(() => focused(page)).toContain('Plum jam');
		expect(app.changes.asked).toEqual([]);

		await rowMenu(page, 'Plum jam');
		await rowItem(page, 'Delete').click();
		await dialog(page).getByRole('button', { name: 'Delete' }).click();
		await toast(page, 'Stationer deleted Plum jam').waitFor();
		expect(app.labels.get(project)).toEqual([]);
		expect(app.changes.asked.map(({ command }) => command)).toEqual(['label-remove']);
		const section = page.locator('loam-documents-section');
		const status = section.locator('violet-select[data-ref="status"]');
		await status.locator('button.trigger').click();
		await status.locator('violet-option[value="trashed"]').click();
		await section.getByText("Deleted in Stationer. Loam can't bring it back.").waitFor();
		expect(await section.getByRole('button', { name: /^Restore/ }).count()).toBe(0);
		await context.close();
	});

	it('offers the same in the menu of its tab, and says what came of it after the dialog was closed', async () => {
		const { page, context, project } = await begin('Lyra', {
			cards: [{ ...CARD }],
			labels: [{ ...LABEL }],
		});
		for (const title of ['By the sea', 'Plum jam']) await row(page, title).dblclick();
		await expect.poll(async () => (await tabs(page))?.length).toBe(2);
		await openTabMenu(page, 'Plum jam');
		await tabItem(page, 'Delete').waitFor();
		expect(await tabItem(page, 'Move to trash').count()).toBe(0);
		await page.keyboard.press('Escape');
		await openTabMenu(page, 'By the sea');
		await tabItem(page, 'Move to trash').waitFor();
		// Nothing of the tab it was opened for before.
		expect(await tabItem(page, 'Delete').count()).toBe(0);
		await tabItem(page, 'Rename').click();
		const release = hold();
		await dialog(page).locator('input').fill('By the lake');
		await page.keyboard.press('Enter');
		await expect
			.poll(() => dialog(page).getByRole('status').textContent())
			.toBe('Waiting for Stationer');
		await dialog(page).getByRole('button', { name: 'Close' }).click();
		release();
		await toast(page, 'Renamed to By the lake').waitFor();
		await expect.poll(() => tabs(page)).toContain('By the lake');
		await openTabMenu(page, 'By the lake');
		await tabItem(page, 'Move to trash').click();
		await expect.poll(() => tabs(page)).toEqual(['Plum jam']);
		expect(app.cards.get(project)).toEqual([]);
		await expect
			.poll(() => page.evaluate(() => document.activeElement?.localName))
			.not.toBe('body');
		await context.close();
	});

	it('offers no change, and nothing new, once the app stopped while the page is open', async () => {
		const { page, context, project } = await begin('Norma', { cards: [{ ...CARD }] });
		expect(await rowMenu(page, 'By the sea')).toContain('Rename');
		await page.keyboard.press('Escape');
		await app.stop();
		try {
			// As the page asks by itself when somebody comes back to it.
			await kernelCall(page, 'document-sync', { project });
			await expect
				.poll(() => rows(page))
				.toEqual(['By the sea, Stationer is not connected, Postcard']);
			expect(await rowMenu(page, 'By the sea')).toEqual([
				'Open beside',
				'Put in a folder',
				'Links',
			]);
			await page.keyboard.press('Escape');
			await openNew(page);
			expect(await entry(page, 'stationer-card').textContent()).toBe(
				'Card. Stationer is not connected'
			);
			await page.keyboard.press('Escape');
		} finally {
			await app.start();
		}
		await call(page, 'document-sync', { project });
		await expect.poll(() => rows(page)).toEqual(['By the sea, Postcard']);
		expect(await rowMenu(page, 'By the sea')).toContain('Rename');
		await page.keyboard.press('Escape');
		await openNew(page);
		expect(await entry(page, 'stationer-card').textContent()).toBe('Card');
		await context.close();
	});

	it('leaves out what the app does not do now', async () => {
		const { page, context } = await begin('Mensa', { cards: [{ ...CARD }] });
		await app.stop();
		try {
			await page.reload();
			await page.waitForFunction(() => document.documentElement.dataset.loamHost === 'web');
			await untilInstance(page, 'stationer', 'failed');
			await surfacesIdle(page);
			await seen(async () => (await rows(page)).length).toBe(1);
			expect(await rowMenu(page, 'By the sea')).toEqual([
				'Open beside',
				'Put in a folder',
				'Links',
			]);
		} finally {
			await app.start();
		}
		await context.close();
	});
});
