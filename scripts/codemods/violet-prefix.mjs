#!/usr/bin/env node
/**
 * Moves hand-written reads and writes of Violet's semantic custom properties onto the prefixed
 * names of token interface version 4 (#1786, phase 4): `--color-surface-page` becomes
 * `--violet-color-surface-page`, the name `@lushly-dev/violet-runtime/property`'s
 * `tokenCustomProperty(id, 'violet')` gives and violet-core's CSS exporter writes with
 * `prefix: 'violet'`.
 *
 * Each scope of the plan below pairs paths with the ids whose names move there, so a name a scope
 * owns itself is left alone: the AFD site's own stylesheets (`site/css/`) and page HTML
 * (`site/fast-af/index.html`, `site/fast-af/review/`) use `--color-text-muted`, `--radius-control`,
 * `--shadow-well` and `--weight-*` from the site's own stylesheets, so those stay exempt there
 * while every other Violet interface property fails; the FAST-AF component theme files
 * (`site/fast-af/themes/`, `site/fast-af/afd-theme*.json`) and `site/js/fast-af-*.js` check all
 * interface ids.
 *  - `interface`: the ids of violet-elements' `tokens/interface.json`, the properties the
 *    components read.
 *  - `site`: `interface` minus `SITE_OWN_IDS`, for the site's own stylesheets under `site/css/`
 *    (`--weight-*` is outside `interface`, so it stays exempt alongside `SITE_OWN_IDS`).
 *  - `export`: the ids of `tokens/violet-theme.export.json`'s default preset, every property the
 *    generated theme sheet sets (the interface and the rest of Loam's component ids).
 *  - `loam`: the ids of Loam's contract (`endpoints/loam/packages/theme/contract/tokens.json`),
 *    shell and density among them.
 *
 * It is text, not syntax: a name appears in CSS files, `css` template literals, HTML, JSON,
 * Markdown and strings alike. A name is replaced only as a whole custom property name: the
 * character before `--` (unless it ends a `\t` or `\n` escape) and the one after the name may not
 * be a letter, digit, `_` or `-`, so
 * `--violet-color-x`, `--_color-x` and `--color-x-extra` are not touched. A line carrying
 * `violet-prefix: keep` is left as it is (the alias block's tests and migration notes name the old
 * properties on purpose). Generated files are not edited: their generators are run instead.
 * Running it again changes nothing.
 *
 * Usage: node scripts/codemods/violet-prefix.mjs [--check] [--root <path>]
 *   --check        report what would change and exit 1 if anything would, writing nothing.
 *   --root <path>  repository root to scan (defaults to this script's repository).
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const PREFIX = 'violet';
const KEEP = 'violet-prefix: keep';

const elements = 'foundations/fast-af/packages/violet-elements';

/**
 * Interface token ids whose unprefixed custom properties the AFD site's own stylesheets
 * (`site/css/tokens-m2.css`, `site/css/refined.css`) define for the site itself (#2451).
 * `--weight-*` lives only in `export`, not `interface`, so it is exempt in `site` and `interface`
 * scopes automatically.
 */
export const SITE_OWN_IDS = new Set(['color.text.muted', 'radius.control', 'shadow.well']);

function readIdSets(root) {
	const json = (path) => JSON.parse(readFileSync(join(root, path), 'utf8'));
	const interfaceIds = () => Object.keys(json(`${elements}/tokens/interface.json`).tokens);
	return {
		interface: interfaceIds,
		site: () => interfaceIds().filter((id) => !SITE_OWN_IDS.has(id)),
		export: () => {
			const themeExport = json(`${elements}/tokens/violet-theme.export.json`);
			return themeExport.presets.light.map((token) => token.id);
		},
		loam: () => Object.keys(json('endpoints/loam/packages/theme/contract/tokens.json').tokens),
	};
}

/** Paths (files or folders, from the repository root) and the id set whose names move in them. */
export const PLAN = [
	{
		ids: 'export',
		paths: [
			`${elements}/src`,
			`${elements}/scripts`,
			`${elements}/specimen`,
			`${elements}/README.md`,
			`${elements}/THEME_ROADMAP.md`,
			'endpoints/health-dashboard/index.html',
			'endpoints/health-dashboard/src',
			'endpoints/health-dashboard/test',
			'endpoints/health-dashboard/README.md',
			'packages/examples',
		],
	},
	{
		ids: 'loam',
		paths: [
			'endpoints/loam/packages',
			'endpoints/loam/apps',
			'endpoints/loam/plugins',
			'endpoints/loam/docs/design.md',
			'.claude/skills/loam-design',
		],
	},
	{
		ids: 'interface',
		paths: [
			'site/fast-af/themes',
			{ dir: 'site/fast-af', match: /^afd-theme(?:\.[^/]+)?\.json$/ },
			{ dir: 'site/js', match: /^fast-af-[^/]+\.js$/ },
		],
	},
	{
		ids: 'site',
		paths: ['site/css', 'site/fast-af/index.html', 'site/fast-af/review'],
	},
];

/** Never edited: history, build/cache output, and output a generator writes from moved sources. */
const SKIP_NAMES = new Set([
	'node_modules',
	'dist',
	'coverage',
	'.turbo',
	'.venv',
	'.vitest',
	'.specimen',
	'__pycache__',
	'.cache',
	'.vite',
	'target',
	'build',
	'test-results',
	'playwright-report',
	'vendor',
	'CHANGELOG.md',
	'generated',
]);
const SKIP_PATHS = new Set([
	// The naming rule and the alias block name the unprefixed form on purpose.
	`${elements}/src/theme/violet-theme-css.ts`,
	// History: what was true when it was written.
	'.claude/skills/loam-design/references/history.md',
	// Written by `theme:build` from Loam's tree.
	'endpoints/loam/packages/theme/loam-theme.css',
	'endpoints/loam/packages/theme/loam-theme.json',
	'endpoints/loam/packages/theme/contract',
]);
const TEXT = /\.(?:ts|mts|cts|tsx|js|mjs|cjs|css|html|md|json|jsonc|svg)$/;

function* walkFiles(root, path) {
	if (SKIP_PATHS.has(path)) return;
	const absolute = join(root, path);
	if (statSync(absolute).isDirectory()) {
		for (const entry of readdirSync(absolute).sort()) {
			if (!SKIP_NAMES.has(entry)) yield* walkFiles(root, `${path}/${entry}`);
		}
	} else if (TEXT.test(path) && !SKIP_NAMES.has(path.split('/').at(-1))) {
		yield path;
	}
}

function* walkEntry(root, entry) {
	if (typeof entry === 'string') {
		yield* walkFiles(root, entry);
		return;
	}
	const absoluteDir = join(root, entry.dir);
	for (const name of readdirSync(absoluteDir).sort()) {
		if (SKIP_NAMES.has(name) || !entry.match.test(name)) continue;
		const rel = `${entry.dir}/${name}`;
		if (SKIP_PATHS.has(rel)) continue;
		const full = join(root, rel);
		if (statSync(full).isFile()) yield rel;
	}
}

const kebab = (id) => id.replaceAll('.', '-');
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** One pattern per id set: the old names, longest first, as whole custom property names. */
export function patternFor(ids) {
	const names = [...new Set(ids.map(kebab))].sort((a, b) => b.length - a.length).map(escapeRegExp);
	if (names.length === 0) throw new Error('violet-prefix: token id set is empty');
	// A `\t` or `\n` escape in a string literal ends in a letter yet is a boundary.
	return new RegExp(
		`(?:(?<![A-Za-z0-9_-])|(?<=\\\\[nt]))--(${names.join('|')})(?![A-Za-z0-9_-])`,
		'g'
	);
}

/** `text` with every old name `pattern` matches prefixed, except on lines marked to keep. */
export function migrate(text, pattern) {
	let count = 0;
	const hits = [];
	const lines = text.split('\n').map((line, index) => {
		if (line.includes(KEEP)) return line;
		return line.replace(pattern, (_, name) => {
			count += 1;
			const property = `--${name}`;
			const replacement = `--${PREFIX}-${name}`;
			hits.push({ line: index + 1, property, replacement });
			return replacement;
		});
	});
	return { text: lines.join('\n'), count, hits };
}

/**
 * Scan every path in `plan` under `root`. When `checkOnly` is false, rewrites files in place.
 * Throws if any configured root path is missing, yields no files, or resolves an empty id set.
 */
export function runVioletPrefix({ root = DEFAULT_ROOT, checkOnly = false, plan = PLAN } = {}) {
	const idSets = readIdSets(root);
	const findings = [];
	const changedFiles = [];
	let checkedFiles = 0;

	for (const scope of plan) {
		const loadIds = idSets[scope.ids];
		if (!loadIds) throw new Error(`violet-prefix: unknown id set "${scope.ids}"`);
		const ids = loadIds();
		if (ids.length === 0) throw new Error(`violet-prefix: id set "${scope.ids}" is empty`);
		const pattern = patternFor(ids);

		for (const entry of scope.paths) {
			const rootPath = typeof entry === 'string' ? entry : entry.dir;
			const label = typeof entry === 'string' ? entry : `${entry.dir}/${entry.match}`;
			const absoluteRoot = join(root, rootPath);
			if (!existsSync(absoluteRoot)) {
				throw new Error(`violet-prefix: planned path does not exist: ${rootPath}`);
			}
			let matchedInRoot = 0;
			for (const file of walkEntry(root, entry)) {
				matchedInRoot += 1;
				checkedFiles += 1;
				const absolute = join(root, file);
				const before = readFileSync(absolute, 'utf8');
				const { text, count, hits } = migrate(before, pattern);
				if (count === 0) continue;
				const rel = relative(root, absolute).split(sep).join('/');
				changedFiles.push({ file: rel, count });
				for (const hit of hits) findings.push({ file: rel, ...hit });
				if (!checkOnly) writeFileSync(absolute, text);
			}
			if (matchedInRoot === 0) {
				throw new Error(`violet-prefix: planned path matched no text files: ${label}`);
			}
		}
	}

	if (checkedFiles === 0) throw new Error('violet-prefix: scanned 0 files');
	return { checkedFiles, changedFiles, findings };
}

function parseArgs(argv) {
	let checkOnly = false;
	let root = DEFAULT_ROOT;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === '--check') {
			checkOnly = true;
		} else if (arg === '--root') {
			const value = argv[++i];
			if (!value || value.startsWith('-')) {
				throw new Error('violet-prefix: --root requires a path');
			}
			root = resolve(value);
		} else {
			throw new Error(`violet-prefix: unknown argument "${arg}"`);
		}
	}
	return { checkOnly, root };
}

function main() {
	const { checkOnly, root } = parseArgs(process.argv.slice(2));
	const { checkedFiles, changedFiles, findings } = runVioletPrefix({ root, checkOnly });
	if (checkOnly) {
		if (findings.length === 0) {
			console.log(`✓ violet-prefix: 0 unprefixed Violet properties across ${checkedFiles} files.`);
			return;
		}
		for (const hit of findings) {
			console.error(`${hit.file}:${hit.line}: ${hit.property} -> ${hit.replacement}`);
		}
		console.error(
			`Found ${findings.length} unprefixed Violet ${findings.length === 1 ? 'property' : 'properties'} in ${changedFiles.length} ${changedFiles.length === 1 ? 'file' : 'files'}.`
		);
		console.error(
			'Run `node scripts/codemods/violet-prefix.mjs` to update them, or mark intentional references with `violet-prefix: keep`.'
		);
		process.exitCode = 1;
		return;
	}
	for (const entry of changedFiles) console.log(`${entry.file} (${entry.count})`);
	console.log(`Renamed ${findings.length} properties in ${changedFiles.length} files.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
