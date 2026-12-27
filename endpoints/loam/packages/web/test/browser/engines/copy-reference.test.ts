/**
 * "Copy for an agent" in Firefox and WebKit (D262), which let a page write the clipboard only while a press lasts, with
 * the line still on its way: a document's tab, a project and the palette's row.
 * Chromium's, and what is copied, are `scope/copy-reference.test.ts`'s, which `vitest.browser.config.ts` runs.
 */
import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { editorIdle } from '../documents/support';
import {
	type DeploymentSite,
	deploymentEntry,
	deploymentFile,
	kernelCall,
	launchEngine,
	openShell,
	packApp,
	serveDeployment,
} from '../harness';

let browser: Browser;
let site: DeploymentSite;
beforeAll(async () => {
	site = await serveDeployment({
		config: deploymentFile(deploymentEntry('notes', await packApp('notes'))),
	});
	browser = await launchEngine();
}, 120_000);
afterAll(async () => {
	await browser?.close();
	await site?.close();
});

/** Keep each line once the engine has taken it, as neither lets a test read the clipboard. */
const watchClipboard = (page: Page) =>
	page.evaluate(() => {
		const { clipboard } = navigator;
		const write = clipboard.write.bind(clipboard);
		clipboard.write = async (items) => {
			await write(items);
			const line = await (await items[0]?.getType('text/plain'))?.text();
			(window as unknown as { taken?: string }).taken = line;
		};
	});
/** Wait until `name` was copied. */
const copied = (page: Page, name: string) =>
	expect
		.poll(() => page.evaluate(() => (window as unknown as { taken?: string }).taken), {
			timeout: 15_000,
		})
		.toContain(`“${name}”, `);

it('lets a page copy a document, a project and what main shows in the press (D262)', async () => {
	const { page, context } = await openShell(browser, site.root);
	page.setDefaultTimeout(12_000);
	await watchClipboard(page);
	const call = async (name: string, input: object) =>
		(await kernelCall(page, name, input)) as { data: { id: string } };
	await call('project-create', { name: 'Winter shop' });
	await call('scope-set', { project: 'winter-shop' });
	const { data } = await call('document-create', { type: 'notes', title: 'Launch post' });
	await call('document-open', { document: data.id, preview: false });
	await editorIdle(page);
	await page.locator('loam-editor-group button.tab').focus();
	await page.keyboard.press('Shift+F10');
	await page
		.locator('loam-editor-group [role="menuitem"]', { hasText: 'Copy for an agent' })
		.click();
	await copied(page, 'Launch post');

	await call('section-open', { section: 'projects' });
	await page
		.locator('loam-projects-section .head violet-button', { hasText: 'Copy for an agent' })
		.click();
	await copied(page, 'Winter shop');

	await call('app-open', { instance: 'notes' });
	await page.keyboard.press('ControlOrMeta+K');
	const row = page.locator('loam-palette violet-option').first();
	await row.waitFor();
	await page.locator('loam-palette input').fill('copy');
	await expect.poll(() => row.textContent(), { timeout: 15_000 }).toContain('Copy for an agent');
	await row.click();
	await copied(page, 'Notes');
	await context.close();
});
