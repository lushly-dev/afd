/**
 * P7-C2 in Chromium (phase 7 specification, 13.2; step 16): the settings tree's Automations entry, after Experiments.
 * Tally, packed with a declared trigger and `tally-add` offered as an action, is composed in the section's form with a
 * constant, listed with what starts it and what it calls, deleted from the list, and the section passes axe in three
 * themes. The runs themselves are the kernel's units (`kernel/src/automations/*.test.ts`) and the `automation-runs`
 * scenario.
 */

import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	axe,
	type DeploymentSite,
	deploymentEntry,
	deploymentFile,
	kernelCall,
	openShell,
	packApp,
	serveDeployment,
	setTheme,
	settle,
} from './harness';

let browser: Browser;
let site: DeploymentSite;
let dir: string;

/** Tally as packed, at manifest version 5, declaring `added` and offering `tally-add` (13.2's `ui.automations`). */
async function composableTally(): Promise<string> {
	dir = await mkdtemp(join(tmpdir(), 'loam-automations-tally-'));
	await cp(await packApp('tally'), dir, { recursive: true });
	const path = join(dir, 'app-manifest.json');
	const manifest = JSON.parse(await readFile(path, 'utf8')) as {
		manifest_version: number;
		grants?: Array<{ name: string; reason: string }>;
		ui?: Record<string, unknown>;
	};
	manifest.manifest_version = 5;
	manifest.grants = [
		...(manifest.grants ?? []),
		{ name: 'events', reason: 'Tells other apps when the tally moves.' },
	];
	manifest.ui = {
		...(manifest.ui ?? {}),
		automations: {
			triggers: [
				{
					event: 'added',
					title: 'Tally added to',
					schema: {
						type: 'object',
						properties: { by: { type: 'integer' } },
						required: ['by'],
						additionalProperties: false,
					},
				},
			],
			actions: ['tally-add'],
		},
	};
	await writeFile(path, JSON.stringify(manifest, null, '\t'));
	return dir;
}

beforeAll(async () => {
	site = await serveDeployment({
		config: deploymentFile(deploymentEntry('tally', await composableTally(), { order: 10 })),
	});
	browser = await chromium.launch();
});
afterAll(async () => {
	await browser?.close();
	await site?.close();
	if (dir) await rm(dir, { recursive: true, force: true });
});

const section = (page: Page) =>
	page.locator('loam-main loam-settings-section loam-automations-section');

async function opened(): Promise<Page> {
	const { page } = await openShell(browser, site.origin);
	await kernelCall(page, 'section-open', { section: 'settings', target: 'loam.automations' });
	await settle(page);
	await expect.poll(() => section(page).locator('#automation-new-trigger').count()).toBe(1);
	return page;
}

describe('P7-C2: a person composes and deletes an automation in settings', () => {
	it('sits after Experiments, makes one from the offered trigger and action with a constant, and deletes it', async () => {
		const page = await opened();
		const items = await page
			.locator(
				'loam-main loam-settings-section [role="treeitem"][data-group="shell"] [role="treeitem"]'
			)
			.allTextContents();
		expect(items.indexOf('Automations')).toBe(items.indexOf('Experiments') + 1);
		await expect.poll(() => section(page).getByText('You have no automations.').count()).toBe(1);
		await section(page).locator('#automation-new-title').fill('Count twice');
		await section(page).locator('#automation-new-input-by').fill('2');
		await section(page).getByRole('button', { name: 'Create automation' }).click();
		await expect
			.poll(() => section(page).locator('[role="status"]').textContent())
			.toBe('The automation is on.');
		const listed = (await kernelCall(page, 'automation-list', {})) as {
			data: {
				automations: Array<{ id: string; inputMapping: unknown; action: { command: string } }>;
			};
		};
		const [made] = listed.data.automations;
		expect(made).toMatchObject({
			action: { command: 'tally-add' },
			inputMapping: { by: { value: 2 } },
		});
		const row = section(page).locator(`#automation-${made?.id}`);
		expect(await row.locator('h3').textContent()).toBe('Count twice');
		expect(await row.textContent()).toContain('It has not run yet.');
		await row.getByRole('button', { name: 'Delete' }).click();
		await expect.poll(() => section(page).locator(`#automation-${made?.id}`).count()).toBe(0);
		await expect.poll(() => section(page).getByText('You have no automations.').count()).toBe(1);
		await page.close();
	});

	it('passes axe in three themes', async () => {
		const page = await opened();
		for (const theme of ['light', 'dark', 'high-contrast'] as const) {
			await setTheme(page, theme);
			await expect
				.poll(() => section(page).locator('#automation-new-trigger').count(), { message: theme })
				.toBe(1);
			expect(await axe(page), theme).toEqual([]);
		}
		await page.close();
	});
});
