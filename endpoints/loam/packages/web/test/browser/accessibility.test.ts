/**
 * E4's axe runs (phase 0 specification, section 11): the Health dashboard's tags on the shell,
 * with the palette open and closed, in each theme and density, plus once under forced colors.
 * Every part is present, so each is checked.
 */
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentCall, axe, openShell, serveDist, settle } from './harness';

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

async function everyPart(page: Page) {
	await agentCall(page, 'layout-set', {
		sidebar: { open: true },
		inspector: { open: true },
		panel: { open: true },
		agents: { open: true },
	});
	await settle(page);
}

async function openPalette(page: Page) {
	await page.keyboard.press('ControlOrMeta+K');
	await page.waitForFunction(() => {
		const palette = document.querySelector('loam-shell')?.shadowRoot?.querySelector('loam-palette');
		return (
			(palette as unknown as { isOpen?: boolean } | null | undefined)?.isOpen === true &&
			!!palette?.shadowRoot?.querySelector('violet-option')
		);
	});
	await settle(page);
}

const THEMES = ['light', 'dark', 'high-contrast', 'high-contrast-dark'] as const;
const DENSITIES = ['comfortable', 'compact'] as const;

describe('P2-E13: E4: axe in every theme and density', () => {
	for (const theme of THEMES)
		for (const density of DENSITIES)
			it(`has no violations in ${theme}, ${density}, with the palette closed and open`, async () => {
				const opened = await openShell(browser, site.origin, {
					viewport: { width: 1600, height: 900 },
					reducedMotion: 'reduce',
				});
				const { page } = opened;
				await agentCall(page, 'appearance-set', { theme, density });
				await everyPart(page);
				expect(await page.evaluate(() => document.documentElement.dataset.loamTheme)).toBe(theme);
				expect(await axe(page)).toEqual([]);
				await openPalette(page);
				expect(await axe(page)).toEqual([]);
				expect(opened.violations).toEqual([]);
				await opened.context.close();
			});

	it('has no violations under forced colors, with the palette closed and open', async () => {
		const opened = await openShell(browser, site.origin, {
			viewport: { width: 1600, height: 900 },
			forcedColors: 'active',
			reducedMotion: 'reduce',
		});
		const { page } = opened;
		await everyPart(page);
		expect(await page.evaluate(() => document.documentElement.dataset.loamTheme)).toBe(
			'high-contrast'
		);
		// #2381: a pressed toolbar toggle uses the SelectedItem / SelectedItemText system pair with
		// forced-color-adjust: none so the label stays readable against its fill in forced colors.
		const toggleColors = await page.evaluate(() => {
			const probe = document.createElement('span');
			probe.style.setProperty('forced-color-adjust', 'none');
			probe.style.setProperty('background', 'SelectedItem');
			probe.style.setProperty('color', 'SelectedItemText');
			document.body.append(probe);
			const expected = {
				background: getComputedStyle(probe).backgroundColor,
				color: getComputedStyle(probe).color,
			};
			probe.remove();
			const button = document
				.querySelector('loam-shell')
				?.shadowRoot?.querySelector('loam-titlebar')
				?.shadowRoot?.querySelector<HTMLButtonElement>('button[data-toggle="sidebar"]');
			const style = button ? getComputedStyle(button) : null;
			return {
				pressed: button?.getAttribute('aria-pressed'),
				forcedColorAdjust: style?.forcedColorAdjust,
				background: style?.backgroundColor,
				color: style?.color,
				expected,
			};
		});
		expect(toggleColors.pressed).toBe('true');
		expect(toggleColors.forcedColorAdjust).toBe('none');
		expect(toggleColors.background).toBe(toggleColors.expected.background);
		expect(toggleColors.color).toBe(toggleColors.expected.color);
		expect(toggleColors.background).not.toBe(toggleColors.color);
		expect(await axe(page)).toEqual([]);
		await openPalette(page);
		expect(await axe(page)).toEqual([]);
		await opened.context.close();
	});

	it('has no violations in the compact class with a drawer open, and on the not-found route', async () => {
		const opened = await openShell(browser, site.origin, {
			viewport: { width: 390, height: 844 },
			reducedMotion: 'reduce',
		});
		const { page } = opened;
		expect(await axe(page)).toEqual([]);
		await page.keyboard.press('ControlOrMeta+B');
		await settle(page);
		expect(
			await page
				.locator('loam-sidebar')
				.evaluate(
					(element) => element.shadowRoot?.querySelector('dialog')?.matches(':modal') === true
				)
		).toBe(true);
		expect(await axe(page)).toEqual([]);
		await page.keyboard.press('Escape');
		await page.evaluate(() =>
			(window as unknown as { navigation: { navigate(url: string): unknown } }).navigation.navigate(
				'/elsewhere'
			)
		);
		await settle(page);
		expect(await axe(page)).toEqual([]);
		await opened.context.close();
	});
});

describe('names, roles and the palette keyboard', () => {
	it('exposes every part as a named landmark, and the handles as separators', async () => {
		const opened = await openShell(browser, site.origin, {
			viewport: { width: 1600, height: 900 },
		});
		const { page } = opened;
		await everyPart(page);
		const snapshot = await page.locator('loam-shell').ariaSnapshot();
		for (const line of [
			'banner "Loam"',
			'navigation "Apps"',
			'complementary "Projects"',
			'main',
			'complementary "Inspector"',
			'region "Panel"',
			'contentinfo "Status"',
			'separator "Resize sidebar"',
			'separator "Resize inspector"',
			'separator "Resize panel"',
			'heading "No apps yet" [level=1]',
		])
			expect(snapshot).toContain(line);
		await opened.context.close();
	});

	it('runs the palette from the keyboard: arrows move the active result, Escape closes and returns focus', async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		await page.locator('loam-titlebar button.search').focus();
		await page.keyboard.press('Enter');
		await page.waitForFunction(() => {
			const palette = document
				.querySelector('loam-shell')
				?.shadowRoot?.querySelector('loam-palette');
			return (
				(palette as unknown as { isOpen?: boolean } | null | undefined)?.isOpen === true &&
				!!palette?.shadowRoot?.querySelector('violet-option')
			);
		});
		const field = page.locator('loam-palette input[role="combobox"]');
		const active = () =>
			field.evaluate((input) => {
				const id = input.getAttribute('aria-activedescendant');
				const root = input.getRootNode() as ShadowRoot;
				return id ? root.getElementById(id)?.getAttribute('value') : null;
			});
		const first = await active();
		expect(first).toBeTruthy();
		await page.keyboard.press('ArrowDown');
		expect(await active()).not.toBe(first);
		await page.keyboard.press('ArrowUp');
		expect(await active()).toBe(first);
		await page.keyboard.press('Escape');
		await settle(page);
		expect(
			await page.evaluate(() => {
				let element: Element | null = document.activeElement;
				while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
				return element?.className;
			})
		).toContain('search');
		await opened.context.close();
	});

	it('shows a failure and its suggestion in the palette footer', async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		await openPalette(page);
		await page.evaluate(async () => {
			const palette = document
				.querySelector('loam-shell')
				?.shadowRoot?.querySelector('loam-palette') as unknown as {
				results: { name: string; description: string; disabled: boolean }[];
				run(name: string): Promise<void>;
			};
			palette.results = [{ name: 'notes-create', description: 'Not registered', disabled: false }];
			await palette.run('notes-create');
		});
		const footer = page.locator('loam-palette .footer[role="status"]');
		await expect.poll(() => footer.textContent()).toMatch(/notes-create/);
		expect(await page.locator('loam-palette .suggestion').textContent()).not.toBe('');
		expect(await axe(page)).toEqual([]);
		await opened.context.close();
	});
	it('keeps Tab inside the palette, both ways', async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		await openPalette(page);
		const inPalette = async () =>
			(
				await page.evaluate(() => {
					let element: Element | null = document.activeElement;
					const hosts: string[] = [];
					while (element?.shadowRoot?.activeElement) {
						hosts.push(element.tagName.toLowerCase());
						element = element.shadowRoot.activeElement;
					}
					return hosts;
				})
			).includes('loam-palette');
		for (const key of ['Tab', 'Tab', 'Tab', 'Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab']) {
			await page.keyboard.press(key);
			expect(await inPalette(), key).toBe(true);
		}
		await opened.context.close();
	});

	it('reports the toggles as pressed, and returns focus to the toggle when a focused part closes', async () => {
		const opened = await openShell(browser, site.origin, {
			viewport: { width: 1600, height: 900 },
		});
		const { page } = opened;
		const pressed = (part: string) =>
			page.locator(`loam-titlebar button[data-toggle="${part}"]`).getAttribute('aria-pressed');
		expect([await pressed('sidebar'), await pressed('inspector')]).toEqual(['true', 'false']);
		// The project switcher replaces the inline heading and its close button.
		const projects = page.locator('loam-sidebar').getByRole('button', { name: 'All projects' });
		await projects.focus();
		expect(await projects.evaluate((button) => button.matches(':focus'))).toBe(true);
		await page.keyboard.press('ControlOrMeta+B');
		await settle(page);
		expect(await pressed('sidebar')).toBe('false');
		const toggle = await page.evaluate(() => {
			let element: Element | null = document.activeElement;
			while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
			return element?.getAttribute('data-toggle');
		});
		expect(toggle).toBe('sidebar');
		await opened.context.close();
	});

	it('shows the settings tooltip on hover and focus, keeps it under the pointer, and Escape dismisses it', async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		// Amended by phase 2's step 6: the empty rail also holds Projects, the switcher and Documents, and
		// the tooltip is the rail's one `loam-tooltip` in the top layer (7.1, 7.5).
		// Amended by phase 4's step 2 (its P4-E14 lists it): Settings is no longer dimmed; it opens the settings
		// section, and its tooltip is its name, as Projects' and Documents' are.
		const entry = page.locator('loam-rail loam-section-entry.settings button');
		const tip = page.locator('loam-rail loam-tooltip');
		expect(await entry.getAttribute('aria-disabled')).toBeNull();
		await entry.hover();
		await expect.poll(() => tip.isVisible()).toBe(true);
		expect(await tip.textContent()).toBe('Settings');
		const box = await tip.boundingBox();
		if (!box) throw new Error('No tooltip box');
		await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 5 });
		expect(await tip.isVisible()).toBe(true);
		await page.keyboard.press('Escape');
		await expect.poll(() => tip.isVisible()).toBe(false);
		await page.mouse.move(600, 400);
		await entry.focus();
		await page.keyboard.press('Shift+Tab');
		await page.keyboard.press('Tab');
		await expect.poll(() => tip.isVisible()).toBe(true);
		// A press opens the settings section, and the entry says it is the current page.
		await page.keyboard.press('Enter');
		await expect.poll(() => page.locator('loam-main loam-settings-section').count()).toBe(1);
		expect(await entry.getAttribute('aria-current')).toBe('page');
		expect(await page.title()).toBe('Settings · Personal');
		await opened.context.close();
	});
});
