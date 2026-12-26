/**
 * Phase 7 step 7 (its section 7; implementation plan row 7): the builder section in a real shell. The rail plus opens the
 * builder with focus on a new app's title, and Create runs `app-create` and opens the stage on the new artifact (7.1);
 * the stage checks the draft, shows each finding with its suggestion, runs a checked revision with the person's
 * confirmation, and shows its console, whose commands run on the preview copy, its worker view in a renderer frame on
 * the sandbox origin, and its files, read only (7.2); a write ends the preview, and so does leaving the builder. Axe
 * scans the section with the stage open. Every person's action is a press, so each is the kernel's command. Its Export
 * tab downloads the draft or a version as a `.zip` written in the page, the newest version first chosen, and
 * "Promotion steps" opens it on promotion's steps (11.1, 11.3, #4592). Phase 8's Trial B named Preview (once "Run with
 * my confirmation"), put the artifact's id on the stage and added "Ask the copilot", which opens the copilot's panel
 * with focus in its message field (#4993).
 */

import { readFile } from 'node:fs/promises';

import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	agentCall,
	axe,
	type DeploymentSite,
	deploymentEntry,
	deploymentFile,
	ENGINE,
	focused,
	kernelCall,
	launchEngine,
	openShell,
	packApp,
	serveDeployment,
	surfacesIdle,
} from '../harness';

let browser: Browser;
let site: DeploymentSite;
/** A deployment that lists an app, so the shell loads the app runtime a publish installs with (step 8). */
let listed: DeploymentSite;
/** A deployment whose `[copilot]` names the test provider, so the stage offers "Ask the copilot" (phase 8's Trial B). */
let copilot: DeploymentSite;
const POLL = { timeout: 15_000 };

beforeAll(async () => {
	site = await serveDeployment({ sandbox: true, config: 'deployment_version = 2\n\n[apps]\n' });
	listed = await serveDeployment({
		sandbox: true,
		config: deploymentFile(deploymentEntry('hello', await packApp('hello'), { order: 10 })),
	});
	copilot = await serveDeployment({
		sandbox: true,
		config: [
			'deployment_version = 4',
			'',
			'[apps]',
			'',
			'[copilot]',
			'default = "scripted"',
			'',
			'[[copilot.providers]]',
			'id = "scripted"',
			'kind = "test"',
			'model = "script"',
		].join('\n'),
	});
	browser = await launchEngine();
}, 120_000);

afterAll(async () => {
	await browser?.close();
	await site?.close();
	await listed?.close();
	await copilot?.close();
});

type Result = { success: boolean; data?: Record<string, unknown>; error?: { code: string } };

const builder = (page: Page) => page.locator('loam-main loam-builder');
const newButton = (page: Page) =>
	page.getByRole('navigation', { name: 'Apps' }).getByRole('button', { name: 'New app' });

/** A command and its handler for a new draft, as the builder agent would write them (`app-draft-write`). */
const command = (instance: string) => `
[[grants]]
name = "store"
reason = "Keeps the shelves."

[[commands]]
name = "${instance}-item-count"
title = "Count the items"
description = "Count the items on the shelves."
effects = ["inspect"]
input_schema = { type = "object", properties = {}, additionalProperties = false }
`;

const HANDLERS = `import { serveWorkerHandlers } from '@lushly-dev/loam-sdk/remote';

serveWorkerHandlers({
	async 'item-count'(_input, ctx) {
		const items = (await ctx.store.get('items')) ?? [];
		return { success: true, data: { count: items.length } };
	},
});
`;

/** The artifact the stage shows, by the URL's last segment. */
const shownArtifact = (page: Page) =>
	page.evaluate(() => decodeURIComponent(location.href.split('/').pop() ?? ''));

/** How many headings named `name` the page's frames on the sandbox origin show. */
async function viewHeadings(page: Page, name: string) {
	let count = 0;
	for (const frame of page.frames()) {
		if (!frame.url().includes('/sandbox/')) continue;
		count += await frame
			.getByRole('heading', { name })
			.count()
			.catch(() => 0);
	}
	return count;
}

/** Count the shell's `app-preview` calls from here on: a press calls it at once, so none counted is none made. */
function countPreviews(page: Page) {
	return page.evaluate(() => {
		const kernel = (
			document.querySelector('loam-shell') as unknown as {
				kernel: { call(name: string, ...rest: unknown[]): Promise<unknown> };
			}
		).kernel;
		const call = kernel.call.bind(kernel);
		const counted = window as unknown as { previews: number };
		counted.previews = 0;
		kernel.call = (name, ...rest) => {
			if (name === 'app-preview') counted.previews += 1;
			return call(name, ...rest);
		};
	});
}

const previews = (page: Page) =>
	page.evaluate(() => (window as unknown as { previews: number }).previews);

/** Whether a preview of `artifact` is open, by the kernel's answer to the stage: none, unconfirmed, or the view. */
function previewState(page: Page, artifact: string) {
	return page.evaluate((artifact) => {
		const shell = document.querySelector('loam-shell') as unknown as {
			kernel: { previewView(artifact: string, scope: object): unknown };
		};
		const answer = shell.kernel.previewView(artifact, {}) as
			| { success?: boolean; error?: { code: string } }
			| undefined;
		return answer && 'success' in answer ? (answer.error?.code ?? 'refused') : 'open';
	}, artifact);
}

/** A call on the person's preview copy, as the stage's console makes it (7.2). */
function previewCall(page: Page, name: string, input: unknown = {}) {
	return page.evaluate(
		async ({ name, input }) => {
			const shell = document.querySelector('loam-shell') as unknown as {
				kernel: { call(name: string, input: unknown, options: object): Promise<unknown> };
			};
			return shell.kernel.call(name, input, { copy: 'preview' });
		},
		{ name, input }
	);
}

/** A stored `.zip`'s entries, by its central directory, each entry's text from its local header (11.1). */
function unzipStored(bytes: Buffer): Record<string, string> {
	const end = bytes.length - 22;
	expect(bytes.readUInt32LE(end)).toBe(0x06054b50);
	const count = bytes.readUInt16LE(end + 10);
	let at = bytes.readUInt32LE(end + 16);
	const out: Record<string, string> = {};
	for (let i = 0; i < count; i += 1) {
		expect(bytes.readUInt32LE(at)).toBe(0x02014b50);
		expect(bytes.readUInt16LE(at + 10)).toBe(0);
		const size = bytes.readUInt32LE(at + 20);
		const nameLength = bytes.readUInt16LE(at + 28);
		const local = bytes.readUInt32LE(at + 42);
		const name = bytes.subarray(at + 46, at + 46 + nameLength).toString('utf8');
		const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
		out[name] = bytes.subarray(start, start + size).toString('utf8');
		at += 46 + nameLength + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
	}
	return out;
}

describe(`Phase 7 step 7: the builder section in ${ENGINE}`, () => {
	it("7.1: The rail plus opens the builder on a new app's title; Create runs app-create and opens the stage on it", async () => {
		const { page, errors } = await openShell(browser, site.origin);
		await newButton(page).click();
		expect(await page.locator('loam-new-menu').count()).toBe(0);
		await expect.poll(() => builder(page).count(), POLL).toBe(1);
		await expect.poll(async () => (await focused(page)).label, POLL).toBe('');
		expect((await focused(page)).tag).toBe('input');
		expect(await builder(page).getByRole('heading', { name: 'Builder' }).count()).toBe(1);
		await expect
			.poll(() => builder(page).getByText('No apps yet', { exact: false }).isVisible(), POLL)
			.toBe(true);

		// An empty title is refused in words, on the field, and nothing is created.
		await builder(page).getByRole('button', { name: 'Create' }).click();
		await expect
			.poll(() => builder(page).getByRole('status').first().textContent(), POLL)
			.toBe('Give the app a title');
		expect(await builder(page).getByLabel('Title').getAttribute('aria-invalid')).toBe('true');

		await builder(page).getByLabel('Title').fill('Pantry');
		await page.keyboard.press('Enter');
		await expect.poll(() => shownArtifact(page), POLL).toMatch(/^art_[a-z2-7]{20}$/);
		const id = await shownArtifact(page);
		await expect
			.poll(() => builder(page).getByRole('heading', { name: 'Pantry', level: 2 }).count(), POLL)
			.toBe(1);
		// Opening the new artifact takes focus to its stage, from the person's own Create.
		await expect.poll(async () => (await focused(page)).label, POLL).toBe('Pantry');
		const list = (await kernelCall(page, 'app-artifact-list', { owner: 'me' })) as Result;
		expect(
			((list.data?.artifacts ?? []) as Array<{ id: string; title: string }>).map((row) => row.title)
		).toEqual(['Pantry']);
		await expect
			.poll(() =>
				builder(page)
					.getByRole('button', { name: /^Pantry/ })
					.getAttribute('aria-current')
			)
			.toBe('page');
		expect(id).toMatch(/^art_/);
		expect(errors).toEqual([]);
	}, 120_000);

	it("phase 8's Trial B: the palette's Open builder row opens the builder, where the person's apps are", async () => {
		const { page, errors } = await openShell(browser, site.origin);
		const created = (await kernelCall(page, 'app-create', { title: 'Pantry' })) as Result;
		expect(created.success, JSON.stringify(created)).toBe(true);
		await page.keyboard.press('ControlOrMeta+K');
		await expect.poll(async () => (await focused(page)).tag, POLL).toBe('input');
		// Two letters inside its name are not a start of it: "de" offers no Open builder above a document command.
		await page.keyboard.type('de');
		// The "de" search has answered once its best match leads: a title starting "De", as no empty query's first is.
		await expect
			.poll(
				async () =>
					((await page.locator('loam-palette violet-option').first().textContent()) ?? '').trim(),
				POLL
			)
			.toMatch(/^De/);
		expect(
			await page.locator('loam-palette violet-option[data-command="builder:open"]').count()
		).toBe(0);
		await page.keyboard.press('Backspace');
		await page.keyboard.press('Backspace');
		await page.keyboard.type('builder');
		const row = page.locator('loam-palette violet-option').first();
		await expect.poll(() => row.getAttribute('data-command'), POLL).toBe('builder:open');
		expect((await row.locator('.result-name').textContent())?.trim()).toBe('Open builder');
		await page.keyboard.press('Enter');
		await expect
			.poll(
				() =>
					builder(page)
						.getByRole('button', { name: /^Pantry/ })
						.count(),
				POLL
			)
			.toBe(1);
		expect(errors).toEqual([]);
		await page.context().close();
	});

	it('7.2: the stage checks a draft, runs it with the person’s confirmation, shows its console, view and files, and a write or leaving ends the preview', async () => {
		const { page, errors } = await openShell(browser, site.origin);
		const created = (await kernelCall(page, 'app-create', { title: 'Shelf' })) as Result;
		expect(created.success, JSON.stringify(created)).toBe(true);
		const artifact = created.data?.artifact as {
			id: string;
			instance: string;
			files: Record<string, string>;
		};
		const opened = (await kernelCall(page, 'section-open', {
			section: 'builder',
			path: artifact.id,
		})) as Result;
		expect(opened.success, JSON.stringify(opened)).toBe(true);
		await expect
			.poll(() => builder(page).getByRole('heading', { name: 'Shelf', level: 2 }).count(), POLL)
			.toBe(1);
		expect(await builder(page).getByText('Revision 1 is not checked').count()).toBe(1);
		// Not checked: Preview says why it cannot, by the check's summary.
		const run = builder(page).getByRole('button', { name: 'Preview', exact: true });
		expect(await run.getAttribute('aria-disabled')).toBe('true');

		// A check of the bare starter: whatever it finds is shown with its code, message and suggestion.
		await builder(page).getByRole('button', { name: 'Check' }).click();
		await expect
			.poll(
				() =>
					builder(page)
						.getByText(/^Revision 1 (passed|failed) its check/)
						.count(),
				POLL
			)
			.toBe(1);

		// The builder agent's write, as `app-draft-write`: the stage reads it again.
		const written = (await kernelCall(page, 'app-draft-write', {
			artifact: artifact.id,
			expectedRevision: 1,
			files: {
				'loam-app.toml': `${artifact.files['loam-app.toml']}${command(artifact.instance)}`,
				'src/handlers.js': HANDLERS,
			},
		})) as Result;
		expect(written.success, JSON.stringify(written)).toBe(true);
		await expect
			.poll(() => builder(page).getByText('Revision 2 is not checked').count(), POLL)
			.toBe(1);
		await builder(page).getByRole('button', { name: 'Check' }).click();
		await expect
			.poll(() => builder(page).getByText('Revision 2 passed its check').count(), POLL)
			.toBe(1);
		await expect.poll(() => run.getAttribute('aria-disabled'), POLL).toBe(null);

		// The person's own press confirms the preview (3.7): the console lists the draft's command and runs it.
		await run.click();
		await expect
			.poll(() => builder(page).getByRole('status').first().textContent(), POLL)
			.toMatch(/^Running revision 2\b/);
		const console = builder(page).getByRole('region', { name: 'Console of Shelf' });
		await expect.poll(() => console.count(), POLL).toBe(1);
		await expect
			.poll(() => console.locator('loam-console').getByText('Count the items').count(), POLL)
			.toBeGreaterThan(0);
		// Choosing it and pressing Run calls it on the preview copy, and the console shows its result.
		const name = `${artifact.instance}-item-count`;
		await console.locator(`loam-console violet-option[value="${name}"]`).click();
		await console.locator(`loam-console violet-option[value="${name}"][selected]`).waitFor();
		await console.locator('loam-console violet-button.run').click();
		await expect
			.poll(() => console.locator('loam-console .result-status').textContent(), POLL)
			.toBe(`${name} succeeded`);
		expect(await console.locator('loam-console .output').textContent()).toContain('"count": 0');

		// The view: the starter's worker view in a renderer frame on the sandbox origin, its heading the app's title.
		await builder(page).getByRole('tab', { name: 'View' }).click();
		await expect.poll(() => viewHeadings(page, 'Shelf'), POLL).toBe(1);
		const frames = page.frames().filter((each) => each.url().includes('/sandbox/'));
		expect(frames.length).toBeGreaterThan(0);
		for (const frame of frames)
			expect(frame.url().startsWith(site.sandbox?.origin ?? 'none')).toBe(true);

		// The files, read only.
		await builder(page).getByRole('tab', { name: 'Files' }).click();
		await builder(page).getByRole('button', { name: 'src/handlers.js' }).click();
		await expect
			.poll(() => builder(page).getByLabel('src/handlers.js').textContent(), POLL)
			.toBe(HANDLERS);
		expect(await builder(page).locator('textarea, [contenteditable]').count()).toBe(0);

		// Axe, with the stage open on its console.
		await builder(page).getByRole('tab', { name: 'Console' }).click();
		await expect.poll(() => console.count(), POLL).toBe(1);
		expect(await axe(page)).toEqual([]);

		// A write ends the preview (3.7, 7.2): the stage says so, and the preview copy is gone.
		const rewritten = (await kernelCall(page, 'app-draft-write', {
			artifact: artifact.id,
			expectedRevision: 2,
			files: { 'README.md': '# Shelf\n\nShelves.\n' },
		})) as Result;
		expect(rewritten.success, JSON.stringify(rewritten)).toBe(true);
		await expect
			.poll(() => builder(page).getByRole('status').first().textContent(), POLL)
			.toBe('Revision 3 is the draft now. Preview it to try it.');
		await expect.poll(() => console.count(), POLL).toBe(0);
		expect(((await previewCall(page, `${artifact.instance}-item-count`)) as Result).success).toBe(
			false
		);

		// Leaving the builder ends a running preview (7.2).
		expect(
			((await kernelCall(page, 'app-check', { artifact: artifact.id })) as Result).success
		).toBe(true);
		await expect.poll(() => run.getAttribute('aria-disabled'), POLL).toBe(null);
		await run.click();
		await expect
			.poll(
				async () =>
					((await previewCall(page, `${artifact.instance}-item-count`)) as Result).success,
				POLL
			)
			.toBe(true);
		expect(((await kernelCall(page, 'section-open', { section: 'inbox' })) as Result).success).toBe(
			true
		);
		await expect.poll(() => builder(page).count(), POLL).toBe(0);
		expect(((await previewCall(page, `${artifact.instance}-item-count`)) as Result).success).toBe(
			false
		);
		expect(errors).toEqual([]);
	}, 180_000);

	it('5.5 (D266): an app made in a project previews outside it, says so, and keeps things in each project once it is published', async () => {
		const { page, errors } = await openShell(browser, listed.origin);
		const project = async (name: string) => {
			const made = (await kernelCall(page, 'project-create', { name })) as Result;
			expect(made.success, JSON.stringify(made)).toBe(true);
			return made.data?.id as string;
		};
		const enter = async (id: string) => {
			const set = (await kernelCall(page, 'scope-set', { project: id })) as Result;
			expect(set.success, JSON.stringify(set)).toBe(true);
		};
		const atlas = await project('Atlas');
		const beacon = await project('Beacon');
		await enter(atlas);

		// Made by the person's own presses, with the project as it is: nothing asks where the app should run.
		await newButton(page).click();
		await builder(page).getByLabel('Title').fill('Shelf');
		await page.keyboard.press('Enter');
		await expect.poll(() => shownArtifact(page), POLL).toMatch(/^art_[a-z2-7]{20}$/);
		const id = await shownArtifact(page);
		const read = (await kernelCall(page, 'app-draft-read', { artifact: id })) as Result;
		expect(read.success, JSON.stringify(read)).toBe(true);
		const manifest = String(
			(read.data?.files as Record<string, string> | undefined)?.['loam-app.toml']
		);
		const instance = /^id = "(.+)"$/m.exec(manifest)?.[1] ?? '';
		expect(manifest).toContain('scope_levels = ["workspace", "project"]');

		const written = (await kernelCall(page, 'app-draft-write', {
			artifact: id,
			expectedRevision: 1,
			files: {
				'loam-app.toml': `${manifest}${command(instance)}
[[commands]]
name = "${instance}-item-add"
title = "Add an item"
description = "Add one item to the shelves."
effects = ["store-write"]
input_schema = { type = "object", properties = {}, additionalProperties = false }
`,
				'src/handlers.js': HANDLERS.replace(
					'\n});',
					`
	async 'item-add'(_input, ctx) {
		const items = [...((await ctx.store.get('items')) ?? []), 'Jar'];
		await ctx.store.put('items', items);
		return { success: true, data: { count: items.length } };
	},
});`
				),
			},
		})) as Result;
		expect(written.success, JSON.stringify(written)).toBe(true);
		const checked = (await kernelCall(page, 'app-check', { artifact: id })) as Result;
		expect(checked.success, JSON.stringify(checked)).toBe(true);

		const run = builder(page).getByRole('button', { name: 'Preview', exact: true });
		const status = () => builder(page).getByRole('status').first().textContent();
		const preview = async () => {
			await expect.poll(() => run.getAttribute('aria-disabled'), POLL).toBe(null);
			await run.click();
			await expect
				.poll(status, POLL)
				.toBe(
					'Running revision 2. It runs outside projects, and you can try it in one once it is published'
				);
		};
		type Call = typeof previewCall;
		const add = async (call: Call) =>
			((await call(page, `${instance}-item-add`)) as Result).data?.count;
		const count = async (call: Call) =>
			((await call(page, `${instance}-item-count`)) as Result).data?.count;
		await preview();
		expect(await add(previewCall)).toBe(1);

		// The other project opens on the builder's list, and leaving the app ends its preview, as it always has. Opened
		// there, it finds what the last one kept, since neither runs in a project.
		const inAtlas = await page.evaluate(() => history.length);
		await enter(beacon);
		await expect.poll(() => count(previewCall), POLL).toBe(undefined);
		const opened = (await kernelCall(page, 'section-open', {
			section: 'builder',
			path: id,
		})) as Result;
		expect(opened.success, JSON.stringify(opened)).toBe(true);
		await preview();
		expect(await count(previewCall)).toBe(1);
		await builder(page).getByRole('tab', { name: 'View' }).click();
		await expect.poll(() => viewHeadings(page, 'Shelf'), POLL).toBe(1);

		// Back to Atlas in one step, on the same app: the preview goes on, with the stage and its view as they were.
		const inBeacon = await page.evaluate(() => history.length);
		await page.evaluate((back) => history.go(back), inAtlas - inBeacon);
		await expect
			.poll(async () => {
				const scope = (await kernelCall(page, 'scope-get')) as Result;
				return (scope.data?.scope as { project?: string } | undefined)?.project;
			}, POLL)
			.toBe(atlas);
		await surfacesIdle(page);
		expect(await shownArtifact(page)).toBe(id);
		expect(await viewHeadings(page, 'Shelf')).toBe(1);
		expect(await status()).toMatch(/^Running revision 2\b/);
		expect(await count(previewCall)).toBe(1);

		// Published, it runs in the project its person is in, and finds there what it kept there and nothing of the preview.
		const published = (await kernelCall(page, 'app-publish', {
			artifact: id,
			revision: 2,
			changelog: 'First.',
		})) as Result;
		expect(published.success, JSON.stringify(published)).toBe(true);
		await enter(atlas);
		expect(await add(kernelCall)).toBe(1);
		expect(await add(kernelCall)).toBe(2);
		await enter(beacon);
		expect(await count(kernelCall)).toBe(0);
		await enter(atlas);
		expect(await count(kernelCall)).toBe(2);
		expect(errors).toEqual([]);
		await page.context().close();
	}, 180_000);

	it('5.5 (D266): an open app made here keeps what is typed in it when another version is installed, opens that one when its person says so, and leaves main once it is revoked', async () => {
		const { page, errors } = await openShell(browser, listed.origin);
		const created = (await kernelCall(page, 'app-create', { title: 'Ledge' })) as Result;
		expect(created.success, JSON.stringify(created)).toBe(true);
		const artifact = created.data?.artifact as {
			id: string;
			instance: string;
			files: Record<string, string>;
		};
		let revision = 1;
		const publish = async (heading: string) => {
			const written = (await kernelCall(page, 'app-draft-write', {
				artifact: artifact.id,
				expectedRevision: revision,
				files: {
					'loam-app.toml': `${artifact.files['loam-app.toml']}${command(artifact.instance)}`,
					'src/handlers.js': HANDLERS,
					'src/view.js': `import { client, connectWorkerView, h } from '@lushly-dev/loam-sdk/remote';

connectWorkerView((root) => {
	const ask = h('violet-button', {}, 'Ask');
	ask.on('click', () => client.call('item-lost', {}));
	root.append(
		h('section', {}, h('h1', {}, ${JSON.stringify(heading)}), h('violet-text-field', { label: 'Shelf' }), ask)
	);
});
`,
				},
			})) as Result;
			expect(written.success, JSON.stringify(written)).toBe(true);
			revision += 1;
			const checked = (await kernelCall(page, 'app-check', { artifact: artifact.id })) as Result;
			expect(checked.success, JSON.stringify(checked)).toBe(true);
			const published = (await kernelCall(page, 'app-publish', {
				artifact: artifact.id,
				revision,
				changelog: heading,
			})) as Result;
			expect(published.success, JSON.stringify(published)).toBe(true);
		};
		const shows = async (heading: string) => {
			await expect.poll(() => viewHeadings(page, heading), POLL).toBe(1);
		};
		const open = async (instance: string) => {
			const opened = (await kernelCall(page, 'app-open', { instance })) as Result;
			expect(opened.success, JSON.stringify(opened)).toBe(true);
		};
		await publish('First');
		await open(artifact.instance);
		await shows('First');
		/** One control of the view on the page. */
		const inView = async (role: 'textbox' | 'button', name: string) => {
			const frames = page.frames().filter((frame) => frame.url().includes('/sandbox/renderer/'));
			for (const frame of frames) {
				const control = frame.getByRole(role, { name });
				if ((await control.count().catch(() => 0)) === 1) return control;
			}
			throw new Error(`No view with ${name}`);
		};
		const field = () => inView('textbox', 'Shelf');
		const bar = page.locator('loam-main loam-part-header[data-replaced]');
		await (await field()).fill('By the window');
		// While it is open: what its person typed stays, and they say when to open the other version.
		await publish('Second');
		await expect.poll(() => bar.count(), POLL).toBe(1);
		expect(await bar.locator('.title').textContent()).toContain(
			'Another version of Ledge was installed'
		);
		expect(await viewHeadings(page, 'First')).toBe(1);
		expect(await viewHeadings(page, 'Second')).toBe(0);
		expect(await (await field()).inputValue()).toBe('By the window');
		// The app's route moves its own header alone: the bar names no place.
		const instance = artifact.instance;
		await kernelCall(page, 'app-route-set', { instance, path: 'deep/er' });
		await expect.poll(() => page.url(), POLL).toContain('/deep/er');
		await surfacesIdle(page);
		expect(await bar.locator('violet-breadcrumb-item').count()).toBe(0);
		await bar.getByRole('button', { name: 'Open the installed version' }).click();
		await shows('Second');
		expect(await viewHeadings(page, 'First')).toBe(0);
		await expect.poll(() => bar.count(), POLL).toBe(0);

		// Another window's change leaves this page no version to open, so the bar offers a reload, once however often it hears.
		await page.evaluate(() => {
			const { kernel } = document.querySelector('loam-shell') as unknown as {
				kernel: { appPort(instance: string): unknown };
			};
			const own = Object.getOwnPropertyDescriptor(kernel, 'appPort');
			Object.defineProperty(kernel, 'appPort', {
				configurable: true,
				value() {
					throw new Error('Replaced in another window');
				},
			});
			(window as unknown as { back(): void }).back = () => {
				if (own) Object.defineProperty(kernel, 'appPort', own);
			};
		});
		// The first this page hears of it is a call of the view's that is refused.
		await (await inView('button', 'Ask')).click();
		await expect.poll(() => bar.count(), POLL).toBe(1);
		await kernelCall(page, 'shell-info-get');
		expect(await bar.locator('.title').textContent()).toContain('changed in another window');
		expect(await bar.getByRole('button', { name: 'Reload' }).count()).toBe(1);
		expect(await viewHeadings(page, 'Second')).toBe(1);
		await page.evaluate(() => (window as unknown as { back(): void }).back());

		// And while another app is open.
		await open('hello');
		await publish('Third');
		await open(artifact.instance);
		await shows('Third');
		const revoke = async (version: number) => {
			const revoked = (await kernelCall(page, 'app-revoke-self', {
				artifact: artifact.id,
				version,
				reason: 'Wrong heading.',
			})) as Result;
			expect(revoked.success, JSON.stringify(revoked)).toBe(true);
		};
		// Replaced and still showing, then revoked: it goes with its bar, and the one installed opens.
		await publish('Fourth');
		await expect.poll(() => bar.count(), POLL).toBe(1);
		await revoke(3);
		await shows('Fourth');
		expect(await viewHeadings(page, 'Third')).toBe(0);
		expect(await bar.count()).toBe(0);
		await revoke(4);
		await expect.poll(() => viewHeadings(page, 'Fourth'), POLL).toBe(0);
		await expect.poll(() => page.locator('loam-main').getAttribute('data-app'), POLL).toBe(null);
		expect(errors).toEqual([]);
		await page.context().close();
	}, 180_000);

	/** An app with one command and no view, or its starter's, published again and again in `page`. */
	const cupboard = async (page: Page) => {
		const created = (await kernelCall(page, 'app-create', { title: 'Cupboard' })) as Result;
		expect(created.success, JSON.stringify(created)).toBe(true);
		const { id, instance, files } = (created.data as Record<string, unknown>).artifact as {
			id: string;
			instance: string;
			files: Record<string, string>;
		};
		const whole = files['loam-app.toml'] as string;
		const at = whole.indexOf('[[ui.resources]]');
		expect(at).toBeGreaterThan(0);
		let revision = 1;
		let viewed = true;
		const publish = async (
			said: string,
			view: boolean,
			{ command = 'item-find', fields = ['shelf'], rule = '' } = {}
		) => {
			const properties = fields.map((field) => `${field} = { type = "string"${rule} }`).join(', ');
			for (const [name, input] of [
				[
					'app-draft-write',
					{
						artifact: id,
						expectedRevision: revision,
						files: {
							'loam-app.toml': `${view ? whole : whole.slice(0, at)}
[[commands]]
name = "${instance}-${command}"
title = "Find an item"
description = "Find an item on the shelves."
effects = ["inspect"]
input_schema = { type = "object", properties = { ${properties} }, required = ["${fields[0]}"], additionalProperties = false }
`,
							'src/handlers.js': `import { serveWorkerHandlers } from '@lushly-dev/loam-sdk/remote';

serveWorkerHandlers({
	'${command}': (input) => ({ success: true, data: { found: \`${said} \${input.${fields[0]}}\` } }),
});
`,
							...(view
								? { 'src/view.js': files['src/view.js'] as string }
								: viewed && { 'src/view.js': null }),
						},
					},
				],
				['app-check', { artifact: id }],
				['app-publish', { artifact: id, revision: revision + 1, changelog: said }],
			] as const) {
				const result = (await kernelCall(page, name, input)) as Result;
				expect(result.success, `${name}: ${JSON.stringify(result)}`).toBe(true);
			}
			revision += 1;
			viewed = view;
			await surfacesIdle(page);
		};
		const bar = page.locator('loam-main loam-part-header[data-replaced]');
		const console = page.locator('loam-main loam-console');
		const shelf = console.locator('.fields').getByRole('textbox');
		const runs = async (said: string) => {
			await console.locator('violet-button.run').click();
			await expect.poll(() => console.locator('.output').textContent(), POLL).toContain(said);
		};
		return { instance, publish, bar, console, shelf, runs };
	};

	it('5.5 (D266): a console with nothing typed in it is made again as the version installed, and one with something typed keeps it, under the bar, and runs nothing', async () => {
		const { page, errors } = await openShell(browser, listed.origin);
		const { instance, publish, bar, console, shelf, runs } = await cupboard(page);
		await publish('First', false);
		expect(((await kernelCall(page, 'app-open', { instance })) as Result).success).toBe(true);
		await expect.poll(() => shelf.count(), POLL).toBe(1);
		// Looking for a command types nothing into its form.
		await console.getByRole('searchbox', { name: 'Filter commands' }).fill('find');
		await publish('Second', false, { fields: ['shelf', 'box'] });
		await expect.poll(() => shelf.count(), POLL).toBe(2);
		expect(await bar.count()).toBe(0);
		await shelf.first().fill('by the window');
		await runs('Second by the window');

		// The same form, and still another version's command: what it runs is refused, and never reaches that one.
		const typed = async () => {
			expect(await bar.count()).toBe(1);
			expect(await bar.locator('.title').textContent()).toBe(
				'Another version of Cupboard was installed, so this one can no longer save. Copy anything you typed before you open it.'
			);
			expect(await shelf.count()).toBe(2);
			expect(await shelf.first().inputValue()).toBe('by the window');
			await runs('Another version of this app was installed, so nothing ran');
			const answered = await console.locator('.output').textContent();
			expect(answered).toContain('choose "Open the installed version" above');
			expect(answered).not.toContain('by the window');
			expect(await console.locator('.action-status').textContent()).toBe('');
		};
		await publish('Third', false, { fields: ['shelf', 'box'] });
		await expect.poll(() => bar.count(), POLL).toBe(1);
		await typed();
		// One that has a view changes nothing of that: one bar, whose button opens the last.
		await publish('Fourth', true);
		await typed();
		const view = page.locator('loam-main loam-view-frame');
		await bar.getByRole('button', { name: 'Open the installed version' }).click();
		await expect.poll(() => view.count(), POLL).toBe(1);
		expect(await console.count()).toBe(0);
		expect(await bar.count()).toBe(0);

		// Its view stays, as a console with something typed does, or with an earlier input loaded into its form.
		const openInstalled = async () => {
			await expect.poll(() => bar.count(), POLL).toBe(1);
			await bar.getByRole('button', { name: 'Open the installed version' }).click();
			await expect.poll(() => shelf.count(), POLL).toBe(1);
			expect(await bar.count()).toBe(0);
		};
		await publish('Fifth', false);
		await openInstalled();
		await console.evaluate(
			(element, command) =>
				(element as unknown as { loadHistoryIntoForm(entry: object): void }).loadHistoryIntoForm({
					command,
					input: { shelf: 'in the hall' },
				}),
			`${instance}-item-find`
		);
		await expect.poll(() => shelf.inputValue(), POLL).toBe('in the hall');
		await publish('Sixth', false);
		await expect.poll(() => bar.count(), POLL).toBe(1);
		expect(await shelf.inputValue()).toBe('in the hall');
		await openInstalled();
		expect(await shelf.inputValue()).toBe('');
		// Untouched, it gives way at once to one with a view.
		await publish('Seventh', true);
		await expect.poll(() => view.count(), POLL).toBe(1);
		expect(await console.count()).toBe(0);
		expect(await bar.count()).toBe(0);
		expect(errors).toEqual([]);
		await page.context().close();
	}, 180_000);

	it("7.2: only the person's press runs a draft; Check and Preview keep focus, the tabs follow APG's keys, and opening another app ends the preview", async () => {
		const { page, errors } = await openShell(browser, site.origin);
		const make = async (title: string) => {
			const created = (await kernelCall(page, 'app-create', { title })) as Result;
			expect(created.success, JSON.stringify(created)).toBe(true);
			return created.data?.artifact as {
				id: string;
				instance: string;
				files: Record<string, string>;
			};
		};
		const larder = await make('Larder');
		const cellar = await make('Cellar');
		const written = (await kernelCall(page, 'app-draft-write', {
			artifact: larder.id,
			expectedRevision: 1,
			files: {
				'loam-app.toml': `${larder.files['loam-app.toml']}${command(larder.instance)}`,
				'src/handlers.js': HANDLERS,
			},
		})) as Result;
		expect(written.success, JSON.stringify(written)).toBe(true);
		const name = `${larder.instance}-item-count`;
		const runs = async () => ((await previewCall(page, name)) as Result).success;
		await countPreviews(page);

		// The unchecked Cellar: its held-back Preview, pressed from the keyboard, opens nothing.
		expect(
			((await kernelCall(page, 'section-open', { section: 'builder', path: cellar.id })) as Result)
				.success
		).toBe(true);
		await expect
			.poll(() => builder(page).getByRole('heading', { name: 'Cellar', level: 2 }).count(), POLL)
			.toBe(1);
		const run = builder(page).locator('#builder-do-run');
		expect(await run.getAttribute('aria-disabled')).toBe('true');
		await run.focus();
		await page.keyboard.press('Enter');
		expect(await previews(page)).toBe(0);

		// Larder, checked from the keyboard: focus stays on Check while the stage is drawn again.
		expect(
			((await kernelCall(page, 'section-open', { section: 'builder', path: larder.id })) as Result)
				.success
		).toBe(true);
		await expect
			.poll(() => builder(page).getByRole('heading', { name: 'Larder', level: 2 }).count(), POLL)
			.toBe(1);
		await builder(page).locator('#builder-do-check').focus();
		await page.keyboard.press('Enter');
		await expect
			.poll(() => builder(page).getByText('Revision 2 passed its check').count(), POLL)
			.toBe(1);
		expect((await focused(page)).label).toBe('Check');
		await expect.poll(() => run.getAttribute('aria-disabled'), POLL).toBe(null);

		// A script's `click()` is not the person's confirmation (3.7): nothing runs.
		await page.evaluate(() =>
			(
				document
					.querySelector('loam-main loam-builder')
					?.shadowRoot?.querySelector('#builder-do-run') as HTMLButtonElement | null
			)?.click()
		);
		expect(await previews(page)).toBe(0);
		expect(await runs()).toBe(false);

		// The person's press runs it, and focus stays on the button, now Preview again. Pressed from Files, it shows
		// what it runs: the view (phase 8 Trial B).
		const tab = (label: string) => builder(page).getByRole('tab', { name: label });
		await tab('Files').click();
		await run.focus();
		await page.keyboard.press('Enter');
		await expect
			.poll(() => builder(page).getByRole('status').first().textContent(), POLL)
			.toMatch(/^Running revision 2\b/);
		expect(await previews(page)).toBe(1);
		expect(await runs()).toBe(true);
		await expect.poll(async () => (await focused(page)).label, POLL).toBe('Preview again');
		expect(await tab('View').getAttribute('aria-selected')).toBe('true');

		// The tabs: arrows wrap, Home and End go to the ends, and each selects as it moves.
		await tab('Console').click();
		for (const [key, label] of [
			['ArrowRight', 'View'],
			['End', 'Export'],
			['ArrowRight', 'Console'],
			['ArrowLeft', 'Export'],
			['Home', 'Console'],
		]) {
			await page.keyboard.press(key as string);
			await expect
				.poll(() => tab(label as string).getAttribute('aria-selected'), POLL)
				.toBe('true');
			expect((await focused(page)).label).toBe(label);
		}

		// Opening another app ends the running preview (7.2).
		await builder(page)
			.getByRole('button', { name: /^Cellar/ })
			.click();
		await expect
			.poll(() => builder(page).getByRole('heading', { name: 'Cellar', level: 2 }).count(), POLL)
			.toBe(1);
		await expect.poll(runs, POLL).toBe(false);

		// An agent's preview, which is no mutation, replaces the person's: the stage lets its run go and says so (7.2).
		expect(
			((await kernelCall(page, 'section-open', { section: 'builder', path: larder.id })) as Result)
				.success
		).toBe(true);
		await expect.poll(() => run.getAttribute('aria-disabled'), POLL).toBe(null);
		await run.focus();
		await page.keyboard.press('Enter');
		await expect.poll(runs, POLL).toBe(true);
		const agent = (await agentCall(page, 'app-preview', {
			artifact: larder.id,
			revision: 2,
		})) as Result;
		expect(agent.success, JSON.stringify(agent)).toBe(true);
		await expect
			.poll(() => builder(page).getByRole('status').first().textContent(), POLL)
			.toBe(
				'This preview ended or was opened again without your confirmation. Preview it to try it.'
			);
		expect(await previewState(page, larder.id)).toBe('APP_PREVIEW_UNCONFIRMED');
		// Leaving the builder ends the agent's preview as well as the person's.
		expect(((await kernelCall(page, 'section-open', { section: 'inbox' })) as Result).success).toBe(
			true
		);
		await expect.poll(() => previewState(page, larder.id), POLL).toBe('APP_NOT_READY');
		expect(errors).toEqual([]);
	}, 180_000);

	it('11.1: an Export tab whose chunk does not load says so in its panel, and loads when the person comes back to it', async () => {
		const { page, errors } = await openShell(browser, listed.origin);
		const created = (await kernelCall(page, 'app-create', { title: 'Pantry shelf' })) as Result;
		expect(created.success, JSON.stringify(created)).toBe(true);
		const artifact = created.data?.artifact as { id: string };
		expect(
			(
				(await kernelCall(page, 'section-open', {
					section: 'builder',
					path: artifact.id,
				})) as Result
			).success
		).toBe(true);
		await expect
			.poll(
				() => builder(page).getByRole('heading', { name: 'Pantry shelf', level: 2 }).count(),
				POLL
			)
			.toBe(1);

		const chunk = /\/assets\/stage-export-[^/]+\.js$/;
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		await page.route(chunk, async (route) => {
			await held;
			await route.abort();
		});
		const panel = builder(page).getByRole('tabpanel');
		const status = () => builder(page).getByRole('status').first().textContent();
		const failure = 'Export could not load. Reload to try again.';

		// The load fails after the person has moved to Files: the status says so. (The Files panel draws no note, so
		// this does not show the note kept to the Export tab; a running console's "Opening…" is the slot that would.)
		await builder(page).getByRole('tab', { name: 'Export' }).click();
		await expect.poll(() => panel.textContent(), POLL).toBe('Loading…');
		await builder(page).getByRole('tab', { name: 'Files' }).click();
		await expect.poll(() => panel.getAttribute('aria-labelledby'), POLL).toBe('builder-tab-files');
		const files = await panel.textContent();
		release();
		await expect.poll(status, POLL).toBe(failure);
		expect(await panel.textContent()).toBe(files);

		// On the Export tab, the failure is drawn in place of "Loading…".
		await builder(page).getByRole('tab', { name: 'Export' }).click();
		await expect.poll(() => panel.textContent(), POLL).toBe(failure);
		expect(errors.length).toBeGreaterThan(0);
		errors.length = 0;

		// Coming back to the tab forgets the failed load and tries again.
		await page.unroute(chunk);
		await builder(page).getByRole('tab', { name: 'Files' }).click();
		await builder(page).getByRole('tab', { name: 'Export' }).click();
		await expect
			.poll(() => builder(page).getByRole('button', { name: 'Download .zip' }).count(), POLL)
			.toBe(1);
		expect(await panel.textContent()).not.toContain('could not load');
		expect(errors).toEqual([]);
	});

	it("phase 8's Trial B: Publish opens a form on the changelog, refuses an empty one in words, and publishes the checked revision to the person", async () => {
		// Publishing installs the version, which needs the shell's app runtime: a deployment that lists an app (step 8).
		const { page, errors } = await openShell(browser, listed.origin);
		const created = (await kernelCall(page, 'app-create', { title: 'Pantry shelf' })) as Result;
		expect(created.success, JSON.stringify(created)).toBe(true);
		const artifact = created.data?.artifact as {
			id: string;
			instance: string;
			files: Record<string, string>;
		};
		const opened = (await kernelCall(page, 'section-open', {
			section: 'builder',
			path: artifact.id,
		})) as Result;
		expect(opened.success, JSON.stringify(opened)).toBe(true);
		const publish = builder(page).getByRole('button', { name: 'Publish', exact: true });
		// Not checked: Publish says why it cannot, as Preview does, and opens nothing.
		await expect.poll(() => publish.getAttribute('aria-disabled'), POLL).toBe('true');
		const written = (await kernelCall(page, 'app-draft-write', {
			artifact: artifact.id,
			expectedRevision: 1,
			files: {
				'loam-app.toml': `${artifact.files['loam-app.toml']}${command(artifact.instance)}`,
				'src/handlers.js': HANDLERS,
			},
		})) as Result;
		expect(written.success, JSON.stringify(written)).toBe(true);
		expect(
			((await kernelCall(page, 'app-check', { artifact: artifact.id })) as Result).success
		).toBe(true);
		await expect.poll(() => publish.getAttribute('aria-disabled'), POLL).toBe(null);
		expect(await publish.getAttribute('aria-expanded')).toBe('false');

		// The press opens the form, focus on its changelog.
		await publish.click();
		await expect.poll(() => publish.getAttribute('aria-expanded'), POLL).toBe('true');
		const changelog = builder(page).getByLabel('Changelog');
		await expect
			.poll(
				() =>
					changelog.evaluate(
						(field) => (field.getRootNode() as ShadowRoot).activeElement === field
					),
				POLL
			)
			.toBe(true);

		// An empty changelog is refused in words, on the field, and nothing is published.
		await builder(page).getByRole('button', { name: 'Publish version' }).click();
		await expect
			.poll(() => builder(page).getByRole('status').first().textContent(), POLL)
			.toBe('Write what changed in this version');
		expect(await changelog.getAttribute('aria-invalid')).toBe('true');

		await changelog.fill('First shelf');
		// Two submits at once, as a double press makes them: one version, not two.
		await builder(page)
			.locator('#builder-publish')
			.evaluate((form) => {
				(form as HTMLFormElement).requestSubmit();
				(form as HTMLFormElement).requestSubmit();
			});
		await expect
			.poll(() => builder(page).getByRole('status').first().textContent(), POLL)
			.toBe('Published version 1 to you');
		const versions = (await kernelCall(page, 'app-version-list', {
			artifact: artifact.id,
		})) as Result;
		expect(
			((versions.data?.versions ?? []) as Array<{ version: number; changelog: string }>).map(
				(row) => [row.version, row.changelog]
			),
			JSON.stringify(versions)
		).toEqual([[1, 'First shelf']]);
		// The form closes, and focus goes back to Publish.
		await expect.poll(async () => (await focused(page)).label, POLL).toBe('Publish');
		expect(await publish.getAttribute('aria-expanded')).toBe('false');

		// A change of where it runs, which the stage warns of, goes with the press, so it is published at once (D266).
		const manifest = artifact.files['loam-app.toml'] as string;
		const bare = manifest.replace(/\[app\]\nscope_levels = .*\n/, '');
		expect(bare).not.toBe(manifest);
		for (const [name, input] of [
			['app-draft-write', { expectedRevision: 2, files: { 'loam-app.toml': bare } }],
			['app-check', {}],
		] as const)
			expect(
				((await kernelCall(page, name, { artifact: artifact.id, ...input })) as Result).success
			).toBe(true);
		await expect
			.poll(() => builder(page).getByText('This version does not run in projects').count(), POLL)
			.toBe(1);
		await publish.click();
		await changelog.fill('Out of the projects');
		await builder(page).getByRole('button', { name: 'Publish version' }).click();
		await expect
			.poll(() => builder(page).getByRole('status').first().textContent(), POLL)
			.toBe('Published version 2 to you');
		expect(errors).toEqual([]);
	}, 120_000);

	it("11.1, 11.3: Export downloads the draft or a version as a .zip of app-export's package, the newest version first, and Promotion steps opens it on promotion's steps", async () => {
		// Publishing installs the version, which needs the shell's app runtime: a deployment that lists an app (step 8).
		const { page, errors } = await openShell(browser, listed.origin);
		const created = (await kernelCall(page, 'app-create', { title: 'Pantry shelf' })) as Result;
		expect(created.success, JSON.stringify(created)).toBe(true);
		const artifact = created.data?.artifact as {
			id: string;
			instance: string;
			files: Record<string, string>;
		};
		const written = (await kernelCall(page, 'app-draft-write', {
			artifact: artifact.id,
			expectedRevision: 1,
			files: {
				'loam-app.toml': `${artifact.files['loam-app.toml']}${command(artifact.instance)}`,
				'src/handlers.js': HANDLERS,
			},
		})) as Result;
		expect(written.success, JSON.stringify(written)).toBe(true);
		expect(
			((await kernelCall(page, 'app-check', { artifact: artifact.id })) as Result).success
		).toBe(true);
		const published = (await kernelCall(page, 'app-publish', {
			artifact: artifact.id,
			revision: 2,
			changelog: '<b>First</b> shelf',
		})) as Result;
		expect(published.success, JSON.stringify(published)).toBe(true);
		// The draft moves on past version 1, so the two exports differ.
		const later = (await kernelCall(page, 'app-draft-write', {
			artifact: artifact.id,
			expectedRevision: 2,
			files: { 'README.md': '# Pantry shelf\n\nLater.\n' },
		})) as Result;
		expect(later.success, JSON.stringify(later)).toBe(true);
		expect(
			(
				(await kernelCall(page, 'section-open', {
					section: 'builder',
					path: artifact.id,
				})) as Result
			).success
		).toBe(true);
		await expect
			.poll(
				() => builder(page).getByRole('heading', { name: 'Pantry shelf', level: 2 }).count(),
				POLL
			)
			.toBe(1);

		// Promotion is not a command (11.3): "Promotion steps" opens Export, focus on its steps, and changes nothing.
		await countPreviews(page);
		await builder(page).getByRole('button', { name: 'Promotion steps' }).click();
		await expect
			.poll(
				() => builder(page).getByRole('tab', { name: 'Export' }).getAttribute('aria-selected'),
				POLL
			)
			.toBe('true');
		// The poll waits for the heading itself, not a name alone.
		await expect
			.poll(async () => {
				const at = await focused(page);
				return `${at.tag} ${at.label}`;
			}, POLL)
			.toBe('h3 Promote');
		expect(
			await builder(page).getByRole('listitem').filter({ hasText: 'runtime = "frame"' }).count()
		).toBe(1);
		expect(await previews(page)).toBe(0);

		// What to export: the draft, then each version newest first, a changelog as text (3.7).
		const from = builder(page).getByLabel('What to export');
		await expect
			.poll(() => from.locator('option').allTextContents(), POLL)
			.toEqual(['The draft, revision 3', 'Version 1: <b>First</b> shelf']);
		expect(await page.evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBe(
			undefined
		);
		expect(await axe(page)).toEqual([]);
		// A published version is what Export first offers (phase 8's Trial B); the draft stays a choice.
		expect(await from.inputValue()).toBe('1');

		// The draft's .zip: app-export's files under the app's folder.
		await from.selectOption('draft');
		const draft = (await kernelCall(page, 'app-export', { artifact: artifact.id })) as Result;
		expect(draft.success, JSON.stringify(draft)).toBe(true);
		const press = async () => {
			const [download] = await Promise.all([
				page.waitForEvent('download', POLL),
				builder(page).getByRole('button', { name: 'Download .zip' }).click(),
			]);
			return {
				name: download.suggestedFilename(),
				files: unzipStored(await readFile((await download.path()) as string)),
			};
		};
		const zipped = await press();
		expect(zipped.name).toBe(`${artifact.instance}-draft-r3.zip`);
		const under = (files: Record<string, string>) =>
			Object.fromEntries(
				Object.entries(files).map(([path, text]) => [`${artifact.instance}/${path}`, text])
			);
		expect(zipped.files).toEqual(under(draft.data?.files as Record<string, string>));
		expect(zipped.files[`${artifact.instance}/README.md`]).toContain('Later.');
		await expect
			.poll(() => builder(page).getByRole('status').first().textContent(), POLL)
			.toBe(`Downloaded ${artifact.instance}-draft-r3.zip`);
		// Focus stays on the button while the tab is drawn again.
		expect((await focused(page)).label).toBe('Download .zip');

		// Version 1's .zip: the files it was published with, not the draft's.
		await from.selectOption('1');
		const version = (await kernelCall(page, 'app-export', {
			artifact: artifact.id,
			version: 1,
		})) as Result;
		expect(version.success, JSON.stringify(version)).toBe(true);
		const zippedVersion = await press();
		expect(zippedVersion.name).toBe(`${artifact.instance}-v1.zip`);
		expect(zippedVersion.files).toEqual(under(version.data?.files as Record<string, string>));
		expect(zippedVersion.files[`${artifact.instance}/README.md`] ?? '').not.toContain('Later.');

		expect(errors).toEqual([]);
	}, 180_000);

	it('11.1: Preview from the Export tab leaves Export and its panel as they are; the console opens in its own tab', async () => {
		const { page, errors } = await openShell(browser, site.origin);
		const created = (await kernelCall(page, 'app-create', { title: 'Pantry shelf' })) as Result;
		expect(created.success, JSON.stringify(created)).toBe(true);
		const artifact = created.data?.artifact as {
			id: string;
			instance: string;
			files: Record<string, string>;
		};
		const written = (await kernelCall(page, 'app-draft-write', {
			artifact: artifact.id,
			expectedRevision: 1,
			files: {
				'loam-app.toml': `${artifact.files['loam-app.toml']}${command(artifact.instance)}`,
				'src/handlers.js': HANDLERS,
			},
		})) as Result;
		expect(written.success, JSON.stringify(written)).toBe(true);
		expect(
			((await kernelCall(page, 'app-check', { artifact: artifact.id })) as Result).success
		).toBe(true);
		expect(
			(
				(await kernelCall(page, 'section-open', {
					section: 'builder',
					path: artifact.id,
				})) as Result
			).success
		).toBe(true);
		await builder(page).getByRole('tab', { name: 'Export' }).click();
		await expect
			.poll(() => builder(page).getByRole('button', { name: 'Download .zip' }).count(), POLL)
			.toBe(1);

		// A preview shows only in Console or View.
		const run = builder(page).locator('#builder-do-run');
		await expect.poll(() => run.getAttribute('aria-disabled'), POLL).toBe(null);
		await run.click();
		await expect
			.poll(() => builder(page).getByRole('status').first().textContent(), POLL)
			.toMatch(/^Running revision 2\b/);
		expect(
			await builder(page).getByRole('tab', { name: 'Export' }).getAttribute('aria-selected')
		).toBe('true');
		expect(await builder(page).getByRole('button', { name: 'Download .zip' }).count()).toBe(1);
		expect(
			await builder(page).getByRole('region', { name: 'Console of Pantry shelf' }).count()
		).toBe(0);
		await builder(page).getByRole('tab', { name: 'Console' }).click();
		await expect
			.poll(
				() => builder(page).getByRole('region', { name: 'Console of Pantry shelf' }).count(),
				POLL
			)
			.toBe(1);
		expect(errors).toEqual([]);
	}, 180_000);

	it("phase 8's Trial B: the stage shows the artifact's id, and Ask the copilot opens the copilot's panel with focus in its message field", async () => {
		const { page, errors } = await openShell(browser, copilot.origin);
		const created = (await kernelCall(page, 'app-create', { title: 'Seed tray' })) as Result;
		expect(created.success, JSON.stringify(created)).toBe(true);
		const artifact = created.data?.artifact as { id: string; files: Record<string, string> };
		expect(
			(
				(await kernelCall(page, 'section-open', {
					section: 'builder',
					path: artifact.id,
				})) as Result
			).success
		).toBe(true);
		await expect
			.poll(() => builder(page).getByRole('heading', { name: 'Seed tray', level: 2 }).count(), POLL)
			.toBe(1);
		// The id `app-publish` and the other artifact commands take, as text on the stage.
		expect(await builder(page).getByText(artifact.id, { exact: false }).count()).toBe(1);
		// The stage's head is drawn again on each read; focus on Ask the copilot stays there across one.
		const ask = builder(page).getByRole('button', { name: 'Ask the copilot' });
		await ask.focus();
		const written = (await kernelCall(page, 'app-draft-write', {
			artifact: artifact.id,
			expectedRevision: 1,
			files: { 'loam-app.toml': `${artifact.files['loam-app.toml']}\n` },
		})) as Result;
		expect(written.success, JSON.stringify(written)).toBe(true);
		await expect
			.poll(() => builder(page).getByText('Revision 2', { exact: false }).count(), POLL)
			.toBeGreaterThan(0);
		expect((await focused(page)).label).toBe('Ask the copilot');
		// Files names the way to change one: the copilot, by its button.
		await builder(page).getByRole('tab', { name: 'Files' }).click();
		await expect
			.poll(() => builder(page).getByText('press Ask the copilot', { exact: false }).count(), POLL)
			.toBe(1);

		await builder(page).getByRole('button', { name: 'Ask the copilot' }).click();
		await expect
			.poll(async () => {
				const at = await focused(page);
				return `${at.hosts.includes('loam-copilot-panel')} ${at.tag}`;
			}, POLL)
			.toBe('true textarea');
		// The panel's next message is the builder session's on the artifact shown (section 8).
		expect(
			await page.evaluate(
				() => (document.querySelector('loam-shell') as HTMLElement | null)?.dataset.builder
			)
		).toBe(artifact.id);
		expect(errors).toEqual([]);
	}, 120_000);

	/** A new artifact on the stage, in a window of `width`, and whether the copilot's message box has the keyboard. */
	async function asking(width: number) {
		const opened = await openShell(browser, copilot.origin, {
			viewport: { width, height: 844 },
			reducedMotion: 'reduce',
		});
		const { page } = opened;
		const created = (await kernelCall(page, 'app-create', { title: 'Seed tray' })) as Result;
		const artifact = created.data?.artifact as { id: string };
		await kernelCall(page, 'section-open', { section: 'builder', path: artifact.id });
		const inMessageBox = async () => {
			const at = await focused(page);
			return at.hosts.includes('loam-copilot-panel') && at.tag === 'textarea';
		};
		return {
			...opened,
			ask: builder(page).getByRole('button', { name: 'Ask the copilot' }),
			inMessageBox,
		};
	}

	it('Ask the copilot puts the keyboard in the message box in a compact window too (#5767)', async () => {
		const { page, errors, ask, inMessageBox } = await asking(390);
		await ask.click();
		await expect.poll(inMessageBox, POLL).toBe(true);
		// Closing the drawer gives focus back to the button, not to a field that went with it.
		await page.keyboard.press('Escape');
		await expect.poll(async () => (await focused(page)).label, POLL).toBe('Ask the copilot');
		expect(errors).toEqual([]);
	}, 120_000);

	it.each([390, 1280])(
		'Ask the copilot does so again once the pane was closed, in a window %i wide (#5767)',
		async (width) => {
			const { page, errors, ask, inMessageBox } = await asking(width);
			await ask.click();
			await expect.poll(inMessageBox, POLL).toBe(true);
			await page.locator('loam-agents button.close').click();
			await expect.poll(() => page.locator('loam-copilot-panel').isVisible(), POLL).toBe(false);
			await ask.click();
			await expect.poll(inMessageBox, POLL).toBe(true);
			expect(errors).toEqual([]);
		},
		120_000
	);
});
