#!/usr/bin/env node
/**
 * Refuses changeable module-level state in shipped Loam apps (view and native, #6110).
 *
 * Shipped Loam apps share one JS module (native) or one handler frame (view) across every project
 * and the workspace, while the kernel scopes `context.store`, documents and calls per project.
 * Any mutable state held at module level can leak values from one project into another.
 *
 * Allowed exceptions live in `scripts/policy/loam-app-state.json` (each with a reason explaining
 * why it holds no cross-project data or how it is kept apart per project). Stale allowlist entries
 * fail loudly once the exempted binding is removed or made immutable.
 *
 * Usage:
 *   node scripts/check-loam-app-state.mjs [--allowlist <path>]
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseToml } from 'smol-toml';
import { analyzeModuleState, VALID_KINDS } from './check-loam-app-state-ast.mjs';

export { analyzeModuleState, VALID_KINDS };

export const APP_ROOTS = Object.freeze(['endpoints/loam/apps', 'endpoints/loam/plugins']);
export const DEFAULT_ALLOWLIST = 'scripts/policy/loam-app-state.json';

/** Directories skipped when walking app roots for `loam-app.toml` / `manifests/*.toml`. */
const MANIFEST_SKIP_DIRS = new Set([
	'node_modules',
	'dist',
	'build',
	'target',
	'coverage',
	'test',
	'tests',
	'fixtures',
	'specimens',
	'templates',
	'engine',
	'.git',
]);

/** Directories skipped inside `<app>/src` (never skips legitimate app source folders like `src/engine`). */
const SRC_SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', 'test', 'tests', '.git']);

const SOURCE_EXT_RE = /\.(?:[cm]?[jt]sx?)$/;
const DECL_FILE_RE = /\.d\.[cm]?ts$/;
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

const slash = (p) => p.replaceAll('\\', '/');

function walkManifestFiles(repoRoot, currentRel, out) {
	const dirPath = join(repoRoot, currentRel);
	if (!existsSync(dirPath)) return;
	for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
		const rel = `${currentRel}/${entry.name}`;
		if (entry.isDirectory()) {
			if (MANIFEST_SKIP_DIRS.has(entry.name)) continue;
			if (entry.name === 'manifests') {
				const manifestsDir = join(repoRoot, rel);
				for (const mf of readdirSync(manifestsDir, { withFileTypes: true })) {
					if (mf.isFile() && mf.name.endsWith('.toml')) {
						out.push({ appDir: currentRel, manifest: `${rel}/${mf.name}` });
					}
				}
				continue;
			}
			walkManifestFiles(repoRoot, rel, out);
		} else if (entry.isFile() && entry.name === 'loam-app.toml') {
			out.push({ appDir: currentRel, manifest: rel });
		}
	}
}

function manifestsFromFileList(files, appRoots) {
	const prefixes = appRoots.map((rootRel) => `${slash(rootRel)}/`);
	const hits = [];
	for (const raw of files) {
		const rel = slash(raw);
		if (!prefixes.some((prefix) => rel.startsWith(prefix))) continue;
		const parts = rel.split('/');
		if (parts.some((part) => MANIFEST_SKIP_DIRS.has(part))) continue;
		const last = parts[parts.length - 1];
		if (last === 'loam-app.toml') {
			hits.push({ appDir: parts.slice(0, -1).join('/'), manifest: rel });
		} else if (
			parts.length >= 3 &&
			parts[parts.length - 2] === 'manifests' &&
			last.endsWith('.toml')
		) {
			hits.push({ appDir: parts.slice(0, -2).join('/'), manifest: rel });
		}
	}
	return hits;
}

/**
 * Discovers every shipped view or native Loam app under `appRoots` by parsing its `loam-app.toml`
 * or `manifests/*.toml`. Mounted apps have no in-process JS/TS module and are skipped.
 */
export function discoverShippedApps(repoRoot, appRoots = APP_ROOTS, options = {}) {
	const readText = options.readText ?? ((rel) => readFileSync(join(repoRoot, rel), 'utf8'));
	const manifestHits = options.repoFiles ? manifestsFromFileList(options.repoFiles, appRoots) : [];
	if (!options.repoFiles) {
		for (const rootRel of appRoots) {
			walkManifestFiles(repoRoot, slash(rootRel), manifestHits);
		}
	}
	const byDir = new Map();
	const errors = [];
	for (const hit of manifestHits.sort((a, b) => a.manifest.localeCompare(b.manifest))) {
		let parsed;
		try {
			parsed = parseToml(readText(hit.manifest));
		} catch (cause) {
			errors.push(`${hit.manifest}: invalid TOML (${cause.message})`);
			continue;
		}
		const kind = parsed?.plugin?.kind;
		if (kind === 'mounted') continue;
		if (kind !== 'native' && kind !== 'view') {
			errors.push(`${hit.manifest}: unexpected plugin.kind "${String(kind)}"`);
			continue;
		}
		let entry = byDir.get(hit.appDir);
		if (!entry) {
			entry = { dir: hit.appDir, kinds: new Set(), manifests: [] };
			byDir.set(hit.appDir, entry);
		}
		entry.kinds.add(kind);
		entry.manifests.push(hit.manifest);
	}
	const apps = [...byDir.values()]
		.map((entry) => ({
			dir: entry.dir,
			kinds: [...entry.kinds].sort(),
			manifests: entry.manifests.sort(),
		}))
		.sort((a, b) => a.dir.localeCompare(b.dir));
	return { apps, errors };
}

function walkAppSources(repoRoot, currentRel, out) {
	const dirPath = join(repoRoot, currentRel);
	if (!existsSync(dirPath)) return;
	for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
		const rel = `${currentRel}/${entry.name}`;
		if (entry.isDirectory()) {
			if (SRC_SKIP_DIRS.has(entry.name)) continue;
			walkAppSources(repoRoot, rel, out);
		} else if (
			entry.isFile() &&
			SOURCE_EXT_RE.test(entry.name) &&
			!DECL_FILE_RE.test(entry.name) &&
			!TEST_FILE_RE.test(entry.name)
		) {
			out.push(rel);
		}
	}
}

function sourcesFromFileList(files, srcRel) {
	const prefix = `${srcRel}/`;
	const out = [];
	for (const raw of files) {
		const rel = slash(raw);
		if (!rel.startsWith(prefix)) continue;
		const subParts = rel.slice(prefix.length).split('/');
		if (subParts.slice(0, -1).some((part) => SRC_SKIP_DIRS.has(part))) continue;
		const name = subParts[subParts.length - 1];
		if (SOURCE_EXT_RE.test(name) && !DECL_FILE_RE.test(name) && !TEST_FILE_RE.test(name)) {
			out.push(rel);
		}
	}
	return out;
}

function readAllowlist(repoRoot, allowlistPath, explicitAllowlist) {
	if (explicitAllowlist !== undefined) return { data: explicitAllowlist, errors: [] };
	const full = resolve(repoRoot, allowlistPath);
	if (!existsSync(full)) {
		return {
			data: null,
			errors: [`Missing allowlist file ${allowlistPath}`],
		};
	}
	try {
		return { data: JSON.parse(readFileSync(full, 'utf8')), errors: [] };
	} catch (cause) {
		return {
			data: null,
			errors: [`Invalid JSON in ${allowlistPath}: ${cause.message}`],
		};
	}
}

/**
 * Checks every shipped Loam app (view and native) for changeable module-level state against
 * `scripts/policy/loam-app-state.json`.
 */
export function checkLoamAppState(repoRoot, options = {}) {
	const allowlistPath = options.allowlistPath ?? DEFAULT_ALLOWLIST;
	const appRoots = options.appRoots ?? APP_ROOTS;
	const readText = options.readText ?? ((rel) => readFileSync(join(repoRoot, rel), 'utf8'));
	const getSourceFile = options.getSourceFile;
	const errors = [];

	const { apps, errors: discoveryErrors } = discoverShippedApps(repoRoot, appRoots, {
		repoFiles: options.repoFiles,
		readText,
	});
	errors.push(...discoveryErrors);
	if (apps.length === 0) {
		errors.push(`No shipped Loam apps (view or native) discovered under ${appRoots.join(', ')}`);
	}

	const loaded = readAllowlist(repoRoot, allowlistPath, options.allowlist);
	errors.push(...loaded.errors);

	const allowMap = new Map();
	const allowedEntries = Array.isArray(loaded.data?.allowed) ? loaded.data.allowed : null;
	if (loaded.data !== null && allowedEntries === null) {
		errors.push(`${allowlistPath}: "allowed" must be an array`);
	}
	for (const entry of allowedEntries ?? []) {
		const file = typeof entry?.file === 'string' ? slash(entry.file) : '';
		const name = typeof entry?.name === 'string' ? entry.name : '';
		const kind = typeof entry?.kind === 'string' ? entry.kind : '';
		const reason = typeof entry?.reason === 'string' ? entry.reason.trim() : '';
		if (!file || !name || !VALID_KINDS.has(kind)) {
			errors.push(
				`${allowlistPath}: invalid entry ${JSON.stringify(entry)} (requires file, name, and kind in ${[...VALID_KINDS].join(', ')})`
			);
			continue;
		}
		if (!reason) {
			errors.push(`${allowlistPath}: entry ${file} (${name}) must include a non-empty reason`);
			continue;
		}
		const key = `${file}::${name}::${kind}`;
		if (allowMap.has(key)) {
			errors.push(`${allowlistPath}: duplicate allowlist entry for ${file} (${name}, ${kind})`);
			continue;
		}
		allowMap.set(key, { file, name, kind, reason });
	}

	const usedAllowKeys = new Set();
	const findings = [];
	let checkedFiles = 0;

	for (const app of apps) {
		const srcRel = `${app.dir}/src`;
		const files = options.repoFiles ? sourcesFromFileList(options.repoFiles, srcRel) : [];
		if (!options.repoFiles) walkAppSources(repoRoot, srcRel, files);
		files.sort();
		if (files.length === 0) {
			errors.push(`${app.dir}: no source files found under ${srcRel}`);
			continue;
		}
		for (const rel of files) {
			checkedFiles += 1;
			const sourceFile = getSourceFile?.(rel);
			const text = sourceFile ? sourceFile.text : readText(rel);
			for (const finding of analyzeModuleState(rel, text, sourceFile)) {
				const record = { file: rel, ...finding };
				findings.push(record);
				const key = `${rel}::${finding.name}::${finding.kind}`;
				if (allowMap.has(key)) {
					usedAllowKeys.add(key);
				} else {
					errors.push(
						`${rel}:${finding.line}: [${finding.kind}] "${finding.name}" (${finding.detail}). Shipped Loam apps share one module across projects; keep state in context.store/documents or per-element instances, or document a per-project-safe exception in ${allowlistPath}.`
					);
				}
			}
		}
	}

	for (const [key, entry] of allowMap) {
		if (!usedAllowKeys.has(key)) {
			errors.push(
				`${allowlistPath}: stale allowlist entry for ${entry.file} (${entry.name}, ${entry.kind}); remove it`
			);
		}
	}

	return {
		errors,
		findings,
		checkedApps: apps.length,
		checkedFiles,
		allowedUsed: usedAllowKeys.size,
	};
}

export function run(argv, { root = process.cwd(), log = console.log, error = console.error } = {}) {
	let allowlistPath = DEFAULT_ALLOWLIST;
	for (let i = 0; i < argv.length; i += 1) {
		if (argv[i] === '--allowlist' && argv[i + 1]) {
			allowlistPath = argv[i + 1];
			i += 1;
		} else {
			error(`check-loam-app-state: unknown argument ${argv[i]}`);
			return 2;
		}
	}
	const result = checkLoamAppState(root, { allowlistPath });
	for (const message of result.errors) error(`✘ ${message}`);
	if (result.errors.length > 0) return 1;
	log(
		`✓ Shipped Loam app state: ${result.checkedFiles} source file(s) across ${result.checkedApps} app(s), ${result.allowedUsed} allowlisted`
	);
	return 0;
}

const entry = process.argv[1];
if (entry && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
	process.exitCode = run(process.argv.slice(2));
}
