/**
 * Builds `@lushly-dev/loam-host` into a private sibling staging directory and atomically swaps it
 * into `dist/` (matching Loam's #4766 directory-swap helper so overlapping builds never delete
 * files under each other or leave `dist/` half-written):
 *
 * 1. Runs `tsc --outDir <staging>` to emit JS, declarations, source maps, and `testing/**`.
 * 2. Runs a multi-entry Rolldown bundle over the production entry points inside `<staging>`,
 *    folding the local-mode startup graph (`@lushly-dev/loam-deployment`,
 *    `@lushly-dev/loam-manifest` excluding `/server`, `@lushly-dev/afd-server/define`,
 *    `@lushly-dev/afd-core/commands`, `@lushly-dev/afd-core/result`, `ajv`, `fast-deep-equal`,
 *    `zod`, `hono`, `@hono/node-server`, `smol-toml`, and host internals) into shared ESM chunks
 *    with source maps directly in `<staging>/`, dropping Zod's 63 unused non-English locale modules
 *    from both `dist/dev.js` and `dist/cli.js`.
 * 3. Verifies every external import across all emitted chunks is declared in `package.json`'s
 *    `dependencies` (never a `devDependency`-only leak that breaks `Containerfile`'s
 *    `pnpm deploy --prod`).
 * 4. Swaps `<staging>` into `dist/`.
 *
 * Invariants preserved:
 * - Lazy dynamic imports (`./provider.js`, `./mcp.js`, `./bootstrap.js`, `./copilot-module.js`,
 *   `./discovery.js`, `./doctor.js`, `./health.js`, `./app-check.js`) remain separate entry chunks.
 * - Shared chunks live directly in `dist/` (`_chunk-*.js`) so `import.meta.url` relative paths
 *   (`../../web/dist` in `dev.ts`, `../package.json` in `mcp.ts`) resolve identically everywhere.
 * - `@lushly-dev/loam-manifest/server` stays external so its lazy `import('tldts')` resolves from
 *   `@lushly-dev/loam-manifest`'s own `node_modules` under strict pnpm layouts and `pnpm deploy`.
 * - `dist/testing/**` is left untouched for `Containerfile`'s `rm -rf /out/dist/testing` and its
 *   relative `new URL('./dev-child.js', import.meta.url)` lookup.
 */

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DIST_DIR = join(PACKAGE_ROOT, 'dist');

const ENTRIES = [
	'index',
	'cli',
	'dev',
	'dev-files',
	'acl',
	'provider',
	'mcp',
	'bootstrap',
	'copilot-module',
	'discovery',
	'doctor',
	'health',
	'app-check',
];

const BUNDLED_PACKAGES = new Set([
	'@lushly-dev/loam-deployment',
	'@lushly-dev/loam-manifest',
	'@hono/node-server',
	'ajv',
	'fast-deep-equal',
	'hono',
	'smol-toml',
	'zod',
]);

// Narrow subpaths bundled so `dist/cli.js` also tree-shakes Zod locales without bundling full
// `@lushly-dev/afd-server` (MCP SDK) or `@lushly-dev/afd-core`.
const BUNDLED_SUBPATHS = new Set([
	'@lushly-dev/afd-server/define',
	'@lushly-dev/afd-core/commands',
	'@lushly-dev/afd-core/result',
]);

const TAKEN = new Set(['ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES', 'EBUSY']);
const SWAP_ATTEMPTS = 20;

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

export function packageNameOf(specifier) {
	if (specifier.startsWith('@')) {
		const parts = specifier.split('/');
		return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
	}
	return specifier.split('/', 1)[0] ?? specifier;
}

export function isExternal(id) {
	if (id.startsWith('.') || id.startsWith('/') || isAbsolute(id) || id.startsWith('\0')) {
		return false;
	}
	if (id.startsWith('node:')) return true;
	// Keep `/server` external so its lazy `import('tldts')` resolves inside loam-manifest.
	if (id === '@lushly-dev/loam-manifest/server') return true;
	if (BUNDLED_SUBPATHS.has(id)) return false;
	return !BUNDLED_PACKAGES.has(packageNameOf(id));
}

/**
 * Fails the build if any emitted ESM chunk imports a bare specifier whose package is absent from
 * `@lushly-dev/loam-host`'s declared production `dependencies` (which would crash `pnpm deploy --prod`).
 */
export function assertExternalImportsDeclared(outputs, declaredDependencies) {
	const allowed = new Set(declaredDependencies);
	const emittedChunks = new Set(
		outputs.filter((item) => item.type === 'chunk').map((item) => item.fileName)
	);
	const violations = [];
	for (const item of outputs) {
		if (item.type !== 'chunk') continue;
		const specifiers = [...(item.imports ?? []), ...(item.dynamicImports ?? [])];
		for (const specifier of specifiers) {
			if (
				emittedChunks.has(specifier) ||
				specifier.startsWith('.') ||
				specifier.startsWith('/') ||
				specifier.startsWith('node:')
			) {
				continue;
			}
			const pkg = packageNameOf(specifier);
			if (!allowed.has(pkg)) {
				violations.push(`${item.fileName} -> ${specifier} (package "${pkg}" not in dependencies)`);
			}
		}
	}
	if (violations.length > 0) {
		throw new Error(
			`Bundled host chunks import undeclared production dependencies:\n  - ${violations.join('\n  - ')}`
		);
	}
}

async function buildInto(out, write) {
	const staging = join(dirname(out), `.${basename(out)}-${process.pid}-${randomUUID()}`);
	await mkdir(staging, { recursive: true });
	try {
		await write(staging);
		for (let attempt = 1; ; attempt++) {
			const old = `${staging}-old-${attempt}`;
			try {
				await rename(out, old).catch((error) => {
					if (error?.code !== 'ENOENT') throw error;
				});
				await rename(staging, out);
				return;
			} catch (error) {
				if (!TAKEN.has(error?.code) || attempt >= SWAP_ATTEMPTS) throw error;
				await pause(attempt * 10);
			} finally {
				await rm(old, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(
					() => {}
				);
			}
		}
	} finally {
		await rm(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(
			() => {}
		);
	}
}

export async function buildHost() {
	const manifest = JSON.parse(await readFile(join(PACKAGE_ROOT, 'package.json'), 'utf8'));
	const declaredDependencies = Object.keys(manifest.dependencies ?? {});

	// Resolve tsc and rolldown through loam-host's declared devDependencies (`typescript`, `vitest`).
	const requireFromHost = createRequire(join(PACKAGE_ROOT, 'package.json'));
	const tscBin = join(dirname(requireFromHost.resolve('typescript/package.json')), 'bin/tsc');
	const requireFromVitest = createRequire(requireFromHost.resolve('vitest/package.json'));
	const requireFromVite = createRequire(requireFromVitest.resolve('vite/package.json'));
	const { rolldown } = await import(pathToFileURL(requireFromVite.resolve('rolldown')).href);

	await buildInto(DIST_DIR, async (staging) => {
		execFileSync(process.execPath, [tscBin, '--outDir', staging], {
			cwd: PACKAGE_ROOT,
			stdio: 'inherit',
		});

		const input = Object.fromEntries(
			ENTRIES.map((name) => [name, join(PACKAGE_ROOT, 'src', `${name}.ts`)])
		);
		// Keep bundleDir at the same directory depth as `dist/` so relative sourceMap paths (`../src/*.ts`) match `dist/`.
		const bundleDir = `${staging}-bundle`;
		await mkdir(bundleDir, { recursive: true });

		try {
			const bundle = await rolldown({
				input,
				cwd: PACKAGE_ROOT,
				platform: 'node',
				external: isExternal,
				preserveEntrySignatures: 'strict',
				onwarn(warning, defaultHandler) {
					if (warning.code === 'CIRCULAR_DEPENDENCY') return;
					defaultHandler(warning);
				},
			});
			let writeResult;
			try {
				writeResult = await bundle.write({
					dir: bundleDir,
					format: 'esm',
					entryFileNames: '[name].js',
					chunkFileNames: '_chunk-[name]-[hash].js',
					sourcemap: true,
				});
			} finally {
				await bundle.close();
			}

			assertExternalImportsDeclared(writeResult.output, declaredDependencies);

			// Replace compiled top-level and `relay/` JS/maps with the bundled output while keeping
			// `.d.ts`, `.d.ts.map`, and `testing/**` untouched.
			for (const entry of await readdir(staging, { withFileTypes: true })) {
				if (entry.isDirectory()) {
					if (entry.name === 'relay') {
						for (const nested of await readdir(join(staging, 'relay'))) {
							if (nested.endsWith('.js') || nested.endsWith('.js.map')) {
								await rm(join(staging, 'relay', nested), { force: true });
							}
						}
					}
					continue;
				}
				if (entry.name.endsWith('.js') || entry.name.endsWith('.js.map')) {
					await rm(join(staging, entry.name), { force: true });
				}
			}

			for (const file of await readdir(bundleDir)) {
				await copyFile(join(bundleDir, file), join(staging, file));
			}
		} finally {
			await rm(bundleDir, { recursive: true, force: true });
		}
	});
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	await buildHost();
}
