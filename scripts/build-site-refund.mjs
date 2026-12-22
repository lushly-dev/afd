#!/usr/bin/env node
/**
 * Build the refund screen on the design home, with the three design tools that page is about.
 *
 *   FAST-AF   site/js/vendor/refund.js      the example shop's commands
 *                                           (packages/examples/shop), and the few
 *                                           components its screen is made of
 *   Violet    site/design/refund/looks.json the shop's four looks, resolved from the token tree
 *                                           in site/design/refund/tree, and what each changes
 *   Specimen  site/design/refund/captures   the screen as first drawn and as it is now, with
 *                                           what a screen reader is told about each choice, and
 *                                           the pictures the page shows until its script runs
 *
 * All of it is committed, so the site deploys without a build. Run it again when the shop, the
 * tree, the screen (site/js/refund-desk.js) or one of the tools changes:
 *
 *   pnpm -F "@lushly-dev/violet-elements..." -F "@lushly-dev/violet-afd..." -F "@lushly-dev/specimen-cli..." build
 *   pnpm -F @lushly-dev/specimen build:host
 *   pnpm -F @lushly-dev/specimen exec playwright install --only-shell chromium
 *   node scripts/build-site-refund.mjs            # or name parts: bundle looks captures
 *   node scripts/build-site-agent-test.mjs        # writes the page's numbers
 */

import { execFileSync } from 'node:child_process';
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execTool } from './release/exec-tool.mjs';

const ESBUILD = 'esbuild@0.28.2';
const root = fileURLToPath(new URL('..', import.meta.url));
const libraryDir = join(root, 'foundations/fast-af/packages/violet-elements');
const shopDir = join(root, 'packages/examples/shop');
const clientFile = join(root, 'packages/client/dist/direct.js');
const vendorFile = join(root, 'site/js/vendor/refund.js');
const refundDir = join(root, 'site/design/refund');
const treeDir = join(refundDir, 'tree');

/** The components the page puts on screen. Each brings the ones it is made of. */
const COMPONENTS = [
	'approval-card',
	'button',
	'error-notice',
	'radio',
	'radio-group',
	'undo-notice',
];

/** The looks the page can show, and the node of the tree each one is. */
const LOOKS = {
	shop: 'shop',
	dark: 'shop/dark',
	'high-contrast': 'shop/high-contrast',
	toys: 'shop/toys',
};

/** What is written on what, in the screen. Every look has to keep these readable. */
const READABLE = [
	['color.text.primary', 'color.surface.page'],
	['color.text.primary', 'color.surface.card'],
	['color.text.primary', 'color.surface.selected'],
	['color.text.secondary', 'color.surface.page'],
	['color.text.muted', 'color.surface.card'],
	['color.text.muted', 'color.surface.selected'],
	['color.accent.text', 'color.surface.card'],
	['color.accent.text', 'color.surface.selected'],
	['color.action.primary.text', 'color.action.primary.background'],
];

const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const write = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, '\t')}\n`);

function need(file, command) {
	if (existsSync(file)) return;
	console.error(`${file} is missing. Run: ${command}`);
	process.exit(1);
}

// ── FAST-AF: the shop and its parts, for the browser ────────────────────────

function bundle() {
	need(join(libraryDir, 'dist/index.js'), 'pnpm -F "@lushly-dev/violet-elements..." build');
	const library = read(join(libraryDir, 'package.json'));
	const entry = (name) => JSON.stringify(join(libraryDir, library.exports[`./${name}`].import));
	// The entry sits inside the library so its imports resolve, in a folder whose package.json
	// declares side effects: the library's own list covers only its dist files (#5002).
	const buildDir = join(libraryDir, '.site-build');
	const shop = (file) => JSON.stringify(join(shopDir, 'src', file));
	try {
		rmSync(buildDir, { recursive: true, force: true });
		mkdirSync(buildDir);
		write(join(buildDir, 'package.json'), { private: true, type: 'module', sideEffects: true });
		writeFileSync(
			join(buildDir, 'entry.mjs'),
			[
				...COMPONENTS.map((name) => `import ${entry(`${name}/define`)};`),
				`export { applyVioletThemeRoot, installVioletTheme, installVioletThemeSet } from ${entry('theme-runtime')};`,
				`export { createShop } from ${shop('shop.ts')};`,
				`export { ASSISTANT, playStory } from ${shop('story.ts')};`,
				// Asks the page when a command waits for approval, as an app's own agent client does.
				`export { createDirectClient } from ${JSON.stringify(clientFile)};`,
				'',
			].join('\n')
		);
		execTool(
			'npx',
			[
				'--yes',
				ESBUILD,
				join(buildDir, 'entry.mjs'),
				'--bundle',
				'--format=esm',
				'--platform=browser',
				'--target=es2022',
				'--minify',
				'--legal-comments=none',
				'--log-override:ignored-bare-import=error',
				`--banner:js=/* packages/examples/shop and @lushly-dev/violet-elements ${library.version}, bundled for the design home by scripts/build-site-refund.mjs. Do not edit. */`,
				`--outfile=${vendorFile}`,
			],
			// Run outside the repo so npx uses the pinned esbuild, not a workspace link.
			{ stdio: 'inherit', cwd: tmpdir() }
		);
	} finally {
		rmSync(buildDir, { recursive: true, force: true });
	}
	console.log(`Bundled the shop and its parts: ${Math.round(statSync(vendorFile).size / 1024)} KB`);
}

// ── Violet: the shop's looks ────────────────────────────────────────────────

/** A token's value as CSS. The tree keeps a size as a number and a unit, a font as a list. */
function css(value) {
	if (Array.isArray(value)) {
		if (value.every((part) => typeof part === 'number')) return `cubic-bezier(${value.join(', ')})`;
		return value.map((font) => (font.includes(' ') ? `"${font}"` : font)).join(', ');
	}
	return typeof value === 'object' ? `${value.value}${value.unit}` : String(value);
}

async function looks() {
	const worker = join(root, 'integrations/violet-afd/dist/worker.js');
	need(worker, 'pnpm -F "@lushly-dev/violet-afd..." build');
	const { createMemoryDatabase, initializeWorkerCore, registry } = await import(
		pathToFileURL(worker).href
	);
	initializeWorkerCore();
	const db = createMemoryDatabase();
	const violet = async (command, input) => {
		const result = await registry.execute(command, input, { db, actor: 'site' });
		if (!result.success) throw new Error(`${command}: ${result.error.message}`);
		return result.data;
	};

	const files = readdirSync(treeDir).map((name) => ({
		name,
		content: readFileSync(join(treeDir, name), 'utf8'),
	}));
	const { nodes } = await violet('violet-import-tree', { files });
	await violet('violet-constraint-set', {
		nodeId: 'shop',
		constraints: READABLE.map(([front, back]) => ({
			id: `${front} on ${back}`,
			name: `${front} on ${back}`,
			applyTo: front,
			severity: 'error',
			enabled: true,
			config: { type: 'contrast', against: back, min: 4.5 },
		})),
	});

	const presets = {};
	const changed = {};
	for (const [look, nodeId] of Object.entries(LOOKS)) {
		const { valid, results } = await violet('violet-constraint-validate', { nodeId });
		if (!valid) {
			const unreadable = results.flatMap(({ violations }) => violations);
			throw new Error(
				`${nodeId}: ${unreadable.map((each) => `${each.constraintName}, ${each.message}`).join('; ')}`
			);
		}
		const { tokens } = await violet('violet-token-resolve', { nodeId });
		presets[look] = tokens.map(({ id, finalValue }) => ({ id, value: css(finalValue) }));
		changed[look] = nodes.find((node) => node.id === nodeId).tokensImported;
	}
	const { shop: total, ...others } = changed;
	write(join(refundDir, 'looks.json'), {
		total,
		changed: others,
		readable: READABLE.length,
		set: { defaultPreset: 'shop', presets },
	});
	console.log(`Resolved ${Object.keys(LOOKS).length} looks from ${total} tokens`);
}

// ── Specimen: the screen as first drawn, and now ────────────────────────────

/** What to capture, and the size of its picture. The page prints what `heard` ones say aloud. */
const CAPTURES = [
	{ id: 'first', size: '560x364', heard: true },
	{ id: 'now', size: '560x364', heard: true },
	{ id: 'shop', size: '560x440' },
	{ id: 'dark', size: '560x440' },
	{ id: 'high-contrast', size: '560x440' },
	{ id: 'toys', size: '560x440' },
	{ id: 'parts', size: '560x400' },
	{ id: 'moment-done', size: '560x300' },
	{ id: 'moment-approve', size: '560x300' },
	{ id: 'moment-late', size: '560x300' },
	{ id: 'moment-history', size: '560x300' },
];

function captures() {
	const cli = join(root, 'endpoints/specimen-cli/dist/bin.js');
	need(cli, 'pnpm -F "@lushly-dev/specimen-cli..." build');
	const outDir = join(refundDir, 'captures');
	rmSync(outDir, { recursive: true, force: true });
	mkdirSync(outDir);
	const capture = join(outDir, 'capture.json');
	const trees = {};
	for (const { id, size, heard } of CAPTURES) {
		execFileSync(
			process.execPath,
			[
				...[cli, '--root', join(refundDir, 'bench'), 'render', id, '--viewport', size],
				...['--output', '../captures/capture.json', '--screenshot', `../captures/${id}.png`],
			],
			{ encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
		);
		if (heard) trees[id] = read(capture).data.channels.a11y.snapshot;
		console.log(`Captured ${id}`);
	}
	rmSync(capture);
	write(join(outDir, 'heard.json'), trees);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const parts = { bundle, looks, captures };
	const asked = process.argv.slice(2);
	for (const [name, build] of Object.entries(parts)) {
		if (asked.length === 0 || asked.includes(name)) await build();
	}
}
