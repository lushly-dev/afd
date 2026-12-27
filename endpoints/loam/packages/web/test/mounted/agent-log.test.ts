/**
 * What an agent outside Loam does, shown beside the copilot (#5745), in the built shell with a desktop's part of the page:
 * Tauri's IPC is there, and each call comes as the desktop's host passes it, a `loam:inbound` event.
 */

import { type Browser, chromium, type Locator, type Page } from 'playwright';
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
	await kernelCall(page, 'layout-set', { agents: { open: true } });
	await copilot(page).waitFor({ state: 'visible' });
	if (serves) await log(page).waitFor({ state: 'visible' });
	return opened;
}

let last = 0;
/** One tool call by an agent outside Loam, and what it is answered. `initialize` begins a connection instead. */
async function outside(
	page: Page,
	name: string,
	input: unknown = {},
	client = 'claude-code',
	connection?: string
) {
	last += 1;
	const message =
		name === 'initialize'
			? { method: name, params: { protocolVersion: '2025-06-18' } }
			: { method: 'tools/call', params: { name, arguments: input } };
	await page.evaluate(
		({ id, client, connection, message }) =>
			window.dispatchEvent(
				new CustomEvent('loam:inbound', {
					detail: { id, client, connection, message: { jsonrpc: '2.0', id, ...message } },
				})
			),
		{ id: last, client, connection, message }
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

const log = (page: Page) => page.locator('loam-agents loam-agent-log');
const tabs = (page: Page) => log(page).locator('violet-tab');
const lines = (page: Page) => log(page).locator('.lines > li');
const copilot = (page: Page) => page.locator('loam-agents loam-copilot-panel');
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
/** The app that shows, if one does. */
const active = (page: Page) =>
	page.evaluate(() => {
		const shell = document.querySelector('loam-shell')?.shadowRoot;
		return shell?.querySelector<HTMLElement>('loam-main')?.dataset.app ?? '';
	});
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
		// Calls that came while the copilot's side showed, or the pane was closed, are at the end too.
		await tabs(page).nth(0).click();
		await outside(page, 'pictures-picture-list');
		await tabs(page).nth(1).click();
		await expect.poll(() => atEnd(page), POLL).toBe(true);
		const toggle = page.getByRole('button', { name: 'Agents', exact: true });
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
		await page.setViewportSize({ width: 1280, height: 420 });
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
		await page.setViewportSize({ width: 1280, height: 500 });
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

	it('follows the agent to the app it works in, once the person asks for that', async () => {
		const { page } = await desktop();
		await outside(page, 'pictures-picture-make');
		await expect.poll(() => shown(page), POLL).toBe('Claude Code');
		expect(await active(page)).toBe('');
		await log(page).getByRole('switch').click();
		await expect.poll(() => active(page), POLL).toBe('pictures');
		// The app has no part for the log, which stays in view beside it (#5767).
		expect(await log(page).isVisible()).toBe(true);
		// The person looked elsewhere meanwhile: the next call leads back.
		await kernelCall(page, 'app-close', {});
		await expect.poll(() => active(page), POLL).toBe('');
		await outside(page, 'pictures-picture-make');
		await expect.poll(() => active(page), POLL).toBe('pictures');
	});

	it('leaves no drawer open on the page it follows the agent from, in a compact window (#5767)', async () => {
		const { page } = await desktop();
		await outside(page, 'pictures-picture-make');
		await expect.poll(() => shown(page), POLL).toBe('Claude Code');
		await page.setViewportSize({ width: 390, height: 844 });
		await kernelCall(page, 'layout-set', { compact: { drawer: 'agents' } });
		const drawer = page.locator('loam-agents dialog[open]');
		await drawer.waitFor();
		await log(page).getByRole('switch').click();
		await expect.poll(() => active(page), POLL).toBe('pictures');
		await expect.poll(() => drawer.count(), POLL).toBe(0);
		await kernelCall(page, 'app-close', {});
		await expect.poll(() => active(page), POLL).toBe('');
		const kept = await kernelCall(page, 'layout-get', {});
		expect(kept).toMatchObject({ data: { compact: { drawer: null } } });
	});

	it('does not move the page under a person who writes, though they follow the agent (#5767)', async () => {
		const { page } = await desktop();
		await outside(page, 'pictures-picture-make');
		await log(page).getByRole('switch').click();
		await expect.poll(() => active(page), POLL).toBe('pictures');
		await kernelCall(page, 'app-close', {});
		await tabs(page).nth(0).click();
		const composer = copilot(page).locator('violet-chat-composer textarea');
		await composer.fill('Half a thought');
		await outside(page, 'pictures-picture-make');
		await expect.poll(() => lines(page).count(), POLL).toBe(2);
		await page.waitForTimeout(300);
		expect(await active(page)).toBe('');
		// Once they have left the field, the next call leads there again.
		await composer.blur();
		await outside(page, 'pictures-picture-make');
		await expect.poll(() => active(page), POLL).toBe('pictures');
	});

	it('follows the latest call, however long the place of an earlier one took to find (#5767)', async () => {
		const { page } = await desktop();
		await outside(page, 'pictures-picture-make');
		await log(page).getByRole('switch').click();
		await expect.poll(() => active(page), POLL).toBe('pictures');
		await kernelCall(page, 'app-close', {});
		// The first of the reads from here waits until it is let go.
		await log(page).evaluate((element) => {
			const { kernel } = element as unknown as {
				kernel: { call(name: string, ...rest: unknown[]): Promise<unknown> };
			};
			const call = kernel.call.bind(kernel);
			const held = new Promise<void>((resolve) => {
				(window as unknown as { letGo: () => void }).letGo = resolve;
			});
			kernel.call = async (name, ...rest) => {
				if (name !== 'section-get') return call(name, ...rest);
				kernel.call = call;
				const answer = await call(name, ...rest);
				await held;
				return answer;
			};
		});
		await outside(page, 'pictures-picture-make');
		await outside(page, 'pictures-picture-make');
		await expect.poll(() => active(page), POLL).toBe('pictures');
		await kernelCall(page, 'app-close', {});
		await page.evaluate(() => (window as unknown as { letGo: () => void }).letGo());
		await page.waitForTimeout(300);
		expect(await active(page)).toBe('');
	});

	it('reaches a call’s details by Tab in a compact window, both ways round (#5767)', async () => {
		const { page } = await desktop();
		await outside(page, 'pictures-picture-make');
		await expect.poll(() => shown(page), POLL).toBe('Claude Code');
		await page.setViewportSize({ width: 390, height: 844 });
		await kernelCall(page, 'layout-set', { compact: { drawer: 'agents' } });
		await page.locator('loam-agents dialog[open]').waitFor();
		const close = page.locator('loam-agents button.close');
		const atClose = () => close.evaluate((each) => each.matches(':focus'));
		const summary = lines(page).last().locator('summary');
		const atSummary = () => summary.evaluate((each) => each.matches(':focus'));
		await close.focus();
		await page.keyboard.press('Shift+Tab');
		expect(await atSummary()).toBe(true);
		await page.keyboard.press('Tab');
		expect(await atClose()).toBe(true);
		for (let press = 0; press < 8 && !(await atSummary()); press += 1)
			await page.keyboard.press('Tab');
		expect(await atSummary()).toBe(true);
	});

	it('keeps the tab as the pane closes and opens, and gives way to a message for the copilot', async () => {
		const { page } = await desktop();
		await outside(page, 'pictures-picture-make');
		await expect.poll(() => shown(page), POLL).toBe('Claude Code');
		const toggle = page.getByRole('button', { name: 'Agents', exact: true });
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

	it('keeps room below the tabs for a question of the copilot’s, and for a note, in a low window', async () => {
		const { page } = await desktop();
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
			const session = { id: 'cps_aaaaaaaaaaaaaaaa', taint: [{ source: 'mail' }] };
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
		const cards = copilot(page).locator('.cards');
		const card = cards.locator('violet-approval-card');
		await card.waitFor({ state: 'attached' });
		// In a window with room: a label the scroller's edge cuts in half reads to axe as one without contrast.
		expect(await axe(page)).toEqual([]);
		// Lower than the desktop allows, as a browser's window or a page zoomed in may be.
		await page.setViewportSize({ width: 1280, height: 300 });
		const room = () => cards.evaluate(({ clientHeight }) => clientHeight);
		await expect.poll(room, POLL).toBeGreaterThan(80);
		await card.getByRole('button', { name: 'Decline' }).click({ timeout: 5_000 });
		await expect
			.poll(() => page.evaluate(() => (window as unknown as { told: unknown[] }).told), POLL)
			.toEqual([{ notification: 'ntf_aaaaaaaaaaaaaaaa', answer: 'decline' }]);
		// Once it is answered what is left keeps a line, and no more.
		await expect.poll(room, POLL).toBeLessThan(40);
		expect(await room()).toBeGreaterThanOrEqual(16);
		// In the lowest window the desktop allows, all of the message box shows again.
		await page.setViewportSize({ width: 1280, height: 480 });
		const bottom = async (at: Locator) => {
			const box = await at.boundingBox();
			return box ? box.y + box.height : Number.NaN;
		};
		const pane = await bottom(page.locator('loam-agents'));
		await expect
			.poll(() => bottom(copilot(page).locator('violet-chat-composer')), POLL)
			.toBeLessThanOrEqual(pane);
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

	it('starts the next person at the end of their list, with nothing followed (#5767)', async () => {
		const { page } = await desktop();
		for (let call = 0; call < 24; call += 1) await outside(page, 'pictures-picture-list');
		await expect.poll(() => atEnd(page), POLL).toBe(true);
		await log(page).getByRole('switch').click();
		await expect.poll(() => active(page), POLL).toBe('pictures');
		await kernelCall(page, 'app-close', {});
		// The last one reads further up as they leave.
		await log(page)
			.locator('.lines')
			.evaluate((list) => {
				list.scrollTop = 0;
			});
		await page.waitForTimeout(100);
		const signedIn = await kernelCall(page, 'auth-sign-in', {
			method: 'credentials',
			email: 'person@example.com',
			password: 'x',
		});
		expect(signedIn).toMatchObject({ success: true });
		await expect.poll(() => lines(page).count(), POLL).toBe(0);
		for (let call = 0; call < 24; call += 1) await outside(page, 'pictures-picture-list');
		await expect.poll(() => lines(page).count(), POLL).toBe(24);
		await expect.poll(() => atEnd(page), POLL).toBe(true);
		expect(await active(page)).toBe('');
	});

	describe('where each connected agent works (#5682)', () => {
		const ONE = 'one'.padEnd(22, '1');
		const TWO = 'two'.padEnd(22, '2');
		const places = (page: Page) => log(page).locator('.places li');
		/** Each agent and where it works, without when it was last used. */
		const seen = (page: Page) =>
			places(page).evaluateAll((items) =>
				items.map((item) => [...item.children].slice(0, 2).map((part) => part.textContent))
			);
		const project = async (page: Page, name: string) => {
			const made = (await kernelCall(page, 'project-create', { name })) as { success: boolean };
			expect(made.success).toBe(true);
		};

		it('shows each agent’s project as it connects, chooses and is refused, by keyboard too', async () => {
			const { page, violations, errors } = await desktop();
			await project(page, 'Atlas');
			await tabs(page).nth(1).click();
			expect(await log(page).locator('.places').isVisible()).toBe(false);
			await outside(page, 'initialize', {}, 'claude-code', ONE);
			await expect
				.poll(() => seen(page), POLL)
				.toEqual([['Claude Code', 'Works in the workspace']]);
			// It is connected, so how to connect one is no longer said.
			expect(await log(page).locator('.empty').isVisible()).toBe(false);
			expect(await places(page).locator('.used').textContent()).toMatch(/^Last used \S/);

			await outside(page, 'connection-project-set', { project: 'atlas' }, 'claude-code', ONE);
			await expect.poll(() => seen(page), POLL).toEqual([['Claude Code', 'Works in “Atlas”']]);
			// A second window of the same tool: both are numbered, the newest first.
			await outside(page, 'initialize', {}, 'claude-code', TWO);
			await expect
				.poll(() => seen(page), POLL)
				.toEqual([
					['Claude Code (2)', 'Works in the workspace'],
					['Claude Code (1)', 'Works in “Atlas”'],
				]);
			await outside(page, 'connection-project-set', { project: 'nowhere' }, 'claude-code', TWO);
			await expect
				.poll(async () => (await seen(page))[0], POLL)
				.toEqual(['Claude Code (2)', 'Has no project: ask it to choose one']);
			// A project's new name shows with no call by an agent.
			await kernelCall(page, 'project-update', { project: 'atlas', name: 'Orchard' });
			await expect
				.poll(async () => (await seen(page))[1], POLL)
				.toEqual(['Claude Code (1)', 'Works in “Orchard”']);
			await log(page).locator('.places').focus();
			expect(await focused(page)).toContain('Claude Code (2)');
			await outside(page, 'pictures-picture-make', {}, 'claude-code', ONE);
			await expect.poll(() => lines(page).count(), POLL).toBe(1);
			for (const theme of ['light', 'dark', 'high-contrast'] as const) {
				await setTheme(page, theme);
				expect(await axe(page), theme).toEqual([]);
			}
			// The id of neither is anywhere in the page.
			const text = await page.evaluate(() => {
				const all = (root: ParentNode): string =>
					[...root.querySelectorAll('*')]
						.map((each) => each.outerHTML + (each.shadowRoot ? all(each.shadowRoot) : ''))
						.join('');
				return all(document);
			});
			expect(text).toContain('Claude Code (2)');
			expect(text).not.toContain(ONE);
			expect(text).not.toContain(TWO);
			expect(violations).toEqual([]);
			expect(errors).toEqual([]);
		});

		it('reads where they work when the tab is opened, though they came before', async () => {
			const { page } = await desktop();
			await outside(page, 'initialize', {}, 'claude-code', ONE);
			expect(await shown(page)).toBe('Copilot');
			await tabs(page).nth(1).click();
			await expect
				.poll(() => seen(page), POLL)
				.toEqual([['Claude Code', 'Works in the workspace']]);
		});

		it('keeps room for the calls when many are connected, in the lowest window', async () => {
			const { page } = await desktop();
			// The lowest the desktop allows.
			await page.setViewportSize({ width: 1280, height: 480 });
			for (let each = 0; each < 12; each += 1)
				await outside(page, 'initialize', {}, 'claude-code', `${each}`.padEnd(22, 'x'));
			const newest = '11'.padEnd(22, 'x');
			await outside(page, 'pictures-picture-delete', { picture: 'pic_7' }, 'claude-code', newest);
			await expect.poll(() => places(page).count(), POLL).toBe(12);
			// While it waits, the agents' list gives half its room to the question: without that the calls have 163 px.
			await expect
				.poll(
					() =>
						log(page)
							.locator('.lines')
							.evaluate((list) => list.clientHeight),
					POLL
				)
				.toBeGreaterThan(180);
			await lines(page).last().getByRole('button', { name: 'Decline' }).click({ timeout: 5_000 });
			await expect
				.poll(() => lines(page).locator('.state').allInnerTexts(), POLL)
				.toEqual(['Not run']);
			// A read that fails takes none of them away.
			const asked = await log(page).evaluate(async (element) => {
				const own = element as unknown as { kernel: unknown; show(which: string): void };
				const { kernel } = own;
				const calls: string[] = [];
				own.kernel = {
					call: async (name: string) => {
						calls.push(name);
						return { success: false };
					},
				};
				own.show('outside');
				await new Promise((resolve) => setTimeout(resolve, 50));
				own.kernel = kernel;
				return calls;
			});
			expect(asked).toEqual(['connection-list']);
			expect(await places(page).count()).toBe(12);
			// The newest is in view, and the rest are reached by the keyboard.
			expect((await seen(page))[0]?.[0]).toBe('Claude Code (12)');
			await log(page).locator('.places').focus();
			await page.keyboard.press('End');
			await expect.poll(() => places(page).last().isVisible(), POLL).toBe(true);
			await expect
				.poll(
					() =>
						log(page)
							.locator('.places')
							.evaluate((list) => list.scrollTop),
					POLL
				)
				.toBeGreaterThan(0);
		});

		it('keeps the project whole in a narrow window, and calls in view in a low one', async () => {
			const { page } = await desktop();
			await project(page, 'Atlas');
			// As long as a line gets: record ONE on another day so `placeWords` formats its full date from real data.
			const expectedUsed = await page.evaluate(() => {
				const real = Date.now;
				const earlier = new Date(real() - 2 * 86_400_000);
				earlier.setHours(23, 53, 0, 0);
				const stamp = earlier.getTime();
				(window as unknown as { restoreNow?: () => void }).restoreNow = () => {
					Date.now = real;
				};
				Date.now = () => stamp;
				return `Last used ${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(stamp)}`;
			});
			try {
				await outside(page, 'initialize', {}, 'claude-code', ONE);
				await outside(page, 'connection-project-set', { project: 'atlas' }, 'claude-code', ONE);
				await outside(page, 'pictures-picture-make', {}, 'claude-code', ONE);
			} finally {
				await page.evaluate(() => {
					const host = window as unknown as { restoreNow?: () => void };
					host.restoreNow?.();
					delete host.restoreNow;
				});
			}
			for (let each = 0; each < 3; each += 1)
				await outside(page, 'initialize', {}, 'claude-code', `${each}`.padEnd(22, 'x'));
			await expect.poll(() => places(page).count(), POLL).toBe(4);
			for (const height of [420, 300]) {
				await page.setViewportSize({ width: 1280, height });
				const line = lines(page).first();
				await line.scrollIntoViewIfNeeded();
				// Two calls' room at least, however little the pane has.
				await expect
					.poll(
						() =>
							log(page)
								.locator('.lines')
								.evaluate((list) => list.clientHeight),
						POLL
					)
					.toBeGreaterThanOrEqual(48);
				await expect.poll(() => line.locator('summary').isVisible(), POLL).toBe(true);
			}
			await page.setViewportSize({ width: 360, height: 640 });
			await kernelCall(page, 'layout-set', { compact: { drawer: 'agents' } });
			await page.locator('loam-agents dialog[open]').waitFor(POLL);
			// Find and measure in one step, retrying if a redraw or layout leaves no lines yet.
			let measured = { lines: 0, at: '', used: '' };
			await expect
				.poll(async () => {
					measured = await log(page).evaluate((element) => {
						const item = element.shadowRoot?.querySelector('.places li:last-child');
						const at = item?.querySelector<HTMLElement>('.at');
						const used = item?.querySelector<HTMLElement>('.used');
						if (!at || !used) return { lines: 0, at: '', used: '' };
						const range = element.ownerDocument.createRange();
						range.selectNodeContents(at);
						return {
							lines: new Set([...range.getClientRects()].map(({ top }) => top)).size,
							at: at.textContent ?? '',
							used: used.textContent ?? '',
						};
					});
					return measured.lines;
				}, POLL)
				.toBeGreaterThan(0);
			expect(measured.at).toBe('Works in “Atlas”');
			expect(measured.used).toBe(expectedUsed);
			expect(measured.lines).toBe(1);
		});

		it('leaves the next person nothing of the last one’s', async () => {
			const { page } = await desktop();
			await project(page, 'Atlas');
			await tabs(page).nth(1).click();
			await outside(page, 'initialize', {}, 'claude-code', ONE);
			await outside(page, 'connection-project-set', { project: 'atlas' }, 'claude-code', ONE);
			await expect.poll(() => seen(page), POLL).toEqual([['Claude Code', 'Works in “Atlas”']]);
			await kernelCall(page, 'auth-sign-in', {
				method: 'credentials',
				email: 'person@example.com',
				password: 'x',
			});
			await expect.poll(() => seen(page), POLL).toEqual([]);
			// The box goes with the next drawing, just after its lines.
			await expect.poll(() => log(page).locator('.places').isVisible(), POLL).toBe(false);
		});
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
