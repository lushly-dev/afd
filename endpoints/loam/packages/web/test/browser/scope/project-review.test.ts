/**
 * What a project opens on, in Chromium (#5769; phase 2 specification, 7.7): where it stands in a few sentences, what
 * waits for the person, and each part it is made of with the work in it, which a person can put right from there.
 */

import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	agentCall,
	axe,
	type DeploymentSite,
	deploymentEntry,
	deploymentFile,
	focused,
	kernelCall,
	openShell,
	packApp,
	serveDeployment,
	setTheme,
	settle,
} from '../harness';

let browser: Browser;
let site: DeploymentSite;
/** The same with a copilot, which a project's home may ask. */
let copilot: DeploymentSite;
const POLL = { timeout: 15_000 };

beforeAll(async () => {
	browser = await chromium.launch();
	const notes = deploymentEntry('notes', await packApp('notes'));
	site = await serveDeployment({ config: deploymentFile(notes) });
	copilot = await serveDeployment({
		config: [
			'deployment_version = 4',
			'',
			notes,
			'',
			'[copilot]',
			'default = "scripted"',
			'',
			'[[copilot.providers]]',
			'id = "scripted"',
			'kind = "test"',
			'model = "script"',
			'',
		].join('\n'),
		sandbox: true,
	});
});
afterAll(async () => {
	await site?.close();
	await copilot?.close();
	await browser?.close();
});

const section = (page: Page) => page.locator('loam-main loam-projects-section');
const review = (page: Page) => section(page).locator('loam-project-review');
const story = (page: Page) => review(page).locator('[data-ref="story"]').textContent();
const said = (page: Page) => section(page).locator('.said').textContent();
const button = (page: Page, name: string | RegExp) => review(page).getByRole('button', { name });
/** Each part's row: its title and the words at the end of it. */
const rows = (page: Page) =>
	review(page)
		.locator('.part')
		.evaluateAll((all) =>
			all.map((row) =>
				['.title', '.word'].map((each) => row.querySelector(each)?.textContent ?? '').join(': ')
			)
		);
const part = (page: Page, title: string) =>
	review(page).locator('.part', { has: page.getByText(title, { exact: true }) });
/** The documents shown in a part's row while it is open. */
const work = (page: Page, title: string) =>
	review(page)
		.locator('.parts > li', { has: page.locator('.title', { hasText: title }) })
		.locator('.work a')
		.allTextContents();

/** What the page shows as focused: a Violet button keeps its own inside, which has no words. */
const held = (page: Page) =>
	review(page).evaluate((element) => {
		const at = element.shadowRoot?.activeElement;
		return at?.ariaLabel || (at?.textContent?.trim() ?? '');
	});

type Answer<T> = { success: boolean; data: T; error?: { code: string } };
type Part = { id: string; title: string; ready: boolean; onPage?: false };
const call = async <T>(page: Page, name: string, input: object): Promise<T> => {
	const answer = (await kernelCall(page, name, input)) as Answer<T>;
	expect(answer.success, `${name}: ${JSON.stringify(answer.error)}`).toBe(true);
	return answer.data;
};
const partsOf = async (page: Page) =>
	(await call<{ parts?: Part[] }>(page, 'project-get', { project: 'shop' })).parts ?? [];

/** A page of `title` in the project the person is in, in one of its parts or in none. */
const pageIn = async (page: Page, title: string, part?: string) =>
	(await call<{ document: { id: string } }>(page, 'document-create', {
		type: 'notes',
		title,
		...(part === undefined ? {} : { part }),
	})) as unknown as { document?: { id: string }; id?: string };

/** What the page's own calls of a command do; the tests' go to the kernel itself. */
interface Turned {
	/** Waits for {@link release}. */
	hold?: boolean;
	/** Fails, as one a server never answers does. */
	fail?: boolean;
	/** Asks for this too. */
	input?: object;
}
interface Home {
	kernel: Record<string, unknown>;
	turned?: Record<string, Turned>;
	held: Array<() => void>;
}
/** The calls that wait, which the page keeps when the home has gone. */
const heldOf = (page: Page) =>
	page.evaluate(() => (window as unknown as Pick<Home, 'held'>).held.length);
/** Have the page's calls of each command do so from here on, in place of what they did. */
const turn = (page: Page, turned: Record<string, Turned>) =>
	section(page).evaluate((element, turned) => {
		const home = element as unknown as Home;
		if (!home.turned) {
			const kernel = home.kernel as {
				call(name: string, input?: object, ...rest: unknown[]): Promise<unknown>;
				personCall(): typeof kernel.call;
			};
			const held: Home['held'] = [];
			(window as unknown as Pick<Home, 'held'>).held = held;
			const by =
				(call: typeof kernel.call): typeof kernel.call =>
				async (name, asked, ...rest) => {
					const { hold, fail, input } = home.turned?.[name] ?? {};
					if (hold) await new Promise<void>((resolve) => held.push(resolve));
					if (fail) return { success: false, error: { code: 'OFFLINE', message: 'No answer' } };
					return call(name, input ? { ...asked, ...input } : asked, ...rest);
				};
			const call = by(kernel.call);
			home.kernel = new Proxy(kernel as never, {
				get(target: Record<string | symbol, unknown>, key) {
					if (key === 'call') return call;
					if (key === 'personCall') return () => by(kernel.personCall());
					const value = target[key];
					return typeof value === 'function' ? value.bind(target) : value;
				},
			});
		}
		home.turned = turned;
	}, turned);
/** Let the calls that wait go on, or the first `count` of them, and answer how many there were. */
const release = (page: Page, count?: number) =>
	page.evaluate((count) => {
		const { held } = window as unknown as Pick<Home, 'held'>;
		const waiting = held.splice(0, count ?? held.length);
		for (const each of waiting) each();
		return waiting.length;
	}, count);

/** The home of a project of `titles`, the ready ones marked `!`. */
async function openHome(titles: string[], options: object = {}, at = site) {
	const opened = await openShell(browser, at.root, options);
	const { page } = opened;
	page.setDefaultTimeout(POLL.timeout);
	await call(page, 'project-create', { name: 'Shop', purpose: 'Sell more prints' });
	if (titles.length)
		await call(page, 'project-update', {
			project: 'shop',
			parts: titles.map((title) => ({
				title: title.replace('!', ''),
				ready: title.endsWith('!'),
			})),
		});
	await call(page, 'scope-set', { project: 'shop' });
	const ids = Object.fromEntries((await partsOf(page)).map(({ id, title }) => [title, id]));
	const home = async () => {
		await call(page, 'section-open', { section: 'projects' });
		await expect.poll(
			() =>
				section(page)
					.getAttribute('aria-busy')
					.catch(() => null),
			POLL
		);
		await expect.poll(() => story(page), POLL).not.toBe('');
		// Before the form opens, which takes the call it saves with then.
		await turn(page, {});
	};
	return { ...opened, ids, home };
}

describe('what a project opens on (#5769)', () => {
	it('says what it is for, where it stands, and which part each document is in', async () => {
		const { page, ids, home, errors, violations, context } = await openHome([
			'The idea!',
			'The poster',
			'The launch',
		]);
		await pageIn(page, 'Poster draft', ids['The poster']);
		await pageIn(page, 'Loose note');
		await home();
		expect(await section(page).locator('h1').textContent()).toBe('Shop');
		expect(await section(page).locator('.purpose').textContent()).toBe('Sell more prints');
		await expect
			.poll(() => story(page), POLL)
			.toBe(
				'Ready: the idea. You worked on the poster just now. Nothing to show yet for the launch.'
			);
		expect(await review(page).locator('.ring [role="img"]').getAttribute('aria-label')).toBe(
			'1 of 3 ready'
		);
		const shown = await rows(page);
		expect(shown[0]).toBe('The idea: Ready');
		expect(shown[1]).toBe('The poster: You, just now');
		expect(shown.slice(2)).toEqual(['The launch: Nothing to show yet', 'Everything else: 1']);
		// Its parts say what is in it, in place of the card of its documents.
		expect(await section(page).locator('#card-documents').count()).toBe(0);
		expect(await review(page).locator('[data-ref="needs"]').isVisible()).toBe(false);

		// A name in the sentence leads to its part, which opens there.
		await review(page).locator('.told', { hasText: 'the poster' }).click();
		await expect.poll(() => work(page, 'The poster')).toEqual(['Poster draft']);
		await expect.poll(() => held(page)).toContain('The poster');
		await part(page, 'Everything else').click();
		await expect.poll(() => work(page, 'Everything else')).toEqual(['Loose note']);
		await part(page, 'The poster').click();
		await expect.poll(() => work(page, 'The poster')).toEqual([]);

		// The latest work leads to it.
		await review(page).locator('[data-ref="lately"] a', { hasText: 'Poster draft' }).click();
		await expect
			.poll(() => new URL(page.url()).pathname)
			.toContain('/personal/p/shop/~/documents/');
		expect(errors).toEqual([]);
		expect(violations).toEqual([]);
		await context.close();
	});

	it('lists the parts of a project that has none, then renames, orders, adds and takes out from the keyboard', async () => {
		const { page, home, errors, context } = await openHome([]);
		await home();
		await expect.poll(() => story(page), POLL).toBe('No work to show yet.');
		// Its documents are read once the sentence shows.
		await expect.poll(() => section(page).locator('#card-documents').count(), POLL).toBe(1);
		await button(page, 'List its parts').click();
		const fields = review(page).locator('form input:not([type="checkbox"])');
		await expect.poll(async () => (await focused(page)).tag).toBe('input');
		await page.keyboard.type('The idea');
		await button(page, 'Add a part').click();
		await page.keyboard.type('The poster');
		// Left empty, it is no part.
		await button(page, 'Add a part').click();
		await page.keyboard.press('Enter');
		await expect
			.poll(() => rows(page), POLL)
			.toEqual(['The idea: Nothing to show yet', 'The poster: Nothing to show yet']);
		await expect.poll(() => said(page)).toBe('Saved the parts');
		await expect.poll(() => held(page)).toBe('Edit the parts');
		await expect.poll(() => section(page).locator('#card-documents').count(), POLL).toBe(0);
		const [idea, poster] = await partsOf(page);

		await page.keyboard.press('Enter');
		await expect.poll(() => fields.count()).toBe(2);
		await button(page, 'Move part 2 up').click();
		// At the top now, so the other way is what is left to press.
		await expect.poll(() => held(page)).toBe('Move part 1 down');
		expect(
			await fields.evaluateAll((all) => all.map((each) => (each as HTMLInputElement).value))
		).toEqual(['The poster', 'The idea']);
		await fields.nth(1).fill('The big idea');
		await review(page).getByRole('checkbox', { name: 'Ready' }).nth(1).check();
		await button(page, 'Add a part').click();
		await page.keyboard.type('The launch');
		await button(page, 'Save').click();
		await expect
			.poll(() => rows(page), POLL)
			.toEqual([
				'The poster: Nothing to show yet',
				'The big idea: Ready',
				'The launch: Nothing to show yet',
			]);
		const now = await partsOf(page);
		expect(now.slice(0, 2)).toEqual([poster, { ...idea, title: 'The big idea', ready: true }]);

		await button(page, 'Edit the parts').click();
		await button(page, 'Take out part 1').click();
		await expect.poll(async () => (await focused(page)).tag).toBe('input');
		// Escape leaves everything as it was.
		await page.keyboard.press('Escape');
		await expect.poll(() => held(page)).toBe('Edit the parts');
		expect(await rows(page)).toHaveLength(3);
		await button(page, 'Edit the parts').click();
		await button(page, 'Take out part 1').click();
		await button(page, 'Save').click();
		await expect
			.poll(() => rows(page), POLL)
			.toEqual(['The big idea: Ready', 'The launch: Nothing to show yet']);
		// Off the page it is still a folder of the project's, which a part of its name is again.
		expect((await partsOf(page)).find(({ id }) => id === poster?.id)).toEqual({
			...poster,
			onPage: false,
		});
		await button(page, 'Edit the parts').click();
		await button(page, 'Add a part').click();
		await page.keyboard.type('the poster');
		await page.keyboard.press('Enter');
		await expect
			.poll(() => rows(page), POLL)
			.toEqual([
				'The big idea: Ready',
				'The launch: Nothing to show yet',
				'The poster: Nothing to show yet',
			]);
		expect(await partsOf(page)).toHaveLength(3);
		// It keeps its own name and whether it is ready.
		expect((await partsOf(page)).at(-1)).toEqual(poster);
		expect(errors).toEqual([]);
		await context.close();
	});

	it('gives a folder of its name the place it has in the form, though the page showed no part', async () => {
		const { page, home, context } = await openHome([]);
		await call(page, 'project-update', {
			project: 'shop',
			parts: [
				{ title: 'Fonts', ready: true, onPage: false },
				{ title: 'Photos', onPage: false },
			],
		});
		await home();
		await button(page, 'List its parts').click();
		await expect.poll(async () => (await focused(page)).tag).toBe('input');
		await page.keyboard.type('New');
		await button(page, 'Add a part').click();
		await page.keyboard.type('fonts');
		await page.keyboard.press('Enter');
		await expect.poll(() => rows(page), POLL).toEqual(['New: Nothing to show yet', 'Fonts: Ready']);
		expect(await partsOf(page)).toHaveLength(3);
		await context.close();
	});

	/** Shop's form with a new part typed, saved, and waiting for the project's folders. */
	async function saving(titles: string[] = ['The idea']) {
		const opened = await openHome(titles);
		const { page, home } = opened;
		await home();
		await button(page, 'Edit the parts').click();
		await button(page, 'Add a part').click();
		await page.keyboard.type('The launch');
		await turn(page, { 'project-get': { hold: true } });
		await page.keyboard.press('Enter');
		await expect.poll(() => heldOf(page)).toBe(1);
		const parts = async (project: string) =>
			((await call<{ parts?: Part[] }>(page, 'project-get', { project })).parts ?? []).map(
				({ title }) => title
			);
		return { ...opened, parts };
	}
	const toasts = (page: Page) => page.locator('loam-toast');

	it('saves what was typed though the person has gone to the project’s documents by then', async () => {
		const { page, parts, errors, context } = await saving();
		await call(page, 'section-open', { section: 'documents' });
		await expect.poll(() => section(page).count(), POLL).toBe(0);
		expect(await release(page)).toBe(1);
		await expect.poll(() => parts('shop'), POLL).toEqual(['The idea', 'The launch']);
		await toasts(page).getByText('Shop: Saved the parts').waitFor();
		expect(errors).toEqual([]);
		await context.close();
	});

	it('says over the next page why a save was refused', async () => {
		const { page, parts, context } = await saving();
		await call(page, 'section-open', { section: 'documents' });
		await expect.poll(() => section(page).count(), POLL).toBe(0);
		await call(page, 'project-archive', { project: 'shop' });
		expect(await release(page)).toBe(1);
		await toasts(page).getByText('The project’s parts were not saved: ').waitFor();
		expect(await parts('shop')).toEqual(['The idea']);
		await context.close();
	});

	it('saves into its own project though another one was opened by then, and shows it nothing', async () => {
		const { page, parts, errors, context } = await saving();
		await call(page, 'project-create', { name: 'Other' });
		await call(page, 'scope-set', { project: 'other' });
		await turn(page, {});
		await expect.poll(() => section(page).locator('h1').textContent(), POLL).toBe('Other');
		expect(await release(page)).toBeGreaterThan(0);
		await expect.poll(() => parts('shop'), POLL).toEqual(['The idea', 'The launch']);
		await toasts(page).getByText('Shop: Saved the parts').waitFor();
		expect(await parts('other')).toEqual([]);
		expect(await rows(page)).toEqual([]);
		expect(errors).toEqual([]);
		await context.close();
	});

	it('gives a save up once somebody else is here, and tells them nothing', async () => {
		const { page, parts, context } = await saving();
		await call(page, 'auth-sign-in', {
			method: 'credentials',
			email: 'tom@example.com',
			password: 'x',
		});
		expect(await release(page)).toBeGreaterThan(0);
		await settle(page);
		expect(await parts('shop')).toEqual(['The idea']);
		expect(await toasts(page).count()).toBe(0);
		await context.close();
	});

	it('refuses a save while the folders cannot be read, and keeps what was typed', async () => {
		const { page, home, context } = await openHome(['The idea']);
		await call(page, 'project-update', {
			project: 'shop',
			parts: [{ title: 'Fonts', onPage: false }],
		});
		await home();
		await button(page, 'Edit the parts').click();
		await button(page, 'Add a part').click();
		await page.keyboard.type('Fonts');
		await turn(page, { 'project-get': { fail: true } });
		await page.keyboard.press('Enter');
		const form = review(page).locator('form');
		await expect.poll(() => form.locator('.failure').textContent(), POLL).toBe('Error: No answer.');
		expect(await form.locator('input:not([type="checkbox"])').last().inputValue()).toBe('Fonts');
		expect((await partsOf(page)).map(({ title }) => title)).toEqual(['The idea', 'Fonts']);
		// Once they can, the folder of that name is the part.
		await turn(page, {});
		await button(page, 'Save').click();
		await expect.poll(() => form.count(), POLL).toBe(0);
		expect(await partsOf(page)).toEqual([
			expect.objectContaining({ title: 'The idea' }),
			{ id: expect.any(String), title: 'Fonts', ready: false },
		]);
		await context.close();
	});

	it('saves a part taken out that somebody has removed meanwhile', async () => {
		const { page, ids, home, context } = await openHome(['The idea', 'The poster']);
		await home();
		await button(page, 'Edit the parts').click();
		await button(page, 'Take out part 1').click();
		await call(page, 'project-update', {
			project: 'shop',
			parts: [{ id: ids['The idea'], remove: true }],
		});
		await button(page, 'Save').click();
		await expect.poll(() => said(page), POLL).toBe('Saved the parts');
		await expect.poll(() => rows(page), POLL).toEqual(['The poster: Nothing to show yet']);
		expect(await review(page).locator('form').count()).toBe(0);
		await context.close();
	});

	it('keeps what a person types in the form while the project changes, and says why a save was refused', async () => {
		const { page, ids, home, context } = await openHome(['The idea', 'The poster']);
		await home();
		await button(page, 'Edit the parts').click();
		const fields = review(page).locator('form input:not([type="checkbox"])');
		await fields.nth(0).fill('');
		await button(page, 'Save').click();
		const failure = review(page).locator('form .failure');
		await expect.poll(() => failure.textContent()).toMatch(/^Error: A part needs a title\./);
		await fields.nth(0).fill('The thought');
		await call(page, 'project-update', {
			project: 'shop',
			purpose: 'Sell fewer prints',
			parts: [{ id: ids['The idea'], remove: true }],
		});
		await expect
			.poll(() => section(page).locator('.purpose').textContent(), POLL)
			.toBe('Sell fewer prints');
		expect(await fields.nth(0).inputValue()).toBe('The thought');
		await button(page, 'Save').click();
		await expect
			.poll(() => failure.textContent(), POLL)
			.toMatch(/^Error: The project has no such folder\./);
		expect(await fields.nth(0).inputValue()).toBe('The thought');
		// Closed, it shows what the project is now.
		await button(page, 'Cancel').click();
		await expect.poll(() => rows(page), POLL).toEqual(['The poster: Nothing to show yet']);
		await context.close();
	});

	it('marks a part ready and puts a document in another, with focus on what was pressed', async () => {
		const { page, ids, home, errors, context } = await openHome(['The idea', 'The poster']);
		await pageIn(page, 'Sketch', ids['The idea']);
		await home();
		await part(page, 'The idea').click();
		await button(page, 'Mark as ready').focus();
		await page.keyboard.press('Enter');
		await expect.poll(() => held(page), POLL).toBe('Not ready yet');
		expect((await rows(page))[0]).toBe('The idea: Ready');
		expect(await said(page)).toBe('Marked The idea as ready');

		await review(page).getByLabel('Part of Sketch').focus();
		await review(page).getByLabel('Part of Sketch').selectOption({ label: 'The poster' });
		// Where it went opens, so it is still in sight, and in reach.
		await expect.poll(() => work(page, 'The poster'), POLL).toEqual(['Sketch']);
		expect(await work(page, 'The idea')).toEqual([]);
		expect(await held(page)).toBe('Part of Sketch');
		expect(await said(page)).toBe('Put Sketch in The poster');
		await review(page).getByLabel('Part of Sketch').selectOption({ label: 'No part' });
		await expect.poll(() => work(page, 'Everything else'), POLL).toEqual(['Sketch']);
		expect(errors).toEqual([]);
		await context.close();
	});

	it('shows what waits for the person, with the part it is about, until they have seen it', async () => {
		const { page, ids, home, errors, context } = await openHome(['The idea!', 'The poster']);
		const made = await pageIn(page, 'Poster draft', ids['The poster']);
		const document = made.document?.id ?? made.id;
		await home();
		const {
			data: { id: project },
		} = (await kernelCall(page, 'project-get', { project: 'shop' })) as Answer<{ id: string }>;
		const scope = { workspace: 'personal', project };
		// One that only tells them something stays in the inbox.
		await agentCall(page, 'notification-push', { title: 'Backed up' });
		const pushed = (await agentCall(page, 'notification-push', {
			title: 'Look at the poster',
			link: { kind: 'document', document, scope },
		})) as Answer<{ notification: { id: string } }>;
		expect(pushed.success, JSON.stringify(pushed.error)).toBe(true);
		const needs = review(page).locator('[data-ref="needs"]');
		await expect
			.poll(() => needs.locator('a').allTextContents(), POLL)
			.toEqual(['Look at the poster']);
		expect(await needs.locator('p').textContent()).toBe('To look at · The poster');
		expect(await story(page)).toBe('Waiting for you: the poster. Ready: the idea.');
		expect((await rows(page))[1]).toBe('The poster: Needs you');
		const { id } = pushed.data.notification;
		expect(await needs.locator('a').getAttribute('href')).toBe(
			`${site.root}personal/p/shop/~/inbox/${id}`
		);
		await call(page, 'notification-read', { notification: id });
		await expect.poll(() => needs.isVisible(), POLL).toBe(false);
		await expect
			.poll(() => story(page))
			.toBe('Ready: the idea. You worked on the poster just now.');
		expect(errors).toEqual([]);
		await context.close();
	});

	it('makes both of two choices in a row, though the first is still on its way', async () => {
		const { page, ids, home, errors, context } = await openHome(['The idea', 'The poster', 'Film']);
		await pageIn(page, 'Sketch', ids['The idea']);
		await home();
		await part(page, 'The idea').click();
		await turn(page, { 'document-update': { hold: true } });
		const place = review(page).getByLabel('Part of Sketch');
		await place.selectOption({ label: 'The poster' });
		await place.selectOption({ label: 'Film' });
		// Nothing the page reads meanwhile takes the choice back.
		await call(page, 'project-update', { project: 'shop', purpose: 'Sell films' });
		await expect
			.poll(() => section(page).locator('.purpose').textContent(), POLL)
			.toBe('Sell films');
		expect(await place.inputValue()).toBe(ids.Film);
		// Nor does what the person opens.
		await part(page, 'The poster').click();
		await expect.poll(() => part(page, 'The poster').getAttribute('aria-expanded')).toBe('true');
		expect(await place.inputValue()).toBe(ids.Film);
		expect(await release(page)).toBe(2);
		await expect.poll(() => work(page, 'Film'), POLL).toEqual(['Sketch']);
		expect(await said(page)).toBe('Put Sketch in Film');
		// The last choice stays while it is on its way, though an earlier one was the same.
		for (const label of ['The poster', 'The idea', 'The poster'])
			await place.selectOption({ label });
		expect(await release(page, 2)).toBe(2);
		await expect.poll(() => said(page), POLL).toBe('Put Sketch in The idea');
		expect(await place.inputValue()).toBe(ids['The poster']);
		// Somebody takes out the part it goes to: it says where the document is, not the first of the rest.
		await call(page, 'project-update', {
			project: 'shop',
			parts: [
				{ id: ids['The poster'], remove: true },
				{ id: ids.Film, after: null },
			],
		});
		await expect.poll(() => rows(page), POLL).toHaveLength(2);
		expect(await place.inputValue()).toBe(ids['The idea']);
		expect(await release(page)).toBe(1);
		await expect.poll(() => review(page).locator('.failure').count(), POLL).toBe(1);
		expect(errors).toEqual([]);
		await context.close();
	});

	it('takes nothing more in the form while it is saved, and closes it though what follows cannot be read', async () => {
		const { page, home, context } = await openHome(['The idea', 'Film']);
		await home();
		await button(page, 'Edit the parts').click();
		const form = review(page).locator('form');
		await form.locator('input:not([type="checkbox"])').first().fill('The thought');
		await button(page, 'Add a part').click();
		await page.keyboard.type('The launch');
		await turn(page, { 'project-update': { hold: true }, 'project-review-get': { fail: true } });
		await page.keyboard.press('Enter');
		await expect.poll(() => form.evaluate((element) => (element as HTMLElement).inert)).toBe(true);
		await page.keyboard.type(' event');
		await page.keyboard.press('Enter');
		// Its folders are looked up first.
		await expect.poll(() => heldOf(page)).toBe(1);
		await settle(page);
		expect(await release(page)).toBe(1);
		// The change answered what the parts are now.
		await expect.poll(() => form.count(), POLL).toBe(0);
		expect((await rows(page)).map((row) => row.split(':')[0])).toEqual([
			'The thought',
			'Film',
			'The launch',
		]);
		expect((await partsOf(page)).map(({ title }) => title)).toEqual([
			'The thought',
			'Film',
			'The launch',
		]);
		await expect.poll(() => held(page)).toBe('Edit the parts');
		await context.close();
	});

	it('shows what a change did though what follows cannot be read, and says why each of two was refused', async () => {
		const { page, ids, home, context } = await openHome(['The idea', 'The poster']);
		await pageIn(page, 'Sketch', ids['The idea']);
		await home();
		await part(page, 'The idea').click();
		await turn(page, { 'project-review-get': { fail: true } });
		await review(page).getByLabel('Part of Sketch').selectOption({ label: 'The poster' });
		await expect.poll(() => work(page, 'The poster'), POLL).toEqual(['Sketch']);
		expect(await work(page, 'The idea')).toEqual([]);
		expect(await rows(page)).toEqual([
			'The idea: Nothing to show yet',
			'The poster: You, just now',
		]);
		// Its part taken out, it is among everything else.
		await button(page, 'Edit the parts').click();
		await button(page, 'Take out part 2').click();
		await button(page, 'Save').click();
		await expect
			.poll(() => rows(page), POLL)
			.toEqual(['The idea: Nothing to show yet', 'Everything else: 1']);
		await part(page, 'Everything else').click();
		await expect.poll(() => work(page, 'Everything else')).toEqual(['Sketch']);

		await turn(page, { 'project-update': { hold: true, fail: true } });
		await button(page, 'Mark as ready').click();
		await button(page, 'Edit the parts').click();
		const form = review(page).locator('form');
		await form.locator('input:not([type="checkbox"])').first().fill('The thought');
		await button(page, 'Save').click();
		await expect.poll(() => release(page).then((count) => count > 0)).toBe(true);
		await expect.poll(() => form.locator('.failure').textContent()).toBe('Error: No answer.');
		await expect
			.poll(() => review(page).locator('.failure').first().textContent())
			.toBe('Error: No answer.');
		await context.close();
	});

	it('says that there may be more when not every notice could be read', async () => {
		const { page, home, context } = await openHome(['The idea']);
		await home();
		const needs = review(page).locator('[data-ref="needs"]');
		expect(await needs.isVisible()).toBe(false);
		await turn(page, { 'notification-list': { fail: true } });
		await call(page, 'project-update', { project: 'shop', purpose: 'Sell films' });
		await expect
			.poll(() => needs.textContent(), POLL)
			.toBe('Needs youSome notices could not be read. The inbox may have more.');
		await turn(page, {});
		await call(page, 'project-update', { project: 'shop', purpose: 'Sell prints' });
		await expect.poll(() => needs.isVisible(), POLL).toBe(false);
		await context.close();
	});

	it('leaves the order and the parts of somebody else as they are when it saves a title', async () => {
		const { page, ids, home, errors, context } = await openHome(['The idea', 'The poster', 'Film']);
		await home();
		await button(page, 'Edit the parts').click();
		const fields = review(page).locator('form input:not([type="checkbox"])');
		await fields.nth(0).fill('The thought');
		await fields.nth(1).fill('The print');
		await fields.nth(2).fill('The film');
		await call(page, 'project-update', {
			project: 'shop',
			parts: [
				{ id: ids['The poster'], after: null },
				{ id: ids.Film, remove: true },
				{ title: 'The launch' },
			],
		});
		await button(page, 'Save').click();
		await expect
			.poll(() => rows(page), POLL)
			.toEqual([
				'The print: Nothing to show yet',
				'The thought: Nothing to show yet',
				'The launch: Nothing to show yet',
			]);
		expect(await said(page)).toBe(
			'Saved the parts. A part had been taken out meanwhile, so nothing of it changed'
		);
		expect(errors).toEqual([]);
		await context.close();
	});

	it('finds what waits however far down it is, and stays on a document that moves out of sight', async () => {
		const { page, ids, home, errors, context } = await openHome(['The idea', 'The poster']);
		const old = await pageIn(page, 'Old sketch', ids['The poster']);
		const early = await pageIn(page, 'Early idea', ids['The idea']);
		for (let at = 0; at < 12; at++) await pageIn(page, `Poster ${at}`, ids['The poster']);
		const { id: project } = await call<{ id: string }>(page, 'project-get', { project: 'shop' });
		const scope = { workspace: 'personal', project };
		await call(page, 'notification-push', {
			title: 'Look at the old sketch',
			link: { kind: 'document', document: old.document?.id ?? old.id, scope },
		});
		await home();
		// One notice a page: the first page is another's as often as not.
		await turn(page, { 'notification-list': { input: { limit: 1 } } });
		await call(page, 'notification-push', {
			title: 'Look at the notes',
			link: { kind: 'app', instance: 'notes', scope },
		});
		await expect
			.poll(() => story(page), POLL)
			.toBe(
				'Waiting for you: the poster. 1 more thing needs you. You worked on the idea just now.'
			);
		expect(await review(page).locator('[data-ref="needs"] a').allTextContents()).toEqual([
			'Look at the notes',
			'Look at the old sketch',
		]);
		expect((await rows(page))[1]).toBe('The poster: Needs you');

		await part(page, 'The idea').click();
		const place = review(page).getByLabel('Part of Early idea');
		await place.focus();
		await place.selectOption({ label: 'The poster' });
		// Twelve there are later than it.
		await expect.poll(() => work(page, 'The poster'), POLL).toHaveLength(12);
		expect(await work(page, 'The poster')).not.toContain('Early idea');
		await expect.poll(() => held(page)).toContain('The poster');
		expect(
			(
				await call<{ part: string }>(page, 'document-get', {
					document: early.document?.id ?? early.id,
				})
			).part
		).toBe(ids['The poster']);
		expect(errors).toEqual([]);
		await context.close();
	});

	it('offers nothing to change in an archived project', async () => {
		const { page, ids, home, context } = await openHome(['The idea!', 'The poster']);
		await pageIn(page, 'Poster draft', ids['The poster']);
		await call(page, 'project-archive', { project: 'shop' });
		await call(page, 'scope-set', { project: 'shop' });
		await home();
		await expect.poll(() => story(page)).toBe('Archived with 1 of 2 parts ready.');
		await part(page, 'The poster').click();
		await expect.poll(() => work(page, 'The poster')).toEqual(['Poster draft']);
		expect(await review(page).locator('violet-button, select').count()).toBe(0);
		await context.close();
	});

	it('shows nothing of one project on another', async () => {
		const { page, ids, home, context } = await openHome(['The idea', 'The poster']);
		await pageIn(page, 'Poster draft', ids['The poster']);
		await home();
		await part(page, 'The poster').click();
		await button(page, 'Edit the parts').click();
		await call(page, 'project-create', { name: 'Other' });
		await call(page, 'scope-set', { project: 'other' });
		await expect.poll(() => section(page).locator('h1').textContent()).toBe('Other');
		await expect.poll(() => story(page), POLL).toBe('No work to show yet.');
		expect(await review(page).textContent()).not.toMatch(/poster|idea/i);
		await call(page, 'scope-set', { project: 'shop' });
		await expect.poll(() => rows(page), POLL).toHaveLength(2);
		// Neither the form nor the part it had open.
		expect(await review(page).locator('form').count()).toBe(0);
		expect(await review(page).locator('[aria-expanded="true"]').count()).toBe(0);
		await context.close();
	});

	it('puts a request in the copilot’s box for the person to send, over nothing they are writing', async () => {
		const { page, home, errors, context } = await openHome(['The idea'], {}, copilot);
		await home();
		await part(page, 'The idea').click();
		const box = page.locator('loam-copilot-panel textarea');
		await button(page, 'Ask the copilot to start it').click();
		await expect
			.poll(() => box.inputValue().catch(() => ''), POLL)
			.toMatch(/^Start “The idea” in this project\./);
		await expect.poll(async () => (await focused(page)).tag, POLL).toBe('textarea');
		// Nothing was sent.
		expect(await page.locator('loam-copilot-panel violet-message').count()).toBe(0);
		await box.fill('Half a thought');
		await button(page, 'Ask the copilot to start it').click();
		await expect
			.poll(() => review(page).locator('.failure').first().textContent(), POLL)
			.toBe('You have a message half written: send it or clear it, then ask again');
		expect(await box.inputValue()).toBe('Half a thought');
		expect(errors).toEqual([]);
		await context.close();
	});

	it('starts a new conversation for a request about another project than the one the last was in', async () => {
		const { page, home, errors, context } = await openHome(['The idea'], {}, copilot);
		await home();
		await part(page, 'The idea').click();
		const box = page.locator('loam-copilot-panel textarea');
		const messages = page.locator('loam-copilot-panel violet-message');
		const ask = async () => {
			await button(page, 'Ask the copilot to start it').click();
			await expect.poll(() => box.inputValue().catch(() => ''), POLL).toMatch(/^Start “/);
		};
		const send = async () => {
			await box.press('Enter');
			await expect.poll(() => messages.count(), POLL).toBe(2);
		};
		await ask();
		await send();
		// The next one about the same project goes on in it.
		await ask();
		expect(await messages.count()).toBe(2);
		await box.fill('');
		await call(page, 'project-create', { name: 'Other' });
		await call(page, 'project-update', {
			project: 'other',
			parts: [{ title: 'The mark' }],
		});
		await call(page, 'scope-set', { project: 'other' });
		await expect.poll(() => rows(page), POLL).toEqual(['The mark: Nothing to show yet']);
		await part(page, 'The mark').click();
		// One half written is for the conversation it is in, which stays, as one the copilot is still at work in does.
		await box.fill('Half a thought');
		await expect
			.poll(async () => {
				await button(page, 'Ask the copilot to start it').click();
				return review(page).locator('.failure').first().textContent();
			}, POLL)
			.toBe('You have a message half written: send it or clear it, then ask again');
		expect(await messages.count()).toBe(2);
		await box.fill('');
		await ask();
		expect(await messages.count()).toBe(0);
		await send();
		const { sessions } = await call<{ sessions: Array<{ scope: { project?: string } }> }>(
			page,
			'copilot-session-list',
			{}
		);
		const other = await call<{ id: string }>(page, 'project-get', { project: 'other' });
		const shop = await call<{ id: string }>(page, 'project-get', { project: 'shop' });
		expect(sessions.map(({ scope }) => scope.project).sort()).toEqual([other.id, shop.id].sort());
		expect(errors).toEqual([]);
		await context.close();
	});

	it('says nothing of a project the person left while it was still loading, and shows it once they are back', async () => {
		const { page, home, errors, context } = await openHome(['The poster']);
		const chunk = /\/assets\/project-review-(?!rows)[^/]+\.js$/;
		let arrive = () => {};
		const waits = new Promise<void>((resolve) => {
			arrive = resolve;
		});
		await page.route(chunk, async (route) => {
			await waits;
			await route.continue();
		});
		const asked = page.waitForRequest(chunk);
		const arrived = page.waitForResponse(chunk);
		await call(page, 'section-open', { section: 'projects' });
		await asked;
		await call(page, 'section-open', { section: 'documents' });
		await expect.poll(() => section(page).count()).toBe(0);
		arrive();
		await arrived;
		await settle(page);
		expect(errors).toEqual([]);
		await home();
		await part(page, 'The poster').waitFor();
		expect(await section(page).getByText('could not be read').count()).toBe(0);
		expect(errors).toEqual([]);
		await context.close();
	});

	it('has no accessibility violation in any theme, in forced colors, or at 320 CSS px', async () => {
		const { page, ids, home, context } = await openHome([
			'The idea!',
			'The poster',
			'x'.repeat(80),
		]);
		await pageIn(page, 'Poster draft', ids['The poster']);
		await pageIn(page, 'y'.repeat(120));
		const { id: project } = await call<{ id: string }>(page, 'project-get', { project: 'shop' });
		await call(page, 'notification-push', {
			title: 'Look at the project',
			link: { kind: 'app', instance: 'notes', scope: { workspace: 'personal', project } },
		});
		await home();
		await expect.poll(() => story(page), POLL).toMatch(/^1 thing needs you\. Ready: the idea\./);
		await part(page, 'The poster').click();
		await part(page, 'Everything else').click();
		await expect.poll(() => work(page, 'Everything else')).toHaveLength(1);
		for (const theme of ['light', 'dark', 'high-contrast'] as const) {
			await setTheme(page, theme);
			expect(await axe(page), theme).toEqual([]);
		}
		await button(page, 'Edit the parts').click();
		await settle(page);
		expect(await axe(page), 'the form').toEqual([]);
		await button(page, 'Cancel').click();
		await page.emulateMedia({ forcedColors: 'active' });
		await settle(page);
		expect(await axe(page), 'forced colors').toEqual([]);
		await page.emulateMedia({ forcedColors: 'none' });
		await page.setViewportSize({ width: 320, height: 800 });
		await settle(page);
		expect(await axe(page), 'narrow').toEqual([]);
		// Nothing is wider than the page it is on.
		const over = () =>
			page.locator('loam-main').evaluate((element) => element.scrollWidth - element.clientWidth);
		expect(await over()).toBeLessThanOrEqual(0);
		await button(page, 'Edit the parts').click();
		await settle(page);
		expect(await over()).toBeLessThanOrEqual(0);
		await context.close();
	}, 60_000);
});
