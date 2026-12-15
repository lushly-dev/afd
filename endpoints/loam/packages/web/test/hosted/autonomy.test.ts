/**
 * Phase 4 follow-up #2101 on the hosted lane's development profile at `/loam/`: after phase 5 step 16 (#3372)
 * enabled server-backed Phase 4 trust records on hosted `provider` deployments (`trust.servesPhase4() === true`),
 * the built web shell attaches `serverCall` (`POST <base>api/kernel/call`) and keeps `#autonomy-cap` and ordinary
 * shared settings writable rather than showing the `SHARED_RECORD_UNAVAILABLE` / `HOSTED_CAP` fallback (which
 * remains covered by `web/test/browser/autonomy.test.ts` for embedders without `serverCall`).
 */

import { type DevHost, startDevHost } from '@lushly-dev/loam-host/testing';
import { TEST_RATE_LIMIT } from '@lushly-dev/loam-identity/testing';
import type { Browser, Page, Response } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	deploymentEntry,
	hostedProviderDeployment,
	kernelCall,
	launchForDevHost,
	packApp,
	type ShellPage,
	settle,
} from '../browser/harness';
import { PASSWORD, personId, serverRows, signedInShell } from './identity-support';

const BASE = '/loam/';
const POLL = { timeout: 10_000 };
const NOTICE =
	'Loam holds every agent, the copilot included, to these rules: Act runs, Ask asks you first, Suggest only offers it to you.';
const HOSTED_CAP = 'This deployment cannot keep it yet.';

interface KernelCallExchange {
	command: string;
	input: unknown;
	scope: unknown;
	status: number;
	result?: { success?: boolean; data?: unknown; error?: { code?: string } };
}

interface StoredPersonSettingsRow {
	id: string;
	value?: Record<string, Record<string, { value?: unknown }>>;
}

interface StoredSettingRow {
	id: string;
	workspace: string;
	section: string;
	level: 'workspace' | 'project';
	values: Record<string, { value?: unknown }>;
}

let host: DevHost;
let browser: Browser;
const opened: ShellPage[] = [];

beforeAll(async () => {
	host = await startDevHost({
		config: hostedProviderDeployment(
			['passkey', 'password'],
			deploymentEntry('hello', await packApp('hello'))
		),
		basePath: BASE,
		organization: { slug: 'acme', name: 'Acme' },
		people: [
			{
				email: 'olu@acme.example',
				name: 'Olu',
				role: 'owner',
				methods: ['password'],
				password: PASSWORD,
			},
			{
				email: 'bea@acme.example',
				name: 'Bea',
				role: 'member',
				methods: ['password'],
				password: PASSWORD,
			},
		],
		rateLimit: TEST_RATE_LIMIT,
	});
	browser = await launchForDevHost(host);
}, 180_000);

afterAll(async () => {
	await Promise.all(opened.splice(0).map((page) => page.context.close()));
	await browser?.close();
	await host?.close();
});

const settingsView = (page: Page) => page.locator('loam-main loam-settings-section');
const autonomyPanel = (page: Page) =>
	page.locator('loam-main loam-settings-section loam-autonomy-section');

/** Record every `POST <base>api/kernel/call` exchange from `page`, awaited cleanly before asserting. */
function captureKernelCalls(page: Page): () => Promise<KernelCallExchange[]> {
	const pending: Array<Promise<KernelCallExchange>> = [];
	page.on('response', (response: Response) => {
		const req = response.request();
		if (req.method() !== 'POST') return;
		if (new URL(response.url()).pathname !== `${BASE}api/kernel/call`) return;
		const body = JSON.parse(req.postData() ?? '{}') as {
			command?: string;
			input?: unknown;
			scope?: unknown;
		};
		pending.push(
			response
				.json()
				.catch(() => ({}))
				.then((json: unknown) => ({
					command: String(body.command ?? ''),
					input: body.input,
					scope: body.scope,
					status: response.status(),
					result: (json as { result?: KernelCallExchange['result'] }).result,
				}))
		);
	});
	return () => Promise.all(pending);
}

/** Read one person's `loam.settings~<person>` row straight from the hosted server's `loam.sqlite`. */
function personSettingsRow(person: string): StoredPersonSettingsRow | undefined {
	const row = host
		.db()
		.loam.prepare('SELECT value FROM records WHERE tbl = ? AND id = ?')
		.get('settings', `loam.settings~${person}`) as { value: string } | undefined;
	return row ? (JSON.parse(row.value) as StoredPersonSettingsRow) : undefined;
}

describe('Hosted provider autonomy cap and ordinary settings persistence (#2101, #3372)', () => {
	it('renders a writable autonomy cap (no HOSTED_CAP fallback) and persists it through api/kernel/call into loam.sqlite', async () => {
		const olu = await signedInShell(browser, host, 'olu@acme.example', opened);
		const readOluCalls = captureKernelCalls(olu.page);
		const oluId = personId(host, 'olu@acme.example');

		await kernelCall(olu.page, 'section-open', {
			section: 'settings',
			target: 'loam.autonomy',
		});
		await settle(olu.page);
		const panel = autonomyPanel(olu.page);
		await expect.poll(() => panel.count(), POLL).toBe(1);

		// Unstubbed `autonomy-list` on the hosted development profile marks the cap writable (#3372).
		expect(await kernelCall(olu.page, 'autonomy-list')).toMatchObject({
			success: true,
			data: {
				cap: null,
				writable: {
					cap: { writable: true },
					workspace: { writable: true },
				},
			},
		});
		await expect.poll(() => panel.locator('#autonomy-advisory').textContent(), POLL).toBe(NOTICE);
		await expect.poll(() => panel.locator('#autonomy-cap').count(), POLL).toBe(1);
		expect(await panel.locator('#autonomy-cap').isDisabled()).toBe(false);
		expect(await panel.locator('#cap').textContent()).not.toContain(HOSTED_CAP);

		// Saving the cap through the UI routes `autonomy-set` through `POST /loam/api/kernel/call` into `loam.sqlite`.
		await panel.locator('#autonomy-cap').selectOption('suggest');
		await expect
			.poll(() => panel.locator('.status').textContent(), POLL)
			.toBe('Your cap is saved.');

		const oluCalls = await readOluCalls();
		expect(oluCalls).toContainEqual(
			expect.objectContaining({
				command: 'autonomy-set',
				status: 200,
				input: expect.objectContaining({ level: 'person', cap: 'suggest' }),
				result: expect.objectContaining({ success: true }),
			})
		);
		expect(personSettingsRow(oluId)?.value?.['loam.autonomy']?.cap?.value).toBe('suggest');

		// Reloading restores the saved cap in the section.
		const reloaded = await olu.page.reload();
		expect(reloaded?.status()).toBe(200);
		await olu.page.waitForFunction(() => document.documentElement.dataset.loamHost === 'web');
		await expect.poll(() => panel.locator('#autonomy-cap').inputValue(), POLL).toBe('suggest');

		// A fresh browser context (clean IndexedDB) restores Olu's cap from `loam.sqlite` via `trust-record-snapshot`.
		const oluFresh = await signedInShell(browser, host, 'olu@acme.example', opened);
		await kernelCall(oluFresh.page, 'section-open', {
			section: 'settings',
			target: 'loam.autonomy',
		});
		await settle(oluFresh.page);
		await expect
			.poll(() => autonomyPanel(oluFresh.page).locator('#autonomy-cap').inputValue(), POLL)
			.toBe('suggest');
		expect(await kernelCall(oluFresh.page, 'autonomy-list')).toMatchObject({
			success: true,
			data: { cap: 'suggest', writable: { cap: { writable: true } } },
		});

		// A second person (non-owner member) has an independent writable cap, unaffected by Olu's cap.
		const bea = await signedInShell(browser, host, 'bea@acme.example', opened);
		const readBeaCalls = captureKernelCalls(bea.page);
		const beaId = personId(host, 'bea@acme.example');
		await kernelCall(bea.page, 'section-open', {
			section: 'settings',
			target: 'loam.autonomy',
		});
		await settle(bea.page);
		const beaPanel = autonomyPanel(bea.page);
		await expect.poll(() => beaPanel.locator('#autonomy-cap').count(), POLL).toBe(1);
		expect(await beaPanel.locator('#autonomy-cap').isDisabled()).toBe(false);
		expect(await beaPanel.locator('#autonomy-cap').inputValue()).toBe('');
		expect(await beaPanel.locator('#cap').textContent()).not.toContain(HOSTED_CAP);

		await beaPanel.locator('#autonomy-cap').selectOption('ask');
		await expect
			.poll(() => beaPanel.locator('.status').textContent(), POLL)
			.toBe('Your cap is saved.');
		const beaCalls = await readBeaCalls();
		expect(beaCalls).toContainEqual(
			expect.objectContaining({
				command: 'autonomy-set',
				status: 200,
				input: expect.objectContaining({ level: 'person', cap: 'ask' }),
				result: expect.objectContaining({ success: true }),
			})
		);
		expect(personSettingsRow(beaId)?.value?.['loam.autonomy']?.cap?.value).toBe('ask');
		expect(personSettingsRow(oluId)?.value?.['loam.autonomy']?.cap?.value).toBe('suggest');

		expect(olu.errors).toEqual([]);
		expect(olu.violations).toEqual([]);
		expect(oluFresh.errors).toEqual([]);
		expect(oluFresh.violations).toEqual([]);
		expect(bea.errors).toEqual([]);
		expect(bea.violations).toEqual([]);
	});

	it('persists an ordinary workspace setting through api/kernel/call into loam.sqlite and reflects it in a fresh session', async () => {
		const olu = await signedInShell(browser, host, 'olu@acme.example', opened);
		const readOluCalls = captureKernelCalls(olu.page);

		await kernelCall(olu.page, 'section-open', {
			section: 'settings',
			target: 'hello.general.greeting',
		});
		await settle(olu.page);
		const view = settingsView(olu.page);
		await expect.poll(() => view.locator('#field-greeting').count(), POLL).toBe(1);
		expect(await view.locator('#field-greeting').isDisabled()).toBe(false);
		expect(await view.locator('#from-greeting').textContent()).toBe('The default.');

		await view.locator('#field-greeting').fill('Ahoy hosted');
		await view.locator('#field-greeting').press('Tab');
		await expect.poll(() => view.locator('.status').textContent(), POLL).toBe('Greeting is saved.');
		await expect
			.poll(() => view.locator('#from-greeting').textContent(), POLL)
			.toMatch(/^Set for the workspace, by Olu, on .+\.$/);

		const calls = await readOluCalls();
		expect(calls).toContainEqual(
			expect.objectContaining({
				command: 'setting-set',
				status: 200,
				input: expect.objectContaining({
					section: 'hello.general',
					key: 'greeting',
					level: 'workspace',
					value: 'Ahoy hosted',
				}),
				result: expect.objectContaining({ success: true }),
			})
		);

		const stored = serverRows<StoredSettingRow>(host, 'setting').find(
			(row) => row.section === 'hello.general' && row.level === 'workspace'
		);
		expect(stored?.values.greeting?.value).toBe('Ahoy hosted');

		// A fresh browser context signed in as another workspace member sees the persisted ordinary setting.
		const beaFresh = await signedInShell(browser, host, 'bea@acme.example', opened);
		expect(
			await kernelCall(beaFresh.page, 'setting-get', {
				section: 'hello.general',
				key: 'greeting',
			})
		).toMatchObject({
			success: true,
			data: { value: 'Ahoy hosted', from: 'workspace' },
		});
		await kernelCall(beaFresh.page, 'section-open', {
			section: 'settings',
			target: 'hello.general.greeting',
		});
		await settle(beaFresh.page);
		await expect
			.poll(() => settingsView(beaFresh.page).locator('#field-greeting').inputValue(), POLL)
			.toBe('Ahoy hosted');

		expect(olu.errors).toEqual([]);
		expect(olu.violations).toEqual([]);
		expect(beaFresh.errors).toEqual([]);
		expect(beaFresh.violations).toEqual([]);
	});
});
