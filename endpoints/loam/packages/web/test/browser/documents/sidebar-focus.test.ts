/**
 * Focus in the documents sidebar when an agent opens another section (#6128). The shell hides the sidebar as the
 * state changes, and WebKit takes focus from a hidden element at once, before the documents chunk looks for it:
 * focus must still reach the new section's heading, not the page's body. Runs in Chromium here and in Firefox and
 * WebKit from `vitest.engines.config.ts`.
 */
import type { Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	agentCall,
	closeAndRelease,
	type DeploymentSite,
	deploymentEntry,
	deploymentFile,
	ENGINE,
	focused,
	kernelCall,
	launchEngine,
	openShell,
	packApp,
	serveDeployment,
	settle,
	surfacesIdle,
} from '../harness';
import { createNote, open } from './support';

let browser: Browser;
let site: DeploymentSite;

beforeAll(async () => {
	site = await serveDeployment({
		config: deploymentFile(
			deploymentEntry('notes', await packApp('notes', 'anywhere')),
			deploymentEntry('tally', await packApp('tally'))
		),
	});
	browser = await launchEngine();
}, 120_000);

afterAll(async () => {
	await browser?.close();
	await site?.close();
});

describe(`Focus in the documents sidebar when another section opens, in ${ENGINE} (#6128)`, () => {
	it('moves from a tree row to the projects heading when an agent opens the projects section', async () => {
		const opened = await openShell(browser, site.origin);
		try {
			const { page } = opened;
			await surfacesIdle(page);
			const id = await createNote(page, 'Draft');
			await open(page, id);
			const row = page.locator(`loam-documents-sidebar violet-tree-item[data-id="doc:${id}"]`);
			await row.waitFor();
			// The open's own route and layout land first, so they cannot bring the sidebar back after the agent's call.
			await settle(page);
			await row.focus();
			expect((await focused(page)).hosts).toContain('loam-documents-sidebar');

			const result = (await agentCall(page, 'section-open', { section: 'projects' })) as {
				success: boolean;
			};
			expect(result.success).toBe(true);
			await page.locator('loam-documents-sidebar').waitFor({ state: 'detached' });

			await expect
				.poll(async () => {
					const now = await focused(page);
					return `${now.tag} ${now.label}`;
				})
				.toBe('h1 Projects');
		} finally {
			await closeAndRelease(opened, site.origin);
		}
	});

	it('moves to main when the layout took the sidebar from under it and an app then opens', async () => {
		const opened = await openShell(browser, site.origin);
		try {
			const { page } = opened;
			await surfacesIdle(page);
			const id = await createNote(page, 'Draft');
			await open(page, id);
			const row = page.locator(`loam-documents-sidebar violet-tree-item[data-id="doc:${id}"]`);
			await row.waitFor();
			await settle(page);
			await row.focus();
			// The layout closes the sidebar with nothing moving focus, and nothing takes it after: no section of its own
			// focuses a heading here, so only the documents section can send focus on to main.
			expect(
				(
					(await kernelCall(page, 'layout-set', { sidebar: { open: false } })) as {
						success: boolean;
					}
				).success
			).toBe(true);
			await page.locator('loam-sidebar').waitFor({ state: 'hidden' });
			expect(
				((await kernelCall(page, 'app-open', { instance: 'tally' })) as { success: boolean })
					.success
			).toBe(true);
			await page.locator('loam-documents-sidebar').waitFor({ state: 'detached' });
			await expect.poll(async () => (await focused(page)).tag).toBe('loam-main');
		} finally {
			await closeAndRelease(opened, site.origin);
		}
	});

	it('leaves focus where the person put it after they closed the sidebar themselves', async () => {
		const opened = await openShell(browser, site.origin);
		try {
			const { page } = opened;
			await surfacesIdle(page);
			const id = await createNote(page, 'Draft');
			await open(page, id);
			const row = page.locator(`loam-documents-sidebar violet-tree-item[data-id="doc:${id}"]`);
			await row.waitFor();
			await settle(page);
			await row.focus();
			// The person closes the sidebar from the row, which hands focus to its toggle, then clicks an inert spot. The shell
			// moves focus before WebKit can drop it, so no mark is set: this guards that path, and the next case the mark's end.
			await page.keyboard.press('ControlOrMeta+B');
			await expect.poll(async () => (await focused(page)).label).toBe('Sidebar');
			const box = await page.locator('loam-titlebar .mark').boundingBox();
			await page.mouse.click(
				(box?.x ?? 0) + (box?.width ?? 0) / 2,
				(box?.y ?? 0) + (box?.height ?? 0) / 2
			);
			await expect.poll(async () => (await focused(page)).tag).toBe('body');

			// An app opening takes the documents sidebar away, but focus was not lost from it. Waits on the sidebar, not
			// on Tally's view, which Playwright's WebKit on Windows does not render here.
			expect(
				((await kernelCall(page, 'app-open', { instance: 'tally' })) as { success: boolean })
					.success
			).toBe(true);
			await page.locator('loam-documents-sidebar').waitFor({ state: 'detached' });
			await surfacesIdle(page);
			await settle(page);
			// Held for half a second, so a late move to main cannot pass between two reads.
			for (let read = 0; read < 10; read++) {
				expect((await focused(page)).tag).toBe('body');
				await page.waitForTimeout(50);
			}
		} finally {
			await closeAndRelease(opened, site.origin);
		}
	});

	it('leaves focus where the person put it after the layout took the sidebar from under it', async () => {
		const opened = await openShell(browser, site.origin);
		try {
			const { page } = opened;
			await surfacesIdle(page);
			const id = await createNote(page, 'Draft');
			await open(page, id);
			const row = page.locator(`loam-documents-sidebar violet-tree-item[data-id="doc:${id}"]`);
			await row.waitFor();
			await settle(page);
			await row.focus();
			// The layout closes the sidebar with nothing moving focus, so WebKit takes it from the row to nothing.
			expect(
				(
					(await kernelCall(page, 'layout-set', { sidebar: { open: false } })) as {
						success: boolean;
					}
				).success
			).toBe(true);
			await page.locator('loam-sidebar').waitFor({ state: 'hidden' });
			// Then the person puts focus on the sidebar's toggle, so it is no longer lost.
			await page.locator('loam-titlebar [data-toggle="sidebar"]').focus();
			await expect.poll(async () => (await focused(page)).label).toBe('Sidebar');

			expect(
				((await kernelCall(page, 'app-open', { instance: 'tally' })) as { success: boolean })
					.success
			).toBe(true);
			await page.locator('loam-documents-sidebar').waitFor({ state: 'detached' });
			await surfacesIdle(page);
			await settle(page);
			for (let read = 0; read < 10; read++) {
				expect((await focused(page)).label).toBe('Sidebar');
				await page.waitForTimeout(50);
			}
		} finally {
			await closeAndRelease(opened, site.origin);
		}
	});
});
