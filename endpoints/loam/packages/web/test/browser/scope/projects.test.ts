/**
 * The projects section and `project-summary` (phase 2 specification, 7.7 and 7.8; step 7): E9, which
 * closes here, E8's projects-section shape, E3's clauses that land in the section, and E12's captures of
 * the list and the home under axe. Tasks summarizes a project; three fixture apps answer late, throw, and
 * return what is over its bounds with markup in its text, each its own row while the rest stand.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CommandResult, JournalEntry } from '@lushly-dev/afd-core';
import type { ProjectSummaryResult, ProjectV1 } from '@lushly-dev/loam-kernel';
import {
	createFixedEnvironment,
	createFixturePorts,
	replayKernel,
} from '@lushly-dev/loam-kernel/testing';
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	axe,
	type DeploymentSite,
	deploymentEntry,
	deploymentFile,
	focused,
	journal,
	kernelCall,
	openShell,
	packApp,
	type ShellPage,
	serveDeployment,
	settle,
	surfacesIdle,
} from '../harness';

const HOSTILE_TITLE = '<img src=x onerror="document.title=1">';
const HOSTILE_LABEL = '<script>alert(1)</script>';

/** A packed native app with one summary command, whose handler's body is `body`. */
async function summaryApp(directory: string, id: string, order: number, body: string) {
	const manifest = {
		manifest_version: 2,
		protocol: 1,
		afd_contract: '1.0',
		plugin: {
			id,
			title: id[0]?.toUpperCase() + id.slice(1),
			version: '0.1.0',
			description: `A ${id} fixture for the project summary.`,
			kind: 'native',
			domains: [id],
			license: 'MIT',
		},
		native: { entry: 'native.js' },
		app: { scope_levels: ['project'] },
		commands: [
			{
				name: `${id}-summary`,
				title: 'Summarize',
				description: 'Summarize the project.',
				effects: ['inspect'],
				input_schema: { type: 'object', properties: {}, additionalProperties: false },
			},
		],
		ui: {
			project_summary: { command: `${id}-summary` },
			surfaces: {
				rail: { label: id[0]?.toUpperCase() + id.slice(1), icon: 'system/document', order },
			},
		},
	};
	const at = join(directory, id);
	await mkdir(at, { recursive: true });
	await writeFile(join(at, 'app-manifest.json'), `${JSON.stringify(manifest, null, '\t')}\n`);
	await writeFile(
		join(at, 'native.js'),
		`export default { sdk: 1, handlers: { '${id}-summary': async (input, context) => { ${body} } } };\n`
	);
	return at;
}

let browser: Browser;
let site: DeploymentSite;
let fixtures: string;

beforeAll(async () => {
	browser = await chromium.launch();
	fixtures = await mkdtemp(join(tmpdir(), 'loam-summaries-'));
	const slow = await summaryApp(fixtures, 'slow', 40, 'return new Promise(() => {});');
	const boom = await summaryApp(fixtures, 'boom', 50, "throw new Error('boom');");
	const wide = await summaryApp(
		fixtures,
		'wide',
		60,
		`return { success: true, data: {
			counts: [{ label: ${JSON.stringify(HOSTILE_LABEL)}, value: 1 }, ...Array.from({ length: 11 }, (_, i) => ({ label: 'C' + i, value: i }))],
			recent: [{ title: ${JSON.stringify(HOSTILE_TITLE)} }, { title: 'x'.repeat(121) }, { title: 'Far', updatedAt: 1e300 }],
			links: [{ label: 'Open tasks', link: { kind: 'app', instance: 'tasks', scope: context.scope } }],
		} };`
	);
	site = await serveDeployment({
		config: deploymentFile(
			deploymentEntry('hello', await packApp('hello')),
			deploymentEntry('tally', await packApp('tally')),
			deploymentEntry('tasks', await packApp('tasks')),
			deploymentEntry('slow', slow),
			deploymentEntry('boom', boom),
			deploymentEntry('wide', wide)
		),
	});
});
afterAll(async () => {
	await site?.close();
	await browser?.close();
	await rm(fixtures, { recursive: true, force: true });
});

/** The page's errors but the throwing fixture's own, which the kernel reports as an app's error. */
const appErrors = (opened: ShellPage) => opened.errors.filter((error) => error !== 'boom');

const section = (page: Page) => page.locator('loam-main loam-projects-section');
const heading = (page: Page) => section(page).locator('h1');
/** The hub's rows, a project each. */
const rowsOf = (page: Page) => section(page).locator('loam-project-hub li');
/** The section's region, which is busy while it reads. */
const region = (page: Page) => section(page).locator('section.section');

/** What `scope-get` and `section-get` say, unjournaled. */
const stateOf = (page: Page) =>
	page.evaluate(() =>
		(
			document.querySelector('loam-shell') as unknown as {
				readState(): Promise<{
					scope: { project?: string };
					project: { slug: string; name: string; status: string } | null;
					section: string | null;
					active: string | null;
				}>;
			}
		).readState()
	);

async function openProjects(): Promise<ShellPage> {
	const opened = await openShell(browser, site.root);
	await opened.page.locator('loam-rail loam-section-entry[section="projects"] button').click();
	await heading(opened.page).waitFor();
	await settle(opened.page);
	return opened;
}

/** Fill a field of the section's form: its native input, inside the field's shadow root. */
const fill = (page: Page, label: string, value: string) =>
	section(page)
		.locator('violet-text-field')
		.filter({ has: page.locator(`label:text-is("${label}")`) })
		.locator('input')
		.fill(value);

/** The focused element's tag, and its visible name: a kit control's is its host's text. */
const focusedName = (page: Page) =>
	page.evaluate(() => {
		let element: Element | null = document.activeElement;
		while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
		const root = element?.getRootNode();
		const host = root instanceof ShadowRoot ? root.host : null;
		const named = host?.localName.startsWith('violet-') ? host : element;
		return { tag: element?.localName ?? '', text: named?.textContent?.trim() ?? '' };
	});

async function create(page: Page, name: string, slug = ''): Promise<void> {
	// New project is a toggle, and an empty list opens the form itself (7.7): once the list is read, or the press
	// may close the form it has just opened.
	await expect
		.poll(() =>
			section(page)
				.locator('loam-project-hub')
				.evaluate((hub) => (hub as unknown as { held?: number | null }).held ?? null)
		)
		.not.toBeNull();
	if ((await section(page).locator('form#create').count()) === 0) {
		await section(page).locator('violet-button', { hasText: 'New project' }).click();
	}
	await fill(page, 'Name', name);
	if (slug) await fill(page, 'Slug', slug);
	await section(page).locator('violet-button', { hasText: 'Create' }).click();
	// Saved or refused: the journal may be still for a moment before it.
	await expect
		.poll(() => section(page).evaluate((it) => (it as unknown as { busy: boolean }).busy))
		.toBe(false);
	await settle(page);
}

describe('who a project is for, and what it is for (#5769)', () => {
	it('is asked for with a new project, shown and searched in the list, and changed from its home', async () => {
		const opened = await openProjects();
		const { page } = opened;
		await create(page, 'Annual report');
		await expect.poll(async () => (await focused(page)).label).toBe('Annual report');
		await section(page).locator('violet-button', { hasText: 'New project' }).click();
		await fill(page, 'Name', 'Winter shop');
		await fill(page, 'Customer', ' Coast  Candles ');
		await fill(page, 'Purpose', 'Sell candles online before the holidays');
		expect(await axe(page), 'the form').toEqual([]);
		await page.keyboard.press('Enter');
		const rows = rowsOf(page);
		await expect.poll(() => rows.count()).toBe(2);
		// None is asked for: a project with no customer is the team's own, and sent nothing.
		expect(await section(page).locator('loam-project-hub section h2').allTextContents()).toEqual([
			'Coast Candles 1',
			'Our own 1',
		]);
		const made = (await journal(page)).filter(({ command }) => command === 'project-create');
		expect(made.map(({ input }) => input)).toEqual([
			{ name: 'Annual report' },
			{
				name: 'Winter shop',
				customer: 'Coast  Candles',
				purpose: 'Sell candles online before the holidays',
			},
		]);

		// The search finds words of either, as `project-list` does, and shows the purpose it found one in.
		await fill(page, 'Find a project', 'holidays CANDLES');
		await expect.poll(() => rows.count()).toBe(1);
		expect(await rows.locator('p').textContent()).toBe('Sell candles online before the holidays');
		await section(page).locator('a', { hasText: 'Winter shop' }).click();
		await expect.poll(() => heading(page).textContent()).toBe('Winter shop');
		const purpose = section(page).locator('p.purpose');
		await expect.poll(() => purpose.textContent()).toBe('Sell candles online before the holidays');
		const facts = section(page).locator('.facts');
		expect(await facts.textContent()).toMatch(/Customer\s*Coast Candles/);

		// Edit starts from what it has, and sends only what changed.
		await section(page).locator('violet-button', { hasText: 'Edit' }).click();
		await fill(page, 'Purpose', '');
		await page.keyboard.press('Enter');
		await expect.poll(() => section(page).locator('.said').textContent()).toBe('Saved Winter shop');
		expect(await purpose.count()).toBe(0);
		const updates = async () =>
			(await journal(page)).filter(({ command }) => command === 'project-update');
		expect((await updates()).map(({ input }) => input)).toEqual([
			{ project: expect.stringMatching(/^prj_/), purpose: null },
		]);
		// With nothing changed, it closes and sends nothing.
		await section(page).locator('violet-button', { hasText: 'Edit' }).click();
		await expect.poll(() => section(page).locator('form#edit').count()).toBe(1);
		await section(page).locator('violet-button', { hasText: 'Save' }).click();
		await expect.poll(() => section(page).locator('form#edit').count()).toBe(0);
		expect((await updates()).length).toBe(1);

		// A refusal shows beside its field, which takes focus.
		await section(page).locator('violet-button', { hasText: 'Edit' }).click();
		await section(page)
			.locator('violet-text-field[data-ref="customerField"] input')
			.evaluate((input: HTMLInputElement) => input.removeAttribute('maxlength'));
		await fill(page, 'Customer', 'x'.repeat(81));
		await section(page).locator('violet-button', { hasText: 'Save' }).click();
		const refused = section(page).locator('violet-text-field[invalid]');
		await expect.poll(() => refused.count()).toBe(1);
		expect(await refused.locator('[part="label"]').textContent()).toBe('Customer');
		expect(await refused.locator('[part="error-message"]').textContent()).toContain(
			"A project's customer is 1 to 80 characters"
		);
		// The person's place is in that field, not in Name, and its error describes it.
		const described = await page.evaluate(() => {
			let active: Element | null = document.activeElement;
			while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
			return {
				name: (active as HTMLInputElement).labels?.[0]?.textContent?.trim(),
				says: [
					...(active?.ariaDescribedByElements ?? []),
					...(active?.ariaErrorMessageElements ?? []),
				]
					.map((each) => each.textContent?.trim())
					.join(' '),
			};
		});
		expect(described.name).toBe('Customer');
		expect(described.says).toContain('1 to 80 characters');
		expect(await axe(page), 'the refusal').toEqual([]);
		expect(appErrors(opened)).toEqual([]);
		expect(opened.violations).toEqual([]);
		await opened.context.close();
	});

	it('keeps what a person types while the project changes, and saves only what they changed', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await kernelCall(page, 'project-create', { name: 'Shop', purpose: 'Sell' });
		await kernelCall(page, 'scope-set', { project: 'shop' });
		await kernelCall(page, 'section-open', { section: 'projects' });
		await section(page).locator('violet-button', { hasText: 'Edit' }).click();
		await fill(page, 'Purpose', 'Sell candles online');
		await kernelCall(page, 'project-update', {
			project: 'shop',
			name: 'The shop',
			customer: 'Coast',
		});
		// The home has read the change, and the form still holds the person's words and what it opened with.
		await expect.poll(() => heading(page).textContent()).toBe('The shop');
		const value = (label: string) =>
			section(page)
				.locator('violet-text-field')
				.filter({ has: page.locator(`label:text-is("${label}")`) })
				.locator('input')
				.inputValue();
		expect(await value('Purpose')).toBe('Sell candles online');
		expect(await value('Name')).toBe('Shop');
		await section(page).locator('violet-button', { hasText: 'Save' }).click();
		await expect
			.poll(() => section(page).locator('p.purpose').textContent())
			.toBe('Sell candles online');
		expect(await heading(page).textContent()).toBe('The shop');
		expect(await section(page).locator('.facts').textContent()).toContain('Coast');
		await opened.context.close();
	});

	/**
	 * Hold each answer of the section's `command` until `release` is told to let the first held one go. `closed` answers
	 * its `project-get` as the kernel does once the person is no member of the project, which only another person can do.
	 */
	const holding = async (page: Page, command: string) => {
		await section(page).evaluate((element, held) => {
			const section = element as unknown as {
				kernel: { call(name: string, ...rest: unknown[]): Promise<unknown> };
			};
			const real = section.kernel;
			const waiting: Array<() => void> = [];
			Object.assign(window, { waiting, shut: false });
			section.kernel = {
				...real,
				call: async (name: string, ...rest: unknown[]) => {
					const asked = (window as unknown as { shut: boolean }).shut && name === 'project-get';
					const answer = await real.call(name, ...(asked ? [{ project: 'missing' }] : rest));
					if (name === held) await new Promise<void>((resolve) => waiting.push(resolve));
					return answer;
				},
			};
		}, command);
		type Held = { waiting: Array<() => void> };
		const held = (count: number) =>
			page.waitForFunction((n) => (window as unknown as Held).waiting.length === n, count);
		const release = async () => {
			await page.evaluate(() => (window as unknown as Held).waiting.shift()?.());
			await settle(page);
		};
		const closed = (is: boolean) =>
			page.evaluate((value) => Object.assign(window, { shut: value }) && undefined, is);
		return { held, release, closed };
	};
	const press = (page: Page, name: string) =>
		section(page).locator('violet-button', { hasText: name }).click();
	const value = (page: Page, label: string) =>
		section(page)
			.locator('violet-text-field')
			.filter({ has: page.locator(`label:text-is("${label}")`) })
			.locator('input')
			.inputValue();
	const said = (page: Page) => section(page).locator('.said').textContent();
	const home = async (project: string, names: string[]) => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		for (const name of names) await kernelCall(page, 'project-create', { name });
		await kernelCall(page, 'scope-set', { project });
		await kernelCall(page, 'section-open', { section: 'projects' });
		await expect.poll(async () => (await heading(page).textContent())?.toLowerCase()).toBe(project);
		return opened;
	};

	it('only says what a save did once the person is on another project, refused or not', async () => {
		const opened = await home('one', ['One', 'Two']);
		const { page } = opened;
		const save = await holding(page, 'project-update');
		for (const [purpose, says] of [
			['First', 'Saved One'],
			['', 'One: A project name is 1 to 80 characters'],
		] as const) {
			await press(page, 'Edit');
			await fill(page, purpose ? 'Purpose' : 'Name', purpose);
			await press(page, 'Save');
			await save.held(1);
			await kernelCall(page, 'scope-set', { project: 'two' });
			await expect.poll(() => heading(page).textContent()).toBe('Two');
			await press(page, 'Edit');
			await fill(page, 'Purpose', 'Second');
			await save.release();
			await expect.poll(() => said(page)).toContain(says);
			expect(await heading(page).textContent()).toBe('Two');
			expect(await value(page, 'Purpose')).toBe('Second');
			expect((await focused(page)).tag).toBe('input');
			expect(await section(page).locator('violet-text-field[invalid]').count()).toBe(0);
			await kernelCall(page, 'scope-set', { project: 'one' });
			await expect.poll(() => heading(page).textContent()).toBe('One');
		}
		await opened.context.close();
	});

	it('saves the next project while the last one is still being saved', async () => {
		const opened = await home('one', ['One', 'Two']);
		const { page } = opened;
		const save = await holding(page, 'project-update');
		await press(page, 'Edit');
		await fill(page, 'Purpose', 'First');
		await press(page, 'Save');
		await save.held(1);
		await kernelCall(page, 'scope-set', { project: 'two' });
		await expect.poll(() => heading(page).textContent()).toBe('Two');
		await press(page, 'Edit');
		await fill(page, 'Purpose', 'Second');
		await page.keyboard.press('Enter');
		await save.held(2);
		await save.release();
		await save.release();
		await expect.poll(() => section(page).locator('p.purpose').textContent()).toBe('Second');
		await expect.poll(() => said(page)).toBe('Saved Two');
		await opened.context.close();
	});

	it('keeps what a person types while the same project is saved, in the form left open and in the next', async () => {
		const opened = await home('one', ['One']);
		const { page } = opened;
		const save = await holding(page, 'project-update');
		await press(page, 'Edit');
		await fill(page, 'Purpose', 'First');
		await press(page, 'Save');
		await save.held(1);
		// Typed on in the open form: it stays, and saves the rest next.
		await fill(page, 'Customer', 'Coast');
		await save.release();
		await expect.poll(() => said(page)).toBe('Saved One');
		expect(await value(page, 'Customer')).toBe('Coast');
		await press(page, 'Save');
		await save.held(1);
		// Closed and opened again before it ends: the new form is another.
		await press(page, 'Cancel');
		await press(page, 'Edit');
		await fill(page, 'Name', 'One more');
		await save.release();
		expect(await value(page, 'Name')).toBe('One more');
		const sent = (await journal(page)).filter(({ command }) => command === 'project-update');
		expect(sent.map(({ input }) => input)).toEqual([
			{ project: expect.any(String), purpose: 'First' },
			{ project: expect.any(String), customer: 'Coast' },
		]);
		await opened.context.close();
	});

	it('undoes nothing another writer changed when a person types on while their change is saved', async () => {
		const opened = await home('one', ['One']);
		const { page } = opened;
		const save = await holding(page, 'project-update');
		await press(page, 'Edit');
		await fill(page, 'Purpose', 'First');
		await kernelCall(page, 'project-update', { project: 'one', name: 'The one' });
		await press(page, 'Save');
		await save.held(1);
		// With two spaces, which the project keeps as one: it is saved all the same, and not sent again.
		await fill(page, 'Customer', 'Coast  Candles');
		await save.release();
		await expect.poll(() => said(page)).toBe('Saved The one');
		await press(page, 'Save');
		await save.held(1);
		await fill(page, 'Purpose', 'Second');
		await kernelCall(page, 'project-update', { project: 'one', customer: 'Another' });
		await save.release();
		await expect.poll(() => section(page).locator('form#edit').count()).toBe(1);
		await press(page, 'Save');
		await save.held(1);
		await save.release();
		await expect.poll(() => section(page).locator('p.purpose').textContent()).toBe('Second');
		await expect.poll(() => section(page).locator('.facts').textContent()).toContain('Another');
		expect(await heading(page).textContent()).toBe('The one');
		await opened.context.close();
	});

	it('keeps the newest of two answers for one project, whichever comes last', async () => {
		const opened = await home('one', ['One']);
		const { page } = opened;
		const purpose = () => section(page).locator('p.purpose').textContent();
		const save = await holding(page, 'project-update');
		await press(page, 'Edit');
		await fill(page, 'Purpose', 'First');
		await press(page, 'Save');
		await save.held(1);
		await press(page, 'Cancel');
		await kernelCall(page, 'project-update', { project: 'one', purpose: 'Second' });
		await expect.poll(purpose).toBe('Second');
		await save.release();
		await expect.poll(() => said(page)).toBe('Saved One');
		expect(await purpose()).toBe('Second');
		await opened.context.close();
	});

	it("leaves focus and the next page's words alone when a restore or an archive ends late", async () => {
		const opened = await home('one', ['One', 'Two']);
		const { page } = opened;
		await kernelCall(page, 'project-archive', { project: 'one' });
		await kernelCall(page, 'scope-set', { project: 'one' });
		await expect.poll(() => heading(page).textContent()).toBe('One');
		const restore = await holding(page, 'project-restore');
		await press(page, 'Restore');
		await restore.held(1);
		await kernelCall(page, 'scope-set', { project: 'two' });
		await expect.poll(() => heading(page).textContent()).toBe('Two');
		await press(page, 'Edit');
		await fill(page, 'Purpose', 'Second');
		await restore.release();
		await expect.poll(() => said(page)).toBe('One restored');
		expect((await focused(page)).tag).toBe('input');
		// What it said is not said again on the page after.
		await kernelCall(page, 'scope-set', { project: 'one' });
		await expect.poll(() => heading(page).textContent()).toBe('One');
		expect(await said(page)).not.toContain('restored');
		await opened.context.close();
	});

	it('says a late archive once, and shows the project as it is since', async () => {
		const opened = await home('one', ['One', 'Two']);
		const { page } = opened;
		const archive = await holding(page, 'project-archive');
		await press(page, 'Archive');
		await archive.held(1);
		// It ran, and moved the person to the list. They restore the project and are on its home again when it answers.
		await expect.poll(() => heading(page).textContent()).toBe('Projects');
		await kernelCall(page, 'project-restore', { project: 'one' });
		await kernelCall(page, 'scope-set', { project: 'one' });
		await expect.poll(() => heading(page).textContent()).toBe('One');
		const facts = () => section(page).locator('.facts').textContent();
		await expect.poll(facts).toContain('Active');
		await archive.release();
		await expect.poll(() => said(page)).toBe('One archived');
		expect(await facts()).toContain('Active');
		await kernelCall(page, 'scope-set', { project: 'two' });
		await expect.poll(() => heading(page).textContent()).toBe('Two');
		expect(await said(page)).not.toContain('archived');
		await opened.context.close();
	});

	it('names no project the person can no longer open, whether its save was refused or not', async () => {
		const opened = await home('one', ['One', 'Two']);
		const { page } = opened;
		const save = await holding(page, 'project-update');
		// Saved, then refused.
		for (const name of ['Uno', '']) {
			await press(page, 'Edit');
			await fill(page, 'Name', name);
			await press(page, 'Save');
			await save.held(1);
			await kernelCall(page, 'scope-set', { project: 'two' });
			await expect.poll(() => heading(page).textContent()).toBe('Two');
			await save.closed(true);
			await save.release();
			expect(await said(page), name).toBe('');
			await save.closed(false);
			await kernelCall(page, 'scope-set', { project: 'one' });
			await expect.poll(() => heading(page).textContent()).toBe('Uno');
		}
		await opened.context.close();
	});

	it("shows the next person nothing of the last one's form, and holds up nothing they make", async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await kernelCall(page, 'section-open', { section: 'projects' });
		// The empty list opened its form; what is typed in it is the first person's.
		await expect.poll(() => section(page).locator('form#create').count()).toBe(1);
		const make = await holding(page, 'project-create');
		await fill(page, 'Name', 'A secret');
		await fill(page, 'Purpose', 'Not yet told');
		await kernelCall(page, 'auth-sign-in', {
			method: 'credentials',
			email: 'someone@example.com',
			password: 'x',
		});
		await expect.poll(() => section(page).locator('form#create').count()).toBe(1);
		expect(await value(page, 'Name')).toBe('');
		expect(await value(page, 'Purpose')).toBe('');
		await fill(page, 'Name', 'Mine');
		await press(page, 'Create');
		await make.held(1);
		// The next person again, while that one is being made: they can make theirs at once.
		await kernelCall(page, 'auth-sign-out', {});
		await expect
			.poll(() =>
				section(page).evaluate((element) => (element as unknown as { busy: boolean }).busy)
			)
			.toBe(false);
		await make.release();
		expect(await said(page)).toBe('');
		await opened.context.close();
	});

	it('says nothing to the next person of what the last one was saving', async () => {
		const opened = await home('one', ['One']);
		const { page } = opened;
		const save = await holding(page, 'project-update');
		await press(page, 'Edit');
		await fill(page, 'Purpose', 'First');
		await press(page, 'Save');
		await save.held(1);
		await kernelCall(page, 'auth-sign-in', {
			method: 'credentials',
			email: 'someone@example.com',
			password: 'x',
		});
		await save.release();
		expect(await said(page)).not.toContain('One');
		await opened.context.close();
	});
});

describe('P2-E9: the projects section', () => {
	it('P2-E9: creates from the form, shows a refused slug beside its field, renames keeping the URL, archives, refuses a change in it and restores', async () => {
		const opened = await openProjects();
		const { page } = opened;
		expect(new URL(page.url()).pathname).toBe('/personal/~/projects');
		expect(await page.title()).toBe('Projects · Personal');
		// Empty: "No projects yet", and main holds the section's one h1.
		expect(await section(page).locator('p.empty').textContent()).toBe('No projects yet');
		// With the form open (7.7), and focus left on the rail's Projects, which the person pressed (A3).
		expect(await section(page).locator('form#create').count()).toBe(1);
		expect((await focused(page)).hosts).toContain('loam-section-entry');
		// The landing's is hidden while the section shows.
		expect(await page.locator('loam-main h1:visible').count()).toBe(1);
		// The section declares main alone: every other part closed, its toggles disabled.
		const toggle = page.locator('loam-titlebar [data-toggle="sidebar"]');
		expect(await toggle.getAttribute('aria-disabled')).toBe('true');
		expect(await page.locator('loam-sidebar').isHidden()).toBe(true);

		await create(page, 'Atlas');
		// Its row takes focus once the list has it.
		await expect.poll(async () => (await focused(page)).label).toBe('Atlas');
		expect(await rowsOf(page).count()).toBe(1);
		// A taken slug, beside its field, which takes focus; nothing created.
		await create(page, 'Another', 'atlas');
		const slug = section(page).locator('violet-text-field[invalid]');
		await expect.poll(() => slug.count()).toBe(1);
		expect(await slug.locator('[part="error-message"]').textContent()).toContain(
			"Error: That slug can't be used. Choose another"
		);
		expect(await slug.locator('[part="label"]').textContent()).toBe('Slug');
		expect((await focused(page)).tag).toBe('input');
		const refused = (await journal(page)).at(-1);
		expect(refused).toMatchObject({ command: 'project-create', success: false });
		expect(refused?.error?.code).toBe('PROJECT_SLUG_UNAVAILABLE');
		await section(page).locator('violet-button', { hasText: 'Cancel' }).click();
		await expect.poll(async () => (await focusedName(page)).text).toBe('New project');

		// Each row links to the project's home, by the URL scheme.
		await section(page).locator('a', { hasText: 'Atlas' }).click();
		await expect.poll(() => new URL(page.url()).pathname).toBe('/personal/p/atlas');
		await expect.poll(() => heading(page).textContent()).toBe('Atlas');
		await expect.poll(() => page.title()).toBe('Projects · Atlas · Personal');
		expect(await section(page).locator('.facts').textContent()).toContain(
			'Everyone in the workspace'
		);

		// A new name: the URL stays, as a slug is fixed; focus returns to Edit.
		await section(page).locator('violet-button', { hasText: 'Edit' }).click();
		await fill(page, 'Name', 'Atlas North');
		await page.keyboard.press('Enter');
		await expect.poll(() => heading(page).textContent()).toBe('Atlas North');
		expect(new URL(page.url()).pathname).toBe('/personal/p/atlas');
		await expect.poll(async () => (await focusedName(page)).text).toBe('Edit');

		// Archive: the active project, so the scope moves to the workspace and the list shows (4.3); its
		// heading takes focus. A change in it is refused.
		await section(page).locator('violet-button', { hasText: 'Archive' }).click();
		await expect.poll(async () => (await stateOf(page)).scope.project).toBeUndefined();
		await expect.poll(() => heading(page).textContent()).toBe('Projects');
		await expect.poll(async () => (await focused(page)).tag).toBe('h1');
		expect(await rowsOf(page).count()).toBe(0);
		// What the archive did is said across the scope move it caused, which shows the list (N1).
		await expect
			.poll(() => section(page).locator('.said').textContent())
			.toBe('Atlas North archived');
		// Asked in the archived project, by an explicit scope: refused before the handler (3.4, line 6).
		const archived = (await page.evaluate(async () => {
			const shell = document.querySelector('loam-shell') as unknown as {
				kernel: { call(n: string, i: unknown, o?: unknown): Promise<unknown> };
			};
			const atlas = (await shell.kernel.call('project-get', { project: 'atlas' })) as {
				data: { id: string };
			};
			return shell.kernel.call(
				'tasks-add',
				{ title: 'Late' },
				{ scope: { workspace: 'personal', project: atlas.data.id } }
			);
		})) as { error?: { code: string } };
		expect(archived.error?.code).toBe('PROJECT_ARCHIVED');

		// Restore, from its home: showing the archived ones finds it.
		const show = section(page).locator('violet-select[data-ref="status"]');
		await show.locator('button.trigger').click();
		await show.locator('violet-option[value="archived"]').click();
		await section(page).locator('a', { hasText: 'Atlas North' }).click();
		await expect.poll(() => heading(page).textContent()).toBe('Atlas North');
		expect(await section(page).locator('.facts').textContent()).toContain('Archived');
		await section(page).locator('violet-button', { hasText: 'Restore' }).click();
		await expect.poll(async () => (await stateOf(page)).project?.status).toBe('active');
		await expect.poll(async () => (await focusedName(page)).text).toBe('Archive');
		await expect
			.poll(() => section(page).locator('.said').textContent())
			.toBe('Atlas North restored');
		expect(appErrors(opened)).toEqual([]);
		expect(opened.violations).toEqual([]);
		await opened.context.close();
	});

	it("P2-E9: P2-D9: the home shows tasks' counts and links that navigate; a summary that hangs, throws or is over its bounds is its own row, as text", async () => {
		const opened = await openProjects();
		const { page } = opened;
		await create(page, 'Atlas');
		await kernelCall(page, 'scope-set', { project: 'atlas' });
		await kernelCall(page, 'tasks-add', { title: 'Plan' });
		await kernelCall(page, 'tasks-add', { title: 'Review' });
		await kernelCall(page, 'tasks-complete', { task: 't-1' });
		await kernelCall(page, 'section-open', { section: 'projects' });
		await expect.poll(() => heading(page).textContent()).toBe('Atlas');
		// The region is busy while it reads: the slow summary holds the read for its two seconds.
		expect(await region(page).getAttribute('aria-busy')).toBe('true');
		expect(await section(page).locator('.cards').getAttribute('aria-busy')).toBeNull();
		// Meanwhile an indeterminate `violet-progress` shows and names the read in text (#863).
		const progress = region(page).locator('violet-progress');
		expect(await progress.getAttribute('value')).toBe('');
		const labelId = await progress.locator('.label').getAttribute('id');
		expect(labelId).toBeTruthy();
		expect(await progress.locator('.label').textContent()).toBe('Loading the summaries…');
		expect(await progress.locator('progress').getAttribute('aria-labelledby')).toBe(labelId);
		expect(await progress.locator('progress').getAttribute('aria-label')).toBeNull();
		expect(await axe(page), 'home while loading').toEqual([]);
		// Still loading once axe ends, so it checked the bar rather than the loaded home.
		expect(await region(page).getAttribute('aria-busy')).toBe('true');
		await heading(page).focus();
		const cards = section(page).locator('.card');
		// In the rail's order; the slow one's deadline is two seconds.
		await expect
			.poll(() => cards.locator('h2').allTextContents(), { timeout: 10_000 })
			.toEqual(['Tasks', 'Slow', 'Boom', 'Wide'].map((title) => expect.stringContaining(title)));
		await expect.poll(() => region(page).getAttribute('aria-busy')).toBe('false');
		expect(await progress.count()).toBe(0);
		// The read ended with focus in the section, so the status line says what it found.
		await expect.poll(() => section(page).locator('.said').textContent()).toBe('4 summaries');
		const card = (title: string) => cards.filter({ has: page.locator('h2', { hasText: title }) });
		const tasks = card('Tasks');
		// The home may have read before the last task: it reads again when main is asked for it.
		await kernelCall(page, 'section-open', { section: 'projects' });
		await expect
			.poll(() => tasks.locator('.counts').textContent(), { timeout: 10_000 })
			.toMatch(/Open\s*1\s*Done\s*1/);
		expect(await tasks.locator('.recent li').allTextContents()).toEqual([
			expect.stringContaining('Review'),
			expect.stringContaining('Plan'),
		]);
		expect(await card('Slow').locator('.failure').textContent()).toContain(
			'did not answer within 2 seconds'
		);
		expect(await card('Boom').locator('.failure').textContent()).toContain('Error:');
		const wide = card('Wide');
		// Over its bounds: eight counts kept, the long title dropped, and the row says so.
		expect(await wide.locator('.counts > div').count()).toBe(8);
		// A time no date holds is dropped by the kernel's reader, and the row still shows (T1).
		expect(await wide.locator('.recent li').count()).toBe(2);
		expect(await wide.locator('.recent li').nth(1).textContent()).toBe('Far');
		expect(await wide.locator('p.muted').textContent()).toMatch(
			/^\d+ entries of this summary could not be shown\.$/
		);
		// Markup an app returned is text: no element of it, and the title unchanged.
		expect(await wide.locator('.counts dt').first().textContent()).toBe(HOSTILE_LABEL);
		expect(await wide.locator('.recent li').first().textContent()).toContain(HOSTILE_TITLE);
		expect(await section(page).locator('img, script').count()).toBe(0);
		expect(await page.title()).not.toBe('1');

		// An app's link is navigation, never execution: it opens tasks in this project.
		await wide.locator('a', { hasText: 'Open tasks' }).click();
		await expect.poll(() => new URL(page.url()).pathname).toBe('/personal/p/atlas/tasks');
		await expect.poll(async () => (await stateOf(page)).active).toBe('tasks');
		await surfacesIdle(page);
		// Back to the home, and the card's own heading, the shell's link, opens tasks too.
		await page.goBack();
		await expect.poll(() => heading(page).textContent()).toBe('Atlas');
		await tasks.locator('h2 a').click();
		await expect.poll(async () => (await stateOf(page)).active).toBe('tasks');
		// The fixture that throws is reported as an app's error; nothing else is.
		expect(appErrors(opened)).toEqual([]);
		expect(opened.violations).toEqual([]);
		await opened.context.close();
	}, 60_000);

	it('P2-E9: following a row link to a home of fast summaries says its count once, after focus reaches the heading', async () => {
		// tasks alone, whose summary answers at once: the read can end before the sync moves focus (item 3).
		const served = await serveDeployment({
			config: deploymentFile(deploymentEntry('tasks', await packApp('tasks'))),
		});
		try {
			const opened = await openShell(browser, `${served.root}personal/~/projects`);
			const { page } = opened;
			await heading(page).waitFor();
			await create(page, 'Atlas');
			await expect.poll(async () => (await focused(page)).label).toBe('Atlas');
			// Every text the status line says from here on, as a screen reader hears its changes.
			await section(page).evaluate((element) => {
				const said = element.shadowRoot?.querySelector('.said') as HTMLElement;
				const heard: string[] = [];
				(window as unknown as { heard: string[] }).heard = heard;
				new MutationObserver(() => heard.push(said.textContent ?? '')).observe(said, {
					subtree: true,
					childList: true,
					characterData: true,
				});
			});
			await section(page).locator('a', { hasText: 'Atlas' }).click();
			await expect.poll(() => heading(page).textContent()).toBe('Atlas');
			await expect.poll(async () => (await focused(page)).tag).toBe('h1');
			await expect.poll(() => section(page).locator('.said').textContent()).toBe('1 summary');
			await settle(page);
			const heard = await page.evaluate(() => (window as unknown as { heard: string[] }).heard);
			expect(heard.filter((text) => /summar/.test(text))).toEqual(['1 summary']);
			expect(opened.violations).toEqual([]);
			await opened.context.close();
		} finally {
			await served.close();
		}
	}, 60_000);

	it('P2-E9: the summary replays from its record with every app handler stopped, whatever the deadline did', async () => {
		const opened = await openProjects();
		const { page } = opened;
		await create(page, 'Atlas');
		await kernelCall(page, 'scope-set', { project: 'atlas' });
		await kernelCall(page, 'section-open', { section: 'projects' });
		await expect.poll(() => section(page).locator('.card').count(), { timeout: 10_000 }).toBe(4);
		await settle(page);
		const entries = (await page.evaluate(async () => {
			const shell = document.querySelector('loam-shell') as unknown as {
				journal: { read(): Promise<unknown[]> };
			};
			return shell.journal.read();
		})) as JournalEntry[];
		await opened.context.close();
		const summaries = entries.filter((entry) => entry.command === 'project-summary-get');
		expect(summaries.length).toBeGreaterThan(0);
		// Every handler throws: a replay that ran one would diverge.
		const stopped = {
			sdk: 1,
			handlers: new Proxy({}, { get: () => () => Promise.reject(new Error('stopped')) }),
		};
		const manifestOf = async (directory: string) =>
			JSON.parse(await readFile(join(directory, 'app-manifest.json'), 'utf8')) as unknown;
		const packages = Object.fromEntries(
			await Promise.all(
				site.projection.apps.map(async (app) => {
					const directory =
						app.instance === 'hello' || app.instance === 'tally' || app.instance === 'tasks'
							? await packApp(app.instance)
							: join(fixtures, app.instance);
					return [app.package, { manifest: await manifestOf(directory), definition: stopped }];
				})
			)
		);
		const { report } = await replayKernel(entries, {
			environment: createFixedEnvironment(),
			deployment: site.projection,
			ports: createFixturePorts(packages),
		});
		expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
		for (const entry of summaries) expect(report.recorded).toContain(entry.seq);
	}, 60_000);
});

describe('P2-E9: the reviews of step 7 (T1)', () => {
	it('T1: a row the shell cannot show is that row alone, and a read that throws says so rather than loading forever', async () => {
		const opened = await openProjects();
		const { page } = opened;
		await create(page, 'Atlas');
		await kernelCall(page, 'scope-set', { project: 'atlas' });
		await expect.poll(() => heading(page).textContent()).toBe('Atlas');
		await expect.poll(() => section(page).locator('.card').count(), { timeout: 10_000 }).toBe(4);
		// Answers the kernel would never give, past its reader: a time no `Date` holds, and a throw.
		const answer = (mode: 'time' | 'throw') =>
			page.evaluate(async (mode) => {
				const element = document
					.querySelector('loam-shell')
					?.shadowRoot?.querySelector('loam-main loam-projects-section') as unknown as {
					kernel: { call(name: string, input?: unknown): Promise<unknown> };
					read(): Promise<void>;
				};
				const real = element.kernel;
				element.kernel = {
					...real,
					call: async (name: string, input?: unknown) => {
						if (mode === 'throw' && name === 'project-list') throw new Error('broken');
						const result = (await real.call(name, input)) as {
							data?: { summaries?: Array<Record<string, unknown>> };
						};
						if (name === 'project-summary-get' && result.data?.summaries) {
							result.data.summaries = [
								{
									instance: 'tasks',
									title: 'Tasks',
									icon: 'system/checkmark',
									summary: { recent: [{ title: 'Far', updatedAt: 1e300 }] },
								},
								{
									instance: 'boom',
									title: 'Boom',
									icon: 'system/document',
									summary: { counts: [{ label: 'One', value: 1 }] },
								},
							];
						}
						return result;
					},
				};
				await element.read();
				element.kernel = real;
			}, mode);
		await answer('time');
		await expect.poll(() => section(page).locator('.card').count()).toBe(2);
		expect(await section(page).locator('.card .counts').textContent()).toContain('One');
		expect(await region(page).getAttribute('aria-busy')).toBe('false');
		await answer('throw');
		await expect
			.poll(() => section(page).locator('p.failure[role="alert"]:visible').textContent())
			.toBe('The projects could not be read: broken');
		expect(await region(page).getAttribute('aria-busy')).toBe('false');
		expect(await section(page).locator('p.muted', { hasText: 'Loading' }).count()).toBe(0);
		await opened.context.close();
	}, 60_000);
});

describe("P2-E8: the projects section's shape, under `/` and `/loam/`", () => {
	for (const basePath of ['/', '/loam/']) {
		it(`P2-E8: a deep link to the list and to a project's home shows each (${basePath})`, async () => {
			const served =
				basePath === '/'
					? site
					: await serveDeployment({
							config: deploymentFile(deploymentEntry('tasks', await packApp('tasks'))),
							basePath,
						});
			try {
				const opened = await openShell(browser, `${served.root}personal/~/projects`);
				const { page } = opened;
				await heading(page).waitFor();
				expect(await heading(page).textContent()).toBe('Projects');
				await kernelCall(page, 'project-create', { name: 'Beacon' });
				await settle(page);
				await expect.poll(() => rowsOf(page).count()).toBe(1);
				expect(await section(page).locator('a', { hasText: 'Beacon' }).getAttribute('href')).toBe(
					`${served.root}personal/p/beacon`
				);
				// The same page: a second tab of this profile gets Loam's one-tab notice.
				await page.goto(`${served.root}personal/p/beacon`);
				await page.waitForFunction(() => document.documentElement.dataset.loamHost === 'web');
				await expect.poll(() => heading(page).textContent(), { timeout: 10_000 }).toBe('Beacon');
				expect(new URL(page.url()).pathname).toBe(`${basePath}personal/p/beacon`);
				expect(await page.locator('loam-main').getAttribute('route')).toBe('home');
				expect(opened.violations).toEqual([]);
				await opened.context.close();
			} finally {
				if (served !== site) await served.close();
			}
		});
	}
});

describe('P2-E12: the projects section under axe, in every theme and density, and under forced colors', () => {
	const THEMES = ['light', 'dark', 'high-contrast'] as const;
	const DENSITIES = ['comfortable', 'compact'] as const;

	it('P2-E12: the list with its form and a refusal, and a home with its cards, have no violation', async () => {
		const opened = await openProjects();
		const { page } = opened;
		await create(page, 'Atlas');
		await create(page, 'Again', 'atlas');
		await expect.poll(() => section(page).locator('violet-text-field[invalid]').count()).toBe(1);
		const check = async (where: string) => {
			for (const theme of THEMES) {
				for (const density of DENSITIES) {
					await kernelCall(page, 'appearance-set', { theme, density });
					await settle(page);
					expect(await axe(page), `${where} ${theme} ${density}`).toEqual([]);
				}
			}
		};
		await check('list');
		await page.emulateMedia({ forcedColors: 'active' });
		await settle(page);
		expect(await axe(page), 'list, forced colors').toEqual([]);
		await page.emulateMedia({ forcedColors: 'none' });
		await kernelCall(page, 'scope-set', { project: 'atlas' });
		await kernelCall(page, 'section-open', { section: 'projects' });
		await expect.poll(() => section(page).locator('.card').count(), { timeout: 10_000 }).toBe(4);
		await check('home');
		await page.emulateMedia({ forcedColors: 'active' });
		await settle(page);
		expect(await axe(page), 'home, forced colors').toEqual([]);
		await opened.context.close();
	}, 60_000);

	it('P2-E12: in the compact class, the home and the list have no violation', async () => {
		const opened = await openShell(browser, site.root, { viewport: { width: 390, height: 844 } });
		const { page } = opened;
		await kernelCall(page, 'section-open', { section: 'projects' });
		await heading(page).waitFor();
		await kernelCall(page, 'project-create', { name: 'Atlas' });
		await settle(page);
		expect(await axe(page), 'compact list').toEqual([]);
		await kernelCall(page, 'scope-set', { project: 'atlas' });
		await kernelCall(page, 'section-open', { section: 'projects' });
		await expect.poll(() => heading(page).textContent()).toBe('Atlas');
		await expect.poll(() => section(page).locator('.card').count(), { timeout: 10_000 }).toBe(4);
		expect(await axe(page), 'compact home').toEqual([]);
		await opened.context.close();
	}, 60_000);

	it('A2, A10: at 320 CSS px, text at its bounds, an empty summary and right-to-left text wrap in their cards, with no violation', async () => {
		const opened = await openShell(browser, site.root, { viewport: { width: 320, height: 800 } });
		const { page } = opened;
		const created = (await kernelCall(page, 'project-create', {
			name: 'Atlas',
			customer: 'C'.repeat(80),
			purpose: 'P'.repeat(280),
		})) as CommandResult<ProjectV1>;
		expect(created.success).toBe(true);
		if (!created.data) throw new Error('Atlas project is missing');
		// Seed every home read before navigation. A later read can supersede an earlier one,
		// and the neighboring tests already cover the real apps and their deadlines.
		await page.evaluate((project) => {
			const { kernel } = document.querySelector('loam-shell') as unknown as {
				kernel: { call(name: string, input?: unknown, ...rest: unknown[]): Promise<unknown> };
			};
			const call = kernel.call.bind(kernel);
			const scope = { workspace: project.workspace, project: project.id };
			const data: ProjectSummaryResult = {
				project,
				summaries: [
					{
						instance: 'tasks',
						title: 'Tasks',
						icon: 'system/checkmark',
						summary: {
							counts: [{ label: 'L'.repeat(40), value: 1234567 }],
							recent: [{ title: 'T'.repeat(120), updatedAt: 1793700000000 }],
							links: [{ label: 'K'.repeat(40), link: { kind: 'app', instance: 'tasks', scope } }],
						},
					},
					{ instance: 'boom', title: 'Boom', icon: 'system/document', summary: {} },
					{
						instance: 'wide',
						title: 'دفتر',
						icon: 'system/document',
						summary: {
							counts: [{ label: 'مفتوح', value: 3 }],
							recent: [{ title: 'مراجعة الخطة' }],
						},
					},
				],
			};
			kernel.call = async (name, input, ...rest) => {
				if (
					name === 'project-summary-get' &&
					(input as { project?: string })?.project === project.id
				) {
					return { success: true, data };
				}
				return call(name, input, ...rest);
			};
		}, created.data);
		await kernelCall(page, 'scope-set', { project: 'atlas' });
		await kernelCall(page, 'section-open', { section: 'projects' });
		await expect.poll(() => heading(page).textContent()).toBe('Atlas');
		await expect.poll(() => section(page).locator('.card').count()).toBe(3);
		const overflowing = await section(page)
			.locator('.card, p.purpose, .facts, section.section')
			.evaluateAll((cards) =>
				cards.flatMap((card) =>
					[card, ...card.querySelectorAll('*')]
						.filter((node) => node.scrollWidth > node.clientWidth + 1 && node.clientWidth > 0)
						.map((node) => `${node.localName}: ${node.scrollWidth} > ${node.clientWidth}`)
				)
			);
		expect(overflowing).toEqual([]);
		expect(await axe(page), '320 px home').toEqual([]);
		await opened.context.close();
	}, 60_000);
});

describe('the accessibility review of step 7 (A3 to A11)', () => {
	it('A4, A7, A8: create clears a search that hides the row, a search says its result, and an empty list says why nothing shows', async () => {
		const opened = await openProjects();
		const { page } = opened;
		await create(page, 'Atlas');
		await fill(page, 'Find a project', 'zzz');
		await expect
			.poll(() => section(page).locator('.said').textContent(), { timeout: 3_000 })
			.toBe('No project matches');
		await fill(page, 'Find a project', 'atl');
		await expect
			.poll(() => section(page).locator('.said').textContent(), { timeout: 3_000 })
			.toBe('1 project');
		await fill(page, 'Find a project', 'zzz');
		// A new project the search would hide: the search clears, and its row takes focus.
		await create(page, 'Beacon');
		await expect.poll(async () => (await focused(page)).label).toBe('Beacon');
		expect(await rowsOf(page).count()).toBe(2);
		// The cleared search's timer, 500 ms, leaves what create said alone (N3).
		expect(await section(page).locator('.said').textContent()).toBe('Beacon created');
		await page.waitForTimeout(800);
		expect(await section(page).locator('.said').textContent()).toBe('Beacon created');
		// Every project archived, with nothing searched: the list says why it shows none.
		for (const slug of ['atlas', 'beacon'])
			await kernelCall(page, 'project-archive', { project: slug });
		await expect
			.poll(() => section(page).locator('p.count').textContent())
			.toBe('No active projects');
		await opened.context.close();
	}, 60_000);

	it("A7: a search's count is not said once the person has opened a project", async () => {
		const opened = await openProjects();
		const { page } = opened;
		await create(page, 'Atlas');
		await fill(page, 'Find a project', 'atl');
		// Opened before typing has paused for the 500 ms after which the count is said.
		await section(page).locator('a', { hasText: 'Atlas' }).click();
		await expect.poll(() => heading(page).textContent()).toBe('Atlas');
		const heard = await section(page)
			.locator('.said')
			.evaluate(async (said) => {
				const each = new Set<string>();
				for (const end = performance.now() + 800; performance.now() < end; ) {
					each.add(said.textContent ?? '');
					await new Promise(requestAnimationFrame);
				}
				return [...each];
			});
		expect(heard.filter((text) => text.includes('project'))).toEqual([]);
		await opened.context.close();
	}, 60_000);

	it('A5, Escape and the toggle: a refused archive says why beside the actions, and Escape or a second press closes a form', async () => {
		const opened = await openProjects();
		const { page } = opened;
		await create(page, 'Atlas');
		await kernelCall(page, 'scope-set', { project: 'atlas' });
		await expect.poll(() => heading(page).textContent()).toBe('Atlas');
		await section(page).locator('violet-button', { hasText: 'Edit' }).click();
		await expect.poll(() => section(page).locator('form#edit').count()).toBe(1);
		await page.keyboard.press('Escape');
		await expect.poll(() => section(page).locator('form#edit').count()).toBe(0);
		await expect.poll(async () => (await focusedName(page)).text).toBe('Edit');
		await section(page).locator('violet-button', { hasText: 'Edit' }).click();
		await section(page).locator('violet-button', { hasText: 'Edit' }).click();
		await expect.poll(() => section(page).locator('form#edit').count()).toBe(0);
		// A refusal the kernel would give, answered here, as no person can provoke one for their own project.
		await page.evaluate(() => {
			const element = document
				.querySelector('loam-shell')
				?.shadowRoot?.querySelector('loam-main loam-projects-section') as unknown as {
				kernel: { call(name: string, input?: unknown): Promise<unknown> };
			};
			const real = element.kernel;
			element.kernel = {
				...real,
				call: async (name: string, input?: unknown) =>
					name === 'project-archive'
						? {
								success: false,
								error: {
									code: 'OVERLAY_MODAL_BUSY',
									message: 'A dialog is open',
									suggestion: 'Close it first',
								},
							}
						: real.call(name, input),
			};
		});
		await section(page).locator('violet-button', { hasText: 'Archive' }).click();
		const alert = section(page).locator('.action-error');
		await expect.poll(() => alert.textContent()).toBe('Error: A dialog is open. Close it first.');
		expect(await alert.getAttribute('role')).toBe('alert');
		expect(await alert.isVisible()).toBe(true);
		await opened.context.close();
	}, 60_000);

	it('A11: a sections chunk that fails to load says so in main, not "Choose an app"', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await page.route(/\/assets\/sections-[^/]+\.js$/, (route) => route.abort());
		await page.locator('loam-rail loam-section-entry[section="projects"] button').click();
		await expect
			.poll(() => page.locator('loam-main h1:visible').textContent())
			.toBe('Could not load. Reload to try again.');
		await opened.context.close();
	}, 60_000);
});
