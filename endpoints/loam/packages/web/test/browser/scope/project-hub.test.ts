/**
 * The Projects page's hub in Chromium (#5769; phase 2 specification, 7.7): the projects a person can open, found by any
 * word, customer or person, arranged by whose they are, and each with who last did what. The first test reads the
 * kernel's own answer; the others give the hub a team's year of work, which no test could make in good time.
 */

import { type Browser, chromium, type Page, type Route } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	axe,
	type DeploymentSite,
	deploymentEntry,
	deploymentFile,
	focused,
	kernelCall,
	openShell,
	packApp,
	type ShellPage,
	serveDeployment,
	settle,
} from '../harness';

let browser: Browser;
let site: DeploymentSite;

beforeAll(async () => {
	browser = await chromium.launch();
	site = await serveDeployment({
		config: deploymentFile(
			deploymentEntry('hello', await packApp('hello')),
			deploymentEntry('notes', await packApp('notes'))
		),
	});
});
afterAll(async () => {
	await site?.close();
	await browser?.close();
});

const section = (page: Page) => page.locator('loam-main loam-projects-section');
const hub = (page: Page) => section(page).locator('loam-project-hub');
const rows = (page: Page) => hub(page).locator('li');
const groups = (page: Page) => hub(page).locator('section h2').allTextContents();
const names = (page: Page) => hub(page).locator('a[data-project]').allTextContents();
const search = (page: Page) => hub(page).locator('violet-text-field[data-ref="search"] input');
const menu = (page: Page, name: string) => hub(page).locator(`violet-select[data-ref="${name}"]`);
const count = (page: Page) => hub(page).locator('p.count').textContent();
const said = (page: Page) => section(page).locator('.said').textContent();
const choose = async (page: Page, name: string, label: string | RegExp) => {
	await menu(page, name).locator('button.trigger').click();
	await menu(page, name).locator('violet-option', { hasText: label }).click();
};
const optionsOf = (page: Page, name: string) =>
	menu(page, name).locator('violet-option').allTextContents();

const HOUR = 3_600_000;
const PEOPLE = ['Ada Moss', 'Ben Ito', 'Cleo Park', 'Dev Rao', null];
type Row = [name: string, customer: string | null, hours: number, people: number[], more?: object];
/** A project's row as `project-work-list` gives it: its latest work by the first of its people, `hours` ago. */
const project = ([name, customer, hours, people, more]: Row, index: number) => {
	const at = Date.now() - hours * HOUR;
	return {
		id: `prj_${index}`,
		workspace: 'personal',
		slug: `p-${index}`,
		name,
		status: 'active',
		access: { mode: 'workspace' },
		createdAt: at,
		updatedAt: at,
		createdBy: 'p0',
		updatedBy: 'p0',
		...(customer === null ? {} : { customer }),
		latest: people.length
			? {
					document: 'd',
					title: `${name} page`,
					type: 'notes',
					at,
					by: `p${people[0]}`,
					made: false,
				}
			: null,
		people: people.map((each) => `p${each}`),
		documents: people.length,
		...more,
	};
};
const TEAM: Row[] = [
	['Shop', 'Harbor Books', 0.5, [0, 1]],
	['Labels', 'harbor books', 3, [2], { purpose: 'A label for each shelf' }],
	['Report', 'Alder Bank', 1.2, [1, 3]],
	...['Posters', 'Icons', 'Rates', 'Deck', 'Film', 'Cards'].map(
		(name, index): Row => [name, 'Alder Bank', 30 + index * 24, [(index % 4) as number]]
	),
	['Our site', null, 8, [0, 1, 2, 3, 4]],
	['Old shop', 'Harbor Books', 9000, [], { status: 'archived' }],
];

/** What a test holds of the hub's reads: each waits for `next` while it is set, and fails when it throws. */
interface Held {
	hubReads: number;
	next?: () => Promise<void>;
	/** The most to give at a call, as the command does of long rows. */
	most?: number;
	/** Rows to give from now on, in place of the first. */
	rows?: unknown[];
	/** Names of closed ones to give from now on. */
	closed?: string[];
	/** Tell the section of an event, as the kernel does. */
	hear(event: object): void;
}
/** The Projects page over `given` projects, answered as the command does: by name, 200 at most a call. */
async function hubOf(
	given: Row[],
	{ named = true, closed = [] as string[], more = 0, ...options } = {}
): Promise<ShellPage> {
	const opened = await openShell(browser, site.root, options);
	const { page } = opened;
	await kernelCall(page, 'section-open', { section: 'projects' });
	await section(page).locator('h1').waitFor();
	await section(page).evaluate(
		async (element, data) => {
			const it = element as unknown as {
				kernel: {
					call(name: string, ...rest: unknown[]): Promise<unknown>;
					subscribe(listener: (event: object) => void): () => void;
				};
				formOpen: boolean;
				read(): Promise<void>;
			};
			const real = it.kernel;
			const state = { hubReads: 0 } as Held;
			(globalThis as unknown as { held: Held }).held = state;
			it.kernel = {
				...real,
				subscribe: (listener) => {
					state.hear = listener;
					return real.subscribe(listener);
				},
				call: async (name: string, ...rest: unknown[]) => {
					if (name !== 'project-work-list') return real.call(name, ...rest);
					state.hubReads += 1;
					const { limit = 200, offset = 0 } = rest[0] as { limit?: number; offset?: number };
					await state.next?.();
					const all = (state.rows ?? data.projects) as typeof data.projects;
					const projects = [...all]
						.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))
						.slice(offset, offset + Math.min(limit, state.most ?? limit));
					return {
						success: true,
						data: {
							...data,
							projects,
							total: all.length,
							// Told with the first of the projects alone.
							closed:
								offset > 0
									? { names: [], total: 0 }
									: state.closed
										? { names: state.closed, total: state.closed.length }
										: data.closed,
						},
					};
				},
			};
			// Put back, to listen through this kernel.
			const { parentElement } = element;
			element.remove();
			parentElement?.append(element);
			it.formOpen = false;
			await it.read();
		},
		{
			projects: given.map(project),
			people: PEOPLE.map((name, index) => ({
				id: `p${index}`,
				name: named ? name : null,
				projects: 1,
			})),
			teamRead: named,
			closed: { names: closed, total: closed.length + more },
		}
	);
	await settle(page);
	return opened;
}

/** A page `title` made in `project`, by the person there. */
const pageIn = (page: Page, project: string, title: string) =>
	page.evaluate(
		async ([id, title]) => {
			const { kernel } = document.querySelector('loam-shell') as unknown as {
				kernel: { call(name: string, input: unknown, options: unknown): Promise<unknown> };
			};
			const scope = { workspace: 'personal', project: id };
			await kernel.call('document-create', { type: 'notes', title }, { scope });
		},
		[project, title] as const
	);
/** From now on each call of `slow`, a read of the hub, waits `ms`, or fails when that is nothing. */
const slowly = (page: Page, ms: number | null, slow = 'project-work-list') =>
	section(page).evaluate(
		(element, [ms, slow]) => {
			const it = element as unknown as {
				kernel: { call(name: string, ...rest: unknown[]): Promise<unknown> };
			};
			const real = it.kernel;
			it.kernel = {
				...real,
				call: async (name: string, ...rest: unknown[]) => {
					if (name === slow) {
						if (ms === null) throw new Error('offline');
						await new Promise((resolve) => setTimeout(resolve, ms));
					}
					return real.call(name, ...rest);
				},
			};
		},
		[ms, slow] as const
	);

describe('the project hub (#5769)', () => {
	it('shows who made or changed what in a project, and follows it as they work', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await kernelCall(page, 'project-create', { name: 'Atlas', purpose: 'Maps of the coast' });
		await kernelCall(page, 'section-open', { section: 'projects' });
		await expect.poll(() => names(page)).toEqual(['Atlas']);
		// With nothing made yet, what it is for. One project of the team's own leaves nothing to choose among.
		const line = () => rows(page).locator('p').textContent();
		expect(await line()).toBe('Maps of the coast');
		expect(await menu(page, 'customer').isVisible()).toBe(false);
		expect(await menu(page, 'person').isVisible()).toBe(false);
		const { data } = (await kernelCall(page, 'project-get', { project: 'atlas' })) as {
			data: { id: string };
		};
		await page.evaluate(async (id) => {
			const { kernel } = document.querySelector('loam-shell') as unknown as {
				kernel: { call(name: string, input: unknown, options: unknown): Promise<unknown> };
			};
			const scope = { workspace: 'personal', project: id };
			await kernel.call('document-create', { type: 'notes', title: 'North coast' }, { scope });
		}, data.id);
		await expect.poll(line).toMatch(/ made North coast$/);
		expect(await rows(page).locator('time').textContent()).toBe('Just now');
		expect(opened.errors).toEqual([]);
		expect(opened.violations).toEqual([]);
		await opened.context.close();
	});

	it('groups the projects by customer however it is spelled, the latest work first, and opens a long group', async () => {
		const opened = await hubOf(TEAM);
		const { page } = opened;
		expect(await groups(page)).toEqual(['Harbor Books 2', 'Alder Bank 7', 'Our own 1']);
		expect(await count(page)).toBe('10 projects, 2 customers');
		expect(await rows(page).first().locator('p').textContent()).toBe('Ada Moss changed Shop page');
		expect(await rows(page).first().getByRole('img').getAttribute('aria-label')).toBe(
			'People: Ada Moss, Ben Ito'
		);
		// Three of the five, and how many more; a person the team no longer lists is said so.
		const own = rows(page).filter({ hasText: 'Our site' }).getByRole('img');
		expect(await own.getAttribute('aria-label')).toBe(
			'People: Ada Moss, Ben Ito, Cleo Park, Dev Rao, Someone who left'
		);
		expect(await own.textContent()).toMatch(/\+2$/);

		// Five of seven, then the rest, with focus on the first it adds.
		expect(await names(page)).toHaveLength(8);
		await page.keyboard.press('Tab');
		await hub(page).locator('button.more', { hasText: 'Show 2 more' }).click();
		await expect.poll(() => names(page)).toHaveLength(10);
		expect((await focused(page)).label).toBe('Film');
		expect(await hub(page).locator('button.more').count()).toBe(0);
		await opened.context.close();
	});

	it('finds a project by a person, a customer or its purpose from the keyboard, and says how many', async () => {
		const opened = await hubOf(TEAM);
		const { page } = opened;
		await search(page).fill('cleo');
		// What a search found is shown whole.
		await expect.poll(() => names(page)).toEqual(['Labels', 'Our site', 'Rates']);
		await expect.poll(() => said(page)).toBe('3 projects, 2 customers');
		await search(page).fill('shelf harbor');
		await expect.poll(() => names(page)).toEqual(['Labels']);
		expect(await rows(page).locator('p').textContent()).toBe('A label for each shelf');
		// The menus stay where they are, though one customer is all that is left to choose.
		expect(await menu(page, 'customer').isVisible()).toBe(true);
		await page.keyboard.press('Enter');
		expect((await focused(page)).label).toBe('Labels');
		await search(page).focus();
		await page.keyboard.press('Escape');
		await expect.poll(() => count(page)).toBe('10 projects, 2 customers');
		expect(await search(page).inputValue()).toBe('');
		await search(page).fill('nothing like it');
		await expect.poll(() => said(page)).toBe('No project matches');
		await page.keyboard.press('Enter');
		expect((await focused(page)).tag).toBe('input');
		await opened.context.close();
	});

	it('chooses by customer, person, archived and arrangement, each menu counting what the others leave', async () => {
		const opened = await hubOf(TEAM);
		const { page } = opened;
		expect(await optionsOf(page, 'customer')).toEqual([
			'Any customer',
			'Alder Bank (7)',
			'Harbor Books (2)',
			'Our own (1)',
		]);
		// A person who left has no name to choose by.
		expect(await optionsOf(page, 'person')).toEqual([
			'Anyone',
			'Ada Moss (4)',
			'Ben Ito (5)',
			'Cleo Park (3)',
			'Dev Rao (3)',
		]);
		await choose(page, 'customer', 'Alder Bank');
		await expect.poll(() => names(page)).toHaveLength(7);
		await expect.poll(() => said(page)).toBe('7 projects');
		expect(await optionsOf(page, 'person')).toContain('Ben Ito (3)');
		await choose(page, 'person', 'Ben Ito');
		await expect.poll(() => names(page)).toEqual(['Report', 'Icons', 'Cards']);
		expect(await optionsOf(page, 'customer')).toContain('Harbor Books (1)');
		await choose(page, 'customer', 'Any customer');
		await choose(page, 'person', 'Anyone');
		await choose(page, 'arrange', 'By name');
		await expect
			.poll(async () => (await names(page)).slice(0, 3))
			.toEqual(['Cards', 'Deck', 'Film']);
		expect(await groups(page)).toEqual([]);
		await choose(page, 'status', 'Archived');
		await expect.poll(() => names(page)).toEqual(['Old shop']);
		expect(await rows(page).locator('.state').textContent()).toBe('Archived');
		await choose(page, 'customer', 'Harbor Books');
		await search(page).fill('zzz');
		await expect.poll(() => count(page)).toBe('No project matches');
		// The choice that finds nothing is still shown as the person's.
		expect(await menu(page, 'customer').locator('button.trigger').textContent()).toContain(
			'Harbor Books'
		);
		await opened.context.close();
	});

	it('uses a search typed before the projects section sets the hub’s host', async () => {
		const opened = await hubOf(TEAM);
		const { page } = opened;
		// Keep a fresh hub in the frame before the section gives it a host.
		await hub(page).evaluate((element) =>
			element.replaceWith(document.createElement('loam-project-hub'))
		);
		await search(page).fill('shelf');
		await section(page).evaluate(async (element) => {
			const fresh = element.shadowRoot?.querySelector('loam-project-hub') as unknown as {
				host: Element;
				read(): Promise<void>;
			};
			fresh.host = element;
			await fresh.read();
		});
		expect(await search(page).inputValue()).toBe('shelf');
		expect(await names(page)).toEqual(['Labels']);
		await opened.context.close();
	});

	it('keeps what a person chose while they visit a project, and gives the next person none of it', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		for (const name of ['Atlas', 'Beacon']) await kernelCall(page, 'project-create', { name });
		await kernelCall(page, 'section-open', { section: 'projects' });
		await search(page).fill('atl');
		await expect.poll(() => names(page)).toEqual(['Atlas']);
		await rows(page).locator('a').click();
		await expect.poll(() => section(page).locator('h1').textContent()).toBe('Atlas');
		await kernelCall(page, 'scope-set', { project: null });
		await expect.poll(() => section(page).locator('h1').textContent()).toBe('Projects');
		await expect.poll(() => names(page)).toEqual(['Atlas']);
		expect(await search(page).inputValue()).toBe('atl');
		await kernelCall(page, 'auth-sign-in', {
			method: 'credentials',
			email: 'someone@example.com',
			password: 'x',
		});
		await expect.poll(async () => (await names(page)).sort()).toEqual(['Atlas', 'Beacon']);
		expect(await search(page).inputValue()).toBe('');
		await opened.context.close();
	});

	it('leaves nothing of the last person behind, while the next list is read, when it fails, or from a project’s home', async () => {
		for (const [where, fails] of [
			['list', false],
			['list', true],
			['home', false],
		] as const) {
			const opened = await openShell(browser, site.root);
			const { page } = opened;
			const { data } = (await kernelCall(page, 'project-create', {
				name: 'Vault',
				customer: 'Secret Works',
			})) as { data: { id: string } };
			await pageIn(page, data.id, 'Plan');
			await kernelCall(page, 'project-create', { name: 'Shop' });
			await kernelCall(page, 'section-open', { section: 'projects' });
			await search(page).fill('secret');
			await expect.poll(() => names(page)).toEqual(['Vault']);
			await choose(page, 'customer', 'Secret Works');
			const who = ((await optionsOf(page, 'person'))[1] as string).replace(' (1)', '');
			expect(who).not.toBe('');
			await choose(page, 'person', who);
			if (where === 'home') {
				await kernelCall(page, 'scope-set', { project: 'shop' });
				await expect.poll(() => section(page).locator('h1').textContent()).toBe('Shop');
			}
			await slowly(page, fails ? null : 4_000);
			await kernelCall(page, 'auth-sign-in', {
				method: 'credentials',
				email: 'someone@example.com',
				password: 'x',
			});
			if (where === 'home') await kernelCall(page, 'scope-set', { project: null });
			await hub(page).waitFor();
			if (fails) await expect.poll(() => section(page).getByRole('alert').count()).toBe(1);
			await settle(page);
			// What each field and menu holds and shows too, hidden or not.
			const all = await hub(page).evaluate(
				(element) =>
					`${element.shadowRoot?.textContent}${[...(element.shadowRoot?.querySelectorAll('violet-text-field, violet-select') ?? [])].map((each) => `${(each as HTMLInputElement).value} ${each.shadowRoot?.querySelector('button')?.textContent ?? ''}`)}`
			);
			expect(all, `${where} ${fails}`).not.toMatch(/Vault|Secret|secret/);
			expect(all, `${where} ${fails}`).not.toContain(who);
			for (const name of ['customer', 'person'])
				expect(
					await menu(page, name).evaluate((each) => (each as HTMLInputElement).value),
					`${where} ${fails} ${name}`
				).toBe('*');
			expect(await names(page)).toEqual([]);
			await opened.context.close();
		}
	});

	const SHUT = (page: Page) => hub(page).locator('section.closed');
	it('names what is closed to the person, once they are the one who cannot open it, with nothing to open', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		const signIn = async (name: string) => {
			await kernelCall(page, 'auth-sign-out');
			await kernelCall(page, 'auth-sign-in', {
				method: 'credentials',
				email: `${name}@example.com`,
				password: 'x',
			});
		};
		await signIn('ada');
		await kernelCall(page, 'project-create', {
			name: 'Falcon',
			customer: 'Secret Works',
			access: { mode: 'restricted', members: ['mock-user-ada@example.com'] },
		});
		await kernelCall(page, 'section-open', { section: 'projects' });
		await expect.poll(() => names(page)).toEqual(['Falcon']);
		expect(await SHUT(page).count()).toBe(0);
		await signIn('ben');
		await SHUT(page).waitFor();
		expect(await names(page)).toEqual([]);
		expect(await SHUT(page).textContent()).toMatch(/^Closed to you 1Only the people.*Falcon$/);
		expect(await hub(page).textContent()).not.toContain('Secret Works');
		expect(await SHUT(page).locator('a, button').count()).toBe(0);
		// There are projects, so nobody is asked to make the first.
		expect(await section(page).getByText('No projects yet').isVisible()).toBe(false);
		expect(await section(page).locator('form').isVisible()).toBe(false);
		await expect.poll(() => count(page)).toBe('1 closed to you');
		expect(await search(page).isVisible()).toBe(true);
		// Whoever signs out hears of none, on a store of one's own too.
		await kernelCall(page, 'auth-sign-out');
		await expect.poll(() => section(page).getByText('No projects yet').isVisible()).toBe(true);
		expect(await hub(page).textContent()).not.toContain('Falcon');
		await signIn('ada');
		await expect.poll(() => names(page)).toEqual(['Falcon']);
		expect(await SHUT(page).count()).toBe(0);
		// Its own page says who sees the name, which nobody else does once it is archived.
		await hub(page).locator('a[data-project]').click();
		const access = section(page).getByText('Restricted to its members');
		await expect
			.poll(() => access.textContent())
			.toBe('Restricted to its members. Everyone sees its name');
		await kernelCall(page, 'project-archive', { project: 'falcon' });
		await choose(page, 'status', 'Archived');
		await hub(page).locator('a[data-project]').click();
		await expect.poll(() => access.textContent()).toBe('Restricted to its members');
		await opened.context.close();
	});

	it('finds what is closed by its name, and hides it when asked for what is not told of it', async () => {
		const opened = await hubOf(TEAM, { closed: ['Falcon', 'Fjörd 2'], more: 3 });
		const { page } = opened;
		const shut = () => SHUT(page).locator('li').allTextContents();
		expect(await shut()).toEqual(['Falcon', 'Fjörd 2']);
		// It stands after every project the person can open.
		expect(await hub(page).locator('section').last().getAttribute('class')).toBe('closed');
		expect(await count(page)).toBe('10 projects, 2 customers, 5 closed to you');
		expect(await SHUT(page).textContent()).toMatch(/And 3 more$/);
		await search(page).fill('fjord');
		await expect.poll(shut).toEqual(['Fjörd 2']);
		// Three names were over what an answer holds, so the page does not say that there is no more.
		const partly = '1 closed to you. A search here misses 3 of those closed to you';
		await expect.poll(() => count(page)).toBe(partly);
		await expect.poll(() => said(page)).toBe(partly);
		// Enter goes to nothing, since there is nothing to open.
		await search(page).press('Enter');
		expect((await focused(page)).tag).toBe('input');
		await search(page).fill('nothing');
		await expect.poll(() => count(page)).toMatch(/^No project matches\. A search here misses 3 of/);
		await search(page).fill('');
		for (const [name, label, back] of [
			['customer', /^Alder/, 'Any customer'],
			['person', /^Ada/, 'Anyone'],
			['status', 'Archived', 'Active'],
		] as const) {
			await choose(page, name, label);
			await expect.poll(shut, { message: name }).toEqual([]);
			// The count is painted a frame after the list.
			await expect.poll(() => count(page), { message: name }).not.toContain('closed');
			// Nor does a search among these miss one, since none could be found by it.
			await search(page).fill('nothing');
			await expect.poll(() => count(page), { message: name }).toBe('No project matches');
			await search(page).fill('');
			await choose(page, name, back);
			await expect.poll(shut, { message: name }).toHaveLength(2);
		}
		await choose(page, 'status', 'All');
		await expect.poll(() => count(page)).toBe('11 projects, 2 customers, 5 closed to you');
		await opened.context.close();
	});

	it('finds every closed name it was given, though it shows 200', async () => {
		const closed = Array.from({ length: 230 }, (_, index) => `Closed ${index}`);
		const opened = await hubOf(TEAM, { closed });
		const { page } = opened;
		expect(await SHUT(page).locator('li').count()).toBe(200);
		expect(await SHUT(page).textContent()).toContain('And 30 more: search for one by name');
		await search(page).fill('closed 229');
		await expect.poll(() => SHUT(page).locator('li').allTextContents()).toEqual(['Closed 229']);
		await expect.poll(() => count(page)).toBe('1 closed to you');
		expect(await SHUT(page).textContent()).not.toContain('more');
		await opened.context.close();
	});

	it('keeps its choices at hand once the last project a person could open is gone', async () => {
		for (const [name, label, back, none] of [
			['customer', /^Alder/, 'Any customer', 'No project matches'],
			['person', /^Ada/, 'Anyone', 'No project matches'],
			['status', 'Archived', 'Active', 'No archived projects'],
			['search', 'Shop', '', 'No project matches'],
		] as const) {
			const opened = await hubOf(TEAM, { closed: ['Falcon'] });
			const { page } = opened;
			if (name === 'search') await search(page).fill(label);
			else await choose(page, name, label);
			await expect.poll(() => names(page), { message: name }).not.toEqual([]);
			await page.evaluate(() => {
				const { held } = globalThis as unknown as { held: Held };
				held.rows = [];
				held.hear({ command: 'trust-record-settle', success: true, mutation: true });
			});
			await expect.poll(() => count(page), { message: name }).toBe(none);
			expect(await names(page), name).toEqual([]);
			expect(await SHUT(page).count(), name).toBe(0);
			if (name === 'search') await search(page).fill(back);
			else await choose(page, name, back);
			await expect.poll(() => count(page), { message: name }).toBe('1 closed to you');
			expect(await SHUT(page).locator('li').allTextContents(), name).toEqual(['Falcon']);
			await opened.context.close();
		}
	});

	it('paints nothing of what it forgot', async () => {
		const opened = await hubOf(TEAM, { closed: ['Falcon'] });
		const painted = await hub(opened.page).evaluate(async (element) => {
			const it = element as unknown as { paint(): Promise<void>; forget(): void };
			const painting = it.paint();
			it.forget();
			await painting;
			return element.shadowRoot?.querySelectorAll('li').length;
		});
		expect(painted).toBe(0);
		await opened.context.close();
	});

	it('names a project once it is closed to the person, as a hosted page has the server’s new copy', async () => {
		const opened = await hubOf(TEAM);
		const { page } = opened;
		expect(await names(page)).toContain('Shop');
		await page.evaluate(
			(rows) => {
				const { held } = globalThis as unknown as { held: Held };
				held.rows = rows;
				held.closed = ['Shop'];
				held.hear({ command: 'trust-record-settle', success: true, mutation: true });
			},
			TEAM.map(project).filter(({ name }) => name !== 'Shop')
		);
		await expect.poll(() => names(page)).not.toContain('Shop');
		expect(await SHUT(page).locator('li').allTextContents()).toEqual(['Shop']);
		await opened.context.close();
	});

	it('follows work one read at a time, however often it changes, and takes back an error once one works', async () => {
		const opened = await hubOf(TEAM);
		const { page } = opened;
		// A change every 200 ms, and reads of a second and a half: each is shown, and none is begun during another.
		await page.evaluate(() => {
			const state = (globalThis as unknown as { held: Held }).held;
			let reading = 0;
			Object.assign(state, { atOnce: 0 });
			state.hubReads = 0;
			state.next = async () => {
				reading += 1;
				const seen = state as unknown as { atOnce: number };
				seen.atOnce = Math.max(seen.atOnce, reading);
				await new Promise((resolve) => setTimeout(resolve, 1_500));
				reading -= 1;
			};
		});
		const { data } = (await kernelCall(page, 'project-create', { name: 'Atlas' })) as {
			data: { id: string };
		};
		const type = (title: string) => pageIn(page, data.id, title);
		// The project's own read first.
		await expect.poll(() => page.evaluate('globalThis.held.hubReads')).toBe(1);
		await page.waitForTimeout(1_700);
		await page.evaluate(() => {
			(globalThis as unknown as { held: Held }).held.rows = [];
		});
		for (let each = 0; each < 20; each++) {
			await type(`Page ${each}`);
			await page.waitForTimeout(150);
		}
		// The first of them was shown while the person still typed.
		expect(await names(page)).toEqual([]);
		expect(await page.evaluate('globalThis.held.atOnce')).toBe(1);

		await page.evaluate(() => {
			const { held } = globalThis as unknown as { held: Held };
			held.next = async () => {
				throw new Error('offline');
			};
		});
		await type('One more');
		const alert = () => section(page).getByRole('alert').count();
		await expect.poll(alert).toBe(1);
		await page.evaluate(() => {
			(globalThis as unknown as { held: Held }).held.next = undefined;
		});
		await type('And one');
		await expect.poll(alert).toBe(0);
		await opened.context.close();
	});

	it('says that names could not be read, never that everyone has left', async () => {
		const opened = await hubOf(TEAM, { named: false });
		const { page } = opened;
		expect(await rows(page).first().getByRole('img').getAttribute('aria-label')).toBe(
			'People: Someone, Someone'
		);
		expect(await count(page)).toBe(
			'10 projects, 2 customers. The team could not be read, so a search misses people’s names'
		);
		await opened.context.close();
	});

	it('keeps the team’s own group and a customer of any name apart, and offers the one person on some projects', async () => {
		const opened = await hubOf([
			...Array.from({ length: 8 }, (_, index): Row => [`Null ${index}`, 'null', index + 1, []]),
			...Array.from({ length: 8 }, (_, index): Row => [`Own ${index}`, null, index + 20, []]),
			['Last', 'own', 90, [0]],
		]);
		const { page } = opened;
		expect(await groups(page)).toEqual(['null 8', 'Our own 8', 'own 1']);
		await hub(page).locator('button.more').last().focus();
		await hub(page).evaluate((element) => (element as unknown as { paint(): unknown }).paint());
		await settle(page);
		expect(
			await hub(page).evaluate(
				(element) => element.shadowRoot?.activeElement?.closest('section')?.textContent
			)
		).toContain('Our own');
		expect(await optionsOf(page, 'person')).toEqual(['Anyone', 'Ada Moss (1)']);
		expect(await menu(page, 'person').isVisible()).toBe(true);
		await opened.context.close();
		// Two people on every project are no choice.
		const both = await hubOf([['Shop', null, 1, [0, 1]]]);
		expect(await optionsOf(both.page, 'person')).toHaveLength(3);
		expect(await menu(both.page, 'person').isVisible()).toBe(false);
		await both.context.close();
	});

	it('asks once for two reads that the hub’s code answers together', async () => {
		const opened = await hubOf(TEAM);
		const asked = await section(opened.page).evaluate(async (element) => {
			const { held } = globalThis as unknown as { held: Held };
			held.hubReads = 0;
			const it = element as unknown as { read(): Promise<void> };
			await Promise.all([it.read(), it.read()]);
			return held.hubReads;
		});
		expect(asked).toBe(1);
		await opened.context.close();
	});

	it('shows the project just made at once, with focus, before the list is read again or when it cannot be', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await kernelCall(page, 'section-open', { section: 'projects' });
		await section(page).locator('p.empty').waitFor();
		const make = async (name: string) => {
			const field = section(page).getByRole('textbox', { name: 'Name', exact: true });
			if (!(await field.isVisible()))
				await section(page).getByRole('button', { name: 'New project' }).click();
			await field.fill(name);
			await page.keyboard.press('Enter');
			await expect.poll(() => said(page)).toBe(`${name} created`);
			await settle(page);
		};
		// The first, on a page that has none, and the next, each before its read ends.
		await slowly(page, 1_500);
		for (const name of ['Shop', 'Lantern']) {
			await make(name);
			expect((await focused(page)).label).toBe(name);
		}
		expect(await section(page).locator('p.empty').count()).toBe(0);
		await page.waitForTimeout(2_000);
		expect((await names(page)).sort()).toEqual(['Lantern', 'Shop']);
		expect((await focused(page)).label).toBe('Lantern');

		await slowly(page, null);
		await make('Harbor');
		await expect.poll(() => section(page).getByRole('alert').count()).toBe(1);
		expect((await focused(page)).label).toBe('Harbor');
		await opened.context.close();
	});

	it('opens One-offs, the project everybody shares, and makes it the first time', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		const stacks: string[] = [];
		page.on('pageerror', (error) => stacks.push(error.stack ?? error.message));
		const button = section(page).getByRole('button', { name: 'One-offs' });
		const answers = (given: Record<string, object>) =>
			section(page).evaluate((element, given) => {
				type Call = (name: string, ...rest: unknown[]) => Promise<unknown>;
				type Kernel = { call: Call; personCall(): Call };
				const it = element as unknown as { kernel: Kernel; real?: Kernel };
				it.real ??= it.kernel;
				const { real } = it;
				it.kernel = {
					...real,
					personCall: () => {
						const call = real.personCall();
						return async (name, ...rest) => given[name] ?? call(name, ...rest);
					},
				};
			}, given);
		await kernelCall(page, 'section-open', { section: 'projects' });
		await button.waitFor();
		// Leave the first home while its documents card is still loading.
		const card = Promise.withResolvers<Route>();
		await page.route(/\/assets\/project-documents-[^/]+\.js$/, (route) => card.resolve(route), {
			times: 1,
		});
		for (const visit of ['made', 'found']) {
			await kernelCall(page, 'section-open', { section: 'projects' });
			await button.click();
			await section(page).locator('h1', { hasText: 'One-offs' }).waitFor();
			expect(await section(page).locator('.purpose').textContent(), visit).toBe(
				'Small things that belong to no other project, for everybody to see.'
			);
			expect(page.url(), visit).toContain('/p/one-offs');
			const pending = visit === 'made' ? await card.promise : undefined;
			await kernelCall(page, 'scope-set', { project: null });
			await expect.poll(() => names(page), { message: visit }).toEqual(['One-offs']);
			if (pending) {
				await pending.continue();
				await pending.request().response();
				await settle(page);
			}
		}
		const refusal = (message: string, code?: string) => ({
			success: false,
			error: { code, message, suggestion: 'Ask an owner' },
		});
		// Archived, it still opens, since its page is where it is restored.
		await kernelCall(page, 'project-archive', { project: 'one-offs' });
		await kernelCall(page, 'scope-set', { project: null });
		await button.click();
		await section(page).getByRole('button', { name: 'Restore' }).click();
		await expect
			.poll(async () => (await kernelCall(page, 'project-get', { project: 'one-offs' })) as object)
			.toMatchObject({ data: { status: 'active' } });
		await kernelCall(page, 'scope-set', { project: null });
		await expect.poll(() => names(page)).toEqual(['One-offs']);
		// Why it could not be opened, or made.
		for (const [message, given] of [
			['Not now', { 'scope-set': refusal('Not now') }],
			[
				'Not today',
				{
					'project-get': refusal('None', 'PROJECT_NOT_FOUND'),
					'project-create': refusal('Not today'),
				},
			],
		] as const) {
			await answers(given);
			await button.click();
			await page
				.locator('loam-toast', { hasText: `One-offs could not be opened: ${message}` })
				.waitFor();
		}
		// Who leaves while it is looked for makes nothing and goes nowhere, and the next person is told nothing of it.
		await answers({});
		await kernelCall(page, 'auth-sign-in', {
			method: 'credentials',
			email: 'ada@example.com',
			password: 'x',
		});
		const calls = await section(page).evaluate(async (element) => {
			type Call = (name: string, ...rest: unknown[]) => Promise<{ error?: { code: string } }>;
			const it = element as unknown as {
				kernel: { call: Call; personCall(): Call };
				openOneOffs(): Promise<void>;
			};
			const real = it.kernel;
			const calls: unknown[] = [];
			it.kernel = {
				...real,
				personCall: () => {
					const call = real.personCall();
					return async (name, ...rest) => {
						const answer = await call(name, ...rest);
						calls.push([name, answer.error?.code]);
						if (name === 'project-get') await real.call('auth-sign-out');
						return answer;
					};
				},
			};
			await it.openOneOffs();
			return calls;
		});
		expect(calls).toEqual([
			['project-get', undefined],
			['scope-set', 'SESSION_CHANGED'],
		]);
		expect(await said(page)).toBe('');
		expect(page.url()).not.toContain('/p/');
		expect(opened.errors, stacks.join('\n')).toEqual([]);
		await opened.context.close();
	});

	it('leaves a person who went on while the project was saved with what they chose, and with their focus', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		for (const name of ['Shop', 'Site']) await kernelCall(page, 'project-create', { name });
		await kernelCall(page, 'section-open', { section: 'projects' });
		await expect.poll(() => names(page)).toHaveLength(2);
		await slowly(page, 1_000, 'project-create');
		for (const [name, clicks] of [
			['Lantern', false],
			['Harbor', true],
		] as const) {
			await search(page).fill('');
			await section(page).getByRole('button', { name: 'New project' }).click();
			await section(page).getByRole('textbox', { name: 'Name', exact: true }).fill(name);
			await page.keyboard.press('Enter');
			await search(page).fill('shop');
			// Nothing has focus then, as when the form that had it closes.
			if (clicks) await hub(page).locator('p.count').click();
			await expect.poll(() => said(page)).toBe(`${name} created`);
			await settle(page);
			expect(await search(page).inputValue(), name).toBe('shop');
			expect(await names(page), name).toEqual(['Shop']);
			expect((await focused(page)).tag, name).toBe(clicks ? 'button' : 'input');
		}
		// What they chose may find it, though the list cannot be read again.
		await slowly(page, null);
		await search(page).fill('');
		await section(page).getByRole('button', { name: 'New project' }).click();
		await section(page).getByRole('textbox', { name: 'Name', exact: true }).fill('Beacon');
		await page.keyboard.press('Enter');
		await search(page).fill('bea');
		await expect.poll(() => said(page)).toBe('Beacon created');
		await expect.poll(() => names(page)).toEqual(['Beacon']);
		expect(await search(page).inputValue()).toBe('bea');
		expect((await focused(page)).tag).toBe('input');
		// Or they go on while its row is painted.
		const revealed = await hub(page).evaluate((element) => {
			const it = element as unknown as {
				host: { choices: object };
				reveal(made: object, choices: object, here: () => boolean): Promise<boolean>;
			};
			let asked = 0;
			return it.reveal(
				{ id: 'prj_new', slug: 'new', name: 'New', status: 'active', updatedAt: 1 },
				it.host.choices,
				() => ++asked < 2
			);
		});
		expect(revealed).toBe(false);
		await search(page).fill('');
		await expect.poll(() => names(page)).toContain('New');
		expect((await focused(page)).label).not.toBe('New');
		// How many their search finds is still said, when it was typed just before the save ended.
		await hub(page).evaluate((element) => {
			const it = element as unknown as {
				host: { choices: object };
				choose(change: object): void;
				reveal(made: object, choices: object, here: () => boolean): Promise<boolean>;
			};
			const { choices } = it.host;
			it.choose({ query: 'last' });
			const made = { id: 'prj_last', slug: 'last', name: 'Last', status: 'active', updatedAt: 1 };
			return it.reveal(made, choices, () => true);
		});
		expect(await names(page)).toEqual(['Last']);
		await expect.poll(() => said(page)).toBe('1 project');
		await opened.context.close();
	});

	it('shows the project just made past the first rows of a list the person has since arranged', async () => {
		const opened = await hubOf(
			Array.from({ length: 120 }, (_, index): Row => [`Project ${index}`, 'Acme', index, [0]])
		);
		const { page } = opened;
		const revealed = await hub(page).evaluate((element) => {
			const it = element as unknown as {
				host: { choices: object };
				choose(change: object): void;
				reveal(made: object, choices: object, here: () => boolean): Promise<boolean>;
			};
			const { choices } = it.host;
			it.choose({ arrange: 'name' });
			const made = { id: 'prj_z', slug: 'z', name: 'Zenith', status: 'active', updatedAt: 1 };
			return it.reveal(made, choices, () => true);
		});
		// Where they went is where they stay: it is there to see, and focus is theirs.
		expect(revealed).toBe(false);
		expect((await names(page)).at(-1)).toBe('Zenith');
		expect(await count(page)).toMatch(/^121 projects/);
		expect((await focused(page)).label).not.toBe('Zenith');
		await opened.context.close();
	});

	it('keeps focus on the row that has it when newer ones would leave it out of a short list', async () => {
		const rows = Array.from(
			{ length: 6 },
			(_, index): Row => [`Acme ${index}`, 'Acme', index + 1, [0]]
		);
		const opened = await hubOf([...rows, ['Site', 'Birch', 40, [0]]]);
		const { page } = opened;
		await hub(page).locator('a[data-project]', { hasText: 'Acme 5' }).focus();
		const read = (...more: Row[]) =>
			page.evaluate(
				(rows) => {
					const { held } = globalThis as unknown as { held: Held };
					held.rows = rows;
					held.hear({ command: 'document-create', success: true, mutation: true });
				},
				[...rows, ...more].map(project)
			);
		await read(['Site', 'Birch', 40, [0]], ['Newer', 'Acme', 0.1, [0]]);
		await expect.poll(() => names(page)).toContain('Newer');
		expect((await focused(page)).label).toBe('Acme 5');
		expect(await names(page)).toHaveLength(8);
		await opened.context.close();
	});

	it('leaves a group short once focus has gone from a last row nothing hid', async () => {
		const rows = Array.from(
			{ length: 6 },
			(_, index): Row => [`Acme ${index}`, 'Acme', index + 1, [0]]
		);
		const opened = await hubOf([...rows, ['Site', 'Birch', 40, [0]]]);
		const { page } = opened;
		const row = (name: string) => hub(page).locator('a[data-project]', { hasText: name });
		const read = (...more: Row[]) =>
			page.evaluate(
				(rows) => {
					const { held } = globalThis as unknown as { held: Held };
					held.rows = rows;
					held.hear({ command: 'document-create', success: true, mutation: true });
				},
				[...rows, ...more].map(project)
			);
		// All six are shown, and the last of them has focus as the hub is read again.
		await row('Acme 5').focus();
		await read(['Dock', 'Birch', 40, [0]]);
		await expect.poll(() => names(page)).toContain('Dock');
		await row('Acme 0').focus();
		await read(['Dock', 'Birch', 40, [0]], ['Newer', 'Acme', 0.1, [0]]);
		await expect.poll(() => names(page)).toContain('Newer');
		expect(await names(page)).toHaveLength(6);
		await hub(page).getByRole('button', { name: 'Show 2 more' }).waitFor();
		await opened.context.close();
	});

	it('gives the project just made focus wherever it stands, unless the person has begun another', async () => {
		const opened = await hubOf(
			Array.from({ length: 120 }, (_, index): Row => [`Project ${index}`, 'Acme', index, [0]])
		);
		const { page } = opened;
		await choose(page, 'arrange', 'By name');
		await expect.poll(() => names(page)).toHaveLength(100);
		expect(
			await hub(page).evaluate((element) => {
				const it = element as unknown as {
					host: { choices: object };
					reveal(made: object, choices: object, here: () => boolean): Promise<boolean>;
				};
				return it.reveal({ id: 'prj_119', customer: 'Acme' }, it.host.choices, () => true);
			})
		).toBe(true);
		expect((await focused(page)).label).toBe('Project 119');
		// What a search finds is shown whole in a plain list too.
		await search(page).fill('nothing');
		await expect.poll(() => names(page)).toEqual([]);
		await search(page).fill('project');
		await expect.poll(() => names(page)).toHaveLength(120);

		await section(page).getByRole('button', { name: 'New project' }).click();
		const name = section(page).getByRole('textbox', { name: 'Name', exact: true });
		await name.fill('Lantern');
		await page.evaluate(() => {
			(globalThis as unknown as { held: Held }).held.next = () =>
				new Promise((resolve) => setTimeout(resolve, 1_000));
		});
		await page.keyboard.press('Enter');
		await expect.poll(() => said(page)).toBe('Lantern created');
		await section(page).getByRole('button', { name: 'New project' }).click();
		await name.fill('Next');
		await page.waitForTimeout(1_500);
		expect((await focused(page)).tag).toBe('input');
		expect(await name.inputValue()).toBe('Next');
		await opened.context.close();
	});

	it('reads on when a call gives fewer than it asked for', async () => {
		const opened = await hubOf(TEAM, { closed: ['Falcon'] });
		expect(
			await section(opened.page).evaluate(async (element) => {
				const { held } = globalThis as unknown as { held: Held };
				Object.assign(held, { most: 3, hubReads: 0 });
				await (element as unknown as { read(): Promise<void> }).read();
				return held.hubReads;
			})
		).toBe(4);
		expect(await count(opened.page)).toBe('10 projects, 2 customers, 1 closed to you');
		await opened.context.close();
	});

	it('holds hundreds of projects', async () => {
		const many = Array.from(
			{ length: 400 },
			(_, index): Row => [`Project ${index}`, `Customer ${index % 40}`, index, [index % 4]]
		);
		const opened = await hubOf(many);
		const { page } = opened;
		expect(await groups(page)).toHaveLength(40);
		expect(await count(page)).toBe('400 projects, 40 customers');
		// The list scrolls inside the shell, which the window never scrolls away from.
		expect(
			await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)
		).toBe(0);
		await search(page).fill('project 399');
		await expect.poll(() => names(page)).toEqual(['Project 399']);
		await search(page).fill('');
		await choose(page, 'arrange', 'Latest work first');
		await expect.poll(() => names(page)).toHaveLength(100);
		await hub(page).locator('button.more', { hasText: 'Show 300 more' }).click();
		await expect.poll(() => names(page)).toHaveLength(400);
		expect((await focused(page)).label).toBe('Project 100');
		await opened.context.close();
	});

	it('says nothing of a page the person left while it was still loading, and shows it once they are back', async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		const chunk = /\/assets\/project-hub-[^/]+\.js$/;
		let arrive = () => {};
		const held = new Promise<void>((resolve) => {
			arrive = resolve;
		});
		await page.route(chunk, async (route) => {
			await held;
			await route.continue();
		});
		const asked = page.waitForRequest(chunk);
		const arrived = page.waitForResponse(chunk);
		await kernelCall(page, 'section-open', { section: 'projects' });
		await asked;
		await kernelCall(page, 'section-open', { section: 'documents' });
		await expect.poll(() => section(page).count()).toBe(0);
		arrive();
		await arrived;
		await settle(page);
		expect(opened.errors).toEqual([]);
		await kernelCall(page, 'section-open', { section: 'projects' });
		await section(page).getByText('No projects yet').waitFor();
		expect(await section(page).getByText('could not be read').count()).toBe(0);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('has no accessibility violation in any theme or density, nor under forced colors, and fits 320 px', async () => {
		const opened = await hubOf(
			[
				...TEAM,
				['ف'.repeat(80), 'مكتبة', 2, [0]],
				['W'.repeat(80), 'M'.repeat(80), 2, [0, 1, 2, 3], { purpose: 'P'.repeat(280) }],
			],
			{ closed: ['Falcon', 'W'.repeat(80), 'ف'.repeat(80)] }
		);
		const { page } = opened;
		for (const theme of ['light', 'dark', 'high-contrast'])
			for (const density of ['comfortable', 'compact']) {
				await kernelCall(page, 'appearance-set', { theme, density });
				await settle(page);
				expect(await axe(page), `${theme} ${density}`).toEqual([]);
			}
		await page.emulateMedia({ forcedColors: 'active' });
		await settle(page);
		expect(await axe(page), 'forced colors').toEqual([]);
		await page.setViewportSize({ width: 320, height: 640 });
		await settle(page);
		expect(await axe(page), '320 px').toEqual([]);
		const wide = await hub(page).evaluate((element) =>
			[...(element.shadowRoot?.querySelectorAll<HTMLElement>('*') ?? [])]
				.filter((node) => node.clientWidth > 0 && node.getBoundingClientRect().right > 321)
				.map((node) => `${node.localName}.${node.className}`)
		);
		expect(wide).toEqual([]);
		await opened.context.close();
	}, 60_000);
});
