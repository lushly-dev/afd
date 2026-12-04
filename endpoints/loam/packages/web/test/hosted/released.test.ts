/**
 * #3571 on the development profile, with the built shell in Chromium: a person releases a mounted command only a person
 * may run through the hosted relay (phase 5 specification, 7.2; phase 6, 8.1), and opens an instance's `ui://` view
 * through it (9.3). The instance is a real AFD server that names the deployment's bearer an approver.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type DevHost, startDevHost } from '@lushly-dev/loam-host/testing';
import { TEST_RATE_LIMIT } from '@lushly-dev/loam-identity/testing';
import type { Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	hostedProviderDeployment,
	kernelCall,
	launchForDevHost,
	openShell,
	type ShellPage,
} from '../browser/harness';
import { untilInstance } from '../mounted/support';
import { BOARD, type Fixture, startReleasedFixture } from './relay-fixtures';
import { fixtureEntry, type Result, WORKSPACE } from './relay-support';

const PASSWORD = 'correct horse battery staple';
const TOKEN = 'released-bearer-0123456789abcdef';

let host: DevHost;
let browser: Browser;
let directory: string;
let notes: Fixture;
let opened: ShellPage;
/** Every body the relay answered the page with, by the request's method and command; a body that cannot be read fails the test. */
const answers: Array<{ asked: string; body: Promise<string> }> = [];

const call = async <T = unknown>(name: string, input: unknown = {}) =>
	(await kernelCall(opened.page, name, input)) as Result<T>;

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), 'loam-released-'));
	notes = await startReleasedFixture();
	host = await startDevHost({
		config: hostedProviderDeployment(
			['passkey', 'password'],
			['[sandbox]', 'origin = "https://sandbox.example"'].join('\n'),
			await fixtureEntry(directory, 'notes', notes.url, TOKEN, [
				'audience = "team"',
				'approvals = "shell"',
				'views = true',
				'commands."notes-notes-send" = { expose = { palette = true }, preview = { command = "notes-notes-get", input = ["note"] } }',
			])
		),
		basePath: '/loam/',
		organization: { slug: 'acme', name: 'Acme' },
		people: [
			{
				email: 'olu@acme.example',
				name: 'Olu',
				role: 'owner',
				methods: ['password'],
				password: PASSWORD,
			},
		],
		rateLimit: TEST_RATE_LIMIT,
	});
	browser = await launchForDevHost(host);
	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	opened = await openShell(browser, host.root, {}, context);
	opened.page.on('response', (response) => {
		if (!response.url().includes('/mounts/')) return;
		const body = response.text();
		body.catch(() => {});
		answers.push({ asked: response.request().postData() ?? '', body });
	});
	const signedIn = await call('auth-sign-in', {
		method: 'credentials',
		email: 'olu@acme.example',
		password: PASSWORD,
	});
	expect(signedIn.success, JSON.stringify(signedIn.error)).toBe(true);
	await call('app-instance-refresh', { instance: 'notes' });
	await untilInstance(opened.page, 'notes', 'ready');
}, 240_000);

afterAll(async () => {
	await opened?.context.close();
	await browser?.close();
	await host?.close();
	await notes?.close();
	if (directory) await rm(directory, { recursive: true, force: true });
});

const sends = () => notes.ran.filter(({ command }) => command === 'notes-send');

describe('#3571: the hosted relay releases a command and reads a view', () => {
	it("sends once when the person confirms, after the preview, and the server's token never reaches the page", async () => {
		// A person's own call waits for their answer in the shell's dialog, which shows the preview's read.
		const asked = call('notes-notes-send', { note: 'n1' });
		const dialog = opened.page.getByRole('alertdialog').or(opened.page.getByRole('dialog')).first();
		await dialog.waitFor({ timeout: 15_000 });
		expect(await dialog.textContent()).toContain('Lunch on Friday');
		expect(notes.ran.map(({ command }) => command)).toContain('notes-get');
		expect(sends()).toEqual([]);
		await dialog.getByRole('button', { name: 'Confirm', exact: true }).click();
		const answered = await asked;
		expect(answered, JSON.stringify(answered)).toMatchObject({
			success: true,
			data: { note: 'n1' },
		});
		expect(sends()).toEqual([
			{ command: 'notes-send', scope: { workspace: WORKSPACE }, input: { note: 'n1' } },
		]);
		// The instance was given its own token back, which the page never held.
		const carried = notes.log.flatMap(
			({ body }) => /"dev\.afd\/approval":"([^"]+)"/.exec(body) ?? []
		);
		expect(carried[1]).toMatch(/^afdap1\./);
		// Both answers of the exchange are read: the held one, which carries the relay's handle, and the retry's.
		const exchange = answers.filter(({ asked: body }) => body.includes('notes-send'));
		const bodies = await Promise.all(exchange.map(({ body }) => body));
		const held = bodies.filter((body) => body.includes('approvalToken'));
		expect(held.length).toBeGreaterThan(0);
		expect(bodies.at(-1)).toContain('n1');
		expect(bodies.length).toBeGreaterThan(held.length);
		expect(bodies.join('\n')).not.toContain('afdap1');
	});

	it("opens the instance's view in the sandbox", async () => {
		const open = await call('shell-open', {
			target: {
				kind: 'mounted-ui',
				instance: 'notes',
				uri: BOARD.uri,
				scope: { workspace: WORKSPACE },
			},
		});
		expect(open, JSON.stringify(open)).toMatchObject({ success: true, data: { changed: true } });
		const element = opened.page.locator('loam-main loam-view-frame[data-mounted-ui] iframe');
		const outer = await (await element.elementHandle())?.contentFrame();
		await expect
			.poll(() => outer?.childFrames()[0]?.evaluate(() => document.body?.dataset.ran), {
				timeout: 15_000,
			})
			.toBe('yes');
		const refused = await call('shell-open', {
			target: {
				kind: 'mounted-ui',
				instance: 'notes',
				uri: 'ui://notes/none',
				scope: { workspace: WORKSPACE },
			},
		});
		expect(refused.error?.code).toBe('VIEW_RESOURCE_UNAVAILABLE');
	});
});
