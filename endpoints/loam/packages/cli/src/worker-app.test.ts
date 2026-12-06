/**
 * P7-A8's pack half (phase 7 specification, 5.3, 9, 11.1; step 3): `checkApp` and `loam app pack` accept manifest
 * version 5's `[view] runtime = "worker"`. A worker app's handlers and view are built `.js` bundles, which the
 * single-file HTML rule does not read; its trust line is the worker's (D212); and the packed `app-manifest.json` is
 * the manifest `checkApp` read, which `readManifest` reads again.
 */

import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { TRUST_LINES_V1 } from '@lushly-dev/loam-manifest';
import { readManifest } from '@lushly-dev/loam-manifest/validate';
import { describe, expect, it } from 'vitest';
import { appPack } from './app-pack.js';
import { checkApp } from './check.js';
import { temporaryDirectory } from './test-support.js';

/** Groceries' version 5 manifest, as `kernel/scenarios/p7-drafts.ts` seeds it (D212), with a view when asked. */
const groceries = (view = false) => `manifest_version = 5
protocol = 1
afd_contract = "1.0"

[plugin]
id = "groceries"
title = "Groceries"
version = "0.1.0"
description = "A shopping list: add an item, and read the list back."
kind = "view"
domains = ["groceries"]

[view]
runtime = "worker"
handlers = "dist/handlers.js"

[[grants]]
name = "store"
reason = "Keeps the list."

[[commands]]
name = "groceries-item-add"
title = "Add an item"
description = "Add an item to the shopping list by name."
effects = ["store-write"]
input_schema = { type = "object", properties = { name = { type = "string", minLength = 1, maxLength = 200 } }, required = ["name"], additionalProperties = false }
${
	view
		? `
[[ui.resources]]
uri = "ui://groceries/main"
path = "dist/view.js"
title = "Groceries"

[ui.surfaces.main]
resource = "ui://groceries/main"
`
		: ''
}`;

/** A worker bundle may hold any text, a page's markup among it, since a worker never parses it as a page. */
const HANDLERS = 'self.x = "<script src=\\"https://example.com/x.js\\"></script>";\n';
const VIEW = 'self.y = "<link rel=\\"stylesheet\\" href=\\"x.css\\">";\n';

const built = (view = false): Record<string, string> => ({
	'loam-app.toml': groceries(view),
	'src/handlers.js': "import { serveWorkerHandlers } from '@lushly-dev/loam-sdk/remote';\n",
	'dist/handlers.js': HANDLERS,
	...(view ? { 'dist/view.js': VIEW } : {}),
});

async function write(root: string, files: Record<string, string>): Promise<void> {
	for (const [path, text] of Object.entries(files)) {
		await mkdir(dirname(join(root, path)), { recursive: true });
		await writeFile(join(root, path), text);
	}
}

describe('P7-A8: checkApp and loam app pack accept a worker app (manifest version 5)', () => {
	it('P7-A8: checkApp reads a headless worker app and one with a view, kind view, with the worker trust line', () => {
		for (const view of [false, true]) {
			const report = checkApp(built(view));
			expect(report.refusals).toEqual([]);
			expect(report.warnings).toEqual([]);
			expect(report.ok).toBe(true);
			expect(report.kind).toBe('view');
			expect(report.manifest?.view).toEqual({ runtime: 'worker', handlers: 'dist/handlers.js' });
			expect(report.trust).toEqual({ ...TRUST_LINES_V1.worker, notices: [] });
		}
	});

	it('P7-A8: a worker bundle not yet built is ENTRY_NOT_BUILT, and the single-file rule never reads a worker bundle', () => {
		const { 'dist/handlers.js': _handlers, ...unbuilt } = built();
		expect(checkApp(unbuilt).warnings.map((warning) => [warning.code, warning.key])).toEqual([
			['ENTRY_NOT_BUILT', 'view.handlers'],
		]);
		// The same markup in a frame app's page is refused: the rule still holds for frames.
		const frame = groceries()
			.replace('runtime = "worker"\n', '')
			.replace('handlers = "dist/handlers.js"', 'handlers = "dist/handlers.html"');
		const report = checkApp({ 'loam-app.toml': frame, 'dist/handlers.html': HANDLERS });
		expect(report.refusals.map((refusal) => refusal.code)).toEqual(['VIEW_NOT_SINGLE_FILE']);
	});

	it('P7-A8: a worker app naming an .html entry, and the runtime under version 4, are refused', () => {
		const html = groceries().replace('dist/handlers.js', 'dist/handlers.html');
		expect(checkApp({ 'loam-app.toml': html, 'dist/handlers.html': '<p></p>' }).ok).toBe(false);
		const four = groceries().replace('manifest_version = 5', 'manifest_version = 4');
		expect(
			checkApp({ ...built(), 'loam-app.toml': four }).refusals.map((refusal) => [
				refusal.code,
				refusal.key,
			])
		).toEqual([['MANIFEST_SURFACE_UNAVAILABLE', 'view.runtime']]);
	});

	it('P7-A8: loam app pack writes the worker bundles and an app-manifest.json equal to the checked manifest', async () => {
		for (const view of [false, true]) {
			const dir = join(await temporaryDirectory(), 'groceries');
			await write(dir, built(view));
			const out = join(dir, 'package');
			const { report, files } = await appPack({ dir, out });
			expect(report.refusals).toEqual([]);
			expect(files).toEqual(
				['app-manifest.json', 'dist/handlers.js', ...(view ? ['dist/view.js'] : [])].sort()
			);
			const packed = JSON.parse(readFileSync(join(out, 'app-manifest.json'), 'utf8'));
			expect(packed).toEqual(report.manifest);
			expect(packed.manifest_version).toBe(5);
			expect(packed.view).toEqual({ runtime: 'worker', handlers: 'dist/handlers.js' });
			expect(readManifest(packed).ok).toBe(true);
			expect(readFileSync(join(out, 'dist/handlers.js'), 'utf8')).toBe(HANDLERS);
		}
	});

	it('P7-A8: loam app pack refuses a worker app whose bundle is not built', async () => {
		const dir = join(await temporaryDirectory(), 'groceries');
		const { 'dist/handlers.js': _handlers, ...unbuilt } = built();
		await write(dir, unbuilt);
		const { report, files } = await appPack({ dir, out: join(dir, 'package') });
		expect(files).toEqual([]);
		expect(report.refusals.map((refusal) => refusal.code)).toEqual(['ENTRY_NOT_BUILT']);
	});
});
