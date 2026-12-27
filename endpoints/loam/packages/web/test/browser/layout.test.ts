/**
 * E1 and E5 (phase 0 specification, section 11): every layout change is one journaled command,
 * and the DOM's parts match `layout-get`; the layout classes at 390, 800, 1024 and 1280 wide.
 */
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	agentCall,
	type EntrySummary,
	focused,
	journal,
	kernelCall,
	type Layout,
	layoutOf,
	monogramOf,
	openShell,
	type PartBox,
	parts,
	type ShellPage,
	serveDist,
	settle,
} from './harness';
import { expectPressedToggle } from './selection-mark';

let browser: Browser;
let site: Awaited<ReturnType<typeof serveDist>>;
beforeAll(async () => {
	site = await serveDist();
	browser = await chromium.launch();
});
afterAll(async () => {
	await browser?.close();
	await site?.close();
});

/** Reads the chrome makes after a change; they are queries and change nothing. */
const READS = new Set(['layout-get', 'appearance-get', 'auth-session-get']);

/** Run `action`, then return the entries it added: exactly one for `command`, the rest reads. */
async function change(
	page: Page,
	command: string,
	action: () => Promise<unknown>
): Promise<EntrySummary> {
	const before = (await journal(page)).length;
	await action();
	await settle(page);
	const added = (await journal(page)).slice(before);
	const matching = added.filter((entry) => entry.command === command);
	expect(matching, JSON.stringify(added)).toHaveLength(1);
	expect(added.filter((entry) => entry.command !== command && !READS.has(entry.command))).toEqual(
		[]
	);
	return matching[0] as EntrySummary;
}

/** The DOM's parts against `layout-get` in the expanded or medium class. */
async function expectDomMatches(page: Page): Promise<Layout> {
	const layout = await layoutOf(page);
	const dom = await parts(page);
	const side = (box: PartBox, state: { open: boolean; width: number }) => {
		expect(box.present).toBe(state.open);
		if (box.mode === 'inline') expect(box.width).toBe(state.width);
	};
	if (dom.layoutClass === 'compact') {
		expect(dom.sidebar.present).toBe(layout.compact.drawer === 'sidebar');
		expect(dom.inspector.present).toBe(layout.compact.drawer === 'inspector');
		expect(dom.agents.present).toBe(layout.compact.drawer === 'agents');
		expect(dom.panel.present).toBe(layout.compact.sheet);
		return layout;
	}
	side(dom.sidebar, layout.sidebar);
	side(dom.inspector, layout.inspector);
	side(dom.agents, layout.agents);
	expect(dom.panel.present).toBe(layout.panel.open);
	if (dom.panel.mode === 'inline') expect(dom.panel.height).toBe(layout.panel.height);
	if (dom.panel.mode === 'maximized') {
		expect(dom.main.height).toBe(0);
		expect(dom.panel.height).toBeGreaterThan(layout.panel.height);
	}
	return layout;
}

async function shellAt(width: number, height = 900): Promise<ShellPage> {
	return openShell(browser, site.origin, { viewport: { width, height } });
}

function noViolations(opened: ShellPage) {
	expect(opened.violations).toEqual([]);
	expect(opened.errors).toEqual([]);
}

describe('P2-E13: E1: every layout change is a journaled command', () => {
	it('toggles twice when a chord is pressed twice quickly', async () => {
		const opened = await shellAt(1600);
		const { page } = opened;
		const before = (await journal(page)).length;
		await page.keyboard.press('ControlOrMeta+B');
		await page.keyboard.press('ControlOrMeta+B');
		await settle(page);
		const sets = (await journal(page))
			.slice(before)
			.filter((entry) => entry.command === 'layout-set')
			.map((entry) => entry.input);
		expect(sets).toEqual([{ sidebar: { open: false } }, { sidebar: { open: true } }]);
		await opened.context.close();
	});

	it('records chords, title-bar toggles and part buttons, and the DOM follows', async () => {
		const opened = await shellAt(1600);
		const { page } = opened;
		await expectDomMatches(page);

		const closeSidebar = await change(page, 'layout-set', () =>
			page.keyboard.press('ControlOrMeta+B')
		);
		expect(closeSidebar.input).toEqual({ sidebar: { open: false } });
		expect((await expectDomMatches(page)).sidebar.open).toBe(false);

		await change(page, 'layout-set', () => page.keyboard.press('ControlOrMeta+B'));
		await change(page, 'layout-set', () => page.keyboard.press('ControlOrMeta+Alt+B'));
		await change(page, 'layout-set', () => page.keyboard.press('ControlOrMeta+J'));
		await change(page, 'layout-set', () => page.keyboard.press('ControlOrMeta+Alt+A'));
		const layout = await expectDomMatches(page);
		const { sidebar, inspector, panel, agents } = layout;
		expect([sidebar, inspector, panel, agents].map(({ open }) => open)).toEqual([
			true,
			true,
			true,
			true,
		]);

		for (const part of ['sidebar', 'panel', 'inspector', 'agents']) {
			await expectPressedToggle(page.locator(`loam-titlebar [data-toggle="${part}"]`));
		}
		await change(page, 'layout-set', () => page.locator('loam-panel button.maximize').click());
		expect((await expectDomMatches(page)).panel.maximized).toBe(true);
		await expectPressedToggle(page.locator('loam-panel button.maximize'));
		await change(page, 'layout-set', () => page.locator('loam-panel button.maximize').click());
		await change(page, 'layout-set', () =>
			page.locator('loam-titlebar button[data-toggle="panel"]').click()
		);
		expect((await expectDomMatches(page)).panel.open).toBe(false);
		await change(page, 'layout-set', () => page.locator('loam-inspector button.close').click());
		expect((await expectDomMatches(page)).inspector.open).toBe(false);
		noViolations(opened);
		await opened.context.close();
	});

	it('records every handle: arrow steps, Home and End, a drag and a click', async () => {
		const opened = await shellAt(1600);
		const { page } = opened;
		await change(page, 'layout-set', () => page.keyboard.press('ControlOrMeta+Alt+B'));
		await change(page, 'layout-set', () => page.keyboard.press('ControlOrMeta+J'));

		const sidebarHandle = page.locator('loam-resize-handle[data-resizes="sidebar"]');
		await sidebarHandle.focus();
		const step = await change(page, 'layout-set', () => page.keyboard.press('ArrowRight'));
		expect(step.input).toEqual({ sidebar: { width: 276 } });
		await change(page, 'layout-set', () => page.keyboard.press('End'));
		expect((await expectDomMatches(page)).sidebar.width).toBe(480);
		await change(page, 'layout-set', () => page.keyboard.press('Home'));
		expect((await expectDomMatches(page)).sidebar.width).toBe(200);
		expect(await sidebarHandle.getAttribute('aria-valuenow')).toBe('200');

		const inspectorHandle = page.locator('loam-resize-handle[data-resizes="inspector"]');
		const box = await inspectorHandle.boundingBox();
		if (!box) throw new Error('No inspector handle');
		const x = box.x + box.width / 2;
		const y = box.y + box.height / 2;
		const drag = await change(page, 'layout-set', async () => {
			await page.mouse.move(x, y);
			await page.mouse.down();
			await page.mouse.move(x - 20, y, { steps: 4 });
			await page.mouse.move(x - 60, y, { steps: 4 });
			await page.mouse.up();
		});
		expect(drag.input).toEqual({ inspector: { width: 360 } });
		expect((await expectDomMatches(page)).inspector.width).toBe(360);

		// A click without dragging steps to the next preset size (WCAG 2.5.7's alternative).
		const click = await change(page, 'layout-set', () => inspectorHandle.click());
		expect(click.input).toEqual({ inspector: { width: 520 } });

		const panelHandle = page.locator('loam-resize-handle[data-resizes="panel"]');
		await panelHandle.focus();
		const up = await change(page, 'layout-set', () => page.keyboard.press('ArrowUp'));
		expect(up.input).toEqual({ panel: { height: 256 } });
		expect((await expectDomMatches(page)).panel.height).toBe(256);
		expect(await panelHandle.getAttribute('aria-orientation')).toBe('horizontal');
		noViolations(opened);
		await opened.context.close();
	});

	it('records a palette action and the palette opening and closing', async () => {
		const opened = await shellAt(1280);
		const { page } = opened;
		await change(page, 'layout-set', () => page.keyboard.press('ControlOrMeta+J'));
		await change(page, 'palette-open', () => page.keyboard.press('ControlOrMeta+K'));
		await page.waitForFunction(
			() =>
				(
					document
						.querySelector('loam-shell')
						?.shadowRoot?.querySelector('loam-palette') as unknown as {
						isOpen: boolean;
					}
				)?.isOpen === true
		);
		await page.keyboard.type('reset layout');
		await page.waitForFunction(() => {
			const palette = document
				.querySelector('loam-shell')
				?.shadowRoot?.querySelector('loam-palette');
			return (
				palette?.shadowRoot?.querySelector('violet-option')?.getAttribute('value') ===
				'layout-reset'
			);
		});
		const before = (await journal(page)).length;
		await page.keyboard.press('Enter');
		await settle(page);
		const added = (await journal(page)).slice(before).map((entry) => entry.command);
		expect(added.filter((command) => !READS.has(command))).toEqual([
			'layout-reset',
			'palette-close',
		]);
		const layout = await expectDomMatches(page);
		expect(layout.panel.open).toBe(false);
		noViolations(opened);
		await opened.context.close();
	});

	it("records view-state-set on loam.layout through kernel.agent, and refuses what's out of range", async () => {
		const opened = await shellAt(1280);
		const { page } = opened;
		const set = await change(page, 'view-state-set', () =>
			agentCall(page, 'view-state-set', { id: 'loam.layout', state: { sidebar: { width: 300 } } })
		);
		expect(set).toMatchObject({ success: true, interface: 'agent' });
		expect((await expectDomMatches(page)).sidebar.width).toBe(300);

		const refused = await change(page, 'view-state-set', () =>
			agentCall(page, 'view-state-set', { id: 'loam.layout', state: { sidebar: { width: 1000 } } })
		);
		expect(refused.success).toBe(false);
		expect((await expectDomMatches(page)).sidebar.width).toBe(300);
		noViolations(opened);
		await opened.context.close();
	});

	it('moves focus between the present parts with F6 and Shift+F6, with no command', async () => {
		const opened = await shellAt(1280);
		const { page } = opened;
		const before = (await journal(page)).length;
		const order: (string | null)[] = [];
		for (let step = 0; step < 5; step++) {
			await page.keyboard.press('F6');
			order.push((await focused(page)).part);
		}
		expect(order).toEqual(['titlebar', 'rail', 'sidebar', 'main', 'statusbar']);
		await page.keyboard.press('Shift+F6');
		expect((await focused(page)).part).toBe('main');
		expect((await journal(page)).length).toBe(before);

		// Tab continues into the part F6 focused: parts are in the Tab order.
		await page.keyboard.press('Shift+F6');
		expect((await focused(page)).part).toBe('sidebar');
		await page.keyboard.press('Tab');
		expect(await focused(page)).toMatchObject({
			tag: 'button',
			hosts: ['loam-shell', 'loam-project-links'],
			label: 'All projects',
		});

		// A maximized panel makes main inert; F6 passes over it.
		await agentCall(page, 'layout-set', { panel: { open: true, maximized: true } });
		await settle(page);
		await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
		const maximized: (string | null)[] = [];
		for (let step = 0; step < 5; step++) {
			await page.keyboard.press('F6');
			maximized.push((await focused(page)).part);
		}
		expect(maximized).toEqual(['titlebar', 'rail', 'sidebar', 'panel', 'statusbar']);
		await opened.context.close();
	});

	it('routes another path to "Nothing here" and its link home, through the Navigation API', async () => {
		const opened = await shellAt(1280);
		const { page } = opened;
		await page.evaluate(() =>
			(window as unknown as { navigation: { navigate(url: string): unknown } }).navigation.navigate(
				'/elsewhere'
			)
		);
		await expect.poll(() => page.locator('loam-main h1').textContent()).toBe('Nothing here');
		await page.locator('loam-main a').click();
		await expect.poll(() => page.locator('loam-main h1').textContent()).toBe('No apps yet');
		expect(new URL(page.url()).pathname).toBe('/');
		noViolations(opened);
		await opened.context.close();
	});
});

describe('P2-E13: E5: the layout classes', () => {
	it('explains an unavailable toggle on a standalone title bar', async () => {
		const { page, context, errors } = await openShell(browser, site.origin);
		try {
			await page.evaluate(() => {
				const bar = document.createElement('loam-titlebar');
				document.body.append(bar);
				(
					bar as HTMLElement & { setToggleReason(part: string, reason: string): void }
				).setToggleReason('panel', 'No panel in this view');
			});
			const bar = page.locator('body > loam-titlebar');
			const panel = bar.getByRole('button', { name: 'Panel', exact: true });
			const hint = bar.getByText('No panel in this view', { exact: true });
			await panel.focus();
			await expect.poll(() => hint.isVisible()).toBe(true);
			expect(await panel.getAttribute('aria-describedby')).toBe(await hint.getAttribute('id'));
			await page.keyboard.press('Escape');
			expect(await hint.isVisible()).toBe(false);
			await page.keyboard.press('Enter');
			expect(await hint.isVisible()).toBe(true);
			expect(errors).toEqual([]);
		} finally {
			await context.close();
		}
	});

	it('updates disabled toggle hints between sections before any app loads', async () => {
		const { page, context, errors } = await openShell(browser, site.origin);
		try {
			const bar = page.locator('loam-titlebar');
			const panel = bar.getByRole('button', { name: 'Panel', exact: true });
			const sidebar = bar.getByRole('button', { name: 'Sidebar', exact: true });
			const rail = page.getByRole('navigation', { name: 'Apps' });
			for (const section of ['Documents', 'Projects', 'Documents']) {
				await rail.getByRole('button', { name: section, exact: true }).click();
				const reason = `${section} has no panel`;
				await expect.poll(() => panel.getAttribute('title')).toBe(reason);
				expect(await sidebar.getAttribute('title')).toBe(
					section === 'Projects' ? 'Projects has no sidebar' : 'Sidebar'
				);
				await panel.focus();
				const hint = bar.getByText(reason, { exact: true });
				await expect.poll(() => hint.isVisible()).toBe(true);
				expect(await panel.getAttribute('aria-describedby')).toBe(await hint.getAttribute('id'));
				await page.keyboard.press('Escape');
				expect(await hint.isVisible()).toBe(false);
				expect(await panel.evaluate((node) => node.matches(':focus'))).toBe(true);
			}
			expect(errors).toEqual([]);
		} finally {
			await context.close();
		}
	});

	it.each([340, 1280])(
		'keeps New app after the list and a pinned persona before Settings at %ipx',
		async (width) => {
			const opened = await openShell(browser, site.origin, { viewport: { width, height: 740 } });
			const { page, context } = opened;
			try {
				const nav = page.getByRole('navigation', { name: 'Apps' });
				const account = nav.getByRole('button', { name: 'Account, signed out' });
				const add = nav.getByRole('button', { name: 'New app' });
				const settings = nav.getByRole('button', { name: 'Settings' });
				expect(
					await (await account.locator('.persona').elementHandle())?.evaluate(
						(el) => getComputedStyle(el).borderRadius
					)
				).not.toBe('0px');
				expect(await account.locator('violet-icon[icon="system/person"] svg').count()).toBe(1);
				const axis = width === 340 ? 'x' : 'y';
				const start = await add.boundingBox();
				const persona = await account.boundingBox();
				const last = await settings.boundingBox();
				expect(
					start && persona && last && start[axis] < persona[axis] && persona[axis] < last[axis]
				).toBe(true);
				await account.press('ArrowUp');
				const item = page.getByRole('menuitem', { name: 'Sign in', exact: true });
				await item.waitFor();
				await expect
					.poll(() => focused(page))
					.toMatchObject({ role: 'menuitem', label: 'Sign in' });
				expect(await account.getAttribute('aria-expanded')).toBe('true');
				const box = await item.boundingBox();
				expect(
					box && box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= 740
				).toBe(true);
				await page.keyboard.press('Escape');
				await expect.poll(() => focused(page)).toMatchObject({ label: 'Account, signed out' });
				await account.click();
				await item.waitFor();
				await page.locator('loam-titlebar .mark').click();
				await expect.poll(() => item.count()).toBe(0);
				await account.click();
				await item.waitFor();
				await page.setViewportSize({ width: width === 340 ? 1280 : 340, height: 740 });
				await expect.poll(() => page.locator('loam-account-menu').count()).toBe(0);
				expect(await account.getAttribute('aria-expanded')).toBe('false');
				await add.click();
				await page.locator('loam-builder').waitFor();
				await expect.poll(() => focused(page)).toMatchObject({ tag: 'input' });
				expect(await page.locator('loam-new-menu').count()).toBe(0);
				noViolations(opened);
			} finally {
				await context.close();
			}
		}
	);

	it('keeps the project chevron clickable beside live counters after resizing', async () => {
		const opened = await shellAt(1280);
		const { page } = opened;
		try {
			await kernelCall(page, 'layout-set', { sidebar: { open: true, width: 480 } });
			await page.setViewportSize({ width: 640, height: 780 });
			await settle(page);
			const bar = page.locator('loam-titlebar');
			await bar.evaluate((el) => Object.assign(el, { unread: 110, runningTasks: 110 }));
			await bar.getByRole('button', { name: 'Tasks 99+ running' }).waitFor();
			const header = page.locator('loam-rail loam-project-switcher[variant="header"] button');
			await expect
				.poll(async () => {
					const box = await header.boundingBox();
					const edge = await bar.locator('.actions').boundingBox();
					return box && edge && box.x + box.width <= edge.x + 0.5;
				})
				.toBe(true);
			const box = await header.boundingBox();
			if (!box) throw new Error('Missing switcher');
			await page.mouse.click(box.x + box.width - 16, box.y + box.height / 2);
			await expect.poll(() => header.getAttribute('aria-expanded')).toBe('true');
			expect((await parts(page)).sidebar.width).toBe(480);
		} finally {
			await opened.context.close();
		}
	});

	it('keeps the title bar usable with both counters and a long identity', async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		const bar = page.locator('loam-titlebar');
		expect(await page.locator('link[rel="icon"]').getAttribute('href')).toMatch(
			/^data:image\/svg\+xml,/
		);
		const mark = bar.locator('violet-icon[icon="brand/loam"] svg');
		expect(await mark.count()).toBe(1);
		expect(await mark.isVisible()).toBe(true);
		expect(await bar.getByText('Loam', { exact: true }).count()).toBe(0);
		expect(await bar.getAttribute('aria-label')).toBe('Loam');
		expect(await bar.locator('button.account, .new').count()).toBe(0);
		for (const width of [320, 371, 390, 391, 425, 457, 473, 680, 900, 1024]) {
			await page.setViewportSize({ width, height: 812 });
			await settle(page);
			await bar.evaluate((el) => Object.assign(el, { unread: 110, runningTasks: 110 }));
			await bar.getByRole('button', { name: 'Inbox 99+ unread' }).waitFor();
			await bar.getByRole('button', { name: 'Tasks 99+ running' }).waitFor();
			expect(await mark.isVisible(), `logo at ${width}px`).toBe(true);
			const overflow = await bar.evaluate((host) =>
				[host, ...(host.shadowRoot?.querySelectorAll('button') ?? [])]
					.filter((node) => node.scrollWidth > node.clientWidth + 1)
					.map((node) => node.className || node.localName)
			);
			expect(overflow, `${width}px`).toEqual([]);
			const nav = page.getByRole('navigation', { name: 'Apps' });
			for (const account of ['', 'A long account name with several words']) {
				await nav.evaluate((el, name) => {
					Object.assign(el, { account: name });
				}, account);
				const button = nav.getByRole('button', {
					name: account ? /long account/ : 'Account, signed out',
				});
				await button.waitFor();
				await expect.poll(() => monogramOf(button)).toBe(account ? 'AW' : '');
				for (const item of [
					button,
					nav.getByRole('button', { name: 'New app' }),
					nav.getByRole('button', { name: 'Settings' }),
				]) {
					expect(
						await item.evaluate((el) => {
							const r = el.getBoundingClientRect();
							return (
								r.width > 0 &&
								r.left >= 0 &&
								r.right <= innerWidth &&
								r.top >= 0 &&
								r.bottom <= innerHeight
							);
						}),
						`navigation at ${width}px`
					).toBe(true);
				}
			}
		}
		noViolations(opened);
		await opened.context.close();
	});

	it('opens a project from the compact drawer, closing it before the project takes focus', async () => {
		const opened = await openShell(browser, site.origin, { viewport: { width: 390, height: 844 } });
		const { page } = opened;
		try {
			await kernelCall(page, 'project-create', { name: 'Atlas' });
			await page.locator('loam-titlebar [data-toggle="sidebar"]').click();
			const project = page.locator('loam-sidebar').getByRole('button', { name: 'Atlas' });
			await expect.poll(async () => (await parts(page)).sidebar.modal).toBe(true);
			await project.focus();
			await page.keyboard.press('Enter');
			await expect.poll(async () => (await parts(page)).sidebar.modal).toBe(false);
			await expect.poll(() => focused(page)).toMatchObject({ tag: 'h1', label: 'Atlas' });
			await page.locator('loam-titlebar [data-toggle="sidebar"]').click();
			await page.getByRole('button', { name: 'New document', exact: true }).waitFor();
			expect(await page.locator('loam-sidebar').getAttribute('heading')).toBe('Atlas');
			expect(
				await page.locator('loam-sidebar').getByRole('button', { name: 'All projects' }).count()
			).toBe(0);
			noViolations(opened);
		} finally {
			await opened.context.close();
		}
	});

	it.each([390, 1280])('keeps keyboard focus after a sidebar shortcut at %ipx', async (width) => {
		const opened = await openShell(browser, site.origin, { viewport: { width, height: 844 } });
		const { page } = opened;
		if (width === 390) await page.locator('loam-titlebar [data-toggle="sidebar"]').click();
		const projects = page.locator('loam-sidebar').getByRole('button', { name: 'All projects' });
		await projects.focus();
		await page.keyboard.press('Enter');
		await page.locator('loam-projects-section').waitFor();
		await expect.poll(async () => (await parts(page)).sidebar.present).toBe(false);
		await expect.poll(async () => (await focused(page)).label).toBe('Projects');
		noViolations(opened);
		await opened.context.close();
	});

	it('shows the tab bar and a modal drawer at 390 × 844, trapping and returning focus', async () => {
		const opened = await openShell(browser, site.origin, { viewport: { width: 390, height: 844 } });
		const { page } = opened;
		let dom = await parts(page);
		expect(dom.layoutClass).toBe('compact');
		expect([dom.rail.present, dom.statusbar.present, dom.tabbar.present]).toEqual([
			false,
			false,
			true,
		]);
		expect(dom.sidebar.present).toBe(false);

		const toggle = page.locator('loam-titlebar button[data-toggle="sidebar"]');
		await toggle.focus();
		const open = await change(page, 'layout-set', () => page.keyboard.press('Enter'));
		expect(open.input).toEqual({ compact: { drawer: 'sidebar' } });
		dom = await parts(page);
		expect(dom.sidebar.modal).toBe(true);
		expect(dom.sidebar.width).toBe(320);
		expect((await focused(page)).hosts).toContain('loam-sidebar');
		// The workspace links live in the drawer's slot, outside its own shadow root.
		const drawer = page.locator('loam-sidebar dialog:modal:focus-within');
		for (const key of ['Tab', 'Shift+Tab']) {
			const links = ['All projects'];
			if (key === 'Shift+Tab') links.reverse();
			for (const label of [...links, 'Close sidebar']) {
				await page.keyboard.press(key);
				expect((await focused(page)).label, key).toBe(label);
				expect(await drawer.count(), label).toBe(1);
			}
		}
		const close = await change(page, 'layout-set', () => page.keyboard.press('Escape'));
		expect(close.input).toEqual({ compact: { drawer: null } });
		expect((await parts(page)).sidebar.present).toBe(false);
		expect(await focused(page)).toMatchObject({
			tag: 'button',
			hosts: ['loam-shell', 'loam-titlebar'],
		});
		expect((await focused(page)).label).toBe('Sidebar');
		await expectDomMatches(page);

		const sheet = await change(page, 'layout-set', () => page.keyboard.press('ControlOrMeta+J'));
		expect(sheet.input).toEqual({ compact: { sheet: true } });
		dom = await parts(page);
		expect(dom.panel.mode).toBe('sheet');
		expect(dom.panel.height).toBeGreaterThanOrEqual(Math.floor(844 * 0.4));
		expect(dom.panel.height).toBeLessThanOrEqual(Math.ceil(844 * 0.8));
		await change(page, 'layout-set', () => page.keyboard.press('Escape'));
		expect((await parts(page)).panel.present).toBe(false);
		noViolations(opened);
		await opened.context.close();
	});

	it('closes a compact drawer before the palette opens: one modal at a time', async () => {
		const opened = await openShell(browser, site.origin, { viewport: { width: 390, height: 844 } });
		const { page } = opened;
		await change(page, 'layout-set', () => page.keyboard.press('ControlOrMeta+B'));
		expect((await parts(page)).sidebar.modal).toBe(true);
		const before = (await journal(page)).length;
		await page.keyboard.press('ControlOrMeta+K');
		await settle(page);
		const added = (await journal(page)).slice(before).filter((entry) => !READS.has(entry.command));
		expect(added.map((entry) => [entry.command, entry.input])).toEqual([
			['layout-set', { compact: { drawer: null } }],
			['palette-open', {}],
		]);
		expect((await parts(page)).sidebar.present).toBe(false);
		const modals = await page.evaluate(() => {
			const count = (root: Document | ShadowRoot): number =>
				[...root.querySelectorAll('*')].reduce(
					(sum, element) =>
						sum +
						(element instanceof HTMLDialogElement && element.matches(':modal') ? 1 : 0) +
						(element.shadowRoot ? count(element.shadowRoot) : 0),
					0
				);
			return count(document);
		});
		expect(modals).toBe(1);
		noViolations(opened);
		await opened.context.close();
	});

	it('closes an open drawer and sheet when leaving the compact class', async () => {
		const opened = await openShell(browser, site.origin, { viewport: { width: 390, height: 844 } });
		const { page } = opened;
		await change(page, 'layout-set', () => page.keyboard.press('ControlOrMeta+J'));
		await change(page, 'layout-set', () => page.keyboard.press('ControlOrMeta+B'));
		expect(await layoutOf(page)).toMatchObject({ compact: { drawer: 'sidebar', sheet: true } });
		const leave = await change(page, 'layout-set', () =>
			page.setViewportSize({ width: 1280, height: 844 })
		);
		expect(leave.input).toEqual({ compact: { drawer: null, sheet: false } });
		const layout = await layoutOf(page);
		expect(layout.compact).toEqual({ drawer: null, sheet: false });
		expect((await parts(page)).layoutClass).toBe('expanded');
		await opened.context.close();
	});

	it('keeps the sidebar and panel inline at 800 and floats the inspector, closed by Escape', async () => {
		const opened = await shellAt(800);
		const { page } = opened;
		await change(page, 'layout-set', () => page.keyboard.press('ControlOrMeta+Alt+B'));
		await change(page, 'layout-set', () => page.keyboard.press('ControlOrMeta+J'));
		const dom = await parts(page);
		expect(dom.layoutClass).toBe('medium');
		expect([dom.sidebar.mode, dom.inspector.mode, dom.panel.mode]).toEqual([
			'inline',
			'overlay',
			'inline',
		]);
		expect(dom.inspector.modal).toBe(false);
		await expectDomMatches(page);
		const closed = await change(page, 'layout-set', () => page.keyboard.press('Escape'));
		expect(closed.input).toEqual({ inspector: { open: false } });
		noViolations(opened);
		await opened.context.close();
	});

	it('floats the inspector at 1024 when both side parts are open at their maximum', async () => {
		const opened = await shellAt(1024);
		const { page } = opened;
		await agentCall(page, 'layout-set', {
			sidebar: { open: true, width: 480 },
			inspector: { open: true, width: 520 },
		});
		await settle(page);
		let dom = await parts(page);
		expect(dom.layoutClass).toBe('expanded');
		expect([dom.sidebar.mode, dom.inspector.mode]).toEqual(['inline', 'overlay']);
		expect(dom.main.width).toBeGreaterThanOrEqual(360);
		await page.setViewportSize({ width: 1600, height: 900 });
		await settle(page);
		dom = await parts(page);
		expect([dom.sidebar.mode, dom.inspector.mode]).toEqual(['inline', 'inline']);
		await expectDomMatches(page);
		await opened.context.close();
	});
});
