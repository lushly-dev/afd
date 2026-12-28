/**
 * P5-B8 & T43 Chromium acceptance suite:
 * 1. Stock `@lushly-dev/violet-server` (`endpoints/violet-server/dist/bin.js`, zero Loam-specific code)
 *    mounted via `kind = "mounted"`, `prefix = "violet"`, running `violet-node-list`, `violet-token-resolve`,
 *    and `violet-node-export` through `loam-console`, verifying adapter-rendered results, call history + Load into
 *    form, scoped `event-list` activity, `MOUNT_PLAIN_MCP_WHOLE_ONLY` warning, `"whole"` taint in a copilot
 *    session, and axe WCAG 2.2 AA clean in `light`, `dark`, and `high-contrast`.
 * 2. Console complete features: nested objects (depth 3), arrays of primitives & objects (add/remove/reorder),
 *    `oneOf`/`anyOf` branch selection, explicit JSON input fallback toggle, Capabilities tab (grants, contexts,
 *    skills, `specialists[]` + "Run specialist" opening `copilot-delegate` in palette, mounted `ui://` views
 *    + "Open view" calling `shell-open`), and pending confirmation cue + "Open in inbox" calling `shell-open`.
 */

import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { packUmbel, runFromConsole, untilInstance } from '../../mounted/support';
import { startViewServer, type ViewServer } from '../../mounted/view-server';
import {
	packVioletMounted,
	startVioletHttpBridge,
	type VioletHttpBridge,
} from '../../mounted/violet-http-bridge';
import { buildScaffold } from '../bundle';
import {
	agentCall,
	axe,
	type DeploymentSite,
	deploymentEntry,
	kernelCall,
	loam,
	openApp,
	openShell,
	type ShellPage,
	serveDeployment,
	settle,
	surfacesIdle,
} from '../harness';

const COMPLEX_SCHEMA = {
	type: 'object',
	properties: {
		nested: {
			type: 'object',
			title: 'Nested',
			properties: {
				level2: {
					type: 'object',
					title: 'Level 2',
					properties: {
						level3: {
							type: 'object',
							title: 'Level 3',
							properties: {
								label: { type: 'string', title: 'Leaf label', minLength: 2 },
							},
							required: ['label'],
						},
					},
					required: ['level3'],
				},
			},
		},
		items: {
			type: 'array',
			title: 'Items',
			items: {
				type: 'object',
				properties: {
					name: { type: 'string', title: 'Item name' },
					score: { type: 'number', title: 'Score' },
				},
				required: ['name'],
			},
		},
		mode: {
			title: 'Mode',
			oneOf: [
				{ title: 'Text mode', type: 'string', minLength: 2 },
				{ title: 'Count mode', type: 'integer', minimum: 1 },
			],
		},
	},
	additionalProperties: false,
};

const LISTS_SCHEMA = {
	type: 'object',
	properties: {
		pair: { type: 'array', title: 'Pair', items: { type: 'string' }, maxItems: 2 },
		closed: { type: 'array', title: 'Closed', items: { type: 'string' }, maxItems: 0 },
		kind: { const: 'app' },
	},
	required: ['kind'],
	additionalProperties: false,
};

const STUDIO_MANIFEST_EXTRA = `
[[grants]]
name = "store"
reason = "Store local items"

[[contexts]]
name = "studio-context"
description = "Studio review context"

[[skills]]
name = "studio-skill"
path = "skills/studio-skill"

[[commands]]
name = "studio-complex"
title = "Complex form"
description = "Exercises nested objects, arrays, and oneOf."
category = "studio"
effects = ["inspect"]
input_schema = "schemas/studio-complex.input.json"

[[commands]]
name = "studio-lists"
title = "Bounded lists"
description = "Exercises lists with an item limit and a field with one allowed value."
category = "studio"
effects = ["inspect"]
input_schema = "schemas/studio-lists.input.json"

[[commands]]
name = "studio-mutate"
title = "Mutate studio"
description = "A guarded mutation for pending confirmation testing."
category = "studio"
effects = ["plugin-state"]
confirm_prompt = "Confirm studio mutation?"
input_schema = { type = "object", properties = { note = { type = "string" } }, additionalProperties = false }

[[agents]]
id = "reviewer"
title = "Studio Reviewer"
description = "Reviews studio state"
instructions = "Inspect studio items read-only."
tools = ["studio-complex"]
`;

const STUDIO_SOURCE = `import { defineApp, success } from '@lushly-dev/loam-sdk';

export default defineApp({
	sdk: 1,
	handlers: {
		'studio-ping': async () => success({ pong: true }),
		'studio-complex': async (input) => success({ echoed: input }),
		'studio-lists': async (input) => success({ echoed: input }),
		'studio-mutate': async (input) => success({ mutated: true, input }),
	},
});
`;

let browser: Browser;
let root: string;
let violet: VioletHttpBridge;
let viewServer: ViewServer;
let site: DeploymentSite;

async function choose(page: Page, name: string) {
	await page.locator(`loam-console violet-option[value="${name}"]`).click();
	await page.locator(`loam-console violet-option[value="${name}"][selected]`).waitFor();
	await settle(page);
}

async function closeClean(opened: ShellPage) {
	expect(opened.violations).toEqual([]);
	expect(opened.errors).toEqual([]);
	await opened.context.close();
}

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), 'loam-console-violet-'));
	violet = await startVioletHttpBridge();
	viewServer = await startViewServer('probe');
	const violetPkg = await packVioletMounted();
	const umbelPkg = await packUmbel();

	// Build a native manifest-v4 app with specialist, grants, contexts/skills, and complex schema.
	const studioDir = join(root, 'studio');
	const created = await loam(
		['app', 'new', 'studio', '--kind', 'native', '--dir', studioDir],
		root
	);
	expect(created.ok, JSON.stringify(created.output)).toBe(true);
	const baseToml = await readFile(join(studioDir, 'loam-app.toml'), 'utf8');
	await writeFile(
		join(studioDir, 'loam-app.toml'),
		`${baseToml.replace('manifest_version = 1', 'manifest_version = 4')}\n${STUDIO_MANIFEST_EXTRA}`
	);
	await mkdir(join(studioDir, 'skills/studio-skill'), { recursive: true });
	await writeFile(
		join(studioDir, 'skills/studio-skill/SKILL.md'),
		'---\nname: studio-skill\ndescription: Guide for the studio fixture app.\n---\n\n# Studio skill\n'
	);
	await writeFile(
		join(studioDir, 'schemas/studio-complex.input.json'),
		JSON.stringify(COMPLEX_SCHEMA)
	);
	await writeFile(join(studioDir, 'schemas/studio-lists.input.json'), JSON.stringify(LISTS_SCHEMA));
	await writeFile(join(studioDir, 'src/app.ts'), STUDIO_SOURCE);
	await buildScaffold(studioDir);
	const packed = await loam(['app', 'pack', studioDir, '--out', join(studioDir, 'package')], root);
	expect(packed.ok, JSON.stringify(packed.output)).toBe(true);

	const config = [
		'deployment_version = 4',
		'',
		'[copilot]',
		'default = "scripted"',
		'',
		'[[copilot.providers]]',
		'id = "scripted"',
		'kind = "test"',
		'model = "scripted"',
		'',
		deploymentEntry('studio', join(studioDir, 'package')),
		'',
		'[apps.violet]',
		'app = "violet"',
		`package = ${JSON.stringify(violetPkg)}`,
		'transport = "http"',
		'prefix = "violet"',
		`url = ${JSON.stringify(violet.url)}`,
		'audience = "person"',
		// Intentionally request `per-part` to prove plain-MCP downgrades it fail-closed to `whole` with warning.
		'labels = "per-part"',
		'[apps.violet.commands."violet-node-create"]',
		'expose = { palette = true, agent = true }',
		'[apps.violet.commands."violet-token-add"]',
		'expose = { palette = true, agent = true }',
		'',
		'[apps.probe]',
		'app = "umbel"',
		`package = ${JSON.stringify(umbelPkg)}`,
		'transport = "http"',
		'prefix = "probe"',
		`url = ${JSON.stringify(viewServer.url)}`,
		'audience = "person"',
		'views = true',
		'',
	].join('\n');

	site = await serveDeployment({
		config,
		mounts: true,
		sandbox: true,
	});
	// Wire a scripted `kind = "test"` provider on the served site so Chromium exercises a real
	// copilot session calling `violet-node-list` against stock violet-server and records `"whole"` taint.
	const assets = join(site.out, 'assets');
	const copilotChunks: string[] = [];
	for (const name of await readdir(assets)) {
		if (!/^copilot-[\w-]+\.js$/.test(name)) continue;
		if (/\bcreateWebCopilot\b/.test(await readFile(join(assets, name), 'utf8'))) {
			copilotChunks.push(name);
		}
	}
	expect(copilotChunks).toHaveLength(1);
	const copilotChunk = copilotChunks[0] as string;
	const builtChunk = copilotChunk.replace(/\.js$/, '.built.js');
	await rename(join(assets, copilotChunk), join(assets, builtChunk));
	await writeFile(
		join(assets, copilotChunk),
		[
			`import { createHostTransport as originalCreateHostTransport } from './${builtChunk}';`,
			`export { createWebCopilot } from './${builtChunk}';`,
			'const SCRIPTS = {',
			"  'violet-taint': [",
			"    { tools: [{ name: 'violet-node-list', input: {} }] },",
			"    { tools: [{ name: 'violet-token-resolve', input: { nodeId: 'brand' } }] },",
			'    { answered: true },',
			"    { text: 'Listed and resolved Violet tokens.' },",
			'  ],',
			'};',
			'export function createHostTransport(target, _scripts, desktopInvoke) {',
			'  return originalCreateHostTransport(target, SCRIPTS, desktopInvoke);',
			'}',
			'',
		].join('\n')
	);
	browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
	await browser?.close();
	await site?.close();
	await violet?.close();
	await viewServer?.close();
	if (root) await rm(root, { recursive: true, force: true });
});

async function scanForLoamImports(dir: string): Promise<string[]> {
	const hits: string[] = [];
	const entries = await readdir(dir, { withFileTypes: true });
	for (const entry of entries) {
		if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			hits.push(...(await scanForLoamImports(full)));
		} else if (/\.(?:[cm]?[jt]sx?|json)$/.test(entry.name)) {
			const text = await readFile(full, 'utf8');
			if (text.includes('@lushly-dev/loam-')) hits.push(full);
		}
	}
	return hits;
}

describe('P5-B8: stock Violet through loam-console and Console complete', () => {
	it('keeps foundations/violet/ and endpoints/violet-server/ free of any @lushly-dev/loam-* imports', async () => {
		const here = fileURLToPath(new URL('.', import.meta.url));
		const violetFoundation = resolve(here, '../../../../../../../foundations/violet');
		const violetServer = resolve(here, '../../../../../../../endpoints/violet-server');
		expect(await scanForLoamImports(violetFoundation)).toEqual([]);
		expect(await scanForLoamImports(violetServer)).toEqual([]);
	});

	it('mounts stock violet-server unmodified, runs violet-node-list, violet-token-resolve, and violet-node-export through loam-console, records history & activity, and enforces whole taint', async () => {
		const opened = await openShell(browser, site.origin, {
			viewport: { width: 1600, height: 900 },
			reducedMotion: 'reduce',
		});
		const { page } = opened;
		const row = await untilInstance(page, 'violet', 'ready');
		expect(row.state).toBe('ready');

		// Verify plainMcp flag and MOUNT_PLAIN_MCP_WHOLE_ONLY warning via app-instance-list.
		const instList = (await kernelCall(page, 'app-instance-list')) as {
			data?: {
				instances: Array<{
					instance: string;
					plainMcp?: boolean;
					warnings: Array<{ code: string }>;
				}>;
			};
		};
		const violetRow = instList.data?.instances.find((item) => item.instance === 'violet');
		expect(violetRow?.plainMcp).toBe(true);
		expect(violetRow?.warnings.some((w) => w.code === 'MOUNT_PLAIN_MCP_WHOLE_ONLY')).toBe(true);

		await openApp(page, 'violet');
		await page.locator('loam-console').waitFor();
		await surfacesIdle(page);

		// Warning is visible in the console header.
		expect(await page.locator('loam-console .stack').textContent()).toContain(
			'Plain MCP instances do not support'
		);

		// 1. Run violet-node-list through the console (initially empty).
		await choose(page, 'violet-node-list');
		const listBefore = await runFromConsole(page);
		expect(listBefore.result).toContain('nodes');
		expect(listBefore.labels[0]).toBe('Untrusted: from violet');

		// Seed a node + token through stock violet-server so tokens.resolve and export return real tokens.
		const createdNode = (await kernelCall(page, 'violet-node-create', {
			id: 'brand',
			name: 'Brand',
			type: 'root',
		})) as { success: boolean; error?: unknown };
		expect(createdNode.success, JSON.stringify(createdNode.error)).toBe(true);
		const addedToken = (await kernelCall(page, 'violet-token-add', {
			nodeId: 'brand',
			tokenId: 'color.brand.primary',
			value: '#3366ff',
			metadata: { category: 'color' },
		})) as { success: boolean; error?: unknown };
		expect(addedToken.success, JSON.stringify(addedToken.error)).toBe(true);

		// 2. Run violet-node-list again via console and confirm the created node renders.
		await page.locator('loam-console violet-button.run').click();
		await expect.poll(() => page.locator('loam-console .output').textContent()).toContain('brand');

		// 3. Run violet-token-resolve through the console form.
		await choose(page, 'violet-token-resolve');
		await page
			.locator('loam-console form violet-text-field')
			.first()
			.locator('input')
			.fill('brand');
		const resolved = await runFromConsole(page);
		expect(resolved.result).toContain('color.brand.primary');
		expect(resolved.result).toContain('#3366ff');
		expect(resolved.labels[0]).toBe('Untrusted: from violet');

		// 4. Run violet-node-export through the console form.
		await choose(page, 'violet-node-export');
		await page
			.locator('loam-console form violet-text-field')
			.first()
			.locator('input')
			.fill('brand');
		await page.locator('loam-console form violet-select').first().locator('button').click();
		await page
			.locator('loam-console form violet-select')
			.first()
			.locator('violet-option[value="css"]')
			.click();
		const exported = await runFromConsole(page);
		expect(exported.result).toContain('--color-brand-primary');
		expect(exported.labels[0]).toBe('Untrusted: from violet');

		// 5. Switch to History & activity tab, verify all 3 commands in history and test "Load into form".
		await page.locator('loam-console #tab-history').click();
		await page.locator('loam-console #panel-history').waitFor({ state: 'visible' });
		const historyText = (await page.locator('loam-console #panel-history').textContent()) ?? '';
		expect(historyText).toContain('violet-node-export');
		expect(historyText).toContain('violet-token-resolve');
		expect(historyText).toContain('violet-node-list');

		// Wait for scoped activity feed (`event-list`) to settle.
		await expect
			.poll(() => page.locator('loam-console #panel-history [role="status"]').textContent())
			.toMatch(/Showing \d+ event|No activity/);

		// Click "Load into form" on the newest entry (`violet-node-export`) and confirm form hydrates.
		await page.locator('loam-console #panel-history violet-button.load-into-form').first().click();
		await expect
			.poll(() => page.locator('loam-console #tab-commands').getAttribute('aria-selected'))
			.toBe('true');
		expect(await page.locator('loam-console #console-command').textContent()).toContain(
			'violet-node-export'
		);
		expect(
			await page
				.locator('loam-console form violet-text-field')
				.first()
				.locator('input')
				.inputValue()
		).toBe('brand');

		// 6. Real copilot session against mounted stock violet-server enforces `"whole"` taint & lowering despite `labels = "per-part"`.
		// Under `openShell`'s `workspace: act`, round 1 (`violet-node-list`) runs and whole-taints the session (`source: 'violet'`,
		// `labels: { content: 1, server: 0, trusted: 0 }`); round 2 (`violet-token-resolve`) is then lowered to `ask` with
		// `reason: 'taint'` even though `[apps.violet]` requested `labels = "per-part"`.
		const started = (await kernelCall(page, 'copilot-session-start', {})) as {
			success: boolean;
			data?: { session: { id: string } };
		};
		expect(started.success).toBe(true);
		const sessionId = started.data?.session.id as string;
		const sent = (await kernelCall(page, 'copilot-message-send', {
			session: sessionId,
			text: 'script:violet-taint',
		})) as { success: boolean };
		expect(sent.success).toBe(true);

		let violetNotifId: string | undefined;
		let askedReason: string | undefined;
		let askedSources: string[] | undefined;
		await expect
			.poll(
				async () => {
					const list = (await kernelCall(page, 'notification-list', {
						kind: 'confirmation',
					})) as {
						data?: {
							notifications: Array<{
								id: string;
								confirmation?: {
									command: string;
									state: string;
									asked?: { reason?: string; sources?: string[] };
								};
							}>;
						};
					};
					const match = list.data?.notifications.find(
						(n) =>
							n.confirmation?.command === 'violet-token-resolve' &&
							n.confirmation.state === 'pending'
					);
					violetNotifId = match?.id;
					askedReason = match?.confirmation?.asked?.reason;
					askedSources = match?.confirmation?.asked?.sources;
					return violetNotifId;
				},
				{ timeout: 15_000 }
			)
			.toBeTruthy();
		expect(askedReason).toBe('taint');
		expect(askedSources).toContain('violet');

		const confirmed = (await kernelCall(page, 'notification-act', {
			notification: violetNotifId,
			answer: 'confirm',
		})) as { success: boolean };
		expect(confirmed.success).toBe(true);

		// Confirm the copilot session recorded `"violet"` whole taint and whole-content labels on `violet-node-list`.
		await expect
			.poll(
				async () => {
					const got = (await kernelCall(page, 'copilot-session-get', {
						session: sessionId,
					})) as {
						data?: {
							session: { taint: Array<{ source: string }> };
							turns: Array<{
								state: string;
								calls: Array<{
									command: string;
									labels?: { content: number; server: number; trusted: number };
								}>;
							}>;
						};
					};
					const turn = got.data?.turns[0];
					const firstCall = turn?.calls.find((c) => c.command === 'violet-node-list');
					return {
						taint: got.data?.session.taint.map((entry) => entry.source) ?? [],
						labels: firstCall?.labels,
						state: turn?.state,
					};
				},
				{ timeout: 15_000 }
			)
			.toEqual({
				taint: ['violet'],
				labels: { content: 1, server: 0, trusted: 0 },
				state: 'done',
			});

		// 7. Axe WCAG 2.2 AA check across light, dark, and high-contrast themes on all three tabs.
		for (const theme of ['light', 'dark', 'high-contrast'] as const) {
			await agentCall(page, 'appearance-set', { theme });
			await surfacesIdle(page);
			for (const tabId of ['#tab-commands', '#tab-history', '#tab-capabilities'] as const) {
				await page.locator(`loam-console ${tabId}`).click();
				await surfacesIdle(page);
				expect(await axe(page), `axe ${theme} ${tabId}`).toEqual([]);
			}
		}

		await closeClean(opened);
	}, 90_000);

	it('delivers nested objects, array add/remove/reorder, oneOf branch selection, JSON fallback toggle, specialists, ui:// views, and pending confirmations cue', async () => {
		const opened = await openShell(browser, site.origin, {
			viewport: { width: 1600, height: 900 },
			reducedMotion: 'reduce',
		});
		const { page } = opened;
		await untilInstance(page, 'probe', 'ready');

		// 1. Open native `studio` app in console and exercise upgraded schema form.
		await openApp(page, 'studio');
		await page.locator('loam-console').waitFor();
		await choose(page, 'studio-complex');

		// Fill depth-3 nested object leaf.
		const leafInput = page.locator('loam-console fieldset.nested-object violet-text-field input');
		await leafInput.fill('DeepLeaf');

		// Add two array-of-objects rows, reorder them (Move up on row 2), then add & remove a 3rd.
		const addBtn = page.locator('loam-console fieldset.array-field violet-button.array-add');
		await addBtn.click();
		await addBtn.click();
		await addBtn.click();
		const rows = page.locator('loam-console fieldset.array-field .array-row');
		await expect.poll(() => rows.count()).toBe(3);
		await rows.nth(0).locator('violet-text-field').nth(0).locator('input').fill('First');
		await rows.nth(0).locator('violet-text-field').nth(1).locator('input').fill('10');
		await rows.nth(1).locator('violet-text-field').nth(0).locator('input').fill('Second');
		await rows.nth(1).locator('violet-text-field').nth(1).locator('input').fill('20');
		await rows.nth(2).locator('violet-text-field').nth(0).locator('input').fill('DropMe');
		// Remove row 3
		await rows.nth(2).locator('violet-button.row-remove').click();
		await expect.poll(() => rows.count()).toBe(2);
		// Move row 2 up -> becomes first!
		await rows.nth(1).locator('violet-button.row-up').click();

		// Select `oneOf` branch 1 ("Count mode" -> integer) and fill 42.
		const unionSelect = page.locator(
			'loam-console fieldset.union-field violet-select.union-select'
		);
		await unionSelect.locator('button').click();
		await unionSelect.locator('violet-option[value="1"]').click();
		await page.locator('loam-console fieldset.union-field .union-branch input').fill('42');

		const complexOut = await runFromConsole(page);
		expect(complexOut.result).toContain('DeepLeaf');
		expect(complexOut.result).toContain('"name": "Second"');
		expect(complexOut.result).toContain('"mode": 42');
		expect(complexOut.result).not.toContain('DropMe');

		// 2. Explicit JSON input fallback toggle: invalid JSON refused inline on both Run and Use form (preserving text), valid JSON dispatched.
		await page.locator('loam-console violet-button.json-toggle').click();
		const jsonArea = page.locator('loam-console violet-text-area.json-input textarea');
		await jsonArea.fill('{broken');
		await page.locator('loam-console violet-button.run').click();
		await expect
			.poll(() => page.locator('loam-console .result-status').textContent())
			.toBe('studio-complex did not run: 1 field needs attention.');
		// Switching back to form with invalid JSON keeps JSON mode open and preserves text.
		await page.locator('loam-console violet-button.json-toggle').click();
		expect(await jsonArea.isVisible()).toBe(true);
		expect(await jsonArea.inputValue()).toBe('{broken');
		await jsonArea.fill(JSON.stringify({ mode: 'via-json' }));
		const jsonOut = await runFromConsole(page);
		expect(jsonOut.result).toContain('via-json');
		await page.locator('loam-console violet-button.json-toggle').click();

		// 3. Capabilities tab: grants, contexts, skills, specialists + "Run specialist" opens palette with `copilot-delegate`.
		await page.locator('loam-console #tab-capabilities').click();
		const capText = (await page.locator('loam-console #panel-capabilities').textContent()) ?? '';
		expect(capText).toContain('store');
		expect(capText).toContain('studio-context');
		expect(capText).toContain('studio-skill');
		expect(capText).toContain('Studio Reviewer');
		await page.locator('loam-console violet-button.run-specialist').click();
		await page.locator('loam-palette dialog[open]').waitFor();
		expect(await page.locator('loam-palette input').inputValue()).toBe('copilot-delegate');
		await page.keyboard.press('Escape');

		// 4. Pending confirmation cue: agent call raises confirmation -> badge shows -> "Open in inbox" navigates via `shell-open`.
		const asked = (await agentCall(page, 'studio-mutate', { note: 'review me' })) as {
			success: boolean;
			error?: { code?: string };
		};
		expect(asked.success).toBe(false);
		expect(asked.error?.code).toBe('CONFIRMATION_PENDING');
		// Trigger reload of console metadata (via switching back to studio or reload)
		await openApp(page, 'violet');
		await openApp(page, 'studio');
		await page.locator('loam-console .confirmation-cue').waitFor();
		expect(await page.locator('loam-console .confirmation-badge').textContent()).toContain(
			'1 pending confirmation'
		);
		// Axe clean with confirmation cue visible in all themes!
		for (const theme of ['light', 'dark', 'high-contrast'] as const) {
			await agentCall(page, 'appearance-set', { theme });
			await surfacesIdle(page);
			expect(await axe(page), `axe cue ${theme}`).toEqual([]);
		}
		await page.locator('loam-console violet-button.open-inbox').click();
		await page.locator('loam-inbox').waitFor();

		// 5. Mounted `ui://` views in Capabilities tab -> "Open view" calls `shell-open` and mounts sandboxed view frame.
		await openApp(page, 'probe');
		await page.locator('loam-console #tab-capabilities').click();
		await page.locator('loam-console violet-button.open-view').first().waitFor();
		expect(await page.locator('loam-console #panel-capabilities').textContent()).toContain(
			'ui://probe/thread'
		);
		await page.locator('loam-console violet-button.open-view').first().click();
		await page.locator('loam-main loam-view-frame[data-mounted-ui] iframe').waitFor();

		await closeClean(opened);
	}, 90_000);

	/** The `studio-lists` form in a fresh shell, and one of its lists by title. */
	const openLists = async () => {
		const opened = await openShell(browser, site.origin, {
			viewport: { width: 1600, height: 900 },
			reducedMotion: 'reduce',
		});
		const { page } = opened;
		await openApp(page, 'studio');
		await page.locator('loam-console').waitFor();
		await choose(page, 'studio-lists');
		const list = (title: string) => {
			const field = page.locator('loam-console fieldset.array-field').filter({ hasText: title });
			return {
				rows: field.locator('.array-row'),
				add: field.locator('violet-button.array-add button'),
			};
		};
		return { opened, page, list };
	};

	it('removes the rows of a full list and turns Add item back on when [] is loaded', async () => {
		const { opened, page, list } = await openLists();
		const { rows, add } = list('Pair');
		await add.click();
		await add.click();
		await rows.nth(0).locator('input').fill('one');
		await rows.nth(1).locator('input').fill('two');
		expect(await rows.count()).toBe(2);
		await expect.poll(() => add.isDisabled()).toBe(true);

		// Load an empty list through the JSON input.
		const toggle = page.locator('loam-console violet-button.json-toggle');
		await toggle.click();
		await page
			.locator('loam-console violet-text-area.json-input textarea')
			.fill(JSON.stringify({ kind: 'app', pair: [] }));
		await toggle.click();
		await expect.poll(() => rows.count()).toBe(0);
		await expect.poll(() => add.isDisabled()).toBe(false);

		await closeClean(opened);
	}, 90_000);

	it('refuses a loaded value a field does not allow, and does not swap in the one it does', async () => {
		const { opened, page } = await openLists();
		const toggle = page.locator('loam-console violet-button.json-toggle');
		await toggle.click();
		await page
			.locator('loam-console violet-text-area.json-input textarea')
			.fill(JSON.stringify({ kind: 'other' }));
		await toggle.click();
		await page.locator('loam-console violet-button.run').click();
		await expect
			.poll(() => page.locator('loam-console .result-status').textContent())
			.toBe('studio-lists did not run: 1 field needs attention.');
		await closeClean(opened);
	}, 90_000);

	it('starts a list that may hold no items with Add item off', async () => {
		const { opened, list } = await openLists();
		await expect.poll(() => list('Closed').add.isDisabled()).toBe(true);
		await closeClean(opened);
	}, 90_000);
});
