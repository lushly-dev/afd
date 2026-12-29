/**
 * New and the documents section in Chromium (documents specification, 7 and 8; step 11): D8, and E8's last
 * shapes, the documents section's and a document's, under `base_path = "/"` and `/loam/`. With hello, notes,
 * tasks and `memos`, a fixture with a project-only type and a creator that fails; `checklist` is step 13's.
 * D10's axe runs are `documents/accessibility.test.ts`, the captures `specimen.test.ts`; the kernel's half of
 * D8, `new-list`, its recents and the palette's rows through `decideAccess`, is `kernel/src/late/new-list.test.ts`.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, type Locator, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	agentCall,
	closeAndRelease,
	type DeploymentSite,
	deploymentEntry,
	deploymentFile,
	journal,
	kernelCall,
	openShell,
	packApp,
	serveDeployment,
	settle,
	surfacesIdle,
} from '../harness';
import { expectSelectionMark } from '../selection-mark';
import { createNote, editorIdle, editorView } from './support';

const HOSTILE = '<img src=x onerror="document.title=1">';

/**
 * `memos`: a native type, `Memo`, project-only, and a creator, `Broken memo`, whose command always fails, at
 * either level. Its editor is never mounted here.
 */
async function memosApp(directory: string, creator = true): Promise<string> {
	const manifest = {
		manifest_version: 2,
		protocol: 1,
		afd_contract: '1.0',
		plugin: {
			id: 'memos',
			title: 'Memos',
			version: '0.1.0',
			description: 'A memos fixture for New.',
			kind: 'native',
			domains: ['memos'],
			license: 'MIT',
		},
		native: { entry: 'native.js' },
		app: { scope_levels: ['workspace', 'project'] },
		grants: [{ name: 'store', reason: "Keeps each memo's content." }],
		commands: [
			{
				name: 'memos-get',
				title: 'Read a memo',
				description: 'Read a memo.',
				effects: ['inspect'],
				input_schema: {
					type: 'object',
					properties: { document: { type: 'string' } },
					required: ['document'],
					additionalProperties: false,
				},
			},
			{
				name: 'memos-break',
				title: 'Break',
				description: 'Fail, always.',
				effects: ['store-write'],
				input_schema: { type: 'object', properties: {}, additionalProperties: false },
			},
		],
		ui: {
			...(creator
				? { new: [{ title: 'Broken memo', icon: 'system/warning', command: 'memos-break' }] }
				: {}),
			documents: [
				{
					id: 'memos',
					title: 'Memo',
					icon: 'system/document',
					content_schema: { type: 'object' },
					content_version: 1,
					scope_levels: ['project'],
					instance_commands: ['memos-get'],
					editor: { element: 'memos-editor' },
					binding: {
						model: 'command',
						selection: 'none',
						locator: 'none',
						conflict: 'last-writer-wins',
					},
					templates: [{ id: 'blank', title: 'Blank memo', content: {} }],
				},
			],
		},
	};
	const at = join(directory, creator ? 'memos' : 'memos-alone');
	await mkdir(at, { recursive: true });
	await writeFile(join(at, 'app-manifest.json'), `${JSON.stringify(manifest, null, '\t')}\n`);
	await writeFile(
		join(at, 'native.js'),
		`export default { sdk: 1, handlers: {
			'memos-get': async () => ({ success: true, data: {} }),
			'memos-break': async () => ({ success: false, error: { code: 'MEMO_BROKEN', message: 'The memo broke', suggestion: 'Try again later' } }),
		} };\n`
	);
	return at;
}

/** `outline`: a native app whose sidebar is a `tree`, three levels deep, its main the console. */
async function outlineApp(directory: string): Promise<string> {
	const manifest = {
		manifest_version: 2,
		protocol: 1,
		afd_contract: '1.0',
		plugin: {
			id: 'outline',
			title: 'Outline',
			version: '0.1.0',
			description: 'A tree sidebar fixture.',
			kind: 'native',
			domains: ['outline'],
			license: 'MIT',
		},
		native: { entry: 'native.js' },
		app: { scope_levels: ['workspace'] },
		commands: [
			{
				name: 'outline-tree',
				title: 'List the outline',
				description: 'The outline, as a tree.',
				effects: ['inspect'],
				input_schema: { type: 'object', properties: {}, additionalProperties: false },
			},
		],
		ui: {
			surfaces: {
				rail: { label: 'Outline', icon: 'system/folder', order: 10 },
				sidebar: { shape: 'tree', command: 'outline-tree', title: 'Outline' },
			},
		},
	};
	const at = join(directory, 'outline');
	await mkdir(at, { recursive: true });
	await writeFile(join(at, 'app-manifest.json'), `${JSON.stringify(manifest, null, '\t')}\n`);
	await writeFile(
		join(at, 'native.js'),
		`export default { sdk: 1, handlers: { 'outline-tree': async () => ({ success: true, data: { items: [
			{ id: 'guides', title: 'Guides', children: [{ id: 'start', title: 'Getting started', children: [{ id: 'install', title: 'Install', description: 'Five minutes' }] }] },
			{ id: 'reference', title: ${JSON.stringify(HOSTILE)} },
		] } }) } };\n`
	);
	return at;
}

let browser: Browser;
let fixtures: string;
let memos: string;
let memosAlone: string;
let notes: string;
let tasks: string;
let hello: string;

beforeAll(async () => {
	browser = await chromium.launch();
	fixtures = await mkdtemp(join(tmpdir(), 'loam-new-'));
	[memos, memosAlone, notes, tasks, hello] = await Promise.all([
		memosApp(fixtures),
		memosApp(fixtures, false),
		packApp('notes', 'anywhere'),
		packApp('tasks'),
		packApp('hello'),
	]);
}, 120_000);

afterAll(async () => {
	await browser?.close();
	await rm(fixtures, { recursive: true, force: true });
});

const fullDeployment = (basePath?: string) =>
	serveDeployment({
		config: deploymentFile(
			deploymentEntry('hello', hello),
			deploymentEntry('notes', notes),
			deploymentEntry('tasks', tasks),
			deploymentEntry('memos', memos)
		),
		...(basePath ? { basePath } : {}),
	});

/** What the shell's deep DOM holds of `selector`'s text, through every open shadow root. */
const deepText = (page: Page, selector: string) =>
	page.evaluate((selector) => {
		const out: string[] = [];
		const walk = (root: Document | ShadowRoot) => {
			for (const element of root.querySelectorAll(selector))
				out.push(element.textContent?.trim() ?? '');
			for (const element of root.querySelectorAll('*'))
				if (element.shadowRoot) walk(element.shadowRoot);
		};
		walk(document);
		return out;
	}, selector);

/** The focused element, through open shadow roots. */
const focusedOn = (page: Page) =>
	page.evaluate(() => {
		let element: Element | null = document.activeElement;
		const chain: Element[] = [];
		while (element) {
			chain.push(element);
			element = element.shadowRoot?.activeElement ?? null;
		}
		const last = chain.at(-1);
		// A menu item delegates focus to its control, whose text is its host's, slotted.
		const named = [...chain].reverse().find((each) => each.textContent?.trim());
		return {
			tag: last?.localName ?? '',
			role: last?.getAttribute('role') ?? null,
			text: named?.textContent?.trim() ?? '',
		};
	});

const newButton = (page: Page) => page.locator('loam-documents-sidebar .new > button');
const menuItems = (page: Page) => page.locator('loam-new-menu violet-menu-item');
const tree = (page: Page) => page.locator('loam-sidebar loam-documents-sidebar loam-tree');
const row = (page: Page, id: string) => tree(page).locator(`violet-tree-item[data-id="${id}"]`);
/**
 * Focus a row just made. A branch's first row joins the page before the group that holds it shows, and focus
 * on a hidden row goes nowhere: `focus()` waits for the row to be there, not to be shown (#5604).
 */
const focusNewRow = async (page: Page, id: string) => {
	await row(page, id).waitFor();
	await row(page, id).focus();
};

const chooseStatus = async (section: Locator, value: 'active' | 'archived' | 'trashed') => {
	const status = section.locator('violet-select[data-ref="status"]');
	await status.locator('button.trigger').click();
	await status.locator(`violet-option[value="${value}"]`).click();
};

async function documentsSection(page: Page, project?: string): Promise<void> {
	if (project !== undefined) await kernelCall(page, 'scope-set', { project });
	await kernelCall(page, 'section-open', { section: 'documents' });
	await editorIdle(page);
	await tree(page).locator('violet-tree').waitFor();
	await settle(page);
}

describe('P2-D8: New', () => {
	let site: DeploymentSite;
	beforeAll(async () => {
		site = await fullDeployment();
	});
	afterAll(async () => {
		await site?.close();
	});

	it('P2-D8: the menu by keyboard: Enter and ArrowDown open it on its first item, ArrowUp on its last, one plain list by name, Escape returns to the button', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await surfacesIdle(page);
		await documentsSection(page);
		const button = newButton(page);
		expect(await button.getAttribute('aria-haspopup')).toBe('menu');
		expect(await button.getAttribute('aria-expanded')).toBe('false');
		await button.focus();
		await page.keyboard.press('Enter');
		await expect.poll(() => button.getAttribute('aria-expanded')).toBe('true');
		// At workspace level: memos' creator and notes' type, by name, each by its own name. Memos' own type is made in a
		// project, so it is in One-offs from here (#5769), after them.
		await expect
			.poll(() => menuItems(page).allTextContents())
			.toEqual(['Broken memo', 'Note', 'Memo', 'Choose a project instead']);
		expect(await page.locator('loam-new-menu [role="group"] .heading').allTextContents()).toEqual([
			'In One-offs',
		]);
		// What a screen reader names each is what the page shows.
		expect(await page.locator('loam-new-menu violet-menu').ariaSnapshot()).toBe(
			[
				'- menu "New":',
				'  - menuitem "Broken memo"',
				'  - menuitem "Note"',
				'  - group "In One-offs":',
				'    - text: In One-offs',
				'    - menuitem "Memo"',
				'  - separator',
				'  - menuitem "Choose a project instead"',
			].join('\n')
		);
		await expect.poll(async () => (await focusedOn(page)).text).toBe('Broken memo');
		await page.keyboard.press('ArrowDown');
		expect((await focusedOn(page)).text).toBe('Note');
		await page.keyboard.press('Home');
		expect((await focusedOn(page)).text).toBe('Broken memo');
		await page.keyboard.press('End');
		expect((await focusedOn(page)).text).toBe('Choose a project instead');
		await page.keyboard.press('ArrowUp');
		expect((await focusedOn(page)).text).toBe('Memo');
		await page.keyboard.press('Escape');
		await expect.poll(() => button.getAttribute('aria-expanded')).toBe('false');
		await expect.poll(async () => (await focusedOn(page)).text).toBe('New');
		// ArrowDown on the button opens the menu on its first item, ArrowUp on its last (APG's menu button).
		await page.keyboard.press('ArrowDown');
		await expect.poll(() => button.getAttribute('aria-expanded')).toBe('true');
		await expect.poll(async () => (await focusedOn(page)).text).toBe('Broken memo');
		await page.keyboard.press('Escape');
		await expect.poll(async () => (await focusedOn(page)).text).toBe('New');
		await page.keyboard.press('ArrowUp');
		await expect.poll(() => button.getAttribute('aria-expanded')).toBe('true');
		await expect.poll(async () => (await focusedOn(page)).text).toBe('Choose a project instead');
		await page.keyboard.press('Escape');
		await expect.poll(() => button.getAttribute('aria-expanded')).toBe('false');
		// A second press of the button while it is open closes it.
		await button.click();
		await expect.poll(() => button.getAttribute('aria-expanded')).toBe('true');
		await button.click();
		await expect.poll(() => button.getAttribute('aria-expanded')).toBe('false');
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('P2-D8: a template creates, opens and focuses a document, kept as a recent and first by scope; a creator runs', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await surfacesIdle(page);
		await documentsSection(page);
		await newButton(page).click();
		await menuItems(page).first().waitFor();
		// After memos' creator, which is first.
		await page.keyboard.press('ArrowDown');
		await page.keyboard.press('Enter');
		await editorIdle(page);
		await expect
			.poll(async () => (await editorView(page))?.[0]?.tabs.map((tab) => tab.name))
			.toEqual(['Blank note']);
		// Focus goes to the new editor (7).
		await expect.poll(async () => (await focusedOn(page)).tag).toBe('textarea');
		const entries = await journal(page);
		const created = entries.find((entry) => entry.command === 'document-create');
		expect(created?.input).toMatchObject({ type: 'notes', template: 'blank', recent: true });
		const open = entries.find((entry) => entry.command === 'document-open');
		expect(open?.input).toMatchObject({ preview: false });
		// In Atlas: the recent first, then by the rail's order.
		await kernelCall(page, 'project-create', { name: 'Atlas' });
		await kernelCall(page, 'scope-set', { project: 'atlas' });
		await settle(page);
		const listed = (await kernelCall(page, 'new-list')) as {
			data: { items: Array<{ title: string; recent?: boolean }> };
		};
		// Tasks' rail order is 30; notes and memos have no rail entry, so they come after it.
		expect(listed.data.items.map((item) => `${item.title}${item.recent ? '*' : ''}`)).toEqual([
			'Blank note*',
			'Task',
			'Blank memo',
			'Broken memo',
		]);
		await newButton(page).click();
		await expect
			.poll(() => menuItems(page).allTextContents())
			.toEqual(['Broken memo', 'Memo', 'Note', 'Task', 'Folder']);
		expect(await page.locator('loam-new-menu [role="group"]').count()).toBe(0);
		// A creator's command runs: tasks' blank task, in Atlas.
		await menuItems(page).filter({ hasText: 'Task' }).click();
		await settle(page);
		const tasksAdded = (await journal(page)).filter((entry) => entry.command === 'tasks-add-blank');
		expect(tasksAdded.map((entry) => entry.success)).toEqual([true]);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it("P2-D8: a creator's failure is a danger toast", async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await surfacesIdle(page);
		await documentsSection(page);
		await newButton(page).click();
		await menuItems(page).filter({ hasText: 'Broken memo' }).click();
		const toast = page.locator('loam-toast[tone="danger"]');
		await toast.waitFor();
		const said = await toast.evaluate((element) => element.shadowRoot?.textContent ?? '');
		expect(said).toContain('Broken memo could not be created: The memo broke (MEMO_BROKEN)');
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('P2-D8: the palette lists New: <title> for a query starting new, and opens a document by its title', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await surfacesIdle(page);
		await createNote(page, 'Roadmap');
		await settle(page);
		await page.evaluate(() =>
			(
				document.querySelector('loam-shell') as unknown as {
					openPalette(q?: string): Promise<void>;
				}
			).openPalette()
		);
		const field = page.locator('loam-palette input.field');
		await field.waitFor();
		await field.fill('new');
		await expect
			.poll(() => page.locator('loam-palette violet-option .result-name').allTextContents())
			.toEqual(expect.arrayContaining(['New: Note', 'New: Broken memo']));
		await field.fill('roadmap');
		await expect
			.poll(() => page.locator('loam-palette violet-option .result-name').allTextContents())
			.toContain('Roadmap');
		await page.locator('loam-palette violet-option', { hasText: 'Roadmap' }).click();
		await editorIdle(page);
		await expect
			.poll(async () => (await editorView(page))?.[0]?.tabs.map((tab) => tab.name))
			.toEqual(['Roadmap']);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});
});

describe('P2-D8: New with only a project-only type', () => {
	it('P2-D8: offers the project-only type in One-offs at workspace level, and here in a project', async () => {
		const site = await serveDeployment({
			config: deploymentFile(deploymentEntry('memos', memosAlone)),
		});
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await surfacesIdle(page);
		await documentsSection(page);
		await newButton(page).click();
		await expect
			.poll(() => menuItems(page).allTextContents())
			.toEqual(['Memo', 'Choose a project instead']);
		expect(
			await page
				.locator('loam-new-menu')
				.getByRole('group', { name: 'In One-offs' })
				.locator('violet-menu-item')
				.allTextContents()
		).toEqual(['Memo']);
		// A menu from the workspace must close on a project change. App creation is on the rail.
		expect(await page.locator('loam-new-menu violet-menu-item[data-new="app"]').count()).toBe(0);
		expect(await page.getByRole('button', { name: 'New app', exact: true }).isVisible()).toBe(true);
		await kernelCall(page, 'project-create', { name: 'Atlas' });
		await kernelCall(page, 'scope-set', { project: 'atlas' });
		await settle(page);
		await expect.poll(() => newButton(page).getAttribute('aria-expanded')).toBe('false');
		await newButton(page).click();
		await expect.poll(() => menuItems(page).allTextContents()).toEqual(['Memo', 'Folder']);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
		await site.close();
	});

	it('#5769: what One-offs takes is under one heading, by name, and is made there wherever the person goes', async () => {
		const site = await serveDeployment({
			config: deploymentFile(
				deploymentEntry('notes', await packApp('notes')),
				deploymentEntry('memos', memosAlone)
			),
		});
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await surfacesIdle(page);
		await kernelCall(page, 'project-create', { name: 'Atlas' });
		const offered = () =>
			page.locator('loam-new-menu .heading, loam-new-menu violet-menu-item').allTextContents();
		await documentsSection(page);
		await newButton(page).click();
		await expect.poll(offered).toEqual(['In One-offs', 'Memo', 'Note', 'Choose a project instead']);
		await page.keyboard.press('Escape');
		// They leave for Atlas as soon as One-offs is made: the note is still made where New said.
		await page.evaluate(() => {
			const { kernel } = document.querySelector('loam-shell') as unknown as {
				kernel: {
					call(name: string, input: object): Promise<unknown>;
					subscribe(listener: (event: { command: string }) => void): () => void;
				};
			};
			const stop = kernel.subscribe(({ command }) => {
				if (command !== 'project-create') return;
				stop();
				void kernel.call('scope-set', { project: 'atlas' });
			});
		});
		await newButton(page).click();
		await menuItems(page).filter({ hasText: 'Note' }).click();
		const held = async (project: string) =>
			(
				(await kernelCall(page, 'document-list', { project })) as {
					data?: { documents: Array<{ type: string }> };
				}
			).data?.documents.map(({ type }) => type) ?? [];
		await expect.poll(() => held('one-offs')).toEqual(['notes']);
		expect(await held('atlas')).toEqual([]);
		await expect
			.poll(async () => (await editorView(page))?.[0]?.tabs.map((tab) => tab.name))
			.toEqual(['Blank note']);
		// A project somebody gave another name is called what it is called.
		await kernelCall(page, 'project-update', { project: 'one-offs', name: 'Odds and ends' });
		await kernelCall(page, 'scope-set', { project: null });
		await settle(page);
		await documentsSection(page);
		await newButton(page).click();
		// The note made last moves nothing: the list is by name.
		await expect
			.poll(offered)
			.toEqual(['In Odds and ends', 'Memo', 'Note', 'Choose a project instead']);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
		await site.close();
	});

	it('#5769: New closes for the next person, and offers nothing twice when the types cannot be read', async () => {
		const site = await serveDeployment({
			config: deploymentFile(
				deploymentEntry('notes', await packApp('notes', 'anywhere')),
				deploymentEntry('memos', memosAlone)
			),
		});
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await surfacesIdle(page);
		const offered = () =>
			page.locator('loam-new-menu .heading, loam-new-menu violet-menu-item').allTextContents();
		const signIn = () =>
			kernelCall(page, 'auth-sign-in', {
				method: 'credentials',
				email: 'ada@example.com',
				password: 'x',
			});
		await signIn();
		// Renamed, and closed to everybody else since.
		await kernelCall(page, 'project-create', {
			name: 'Private work',
			slug: 'one-offs',
			access: { mode: 'restricted', members: ['mock-user-ada@example.com'] },
		});
		await documentsSection(page);
		await newButton(page).click();
		await expect.poll(offered).toContain('In Private work');
		await page.keyboard.press('Escape');
		const answer = (given: boolean) =>
			page.locator('loam-new-menu').evaluate((element, given) => {
				const menu = element as unknown as {
					host: { kernel: { call(name: string, ...rest: unknown[]): Promise<unknown> } } | null;
				};
				const shell = document.querySelector('loam-shell') as unknown as typeof menu.host & object;
				const { kernel } = shell;
				const call = async (name: string, ...rest: unknown[]) =>
					name === 'document-type-list'
						? { success: false, error: { code: 'FAILED', message: 'Not now' } }
						: kernel.call(name, ...rest);
				menu.host = given
					? ({ ...shell, kernel: { ...kernel, call }, ownerDocument: document } as typeof menu.host)
					: shell;
			}, given);
		await answer(true);
		await newButton(page).click();
		// Without the types' names, a template has its own.
		await expect.poll(offered).toEqual(['Blank note']);
		await page.keyboard.press('Escape');
		await answer(false);
		await newButton(page).click();
		await expect.poll(offered).toContain('In Private work');
		// An agent that reads who is signed in closes nothing.
		await kernelCall(page, 'auth-session-get');
		expect(await newButton(page).getAttribute('aria-expanded')).toBe('true');
		// Signing out on this computer's own page marks no change of actor.
		await kernelCall(page, 'auth-sign-out');
		await expect.poll(offered).toEqual([]);
		expect(await newButton(page).getAttribute('aria-expanded')).toBe('false');
		// What one person chose is not made as the next, who came while its code was loading.
		let load = (): void => {};
		const loading = new Promise<void>((resolve) => {
			load = resolve;
		});
		await page.route('**/assets/run-new-*', async (route) => {
			await loading;
			await route.continue();
		});
		await newButton(page).click();
		const asked = page.waitForResponse(/run-new-/);
		await menuItems(page).filter({ hasText: 'Note' }).click();
		await signIn();
		load();
		await (await asked).finished();
		await page.waitForTimeout(500);
		const made = async () =>
			(
				(await kernelCall(page, 'document-list', { project: 'all' })) as {
					data?: { total: number };
				}
			).data?.total;
		expect(await made()).toBe(0);
		expect(await page.locator('loam-toast').count()).toBe(0);
		// The next one chosen is.
		await newButton(page).click();
		await menuItems(page).filter({ hasText: 'Note' }).click();
		await expect.poll(made).toBe(1);
		// Nor is what they chose in the palette, when they leave as it closes.
		const refused = page.evaluate(() => {
			type Call = (name: string, ...rest: unknown[]) => Promise<unknown>;
			const shell = document.querySelector('loam-shell') as unknown as {
				kernel: {
					call: Call;
					personCall(): Call;
					subscribe(listener: (event: { command: string; success: boolean }) => void): () => void;
				};
			};
			const real = shell.kernel;
			// The palette closes as whoever chose in it.
			const personCall = () => {
				const call = real.personCall();
				return (async (name, ...rest) => {
					const answer = await call(name, ...rest);
					if (name === 'palette-close') await real.call('auth-sign-out');
					return answer;
				}) satisfies Call;
			};
			Object.defineProperty(shell, 'kernel', {
				value: { ...real, personCall },
				configurable: true,
			});
			return new Promise((told) => {
				real.subscribe(({ command, success }) => command === 'toast-show' && told(success));
			});
		});
		await page.evaluate(() =>
			(
				document.querySelector('loam-shell') as unknown as {
					openPalette(q?: string): Promise<void>;
				}
			).openPalette('new note')
		);
		await page.locator('loam-palette violet-option', { hasText: 'New: Note' }).click();
		expect(await refused).toBe(false);
		await signIn();
		expect(await made()).toBe(1);
		expect(await page.locator('loam-toast').count()).toBe(0);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
		await site.close();
	});

	/** Notes as it ships, with how many documents One-offs holds and the project the page is in. */
	const openNotes = async () => {
		const site = await serveDeployment({
			config: deploymentFile(deploymentEntry('notes', await packApp('notes'))),
		});
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await surfacesIdle(page);
		const places = async () => {
			const { data } = (await kernelCall(page, 'document-list', { project: 'one-offs' })) as {
				data?: { total: number };
			};
			return data?.total ?? 0;
		};
		const inOneOffs = async () => {
			const { data } = (await kernelCall(page, 'scope-get')) as {
				data: { project?: { slug: string; purpose: string; access: { mode: string } } };
			};
			return data.project;
		};
		return { site, opened, page, places, inOneOffs };
	};

	it('#5769: a note begun outside a project is made in One-offs, which the first one makes', async () => {
		const { site, opened, page, places, inOneOffs } = await openNotes();
		// Asked for outright, by an agent too, it is refused with where to make it.
		for (const refused of [
			await kernelCall(page, 'document-create', { type: 'notes' }),
			await agentCall(page, 'document-create', { type: 'notes', project: null }),
		]) {
			expect(refused).toMatchObject({
				error: {
					code: 'DOCUMENT_SCOPE_UNSUPPORTED',
					suggestion: expect.stringContaining("'one-offs'"),
				},
			});
		}
		await documentsSection(page);
		// The page begins at the top of main: an editor area with no tab takes no room above it.
		const top = async (name: string) => (await page.locator(name).first().boundingBox())?.y;
		expect(await top('loam-documents-section')).toBe(await top('loam-main'));
		await newButton(page).click();
		await menuItems(page).filter({ hasText: 'Note' }).click();
		await expect.poll(places).toBe(1);
		expect(await inOneOffs()).toMatchObject({
			slug: 'one-offs',
			purpose: 'Small things that belong to no other project, for everybody to see.',
			access: { mode: 'workspace' },
		});
		await expect
			.poll(async () => (await editorView(page))?.[0]?.tabs.map((tab) => tab.name))
			.toEqual(['Blank note']);
		// The next, from the palette, goes to the same project.
		await kernelCall(page, 'scope-set', { project: null });
		await settle(page);
		await page.evaluate(() =>
			(
				document.querySelector('loam-shell') as unknown as {
					openPalette(q?: string): Promise<void>;
				}
			).openPalette('new note')
		);
		const option = page.locator('loam-palette violet-option', { hasText: 'New: Note' });
		await expect.poll(() => option.textContent()).toContain('in One-offs');
		await option.click();
		await expect.poll(places).toBe(2);
		expect((await inOneOffs())?.slug).toBe('one-offs');
		const projects = (await kernelCall(page, 'project-list')) as { data: { total: number } };
		expect(projects.data.total).toBe(1);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
		await site.close();
	});

	it('#5769: an archived One-offs takes nothing more, and says why by the name it has now', async () => {
		const { site, opened, page, places, inOneOffs } = await openNotes();
		await documentsSection(page);
		await newButton(page).click();
		await menuItems(page).filter({ hasText: 'Note' }).click();
		await expect.poll(places).toBe(1);
		await kernelCall(page, 'project-update', { project: 'one-offs', name: 'Odds and ends' });
		await kernelCall(page, 'project-archive', { project: 'one-offs' });
		await kernelCall(page, 'scope-set', { project: null });
		await settle(page);
		await documentsSection(page);
		await newButton(page).click();
		await menuItems(page).filter({ hasText: 'Note' }).click();
		const toast = page.locator('loam-toast[tone="danger"]');
		await toast.waitFor();
		expect(await toast.evaluate((element) => element.shadowRoot?.textContent)).toContain(
			'Odds and ends is archived, or not open to everybody (ONE_OFFS_CLOSED). Choose another project'
		);
		expect(await places()).toBe(1);
		// They are left where they were.
		expect(await inOneOffs()).toBeNull();
		// Or they choose a project themselves.
		await documentsSection(page);
		await newButton(page).click();
		await menuItems(page).filter({ hasText: 'Choose a project instead' }).click();
		await page.locator('loam-projects-section h1', { hasText: 'Projects' }).waitFor();
		expect(opened.errors).toEqual([]);
		await opened.context.close();
		await site.close();
	});
});

describe('P2-D8: the documents section', () => {
	let site: DeploymentSite;
	beforeAll(async () => {
		site = await fullDeployment();
	});
	afterAll(async () => {
		await site?.close();
	});

	it('P2-D8: a project refresh keeps focus on the same project', async () => {
		const { page, context } = await openShell(browser, site.root);
		try {
			await surfacesIdle(page);
			for (const name of ['Atlas', 'Beacon']) await kernelCall(page, 'project-create', { name });
			const picker = page.locator('loam-project-links');
			const atlas = picker.getByRole('button', { name: 'Atlas' });
			await atlas.focus();
			await kernelCall(page, 'project-update', { project: 'beacon', name: 'North' });
			await picker.getByRole('button', { name: 'North' }).waitFor();
			expect(await atlas.evaluate((button) => button.matches(':focus'))).toBe(true);
		} finally {
			await context.close();
		}
	});

	it('P2-D8: a previous project cannot announce a document in the new project', async () => {
		const { page, context } = await openShell(browser, site.root);
		try {
			await surfacesIdle(page);
			for (const name of ['Atlas', 'Beacon']) await kernelCall(page, 'project-create', { name });
			await documentsSection(page, 'atlas');
			const id = await createNote(page, 'Atlas brief');
			await focusNewRow(page, `doc:${id}`);
			await page.keyboard.press('Shift+F10');
			await tree(page).locator('.menu [data-action="trash"]').click();
			const status = page.locator('loam-documents-sidebar .said');
			await expect.poll(() => status.textContent()).toContain('Atlas brief');
			await documentsSection(page, 'beacon');
			await expect.poll(() => page.locator('loam-sidebar').getAttribute('heading')).toBe('Beacon');
			expect(await status.textContent()).toBe('');
		} finally {
			await context.close();
		}
	});

	it('P2-D8: a delayed Links response cannot replace another project’s dialog', async () => {
		const { page, context } = await openShell(browser, site.root);
		try {
			await surfacesIdle(page);
			for (const name of ['Atlas', 'Beacon']) await kernelCall(page, 'project-create', { name });
			const links = async (project: string) => {
				await documentsSection(page, project);
				const id = await createNote(page, project);
				await focusNewRow(page, `doc:${id}`);
				await page.keyboard.press('Shift+F10');
				await tree(page).locator('.menu [data-action="links"]').click();
			};
			const dialog = page.locator('loam-documents-sidebar dialog');
			await page.evaluate(() => {
				const { kernel } = document.querySelector('loam-shell') as unknown as {
					kernel: { call(name: string, ...args: unknown[]): Promise<unknown> };
				};
				const call = kernel.call.bind(kernel);
				kernel.call = async (name, ...args) => {
					if (name !== 'document-link-list') return call(name, ...args);
					kernel.call = call;
					await new Promise<void>((resolve) =>
						document.addEventListener('finish-links', () => resolve(), { once: true })
					);
					return {
						success: true,
						data: { in: [], out: [{ document: { title: 'Atlas private', status: 'active' } }] },
					};
				};
			});
			await links('atlas');
			await dialog.waitFor();
			await links('beacon');
			await dialog.getByText('No links yet').waitFor();
			await page.evaluate(() => document.dispatchEvent(new Event('finish-links')));
			await settle(page);
			expect(await dialog.locator('h2').textContent()).toBe('Links of beacon');
			expect(await dialog.locator('table').textContent()).not.toContain('Atlas private');
		} finally {
			await context.close();
		}
	});

	it.each([390, 1280])(
		'P2-D8: project home and the editor keep one scoped document tree at %ipx',
		async (width) => {
			const opened = await openShell(browser, site.root, { viewport: { width, height: 844 } });
			const { page } = opened;
			try {
				await surfacesIdle(page);
				for (const name of ['Atlas', 'Beacon']) await kernelCall(page, 'project-create', { name });
				const sidebar = page.locator('loam-sidebar');
				const toggle = page.locator('loam-titlebar [data-toggle="sidebar"]');
				const show = async () => {
					if (width === 390 && !(await sidebar.isVisible())) await toggle.click();
				};
				await show();
				await sidebar.getByRole('button', { name: 'Atlas', exact: true }).click();
				await page.locator('loam-projects-section h1').waitFor();
				await expect.poll(() => sidebar.getAttribute('heading')).toBe('Atlas');
				expect(await toggle.getAttribute('aria-disabled')).toBeNull();
				await show();
				await newButton(page).click();
				await menuItems(page).filter({ hasText: 'Note' }).click();
				await page.locator('notes-editor').first().waitFor();
				await editorIdle(page);
				if (width === 390) await expect.poll(() => sidebar.isVisible()).toBe(false);
				await show();
				const recent = tree(page).locator('violet-tree-item[data-id^="doc:"]');
				await expect.poll(() => recent.count()).toBe(1);
				expect(
					await recent.first().locator('violet-icon[icon="system/document"]').count()
				).toBeGreaterThan(0);
				const id = (await recent.first().getAttribute('data-id'))?.slice('doc:'.length);
				await kernelCall(page, 'document-rename', { document: id, title: 'Atlas brief' });
				await expect
					.poll(() => recent.first().getAttribute('aria-label'))
					.toBe('Atlas brief, Note');
				await kernelCall(page, 'project-update', { project: 'atlas', name: 'Atlas North' });
				await expect.poll(() => sidebar.getAttribute('heading')).toBe('Atlas North');
				await kernelCall(page, 'scope-set', { project: 'beacon', app: null });
				await expect.poll(() => sidebar.getAttribute('heading')).toBe('Beacon');
				await show();
				await expect.poll(() => recent.count()).toBe(0);
				expect(await sidebar.getByText('Atlas brief').count()).toBe(0);
				await kernelCall(page, 'scope-set', { project: 'atlas', app: null });
				await expect.poll(() => sidebar.getAttribute('heading')).toBe('Atlas North');
				await show();
				await row(page, `doc:${id}`).locator(':scope > .label').click();
				await page.locator('notes-editor').first().waitFor();
				await editorIdle(page);
				await expect
					.poll(async () => (await editorView(page))?.[0]?.tabs[0]?.name)
					.toContain('Atlas brief');
				expect(opened.errors).toEqual([]);
			} finally {
				await opened.context.close();
			}
		}
	);

	it('P2-D8: the tree is one list by name, then Trash; a press opens a preview, a second press keeps it, Enter keeps it', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await surfacesIdle(page);
		const one = await createNote(page, 'One');
		const two = await createNote(page, 'Two');
		await kernelCall(page, 'document-trash', { document: await createNote(page, 'Gone') });
		await documentsSection(page);
		expect(
			await tree(page)
				.locator(':scope violet-tree > violet-tree-item')
				// An open branch has no label: it is named by its content, which is its title.
				.evaluateAll((items) =>
					items.map((item) => {
						const title = item.querySelector(':scope > .label')?.textContent;
						const name = item.getAttribute('aria-label') ?? `${title}, by content`;
						return `${name} ${item.getAttribute('aria-expanded')}`;
					})
				)
		).toEqual(['One, Note null', 'Two, Note null', 'Trash false']);
		expect(await tree(page).locator('violet-tree').getAttribute('aria-label')).toBe('Documents');
		expect(await row(page, `doc:${two}`).getAttribute('aria-label')).toBe('Two, Note');
		// With no tab, main is the list.
		expect(await page.locator('loam-main loam-documents-section h1').textContent()).toBe(
			'Documents'
		);
		// A press opens a preview.
		await row(page, `doc:${one}`).locator(':scope > .label').click();
		await editorIdle(page);
		await expect
			.poll(async () => (await editorView(page))?.[0]?.tabs.map((tab) => tab.name))
			.toEqual(['One (preview)']);
		expect(await page.locator('loam-main loam-documents-section').count()).toBe(0);
		// A second press on the same row keeps it.
		await row(page, `doc:${one}`).locator(':scope > .label').click();
		await editorIdle(page);
		await expect
			.poll(async () => (await editorView(page))?.[0]?.tabs.map((tab) => tab.name))
			.toEqual(['One']);
		// Open, a branch gives up its label: the rows beneath it would be text its name lacks. Enter on a row keeps it.
		await row(page, 'trash').locator(':scope > .label').click();
		await expect.poll(() => row(page, 'trash').getAttribute('aria-label')).toBeNull();
		await row(page, `doc:${two}`).focus();
		await page.keyboard.press('Enter');
		await editorIdle(page);
		await expect
			.poll(async () => (await editorView(page))?.[0]?.tabs.map((tab) => tab.name))
			.toEqual(['One', 'Two']);
		// #712: a listbox's `handleFocus` moved its active row to the selected one as focus entered, so a press
		// landed on another row than the one under the pointer. Here focus enters the tree from outside, with
		// another row selected and active: the mousedown must focus the row under the pointer, not that one.
		expect(
			await tree(page).evaluate((element) => (element as unknown as { selected: string }).selected)
		).toBe(`doc:${two}`);
		await newButton(page).focus();
		const box = await row(page, `doc:${one}`).locator(':scope > .label').boundingBox();
		if (!box) throw new Error('no row');
		await page.mouse.move(box.x + 4, box.y + box.height / 2);
		await page.mouse.down();
		expect(
			await page.evaluate(() => {
				let element: Element | null = document.activeElement;
				while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
				return (element as HTMLElement | null)?.dataset.id;
			})
		).toBe(`doc:${one}`);
		await page.mouse.up();
		expect(
			await tree(page).evaluate((element) => (element as unknown as { selected: string }).selected)
		).toBe(`doc:${one}`);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('P2-D8: each row has its menu: Rename, Links, Trash, then Restore from the Trash branch', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await surfacesIdle(page);
		const id = await createNote(page, 'Draft');
		await documentsSection(page);
		const recent = row(page, `doc:${id}`);
		expect(await recent.getAttribute('aria-keyshortcuts')).toBe('Shift+F10');
		// A branch has no actions, so no button and no keys (A-S1); no row repeats the keys as a description.
		expect(await row(page, 'trash').getAttribute('aria-keyshortcuts')).toBeNull();
		expect(await row(page, 'trash').locator(':scope > button.more').count()).toBe(0);
		expect(await recent.getAttribute('aria-describedby')).toBeNull();
		await recent.focus();
		await page.keyboard.press('Shift+F10');
		const menu = tree(page).locator('.menu');
		await expect.poll(() => menu.getAttribute('aria-label')).toBe('Actions for Draft');
		expect(await menu.locator('[role="menuitem"]').allTextContents()).toEqual([
			'Open beside',
			'Rename',
			'Move to a project',
			'Links',
			'Trash',
		]);
		expect((await focusedOn(page)).text).toBe('Open beside');
		await page.keyboard.press('Escape');
		await expect.poll(async () => (await focusedOn(page)).text).toContain('Draft');
		// Rename, in the section's dialog.
		await recent.focus();
		await page.keyboard.press('Shift+F10');
		await page.keyboard.press('ArrowDown');
		await page.keyboard.press('Enter');
		const dialog = page.locator('loam-documents-sidebar dialog');
		await expect
			.poll(() => dialog.evaluate((element) => (element as HTMLDialogElement).open))
			.toBe(true);
		const field = dialog.locator('input.field');
		await field.fill('Plan');
		await page.keyboard.press('Enter');
		await expect.poll(() => row(page, `doc:${id}`).getAttribute('aria-label')).toBe('Plan, Note');
		await expect.poll(async () => (await focusedOn(page)).text).toContain('Plan');
		// Links: that document's rows by document-link-list, whose command is step 12's; until then it says so.
		await recent.focus();
		await page.keyboard.press('Shift+F10');
		await tree(page).locator('.menu [data-action="links"]').click();
		await expect.poll(() => dialog.locator('h2').textContent()).toBe('Links of Plan');
		await page.keyboard.press('Escape');
		// Trash, then Restore from the Trash branch.
		await recent.focus();
		await page.keyboard.press('Shift+F10');
		await tree(page).locator('.menu [data-action="trash"]').click();
		await settle(page);
		await expect.poll(() => row(page, `doc:${id}`).count()).toBe(0);
		await row(page, 'trash').locator(':scope > .label').click();
		const trashed = row(page, `trash:${id}`);
		await trashed.waitFor();
		expect(await trashed.getAttribute('aria-label')).toMatch(
			/^Plan, Trashed .+, kept until .+, Note$/
		);
		await trashed.focus();
		await page.keyboard.press('Shift+F10');
		expect(await tree(page).locator('.menu [role="menuitem"]').allTextContents()).toEqual([
			'Restore',
			'Links',
		]);
		await page.keyboard.press('Enter');
		await settle(page);
		await expect.poll(() => row(page, `doc:${id}`).count()).toBe(1);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it("P2-D8: the list's filter, type and status, and the trash's Restore", async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await surfacesIdle(page);
		const roadmap = await createNote(page, 'Roadmap');
		await createNote(page, 'Ideas');
		await documentsSection(page);
		const section = page.locator('loam-main loam-documents-section');
		const titles = () => section.locator('tbody tr td:first-child').allTextContents();
		await expect.poll(titles).toEqual(expect.arrayContaining(['Roadmap', 'Ideas']));
		await section.locator('input[type="search"]').fill('road');
		await expect.poll(titles).toEqual(['Roadmap']);
		await expect.poll(() => section.locator('.said').textContent()).toBe('1 document');
		await section.locator('input[type="search"]').fill('');
		await expect.poll(titles).toEqual(expect.arrayContaining(['Roadmap', 'Ideas']));
		// #1484: Type and Tag violet-select pickers filter and clear back to All types / Any tag.
		await kernelCall(page, 'document-update', { document: roadmap, tags: ['q4'] });
		await expect
			.poll(() => section.locator('violet-select[data-ref="tag"] violet-option').allTextContents())
			.toContain('q4');
		const choosePicker = async (ref: 'type' | 'tag', optionText: string) => {
			const picker = section.locator(`violet-select[data-ref="${ref}"]`);
			await picker.locator('button.trigger').click();
			await picker.locator('violet-option', { hasText: optionText }).click();
		};
		await choosePicker('type', 'Memo');
		await expect.poll(titles).toEqual([]);
		await choosePicker('type', 'All types');
		await expect.poll(titles).toEqual(expect.arrayContaining(['Roadmap', 'Ideas']));
		await choosePicker('tag', 'q4');
		await expect.poll(titles).toEqual(['Roadmap']);
		await choosePicker('tag', 'Any tag');
		await expect.poll(titles).toEqual(expect.arrayContaining(['Roadmap', 'Ideas']));
		await kernelCall(page, 'document-trash', { document: roadmap });
		await expect.poll(titles).toEqual(['Ideas']);
		await chooseStatus(section, 'trashed');
		await expect.poll(() => section.locator('h1').textContent()).toBe('Trash');
		await expect.poll(titles).toEqual(['Roadmap']);
		expect(await section.locator('tbody tr').first().textContent()).toMatch(
			/Trashed .+, kept until .+/
		);
		await section.getByRole('button', { name: 'Restore Roadmap' }).click();
		await expect.poll(titles).toEqual([]);
		await expect.poll(() => section.locator('.empty').textContent()).toBe('The trash is empty');
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it("P2-D8: a project's home shows its documents in one list, the last changed first, and a link opens one", async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await surfacesIdle(page);
		await kernelCall(page, 'project-create', { name: 'Atlas' });
		const atlas = (await kernelCall(page, 'project-get', { project: 'atlas' })) as {
			data: { id: string };
		};
		await kernelCall(page, 'scope-set', { project: 'atlas' });
		await kernelCall(page, 'section-open', { section: 'projects' });
		const home = page.locator('loam-projects-section');
		const card = home.locator('article[aria-labelledby="card-documents"]');
		await card.getByText('No documents yet', { exact: true }).waitFor();
		// The card says it, so no other line does.
		expect(await home.getByText('No app summarizes this project yet').count()).toBe(0);
		// Each row: what its icon says, its title and its date. No type has a heading, with documents or without.
		const today = await page.evaluate(() =>
			new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date())
		);
		const list = async () => {
			expect(await card.getByRole('heading').allTextContents()).toEqual(['Documents']);
			return card.getByRole('listitem').evaluateAll((all) =>
				all.map((row) => {
					const text = (tag: string) => row.querySelector(tag)?.textContent;
					return `${row.querySelector('violet-icon')?.getAttribute('label')}: ${text('a')}, ${text('time')}`;
				})
			);
		};
		const id = await createNote(page, 'Atlas plan', atlas.data.id);
		await kernelCall(page, 'document-create', {
			type: 'memos',
			title: 'Atlas memo',
			project: atlas.data.id,
		});
		await createNote(page, 'Atlas list', atlas.data.id);
		await expect
			.poll(list)
			.toEqual([
				`Note: Atlas list, ${today}`,
				`Memo: Atlas memo, ${today}`,
				`Note: Atlas plan, ${today}`,
			]);
		// What changes goes to the top.
		await kernelCall(page, 'document-rename', { document: id, title: 'The Atlas plan' });
		await expect
			.poll(list)
			.toEqual([
				`Note: The Atlas plan, ${today}`,
				`Note: Atlas list, ${today}`,
				`Memo: Atlas memo, ${today}`,
			]);
		const link = card.locator('a', { hasText: 'Atlas plan' });
		expect(await link.getAttribute('href')).toBe(`${site.root}personal/p/atlas/~/documents/${id}`);
		await link.click();
		await editorIdle(page);
		await expect
			.poll(async () => (await editorView(page))?.[0]?.tabs.map((tab) => tab.title))
			.toEqual(['The Atlas plan']);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('#6504: a home lists the ten documents changed last, and the rest at a press, with a tab open or not', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await surfacesIdle(page);
		await kernelCall(page, 'project-create', { name: 'Atlas' });
		const atlas = (await kernelCall(page, 'project-get', { project: 'atlas' })) as {
			data: { id: string };
		};
		const long = `${'Weserbergland'.repeat(12)} plan`;
		const others = ['Plan 3', 'Plan 4', 'Plan 5', 'Plan 6', 'Plan 7', 'Plan 8', 'Plan 9'];
		const made = [];
		for (const title of ['Plan 1', 'Plan 2', ...others, 'תוכנית השוק'])
			made.push(await createNote(page, title, atlas.data.id));
		// Of another project, so on no list here.
		const other = (await kernelCall(page, 'project-create', { name: 'Harbor' })) as {
			data: { id: string };
		};
		expect(await createNote(page, 'Elsewhere', other.data.id)).toBeTruthy();
		await kernelCall(page, 'scope-set', { project: 'atlas' });
		// With a tab open, main has no list of documents to lead to.
		await kernelCall(page, 'document-open', { document: made[2] });
		await editorIdle(page);
		await kernelCall(page, 'section-open', { section: 'projects' });
		const home = page.locator('loam-projects-section');
		const card = home.locator('article[aria-labelledby="card-documents"]');
		const titles = () => card.locator('li a').allTextContents();
		const more = card.getByRole('button', { name: 'Show more' });
		await expect.poll(async () => (await titles()).length).toBe(10);
		expect(await more.count()).toBe(0);
		await createNote(page, long, atlas.data.id);
		await expect.poll(async () => (await titles())[0]).toBe(long);
		expect(await titles()).toHaveLength(10);
		expect(await titles()).not.toContain('Plan 1');
		await card.getByText('Showing 10 of 11', { exact: true }).waitFor();
		// A title stands beside its icon, whichever way it is written, and the dates in line at the end. Nothing goes
		// sideways in a narrow window.
		for (const width of [1280, 320]) {
			await page.setViewportSize({ width, height: 800 });
			const { ends, over, far } = await card.evaluate((element) => {
				const box = (one: Element | null) => (one as Element).getBoundingClientRect();
				const rows = [...element.querySelectorAll('li')];
				return {
					ends: new Set(rows.map((row) => Math.round(box(row.querySelector('time')).right))).size,
					over: element.scrollWidth - element.clientWidth,
					far: rows.filter((row) => {
						const words = document.createRange();
						words.selectNodeContents(row.querySelector('a') as Element);
						return (
							words.getBoundingClientRect().left - box(row.querySelector('violet-icon')).right > 16
						);
					}).length,
				};
			});
			expect([width, ends, over, far]).toEqual([width, 1, 0, 0]);
		}
		await page.setViewportSize({ width: 1280, height: 800 });
		await more.focus();
		await page.keyboard.press('Enter');
		await expect.poll(titles).toHaveLength(11);
		// The button is gone, and the first row that it added has the focus.
		expect(await more.count()).toBe(0);
		expect(await card.locator('li a:focus').textContent()).toBe('Plan 1');
		// The page reads again when something changes, and shows as many.
		await kernelCall(page, 'document-rename', { document: made[1], title: 'The second plan' });
		await expect.poll(async () => (await titles())[0]).toBe('The second plan');
		expect(await titles()).toHaveLength(11);

		// With every app of theirs off there is no type to name, and they are still the project's.
		const { data } = (await kernelCall(page, 'document-type-list', { all: true })) as {
			data: { types: Array<{ instance: string }> };
		};
		for (const instance of new Set(data.types.map((type) => type.instance)))
			await kernelCall(page, 'workspace-app-set', { instance, enabled: false });
		await expect.poll(() => card.locator('li violet-icon[decorative]').count()).toBe(11);
		expect(await home.getByText('No app summarizes this project yet').count()).toBe(0);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('#6504: the list keeps its rows and its focus while the page reads again, and says when it could not', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await surfacesIdle(page);
		await kernelCall(page, 'project-create', { name: 'Atlas' });
		const atlas = (await kernelCall(page, 'project-get', { project: 'atlas' })) as {
			data: { id: string };
		};
		await createNote(page, 'Plan', atlas.data.id);
		await kernelCall(page, 'scope-set', { project: 'atlas' });
		await kernelCall(page, 'section-open', { section: 'projects' });
		const home = page.locator('loam-projects-section');
		const card = home.locator('article[aria-labelledby="card-documents"]');
		await card.getByRole('link', { name: 'Plan', exact: true }).waitFor();

		// From here on the project has 410 documents, and a list of them waits or fails when the test says so.
		interface Held {
			titles: Map<number, string>;
			order: number[];
			/** The code of the failure, if there is to be one. */
			fail: string;
			asked: number;
			wait?: Promise<void>;
			go?: () => void;
			read(): Promise<void>;
			anew(): Promise<void>;
		}
		await home.evaluate((element) => {
			type Listed = { data: { documents: Array<{ id: string }>; total: number } };
			const section = element as unknown as {
				kernel: { call(name: string, input: never, ...rest: unknown[]): Promise<unknown> };
				documents: unknown;
				read(): Promise<void>;
			};
			const real = section.kernel;
			const held: Held = {
				titles: new Map(),
				order: Array.from({ length: 410 }, (_, index) => index + 1),
				fail: '',
				asked: 0,
				read: () => section.read(),
				anew: () => {
					section.documents = null;
					return section.read();
				},
			};
			Object.assign(window, { held });
			section.kernel = new Proxy(real, {
				get: (_, key) =>
					key !== 'call'
						? Reflect.get(real, key, real)
						: async (name: string, input: never, ...rest: unknown[]) => {
								if (name !== 'document-list') return real.call(name, input, ...rest);
								held.asked += 1;
								await held.wait;
								if (held.fail)
									return {
										success: false,
										error: { code: held.fail, message: 'No', suggestion: 'No' },
									};
								const { limit, offset } = input as { limit: number; offset: number };
								const one = (await real.call(name, { limit: 1 } as never, ...rest)) as Listed;
								const documents = held.order.slice(offset, offset + limit).map((number) => ({
									...one.data.documents[0],
									id: `doc_${String(number).padStart(26, '0')}`,
									title: held.titles.get(number) ?? `Plan ${number}`,
								}));
								return { success: true, data: { documents, total: held.order.length } };
							},
			});
			return section.read();
		});
		const set = (change: { fail?: string; first?: [number, string] }) =>
			page.evaluate(({ fail, first }) => {
				const { held } = window as unknown as { held: Held };
				if (fail !== undefined) held.fail = fail;
				if (!first) return;
				held.titles.set(...first);
				held.order = [first[0], ...held.order.filter((number) => number !== first[0])];
			}, change);
		const read = () => page.evaluate(() => (window as unknown as { held: Held }).held.read());
		/** Do `work` while every list waits, once `lists` of them do. */
		const during = async (lists: number, work: () => Promise<unknown>) => {
			await page.evaluate(() => {
				const { held } = window as unknown as { held: Held };
				held.asked = 0;
				held.wait = new Promise((go) => {
					held.go = go;
				});
			});
			await work();
			await expect
				.poll(() => page.evaluate(() => (window as unknown as { held: Held }).held.asked))
				.toBe(lists);
			await page.evaluate(() => {
				const { held } = window as unknown as { held: Held };
				held.wait = undefined;
				held.go?.();
			});
		};
		const rows = card.locator('li a');
		const focused = () => card.locator('li a:focus').allTextContents();
		const more = card.getByRole('button', { name: 'Show more' });
		const again = card.getByRole('button', { name: 'Try again' });
		const failure = card.getByRole('alert');
		await card.getByText('Showing 10 of 410', { exact: true }).waitFor();

		// Another document goes to the top: the focused row is the very same one, a place further down.
		await rows.nth(2).focus();
		await rows.nth(2).evaluate((link) => Object.assign(link, { kept: true }));
		await set({ first: [7, 'The seventh plan'] });
		await read();
		expect((await rows.allTextContents()).slice(0, 4)).toEqual([
			'The seventh plan',
			'Plan 1',
			'Plan 2',
			'Plan 3',
		]);
		expect(await focused()).toEqual(['Plan 3']);
		expect(await rows.nth(3).evaluate((link) => 'kept' in link)).toBe(true);
		// So does the focused one, and the focus goes with it. One that is gone leaves it to the next.
		await set({ first: [3, 'The third plan'] });
		await read();
		expect(await rows.first().textContent()).toBe('The third plan');
		expect(await focused()).toEqual(['The third plan']);
		// Saved again where it is, it is not focused again, which a screen reader would say each time.
		await card.evaluate((element) => {
			element.addEventListener('focusin', () => element.setAttribute('data-again', ''));
		});
		await set({ first: [3, 'The third plan, longer'] });
		await read();
		expect(await focused()).toEqual(['The third plan, longer']);
		expect(await card.getAttribute('data-again')).toBeNull();
		await page.evaluate(() => (window as unknown as { held: Held }).held.order.shift());
		await read();
		expect(await focused()).toEqual(['The seventh plan']);
		await card.getByText('Showing 10 of 409', { exact: true }).waitFor();

		// A press while the page reads again is answered, and so is one that the page's next read overtakes.
		await during(2, async () => {
			void read();
			await expect
				.poll(() => page.evaluate(() => (window as unknown as { held: Held }).held.asked))
				.toBe(1);
			await more.focus();
			await page.keyboard.press('Enter');
		});
		await card.getByText('Showing 200 of 409', { exact: true }).waitFor();
		expect(await focused()).toEqual([await rows.nth(10).textContent()]);
		// Two presses ask for one more part. Who has gone on to another row stays there.
		await during(3, async () => {
			await more.click();
			await more.click();
			await rows.nth(4).focus();
			void read();
		});
		await card.getByText('Showing 400 of 409', { exact: true }).waitFor();
		await expect.poll(() => rows.count()).toBe(400);
		expect(await focused()).toEqual([await rows.nth(4).textContent()]);

		// A press that fails says so each time, and leaves the rows and the focus.
		await set({ fail: 'NO' });
		await more.focus();
		await page.keyboard.press('Enter');
		await expect.poll(() => failure.textContent()).toBe('The documents could not be read');
		await failure.evaluate((said) => Object.assign(said, { first: true }));
		await page.keyboard.press('Enter');
		await expect.poll(() => failure.evaluate((said) => 'first' in said)).toBe(false);
		expect(await failure.textContent()).toBe('The documents could not be read');
		expect(await again.evaluate((button) => button.matches(':focus'))).toBe(true);
		expect(await rows.count()).toBe(400);
		await set({ fail: '' });
		await page.keyboard.press('Enter');
		await expect.poll(() => rows.count()).toBe(409);
		expect(await focused()).toEqual([await rows.nth(400).textContent()]);
		expect(await failure.count()).toBe(0);
		expect(await again.or(more).count()).toBe(0);
		// The same for the page's own read, which the next one mends.
		await set({ fail: 'NO' });
		await read();
		expect(await failure.textContent()).toBe('The documents could not be read');
		expect(await rows.count()).toBe(409);
		expect(await focused()).toEqual([await rows.nth(400).textContent()]);
		await set({ fail: '' });
		await read();
		expect(await failure.count()).toBe(0);
		expect(await rows.count()).toBe(409);

		// What was never read is not said to be empty.
		await set({ fail: 'NO' });
		await page.evaluate(() => (window as unknown as { held: Held }).held.anew());
		await failure.waitFor();
		expect(await card.getByRole('heading').allTextContents()).toEqual(['Documents']);
		expect(await rows.count()).toBe(0);
		expect(
			await home
				.getByText(/^No (documents yet|app summarizes)/)
				.filter({ visible: true })
				.count()
		).toBe(0);
		await set({ fail: '' });
		await again.click();
		await expect.poll(() => rows.count()).toBe(10);
		expect(await focused()).toEqual(['The seventh plan']);
		// Of a project that is closed to them now a press leaves no row, and the page's next read no card.
		await set({ fail: 'PROJECT_NOT_FOUND' });
		await more.click();
		await failure.waitFor();
		expect(await rows.count()).toBe(0);
		await read();
		await expect.poll(() => card.count()).toBe(0);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('P2-D8: a hostile title in a record renders as text, in the tree, the list, the palette and the card', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await surfacesIdle(page);
		await createNote(page, HOSTILE);
		await documentsSection(page);
		await page.evaluate(() =>
			(
				document.querySelector('loam-shell') as unknown as {
					openPalette(q?: string): Promise<void>;
				}
			).openPalette('img')
		);
		await expect
			.poll(() => page.locator('loam-palette violet-option .result-name').allTextContents())
			.toContain(HOSTILE);
		expect(await deepText(page, 'violet-tree-item > .label')).toContain(HOSTILE);
		expect(await deepText(page, 'tbody a[data-document]')).toContain(HOSTILE);
		expect(await deepText(page, 'img')).toEqual([]);
		expect(await page.title()).not.toBe('1');
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it("P2-D8: a non-member sees nothing of a restricted project's documents, in the tree, the list, the palette or New", async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await surfacesIdle(page);
		await kernelCall(page, 'auth-sign-in', {
			method: 'credentials',
			email: 'someone@example.com',
			password: 'x',
		});
		await kernelCall(page, 'project-create', {
			name: 'Vault',
			access: { mode: 'restricted', members: ['mock-user-someone@example.com'] },
		});
		const vault = (await kernelCall(page, 'project-get', { project: 'vault' })) as {
			data: { id: string };
		};
		await createNote(page, 'Vault secret', vault.data.id);
		await kernelCall(page, 'auth-sign-out');
		await documentsSection(page);
		const section = page.locator('loam-main loam-documents-section');
		await section.locator('input[type="checkbox"]').check();
		await settle(page);
		expect(await deepText(page, 'violet-tree-item > .label')).not.toContain('Vault secret');
		expect(await section.locator('tbody').textContent()).not.toContain('Vault secret');
		const searched = (await kernelCall(page, 'palette-search', { query: 'vault' })) as {
			data: { items: Array<{ title?: string }> };
		};
		expect(searched.data.items.map((item) => item.title)).not.toContain('Vault secret');
		// New lists types and creators, never documents: nothing of the vault there either.
		const listed = (await kernelCall(page, 'new-list')) as { data: { items: unknown[] } };
		expect(JSON.stringify(listed.data.items)).not.toContain('Vault');
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});
});

describe('P2-D8: the reviews of step 11', () => {
	let site: DeploymentSite;
	beforeAll(async () => {
		site = await fullDeployment();
	});
	afterAll(async () => {
		await site?.close();
	});

	const deepFocus = (page: Page) =>
		page.evaluate(() => {
			let element: Element | null = document.activeElement;
			while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
			return {
				tag: element?.localName ?? '',
				id: (element as HTMLElement | null)?.dataset?.id ?? null,
				label: element?.getAttribute('aria-label') ?? element?.textContent?.trim() ?? '',
			};
		});
	const said = (page: Page) =>
		page
			.locator('loam-documents-sidebar')
			.evaluate((element) => element.shadowRoot?.querySelector('.said')?.textContent ?? '');

	it('A-B1, A-S2: Enter on Cancel cancels; a refused rename is said in an alert, with focus back on the field', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await surfacesIdle(page);
		const id = await createNote(page, 'Kept');
		await documentsSection(page);
		const dialog = page.locator('loam-documents-sidebar dialog');
		const openRename = async () => {
			await row(page, `doc:${id}`).focus();
			await page.keyboard.press('Shift+F10');
			await tree(page).locator('.menu [data-action="rename"]').click();
			await expect
				.poll(() => dialog.evaluate((element) => (element as HTMLDialogElement).open))
				.toBe(true);
		};
		await openRename();
		await dialog.locator('input.field').fill('Changed');
		await dialog.getByRole('button', { name: 'Cancel' }).focus();
		await page.keyboard.press('Enter');
		await expect
			.poll(() => dialog.evaluate((element) => (element as HTMLDialogElement).open))
			.toBe(false);
		await settle(page);
		expect(await row(page, `doc:${id}`).getAttribute('aria-label')).toBe('Kept, Note');
		// Only spaces: refused, said at once, and focus back on the field.
		await openRename();
		await dialog.locator('input.field').fill('   ');
		await page.keyboard.press('Enter');
		await expect
			.poll(() => dialog.locator('[role="alert"]').first().textContent())
			.toContain('The title was not changed: A document title is 1 to 200 characters');
		expect(await dialog.locator('input.field').getAttribute('aria-invalid')).toBe('true');
		expect((await deepFocus(page)).tag).toBe('input');
		expect(await dialog.evaluate((element) => (element as HTMLDialogElement).open)).toBe(true);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('#5651: focus follows a title through a rename, then its place when it leaves', async () => {
		const { page, context, errors } = await openShell(browser, site.root);
		try {
			await surfacesIdle(page);
			const first = await createNote(page, 'First');
			const second = await createNote(page, 'Second');
			const third = await createNote(page, 'Third');
			await documentsSection(page);
			const links = page.locator('loam-main loam-documents-section tbody a');
			await expect.poll(() => links.allTextContents()).toEqual(['Third', 'Second', 'First']);
			await links.nth(1).focus();
			await kernelCall(page, 'document-rename', { document: third, title: 'Three' });
			await links.filter({ hasText: 'Three' }).waitFor();
			expect((await deepFocus(page)).label).toBe('Second');
			await kernelCall(page, 'document-rename', { document: first, title: 'One' });
			await expect.poll(() => links.allTextContents()).toEqual(['One', 'Three', 'Second']);
			expect((await deepFocus(page)).label).toBe('Second');

			await kernelCall(page, 'document-rename', { document: second, title: 'Two' });
			await links.filter({ hasText: 'Two' }).waitFor();
			expect(
				await links
					.filter({ hasText: 'Two' })
					.evaluate((link) => link.matches(':focus') && link.getAttribute('data-document'))
			).toBe(second);

			await focusNewRow(page, `doc:${second}`);
			await kernelCall(page, 'document-rename', { document: first, title: 'Uno' });
			await links.filter({ hasText: 'Uno' }).waitFor();
			expect((await deepFocus(page)).id).toBe(`doc:${second}`);

			for (const [index, document, next, remaining] of [
				[1, second, 'Three', 2],
				[1, third, 'Uno', 1],
				[0, first, 'Documents', 0],
			] as const) {
				await links.nth(index).focus();
				await kernelCall(page, 'document-trash', { document });
				await expect.poll(() => links.count()).toBe(remaining);
				expect((await deepFocus(page)).label).toBe(next);
			}
			expect(errors).toEqual([]);
		} finally {
			await context.close();
		}
	});

	it('#5651: a read keeps focus without scrolling back to a title the reader scrolled past', async () => {
		const { page, context, errors } = await openShell(browser, site.root);
		try {
			await surfacesIdle(page);
			for (let n = 0; n < 40; n++) await createNote(page, `Draft ${n}`);
			await documentsSection(page);
			const section = page.locator('loam-main loam-documents-section');
			const first = section.locator('tbody a').first();
			await first.focus();
			await section.evaluate(async (host) => {
				host.scrollTop = 400;
				await (host as HTMLElement & { read(): Promise<void> }).read();
			});
			expect(await section.evaluate((host) => host.scrollTop)).toBe(400);
			expect(await first.evaluate((link) => link.matches(':focus'))).toBe(true);
			expect(errors).toEqual([]);
		} finally {
			await context.close();
		}
	});

	it('#5651: a read keeps the focused inline New or Restore button', async () => {
		const { page, context, errors } = await openShell(browser, site.root);
		try {
			await surfacesIdle(page);
			await documentsSection(page);
			const section = page.locator('loam-main loam-documents-section');
			const button = section.locator('.new button').last();
			await button.focus();
			const title = await button.textContent();
			await section.evaluate((host) => (host as HTMLElement & { read(): Promise<void> }).read());
			expect((await deepFocus(page)).label).toBe(title);

			const id = await createNote(page, 'Keep');
			await section.locator('tbody a').waitFor();
			expect((await deepFocus(page)).label).toBe('Documents');
			await kernelCall(page, 'document-trash', { document: id });
			const other = await createNote(page, 'Other');
			await chooseStatus(section, 'trashed');
			const restore = section.getByRole('button', { name: 'Restore Keep' });
			await restore.focus();
			await kernelCall(page, 'document-trash', { document: other });
			await section.getByRole('button', { name: 'Restore Other' }).waitFor();
			expect((await deepFocus(page)).label).toBe('Restore Keep');
			expect(errors).toEqual([]);
		} finally {
			await context.close();
		}
	});

	it('A-B2: a trashed or restored row hands focus to its next sibling, and says what happened', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await surfacesIdle(page);
		const first = await createNote(page, 'First');
		const second = await createNote(page, 'Second');
		await documentsSection(page);
		// By name: First, then Second. Trash First: focus goes to Second, and it is said.
		await row(page, `doc:${first}`).focus();
		await page.keyboard.press('Shift+F10');
		await tree(page).locator('.menu [data-action="trash"]').click();
		await expect.poll(() => row(page, `doc:${first}`).count()).toBe(0);
		await expect.poll(async () => (await deepFocus(page)).id).toBe(`doc:${second}`);
		await expect.poll(() => said(page)).toBe('First moved to Trash');
		// From the Trash branch, its only row restored: focus goes back to its branch, Trash.
		await row(page, 'trash').locator(':scope > .label').click();
		await row(page, `trash:${first}`).waitFor();
		await row(page, `trash:${first}`).focus();
		await page.keyboard.press('Shift+F10');
		await page.keyboard.press('Enter');
		await expect.poll(() => row(page, `trash:${first}`).count()).toBe(0);
		await expect.poll(async () => (await deepFocus(page)).id).toBe('trash');
		await expect.poll(() => said(page)).toBe('First restored');
		// The list's Restore: focus goes to the next row's Restore, and with none left, to the heading.
		await kernelCall(page, 'document-trash', { document: first });
		await kernelCall(page, 'document-trash', { document: second });
		const section = page.locator('loam-main loam-documents-section');
		await chooseStatus(section, 'trashed');
		// One read of the Trash view's own buttons: the rows of the Active table can still be showing,
		// and can paint empty, between a count of them and a read of them.
		let restores: Array<string | null> = [];
		await expect
			.poll(async () => {
				restores = await section
					.locator('tbody button')
					.evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label')));
				return restores.length;
			})
			.toBe(2);
		const [top, other] = restores as [string, string];
		await section.getByRole('button', { name: top }).click();
		await expect.poll(async () => (await deepFocus(page)).label).toBe(other);
		await page.keyboard.press('Enter');
		await expect.poll(async () => (await deepFocus(page)).tag).toBe('h1');
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('A-B2: a row that leaves its folder hands focus within it: its sibling above, else the folder', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await surfacesIdle(page);
		await kernelCall(page, 'project-create', { name: 'Atlas' });
		const atlas = (await kernelCall(page, 'project-update', {
			project: 'atlas',
			parts: [{ title: 'Texts' }],
		})) as { data: { id: string; parts: { id: string }[] } };
		const part = atlas.data.parts[0]?.id as string;
		await documentsSection(page, 'atlas');
		const older = await createNote(page, 'Older', atlas.data.id);
		const newer = await createNote(page, 'Newer', atlas.data.id);
		for (const document of [older, newer])
			await kernelCall(page, 'document-update', { document, part });
		await createNote(page, 'Beside', atlas.data.id);
		await row(page, `folder:${part}`).locator(':scope > .label').click();
		// The folder's last row, Older, with Beside below it: focus goes up to Newer, not down out of the folder.
		await focusNewRow(page, `doc:${older}`);
		await page.keyboard.press('Shift+F10');
		await tree(page).locator('.menu [data-action="trash"]').click();
		await expect.poll(() => row(page, `doc:${older}`).count()).toBe(0);
		await expect.poll(async () => (await deepFocus(page)).id).toBe(`doc:${newer}`);
		// The only row in it: focus goes back to the folder.
		await page.keyboard.press('Shift+F10');
		await tree(page).locator('.menu [data-action="trash"]').click();
		await expect.poll(() => row(page, `doc:${newer}`).count()).toBe(0);
		await expect.poll(async () => (await deepFocus(page)).id).toBe(`folder:${part}`);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('nit: a Restore whose view the person leaves takes no focus when they come back to the trash', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await surfacesIdle(page);
		const first = await createNote(page, 'First');
		const second = await createNote(page, 'Second');
		await kernelCall(page, 'document-trash', { document: first });
		await kernelCall(page, 'document-trash', { document: second });
		await documentsSection(page);
		const section = page.locator('loam-main loam-documents-section');
		const status = section.locator('violet-select[data-ref="status"]');
		await chooseStatus(section, 'trashed');
		await expect.poll(() => section.locator('tbody tr').count()).toBe(2);
		// Restore pressed, and the view left in the same moment, before the restore has answered.
		await section.evaluate((element) => {
			const root = element.shadowRoot as ShadowRoot;
			root.querySelector<HTMLButtonElement>('tbody button')?.click();
			const select = root.querySelector<HTMLElement & { selectValue(value: string): void }>(
				'violet-select[data-ref="status"]'
			);
			select?.selectValue('active');
		});
		await expect.poll(() => section.locator('h1').textContent()).toBe('Documents');
		await settle(page);
		await status.locator('button.trigger').focus();
		await chooseStatus(section, 'trashed');
		await expect.poll(() => section.locator('tbody tr').count()).toBe(1);
		await settle(page);
		expect(await deepFocus(page)).toMatchObject({ tag: 'button', label: 'Trash' });
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it("A-S3: Tab in a row's menu closes it and moves on out of the tree", async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await surfacesIdle(page);
		const id = await createNote(page, 'Tabbed');
		await documentsSection(page);
		await row(page, `doc:${id}`).focus();
		// The tree reads again between the focus and the key: the row keeps focus, so its menu opens (#5604).
		await row(page, `doc:${await createNote(page, 'Later')}`).waitFor();
		expect((await deepFocus(page)).id).toBe(`doc:${id}`);
		await page.keyboard.press('Shift+F10');
		const menu = tree(page).locator('.menu');
		await expect
			.poll(() => menu.evaluate((element) => element.matches(':popover-open')))
			.toBe(true);
		await page.keyboard.press('Tab');
		expect(await menu.evaluate((element) => element.matches(':popover-open'))).toBe(false);
		// After the popover's own `toggle` event, which must not take focus back to the row.
		await page.evaluate(
			() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
		);
		const now = await deepFocus(page);
		expect(now.tag).not.toBe('body');
		expect(now.tag).not.toBe('violet-tree-item');
		expect(now.tag).not.toBe('button');
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it("T-N1: a save reorders the list by date and moves Updated, and a project's new name reaches the list", async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await surfacesIdle(page);
		await kernelCall(page, 'project-create', { name: 'Atlas' });
		const atlas = (await kernelCall(page, 'project-get', { project: 'atlas' })) as {
			data: { id: string };
		};
		const older = await createNote(page, 'Older');
		await createNote(page, 'Newer');
		await createNote(page, 'In Atlas', atlas.data.id);
		await documentsSection(page);
		await page.locator('loam-documents-sidebar .sort select').selectOption('recent');
		const recentOrder = () =>
			tree(page)
				.locator('violet-tree-item[data-id^="doc:"]')
				.evaluateAll((items) => items.map((item) => (item as HTMLElement).dataset.id));
		await expect.poll(async () => (await recentOrder())[0]).not.toBe(`doc:${older}`);
		// An agent saves Older's text: an instance command, whose event carries its document.
		await agentCall(page, 'notes-content-set', { document: older, text: 'Saved' });
		await expect.poll(async () => (await recentOrder())[0]).toBe(`doc:${older}`);
		const section = page.locator('loam-main loam-documents-section');
		await expect
			.poll(() => section.locator('tbody tr td:first-child').first().textContent())
			.toBe('Older');
		await section.locator('input[type="checkbox"]').check();
		await expect.poll(() => section.locator('tbody').textContent()).toContain('Atlas');
		await kernelCall(page, 'project-update', { project: 'atlas', name: 'Atlas Two' });
		await expect.poll(() => section.locator('tbody').textContent()).toContain('Atlas Two');
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('G-S4: the list shows 200 rows, then Show more, saying how many of how many', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await surfacesIdle(page);
		await page.evaluate(async () => {
			const shell = document.querySelector('loam-shell') as unknown as {
				kernel: { call(name: string, input: unknown): Promise<unknown> };
			};
			for (let n = 0; n < 201; n++) {
				await shell.kernel.call('document-create', { type: 'notes', title: `Note ${n}` });
			}
		});
		await documentsSection(page);
		const section = page.locator('loam-main loam-documents-section');
		await expect.poll(() => section.locator('tbody tr').count()).toBe(200);
		expect(await section.locator('.more p').textContent()).toBe('Showing 200 of 201');
		// The list scrolls inside the shell, which the window never scrolls away from.
		expect(
			await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)
		).toBe(0);
		await section.getByRole('button', { name: 'Show more' }).click();
		await expect.poll(() => section.locator('tbody tr').count()).toBe(201);
		expect(await section.locator('.more').isVisible()).toBe(false);
		// The button has gone: focus is on the first row it added, not the page.
		const added = await section.locator('tbody tr').nth(200).locator('a').textContent();
		await expect.poll(async () => (await deepFocus(page)).label).toBe(added);
		expect((await deepFocus(page)).tag).toBe('a');
		await expect.poll(() => section.locator('.said').textContent()).toBe('201 documents');
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	}, 120_000);

	it('nit: a Show more whose view changes takes no focus, and with no row to take it focus goes to the heading', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await surfacesIdle(page);
		const ids = (await page.evaluate(async () => {
			const shell = document.querySelector('loam-shell') as unknown as {
				kernel: { call(name: string, input: unknown): Promise<{ data?: { id: string } }> };
			};
			const made: string[] = [];
			for (let n = 0; n < 201; n++) {
				made.push(
					(await shell.kernel.call('document-create', { type: 'notes', title: `Note ${n}` })).data
						?.id as string
				);
			}
			return made;
		})) as string[];
		await documentsSection(page);
		const section = page.locator('loam-main loam-documents-section');
		await expect.poll(() => section.locator('tbody tr').count()).toBe(200);
		// Show more pressed, and the view changed at once: the archived view takes no focus from it.
		await section.evaluate((element) => {
			const root = element.shadowRoot as ShadowRoot;
			root.querySelector<HTMLButtonElement>('.more button')?.click();
			const select = root.querySelector<HTMLElement & { selectValue(value: string): void }>(
				'violet-select[data-ref="status"]'
			);
			select?.selectValue('archived');
		});
		await expect.poll(() => section.locator('.empty').textContent()).toBe('No archived documents');
		await settle(page);
		expect(await deepFocus(page)).toMatchObject({ tag: 'button', label: 'Archived' });
		// Back to the active list; Show more, while two rows go: no row 201, so focus goes to the heading.
		await chooseStatus(section, 'active');
		await expect.poll(() => section.locator('tbody tr').count()).toBe(200);
		await section.evaluate(
			async (element, gone) => {
				const shell = document.querySelector('loam-shell') as unknown as {
					kernel: { call(name: string, input: unknown): Promise<unknown> };
				};
				element.shadowRoot?.querySelector<HTMLButtonElement>('.more button')?.click();
				await Promise.all(
					gone.map((document) => shell.kernel.call('document-trash', { document }))
				);
			},
			ids.slice(0, 2)
		);
		await expect.poll(() => section.locator('tbody tr').count()).toBe(199);
		await settle(page);
		expect((await deepFocus(page)).tag).toBe('h1');
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	}, 120_000);

	it('nits: a second press keeps a document, and New: rows follow the query', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await surfacesIdle(page);
		const id = await createNote(page, 'Twice');
		await documentsSection(page);
		await row(page, `doc:${id}`).locator(':scope > .label').click();
		await editorIdle(page);
		await row(page, `doc:${id}`).locator(':scope > .label').click();
		await editorIdle(page);
		await expect
			.poll(async () => (await editorView(page))?.[0]?.tabs.map((tab) => tab.name))
			.toEqual(['Twice']);
		await page.evaluate(() =>
			(
				document.querySelector('loam-shell') as unknown as {
					openPalette(q?: string): Promise<void>;
				}
			).openPalette()
		);
		const field = page.locator('loam-palette input.field');
		await field.waitFor();
		await field.fill('new broken');
		await expect
			.poll(() => page.locator('loam-palette violet-option .result-name').allTextContents())
			.toEqual(expect.arrayContaining(['New: Broken memo']));
		expect(
			await page.locator('loam-palette violet-option .result-name').allTextContents()
		).not.toContain('New: Note');
		// A row's title and its description are heard apart (A-N1).
		await field.fill('twice');
		await expect
			.poll(() => page.getByRole('option', { name: /^Twice ?, Note in the workspace$/ }).count())
			.toBe(1);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('nit: a press dragged off the button that closed the menu leaves Enter on the button to open it', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await surfacesIdle(page);
		await documentsSection(page);
		const button = newButton(page);
		await button.click();
		await expect.poll(() => button.getAttribute('aria-expanded')).toBe('true');
		const box = await button.boundingBox();
		if (!box) throw new Error('no button');
		await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
		await page.mouse.down();
		await page.mouse.move(box.x + box.width / 2, box.y + 300);
		await page.mouse.up();
		await expect.poll(() => button.getAttribute('aria-expanded')).toBe('false');
		// No pointerdown to set the mark again: Enter on the button must open the menu.
		await button.focus();
		await page.keyboard.press('Enter');
		await expect.poll(() => button.getAttribute('aria-expanded')).toBe('true');
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});
});

describe('P2-D8: a documents chunk that does not load', () => {
	it("says it could not load, not the landing's text, and a later visit loads the section", async () => {
		const site = await fullDeployment();
		const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		await context.route('**/assets/documents-*', (route) => route.abort());
		const opened = await openShell(browser, site.root, {}, context);
		const { page } = opened;
		await surfacesIdle(page);
		await createNote(page, 'Kept');
		await kernelCall(page, 'section-open', { section: 'documents' });
		await editorIdle(page);
		const heading = () =>
			page.evaluate(() => {
				const main = document.querySelector('loam-shell')?.shadowRoot?.querySelector('loam-main');
				const landing = main?.shadowRoot?.querySelector<HTMLElement>('.landing');
				return landing && getComputedStyle(landing).display !== 'none'
					? landing.querySelector('h1')?.textContent
					: null;
			});
		await expect.poll(heading).toBe('Could not load. Reload to try again.');
		expect(await page.locator('loam-main loam-documents-section').count()).toBe(0);
		// Served again: the next visit loads the chunk, and the list takes main.
		await context.unroute('**/assets/documents-*');
		await kernelCall(page, 'section-open', { section: 'projects' });
		await kernelCall(page, 'section-open', { section: 'documents' });
		await page.locator('loam-main loam-documents-section h1').waitFor();
		expect(await heading()).toBeNull();
		await context.close();
		await site.close();
	});

	it('with a tab open, the editor keeps main, and the sidebar says it could not load', async () => {
		const site = await fullDeployment();
		const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		await context.route('**/assets/documents-*', (route) => route.abort());
		const opened = await openShell(browser, site.root, {}, context);
		const { page } = opened;
		await surfacesIdle(page);
		const id = await createNote(page, 'Open');
		await kernelCall(page, 'document-open', { document: id });
		await editorIdle(page);
		const sizes = () =>
			page.evaluate(() => {
				const root = document.querySelector('loam-shell')?.shadowRoot;
				const main = root?.querySelector<HTMLElement>('loam-main');
				const area = main?.querySelector<HTMLElement>('loam-editor-area');
				const empty = root?.querySelector<HTMLElement>('loam-sidebar loam-empty-state');
				const landing = main?.shadowRoot?.querySelector<HTMLElement>('.landing');
				return {
					main: main?.getBoundingClientRect().height ?? 0,
					area: area?.getBoundingClientRect().height ?? 0,
					sidebar: empty && !empty.hidden ? empty.getAttribute('message') : null,
					landing: landing ? getComputedStyle(landing).display : 'none',
				};
			});
		await expect
			.poll(async () => (await sizes()).sidebar)
			.toBe('Could not load. Reload to try again.');
		const now = await sizes();
		expect(now.landing).toBe('none');
		expect(Math.abs(now.main - now.area)).toBeLessThan(2);
		await context.close();
		await site.close();
	});
});

describe("an app's tree sidebar", () => {
	it("is loam-tree, nested, from the documents chunk, and a choice is the app's selection", async () => {
		const site = await serveDeployment({
			config: deploymentFile(deploymentEntry('outline', await outlineApp(fixtures))),
		});
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await surfacesIdle(page);
		await kernelCall(page, 'app-open', { instance: 'outline' });
		await surfacesIdle(page);
		const sidebar = page.locator('loam-sidebar loam-tree');
		await sidebar.locator('violet-tree-item[data-id="guides"]').waitFor();
		expect(await page.locator('loam-sidebar loam-list').count()).toBe(0);
		expect(await sidebar.locator('violet-tree').getAttribute('aria-label')).toBe('Outline');
		// Nested, each level its own: Right opens a branch, Down enters it.
		// Each opened branch's children render on FAST's next update, as a person's next key comes later.
		const shown = (id: string) =>
			expect
				.poll(() => sidebar.locator(`violet-tree-item[data-id="${id}"]`).isVisible())
				.toBe(true);
		await sidebar.locator('violet-tree-item[data-id="guides"]').focus();
		await page.keyboard.press('ArrowRight');
		await shown('start');
		await page.keyboard.press('ArrowDown');
		await page.keyboard.press('ArrowRight');
		await shown('install');
		await page.keyboard.press('ArrowDown');
		const install = sidebar.locator('violet-tree-item[data-id="install"]');
		expect((await focusedOn(page)).text).toBe('InstallFive minutes');
		expect(await install.getAttribute('aria-level')).toBe('3');
		expect(await install.getAttribute('aria-label')).toBe('Install, Five minutes');
		await page.keyboard.press('Enter');
		await settle(page);
		const selected = (await kernelCall(page, 'app-selection-get', { instance: 'outline' })) as {
			data: { id: string | null };
		};
		expect(selected.data.id).toBe('install');
		// A shadow part needs its own check. A rule that matches a native button can miss a tree row.
		const row = install.locator('[part="row"]');
		await expectSelectionMark(row);
		await page.emulateMedia({ forcedColors: 'active' });
		await settle(page);
		await expectSelectionMark(row);
		// A hostile title is text.
		expect(await deepText(page, 'violet-tree-item > .label')).toContain(HOSTILE);
		expect(await deepText(page, 'img')).toEqual([]);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
		await site.close();
	});
});

describe.each(['/', '/loam/'])(
	"P2-E8: the documents section's and a document's shapes, with base_path = %s",
	(basePath) => {
		let site: DeploymentSite;
		beforeAll(async () => {
			site = await fullDeployment(basePath);
		});
		afterAll(async () => {
			await site?.close();
		});
		const pathOf = (page: Page) => new URL(page.url()).pathname;

		it('P2-E8: /<ws>/~/documents shows the list, and /<ws>/p/<slug>/~/documents/<id> opens that document', async () => {
			const first = await openShell(browser, site.root);
			await surfacesIdle(first.page);
			await kernelCall(first.page, 'project-create', { name: 'Atlas' });
			const atlas = (await kernelCall(first.page, 'project-get', { project: 'atlas' })) as {
				data: { id: string };
			};
			const id = await createNote(first.page, 'Deep', atlas.data.id);
			await settle(first.page);
			await closeAndRelease(first, site.root);
			// The same profile, so the same store, one tab at a time (phase 0's writer lock).
			const list = await openShell(browser, `${site.root}personal/~/documents`, {}, first.context);
			await editorIdle(list.page);
			await list.page.locator('loam-main loam-documents-section h1').waitFor();
			expect(pathOf(list.page)).toBe(`${basePath}personal/~/documents`);
			expect(await list.page.locator('loam-sidebar loam-documents-sidebar').count()).toBe(1);
			await closeAndRelease(list, site.root);
			const deep = await openShell(
				browser,
				`${site.root}personal/p/atlas/~/documents/${id}`,
				{},
				first.context
			);
			await editorIdle(deep.page);
			await expect
				.poll(async () => (await editorView(deep.page))?.[0]?.tabs.map((tab) => tab.title))
				.toEqual(['Deep']);
			expect(pathOf(deep.page)).toBe(`${basePath}personal/p/atlas/~/documents/${id}`);
			const opens = (await journal(deep.page)).filter((entry) => entry.command === 'document-open');
			expect(opens.map((entry) => entry.input)).toEqual([{ document: id }]);
			expect([...first.errors, ...list.errors, ...deep.errors]).toEqual([]);
			expect([...list.violations, ...deep.violations]).toEqual([]);
			await first.context.close();
		});
	}
);
