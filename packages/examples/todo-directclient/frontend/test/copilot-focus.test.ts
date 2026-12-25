/**
 * @fileoverview Where typing goes when the copilot's turn ends while the person fills in the to-do
 * form. The built page in Chromium on the real server; the model answers when the test lets it.
 * Build the page and the backend first: `pnpm build`.
 */

import type { AddressInfo } from 'node:net';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { setStore, TodoStore } from '@afd/example-todo-ts/store';
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createChatBackend } from '../../backend/src/chat.js';
import { type ChatServer, createChatServer } from '../../backend/src/chat-http.js';
import { Copilot } from '../../backend/src/copilot.js';
import { loadChatServerConfig } from '../../backend/src/http-security.js';
import { createTodoServices, type TodoServices } from '../../backend/src/services.js';

let answerNow = () => {};
let mayAnswer = Promise.resolve();
const model = {
	async respond() {
		await mayAnswer;
		return { text: 'Here you are.', calls: [] };
	},
};

let browser: Browser;
let chat: ChatServer;
let services: TodoServices;
let pageUrl: string;

function freePort(): Promise<number> {
	return new Promise((done) => {
		const server = createServer();
		server.listen(0, '127.0.0.1', () => {
			const { port } = server.address() as AddressInfo;
			server.close(() => done(port));
		});
	});
}

beforeAll(async () => {
	setStore(new TodoStore());
	const port = await freePort();
	const env = { CHAT_PORT: String(port) };
	const config = loadChatServerConfig(env);
	services = createTodoServices(env, config);
	chat = createChatServer(config, {
		chat: createChatBackend(new Copilot({ registry: services.registry, model }), () => {}),
		mcp: services.mcp,
		frontendDir: fileURLToPath(new URL('../dist/', import.meta.url)),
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

/** The page with a question sent to the copilot, which is still working on it. */
async function askedPage(): Promise<Page> {
	const page = await browser.newPage();
	await page.goto(pageUrl);
	await page.waitForFunction(() => document.documentElement.dataset.ready === 'true');
	// Set before asking, so that an answer released before the model is asked still counts
	mayAnswer = new Promise((release) => {
		answerNow = release;
	});
	const field = page.locator('violet-text-field.copilot-input input');
	await field.fill('What is left to do?');
	await field.press('Enter');
	await page.locator('.copilot-entry').nth(1).waitFor();
	return page;
}

const answered = (page: Page) => page.getByText('Here you are.').first().waitFor();
const title = (page: Page) => page.locator('violet-text-field.add-title input');

describe('typing a to-do around the end of a copilot turn', () => {
	it('keeps the title when the turn ended before it was typed', async () => {
		const page = await askedPage();
		answerNow();
		await answered(page);
		await title(page).click();
		await page.keyboard.type('Buy bread');
		expect(await title(page).inputValue(), 'to-do title').toBe('Buy bread');
		await page.close();
	});

	it('keeps the title when the turn ends while it is typed', async () => {
		const page = await askedPage();
		await title(page).click();
		await page.keyboard.type('Buy ');
		answerNow();
		await answered(page);
		await page.keyboard.type('bread');
		expect(await title(page).inputValue(), 'to-do title').toBe('Buy bread');
		await page.close();
	});
});

describe('focus at the end of a copilot turn the person stayed with', () => {
	const field = (page: Page) => page.locator('violet-text-field.copilot-input input');

	it('goes to the next question from elsewhere in the panel', async () => {
		const page = await askedPage();
		await page.locator('violet-segment[value="look"]').click();
		expect(
			await page.evaluate(() => document.activeElement?.closest('.copilot-mode') != null)
		).toBe(true);
		answerNow();
		await answered(page);
		await page.keyboard.type('And tomorrow?');
		expect(await field(page).inputValue(), 'next question').toBe('And tomorrow?');
		await page.close();
	});

	it('goes to the next question when nothing has focus', async () => {
		const page = await askedPage();
		await page.evaluate(() => (document.activeElement as HTMLElement).blur());
		expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
		answerNow();
		await answered(page);
		await page.keyboard.type('And tomorrow?');
		expect(await field(page).inputValue(), 'next question').toBe('And tomorrow?');
		await page.close();
	});
});
