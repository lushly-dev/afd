/**
 * #3087: in a `provider` deployment each person has their own editor records, so a tab id names a different tab for
 * each. A tab an agent closed keeps its unsaved mark until the page's leaving editor saves and clears it (the documents
 * specification's Status deviation 16), and a change of person holds that mark with its person (phase 3, 4.5). The
 * clear the leave owes may come while the next person is signed in, whose tab of the same id shows another document:
 * the chrome keeps it, and it reaches the mark once its person is back. Through a test-only auth host: a real Better
 * Auth server behind the shell's own HTTPS origin, as `identity/` runs it.
 *
 * #3157: a leaving person's editors end at the change of person. Each waits for its person, its draft unsaved, so no
 * draft of one person is saved as another's, and it saves as them once they sign in again in the page.
 */

import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	agentCall,
	type DeploymentSite,
	deploymentEntry,
	journal,
	kernelCall,
	launchForDevHost,
	openShell,
	packApp,
	providerDeployment,
	serveDeployment,
	settle,
} from '../harness';
import { createNote, editorIdle, open, typeInto } from './support';

const PASSWORD = 'correct horse battery staple';

let browser: Browser;
let site: DeploymentSite;

beforeAll(async () => {
	site = await serveDeployment({
		config: providerDeployment(['password'], deploymentEntry('notes', await packApp('notes'))),
		authHost: {
			organization: { slug: 'acme', name: 'Acme' },
			methods: ['password'],
			people: [
				{ email: 'bea@example.com', name: 'Bea', role: 'owner', password: PASSWORD },
				{ email: 'olu@example.com', name: 'Olu', role: 'member', password: PASSWORD },
			],
		},
	});
	browser = await launchForDevHost({ spki: site.spki as string });
});

afterAll(async () => {
	await browser?.close();
	await site?.close();
});

async function signIn(page: Page, email: string): Promise<void> {
	const answer = (await kernelCall(page, 'auth-sign-in', {
		method: 'credentials',
		email,
		password: PASSWORD,
	})) as { success: boolean; error?: unknown };
	expect(answer.success, JSON.stringify(answer.error)).toBe(true);
	await page.waitForFunction(
		() => (document.querySelector('loam-shell') as unknown as { account: string }).account !== ''
	);
	await settle(page);
	await editorIdle(page);
}

async function signOut(page: Page): Promise<void> {
	await kernelCall(page, 'auth-sign-out');
	await page.waitForFunction(
		() => (document.querySelector('loam-shell') as unknown as { account: string }).account === ''
	);
	// Signed out, a `provider` deployment's records are no one's to read: the editor's checks wait for the sign-in.
	await settle(page);
}

type HeldSaves = Window & { released?: Array<() => void> };

/** Hold every later save of `tab`'s frame, autosave's too, until {@link releaseSaves} lets them write. */
async function holdSaves(page: Page, tab: string): Promise<void> {
	await page.evaluate((tab) => {
		const shell = document.querySelector('loam-shell') as unknown as {
			editor: { lifecycle: [unknown, Map<string, { save(): Promise<void> }>] };
		};
		const frame = shell.editor.lifecycle[1].get(tab);
		if (!frame) throw new Error(`No frame for ${tab}`);
		const held = window as HeldSaves;
		held.released ??= [];
		frame.save = () => new Promise<void>((resolve) => held.released?.push(resolve));
	}, tab);
}

const releaseSaves = (page: Page) =>
	page.evaluate(() => {
		const held = window as HeldSaves;
		for (const resolve of held.released?.splice(0) ?? []) resolve();
	});

/** Whether the controller holds no frame for `tab` that is shown or parked, as once its tab closed. */
const frameGone = (page: Page, tab: string) =>
	page.waitForFunction((tab) => {
		const shell = document.querySelector('loam-shell') as unknown as {
			editor: { lifecycle: [unknown, Map<string, unknown>] };
		};
		return !shell.editor.lifecycle[1].has(tab);
	}, tab);

const tabsOf = async (page: Page) =>
	(
		(await kernelCall(page, 'editor-get')) as {
			data?: { groups: Array<{ tabs: Array<{ id: string; document: string; dirty: boolean }> }> };
		}
	).data?.groups.flatMap((group) => group.tabs) ?? [];

describe('P3-E4: in `provider` mode, a closed tab’s mark waits for its person (#3087)', () => {
	it.each<[string, 'closes' | 'leaves the scope', boolean]>([
		['another document', 'closes', false],
		['the same document', 'closes', true],
		['the same document', 'leaves the scope', true],
	])(
		"P3-E4: Bea's closed tab, whose leave saves while Olu's own tab of the same id shows %s, has no mark when she is back (Olu %s)",
		async (_, how, same) => {
			const first = await openShell(browser, site.root);
			await signIn(first.page, 'bea@example.com');
			// A shell that booted signed in, so its app surfaces load at boot, as a returning person's do.
			await first.page.close();
			const opened = await openShell(browser, site.root, {}, first.context);
			const { page } = opened;
			await editorIdle(page);
			const alpha = await createNote(page, 'Alpha');
			await open(page, alpha);
			const [bea] = await tabsOf(page);
			expect(bea?.document).toBe(alpha);
			await holdSaves(page, bea?.id as string);
			await typeInto(page, bea?.id as string, 'Draft');
			await editorIdle(page);
			// An agent's close keeps Bea's mark until the leave's save lands.
			await agentCall(page, 'editor-close', { tab: bea?.id, discard: true });
			await frameGone(page, bea?.id as string);
			await signOut(page);
			await signIn(page, 'olu@example.com');
			const beta = same ? alpha : await createNote(page, 'Beta');
			await open(page, beta);
			const [olu] = await tabsOf(page);
			expect(olu?.id).toBe(bea?.id);
			// Bea's leave saves now, while Olu's tab of the same id, another document, shows: its clear is owed to Bea.
			await releaseSaves(page);
			await editorIdle(page);
			expect((await tabsOf(page)).map((tab) => [tab.id, tab.document, tab.dirty])).toEqual([
				[olu?.id, beta, false],
			]);
			// No editor of Olu's for that tab is left to leave when Bea is back, and clear a mark of that id for her. Leaving
			// the scope, his editor leaves while he is still signed in, and its owed clear is still Bea's.
			if (how === 'closes') await kernelCall(page, 'editor-close', { tab: olu?.id });
			else {
				await kernelCall(page, 'project-create', { name: 'Elsewhere' });
				await kernelCall(page, 'scope-set', { project: 'elsewhere' });
			}
			await frameGone(page, olu?.id as string);
			await editorIdle(page);
			await signOut(page);
			await signIn(page, 'bea@example.com');
			await editorIdle(page);
			const trash = (await agentCall(page, 'document-trash', { document: alpha })) as {
				success: boolean;
				error?: { code: string };
			};
			expect(trash.error).toBeUndefined();
			expect(trash.success).toBe(true);
			await opened.context.close();
		},
		120_000
	);
});

describe('P3-E4: in `provider` mode, a leaving person’s editors end at the change of person (#3157)', () => {
	it("P3-E4: Bea's unsaved draft is never saved as Olu, marks none of his tabs, and saves as Bea when she is back", async () => {
		const first = await openShell(browser, site.root);
		await signIn(first.page, 'bea@example.com');
		await first.page.close();
		const opened = await openShell(browser, site.root, {}, first.context);
		const { page } = opened;
		await editorIdle(page);
		const alpha = await createNote(page, 'Alpha');
		await open(page, alpha);
		const [bea] = await tabsOf(page);
		const from = (await journal(page)).length;
		// Typed, and signed out before its autosave.
		await typeInto(page, bea?.id as string, 'Draft');
		await signOut(page);
		await signIn(page, 'olu@example.com');
		await open(page, alpha);
		await editorIdle(page);
		const [olu] = await tabsOf(page);
		expect([olu?.id, olu?.document, olu?.dirty]).toEqual([bea?.id, alpha, false]);
		const saves = async () =>
			(await journal(page))
				.slice(from)
				.filter((entry) => entry.command === 'notes-content-set')
				.map((entry) => [
					entry.actor?.label,
					entry.success,
					(entry.input as { text?: string }).text,
				]);
		expect(await saves()).toEqual([]);
		// The editor Olu sees is his, of the saved note: Bea's draft is off the page.
		await expect
			.poll(() =>
				page.locator(`loam-editor-frame[data-tab="${olu?.id}"]:not([hidden]) textarea`).inputValue()
			)
			.toBe('');
		await signOut(page);
		await signIn(page, 'bea@example.com');
		await editorIdle(page);
		expect(await saves()).toEqual([['Bea', true, 'Draft']]);
		expect((await tabsOf(page)).map((tab) => [tab.id, tab.document, tab.dirty])).toEqual([
			[bea?.id, alpha, false],
		]);
		const trash = (await agentCall(page, 'document-trash', { document: alpha })) as {
			success: boolean;
			error?: { code: string };
		};
		expect(trash.error).toBeUndefined();
		await opened.context.close();
	}, 120_000);

	it("P3-E4: Bea's leave whose save was under way at her sign-out is refused while Olu is signed in, and saves as Bea when she is back", async () => {
		const first = await openShell(browser, site.root);
		await signIn(first.page, 'bea@example.com');
		await first.page.close();
		const opened = await openShell(browser, site.root, {}, first.context);
		const { page } = opened;
		await editorIdle(page);
		const alpha = await createNote(page, 'Alpha');
		await open(page, alpha);
		const [bea] = await tabsOf(page);
		// Its first save is held, then sent for real; any later one is sent at once.
		await page.evaluate((tab) => {
			const shell = document.querySelector('loam-shell') as unknown as {
				editor: { lifecycle: [unknown, Map<string, { save(): Promise<void> }>] };
			};
			const frame = shell.editor.lifecycle[1].get(tab);
			if (!frame) throw new Error(`No frame for ${tab}`);
			const real = frame.save.bind(frame);
			const held = window as HeldSaves;
			held.released ??= [];
			let first = true;
			frame.save = () => {
				if (!first) return real();
				first = false;
				return new Promise<void>((resolve, reject) =>
					held.released?.push(() => void real().then(resolve, reject))
				);
			};
		}, bea?.id as string);
		const from = (await journal(page)).length;
		await typeInto(page, bea?.id as string, 'Draft');
		await editorIdle(page);
		// An agent's close: the leave's save starts now, while Bea is signed in, and is sent only after the change.
		await agentCall(page, 'editor-close', { tab: bea?.id, discard: true });
		await frameGone(page, bea?.id as string);
		await signOut(page);
		await signIn(page, 'olu@example.com');
		await releaseSaves(page);
		await editorIdle(page);
		const saves = async () =>
			(await journal(page))
				.slice(from)
				.filter((entry) => entry.command === 'notes-content-set')
				.map((entry) => [
					entry.actor?.label,
					entry.success,
					(entry.input as { text?: string }).text,
				]);
		expect(await saves()).toEqual([]);
		await signOut(page);
		await signIn(page, 'bea@example.com');
		await editorIdle(page);
		expect(await saves()).toEqual([['Bea', true, 'Draft']]);
		const trash = (await agentCall(page, 'document-trash', { document: alpha })) as {
			success: boolean;
			error?: { code: string };
		};
		expect(trash.error).toBeUndefined();
		await opened.context.close();
	}, 120_000);
});
