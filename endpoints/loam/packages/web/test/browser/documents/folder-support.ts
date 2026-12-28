/**
 * What the suites of the project panel share (documents specification, 8.1): its rows as they show, its menus and dialog, and
 * a project with a document of each of two types.
 */
import type { Browser, Page } from 'playwright';
import { expect } from 'vitest';
import {
	closeAndRelease,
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
import { editorIdle } from './support';

/** Two types: the checklist is a view, whose editor needs the second origin. */
export const servePanel = async (): Promise<DeploymentSite> =>
	serveDeployment({
		sandbox: true,
		config: deploymentFile(
			deploymentEntry('notes', await packApp('notes', 'anywhere')),
			deploymentEntry('checklist', await packApp('checklist', 'anywhere'))
		),
	});

export const panel = (page: Page) => page.locator('loam-documents-sidebar');
export const row = (page: Page, id: string) =>
	panel(page).locator(`violet-tree-item[data-id="${id}"]`);
export const label = (page: Page, id: string) => row(page, id).locator(':scope > .label');
/** What becomes true soon: WebKit takes many times as long as the others over each command. */
export const seen = <T>(read: () => T | Promise<T>) => expect.poll(read, { timeout: 30_000 });
/** Open the row's menu from its More button. */
export async function openMenu(page: Page, id: string): Promise<void> {
	await label(page, id).hover();
	await row(page, id).locator(':scope > .more').click();
	await panel(page).locator('.menu [role="menuitem"]').first().waitFor();
}
export const said = (page: Page) => panel(page).locator('.said').textContent();
export const dialog = (page: Page) => panel(page).locator('dialog');
export const newButton = (page: Page) => panel(page).locator('.new > button');

/** The rows in sight, each under the folder it is in: `Fonts > Sans`. */
export const rows = (page: Page): Promise<string[]> =>
	panel(page)
		.locator('violet-tree-item')
		.evaluateAll((items) =>
			items.flatMap((item) => {
				const title = (of: Element) => of.querySelector(':scope > .label')?.textContent ?? '';
				if (!item.checkVisibility()) return [];
				const folder = item.parentElement?.closest('violet-tree-item');
				return [folder ? `${title(folder)} > ${title(item)}` : title(item)];
			})
		);
/** The focused row's id. */
export const focusedRow = (page: Page): Promise<string | undefined> =>
	page.evaluate(() => {
		let element = document.activeElement;
		while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
		return (element as HTMLElement | null)?.dataset.id;
	});

interface Made {
	data?: { id: string; parts?: { id: string; title: string }[] };
}
export const update = async (page: Page, parts: object[], project = 'shop') =>
	(await kernelCall(page, 'project-update', { project, parts })) as Made;
export async function make(page: Page, type: string, title: string): Promise<string> {
	const made = (await kernelCall(page, 'document-create', { type, title })) as Made;
	return made.data?.id as string;
}
export async function show(page: Page, project = 'shop'): Promise<void> {
	await kernelCall(page, 'scope-set', { project });
	await kernelCall(page, 'section-open', { section: 'documents' });
	await editorIdle(page);
	await panel(page).locator('violet-tree').waitFor();
	await settle(page);
}
/** Shop, with a note, a checklist and no folder. */
export async function shop(browser: Browser, site: DeploymentSite) {
	const opened = await openShell(browser, site.root);
	const { page } = opened;
	page.setDefaultTimeout(30_000);
	await surfacesIdle(page);
	await kernelCall(page, 'project-create', { name: 'Shop' });
	await show(page);
	const sans = await make(page, 'notes', 'Sans');
	const brief = await make(page, 'checklist', 'Brief');
	await seen(() => rows(page)).toEqual(['Brief', 'Sans', 'Trash']);
	return { ...opened, sans, brief };
}
/**
 * Close the shell once what the person chose is written: while the first change to an idle record starts writing
 * immediately (#6193), a repeated change to the same record inside 300 ms (such as two sort changes in one test)
 * still waits for the trailing debounce, and WebKit can close before `pagehide`'s flush commits.
 */
export async function leave(opened: Awaited<ReturnType<typeof shop>>, url: string): Promise<void> {
	await opened.page.evaluate(() =>
		(
			document.querySelector('loam-shell') as unknown as { kernel: { flush(): Promise<void> } }
		).kernel.flush()
	);
	await closeAndRelease(opened, url);
}
/** A folder as the panel makes one, off the project's page. */
export const folder = async (page: Page, title: string, project = 'shop'): Promise<string> =>
	`folder:${(await update(page, [{ title, onPage: false }], project)).data?.parts?.at(-1)?.id}`;
