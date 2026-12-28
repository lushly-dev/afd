/**
 * #3110: a `provider` shell that boots signed out lists no app, so stage B loads no app surfaces. A person who then
 * signs in on the page, with no reload, gets their apps' surfaces all the same: a native editor opens. Through a
 * test-only auth host: a real Better Auth server behind the shell's own HTTPS origin, as `identity/` runs it.
 */

import type { Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	type DeploymentSite,
	deploymentEntry,
	kernelCall,
	launchForDevHost,
	openShell,
	packApp,
	providerDeployment,
	serveDeployment,
	settle,
} from '../harness';
import { createNote, editorIdle, open } from './support';

const PASSWORD = 'correct horse battery staple';

let browser: Browser;
let site: DeploymentSite;

beforeAll(async () => {
	site = await serveDeployment({
		config: providerDeployment(
			['password'],
			deploymentEntry('notes', await packApp('notes', 'anywhere'))
		),
		authHost: {
			organization: { slug: 'acme', name: 'Acme' },
			methods: ['password'],
			people: [{ email: 'bea@example.com', name: 'Bea', role: 'owner', password: PASSWORD }],
		},
	});
	browser = await launchForDevHost({ spki: site.spki as string });
});

afterAll(async () => {
	await browser?.close();
	await site?.close();
});

describe('P3-E1: a sign-in on the page loads the apps a signed-out boot did not (#3110)', () => {
	it('P3-E1: a shell booted signed out, signed in with no reload, opens a native editor', async () => {
		const opened = await openShell(browser, site.root);
		const { page } = opened;
		const shell = () =>
			page.evaluate(() => {
				const element = document.querySelector('loam-shell') as unknown as {
					apps: unknown;
					appCount: number;
				};
				return { loaded: Boolean(element.apps), apps: element.appCount };
			});
		// Stage B has ended, so the sign-in below is the late path, not one stage B's own end could still cover.
		await page.waitForFunction(
			() => (document.querySelector('loam-shell') as unknown as { urlBooted: boolean }).urlBooted
		);
		// Signed out, the deployment's app is no one's to list, so no surfaces loaded.
		expect(await shell()).toEqual({ loaded: false, apps: 0 });
		const answer = (await kernelCall(page, 'auth-sign-in', {
			method: 'credentials',
			email: 'bea@example.com',
			password: PASSWORD,
		})) as { success: boolean; error?: unknown };
		expect(answer.success, JSON.stringify(answer.error)).toBe(true);
		await page.waitForFunction(
			() => (document.querySelector('loam-shell') as unknown as { apps: unknown }).apps
		);
		await settle(page);
		await editorIdle(page);
		const note = await createNote(page, 'Alpha');
		await open(page, note);
		const states = await page.evaluate(() =>
			[
				...(document
					.querySelector('loam-shell')
					?.shadowRoot?.querySelector('loam-main')
					?.querySelectorAll('loam-editor-frame:not([hidden])') ?? []),
			].map((frame) => (frame as unknown as { state: string }).state)
		);
		expect(states).toEqual(['ready']);
		expect(opened.violations).toEqual([]);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	}, 60_000);

	it('P3-E1: a signed-out toast loads the surfaces with no app listed, and a later sign-in moves main’s landing from "No apps yet" to what can be chosen (#3222)', async () => {
		const opened = await openShell(browser, site.root, { agents: 'ask' });
		const { page } = opened;
		const shell = () =>
			page.evaluate(() => {
				const element = document.querySelector('loam-shell') as unknown as {
					apps: unknown;
					appCount: number;
					landing: string;
				};
				return { loaded: Boolean(element.apps), apps: element.appCount, landing: element.landing };
			});
		const heading = () => page.locator('loam-main h1').textContent();
		await page.waitForFunction(
			() => (document.querySelector('loam-shell') as unknown as { urlBooted: boolean }).urlBooted
		);
		expect(await shell()).toEqual({ loaded: false, apps: 0, landing: 'No apps yet' });
		// A signed-out toast loads the surfaces chunk while no app is listed, leaving main on the empty shell's landing.
		const toasted = (await kernelCall(page, 'toast-show', { message: 'Signed-out notice' })) as {
			success: boolean;
			error?: unknown;
		};
		expect(toasted.success, JSON.stringify(toasted.error)).toBe(true);
		await page.waitForFunction(() =>
			Boolean((document.querySelector('loam-shell') as unknown as { apps: unknown }).apps)
		);
		// Wait for `AppSurfaces.start()` (`prepare()`) to finish while signed out, so only the rail's next read can update `landing`.
		await page.evaluate(() =>
			(
				document.querySelector('loam-shell') as unknown as {
					apps?: { start(): Promise<void> };
				}
			).apps?.start()
		);
		await settle(page);
		expect(await shell()).toEqual({ loaded: true, apps: 0, landing: 'No apps yet' });
		// Once a sign-in lists an app, the rail's read moves the landing. Its one app, of notes, has no icon to choose (D272).
		const answer = (await kernelCall(page, 'auth-sign-in', {
			method: 'credentials',
			email: 'bea@example.com',
			password: PASSWORD,
		})) as { success: boolean; error?: unknown };
		expect(answer.success, JSON.stringify(answer.error)).toBe(true);
		await page.waitForFunction(
			() => (document.querySelector('loam-shell') as unknown as { appCount: number }).appCount > 0
		);
		await settle(page);
		await expect.poll(heading).toBe('Choose a project');
		expect((await shell()).landing).toBe('Choose a project');
		expect(opened.violations).toEqual([]);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	}, 60_000);
});
