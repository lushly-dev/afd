/**
 * A build's module record: every source file a build put into its output, so the desktop's third-party notices
 * (`@lushly-dev/loam-desktop`'s `build:notices`, #2808) cover exactly the packages the app ships, and a SHA-256 of
 * each output file, so the notices refuse a record that no longer describes the build beside it (#3064).
 *
 * The records' writer: the renderer frame's (`build-frame.mjs` here), the copilot frame's
 * (`@lushly-dev/loam-copilot`'s `build-frame.mjs`) and, through `recordModules`, the shell's
 * (`@lushly-dev/loam-web`'s `vite.config.ts`). It lives here, the lowest of the three packages, because a build-time
 * import may run from a host or kernel package down to a contract but not back up (`architecture.json`'s loam rules).
 * `readModuleRecord` (`desktop/scripts/notices.mjs`) reads it back.
 *
 * Each chunk's `moduleIds` and each asset's `originalFileNames` (a font, the scoped-registry polyfill), with
 * slashes forward and any query dropped. Rolldown's and Vite's virtual modules (`\0rolldown/runtime.js`,
 * `\0vite/preload-helper.js`) stay as they are: the notices name their packages.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/** The sorted, unique source files of a build's outputs, as `moduleIds` and `originalFileNames` give them. */
export function bundleModules(outputs, root) {
	const ids = new Set();
	const add = (id) => {
		const bare = id.split('?')[0];
		const path = bare.startsWith('\0') || isAbsolute(bare) ? bare : resolve(root, bare);
		ids.add(path.replaceAll('\\', '/'));
	};
	for (const item of outputs) {
		if (item.type === 'chunk') for (const id of item.moduleIds) add(id);
		else for (const name of item.originalFileNames ?? []) add(name);
	}
	return [...ids].sort();
}

/** `path` relative to `base`, with forward slashes; a virtual module (`\0...`) as it is. */
export function relativeTo(base, path) {
	if (path.startsWith('\0')) return path;
	return relative(base, path).split(sep).join('/');
}

/** The SHA-256 of a file's bytes, in hex. */
export function fileDigest(file) {
	return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/**
 * Writes `{ resolveFrom, modules, outputs }` to `file`: `resolveFrom` is the package that ran the build, `outputs`
 * maps each built file (already written) to its SHA-256. Every path is written relative to the record's own
 * folder, so the record names no machine's paths (the portability gate reads it) and `readModuleRecord` resolves
 * them back.
 */
export function writeModuleRecord(file, resolveFrom, modules, outputs) {
	const base = dirname(resolve(file));
	mkdirSync(base, { recursive: true });
	const record = {
		resolveFrom: relativeTo(base, resolve(resolveFrom)),
		modules: modules.map((id) => relativeTo(base, id)),
		outputs: Object.fromEntries(
			outputs
				.map((path) => [relativeTo(base, resolve(path)), fileDigest(path)])
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		),
	};
	writeFileSync(file, `${JSON.stringify(record, null, '\t')}\n`);
}

/** A Vite plugin that writes the shell's record once its output is on disk; it changes no output. */
export function recordModules(file, root) {
	return {
		name: 'loam-module-record',
		apply: 'build',
		writeBundle(options, bundle) {
			const dir = resolve(root, options.dir ?? 'dist');
			writeModuleRecord(
				file,
				root,
				bundleModules(Object.values(bundle), root),
				Object.keys(bundle).map((name) => join(dir, name))
			);
		},
	};
}
