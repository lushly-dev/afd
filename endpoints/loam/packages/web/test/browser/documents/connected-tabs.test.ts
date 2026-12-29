/**
 * A document that a connected app keeps, open in a tab (D270; documents specification, 5.6): the app's page for it, beside
 * a note, kept while it is hidden and moved, and gone or explained as the app stops, is turned off or removed, or no longer
 * has it. `connected.test.ts` has the lists they are opened from.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appPack } from '@lushly-dev/loam-cli';
import { type Browser, chromium, type Frame, type Page } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Clip, type DocumentServer, startDocumentServer } from '../../mounted/document-server';
import { untilInstance } from '../../mounted/support';
import {
	agentCall,
	axe,
	type DeploymentSite,
	deploymentEntry,
	journal,
	kernelCall,
	openShell,
	packApp,
	type ShellPage,
	serveDeployment,
} from '../harness';
import { newButton, openMenu, seen } from './folder-support';
import { createNote, editorView, open } from './support';

let browser: Browser;
let directory: string;
let shelf: DocumentServer;
/** Where the app may show its pages, and where no app may. */
let site: DeploymentSite;
let plain: DeploymentSite;

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), 'loam-connected-tabs-'));
	shelf = await startDocumentServer();
	const packed = await appPack({
		dir: fileURLToPath(new URL('../../mounted/apps/shelf', import.meta.url)),
		out: join(directory, 'package'),
	});
	if (!packed.out) throw new Error(JSON.stringify(packed.report.refusals));
	const notes = deploymentEntry('notes', await packApp('notes', 'anywhere'));
	const serve = (views: boolean) =>
		serveDeployment({
			mounts: true,
			...(views ? { sandbox: true as const } : {}),
			config: [
				'deployment_version = 4',
				'',
				'[apps.shelf]',
				'app = "shelf"',
				`package = ${JSON.stringify(packed.out)}`,
				'transport = "http"',
				`url = ${JSON.stringify(shelf.url)}`,
				'audience = "person"',
				...(views ? ['views = true'] : []),
				...['clip-note', 'clip-share'].flatMap((tool) => [
					'',
					`[apps.shelf.commands."shelf-${tool}"]`,
					'expose = { palette = true, agent = true }',
				]),
				'',
				notes,
			].join('\n'),
		});
	[site, plain] = await Promise.all([serve(true), serve(false)]);
	browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
	await browser?.close();
	await site?.close();
	await plain?.close();
	await shelf?.stop();
	await rm(directory, { recursive: true, force: true });
});

beforeEach(() => {
	shelf.calls.length = 0;
	shelf.refusal = undefined;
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

const OPENING: Clip = { id: 'My Film/opening', title: 'Opening', about: 'The sea at dawn' };
const CLOSING: Clip = { id: 'My Film/closing', title: 'Closing', about: 'The sea at night' };

interface Begun extends ShellPage {
	project: string;
	/** The document of each title. */
	ids: Record<string, string>;
}

/** A project of the name that holds `clips` and `reels`, with its documents listed. */
async function begin(
	name: string,
	{
		clips = [OPENING, CLOSING],
		reels = [],
		at = site,
		...options
	}: {
		clips?: Clip[];
		reels?: Clip[];
		at?: DeploymentSite;
	} & NonNullable<Parameters<typeof openShell>[2]> = {}
): Promise<Begun> {
	const opened = await openShell(browser, at.origin, options);
	const { page } = opened;
	// Which step it was that found nothing, before the test's own time is up.
	page.setDefaultTimeout(20_000);
	await untilInstance(page, 'shelf', 'ready');
	const { id: project } = await call<{ id: string }>(page, 'project-create', { name });
	shelf.held.set(project, clips);
	shelf.reels.set(project, reels);
	await call(page, 'scope-set', { project });
	await call(page, 'section-open', { section: 'documents' });
	const read = async () =>
		(
			await call<{ documents: Array<{ id: string; title: string }> }>(page, 'document-list', {
				project,
			})
		).documents;
	await seen(async () => (await read()).length).toBe(clips.length + reels.length);
	const ids = Object.fromEntries((await read()).map(({ id, title }) => [title, id]));
	return { ...opened, project, ids };
}

/** The page after a reload, once its shell and the app stand as they will. */
async function reloaded(page: Page, state?: 'ready' | 'failed'): Promise<void> {
	await page.reload();
	await page.waitForFunction(() => document.documentElement.dataset.loamHost === 'web');
	await page.evaluate(
		() => (document.querySelector('loam-shell') as unknown as { ready: Promise<void> }).ready
	);
	if (state) await untilInstance(page, 'shelf', state);
}

const row = (page: Page, title: string) =>
	page.locator('loam-documents-sidebar violet-tree-item[data-id^="doc:"]', { hasText: title });
/** The tab's content, for the document that shows. */
const content = (page: Page) =>
	page.locator('loam-editor-frame:not([hidden]) loam-connected-document');
const words = (page: Page) => content(page).locator('.said [role="status"]');
const button = (page: Page, name: string) => content(page).getByRole('button', { name });
const tabs = async (page: Page) =>
	(await editorView(page))?.map(({ tabs }) => tabs.map(({ title }) => title));

/** The app's page in the tab `of` shows, once it has started. */
async function pageIn(page: Page, of = content(page)): Promise<Frame> {
	const element = await of
		.locator('loam-view-frame:not([data-opening]) iframe')
		.elementHandle({ timeout: 30_000 });
	const outer = await element?.contentFrame();
	if (!outer) throw new Error('No outer frame');
	await expect.poll(() => outer.childFrames().length).toBe(1);
	return outer.childFrames()[0] as Frame;
}
const headed = (frame: Frame) => frame.locator('h1').textContent();
const noted = (frame: Frame) => frame.locator('#note').inputValue();
/** A request the page makes, and the shell's answer. */
const ask = (frame: Frame, method: string, params: unknown) =>
	frame.evaluate(
		({ method, params }) =>
			(
				window as unknown as {
					rpc(
						method: string,
						params: unknown
					): Promise<{
						result?: {
							isError?: boolean;
							structuredContent?: { error?: { code?: string }; data?: Record<string, unknown> };
						};
						error?: { data?: { code?: string } };
					}>;
				}
			).rpc(method, params),
		{ method, params }
	);
async function openNote(page: Page, title: string, project: string): Promise<string> {
	const id = await createNote(page, title, project);
	await open(page, id, { preview: false });
	return id;
}
/** The first tab of `document`. */
async function tabOf(page: Page, document: string | undefined): Promise<string | undefined> {
	const { groups } = await call<{
		groups: Array<{ tabs: Array<{ id: string; document: string }> }>;
	}>(page, 'editor-get');
	return groups.flatMap(({ tabs }) => tabs).find((tab) => tab.document === document)?.id;
}
/** What a test of how the tab answers its kernel reaches in the page. */
interface Reached {
	kernel: Record<'subscribe' | 'documentPage', (...given: unknown[]) => unknown>;
}
const shown = () => shelf.calls.filter(({ command }) => command === 'clip-get');

describe("D270: a connected app's document in a tab", () => {
	it.each(['New', 'row'])('keeps focus in the %s menu when the page arrives', async (menu) => {
		const { page, context, ids } = await begin('Lagoon');
		let release = () => {};
		shelf.pageGate = new Promise((resolve) => {
			release = resolve;
		});
		try {
			await row(page, 'Opening').click();
			await seen(() => shown().length).toBe(1);
			if (menu === 'New') await newButton(page).click();
			else await openMenu(page, `doc:${ids.Opening}`);
			const item = page.locator(
				`${menu === 'New' ? 'loam-new-menu' : 'loam-documents-sidebar .menu'} [role="menuitem"]:visible:focus`
			);
			await item.waitFor();
			const title = await item.textContent();
			release();
			await seen(async () => headed(await pageIn(page))).toBe('Opening');
			expect(await item.allTextContents()).toEqual([title]);
		} finally {
			release();
			shelf.pageGate = undefined;
			await context.close();
		}
	});

	it('shows its own page, one for each document, from a press, its address and Back', async () => {
		const opened = await begin('Atlas');
		const { page, project, ids } = opened;
		await row(page, 'Opening').click();
		const first = await pageIn(page);
		await seen(() => headed(first)).toBe('Opening');
		expect(await first.locator('#about').textContent()).toBe('The sea at dawn');
		// The app was asked once, for this one, in its project, and the page was told so.
		expect(shown()).toEqual([{ command: 'clip-get', clip: OPENING.id, project }]);
		const heard = await first.evaluate(
			() => (window as unknown as { heard: Array<{ method: string; params: object }> }).heard
		);
		expect(
			heard.find(({ method }) => method === 'ui/notifications/tool-input')?.params
		).toMatchObject({ arguments: { clip: OPENING.id } });
		// The page's frame is named after the document, as Loam has it.
		expect(await content(page).locator('iframe').getAttribute('title')).toBe('Opening');
		expect(page.url()).toMatch(new RegExp(`/~/documents/${ids.Opening}$`));
		expect(await axe(page)).toEqual([]);

		await row(page, 'Closing').dblclick();
		await seen(async () => headed(await pageIn(page))).toBe('Closing');
		// The first was a preview, whose place the second took.
		expect(await tabs(page)).toEqual([['Closing']]);
		await page.goBack();
		await seen(async () => headed(await pageIn(page))).toBe('Opening');

		await reloaded(page, 'ready');
		await seen(async () => headed(await pageIn(page))).toBe('Opening');
		expect(opened.errors).toEqual([]);

		// The journal says that the app was asked and how it went, and nothing of what it answered.
		const entries = (await journal(page)).filter(({ command }) => command === 'shelf-clip-get');
		expect(entries.length).toBeGreaterThan(2);
		const all = await page.evaluate(async () => {
			const { journal } = document.querySelector('loam-shell') as unknown as {
				journal: { read(): Promise<unknown[]> };
			};
			return JSON.stringify(await journal.read());
		});
		expect(all).not.toContain('The sea at');
		await opened.context.close();
	});

	it('keeps what was typed in it while it is hidden, and as it moves beside a note', async () => {
		const opened = await begin('Borealis');
		const { page, project, ids } = opened;
		await call(page, 'document-open', { document: ids.Opening, preview: false });
		const frame = await pageIn(page);
		await seen(() => headed(frame)).toBe('Opening');
		await frame.locator('#note').fill('Cut at the wave');
		await openNote(page, 'Alpha', project);
		await seen(() => tabs(page)).toEqual([['Opening', 'Alpha']]);
		await page.locator('loam-editor-group [role="tab"]', { hasText: 'Alpha' }).waitFor();
		await expect.poll(() => content(page).count()).toBe(0);
		// The same page, never loaded again.
		await page.locator('loam-editor-group [role="tab"]', { hasText: 'Opening' }).click();
		expect(await noted(await pageIn(page))).toBe('Cut at the wave');
		const tab = await tabOf(page, ids.Opening);
		await call(page, 'editor-move', { tab, group: 'new' });
		await seen(() => page.locator('loam-editor-group:not([hidden])').count()).toBe(2);
		expect(await noted(await pageIn(page))).toBe('Cut at the wave');
		expect(shown()).toHaveLength(1);

		// A tab of an app's document is never unsaved, whatever its page says.
		await frame.evaluate(() =>
			(window as unknown as { tell(method: string, params: object): void }).tell(
				'dev.loam/editor-dirty',
				{ dirty: true }
			)
		);
		expect(await ask(frame, 'ping', {})).toMatchObject({ result: {} });
		const { groups } = await call<{ groups: Array<{ tabs: Array<{ dirty: boolean }> }> }>(
			page,
			'editor-get'
		);
		expect(groups.flatMap(({ tabs }) => tabs).some(({ dirty }) => dirty)).toBe(false);

		// Closed, its page has gone and nothing of it stays.
		await call(page, 'editor-close', { tab });
		await expect.poll(() => page.locator('loam-connected-document').count()).toBe(0);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('keeps its page past ten other tabs, and lets it save as the person goes to another project', async () => {
		const opened = await begin('Bootes');
		const { page, project, ids } = opened;
		await call(page, 'document-open', { document: ids.Opening, preview: false });
		const frame = await pageIn(page);
		await seen(() => headed(frame)).toBe('Opening');
		await frame.locator('#note').fill('Cut at the wave');
		for (let at = 0; at < 11; at++) await openNote(page, `Note ${at}`, project);
		// Ten notes are kept beside it, as with no such document there.
		await expect.poll(() => page.locator('loam-editor-frame').count()).toBe(11);
		const tab = await tabOf(page, ids.Opening);
		await call(page, 'editor-activate', { tab });
		expect(await noted(await pageIn(page))).toBe('Cut at the wave');
		expect(shown()).toHaveLength(1);

		// Told that it goes, it has the time to save, in its own project.
		await frame.evaluate((clip) => {
			(window as unknown as { saves: string }).saves = clip;
		}, OPENING.id);
		const { id: other } = await call<{ id: string }>(page, 'project-create', { name: 'Elsewhere' });
		await call(page, 'scope-set', { project: other });
		await seen(() => shelf.calls.filter(({ command }) => command === 'clip-note')).toEqual([
			{ command: 'clip-note', clip: OPENING.id, project, note: 'Cut at the wave' },
		]);
		await expect.poll(() => page.locator('loam-editor-frame').count()).toBe(0);
		await expect.poll(() => page.locator('loam-editor-group[data-held]').count()).toBe(0);
		// Its page does not outlast that: back in the project, it starts again.
		await call(page, 'scope-set', { project });
		await seen(async () => noted(await pageIn(page))).toBe('');
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('leaves nothing of a tab that closed before it showed anything', async () => {
		const opened = await begin('Carina');
		const { page, project, ids } = opened;
		// The area itself listens from its first document on.
		await openNote(page, 'Alpha', project);
		await page.evaluate(() => {
			const { kernel } = document.querySelector('loam-shell') as unknown as Reached;
			const left = { listeners: 0, observers: 0 };
			(window as unknown as { left: typeof left }).left = left;
			const subscribe = kernel.subscribe.bind(kernel);
			kernel.subscribe = (listener) => {
				left.listeners++;
				const stop = subscribe(listener) as () => void;
				return () => {
					left.listeners--;
					stop();
				};
			};
			window.IntersectionObserver = class extends IntersectionObserver {
				override observe(target: Element) {
					if (target.localName === 'loam-editor-frame') left.observers++;
					super.observe(target);
				}
				override disconnect() {
					left.observers--;
					super.disconnect();
				}
			};
		});
		const left = () =>
			page.evaluate(
				() => (window as unknown as { left: { listeners: number; observers: number } }).left
			);
		// Out of sight, as with its window at another section.
		await page.evaluate(() => {
			const sheet = new CSSStyleSheet();
			sheet.replaceSync('loam-shell { display: none !important; }');
			document.adoptedStyleSheets.push(sheet);
		});
		await call(page, 'document-open', { document: ids.Opening, preview: false });
		await seen(async () => (await left()).observers).toBe(1);
		expect((await left()).listeners).toBeGreaterThan(0);
		await call(page, 'editor-close', { tab: await tabOf(page, ids.Opening) });
		await seen(left).toEqual({ listeners: 0, observers: 0 });
		expect(shown()).toEqual([]);
		await opened.context.close();
	});

	it('opens beside from its row, and starts no page for a tab nobody has looked at since a reload', async () => {
		const opened = await begin('Cygnus');
		const { page, project, ids } = opened;
		const alpha = await openNote(page, 'Alpha', project);
		await openMenu(page, `doc:${ids.Opening}`);
		const items = page.locator('loam-documents-sidebar [role="menuitem"]:visible');
		expect((await items.allTextContents()).map((name) => name.trim())).toEqual([
			'Open beside',
			'Put in a folder',
			'Links',
		]);
		await items.filter({ hasText: 'Open beside' }).click();
		await seen(async () => headed(await pageIn(page))).toBe('Opening');
		expect(await tabs(page)).toEqual([['Alpha'], ['Opening']]);

		await call(page, 'document-open', { document: ids.Closing, group: 'beside', preview: false });
		await call(page, 'document-open', { document: ids.Opening, preview: false });
		await seen(async () => (await tabs(page))?.flat().length).toBeGreaterThan(2);
		await call(page, 'editor-activate', { tab: await tabOf(page, alpha) });
		shelf.calls.length = 0;
		await reloaded(page, 'ready');
		await page.locator('loam-editor-group').first().waitFor();
		const active = (await call<{ groups: Array<{ active: string }> }>(page, 'editor-get')).groups;
		const visible = page.locator('loam-editor-frame:not([hidden]) loam-connected-document');
		await seen(() => visible.count()).toBeGreaterThan(0);
		await pageIn(page, visible.first());
		// No more of them than there are groups that show one.
		expect(shown().length).toBeLessThanOrEqual(active.length);
		await seen(async () => shown().length === (await visible.count())).toBe(true);
		await opened.context.close();
	});

	it('asks an app only once a person looks, whoever opened the tab', async () => {
		const opened = await begin('Dorado');
		const { page, project, ids } = opened;
		await openNote(page, 'Alpha', project);
		// Behind what shows, for a person who goes on with that.
		await call(page, 'document-open', { document: ids.Opening, stay: 'background' });
		await page.waitForTimeout(500);
		expect(shown()).toEqual([]);
		// An agent brings one to the front, for the person whose window it is.
		const answer = (await agentCall(page, 'document-open', { document: ids.Closing })) as {
			success: boolean;
			data?: object;
		};
		expect(answer.success, JSON.stringify(answer)).toBe(true);
		// Its answer is the tab, and nothing of the app's.
		expect(Object.keys(answer.data ?? {}).sort()).toEqual(['group', 'tab']);
		expect(JSON.stringify(answer)).not.toContain('The sea at');
		await seen(async () => headed(await pageIn(page))).toBe('Closing');
		expect(shown().map(({ clip }) => clip)).toEqual([CLOSING.id]);
		const asked = (await journal(page)).filter(({ command }) => command === 'shelf-clip-get');
		expect(asked.map(({ actor }) => actor?.kind)).not.toContain('agent');
		await opened.context.close();
	});

	it('lets its page do what it may in the rail, in the project of the document', async () => {
		const opened = await begin('Eridanus');
		const { page, project, ids } = opened;
		await call(page, 'document-open', { document: ids.Opening });
		const frame = await pageIn(page);
		await seen(() => headed(frame)).toBe('Opening');
		// Its own app's tools, and no other's nor the shell's.
		for (const name of ['document-trash', 'notes-note-create', 'app-list'])
			expect((await ask(frame, 'tools/call', { name, arguments: {} })).error?.data?.code).toBe(
				'VIEW_CALL_REFUSED'
			);
		expect(
			await ask(frame, 'tools/call', { name: 'clip-note', arguments: { clip: OPENING.id } })
		).toMatchObject({ result: { structuredContent: { success: true } } });
		// One that its server holds for a person's yes, which this deployment cannot bring it, has not run (D146). The
		// kernel's `connected-page.test.ts` has one that asks.
		const shared = await ask(frame, 'tools/call', {
			name: 'clip-share',
			arguments: { clip: OPENING.id },
		});
		expect(shared.result?.structuredContent?.error?.code).toBe('MOUNT_APPROVAL_UNAVAILABLE');
		expect(shelf.calls.map(({ command }) => command)).not.toContain('clip-share');
		// Wherever the person has gone since, for as long as the page is there to ask.
		const { id: other } = await call<{ id: string }>(page, 'project-create', { name: 'Elsewhere' });
		await Promise.all([
			ask(frame, 'tools/call', { name: 'clip-note', arguments: { clip: OPENING.id } }).catch(
				() => undefined
			),
			call(page, 'scope-set', { project: other }),
		]);
		const wrote = shelf.calls.filter(({ command }) => command === 'clip-note');
		expect(wrote.length).toBeGreaterThan(0);
		expect(wrote.every((each) => each.project === project)).toBe(true);
		await expect.poll(() => page.locator('loam-connected-document').count()).toBe(0);
		await opened.context.close();
	});

	it('says that its app is not connected, over its page and in its place, and comes back with it', async () => {
		const opened = await begin('Fornax');
		const { page, project, ids } = opened;
		await call(page, 'document-open', { document: ids.Opening });
		const frame = await pageIn(page);
		await seen(() => headed(frame)).toBe('Opening');
		await frame.locator('#note').fill('Still here');
		const off = 'Shelf is not connected. Start it, then connect again.';
		try {
			await shelf.stop();
			await kernelCall(page, 'document-sync', { project });
			await seen(() => words(page).textContent()).toBe(off);
			// The page stays, with what was typed.
			expect(await noted(frame)).toBe('Still here');
			expect(await axe(page)).toEqual([]);

			await reloaded(page, 'failed');
			await seen(() => words(page).textContent()).toBe(off);
			await content(page).getByRole('heading', { name: 'Opening', level: 2 }).waitFor();
			expect(await axe(page)).toEqual([]);
			// Asked again with the app still off, it says the same, and focus stays in the tab.
			const tries = async () =>
				(await journal(page)).filter(({ command }) => command === 'app-instance-refresh').length;
			const before = await tries();
			await button(page, 'Connect again').click();
			await seen(tries).toBeGreaterThan(before);
			await content(page).locator('.quiet[aria-disabled="false"]').first().waitFor();
			await seen(() => words(page).textContent()).toBe(off);
			expect(await content(page).evaluate((element) => element.matches(':focus-within'))).toBe(
				true
			);
		} finally {
			await shelf.start();
		}
		await button(page, 'Connect again').click();
		await seen(async () => headed(await pageIn(page))).toBe('Opening');
		// The button went with what it was in, and focus is in the page, which Tab leaves.
		const inPage = () =>
			content(page).evaluate((element) => !!element.querySelector(':scope > :focus-within'));
		await expect.poll(inPage).toBe(true);
		await (await pageIn(page)).locator('#note').focus();
		await page.keyboard.press('Shift+Tab');
		await expect.poll(inPage).toBe(false);
		await opened.context.close();
	});

	it('ends with its app turned off or its document gone, and returns by itself', async () => {
		const opened = await begin('Gemini');
		const { page, project, ids } = opened;
		await call(page, 'document-open', { document: ids.Opening });
		await pageIn(page);
		await call(page, 'workspace-app-set', { instance: 'shelf', enabled: false });
		try {
			await seen(() => words(page).textContent()).toBe(
				'Shelf is turned off. Ask the owner of this workspace to turn it on.'
			);
			await expect.poll(() => content(page).locator('loam-view-frame').count()).toBe(0);
			expect(await content(page).getByRole('button').count()).toBe(0);
			// Its link says the same, as does a new tab.
			await reloaded(page);
			await seen(() => words(page).textContent()).toMatch(/^Shelf is turned off\./);
		} finally {
			await call(page, 'workspace-app-set', { instance: 'shelf', enabled: true });
		}
		await seen(async () => headed(await pageIn(page))).toBe('Opening');

		shelf.held.set(project, [CLOSING]);
		await call(page, 'document-sync', { project });
		await seen(() => words(page).textContent()).toBe(
			'No longer in Shelf. Bring it back there, or move it to the trash.'
		);
		expect(await axe(page)).toEqual([]);
		shelf.held.set(project, [{ ...OPENING, title: 'The opening' }, CLOSING]);
		await call(page, 'document-sync', { project });
		await seen(async () => headed(await pageIn(page))).toBe('The opening');
		expect(await content(page).locator('iframe').getAttribute('title')).toBe('The opening');
		// A page follows its document's new name, and does not start again.
		const before = shown().length;
		shelf.held.set(project, [{ ...OPENING, title: 'The start' }, CLOSING]);
		await call(page, 'document-sync', { project });
		await seen(() => content(page).locator('iframe').getAttribute('title')).toBe('The start');
		expect(shown()).toHaveLength(before);

		shelf.held.set(project, [CLOSING]);
		await call(page, 'document-sync', { project });
		await button(page, 'Move to trash').click();
		await expect.poll(() => page.locator('loam-connected-document').count()).toBe(0);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('says why its app did not open it, and tries again', async () => {
		const opened = await begin('Hydra');
		const { page, ids } = opened;
		shelf.refusal = {
			code: 'CLIP_BUSY',
			message: '<b>Rendering</b> now',
			suggestion: 'Wait for it to end',
		};
		await call(page, 'document-open', { document: ids.Opening });
		await seen(() => words(page).textContent()).toBe(
			'Shelf could not open this document. <b>Rendering</b> now. Wait for it to end.'
		);
		expect(await axe(page)).toEqual([]);
		shelf.refusal = undefined;
		await button(page, 'Try again').click();
		await seen(async () => headed(await pageIn(page))).toBe('Opening');
		await opened.context.close();
	});

	it('says so each time a part of Loam does not load, and never opens for good', async () => {
		const opened = await begin('Hercules');
		const { page, ids } = opened;
		await page.route(/\/assets\/view-[^/]*\.js/, (route) => route.abort());
		await call(page, 'document-open', { document: ids.Opening });
		const why = /^Loam could not open this document\. .*reload the page\.$/i;
		await seen(() => words(page).textContent()).toMatch(why);
		await button(page, 'Try again').click();
		await seen(shown).toHaveLength(2);
		await content(page).locator('.quiet[aria-disabled="false"]').first().waitFor();
		await seen(() => words(page).textContent()).toMatch(why);
		await opened.context.close();
	});

	it('ends its page where Loam cannot read how the document stands', async () => {
		const opened = await begin('Horologium');
		const { page, ids } = opened;
		await call(page, 'document-open', { document: ids.Opening });
		await seen(async () => headed(await pageIn(page))).toBe('Opening');
		await page.evaluate(() => {
			const { kernel } = document.querySelector('loam-shell') as unknown as Reached;
			const { documentPage } = kernel;
			const reach = Object.assign(window as unknown as { broken: boolean }, { broken: true });
			Object.defineProperty(kernel, 'documentPage', {
				value: (...given: unknown[]) =>
					reach.broken
						? Promise.reject(new Error('The store did not answer'))
						: documentPage(...given),
			});
		});
		// Anything that makes the tab look.
		await call(page, 'app-instance-refresh', { instance: 'shelf' });
		await seen(() => words(page).textContent()).toMatch(/^Loam could not open this document\. /);
		await expect.poll(() => content(page).locator('loam-view-frame').count()).toBe(0);
		await page.evaluate(() => {
			(window as unknown as { broken: boolean }).broken = false;
		});
		// It comes back as the tab looks again.
		await call(page, 'app-instance-refresh', { instance: 'shelf' });
		await seen(async () => headed(await pageIn(page))).toBe('Opening');
		await opened.context.close();
	});

	it('says that a page did not start in its turn, never over what came after', async () => {
		const opened = await begin('Hydrus');
		const { page, ids } = opened;
		// How each page's host says that it did not start, and the tab's next look, held.
		await call(page, 'document-open', { document: ids.Closing, preview: false });
		await pageIn(page);
		await page.evaluate(() => {
			type Options = { onSettled(failed: boolean): void };
			const held: Array<() => void> = [];
			const reach = Object.assign(window as unknown as { fail(): void }, {
				held,
				look() {
					for (const go of held.splice(0)) go();
				},
			});
			const frame = customElements.get('loam-view-frame')?.prototype as {
				configure(options: Options): void;
			};
			const { configure } = frame;
			frame.configure = function (options) {
				reach.fail = () => options.onSettled(true);
				configure.call(this, options);
			};
			const { kernel } = document.querySelector('loam-shell') as unknown as Reached;
			const { documentPage } = kernel;
			Object.defineProperty(kernel, 'documentPage', {
				configurable: true,
				value: async (id: string, options: { look?: boolean }) => {
					if (options.look)
						await new Promise<void>((resolve) => {
							held.push(resolve);
						});
					return documentPage(id, options);
				},
			});
		});
		const held = (step: 'fail' | 'look') =>
			page.evaluate((step) => (window as unknown as Record<string, () => void>)[step]?.(), step);
		// Both tabs look.
		const looks = () =>
			page.waitForFunction(() => (window as unknown as { held: unknown[] }).held.length === 2);
		await call(page, 'document-open', { document: ids.Opening, preview: false });
		await seen(async () => headed(await pageIn(page))).toBe('Opening');
		const before = shown().length;
		await call(page, 'app-instance-refresh', { instance: 'shelf' });
		await looks();
		await held('fail');
		// Every look that waits, until none does.
		const release = setInterval(() => void held('look').catch(() => undefined), 50);
		try {
			await seen(() => words(page).textContent()).toBe(
				'Shelf could not open this document. The page that Shelf has for it did not start. Try again. If it goes on, tell who makes Shelf.'
			);
			await page.waitForTimeout(500);
			await seen(() => words(page).textContent()).toContain('did not start');
			// Nobody asked for it again.
			expect(shown()).toHaveLength(before);
			// Turned off as the page fails to start, the tab says that it is off.
			await button(page, 'Try again').click();
			await seen(async () => headed(await pageIn(page))).toBe('Opening');
			await call(page, 'workspace-app-set', { instance: 'shelf', enabled: false });
			await held('fail').catch(() => undefined);
			try {
				await seen(() => words(page).textContent()).toMatch(/^Shelf is turned off\./);
				await page.waitForTimeout(300);
				expect(await words(page).textContent()).toMatch(/^Shelf is turned off\./);
			} finally {
				await call(page, 'workspace-app-set', { instance: 'shelf', enabled: true });
			}
		} finally {
			clearInterval(release);
		}
		await opened.context.close();
	});

	it('shows what Loam knows of one with no page of its own, and opens its app in the project', async () => {
		const opened = await begin('Indus', {
			clips: [],
			reels: [{ id: 'r1', title: 'Trailer', updatedAt: '2026-01-02T12:00:00Z' }],
		});
		const { page } = opened;
		await row(page, 'Trailer').click();
		await content(page).getByRole('heading', { name: 'Trailer', level: 2 }).waitFor();
		await seen(() => words(page).textContent()).toBe('Reel in Shelf');
		await content(page).getByText('Changed Jan 2, 2026').waitFor();
		expect(await axe(page)).toEqual([]);
		// By the keyboard: into it from its tab, and on to its button.
		await page.locator('loam-editor-group [role="tab"][aria-selected="true"]').focus();
		await page.keyboard.press('Enter');
		await expect
			.poll(() => content(page).evaluate((element) => element.shadowRoot?.activeElement?.localName))
			.toBe('h2');
		await page.keyboard.press('Tab');
		await page.keyboard.press('Enter');
		await expect
			.poll(async () => (await call<{ active: string | null }>(page, 'section-get')).active)
			.toBe('shelf');
		await opened.context.close();
	});

	it("shows the app's words for one where no app may show a page, as text", async () => {
		const about = `A <img src=x onerror="window.hit = 1"> ${'🌊'.repeat(400)}`;
		const opened = await begin('Lyra', { at: plain, clips: [{ ...OPENING, about }] });
		const { page, ids } = opened;
		await call(page, 'document-open', { document: ids.Opening });
		await seen(() => words(page).textContent()).toBe('Clip in Shelf');
		const summary = (await content(page).locator('.summary').textContent()) ?? '';
		expect(summary).toMatch(/^A <img src=x onerror="window\.hit = 1"> 🌊+$/u);
		expect(summary.length).toBeLessThanOrEqual(500);
		expect(await page.evaluate(() => (window as unknown as { hit?: number }).hit)).toBeUndefined();
		expect(await page.locator('loam-view-frame').count()).toBe(0);
		await opened.context.close();
	});

	it.each([
		['dark', { colorScheme: 'dark' as const }],
		['forced colors', { forcedColors: 'active' as const }],
		['a window 400 px wide', { viewport: { width: 400, height: 720 } }],
	])('holds in %s', async (name, options) => {
		const opened = await begin(name, { ...options, clips: [OPENING] });
		const { page, project, ids } = opened;
		const fits = () =>
			page.evaluate(
				() => document.documentElement.scrollWidth <= document.documentElement.clientWidth
			);
		await call(page, 'document-open', { document: ids.Opening });
		await seen(async () => headed(await pageIn(page))).toBe('Opening');
		expect(await axe(page)).toEqual([]);
		expect(await fits()).toBe(true);
		shelf.held.set(project, []);
		await call(page, 'document-sync', { project });
		await button(page, 'Move to trash').waitFor();
		expect(await axe(page)).toEqual([]);
		expect(await fits()).toBe(true);
		await opened.context.close();
	});
});
