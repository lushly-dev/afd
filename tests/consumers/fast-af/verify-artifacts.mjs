#!/usr/bin/env node
/**
 * FAST-AF packed-artifact consumers (platform migration Phase 3).
 *
 * Packs the built @lushly-dev/fast-element and @lushly-dev/violet-elements workspace packages,
 * then installs them in temporary projects outside the workspace's dependency resolution:
 * runtime only (every export path type-imported under NodeNext and runtime-imported under the
 * production and development conditions), components with the runtime (bundler-mode types,
 * metadata and token assets), components with the runtime peer missing, and a browser render and
 * registration smoke. No other platform family is installed. Local tarballs only: this is not
 * registry installation evidence.
 *
 * Usage: pnpm -F "@lushly-dev/violet-elements..." build
 *        node tests/consumers/fast-af/verify-artifacts.mjs [--browser chromium|firefox|webkit|none]
 *                                                          [--output <directory>]
 * The browser smoke uses the workspace's Vite and Playwright from violet-elements' dev
 * dependencies to serve and drive the consumer; the consumer resolves only its own installation.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execTool, spawnTool, tarCommand } from '../../../scripts/release/exec-tool.mjs';
import { startOfflineRegistry, writeConsumer } from '../pnpm.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const argument = (name, fallback) => {
	const index = process.argv.indexOf(name);
	return index > 0 ? process.argv[index + 1] : fallback;
};
const browserName = argument('--browser', 'chromium');
assert(
	['chromium', 'firefox', 'webkit', 'none'].includes(browserName),
	`bad --browser ${browserName}`
);
const consumers = await realpath(await mkdtemp(join(tmpdir(), 'afd-fast-af-consumers-')));
const output = resolve(argument('--output', consumers));
const artifacts = join(consumers, 'artifacts');
await mkdir(artifacts, { recursive: true });
await mkdir(output, { recursive: true });
const tsc = join(repository, 'node_modules/typescript/bin/tsc');
const runtimeSource = 'foundations/fast-af/packages/element/packages/fast-element';
const componentSource = 'foundations/fast-af/packages/violet-elements';
const runtimeName = '@lushly-dev/fast-element';
const componentName = '@lushly-dev/violet-elements';
// AFD, Specimen and Violet's token engine/runtime/tooling must never enter either closure.
const forbidden = /^@lushly-dev\/(?:afd-|local-db|specimen|violet-(?:core|runtime|server|cli))/;
const checks = [];
const passed = (name) => {
	checks.push(name);
	console.log(`ok - ${name}`);
};

const packs = {};
for (const path of [runtimeSource, componentSource]) {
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
const packedManifest = (name) =>
	JSON.parse(
		execFileSync(tarCommand(), ['-xzOf', packs[name], 'package/package.json'], { encoding: 'utf8' })
	);
const packedFiles = (name) =>
	execFileSync(tarCommand(), ['-tzf', packs[name]], { encoding: 'utf8' })
		// Windows' bsdtar ends each listed path with CRLF.
		.split(/\r?\n/)
		.filter(Boolean);
const edges = (manifest) =>
	Object.keys({
		...manifest.dependencies,
		...manifest.peerDependencies,
		...manifest.optionalDependencies,
	});

// Packed manifests: identities, portable ranges, licenses and no cross-family edges.
const runtime = packedManifest(runtimeName);
const component = packedManifest(componentName);
const sourceVersion = async (path) =>
	JSON.parse(await readFile(join(repository, path, 'package.json'), 'utf8')).version;
const runtimeVersion = await sourceVersion(runtimeSource);
assert.equal(runtime.version, runtimeVersion);
assert.equal(component.version, await sourceVersion(componentSource));
// Published as a preview since 2026-11-14; upstream it was private and never published.
assert.equal(component.private, undefined, 'violet-elements is publishable');
assert.equal(Object.keys(runtime.exports).length, 36);
// One class entry and one define entry per tag in the packed manifest (#1785), and no `./dist/*`.
const packedTags = JSON.parse(
	execFileSync(tarCommand(), ['-xzOf', packs[componentName], 'package/custom-elements.json'], {
		encoding: 'utf8',
		// The manifest is over a megabyte, past execFileSync's default buffer.
		maxBuffer: 64 * 1024 * 1024,
	})
)
	.modules.flatMap((module) => module.declarations ?? [])
	.filter((declaration) => declaration.customElement && declaration.tagName)
	.map((declaration) => declaration.tagName.replace(/^violet-/, ''))
	.sort();
assert.equal(packedTags.length, 83);
assert.deepEqual(Object.keys(component.exports), [
	'.',
	...packedTags.flatMap((tag) => [`./${tag}`, `./${tag}/define`]),
	'./icon-registry',
	'./icons/*',
	'./theme-css',
	'./theme-runtime',
	'./theme-builtin',
	'./custom-elements.json',
	'./state-contracts.json',
	'./tokens/*',
	'./pack/*',
	'./package.json',
]);
assert.deepEqual(component.sideEffects, [
	'./dist/**/*.define.js',
	'./dist/all.js',
	'./dist/index.js',
]);
assert.deepEqual(edges(runtime), ['@webcomponents/scoped-custom-element-registry']);
// `workspace:^` packs as a range from the runtime it was built against, not an exact pin.
assert.deepEqual(component.peerDependencies, { [runtimeName]: `^${runtimeVersion}` });
assert.deepEqual(Object.keys(component.dependencies).sort(), ['@tanstack/virtual-core', 'tslib']);
for (const manifest of [runtime, component]) {
	assert(!JSON.stringify(manifest).includes('workspace:'), `${manifest.name} leaks workspace:`);
	assert(!edges(manifest).some((name) => forbidden.test(name)), `${manifest.name} cross-family`);
	assert(
		!Object.keys(manifest.scripts ?? {}).some((key) => /^(pre|post)?install$|^prepare$/.test(key)),
		`${manifest.name} has an install hook`
	);
	assert(packedFiles(manifest.name).includes('package/LICENSE'), `${manifest.name} LICENSE`);
}
const license = (name) =>
	execFileSync(tarCommand(), ['-xzOf', packs[name], 'package/LICENSE'], { encoding: 'utf8' });
assert.match(license(runtimeName), /Copyright \(c\) Microsoft Corporation/);
assert.match(license(componentName), /Copyright \(c\) 2026 Lushly Dev/);
passed(
	`packed manifests: identities, 36 runtime exports, ${packedTags.length * 2} element entries, portable ranges, licenses, no hooks`
);

const registry = await startOfflineRegistry(repository);
async function install(name, dependencies, { expected = true } = {}) {
	const root = join(consumers, name);
	await mkdir(root, { recursive: true });
	await writeConsumer(root, { name, private: true, type: 'module', dependencies });
	const result = spawnTool(
		'pnpm',
		[
			'install',
			'--ignore-scripts',
			'--prefer-offline',
			'--strict-peer-dependencies',
			'--config.auto-install-peers=false',
		],
		{ cwd: root, encoding: 'utf8', env: registry.env() }
	);
	const log = `${result.stdout}${result.stderr}`;
	await writeFile(join(root, 'install.log'), log);
	assert.equal(result.status === 0, expected, `${name} install outcome:\n${log}`);
	return { root, log };
}
const installed = (root) =>
	readdirSync(join(root, 'node_modules/.pnpm')).filter((entry) => entry.startsWith('@lushly-dev+'));
async function typecheck(cwd, resolution) {
	const compilerOptions = {
		noEmit: true,
		strict: true,
		skipLibCheck: false,
		module: resolution === 'bundler' ? 'ESNext' : 'NodeNext',
		moduleResolution: resolution,
		target: 'ES2022',
		lib: ['ES2022', 'DOM', 'DOM.Iterable'],
		types: [],
	};
	await writeFile(
		join(cwd, 'tsconfig.json'),
		`${JSON.stringify({ compilerOptions, include: ['consumer.ts'] }, null, 2)}\n`
	);
	execFileSync(process.execPath, [tsc, '-p', 'tsconfig.json'], { cwd, stdio: 'inherit' });
}

// Runtime only: every export path for types and both runtime conditions.
const runtimeOnly = await install('runtime-only', { [runtimeName]: `file:${packs[runtimeName]}` });
const runtimeClosure = installed(runtimeOnly.root);
assert.equal(runtimeClosure.length, 1, `only the runtime is installed: ${runtimeClosure}`);
assert(runtimeClosure[0].startsWith('@lushly-dev+fast-element@'), runtimeClosure[0]);
const specifiers = Object.keys(runtime.exports)
	.filter((path) => path !== './package.json')
	.map((path) => (path === '.' ? runtimeName : `${runtimeName}/${path.slice(2)}`));
await writeFile(
	join(runtimeOnly.root, 'consumer.ts'),
	`${specifiers.map((specifier, index) => `type Export${index} = typeof import(${JSON.stringify(specifier)});`).join('\n')}\nexport type All = [${specifiers.map((_, index) => `Export${index}`).join(', ')}];\n`
);
await typecheck(runtimeOnly.root, 'NodeNext');
passed(`runtime-only: ${specifiers.length} export paths type-import under strict NodeNext`);
const smoke = await readFile(
	join(repository, runtimeSource, 'scripts/smoke-package-exports.js'),
	'utf8'
);
const retargeted = smoke.replace(
	'const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");',
	`const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "node_modules", "@lushly-dev", "fast-element");`
);
assert.notEqual(retargeted, smoke, 'cannot retarget the export smoke to the installed package');
await writeFile(join(runtimeOnly.root, 'runtime-consumer.mjs'), retargeted);
for (const condition of ['production', 'development']) {
	const result = execFileSync(
		process.execPath,
		[`--conditions=${condition}`, 'runtime-consumer.mjs'],
		{ cwd: runtimeOnly.root, encoding: 'utf8' }
	);
	assert.match(result, /Imported 36 package exports successfully/);
	passed(`runtime-only: 36 exports runtime-import under the ${condition} condition (Node shims)`);
}

// Components without the required runtime peer fail at installation.
const missing = await install(
	'components-missing-runtime',
	{ [componentName]: `file:${packs[componentName]}` },
	{ expected: false }
);
assert.match(missing.log, /fast-element/);
passed('components without @lushly-dev/fast-element: strict peer installation rejects');

// Components with the runtime: bundler types, assets, closure.
const components = await install('components', {
	[runtimeName]: `file:${packs[runtimeName]}`,
	[componentName]: `file:${packs[componentName]}`,
});
await registry.close();
assert.equal(installed(components.root).length, 2, 'only the FAST-AF family is installed');
assert(!installed(components.root).some((entry) => forbidden.test(entry.replace('+', '/'))));
await writeFile(
	join(components.root, 'consumer.ts'),
	[
		`import * as components from ${JSON.stringify(componentName)};`,
		`import * as runtime from ${JSON.stringify(runtimeName)};`,
		`import { VioletButton, violetButtonDefinition } from ${JSON.stringify(`${componentName}/button`)};`,
		`import { defineVioletButton } from ${JSON.stringify(`${componentName}/button/define`)};`,
		`import { registerSystemCloseIcon } from ${JSON.stringify(`${componentName}/icons/system-close`)};`,
		`import { resolveVioletIcon } from ${JSON.stringify(`${componentName}/icon-registry`)};`,
		`import { VioletTheme, installVioletTheme } from ${JSON.stringify(`${componentName}/theme`)};`,
		'export const elements: typeof components = components;',
		'export const fast: typeof runtime = runtime;',
		'export const button: typeof VioletButton = VioletButton;',
		'export const buttonTag: string = violetButtonDefinition.name;',
		'export const define: (registry?: CustomElementRegistry) => Promise<void> = defineVioletButton;',
		'export const icons = [registerSystemCloseIcon, resolveVioletIcon] as const;',
		'export const theme = [VioletTheme, installVioletTheme] as const;',
		'',
	].join('\n')
);
await typecheck(components.root, 'bundler');
passed(
	'components: root, element, define, icon and theme subpaths type-check in strict bundler mode'
);
const resolveFrom = createRequire(join(components.root, 'package.json'));
const assets = {};
for (const asset of [
	'custom-elements.json',
	'state-contracts.json',
	'tokens/interface.json',
	'tokens/raw-palette.proposal.jsonc',
	'tokens/violet-theme.export.json',
	'pack/data/violet-elements/library.json',
	'package.json',
]) {
	const bytes = await readFile(resolveFrom.resolve(`${componentName}/${asset}`));
	assert(bytes.length > 0, asset);
	assets[asset] = createHash('sha256').update(bytes).digest('hex');
}
const cem = JSON.parse(
	await readFile(resolveFrom.resolve(`${componentName}/custom-elements.json`))
);
assert.equal(cem.schemaVersion, '1.0.0');
const declared = cem.modules.flatMap((module) =>
	(module.declarations ?? []).filter((item) => item.customElement && item.tagName)
);
assert(declared.length > 0);
// The token interface a product checks its own theme set against (findVioletThemeSetGaps).
const tokenInterface = JSON.parse(
	await readFile(resolveFrom.resolve(`${componentName}/tokens/interface.json`), 'utf8')
);
assert(Number.isInteger(tokenInterface.contractVersion), 'interface.json has a contractVersion');
assert.equal(
	tokenInterface.cssPrefix,
	'violet',
	'interface.json names its properties under cssPrefix'
);
assert.deepEqual(tokenInterface.tokens['font.family.body'], {
	property: '--violet-font-family-body',
	type: 'fontFamily',
});
const stateContracts = JSON.parse(
	await readFile(resolveFrom.resolve(`${componentName}/state-contracts.json`), 'utf8')
);
assert.equal(stateContracts.version, 1, 'state-contracts.json has version 1');
assert.equal(stateContracts.library, 'violet-elements', 'state-contracts.json names library');
assert(
	Object.keys(stateContracts.components ?? {}).length > 0,
	'state-contracts.json declares component contracts'
);
passed(
	`components: manifest, state-contracts.json (${Object.keys(stateContracts.components).length} components), package.json, 3 token assets and the pack catalog resolve (${declared.length} tags)`
);

// Vite treats port 0 as its default 5173, which other local suites use; reserve a free port.
const freePort = () =>
	new Promise((done, reject) => {
		const probe = createNetServer();
		probe.once('error', reject);
		probe.listen(0, '127.0.0.1', () => {
			const { port } = probe.address();
			probe.close(() => done(port));
		});
	});
let browser = { status: 'not-run' };
if (browserName !== 'none') {
	const tools = createRequire(join(repository, componentSource, 'package.json'));
	const { build: viteBuild, createServer } = await import(
		pathToFileURL(tools.resolve('vite')).href
	);
	const playwright = (await import(pathToFileURL(tools.resolve('playwright')).href)).default;
	await writeFile(
		join(components.root, 'index.html'),
		'<!doctype html><html><body><script type="module" src="/browser.ts"></script></body></html>\n'
	);
	await writeFile(
		join(components.root, 'browser.ts'),
		[
			`import * as components from ${JSON.stringify(componentName)};`,
			`import cem from ${JSON.stringify(`${componentName}/custom-elements.json`)};`,
			'(globalThis as Record<string, unknown>).__consumer = { components, cem };',
			'',
		].join('\n')
	);
	// Single-file bundle regression (#2072): pre-existing <violet-theme> in the DOM upgrades
	// synchronously during the first awaited FASTElement.define while a second element registration
	// runs before the inlined violet-theme-builtin module finishes initializing.
	await writeFile(
		join(components.root, 'single-file-entry.js'),
		[
			`import ${JSON.stringify(`${componentName}/theme/define`)};`,
			`import ${JSON.stringify(`${componentName}/text/define`)};`,
			'globalThis.__singleFileReady = true;',
			'',
		].join('\n')
	);
	await viteBuild({
		root: components.root,
		configFile: false,
		logLevel: 'silent',
		build: {
			outDir: 'single-file-dist',
			emptyOutDir: true,
			minify: false,
			rollupOptions: {
				input: join(components.root, 'single-file-entry.js'),
				output: {
					format: 'es',
					codeSplitting: false,
					entryFileNames: 'bundle.js',
				},
			},
		},
	});
	// One import, one element (#1785): each entry is bundled alone from the packed tarball, and the
	// bundle holds, and registers, exactly the elements named here.
	const isolation = {
		'button-define': {
			source: `import ${JSON.stringify(`${componentName}/button/define`)};`,
			tags: ['violet-button'],
		},
		'alert-define': {
			source: `import ${JSON.stringify(`${componentName}/alert/define`)};`,
			tags: ['violet-alert', 'violet-button', 'violet-card', 'violet-icon', 'violet-icon-button'],
		},
		'button-class': {
			source: [
				`import { VioletButton } from ${JSON.stringify(`${componentName}/button`)};`,
				'globalThis.__isolationClass = VioletButton.name;',
			].join('\n'),
			tags: [],
		},
	};
	for (const [id, { source, tags }] of Object.entries(isolation)) {
		await writeFile(
			join(components.root, `${id}.js`),
			`${source}\nglobalThis.__isolationReady = true;\n`
		);
		await viteBuild({
			root: components.root,
			configFile: false,
			logLevel: 'silent',
			build: {
				outDir: `isolation-dist/${id}`,
				emptyOutDir: true,
				minify: false,
				rollupOptions: {
					input: join(components.root, `${id}.js`),
					output: { format: 'es', codeSplitting: false, entryFileNames: 'bundle.js' },
				},
			},
		});
		const bundle = await readFile(join(components.root, `isolation-dist/${id}/bundle.js`), 'utf8');
		const defined = [
			...new Set(
				[...bundle.matchAll(/\bname:\s*["'](violet-[a-z-]+)["']/g)].map((match) => match[1])
			),
		].sort();
		assert.deepEqual(
			defined,
			[...tags].sort(),
			`${id} bundles the definitions of ${defined.join(', ')}`
		);
		// The bundle, tree-shaken under `sideEffects`, and the entry served unbundled, which loads the
		// packed modules as they are: a class module that registered would show in the second.
		await writeFile(
			join(components.root, `${id}.bundled.html`),
			`<!doctype html><html><body><script type="module" src="/isolation-dist/${id}/bundle.js"></script></body></html>\n`
		);
		await writeFile(
			join(components.root, `${id}.unbundled.html`),
			`<!doctype html><html><body><script type="module" src="/${id}.js"></script></body></html>\n`
		);
	}
	await writeFile(
		join(components.root, 'single-file.html'),
		'<!doctype html><html><body><violet-theme preset="dark"><violet-text>Bundled</violet-text></violet-theme><script type="module" src="/single-file-dist/bundle.js"></script></body></html>\n'
	);
	const server = await createServer({
		root: components.root,
		configFile: false,
		logLevel: 'warn',
		server: { host: '127.0.0.1', port: await freePort(), strictPort: true },
		// The packages are ES modules, so serve them as they are. Discovering dependencies as the page
		// imports them let Vite optimize one late and reload the page under page.evaluate (#1247).
		optimizeDeps: { noDiscovery: true, include: [] },
	});
	await server.listen();
	const launched = await playwright[browserName].launch({ headless: true });
	try {
		const page = await launched.newPage();
		const errors = [];
		page.on('pageerror', (error) => errors.push(error.message));
		await page.goto(server.resolvedUrls.local[0]);
		await page.waitForFunction(() => '__consumer' in globalThis, null, { timeout: 30000 });
		const result = await page.evaluate(async () => {
			const { components, cem } = globalThis.__consumer;
			const items = cem.modules.flatMap((module) =>
				(module.declarations ?? []).filter((item) => item.customElement && item.tagName)
			);
			const frame = () => new Promise((done) => requestAnimationFrame(() => done()));
			const button = document.createElement('violet-button');
			button.textContent = 'Artifact consumer';
			const field = document.createElement('violet-text-field');
			field.setAttribute('value', 'consumer-value');
			const control = document.createElement('violet-segmented-control');
			control.innerHTML =
				'<violet-segment value="a" checked>A</violet-segment><violet-segment value="b">B</violet-segment>';
			document.body.append(button, field, control);
			await frame();
			await frame();
			control.querySelectorAll('violet-segment')[1].shadowRoot.querySelector('.button').click();
			await frame();
			const inner = button.shadowRoot?.querySelector('button');
			const slot = button.shadowRoot?.querySelector('slot:not([name])');
			return {
				exports: Object.keys(components).length,
				tags: items.length,
				unregistered: items.map((item) => item.tagName).filter((tag) => !customElements.get(tag)),
				unexported: items.map((item) => item.name).filter((name) => !(name in components)),
				buttonRendered: (inner?.getBoundingClientRect().width ?? 0) > 0,
				buttonSlotted: (slot?.assignedNodes() ?? []).some((node) =>
					node.textContent.includes('Artifact consumer')
				),
				field: field.value,
				selected: control.value,
			};
		});
		assert.deepEqual(errors, []);
		assert.deepEqual(result.unregistered, []);
		assert.deepEqual(result.unexported, []);
		assert(result.buttonRendered && result.buttonSlotted, 'button renders slotted text');
		assert.equal(result.field, 'consumer-value');
		assert.equal(result.selected, 'b');
		browser = { status: 'passed', name: browserName, version: launched.version(), ...result };
		passed(
			`components (${browserName} ${launched.version()}): ${result.tags} tags registered and exported, ${result.exports} root exports, render/value/selection`
		);

		const singleFilePage = await launched.newPage();
		const singleFileErrors = [];
		singleFilePage.on('pageerror', (error) => singleFileErrors.push(error.message));
		singleFilePage.on('console', (msg) => {
			if (msg.type() === 'error') singleFileErrors.push(msg.text());
		});
		await singleFilePage.goto(`${server.resolvedUrls.local[0]}single-file.html`);
		await singleFilePage.waitForFunction(
			() =>
				globalThis.__singleFileReady === true &&
				// The runtime adopts its theme sheet; it writes no style element.
				document.adoptedStyleSheets.some((sheet) =>
					[...sheet.cssRules].some((rule) => rule.cssText.includes('--violet-color-surface-page'))
				),
			null,
			{ timeout: 30000 }
		);
		const singleFileResult = await singleFilePage.evaluate(() => {
			const theme = document.querySelector('violet-theme');
			return {
				themeDefined: Boolean(customElements.get('violet-theme')),
				textDefined: Boolean(customElements.get('violet-text')),
				surfacePage: theme
					? getComputedStyle(theme).getPropertyValue('--violet-color-surface-page').trim()
					: '',
			};
		});
		const exportedTheme = JSON.parse(
			await readFile(
				resolveFrom.resolve(`${componentName}/tokens/violet-theme.export.json`),
				'utf8'
			)
		);
		const expectedDarkSurface = exportedTheme.presets.dark.find(
			(token) => token.id === 'color.surface.page'
		)?.value;
		assert(expectedDarkSurface, 'dark color.surface.page token exists in violet-theme.export.json');
		assert.deepEqual(singleFileErrors, []);
		assert.equal(singleFileResult.themeDefined, true);
		assert.equal(singleFileResult.textDefined, true);
		assert.equal(singleFileResult.surfacePage, expectedDarkSurface);
		await singleFilePage.close();
		passed(
			`components (${browserName}): single-file bundle upgrades pre-existing violet-theme without TDZ`
		);

		for (const [id, { tags }] of Object.entries(isolation).flatMap(([name, entry]) =>
			['bundled', 'unbundled'].map((form) => [`${name}.${form}`, entry])
		)) {
			const isolationPage = await launched.newPage();
			const isolationErrors = [];
			isolationPage.on('pageerror', (error) => isolationErrors.push(error.message));
			await isolationPage.goto(`${server.resolvedUrls.local[0]}${id}.html`);
			await isolationPage.waitForFunction(() => globalThis.__isolationReady === true, null, {
				timeout: 30000,
			});
			const registered = await isolationPage.evaluate(
				(all) => ({
					tags: all.filter((tag) => customElements.get(tag) !== undefined).sort(),
					className: globalThis.__isolationClass ?? null,
				}),
				declared.map((item) => item.tagName)
			);
			assert.deepEqual(isolationErrors, [], `${id} page errors`);
			assert.deepEqual(
				registered.tags,
				[...tags].sort(),
				`${id} registers ${registered.tags.join(', ')}`
			);
			if (id.startsWith('button-class.')) assert.equal(registered.className, 'VioletButton');
			await isolationPage.close();
		}
		passed(
			`components (${browserName}): bundled and unbundled, button/define registers only violet-button, alert/define alert and its 4 elements, the button class none`
		);
	} finally {
		await launched.close();
		await server.close();
	}
}

const receipt = {
	repository: execFileSync('git', ['rev-parse', 'HEAD'], {
		cwd: repository,
		encoding: 'utf8',
	}).trim(),
	node: process.version,
	artifacts: Object.fromEntries(
		await Promise.all(
			Object.entries(packs).map(async ([name, path]) => [
				name,
				createHash('sha256')
					.update(await readFile(path))
					.digest('hex'),
			])
		)
	),
	assets,
	browser,
	checks,
};
await writeFile(join(output, 'receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`);
console.log(`${checks.length} checks passed; receipt ${join(output, 'receipt.json')}`);
