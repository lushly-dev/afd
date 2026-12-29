#!/usr/bin/env node
/**
 * The exported-API report of each published TypeScript package (#4146).
 *
 * Each npm package of API_REPORT_UNITS has a committed report, `docs/api/<name>.api.md`: every
 * entry point in its `exports` map and, under each, every export with its declared signature, read from
 * source with the TypeScript 6 compiler API (the TypeScript 7 workspace compiler has no stable
 * JavaScript API). It reads source, never `dist`, so it runs straight after install: imports of
 * the other reported packages resolve to their source through `paths`.
 *
 *   node scripts/release/api-report.mjs --write   regenerate every report
 *   node scripts/release/api-report.mjs           check: a stale or hand-edited report fails, and
 *                                                 so does a change against the merge base's report
 *                                                 that the pending fragments do not bump enough
 *
 * The comparison sees signatures only: a behaviour change behind an unchanged signature is left
 * to review.
 */
import { execFileSync } from 'node:child_process';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from '@typescript/typescript6';
import {
	compareReports,
	NOT_EXPORTED,
	parseReport,
	REPORT_FORMAT,
	requiredBumps,
	VIOLET_PACKAGE,
} from './api-report-diff.mjs';
import {
	byCodePoint,
	declarationKey,
	forgottenSymbols,
	renderExports,
	renderForgotten,
	resolveAlias,
} from './api-report-render.mjs';
import { loadInventory } from './control.mjs';
import { fragmentBumps } from './fragment-bumps.mjs';

/**
 * Release units whose npm packages carry a report: the nine afd-npm packages (#4146) and the
 * published previews at 1.0 or above (#4335) plus Violet Elements even below 1.0 (#5313).
 * A unit's prebuilt native-host packages (a manifest naming `os` or `cpu` and no entry point)
 * export no API and are left out.
 */
export const API_REPORT_UNITS = [
	'afd-npm',
	'fast-element',
	'specimen',
	'specimen-afd',
	'specimen-cli',
	'violet-elements',
];
/** Where the reports live: outside the packages, so regenerating one plans no package's suites. */
export const REPORT_DIR = 'docs/api';
const SYNC = 'node scripts/release/api-report.mjs --write';

/** A package's report path, repository-relative: `@lushly-dev/afd-core` → docs/api/afd-core.api.md. */
export const reportPath = (name) => `${REPORT_DIR}/${name.replace(/^@[^/]+\//, '')}.api.md`;

const fail = (message) => {
	throw new Error(message);
};
const posix = (path) => path.split(sep).join('/');

/** The npm packages of the reported units, as `{ name, dir }` with `dir` repository-relative. */
export function reportTargets(root, inventory = loadInventory(root), units = API_REPORT_UNITS) {
	const targets = [];
	for (const id of units) {
		const unit = inventory.units.find((entry) => entry.id === id);
		if (!unit) fail(`unknown release unit ${id}`);
		for (const entry of unit.distributions) {
			if (entry.registry !== 'npm') continue;
			// A prebuilt native host (os or cpu, and no entry point) exports no API. A platform-bound
			// package that does export keeps its report; one with neither fails in generateReport.
			const manifest = JSON.parse(readFileSync(join(root, entry.manifest), 'utf8'));
			if ((manifest.os || manifest.cpu) && !exportEntries(manifest).length) continue;
			targets.push({ name: entry.name, dir: posix(dirname(entry.manifest)) });
		}
	}
	return targets.sort((a, b) => byCodePoint(a.name, b.name));
}

/**
 * Each `exports` subpath with the declaration file its `types` condition names, or the plain
 * target of a subpath without types (a stylesheet). A subpath whose conditions name more than one
 * declaration file is listed once per condition path.
 */
export function exportEntries(manifest) {
	return reportEntries(exportMap(manifest).entries);
}

// Keep condition labels separate until after wildcard matching. Only the raw key competes.
function reportEntries(entries) {
	return entries
		.map(({ label = '', ...entry }) => ({ ...entry, subpath: entry.subpath + label }))
		.sort((a, b) => byCodePoint(a.subpath, b.subpath));
}

function wildcardParts(path) {
	const star = path.indexOf('*');
	if (star === -1) return null;
	if (star !== path.lastIndexOf('*')) fail(`unsupported export pattern ${path}: expected one star`);
	return { prefix: path.slice(0, star), suffix: path.slice(star + 1) };
}

function exportMap(manifest) {
	const exportsField =
		manifest.exports ?? (manifest.types ? { '.': { types: manifest.types } } : {});
	const keys = typeof exportsField === 'string' ? [] : Object.keys(exportsField ?? {});
	const map =
		typeof exportsField === 'string' || (keys.length && keys.every((k) => !k.startsWith('.')))
			? { '.': exportsField }
			: exportsField;
	const entries = [];
	const patterns = new Map();
	for (const [subpath, value] of Object.entries(map)) {
		// A null exclusion can win against a broader pattern, so validate it too.
		const pattern = wildcardParts(subpath);
		if (pattern) patterns.set(subpath, pattern);
		if (value === null) continue;
		const found = [];
		const walk = (node, conditions) => {
			if (typeof node === 'string') {
				const last = conditions.at(-1);
				if (last === 'types' || (!last && /\.d\.[mc]?ts$/.test(node)))
					found.push({ conditions, types: node });
				else found.push({ conditions, target: node });
				return;
			}
			if (Array.isArray(node)) {
				for (const item of node) walk(item, conditions);
				return;
			}
			if (node && typeof node === 'object')
				for (const [key, item] of Object.entries(node)) walk(item, [...conditions, key]);
		};
		walk(value, []);
		const types = [...new Map(found.filter((f) => f.types).map((f) => [f.types, f])).values()];
		if (types.length === 1) entries.push({ subpath, types: types[0].types });
		else if (types.length > 1)
			for (const f of types)
				entries.push({
					subpath,
					label: ` [${f.conditions.filter((c) => c !== 'types').join('/')}]`,
					types: f.types,
				});
		else {
			const targets = [...new Set(found.map((f) => f.target))].sort();
			entries.push({ subpath, target: targets.join(', ') });
		}
	}
	// Validate every declaration pattern before expanding any of them.
	const declarations = new Map();
	for (const { subpath, types } of entries) {
		if (!types?.includes('*')) continue;
		if (!patterns.has(subpath)) fail(`unsupported export pattern ${subpath} → ${types}`);
		declarations.set(types, wildcardParts(types));
	}
	return { entries, patterns, declarations };
}

/**
 * The package's emitting tsconfig files (`tsconfig*.json` with an `outDir` or `declarationDir` and
 * emit on), parsed with `extends` followed, longest declaration directory (`declarationDir`, else `outDir`) first
 * so a nested build (auth's `testing`) wins.
 */
function packageConfigs(root, dir) {
	const packageRoot = join(root, dir);
	const configs = [];
	for (const file of readdirSync(packageRoot)
		.filter((f) => /^tsconfig.*\.json$/.test(f))
		.sort()) {
		const config = ts.readConfigFile(join(packageRoot, file), ts.sys.readFile);
		if (config.error)
			fail(`${dir}/${file}: ${ts.flattenDiagnosticMessageText(config.error.messageText, ' ')}`);
		const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, packageRoot);
		if (!(parsed.options.declarationDir ?? parsed.options.outDir) || parsed.options.noEmit)
			continue;
		configs.push({
			file,
			options: parsed.options,
			fileNames: new Set(parsed.fileNames.map((f) => resolve(f))),
		});
	}
	if (!configs.length)
		fail(`${dir} has no tsconfig*.json that emits declarations (an outDir or declarationDir)`);
	const emits = (config) => config.options.declarationDir ?? config.options.outDir;
	return configs.sort(
		(a, b) =>
			emits(b).length - emits(a).length ||
			(a.file === 'tsconfig.json'
				? -1
				: b.file === 'tsconfig.json'
					? 1
					: byCodePoint(a.file, b.file))
	);
}

/** The tsconfig that emits a declaration path, and the source file it is emitted from. */
function sourceFor(configs, packageRoot, declaration) {
	const full = resolve(packageRoot, declaration);
	for (const config of configs) {
		// Declarations go to declarationDir when one is set (fast-element's dist/dts), else outDir.
		const outDir = config.options.declarationDir ?? config.options.outDir;
		const rel = relative(outDir, full);
		if (rel.startsWith('..') || resolve(outDir, rel) !== full) continue;
		const stem = join(config.options.rootDir ?? packageRoot, rel.replace(/\.d\.([mc]?)ts$/, ''));
		for (const ext of ['.ts', '.tsx', '.mts', '.cts'])
			if (config.fileNames.has(resolve(stem + ext))) return { config, file: resolve(stem + ext) };
	}
	fail(
		`no tsconfig in ${posix(relative(process.cwd(), packageRoot)) || '.'} emits ${declaration} from a source file it includes`
	);
}

// Node gives an exact subpath priority, then the longest prefix before the star,
// then the longest suffix. A null mapping participates and hides the matched path.
function winningExport(exports, patterns, subpath) {
	if (Object.hasOwn(exports, subpath)) return subpath;
	return patterns.find(
		([, { prefix, suffix }]) =>
			subpath.startsWith(prefix) &&
			subpath.endsWith(suffix) &&
			subpath.length > prefix.length + suffix.length
	)?.[0];
}

/** Expand typed patterns such as Violet's ./icons/* from the build inputs, never stale dist. */
function publicEntries(manifest, configs, packageRoot) {
	const { entries, patterns, declarations } = exportMap(manifest);
	const ranked = [...patterns].sort(
		([, a], [, b]) => b.prefix.length - a.prefix.length || b.suffix.length - a.suffix.length
	);
	const expanded = entries.flatMap((entry) => {
		const target = declarations.get(entry.types);
		if (!target) return [entry];
		const pattern = patterns.get(entry.subpath);
		const { prefix, suffix } = target;
		const matches = new Set();
		for (const { options, fileNames } of configs) {
			for (const file of fileNames) {
				if (/\.d\.[mc]?ts$/.test(file) || !/\.([mc]?ts|tsx)$/.test(file)) continue;
				const source = relative(options.rootDir ?? packageRoot, file);
				const output = join(
					options.declarationDir ?? options.outDir,
					source.replace(/\.([mc]?)tsx?$/, '.d.$1ts')
				);
				const path = `./${posix(relative(packageRoot, output))}`;
				if (path.startsWith(prefix) && path.endsWith(suffix))
					matches.add(path.slice(prefix.length, path.length - suffix.length));
			}
		}
		if (!matches.size) fail(`${manifest.name}: no sources match ${entry.types}`);
		return [...matches].flatMap((match) => {
			const subpath = pattern.prefix + match + pattern.suffix;
			return winningExport(manifest.exports, ranked, subpath) === entry.subpath
				? [{ ...entry, subpath, types: prefix + match + suffix }]
				: [];
		});
	});
	return reportEntries(expanded);
}

/** `paths` that send every subpath of the reported packages to its source, not to `dist`. */
function sourcePaths(root, targets) {
	const paths = {};
	for (const target of targets) {
		const manifest = JSON.parse(readFileSync(join(root, target.dir, 'package.json'), 'utf8'));
		const configs = packageConfigs(root, target.dir);
		for (const entry of publicEntries(manifest, configs, join(root, target.dir))) {
			if (!entry.types || entry.subpath.includes(' [')) continue;
			const specifier =
				entry.subpath === '.' ? target.name : `${target.name}/${entry.subpath.slice(2)}`;
			paths[specifier] = [sourceFor(configs, join(root, target.dir), entry.types).file];
		}
	}
	return paths;
}

/** TypeScript's own `lib.*.d.ts` files, parsed once per process: no run can change them. */
const libFiles = new Map();

/**
 * Parsed source files shared between the programs of one run, keyed by what parsing depends on,
 * so the reported packages' sources are parsed once rather than per package. Only TypeScript's own
 * library files are shared between runs.
 */
function sharedHost(options, runFiles) {
	const host = ts.createCompilerHost(options, true);
	const libPrefix = `${host.getDefaultLibLocation()}/`;
	const getSourceFile = host.getSourceFile.bind(host);
	host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
		const settings = typeof languageVersion === 'object' ? languageVersion : { languageVersion };
		const key = `${fileName}|${settings.languageVersion}|${settings.impliedNodeFormat}|${options.jsx}`;
		const cache = fileName.startsWith(libPrefix) ? libFiles : runFiles;
		if (!cache.has(key))
			cache.set(key, getSourceFile(fileName, languageVersion, onError, shouldCreate));
		return cache.get(key);
	};
	return host;
}

/** Renders one package's report. `cache` shares parsed files between the calls of one run. */
export function generateReport(
	root,
	target,
	targets = [target],
	cache = { files: new Map(), paths: null }
) {
	const packageRoot = join(root, target.dir);
	const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
	const configs = packageConfigs(root, target.dir);
	cache.paths ??= sourcePaths(root, targets);
	const { paths } = cache;
	const entries = publicEntries(manifest, configs, packageRoot);
	if (!entries.length) fail(`${target.name}: package.json names no entry point`);
	// One program per tsconfig the entry points are built with, each with that build's options.
	const sources = new Map();
	const programs = new Map();
	for (const entry of entries) {
		if (!entry.types) continue;
		const found = sourceFor(configs, packageRoot, entry.types);
		sources.set(entry.subpath, found);
		if (!programs.has(found.config)) programs.set(found.config, new Set());
		programs.get(found.config).add(found.file);
	}
	for (const [config, rootNames] of programs) {
		const options = {
			...config.options,
			paths: { ...config.options.paths, ...paths },
			noEmit: true,
			declarationMap: false,
			sourceMap: false,
		};
		const program = ts.createProgram({
			rootNames: [...rootNames],
			options,
			host: sharedHost(options, cache.files),
		});
		// An import that does not resolve reads as `any` and would hide a change; refuse it.
		const unresolved = [];
		program.forEachResolvedModule((resolution, name, _mode, path) => {
			// jsx: react-jsx asks every file of the program for the runtime; only .tsx files use it.
			const runtime = /[/]jsx-(dev-)?runtime$/.test(name) && !path.endsWith('.tsx');
			if (!resolution.resolvedModule && !runtime && !path.includes('/node_modules/'))
				unresolved.push({ name, path });
		});
		// Ambient modules (`node:fs` from @types/node) resolve without a file. Reading them binds
		// every global declaration, so it waits until something is unresolved.
		if (unresolved.length) {
			const ambient = new Set(
				program
					.getTypeChecker()
					.getAmbientModules()
					.map((symbol) => symbol.name.replace(/^"|"$/g, ''))
			);
			const missing = [
				...new Set(
					unresolved
						.filter(({ name }) => !ambient.has(name))
						.map(({ name, path }) => `${name} (from ${posix(relative(root, path))})`)
				),
			];
			// An import that does not resolve reads as `any` and would hide a change; refuse it.
			if (missing.length)
				fail(
					`${target.name}: ${missing.length} import(s) do not resolve; run \`pnpm install --frozen-lockfile\`: ${missing.slice(0, 5).join(', ')}`
				);
		}
		programs.set(config, program);
	}
	const normalize = (text) => normalizeImports(root, text);

	const lines = [
		`# ${target.name} API report`,
		'',
		`<!-- ${REPORT_FORMAT} -->`,
		'',
		`Generated from source by \`${SYNC}\`. Do not edit it: \`pnpm check\` fails on a stale`,
		'or hand-edited report, and on an API change that its own release fragments do not bump enough.',
	];
	// What every entry point exports, by declaration, and each program's exported symbols: the
	// roots from which the types they reach but do not export are found.
	const exported = new Set();
	const roots = new Map();
	const collect = (checker, symbols, into) => {
		for (const symbol of symbols) {
			const target = resolveAlias(checker, symbol);
			exported.add(declarationKey(target));
			into.push(target);
			if (target.declarations?.some((decl) => ts.isSourceFile(decl)))
				collect(checker, checker.getExportsOfModule(target), into);
		}
	};
	for (const entry of entries) {
		lines.push('', `## \`${entry.subpath}\``, '');
		if (!entry.types) {
			lines.push(`File: \`${entry.target}\``);
			continue;
		}
		const { config, file } = sources.get(entry.subpath);
		const program = programs.get(config);
		const checker = program.getTypeChecker();
		const sourceFile = program.getSourceFile(file);
		const moduleSymbol = sourceFile && checker.getSymbolAtLocation(sourceFile);
		// An entry point that reads as empty would hide every export it loses; refuse it.
		if (!moduleSymbol)
			fail(`${target.name} ${entry.subpath}: ${posix(relative(root, file))} is not a module`);
		const symbols = checker.getExportsOfModule(moduleSymbol);
		const blocks = renderExports(checker, symbols, '', sourceFile);
		if (!blocks.length)
			fail(`${target.name} ${entry.subpath}: ${posix(relative(root, file))} exports nothing`);
		if (!roots.has(program)) roots.set(program, { sourceFile, symbols: [] });
		collect(checker, symbols, roots.get(program).symbols);
		lines.push('```ts');
		for (const block of blocks) lines.push(...block.map(normalize));
		lines.push('```');
	}
	// The package's own source: its files outside node_modules, not declaration files.
	const own = `${posix(packageRoot)}/`;
	const isOwn = (fileName) =>
		posix(fileName).startsWith(own) &&
		!fileName.includes('/node_modules/') &&
		!/\.d\.[mc]?ts$/.test(fileName);
	// A declaration two builds reach (auth's main and testing builds) is listed once.
	const listed = new Set();
	const forgottenBlocks = [];
	for (const [program, { sourceFile, symbols }] of roots) {
		const checker = program.getTypeChecker();
		const found = forgottenSymbols(checker, symbols, exported, isOwn).filter(
			(symbol) => !listed.has(declarationKey(symbol))
		);
		for (const symbol of found) listed.add(declarationKey(symbol));
		forgottenBlocks.push(...renderForgotten(checker, found, sourceFile));
	}
	if (forgottenBlocks.length) {
		const nameOf = (block) => block[0].replace(/^declare (?:abstract )?(?:const enum|\w+) /, '');
		lines.push('', `## \`${NOT_EXPORTED}\``, '');
		lines.push('Declared by the package and reached from its exports without being exported.', '');
		lines.push('```ts');
		forgottenBlocks.sort(
			(a, b) => byCodePoint(nameOf(a), nameOf(b)) || byCodePoint(a.join('\n'), b.join('\n'))
		);
		for (const block of forgottenBlocks) lines.push(...block.map(normalize));
		lines.push('```');
	}
	return `${lines.join('\n')}\n`;
}

/** Rewrites `import("<absolute path>")` so the report reads the same on every machine. */
function normalizeImports(root, text) {
	return text.replace(/import\("([^"]+)"\)/g, (_, path) => {
		const unix = path.replace(/\\/g, '/');
		const modules = unix.lastIndexOf('/node_modules/');
		if (modules >= 0) {
			const rest = unix.slice(modules + '/node_modules/'.length).split('/');
			const name = rest[0].startsWith('@') ? `${rest[0]}/${rest[1]}` : rest[0];
			return `import("${name}")`;
		}
		const rel = posix(relative(root, path));
		return `import("${rel.startsWith('..') ? unix : rel}")`;
	});
}

const git = (root, args, options) =>
	execFileSync('git', args, {
		cwd: root,
		encoding: 'utf8',
		stdio: ['pipe', 'pipe', 'pipe'],
		maxBuffer: 64 * 1024 * 1024,
		...options,
	});

/**
 * The merge base of HEAD with AFD_BASE (which CI sets), else origin/main or main. An AFD_BASE that
 * does not resolve is an error rather than a fall back to a ref that may be HEAD itself. A force
 * push to main would leave its `before` unfetched and fail here; main moves only by the merge queue.
 */
export function mergeBase(root, environment = process.env) {
	const named =
		environment.AFD_BASE && !/^0+$/.test(environment.AFD_BASE) ? environment.AFD_BASE : null;
	for (const ref of named ? [named] : ['origin/main', 'main']) {
		try {
			return { base: git(root, ['merge-base', ref, 'HEAD']).trim() };
		} catch {}
	}
	if (named) return { error: `AFD_BASE (${named}) has no merge base with HEAD` };
	return { unread: 'neither origin/main nor main has a merge base with HEAD' };
}

/**
 * Reads the merge base: `read(path)` gives a file's text there, or null when the path is absent
 * from its tree, and throws when git cannot read it (a blob a partial clone failed to fetch);
 * `changed` lists the paths that differ from it, committed or not.
 */
export function gitBase(root, base) {
	return {
		revision: base,
		read(path) {
			if (!git(root, ['ls-tree', '--name-only', base, '--', path]).trim()) return null;
			return git(root, ['show', `${base}:${path}`]);
		},
		changed: [
			...git(root, ['diff', '--name-only', '--no-renames', base]).split('\n'),
			...git(root, ['ls-files', '--others', '--exclude-standard']).split('\n'),
		].filter(Boolean),
	};
}

/**
 * Materializes each baseline package's installed `node_modules` (and any ancestor `node_modules`
 * up to `root`) inside `scratch` as direct junctions to resolved directories. A single junction to
 * `root/<dir>/node_modules` failed to resolve installed relative pnpm links on Windows when
 * traversed from the temporary scratch tree. Packages checked out into `scratch` link back to
 * `scratch` so working-tree edits stay isolated from the baseline comparison.
 */
export function linkBaselineDependencies(root, scratch, dirs) {
	const key = (path) => (process.platform === 'win32' ? path.toLowerCase() : path);
	const baselineTargets = new Map();
	for (const dir of dirs) {
		const source = join(root, dir);
		const checkout = resolve(scratch, dir);
		if (!existsSync(source) || !existsSync(checkout)) continue;
		try {
			baselineTargets.set(key(realpathSync(source)), checkout);
		} catch {}
	}
	const linkEntry = (entrySrc, entryDest) => {
		if (existsSync(entryDest)) return;
		let resolved;
		try {
			resolved = realpathSync(entrySrc);
			if (!statSync(resolved).isDirectory()) return;
		} catch {
			return;
		}
		const target = baselineTargets.get(key(resolved)) ?? resolved;
		symlinkSync(target, entryDest, 'junction');
	};
	const linked = new Set();
	for (const dir of dirs) {
		for (let current = dir; ; current = dirname(current)) {
			const rel = current === '.' ? 'node_modules' : join(current, 'node_modules');
			if (!linked.has(rel)) {
				linked.add(rel);
				const src = join(root, rel);
				let entries;
				try {
					entries = statSync(src).isDirectory() ? readdirSync(src, { withFileTypes: true }) : null;
				} catch {
					entries = null;
				}
				if (entries) {
					const dest = join(scratch, rel);
					mkdirSync(dest, { recursive: true });
					for (const entry of entries) {
						if (entry.name.startsWith('.')) continue;
						const entrySrc = join(src, entry.name);
						const entryDest = join(dest, entry.name);
						if (entry.name.startsWith('@')) {
							let scoped;
							try {
								scoped = readdirSync(entrySrc, { withFileTypes: true });
							} catch {
								continue;
							}
							mkdirSync(entryDest, { recursive: true });
							for (const pkg of scoped) {
								if (pkg.name.startsWith('.')) continue;
								linkEntry(join(entrySrc, pkg.name), join(entryDest, pkg.name));
							}
						} else {
							linkEntry(entrySrc, entryDest);
						}
					}
				}
			}
			if (current === '.' || current === dirname(current)) break;
		}
	}
}

/**
 * Regenerate the preview from the merge base even on the PR that first adds its report.
 * Read the package, its FAST dependency and inherited tsconfigs from that tree. A temporary
 * index keeps the caller's index and checkout untouched; only installed dependencies are shared.
 */
function violetBaseReport(root, base) {
	if (!base.revision) fail('Violet Elements needs a readable merge base for source comparison');
	const inventory = JSON.parse(base.read('scripts/release/inventory.json'));
	const units = inventory.units.filter(({ id }) =>
		['violet-elements', 'fast-element'].includes(id)
	);
	if (!units.some(({ id }) => id === 'violet-elements'))
		fail('missing violet-elements unit in the merge base');
	const dirs = units.flatMap(({ distributions }) =>
		distributions.filter((d) => d.registry === 'npm').map((d) => dirname(d.manifest))
	);
	const scratch = mkdtempSync(join(tmpdir(), 'violet-api-'));
	try {
		const env = { ...process.env, GIT_INDEX_FILE: join(scratch, 'index') };
		const paths = [];
		for (const dir of dirs) {
			paths.push(`${dir}/src`, `${dir}/package.json`, `:(glob)${dir}/tsconfig*.json`);
			for (let parent = dirname(dir); parent !== dirname(parent); parent = dirname(parent))
				paths.push(`:(glob)${parent}/tsconfig*.json`);
		}
		git(root, ['read-tree', base.revision], { env });
		const input = git(root, ['ls-files', '-z', '--', ...paths], { env });
		git(root, ['checkout-index', `--prefix=${posix(scratch)}/`, '-z', '--stdin'], { env, input });
		linkBaselineDependencies(root, scratch, dirs);
		const targets = reportTargets(
			scratch,
			inventory,
			units.map(({ id }) => id)
		);
		const target = targets.find(({ name }) => name === VIOLET_PACKAGE);
		if (!target) fail(`missing ${VIOLET_PACKAGE} in the merge base`);
		return generateReport(scratch, target, targets);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

/** What Violet's installed dependencies and compiler come from. */
const INSTALL_INPUTS = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'];

/**
 * Whether none of `changed` can alter what violetBaseReport reads: the Violet and FAST packages and
 * their reports, any tsconfig, the release scripts and what is installed. A list git could not
 * give, or a path it quoted (one with unusual characters), counts as changed.
 */
function violetInputsUnchanged(inventory, changed) {
	if (!changed) return false;
	const packages = inventory.units
		.filter(({ id }) => ['violet-elements', 'fast-element'].includes(id))
		.flatMap(({ distributions }) => distributions);
	return ![...changed].some(
		(path) =>
			path.startsWith('"') ||
			path.startsWith('scripts/release/') ||
			INSTALL_INPUTS.includes(path) ||
			/(^|\/)tsconfig[^/]*\.json$/.test(path) ||
			packages.some(
				({ name, manifest }) =>
					path === reportPath(name) || path.startsWith(`${dirname(manifest)}/`)
			)
	);
}

/**
 * Checks (or with `write`, regenerates) every report. Returns `{ problems, notes, written }`;
 * a problem fails the gate.
 *
 * `base` reads the merge base (gitBase's shape); without it the merge base is found with git.
 * Only the fragments in `base.changed` (the branch's own) count; `changed: null` counts all.
 */
export function checkApiReports({
	root,
	inventory = loadInventory(root),
	write = false,
	base,
	units = API_REPORT_UNITS,
	environment = process.env,
}) {
	const targets = reportTargets(root, inventory, units);
	if (units.includes('violet-elements') && !targets.some(({ name }) => name === VIOLET_PACKAGE))
		fail(`missing ${VIOLET_PACKAGE} report target`);
	if (!targets.length) fail(`no npm package in ${units.join(', ')}`);
	const problems = [];
	const notes = [];
	const written = [];
	const generated = new Map();
	const cache = { files: new Map(), paths: null };
	for (const target of targets) {
		const path = reportPath(target.name);
		const text = generateReport(root, target, targets, cache);
		generated.set(target.name, { path, text });
		const file = join(root, path);
		const current = existsSync(file) ? readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : null;
		if (current === text) continue;
		if (write) {
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, text);
			written.push(path);
		} else
			problems.push(
				`${path} is ${current === null ? 'missing' : 'stale or edited by hand'}: run \`${SYNC}\` and commit the result`
			);
	}
	// A report that no reported package writes would otherwise read as current forever.
	const expected = new Set([...generated.values()].map(({ path }) => path));
	const dir = join(root, REPORT_DIR);
	for (const file of existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.api.md')) : []) {
		const path = `${REPORT_DIR}/${file}`;
		if (expected.has(path)) continue;
		if (write) {
			rmSync(join(root, path));
			written.push(`${path} (removed)`);
		} else problems.push(`${path} belongs to no reported package: run \`${SYNC}\` to remove it`);
	}
	if (write) return { problems, notes, written };

	if (!base) {
		const found = mergeBase(root, environment);
		if (found.error) {
			problems.push(found.error);
			return { problems, notes, written };
		}
		if (found.unread) {
			// In CI a base always exists; a missing one there is a broken checkout, not a pass.
			const note = `the reports were not compared with the merge base: ${found.unread}`;
			if (environment.CI || units.includes('violet-elements')) problems.push(note);
			else notes.push(note);
			return { problems, notes, written };
		}
		base = gitBase(root, found.base);
	}
	const changed = base.changed ? new Set(base.changed) : null;
	const bumps = fragmentBumps(root, inventory, changed);
	for (const target of targets) {
		const { path, text } = generated.get(target.name);
		const before = base.read(path);
		const violet = target.name === VIOLET_PACKAGE;
		const old = before === null ? null : parseReport(before);
		const differentFormat = old && old.format !== REPORT_FORMAT;
		if (differentFormat) {
			const beside = changed
				? [...changed].find((file) => !/^(scripts\/release|docs)\//.test(file))
				: 'changes git could not list';
			if (beside)
				problems.push(
					`${path}: the report format changed (${old.format} to ${REPORT_FORMAT}) in the same change as ${beside}; change the format in a pull request of its own`
				);
			else if (!violet)
				notes.push(
					`${path}: the merge base's report is in another format (${old.format}); not compared`
				);
		}
		let baseline = old;
		if (violet) {
			// Unchanged inputs would render the text just generated, so rebuild the merge base's
			// source only when an input changed or its committed report is not that text.
			const current =
				before?.replace(/\r\n/g, '\n') === text && violetInputsUnchanged(inventory, changed);
			const original = current ? text : violetBaseReport(root, base);
			// The initial report has no predecessor. A deleted baseline is not another bootstrap.
			if (
				before === null &&
				git(root, ['log', '-1', '--format=%H', base.revision, '--', path]).trim()
			)
				problems.push(`${path} is missing at the merge base`);
			if (
				before !== null &&
				(!differentFormat || !/^api-report-format: [1-9]\d*$/.test(old.format)) &&
				before.replace(/\r\n/g, '\n') !== original
			)
				problems.push(`${path} is stale at the merge base`);
			baseline = parseReport(original);
		} else if (!old || differentFormat) continue;
		const changes = compareReports(baseline, parseReport(text));
		const need = requiredBumps(changes, { packageName: target.name });
		const have = bumps.get(target.name) ?? null;
		const rank = { patch: 1, minor: 2, major: 3 };
		if (need.level && (rank[have] ?? 0) < rank[need.level]) {
			const why = need.reasons.map((reason) => `  - ${reason}`).join('\n');
			problems.push(
				`${target.name} needs a \`${need.level}\` release fragment for this API change, ` +
					`but this change's own fragments give it ${have ? `\`${have}\`` : 'none'}:\n${why}\n` +
					(need.level === 'major'
						? '  Keep the old export, member or signature working beside the new one (an added overload or trailing optional parameter needs only a `minor`), or add a `major` fragment naming the break, which lands only while the major window of its release unit is open (docs/operations/platform-releases.md#major-windows).'
						: '  Add a `minor` fragment naming the new export (pnpm changeset).')
			);
		}
	}
	return { problems, notes, written };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
	try {
		const write = process.argv.includes('--write');
		const { problems, notes, written } = checkApiReports({ root, write });
		for (const note of notes) console.log(`api-report: note: ${note}`);
		for (const path of written) console.log(`api-report: wrote ${path}`);
		if (problems.length) {
			for (const problem of problems) console.error(`api-report: ${problem}`);
			process.exitCode = 1;
		} else if (!write)
			console.log('api-report: every report is current and every API change is bumped');
	} catch (error) {
		console.error(`api-report: ${error.message}`);
		process.exitCode = 1;
	}
}
