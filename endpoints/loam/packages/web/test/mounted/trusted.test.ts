/**
 * A trusted app in Chromium (#5633): an owner's switch in the Autonomy section opens a connected app's commands to
 * agents at once, over MCP to a real AFD server; a make runs and a delete asks; and turning it off closes them again.
 * The rules in full are the kernel's `apps/trusted-app.test.ts`. Loam's agent then gives its specialist a whole task
 * (#5634), whose calls the conversation shows; `apps/specialists.test.ts` holds that in full.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { success } from '@lushly-dev/afd-core';
import { createMcpHandler, defineCommand } from '@lushly-dev/afd-server';
import { appPack } from '@lushly-dev/loam-cli';
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { bundlePage } from '../browser/bundle';
import {
	agentCall,
	axe,
	type DeploymentSite,
	kernelCall,
	openShell,
	serveDeployment,
	setTheme,
	settle,
} from '../browser/harness';
import { scriptTheModel } from '../browser/scripted-model';
import { untilInstance } from './support';

const POLL = { timeout: 10_000 };

const MANIFEST = `manifest_version = 5
protocol = 1

[plugin]
id = "pictures"
title = "Pictures"
version = "0.1.0"
description = "Makes and keeps pictures."
kind = "mounted"
domains = ["pictures"]

[mount]
prefix = "pictures"
transport = "http"

[[mount.tools]]
tool = "picture-list"
effects = ["inspect"]

[[mount.tools]]
tool = "picture-make"
effects = ["external", "store-write"]
sends = false

[[mount.tools]]
tool = "picture-delete"
effects = ["store-write"]
`;

const ran: string[] = [];
const command = (name: string, extra: { mutation: boolean; destructive?: boolean }) =>
	defineCommand({
		name,
		description: `The app's ${name}`,
		...extra,
		expose: { mcp: true, palette: true, agent: true },
		input: z.object({}),
		async handler() {
			ran.push(name);
			return success({ done: name });
		},
	});

let browser: Browser;
let directory: string;
let site: DeploymentSite;
let stop: () => Promise<void>;

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), 'loam-trusted-'));
	const app = join(directory, 'app');
	await mkdir(app);
	await writeFile(join(app, 'loam-app.toml'), MANIFEST);
	const out = join(directory, 'package');
	const packed = await appPack({ dir: app, out });
	if (!packed.out) throw new Error(JSON.stringify(packed.report.refusals));
	const handler = createMcpHandler({
		name: 'loam-trusted-fixture',
		version: '0.0.0',
		commands: [
			command('picture-list', { mutation: false }),
			command('picture-make', { mutation: true }),
			command('picture-delete', { mutation: true, destructive: true }),
		] as never,
		host: '127.0.0.1',
		bootstrap: true,
	});
	const server = createServer((incoming, outgoing) => void handler(incoming, outgoing));
	await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
	stop = () =>
		new Promise((done) => {
			handler.dispose();
			server.closeAllConnections();
			server.close(() => done());
		});
	site = await serveDeployment({
		mounts: true,
		sandbox: true,
		config: [
			'deployment_version = 4',
			'',
			'[apps.pictures]',
			'app = "pictures"',
			`package = ${JSON.stringify(out)}`,
			'transport = "http"',
			'prefix = "pictures"',
			'audience = "team"',
			`url = "http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp"`,
			'',
			'[copilot]',
			'default = "test"',
			'',
			'[[copilot.providers]]',
			'id = "test"',
			'kind = "test"',
			'model = "scripted"',
		].join('\n'),
	});
	await scriptTheModel(site, await bundlePage('scenario-model'), {
		'give-pictures': [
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
	await site?.close();
	await stop?.();
	await rm(directory, { recursive: true, force: true });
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
		const { page, violations } = await openShell(browser, site.origin, { agents: 'ask' });
		await untilInstance(page, 'pictures', 'ready');
		await kernelCall(page, 'workspace-app-set', { instance: 'pictures', trusted: true });
		await agentCall(page, 'layout-set', { panel: { open: true } });
		const panel = page.locator('loam-panel loam-copilot-panel');
		const composer = panel.locator('violet-chat-composer textarea');
		await composer.fill('script:give-pictures');
		await composer.press('Enter');
		await expect
			.poll(() => panel.locator('p.tool').allTextContents(), POLL)
			.toEqual([
				'Command delegate__pictures__specialist: Done',
				'Command pictures-picture-list: Done',
				'Command pictures-picture-make: Done',
				'Command pictures-picture-delete: Done',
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
