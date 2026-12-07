/**
 * P7-A4's browser half (phase 7 specification, 3.3, 3.4, 3.7, 7.2; step 6): a checked draft opened with `app-preview`
 * runs its handlers in a dedicated worker the renderer frame starts on the sandbox origin, never in the shell's page,
 * the frame under `sandbox="allow-scripts"` alone; its calls go through the kernel's broker and its store is the
 * preview's own namespace; its console comes back through `app-draft-log-list`; and a write ends it. Run in Chromium,
 * Firefox and WebKit (`vitest.engines.config.ts`). The kernel's half, routing, gates and the broker's log limits, is
 * `kernel/src/builder/preview.test.ts`.
 */
import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GROCERIES } from '../../../../kernel/scenarios/p7-drafts.ts';
import {
	type DeploymentSite,
	ENGINE,
	kernelCall,
	launchEngine,
	openShell,
	serveDeployment,
} from '../harness';

let browser: Browser;
let site: DeploymentSite;
const POLL = { timeout: 15_000 };

beforeAll(async () => {
	site = await serveDeployment({ sandbox: true, config: 'deployment_version = 2\n\n[apps]\n' });
	browser = await launchEngine();
}, 120_000);

afterAll(async () => {
	await browser?.close();
	await site?.close();
});

/** A call on the person's preview copy, as the stage's console makes it (7.2). */
function previewCall(page: Page, name: string, input: unknown = {}) {
	return page.evaluate(
		async ({ name, input }) => {
			const shell = document.querySelector('loam-shell') as unknown as {
				kernel: { call(name: string, input: unknown, options: object): Promise<unknown> };
			};
			return shell.kernel.call(name, input, { copy: 'preview' });
		},
		{ name, input }
	);
}

type Result = { success: boolean; data?: Record<string, unknown>; error?: { code: string } };

/** Groceries as a fresh draft of the signed-in person's, checked: its id and revision. */
async function checkedGroceries(page: Page): Promise<{ id: string; revision: number }> {
	const created = (await kernelCall(page, 'app-create', {
		title: 'Groceries',
		headless: true,
	})) as Result;
	expect(created.success, JSON.stringify(created)).toBe(true);
	const id = (created.data as { artifact: { id: string } }).artifact.id;
	const written = (await kernelCall(page, 'app-draft-write', {
		artifact: id,
		expectedRevision: 1,
		files: { ...GROCERIES.files },
	})) as Result;
	expect(written.success, JSON.stringify(written)).toBe(true);
	const checked = (await kernelCall(page, 'app-check', { artifact: id })) as Result;
	expect((checked.data as { report: { ok: boolean } }).report.ok, JSON.stringify(checked)).toBe(
		true
	);
	return { id, revision: written.data?.revision as number };
}

describe(`P7-A4: worker apps and preview in ${ENGINE}`, () => {
	it('P7-A4: a preview runs its handlers in a worker of the renderer frame on the sandbox origin, with its own store and console, and a write ends it', async () => {
		const { page } = await openShell(browser, site.origin);
		const { id, revision } = await checkedGroceries(page);

		const opened = (await kernelCall(page, 'app-preview', { artifact: id, revision })) as Result;
		expect(opened.success, JSON.stringify(opened)).toBe(true);
		const added = (await previewCall(page, `${opened.data?.instance}-item-add`, {
			name: 'Oats',
		})) as Result;
		expect(added, JSON.stringify(added)).toMatchObject({
			success: true,
			data: { item: { name: 'Oats' } },
		});
		expect((await previewCall(page, `${opened.data?.instance}-item-list`)) as Result).toMatchObject(
			{ success: true, data: { items: [{ name: 'Oats' }] } }
		);

		// The worker's frame: the renderer's `handlers.html` on the sandbox origin, scripts alone, hidden from the person.
		const frame = page.locator(
			`iframe[src="${site.sandbox?.origin}/sandbox/renderer/handlers.html"]`
		);
		await expect.poll(() => frame.count(), POLL).toBe(1);
		expect(await frame.getAttribute('sandbox')).toBe('allow-scripts');
		expect(await frame.isVisible()).toBe(false);
		expect(site.sandbox?.log.map(({ path }) => path)).toContain('/sandbox/renderer/handlers.html');
		// Nothing of the draft was fetched by the shell's page: its code came from the store, as text.
		expect(site.log.filter(({ path }) => path.includes('handlers.js'))).toEqual([]);

		// Its console, through the broker.
		await expect
			.poll(async () => {
				const log = (await kernelCall(page, 'app-draft-log-list', { artifact: id })) as Result;
				return (log.data?.entries as Array<{ text: string }> | undefined)?.map(
					(entry) => entry.text
				);
			}, POLL)
			.toContain('Added Oats');

		// A write ends it: its commands are gone, and its frame with them.
		const written = (await kernelCall(page, 'app-draft-write', {
			artifact: id,
			expectedRevision: revision,
			files: { 'README.md': '# Groceries\n' },
		})) as Result;
		expect(written.success, JSON.stringify(written)).toBe(true);
		expect(
			((await previewCall(page, `${opened.data?.instance}-item-list`)) as Result).error?.code
		).toBe('COMMAND_NOT_FOUND');
		await expect.poll(() => frame.count(), POLL).toBe(0);
	});
});
