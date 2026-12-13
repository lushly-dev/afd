// biome-ignore-all lint/performance/useDomNodeTextContent: innerText() here is Playwright's locator method, which reads the rendered text the tests assert

/**
 * @fileoverview The copilot page in Chromium, served by the real server (`/chat`, `/mcp`, the
 * page, its Content-Security-Policy) in this process, with a scripted model in place of Gemini.
 * The copilot adds a todo the list then shows, narrows the view on screen (job 6), waits for the
 * person to approve or deny a clear, and in look-only mode is refused a change (job 10).
 * Build the page and the backend first: `pnpm build`.
 */

import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer as createNetServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { setStore, TodoStore } from '@afd/example-todo-ts/store';
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createChatBackend } from '../../backend/src/chat.js';
import { type ChatServer, createChatServer } from '../../backend/src/chat-http.js';
import { Copilot, type ModelCall, type ModelMessage } from '../../backend/src/copilot.js';
import { loadChatServerConfig } from '../../backend/src/http-security.js';
import { createTodoServices, type TodoServices } from '../../backend/src/services.js';

const DIST = fileURLToPath(new URL('../dist/', import.meta.url));

function freePort(): Promise<number> {
	return new Promise((done, fail) => {
		const server = createNetServer();
		server.once('error', fail);
		server.listen(0, '127.0.0.1', () => {
			const address = server.address();
			server.close(() => done(typeof address === 'object' && address ? address.port : 0));
		});
	});
}

/** What the scripted model does for a message: its tool calls, then its answer. */
const SCRIPT: { match: RegExp; calls: ModelCall[]; answer: (result: unknown) => string }[] = [
	{
		match: /tomatoes/,
		calls: [{ name: 'todo-create', args: { title: 'Water the tomatoes', priority: 'high' } }],
		answer: () => 'Added it.',
	},
	{
		match: /urgent/,
		calls: [
			{
				name: 'view-state-set',
				args: { id: 'todo-filter', state: { status: 'pending', priority: 'high' } },
			},
		],
		answer: () => 'The list shows your urgent open todos.',
	},
	{
		match: /clear/i,
		calls: [{ name: 'todo-clear', args: {} }],
		answer: (result) =>
			(result as { success?: boolean } | undefined)?.success ? 'Cleared.' : 'Not cleared.',
	},
	{
		match: /sneak/,
		calls: [{ name: 'todo-create', args: { title: 'Sneaked in' } }],
		answer: () => 'I am only looking.',
	},
	{
		match: /peek-controls/,
		calls: [{ name: 'control-list', args: {} }],
		answer: () => 'Controls are not allowed in look mode.',
	},
];

/** A model that follows {@link SCRIPT}: the calls in its first round, then the answer. */
const model = {
	async respond({ messages }: { messages: readonly ModelMessage[] }) {
		const first = messages[0];
		if (first?.role === 'user' && /draft/i.test(first.text)) {
			const last = messages.at(-1);
			if (last?.role !== 'tool') {
				return { calls: [{ name: 'control-list', args: {} }] };
			}
			const firstResult = last.results[0];
			if (firstResult?.name === 'control-list') {
				const controls =
					(
						firstResult.result as {
							data?: { controls?: Array<{ id: string; rev?: string }> };
						}
					).data?.controls ?? [];
				const titleRev = controls.find((c) => c.id === 'title')?.rev ?? '';
				const priorityRev = controls.find((c) => c.id === 'priority')?.rev ?? '';
				// Two separate control-set calls in one round (matching a live model filling fields one by one).
				return {
					calls: [
						{
							name: 'control-set',
							args: {
								values: [{ id: 'title', value: 'Buy potting soil', rev: titleRev }],
							},
						},
						{
							name: 'control-set',
							args: {
								values: [{ id: 'priority', value: 'High', rev: priorityRev }],
							},
						},
					],
				};
			}
			return {
				text: 'I filled the add-todo form for you. Review it and click Add, or take it back.',
				calls: [],
			};
		}
		const step = SCRIPT.find(({ match }) => first?.role === 'user' && match.test(first.text));
		if (!step) return { text: 'I did not follow that.', calls: [] };
		const last = messages.at(-1);
		if (last?.role !== 'tool') return { calls: step.calls };
		return { text: step.answer(last.results[0]?.result), calls: [] };
	},
};

let browser: Browser;
let chat: ChatServer;
let services: TodoServices;
let pageUrl: string;
let store: TodoStore;

beforeAll(async () => {
	if (!existsSync(`${DIST}index.html`)) throw new Error('Build the page first: pnpm build');
	const port = await freePort();
	const env = { CHAT_PORT: String(port) };
	const config = loadChatServerConfig(env);
	services = createTodoServices(env, config);
	chat = createChatServer(config, {
		chat: createChatBackend(new Copilot({ registry: services.registry, model }), () => {}),
		mcp: services.mcp,
		frontendDir: DIST,
		onError: () => {},
	});
	await new Promise<void>((ready) => chat.server.listen(port, '127.0.0.1', ready));
	pageUrl = `http://127.0.0.1:${port}/`;
	browser = await chromium.launch();
});

afterAll(async () => {
	await browser?.close();
	services?.mcp.dispose();
	chat?.server.closeAllConnections();
	await new Promise((done) => chat?.server.close(() => done(undefined)));
});

beforeEach(() => {
	store = new TodoStore();
	setStore(store);
});

async function openPage(colorScheme: 'light' | 'dark' = 'light'): Promise<Page> {
	const context = await browser.newContext({
		viewport: { width: 1400, height: 900 },
		colorScheme,
	});
	const page = await context.newPage();
	const errors: string[] = [];
	page.on('pageerror', (error) => errors.push(error.message));
	await page.goto(pageUrl);
	await page.waitForFunction(() => document.documentElement.dataset.ready === 'true');
	expect(errors).toEqual([]);
	return page;
}

async function ask(page: Page, message: string): Promise<void> {
	const field = page.locator('violet-text-field.copilot-input input');
	await field.fill(message);
	await field.press('Enter');
}

/** The copilot's last answer, once its turn has ended. */
async function lastAnswer(page: Page): Promise<string> {
	const last = page.locator('.copilot-entry violet-message').last();
	await expect.poll(() => last.getAttribute('streaming')).toBeNull();
	return last.locator('violet-message-text').innerText();
}

describe('the copilot page', () => {
	it('adds a todo the list then shows, as the copilot', async () => {
		const page = await openPage();
		await ask(page, 'Remind me to water the tomatoes');

		await page.locator('li.todo', { hasText: 'Water the tomatoes' }).waitFor();
		expect(await lastAnswer(page)).toBe('Added it.');
		const card = page.locator('violet-tool-call-card.copilot-call');
		expect(await card.getAttribute('tool-name')).toBe('todo-create');
		expect(await card.getAttribute('state')).toBe('output-available');
		await expect.poll(() => page.locator('.history-list').innerText()).toContain('agent');
		await page.context().close();
	});

	it('narrows the list on screen when asked to show something (job 6)', async () => {
		store.create({ title: 'Urgent and open', priority: 'high' });
		store.create({ title: 'Can wait', priority: 'low' });
		const page = await openPage();
		await ask(page, 'Show only my urgent open todos');

		expect(await lastAnswer(page)).toBe('The list shows your urgent open todos.');
		await expect
			.poll(() =>
				page
					.locator('violet-segmented-control.filter-status')
					.evaluate((element) => (element as HTMLInputElement).value)
			)
			.toBe('pending');
		await expect.poll(() => page.locator('li.todo', { hasText: 'Can wait' }).count()).toBe(0);
		expect(await page.locator('li.todo', { hasText: 'Urgent and open' }).count()).toBe(1);
		await page.context().close();
	});

	it('clears completed todos only once the person approves, in the panel', async () => {
		const done = store.create({ title: 'Picked the beans' });
		store.toggle(done.id);
		const page = await openPage();
		await ask(page, 'Clear the done ones');

		const card = page.locator('violet-approval-card.copilot-approval');
		await expect.poll(() => card.innerText()).toContain('Remove the completed todos for good');
		expect(store.count()).toBe(1);
		await card.getByRole('button', { name: /approve/i }).click();

		expect(await lastAnswer(page)).toBe('Cleared.');
		expect(await card.getAttribute('state')).toBe('approved');
		expect(store.count()).toBe(0);
		await expect
			.poll(() => page.locator('li.todo', { hasText: 'Picked the beans' }).count())
			.toBe(0);
		await page.context().close();
	});

	it('keeps everything when the person denies the clear', async () => {
		const done = store.create({ title: 'Dug the potatoes' });
		store.toggle(done.id);
		const page = await openPage();
		await ask(page, 'Clear the done ones');

		const card = page.locator('violet-approval-card.copilot-approval');
		await card.getByRole('button', { name: /deny/i }).click();

		expect(await lastAnswer(page)).toBe('Not cleared.');
		expect(await card.getAttribute('state')).toBe('denied');
		expect(store.count()).toBe(1);
		await page.context().close();
	});

	it('is refused a change in look-only mode (job 10)', async () => {
		const page = await openPage();
		await page
			.locator('violet-segmented-control.copilot-mode violet-segment[value="look"]')
			.click();
		await ask(page, 'sneak a todo in');

		expect(await lastAnswer(page)).toBe('I am only looking.');
		const card = page.locator('violet-tool-call-card.copilot-call');
		expect(await card.getAttribute('state')).toBe('output-error');
		expect(await card.innerText()).toContain('COMMAND_NOT_ALLOWED');
		expect(store.count()).toBe(0);

		// Job 17 (panels-not-contents): look mode also withholds form controls.
		await ask(page, 'peek-controls');
		await expect.poll(() => page.locator('.copilot-entry').count()).toBe(4);
		expect(await lastAnswer(page)).toBe('Controls are not allowed in look mode.');
		const controlCard = page.locator('violet-tool-call-card.copilot-call').last();
		expect(await controlCard.getAttribute('state')).toBe('output-error');
		expect(await controlCard.innerText()).toContain('COMMAND_NOT_ALLOWED');
		await page.context().close();
	});

	it('fills the tag-bound Violet form as a draft, marks filled controls, and lets the person edit and take it back (Phase D)', async () => {
		const page = await openPage();
		await ask(page, 'Draft a high-priority todo to buy potting soil');

		expect(await lastAnswer(page)).toContain('filled the add-todo form');
		// Draft only: nothing submitted to the backend store yet (job 12).
		expect(store.count()).toBe(0);

		const titleEl = page.locator('violet-text-field.add-title');
		const priorityEl = page.locator('violet-select.add-priority');
		expect(await titleEl.evaluate((el) => (el as HTMLInputElement).value)).toBe('Buy potting soil');
		expect(await priorityEl.evaluate((el) => (el as HTMLInputElement).value)).toBe('high');
		// Both filled controls are marked for the person (job 15), described for screen readers,
		// and Take back is offered.
		expect(await titleEl.getAttribute('data-agent-filled')).not.toBeNull();
		expect(await priorityEl.getAttribute('data-agent-filled')).not.toBeNull();
		expect(await titleEl.getAttribute('aria-describedby')).toBe('draft-filled-hint');
		await expect
			.poll(() => page.locator('.draft-status[role="status"]').textContent())
			.toContain('Copilot filled the form');
		const takeBack = page.locator('violet-button.draft-take-back');
		await takeBack.waitFor();

		// First verify Take back reverts BOTH fields written by the two separate control-set calls.
		await takeBack.click();
		await expect.poll(() => titleEl.evaluate((el) => (el as HTMLInputElement).value)).toBe('');
		await expect
			.poll(() => priorityEl.evaluate((el) => (el as HTMLInputElement).value))
			.toBe('medium');
		await expect.poll(() => titleEl.getAttribute('data-agent-filled')).toBeNull();
		await expect.poll(() => priorityEl.getAttribute('data-agent-filled')).toBeNull();
		await expect.poll(() => takeBack.count()).toBe(0);

		// Draft again, then the person edits the title themselves: its mark clears while priority stays
		// marked, and Take back reverts only priority while keeping the person's title.
		await ask(page, 'Draft a high-priority todo to buy potting soil');
		await expect.poll(() => page.locator('.copilot-entry').count()).toBe(4);
		await lastAnswer(page);
		await expect.poll(() => titleEl.getAttribute('data-agent-filled')).not.toBeNull();
		await expect.poll(() => priorityEl.getAttribute('data-agent-filled')).not.toBeNull();

		const innerInput = titleEl.locator('input');
		await innerInput.fill('Buy organic potting soil');
		await expect.poll(() => titleEl.getAttribute('data-agent-filled')).toBeNull();
		expect(await priorityEl.getAttribute('data-agent-filled')).not.toBeNull();

		await takeBack.click();
		await expect
			.poll(() => priorityEl.evaluate((el) => (el as HTMLInputElement).value))
			.toBe('medium');
		expect(await titleEl.evaluate((el) => (el as HTMLInputElement).value)).toBe(
			'Buy organic potting soil'
		);
		await expect.poll(() => priorityEl.getAttribute('data-agent-filled')).toBeNull();
		await expect.poll(() => takeBack.count()).toBe(0);

		// The person then submits the reviewed form themselves.
		await page.locator('violet-button.add-submit').click();
		await page.locator('li.todo', { hasText: 'Buy organic potting soil' }).waitFor();
		expect(store.count()).toBe(1);
		await page.context().close();
	});

	it('keeps what it already shows in place, and focus in the panel, as turns go on', async () => {
		const done = store.create({ title: 'Shelled the peas' });
		store.toggle(done.id);
		const page = await openPage();
		const focusInPanel = () =>
			page.evaluate(() => document.activeElement?.closest('.copilot-input') !== null);
		await ask(page, 'Remind me to water the tomatoes');
		await lastAnswer(page);
		expect(await focusInPanel()).toBe(true);
		// Tag the first message's element: a later turn must not rebuild it
		await page.evaluate(() => {
			(document.querySelector('.copilot-entry') as HTMLElement).dataset.seen = 'yes';
		});

		await ask(page, 'Clear the done ones');
		const approve = page
			.locator('violet-approval-card.copilot-approval')
			.getByRole('button', { name: /approve/i });
		await approve.focus();
		await page.keyboard.press('Enter');
		expect(await lastAnswer(page)).toBe('Cleared.');

		expect(await page.locator('.copilot-entry[data-seen="yes"]').count()).toBe(1);
		expect(await focusInPanel()).toBe(true);
		await expect.poll(() => page.locator('.copilot-status').innerText()).toBe('Cleared.');
		await page.context().close();
	});

	it('separates the copilot panel with a surface step instead of border dividers', async () => {
		const page = await openPage('light');
		const readPanel = () =>
			page.evaluate(() => {
				const panelEl = document.querySelector('todo-copilot');
				if (!panelEl) throw new Error('Expected todo-copilot');
				const panel = getComputedStyle(panelEl);
				const body = getComputedStyle(document.body);
				return {
					bodyBg: body.backgroundColor,
					panelBg: panel.backgroundColor,
					borderLeftWidth: panel.borderLeftWidth,
					borderTopWidth: panel.borderTopWidth,
				};
			});

		const wide = await readPanel();
		expect(wide.bodyBg).toBe('rgb(244, 240, 234)');
		expect(wide.panelBg).toBe('rgb(248, 249, 243)');
		expect(wide.borderLeftWidth).toBe('0px');
		expect(wide.borderTopWidth).toBe('0px');

		await page.emulateMedia({ forcedColors: 'active' });
		const wideForced = await readPanel();
		expect(wideForced.borderLeftWidth).toBe('1px');
		expect(wideForced.borderTopWidth).toBe('0px');

		await page.emulateMedia({ forcedColors: 'none' });
		await page.setViewportSize({ width: 900, height: 900 });
		const narrow = await readPanel();
		expect(narrow.bodyBg).toBe('rgb(244, 240, 234)');
		expect(narrow.panelBg).toBe('rgb(248, 249, 243)');
		expect(narrow.borderLeftWidth).toBe('0px');
		expect(narrow.borderTopWidth).toBe('0px');

		await page.emulateMedia({ forcedColors: 'active' });
		const narrowForced = await readPanel();
		expect(narrowForced.borderLeftWidth).toBe('0px');
		expect(narrowForced.borderTopWidth).toBe('1px');
		await page.context().close();
	});

	it('has no serious or critical accessibility violations after a turn', async () => {
		const page = await openPage();
		await ask(page, 'Remind me to water the tomatoes');
		await lastAnswer(page);
		// The page's CSP forbids inline script, so axe goes in through evaluate, not a script tag
		await page.evaluate(
			readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8')
		);
		const violations = await page.evaluate(async () => {
			const result = await (
				globalThis as unknown as {
					axe: { run(): Promise<{ violations: { id: string; impact: string }[] }> };
				}
			).axe.run();
			return result.violations
				.filter((violation) => violation.impact === 'serious' || violation.impact === 'critical')
				.map((violation) => `${violation.impact}: ${violation.id}`);
		});
		expect(violations).toEqual([]);
		await page.context().close();
	});
});
