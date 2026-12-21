/**
 * E6 and theme application (phase 0 specification, sections 6.3, 6.5, 7 and 11): Mock sign-in
 * from the persona menu, appearance on the document element under media and settings, and view
 * state flushed on `pagehide`.
 */
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentCall, journal, kernelCall, layoutOf, openShell, serveDist, settle } from './harness';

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

const rootTheme = (page: Page) =>
	page.evaluate(() => ({
		theme: document.documentElement.dataset.loamTheme,
		density: document.documentElement.dataset.loamDensity ?? 'comfortable',
		surface: getComputedStyle(document.documentElement)
			.getPropertyValue('--violet-color-surface-page')
			.trim(),
	}));

describe('P2-E13: E6: sign-in through the Mock adapter', () => {
	it('signs in from the persona menu, the account button shows the actor and the journal keeps no password', async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		await expect
			.poll(() => page.locator('loam-rail .account').getAttribute('aria-label'))
			.toBe('Account, signed out');
		const before = (await journal(page)).length;
		await page.getByRole('navigation', { name: 'Apps' }).locator('button.account').click();
		await page.getByRole('menuitem', { name: 'Sign in', exact: true }).click();
		await settle(page);
		expect(await page.locator('loam-statusbar').textContent()).not.toContain('Signed in');
		const persona = page.locator('loam-rail .account');
		await expect.poll(() => persona.getAttribute('aria-label')).toBe('Account: person');
		await expect.poll(async () => (await persona.textContent())?.trim()).toBe('P');

		const added = (await journal(page)).slice(before);
		const signIn = added.findIndex((entry) => entry.command === 'auth-sign-in');
		expect(added[signIn]?.input).toEqual({
			method: 'credentials',
			email: 'person@example.com',
		});
		expect(JSON.stringify(added[signIn])).not.toContain('password');
		const next = added[signIn + 1];
		expect(next?.actor).toMatchObject({ kind: 'human', id: expect.any(String) });

		// An agent may not sign in (phase 5's 6.1): afd-auth keeps `auth-sign-in` off the agent surface, and the refused
		// call's password is kept out of the journal too.
		const sentinel = 'agent-not-kept';
		const refused = (await agentCall(page, 'auth-sign-in', {
			method: 'credentials',
			email: 'person@example.com',
			password: sentinel,
		})) as { error?: { code: string } };
		expect(refused.error?.code).toBe('COMMAND_NOT_EXPOSED');
		await settle(page);
		const entries = await journal(page);
		const agentEntry = entries.filter(
			(entry) => entry.command === 'auth-sign-in' && entry.interface === 'agent'
		);
		// Refused before the journal, as any command the agent's interface does not list.
		expect(agentEntry).toEqual([]);
		// The raw journal, every field of every entry (re-check 6), not the harness's summary of it.
		const raw = await page.evaluate(async () => {
			const shell = document.querySelector('loam-shell') as unknown as {
				journal: { read(): Promise<unknown[]> };
			};
			return JSON.stringify(await shell.journal.read());
		});
		expect(raw).not.toContain(sentinel);

		// A password the person sends is redacted before it reaches the journal.
		await kernelCall(page, 'auth-sign-out');
		await kernelCall(page, 'auth-sign-in', {
			method: 'credentials',
			email: 'person@example.com',
			password: 'not-kept',
		});
		await settle(page);
		expect(JSON.stringify(await journal(page))).not.toContain('not-kept');

		await page.getByRole('navigation', { name: 'Apps' }).locator('button.account').click();
		await page.getByRole('menuitem', { name: 'Sign out', exact: true }).click();
		await expect
			.poll(() => page.locator('loam-rail .account').getAttribute('aria-label'))
			.toBe('Account, signed out');
		expect(opened.violations).toEqual([]);
		await opened.context.close();
	});
});

describe('theme and density application', () => {
	it('follows the media under appearance system', async () => {
		for (const [options, theme] of [
			[{ colorScheme: 'light' }, 'light'],
			[{ colorScheme: 'dark' }, 'dark'],
			[{ colorScheme: 'light', contrast: 'more' }, 'high-contrast'],
			[{ colorScheme: 'dark', contrast: 'more' }, 'high-contrast-dark'],
			[{ colorScheme: 'dark', forcedColors: 'active' }, 'high-contrast-dark'],
		] as const) {
			const opened = await openShell(browser, site.origin, options);
			expect((await rootTheme(opened.page)).theme, JSON.stringify(options)).toBe(theme);
			// #3129: native controls follow the theme's scheme, dark for both dark themes. Under forced colors
			// Chromium computes its own (`light dark`), and the system colors win.
			if (!('forcedColors' in options))
				expect(
					await opened.page.evaluate(() => getComputedStyle(document.documentElement).colorScheme),
					JSON.stringify(options)
				).toBe(theme.endsWith('dark') ? 'dark' : 'light');
			await opened.context.close();
		}
	});

	it('shows high contrast on black under forced colors when the theme chosen is dark (#3129)', async () => {
		const opened = await openShell(browser, site.origin, {
			colorScheme: 'light',
			forcedColors: 'active',
		});
		const { page } = opened;
		for (const [theme, shown] of [
			['light', 'high-contrast'],
			['high-contrast', 'high-contrast'],
			['dark', 'high-contrast-dark'],
			['high-contrast-dark', 'high-contrast-dark'],
		] as const) {
			await agentCall(page, 'appearance-set', { theme });
			await expect.poll(async () => (await rootTheme(page)).theme, { message: theme }).toBe(shown);
		}
		await opened.context.close();
	});

	it('follows a media change without a reload, and appearance-set over it', async () => {
		const opened = await openShell(browser, site.origin, { colorScheme: 'light' });
		const { page } = opened;
		const light = await rootTheme(page);
		await page.emulateMedia({ colorScheme: 'dark' });
		await expect.poll(async () => (await rootTheme(page)).theme).toBe('dark');
		expect((await rootTheme(page)).surface).not.toBe(light.surface);

		await agentCall(page, 'appearance-set', { theme: 'high-contrast', density: 'compact' });
		await expect
			.poll(() => rootTheme(page))
			.toMatchObject({ theme: 'high-contrast', density: 'compact' });
		const titlebar = await page
			.locator('loam-titlebar')
			.evaluate((element) => element.getBoundingClientRect().height);
		expect(titlebar).toBe(32);
		await agentCall(page, 'appearance-set', { theme: 'system', density: 'comfortable' });
		await expect
			.poll(() => rootTheme(page))
			.toMatchObject({ theme: 'dark', density: 'comfortable' });
		const adopted = await page.evaluate(() => ({
			sheets: document.adoptedStyleSheets.length,
			styleElements: document.querySelectorAll('style').length,
			styled: document.querySelectorAll('[style]').length,
		}));
		expect(adopted.sheets).toBeGreaterThanOrEqual(2);
		expect(adopted.styleElements).toBe(0);
		expect(opened.violations).toEqual([]);
		await opened.context.close();
	});
});

describe('persistence', () => {
	it('flushes the layout on pagehide, inside the 300 ms debounce, and reads it back', async () => {
		const opened = await openShell(browser, site.origin);
		const { page } = opened;
		await agentCall(page, 'layout-set', { sidebar: { width: 333 } });
		// The event alone, so the write can finish: during a real reload the IndexedDB adapter's
		// read-then-write update can be cut off (a follow-up in the specification).
		await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
		await page.waitForTimeout(100);
		await page.reload();
		await page.waitForFunction(() => document.documentElement.dataset.loamHost === 'web');
		await page.evaluate(
			() => (document.querySelector('loam-shell') as unknown as { ready: Promise<void> }).ready
		);
		expect((await layoutOf(page)).sidebar.width).toBe(333);
		expect(
			await page
				.locator('loam-sidebar')
				.evaluate((element) => Math.round(element.getBoundingClientRect().width))
		).toBe(333);
		await opened.context.close();
	});
});
