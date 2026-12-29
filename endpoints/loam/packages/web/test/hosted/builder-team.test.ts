/**
 * P7-B1's, P7-B3's and P7-B4's hosted cases (phase 7 specification, 10.9 and section 19; steps 11 to 13): team
 * publication, install and revocation on the development
 * profile at `/loam/`, with the built shell in Chromium and Ada (an owner) and Bea (a member) signed in two browser
 * contexts. Bea offers a version from her builder's Export tab; Ada hears of it after her refresh, her approval view
 * shows the files against the last approved version, and she approves it; `loam.sqlite` holds the record; and no
 * entry of the team operations, in either browser's journal or the server's, holds the marker the version carries.
 * Then Ada installs an approved version from her Team view, after the grant review in the slot, runs one of its
 * commands, and Bea's copy does not see what Ada's wrote. Last, Ada revokes a version from her Team view: her install
 * stops at once, and Bea's own install of it runs until her browser's refresh, then stops.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type DevHost, startDevHost } from '@lushly-dev/loam-host/testing';
import { TEST_RATE_LIMIT } from '@lushly-dev/loam-identity/testing';
import type { Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	deploymentEntry,
	hostedProviderDeployment,
	kernelCall,
	launchForDevHost,
	openShell,
	packApp,
	type ShellPage,
} from '../browser/harness';

const BASE = '/loam/';
const PASSWORD = 'correct horse battery staple';
const MARKER = 'p7-team-marker';
/** The team operations whose entries must never hold a version's content (10.3's journals). */
const TEAM_OPERATIONS = new Set([
	'app-publish-team',
	'app-version-offer',
	'app-version-files',
	'app-publish-approve',
	'app-install',
]);

let host: DevHost;
let browser: Browser;
const opened: ShellPage[] = [];

beforeAll(async () => {
	host = await startDevHost({
		config: hostedProviderDeployment(
			['password'],
			// A listed app, so the shell loads the apps runtime a publish installs with (step 8); a view, so the host serves
			// the sandbox origin an installed worker app's handler frame opens on (step 12).
			deploymentEntry('hello', await packApp('hello', 'view'))
		),
		basePath: BASE,
		organization: { slug: 'acme', name: 'Acme' },
		people: [
			{
				email: 'ada@acme.example',
				name: 'Ada',
				role: 'owner',
				methods: ['password'],
				password: PASSWORD,
			},
			{
				email: 'bea@acme.example',
				name: 'Bea',
				role: 'member',
				methods: ['password'],
				password: PASSWORD,
			},
		],
		rateLimit: TEST_RATE_LIMIT,
	});
	browser = await launchForDevHost(host);
}, 120_000);
afterAll(async () => {
	await Promise.all(opened.splice(0).map((page) => page.context.close()));
	await browser?.close();
	await host?.close();
});

type Answer<T = unknown> = {
	success: boolean;
	data?: T;
	error?: { code: string; message?: string };
};

async function signedIn(email: string): Promise<ShellPage> {
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await openShell(browser, host.root, {}, context);
	opened.push(page);
	const answer = (await kernelCall(page.page, 'auth-sign-in', {
		method: 'credentials',
		email,
		password: PASSWORD,
	})) as Answer;
	expect(answer.success, JSON.stringify(answer.error)).toBe(true);
	return page;
}

const call = async <T = unknown>(page: ShellPage, name: string, input: unknown = {}) =>
	(await kernelCall(page.page, name, input)) as Answer<T>;

const must = async <T = unknown>(page: ShellPage, name: string, input: unknown = {}) => {
	const answer = await call<T>(page, name, input);
	expect(answer.success, `${name}: ${JSON.stringify(answer.error)}`).toBe(true);
	return answer.data as T;
};

/** The rows of one table of the server's store. */
const rows = <T>(table: string): T[] =>
	(
		host.db().loam.prepare('SELECT value FROM records WHERE tbl = ?').all(table) as Array<{
			value: string;
		}>
	).map((row) => JSON.parse(row.value) as T);

/** Each entry of a browser's journal, whole, as its text. */
const browserEntries = (page: ShellPage) =>
	page.page.evaluate(async () => {
		const shell = document.querySelector('loam-shell') as unknown as {
			journal: { read(): Promise<Array<Record<string, unknown>>> };
		};
		return (await shell.journal.read()).map((entry) => ({
			command: String(entry.command),
			text: JSON.stringify(entry),
		}));
	});

/** Each entry of the server's journal, whole, as its text. */
const serverEntries = () =>
	readFileSync(join(host.data, 'journal.jsonl'), 'utf8')
		.split('\n')
		.filter((line) => line.trim() !== '')
		.flatMap((line) => {
			try {
				return [{ command: String(JSON.parse(line).command), text: line }];
			} catch {
				return [];
			}
		});

/** Bea's checked draft, its next revision written with `files`, published to herself as its next version. */
async function publish(bea: ShellPage, artifact: string, files: Record<string, string | null>) {
	const read = await must<{ revision: number }>(bea, 'app-draft-read', { artifact });
	await must(bea, 'app-draft-write', { artifact, expectedRevision: read.revision, files });
	const checked = await must<{
		report: { ok: boolean; refusals: unknown[]; warnings: Array<{ code: string }> };
	}>(bea, 'app-check', { artifact });
	expect(checked.report.ok, JSON.stringify(checked.report.refusals)).toBe(true);
	return must<{ version: { version: number } }>(bea, 'app-publish', {
		artifact,
		revision: read.revision + 1,
		changelog: 'A list for the team.',
		// As the builder does: what the check she is shown warns of (D266).
		levelsChanged: checked.report.warnings.some((each) => each.code === 'APP_LEVELS_CHANGED'),
	});
}

describe('P7-B1: team publication on the hosted lane (10.9)', () => {
	it('Bea offers from her builder, Ada hears after her refresh, reviews the changes and approves', async () => {
		const ada = await signedIn('ada@acme.example');
		const bea = await signedIn('bea@acme.example');
		const adaId = (await must<{ id: string }>(ada, 'account-get')).id;

		// Bea's app, its marker in a source file and in a grant's reason; version 1 approved for the team first.
		const created = await must<{ artifact: { id: string; files: Record<string, string> } }>(
			bea,
			'app-create',
			{ title: 'Groceries', headless: true }
		);
		const artifact = created.artifact.id;
		const files = created.artifact.files;
		await publish(bea, artifact, {
			'loam-app.toml': `${files['loam-app.toml']}\n[[grants]]\nname = "store"\nreason = "Keeps the list. ${MARKER}"\n`,
			'src/handlers.js': `// ${MARKER}\n${files['src/handlers.js']}`,
		});
		expect(
			(
				await must<{ version: { approval: { state: string } } }>(bea, 'app-publish-team', {
					artifact,
					version: 1,
				})
			).version.approval.state
		).toBe('pending');
		await must(ada, 'app-publish-approve', { artifact, version: 1 });

		// Version 2 changes the README; Bea offers it from the stage's Export tab.
		await publish(bea, artifact, { 'README.md': '# Groceries\n\nWhat the team buys.\n' });
		await must(bea, 'section-open', { section: 'builder', path: artifact });
		const builder = bea.page.locator('loam-main loam-builder');
		await builder.locator('#builder-tab-export').click();
		await builder.locator('#builder-export-from').selectOption('2');
		await builder.locator('#builder-do-offer').click();
		await expect
			.poll(() =>
				rows<{ version: number; approval: { state: string } }>('app_team_version')
					.filter((row) => row.version === 2)
					.map((row) => row.approval.state)
			)
			.toEqual(['pending']);

		// Ada's notice comes with her refresh's settle (phase 3's 4.3; 10.5), naming the instance and version alone.
		await ada.page.evaluate(() => window.dispatchEvent(new Event('online')));
		await expect
			.poll(
				async () =>
					(
						(await call<{ notifications: Array<{ title: string }> }>(ada, 'notification-list', {}))
							.data?.notifications ?? []
					).map((notice) => notice.title),
				{ timeout: 15_000 }
			)
			.toContain("groceries version 2 waits for an owner's approval");

		// Her approval view: version 2's files against version 1's, then Approve.
		await must(ada, 'section-open', { section: 'builder', path: 'team' });
		const team = ada.page.locator('loam-main loam-builder');
		const key = `${artifact}/2`.replace(/[^a-z0-9]/gi, '-');
		await team.locator(`#team-review-${key}`).click();
		await expect
			.poll(() => team.locator('#team-review-heading').textContent())
			.toContain('Version 2');
		const changed = team.locator('ul[aria-label="Changed files"] > li');
		await expect.poll(() => changed.count()).toBe(1);
		expect(await changed.first().textContent()).toContain('README.md · changed');
		const diff = (await changed.first().locator('pre').textContent()) ?? '';
		expect(diff).toContain('+ What the team buys.');
		expect(diff).toMatch(/^- /m);
		await team.locator('#team-do-approve').click();

		// `loam.sqlite` holds the record, approved by Ada, of the digest Bea's version had.
		await expect
			.poll(() =>
				rows<{ version: number; approval: { state: string; by?: string } }>('app_team_version')
					.filter((row) => row.version === 2)
					.map((row) => [row.approval.state, row.approval.by])
			)
			.toEqual([['approved', adaId]]);
		const own = await must<{ versions: Array<{ version: number; digest: string }> }>(
			bea,
			'app-version-list',
			{ artifact }
		);
		const server = rows<{ version: number; digest: string }>('app_team_version');
		expect(server.find((row) => row.version === 2)?.digest).toBe(
			own.versions.find((row) => row.version === 2)?.digest
		);
		// Bea's artifact reads `team` once her copy settles.
		await bea.page.evaluate(() => window.dispatchEvent(new Event('online')));
		await expect
			.poll(
				async () =>
					(await call<{ artifact: { publication: string } }>(bea, 'app-artifact-get', { artifact }))
						.data?.artifact.publication,
				{ timeout: 15_000 }
			)
			.toBe('team');

		// No entry of the team operations, in either journal, holds the marker (`scanSecrets`'s way, 10.3).
		let scanned = 0;
		for (const entries of [await browserEntries(ada), await browserEntries(bea), serverEntries()])
			for (const entry of entries) {
				if (!TEAM_OPERATIONS.has(entry.command)) continue;
				scanned++;
				expect(entry.text, entry.command).not.toContain(MARKER);
			}
		expect(scanned).toBeGreaterThanOrEqual(6);
	}, 180_000);

	it('5.5 (D266): Ada’s open review is shown again, with its warning, when another version was approved since', async () => {
		const [ada, elsewhere] = [
			await signedIn('ada@acme.example'),
			await signedIn('ada@acme.example'),
		];
		const bea = await signedIn('bea@acme.example');
		const created = await must<{ artifact: { id: string; files: Record<string, string> } }>(
			bea,
			'app-create',
			{ title: 'Cellar', headless: true }
		);
		const artifact = created.artifact.id;
		const manifest = created.artifact.files['loam-app.toml'] as string;
		const bare = manifest.replace(/\[app\]\nscope_levels = .*\n/, '');
		expect(bare).not.toBe(manifest);
		// Versions 1 and 2 run in projects, and 3 does not.
		for (const [version, files] of [
			[1, { 'README.md': 'One.' }],
			[2, { 'README.md': 'Two.' }],
			[3, { 'loam-app.toml': bare }],
		] as const) {
			await publish(bea, artifact, files);
			await must(bea, 'app-publish-team', { artifact, version });
			if (version === 1) await must(ada, 'app-publish-approve', { artifact, version });
		}
		await ada.page.evaluate(() => window.dispatchEvent(new Event('online')));
		await must(ada, 'section-open', { section: 'builder', path: 'team' });
		const team = ada.page.locator('loam-main loam-builder');
		const reviewButton = `#team-review-${`${artifact}/2`.replace(/[^a-z0-9]/gi, '-')}`;
		const review = team.locator(reviewButton);
		await expect.poll(() => review.count(), { timeout: 15_000 }).toBe(1);
		await review.click();
		const heading = (text: string) => team.locator('.review h3', { hasText: text });
		await expect.poll(() => heading('Changes since version 1').count()).toBe(1);
		const warning = team.locator('.review .finding', { hasText: 'APP_LEVELS_CHANGED' });
		expect(await warning.count()).toBe(0);

		await must(elsewhere, 'app-publish-approve', { artifact, version: 3, baseline: 1 });
		await team.locator('#team-do-approve').click();
		await expect.poll(() => heading('Changes since version 3').count()).toBe(1);
		expect(await warning.count()).toBe(1);
		const said = team.locator('.team > .status');
		await expect.poll(() => said.textContent()).toContain('This version runs in projects too');
		expect(await said.textContent()).toMatch(/\. If that is right, approve it again\.$/);
		const state = () =>
			rows<{ artifact: string; version: number; approval: { state: string } }>('app_team_version')
				.filter((row) => row.artifact === artifact && row.version === 2)
				.map((row) => row.approval.state);
		expect(state()).toEqual(['pending']);

		// Out of date once more, and this time its files cannot be read: that is said, and the old review is gone. Her
		// account cannot be read either, as the list is drawn again.
		await must(elsewhere, 'app-revoke', { artifact, version: 3, reason: 'It left the projects.' });
		await ada.page.evaluate(() => {
			const { kernel } = document.querySelector('loam-shell') as unknown as {
				kernel: { call(name: string, ...rest: unknown[]): Promise<unknown> };
			};
			const own = Object.getOwnPropertyDescriptor(kernel, 'call');
			const call = kernel.call.bind(kernel);
			const page = window as unknown as { back(): void };
			Object.defineProperty(kernel, 'call', {
				configurable: true,
				value(name: string, ...rest: unknown[]) {
					if (name !== 'app-version-files' && name !== 'account-get') return call(name, ...rest);
					return Promise.resolve({
						success: false,
						error: {
							code: 'UNREACHABLE',
							message: 'The files did not arrive',
							suggestion: 'Try again',
						},
					});
				},
			});
			page.back = () => {
				if (own) Object.defineProperty(kernel, 'call', own);
				else delete (kernel as { call?: unknown }).call;
			};
		});
		await team.locator('#team-do-approve').click();
		await expect.poll(() => said.textContent()).toContain('The files did not arrive');
		expect(await said.textContent()).not.toContain('approve it again');
		expect(await team.locator('.review, #team-do-approve').count()).toBe(0);
		// Found and checked in one step: the list is drawn again as the settle lands, which replaces the button and keeps
		// the focus on it, so a button found first and asked after can be the one just replaced (#6409).
		const focused = () => team.locator(`${reviewButton}:focus`).count();
		expect(await focused()).toBe(1);
		// Drawn again with her account unread: she is an owner still, so the button and the focus on it stay.
		expect(
			await team
				.locator('.versions')
				.evaluateAll((lists) => lists.map((list) => list.classList.add('before')).length)
		).toBe(1);
		await must(ada, 'layout-set', { sidebar: { open: false } });
		await expect.poll(() => team.locator('.versions.before').count()).toBe(0);
		expect(await focused()).toBe(1);
		expect(state()).toEqual(['pending']);
		await ada.page.evaluate(() => (window as unknown as { back(): void }).back());
		await review.click();
		await expect.poll(() => heading('Changes since version 1').count()).toBe(1);
		await team.locator('#team-do-approve').click();
		await expect.poll(state).toEqual(['approved']);

		// Another person signs in on this page, and their account cannot be read: the view is a new one, with nothing of
		// Ada's in it, neither an owner's buttons nor the reason she was typing.
		const revoke = reviewButton.replace('review', 'revoke');
		await team.locator(revoke).click();
		await team.locator(revoke.replace('revoke', 'revoke-reason')).fill('Ada’s draft');
		await team
			.locator('section.team')
			.evaluateAll((views) => views.map((view) => view.classList.add('before')));
		expect(await team.locator('section.team.before').count()).toBe(1);
		await ada.page.evaluate(() => {
			const { kernel } = document.querySelector('loam-shell') as unknown as {
				kernel: { call(name: string, ...rest: unknown[]): Promise<unknown> };
			};
			const call = kernel.call.bind(kernel);
			Object.defineProperty(kernel, 'call', {
				configurable: true,
				value: (name: string, ...rest: unknown[]) =>
					name === 'account-get'
						? Promise.resolve({ success: false, error: { code: 'UNREACHABLE' } })
						: call(name, ...rest),
			});
		});
		await must(ada, 'auth-sign-in', {
			method: 'credentials',
			email: 'bea@acme.example',
			password: PASSWORD,
		});
		await expect.poll(() => team.locator('.versions > li').count()).toBeGreaterThan(0);
		expect(await team.locator('section.team.before, input[name="reason"]').count()).toBe(0);
		expect(await team.locator('[id^="team-revoke"], [id^="team-do-"]').count()).toBe(0);
	}, 180_000);
});

/** A note app's commands and handlers, over the starter files: its notes in the caller's own store (10.7). */
const NOTES_COMMANDS = `
[[grants]]
name = "store"
reason = "Keeps your notes. ${MARKER}"

[[commands]]
name = "pantry-note-add"
title = "Add a note"
description = "Add a note to the pantry."
effects = ["store-write"]
input_schema = { type = "object", properties = { text = { type = "string" } }, required = ["text"], additionalProperties = false }

[[commands]]
name = "pantry-note-list"
title = "List the notes"
description = "Read the pantry's notes."
effects = ["inspect"]
input_schema = { type = "object", properties = {}, additionalProperties = false }
`;
const NOTES_HANDLERS = `// ${MARKER}
import { serveWorkerHandlers } from '@lushly-dev/loam-sdk/remote';

serveWorkerHandlers({
	async 'note-add'(input, ctx) {
		const notes = (await ctx.store.get('notes')) ?? [];
		notes.push(input.text);
		await ctx.store.put('notes', notes);
		return { success: true, data: {} };
	},
	async 'note-list'(_input, ctx) {
		return { success: true, data: { notes: (await ctx.store.get('notes')) ?? [] } };
	},
});
`;

describe('P7-B3: a second person installs on the hosted lane (10.9)', () => {
	it('Ada installs Bea’s approved version from the Team view after the grant review, runs it, and Bea’s copy does not see her note', async () => {
		const ada = await signedIn('ada@acme.example');
		const bea = await signedIn('bea@acme.example');
		const created = await must<{ artifact: { id: string; files: Record<string, string> } }>(
			bea,
			'app-create',
			{ title: 'Pantry', headless: true }
		);
		const artifact = created.artifact.id;
		await publish(bea, artifact, {
			'loam-app.toml': `${created.artifact.files['loam-app.toml']}${NOTES_COMMANDS}`,
			'src/handlers.js': NOTES_HANDLERS,
		});
		await must(bea, 'app-publish-team', { artifact, version: 1 });
		await must(ada, 'app-publish-approve', { artifact, version: 1 });
		await must(bea, 'pantry-note-add', { text: 'Bea’s own' });

		// Ada's Install, on the approved version, asks in the slot with the files' grants and their reasons.
		await ada.page.evaluate(() => window.dispatchEvent(new Event('online')));
		await must(ada, 'section-open', { section: 'builder', path: 'team' });
		const team = ada.page.locator('loam-main loam-builder');
		const install = team.locator(`#team-install-${`${artifact}/1`.replace(/[^a-z0-9]/gi, '-')}`);
		await expect.poll(() => install.count(), { timeout: 15_000 }).toBe(1);
		await install.click();
		const slot = ada.page.locator('loam-modal dialog[open]');
		await expect.poll(() => slot.count(), { timeout: 15_000 }).toBe(1);
		const details = (await slot.locator('.details').textContent()) ?? '';
		expect(details).toContain('version: 1');
		expect(details).toContain('(written by others) grants.store: Keeps your notes.');
		await slot.locator('button', { hasText: 'Confirm' }).click();
		await expect
			.poll(async () => (await call(ada, 'pantry-note-list')).success, { timeout: 15_000 })
			.toBe(true);

		await must(ada, 'pantry-note-add', { text: 'Ada’s' });
		expect((await must<{ notes: string[] }>(ada, 'pantry-note-list')).notes).toEqual(['Ada’s']);
		expect((await must<{ notes: string[] }>(bea, 'pantry-note-list')).notes).toEqual(['Bea’s own']);
		// No entry of the install, its review or the overlays the shell listed while it was open, in either journal,
		// holds the marker (10.3).
		const review = new Set(['prompt-settle', 'overlay-list']);
		let scanned = 0;
		for (const entries of [await browserEntries(ada), serverEntries()])
			for (const entry of entries)
				if (TEAM_OPERATIONS.has(entry.command) || review.has(entry.command)) {
					scanned++;
					expect(entry.text, entry.command).not.toContain(MARKER);
				}
		expect(scanned).toBeGreaterThanOrEqual(3);
	}, 180_000);
});

describe('P7-B4: revocation on the hosted lane (10.9)', () => {
	it('Ada revokes from the Team view: her install stops at once, and Bea’s second browser context stops at its refresh', async () => {
		const ada = await signedIn('ada@acme.example');
		const bea = await signedIn('bea@acme.example');
		// An app of its own, so its instance is not the earlier cases' (D209's claim).
		const created = await must<{ artifact: { id: string; files: Record<string, string> } }>(
			bea,
			'app-create',
			{ title: 'Larder', headless: true }
		);
		const artifact = created.artifact.id;
		await publish(bea, artifact, {
			'loam-app.toml': `${created.artifact.files['loam-app.toml']}${NOTES_COMMANDS.replaceAll('pantry', 'larder')}`,
			'src/handlers.js': NOTES_HANDLERS,
		});
		await must(bea, 'app-publish-team', { artifact, version: 1 });
		await must(ada, 'app-publish-approve', { artifact, version: 1 });
		await must(bea, 'larder-note-add', { text: 'Bea’s own' });

		// Ada installs it from the Team view, after the grant review.
		await ada.page.evaluate(() => window.dispatchEvent(new Event('online')));
		await must(ada, 'section-open', { section: 'builder', path: 'team' });
		const team = ada.page.locator('loam-main loam-builder');
		const key = `${artifact}/1`.replace(/[^a-z0-9]/gi, '-');
		const install = team.locator(`#team-install-${key}`);
		await expect.poll(() => install.count(), { timeout: 15_000 }).toBe(1);
		await install.click();
		const slot = ada.page.locator('loam-modal dialog[open]');
		await expect.poll(() => slot.count(), { timeout: 15_000 }).toBe(1);
		await slot.locator('button', { hasText: 'Confirm' }).click();
		await expect
			.poll(async () => (await call(ada, 'larder-note-list')).success, { timeout: 15_000 })
			.toBe(true);

		// Revoke: a reason, then the confirmation that names what it stops.
		await team.locator(`#team-revoke-${key}`).click();
		await team.locator(`#team-revoke-reason-${key}`).fill('Wrong totals.');
		expect(await team.locator(`#team-revoke-note-${key}`).textContent()).toContain(
			'Every install of version 1 stops'
		);
		await team.locator(`#team-do-revoke-${key}`).click();
		await expect
			.poll(async () => (await call(ada, 'larder-note-list')).error?.code, { timeout: 15_000 })
			.toBe('APP_VERSION_REVOKED');
		expect(
			rows<{ artifact: string; version: number; revoked?: { reason: string } }>('app_team_version')
				.filter((row) => row.artifact === artifact)
				.map((row) => row.revoked?.reason)
		).toEqual(['Wrong totals.']);

		// Bea's browser has not heard until its refresh: her own install runs, then stops.
		expect((await call(bea, 'larder-note-list')).success).toBe(true);
		await bea.page.evaluate(() => window.dispatchEvent(new Event('online')));
		await expect
			.poll(async () => (await call(bea, 'larder-note-list')).error?.code, { timeout: 15_000 })
			.toBe('APP_VERSION_REVOKED');
	}, 180_000);
});
