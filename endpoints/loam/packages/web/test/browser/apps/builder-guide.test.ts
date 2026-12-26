/**
 * P8-G4 & P8-G3 browser proof (phase 8 specification, §3.2, §3.3, §6.1):
 * 1. `P8-G4`: end-to-end Chromium walkthrough of `endpoints/loam/docs/guides/quickstart-builder.md`
 *    against the built Loam shell (create, write with intentional `APP_GRANT_REFUSED`, check, fix,
 *    re-check, preview Console + View on sandbox origin + `app-draft-log-list`, publish to self +
 *    live command call, export `.zip`, unpack offline, and execute the exact documented offline
 *    toolchain link + `pnpm build` + built `loam app check .`).
 * 2. `P8-G3`: parses and runs `endpoints/loam/docs/guides/quickstart-app.md` with the shared
 *    CommonMark guide-walk runner under the offline egress guard against the real built web shell
 *    (`DIST`), boots `dist/site` in Chromium, opens Ledger, and executes `ledger-entry-add` and
 *    `ledger-entry-list` in its real `<loam-console>` UI.
 */

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	GUIDES_DIR,
	type GuideBlock,
	parseGuidePage,
	prepareGuideEnvironment,
	runGuideShellBlock,
} from '../../../../cli/scripts/guide-walk-lib.mjs';
import {
	type DeploymentSite,
	DIST,
	deploymentEntry,
	deploymentFile,
	ENGINE,
	kernelCall,
	launchEngine,
	openApp,
	openShell,
	packApp,
	serveDeployment,
} from '../harness';

const QUICKSTART_APP_GUIDE = join(GUIDES_DIR, 'quickstart-app.md');

let browser: Browser;
/** A deployment listing an app so the shell loads the app runtime used by `app-publish`. */
let site: DeploymentSite;
const POLL = { timeout: 15_000 };

type Result = { success: boolean; data?: Record<string, unknown>; error?: { code: string } };

const builder = (page: Page) => page.locator('loam-main loam-builder');
const newButton = (page: Page) =>
	page.getByRole('navigation', { name: 'Apps' }).getByRole('button', { name: 'New app' });
const shownArtifact = (page: Page) =>
	page.evaluate(() => decodeURIComponent(location.href.split('/').pop() ?? ''));

const manifestAdditions = (instance: string, extraGrant = '') => `
${extraGrant}
[[grants]]
name = "store"
reason = "Keeps the shelf items."

[[commands]]
name = "${instance}-item-add"
title = "Add an item"
description = "Add a named item to the shelf."
effects = ["store-write"]
input_schema = { type = "object", properties = { name = { type = "string", minLength = 1, maxLength = 80 } }, required = ["name"], additionalProperties = false }

[[commands]]
name = "${instance}-item-list"
title = "List items"
description = "Return every item currently on the shelf."
effects = ["inspect"]
input_schema = { type = "object", properties = {}, additionalProperties = false }
`;

const HANDLERS_JS = `import { serveWorkerHandlers } from '@lushly-dev/loam-sdk/remote';

serveWorkerHandlers({
	async 'item-add'(input, ctx) {
		const items = (await ctx.store.get('items')) ?? [];
		const next = [...items, { name: input.name }];
		await ctx.store.put('items', next);
		console.log(\`Added \${input.name}\`);
		return { success: true, data: { items: next } };
	},
	async 'item-list'(_input, ctx) {
		const items = (await ctx.store.get('items')) ?? [];
		return { success: true, data: { items } };
	},
});
`;

const VIEW_JS = `import { client, connectWorkerView, h } from '@lushly-dev/loam-sdk/remote';

connectWorkerView((root) => {
	const list = h('p', null, 'No items yet.');
	const refresh = async () => {
		const res = await client.call('item-list');
		const items = res.data?.items ?? [];
		list.setText(items.length ? items.map((i) => i.name).join(', ') : 'No items yet.');
	};
	const button = h('violet-button', { appearance: 'primary' }, 'Refresh');
	button.on('click', refresh);
	root.append(h('h1', null, 'Shelf'), button, list);
	void refresh();
});
`;

/** Decode a stored `.zip` buffer's central directory into relative path -> UTF-8 text entries. */
function unzipStored(bytes: Buffer): Record<string, string> {
	const end = bytes.length - 22;
	expect(bytes.readUInt32LE(end)).toBe(0x06054b50);
	const count = bytes.readUInt16LE(end + 10);
	let at = bytes.readUInt32LE(end + 16);
	const out: Record<string, string> = {};
	for (let i = 0; i < count; i += 1) {
		expect(bytes.readUInt32LE(at)).toBe(0x02014b50);
		expect(bytes.readUInt16LE(at + 10)).toBe(0);
		const size = bytes.readUInt32LE(at + 20);
		const nameLength = bytes.readUInt16LE(at + 28);
		const local = bytes.readUInt32LE(at + 42);
		const name = bytes.subarray(at + 46, at + 46 + nameLength).toString('utf8');
		const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
		out[name] = bytes.subarray(start, start + size).toString('utf8');
		at += 46 + nameLength + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
	}
	return out;
}

async function sandboxFrameText(page: Page, sandboxOrigin: string): Promise<string> {
	const parts: string[] = [];
	for (const frame of page.frames()) {
		if (!frame.url().startsWith(`${sandboxOrigin}/sandbox/`)) continue;
		const text = await frame
			.locator('body')
			.textContent()
			.catch(() => '');
		if (text) parts.push(text);
	}
	return parts.join('\n');
}

const MIME: Record<string, string> = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json',
	'.svg': 'image/svg+xml',
};

/** Serve a written static deployment site over loopback HTTP with SPA fallback for Chromium boot. */
async function serveStaticSite(
	root: string
): Promise<{ origin: string; close: () => Promise<void> }> {
	const absRoot = resolve(root);
	const server = createServer(async (req, res) => {
		const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
		const target = normalize(join(absRoot, pathname === '/' ? 'index.html' : pathname));
		if (target !== absRoot && !target.startsWith(absRoot + sep)) {
			res.writeHead(403).end();
			return;
		}
		try {
			const body = await readFile(target);
			res
				.writeHead(200, { 'Content-Type': MIME[extname(target)] ?? 'application/octet-stream' })
				.end(body);
		} catch {
			if ((req.headers.accept ?? '').includes('text/html')) {
				const html = await readFile(join(absRoot, 'index.html'));
				res.writeHead(200, { 'Content-Type': MIME['.html'] }).end(html);
				return;
			}
			res.writeHead(404).end();
		}
	});
	await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
	const addr = server.address();
	const port = typeof addr === 'object' && addr ? addr.port : 0;
	return {
		origin: `http://127.0.0.1:${port}`,
		close: () =>
			new Promise<void>((done) => {
				server.close(() => done());
				server.closeAllConnections();
			}),
	};
}

beforeAll(async () => {
	site = await serveDeployment({
		sandbox: true,
		config: deploymentFile(deploymentEntry('hello', await packApp('hello'), { order: 10 })),
	});
	browser = await launchEngine();
}, 120_000);

afterAll(async () => {
	await browser?.close();
	await site?.close();
});

describe(`P8-G4 & P8-G3: guide walkthroughs in ${ENGINE}`, () => {
	it('P8-G4: creates, writes, checks, previews console & worker view, publishes to self, exports .zip, and runs offline build + loam app check', async () => {
		const { page, errors, violations } = await openShell(browser, site.origin);
		const sandboxOrigin = site.sandbox?.origin ?? '';
		expect(sandboxOrigin).not.toBe('');

		// 1. New app -> Title "Shelf" -> Create (`app-create`).
		await newButton(page).click();
		expect(await page.locator('loam-new-menu').count()).toBe(0);
		await expect.poll(() => builder(page).count(), POLL).toBe(1);
		await builder(page).getByLabel('Title').fill('Shelf');
		await page.keyboard.press('Enter');
		await expect.poll(() => shownArtifact(page), POLL).toMatch(/^art_[a-z2-7]{20}$/);
		const artifactId = await shownArtifact(page);
		await expect
			.poll(() => builder(page).getByRole('heading', { name: 'Shelf', level: 2 }).count(), POLL)
			.toBe(1);

		const readDraft = (await kernelCall(page, 'app-draft-read', {
			artifact: artifactId,
		})) as Result;
		expect(readDraft.success, JSON.stringify(readDraft)).toBe(true);
		const draftFiles = (readDraft.data?.files ?? {}) as Record<string, string>;
		const baseManifest = draftFiles['loam-app.toml'] ?? '';
		const gotArtifact = (await kernelCall(page, 'app-artifact-get', {
			artifact: artifactId,
		})) as Result;
		expect(gotArtifact.success, JSON.stringify(gotArtifact)).toBe(true);
		const instance = ((gotArtifact.data?.artifact ?? {}) as { instance?: string }).instance ?? '';
		expect(instance).not.toBe('');

		// 2. Write a draft with a disallowed grant (`http`) so `app-check` catches `APP_GRANT_REFUSED`.
		const badWrite = (await kernelCall(page, 'app-draft-write', {
			artifact: artifactId,
			expectedRevision: 1,
			files: {
				'loam-app.toml': `${baseManifest}${manifestAdditions(
					instance,
					'[[grants]]\nname = "http"\nreason = "Should be refused on artifacts."\n'
				)}`,
				'src/handlers.js': HANDLERS_JS,
				'src/view.js': VIEW_JS,
			},
		})) as Result;
		expect(badWrite.success, JSON.stringify(badWrite)).toBe(true);

		await expect
			.poll(() => builder(page).getByText('Revision 2 is not checked').count(), POLL)
			.toBe(1);
		const runBtn = builder(page).locator('#builder-do-run');
		await builder(page).locator('#builder-do-check').click();
		await expect
			.poll(() => builder(page).getByText('Revision 2 failed its check').count(), POLL)
			.toBe(1);
		await expect
			.poll(() => builder(page).getByText('APP_GRANT_REFUSED', { exact: true }).count(), POLL)
			.toBe(1);
		expect(await runBtn.getAttribute('aria-disabled')).toBe('true');

		// 3. Fix the finding (remove `http` grant) and re-check -> Revision 3 passes.
		const fixedWrite = (await kernelCall(page, 'app-draft-write', {
			artifact: artifactId,
			expectedRevision: 2,
			files: {
				'loam-app.toml': `${baseManifest}${manifestAdditions(instance)}`,
			},
		})) as Result;
		expect(fixedWrite.success, JSON.stringify(fixedWrite)).toBe(true);
		await expect
			.poll(() => builder(page).getByText('Revision 3 is not checked').count(), POLL)
			.toBe(1);
		await builder(page).locator('#builder-do-check').click();
		await expect
			.poll(() => builder(page).getByText('Revision 3 passed its check').count(), POLL)
			.toBe(1);
		await expect.poll(() => runBtn.getAttribute('aria-disabled'), POLL).toBe(null);

		// 4. Preview with the person's confirmation: run add + list in stage Console, check log & View.
		await runBtn.click();
		await expect
			.poll(() => builder(page).getByRole('status').first().textContent(), POLL)
			.toMatch(/^Running revision 3\b/);
		const consoleRegion = builder(page).getByRole('region', { name: 'Console of Shelf' });
		await expect.poll(() => consoleRegion.count(), POLL).toBe(1);

		const addCmd = `${instance}-item-add`;
		const listCmd = `${instance}-item-list`;
		await consoleRegion.locator(`loam-console violet-option[value="${addCmd}"]`).click();
		await consoleRegion
			.locator(`loam-console violet-option[value="${addCmd}"][selected]`)
			.waitFor();
		await consoleRegion.locator('loam-console form input').first().fill('Oats');
		await consoleRegion.locator('loam-console violet-button.run').click();
		await expect
			.poll(() => consoleRegion.locator('loam-console .result-status').textContent(), POLL)
			.toBe(`${addCmd} succeeded`);
		expect(await consoleRegion.locator('loam-console .output').textContent()).toContain('Oats');

		await consoleRegion.locator(`loam-console violet-option[value="${listCmd}"]`).click();
		await consoleRegion
			.locator(`loam-console violet-option[value="${listCmd}"][selected]`)
			.waitFor();
		await consoleRegion.locator('loam-console violet-button.run').click();
		await expect
			.poll(() => consoleRegion.locator('loam-console .result-status').textContent(), POLL)
			.toBe(`${listCmd} succeeded`);
		expect(await consoleRegion.locator('loam-console .output').textContent()).toContain('Oats');

		await expect
			.poll(async () => {
				const log = (await kernelCall(page, 'app-draft-log-list', {
					artifact: artifactId,
				})) as Result;
				return (log.data?.entries as Array<{ text: string }> | undefined)?.map((e) => e.text);
			}, POLL)
			.toContain('Added Oats');

		// Switch to View tab: worker view renders on sandbox origin and shows the preview item "Oats".
		await builder(page).getByRole('tab', { name: 'View' }).click();
		await expect.poll(() => sandboxFrameText(page, sandboxOrigin), POLL).toContain('Oats');
		expect(await sandboxFrameText(page, sandboxOrigin)).toContain('Shelf');

		// 5. Publish to self from the stage's Publish (`app-publish`), and verify the live published app runs with its
		// own store.
		await builder(page).getByRole('button', { name: 'Publish', exact: true }).click();
		await builder(page).getByLabel('Changelog').fill('Initial shelf tracker');
		await builder(page).getByRole('button', { name: 'Publish version' }).click();
		await expect
			.poll(() => builder(page).getByRole('status').first().textContent(), POLL)
			.toBe('Published version 1 to you');

		const liveAdd = (await kernelCall(page, addCmd, { name: 'Tea' })) as Result;
		expect(liveAdd.success, JSON.stringify(liveAdd)).toBe(true);
		const liveList = (await kernelCall(page, listCmd, {})) as Result;
		expect(liveList, JSON.stringify(liveList)).toMatchObject({
			success: true,
			data: { items: [{ name: 'Tea' }] },
		});

		// 6. Export version 1 as `.zip`, unpack offline, and execute the exact documented commands.
		await builder(page).getByRole('tab', { name: 'Export' }).click();
		const exportSelect = builder(page).getByLabel('What to export');
		await expect.poll(() => exportSelect.locator('option').count(), POLL).toBeGreaterThanOrEqual(2);
		await exportSelect.selectOption('1');

		const [download] = await Promise.all([
			page.waitForEvent('download', POLL),
			builder(page).getByRole('button', { name: 'Download .zip' }).click(),
		]);
		expect(download.suggestedFilename()).toBe(`${instance}-v1.zip`);
		const entries = unzipStored(await readFile((await download.path()) as string));

		const tmpRoot = await mkdtemp(join(tmpdir(), 'loam-builder-guide-export-'));
		try {
			const { env, bash } = await prepareGuideEnvironment(tmpRoot, { webDist: DIST });
			for (const [relPath, content] of Object.entries(entries)) {
				const full = join(tmpRoot, relPath);
				await mkdir(dirname(full), { recursive: true });
				await writeFile(full, content, 'utf8');
			}
			const unpackedDir = join(tmpRoot, instance);

			// Run the exact three commands documented in quickstart-builder.md step 6.3 under the offline guard.
			const exportCmd = [
				'node "$LOAM_PACKAGES/cli/scripts/link-offline-toolchain.mjs" .',
				'pnpm build',
				'node "$LOAM_PACKAGES/cli/bin/loam.mjs" app check .',
			].join('\n');
			const verified = runGuideShellBlock(exportCmd, {
				cwd: unpackedDir,
				env,
				bash,
				timeout: 90_000,
			});
			const output = `${verified.stdout ?? ''}${verified.stderr ?? ''}`;
			expect(verified.status, output).toBe(0);
			expect(output).toContain('"success": true');
			expect(existsSync(join(unpackedDir, 'dist/handlers.js'))).toBe(true);
			expect(existsSync(join(unpackedDir, 'dist/view.js'))).toBe(true);
		} finally {
			await rm(tmpRoot, { recursive: true, force: true });
		}

		// 7. The published app is in the rail without a reload, and opens on its view with its own store's item, not
		// the console (phase 8's Trial B found both missing).
		await openApp(page, instance);
		await expect.poll(() => sandboxFrameText(page, sandboxOrigin), POLL).toContain('Tea');

		expect(errors).toEqual([]);
		expect(violations).toEqual([]);
	}, 180_000);

	it('P8-G3: boots quickstart-app.md static site against the real web shell and runs ledger commands in its Console', async () => {
		const workRoot = await mkdtemp(join(tmpdir(), 'loam-quickstart-app-browser-'));
		let served: { origin: string; close: () => Promise<void> } | undefined;
		try {
			const { env, bash } = await prepareGuideEnvironment(workRoot, { webDist: DIST });
			const guideDir = join(workRoot, 'workspace');
			await mkdir(guideDir, { recursive: true });

			const parsed = parseGuidePage(await readFile(QUICKSTART_APP_GUIDE, 'utf8'));
			expect(parsed.errors).toEqual([]);
			const runBlocks = parsed.blocks.filter(
				(block): block is Extract<GuideBlock, { kind: 'run' }> => block.kind === 'run'
			);
			expect(runBlocks.length).toBeGreaterThanOrEqual(6);
			for (const block of runBlocks) {
				const run = runGuideShellBlock(block.code, { cwd: guideDir, env, bash, timeout: 90_000 });
				const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;
				expect(run.status, `quickstart-app.md:${block.line}\n${block.code}\n---\n${output}`).toBe(
					0
				);
				for (const expected of block.expects) {
					expect(output).toContain(expected);
				}
			}

			// Boot the real static site produced by quickstart-app.md in Chromium and drive its Console.
			served = await serveStaticSite(join(guideDir, 'dist/site'));
			const { page, errors, violations } = await openShell(browser, served.origin);
			await openApp(page, 'ledger');
			await page.locator('loam-console').waitFor(POLL);

			await page.locator('loam-console violet-option[value="ledger-entry-add"]').click();
			await page
				.locator('loam-console violet-option[value="ledger-entry-add"][selected]')
				.waitFor(POLL);
			const inputs = page.locator('loam-console form input');
			await inputs.nth(0).fill('Coffee beans');
			await inputs.nth(1).fill('1450');
			await page.locator('loam-console violet-button.run').click();
			await expect
				.poll(() => page.locator('loam-console .result-status').textContent(), POLL)
				.toBe('ledger-entry-add succeeded');

			await page.locator('loam-console violet-option[value="ledger-entry-list"]').click();
			await page
				.locator('loam-console violet-option[value="ledger-entry-list"][selected]')
				.waitFor(POLL);
			await page.locator('loam-console violet-button.run').click();
			await expect
				.poll(() => page.locator('loam-console .result-status').textContent(), POLL)
				.toBe('ledger-entry-list succeeded');
			const output = (await page.locator('loam-console .output').textContent()) ?? '';
			expect(output).toContain('Coffee beans');
			expect(output).toContain('"totalCents": 1450');
			expect(errors).toEqual([]);
			expect(violations).toEqual([]);
		} finally {
			await served?.close();
			await rm(workRoot, { recursive: true, force: true });
		}
	}, 180_000);
});
