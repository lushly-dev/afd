/**
 * What the documents section and its sidebar say after an action, in Chromium (documents specification, 8;
 * #5559): a message goes with the project or person it was for, and one said twice changes the live region
 * twice, so the second is announced as the first was.
 */

import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	type DeploymentSite,
	deploymentEntry,
	deploymentFile,
	kernelCall,
	openShell,
	packApp,
	serveDeployment,
	settle,
	surfacesIdle,
} from '../harness';
import { createNote, editorIdle } from './support';

const SECTION = 'loam-main loam-documents-section';
const SIDEBAR = 'loam-sidebar loam-documents-sidebar';

let browser: Browser;
let site: DeploymentSite;

beforeAll(async () => {
	browser = await chromium.launch();
	site = await serveDeployment({
		config: deploymentFile(deploymentEntry('notes', await packApp('notes', 'anywhere'))),
	});
}, 120_000);

afterAll(async () => {
	await site?.close();
	await browser?.close();
});

const said = (page: Page, host: string) => page.locator(`${host} .said`).textContent();
const restores = (page: Page) => page.locator(`${SECTION} tbody button`);

async function documentsSection(page: Page, project?: string): Promise<void> {
	if (project !== undefined) await kernelCall(page, 'scope-set', { project });
	await kernelCall(page, 'section-open', { section: 'documents' });
	await editorIdle(page);
	await page.locator(`${SECTION} h1`).waitFor();
	await settle(page);
}

/** Notes in the trash, with the section showing it. */
async function trashed(page: Page, titles: string[], project?: string): Promise<void> {
	await documentsSection(page, project);
	for (const title of titles)
		await kernelCall(page, 'document-trash', { document: await createNote(page, title) });
	const status = page.locator(`${SECTION} violet-select[data-ref="status"]`);
	await status.locator('button.trigger').click();
	await status.locator('violet-option[value="trashed"]').click();
	await expect.poll(() => restores(page).count()).toBe(titles.length);
	await settle(page);
}

/** Each text `host`'s live region renders from now on, in order. */
async function heard(page: Page, host: string): Promise<() => Promise<string[]>> {
	const texts = await page.locator(`${host} .said`).evaluateHandle((region) => {
		const texts: string[] = [];
		new MutationObserver(() => texts.push(region.textContent ?? '')).observe(region, {
			characterData: true,
			childList: true,
			subtree: true,
		});
		return texts;
	});
	return () => texts.jsonValue();
}

/** Hold each `document-restore`'s answer until the returned release. */
async function holdRestores(page: Page): Promise<() => Promise<void>> {
	const gate = await page.evaluateHandle(() => {
		const { kernel } = document.querySelector('loam-shell') as unknown as {
			kernel: { personCall(): (name: string, ...args: unknown[]) => Promise<unknown> };
		};
		const personCall = kernel.personCall.bind(kernel);
		const gate = { held: 0, release: () => {} };
		const released = new Promise<void>((resolve) => {
			gate.release = resolve;
		});
		kernel.personCall = () => {
			const call = personCall();
			return async (name, ...args) => {
				const result = await call(name, ...args);
				if (name === 'document-restore') {
					gate.held += 1;
					await released;
				}
				return result;
			};
		};
		return gate;
	});
	return async () => {
		expect(await gate.evaluate((gate) => gate.held)).toBe(1);
		await gate.evaluate((gate) => gate.release());
	};
}

describe('#5559: what the documents section says goes with its project and person', () => {
	it('a restore said in one project is gone in the next', async () => {
		const { page, context } = await openShell(browser, site.root);
		await surfacesIdle(page);
		for (const name of ['Atlas', 'Beacon']) await kernelCall(page, 'project-create', { name });
		await trashed(page, ['Atlas brief'], 'atlas');
		await restores(page).click();
		await expect.poll(() => said(page, SECTION)).toBe('Atlas brief restored');
		await documentsSection(page, 'beacon');
		expect(await said(page, SECTION)).toBe('');
		await context.close();
	});

	it('a restore that ends after the switch says nothing in the next project', async () => {
		const { page, context } = await openShell(browser, site.root);
		await surfacesIdle(page);
		for (const name of ['Atlas', 'Beacon']) await kernelCall(page, 'project-create', { name });
		await trashed(page, ['Atlas brief'], 'atlas');
		const texts = await heard(page, SECTION);
		const release = await holdRestores(page);
		await restores(page).click();
		await expect.poll(() => restores(page).count()).toBe(0);
		await documentsSection(page, 'beacon');
		await release();
		await settle(page);
		expect(await said(page, SECTION)).toBe('');
		expect(await texts()).not.toContain('Atlas brief restored');
		await context.close();
	});

	it('a restore said to one person is gone for the next', async () => {
		const { page, context } = await openShell(browser, site.root);
		await surfacesIdle(page);
		await trashed(page, ['Own brief']);
		await restores(page).click();
		await expect.poll(() => said(page, SECTION)).toBe('Own brief restored');
		const signedIn = await kernelCall(page, 'auth-sign-in', {
			method: 'credentials',
			email: 'someone@example.com',
			password: 'x',
		});
		expect(signedIn).toMatchObject({ success: true });
		await expect.poll(() => said(page, SECTION)).toBe('');
		await context.close();
	});
});

describe('#5559: a message said again is announced again', () => {
	const TITLE = 'Blank note';

	it('in the list, restoring two documents with one title', async () => {
		const { page, context } = await openShell(browser, site.root);
		await surfacesIdle(page);
		await trashed(page, [TITLE, TITLE]);
		const message = `${TITLE} restored`;
		await restores(page).first().click();
		await expect.poll(() => restores(page).count()).toBe(1);
		await expect.poll(() => said(page, SECTION)).toBe(message);
		const texts = await heard(page, SECTION);
		await restores(page).click();
		await expect.poll(texts).toEqual(['', message]);
		await context.close();
	});

	it('in the sidebar, trashing then restoring two documents with one title', async () => {
		const { page, context } = await openShell(browser, site.root);
		await surfacesIdle(page);
		const ids = [await createNote(page, TITLE), await createNote(page, TITLE)];
		await documentsSection(page);
		const row = (id: string) => page.locator(`${SIDEBAR} violet-tree-item[data-id="${id}"]`);
		const act = async (id: string, action: string) => {
			await row(id).focus();
			await page.keyboard.press('Shift+F10');
			await page.locator(`${SIDEBAR} .menu [data-action="${action}"]`).click();
			await expect.poll(() => row(id).count()).toBe(0);
		};
		for (const [prefix, action, message] of [
			['doc', 'trash', `${TITLE} moved to Trash`],
			['trash', 'restore', `${TITLE} restored`],
		] as const) {
			if (prefix === 'trash') await row('trash').locator(':scope > .label').click();
			for (const id of ids) await row(`${prefix}:${id}`).waitFor();
			await act(`${prefix}:${ids[0]}`, action);
			await expect.poll(() => said(page, SIDEBAR)).toBe(message);
			const texts = await heard(page, SIDEBAR);
			await act(`${prefix}:${ids[1]}`, action);
			await expect.poll(texts).toEqual(['', message]);
		}
		await context.close();
	});
});
