/**
 * An app that Loam has make its documents has no icon in the rail (D272; phase 2 specification, 8.3), on the page and
 * against a real server: which apps keep theirs, the two ways to its page, what says that it is not connected, and
 * the person's own order while it is away.
 */
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appPack } from '@lushly-dev/loam-cli';
import { writeDeployment } from '@lushly-dev/loam-cli/deployment';
import { type Browser, type BrowserContext, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type DocumentServer, startDocumentServer } from '../../mounted/document-server';
import { untilInstance } from '../../mounted/support';
import {
	axe,
	closeAndRelease,
	type DeploymentSite,
	DIST,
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
/** The deployment's file, with the app that makes documents as `entries` gives it, by instance and package. */
let configOf: (entries: Record<string, Packed>, alone?: boolean) => string;
/** That app as it is, and with one thing changed. */
type Packed = 'without' | 'with' | 'destroying' | 'inProjects';

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), 'loam-connected-rail-'));
	app = await startDocumentServer();
	const from = (name: string) =>
		fileURLToPath(new URL(`../../mounted/apps/${name}`, import.meta.url));
	const pack = async (dir: string, name: string) => {
		const packed = await appPack({ dir, out: join(directory, name) });
		if (!packed.out) throw new Error(JSON.stringify(packed.report.refusals));
		return packed.out;
	};
	/** The app that makes documents, its manifest changed. */
	const changed = async (name: Packed, change: (manifest: string) => string) => {
		const dir = join(directory, `from-${name}`);
		await cp(from('stationer'), dir, { recursive: true });
		const manifest = join(dir, 'loam-app.toml');
		await writeFile(manifest, change(await readFile(manifest, 'utf8')));
		return pack(dir, name);
	};
	const shelf = await pack(from('shelf'), 'shelf');
	const packages: Record<Packed, string> = {
		without: await pack(from('stationer'), 'without'),
		with: await changed(
			'with',
			(manifest) => `${manifest}\n[ui.surfaces.rail]\nlabel = "Stationer"\nicon = "system/image"\n`
		),
		// What it names to make each with is said to destroy something, which only the app itself says.
		destroying: await changed('destroying', (manifest) =>
			manifest
				.replace(/\[ui\.documents\.(remove|restore)\]\ncommand = .*\n/g, '')
				.replace(/-create"\n(?!effects)/g, '-remove"\n')
		),
		inProjects: await changed('inProjects', (manifest) =>
			manifest.replace('["workspace", "project"]', '["project"]')
		),
	};
	const connected = (instance: string, at: string) => [
		`[apps.${instance}]`,
		`app = ${JSON.stringify(instance === 'shelf' ? instance : 'stationer')}`,
		`package = ${JSON.stringify(at)}`,
		`prefix = ${JSON.stringify(instance)}`,
		'transport = "http"',
		`url = ${JSON.stringify(app.url)}`,
		'audience = "person"',
		'',
	];
	const hello = deploymentEntry('hello', await packApp('hello'));
	const notes = deploymentEntry('notes', await packApp('notes', 'anywhere'));
	configOf = (entries, alone = false) =>
		[
			'deployment_version = 4',
			'',
			...(alone ? [] : connected('shelf', shelf)),
			...Object.entries(entries).flatMap(([instance, name]) => connected(instance, packages[name])),
			...(alone ? [] : [hello, '']),
			notes,
		].join('\n');
	site = await serveDeployment({ mounts: true, config: configOf({ stationer: 'without' }) });
	browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
	await browser?.close();
	await site?.close();
	await app?.stop();
	await rm(directory, { recursive: true, force: true });
});

/** Serve the deployment again at its address, so that what the person keeps there stays. */
async function deploy(...entries: Parameters<typeof configOf>): Promise<void> {
	const config = join(dirname(site.out), 'loam.deployment.toml');
	await writeFile(config, configOf(...entries));
	const written = await writeDeployment({ config, dist: DIST, out: site.out });
	if (!written.ok) throw new Error(JSON.stringify(written.refusals));
}

const call = async <T>(page: Page, name: string, input: unknown = {}): Promise<T> => {
	const answer = (await kernelCall(page, name, input)) as {
		success: boolean;
		data?: T;
		error?: unknown;
	};
	expect(answer.success, `${name}: ${JSON.stringify(answer.error)}`).toBe(true);
	return answer.data as T;
};

async function shell(
	context?: BrowserContext,
	instances = ['stationer', 'shelf']
): Promise<ShellPage> {
	const opened = await openShell(browser, site.origin, {}, context);
	opened.page.setDefaultTimeout(20_000);
	for (const instance of instances) await untilInstance(opened.page, instance, 'ready');
	await surfacesIdle(opened.page);
	return opened;
}

/** The page after a reload, once its shell and the app stand as they will. */
async function reloaded(page: Page, state: 'ready' | 'failed'): Promise<void> {
	await page.reload();
	await page.waitForFunction(() => document.documentElement.dataset.loamHost === 'web');
	await page.evaluate(
		() => (document.querySelector('loam-shell') as unknown as { ready: Promise<void> }).ready
	);
	await untilInstance(page, 'stationer', state);
	await surfacesIdle(page);
}

/** A project of the name with a card in the app, its panel open. */
async function begin(name: string): Promise<ShellPage & { project: string }> {
	const opened = await shell();
	const { page } = opened;
	const { id: project } = await call<{ id: string }>(page, 'project-create', { name });
	app.cards.set(project, [{ id: `${name}-card`, title: 'Invitation' }]);
	await call(page, 'scope-set', { project });
	await call(page, 'section-open', { section: 'documents' });
	await editorIdle(page);
	await row(page).waitFor();
	await settle(page);
	return { ...opened, project };
}

const rail = (page: Page) =>
	page
		.locator('loam-rail loam-app-entry')
		.evaluateAll((entries) => entries.map((entry) => entry.getAttribute('instance')));
/** Reads which apps the rail has ever held since the next load, from before the kernel starts: none may come and then go. */
async function recorded(page: Page): Promise<() => Promise<string[]>> {
	await page.addInitScript(() => {
		const held = new Set<string>();
		(window as unknown as { held: Set<string> }).held = held;
		const read = () => {
			const root = document.querySelector('loam-shell')?.shadowRoot;
			for (const entry of root
				?.querySelector('loam-rail')
				?.shadowRoot?.querySelectorAll('loam-app-entry') ?? []) {
				// It has no name yet on the frame it is made.
				const instance = entry.getAttribute('instance');
				if (instance) held.add(instance);
			}
			requestAnimationFrame(read);
		};
		read();
	});
	return () => page.evaluate(() => [...(window as unknown as { held: Set<string> }).held].sort());
}
/** What the rail marks as the place the person is in. */
const marked = (page: Page) =>
	page.locator('loam-rail [aria-current], loam-rail [aria-pressed="true"]').count();
const active = async (page: Page) =>
	(await call<{ active: string | null }>(page, 'section-get')).active;
const row = (page: Page) =>
	panel(page).locator('violet-tree-item[data-id^="doc:"]', { hasText: 'Invitation' });
const tab = (page: Page) => page.locator('loam-editor-frame:not([hidden]) loam-connected-document');
const field = (page: Page) => page.locator('loam-palette input.field');
const option = (page: Page) =>
	page.locator('loam-palette violet-option', { hasText: 'Open Stationer' });

/** Search for the words, once the palette is open: as it opens, it empties its field. */
async function type(page: Page, query: string): Promise<void> {
	await page.keyboard.press('Control+k');
	await page.locator('loam-palette violet-option').first().waitFor();
	await field(page).fill(query);
}
async function search(page: Page, query = 'stationer'): Promise<void> {
	await type(page, query);
	await option(page).waitFor();
}
/** The elements with focus, from the page down. */
const focused = (page: Page) =>
	page.evaluate(() => {
		const names: string[] = [];
		for (
			let element = document.activeElement;
			element;
			element = element.shadowRoot?.activeElement ?? null
		)
			names.push(element.localName);
		return names;
	});
/** Its own page shows, and the rail neither marks anything nor has an icon for the visit. */
async function onItsPage(page: Page): Promise<void> {
	await seen(() => active(page)).toBe('stationer');
	await surfacesIdle(page);
	await seen(() => page.title()).toMatch(/^Stationer/);
	expect(page.url()).toContain('/stationer');
	expect(await rail(page)).toEqual(['hello', 'shelf']);
	expect(await marked(page)).toBe(0);
}

describe('D272: an app that Loam has make its documents', { timeout: 90_000 }, () => {
	it('has no icon, from the first frame, while one that only lists documents keeps its own', async () => {
		const { page, context, errors } = await shell();
		expect(await rail(page)).toEqual(['hello', 'shelf']);
		const held = await recorded(page);
		await reloaded(page, 'ready');
		await seen(() => rail(page)).toEqual(['hello', 'shelf']);
		expect(await held()).toEqual(['hello', 'shelf']);
		// Nor in the bar of a narrow window.
		await page.setViewportSize({ width: 480, height: 800 });
		await seen(() =>
			page
				.locator('loam-tabbar loam-app-entry')
				.evaluateAll((entries) => entries.map((entry) => entry.getAttribute('instance')))
		).toEqual(expect.arrayContaining(['hello', 'shelf']));
		expect(await page.locator('loam-tabbar loam-app-entry[instance="stationer"]').count()).toBe(0);
		expect(errors).toEqual([]);
		await context.close();
	});

	it('opens from the tab of its document, and Back, Forward and a reload find it', async () => {
		const { page, context, errors } = await begin('Atlas');
		await row(page).dblclick();
		await seen(async () =>
			(await editorView(page))?.flatMap(({ tabs }) => tabs.map(({ title }) => title))
		).toEqual(['Invitation']);
		await tab(page).getByRole('button', { name: 'Open Stationer' }).click();
		await onItsPage(page);
		expect(await axe(page)).toEqual([]);
		await page.goBack();
		await tab(page).getByRole('button', { name: 'Open Stationer' }).waitFor();
		expect(await active(page)).toBe(null);
		await page.goForward();
		await onItsPage(page);
		await reloaded(page, 'ready');
		await onItsPage(page);
		expect(errors).toEqual([]);
		await context.close();
	});

	it('opens from search by the keyboard, and focus is not left behind', async () => {
		const { page, context, errors } = await begin('Beacon');
		await row(page).dblclick();
		await tab(page).getByRole('button', { name: 'Open Stationer' }).focus();
		await search(page);
		expect(await option(page).count()).toBe(1);
		// First of what the words find, with its app's commands under it.
		expect(
			await page.locator('loam-palette violet-option').first().getAttribute('data-command')
		).toBe('app:stationer');
		expect(await axe(page)).toEqual([]);
		await page.keyboard.press('Enter');
		await onItsPage(page);
		await seen(async () => (await focused(page)).length).toBeGreaterThan(1);
		expect(await focused(page)).not.toContain('loam-palette');
		// It is what shows now, so search does not offer it.
		await type(page, 'stationer');
		await page.locator('loam-palette violet-option[data-command="stationer-card-list"]').waitFor();
		expect(await option(page).count()).toBe(0);
		await page.keyboard.press('Escape');
		await page.goBack();
		await seen(() => active(page)).toBe(null);
		expect(errors).toEqual([]);
		await context.close();
	});

	it('says that it is not connected in New, on its document, in the tab and in search, from the start or once Loam has asked it something', async () => {
		const { page, context, project } = await begin('Cygnus');
		await row(page).dblclick();
		await tab(page).getByRole('button', { name: 'Open Stationer' }).waitFor();
		try {
			await app.stop();
			await kernelCall(page, 'document-sync', { project });
			// Since it went, once its list has been asked for.
			await search(page);
			expect(await option(page).textContent()).toContain('Not connected');
			await page.keyboard.press('Escape');

			// And from the start.
			await reloaded(page, 'failed');
			await seen(() => rail(page)).toEqual(['hello', 'shelf']);
			await seen(() => tab(page).locator('.said [role="status"]').textContent()).toBe(
				'Stationer is not connected. Start it, then connect again.'
			);
			await tab(page).getByRole('button', { name: 'Connect again' }).waitFor();
			await seen(() => row(page).getAttribute('aria-label')).toContain('not connected');
			await newButton(page).click();
			await seen(() =>
				page.locator('loam-new-menu violet-menu-item', { hasText: 'Card' }).first().textContent()
			).toContain('Stationer is not connected');
			await page.keyboard.press('Escape');
			await search(page);
			expect(await option(page).textContent()).toContain('Not connected');
			expect(await axe(page)).toEqual([]);
			await page.keyboard.press('Escape');
		} finally {
			await app.start();
		}
		await tab(page).getByRole('button', { name: 'Connect again' }).click();
		await untilInstance(page, 'stationer', 'ready');
		await search(page);
		await seen(() => option(page).textContent()).toContain('Its own page');
		await context.close();
	});

	it('has its icon where it declares one, in the place the person gave it before', async () => {
		const placed = async (page: Page, value: string[]) => {
			await call(page, 'setting-set', {
				section: 'loam.rail',
				key: 'order',
				value,
				level: 'person',
			});
		};
		try {
			await deploy({ stationer: 'with' });
			const first = await shell();
			await seen(() => rail(first.page)).toEqual(
				expect.arrayContaining(['hello', 'shelf', 'stationer'])
			);
			await placed(first.page, ['shelf', 'stationer', 'hello']);
			await seen(() => rail(first.page)).toEqual(['shelf', 'stationer', 'hello']);
			await closeAndRelease(first, site.root);

			await deploy({ stationer: 'without' });
			const second = await shell(first.context);
			await seen(() => rail(second.page)).toEqual(['shelf', 'hello']);
			await closeAndRelease(second, site.root);

			await deploy({ stationer: 'with' });
			const third = await shell(first.context);
			await seen(() => rail(third.page)).toEqual(['shelf', 'stationer', 'hello']);
			await closeAndRelease(third, site.root);

			// Rearranged while it is away, by the list of the settings: it goes after what the person could see.
			await deploy({ stationer: 'without' });
			const fourth = await shell(first.context);
			await call(fourth.page, 'section-open', { section: 'settings', target: 'loam.rail.order' });
			const editor = fourth.page.locator('loam-main loam-settings-section loam-rail-order-editor');
			await seen(() => editor.locator('li').count()).toBe(2);
			await editor.getByRole('button', { name: 'Move up: Hello' }).click();
			await seen(() => rail(fourth.page)).toEqual(['hello', 'shelf']);
			await closeAndRelease(fourth, site.root);

			await deploy({ stationer: 'with' });
			const fifth = await shell(first.context);
			await seen(() => rail(fifth.page)).toEqual(['hello', 'shelf', 'stationer']);
			await first.context.close();
		} finally {
			await deploy({ stationer: 'without' });
		}
	});

	it('has its icon while another instance has its types, from the first frame', async () => {
		// A site of its own, whose relay knows both instances.
		const both = await serveDeployment({
			mounts: true,
			config: configOf({ stationer: 'without', zeta: 'without' }),
		});
		try {
			const { page, context, errors } = await openShell(browser, both.origin);
			page.setDefaultTimeout(20_000);
			for (const instance of ['stationer', 'zeta']) await untilInstance(page, instance, 'ready');
			await surfacesIdle(page);
			expect(await rail(page)).toEqual(['hello', 'shelf', 'zeta']);
			const held = await recorded(page);
			await reloaded(page, 'ready');
			await untilInstance(page, 'zeta', 'ready');
			await surfacesIdle(page);
			expect(await held()).toEqual(['hello', 'shelf', 'zeta']);
			// Its icon is the way to its page.
			await page.locator('loam-rail loam-app-entry[instance="zeta"]').click();
			await seen(() => active(page)).toBe('zeta');
			expect(errors).toEqual([]);
			await context.close();
		} finally {
			await both.close();
		}
	});

	it('gets its icon once Loam finds that it runs none of what makes them, in its place, and moves nothing else', async () => {
		let away = false;
		try {
			await deploy({ stationer: 'destroying' });
			const opened = await shell();
			const { page } = opened;
			await call(page, 'setting-set', {
				section: 'loam.rail',
				key: 'order',
				value: ['shelf', 'stationer', 'hello'],
				level: 'person',
			});
			await seen(() => rail(page)).toEqual(['shelf', 'stationer', 'hello']);
			await app.stop();
			away = true;
			await reloaded(page, 'failed');
			await seen(() => rail(page)).toEqual(['shelf', 'hello']);
			// The person is at the icon under its place as it comes.
			const hello = page.locator('loam-rail loam-app-entry[instance="hello"]');
			await hello.getByRole('button').focus();
			await page.evaluate(() => {
				const list = document
					.querySelector('loam-shell')
					?.shadowRoot?.querySelector('loam-rail')
					?.shadowRoot?.querySelector('loam-app-entry')?.parentElement as Element;
				const moved: Element[] = [];
				(window as unknown as { moved: Element[] }).moved = moved;
				new MutationObserver((records) => {
					for (const { addedNodes, removedNodes } of records)
						for (const node of [...addedNodes, ...removedNodes])
							if (node instanceof Element) moved.push(node);
				}).observe(list, { childList: true });
			});
			await app.start();
			away = false;
			await call(page, 'app-instance-refresh', { instance: 'stationer' });
			await seen(() => rail(page)).toEqual(['shelf', 'stationer', 'hello']);
			await surfacesIdle(page);
			expect(
				await page.evaluate(() =>
					(window as unknown as { moved: Element[] }).moved.map((entry) =>
						entry.getAttribute('instance')
					)
				)
			).toEqual(['stationer']);
			expect(await hello.evaluate((entry) => entry.matches(':focus-within'))).toBe(true);
			expect(
				opened.errors.filter((error) => !/ERR_CONNECTION_REFUSED|Failed to load/.test(error))
			).toEqual([]);
			await opened.context.close();
		} finally {
			if (away) await app.start();
			await deploy({ stationer: 'without' });
		}
	});

	it('leaves the start page and search saying what to do, where nothing with an icon is there and it is for projects only', async () => {
		try {
			await deploy({ stationer: 'inProjects' }, true);
			const opened = await shell(undefined, ['stationer']);
			const { page } = opened;
			const heading = () => page.locator('loam-main h1').first().textContent();
			expect(await rail(page)).toEqual([]);
			expect(await heading()).toBe('Choose a project');
			await search(page);
			expect(await option(page).textContent()).toContain('Choose a project to open Stationer');
			expect(await option(page).getAttribute('disabled')).not.toBeNull();
			expect(await axe(page)).toEqual([]);
			// The best match stays active even with an unrelated, enabled result below it (#6306).
			const enabled = page.locator('loam-palette violet-option:not([disabled])');
			expect(await enabled.count()).toBeGreaterThan(0);
			expect(await option(page).getAttribute('data-active')).not.toBeNull();
			expect(await option(page).getAttribute('id')).toBeTruthy();
			expect(await field(page).getAttribute('aria-activedescendant')).toBe(
				await option(page).getAttribute('id')
			);
			expect(await option(page).ariaSnapshot()).toContain('Choose a project to open Stationer');
			await page.keyboard.press('Enter');
			await page.keyboard.press('Tab');
			await page.keyboard.press('Enter');
			await page.keyboard.press('Shift+Tab');
			await page.keyboard.press('Enter');
			await settle(page);
			expect(await field(page).evaluate((input) => input.matches(':focus'))).toBe(true);
			expect(await page.locator('loam-palette .failure').count()).toBe(0);
			expect(await active(page)).toBe(null);
			expect(await enabled.first().getAttribute('active')).toBeNull();
			await option(page).click({ force: true });
			expect(await field(page).evaluate((input) => input.matches(':focus'))).toBe(true);
			await page.keyboard.press('Enter');
			await option(page).waitFor();
			await page.keyboard.press('Tab');
			await page.keyboard.press('ArrowDown');
			const next = enabled.first();
			expect(await next.getAttribute('data-active')).not.toBeNull();
			expect(await field(page).getAttribute('aria-activedescendant')).toBe(
				await next.getAttribute('id')
			);
			await page.keyboard.press('Escape');
			expect(await active(page)).toBe(null);
			const { id: project } = await call<{ id: string }>(page, 'project-create', { name: 'Atlas' });
			await call(page, 'scope-set', { project });
			// It has none to choose (#6307).
			await seen(heading).toBe('No documents yet. Press New to make the first one.');
			await search(page);
			await page.keyboard.press('Enter');
			await seen(() => active(page)).toBe('stationer');
			expect(opened.errors).toEqual([]);
			await opened.context.close();
		} finally {
			await deploy({ stationer: 'without' });
		}
	});
});
