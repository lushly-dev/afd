/**
 * #2774's browser acceptance cases (A7, `docs/phases/3-identity/remote-avatars.md`):
 * the account menu and the members tab draw initials with the imported copy over them, under axe
 * and in forced colors, without relaxing `img-src 'self' data:` or making any external request;
 * a failed load removes the `<img>` leaving the initials, and a raw remote URL left in the database
 * never reaches the network.
 */

import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	axe,
	type DeploymentSite,
	kernelCall,
	launchForDevHost,
	monogramOf,
	openShell,
	providerDeployment,
	type ShellPage,
	serveDeployment,
	settle,
} from '../harness';

const PASSWORD = 'correct horse battery staple';
const PNG_BASE64 =
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const OLU_URL = 'https://avatars.example/olu.png';

let browser: Browser;
let site: DeploymentSite;
const opened: ShellPage[] = [];

const host = () => site.authHost as NonNullable<DeploymentSite['authHost']>;
const shadow = (page: Page, selector: string) => page.locator('loam-shell').locator(selector);

beforeAll(async () => {
	site = await serveDeployment({
		config: providerDeployment(['passkey', 'password']),
		authHost: {
			organization: { slug: 'acme', name: 'Acme' },
			methods: ['passkey', 'password'],
			people: [
				{ email: 'olu@example.com', name: 'Olu', role: 'owner', password: PASSWORD },
				{ email: 'bea@example.com', name: 'Bea Adams', role: 'member', password: PASSWORD },
			],
			avatarFixtures: {
				[OLU_URL]: { contentType: 'image/png', bodyBase64: PNG_BASE64 },
			},
		},
	});
	browser = await launchForDevHost({ spki: site.spki as string });
});

afterAll(async () => {
	await Promise.all(opened.splice(0).map((page) => page.context.close()));
	await browser?.close();
	await site?.close();
});

async function signIn(page: Page, email: string): Promise<void> {
	const answer = (await kernelCall(page, 'auth-sign-in', {
		method: 'credentials',
		email,
		password: PASSWORD,
	})) as { success: boolean; error?: unknown };
	expect(answer.success, JSON.stringify(answer.error)).toBe(true);
	await page.waitForFunction(() => {
		const el = document.querySelector('loam-shell') as { account?: string } | null;
		return typeof el?.account === 'string' && el.account !== '';
	});
	await settle(page);
}

/** Run axe once shadow-root animations finish so hover/focus transitions never skew color contrast. */
async function axeAtRest(page: Page) {
	await page.waitForFunction(() => {
		const roots: Array<Document | ShadowRoot> = [document];
		for (let index = 0; index < roots.length; index++)
			for (const node of (roots[index] as Document | ShadowRoot).querySelectorAll('*'))
				if (node.shadowRoot) roots.push(node.shadowRoot);
		return roots.every((root) =>
			root.getAnimations().every((animation) => animation.playState !== 'running')
		);
	});
	return axe(page);
}

/** The rail's account button: the monogram it draws and its accessible name. */
async function railAccount(page: Page) {
	const button = shadow(page, '[role="navigation"]:not([hidden]) .account');
	return { monogram: await monogramOf(button), label: await button.getAttribute('aria-label') };
}

describe('#2774 A7: chrome avatars, axe, forced colors, and fallback', () => {
	it('draws initials and the imported copy in the account menu and members tab, under axe and forced colors, with unchanged CSP and zero external requests', async () => {
		const externalRequests: string[] = [];
		const shell = await openShell(browser, site.root, {
			viewport: { width: 1280, height: 800 },
			reducedMotion: 'reduce',
		});
		opened.push(shell);
		const { page } = shell;
		const origin = new URL(site.root).origin;
		page.on('request', (req) => {
			const url = req.url();
			if (url.startsWith('http://') || url.startsWith('https://')) {
				if (new URL(url).origin !== origin) externalRequests.push(url);
			}
		});

		// CSP img-src stays strictly `'self' data:` — never widened for remote avatar hosts.
		const csp = await page.evaluate(
			() =>
				document
					.querySelector('meta[http-equiv="Content-Security-Policy"]')
					?.getAttribute('content') ?? ''
		);
		expect(csp).toContain("img-src 'self' data:;");

		await signIn(page, 'olu@example.com');

		// Before setting an image: initials only in the account menu.
		await page.mouse.move(0, 0);
		await shadow(page, '[role="navigation"]:not([hidden]) .account').focus();
		await page.keyboard.press('Enter');
		await shadow(page, 'loam-account-menu').getByRole('menuitem', { name: 'Sign out' }).waitFor();
		expect(await shadow(page, 'loam-account-menu .avatar-initials').textContent()).toBe('O');
		expect(await shadow(page, 'loam-account-menu .avatar-img').count()).toBe(0);
		await page.keyboard.press('Escape');

		// Import an avatar via `account-update`; provider stores only the served same-origin path.
		const updated = (await kernelCall(page, 'account-update', { image: OLU_URL })) as {
			success: boolean;
			data?: { image: string | null };
			error?: unknown;
		};
		expect(updated.success, JSON.stringify(updated.error)).toBe(true);
		expect(updated.data?.image).toMatch(/^\/api\/auth\/loam\/avatar\/[A-Za-z0-9_-]+\?v=[a-f0-9]+$/);

		// `account-update` refreshes the cached session adapter immediately, so reopening the account
		// menu shows the imported copy without reloading the page (#2774).
		await page.mouse.move(0, 0);
		await shadow(page, '[role="navigation"]:not([hidden]) .account').focus();
		await page.keyboard.press('Enter');
		await shadow(page, 'loam-account-menu .avatar-img').waitFor();
		await expect
			.poll(() =>
				shadow(page, 'loam-account-menu .avatar-img').evaluate((el) => {
					const img = el as HTMLImageElement;
					return img.complete && img.naturalWidth > 0;
				})
			)
			.toBe(true);
		expect(await shadow(page, 'loam-account-menu .avatar-initials').textContent()).toBe('O');
		expect(await axeAtRest(page), 'account menu with avatar').toEqual([]);
		await page.keyboard.press('Escape');

		// Members tab: Olu shows initials + loaded image, Bea shows initials only, zero axe violations.
		const openedTab = (await kernelCall(page, 'section-open', {
			section: 'account',
			path: 'members',
		})) as { success: boolean };
		expect(openedTab.success).toBe(true);
		const section = shadow(page, 'loam-main loam-account-section');
		await expect
			.poll(() => section.locator('caption').first().textContent())
			.toContain('People (2)');
		await expect
			.poll(() =>
				section
					.locator('tbody tr')
					.first()
					.locator('.avatar-img')
					.evaluate((el) => {
						const img = el as HTMLImageElement;
						return img.complete && img.naturalWidth > 0;
					})
			)
			.toBe(true);
		expect(await section.locator('tbody tr').nth(0).locator('.avatar-initials').textContent()).toBe(
			'O'
		);
		expect(await section.locator('tbody tr').nth(1).locator('.avatar-initials').textContent()).toBe(
			'BA'
		);
		expect(await section.locator('tbody tr').nth(1).locator('.avatar-img').count()).toBe(0);
		expect(await axeAtRest(page), 'members tab with avatar').toEqual([]);

		// Forced colors: both account menu and members tab pass axe with zero violations.
		await page.emulateMedia({ forcedColors: 'active' });
		expect(await page.evaluate(() => matchMedia('(forced-colors: active)').matches)).toBe(true);
		await settle(page);
		expect(await axeAtRest(page), 'members tab under forced colors').toEqual([]);

		await page.mouse.move(0, 0);
		await shadow(page, '[role="navigation"]:not([hidden]) .account').focus();
		await page.keyboard.press('Enter');
		await shadow(page, 'loam-account-menu .avatar-img').waitFor();
		expect(await axeAtRest(page), 'account menu under forced colors').toEqual([]);
		await page.keyboard.press('Escape');

		expect(externalRequests).toEqual([]);
		expect(shell.violations).toEqual([]);
		await shell.context.close();
	}, 60_000);

	it('leaves initials when a served avatar fails to load and never requests a raw remote URL left in the database', async () => {
		const externalRequests: string[] = [];
		const oluId = host().people['olu@example.com'] as string;
		const beaId = host().people['bea@example.com'] as string;
		const db = host().db({ writable: true });

		// 1. A raw remote URL sitting in `user.image` must never become an `<img>` or reach the network.
		db.prepare('UPDATE user SET image = ? WHERE id = ?').run(
			'https://tracker.invalid/pixel.png',
			beaId
		);

		const shell = await openShell(browser, site.root, {
			viewport: { width: 1280, height: 800 },
			reducedMotion: 'reduce',
		});
		opened.push(shell);
		const { page } = shell;
		const origin = new URL(site.root).origin;
		page.on('request', (req) => {
			const url = req.url();
			if (url.startsWith('http://') || url.startsWith('https://')) {
				if (new URL(url).origin !== origin) externalRequests.push(url);
			}
		});

		await signIn(page, 'olu@example.com');
		await kernelCall(page, 'section-open', { section: 'account', path: 'members' });
		const section = shadow(page, 'loam-main loam-account-section');
		await expect
			.poll(() => section.locator('caption').first().textContent())
			.toContain('People (2)');
		const beaRow = section.locator('tbody tr', { hasText: 'Bea Adams' });
		expect(await beaRow.locator('.avatar-initials').textContent()).toBe('BA');
		expect(await beaRow.locator('.avatar-img').count()).toBe(0);
		expect(externalRequests).toEqual([]);

		// 2. A served avatar path whose copy is missing (404) fires `error` and removes `<img>`, leaving initials.
		const missingPath = `/api/auth/loam/avatar/${oluId}?v=missing123`;
		db.prepare('UPDATE user SET image = ? WHERE id = ?').run(missingPath, oluId);
		const failedResponses: number[] = [];
		page.on('response', (res) => {
			if (res.url().includes(missingPath)) failedResponses.push(res.status());
		});

		await page.reload({ waitUntil: 'domcontentloaded' });
		await page.waitForFunction(() => {
			const el = document.querySelector('loam-shell') as { account?: string } | null;
			return typeof el?.account === 'string' && el.account !== '';
		});
		await settle(page);

		// Members tab: the 404 image removes itself, leaving Olu's initials visible.
		await expect.poll(() => failedResponses.includes(404)).toBe(true);
		const oluRowAfter = shadow(page, 'loam-main loam-account-section').locator('tbody tr', {
			hasText: 'Olu',
		});
		await expect.poll(() => oluRowAfter.locator('.avatar-img').count()).toBe(0);
		expect(await oluRowAfter.locator('.avatar-initials').textContent()).toBe('O');

		// Account menu: the 404 image also removes itself, leaving Olu's initials visible.
		await page.mouse.move(0, 0);
		await shadow(page, '[role="navigation"]:not([hidden]) .account').focus();
		await page.keyboard.press('Enter');
		await shadow(page, 'loam-account-menu').getByRole('menuitem', { name: 'Sign out' }).waitFor();
		await expect.poll(() => shadow(page, 'loam-account-menu .avatar-img').count()).toBe(0);
		expect(await shadow(page, 'loam-account-menu .avatar-initials').textContent()).toBe('O');
		expect(await axeAtRest(page), 'account menu after failed image fallback').toEqual([]);
		await page.keyboard.press('Escape');

		expect(externalRequests).toEqual([]);
		expect(shell.violations).toEqual([]);
		await shell.context.close();
	}, 60_000);
});

describe("#5591: the rail's account button, under axe and forced colors", () => {
	it.each([
		{ who: 'signed out', email: null, monogram: '', label: 'Account, signed out' },
		{ who: 'one word', email: 'olu@example.com', monogram: 'O', label: 'Account: Olu' },
		{ who: 'two words', email: 'bea@example.com', monogram: 'BA', label: 'Account: Bea Adams' },
	])('draws the monogram and keeps the full name: $who', async ({ email, monogram, label }) => {
		const shell = await openShell(browser, site.root, {
			viewport: { width: 1280, height: 800 },
			reducedMotion: 'reduce',
		});
		opened.push(shell);
		const { page } = shell;
		if (email) await signIn(page, email);
		await expect.poll(() => railAccount(page)).toEqual({ monogram, label });
		await page
			.getByRole('navigation', { name: 'Apps' })
			.getByRole('button', { name: label, exact: true })
			.waitFor();
		const icon = shadow(page, '[role="navigation"]:not([hidden]) .persona violet-icon');
		expect(await icon.isVisible()).toBe(!email);
		expect(await axeAtRest(page), 'at rest').toEqual([]);

		await page.emulateMedia({ forcedColors: 'active' });
		expect(await page.evaluate(() => matchMedia('(forced-colors: active)').matches)).toBe(true);
		await settle(page);
		expect(await railAccount(page)).toEqual({ monogram, label });
		expect(await icon.isVisible()).toBe(!email);
		expect(await axeAtRest(page), 'under forced colors').toEqual([]);
		// Hovered, the button turns forced colors off and pairs its own text and fill; axe reads no generated text, so the
		// monogram's fill is asked for: any of its own would come between the two.
		const persona = shadow(page, '[role="navigation"]:not([hidden]) .persona');
		await persona.hover();
		await expect
			.poll(() => persona.evaluate((el) => getComputedStyle(el).backgroundColor))
			.toBe('rgba(0, 0, 0, 0)');
		expect(shell.violations).toEqual([]);
		await shell.context.close();
	});
});
