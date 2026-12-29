/**
 * A trusted app in Chromium (#5633): an owner's switch in the Autonomy section opens a connected app's commands to
 * agents at once, over MCP to a real AFD server; a make runs and a delete asks; and turning it off closes them again.
 * The rules in full are the kernel's `apps/trusted-app.test.ts`. Loam's agent then gives its specialist a whole task
 * (#5634), whose calls the conversation shows; `apps/specialists.test.ts` holds that in full.
 */
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bundlePage } from '../browser/bundle';
import {
	agentCall,
	axe,
	type DeploymentSite,
	kernelCall,
	openShell,
	setTheme,
	settle,
} from '../browser/harness';
import { scriptTheModel } from '../browser/scripted-model';
import { servePictures } from './pictures';
import { untilInstance } from './support';

const POLL = { timeout: 10_000 };

let browser: Browser;
let site: DeploymentSite;
let ran: string[];
let stop: () => Promise<void>;

beforeAll(async () => {
	({ site, ran, stop } = await servePictures());
	await scriptTheModel(site, await bundlePage('scenario-model'), {
		'give-pictures': [
			// An ordinary session has no builder tools. The second command does not exist (#6479).
			{ tools: [{ name: 'app-draft-read', input: {} }] },
			{ tools: [{ name: 'pictures-picture-missing', input: {} }] },
			{
				tools: [
					{ name: 'delegate__pictures__specialist', input: { prompt: 'script:new-picture' } },
				],
			},
			{ text: 'Made the picture. Deleting the old one waits for you.' },
		],
		'new-picture': [
			{ tools: [{ name: 'pictures-picture-list', input: {} }] },
			{ tools: [{ name: 'pictures-picture-make', input: {} }] },
			{ tools: [{ name: 'pictures-picture-delete', input: {} }] },
			{ text: 'Made one, and asked to delete the old one.' },
		],
	});
	browser = await chromium.launch();
});

afterAll(async () => {
	await browser?.close();
	await stop?.();
});

const code = (answer: unknown) => (answer as { error?: { code?: string } }).error?.code;
const autonomy = (page: Page) =>
	page.locator('loam-main loam-settings-section loam-autonomy-section');

describe('a trusted app in the shell (#5633)', () => {
	it('opens to agents by the owner’s switch, asks before a delete, and closes again', async () => {
		const { page, violations } = await openShell(browser, site.origin, { agents: 'ask' });
		await untilInstance(page, 'pictures', 'ready');
		expect((await agentCall(page, 'pictures-picture-make', {})) as object).toMatchObject({
			success: false,
		});
		await kernelCall(page, 'section-open', { section: 'settings', target: 'loam.autonomy' });
		await settle(page);
		const panel = autonomy(page);
		const trusted = panel.getByRole('checkbox', { name: 'Pictures' });
		await expect.poll(() => trusted.count(), POLL).toBe(1);
		expect(await trusted.isChecked()).toBe(false);

		await trusted.focus();
		await page.keyboard.press('Space');
		await expect
			.poll(() => panel.locator('.status').textContent(), POLL)
			.toBe(
				'Pictures is trusted. Agents can use the commands it lists, unless this deployment keeps one closed.'
			);
		await expect.poll(() => trusted.isChecked(), POLL).toBe(true);
		// The keyboard stays on the switch, drawn anew once the change is read back.
		await expect
			.poll(() =>
				trusted.evaluate((box) => (box.getRootNode() as ShadowRoot).activeElement === box)
			)
			.toBe(true);
		expect((await agentCall(page, 'pictures-picture-make', {})) as object).toMatchObject({
			success: true,
		});
		expect(code(await agentCall(page, 'pictures-picture-delete', {}))).toBe('CONFIRMATION_PENDING');
		expect(ran).toEqual(['picture-make']);
		for (const theme of ['light', 'dark', 'high-contrast'] as const) {
			await setTheme(page, theme);
			expect(await axe(page), theme).toEqual([]);
		}

		await page.keyboard.press('Space');
		await expect
			.poll(() => panel.locator('.status').textContent(), POLL)
			.toBe(
				'Pictures is not trusted. Agents can mostly only read in it, and they usually ask first.'
			);
		expect((await agentCall(page, 'pictures-picture-make', {})) as object).toMatchObject({
			success: false,
		});
		expect(ran).toEqual(['picture-make']);
		expect(violations).toEqual([]);
	});

	it('has a specialist that does a whole task, each call shown in the conversation (#5634)', async () => {
		ran.length = 0;
		// Tall enough that the cards do not scroll: in a scrolled region axe reads a wrapped button's label against what is
		// behind the card, not against the button.
		const viewport = { width: 1280, height: 900 };
		const { page, violations } = await openShell(browser, site.origin, { agents: 'ask', viewport });
		await untilInstance(page, 'pictures', 'ready');
		await kernelCall(page, 'workspace-app-set', { instance: 'pictures', trusted: true });
		await agentCall(page, 'layout-set', { agents: { open: true } });
		const panel = page.locator('loam-agents loam-copilot-panel');
		const composer = panel.locator('violet-chat-composer textarea');
		await composer.fill('script:give-pictures');
		await composer.press('Enter');
		await expect
			.poll(() => panel.locator('p.tool').allTextContents(), POLL)
			.toEqual([
				'Command app-draft-read: Failed',
				'Command pictures-picture-missing: Failed',
				'Handed to Pictures specialist: Done',
				'Command pictures-picture-list: Done',
				'Command pictures-picture-make: Done',
				'Command pictures-picture-delete: Asked you',
			]);
		expect(ran).toEqual(['picture-list', 'picture-make']);
		await expect.poll(() => panel.locator('.cards violet-approval-card').count(), POLL).toBe(1);
		for (const theme of ['light', 'dark', 'high-contrast'] as const) {
			await setTheme(page, theme);
			expect(await axe(page), theme).toEqual([]);
		}
		expect(violations).toEqual([]);
	});
});
