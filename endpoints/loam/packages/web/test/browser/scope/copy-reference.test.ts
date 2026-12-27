/**
 * "Copy for an agent" in Chromium (D262): from a project's home, one of its parts, a document's tab and the palette, the
 * clipboard holds one line that says what it is, and the call in it finds that very thing for an agent. Each reads what it
 * copies in the press, whoever and whatever has changed since the page showed it.
 */

import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { editorIdle } from '../documents/support';
import {
	agentCall,
	type DeploymentSite,
	deploymentEntry,
	deploymentFile,
	focused,
	kernelCall,
	openShell,
	packApp,
	serveDeployment,
} from '../harness';

let browser: Browser;
let site: DeploymentSite;
const POLL = { timeout: 15_000 };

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

type Answer<T> = { success: boolean; data: T };
const call = async <T>(page: Page, name: string, input: object): Promise<T> => {
	const answer = (await kernelCall(page, name, input)) as Answer<T>;
	expect(answer.success, name).toBe(true);
	return answer.data;
};
const copied = (page: Page) => page.evaluate(() => navigator.clipboard.readText());
/** Wait until a toast says so. */
const told = (page: Page, words: string) =>
	page.locator('loam-toast').getByText(words).last().waitFor(POLL);
/** Run the call a line holds, as an agent it was pasted to would. */
const followed = async (page: Page, line: string) => {
	const [, name = '', input = ''] = /: ([a-z-]+) (\{.*\})$/.exec(line) ?? [];
	return (await agentCall(page, name, JSON.parse(input))) as Answer<Record<string, unknown>>;
};
const home = (page: Page) => page.locator('loam-main loam-projects-section');
const button = (page: Page) =>
	home(page).locator('.head').getByRole('button', { name: 'Copy for an agent' });
const row = (page: Page) => page.locator('loam-palette violet-option').first();
/** Ask the palette for the row that copies what is open. */
const ask = async (page: Page, query = 'copy', title = 'Copy for an agent') => {
	await page.keyboard.press('ControlOrMeta+K');
	// Its first rows are there, so what is typed is not cleared by its opening.
	await row(page).waitFor();
	await page.locator('loam-palette input').fill(query);
	await expect.poll(() => row(page).textContent(), POLL).toContain(title);
};

const PERMITTED = { permissions: ['clipboard-read', 'clipboard-write'] };
/** A project, Winter shop, with a part and a document in it, on its home. */
async function openShop() {
	const opened = await openShell(browser, site.root, PERMITTED);
	const { page } = opened;
	page.setDefaultTimeout(POLL.timeout);
	await call(page, 'project-create', { name: 'Winter shop' });
	await call(page, 'project-update', { project: 'winter-shop', parts: [{ title: 'Home page' }] });
	await call(page, 'scope-set', { project: 'winter-shop' });
	const { parts } = await call<{ parts: [{ id: string }] }>(page, 'project-get', {
		project: 'winter-shop',
	});
	const document = await call<{ id: string }>(page, 'document-create', {
		type: 'notes',
		title: 'Launch post',
		part: parts[0].id,
	});
	await call(page, 'section-open', { section: 'projects' });
	return { ...opened, part: parts[0].id, document: document.id };
}

it('copies a project, one of its parts and a document as a line an agent can follow (D262)', async () => {
	const { page, part, document, errors, violations, context } = await openShop();
	await button(page).click();
	await told(page, 'Copied. Paste it to an agent');
	const project = await copied(page);
	expect(project).toBe('“Winter shop”, a project in Loam: project-get {"project":"winter-shop"}');
	expect((await followed(page, project)).data).toMatchObject({ name: 'Winter shop' });

	await home(page).locator('loam-project-review .part', { hasText: 'Home page' }).click();
	await home(page)
		.locator('loam-project-review .parts')
		.getByRole('button', { name: 'Copy for an agent' })
		.click();
	await expect.poll(() => copied(page), POLL).toContain('“Home page”');
	const piece = await copied(page);
	expect(piece).toContain(`the part ${part} of the project “Winter shop”`);
	expect((await followed(page, piece)).data.parts).toMatchObject([
		{ id: part, title: 'Home page' },
	]);

	// From the document's tab, by the keyboard, which stays on it.
	await call(page, 'document-open', { document, preview: false });
	await editorIdle(page);
	await page.locator('loam-editor-group button.tab').focus();
	await page.keyboard.press('Shift+F10');
	await expect.poll(() => focused(page).then(({ role }) => role), POLL).toBe('menuitem');
	await page.keyboard.press('End');
	await page.keyboard.press('Enter');
	await expect.poll(() => copied(page), POLL).toContain('“Launch post”');
	expect((await focused(page)).role).toBe('tab');
	expect((await followed(page, await copied(page))).data).toMatchObject({
		id: document,
		title: 'Launch post',
	});
	expect(errors).toEqual([]);
	expect(violations).toEqual([]);
	await context.close();
});

it('copies what main shows from the palette, and says why it copies nothing (D262)', async () => {
	const { page, document, context } = await openShop();
	await ask(page);
	// What is open is what counts at the press: an agent opens a document while the palette is up.
	await agentCall(page, 'document-open', { document, preview: false });
	await page.keyboard.press('Enter');
	await expect.poll(() => copied(page), POLL).toContain('“Launch post”, a document in Loam');
	await expect.poll(() => page.locator('loam-palette dialog').isVisible(), POLL).toBe(false);

	await call(page, 'app-open', { instance: 'notes' });
	await ask(page);
	await row(page).click();
	await expect.poll(() => copied(page), POLL).toContain('an app in the project “Winter shop”');
	expect((await followed(page, await copied(page))).data).toMatchObject({ instance: 'notes' });

	// A page is not the project. The same row as last time, by the mouse again, is a press like any other.
	await call(page, 'section-open', { section: 'inbox' });
	await ask(page);
	await row(page).click();
	await told(page, 'Nothing was copied: open a project, a document or an app first');
	expect(await copied(page)).toContain('an app in');

	await call(page, 'section-open', { section: 'projects' });
	await page.evaluate(() => {
		navigator.clipboard.write = async () => {
			throw new DOMException('Write permission denied.', 'NotAllowedError');
		};
	});
	await button(page).click();
	await told(page, 'Nothing was copied: allow this page to use the clipboard');
	await context.close();
});

const signIn = async (page: Page, name: string) => {
	await kernelCall(page, 'auth-sign-out');
	await call(page, 'auth-sign-in', {
		method: 'credentials',
		email: `${name}@example.com`,
		password: 'x',
	});
};

/** A shell whose code for the line comes when it is let go, or not at all. */
async function openHeld(options: { fails?: boolean } = {}) {
	const { page, context } = await openShell(browser, site.root, PERMITTED);
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route(/\/assets\/reference-[^/]+\.js$/, async (route) => {
		if (options.fails) return route.abort();
		await held;
		await route.continue();
	});
	return { page, context, release };
}

it('copies nothing of whoever was signed in when the palette opened (D262)', async () => {
	const { page, context } = await openShell(browser, site.root, PERMITTED);
	await signIn(page, 'ada');
	await call(page, 'project-create', {
		name: 'Falcon',
		access: { mode: 'restricted', members: ['mock-user-ada@example.com'] },
	});
	await call(page, 'scope-set', { project: 'falcon' });
	const { id } = await call<{ id: string }>(page, 'document-create', {
		type: 'notes',
		title: 'Falcon plan',
	});
	await call(page, 'document-open', { document: id, preview: false });
	await editorIdle(page);
	await page.evaluate(() => navigator.clipboard.writeText('before'));
	await ask(page);
	expect(await page.locator('loam-palette').textContent()).not.toContain('Falcon');
	await signIn(page, 'ben');
	if (!(await row(page).isVisible())) await ask(page);
	await row(page).click();
	await told(page, 'Nothing was copied');
	expect(await copied(page)).toBe('before');
	await context.close();
});

it('copies the project whose button was pressed though its code comes late, and says when it does not come (D262)', async () => {
	const { page, context, release } = await openHeld();
	for (const name of ['First', 'Second']) await call(page, 'project-create', { name });
	await call(page, 'scope-set', { project: 'first' });
	await call(page, 'section-open', { section: 'projects' });
	await page.evaluate(() => {
		const { clipboard } = navigator;
		const write = clipboard.write.bind(clipboard);
		clipboard.write = (items) => {
			(window as unknown as { asked: boolean }).asked = navigator.userActivation.isActive;
			return write(items);
		};
	});
	await button(page).click();
	// Asked in the press, with its code still on its way.
	expect(await page.evaluate(() => (window as unknown as { asked?: boolean }).asked)).toBe(true);
	await call(page, 'scope-set', { project: 'second' });
	release();
	await expect.poll(() => copied(page), POLL).toContain('“First”');
	await context.close();

	const failing = await openHeld({ fails: true });
	await call(failing.page, 'project-create', { name: 'First' });
	await call(failing.page, 'scope-set', { project: 'first' });
	await call(failing.page, 'section-open', { section: 'projects' });
	await button(failing.page).click();
	await told(failing.page, 'Nothing was copied. Reload to try again.');
	await failing.context.close();
});

it('copies nothing for a press whose person has gone by the time its code comes (D262)', async () => {
	const { page, context, release } = await openHeld();
	await signIn(page, 'ada');
	await call(page, 'project-create', {
		name: 'Falcon',
		access: { mode: 'restricted', members: ['mock-user-ada@example.com'] },
	});
	await call(page, 'scope-set', { project: 'falcon' });
	await call(page, 'section-open', { section: 'projects' });
	await page.evaluate(() => navigator.clipboard.writeText('before'));
	await button(page).click();
	// From the palette too, whose line is what main shows by then.
	await ask(page);
	await page.keyboard.press('Enter');
	await signIn(page, 'ben');
	await call(page, 'project-create', { name: 'Meadow' });
	await call(page, 'scope-set', { project: 'meadow' });
	const loaded = page.waitForResponse(/\/assets\/reference-/);
	release();
	await (await loaded).finished();
	await page.waitForTimeout(500);
	expect(await copied(page)).toBe('before');
	// Nor is whoever is here now told of it. A toast's words are in its attribute, not its text.
	const toasts = page.locator('loam-toast');
	expect(await toasts.evaluateAll((all) => all.map((t) => t.getAttribute('message')))).toEqual([]);
	await context.close();
});

it('runs a row of the palette once for a double-click or two Enters, and again for a later press', async () => {
	const { page, context } = await openShop();
	const made = async () =>
		(await call<{ documents: unknown[] }>(page, 'document-list', { project: 'winter-shop' }))
			.documents.length;
	const before = await made();
	const enters = async () => {
		await page.keyboard.press('Enter');
		await page.keyboard.press('Enter');
	};
	for (const [at, press] of [
		() => row(page).dblclick(),
		enters,
		() => row(page).dblclick(),
	].entries()) {
		await ask(page, 'new', 'New: ');
		await press();
		await expect.poll(() => page.locator('loam-palette dialog').isVisible(), POLL).toBe(false);
		await editorIdle(page);
		expect(await made()).toBe(before + at + 1);
	}

	// One that has not ended when the palette closes is no reason to hear nothing the next time.
	await page.evaluate(() => {
		const counted = window as unknown as { writes: number };
		counted.writes = 0;
		navigator.clipboard.write = () => {
			counted.writes += 1;
			return new Promise(() => {});
		};
	});
	for (const writes of [1, 2]) {
		await ask(page);
		await row(page).click();
		await expect
			.poll(() => page.evaluate(() => (window as unknown as { writes: number }).writes), POLL)
			.toBe(writes);
		await expect.poll(() => page.locator('loam-palette dialog').isVisible(), POLL).toBe(false);
	}
	await context.close();
});

it('says so beside the agents’ pane, never over the box it is to be pasted in (#5769)', async () => {
	const { page, context } = await openShop();
	const pane = page.locator('loam-agents');
	const toast = page.locator('loam-toast').last();
	const box = async (of: typeof pane) => (await of.boundingBox()) ?? { x: 0, y: 0, width: 0 };
	const end = async () => {
		const { x, width } = await box(toast);
		return x + width;
	};
	await button(page).click();
	await toast.waitFor();
	// In the corner while the pane is closed, and beside it once it opens, also over the page.
	expect(await end()).toBeGreaterThan(1200);
	await page.keyboard.press('ControlOrMeta+Alt+A');
	await pane.waitFor();
	await expect.poll(async () => (await end()) <= (await box(pane)).x, POLL).toBe(true);
	await call(page, 'layout-set', { agents: { width: 420 } });
	await expect.poll(async () => (await end()) <= (await box(pane)).x, POLL).toBe(true);
	for (const width of [900, 360]) {
		await page.setViewportSize({ width, height: 800 });
		await call(page, 'toast-show', {
			message: 'A toast as wide as one gets, whose words go on to its next line',
		});
		await toast.waitFor();
		// Never out of the window, whatever room is left.
		await expect.poll(async () => (await box(toast)).x, POLL).toBeGreaterThanOrEqual(0);
		await expect.poll(end, POLL).toBeLessThanOrEqual(width);
	}
	await context.close();
});

it('shows the failure of the palette’s row run last, whichever ends last', async () => {
	const { page, context } = await openShell(browser, site.root);
	await ask(page, 'app', '');
	const shown = await page.locator('loam-palette').evaluate(async (element) => {
		const palette = element as unknown as {
			results: Array<{ name: string }>;
			failure: { message: string } | null;
			host: { run(name: string): Promise<unknown> };
			run(name: string): Promise<void>;
		};
		const ends = new Map<string, (failure: unknown) => void>();
		palette.host.run = (name) => new Promise((resolve) => ends.set(name, resolve));
		const [first = '', second = ''] = palette.results.map(({ name }) => name);
		const runs = [palette.run(first), palette.run(second)];
		ends.get(second)?.({ message: 'second' });
		await runs[1];
		ends.get(first)?.({ message: 'first' });
		await runs[0];
		return palette.failure?.message;
	});
	expect(shown).toBe('second');
	await context.close();
});
