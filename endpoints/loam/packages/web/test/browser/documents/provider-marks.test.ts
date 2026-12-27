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

import { rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Browser, Frame, Page } from 'playwright';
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
import { sheetPackage } from './sheet';
import { createNote, editorIdle, open, typeInto } from './support';

const PASSWORD = 'correct horse battery staple';

let browser: Browser;
let site: DeploymentSite;
let sheetDir: string;

beforeAll(async () => {
	const [hello, notes, sheet] = await Promise.all([
		packApp('hello'),
		packApp('notes', 'anywhere'),
		sheetPackage(),
	]);
	sheetDir = sheet;
	site = await serveDeployment({
		sandbox: true,
		config: providerDeployment(
			['password'],
			deploymentEntry('hello', hello),
			deploymentEntry('notes', notes),
			deploymentEntry('sheet', sheet)
		),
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
}, 120_000);

afterAll(async () => {
	await browser?.close();
	await site?.close();
	if (sheetDir) await rm(dirname(sheetDir), { recursive: true, force: true });
});

async function signIn(page: Page, email: string): Promise<void> {
	const answer = (await kernelCall(page, 'auth-sign-in', {
		method: 'credentials',
		email,
		password: PASSWORD,
	})) as { success: boolean; error?: unknown };
	expect(answer.success, JSON.stringify(answer.error)).toBe(true);
	await page.waitForFunction(() => {
		const shell = document.querySelector('loam-shell') as unknown as {
			account: string;
			apps: unknown;
		};
		return shell.account !== '' && Boolean(shell.apps);
	});
	await settle(page);
	await editorIdle(page);
}

/** Boot signed out, sign in on the same page (#3222), and let agents act in the workspace. */
async function openSignedIn(email: string) {
	const opened = await openShell(browser, site.root, { agents: 'ask' });
	await signIn(opened.page, email);
	const allowed = (await kernelCall(opened.page, 'autonomy-set', {
		level: 'workspace',
		mode: 'act',
	})) as { success: boolean; error?: unknown };
	expect(allowed.success, JSON.stringify(allowed.error)).toBe(true);
	await settle(opened.page);
	return opened;
}

async function signOut(page: Page): Promise<void> {
	await kernelCall(page, 'auth-sign-out');
	await page.waitForFunction(
		() => (document.querySelector('loam-shell') as unknown as { account: string }).account === ''
	);
	// Signed out, a `provider` deployment's records are no one's to read: the editor's checks wait for the sign-in.
	await settle(page);
}

type HeldSaves = Window & { released?: Array<() => void>; refused?: string };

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

/** How many `danger` "not saved" toasts the page raised since journal entry `from` (#3280). */
const notSavedToasts = async (page: Page, from: number) =>
	(await journal(page))
		.slice(from)
		.filter(
			(entry) =>
				entry.command === 'toast-show' &&
				String((entry.input as { message?: string }).message).includes('was not saved')
		).length;

/** The sandbox's inner frame of the sheet view editor that shows `title`. */
async function sheetFrame(page: Page, title: string): Promise<Frame> {
	let found: Frame | undefined;
	await expect
		.poll(async () => {
			for (const frame of page.frames()) {
				const shown = await frame
					.evaluate(() => {
						const held = (
							window as unknown as { sheet?: { ready?: boolean; document?: { title?: string } } }
						).sheet;
						return held?.ready ? held.document?.title : undefined;
					})
					.catch(() => undefined);
				if (shown === title) {
					found = frame;
					return true;
				}
			}
			return false;
		})
		.toBe(true);
	return found as Frame;
}

/** Run a kernel command and assert it succeeded, so a refusal fails here rather than at a later poll. */
async function mustCall(
	page: Page,
	command: string,
	input?: Record<string, unknown>
): Promise<{ success: boolean; data?: unknown; error?: unknown }> {
	const result = (await kernelCall(page, command, input)) as {
		success: boolean;
		data?: unknown;
		error?: unknown;
	};
	expect(result.success, `${command}: ${JSON.stringify(result.error)}`).toBe(true);
	return result;
}

/** Reject every save of `tab`'s frame (autosaves included) until {@link allowSaves} lifts the flag. */
async function rejectSaves(page: Page, tab: string): Promise<void> {
	await page.evaluate((tab) => {
		const shell = document.querySelector('loam-shell') as unknown as {
			editor: { lifecycle: [unknown, Map<string, { save(): Promise<void> }>] };
		};
		const frame = shell.editor.lifecycle[1].get(tab);
		if (!frame) throw new Error(`No frame for ${tab}`);
		const real = frame.save.bind(frame);
		const state = window as unknown as { rejectSaves?: boolean };
		state.rejectSaves = true;
		frame.save = () =>
			state.rejectSaves ? Promise.reject(new Error('Simulated save rejection')) : real();
	}, tab);
}

const allowSaves = (page: Page) =>
	page.evaluate(() => {
		(window as unknown as { rejectSaves?: boolean }).rejectSaves = false;
	});

/** Size of one of the controller's lifecycle sets (`3` leaving, `10` kept, `11` away). */
const lifecycleSize = (page: Page, index: 3 | 10 | 11) =>
	page.evaluate((index) => {
		const shell = document.querySelector('loam-shell') as unknown as {
			editor?: { lifecycle: readonly unknown[] };
		};
		return (shell.editor?.lifecycle[index] as Set<unknown> | undefined)?.size ?? 0;
	}, index);

describe('P3-E4: in `provider` mode, a closed tab’s mark waits for its person (#3087)', () => {
	it.each<[string, 'closes' | 'leaves the scope', boolean]>([
		['another document', 'closes', false],
		['the same document', 'closes', true],
		['the same document', 'leaves the scope', true],
	])(
		"P3-E4: Bea's closed tab, whose leave saves while Olu's own tab of the same id shows %s, has no mark when she is back (Olu %s)",
		async (_, how, same) => {
			const opened = await openSignedIn('bea@example.com');
			const { page } = opened;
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
			await expect.poll(() => lifecycleSize(page, 3)).toBe(0);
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
		const opened = await openSignedIn('bea@example.com');
		const { page } = opened;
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
		const beaId = site.authHost?.people['bea@example.com'] as string;
		const saves = async () =>
			(await journal(page))
				.slice(from)
				.filter((entry) => entry.command === 'notes-content-set')
				.map((entry) => [entry.actor?.id, entry.success, (entry.input as { text?: string }).text]);
		expect(await saves()).toEqual([]);
		// The editor Olu sees is his, of the saved note: Bea's draft is off the page.
		await expect
			.poll(() =>
				page.locator(`loam-editor-frame[data-tab="${olu?.id}"]:not([hidden]) textarea`).inputValue()
			)
			.toBe('');
		await signOut(page);
		await signIn(page, 'bea@example.com');
		await expect.poll(() => lifecycleSize(page, 3)).toBe(0);
		await editorIdle(page);
		expect(await saves()).toEqual([[beaId, true, 'Draft']]);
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

	it("P3-E4: a fresh frame created after Bea's returning leave disposes its parked frame does not stay stuck dirty (#3541)", async () => {
		const opened = await openSignedIn('bea@example.com');
		const { page } = opened;
		const alpha = await createNote(page, 'Alpha');
		await open(page, alpha);
		const [bea] = await tabsOf(page);
		const from = (await journal(page)).length;
		await typeInto(page, bea?.id as string, 'Draft');
		await signOut(page);
		await expect.poll(() => lifecycleSize(page, 11)).toBe(1);
		await signIn(page, 'olu@example.com');
		await open(page, alpha);
		await editorIdle(page);
		await signOut(page);
		// Hold `#render`'s `document-type-list` (`{ all: true }`) on Bea's return so her returning `#leave`
		// finishes saving and disposes the parked frame before `#showFrame` runs with the stale `tab.dirty: true` snapshot.
		await page.evaluate(() => {
			const shell = document.querySelector('loam-shell') as unknown as {
				kernel: {
					call(name: string, input?: unknown, ...rest: unknown[]): Promise<unknown>;
				};
			};
			const call = shell.kernel.call.bind(shell.kernel);
			const gate = window as unknown as {
				typesHeld?: boolean;
				releaseTypes?: () => void;
			};
			let open = false;
			const waiters: Array<() => void> = [];
			gate.releaseTypes = () => {
				open = true;
				for (const resolve of waiters.splice(0)) resolve();
			};
			shell.kernel.call = async (name: string, input?: unknown, ...rest: unknown[]) => {
				if (
					!open &&
					name === 'document-type-list' &&
					(input as { all?: boolean } | undefined)?.all === true
				) {
					gate.typesHeld = true;
					await new Promise<void>((resolve) => {
						waiters.push(resolve);
					});
				}
				return call(name, input, ...rest);
			};
		});
		const answer = (await kernelCall(page, 'auth-sign-in', {
			method: 'credentials',
			email: 'bea@example.com',
			password: PASSWORD,
		})) as { success: boolean; error?: unknown };
		expect(answer.success, JSON.stringify(answer.error)).toBe(true);
		// Wait until `#render` is paused at `document-type-list` AND `#leave` has saved and disposed the parked frame.
		await page.waitForFunction(() => {
			const gate = window as unknown as { typesHeld?: boolean };
			const shell = document.querySelector('loam-shell') as unknown as {
				editor?: { lifecycle: readonly unknown[] };
			};
			const frames = shell.editor?.lifecycle[1] as Map<string, unknown> | undefined;
			const parking = shell.editor?.lifecycle[2] as Map<string, unknown> | undefined;
			const away = shell.editor?.lifecycle[11] as Set<unknown> | undefined;
			return (
				gate.typesHeld === true &&
				(frames?.size ?? 0) === 0 &&
				(away?.size ?? 0) === 0 &&
				(parking?.size ?? 0) === 0
			);
		});
		const beaId = site.authHost?.people['bea@example.com'] as string;
		const saves = async () =>
			(await journal(page))
				.slice(from)
				.filter((entry) => entry.command === 'notes-content-set')
				.map((entry) => [entry.actor?.id, entry.success, (entry.input as { text?: string }).text]);
		await expect.poll(saves).toEqual([[beaId, true, 'Draft']]);
		// Release `#render`: `#showFrame` misses `#parking` and creates a fresh frame while `tab.dirty` is still true.
		await page.evaluate(() =>
			(window as unknown as { releaseTypes?: () => void }).releaseTypes?.()
		);
		await expect.poll(() => lifecycleSize(page, 3)).toBe(0);
		await editorIdle(page);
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
		const opened = await openSignedIn('bea@example.com');
		const { page } = opened;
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
					held.released?.push(
						() =>
							void real().then(resolve, (cause: { code?: string }) => {
								held.refused = cause?.code;
								reject(cause);
							})
					)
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
		const beaId = site.authHost?.people['bea@example.com'] as string;
		const saves = async () =>
			(await journal(page))
				.slice(from)
				.filter((entry) => entry.command === 'notes-content-set')
				.map((entry) => [entry.actor?.id, entry.success, (entry.input as { text?: string }).text]);
		expect(await saves()).toEqual([]);
		// Refused as SESSION_CHANGED, Bea's draft raises no "not saved" toast to Olu (#3280).
		expect(await page.evaluate(() => (window as HeldSaves).refused)).toBe('SESSION_CHANGED');
		expect(await notSavedToasts(page, from)).toBe(0);
		await signOut(page);
		await signIn(page, 'bea@example.com');
		await expect.poll(() => lifecycleSize(page, 3)).toBe(0);
		await editorIdle(page);
		expect(await saves()).toEqual([[beaId, true, 'Draft']]);
		expect(await notSavedToasts(page, from)).toBe(0);
		const trash = (await agentCall(page, 'document-trash', { document: alpha })) as {
			success: boolean;
			error?: { code: string };
		};
		expect(trash.error).toBeUndefined();
		await opened.context.close();
	}, 120_000);

	it("P3-E4: Bea's reopen across a change of person is re-kept, never opens in Olu's tabs, and re-syncs to reopen for Bea (#3281)", async () => {
		const opened = await openSignedIn('bea@example.com');
		const { page } = opened;
		const alpha = await createNote(page, 'Alpha');
		await open(page, alpha);
		const [bea] = await tabsOf(page);
		await rejectSaves(page, bea?.id as string);
		// Hold the reopen's first `document-open` with `stay`, so the change of person lands mid-reopen.
		await page.evaluate(() => {
			const shell = document.querySelector('loam-shell') as unknown as {
				kernel: {
					call(name: string, input?: Record<string, unknown>, ...rest: unknown[]): Promise<unknown>;
				};
			};
			const call = shell.kernel.call.bind(shell.kernel);
			const gate = window as unknown as { reopenStarted?: boolean; releaseReopen?: () => void };
			let held = false;
			shell.kernel.call = async (
				name: string,
				input?: Record<string, unknown>,
				...rest: unknown[]
			) => {
				if (!held && name === 'document-open' && input && 'stay' in input) {
					held = true;
					gate.reopenStarted = true;
					await new Promise<void>((resolve) => {
						gate.releaseReopen = resolve;
					});
				}
				return call(name, input, ...rest);
			};
		});
		await typeInto(page, bea?.id as string, 'Draft');
		await agentCall(page, 'editor-close', { tab: bea?.id, discard: true });
		await frameGone(page, bea?.id as string);
		await page.waitForFunction(
			() => (window as unknown as { reopenStarted?: boolean }).reopenStarted === true
		);
		await allowSaves(page);
		// Sign out while `#reopen` is paused before its `document-open`, then release so `#reopen` fails across the change.
		await signOut(page);
		await page.evaluate(() =>
			(window as unknown as { releaseReopen?: () => void }).releaseReopen?.()
		);
		await expect.poll(() => lifecycleSize(page, 10)).toBe(1);
		await signIn(page, 'olu@example.com');
		// Never reopened into Olu's tabs; re-kept for Bea.
		expect(await tabsOf(page)).toEqual([]);
		expect(await lifecycleSize(page, 10)).toBe(1);
		await open(page, alpha);
		await editorIdle(page);
		const [olu] = await tabsOf(page);
		expect([olu?.document, olu?.dirty]).toEqual([alpha, false]);
		await expect
			.poll(() =>
				page.locator(`loam-editor-frame[data-tab="${olu?.id}"]:not([hidden]) textarea`).inputValue()
			)
			.toBe('');
		// Sign Bea back in straight from Olu while the documents area stays shown: `#back` wakes before `#sync` updates
		// `#stateFor`, so `#reopen` sees `#stateFor !== #persons` and the loop must call `this.sync()` before reopening.
		await signIn(page, 'bea@example.com');
		await expect.poll(() => lifecycleSize(page, 10)).toBe(0);
		await editorIdle(page);
		const reopened = (await tabsOf(page)).find((tab) => tab.document === alpha);
		expect(reopened?.dirty).toBe(true);
		await expect
			.poll(() =>
				page
					.locator(`loam-editor-frame[data-tab="${reopened?.id}"]:not([hidden]) textarea`)
					.inputValue()
			)
			.toBe('Draft');
		await opened.context.close();
	}, 120_000);

	it("P3-E4: Bea's leave that ends while Olu is signed in is set aside rather than disposed, and saves as Bea when she is back (#3281)", async () => {
		const opened = await openSignedIn('bea@example.com');
		const { page } = opened;
		await mustCall(page, 'project-create', { name: 'Elsewhere' });
		const alpha = await createNote(page, 'Alpha');
		await open(page, alpha);
		const [bea] = await tabsOf(page);
		// Disable autosave so only the leave's saves consume slots 1 and 2, held until released under Olu.
		await page.evaluate((tab) => {
			const shell = document.querySelector('loam-shell') as unknown as {
				editor: {
					lifecycle: [unknown, Map<string, { autosaveMs?: number; save(): Promise<void> }>];
				};
			};
			const frame = shell.editor.lifecycle[1].get(tab);
			if (!frame) throw new Error(`No frame for ${tab}`);
			frame.autosaveMs = undefined;
			const real = frame.save.bind(frame);
			const held = window as HeldSaves & { saveCalls?: number };
			held.released = [];
			held.saveCalls = 0;
			frame.save = () => {
				held.saveCalls = (held.saveCalls ?? 0) + 1;
				if (held.saveCalls > 2) return real();
				return new Promise<void>((resolve, reject) =>
					held.released?.push(() => void real().then(resolve, reject))
				);
			};
		}, bea?.id as string);
		const from = (await journal(page)).length;
		await typeInto(page, bea?.id as string, 'Draft');
		// Leaving the scope (`!#here`): `#leave` starts its first save.
		await mustCall(page, 'scope-set', { project: 'elsewhere' });
		await page.waitForFunction(
			() => ((window as unknown as { saveCalls?: number }).saveCalls ?? 0) >= 1
		);
		await signOut(page);
		await signIn(page, 'olu@example.com');
		await releaseSaves(page);
		await editorIdle(page);
		// First save refused while Olu is signed in; `#leave` now waits in `#back` for Bea.
		await signOut(page);
		await signIn(page, 'bea@example.com');
		// `#back` wakes and starts the retry save (call 2), which holds while Bea signs out again.
		await page.waitForFunction(
			() => ((window as unknown as { saveCalls?: number }).saveCalls ?? 0) >= 2
		);
		await signOut(page);
		await signIn(page, 'olu@example.com');
		await releaseSaves(page);
		// The leave now ends with `saved = false`, `!#here`, `!#theirs`: `#aside` keeps it in `#away` instead of disposing it.
		await expect.poll(() => lifecycleSize(page, 3)).toBe(0);
		await editorIdle(page);
		expect(await lifecycleSize(page, 11)).toBe(1);
		const beaId = site.authHost?.people['bea@example.com'] as string;
		const saves = async () =>
			(await journal(page))
				.slice(from)
				.filter((entry) => entry.command === 'notes-content-set' && entry.success)
				.map((entry) => [entry.actor?.id, (entry.input as { text?: string }).text]);
		expect(await saves()).toEqual([]);
		await signOut(page);
		await signIn(page, 'bea@example.com');
		await expect.poll(() => lifecycleSize(page, 11)).toBe(0);
		await expect.poll(() => lifecycleSize(page, 3)).toBe(0);
		await editorIdle(page);
		expect(await saves()).toEqual([[beaId, 'Draft']]);
		await mustCall(page, 'scope-set', { project: null });
		await editorIdle(page);
		const trash = (await agentCall(page, 'document-trash', { document: alpha })) as {
			success: boolean;
			error?: { code: string };
		};
		expect(trash.error).toBeUndefined();
		await opened.context.close();
	}, 120_000);

	it("P3-E4: a view editor's surface binding refuses its save as SESSION_CHANGED after a change of person, and saves as Bea when she is back (#3281)", async () => {
		const opened = await openSignedIn('bea@example.com');
		const { page } = opened;
		const created = (await kernelCall(page, 'document-create', {
			type: 'sheet',
			title: 'Plan',
		})) as { data: { id: string } };
		const sheet = created.data.id;
		await open(page, sheet);
		const [bea] = await tabsOf(page);
		const frame = await sheetFrame(page, 'Plan');
		await frame.locator('#text').fill('Bea draft');
		await expect.poll(async () => (await tabsOf(page))[0]?.dirty).toBe(true);
		await frame.evaluate(() => {
			(window as unknown as { holdNext?: boolean }).holdNext = true;
		});
		const from = (await journal(page)).length;
		await agentCall(page, 'editor-close', { tab: bea?.id, discard: true });
		await frameGone(page, bea?.id as string);
		await expect
			.poll(() =>
				frame.evaluate(() => (window as unknown as { sheet: { saves: number } }).sheet.saves)
			)
			.toBe(1);
		await signOut(page);
		await signIn(page, 'olu@example.com');
		// Release the view's held `sheet-write` while Olu is signed in: `documentView(..., { person: true })` refuses it.
		await frame.evaluate(() => (window as unknown as { release?: () => void }).release?.());
		await expect
			.poll(() =>
				frame.evaluate(
					() =>
						(
							window as unknown as {
								sheet: { write?: { success: boolean; error?: { code: string } } };
							}
						).sheet.write
				)
			)
			.toMatchObject({ success: false, error: { code: 'SESSION_CHANGED' } });
		const beaId = site.authHost?.people['bea@example.com'] as string;
		const writes = async () =>
			(await journal(page))
				.slice(from)
				.filter((entry) => entry.command === 'sheet-write')
				.map((entry) => [entry.actor?.id, entry.success, (entry.input as { text?: string }).text]);
		expect(await writes()).toEqual([]);
		await editorIdle(page);
		// Its refusal reaches the chrome as a channel error with no string code, and raises no "not saved" toast to Olu (#3280).
		expect(await notSavedToasts(page, from)).toBe(0);
		await signOut(page);
		await signIn(page, 'bea@example.com');
		await expect.poll(() => lifecycleSize(page, 3)).toBe(0);
		await editorIdle(page);
		await expect.poll(writes).toEqual([[beaId, true, 'Bea draft']]);
		expect(await notSavedToasts(page, from)).toBe(0);
		const trash = (await agentCall(page, 'document-trash', { document: sheet })) as {
			success: boolean;
			error?: { code: string };
		};
		expect(trash.error).toBeUndefined();
		await opened.context.close();
	}, 120_000);

	it("P3-E4: a kept draft waiting behind an open app waits across Olu's visit and reopens only once Bea returns to documents (#3281)", async () => {
		const opened = await openSignedIn('bea@example.com');
		const { page } = opened;
		const alpha = await createNote(page, 'Alpha');
		await open(page, alpha);
		const [bea] = await tabsOf(page);
		await rejectSaves(page, bea?.id as string);
		await typeInto(page, bea?.id as string, 'Draft');
		await mustCall(page, 'app-open', { instance: 'hello' });
		await editorIdle(page);
		// Closed while `hello` shows: save rejects, draft is kept waiting at `#whenShown`.
		await agentCall(page, 'editor-close', { tab: bea?.id, discard: true });
		await frameGone(page, bea?.id as string);
		await expect.poll(() => lifecycleSize(page, 10)).toBe(1);
		await allowSaves(page);
		await signOut(page);
		await signIn(page, 'olu@example.com');
		// Olu views documents (waking the first `#whenShown`), then opens `hello` again: `#back` holds Bea's draft off Olu's tabs.
		await mustCall(page, 'section-open', { section: 'documents' });
		await editorIdle(page);
		expect(await tabsOf(page)).toEqual([]);
		expect(await lifecycleSize(page, 10)).toBe(1);
		await mustCall(page, 'app-open', { instance: 'hello' });
		await editorIdle(page);
		// Bea returns while `hello` shows: `if (#here) await #whenShown()` keeps her draft waiting instead of reopening behind `hello`.
		await signOut(page);
		await signIn(page, 'bea@example.com');
		expect(await lifecycleSize(page, 10)).toBe(1);
		expect(await tabsOf(page)).toEqual([]);
		// Once Bea returns to documents, her draft reopens in her tab.
		await mustCall(page, 'section-open', { section: 'documents' });
		await expect.poll(() => lifecycleSize(page, 10)).toBe(0);
		await editorIdle(page);
		const reopened = (await tabsOf(page)).find((tab) => tab.document === alpha);
		expect(reopened?.dirty).toBe(true);
		await expect
			.poll(() =>
				page
					.locator(`loam-editor-frame[data-tab="${reopened?.id}"]:not([hidden]) textarea`)
					.inputValue()
			)
			.toBe('Draft');
		await opened.context.close();
	}, 120_000);

	it('P3-E4: a kept draft waiting behind an open app whose scope changes under Olu saves at once when Bea returns behind the app (#3281)', async () => {
		const opened = await openSignedIn('bea@example.com');
		const { page } = opened;
		await mustCall(page, 'project-create', { name: 'Elsewhere' });
		const alpha = await createNote(page, 'Alpha');
		await open(page, alpha);
		const [bea] = await tabsOf(page);
		await rejectSaves(page, bea?.id as string);
		const from = (await journal(page)).length;
		await typeInto(page, bea?.id as string, 'Draft');
		await mustCall(page, 'app-open', { instance: 'hello' });
		await editorIdle(page);
		await agentCall(page, 'editor-close', { tab: bea?.id, discard: true });
		await frameGone(page, bea?.id as string);
		await expect.poll(() => lifecycleSize(page, 10)).toBe(1);
		await allowSaves(page);
		await signOut(page);
		await signIn(page, 'olu@example.com');
		// Leaving the scope while `hello` shows makes `#here(frame)` false and wakes the first `#whenShown`; `#back` holds for Bea.
		await mustCall(page, 'app-open', { instance: 'hello' });
		await mustCall(page, 'scope-set', { project: 'elsewhere' });
		await editorIdle(page);
		expect(await lifecycleSize(page, 10)).toBe(1);
		const beaId = site.authHost?.people['bea@example.com'] as string;
		const saves = async () =>
			(await journal(page))
				.slice(from)
				.filter((entry) => entry.command === 'notes-content-set' && entry.success)
				.map((entry) => [entry.actor?.id, (entry.input as { text?: string }).text]);
		expect(await saves()).toEqual([]);
		// Bea returns while `hello` still shows: the `#here` guard skips the second `#whenShown` and saves at once.
		await signOut(page);
		await signIn(page, 'bea@example.com');
		const active = await page.evaluate(async () => {
			const shell = document.querySelector('loam-shell') as unknown as {
				readState(): Promise<{ active: string | null; section: string | null }>;
			};
			return shell.readState();
		});
		expect(active).toMatchObject({ active: 'hello' });
		await expect.poll(() => lifecycleSize(page, 10)).toBe(0);
		await expect.poll(() => lifecycleSize(page, 3)).toBe(0);
		await editorIdle(page);
		expect(await saves()).toEqual([[beaId, 'Draft']]);
		await mustCall(page, 'scope-set', { project: null });
		await editorIdle(page);
		const trash = (await agentCall(page, 'document-trash', { document: alpha })) as {
			success: boolean;
			error?: { code: string };
		};
		expect(trash.error).toBeUndefined();
		await opened.context.close();
	}, 120_000);
});
