/**
 * The copilot's code fails to load once (#5855, #5706): the panel says that the turn failed and takes another message
 * without Stop, and that message asks the network for the file again. In every engine, because each decides for itself
 * whether a module that failed to load is fetched again.
 */

import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	agentCall,
	type DeploymentSite,
	deploymentEntry,
	ENGINE,
	kernelCall,
	launchEngine,
	openShell,
	packApp,
	serveDeployment,
	settle,
	surfacesIdle,
} from './harness';

let browser: Browser;
let site: DeploymentSite;

beforeAll(async () => {
	site = await serveDeployment({
		config: [
			'deployment_version = 4',
			'',
			deploymentEntry('hello', await packApp('hello')),
			'',
			'[copilot]',
			'default = "scripted"',
			'',
			'[[copilot.providers]]',
			'id = "scripted"',
			'kind = "test"',
			'model = "script"',
		].join('\n'),
		sandbox: true,
	});
	browser = await launchEngine();
});
afterAll(async () => {
	await browser?.close();
	await site?.close();
});

/** What the panel holds: its status and notice, and the text of each message in its thread. */
const panelState = (page: Page) =>
	page.evaluate(() => {
		const panel = document
			.querySelector('loam-shell')
			?.shadowRoot?.querySelector('loam-copilot-panel') as unknown as {
			status: string;
			notice: string;
			shadowRoot: ShadowRoot;
		};
		const texts = [...panel.shadowRoot.querySelectorAll('violet-message')].map(
			(message) => `${message.getAttribute('message-role')}: ${message.textContent}`
		);
		return { status: panel.status, notice: panel.notice, texts };
	});

/** The state of the only session's first turn, as the kernel has it. */
async function firstTurn(page: Page): Promise<string | undefined> {
	const listed = (await kernelCall(page, 'copilot-session-list', {})) as {
		data: { sessions: Array<{ id: string }> };
	};
	const session = listed.data.sessions[0]?.id;
	if (!session) return undefined;
	const got = (await kernelCall(page, 'copilot-session-get', { session })) as {
		data: { turns: Array<{ state: string }> };
	};
	return got.data.turns[0]?.state;
}

describe(`the copilot’s code that did not load, in ${ENGINE} (#5855)`, () => {
	it('fails the turn in the panel, then loads and answers the next message once', async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		// The first request is held until the turn waits on it too: one refused at once is asked for again by the turn
		// itself, which then runs.
		let asked = 0;
		let refuse = () => {};
		const refused = new Promise<void>((resolve) => {
			refuse = resolve;
		});
		await page.route(/\/assets\/copilot-[\w-]{8}\.js$/, async (route) => {
			asked += 1;
			if (asked > 1) return route.continue();
			await refused;
			return route.abort();
		});
		await agentCall(page, 'layout-set', { agents: { open: true } });
		await page.waitForFunction(() =>
			Boolean(document.querySelector('loam-shell')?.shadowRoot?.querySelector('loam-copilot-panel'))
		);
		await surfacesIdle(page);
		const composer = page.locator('loam-copilot-panel violet-chat-composer textarea');
		await composer.fill('First');
		await composer.press('Enter');
		await expect.poll(() => firstTurn(page), { timeout: 15_000 }).toBe('running');
		await settle(page);
		expect(await panelState(page)).toMatchObject({ status: 'streaming', notice: '' });
		expect(asked).toBe(1);
		refuse();
		await expect
			.poll(() => panelState(page), { timeout: 15_000 })
			.toMatchObject({
				status: 'ready',
				notice: expect.stringContaining('Send it again'),
				// The client's own empty answer, as beside every turn that failed before it said anything.
				texts: ['user: First', 'assistant: '],
			});
		expect(asked).toBe(1);

		await composer.fill('Second');
		await composer.press('Enter');
		await expect.poll(() => asked, { message: 'the file was never asked for again' }).toBe(2);
		await expect
			.poll(() => panelState(page), { timeout: 15_000 })
			.toEqual({
				status: 'ready',
				notice: '',
				texts: ['user: First', 'assistant: ', 'user: Second', 'assistant: No script'],
			});
		await opened.context.close();
	});
});
