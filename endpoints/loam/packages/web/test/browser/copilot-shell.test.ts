/**
 * Phase 5's step 2 in the browser (phase 5 specification, 3.2, 4.1 and step 1's seams, #1507): the built shell, served
 * as a deployer serves it, with a version 4 deployment whose `[copilot]` names the test provider and no view app. The
 * shell turns its panel on from the projection, `deployment write` names the sandbox origin in `frame-src` for the
 * copilot alone, and a turn runs through the production wiring: the lazy chunk, the frame on the sandbox origin, the
 * page's transport and the kernel's halves. And the panel beside an app's own panel passes axe in each theme, which in
 * step 1 failed `scrollable-region-focusable`.
 */

import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	agentCall,
	axe,
	type DeploymentSite,
	deploymentEntry,
	focused,
	kernelCall,
	openApp,
	openShell,
	packApp,
	serveDeployment,
	surfacesIdle,
} from './harness';

let browser: Browser;
let site: DeploymentSite;
/** Section 16's row for opening the panel to an interactive input, p95 over 20 opens (16): step 3 measured 55 ms in Chromium on a
 * loaded machine; its measurement plus 25% is within a CI runner's noise, so the row is 150 ms, under D115. */
const PANEL_OPEN_P95_MS = 150;

const COPILOT = [
	'[copilot]',
	'default = "scripted"',
	'',
	'[[copilot.providers]]',
	'id = "scripted"',
	'kind = "test"',
	'model = "script"',
].join('\n');

beforeAll(async () => {
	site = await serveDeployment({
		config: [
			'deployment_version = 4',
			'',
			deploymentEntry('tally', await packApp('tally')),
			'',
			deploymentEntry('hello', await packApp('hello')),
			'',
			COPILOT,
		].join('\n'),
		sandbox: true,
	});
	browser = await chromium.launch();
});
afterAll(async () => {
	await browser?.close();
	await site?.close();
});

/** The copilot's panel in the shell's panel part, once it has loaded. */
async function openPanel(page: Page): Promise<void> {
	await agentCall(page, 'layout-set', { panel: { open: true } });
	await page.waitForFunction(() =>
		Boolean(
			document
				.querySelector('loam-shell')
				?.shadowRoot?.querySelector('loam-panel loam-copilot-panel')
		)
	);
	await surfacesIdle(page);
}

describe('the copilot named by the deployment (step 2)', () => {
	it('projects the provider, frames the sandbox origin with no view app, and lists the provider', async () => {
		expect(site.projection.copilot).toEqual({
			default: 'scripted',
			providers: [{ id: 'scripted', kind: 'test', model: 'script' }],
		});
		const opened = await openShell(browser, site.origin);
		const policy = await opened.page.evaluate(
			() =>
				document
					.querySelector('meta[http-equiv="Content-Security-Policy"]')
					?.getAttribute('content') ?? ''
		);
		expect(policy).toContain(`frame-src ${site.sandbox?.origin};`);
		const listed = await kernelCall(opened.page, 'copilot-provider-list', {});
		expect(listed).toMatchObject({
			success: true,
			data: { providers: [{ id: 'scripted', kind: 'test', model: 'script', default: true }] },
		});
		// Nothing of the copilot loads before a turn: no frame yet.
		expect(await opened.page.locator('iframe[data-loam-copilot]').count()).toBe(0);
		await opened.context.close();
	});

	it('runs a turn through the production wiring: the frame on the sandbox origin and the page’s test provider', async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		await openPanel(page);
		const composer = page.locator('loam-copilot-panel violet-chat-composer textarea');
		await composer.fill('Hello');
		await composer.press('Enter');
		await page.waitForFunction(() =>
			(
				document.querySelector('loam-shell')?.shadowRoot?.querySelector('loam-copilot-panel')
					?.shadowRoot?.textContent ?? ''
			).includes('No script')
		);
		const frame = page.locator('iframe[data-loam-copilot]');
		expect(await frame.getAttribute('sandbox')).toBe('allow-scripts');
		expect(await frame.getAttribute('src')).toBe(
			`${site.sandbox?.origin}/sandbox/copilot/index.html`
		);
		const sessions = (await kernelCall(page, 'copilot-session-list', {})) as {
			data: { sessions: Array<{ id: string; provider: string }> };
		};
		expect(sessions.data.sessions[0]?.provider).toBe('scripted');
		const sessionId = sessions.data.sessions[0]?.id;
		let turn: { state: string; reply: string } | undefined;
		await expect
			.poll(
				async () => {
					const got = (await kernelCall(page, 'copilot-session-get', {
						session: sessionId,
					})) as { data: { turns: Array<{ state: string; reply: string }> } };
					turn = got.data.turns[0];
					return Boolean(turn && turn.state !== 'running');
				},
				{ timeout: 15_000 }
			)
			.toBe(true);
		expect(turn).toMatchObject({ state: 'done', reply: 'No script' });
		expect(opened.violations).toEqual([]);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('passes axe with the copilot beside tally’s own panel, in each theme (#1507)', async () => {
		for (const theme of ['light', 'dark', 'high-contrast'] as const) {
			const opened = await openShell(browser, site.origin, {
				viewport: { width: 1600, height: 900 },
				reducedMotion: 'reduce',
			});
			const { page } = opened;
			await agentCall(page, 'appearance-set', { theme });
			await openApp(page, 'tally');
			await page.locator('tally-history').waitFor();
			await openPanel(page);
			expect(await axe(page), theme).toEqual([]);
			await opened.context.close();
		}
	});

	it('keeps the panel part reachable by keyboard when it scrolls with nothing focusable in it (#1507)', async () => {
		// Step 1's failure, made on purpose: a short window, tally's panel, and the copilot's composer disabled, so the
		// part's scroller overflows and holds no focusable element of its own.
		const opened = await openShell(browser, site.origin, {
			viewport: { width: 1600, height: 560 },
			reducedMotion: 'reduce',
		});
		const { page } = opened;
		await openApp(page, 'tally');
		await page.locator('tally-history').waitFor();
		await agentCall(page, 'layout-set', { panel: { open: true, height: 120 } });
		await openPanel(page);
		await page.evaluate(() => {
			const panel = document
				.querySelector('loam-shell')
				?.shadowRoot?.querySelector('loam-copilot-panel') as unknown as { unavailable: boolean };
			panel.unavailable = true;
		});
		await surfacesIdle(page);
		const body = await page.evaluate(() => {
			const element = document
				.querySelector('loam-shell')
				?.shadowRoot?.querySelector('loam-panel')
				?.shadowRoot?.querySelector('.body') as HTMLElement;
			return {
				scrolls: element.scrollHeight > element.clientHeight + 1,
				tabindex: element.getAttribute('tabindex'),
			};
		});
		expect(body).toEqual({ scrolls: true, tabindex: '0' });
		expect(await axe(page)).toEqual([]);
		await opened.context.close();
	});

	it('section 16: opens the panel to an interactive input, p95 over 20 opens, within its row', async () => {
		const times: number[] = [];
		for (let index = 0; index < 20; index += 1) {
			const opened = await openShell(browser, site.origin, {
				viewport: { width: 1600, height: 900 },
			});
			const { page } = opened;
			const started = await page.evaluate(() => performance.now());
			await agentCall(page, 'layout-set', { panel: { open: true } });
			const ready = await page.evaluate(async () => {
				const input = () =>
					document
						.querySelector('loam-shell')
						?.shadowRoot?.querySelector('loam-copilot-panel')
						?.shadowRoot?.querySelector('violet-chat-composer');
				for (;;) {
					const composer = input() as (HTMLElement & { disabled?: boolean }) | null | undefined;
					if (composer?.isConnected && !composer.hasAttribute('disabled')) return performance.now();
					await new Promise((resolve) => requestAnimationFrame(resolve));
				}
			});
			times.push(ready - started);
			await opened.context.close();
		}
		const p95 = [...times].sort((a, b) => a - b)[Math.ceil(0.95 * times.length) - 1] as number;
		expect(p95).toBeLessThan(PANEL_OPEN_P95_MS);
	});

	it('moves focus to the copilot’s message box when Panel opens it, so Enter does not close it again (phase 8 Trial B)', async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		await page.locator('loam-titlebar button[data-toggle="panel"]').click();
		const landed = async () => {
			const at = await focused(page);
			return `${at.hosts.includes('loam-copilot-panel')} ${at.tag}`;
		};
		await expect
			.poll(landed)
			.toBe('true textarea')
			.catch(async (error: Error) => {
				// Where the panel stood when focus did not land, since only a CI runner has shown it.
				const state = await page
					.evaluate(() => {
						const shell = document.querySelector('loam-shell');
						const panel = shell?.shadowRoot?.querySelector('loam-panel loam-copilot-panel');
						const composer = panel?.shadowRoot?.querySelector('violet-chat-composer') as
							| (HTMLElement & { textareaEl?: Element | null })
							| null
							| undefined;
						return {
							panel: (shell as HTMLElement | null)?.dataset.panel,
							mounted: Boolean(panel),
							disabled: composer?.hasAttribute('disabled'),
							field: Boolean(composer?.textareaEl),
							visibility: document.visibilityState,
							focus: document.hasFocus(),
						};
					})
					// A page that crashed or closed keeps the assertion's own message.
					.catch((reason: unknown) => ({ unread: String(reason) }));
				throw new Error(
					`${error.message}; ${JSON.stringify(state)}; errors ${JSON.stringify(opened.errors)}`
				);
			});
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('mounts the copilot in a panel restored open after a reload, not an empty part (phase 8 Trial B)', async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		await openPanel(page);
		await page.reload();
		await page.waitForFunction(
			() =>
				Boolean(
					document
						.querySelector('loam-shell')
						?.shadowRoot?.querySelector('loam-panel > loam-copilot-panel')
				),
			undefined,
			{ timeout: 10_000 }
		);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('keeps the message box in view when the conversation outgrows the panel: the thread scrolls (phase 8 Trial B)', async () => {
		const opened = await openShell(browser, site.origin, {
			viewport: { width: 1600, height: 900 },
		});
		const { page } = opened;
		await agentCall(page, 'layout-set', { panel: { open: true, height: 240 } });
		await openPanel(page);
		// A conversation taller than the part, as Trial B's builder session grew.
		await page.evaluate(() => {
			const tall = document.createElement('div');
			tall.style.blockSize = '2000px';
			document
				.querySelector('loam-shell')
				?.shadowRoot?.querySelector('loam-copilot-panel')
				?.shadowRoot?.querySelector('.thread')
				?.append(tall);
		});
		await surfacesIdle(page);
		const box = await page.evaluate(() => {
			const shell = document.querySelector('loam-shell')?.shadowRoot;
			const body = shell
				?.querySelector('loam-panel')
				?.shadowRoot?.querySelector('.body') as HTMLElement;
			const composer = shell
				?.querySelector('loam-copilot-panel')
				?.shadowRoot?.querySelector('.composer') as HTMLElement;
			return {
				inside: composer.getBoundingClientRect().bottom <= body.getBoundingClientRect().bottom + 1,
				scrolls: body.scrollHeight > body.clientHeight + 1,
			};
		});
		expect(box).toEqual({ inside: true, scrolls: false });
		// The working line is a status always in the tree, empty while idle, so its words are announced as they come.
		const line = (working: boolean) =>
			page.evaluate((on) => {
				const panel = document
					.querySelector('loam-shell')
					?.shadowRoot?.querySelector('loam-copilot-panel') as
					| (HTMLElement & { working: boolean })
					| null;
				if (panel) panel.working = on;
				return new Promise<string | null>((resolve) =>
					requestAnimationFrame(() =>
						resolve(
							panel?.shadowRoot?.querySelector('p.working[role="status"]')?.textContent ?? null
						)
					)
				);
			}, working);
		expect(await line(false)).toBe('');
		expect(await line(true)).toBe('The copilot is working…');
		expect(await line(false)).toBe('');
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('leaves the copilot’s panel in the part when apps switch: it is the shell’s, not the app’s', async () => {
		const opened = await openShell(browser, site.origin, {
			viewport: { width: 1600, height: 900 },
		});
		const { page } = opened;
		await openApp(page, 'tally');
		await page.locator('tally-history').waitFor();
		await openPanel(page);
		const inPart = () =>
			page.evaluate(
				() =>
					document
						.querySelector('loam-shell')
						?.shadowRoot?.querySelectorAll('loam-panel > loam-copilot-panel').length ?? 0
			);
		expect(await inPart()).toBe(1);
		await openApp(page, 'hello');
		expect(await inPart()).toBe(1);
		await openApp(page, 'tally');
		await page.locator('tally-history').waitFor();
		expect(await inPart()).toBe(1);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});
});
