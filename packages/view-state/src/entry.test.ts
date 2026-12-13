/**
 * @fileoverview The package entry points load no MCP transport.
 *
 * Bundles `@lushly-dev/afd-view-state`, `/commands`, `/controls` and
 * `/controls/commands` with esbuild for the browser. The commands take their
 * definitions from `@lushly-dev/afd-server/define`, so no entry reaches the MCP
 * SDK, `node:http` or any other Node.js builtin. The view-state entries and the
 * Controls entries load none of each other's modules.
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as commandsEntry from './commands.js';
import * as controlCommandsEntry from './controls/commands.js';
import * as controlsEntry from './controls/index.js';
import * as root from './index.js';

// ─── Minimal esbuild API surface used here ───────────────────────────────────

interface EsbuildMessage {
	text: string;
}

interface EsbuildPluginBuild {
	onResolve(
		options: { filter: RegExp },
		callback: (args: { path: string }) => { path?: string; errors?: EsbuildMessage[] }
	): void;
}

interface EsbuildResult {
	errors: EsbuildMessage[];
	metafile?: { inputs: Record<string, unknown> };
}

interface EsbuildApi {
	build(options: Record<string, unknown>): Promise<EsbuildResult>;
}

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE_NAME = '@lushly-dev/afd-view-state';

const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as {
	exports: Record<string, { types: string; import: string }>;
};

/** esbuild comes with vite (vitest) and tsx; resolve it from vitest's real location. */
async function loadEsbuild(): Promise<EsbuildApi> {
	const require = createRequire(import.meta.url);
	for (const base of [import.meta.url, require.resolve('vitest/package.json')]) {
		try {
			const entry = createRequire(base).resolve('esbuild');
			return (await import(pathToFileURL(entry).href)) as EsbuildApi;
		} catch {
			// Try the next base.
		}
	}
	throw new Error(
		'esbuild is not resolvable. It normally comes with vite and tsx; add it as a devDependency.'
	);
}

/** Resolve this package's own subpaths through `exports`, to the TypeScript source. */
const selfReference = {
	name: 'afd-view-state-self-reference',
	setup(build: EsbuildPluginBuild) {
		build.onResolve({ filter: /^@lushly-dev\/afd-view-state(\/.*)?$/ }, (args) => {
			const subpath = `.${args.path.slice(PACKAGE_NAME.length)}`;
			const target = manifest.exports[subpath]?.import;
			if (!target) {
				return { errors: [{ text: `package.json has no "${subpath}" export` }] };
			}
			const source = target.replace(/^\.\/dist\//, './src/').replace(/\.js$/, '.ts');
			return { path: join(packageRoot, source) };
		});
	},
};

async function browserBundleInputs(specifier: string): Promise<string[]> {
	const esbuild = await loadEsbuild();
	const result = await esbuild.build({
		stdin: {
			contents: `export * from '${specifier}';`,
			resolveDir: packageRoot,
			sourcefile: 'browser-entry.js',
		},
		bundle: true,
		platform: 'browser',
		format: 'esm',
		write: false,
		metafile: true,
		logLevel: 'silent',
		plugins: [selfReference],
	});
	expect(result.errors).toEqual([]);
	return Object.keys(result.metafile?.inputs ?? {});
}

/** The modules of this package an entry's bundle holds. */
function ownModules(inputs: string[]): string[] {
	return inputs.filter((input) => input.startsWith('src/')).sort();
}

/**
 * Modules that belong to the MCP transport or to Node.js. Workspace inputs
 * appear as `../server/dist/...`; installed ones as `.../afd-server/dist/...`.
 */
const TRANSPORT =
	/modelcontextprotocol|^node:|server\/dist\/(index|server|http-handler)\.js|core\/dist\/(index|platform)\.js|core\/dist\/connectors\//;

describe('package entry points', () => {
	it('declares ./commands next to the root with the same conditions', () => {
		expect(manifest.exports['./commands']).toEqual({
			types: './dist/commands.d.ts',
			import: './dist/commands.js',
		});
	});

	it('exports the command factory only from ./commands', () => {
		expect(root).not.toHaveProperty('createViewStateCommands');
		expect(commandsEntry.createViewStateCommands).toBeTypeOf('function');
	});

	it('bundles the root entry for the browser without the MCP transport', async () => {
		const inputs = await browserBundleInputs(PACKAGE_NAME);

		expect(inputs.some((input) => input.endsWith('src/registry.ts'))).toBe(true);
		expect(inputs.filter((input) => TRANSPORT.test(input))).toEqual([]);
	});

	it('bundles the commands entry for the browser without the MCP transport', async () => {
		const inputs = await browserBundleInputs(`${PACKAGE_NAME}/commands`);

		expect(inputs.some((input) => input.endsWith('server/dist/define.js'))).toBe(true);
		expect(inputs.filter((input) => TRANSPORT.test(input))).toEqual([]);
	});

	it('declares ./controls and ./controls/commands with the same conditions', () => {
		expect(manifest.exports['./controls']).toEqual({
			types: './dist/controls/index.d.ts',
			import: './dist/controls/index.js',
		});
		expect(manifest.exports['./controls/commands']).toEqual({
			types: './dist/controls/commands.d.ts',
			import: './dist/controls/commands.js',
		});
	});

	it('exports the control registry and binders from ./controls and its factory only from ./controls/commands', () => {
		expect(controlsEntry.ControlRegistry).toBeTypeOf('function');
		expect(controlsEntry.bindControl).toBeTypeOf('function');
		expect(controlsEntry.bindControls).toBeTypeOf('function');
		expect(controlsEntry.parseControlContracts).toBeTypeOf('function');
		expect(controlsEntry.isStateContractsDocument).toBeTypeOf('function');
		expect(controlsEntry).not.toHaveProperty('createControlCommands');
		expect(controlsEntry).not.toHaveProperty('bindViewState');
		expect(controlCommandsEntry.createControlCommands).toBeTypeOf('function');
		expect(root.bindViewState).toBeTypeOf('function');
		expect(root).not.toHaveProperty('ControlRegistry');
		expect(root).not.toHaveProperty('bindControl');
		expect(root).not.toHaveProperty('bindControls');
		expect(commandsEntry).not.toHaveProperty('createControlCommands');
	});

	it('bundles ./controls for the browser with no command definition and no MCP transport', async () => {
		const inputs = await browserBundleInputs(`${PACKAGE_NAME}/controls`);

		expect(ownModules(inputs)).toEqual([
			'src/controls/bind.ts',
			'src/controls/contracts.ts',
			'src/controls/dom.ts',
			'src/controls/index.ts',
			'src/controls/registry.ts',
			'src/controls/values.ts',
			'src/element-binding.ts',
		]);
		expect(inputs.filter((input) => /server\/dist\//.test(input))).toEqual([]);
		expect(inputs.filter((input) => TRANSPORT.test(input))).toEqual([]);
	});

	it('bundles ./controls/commands for the browser without the MCP transport', async () => {
		const inputs = await browserBundleInputs(`${PACKAGE_NAME}/controls/commands`);

		expect(inputs.some((input) => input.endsWith('server/dist/define.js'))).toBe(true);
		expect(ownModules(inputs)).toEqual([
			'src/controls/commands.ts',
			'src/controls/registry.ts',
			'src/controls/schemas.ts',
			'src/controls/values.ts',
		]);
		expect(inputs.filter((input) => TRANSPORT.test(input))).toEqual([]);
	});

	it('keeps the root entry and ./commands free of Controls modules', async () => {
		const rootInputs = await browserBundleInputs(PACKAGE_NAME);
		const commandsInputs = await browserBundleInputs(`${PACKAGE_NAME}/commands`);

		expect(ownModules(rootInputs)).toEqual([
			'src/bind.ts',
			'src/element-binding.ts',
			'src/index.ts',
			'src/persistence.ts',
			'src/registry.ts',
		]);
		expect(ownModules(commandsInputs)).toEqual(['src/commands.ts']);
	});
});
