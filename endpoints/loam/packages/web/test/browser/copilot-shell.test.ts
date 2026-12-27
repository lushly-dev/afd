/**
 * Phase 5's step 2 in the browser (phase 5 specification, 3.2, 4.1 and step 1's seams, #1507): the built shell, served
 * as a deployer serves it, with a version 4 deployment whose `[copilot]` names the test provider and no view app. The
 * shell turns its panel on from the projection, `deployment write` names the sandbox origin in `frame-src` for the
 * copilot alone, and a turn runs through the production wiring: the lazy chunk, the frame on the sandbox origin, the
 * page's transport and the kernel's halves. And the copilot beside an app's own panel passes axe in each theme, in the
 * agents' pane, which is the shell's own (#5767).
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
	layoutOf,
	openApp,
	openPage,
	openShell,
	packApp,
	parts,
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

/** The copilot's panel in the shell's agents' pane, once it has loaded. */
async function openPanel(page: Page): Promise<void> {
	await agentCall(page, 'layout-set', { agents: { open: true } });
	await page.waitForFunction(() =>
		Boolean(
			document
				.querySelector('loam-shell')
				?.shadowRoot?.querySelector('loam-agents loam-copilot-panel')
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
		const opened = await openShell(browser, site.origin, {
			viewport: { width: 1600, height: 560 },
			reducedMotion: 'reduce',
		});
		const { page } = opened;
		await openApp(page, 'tally');
		await page.locator('tally-history').waitFor();
		await agentCall(page, 'layout-set', { panel: { open: true, height: 120 } });
		const body = await page.evaluate(async () => {
			const panel = document.querySelector('loam-shell')?.shadowRoot?.querySelector('loam-panel');
			// The app's view, taller than the part and holding nothing that takes focus.
			const tall = document.createElement('p');
			tall.style.blockSize = '400px';
			panel?.append(tall);
			await new Promise((resolve) => setTimeout(resolve, 200));
			const element = panel?.shadowRoot?.querySelector('.body') as HTMLElement;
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
			await agentCall(page, 'layout-set', { agents: { open: true } });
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

	it('moves focus to the copilot’s message box when its button opens it, so Enter does not close it again (phase 8 Trial B)', async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		await page.locator('loam-titlebar button[data-toggle="agents"]').click();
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
						const panel = shell?.shadowRoot?.querySelector('loam-agents loam-copilot-panel');
						const composer = panel?.shadowRoot?.querySelector('violet-chat-composer') as
							| (HTMLElement & { textareaEl?: Element | null })
							| null
							| undefined;
						return {
							panel: (shell as HTMLElement | null)?.dataset.agents,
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

	it('mounts the copilot in a pane restored open after a reload, not an empty part (phase 8 Trial B)', async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		await openPanel(page);
		await page.reload();
		await page.waitForFunction(
			() =>
				Boolean(
					document
						.querySelector('loam-shell')
						?.shadowRoot?.querySelector('loam-agents > loam-copilot-panel')
				),
			undefined,
			{ timeout: 10_000 }
		);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('keeps the message box in view when the conversation outgrows the pane: the thread scrolls (phase 8 Trial B)', async () => {
		const opened = await openShell(browser, site.origin, {
			viewport: { width: 1600, height: 900 },
		});
		const { page } = opened;
		await openPanel(page);
		// A conversation taller than the pane, as Trial B's builder session grew.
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
				?.querySelector('loam-agents')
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
});

describe("the agents' pane, the shell's own (#5767)", () => {
	const pane = (page: Page) => page.locator('loam-agents > loam-copilot-panel');
	/** The pane's state and what the page shows of it. */
	const stands = async (page: Page) => {
		const { open, width } = (await layoutOf(page)).agents;
		const box = (await parts(page)).agents;
		return { open, width, shown: box.present, wide: box.width };
	};

	it('stays open and as wide over a change of app, one with no panel, no app, and a reload', async () => {
		const opened = await openShell(browser, site.origin, {
			viewport: { width: 1600, height: 900 },
		});
		const { page } = opened;
		await openPanel(page);
		await agentCall(page, 'layout-set', { agents: { width: 420 } });
		const kept = { open: true, width: 420, shown: true, wide: 420 };
		for (const app of ['tally', 'hello', 'tally']) {
			await openApp(page, app);
			await expect.poll(() => stands(page), { message: app }).toEqual(kept);
			expect(await pane(page).count(), app).toBe(1);
		}
		// An app that puts its own layout back leaves the pane alone.
		await kernelCall(page, 'layout-reset');
		expect(await stands(page)).toEqual(kept);
		await kernelCall(page, 'app-close');
		await expect.poll(() => stands(page)).toEqual(kept);
		await page.reload();
		await pane(page).waitFor();
		await expect.poll(() => stands(page)).toEqual(kept);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('opens beside an app that has no panel of its own, from the keyboard, and gives focus back as it closes', async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		await openApp(page, 'hello');
		await page.keyboard.press('ControlOrMeta+Alt+A');
		await expect
			.poll(async () => {
				const at = await focused(page);
				return `${at.hosts.includes('loam-copilot-panel')} ${at.tag}`;
			})
			.toBe('true textarea');
		await page.keyboard.press('ControlOrMeta+Alt+A');
		await expect.poll(() => stands(page)).toMatchObject({ open: false, shown: false });
		expect((await focused(page)).label).toBe('Agents');
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('lies over main in a medium window, with the inspector beside it and not under it', async () => {
		const opened = await openShell(browser, site.origin, {
			viewport: { width: 900, height: 800 },
			reducedMotion: 'reduce',
		});
		const { page } = opened;
		await agentCall(page, 'layout-set', { inspector: { open: true } });
		await openPanel(page);
		const shown = await parts(page);
		expect([shown.inspector.mode, shown.agents.mode]).toEqual(['overlay', 'overlay']);
		const [inspector, agents] = await page.evaluate(() =>
			['inspector', 'agents'].map((part) => {
				const root = document.querySelector('loam-shell')?.shadowRoot;
				return root?.querySelector(`loam-${part}`)?.getBoundingClientRect().toJSON() as DOMRect;
			})
		);
		expect(agents?.right).toBe(900);
		expect(inspector?.right).toBeLessThanOrEqual(agents?.left as number);
		expect(await axe(page)).toEqual([]);
		// Escape closes the pane first, being the last over the page.
		await page.keyboard.press('Escape');
		await expect.poll(() => stands(page)).toMatchObject({ open: false });
		expect((await layoutOf(page)).inspector.open).toBe(true);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('is a modal drawer in a compact window, at the message box, and gives focus back to its button', async () => {
		const opened = await openShell(browser, site.origin, {
			viewport: { width: 390, height: 844 },
			reducedMotion: 'reduce',
		});
		const { page } = opened;
		await page.locator('loam-titlebar button[data-toggle="agents"]').click();
		await expect
			.poll(async () => {
				const at = await focused(page);
				return `${at.hosts.includes('loam-copilot-panel')} ${at.tag}`;
			})
			.toBe('true textarea');
		expect((await parts(page)).agents).toMatchObject({ mode: 'drawer', modal: true });
		const box = await page.locator('loam-agents dialog').boundingBox();
		expect(Math.round((box?.x ?? 0) + (box?.width ?? 0))).toBe(390);
		expect(await axe(page)).toEqual([]);
		await page.keyboard.press('Escape');
		await expect.poll(async () => (await parts(page)).agents.present).toBe(false);
		expect((await focused(page)).label).toBe('Agents');
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	const COMPACT = { viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' as const };
	const button = (page: Page) => page.locator('loam-titlebar button[data-toggle="agents"]');
	/** Keep the files `pattern` names from arriving until `release` lets them come, or refuses them. */
	async function hold(page: Page, pattern: RegExp) {
		let release: (how: 'continue' | 'abort') => void = () => {};
		const held = new Promise<'continue' | 'abort'>((resolve) => {
			release = resolve;
		});
		const asked = page.waitForRequest(pattern);
		await page.route(pattern, async (route) => route[await held]());
		return { asked, release };
	}
	const mainBox = (page: Page) => page.locator('loam-main').boundingBox();

	it('has its content back in a wide window after the browser closed its drawer', async () => {
		const opened = await openShell(browser, site.origin, COMPACT);
		const { page } = opened;
		await button(page).click();
		await expect.poll(() => pane(page).isVisible()).toBe(true);
		// As Chromium does after a second Escape, without asking the page.
		await page.locator('loam-agents dialog').evaluate((dialog) => {
			(dialog as HTMLDialogElement).close();
		});
		await expect.poll(async () => (await parts(page)).agents.present).toBe(false);
		await page.setViewportSize({ width: 1280, height: 800 });
		await agentCall(page, 'layout-set', { agents: { open: true } });
		await expect.poll(() => pane(page).isVisible()).toBe(true);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('shows nothing until its drawer has loaded, and closes when that cannot', async () => {
		const opened = await openShell(browser, site.origin, COMPACT);
		const { page } = opened;
		const main = await mainBox(page);
		const drawer = await hold(page, /\/assets\/side-drawer-/);
		await button(page).click();
		await drawer.asked;
		await page.waitForTimeout(200);
		expect(await page.locator('loam-agents .frame').isVisible()).toBe(false);
		expect(await mainBox(page)).toEqual(main);
		drawer.release('abort');
		await expect.poll(async () => (await layoutOf(page)).compact.drawer).toBe(null);
		expect(opened.errors.length).toBeGreaterThan(0);
		await opened.context.close();
	});

	it('does not open after an Escape pressed while its drawer loads', async () => {
		const opened = await openShell(browser, site.origin, COMPACT);
		const { page } = opened;
		const drawer = await hold(page, /\/assets\/side-drawer-/);
		await button(page).click();
		await drawer.asked;
		await page.keyboard.press('Escape');
		await expect.poll(async () => (await layoutOf(page)).compact.drawer).toBe(null);
		const arrived = page.waitForResponse(/\/assets\/side-drawer-/);
		drawer.release('continue');
		await (await arrived).finished();
		await page.waitForTimeout(200);
		expect(await page.locator('loam-agents dialog[open]').count()).toBe(0);
		// The next press opens it.
		await button(page).click();
		await expect.poll(() => pane(page).isVisible()).toBe(true);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('leaves the keyboard where the person put it while the pane was opening', async () => {
		const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		// The pane opens with a command, which waits for this.
		await context.route('**/assets/late-*', async (route) => {
			await held;
			await route.continue();
		});
		const opened = await openPage(browser, site.origin, {}, context);
		const { page } = opened;
		await button(page).click();
		const elsewhere = page.locator('loam-titlebar button[data-toggle="sidebar"]');
		await elsewhere.focus();
		release();
		await expect.poll(() => pane(page).isVisible()).toBe(true);
		const composer = page.locator('loam-copilot-panel violet-chat-composer textarea');
		await composer.waitFor();
		await page.waitForTimeout(500);
		expect(await elsewhere.evaluate((each) => each.matches(':focus'))).toBe(true);
		expect(opened.errors).toEqual([]);
		await context.close();
	});

	it('holds a notice while it is a drawer, which the person could neither read nor reach', async () => {
		const opened = await openShell(browser, site.origin, COMPACT);
		const { page } = opened;
		await button(page).click();
		await expect.poll(() => pane(page).isVisible()).toBe(true);
		await kernelCall(page, 'toast-show', { message: 'Meanwhile', durationMs: 1000 });
		await surfacesIdle(page);
		await page.waitForTimeout(1500);
		expect(await page.locator('loam-toast').count()).toBe(0);
		await page.keyboard.press('Escape');
		await expect
			.poll(() =>
				page.locator('loam-toast').evaluateAll((all) => all.map((t) => t.getAttribute('message')))
			)
			.toEqual(['Meanwhile']);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('fits the window with the inspector beside it, however wide each was left', async () => {
		const opened = await openShell(browser, site.origin, {
			viewport: { width: 640, height: 800 },
			reducedMotion: 'reduce',
		});
		const { page } = opened;
		const sizes = { inspector: { open: true, width: 520 }, agents: { open: true, width: 640 } };
		await openPanel(page);
		await agentCall(page, 'layout-set', sizes);
		for (const width of [640, 800, 1000]) {
			await page.setViewportSize({ width, height: 800 });
			await expect
				.poll(async () => {
					const [inspector, agents] = await Promise.all(
						['loam-inspector', 'loam-agents'].map((part) => page.locator(part).boundingBox())
					);
					if (!inspector || !agents) return 'not there';
					return {
						left: inspector.x >= 0,
						apart: inspector.x + inspector.width <= agents.x + 0.5,
						right: agents.x + agents.width,
						usable: inspector.width >= 239.5 && agents.width >= 279.5,
					};
				})
				.toEqual({ left: true, apart: true, right: width, usable: true });
		}
		expect(await layoutOf(page)).toMatchObject(sizes);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});
});
