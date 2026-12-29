/**
 * What a connected app holds in a project, listed there on the page (D263; documents specification, 2.3): across a
 * reload, made and removed behind Loam's back, with the app off the network, and after an answer that is wrong.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appPack } from '@lushly-dev/loam-cli';
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type DocumentServer, startDocumentServer } from '../../mounted/document-server';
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
} from '../harness';
import {
	folder,
	label,
	rows as listed,
	make,
	openMenu,
	panel,
	row as rowOf,
	seen,
} from './folder-support';

let browser: Browser;
let directory: string;
let shelf: DocumentServer;
let site: DeploymentSite;

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), 'loam-connected-'));
	shelf = await startDocumentServer();
	const packed = await appPack({
		dir: fileURLToPath(new URL('../../mounted/apps/shelf', import.meta.url)),
		out: join(directory, 'package'),
	});
	if (!packed.out) throw new Error(JSON.stringify(packed.report.refusals));
	site = await serveDeployment({
		mounts: true,
		config: [
			'deployment_version = 4',
			'',
			'[apps.shelf]',
			'app = "shelf"',
			`package = ${JSON.stringify(packed.out)}`,
			'transport = "http"',
			`url = ${JSON.stringify(shelf.url)}`,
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
	await shelf?.stop();
	await rm(directory, { recursive: true, force: true });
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

/** What the tab in sight says of its document (D270); `connected-tabs.test.ts` has the rest of it. */
const words = (page: Page) =>
	page.locator('loam-editor-frame:not([hidden]) loam-connected-document .said [role="status"]');

/** The documents in the project's panel, each as it is read out. */
const rows = (page: Page) =>
	page
		.locator('loam-documents-sidebar violet-tree-item[data-id^="doc:"]')
		.evaluateAll((items) => items.map((item) => item.getAttribute('aria-label') ?? ''));
const row = (page: Page, title: string) =>
	page.locator('loam-documents-sidebar violet-tree-item[data-id^="doc:"]', { hasText: title });

/** The page after a reload, once the app has connected, or could not. */
async function reloaded({ page }: ShellPage, state: 'ready' | 'failed'): Promise<void> {
	await page.reload();
	await page.waitForFunction(() => document.documentElement.dataset.loamHost === 'web');
	await page.evaluate(
		() => (document.querySelector('loam-shell') as unknown as { ready: Promise<void> }).ready
	);
	await untilInstance(page, 'shelf', state);
}

describe("D263: a connected app's documents on the page", () => {
	it('are in their project, whatever happens to the app and wherever they were made', async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		await untilInstance(page, 'shelf', 'ready');
		const { id: project } = await call<{ id: string }>(page, 'project-create', { name: 'Atlas' });
		shelf.held.set(project, [
			{ id: 'My Film/opening', title: 'Opening' },
			{ id: 'My Film/closing', title: 'Closing' },
		]);
		await call(page, 'scope-set', { project });
		await call(page, 'section-open', { section: 'documents' });
		await expect
			.poll(async () => (await rows(page)).sort())
			.toEqual(['Closing, Clip', 'Opening, Clip']);

		// Made, renamed and removed with Loam closed.
		shelf.held.set(project, [
			{ id: 'My Film/closing', title: 'The end' },
			{ id: 'made/elsewhere', title: 'Made at the command line' },
		]);
		await reloaded(opened, 'ready');
		await expect
			.poll(async () => (await rows(page)).sort())
			.toEqual([
				'Made at the command line, Clip',
				'Opening, No longer in Shelf, Clip',
				'The end, Clip',
			]);

		// One that is gone says so in its tab, and only it may go to the trash.
		await row(page, 'Opening').click();
		await expect.poll(() => words(page).textContent()).toMatch(/^No longer in Shelf\./);
		const menu = async (title: string) => {
			await row(page, title).focus();
			await page.keyboard.press('Shift+F10');
			const items = page.locator('loam-documents-sidebar [role="menuitem"]:visible');
			await items.first().waitFor();
			const names = (await items.allTextContents()).map((name) => name.trim());
			await page.keyboard.press('Escape');
			return names;
		};
		expect(await menu('Opening')).toEqual(['Open beside', 'Put in a folder', 'Links', 'Trash']);
		expect(await menu('The end')).toEqual(['Open beside', 'Put in a folder', 'Links']);

		// A wrong answer changes no row, and the app says what was wrong.
		const before = (await rows(page)).sort();
		shelf.answer = { clips: [{ title: 'No id' }] };
		const refused = (await kernelCall(page, 'document-sync', { project })) as {
			error?: { code?: string };
		};
		expect(refused.error?.code).toBe('DOCUMENT_LIST_INVALID');
		expect((await rows(page)).sort()).toEqual(before);
		const { notices } = await call<{ notices: Array<{ code: string }> }>(page, 'app-get', {
			instance: 'shelf',
		});
		expect(notices.map(({ code }) => code)).toContain('DOCUMENT_LIST_INVALID');
		shelf.answer = undefined;

		// With the app off the network they still show, and say why they do not open.
		await shelf.stop();
		await reloaded(opened, 'failed');
		await expect
			.poll(async () => (await rows(page)).sort())
			.toEqual([
				'Made at the command line, Shelf is not connected, Clip',
				'Opening, No longer in Shelf, Clip',
				'The end, Shelf is not connected, Clip',
			]);
		expect(await axe(page)).toEqual([]);

		// Back again, one opens in its tab. No app may show its pages here, so that is what Loam knows of it.
		await shelf.start();
		await call(page, 'app-instance-refresh', { instance: 'shelf' });
		await expect.poll(() => rows(page)).toContain('The end, Clip');
		await row(page, 'The end').click();
		await expect.poll(() => words(page).textContent()).toBe('Clip in Shelf');
		await opened.context.close();
	});

	it('say what happened to one from its link, and keep their words and menu with the app off', async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		await untilInstance(page, 'shelf', 'ready');
		const { id: project } = await call<{ id: string }>(page, 'project-create', { name: 'Cygnus' });
		shelf.held.set(project, [
			{ id: 'a', title: 'Opening' },
			{ id: 'b', title: 'Closing' },
		]);
		await call(page, 'scope-set', { project });
		await call(page, 'section-open', { section: 'documents' });
		await expect.poll(async () => (await rows(page)).length).toBe(2);
		const { documents } = await call<{ documents: Array<{ id: string; title: string }> }>(
			page,
			'document-list',
			{ project }
		);
		const idOf = (named: string) => documents.find(({ title }) => title === named)?.id;
		const gone = idOf('Opening');
		shelf.held.set(project, [{ id: 'b', title: 'Closing' }]);
		await call(page, 'document-sync', { project });
		await expect.poll(() => rows(page)).toContain('Opening, No longer in Shelf, Clip');

		// The link of one that its app cannot show opens its tab all the same, and says why.
		const address = page.url().replace(/\/$/, '');
		const says = async (document: string | undefined, why: string) => {
			await page.goto(`${address}/${document}`);
			await expect.poll(() => words(page).textContent(), { timeout: 20_000 }).toContain(why);
			expect(await page.getByRole('heading', { name: 'Nothing here' }).count()).toBe(0);
		};
		await says(gone, 'No longer in Shelf.');
		await untilInstance(page, 'shelf', 'ready');

		// The project's page lists what there is.
		await call(page, 'section-open', { section: 'projects' });
		const card = page.locator('loam-projects-section article[aria-labelledby="card-documents"]');
		await card.getByRole('img', { name: 'Clip' }).waitFor();
		expect(await card.getByRole('link').allTextContents()).toEqual(['Closing']);
		await call(page, 'section-open', { section: 'documents' });
		await words(page).waitFor();

		// Turned off, its document type is gone, and what it made is still its own.
		await call(page, 'workspace-app-set', { instance: 'shelf', enabled: false });
		try {
			await expect
				.poll(async () => (await rows(page)).sort())
				.toEqual(['Closing, Shelf is turned off, shelf', 'Opening, No longer in Shelf, shelf']);
			await row(page, 'Closing').focus();
			await page.keyboard.press('Shift+F10');
			const items = page.locator('loam-documents-sidebar [role="menuitem"]:visible');
			await items.first().waitFor();
			expect((await items.allTextContents()).map((name) => name.trim())).toEqual([
				'Open beside',
				'Put in a folder',
				'Links',
			]);
			await page.keyboard.press('Escape');
			// The project's page lists it too, with the common icon, since Loam has no name for its type now.
			await call(page, 'section-open', { section: 'projects' });
			await card.getByRole('link', { name: 'Closing' }).waitFor();
			expect(await card.getByRole('link').allTextContents()).toEqual(['Closing']);
			expect(await card.locator('li violet-icon[decorative]').count()).toBe(1);
			await says(idOf('Closing'), 'Shelf is turned off.');
		} finally {
			await call(page, 'workspace-app-set', { instance: 'shelf', enabled: true });
		}
		await opened.context.close();
	});

	it.each([
		['the panel', 'loam-documents-sidebar'],
		['the list', 'loam-documents-section'],
	])('say in %s that their app dropped while the first of them was read', async (where, list) => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		await untilInstance(page, 'shelf', 'ready');
		const { id: project } = await call<{ id: string }>(page, 'project-create', { name: where });
		await call(page, 'scope-set', { project });
		await call(page, 'section-open', { section: 'documents' });
		await page.locator('loam-documents-section').getByText('No documents yet').waitFor();
		try {
			// What it is told of the apps is from before this one dropped, and reaches it after.
			await page.locator(list).evaluate((element) => {
				type Call = (name: string, ...rest: unknown[]) => Promise<unknown>;
				type Rows = { data?: { documents?: Array<{ source?: unknown }> } };
				const { kernel } = element as unknown as { kernel: { call: Call } };
				const held = { asked: false, release: () => {} };
				const released = new Promise<void>((resolve) => {
					held.release = resolve;
				});
				let shows = false;
				const call: Call = async (name, ...rest) => {
					const answer = await kernel.call(name, ...rest);
					if (name === 'document-list')
						shows ||= !!(answer as Rows).data?.documents?.some(({ source }) => source);
					if (name === 'app-list' && shows) {
						held.asked = true;
						await released;
					}
					return answer;
				};
				Object.assign(element, { kernel: Object.create(kernel, { call: { value: call } }) });
				Object.assign(window, { held });
			});
			shelf.held.set(project, [{ id: 'a', title: 'Opening' }]);
			await call(page, 'document-sync', { project });
			await page.waitForFunction(
				() => (window as unknown as { held: { asked: boolean } }).held.asked
			);
			await shelf.stop();
			await kernelCall(page, 'app-instance-refresh', { instance: 'shelf' });
			await untilInstance(page, 'shelf', 'failed');
			await page.evaluate(() =>
				(window as unknown as { held: { release(): void } }).held.release()
			);
			await page
				.locator(list)
				.getByText(/Shelf is not connected/)
				.first()
				.waitFor({ timeout: 10_000 });
		} finally {
			await shelf.start();
		}
		await opened.context.close();
	});

	it('say in the panel and the list that their app dropped, with nobody connecting it again', async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		await untilInstance(page, 'shelf', 'ready');
		const { id: project } = await call<{ id: string }>(page, 'project-create', {
			name: 'Eridanus',
		});
		shelf.held.set(project, [{ id: 'a', title: 'Opening' }]);
		await call(page, 'scope-set', { project });
		await call(page, 'section-open', { section: 'documents' });
		const main = page.locator('loam-documents-section');
		await main.getByRole('link', { name: 'Opening' }).waitFor();
		await expect.poll(() => rows(page)).toEqual(['Opening, Clip']);
		const noted = main.getByText('Shelf is not connected');
		expect(await noted.count()).toBe(0);
		try {
			await shelf.stop();
			// As the page does by itself when the person comes back to it.
			const lost = (await kernelCall(page, 'document-sync', { project })) as {
				error?: { code?: string };
			};
			expect(lost.error?.code).toBe('MOUNT_UNREACHABLE');
			await expect.poll(() => rows(page)).toEqual(['Opening, Shelf is not connected, Clip']);
			await noted.waitFor();
			// Loam holds the app ready, since nobody has tried to connect it again.
			await untilInstance(page, 'shelf', 'ready');
		} finally {
			await shelf.start();
		}
		// The next answer says that it is back.
		await call(page, 'document-sync', { project });
		await expect.poll(() => rows(page)).toEqual(['Opening, Clip']);
		await noted.waitFor({ state: 'detached' });
		await opened.context.close();
	});

	it("leave what their app's page says of an ask only until the next answer", async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		await untilInstance(page, 'shelf', 'ready');
		const { id: project } = await call<{ id: string }>(page, 'project-create', { name: 'Fornax' });
		shelf.held.set(project, [{ id: 'a', title: 'Opening' }]);
		await call(page, 'scope-set', { project });
		await call(page, 'section-open', { section: 'documents' });
		await expect.poll(() => rows(page)).toEqual(['Opening, Clip']);
		const lost = page.locator('loam-main').getByText('Shelf could not be reached');
		try {
			await shelf.stop();
			await kernelCall(page, 'document-sync', { project });
			await call(page, 'app-open', { instance: 'shelf' });
			await lost.waitFor();
		} finally {
			await shelf.start();
		}
		await call(page, 'document-sync', { project });
		await lost.waitFor({ state: 'detached' });
		await opened.context.close();
	});

	it('are among the others by name, date and type, and go in a folder and out as any other does', async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		await untilInstance(page, 'shelf', 'ready');
		const { id: project } = await call<{ id: string }>(page, 'project-create', { name: 'Dorado' });
		const clip = { id: 'a', title: 'Middle', updatedAt: '2026-01-02T03:04:05Z' };
		shelf.held.set(project, [clip]);
		await call(page, 'scope-set', { project });
		await call(page, 'section-open', { section: 'documents' });
		await make(page, 'notes', 'Alpha');
		await make(page, 'notes', 'Zulu');
		await seen(() => listed(page)).toEqual(['Alpha', 'Middle', 'Zulu', 'Trash']);
		expect(await rows(page)).toEqual(['Alpha, Note', 'Middle, Clip', 'Zulu, Note']);
		const sort = panel(page).getByRole('combobox', { name: 'Sort by' });
		await sort.selectOption({ label: 'Date changed' });
		await seen(() => listed(page)).toEqual(['Zulu', 'Alpha', 'Middle', 'Trash']);
		await sort.selectOption({ label: 'Type' });
		await seen(() => listed(page)).toEqual(['Middle', 'Alpha', 'Zulu', 'Trash']);

		// By dragging it in. Loam alone keeps that, so what the app says next leaves it there.
		const films = await folder(page, 'Films', project);
		const { documents } = await call<{ documents: Array<{ id: string; title: string }> }>(
			page,
			'document-list',
			{ project, query: 'middle' }
		);
		const middle = `doc:${documents[0]?.id}`;
		await rowOf(page, films).waitFor();
		await label(page, middle).dragTo(label(page, films));
		await seen(() => listed(page)).toEqual(['Films', 'Films > Middle', 'Alpha', 'Zulu', 'Trash']);
		shelf.held.set(project, [{ ...clip, title: 'Centre' }]);
		await call(page, 'document-sync', { project });
		await seen(() => listed(page)).toEqual(['Films', 'Films > Centre', 'Alpha', 'Zulu', 'Trash']);
		await label(page, middle).dragTo(label(page, 'trash'));
		await label(page, middle).dragTo(rowOf(page, films).locator('xpath=following-sibling::*[1]'));
		await seen(() => listed(page)).toEqual(['Films', 'Centre', 'Alpha', 'Zulu', 'Trash']);

		// And by its menu.
		await openMenu(page, middle);
		await panel(page).locator('.menu [data-action="put"]').click();
		const dialog = panel(page).locator('dialog');
		await dialog.getByRole('combobox', { name: 'Folder' }).selectOption({ label: 'Films' });
		await dialog.getByRole('button', { name: 'Save' }).click();
		await seen(() => listed(page)).toEqual(['Films', 'Films > Centre', 'Alpha', 'Zulu', 'Trash']);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('are in the list, the search and the hub too, under the name of the app', async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		await untilInstance(page, 'shelf', 'ready');
		const { id: project } = await call<{ id: string }>(page, 'project-create', {
			name: 'Borealis',
		});
		shelf.held.set(project, [{ id: 'a', title: 'Northern lights' }]);
		await call(page, 'scope-set', { project });
		await call(page, 'section-open', { section: 'documents' });
		const main = page.locator('loam-documents-section');
		await main.getByRole('link', { name: 'Northern lights' }).waitFor();
		expect(await main.locator('tbody tr').first().locator('td').allTextContents()).toEqual([
			'Northern lights',
			'Clip',
			expect.any(String),
			'Shelf',
		]);
		const found = await call<{ results: unknown[] }>(page, 'palette-search', { query: 'northern' });
		expect(JSON.stringify(found)).toContain('Northern lights');
		await call(page, 'scope-set', { project: null });
		await call(page, 'section-open', { section: 'projects' });
		await page.locator('loam-project-hub').getByText('Shelf made Northern lights').waitFor();
		await opened.context.close();
	});
});
