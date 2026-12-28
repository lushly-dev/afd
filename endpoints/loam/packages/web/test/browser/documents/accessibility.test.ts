/**
 * The editor area under axe (documents specification, D10 so far; steps 10 and 11): two groups of notes, the
 * tab menu open, the documents section's tree with its row menu open, its list and its trash, and the New
 * menu open, in each theme and density, under forced colors and in the compact class, with phase 0's tags
 * and zero violations. Step 12 adds a view editor in its sandboxed frame, axe inside that frame too, a note
 * embedding another, the link picker open and the documents inspector. Step 13's second type, checklist, has
 * its own view's runs beside its D2 tests, in `checklist.test.ts`.
 */

import { type Browser, chromium, type Frame, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	agentCall,
	axe,
	type DeploymentSite,
	deploymentEntry,
	deploymentFile,
	kernelCall,
	openApp,
	openShell,
	packApp,
	serveDeployment,
	surfacesIdle,
} from '../harness';
import { sheetPackage } from './sheet';
import { createNote, editorIdle, editorView, settledAxe } from './support';

let browser: Browser;
let site: DeploymentSite;
/** With the `sheet` fixture, a view, on a second origin (step 12). */
let viewSite: DeploymentSite;

beforeAll(async () => {
	browser = await chromium.launch();
	site = await serveDeployment({
		config: deploymentFile(deploymentEntry('notes', await packApp('notes', 'anywhere'))),
	});
	viewSite = await serveDeployment({
		sandbox: true,
		config: deploymentFile(
			deploymentEntry('notes', await packApp('notes', 'anywhere')),
			deploymentEntry('sheet', await sheetPackage())
		),
	});
}, 120_000);

afterAll(async () => {
	await site?.close();
	await viewSite?.close();
	await browser?.close();
});

/** The sandbox's inner frame of a sheet view, once it has read its document. */
async function sheetFrame(page: Page, role: 'editor' | 'embed'): Promise<Frame> {
	let found: Frame | undefined;
	await expect
		.poll(async () => {
			for (const frame of page.frames()) {
				const held = await frame
					.evaluate(
						() => (window as unknown as { sheet?: { ready?: boolean; role?: string } }).sheet
					)
					.catch(() => undefined);
				if (held?.ready && held.role === role) {
					found = frame;
					return true;
				}
			}
			return false;
		})
		.toBe(true);
	return found as Frame;
}

/** Two notes side by side, the first with an unsaved draft. */
async function twoGroups(page: Page): Promise<void> {
	const one = await createNote(page, 'One');
	const two = await createNote(page, 'Two');
	await kernelCall(page, 'document-open', { document: one });
	await kernelCall(page, 'document-open', { document: two, group: 'beside' });
	await editorIdle(page);
	await expect
		.poll(
			async () =>
				(await editorView(page))?.flatMap((group) =>
					group.editors.filter((each) => each.text !== null)
				).length
		)
		.toBe(2);
	await page
		.locator('loam-editor-group:not([hidden]) loam-editor-frame:not([hidden]) textarea')
		.first()
		.click();
	await page.keyboard.type('A draft');
	await editorIdle(page);
}

it('moves the overflowing strip toward later tabs with a forward wheel in either direction', async () => {
	const opened = await openShell(browser, site.root, { viewport: { width: 390, height: 844 } });
	const { page } = opened;
	try {
		for (const name of ['Introduction', 'Images', 'Final paragraph']) {
			await kernelCall(page, 'document-open', {
				document: await createNote(page, `Winter issue · ${name}`),
			});
		}
		await editorIdle(page);
		const strip = page.locator('loam-editor-group .strip');
		for (const direction of ['ltr', 'rtl']) {
			await strip.evaluate((element, dir) => {
				element.setAttribute('dir', dir);
				element.scrollLeft = 0;
			}, direction);
			await strip.hover();
			await page.mouse.wheel(0, 90);
			await expect
				.poll(
					async () =>
						(await strip.evaluate((element) => element.scrollLeft)) * (direction === 'rtl' ? -1 : 1)
				)
				.toBeGreaterThan(0);
		}
	} finally {
		await opened.context.close();
	}
});

describe('P2-D10: the editor area under axe', () => {
	it('P2-D10: a departing workspace app leaves the project sidebar in place', async () => {
		const workspace = await serveDeployment({
			config: deploymentFile(
				deploymentEntry('hello', await packApp('hello')),
				deploymentEntry('notes', await packApp('notes', 'anywhere'))
			),
		});
		const { page, context } = await openShell(browser, workspace.root);
		try {
			await surfacesIdle(page);
			await kernelCall(page, 'project-create', { name: 'Atlas' });
			await kernelCall(page, 'scope-set', { project: 'atlas' });
			const id = await createNote(page, 'Campaign');
			await kernelCall(page, 'document-open', { document: id });
			await editorIdle(page);
			const tree = page.locator('loam-documents-sidebar');
			await tree.waitFor();
			await openApp(page, 'hello');
			await tree.waitFor({ state: 'detached' });
			// Allow the section to render before the app has finished releasing its own surfaces.
			await page.evaluate(() => {
				const { kernel } = document.querySelector('loam-shell') as unknown as {
					kernel: { call(name: string, ...args: unknown[]): Promise<unknown> };
				};
				const call = kernel.call.bind(kernel);
				kernel.call = async (name, ...args) => {
					const reply = await call(name, ...args);
					if (name === 'app-list')
						await new Promise<void>((resolve) =>
							document.addEventListener('release-app-list', () => resolve(), { once: true })
						);
					return reply;
				};
				document.addEventListener(
					'release-app-list',
					() => {
						kernel.call = call;
					},
					{ once: true }
				);
			});
			await page.locator('loam-rail loam-section-entry[section="projects"] button').click();
			await tree.getByText('Campaign', { exact: true }).waitFor();
			await page.evaluate(() => document.dispatchEvent(new Event('release-app-list')));
			await surfacesIdle(page);
			expect(await tree.isVisible()).toBe(true);
			expect(await page.locator('loam-sidebar').getAttribute('heading')).toBe('Atlas');
			expect(
				await page.locator('loam-titlebar [data-toggle="sidebar"]').getAttribute('aria-disabled')
			).toBeNull();
			await openApp(page, 'hello');
			expect(await tree.count()).toBe(0);
		} finally {
			await context.close();
			await workspace.close();
		}
	});

	it('P2-D10: a narrow sidebar gives the document title its whole row, and says its type in its name', async () => {
		const { page, context } = await openShell(browser, site.root);
		try {
			const title = 'A proposal for a spring campaign and launch';
			const id = await createNote(page, title);
			await kernelCall(page, 'section-open', { section: 'documents' });
			await editorIdle(page);
			await kernelCall(page, 'layout-set', { sidebar: { width: 200 } });
			const row = page.locator(`loam-documents-sidebar violet-tree-item[data-id="doc:${id}"]`);
			await row.waitFor();
			expect(await row.getAttribute('aria-label')).toBe(`${title}, Note`);
			const label = await row.locator(':scope > .label').boundingBox();
			if (!label) throw new Error('Expected a visible title');
			expect(label.height).toBeLessThanOrEqual(28);
			expect(await row.locator(':scope > .meta').textContent()).toBe('');
			expect(await row.locator(':scope > .label').getAttribute('title')).toContain(title);
		} finally {
			await context.close();
		}
	});

	it('P2-D10: two groups, the list with no tab and the tab menu have no violation, in each theme and density and under forced colors', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await kernelCall(page, 'section-open', { section: 'documents' });
		await editorIdle(page);
		// With no tab, main is the documents section's list, beside its tree (5.1, 8).
		expect(await settledAxe(page), 'the list and the tree').toEqual([]);
		await twoGroups(page);
		for (const theme of ['light', 'dark', 'high-contrast'] as const) {
			for (const density of ['comfortable', 'compact'] as const) {
				await kernelCall(page, 'appearance-set', { theme, density });
				await editorIdle(page);
				expect(await settledAxe(page), `${theme} ${density}`).toEqual([]);
			}
		}
		await kernelCall(page, 'appearance-set', { theme: 'light', density: 'comfortable' });
		await page.locator('loam-editor-group [role="tab"][aria-selected="true"]').first().focus();
		await page.keyboard.press('Shift+F10');
		expect(await settledAxe(page), 'the tab menu open').toEqual([]);
		await page.keyboard.press('Escape');
		await page.emulateMedia({ forcedColors: 'active' });
		expect(await settledAxe(page), 'forced colors').toEqual([]);
		await page.emulateMedia({ forcedColors: 'none' });
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	}, 90_000);

	it('P2-D10: the tree with its row menu open, the list, its trash and the New menu open have no violation, in each theme and density and under forced colors', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		const one = await createNote(page, 'One');
		await createNote(page, 'Two');
		await kernelCall(page, 'document-trash', { document: one });
		await kernelCall(page, 'section-open', { section: 'documents' });
		await editorIdle(page);
		const tree = page.locator('loam-documents-sidebar loam-tree');
		await tree.locator('violet-tree-item[data-id="trash"] > .label').click();
		await tree.locator(`violet-tree-item[data-id="trash:${one}"]`).waitFor();
		const status = page.locator('loam-documents-section violet-select[data-ref="status"]');
		const chooseStatus = async (value: 'active' | 'archived' | 'trashed') => {
			await status.locator('button.trigger').click();
			await status.locator(`violet-option[value="${value}"]`).click();
		};
		for (const theme of ['light', 'dark', 'high-contrast'] as const) {
			for (const density of ['comfortable', 'compact'] as const) {
				await kernelCall(page, 'appearance-set', { theme, density });
				await editorIdle(page);
				await chooseStatus('active');
				expect(await settledAxe(page), `${theme} ${density}, the list`).toEqual([]);
				await chooseStatus('trashed');
				expect(await settledAxe(page), `${theme} ${density}, the trash`).toEqual([]);
				await tree.locator('violet-tree-item[data-id^="doc:"]').first().focus();
				await page.keyboard.press('Shift+F10');
				expect(await settledAxe(page), `${theme} ${density}, the row menu`).toEqual([]);
				await page.keyboard.press('Escape');
				await page.locator('loam-documents-sidebar .new > button').click();
				await page.locator('loam-new-menu violet-menu-item').first().waitFor();
				expect(await settledAxe(page), `${theme} ${density}, the New menu`).toEqual([]);
				await page.keyboard.press('Escape');
			}
		}
		await kernelCall(page, 'appearance-set', { theme: 'light', density: 'comfortable' });
		await page.emulateMedia({ forcedColors: 'active' });
		await chooseStatus('active');
		expect(await settledAxe(page), 'forced colors, the list').toEqual([]);
		await tree.locator('violet-tree-item[data-id^="doc:"]').first().focus();
		await page.keyboard.press('Shift+F10');
		expect(await settledAxe(page), 'forced colors, the row menu').toEqual([]);
		await page.keyboard.press('Escape');
		await page.locator('loam-documents-sidebar .new > button').click();
		await page.locator('loam-new-menu violet-menu-item').first().waitFor();
		expect(await settledAxe(page), 'forced colors, the New menu').toEqual([]);
		await page.emulateMedia({ forcedColors: 'none' });
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	}, 180_000);

	it('P2-D10: in the compact class, the list, the New menu and the tree in its drawer have no violation', async () => {
		const opened = await openShell(browser, site.root, { viewport: { width: 390, height: 844 } });
		const { page } = opened;
		await createNote(page, 'One');
		await kernelCall(page, 'section-open', { section: 'documents' });
		await editorIdle(page);
		await page.locator('loam-documents-section h1').waitFor();
		expect(await settledAxe(page), 'compact, the list').toEqual([]);
		await kernelCall(page, 'layout-set', { compact: { drawer: 'sidebar' } });
		await page.locator('loam-documents-sidebar .new > button').click();
		await page.locator('loam-new-menu violet-menu-item').first().waitFor();
		expect(await settledAxe(page), 'compact, the New menu').toEqual([]);
		await page.keyboard.press('Escape');
		await kernelCall(page, 'layout-set', { compact: { drawer: 'sidebar' } });
		await page.locator('loam-documents-sidebar loam-tree violet-tree-item').first().waitFor();
		expect(await settledAxe(page), 'compact, the tree in its drawer').toEqual([]);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	}, 90_000);

	it('P2-D10: a restore held busy has its heading, and no violation', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await twoGroups(page);
		await page.evaluate(async () => {
			const shell = document.querySelector('loam-shell') as unknown as {
				kernel: { flush(): Promise<void> };
			};
			await shell.kernel.flush();
		});
		site.hold(/\/assets\/editor-/);
		await page.reload();
		await page.waitForFunction(() => {
			const main = document.querySelector('loam-shell')?.shadowRoot?.querySelector('loam-main');
			return main?.getAttribute('aria-busy') === 'true';
		});
		expect(
			await page.evaluate(
				() =>
					document.querySelector('loam-shell')?.shadowRoot?.querySelector('loam-main h1.announce')
						?.textContent
			)
		).toBe('Opening');
		expect(await settledAxe(page), 'busy').toEqual([]);
		site.release();
		await opened.context.close();
	}, 60_000);

	it('P2-D10: in the compact class, only the active group shows, the menu has no Open beside, and nothing is violated', async () => {
		const opened = await openShell(browser, site.root, { viewport: { width: 390, height: 844 } });
		const { page } = opened;
		await twoGroups(page);
		const shown = await page.evaluate(() =>
			[
				...(document
					.querySelector('loam-shell')
					?.shadowRoot?.querySelector('loam-main')
					?.querySelectorAll('loam-editor-group') ?? []),
			].map((group) => !(group as HTMLElement).hidden)
		);
		expect(shown).toEqual([false, true]);
		expect(await settledAxe(page), 'compact').toEqual([]);
		await page
			.locator('loam-editor-group:not([hidden]) [role="tab"][aria-selected="true"]')
			.focus();
		await page.keyboard.press('Shift+F10');
		await expect
			.poll(() =>
				page
					.locator('loam-editor-group:not([hidden]) [role="menuitem"]', { hasText: 'Open beside' })
					.isVisible()
			)
			.toBe(false);
		await opened.context.close();
	}, 60_000);

	it('P2-D10: axe waits for no animation without an end, and names one still running at its deadline', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		await page.evaluate(() => {
			const spinner = document.createElement('div');
			spinner.className = 'spinner';
			document.body.append(spinner);
			spinner.animate([{ opacity: 1 }, { opacity: 0.5 }], {
				duration: 1_000,
				iterations: Infinity,
			});
		});
		expect(await settledAxe(page, 2_000)).toEqual([]);
		await page.evaluate(() => {
			const slow = document.createElement('div');
			slow.className = 'slow';
			document.body.append(slow);
			slow.animate([{ opacity: 1 }, { opacity: 0.5 }], { duration: 60_000, id: 'fade' });
		});
		await expect(settledAxe(page, 300)).rejects.toThrow(
			'Animations still running after 300 ms: div.slow fade'
		);
		await opened.context.close();
	}, 60_000);

	it('P2-D10: a view editor beside a note that embeds another, the link picker open and the inspector have no violation, in each theme and density and under forced colors, and none inside the view’s frame', async () => {
		const opened = await openShell(browser, viewSite.root);
		const { page } = opened;
		const sheet = (
			(await kernelCall(page, 'document-create', { type: 'sheet', title: 'Sheet' })) as {
				data: { id: string };
			}
		).data.id;
		const inner = await createNote(page, 'Inner');
		const outer = await createNote(page, 'Outer');
		await agentCall(page, 'notes-content-set', { document: inner, text: 'Inner text' });
		await agentCall(page, 'notes-content-set', { document: outer, text: 'Outer', embeds: [inner] });
		await kernelCall(page, 'document-open', { document: outer });
		await kernelCall(page, 'document-open', { document: sheet, group: 'beside' });
		await kernelCall(page, 'editor-activate', { tab: 't1' });
		await kernelCall(page, 'layout-set', { inspector: { open: true } });
		await editorIdle(page);
		const frame = await sheetFrame(page, 'editor');
		await expect
			.poll(() =>
				page.evaluate(
					() =>
						!!document
							.querySelector('loam-shell')
							?.shadowRoot?.querySelector('loam-inspector loam-mount')
							?.shadowRoot?.querySelector('notes-inspector')
				)
			)
			.toBe(true);
		for (const theme of ['light', 'dark', 'high-contrast'] as const) {
			for (const density of ['comfortable', 'compact'] as const) {
				await kernelCall(page, 'appearance-set', { theme, density });
				await editorIdle(page);
				expect(await settledAxe(page), `${theme} ${density}`).toEqual([]);
			}
		}
		await kernelCall(page, 'appearance-set', { theme: 'light', density: 'comfortable' });
		expect(await axe(frame), 'inside the view editor’s frame').toEqual([]);
		// The link picker, open.
		await page.locator('loam-editor-frame[data-tab="t1"] violet-button.link').click();
		await page.locator('loam-editor-frame[data-tab="t1"] violet-button.choice').first().waitFor();
		expect(await settledAxe(page), 'the link picker open').toEqual([]);
		await page.keyboard.press('Escape');
		await page.emulateMedia({ forcedColors: 'active' });
		expect(await settledAxe(page), 'forced colors').toEqual([]);
		await page.emulateMedia({ forcedColors: 'none' });
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	}, 120_000);

	it('P2-D10: an embed’s depth and cycle stops, its Not available, and the link picker with nothing found have no violation', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		const notes: string[] = [];
		for (const title of ['Top', 'Two', 'Three', 'Four', 'Five'])
			notes.push(await createNote(page, title));
		const [a, b, c, d, e] = notes as [string, string, string, string, string];
		const write = (document: string, embeds: string[]) =>
			agentCall(page, 'notes-content-set', { document, text: 'Text', embeds });
		await write(a, [b, a, 'doc_nowhere00000']);
		await write(b, [c]);
		await write(c, [d]);
		await write(d, [e]);
		await kernelCall(page, 'document-open', { document: a });
		await editorIdle(page);
		await expect
			.poll(() =>
				page.evaluate(() => {
					const states: string[] = [];
					const walk = (root: ParentNode | null | undefined) => {
						for (const element of root?.querySelectorAll('*') ?? []) {
							if (element.localName === 'loam-embed')
								states.push((element as unknown as { state: string }).state);
							walk(element.shadowRoot);
						}
					};
					walk(document.querySelector('loam-shell')?.shadowRoot);
					return states.sort();
				})
			)
			.toEqual(['deep', 'deep', 'ready', 'ready', 'ready', 'unavailable']);
		expect(await settledAxe(page), 'a depth stop, a cycle stop and Not available').toEqual([]);
		await page.locator('loam-editor-frame:not([hidden]) violet-button.link').click();
		await page.locator('loam-editor-frame:not([hidden]) .filter input').fill('zzzz nothing');
		await expect
			.poll(() => page.locator('loam-editor-frame:not([hidden]) .none').isVisible())
			.toBe(true);
		expect(await settledAxe(page), 'the link picker with nothing found').toEqual([]);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	}, 120_000);

	it('menus spec §9: row and tab menus with an app group have no axe violations across themes, densities, forced colors and compact class', async () => {
		const menuSite = await serveDeployment({
			sandbox: true,
			config: deploymentFile(deploymentEntry('checklist', await packApp('checklist', 'anywhere'))),
		});
		const opened = await openShell(browser, menuSite.root);
		const { page } = opened;
		try {
			await surfacesIdle(page);
			await kernelCall(page, 'project-create', { name: 'Atlas' });
			await kernelCall(page, 'scope-set', { project: 'atlas' });
			const created = (await kernelCall(page, 'document-create', {
				type: 'checklist',
				title: 'Launch checklist',
			})) as { data: { id: string } };
			await kernelCall(page, 'document-open', { document: created.data.id });
			await editorIdle(page);

			const row = page.locator(
				`loam-documents-sidebar loam-tree violet-tree-item[data-id="doc:${created.data.id}"]`
			);
			const rowGroup = page.locator(
				'loam-documents-sidebar loam-tree .menu [role="group"][aria-label="From Checklist"]'
			);
			const tab = page.locator('loam-editor-group [role="tab"][aria-selected="true"]').first();
			const tabGroup = page.locator(
				'loam-editor-group .menu [role="group"][aria-label="From Checklist"]'
			);
			await row.waitFor();
			await tab.waitFor();

			for (const theme of ['light', 'dark', 'high-contrast'] as const) {
				for (const density of ['comfortable', 'compact'] as const) {
					await kernelCall(page, 'appearance-set', { theme, density });
					await editorIdle(page);

					await row.focus();
					await page.keyboard.press('Shift+F10');
					await rowGroup.waitFor();
					expect(await settledAxe(page), `row menu ${theme} ${density}`).toEqual([]);
					await page.keyboard.press('Escape');

					await tab.focus();
					await page.keyboard.press('Shift+F10');
					await tabGroup.waitFor();
					expect(await settledAxe(page), `tab menu ${theme} ${density}`).toEqual([]);
					await page.keyboard.press('Escape');
				}
			}

			await kernelCall(page, 'appearance-set', { theme: 'light', density: 'comfortable' });
			await page.emulateMedia({ forcedColors: 'active' });
			await row.focus();
			await page.keyboard.press('Shift+F10');
			await rowGroup.waitFor();
			expect(await settledAxe(page), 'row menu forced colors').toEqual([]);
			await page.keyboard.press('Escape');

			await tab.focus();
			await page.keyboard.press('Shift+F10');
			await tabGroup.waitFor();
			expect(await settledAxe(page), 'tab menu forced colors').toEqual([]);
			await page.keyboard.press('Escape');
			await page.emulateMedia({ forcedColors: 'none' });

			// Compact layout class: both tab menu and documents-drawer row menu with app group (no Open beside).
			await page.setViewportSize({ width: 390, height: 844 });
			await editorIdle(page);
			await tab.focus();
			await page.keyboard.press('Shift+F10');
			await tabGroup.waitFor();
			expect(await settledAxe(page), 'tab menu compact layout class').toEqual([]);
			await page.keyboard.press('Escape');

			await kernelCall(page, 'layout-set', { compact: { drawer: 'sidebar' } });
			await row.waitFor();
			await row.focus();
			await page.keyboard.press('Shift+F10');
			await rowGroup.waitFor();
			expect(await settledAxe(page), 'row menu compact layout class').toEqual([]);
			await page.keyboard.press('Escape');
			expect(opened.errors).toEqual([]);
		} finally {
			await opened.context.close();
			await menuSite.close();
		}
	}, 120_000);
});
