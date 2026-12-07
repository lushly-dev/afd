#!/usr/bin/env node
/**
 * Violet packed-artifact consumers (platform migration Phase 3).
 *
 * Packs the native core and runtime foundations, the AFD integration and the CLI/server endpoints
 * from built workspace packages, then installs them in temporary projects outside the workspace's
 * dependency resolution:
 *
 * - Violet only: core without optional storage drivers and runtime, no AFD or other family. Cold
 *   imports, declarations, native resolution/export, tokens applied to plain HTML/CSS and through
 *   the runtime in Chromium, and optional storage backends that are absent.
 * - Integration absent, present, incompatible (bad or missing core peer) and unavailable (its
 *   declared AFD dependency missing), plus a consumer's own AFD 2.x or 3.x shared with it.
 * - Selector parity: violet-runtime reproduces `@lushly-dev/violet-elements`' theme selectors and
 *   preset-name rule rather than importing them (Loam D50), so the rule `adopt()` writes is
 *   compared in Chromium with the rules violet-elements' `createVioletThemeCss` writes (imported
 *   from its source, which Node runs as it is), and both validators judge the same names.
 * - Endpoints: the `violet` and `violet-mcp` binaries and the server's entry points. With
 *   `--baseline <violet checkout>` (built at the imported revision) the CLI's serialized output
 *   is compared byte for byte with the upstream binary.
 *
 * Local tarballs only: this is not registry installation evidence. `@lushly-dev/afd-core` is packed
 * from the workspace like the Violet units; third-party packages are served offline from the
 * workspace's installed `node_modules/.pnpm` via a loopback registry.
 *
 * Needs a Node that strips TypeScript types by default (22.18, 23.6 or later; CI uses .nvmrc),
 * because it reads violet-elements' selector source, a .ts file, for the selector parity check.
 *
 * Usage: pnpm -F "@lushly-dev/violet-cli..." -F @lushly-dev/violet-runtime -F @lushly-dev/afd-core build
 *        node tests/consumers/violet/verify-artifacts.mjs [--output <dir>] [--baseline <dir>]
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import semver from 'semver';
import { execTool, spawnTool, tarCommand } from '../../../scripts/release/exec-tool.mjs';
import {
	assertOverridesApplied,
	peerIssue,
	startOfflineRegistry,
	writeConsumer,
} from '../pnpm.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
// The selector parity check reads violet-elements' TypeScript source, which Node runs only where
// it strips types by default; say so plainly instead of failing at import.
if (!process.features?.typescript) {
	throw new Error(
		`tests/consumers/violet needs a Node that runs TypeScript by default (22.18, 23.6 or later); this is ${process.version}. Use the .nvmrc version.`
	);
}
const { createVioletThemeCss, validateVioletThemeSet } = await import(
	'../../../foundations/fast-af/packages/violet-elements/src/theme/violet-theme-css.ts'
);
const argument = (name) => {
	const index = process.argv.indexOf(name);
	return index > 0 ? resolve(process.argv[index + 1]) : undefined;
};
const consumers = await realpath(await mkdtemp(join(tmpdir(), 'afd-violet-consumers-')));
const output = argument('--output') ?? consumers;
const baseline = argument('--baseline');
const artifacts = join(consumers, 'artifacts');
await mkdir(artifacts, { recursive: true });
await mkdir(output, { recursive: true });
const tsc = join(repository, 'node_modules/typescript/bin/tsc');
const typeRoots = join(repository, 'node_modules/@types');
// The test driver's browser comes from the workspace; it is never installed into a consumer.
const { chromium } = createRequire(join(repository, 'foundations/specimen/package.json'))(
	'playwright'
);
const sources = [
	'foundations/violet/packages/core',
	'foundations/violet/packages/runtime',
	'integrations/violet-afd',
	'endpoints/violet-server',
	'endpoints/violet-cli',
	'packages/core',
	// violet-afd defines its commands with afd-server's defineCommand (#1781)
	'packages/server',
];
const CORE = '@lushly-dev/violet-core';
const RUNTIME = '@lushly-dev/violet-runtime';
const AFD = '@lushly-dev/violet-afd';
const SERVER = '@lushly-dev/violet-server';
const CLI = '@lushly-dev/violet-cli';
const AFD_CORE = '@lushly-dev/afd-core';
const AFD_SERVER = '@lushly-dev/afd-server';
const workspaceManifest = (path) =>
	JSON.parse(readFileSync(join(repository, path, 'package.json'), 'utf8'));
// The fixed group's version, so a Changesets version step needs no edit here.
const VERSION = workspaceManifest('foundations/violet/packages/core').version;
// A workspace range (scripts/violet-provenance.test.mjs checks it), which packs as the core
// version it was built against.
const CORE_PEER = workspaceManifest('integrations/violet-afd').peerDependencies[CORE].replace(
	/^workspace:([~^])$/,
	`$1${VERSION}`
);
// Core's and the integration's schemas meet in one command registry and in an application's own
// schemas, so Zod is a peer of both and the application supplies the one copy (#2628).
const ZOD = workspaceManifest('foundations/violet/packages/core').peerDependencies.zod;
const zod = { zod: ZOD };
const checks = [];
const passed = (name) => {
	checks.push(name);
	console.log(`ok - ${name}`);
};

const packs = {};
for (const path of sources) {
	const manifest = JSON.parse(await readFile(join(repository, path, 'package.json'), 'utf8'));
	assert(existsSync(join(repository, path, 'dist')), `${path} is not built`);
	execTool('pnpm', ['pack', '--pack-destination', artifacts], {
		cwd: join(repository, path),
		stdio: 'pipe',
	});
	packs[manifest.name] = join(
		artifacts,
		`${manifest.name.replace('@', '').replace('/', '-')}-${manifest.version}.tgz`
	);
	assert(existsSync(packs[manifest.name]), `missing tarball for ${manifest.name}`);
}
const file = (name) => `file:${packs[name]}`;
const packedManifest = (name) =>
	JSON.parse(
		execFileSync(tarCommand(), ['-xzOf', packs[name], 'package/package.json'], { encoding: 'utf8' })
	);
const packedFiles = (name) =>
	execFileSync(tarCommand(), ['-tzf', packs[name]], { encoding: 'utf8' }).trim().split(/\r?\n/);

const registry = await startOfflineRegistry(repository, {
	tarballs: { [AFD_CORE]: packs[AFD_CORE], [AFD_SERVER]: packs[AFD_SERVER] },
});
async function install(
	name,
	dependencies,
	{ expected = true, optional = true, overrides = true } = {}
) {
	const root = join(consumers, name);
	await mkdir(root, { recursive: true });
	const manifest = {
		name,
		private: true,
		type: 'module',
		dependencies,
	};
	// Unpublished local units resolve to their tarballs wherever they are required.
	const pins = overrides
		? Object.fromEntries(Object.keys(packs).map((key) => [key, file(key)]))
		: {};
	await writeConsumer(root, manifest, pins);
	const args = [
		'install',
		'--ignore-scripts',
		'--prefer-offline',
		'--strict-peer-dependencies',
		'--config.auto-install-peers=false',
		...(optional ? [] : ['--no-optional']),
	];
	const result = spawnTool('pnpm', args, { cwd: root, encoding: 'utf8', env: registry.env() });
	const log = `${result.stdout}${result.stderr}`;
	await writeFile(join(root, 'install.log'), log);
	assert.equal(result.status === 0, expected, `${name} install outcome:\n${log}`);
	if (result.status === 0) assertOverridesApplied(root, pins);
	return { root, log };
}
const run = (cwd, script) => execFileSync(process.execPath, [script], { cwd, stdio: 'inherit' });
function typecheck(cwd) {
	execFileSync(
		process.execPath,
		[
			tsc,
			'--noEmit',
			'--strict',
			'--skipLibCheck',
			'false',
			'--module',
			'NodeNext',
			'--moduleResolution',
			'NodeNext',
			'--target',
			'ES2022',
			'--lib',
			'ES2022,DOM,DOM.Iterable',
			'--types',
			'node',
			'--typeRoots',
			typeRoots,
			'consumer.ts',
		],
		{ cwd, stdio: 'inherit' }
	);
}
const installedPackages = async (root) => readdir(join(root, 'node_modules/.pnpm'));

// ---- Packed manifests ------------------------------------------------------------------------
const core = packedManifest(CORE);
assert.deepEqual(Object.keys(core.exports), [
	'.',
	'./worker',
	'./css',
	'./types',
	'./engine',
	'./analysis',
	'./keys',
	'./keys/seeds',
	'./webhooks',
	'./neon',
]);
// The runtime holds the one custom property naming rule the CSS exporter shares (#1786); it has no
// dependencies of its own (asserted below), so core installs nothing else beside it.
assert.deepEqual(Object.keys(core.dependencies), [RUNTIME]);
assert(
	semver.satisfies(VERSION, core.dependencies[RUNTIME]),
	`core's runtime range ${core.dependencies[RUNTIME]} rejects ${VERSION}`
);
assert.deepEqual(Object.keys(core.optionalDependencies), ['better-sqlite3']);
// Neon/ws are optional peers, so an installing integration's copies satisfy ./neon in strict layouts.
// Zod is a required peer: the application's copy builds the schemas core's own compose with.
assert.deepEqual(Object.keys(core.peerDependencies).sort(), [
	'@neondatabase/serverless',
	'ws',
	'zod',
]);
assert.equal(core.peerDependencies.zod, ZOD);
assert.deepEqual(Object.keys(core.peerDependenciesMeta).sort(), ['@neondatabase/serverless', 'ws']);
assert.deepEqual(
	Object.values(core.peerDependenciesMeta).map((meta) => meta.optional),
	[true, true]
);
assert(!Object.keys(core.scripts ?? {}).some((key) => /^(pre|post)?install$|^prepare$/.test(key)));
const coreFiles = packedFiles(CORE);
assert(!coreFiles.some((path) => path.startsWith('package/dist/commands/')), 'commands packed');
for (const path of coreFiles.filter((entry) => /\.(?:js|d\.ts)$/.test(entry))) {
	const text = execFileSync(tarCommand(), ['-xzOf', packs[CORE], path], { encoding: 'utf8' });
	// Code and declarations only: comments may point readers at the integration.
	const code = text.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
	assert(!/@lushly-dev\/afd/.test(code), `${path} references AFD`);
	// The OpenAPI document names its wire envelope schema CommandResult; no AFD type may remain.
	assert(!/\b(?:type|interface|class) Command(?:Result|Error)\b|CommandResult</.test(code), path);
}
const runtime = packedManifest(RUNTIME);
assert.equal(runtime.dependencies, undefined);
const afd = packedManifest(AFD);
assert.deepEqual(afd.peerDependencies, { [CORE]: CORE_PEER, ...zod });
assert(
	semver.satisfies(VERSION, CORE_PEER),
	`the integration peer ${CORE_PEER} rejects core ${VERSION}`
);
assert.equal(afd.dependencies[AFD_CORE], '^2.2.0 || ^3.0.0');
assert(
	semver.satisfies(packedManifest(AFD_SERVER).version, afd.dependencies[AFD_SERVER]),
	`the integration's afd-server range ${afd.dependencies[AFD_SERVER]} rejects the packed afd-server`
);
assert.deepEqual(Object.keys(afd.exports), ['.', './worker', './commands', './css', './types']);
const cli = packedManifest(CLI);
assert.deepEqual(cli.bin, { violet: './dist/bin.js' });
assert.equal(cli.dependencies[AFD], VERSION);
// Endpoints depend on core directly: the integration only peers on it.
assert.equal(cli.dependencies[CORE], VERSION);
// Endpoints are applications: they supply the Zod that core and the integration peer.
assert.equal(cli.dependencies.zod, ZOD);
const server = packedManifest(SERVER);
assert.equal(server.dependencies[CORE], VERSION);
assert.equal(server.dependencies.zod, ZOD);
assert.deepEqual(server.bin, { 'violet-mcp': './dist/bin.js' });
assert.deepEqual(Object.keys(server.exports), ['.', './server', './api']);
for (const manifest of [core, runtime, afd, cli, server]) {
	assert.equal(manifest.version, VERSION, manifest.name);
	assert(!JSON.stringify(manifest).includes('workspace:'), `${manifest.name} leaks workspace:`);
}
passed(
	`packed manifests: core peers zod and needs only the dependency-free runtime (storage drivers optional), no AFD text in its files; integration peers core ${CORE_PEER} and zod and depends on afd-core ^2.2.0 || ^3.0.0 and afd-server ${afd.dependencies[AFD_SERVER]}; binaries preserved; all at ${VERSION}`
);

// ---- Violet only: native core without optional drivers, and runtime ---------------------------
const { root: violetRoot } = await install(
	'violet-only',
	{ [CORE]: file(CORE), [RUNTIME]: file(RUNTIME), ...zod },
	{ optional: false }
);
const nativeGraph = await installedPackages(violetRoot);
for (const forbidden of [
	/@lushly-dev\+(?:afd|violet-afd|violet-cli|violet-server|fast|specimen)/,
	/@neondatabase|^ws@|better-sqlite3/,
])
	assert(!nativeGraph.some((name) => forbidden.test(name)), nativeGraph.join('\n'));
passed('Violet-only install graph: no AFD, other family, integration, endpoint or storage driver');

await writeFile(
	join(violetRoot, 'cold.mjs'),
	`import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
registerHooks({
	resolve(specifier, context, next) {
		assert(!/^(?:@lushly-dev\\/(?:afd|violet-afd|fast|specimen)|@neondatabase|ws$|better-sqlite3)/.test(specifier), 'forbidden cold dependency: ' + specifier);
		return next(specifier, context);
	},
});
for (const path of ['', '/worker', '/css', '/types', '/engine', '/analysis', '/keys', '/keys/seeds', '/webhooks'])
	assert(Object.keys(await import('@lushly-dev/violet-core' + path)).length > 0, path);
const runtime = await import('@lushly-dev/violet-runtime');
assert.equal(typeof runtime.VioletRuntime, 'function');
assert.equal(typeof runtime.ThemeManager, 'function');
`
);
run(violetRoot, 'cold.mjs');
passed(
	'cold imports of core root, worker, css, types, engine, analysis, keys, key seeds, webhooks and runtime load no AFD or driver'
);

await writeFile(
	join(violetRoot, 'worker-safe.mjs'),
	`import assert from 'node:assert/strict';
import { isBuiltin, registerHooks } from 'node:module';
registerHooks({
	resolve(specifier, context, next) {
		assert(!isBuiltin(specifier) || !/violet-core.dist/.test(context.parentURL ?? ''), 'Node built-in in violet-core: ' + specifier + ' from ' + context.parentURL);
		return next(specifier, context);
	},
});
const keys = await import('@lushly-dev/violet-core/keys');
assert.equal(typeof keys.createMemoryKeyStore, 'function');
assert.equal(typeof keys.hashKeyToken, 'function');
const analysis = await import('@lushly-dev/violet-core/analysis');
assert.equal(typeof analysis.analyzeHealth, 'function');
assert.equal(typeof analysis.analyzeViolations, 'function');
`
);
run(violetRoot, 'worker-safe.mjs');
passed(
	'cold imports of violet-core/keys and /analysis load no Node built-in, so they run in a worker'
);

await writeFile(
	join(violetRoot, 'native.mjs'),
	`import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import * as root from '@lushly-dev/violet-core';
import * as worker from '@lushly-dev/violet-core/worker';
import * as css from '@lushly-dev/violet-core/css';
import * as types from '@lushly-dev/violet-core/types';
import * as engine from '@lushly-dev/violet-core/engine';
const { NodeSchema, exportTokens, resolveTokens, TokenDomainError, ErrorCodes, EXPORT_FORMATS } = root;
for (const name of ['registry', 'initializeCore', 'success', 'failure', 'isSuccess', 'isFailure', 'exportCommand', 'tokensResolveCommand', 'seedRealisticSystem', 'createNeonPostgresClient', 'toJsonSchema'])
	assert(!(name in root), 'root still exports ' + name);
assert(!('registry' in worker) && !('initializeWorkerCore' in worker));
assert.equal(typeof css.safeCssColor, 'function');
assert.equal(css.safeCssColor('url(x)'), null);
assert.equal(typeof types.NodeSchema.parse, 'function');
assert.equal(types.ErrorCodes.NODE_NOT_FOUND, 'NODE_NOT_FOUND');
assert.equal(typeof engine.resolveInheritance, 'function');
assert.equal(typeof worker.buildOpenApiSpec, 'function');
assert.equal(worker.resolveTokens, resolveTokens);
for (const name of ['addToken', 'overrideToken', 'subtractToken', 'resetToken', 'importTokenFile', 'validateTokenFile', 'flattenTokenFile', 'createNode', 'checkDeprecationPlan', 'setConstraints', 'validateConstraintSemantics', 'exportTokenTree', 'importTokenTree', 'fileNames', 'nodeIdFromFileName']) {
	assert.equal(typeof root[name], 'function', 'root lacks ' + name);
	assert.equal(worker[name], root[name]);
	assert.equal(engine[name], root[name]);
}

const now = '2026-10-29T00:00:00.000Z';
const db = worker.createMemoryDatabase();
let sequence = 0;
const node = (id, parentId) => db.createNode(NodeSchema.parse({ id, name: id, parentId, type: parentId ? 'theme' : 'root', createdAt: now, updatedAt: now }));
const op = (nodeId, type, tokenId, value, category) => db.addOperation({ id: 'op' + ++sequence, nodeId, sequence, type, tokenId, value: value === undefined ? null : JSON.stringify(value), metadata: category ? JSON.stringify({ category }) : null, fromNode: null, asTokenId: null, toAncestor: null, reason: null, author: 'consumer', createdAt: now });
await node('brand', null);
await node('brand-dark', 'brand');
await op('brand', 'add', 'color.brand', '#352064', 'color');
await op('brand', 'add', 'color.action', '{color.brand}', 'color');
await op('brand', 'add', 'color.text', '#000000', 'color');
await op('brand', 'add', 'spacing.md', '12px', 'spacing');
await op('brand-dark', 'override', 'color.text', '#ffffff');
const { tokens } = await resolveTokens(db, 'brand-dark');
assert.equal(tokens.find((token) => token.id === 'color.text').resolvedValue, '#ffffff');
for (const format of EXPORT_FORMATS.filter((format) => format !== 'lua'))
	assert((await exportTokens(db, 'brand-dark', { format })).content.length > 0, format);
await assert.rejects(exportTokens(db, 'missing', { format: 'css' }), (error) => error instanceof TokenDomainError && error.code === ErrorCodes.NODE_NOT_FOUND && Boolean(error.suggestion));
const { content } = await exportTokens(db, 'brand-dark', { format: 'css' });
writeFileSync('tokens.css', content);
writeFileSync('tokens.json', JSON.stringify({ success: true, data: { nodeId: 'brand-dark', ancestry: ['brand'], tokenCount: tokens.length, tokens: tokens.map((token) => ({ id: token.id, value: token.resolvedValue, resolvedAt: token.resolvedAt })) } }));
writeFileSync('plain.html', '<!doctype html><link rel="stylesheet" href="tokens.css"><style>button { background: var(--color-action); color: var(--color-text); padding: var(--spacing-md); }</style><button>Native</button>');
writeFileSync('runtime.html', '<!doctype html><style>button { background: var(--color-action); padding: var(--spacing-md); }</style><button>Runtime</button><script type="module">import { VioletRuntime } from "/node_modules/@lushly-dev/violet-runtime/dist/index.js"; const violet = new VioletRuntime({ nodeId: "brand-dark", cacheEnabled: false }); await violet.load(); document.body.dataset.loaded = String(violet.getAll().length);</script>');

// Optional storage drivers were omitted: their stores fail only when used.
await assert.rejects(import('@lushly-dev/violet-core/neon'), (error) => error.code === 'ERR_MODULE_NOT_FOUND' && /@neondatabase\\/serverless/.test(error.message));
assert.throws(() => new root.SQLiteDatabase(':memory:'), /optional 'better-sqlite3' package/);
// The integration is not installed, and the moved subpath is gone.
await assert.rejects(import('@lushly-dev/violet-afd'), (error) => error.code === 'ERR_MODULE_NOT_FOUND' && /@lushly-dev\\/violet-afd/.test(error.message));
await assert.rejects(import('@lushly-dev/violet-core/commands'), (error) => error.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED');
`
);
run(violetRoot, 'native.mjs');
passed(
	'native exports: in-memory resolution and every export format, TokenDomainError, no command or AFD names'
);
passed(
	'optional drivers absent: ./neon fails naming @neondatabase/serverless, SQLite fails naming better-sqlite3'
);
passed(
	'integration absent: @lushly-dev/violet-afd is ERR_MODULE_NOT_FOUND, core ./commands is ERR_PACKAGE_PATH_NOT_EXPORTED'
);

// A preloaded source applies the same resolved tokens with no token server (Loam D50).
const runtimeImport =
	'import { VioletRuntime, ThemeManager } from "/node_modules/@lushly-dev/violet-runtime/dist/index.js";';
const resolved = JSON.parse(readFileSync(join(violetRoot, 'tokens.json'), 'utf8')).data.tokens;
const preloaded = { tokens: resolved.map(({ id, value }) => ({ id, value })) };
await writeFile(
	join(violetRoot, 'source.html'),
	`<!doctype html><style>button { background: var(--color-action); padding: var(--spacing-md); }</style><button>Source</button><script type="module">${runtimeImport} const violet = new VioletRuntime({ nodeId: "brand-dark", source: ${JSON.stringify(preloaded)} }); await violet.load(); document.body.dataset.loaded = String(violet.getAll().length);</script>`
);
// adopt() themes a page whose policy forbids every style element and attribute: the runtime's
// sheet, and the page's own button rule, are constructed sheets, which style-src does not govern.
// One value tries to end the rule and style the body; the CSSOM refuses it, so it adds no
// rule. A second runtime adopts into an iframe that is then removed, and its next switch still rewrites the
// document's sheet.
const hostile = {
	tokens: [
		...preloaded.tokens,
		{ id: 'color.hostile', value: 'red;} body{background:red} :root{x:y' },
	],
};
await writeFile(
	join(violetRoot, 'adopted.html'),
	`<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'none'"><button>Adopted</button><script type="module">${runtimeImport} const background = () => getComputedStyle(document.body).backgroundColor; const before = background(); const page = new CSSStyleSheet(); page.replaceSync("button { background: var(--color-action); padding: var(--spacing-md); }"); document.adoptedStyleSheets = [page]; const violet = new VioletRuntime({ nodeId: "brand-dark", source: ${JSON.stringify(hostile)} }); const sheet = violet.adopt(document); await violet.load(); const probe = new VioletRuntime({ nodeId: "probe-a", source: { tokens: [{ id: "probe", value: "a" }] } }); const probeSheet = probe.adopt(document); const frame = document.createElement("iframe"); document.body.append(frame); const frameSheet = probe.adopt(frame.contentDocument); frame.remove(); await probe.switchNode("probe-b", { tokens: [{ id: "probe", value: "b" }] }); document.body.dataset.iframe = [frameSheet !== probeSheet, probeSheet.cssRules[0].style.getPropertyValue("--probe").trim()].join(); document.adoptedStyleSheets = document.adoptedStyleSheets.filter((adopted) => adopted !== probeSheet); document.body.dataset.inline = String(document.documentElement.style.length); document.body.dataset.adopted = String(document.adoptedStyleSheets.includes(sheet)); document.body.dataset.rules = String(sheet.cssRules.length); document.body.dataset.hostile = sheet.cssRules[0].style.getPropertyValue("--color-hostile").trim(); document.body.dataset.background = String(background() === before); document.body.dataset.loaded = String(violet.getAll().length);</script>`
);
// The selector contract, written by violet-elements and by violet-runtime: the default preset and
// a named one, and the preset names each accepts.
const paritySet = {
	defaultPreset: 'light',
	presets: {
		light: [{ id: 'color.text', value: '#000000' }],
		dark: [{ id: 'color.text', value: '#ffffff' }],
	},
};
const presetSamples = [
	'dark',
	'high-contrast',
	'night_2',
	'0dark',
	'Dark',
	'-dark',
	'_dark',
	'dark mode',
	'dark"]',
	'dark.dim',
	'ünï',
	'',
];
const elementsAccepts = Object.fromEntries(
	presetSamples.map((name) => [
		name,
		validateVioletThemeSet({ defaultPreset: name, presets: { [name]: [] } }).length === 0,
	])
);
await writeFile(
	join(violetRoot, 'parity.html'),
	`<!doctype html><meta charset="utf-8"><script type="module">${runtimeImport} const selectors = (sheet) => [...sheet.cssRules].map((rule) => rule.selectorText); const elements = new CSSStyleSheet(); elements.replaceSync(${JSON.stringify(createVioletThemeCss(paritySet))}); const runtime = (preset) => { const violet = new VioletRuntime({ nodeId: "parity", source: { tokens: [{ id: "color.text", value: "#000000" }] } }); return selectors(violet.adopt(document, preset === undefined ? {} : { preset }))[0]; }; const accepts = Object.fromEntries(${JSON.stringify(presetSamples)}.map((name) => { try { runtime(name); return [name, true]; } catch { return [name, false]; } })); window.parity = { elements: selectors(elements), runtime: [runtime(), runtime("dark")], accepts };</script>`
);
// ThemeManager follows prefers-color-scheme, prefers-contrast and forced-colors.
const systemSources = {
	light: { tokens: [{ id: 'color.text', value: '#000000' }] },
	dark: { tokens: [{ id: 'color.text', value: '#ffffff' }] },
	contrast: { tokens: [{ id: 'color.text', value: '#ffff00' }] },
};
await writeFile(
	join(violetRoot, 'system.html'),
	`<!doctype html><script type="module">${runtimeImport} const sources = ${JSON.stringify(systemSources)}; const violet = new VioletRuntime({ nodeId: "light", source: sources.light }); await violet.load(); const themes = new ThemeManager(violet, { themes: Object.entries(sources).map(([nodeId, source]) => ({ nodeId, name: nodeId, source })), defaultTheme: "light", transitionDuration: 0 }); const show = (theme) => { document.body.dataset.theme = theme.nodeId; }; show(themes.getCurrentTheme()); themes.onChange(show); themes.useSystemPreference("light", "dark", "contrast");</script>`
);

const mime = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript' };
let apiRequests = 0;
const http = createServer(async (request, response) => {
	const path = new URL(request.url, 'http://consumer').pathname;
	if (path.startsWith('/api/')) apiRequests++;
	if (path === '/api/v1/nodes/brand-dark/tokens') {
		response.writeHead(200, { 'content-type': 'application/json' });
		response.end(await readFile(join(violetRoot, 'tokens.json')));
		return;
	}
	const target = normalize(join(violetRoot, path));
	// A directory, such as the root a browser may request, is not a served file.
	if (!target.startsWith(violetRoot) || !existsSync(target) || !statSync(target).isFile()) {
		response.writeHead(404).end();
		return;
	}
	response.writeHead(200, { 'content-type': mime[extname(target)] ?? 'application/octet-stream' });
	response.end(await readFile(target));
});
await new Promise((ready) => http.listen(0, '127.0.0.1', ready));
const origin = `http://127.0.0.1:${http.address().port}`;
const browser = await chromium.launch();
let browserVersion;
try {
	browserVersion = browser.version();
	const page = await browser.newPage();
	const style = () =>
		page.$eval('button', (element) => {
			const computed = getComputedStyle(element);
			return {
				tag: element.tagName,
				background: computed.backgroundColor,
				color: computed.color,
				padding: computed.paddingTop,
				undefinedElements: document.querySelectorAll(':not(:defined)').length,
			};
		});
	await page.goto(`${origin}/plain.html`);
	assert.deepEqual(await style(), {
		tag: 'BUTTON',
		background: 'rgb(53, 32, 100)',
		color: 'rgb(255, 255, 255)',
		padding: '12px',
		undefinedElements: 0,
	});
	await page.screenshot({ path: join(output, 'violet-native-html.png') });
	await page.goto(`${origin}/runtime.html`);
	await page.waitForSelector('body[data-loaded]');
	assert.equal(await page.$eval('body', (body) => body.dataset.loaded), '4');
	const applied = await style();
	assert.deepEqual(
		[applied.tag, applied.background, applied.padding],
		['BUTTON', 'rgb(53, 32, 100)', '12px']
	);
	assert.equal(apiRequests, 1);

	await page.goto(`${origin}/source.html`);
	await page.waitForSelector('body[data-loaded]');
	assert.equal(await page.$eval('body', (body) => body.dataset.loaded), '4');
	const fromSource = await style();
	assert.deepEqual(
		[fromSource.tag, fromSource.background, fromSource.padding],
		['BUTTON', 'rgb(53, 32, 100)', '12px']
	);
	assert.equal(apiRequests, 1, 'a preloaded source makes no token request');

	const violations = [];
	page.on('console', (message) => {
		if (/Content Security Policy/i.test(message.text())) violations.push(message.text());
	});
	await page.goto(`${origin}/adopted.html`);
	await page.waitForSelector('body[data-loaded]');
	assert.deepEqual(await page.$eval('body', (body) => ({ ...body.dataset })), {
		iframe: 'true,b',
		inline: '0',
		adopted: 'true',
		rules: '1',
		// The CSSOM refuses the value as a whole (its braces do not balance): no declaration, no rule.
		hostile: '',
		background: 'true',
		loaded: '5',
	});
	const adopted = await style();
	assert.deepEqual(
		[adopted.tag, adopted.background, adopted.padding],
		['BUTTON', 'rgb(53, 32, 100)', '12px']
	);
	assert.deepEqual(violations, []);
	assert.equal(apiRequests, 1, 'an adopted preloaded source makes no token request');

	await page.goto(`${origin}/parity.html`);
	await page.waitForFunction(() => 'parity' in window);
	const parity = await page.evaluate(() => window.parity);
	// violet-elements' sheet ends with the deprecated alias block (#1786, phase 4), on the default
	// preset's selectors; the selector contract is the rules before it. Drop this with the block.
	assert.equal(parity.elements.length, 3);
	assert.equal(
		parity.elements[2],
		parity.elements[0],
		'the alias block sits on the default selectors'
	);
	assert.deepEqual(
		parity.runtime,
		parity.elements.slice(0, 2),
		"adopt()'s selectors are violet-elements'"
	);
	assert.deepEqual(parity.accepts, elementsAccepts, 'both accept and refuse the same preset names');
	// The samples hold both outcomes, so agreement is not two validators accepting everything.
	assert.deepEqual(
		presetSamples.filter((name) => elementsAccepts[name]),
		['dark', 'high-contrast', 'night_2', '0dark', 'Dark']
	);

	const system = await browser.newPage();
	const theme = async (expected) => {
		await system.waitForSelector(`body[data-theme="${expected}"]`, { state: 'attached' });
		return system.evaluate(() => document.documentElement.style.getPropertyValue('--color-text'));
	};
	await system.emulateMedia({ colorScheme: 'light', contrast: 'more' });
	await system.goto(`${origin}/system.html`);
	assert.equal(await theme('contrast'), '#ffff00');
	await system.emulateMedia({ colorScheme: 'dark', contrast: 'no-preference' });
	assert.equal(await theme('dark'), '#ffffff');
	await system.emulateMedia({ forcedColors: 'active' });
	assert.equal(await theme('contrast'), '#ffff00');
	await system.emulateMedia({ colorScheme: 'light', forcedColors: 'none' });
	assert.equal(await theme('light'), '#000000');
	assert.equal(apiRequests, 1);
} finally {
	await browser.close();
	http.close();
}
passed(
	`Chromium ${browserVersion}: exported CSS styles a plain HTML button; the runtime applies the same tokens as custom properties, over HTTP and from a preloaded source with no request, and adopt() applies them as a sheet under a policy forbidding inline styles, refuses a value that tries to end its rule, and still rewrites the document's sheet after an adopted iframe is removed`
);
passed(
	`Chromium ${browserVersion}: adopt() writes violet-elements' theme selectors for the default and a named preset, and both accept and refuse the same preset names`
);
passed(
	`Chromium ${browserVersion}: ThemeManager follows prefers-color-scheme, prefers-contrast: more and forced-colors: active to a high-contrast theme`
);

const typeSource = await readFile(
	join(repository, 'foundations/violet/packages/core/src/tokens.ts'),
	'utf8'
);
const nativeTypes = [...typeSource.matchAll(/export (?:interface|type) (\w+)/g)].map(
	(match) => match[1]
);
await writeFile(
	join(violetRoot, 'consumer.ts'),
	`import * as Native from '@lushly-dev/violet-core';
import * as Worker from '@lushly-dev/violet-core/worker';
import * as Css from '@lushly-dev/violet-core/css';
import { WebhookDispatcher, type DispatcherOptions } from '@lushly-dev/violet-core/webhooks';
import { createMemoryKeyStore, type KeyStore } from '@lushly-dev/violet-core/keys';
import { checkApiKeySeeds, type SeedCheck } from '@lushly-dev/violet-core/keys/seeds';
import type * as Types from '@lushly-dev/violet-core/types';
import * as Engine from '@lushly-dev/violet-core/engine';
import { analyzeChangeImpact, analyzeCompliance, analyzeDeviations, analyzeHealth, analyzeTokenMatrix, analyzeTrends, analyzeViolations, checkInterface, recordCheckSnapshot, resolveNodeTokens, ChangePreviewError, NodeNotFoundError, type AnalysisScope, type ChangeImpact, type CheckSnapshotRecord, type ComplianceReport, type DeviationsReport, type HealthReport, type InterfaceCheckReport, type ResolvedNodeTokens, type TokenMatrixReport, type TrendsReport, type ViolationsReport } from '@lushly-dev/violet-core/analysis';
import { VioletRuntime, ThemeManager, type VioletConfig, type VioletHttpConfig, type VioletSourceConfig, type VioletTokenSource, type SourceToken, type Token } from '@lushly-dev/violet-runtime';
export type NativeTypes = [${nativeTypes.map((name) => `Native.${name}`).join(', ')}];
export type Contracts = [Types.Node, Types.OperationRecord, Types.ResolvedToken, Types.Constraint, Types.Webhook, Types.CheckSnapshot, Types.ErrorCode, Native.Database, Worker.Database, Engine.ResolutionScope];
export const api = [Native.resolveTokens, Native.exportTokens, Native.addToken, Worker.overrideToken, Engine.subtractToken, Engine.resetToken, Native.importTokenFile, Worker.validateTokenFile, Engine.flattenTokenFile, Native.createNode, Worker.setConstraints, Engine.validateConstraintSemantics, Native.exportTokenTree, Engine.importTokenTree, Worker.nodeIdFromFileName, Native.createMemoryDatabase, Native.SQLiteDatabase, Native.PostgresDatabase, Native.transformerRegistry, Native.buildOpenApiSpec, Worker.exportTokens, Css.safeCssColor, Engine.resolveInheritance, Engine.matchesGlob, Engine.OverlayDatabase];
export const webhooks: [typeof WebhookDispatcher, DispatcherOptions?] = [WebhookDispatcher];
export const keys: KeyStore = createMemoryKeyStore();
export const seeds: SeedCheck = checkApiKeySeeds('[]');
export const analysis: [(scope: AnalysisScope) => Promise<HealthReport>, (scope: AnalysisScope) => Promise<ViolationsReport>, typeof NodeNotFoundError] = [analyzeHealth, analyzeViolations, NodeNotFoundError];
export const resolution: [(scope: AnalysisScope, input: { nodeId: string }) => Promise<ResolvedNodeTokens>, (scope: AnalysisScope, input: { nodeId: string }) => Promise<DeviationsReport>, (scope: AnalysisScope, input: { interface: { contractVersion: number; tokens: Record<string, { type?: string }> } }) => Promise<InterfaceCheckReport>] = [resolveNodeTokens, analyzeDeviations, checkInterface];
export const checks: [(scope: AnalysisScope, input: { nodeId: string }) => Promise<ComplianceReport>, (scope: AnalysisScope, input: { takenAt: string; id: string }) => Promise<CheckSnapshotRecord>, (scope: AnalysisScope, input: { since?: string }, clock: { now?: number }) => Promise<TrendsReport>] = [analyzeCompliance, recordCheckSnapshot, analyzeTrends];
export const matrix: (scope: AnalysisScope, input: { rootId?: string; limit?: number }) => Promise<TokenMatrixReport> = analyzeTokenMatrix;
export const impact: [(scope: AnalysisScope, input: { nodeId: string; changes: Array<{ type: 'subtract'; tokenId: string }> }, stamp: Engine.MutationStamp) => Promise<ChangeImpact>, typeof ChangePreviewError] = [analyzeChangeImpact, ChangePreviewError];
export const runtime: [typeof VioletRuntime, typeof ThemeManager, VioletConfig?, Token?] = [VioletRuntime, ThemeManager];
export const preloaded: VioletSourceConfig = { nodeId: 'brand-dark', source: { tokens: [{ id: 'color.text', value: '#fff' }] satisfies SourceToken[] } };
export const http: VioletHttpConfig = { nodeId: 'brand-dark', apiUrl: 'https://violet.example.com', apiKey: 'key' };
export const configs: VioletConfig[] = [preloaded, http];
export const switched: Promise<Token[]> = new VioletRuntime(preloaded).switchNode('brand-light', { tokens: [] } satisfies VioletTokenSource);
// @ts-expect-error a preloaded source and a token server are either/or
export const both: VioletConfig = { nodeId: 'brand-dark', source: { tokens: [] }, apiUrl: 'https://violet.example.com' };
// @ts-expect-error the command registry moved to @lushly-dev/violet-afd
Native.registry;
// @ts-expect-error AFD result helpers are no longer re-exported
Native.success;
// @ts-expect-error CommandResult is no longer a native type
export type Removed = Native.CommandResult<unknown>;
`
);
typecheck(violetRoot);
passed(
	`native and runtime declarations compile under NodeNext with no AFD installed (${nativeTypes.length} token API types, every entry point but ./neon)`
);

// ---- Integration present -------------------------------------------------------------------------
const { root: integrationRoot } = await install('integration-present', {
	[CORE]: file(CORE),
	[AFD]: file(AFD),
	...zod,
});
await writeFile(
	join(integrationRoot, 'integration.mjs'),
	`import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as native from '@lushly-dev/violet-core';
import * as legacy from '@lushly-dev/violet-afd';
import * as commands from '@lushly-dev/violet-afd/commands';
import * as worker from '@lushly-dev/violet-afd/worker';
import * as types from '@lushly-dev/violet-afd/types';
import * as css from '@lushly-dev/violet-afd/css';
const { initializeCore, registry, success, failure, isSuccess } = legacy;
const { createMemoryDatabase } = native;
// The root offers the commands and their results, not violet-core (#1781); ErrorCodes names a result's codes
for (const name of Object.keys(native)) {
	if (name !== 'ErrorCodes') assert(legacy[name] !== native[name], 'violet-afd root re-exports native ' + name);
}
assert.equal(legacy.ErrorCodes, native.ErrorCodes);
assert.equal(legacy.exportTokens, undefined);
assert.equal(commands.registry, registry);
assert.equal(typeof worker.initializeWorkerCore, 'function');
// ./worker keeps the bound-scope rules and the root scope it offered before #1781 step 4
const nativeAnalysis = await import('@lushly-dev/violet-core/analysis');
for (const name of ['BOUND_NODE_ID_SEPARATOR', 'boundNodeIdPrefix', 'boundRootOrInput', 'formatPathForScope', 'isVisibleSource', 'isWebhookInScope', 'redactNodeForScope', 'sanitizeResolutionError']) {
	assert.equal(worker[name], nativeAnalysis[name], 'violet-afd/worker lacks ' + name);
}
assert.equal(worker.ROOT_SCOPE, (await import('@lushly-dev/violet-core/keys')).ROOT_SCOPE);
assert.equal(typeof types.success, 'function');
assert.equal(css.safeCssColor, native.safeCssColor);
assert.equal(legacy.createNeonPostgresClient, undefined);
assert(isSuccess(success({ ok: true })));
assert.equal(failure({ code: 'X', message: 'y', suggestion: 'z' }).success, false);
initializeCore();
initializeCore();
const names = registry.list().map((command) => command.name);
const context = { db: createMemoryDatabase(), actor: 'consumer' };
assert((await registry.execute('violet-node-create', { id: 'base', name: 'base', type: 'root' }, context)).success);
assert((await registry.execute('violet-token-add', { nodeId: 'base', tokenId: 'color.bg', value: '#FFFFFF' }, context)).success);
const exported = await registry.execute('violet-node-export', { nodeId: 'base', format: 'css' }, context);
assert.equal(exported.success, true);
assert.match(exported.reasoning, /Exported 1 tokens/);
assert.equal(exported.data.content, (await native.exportTokens(context.db, 'base', { format: 'css' })).content);
const missing = await registry.execute('violet-node-export', { nodeId: 'nope', format: 'css' }, context);
assert.deepEqual(missing.error, { code: 'NODE_NOT_FOUND', message: "Node 'nope' not found", suggestion: "Use 'violet-node-list' to see available nodes" });
assert.equal((await registry.execute('violet-node-export', { nodeId: 'base', format: 'yaml' }, context)).success, false);
// pnpm places the integration's own dependencies beside it: .pnpm/<integration>/node_modules/@lushly-dev
const scope = dirname(dirname(realpathSync(fileURLToPath(import.meta.resolve('@lushly-dev/violet-afd')))));
const afdCore = JSON.parse(readFileSync(join(scope, '..', 'afd-core', 'package.json'), 'utf8')).version;
console.log(JSON.stringify({ commands: names.length, afdCore }));
`
);
const integrationRun = spawnSync(process.execPath, ['integration.mjs'], {
	cwd: integrationRoot,
	encoding: 'utf8',
});
assert.equal(integrationRun.status, 0, integrationRun.stderr);
const integrationFacts = JSON.parse(integrationRun.stdout.trim().split('\n').at(-1));
await writeFile(
	join(integrationRoot, 'worker-cold.mjs'),
	`import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
registerHooks({
	resolve(specifier, context, next) {
		const result = next(specifier, context);
		// Test the package-relative path only: pnpm store directory names carry peer suffixes.
		const loaded = result.url.split('/node_modules/').at(-1);
		assert(!/^@lushly-dev\\/violet-core\\/dist\\/(?:index|db\\/(?:sqlite|postgres|neon)|keys\\/seeds|webhooks\\/[a-z-]+)\\.js$|^@neondatabase\\/|^ws\\//.test(loaded), 'violet-afd/worker loaded ' + loaded);
		return result;
	},
});
const worker = await import('@lushly-dev/violet-afd/worker');
assert.equal(typeof worker.initializeWorkerCore, 'function');
`
);
run(integrationRoot, 'worker-cold.mjs');
passed(
	'cold import of violet-afd/worker loads no core root, Node store, key seeds, webhooks or driver'
);
assert.equal(integrationFacts.commands, 50);
assert.equal(integrationFacts.afdCore, packedManifest(AFD_CORE).version);
// The packed afd-core is the workspace's: 2.x before the AFD 3 release, 3.x after it (#2885).
assert(semver.satisfies(integrationFacts.afdCore, '^2.2.0 || ^3.0.0'), integrationFacts.afdCore);
passed(
	`integration present: root (commands and results, no violet-core re-exports)/commands/worker/types/css surfaces, ${integrationFacts.commands} commands, envelopes match native export; afd-core ${integrationFacts.afdCore}`
);
await writeFile(
	join(integrationRoot, 'consumer.ts'),
	`import { initializeCore, registry, type CommandContext, type CommandDefinition, type CommandResult, ErrorCodes } from '@lushly-dev/violet-afd';
import { type Database, exportTokens } from '@lushly-dev/violet-core';
import { exportCommand, tokensResolveCommand } from '@lushly-dev/violet-afd/commands';
import { initializeWorkerCore, registry as workerRegistry } from '@lushly-dev/violet-afd/worker';
import type { CommandResult as TypesResult, Node } from '@lushly-dev/violet-afd/types';
import type { ResolvedBoundScope } from '@lushly-dev/violet-afd/worker';
// @ts-expect-error The root no longer re-exports violet-core's types (#1781)
import type { Node as RootNode } from '@lushly-dev/violet-afd';
// @ts-expect-error Nor its analysis types, through the commands
import type { NodeViolation } from '@lushly-dev/violet-afd/commands';
// @ts-expect-error The storage interface comes from violet-core, not the root
import type { Database as RootDatabase } from '@lushly-dev/violet-afd';
// @ts-expect-error Nor from the commands
import type { Database as CommandsDatabase } from '@lushly-dev/violet-afd/commands';
import type { Database as WorkerDatabase } from '@lushly-dev/violet-afd/worker';
import { safeCssColor } from '@lushly-dev/violet-afd/css';
import { createNeonPostgresClient } from '@lushly-dev/violet-core/neon';
export const api = [initializeCore, registry, exportCommand, tokensResolveCommand, initializeWorkerCore, workerRegistry, safeCssColor, createNeonPostgresClient, exportTokens, ErrorCodes];
export type Types = [CommandContext, CommandDefinition<never, unknown>, CommandResult<unknown>, TypesResult<Node>, Database, ResolvedBoundScope, RootNode, NodeViolation, RootDatabase, CommandsDatabase, WorkerDatabase];
`
);
typecheck(integrationRoot);
passed(
	'integration declarations compile under NodeNext for every entry point, with the Neon store'
);

// ---- A consumer's own AFD 2.x or 3.x is the integration's: one shared afd-core ------------------
// The overrides pin every afd-core to the packed one, so check the declared range accepts it.
assert(semver.satisfies(packedManifest(AFD_CORE).version, afd.dependencies[AFD_CORE]));
const { root: sharedRoot } = await install('integration-with-afd-2', {
	[CORE]: file(CORE),
	[AFD]: file(AFD),
	[AFD_CORE]: file(AFD_CORE),
	...zod,
});
const sharedGraph = await installedPackages(sharedRoot);
const afdVersions = sharedGraph.filter((name) => name.startsWith('@lushly-dev+afd-core@'));
assert.equal(afdVersions.length, 1, sharedGraph.join('\n'));
await writeFile(
	join(sharedRoot, 'shared.mjs'),
	`import assert from 'node:assert/strict';
import { initializeCore, registry, success as violetSuccess, isSuccess } from '@lushly-dev/violet-afd';
import { createMemoryDatabase } from '@lushly-dev/violet-core';
import { success } from '@lushly-dev/afd-core';
initializeCore();
const context = { db: createMemoryDatabase() };
assert((await registry.execute('violet-node-create', { id: 'n', name: 'n', type: 'root' }, context)).success);
assert.equal(violetSuccess, success);
assert(isSuccess(success(1)));
`
);
run(sharedRoot, 'shared.mjs');
passed(
	`AFD ${packedManifest(AFD_CORE).version} in the consumer satisfies ^2.2.0 || ^3.0.0: the integration shares the consumer's single afd-core`
);

// ---- Integration incompatible and unavailable ----------------------------------------------------
const missingPeer = await install(
	'integration-core-missing',
	{ [AFD]: file(AFD), ...zod },
	{ expected: false, overrides: false }
);
assert.match(missingPeer.log, /ERR_PNPM_PEER_DEP_ISSUES/);
assert.deepEqual(
	peerIssue(missingPeer.log, 'missing', CORE),
	{ installed: null, wanted: { [CORE_PEER]: [`${AFD}@${packedManifest(AFD).version}`] } },
	missingPeer.log
);
passed('integration without the core peer is rejected (missing peer)');
const fakeCore = join(consumers, 'fake-core-9');
await mkdir(fakeCore, { recursive: true });
await writeFile(
	join(fakeCore, 'package.json'),
	JSON.stringify({ name: CORE, version: '9.0.0', type: 'module' })
);
const incompatible = await install(
	'integration-core-incompatible',
	{ [AFD]: file(AFD), [CORE]: `file:${fakeCore}`, ...zod },
	{ expected: false, overrides: false }
);
assert.match(incompatible.log, /ERR_PNPM_PEER_DEP_ISSUES/);
// pnpm 12 names the installed peer by its specifier, here the 9.0.0 fake, not by its version.
assert.deepEqual(
	peerIssue(incompatible.log, 'unmet', CORE),
	{
		installed: 'file:../fake-core-9',
		wanted: { [CORE_PEER]: [`${AFD}@${packedManifest(AFD).version}`] },
	},
	incompatible.log
);
passed('integration with violet-core 9.0.0 is rejected (unmet peer)');

const { root: unavailableRoot } = await install('integration-afd-unavailable', {
	[CORE]: file(CORE),
	[AFD]: file(AFD),
	...zod,
});
// Simulate a broken installation: the integration's declared afd-core is gone from the store.
const store = join(unavailableRoot, 'node_modules/.pnpm');
for (const name of await readdir(store))
	if (name.startsWith('@lushly-dev+afd-core@'))
		await rm(join(store, name), { recursive: true, force: true });
await writeFile(
	join(unavailableRoot, 'unavailable.mjs'),
	`import assert from 'node:assert/strict';
await assert.rejects(import('@lushly-dev/violet-afd'), (error) => error.code === 'ERR_MODULE_NOT_FOUND' && /@lushly-dev\\/afd-core/.test(error.message));
const { createMemoryDatabase, exportTokens } = await import('@lushly-dev/violet-core');
await assert.rejects(exportTokens(createMemoryDatabase(), 'none', { format: 'css' }), { code: 'NODE_NOT_FOUND' });
`
);
run(unavailableRoot, 'unavailable.mjs');
passed(
	'integration requested but its AFD dependency unavailable: import fails naming @lushly-dev/afd-core; native core still works'
);

// ---- Endpoints ------------------------------------------------------------------------------------
const { root: endpointRoot } = await install('endpoints', {
	[CORE]: file(CORE),
	[AFD]: file(AFD),
	[SERVER]: file(SERVER),
	[CLI]: file(CLI),
	...zod,
});
const tokensDir = join(endpointRoot, 'tokens');
await mkdir(tokensDir);
await writeFile(
	join(tokensDir, 'brand.tokens.json'),
	JSON.stringify({ color: { $type: 'color', primary: { $value: '#0078D4' } } })
);
await writeFile(
	join(tokensDir, 'brand-dark.tokens.json'),
	JSON.stringify({
		$extensions: { 'dev.lushly.violet': { parent: 'brand' } },
		color: { primary: { $value: '#4CC2FF' }, accent: { $value: '{color.primary}' } },
	})
);
const invocations = [
	['--version'],
	['--json', 'commands'],
	['--from', 'tokens', '--json', 'tokens', 'brand-dark'],
	['--from', 'tokens', 'export', 'css', 'brand-dark'],
	['--from', 'tokens', '--json', 'export', 'ts', 'brand-dark'],
	['--from', 'tokens', '--json', 'cicd', 'validate', '--node', 'brand-dark'],
	['--from', 'tokens', '--json', 'tokens', 'nope'],
	['--json', 'api', 'spec'],
];
const binary = join(endpointRoot, 'node_modules/.bin/violet');
const outputs = invocations.map((args) => {
	const result = spawnTool(binary, args, { cwd: endpointRoot, encoding: 'utf8' });
	return { args, status: result.status, stdout: result.stdout, stderr: result.stderr };
});
await writeFile(join(output, 'violet-cli-outputs.json'), `${JSON.stringify(outputs, null, 2)}\n`);
// Upstream cli.ts hard-coded .version('0.1.0'); the CLI now reports its package version.
assert.equal(outputs[0].stdout.trim(), VERSION);
assert.equal(JSON.parse(outputs[1].stdout).data.commands.length, 50);
assert.equal(JSON.parse(outputs[2].stdout).success, true);
assert.match(outputs[3].stdout, /--color-accent:\s*#4CC2FF/i);
assert.equal(outputs[6].status, 1);
assert.equal(JSON.parse(outputs[6].stdout).error.code, 'NODE_NOT_FOUND');
passed(
	`violet binary: --version (${VERSION}), 50 commands, --from resolve/export/validate, failure envelope and exit 1`
);
if (baseline) {
	const upstream = join(baseline, 'packages/cli/dist/bin.js');
	assert(existsSync(upstream), `${upstream} is not built`);
	// Timings, trace ids and clock times differ per run; everything else must match.
	const volatile = (text) =>
		text.replace(
			/\[\d+ms\]|"(?:durationMs|executionTimeMs)": \d+|"traceId": "[^"]+"|Generated: \S+|\d{4}-\d\d-\d\dT[\d:.]+Z/g,
			'<v>'
		);
	// --version is the one intended difference: upstream hard-coded 0.1.0.
	const compared = outputs.filter((entry) => entry.args[0] !== '--version');
	for (const entry of compared) {
		const result = spawnSync(process.execPath, [upstream, ...entry.args], {
			cwd: endpointRoot,
			encoding: 'utf8',
		});
		assert.equal(result.status, entry.status, entry.args.join(' '));
		assert.equal(volatile(entry.stdout), volatile(result.stdout), entry.args.join(' '));
	}
	passed(
		`violet serialized output equals the upstream binary at ${baseline} for ${compared.length} invocations (all but --version)`
	);
}

// The installed bin's own script, started with Node: on Windows the .bin entry is a .cmd shim,
// and stopping cmd.exe would leave the server running.
const serverRoot = join(endpointRoot, 'node_modules/@lushly-dev/violet-server');
const serverBin = JSON.parse(readFileSync(join(serverRoot, 'package.json'), 'utf8')).bin;
const mcpCommand = join(
	endpointRoot,
	'node_modules/.bin',
	process.platform === 'win32' ? 'violet-mcp.cmd' : 'violet-mcp'
);
assert.ok(existsSync(mcpCommand), `the install exposes the violet-mcp command at ${mcpCommand}`);
const mcp = spawn(
	process.execPath,
	[join(serverRoot, serverBin['violet-mcp']), '--db', join(endpointRoot, 'mcp.db')],
	{
		cwd: endpointRoot,
		stdio: ['pipe', 'pipe', 'pipe'],
	}
);
const replies = new Map();
let buffer = '';
mcp.stdout.setEncoding('utf8');
mcp.stdout.on('data', (chunk) => {
	buffer += chunk;
	for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
		const line = buffer.slice(0, index).trim();
		buffer = buffer.slice(index + 1);
		if (!line) continue;
		const message = JSON.parse(line);
		replies.get(message.id)?.(message);
	}
});
const request = (id, method, params) =>
	new Promise((reply, fail) => {
		const timer = setTimeout(() => fail(new Error(`MCP ${method} timed out`)), 20000);
		replies.set(id, (message) => {
			clearTimeout(timer);
			reply(message);
		});
		mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
	});
try {
	const initialized = await request(1, 'initialize', {
		protocolVersion: '2025-06-18',
		capabilities: {},
		clientInfo: { name: 'violet-consumer', version: '0.0.0' },
	});
	assert(initialized.result.serverInfo.name, JSON.stringify(initialized));
	mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
	const tools = (await request(2, 'tools/list', {})).result.tools;
	assert(tools.length >= 44, `${tools.length} tools`);
	const names = tools.map((tool) => tool.name);
	// They run on or inspect the server host, so the server leaves them to the CLI.
	for (const hostOnly of ['validate', 'doctor'])
		assert(!names.includes(hostOnly), `${hostOnly} is listed`);
	const called = await request(3, 'tools/call', { name: 'violet-node-list', arguments: {} });
	assert(Array.isArray(called.result.content), JSON.stringify(called));
	assert.notEqual(called.result.isError, true, JSON.stringify(called));
	passed(
		`violet-mcp over stdio: initialize (${initialized.result.serverInfo.name}), ${tools.length} tools listed without the host-only commands, violet-node-list called`
	);
} finally {
	mcp.kill();
}

await writeFile(
	join(endpointRoot, 'server.mjs'),
	`import assert from 'node:assert/strict';
import * as root from '@lushly-dev/violet-server';
import * as serverModule from '@lushly-dev/violet-server/server';
import * as api from '@lushly-dev/violet-server/api';
for (const name of ['createApiServer', 'createMcpServer', 'generateTools', 'startStdioServer']) assert.equal(typeof root[name], 'function', name);
assert(Object.keys(serverModule).length > 0 && Object.keys(api).length > 0);
`
);
run(endpointRoot, 'server.mjs');
passed('server entry points ., ./server and ./api import from the packed endpoint');

const receipt = {
	sourceCommit: '59b4bfa64a8cf423322b857c5c697e110201e0f2',
	node: process.version,
	chromium: browserVersion,
	checks,
	packages: await Promise.all(
		Object.entries(packs).map(async ([name, path]) => ({
			name,
			version: packedManifest(name).version,
			sha256: createHash('sha256')
				.update(await readFile(path))
				.digest('hex'),
		}))
	),
	afdCoreForIntegration: integrationFacts.afdCore,
	baseline: baseline ?? null,
	limitations: [
		'Local tarballs only; no registry installation or publication authorization',
		'@lushly-dev/afd-core packed from the workspace; third-party packages served offline from workspace node_modules/.pnpm via a loopback registry',
		'No hosted CI receipt unless run by violet.yml',
		'No Postgres or Neon store exercised; SQLite only through violet-mcp --db in the consumer directory',
	],
};
await writeFile(
	join(output, 'violet-artifact-receipt.json'),
	`${JSON.stringify(receipt, null, 2)}\n`
);
await registry.close();
console.log(`Violet artifact consumers passed (${checks.length} checks); receipt in ${output}`);
