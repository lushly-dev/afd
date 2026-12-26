/**
 * Moving a document by hand while something else changes, in Chromium (documents specification, 8.1; D265). It goes only
 * where the person last chose, nothing of theirs shows to the next person, and what is said is what happened: with a
 * second search, project, person or mover in between, and with an Undo pressed after any of them.
 */

import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
	agentCall,
	type DeploymentSite,
	deploymentEntry,
	deploymentFile,
	focused,
	launchForDevHost,
	openShell,
	packApp,
	providerDeployment,
	serveDeployment,
	settle,
	surfacesIdle,
} from '../harness';
import {
	ask,
	askShown,
	call,
	chosen,
	dialog,
	field,
	holdCalls,
	moveTo,
	offered,
	openAtlas,
	POLL,
	placeOf,
	refusal,
	refuse,
	role,
	signIn,
	tab,
	toast,
	undoOf,
} from './move-support';
import { editorIdle, open, settledAxe } from './support';

let browser: Browser;
let site: DeploymentSite;

beforeAll(async () => {
	browser = await chromium.launch();
	site = await serveDeployment({
		config: deploymentFile(deploymentEntry('notes', await packApp('notes', 'anywhere'))),
	});
});
afterAll(async () => {
	await site?.close();
	await browser?.close();
});

const MANY = [['Atlas'], ['Beacon'], ['Cellar'], ['Dune']] as const;
const move = (page: Page, document: string, project: string | null | undefined) =>
	agentCall(page, 'document-move', { document, project });
/** What the page shows a while later, for what must not come. */
const later = async (page: Page) => {
	await page.waitForTimeout(400);
	// A toast's words are in its shadow tree, so its `textContent` is always empty.
	return page
		.locator('loam-toast')
		.evaluateAll((toasts) => toasts.map((each) => each.shadowRoot?.textContent).join(' '));
};

it('moves it to the row the arrows chose, from the list too', async () => {
	const { page, ids, context } = await openAtlas(browser, site.root, MANY);
	const first = ids.First as string;
	await askShown(page, first);
	for (let step = 0; step < 3; step++) await page.keyboard.press('ArrowDown');
	expect(await chosen(page)).toBe(ids.Dune);
	await page.keyboard.press('Tab');
	await expect.poll(() => role(page), POLL).toBe('listbox');
	await page.keyboard.press('Enter');
	await toast(page, 'First moved to Dune').waitFor();
	expect(await placeOf(page, first)).toBe(ids.Dune);
	await context.close();
});

it('chooses with the first Enter in a list where nothing is chosen, and moves with the next', async () => {
	const { page, ids, context } = await openAtlas(browser, site.root, MANY);
	const first = ids.First as string;
	await askShown(page, first);
	await page.keyboard.press('Tab');
	await expect.poll(() => role(page), POLL).toBe('listbox');
	await page.keyboard.press('Enter');
	await expect.poll(() => chosen(page), POLL).toBe(ids.Beacon);
	await page.waitForTimeout(300);
	expect(await placeOf(page, first)).toBe(ids.Atlas);
	await page.keyboard.press('Enter');
	await toast(page, 'First moved to Beacon').waitFor();
	await context.close();
});

it('chooses nothing in place of a project that has gone, so a second Enter moves nothing', async () => {
	const { page, ids, context } = await openAtlas(browser, site.root, [
		['Atlas'],
		['Shop autumn'],
		['Shop winter'],
	]);
	const first = ids.First as string;
	await askShown(page, first);
	await page.keyboard.type('shop');
	await expect.poll(() => chosen(page), POLL).toBe(ids['Shop autumn']);
	await page.keyboard.press('ArrowDown');
	expect(await chosen(page)).toBe(ids['Shop winter']);
	await call(page, 'project-archive', { project: 'shop-winter' });
	await page.keyboard.press('Enter');
	await expect.poll(() => refusal(page), POLL).toContain('Shop winter is archived');
	expect(await offered(page)).toEqual(['Shop autumn']);
	expect(await chosen(page)).toBe('');
	await page.keyboard.press('Enter');
	await expect.poll(() => refusal(page), POLL).toBe('Choose a project first.');
	expect(await placeOf(page, first)).toBe(ids.Atlas);
	await context.close();
});

it.each<[string, (page: Page) => Promise<void>]>([
	['a press', (page) => dialog(page).locator('violet-option', { hasText: 'winter' }).click()],
	[
		'Space',
		async (page) => {
			await page.keyboard.press('Tab');
			await expect.poll(() => role(page), POLL).toBe('listbox');
			await page.keyboard.press('Space');
		},
	],
])('keeps a row chosen by %s, though the search had chosen it already', async (_, choose) => {
	const shops = [['Atlas'], ['Shop autumn'], ['Shop winter']] as const;
	const { page, ids, context } = await openAtlas(browser, site.root, shops);
	const winter = ids['Shop winter'] as string;
	await askShown(page, ids.First as string);
	await field(page).fill('winter');
	await expect.poll(() => chosen(page), POLL).toBe(winter);
	await choose(page);
	await field(page).fill('shop');
	await expect.poll(() => offered(page), POLL).toEqual(['Shop autumn', 'Shop winter']);
	await expect.poll(() => chosen(page), POLL).toBe(winter);
	await dialog(page).getByRole('button', { name: 'Move' }).click();
	await toast(page, 'First moved to Shop winter').waitFor();
	expect(await placeOf(page, ids.First as string)).toBe(winter);
	await context.close();
});

it('takes a held Enter for one press', async () => {
	const { page, ids, context } = await openAtlas(browser, site.root, MANY);
	const moves = await refuse(page, 'document-move', 'SOMETHING_NEW');
	await askShown(page, ids.First as string);
	await page.keyboard.press('Tab');
	await expect.poll(() => role(page), POLL).toBe('listbox');
	await page.keyboard.down('Enter');
	await expect.poll(() => chosen(page), POLL).toBe(ids.Beacon);
	for (let held = 0; held < 3; held++) {
		await page.waitForTimeout(100);
		await page.keyboard.down('Enter');
	}
	await page.waitForTimeout(300);
	expect(await moves.times()).toBe(0);
	await page.keyboard.up('Enter');
	// In the field too, where the form would be sent again as soon as a refusal had been said.
	await field(page).focus();
	await page.keyboard.down('Enter');
	await expect.poll(moves.times, POLL).toBe(1);
	await expect.poll(() => refusal(page), POLL).toContain('could not be moved');
	await page.keyboard.down('Enter');
	await page.waitForTimeout(300);
	expect(await moves.times()).toBe(1);
	await page.keyboard.up('Enter');
	await context.close();
});

it('goes on saying that the projects could not be read, whatever is pressed', async () => {
	const { page, ids, context } = await openAtlas(browser, site.root, MANY);
	const words =
		'The projects could not be read. Type in the search to try again, or reload the page.';
	const reads = await refuse(page, 'project-list', 'STORE_FAILED', 'later');
	await askShown(page, ids.First as string);
	// Typed, and Enter at once: the read fails while Enter waits for it.
	await reads.start();
	await field(page).evaluate((input) => {
		(input as HTMLInputElement).value = 'dune';
		input.dispatchEvent(new InputEvent('input'));
		(input as HTMLInputElement).form?.requestSubmit();
	});
	await expect.poll(reads.times, POLL).toBe(1);
	await page.waitForTimeout(300);
	expect(await refusal(page)).toBe(words);
	await page.keyboard.press('Enter');
	await page.waitForTimeout(300);
	expect(await refusal(page)).toBe(words);
	await dialog(page).getByRole('button', { name: 'Move' }).click();
	await page.waitForTimeout(300);
	expect(await refusal(page)).toBe(words);
	await context.close();
});

it.each(['document-get', 'project-list'])(
	'opens for the document pressed last, though %s for the first is never answered',
	async (name) => {
		const { page, ids, errors, context } = await openAtlas(browser, site.root, MANY);
		const reads = await holdCalls(page, name);
		await ask(page, ids.First as string);
		await expect.poll(reads.waiting, POLL).toBe(1);
		await reads.drop();
		await ask(page, ids.Second as string);
		await expect.poll(reads.waiting, POLL).toBe(1);
		await reads.release(true);
		await expect.poll(() => dialog(page).isVisible(), POLL).toBe(true);
		expect(await dialog(page).getByRole('heading').allTextContents()).toEqual(['Move Second']);
		expect(errors).toEqual([]);
		await context.close();
	}
);

it('waits for every search begun, and goes by the last', async () => {
	const { page, ids, context } = await openAtlas(browser, site.root, MANY);
	const first = ids.First as string;
	const lists = await holdCalls(page, 'project-list');
	await ask(page, first);
	await expect.poll(lists.waiting, POLL).toBe(1);
	await lists.release();
	await expect.poll(() => dialog(page).isVisible(), POLL).toBe(true);
	await field(page).fill('cellar');
	await expect.poll(lists.waiting, POLL).toBe(1);
	await page.keyboard.press('Enter');
	await field(page).fill('dune');
	await expect.poll(lists.waiting, POLL).toBe(2);
	await lists.release();
	await page.waitForTimeout(300);
	expect(await placeOf(page, first)).toBe(ids.Atlas);
	expect(await dialog(page).isVisible()).toBe(true);
	await lists.release(true);
	await toast(page, 'First moved to Dune').waitFor();
	expect(await placeOf(page, first)).toBe(ids.Dune);
	await context.close();
});

it('moves nothing when it is called off before the move begins', async () => {
	const { page, ids, context } = await openAtlas(browser, site.root, MANY);
	const first = ids.First as string;
	const reads = await holdCalls(page, 'document-get');
	await ask(page, first);
	await expect.poll(reads.waiting, POLL).toBe(1);
	await reads.release();
	await expect.poll(() => dialog(page).isVisible(), POLL).toBe(true);
	await moveTo(page, 'Beacon');
	await expect.poll(reads.waiting, POLL).toBe(1);
	await page.keyboard.press('Escape');
	await reads.release(true);
	expect(await later(page)).not.toContain('First');
	expect(await placeOf(page, first)).toBe(ids.Atlas);
	await context.close();
});

it.each(['document-get', 'document-type-list', 'project-list'])(
	'opens nothing once the project or the person has changed, while %s runs',
	async (name) => {
		const { page, ids, errors, context } = await openAtlas(browser, site.root, MANY);
		const reads = await holdCalls(page, name);
		await ask(page, ids.First as string);
		await expect.poll(reads.waiting, POLL).toBe(1);
		await call(page, 'scope-set', { project: 'dune' });
		await reads.release();
		await page.waitForTimeout(300);
		expect(await dialog(page).count()).toBe(0);

		await ask(page, ids.First as string);
		await expect.poll(reads.waiting, POLL).toBe(1);
		await signIn(page, 'ben');
		await reads.release(true);
		expect(await later(page)).not.toContain('First');
		expect(await dialog(page).count()).toBe(0);
		expect(errors).toEqual([]);
		await context.close();
	}
);

it('opens nothing for a press whose project or person has gone by the time its code comes', async () => {
	for (const leave of [
		(page: Page) => call(page, 'scope-set', { project: 'dune' }),
		(page: Page) => signIn(page, 'ben'),
	]) {
		const { page, ids, context } = await openAtlas(browser, site.root, MANY);
		let go = () => {};
		const held = new Promise<void>((resolve) => {
			go = resolve;
		});
		await page.route(/\/assets\/move-document-/, async (route) => {
			await held;
			await route.continue();
		});
		const asked = page.waitForRequest(/\/assets\/move-document-/);
		await ask(page, ids.First as string);
		await asked;
		await leave(page);
		go();
		expect(await later(page)).not.toContain('First');
		expect(await dialog(page).count()).toBe(0);
		await context.close();
	}
});

it('tells the next person nothing of a move that ends once the one who made it has gone', async () => {
	const { page, ids, context } = await openAtlas(browser, site.root, MANY, (page) =>
		signIn(page, 'ada')
	);
	const moves = await holdCalls(page, 'document-move', 'after');
	await askShown(page, ids.First as string);
	await moveTo(page, 'Beacon');
	await expect.poll(moves.waiting, POLL).toBe(1);
	await signIn(page, 'ben');
	await moves.release(true);
	expect(await later(page)).not.toMatch(/First|Beacon|Undo/);
	await context.close();
});

it('runs an Undo for a press alone, and takes it away with the person', async () => {
	const { page, ids, context } = await openAtlas(browser, site.root, MANY, (page) =>
		signIn(page, 'ada')
	);
	const first = ids.First as string;
	await askShown(page, first);
	await moveTo(page, 'Beacon');
	await undoOf(page, 'First moved to Beacon').waitFor();
	// A script in the page may click it, which undoes nothing.
	await undoOf(page, 'First moved to Beacon').evaluate((button) => {
		(button as HTMLButtonElement).click();
		button.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
	});
	await page.waitForTimeout(300);
	expect(await placeOf(page, first)).toBe(ids.Beacon);
	await undoOf(page, 'First moved to Beacon').waitFor();
	// The toast itself, since a sign-in closes every one: its own button goes, not only the toast from the page.
	const kept = await toast(page, 'First moved to Beacon').elementHandle();
	await signIn(page, 'ben');
	await expect
		.poll(() => kept?.evaluate((each) => each.shadowRoot?.querySelectorAll('.undo').length), POLL)
		.toBe(0);
	expect(await placeOf(page, first)).toBe(ids.Beacon);
	await context.close();
});

it('holds an Undo where nothing that has the toast can read or replace it', async () => {
	const { page, ids, context } = await openAtlas(browser, site.root, MANY);
	await askShown(page, ids.First as string);
	await moveTo(page, 'Beacon');
	await undoOf(page, 'First moved to Beacon').waitFor();
	const held = await toast(page, 'First moved to Beacon').evaluate((element) => {
		const names: string[] = [];
		for (let at = element; at && at !== HTMLElement.prototype; at = Object.getPrototypeOf(at))
			names.push(...Object.getOwnPropertyNames(at));
		return names.filter((name) => /undo|takeBack/i.test(name));
	});
	expect(held).toEqual([]);
	await context.close();
});

it('says first that a document in an archived project stays there, and names that project', async () => {
	const { page, ids, context } = await openAtlas(browser, site.root, MANY);
	const first = ids.First as string;
	const words =
		'First is in Atlas, which is archived, so it cannot be moved. Restore Atlas on the Projects page first.';
	// Archived once the dialog is open: said as the refusal, with no project left to choose. Asked from another project,
	// since the page leaves the one it is in when that is archived.
	await call(page, 'scope-set', { project: 'cellar' });
	await askShown(page, first);
	await page.keyboard.press('ArrowDown');
	await call(page, 'project-archive', { project: 'atlas' });
	await page.keyboard.press('Enter');
	await expect.poll(() => refusal(page), POLL).toBe(words);
	expect(await dialog(page).locator('form').isVisible()).toBe(false);
	await expect.poll(() => focused(page).then(({ label }) => label), POLL).toBe('Close');
	await page.keyboard.press('Enter');
	await expect.poll(() => dialog(page).count(), POLL).toBe(0);
	// Archived before, in that project: said before a choice is made.
	await call(page, 'scope-set', { project: 'atlas' });
	await askShown(page, first);
	expect(await dialog(page).locator('.note').textContent()).toBe(words);
	expect(await dialog(page).locator('form').isVisible()).toBe(false);
	expect(await settledAxe(page)).toEqual([]);
	expect(await placeOf(page, first)).toBe(ids.Atlas);
	await context.close();
});

it('names the project that is archived when an undo is refused', async () => {
	const { page, ids, context } = await openAtlas(browser, site.root, MANY);
	const first = ids.First as string;
	await askShown(page, first);
	await moveTo(page, 'Beacon');
	await undoOf(page, 'First moved to Beacon').waitFor();
	await call(page, 'project-archive', { project: 'beacon' });
	await undoOf(page, 'First moved to Beacon').click();
	await toast(
		page,
		'First was not moved back. It is in Beacon, which is archived, so it cannot be moved. Restore Beacon on the Projects page first.'
	).waitFor();
	expect(await placeOf(page, first)).toBe(ids.Beacon);
	await context.close();
});

it('names where the undo put it, though somebody moved it while the dialog was open', async () => {
	const { page, ids, context } = await openAtlas(browser, site.root, MANY);
	const first = ids.First as string;
	await askShown(page, first);
	await move(page, first, ids.Dune);
	await moveTo(page, 'Beacon');
	await undoOf(page, 'First moved to Beacon').click();
	await toast(page, 'First is back in Dune').waitFor();
	expect(await placeOf(page, first)).toBe(ids.Dune);
	await context.close();
});

it('says that it was already there when somebody else had moved it, with no Undo', async () => {
	const { page, ids, context } = await openAtlas(browser, site.root, MANY);
	const first = ids.First as string;
	await askShown(page, first);
	await move(page, first, ids.Beacon);
	await moveTo(page, 'Beacon');
	await toast(page, 'First was already in Beacon').waitFor();
	expect(await toast(page, 'moved to').count()).toBe(0);
	expect(await undoOf(page, 'already in').count()).toBe(0);
	await context.close();
});

it('puts nothing back once the document has been moved again', async () => {
	const { page, ids, context } = await openAtlas(browser, site.root, MANY);
	const first = ids.First as string;
	await askShown(page, first);
	await moveTo(page, 'Beacon');
	await undoOf(page, 'First moved to Beacon').waitFor();
	await move(page, first, ids.Cellar);
	await undoOf(page, 'First moved to Beacon').click();
	await toast(
		page,
		'First was not moved back, because it has been moved again and is in Cellar. To move it, use its menu.'
	).waitFor();
	expect(await placeOf(page, first)).toBe(ids.Cellar);
	await context.close();
});

it('puts nothing back once it has been moved again, though it is where this move put it', async () => {
	const { page, ids, context } = await openAtlas(browser, site.root, MANY);
	const first = ids.First as string;
	await askShown(page, first);
	await moveTo(page, 'Beacon');
	await undoOf(page, 'First moved to Beacon').waitFor();
	await move(page, first, ids.Cellar);
	await move(page, first, ids.Beacon);
	await undoOf(page, 'First moved to Beacon').click();
	await toast(
		page,
		'First was not moved back, because it has been moved again and is in Beacon.'
	).waitFor();
	expect(await placeOf(page, first)).toBe(ids.Beacon);
	await context.close();
});

it('puts back a document that was edited since, with its words', async () => {
	const { page, ids, context } = await openAtlas(browser, site.root, MANY);
	const first = ids.First as string;
	await askShown(page, first);
	await moveTo(page, 'Beacon');
	await undoOf(page, 'First moved to Beacon').waitFor();
	await call(page, 'scope-set', { project: 'beacon' });
	await call(page, 'notes-content-set', { document: first, text: 'Written in Beacon' });
	await call(page, 'document-rename', { document: first, title: 'Renamed' });
	await undoOf(page, 'First moved to Beacon').click();
	await toast(page, 'Renamed is back in Atlas').waitFor();
	expect(await placeOf(page, first)).toBe(ids.Atlas);
	await call(page, 'scope-set', { project: 'atlas' });
	expect(await call(page, 'notes-content-get', { document: first })).toMatchObject({
		text: 'Written in Beacon',
	});
	await context.close();
});

it('says why a document that is closed to the person now is not moved back', async () => {
	// Only with a provider can a person leave a project they are in.
	const password = 'correct horse battery staple';
	const team = await serveDeployment({
		config: providerDeployment(
			['password'],
			deploymentEntry('notes', await packApp('notes', 'anywhere'))
		),
		authHost: {
			organization: { slug: 'acme', name: 'Acme' },
			methods: ['password'],
			people: [
				{ email: 'olu@example.com', name: 'Olu', role: 'owner', password },
				{ email: 'dee@example.com', name: 'Dee', role: 'member', password },
			],
		},
	});
	const secure = await launchForDevHost({ spki: team.spki as string });
	const { page, ids } = await openAtlas(secure, team.root, MANY, async (page) => {
		await call(page, 'auth-sign-in', { method: 'credentials', email: 'olu@example.com', password });
		await page.waitForFunction(() => {
			const shell = document.querySelector('loam-shell') as unknown as Record<string, unknown>;
			return shell.account !== '' && Boolean(shell.apps);
		});
		await settle(page);
	});
	await askShown(page, ids.First as string);
	await moveTo(page, 'Beacon');
	await undoOf(page, 'First moved to Beacon').waitFor();
	const members = [team.authHost?.people['dee@example.com'] as string];
	await call(page, 'project-update', {
		project: 'beacon',
		access: { mode: 'restricted', members },
	});
	await undoOf(page, 'First moved to Beacon').click();
	await toast(
		page,
		'First was not moved back. It was deleted, or is no longer open to you. Look for it on the Documents page.'
	).waitFor();
	await secure.close();
	await team.close();
});

it('says a refusal in a toast when the dialog was closed before it came', async () => {
	const { page, ids, context } = await openAtlas(browser, site.root, MANY);
	const first = ids.First as string;
	const moves = await holdCalls(page, 'document-move', 'after');
	await askShown(page, first);
	await dialog(page).locator('violet-option', { hasText: 'Beacon' }).click();
	await call(page, 'project-archive', { project: 'beacon' });
	await page.keyboard.press('Enter');
	await expect.poll(moves.waiting, POLL).toBe(1);
	await page.keyboard.press('Escape');
	await expect.poll(() => dialog(page).count(), POLL).toBe(0);
	await moves.release(true);
	await toast(page, 'Beacon is archived, so nothing can be moved into it.').waitFor();
	expect(await placeOf(page, first)).toBe(ids.Atlas);
	await context.close();
});

it('gives a toast its Undo once what it waits behind has closed', async () => {
	const { page, ids, context } = await openAtlas(browser, site.root, MANY);
	const first = ids.First as string;
	const moves = await holdCalls(page, 'document-move', 'after');
	await askShown(page, first);
	await moveTo(page, 'Beacon');
	await expect.poll(moves.waiting, POLL).toBe(1);
	await page.keyboard.press('Escape');
	await expect.poll(() => dialog(page).count(), POLL).toBe(0);
	await call(page, 'palette-open');
	const palette = page.locator('loam-palette dialog');
	await expect.poll(() => palette.isVisible(), POLL).toBe(true);
	await moves.release(true);
	await page.waitForTimeout(500);
	expect(await page.locator('loam-toast').count()).toBe(0);
	await page.keyboard.press('Escape');
	await expect.poll(() => palette.isVisible(), POLL).toBe(false);
	await undoOf(page, 'First moved to Beacon').click();
	await toast(page, 'First is back in Atlas').waitFor();
	expect(await placeOf(page, first)).toBe(ids.Atlas);
	await context.close();
});

it('sends the person to Settings for an app that is an experiment of theirs to turn on', async () => {
	const trial = await mkdtemp(join(tmpdir(), 'loam-move-trial-'));
	await cp(await packApp('notes', 'anywhere'), trial, { recursive: true });
	const path = join(trial, 'app-manifest.json');
	const manifest = JSON.parse(await readFile(path, 'utf8'));
	manifest.manifest_version = 2;
	manifest.app = { ...manifest.app, requires_experiment: 'notes.beta' };
	manifest.ui.experiments = [
		{ id: 'beta', title: 'Beta', changes: 'Shows it.', ends: '2027-03-01', stage: 'visible' },
	];
	await writeFile(path, JSON.stringify(manifest));
	const gated = await serveDeployment({ config: deploymentFile(deploymentEntry('notes', trial)) });
	const experiment = { experiment: 'notes.beta', audience: 'person' };
	const { page, ids, context } = await openAtlas(browser, gated.root, MANY, (page) =>
		call(page, 'experiment-enable', experiment)
	);
	const words =
		'First cannot be moved, because the app it is made with is an experiment that is off for you. Turn it on in Settings, Experiments first.';
	// Off once the dialog is open, and then before.
	await askShown(page, ids.First as string);
	await page.keyboard.press('ArrowDown');
	await call(page, 'experiment-disable', experiment);
	await page.keyboard.press('Enter');
	await expect.poll(() => refusal(page), POLL).toBe(words);
	await page.keyboard.press('Escape');
	await expect.poll(() => dialog(page).count(), POLL).toBe(0);
	await askShown(page, ids.First as string);
	expect(await dialog(page).locator('.note').textContent()).toBe(words);
	await context.close();
	await gated.close();
	await rm(trial, { recursive: true, force: true });
});

it('says in plain words why a document in the trash is not moved back', async () => {
	const { page, ids, context } = await openAtlas(browser, site.root, MANY);
	const first = ids.First as string;
	await askShown(page, first);
	await moveTo(page, 'Beacon');
	await undoOf(page, 'First moved to Beacon').waitFor();
	await agentCall(page, 'document-trash', { document: first });
	await undoOf(page, 'First moved to Beacon').click();
	const said = toast(page, 'First was not moved back. It is in the trash.');
	await said.waitFor();
	// The property: its attribute is written a moment after the words show.
	const words = await said.evaluate((each) => (each as unknown as { message: string }).message);
	expect(words).toContain('Restore it from Trash on the Documents page');
	expect(words).not.toMatch(/document-|doc_|\{/);
	await context.close();
});

it.each([
	['PROJECT_NOT_FOUND', 'Beacon is no longer open to you. Choose another project, or ask'],
	['SCOPE_PROJECT_REQUIRED', 'is not used in Beacon. Choose another project, or ask an owner'],
	['DOCUMENT_TYPE_UNAVAILABLE', 'Ask an owner of the workspace to turn it on'],
	['DOCUMENT_NOT_FOUND', 'First was deleted, or is no longer open to you'],
	['SOMETHING_NEW', 'First could not be moved (SOMETHING_NEW). Try again'],
])('says %s in words for a person', async (code, words) => {
	const { page, ids, context } = await openAtlas(browser, site.root, MANY);
	await refuse(page, 'document-move', code);
	await askShown(page, ids.First as string);
	await moveTo(page, 'Beacon');
	await expect.poll(() => refusal(page), POLL).toContain(words);
	expect(await refusal(page)).not.toMatch(/scope-set|Said no/);
	await context.close();
});

it('says that the app is off, and not that there is no way back, when it knows no type', async () => {
	const { page, ids, context } = await openAtlas(browser, site.root, MANY);
	await call(page, 'scope-set', { project: null });
	const { id } = await call<{ id: string }>(page, 'document-create', {
		type: 'notes',
		title: 'Loose',
	});
	const note = dialog(page).locator('.note');
	await refuse(page, 'document-type-list', 'STORE_FAILED');
	await askShown(page, id);
	expect(await note.textContent()).toBe(
		'It is in no project now. Once you move it into one, you may not be able to move it back out.'
	);
	await page.keyboard.press('Escape');
	await expect.poll(() => dialog(page).count(), POLL).toBe(0);
	await page.reload();
	await page.waitForFunction(() => document.documentElement.dataset.loamHost === 'web');
	await page.evaluate(
		() => (document.querySelector('loam-shell') as unknown as { ready: Promise<void> }).ready
	);
	await surfacesIdle(page);
	await call(page, 'workspace-app-set', { instance: 'notes', enabled: false });
	await askShown(page, id);
	expect(await note.textContent()).toBe(
		'Loose cannot be moved, because the app it is made with is not on here. Ask an owner of the workspace to turn it on.'
	);
	expect(await dialog(page).locator('form').isVisible()).toBe(false);
	expect(ids.Atlas).toBeTruthy();
	await context.close();
});

it('says that there are more projects than it shows, from the first it leaves out', async () => {
	const { page, context } = await openShell(browser, site.root);
	page.setDefaultTimeout(POLL.timeout);
	await surfacesIdle(page);
	const { id } = await call<{ id: string }>(page, 'document-create', {
		type: 'notes',
		title: 'Loose',
	});
	const make = (from: number, to: number) =>
		page.evaluate(
			async ([first, last]) => {
				const { kernel } = document.querySelector('loam-shell') as unknown as {
					kernel: { call(name: string, input: object): Promise<unknown> };
				};
				for (let each = first; each < last; each++)
					await kernel.call('project-create', { name: `P ${String(each).padStart(3, '0')}` });
			},
			[from, to] as const
		);
	const found = dialog(page).locator('[role="status"]');
	const shown = async (document: string, words: string) => {
		await askShown(page, document);
		expect(await dialog(page).locator('violet-option').count()).toBe(100);
		expect(await found.textContent()).toBe(words);
		await page.keyboard.press('Escape');
		await expect.poll(() => dialog(page).count(), POLL).toBe(0);
	};
	const more = 'Showing the first 100. Search to find the others.';
	await make(0, 100);
	await shown(id, '');
	await make(100, 101);
	await shown(id, more);
	// In the last of the 101, which is not one to find: the other 100 all show.
	const inside = await call<{ id: string }>(page, 'document-create', {
		type: 'notes',
		title: 'Inside',
		project: 'p-100',
	});
	await shown(inside.id, '');
	await make(101, 102);
	await shown(inside.id, more);
	await context.close();
}, 120_000);

it('says that no list shows while a search finds none', async () => {
	const { page, ids, context } = await openAtlas(browser, site.root, MANY);
	await askShown(page, ids.First as string);
	expect(await field(page).getAttribute('aria-expanded')).toBe('true');
	await field(page).fill('nobody');
	await expect.poll(() => field(page).getAttribute('aria-expanded'), POLL).toBe('false');
	expect(await dialog(page).locator('violet-listbox').isVisible()).toBe(false);
	expect(await settledAxe(page)).toEqual([]);
	await context.close();
});

it('gives focus to the tab when its menu was opened by the mouse, and the move is called off', async () => {
	const { page, ids, context } = await openAtlas(browser, site.root, MANY);
	await open(page, ids.First as string, { preview: false });
	await editorIdle(page);
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	expect((await focused(page)).tag).toBe('body');
	await askShown(page, ids.First as string);
	await dialog(page).getByRole('button', { name: 'Cancel' }).click();
	await expect.poll(() => role(page), POLL).toBe('tab');
	expect(await tab(page).textContent()).toContain('First');
	await context.close();
});

it('wraps long names in a narrow window, in the one list that scrolls', async () => {
	const long = 'A very long project name '.repeat(2);
	const { page, ids, context } = await openAtlas(browser, site.root, [
		['Atlas'],
		[`${long}one`, 'Harbor Ceramics '.repeat(4).trim()],
		[`${long}two`],
		...Array.from({ length: 12 }, (_, at) => [`Other ${at}`] as const),
	]);
	await page.setViewportSize({ width: 340, height: 640 });
	await askShown(page, ids.First as string);
	const measured = await dialog(page).evaluate((box) => {
		const cut: string[] = [];
		for (const option of box.querySelectorAll('violet-option'))
			for (const part of option.shadowRoot?.querySelectorAll(
				'[part="label"], [part="description"]'
			) ?? [])
				if (part.scrollWidth > part.clientWidth + 1) cut.push(option.textContent ?? '');
		const list = box.querySelector('violet-listbox') as HTMLElement;
		const control = list.shadowRoot?.querySelector('[part="control"]') as HTMLElement;
		return {
			cut,
			wide: box.scrollWidth > box.clientWidth,
			listScrolls: control.scrollHeight > control.clientHeight,
			hostScrolls: list.scrollHeight > list.clientHeight + 1,
			tall: control.clientHeight <= window.innerHeight * 0.4 + 1,
		};
	});
	expect(measured).toEqual({
		cut: [],
		wide: false,
		listScrolls: true,
		hostScrolls: false,
		tall: true,
	});
	await context.close();
});
