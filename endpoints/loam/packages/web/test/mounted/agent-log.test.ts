/**
 * What an agent outside Loam does, shown beside the copilot (#5745), in the built shell with a desktop's part of the page:
 * Tauri's IPC is there, and each call comes as the desktop's host passes it, a `loam:inbound` event.
 */

import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { axe, kernelCall, newEngineContext, openShell, setTheme } from '../browser/harness';
import { type PicturesSite, servePictures } from './pictures';
import { untilInstance } from './support';

let browser: Browser;
let pictures: PicturesSite;
const POLL = { timeout: 10_000 };

beforeAll(async () => {
	pictures = await servePictures();
	browser = await chromium.launch();
});
afterAll(async () => {
	await browser?.close();
	await pictures?.stop();
});

/** The shell with its panel open and Pictures trusted. `serves` is the host's word on whether it takes outside agents. */
async function desktop(serves: true | null = true) {
	const context = await newEngineContext(browser, { viewport: { width: 1280, height: 900 } });
	await context.addInitScript((serves) => {
		const host = window as unknown as Record<string, unknown>;
		const answered: Record<number, unknown> = {};
		host.answered = answered;
		host.__TAURI_INTERNALS__ = {
			async invoke(command: string, args: { id?: number; message?: unknown }) {
				// As a host with no store of its own says it, so the page keeps its own.
				if (command === 'store_open') throw 'Command store_open not found';
				if (command === 'inbound_reply' && args.id) answered[args.id] = args.message;
				return serves;
			},
		};
	}, serves);
	const opened = await openShell(browser, pictures.site.origin, { agents: 'ask' }, context);
	const { page } = opened;
	await untilInstance(page, 'pictures', 'ready');
	await kernelCall(page, 'workspace-app-set', { instance: 'pictures', trusted: true });
	await kernelCall(page, 'layout-set', { panel: { open: true, height: 420 } });
	await copilot(page).waitFor({ state: 'visible' });
	if (serves) await log(page).waitFor({ state: 'visible' });
	return opened;
}

let last = 0;
/** One tool call by an agent outside Loam, and what it is answered. */
async function outside(page: Page, name: string, input: unknown = {}, client = 'claude-code') {
	last += 1;
	await page.evaluate(
		({ id, client, name, input }) =>
			window.dispatchEvent(
				new CustomEvent('loam:inbound', {
					detail: {
						id,
						client,
						message: {
							jsonrpc: '2.0',
							id,
							method: 'tools/call',
							params: { name, arguments: input },
						},
					},
				})
			),
		{ id: last, client, name, input }
	);
	const answered = await page.waitForFunction(
		(id) => (window as unknown as { answered: Record<number, unknown> }).answered[id],
		last
	);
	const answer = (await answered.jsonValue()) as {
		result?: { structuredContent?: { success?: boolean; error?: { code?: string } } };
	};
	return answer.result?.structuredContent;
}

const log = (page: Page) => page.locator('loam-panel loam-agent-log');
const tabs = (page: Page) => log(page).locator('violet-tab');
const lines = (page: Page) => log(page).locator('.lines > li');
const copilot = (page: Page) => page.locator('loam-panel loam-copilot-panel');
/** What the element in the log that has focus says. */
const focused = (page: Page) =>
	log(page).evaluate(
		(each) => (each.shadowRoot?.activeElement as HTMLElement | null)?.innerText.trim() ?? ''
	);
/** Whether the end of the list is in view, or undefined before the list has a size. */
const atEnd = (page: Page) =>
	log(page)
		.locator('.lines')
		.evaluate((list) =>
			list.clientHeight === 0
				? undefined
				: list.scrollHeight - list.scrollTop - list.clientHeight < 8
		);
const shown = async (page: Page) =>
	(await log(page).locator('violet-tab[aria-selected="true"]').textContent())?.trim();

describe('the log of an agent outside Loam (#5745)', () => {
	it('comes forward with the agent’s first call, and lists each in plain words', async () => {
		const { page, violations, errors } = await desktop();
		await expect
			.poll(() => tabs(page).allInnerTexts(), POLL)
			.toEqual(['Copilot', 'Outside agents']);
		expect(await copilot(page).isVisible()).toBe(true);
		await tabs(page).nth(1).click();
		expect(await log(page).locator('.empty').textContent()).toContain('loam-desktop mcp');
		expect(await copilot(page).isVisible()).toBe(false);
		await tabs(page).nth(0).click();
		expect(await copilot(page).isVisible()).toBe(true);

		expect(await outside(page, 'pictures-picture-make')).toMatchObject({ success: true });
		await expect.poll(() => shown(page), POLL).toBe('Claude Code');
		expect(await copilot(page).isVisible()).toBe(false);
		await expect
			.poll(() => lines(page).locator('summary').allInnerTexts(), POLL)
			.toEqual([expect.stringMatching(/^Picture make\s+Pictures\s+Done$/)]);
		// A line opens to what finds the call in the journal.
		await lines(page).locator('summary').click();
		const fact = await lines(page).locator('dd').first().elementHandle();
		expect(await lines(page).locator('dd').allInnerTexts()).toEqual(
			expect.arrayContaining(['pictures-picture-make', 'Claude Code', 'Pictures'])
		);

		// The next call leaves the line as it is, with what the person selected in it.
		await outside(page, 'pictures-picture-make');
		await expect.poll(() => lines(page).count(), POLL).toBe(2);
		expect(await fact?.evaluate((each) => each.isConnected)).toBe(true);

		await outside(page, 'pictures-picture-list', {}, 'codex-mcp-client');
		await expect
			.poll(() => lines(page).locator('.where').allInnerTexts(), POLL)
			.toEqual(['Claude Code · Pictures', 'Claude Code · Pictures', 'Codex · Pictures']);
		expect(await shown(page)).toBe('Outside agents');
		for (const theme of ['light', 'dark', 'high-contrast'] as const) {
			await setTheme(page, theme);
			expect(await axe(page), theme).toEqual([]);
		}
		expect(violations).toEqual([]);
		expect(errors).toEqual([]);
	});

	it('has a waiting call answered on its line', async () => {
		const { page } = await desktop();
		const ran = pictures.ran.length;
		const asked = await outside(page, 'pictures-picture-delete', { picture: 'pic_7' });
		expect(asked?.error?.code).toBe('CONFIRMATION_PENDING');
		await expect.poll(() => shown(page), POLL).toMatch(/^Claude Code\s+1 waiting$/);
		const line = lines(page).last();
		expect(await line.locator('.where').textContent()).toBe('Pictures · pic_7');
		expect(await line.locator('.state').textContent()).toBe('Waiting for you');
		await line.locator('.question violet-approval-card').waitFor();
		expect(await axe(page)).toEqual([]);
		// A script's press answers nothing.
		const confirm = line.getByRole('button', { name: /^Confirm/ });
		await confirm.evaluate((button: HTMLElement) => button.click());
		await page.waitForTimeout(300);
		const { data } = (await kernelCall(page, 'notification-list', { body: true })) as {
			data: { notifications: Array<{ confirmation?: { state: string } }> };
		};
		expect(data.notifications.map((each) => each.confirmation?.state)).toEqual(['pending']);
		expect(await line.locator('.state').textContent()).toBe('Waiting for you');
		expect(pictures.ran).toHaveLength(ran);
		await confirm.focus();
		await page.keyboard.press('Enter');
		await expect.poll(() => line.locator('.state').textContent(), POLL).toBe('Done');
		await expect.poll(() => line.locator('.question').isVisible(), POLL).toBe(false);
		expect(pictures.ran.slice(ran)).toEqual(['picture-delete']);
		expect(await shown(page)).toBe('Claude Code');

		await outside(page, 'pictures-picture-delete', { picture: 'pic_8' });
		await lines(page).last().getByRole('button', { name: 'Decline' }).click();
		await expect
			.poll(() => lines(page).locator('.state').allInnerTexts(), POLL)
			.toEqual(['Done', 'Not run']);
	});

	it('asks in the kernel’s own words, never the app’s', async () => {
		const { page } = await desktop();
		await outside(page, 'pictures-picture-delete', { picture: 'pic_7' });
		const card = lines(page).last().locator('.question violet-approval-card');
		await card.waitFor();
		expect(await card.locator('.card-title').textContent()).toBe('pictures-picture-delete');
		const { data } = (await kernelCall(page, 'notification-list', { body: true })) as {
			data: { notifications: Array<{ confirmation?: { header: string } }> };
		};
		const header = data.notifications[0]?.confirmation?.header;
		// For whom, too, which a line does not say.
		expect(header).toMatch(/^Requested by .+ for /);
		expect(await card.locator('.card-header').textContent()).toBe(header);
	});

	it('leaves the keyboard’s place on the line whose question was answered', async () => {
		const { page } = await desktop();
		await outside(page, 'pictures-picture-delete', { picture: 'pic_7' });
		const line = lines(page).last();
		await line.getByRole('button', { name: /^Confirm/ }).focus();
		await page.keyboard.press('Enter');
		await expect.poll(() => line.locator('.state').textContent(), POLL).toBe('Done');
		await expect.poll(() => focused(page), POLL).toMatch(/^Picture delete/);
	});

	it('leaves the keyboard’s place on the line though its window was left before the question ended', async () => {
		const { page } = await desktop();
		const asked = await outside(page, 'pictures-picture-delete', { picture: 'pic_7' });
		expect(asked?.error?.code).toBe('CONFIRMATION_PENDING');
		const line = lines(page).last();
		const decline = line.getByRole('button', { name: 'Decline' });
		await decline.focus();
		// What a window that is left tells its focused element, which stays the active one.
		await decline.evaluate((button) =>
			button.dispatchEvent(new FocusEvent('focusout', { bubbles: true, composed: true }))
		);
		const { data } = (await kernelCall(page, 'notification-list', {})) as {
			data: { notifications: Array<{ id: string }> };
		};
		await kernelCall(page, 'notification-act', {
			notification: data.notifications[0]?.id,
			answer: 'decline',
		});
		await expect.poll(() => line.locator('.state').textContent(), POLL).toBe('Not run');
		await expect.poll(() => focused(page), POLL).toMatch(/^Picture delete/);
	});

	it('takes a question away at once when another replaces it, and never puts focus on the next one’s button', async () => {
		const { page } = await desktop();
		// A log and a kernel of the test's own, whose second question is never read.
		await log(page).evaluate((element) => {
			const asks = (notification: string) => ({
				call: 'call_1',
				agent: 'Claude Code',
				state: 'asked',
				command: 'a-b',
				title: 'A b',
				notification,
				startedAt: 1,
				at: 1,
			});
			const record = { state: 'pending', title: 'a-b', header: 'Asked', prompt: 'Run?', input: {} };
			const notice = { id: 'ntf_1', scope: 'workspace', confirmation: record };
			let tell: (change: object) => void = () => {};
			const mine = {
				lines: [asks('ntf_1')],
				subscribe: (listener: typeof tell) => {
					tell = listener;
					return () => {};
				},
			};
			const kernel = {
				call: async (name: string, input?: { notification?: string }) => {
					if (name !== 'notification-list') return { success: true, data: { apps: [] } };
					return input?.notification === 'ntf_1'
						? { success: true, data: { notifications: [notice] } }
						: new Promise(() => {});
				},
			};
			const panel = element.parentNode as ParentNode & Node;
			element.remove();
			Object.assign(element, { log: mine, kernel });
			panel.prepend(element);
			Object.assign(window, {
				askNext: () => {
					mine.lines = [asks('ntf_2')];
					tell({ line: mine.lines[0] });
				},
			});
		});
		const confirm = log(page).getByRole('button', { name: /^Confirm/ });
		await confirm.focus();
		await page.evaluate(() => (window as unknown as { askNext(): void }).askNext());
		expect(await confirm.count()).toBe(0);
		expect(await focused(page)).toMatch(/^A b/);
	});

	it('says how each call went to a screen reader, each as its own though two are alike', async () => {
		const { page } = await desktop();
		await outside(page, 'pictures-picture-delete', { picture: 'pic_8' });
		await lines(page).last().getByRole('button', { name: 'Decline' }).click();
		await expect
			.poll(() => lines(page).locator('.state').allInnerTexts(), POLL)
			.toEqual(['Not run']);
		await outside(page, 'pictures-picture-make');
		await outside(page, 'pictures-picture-make');
		await expect
			.poll(() => log(page).locator('.said p').allTextContents(), POLL)
			.toEqual([
				'Picture delete: Waiting for you',
				'Picture delete: Not run',
				'Picture make: Done',
				'Picture make: Done',
			]);
	});

	it('takes the keyboard’s place from an empty message box', async () => {
		const { page } = await desktop();
		const composer = copilot(page).locator('violet-chat-composer textarea');
		await composer.focus();
		// The person is in the agent's own window.
		await page.evaluate(() => {
			document.hasFocus = () => false;
		});
		await outside(page, 'pictures-picture-list');
		await expect.poll(() => lines(page).count(), POLL).toBe(1);
		expect(await focused(page)).toMatch(/^Claude Code/);
	});

	it('leaves the copilot’s side to a person who has the keyboard there', async () => {
		const { page } = await desktop();
		await copilot(page).locator('violet-chat-composer textarea').focus();
		await outside(page, 'pictures-picture-make');
		await expect.poll(() => tabs(page).nth(1).textContent(), POLL).toMatch(/Claude Code/);
		expect(await shown(page)).toBe('Copilot');
	});

	it('shows the newest call, unless the person reads further up', async () => {
		const { page } = await desktop();
		for (let call = 0; call < 24; call += 1) await outside(page, 'pictures-picture-list');
		await expect.poll(() => lines(page).count(), POLL).toBe(24);
		await expect.poll(() => atEnd(page), POLL).toBe(true);
		// Calls that came while the copilot's side showed, or the panel was closed, are at the end too.
		await tabs(page).nth(0).click();
		await outside(page, 'pictures-picture-list');
		await tabs(page).nth(1).click();
		await expect.poll(() => atEnd(page), POLL).toBe(true);
		const toggle = page.getByRole('button', { name: 'Panel', exact: true });
		await toggle.click();
		await expect.poll(() => log(page).isVisible(), POLL).toBe(false);
		await outside(page, 'pictures-picture-list');
		await toggle.click();
		await expect.poll(() => lines(page).count(), POLL).toBe(26);
		await expect.poll(() => atEnd(page), POLL).toBe(true);
		// Not when the person reads further up.
		await log(page)
			.locator('.lines')
			.evaluate((list) => {
				list.scrollTop = 0;
			});
		await page.waitForTimeout(100);
		await outside(page, 'pictures-picture-list');
		await expect.poll(() => lines(page).count(), POLL).toBe(27);
		expect(await atEnd(page)).toBe(false);
	});

	it('shows a waiting call’s buttons, and still follows the next call', async () => {
		const { page } = await desktop();
		await kernelCall(page, 'layout-set', { panel: { height: 240 } });
		for (let call = 0; call < 8; call += 1) await outside(page, 'pictures-picture-list');
		await outside(page, 'pictures-picture-delete', { picture: 'pic_7' });
		await lines(page).last().getByRole('button', { name: 'Decline' }).waitFor();
		await expect.poll(() => atEnd(page), POLL).toBe(true);
		await outside(page, 'pictures-picture-list');
		await expect.poll(() => lines(page).count(), POLL).toBe(10);
		await expect.poll(() => atEnd(page), POLL).toBe(true);
	});

	it('keeps an opened line where the person reads it', async () => {
		const { page } = await desktop();
		await kernelCall(page, 'layout-set', { panel: { height: 320 } });
		for (let call = 0; call < 12; call += 1) await outside(page, 'pictures-picture-list');
		await expect.poll(() => atEnd(page), POLL).toBe(true);
		const line = lines(page).nth(8).locator('summary');
		await line.click();
		await page.waitForTimeout(100);
		const before = await line.boundingBox();
		await outside(page, 'pictures-picture-list');
		await expect.poll(() => lines(page).count(), POLL).toBe(13);
		expect((await line.boundingBox())?.y).toBe(before?.y);
		await line.click();
		await outside(page, 'pictures-picture-list');
		await expect.poll(() => lines(page).count(), POLL).toBe(14);
	});

	it('leaves the panel to a person who writes to the copilot, and says on its tab that a call waits', async () => {
		const { page } = await desktop();
		const composer = copilot(page).locator('violet-chat-composer textarea');
		await composer.fill('Half a thought');
		await outside(page, 'pictures-picture-delete');
		await expect
			.poll(async () => (await tabs(page).allInnerTexts()).join(' | '), POLL)
			.toMatch(/^Copilot \| Claude Code\s+1 waiting$/);
		expect(await shown(page)).toBe('Copilot');
		expect(await composer.inputValue()).toBe('Half a thought');
	});

	it('keeps the tab as the panel closes and opens, and gives way to a message for the copilot', async () => {
		const { page } = await desktop();
		await outside(page, 'pictures-picture-make');
		await expect.poll(() => shown(page), POLL).toBe('Claude Code');
		const toggle = page.getByRole('button', { name: 'Panel', exact: true });
		await toggle.click();
		await expect.poll(() => log(page).isVisible(), POLL).toBe(false);
		await toggle.click();
		// The message box is not there to be focused, so the tab is.
		await expect.poll(() => focused(page), POLL).toBe('Claude Code');
		// As the builder does before it asks the copilot.
		await copilot(page).evaluate((panel) => (panel as unknown as { front(): void }).front());
		await expect.poll(() => shown(page), POLL).toBe('Copilot');
		expect(await copilot(page).isVisible()).toBe(true);
	});

	it('gives way to a message for the copilot that came before there were tabs', async () => {
		const { page } = await desktop();
		await outside(page, 'pictures-picture-make');
		await expect.poll(() => shown(page), POLL).toBe('Claude Code');
		// The tabs mount after the copilot, once its own chunk is there.
		await log(page).evaluate((element) => {
			const panel = element.parentNode as ParentNode & Node;
			const side = panel.querySelector('loam-copilot-panel') as HTMLElement & {
				front(): void;
				tabs: unknown;
			};
			element.remove();
			side.tabs = null;
			side.front();
			panel.prepend(element);
		});
		await expect.poll(() => shown(page), POLL).toBe('Copilot');
		expect(await copilot(page).isVisible()).toBe(true);
	});

	it('keeps room for a question of the copilot’s below the tabs, in a panel of the height it first has', async () => {
		const { page } = await desktop();
		await kernelCall(page, 'layout-set', { panel: { height: 240 } });
		// The copilot's side again, over a kernel that holds one question and records what it is told.
		await copilot(page).evaluate(async (old) => {
			const host = window as unknown as { told: unknown[] };
			host.told = [];
			const question = {
				id: 'ntf_aaaaaaaaaaaaaaaa',
				state: 'pending',
				title: 'Create a project',
				header: 'Copilot, for you',
				prompt: 'It read text from others, so it asks before it runs this.',
				command: 'project-create',
				input: { name: 'Thread two' },
				scope: { workspace: 'personal' },
				danger: false,
				asked: { mode: 'ask', reason: 'policy', sources: [], chain: [] },
				expiresAt: Date.now() + 600_000,
			};
			const session = { id: 'cps_aaaaaaaaaaaaaaaa', taint: [] };
			const answers: Record<string, unknown> = {
				'copilot-session-start': { session },
				'copilot-session-get': {
					session,
					turns: [{ seq: 1, state: 'waiting' }],
					confirmations: [question],
					suggestions: [],
				},
				'copilot-provider-list': { providers: [{ id: 'scripted' }] },
				'copilot-message-send': { turn: { seq: 1 } },
			};
			const side = document.createElement('loam-copilot-panel') as HTMLElement & {
				kernel: unknown;
				submit(text: string): Promise<void>;
				refresh(): Promise<void>;
			};
			side.kernel = {
				async call(name: string, input: unknown) {
					if (name === 'notification-act') {
						host.told.push(input);
						question.state = 'declined';
					}
					return { success: true, data: answers[name] ?? {} };
				},
			};
			old.replaceWith(side);
			void side.submit('Hello');
			await new Promise((resolve) => setTimeout(resolve, 50));
			await side.refresh();
		});
		const card = copilot(page).locator('.cards violet-approval-card');
		await card.waitFor({ state: 'attached' });
		expect(await axe(page)).toEqual([]);
		await card.getByRole('button', { name: 'Decline' }).click({ timeout: 5_000 });
		await expect
			.poll(() => page.evaluate(() => (window as unknown as { told: unknown[] }).told), POLL)
			.toEqual([{ notification: 'ntf_aaaaaaaaaaaaaaaa', answer: 'decline' }]);
		// Once answered it gives the room back to the message box.
		const cards = copilot(page).locator('.cards');
		await expect
			.poll(() => cards.evaluate(({ clientHeight }) => clientHeight), POLL)
			.toBeLessThan(40);
	});

	it('leaves the next person nothing of the last one’s', async () => {
		const { page } = await desktop();
		await outside(page, 'pictures-picture-make');
		await expect.poll(() => lines(page).count(), POLL).toBe(1);
		const signedIn = await kernelCall(page, 'auth-sign-in', {
			method: 'credentials',
			email: 'person@example.com',
			password: 'x',
		});
		expect(signedIn).toMatchObject({ success: true });
		await expect.poll(() => lines(page).count(), POLL).toBe(0);
		expect(await log(page).locator('.said p').count()).toBe(0);
		await outside(page, 'pictures-picture-list');
		await expect.poll(() => lines(page).count(), POLL).toBe(1);
		expect(await lines(page).locator('.what').allTextContents()).toEqual(['Picture list']);
	});

	it('has no tabs, and loads none, where this Loam takes no agents from outside', async () => {
		const { page } = await desktop(null);
		await page.waitForTimeout(500);
		expect(await log(page).count()).toBe(0);
		const loaded = await page.evaluate(() =>
			performance.getEntriesByType('resource').map(({ name }) => name)
		);
		expect(loaded.filter((name) => name.includes('agent-log-tabs'))).toEqual([]);
	});
});
