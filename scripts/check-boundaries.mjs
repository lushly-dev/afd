#!/usr/bin/env node
/**
 * Static package boundaries, not installation or standalone-consumer evidence.
 * Checks repository-owned runtime and build-time dependency closure, TS literal
 * imports/type references, Python static imports, public subpaths, config paths,
 * script references, family sub-layers, and example isolation.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
// TypeScript 7's `typescript` package exports no compiler API; the parser comes from TypeScript 6.
import ts from '@typescript/typescript6';
import { parse as parseToml } from 'smol-toml';
import {
	checkKernelDomains,
	extractInternalEdgesFromSource,
	KERNEL_SRC,
} from './check-kernel-domains.mjs';
import { APP_ROOTS, checkLoamAppState, DEFAULT_ALLOWLIST } from './check-loam-app-state.mjs';
import {
	cargoDevRequirements,
	cargoRequirements,
	npmDevRequirements,
	npmRequirements,
	pythonDevRequirements,
	pythonRequirements,
	registryName,
} from './release/manifest-requirements.mjs';

const skip = new Set([
	'node_modules',
	'dist',
	'build',
	'target',
	'.git',
	'.venv',
	'__pycache__',
	'.specimen',
	'coverage',
	'temp',
	'test-results',
	'playwright-report',
]);
const manifests = new Set(['package.json', 'pyproject.toml', 'Cargo.toml', 'CMakeLists.txt']);
const slash = (path) => path.replaceAll('\\', '/');
const within = (path, root) => path === root || path.startsWith(`${root}/`);
const read = (path) => readFileSync(path, 'utf8');
const packageName = (name) =>
	name.startsWith('@') ? name.split('/').slice(0, 2).join('/') : name.split('/')[0];

function normalizeDir(directory) {
	const normalized = posix.normalize(slash(directory)).replace(/\/+$/, '');
	return normalized === '.' ? '' : normalized;
}

function walkDir(root, directory, excluded, out) {
	const dirPath = directory ? join(root, directory) : root;
	if (!existsSync(dirPath)) return out;
	for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
		const path = directory ? `${directory}/${entry.name}` : entry.name;
		if (
			skip.has(entry.name) ||
			(excluded.length > 0 && excluded.some((item) => within(path, item)))
		)
			continue;
		if (entry.isDirectory()) walkDir(root, path, excluded, out);
		else out.push(path);
	}
	return out;
}

function walk(root, directory, excluded = []) {
	return walkDir(root, normalizeDir(directory), excluded, []);
}

function classification(path, config) {
	const explicit = config.units.find((unit) => unit.manifest === path);
	if (explicit) return explicit;
	const parts = path.split('/');
	if (parts[0] === 'packages' && parts[1] === 'examples')
		return { manifest: path, family: 'examples', layer: 'example' };
	if (parts[0] === 'foundations' && config.families.includes(parts[1]))
		return { manifest: path, family: parts[1], layer: 'foundation' };
	if (['integrations', 'endpoints'].includes(parts[0]) && parts.length >= 3)
		return {
			manifest: path,
			family: parts[1],
			layer: parts[0] === 'integrations' ? 'integration' : 'endpoint',
		};
	return null;
}

function assignSublayer(unit, familyRules) {
	const rule = familyRules?.[unit.family];
	if (!rule) return undefined;
	if (unit.sublayer) return unit.sublayer;
	for (const entry of rule.assign ?? []) {
		if (entry.match && unit.name === entry.match) return entry.sublayer;
		if (entry.prefix && unit.name.startsWith(entry.prefix)) return entry.sublayer;
		if (entry.pathPrefix && within(unit.directory, entry.pathPrefix.replace(/\/$/, '')))
			return entry.sublayer;
	}
	return null;
}

function loadUnit(root, entry) {
	const text = read(join(root, entry.manifest));
	const file = entry.manifest.split('/').at(-1);
	const format =
		file === 'package.json'
			? 'npm'
			: file === 'pyproject.toml'
				? 'python'
				: file === 'Cargo.toml'
					? 'rust'
					: 'cpp';
	const manifest = format === 'npm' ? JSON.parse(text) : format === 'cpp' ? {} : parseToml(text);
	const name =
		entry.name ??
		(format === 'npm'
			? manifest.name
			: format === 'python'
				? manifest.project?.name
				: (manifest.package?.name ?? text.match(/\bproject\s*\(\s*([A-Za-z0-9_.-]+)/i)?.[1]));
	if (!name) throw new Error(`Missing package identity: ${entry.manifest}`);
	const registry = { npm: 'npm', python: 'pypi', rust: 'crates', cpp: 'source' }[format];
	let requirements = [];
	let devRequirements = [];
	if (format === 'npm') {
		const peers = Object.fromEntries(
			Object.entries(manifest.peerDependencies ?? {}).filter(
				([key]) => !manifest.peerDependenciesMeta?.[key]?.optional
			)
		);
		requirements = npmRequirements({ ...manifest, peerDependencies: peers });
		devRequirements = npmDevRequirements(manifest);
	} else if (format === 'python') {
		const optional = Object.fromEntries(
			Object.entries(manifest.project?.['optional-dependencies'] ?? {}).filter(
				([key]) => !['dev', 'test', 'tests'].includes(key)
			)
		);
		requirements = [
			...pythonRequirements({ ...manifest.project, 'optional-dependencies': optional }),
			...pythonRequirements({ dependencies: manifest['build-system']?.requires ?? [] }),
		];
		devRequirements = pythonDevRequirements(manifest);
	} else if (format === 'rust') {
		requirements = cargoRequirements(manifest);
		devRequirements = cargoDevRequirements(manifest);
	}
	return {
		...entry,
		manifestPath: entry.manifest,
		directory: slash(dirname(entry.manifest)),
		format,
		registry,
		name,
		data: manifest,
		text,
		requirements,
		devRequirements,
	};
}

function exportEntries(value, key = '.', conditions = []) {
	if (typeof value === 'string') return [{ export: key, conditions, target: value }];
	if (Array.isArray(value))
		return value.flatMap((item, index) =>
			exportEntries(item, key, [...conditions, `fallback:${index}`])
		);
	if (!value || typeof value !== 'object') return [];
	return Object.entries(value).flatMap(([name, item]) =>
		name.startsWith('.')
			? exportEntries(item, name, conditions)
			: exportEntries(item, key, [...conditions, name])
	);
}

function nativeSurfaces(unit) {
	const names = new Set(unit.publicSurfaces ?? ['UNMAPPED-native-public-surfaces']);
	if (unit.format === 'python') {
		for (const [key, target] of Object.entries(unit.data.project?.scripts ?? {}))
			names.add(`script:${key}=${target}`);
		for (const [group, entries] of Object.entries(unit.data.project?.['entry-points'] ?? {}))
			for (const [key, target] of Object.entries(entries))
				names.add(`entry-point:${group}:${key}=${target}`);
		for (const key of Object.keys(unit.data.project?.['optional-dependencies'] ?? {}))
			names.add(`extra:${key}`);
	}
	if (unit.format === 'rust')
		for (const key of Object.keys(unit.data.features ?? {})) names.add(`feature:${key}`);
	return [...names];
}

export function coverageMap(units) {
	return units.map((unit) => ({
		manifest: unit.manifestPath,
		name: unit.name,
		family: unit.family,
		layer: unit.layer,
		surfaces:
			unit.format === 'npm'
				? [
						...exportEntries(unit.data.exports ?? { '.': unit.data.main ?? './index.js' }),
						...Object.entries(
							typeof unit.data.bin === 'string'
								? { [unit.name]: unit.data.bin }
								: (unit.data.bin ?? {})
						).map(([name, target]) => ({ export: `bin:${name}`, conditions: [], target })),
					]
				: nativeSurfaces(unit).map((name) => ({
						export: name,
						conditions: [],
						target: unit.manifestPath,
					})),
		evidence: 'pending; static boundary check is not consumer execution',
	}));
}

const DYNAMIC_CALL_RE = /\b(?:import|require)\s*[/(<?]/;
const IMPORT_SIGNAL_RE = /(?:\b(?:import|export|require)\b|\/\/\/)/;

function parseModuleImports(text, file, collectKernelEdges = false, keepSource = false) {
	if (!IMPORT_SIGNAL_RE.test(text)) {
		return { specifiers: [], kernelEdges: collectKernelEdges ? [] : undefined, source: undefined };
	}
	const result = [];
	const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
	if (DYNAMIC_CALL_RE.test(text)) {
		function visit(node) {
			if (
				(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
				node.moduleSpecifier &&
				ts.isStringLiteralLike(node.moduleSpecifier)
			)
				result.push(node.moduleSpecifier.text);
			if (
				ts.isImportTypeNode(node) &&
				ts.isLiteralTypeNode(node.argument) &&
				ts.isStringLiteralLike(node.argument.literal)
			)
				result.push(node.argument.literal.text);
			if (
				ts.isCallExpression(node) &&
				(node.expression.kind === ts.SyntaxKind.ImportKeyword ||
					(ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
				node.arguments[0] &&
				ts.isStringLiteralLike(node.arguments[0])
			)
				result.push(node.arguments[0].text);
			ts.forEachChild(node, visit);
		}
		visit(source);
	} else {
		// Statement-level scan assumes valid top-level/module-block placement; nested block imports are rejected by TS/Biome.
		function visitStatements(statements) {
			for (const node of statements) {
				if (
					(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
					node.moduleSpecifier &&
					ts.isStringLiteralLike(node.moduleSpecifier)
				) {
					result.push(node.moduleSpecifier.text);
				} else if (ts.isModuleDeclaration(node)) {
					let body = node.body;
					while (body && ts.isModuleDeclaration(body)) body = body.body;
					if (body && ts.isModuleBlock(body)) visitStatements(body.statements);
				}
			}
		}
		visitStatements(source.statements);
	}
	for (const ref of source.typeReferenceDirectives) result.push(ref.fileName);
	for (const ref of source.referencedFiles)
		result.push(ref.fileName.startsWith('.') ? ref.fileName : `./${ref.fileName}`);
	const kernelEdges = collectKernelEdges ? extractInternalEdgesFromSource(source, text) : undefined;
	return { specifiers: result, kernelEdges, source: keepSource ? source : undefined };
}

function createCachedTsHost(resolvedRoot) {
	const fileExistsCache = new Map();
	const directoryExistsCache = new Map();
	const readFileCache = new Map();
	const getDirectoriesCache = new Map();
	const realpathCache = new Map();
	const cached = (map, fn) => (key) => {
		if (map.has(key)) return map.get(key);
		const value = fn(key);
		map.set(key, value);
		return value;
	};
	return {
		useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
		fileExists: cached(fileExistsCache, (p) => ts.sys.fileExists(p)),
		directoryExists: cached(directoryExistsCache, (p) => ts.sys.directoryExists(p)),
		readFile: cached(readFileCache, (p) => ts.sys.readFile(p)),
		getDirectories: cached(getDirectoriesCache, (p) => ts.sys.getDirectories(p)),
		realpath: ts.sys.realpath ? cached(realpathCache, (p) => ts.sys.realpath(p)) : undefined,
		getCurrentDirectory: () => resolvedRoot,
		// `checkBoundaries` reads only `.options` from tsconfig files, never `.fileNames`.
		readDirectory: () => [],
	};
}

function publicImport(target, specifier) {
	// A bundler query (Vite's `?inline`, `?raw`, `?url`) names how to load the file, not another one.
	const bare = specifier.replace(/\?.*$/, '');
	const subpath = bare === target.name ? '.' : `.${bare.slice(target.name.length)}`;
	if (!target.data.exports) return subpath === '.';
	return exportEntries(target.data.exports).some((entry) => {
		if (!entry.export.includes('*')) return entry.export === subpath;
		const [prefix, suffix] = entry.export.split('*');
		return subpath.startsWith(prefix) && subpath.endsWith(suffix);
	});
}

function matchesBoundaryToken(command, token) {
	if (!token || !command.includes(token)) return false;
	const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	return new RegExp(`(?:^|[\\s'"\`=:/])${escaped}(?:$|[\\s'"\`/;&|])`).test(command);
}

function mentionsUnit(command, rel, other) {
	return (
		matchesBoundaryToken(command, other.name) ||
		matchesBoundaryToken(command, other.directory) ||
		matchesBoundaryToken(command, rel)
	);
}

/** A lane's path (architecture.json `lanes`): a directory with its trailing slash, or one file. */
export const inLanePath = (path, lanePath) =>
	lanePath.endsWith('/') ? path.startsWith(lanePath) : path === lanePath;
const withoutExtension = (path) => path.replace(/\.[cm]?[jt]sx?$/, '');
/** The source file a relative import names, with TypeScript's extension and index lookups; null for none. */
function sourceFile(root, path, fileSet, fileExists) {
	const candidates = [
		path,
		...['.ts', '.tsx', '.mts', '.js', '.mjs'].map(
			(extension) => `${withoutExtension(path)}${extension}`
		),
		...['ts', 'js'].map((extension) => `${path}/index.${extension}`),
	];
	return (
		candidates.find(
			(candidate) =>
				/\.[cm]?[jt]sx?$|\.json$/.test(candidate) &&
				(fileSet.has(candidate) || fileExists(join(root, candidate)))
		) ?? null
	);
}
const DEPENDENCY_FIELDS = [
	'dependencies',
	'devDependencies',
	'peerDependencies',
	'optionalDependencies',
];

/**
 * A lane set apart from the code around it, such as Loam's frozen hosted lane (D162): its packages and paths are
 * the only place that may import its packages, or reach into its paths by a relative import. A package that holds
 * one of the lane's paths may list a lane package as a devDependency, for those files; no other manifest may list
 * one. Every source file is read, tests included, since a test that imports the lane makes its job build it.
 */
function checkLanes(root, config, files, fileSet, units, fail, caches) {
	for (const lane of config.lanes ?? []) {
		const where = `lane ${lane.name ?? '(unnamed)'}`;
		if (
			typeof lane.name !== 'string' ||
			!Array.isArray(lane.packages) ||
			lane.packages.length === 0 ||
			!Array.isArray(lane.paths) ||
			lane.paths.length === 0
		) {
			fail(`${where}: needs a name, at least one package and at least one path`);
			continue;
		}
		const inside = (path) => lane.paths.some((lanePath) => inLanePath(path, lanePath));
		const into = (target) =>
			lane.paths.some((lanePath) =>
				lanePath.endsWith('/')
					? within(target, lanePath.slice(0, -1))
					: withoutExtension(target) === withoutExtension(lanePath)
			);
		const fix = `move what it needs out of the lane, or the file into the lane's paths (architecture.json's lanes say why it is ${lane.state ?? 'set apart'})`;
		// Each path must hold a file, so a renamed directory cannot leave the lane empty and the check green.
		for (const lanePath of lane.paths)
			if (!files.some((file) => inLanePath(file, lanePath)))
				fail(`${where}: its path ${lanePath} holds no file`);
		for (const name of lane.packages) {
			const unit = units.find((item) => item.format === 'npm' && item.name === name);
			if (!unit) fail(`${where}: ${name} is not a classified npm distribution`);
			else if (!inside(unit.manifestPath))
				fail(`${where}: ${name} (${unit.manifestPath}) is outside the lane's paths`);
		}
		for (const unit of units.filter(
			(item) => item.format === 'npm' && !inside(item.manifestPath)
		)) {
			const holdsLanePath = lane.paths.some((lanePath) => within(lanePath, unit.directory));
			for (const field of DEPENDENCY_FIELDS)
				for (const name of Object.keys(unit.data[field] ?? {}))
					if (lane.packages.includes(name) && !(field === 'devDependencies' && holdsLanePath))
						fail(
							`${unit.manifestPath}: ${field} lists ${name}, of the ${where}; only a package that holds the lane's paths may, as a devDependency`
						);
		}
		// Its inputs: the files outside it that it reads. Each holds a file, and every relative import that leaves the
		// lane, followed through the files it reaches, lands in one, so the lane's gate opens when they change.
		const inputs = Array.isArray(lane.inputs) ? lane.inputs : [];
		if (lane.inputs !== undefined && !Array.isArray(lane.inputs))
			fail(`${where}: its inputs must be a list`);
		const isInput = (path) => inputs.some((input) => inLanePath(path, input));
		for (const input of inputs)
			if (!files.some((file) => inLanePath(file, input)))
				fail(`${where}: its input ${input} holds no file`);
		const pending = files.filter((file) => inside(file) && /\.[cm]?[jt]sx?$/.test(file));
		const seen = new Set(pending);
		while (pending.length > 0) {
			const from = pending.pop();
			for (const specifier of caches.getImports(from)) {
				if (!specifier.startsWith('.')) continue;
				const named = slash(join(dirname(from), specifier.replace(/\?.*$/, '')));
				// A file that is no source (`../../index.html?raw`) is read all the same: it must be an input too.
				const target =
					sourceFile(root, named, fileSet, caches.fileExists) ??
					(fileSet.has(named) ? named : null);
				if (!target || inside(target) || seen.has(target)) continue;
				seen.add(target);
				if (!isInput(target))
					fail(
						`${from}: imports ${specifier} (${target}), outside the ${where} and not among its inputs in architecture.json; list it there, so a change to it runs the lane's job`
					);
				if (/\.[cm]?[jt]sx?$/.test(target)) pending.push(target);
			}
		}
		const names = [
			...lane.packages,
			...lane.paths.map((lanePath) => lanePath.split('/').filter(Boolean).at(-1)),
		].map((name) => withoutExtension(name));
		for (const path of files) {
			if (!/\.[cm]?[jt]sx?$/.test(path) || inside(path)) continue;
			let specifiers = caches.peekImports(path);
			if (specifiers === undefined) {
				const text = read(join(root, path));
				// Only a file that names a lane package or a lane path's last segment can import one.
				if (!names.some((name) => text.includes(name))) continue;
				specifiers = caches.getImports(path, text);
			}
			for (const specifier of specifiers) {
				if (lane.packages.includes(packageName(specifier)))
					fail(`${path}: imports ${specifier}, of the ${where}; ${fix}`);
				else if (specifier.startsWith('.')) {
					const target = slash(join(dirname(path), specifier.replace(/\?.*$/, '')));
					if (into(target)) fail(`${path}: imports ${specifier}, a path of the ${where}; ${fix}`);
				}
			}
		}
	}
}

/**
 * A one-way root (architecture.json `oneWay`, such as `endpoints/loam/plugins/` under D109): code inside it
 * may import packages outside it, while nothing outside it (repo-wide, including root `package.json` and
 * top-level `scripts/`) may depend on or import anything under it, and sibling subdirectories under it
 * (separate plugins) may not depend on or import one another.
 */
function checkOneWay(root, config, repoFiles, units, fail, caches) {
	if (!config.oneWay?.length) return;
	const repoPackageManifests = repoFiles.filter(
		(path) => path === 'package.json' || path.endsWith('/package.json')
	);
	const manifestDataByPath = new Map(
		units.filter((unit) => unit.format === 'npm').map((unit) => [unit.manifestPath, unit.data])
	);
	const readPackageManifest = (manifestPath) => {
		if (manifestDataByPath.has(manifestPath)) return manifestDataByPath.get(manifestPath);
		try {
			const data = JSON.parse(read(join(root, manifestPath)));
			manifestDataByPath.set(manifestPath, data);
			return data;
		} catch (error) {
			fail(`${manifestPath}: cannot read package manifest (${error.message})`);
			manifestDataByPath.set(manifestPath, null);
			return null;
		}
	};

	for (const rule of config.oneWay) {
		const rootPath = rule.path;
		if (
			typeof rootPath !== 'string' ||
			!rootPath.endsWith('/') ||
			typeof rule.reason !== 'string'
		) {
			fail(`oneWay rule: needs a directory path ending in '/' and a reason`);
			continue;
		}
		// Each one-way root must hold a file so a renamed directory or typo cannot leave the check green.
		if (!repoFiles.some((file) => file.startsWith(rootPath))) {
			fail(`oneWay rule ${rootPath}: path holds no file`);
			continue;
		}
		const prefix = rootPath.slice(0, -1);
		const inside = (path) => path.startsWith(rootPath);
		const pluginOf = (path) => (inside(path) ? path.slice(rootPath.length).split('/')[0] : null);
		const pluginUnits = units.filter((unit) => inside(unit.manifestPath));
		const pluginPackages = new Map(
			pluginUnits
				.filter((unit) => unit.format === 'npm')
				.map((unit) => [unit.name, pluginOf(unit.manifestPath)])
		);
		// Also include any unclassified package.json under the one-way root.
		for (const manifestPath of repoPackageManifests.filter((path) => inside(path))) {
			const parsed = readPackageManifest(manifestPath);
			if (typeof parsed?.name === 'string' && !pluginPackages.has(parsed.name)) {
				pluginPackages.set(parsed.name, pluginOf(manifestPath));
			}
		}
		const packageNames = [...pluginPackages.keys()];
		const lastSegment = prefix.split('/').at(-1);

		for (const manifestPath of repoPackageManifests) {
			const data = readPackageManifest(manifestPath);
			if (!data) continue;
			const callerPlugin = pluginOf(manifestPath);
			for (const field of DEPENDENCY_FIELDS) {
				for (const name of Object.keys(data[field] ?? {})) {
					const targetPlugin = pluginPackages.get(name);
					if (!targetPlugin) continue;
					if (callerPlugin === null)
						fail(
							`${manifestPath}: ${field} lists ${name}, under one-way root ${rootPath} (${rule.reason})`
						);
					else if (callerPlugin !== targetPlugin)
						fail(
							`${manifestPath}: ${field} lists ${name}, of sibling plugin ${targetPlugin} under ${rootPath} (${rule.reason})`
						);
				}
			}
		}

		for (const path of repoFiles) {
			if (!/\.[cm]?[jt]sx?$/.test(path)) continue;
			const callerPlugin = pluginOf(path);
			let specifiers = caches.peekImports(path);
			if (specifiers === undefined) {
				const text = read(join(root, path));
				const hasRelevantRef =
					packageNames.some((name) => text.includes(name)) ||
					text.includes(lastSegment) ||
					(callerPlugin !== null && text.includes('..'));
				if (!hasRelevantRef) continue;
				specifiers = caches.getImports(path, text);
			}
			for (const specifier of specifiers) {
				const pkg = packageName(specifier);
				const targetPlugin = pluginPackages.get(pkg);
				if (targetPlugin) {
					if (callerPlugin === null)
						fail(`${path}: imports ${specifier}, under one-way root ${rootPath} (${rule.reason})`);
					else if (callerPlugin !== targetPlugin)
						fail(
							`${path}: imports ${specifier}, of sibling plugin ${targetPlugin} under ${rootPath} (${rule.reason})`
						);
					continue;
				}
				if (specifier.startsWith('.')) {
					const target = slash(join(dirname(path), specifier.replace(/\?.*$/, '')));
					if (!within(target, prefix)) continue;
					const resolvedPlugin = target === prefix ? '' : pluginOf(`${target}/`);
					if (callerPlugin === null)
						fail(`${path}: imports ${specifier}, into one-way root ${rootPath} (${rule.reason})`);
					else if (resolvedPlugin && callerPlugin !== resolvedPlugin)
						fail(
							`${path}: imports ${specifier}, into sibling plugin ${resolvedPlugin} under ${rootPath} (${rule.reason})`
						);
				}
			}
		}
	}
}

/** Returns violations, runtime/build-time edge graphs, and a planning-only surface map; never mutates files. */
export function checkBoundaries(root, config = JSON.parse(read(join(root, 'architecture.json')))) {
	const errors = [];
	const fail = (message) => errors.push(message);
	if (config.schemaVersion !== 1) throw new Error('Unsupported architecture schema');
	const excluded = config.exclude ?? [];
	const resolvedRoot = resolve(root);
	for (const directory of config.discoveryRoots)
		if (!existsSync(join(root, directory)))
			fail(`Stale discoveryRoot "${directory}" does not exist; remove it from architecture.json`);
	let repoFiles = null;
	let files;
	if (config.oneWay?.length) {
		repoFiles = walk(root, '', excluded);
		const fileSet = new Set();
		for (const directory of config.discoveryRoots) {
			const normDir = normalizeDir(directory);
			const blocked =
				normDir !== '' &&
				(normDir.split('/').some((seg) => skip.has(seg)) ||
					excluded.some((item) => within(normDir, item)));
			if (blocked) {
				for (const path of walk(root, normDir, excluded)) fileSet.add(path);
			} else if (normDir === '') {
				for (const path of repoFiles) fileSet.add(path);
			} else {
				for (const path of repoFiles) if (within(path, normDir)) fileSet.add(path);
			}
		}
		files = [...fileSet];
	} else {
		const fileSet = new Set();
		for (const directory of config.discoveryRoots) {
			for (const path of walk(root, normalizeDir(directory), excluded)) fileSet.add(path);
		}
		files = [...fileSet];
	}
	const filesSet = new Set(files);
	const selected = files.filter((path) => manifests.has(path.split('/').at(-1)));
	const units = [];
	for (const path of selected) {
		// Nested CMake files describe targets, not separate distributions.
		if (
			path.endsWith('CMakeLists.txt') &&
			!/\bproject\s*\([^)]*\bVERSION\b/is.test(read(join(root, path)))
		)
			continue;
		if (config.quarantine.some((item) => within(path, typeof item === 'string' ? item : item.path)))
			continue;
		const entry = classification(path, config);
		if (!entry) {
			fail(`Unclassified distribution ${path}; classify or explicitly quarantine it`);
			continue;
		}
		if (
			!['foundation', 'integration', 'endpoint', 'example'].includes(entry.layer) ||
			(entry.layer === 'foundation' && !config.families.includes(entry.family))
		) {
			fail(`Invalid classification ${path}`);
			continue;
		}
		try {
			const unit = loadUnit(root, entry);
			const sublayer = assignSublayer(unit, config.familyRules);
			if (sublayer === null) {
				fail(`Unclassified sublayer for ${unit.name} in family ${unit.family} (${path})`);
			} else if (sublayer !== undefined) {
				const allowedMap = config.familyRules[unit.family]?.allowed ?? {};
				if (!Object.hasOwn(allowedMap, sublayer)) {
					fail(`Unknown sublayer "${sublayer}" for ${unit.name} in family ${unit.family}`);
				}
				unit.sublayer = sublayer;
			}
			units.push(unit);
		} catch (error) {
			fail(`${path}: ${error.message}`);
		}
	}
	for (const entry of config.units)
		if (!units.some((unit) => unit.manifestPath === entry.manifest))
			fail(`Configured distribution missing or excluded: ${entry.manifest}`);
	const byName = new Map(units.map((unit) => [`${unit.registry}:${unit.name}`, unit]));
	if (byName.size !== units.length)
		fail('Duplicate registry/package identity in architecture units');
	const unitsByDepth = [...units].sort((a, b) => b.directory.length - a.directory.length);
	const unitByDirectory = new Map();
	for (const unit of unitsByDepth) {
		if (!unitByDirectory.has(unit.directory)) unitByDirectory.set(unit.directory, unit);
	}
	function ownerRel(relPath) {
		let current = relPath;
		while (true) {
			const found = unitByDirectory.get(current);
			if (found) return found;
			const idx = current.lastIndexOf('/');
			if (idx === -1) break;
			current = current.slice(0, idx);
		}
		return undefined;
	}
	const owner = (path) => ownerRel(slash(relative(resolvedRoot, resolve(path))));

	const jsFilesByUnit = new Map();
	const pyFilesByUnit = new Map();
	for (const path of files) {
		if (/\.[cm]?[jt]sx?$/.test(path)) {
			const u = ownerRel(path);
			if (u?.format === 'npm') {
				let list = jsFilesByUnit.get(u);
				if (!list) {
					list = [];
					jsFilesByUnit.set(u, list);
				}
				list.push(path);
			}
		} else if (path.endsWith('.py')) {
			const u = ownerRel(path);
			if (u?.format === 'python') {
				let list = pyFilesByUnit.get(u);
				if (!list) {
					list = [];
					pyFilesByUnit.set(u, list);
				}
				list.push(path);
			}
		}
	}

	const tsHost = createCachedTsHost(resolvedRoot);
	const getCanonicalFileName = tsHost.useCaseSensitiveFileNames
		? (fileName) => fileName
		: (fileName) => fileName.toLowerCase();
	const parsedImportsCache = new Map();
	const kernelEdgesCache = new Map();
	const loamAppTextCache = new Map();
	const loamAppSourceCache = new Map();
	const kernelPrefix = `${KERNEL_SRC}/`;
	const loamAppPrefixes = APP_ROOTS.map((appRoot) => `${appRoot}/`);
	const caches = {
		fileExists: tsHost.fileExists,
		peekImports: (relPath) => parsedImportsCache.get(relPath),
		getImports(relPath, existingText) {
			const cached = parsedImportsCache.get(relPath);
			if (cached !== undefined) return cached;
			const text = existingText ?? read(join(root, relPath));
			const isLoamAppFile = loamAppPrefixes.some((prefix) => relPath.startsWith(prefix));
			if (isLoamAppFile) loamAppTextCache.set(relPath, text);
			const isKernelFile =
				relPath.startsWith(kernelPrefix) &&
				relPath.endsWith('.ts') &&
				!relPath.endsWith('.test.ts');
			const { specifiers, kernelEdges, source } = parseModuleImports(
				text,
				relPath,
				isKernelFile,
				isLoamAppFile
			);
			parsedImportsCache.set(relPath, specifiers);
			if (isKernelFile) kernelEdgesCache.set(relPath.slice(kernelPrefix.length), kernelEdges);
			if (isLoamAppFile && source) loamAppSourceCache.set(relPath, source);
			return specifiers;
		},
	};

	const graph = new Map(units.map((unit) => [unit, new Set()]));
	const buildGraph = new Map(units.map((unit) => [unit, new Set()]));
	const exemptions = (config.buildTimeExemptions ?? []).map((entry) => ({
		...entry,
		key: `${entry.from} -> ${entry.to}`,
	}));
	const usedExemptions = new Set();
	const runtimeExemptions = (config.runtimeExemptions ?? []).map((entry) => ({
		...entry,
		key: `${entry.from} -> ${entry.to}`,
	}));
	const usedRuntimeExemptions = new Set();

	function edge(from, to, context) {
		if (!to || from === to) return;
		graph.get(from).add(to);
		const key = `${from.name} -> ${to.name}`;
		const exempted = runtimeExemptions.find((entry) => entry.key === key);
		if (from.layer === 'foundation' && (to.layer !== 'foundation' || from.family !== to.family))
			fail(`${context}: foundation ${from.name} requires ${to.layer} ${to.name} (${to.family})`);
		if (from.layer === 'integration' && to.layer === 'endpoint')
			fail(`${context}: integration ${from.name} requires endpoint ${to.name}`);
		if (from.layer === 'example' && to.layer === 'endpoint') {
			if (exempted) usedRuntimeExemptions.add(key);
			else fail(`${context}: example ${from.name} requires endpoint ${to.name}`);
		}
		if (from.layer !== 'example' && to.layer === 'example') {
			if (exempted) usedRuntimeExemptions.add(key);
			else fail(`${context}: ${from.layer} ${from.name} requires example ${to.name}`);
		}
		if (from.family === to.family && from.sublayer && to.sublayer) {
			const allowed = config.familyRules?.[from.family]?.allowed?.[from.sublayer] ?? [];
			if (!allowed.includes(to.sublayer))
				fail(
					`${context}: ${from.family} sublayer "${from.sublayer}" (${from.name}) may not depend on "${to.sublayer}" (${to.name})`
				);
		}
	}

	function buildEdge(from, to, context) {
		if (!to || from === to) return;
		buildGraph.get(from).add(to);
		const key = `${from.name} -> ${to.name}`;
		const exempted = exemptions.find((entry) => entry.key === key);
		const forbiddenFoundation = from.layer === 'foundation' && to.layer !== 'foundation';
		const forbiddenExample = from.layer === 'example' && to.layer === 'endpoint';
		const forbiddenToExample = from.layer !== 'example' && to.layer === 'example';
		let forbiddenSublayer = false;
		if (from.family === to.family && from.sublayer && to.sublayer) {
			const rules = config.familyRules?.[from.family];
			const allowed = rules?.buildAllowed?.[from.sublayer] ?? rules?.allowed?.[from.sublayer] ?? [];
			if (!allowed.includes(to.sublayer)) forbiddenSublayer = true;
		}
		if (forbiddenFoundation || forbiddenExample || forbiddenToExample || forbiddenSublayer) {
			if (exempted) {
				usedExemptions.add(key);
				return;
			}
			if (forbiddenSublayer) {
				fail(
					`${context}: build-time edge violates ${from.family} sublayer "${from.sublayer}" (${from.name}) -> "${to.sublayer}" (${to.name})`
				);
			} else {
				fail(
					`${context}: build-time edge from ${from.layer} ${from.name} to ${to.layer} ${to.name} (${to.family}) is refused`
				);
			}
		}
	}

	for (const unit of units) {
		for (const dependency of unit.requirements)
			edge(
				unit,
				byName.get(`${dependency.registry}:${dependency.name}`),
				`${unit.manifestPath} dependency`
			);
		for (const dependency of unit.devRequirements)
			buildEdge(
				unit,
				byName.get(`${dependency.registry}:${dependency.name}`),
				`${unit.manifestPath} devDependency`
			);
		for (const name of unit.configurationDependencies ?? []) {
			const target = units.find((other) => other.name === name);
			if (!target) fail(`${unit.manifestPath}: unknown configuration dependency ${name}`);
			else edge(unit, target, `${unit.manifestPath} configuration`);
		}
		if (unit.format !== 'npm') {
			const checkPaths = (value, isDev = false) => {
				if (!value || typeof value !== 'object') return;
				for (const [key, nested] of Object.entries(value)) {
					if (key === 'path' && typeof nested === 'string') {
						const target = owner(resolve(root, unit.directory, nested));
						if (isDev) buildEdge(unit, target, `${unit.manifestPath} native dev path`);
						else edge(unit, target, `${unit.manifestPath} native path`);
					} else if (key === 'dev-dependencies') {
						checkPaths(nested, true);
					} else {
						checkPaths(nested, isDev);
					}
				}
			};
			if (unit.format === 'rust') checkPaths(unit.data, false);
			for (const path of unit.data['build-system']?.['backend-path'] ?? [])
				edge(
					unit,
					owner(resolve(root, unit.directory, path)),
					`${unit.manifestPath} build backend`
				);
			continue;
		}
		for (const entry of exportEntries(unit.data.exports ?? {})) {
			if (
				!entry.target.startsWith('./') ||
				!within(slash(relative(root, resolve(root, unit.directory, entry.target))), unit.directory)
			)
				fail(`${unit.manifestPath}: export target escapes package ${entry.target}`);
		}
		for (const field of ['main', 'types', 'typings'])
			if (
				unit.data[field] &&
				!within(
					slash(relative(root, resolve(root, unit.directory, unit.data[field]))),
					unit.directory
				)
			)
				fail(`${unit.manifestPath}: ${field} target escapes package`);
		const configPath = join(resolvedRoot, unit.directory, 'tsconfig.json');
		let options = {};
		if (tsHost.fileExists(configPath)) {
			const parsed = ts.readConfigFile(configPath, tsHost.readFile);
			if (parsed.error) fail(`${unit.directory}/tsconfig.json: cannot parse config`);
			else
				options = ts.parseJsonConfigFileContent(parsed.config, tsHost, dirname(configPath)).options;
			for (const paths of Object.values(options.paths ?? {}))
				for (const path of paths) {
					const target = owner(
						resolve(options.baseUrl ?? dirname(configPath), path.replace(/\*.*$/, ''))
					);
					edge(unit, target, `${unit.directory}/tsconfig.json path mapping`);
				}
		}
		const resolutionCache = ts.createModuleResolutionCache(
			join(resolvedRoot, unit.directory),
			getCanonicalFileName,
			options
		);
		for (const field of ['imports', 'config']) {
			if (!unit.data[field]) continue;
			const value = JSON.stringify(unit.data[field]);
			for (const other of units) {
				if (other === unit) continue;
				if (value.includes(other.name) || value.includes(other.directory))
					edge(unit, other, `${unit.manifestPath} ${field}`);
			}
		}
		const scriptEntries = Object.entries(unit.data.scripts ?? {});
		if (scriptEntries.length > 0) {
			const relByOther = units.map((other) =>
				other === unit ? '' : slash(relative(unit.directory, other.directory))
			);
			for (const [name, command] of scriptEntries) {
				const isInstallHook = /^(preinstall|install|postinstall|prepare)$/.test(name);
				for (let index = 0; index < units.length; index++) {
					const other = units[index];
					if (other === unit) continue;
					const rel = relByOther[index];
					if (isInstallHook) {
						if (
							command.includes(other.name) ||
							command.includes(other.directory) ||
							command.includes(rel)
						)
							edge(unit, other, `${unit.manifestPath} ${name} hook`);
					} else if (mentionsUnit(command, rel, other)) {
						buildEdge(unit, other, `${unit.manifestPath} script "${name}"`);
					}
				}
				if (isInstallHook) {
					for (const match of command.matchAll(/(?:node|tsx|ts-node)\s+([^\s;&|]+\.[cm]?[jt]s)/g)) {
						const path = resolve(root, unit.directory, match[1]);
						const target = owner(path);
						if (target !== unit) edge(unit, target, `${unit.manifestPath} ${name} hook path`);
						else if (tsHost.fileExists(path)) {
							const hookRel = slash(relative(resolvedRoot, path));
							for (const specifier of caches.getImports(hookRel))
								inspectImport(unit, specifier, path, options, resolutionCache, false);
						}
					}
				}
			}
		}

		function inspectImport(from, specifier, path, compilerOptions, moduleCache, isBuildTime) {
			if (specifier.startsWith('node:') || builtinModules.includes(specifier)) return;
			const name = packageName(specifier);
			const target = byName.get(`npm:${name}`);
			if (target && target !== from) {
				if (isBuildTime) {
					buildEdge(from, target, `${slash(relative(resolvedRoot, path))} build-time import`);
					return;
				}
				const declared = ['dependencies', 'optionalDependencies', 'peerDependencies'].some(
					(field) => Object.hasOwn(from.data[field] ?? {}, name)
				);
				if (!declared)
					fail(`${slash(relative(resolvedRoot, path))}: undeclared package import ${specifier}`);
				if (!publicImport(target, specifier))
					fail(`${slash(relative(resolvedRoot, path))}: non-public package import ${specifier}`);
				edge(from, target, `${slash(relative(resolvedRoot, path))} import/type reference`);
				return;
			}
			const resolved = ts.resolveModuleName(specifier, path, compilerOptions, tsHost, moduleCache)
				.resolvedModule?.resolvedFileName;
			const destination =
				resolved ??
				(specifier.startsWith('.')
					? resolve(dirname(path), specifier)
					: isAbsolute(specifier)
						? specifier
						: null);
			const pathOwner = destination && owner(destination);
			if (pathOwner && pathOwner !== from) {
				if (isBuildTime) {
					buildEdge(from, pathOwner, `${slash(relative(resolvedRoot, path))} build-time path`);
				} else {
					fail(
						`${slash(relative(resolvedRoot, path))}: cross-package source/alias bypass ${specifier}`
					);
					edge(from, pathOwner, path);
				}
			}
		}

		for (const path of jsFilesByUnit.get(unit) ?? []) {
			const isRuntimeSrc =
				within(path, `${unit.directory}/src`) &&
				!/(?:^|\/)(?:__tests__|fixtures)(?:\/)|\.(?:test|spec|stories)\./.test(path);
			const absPath = join(resolvedRoot, path);
			for (const specifier of caches.getImports(path))
				inspectImport(unit, specifier, absPath, options, resolutionCache, !isRuntimeSrc);
		}
	}

	for (const unit of units.filter((item) => item.format === 'python')) {
		const modules = new Map(
			units
				.filter((item) => item.format === 'python')
				.flatMap((item) =>
					(item.pythonModules ?? [item.name.replaceAll('-', '_')]).map((name) => [name, item])
				)
		);
		for (const path of pyFilesByUnit.get(unit) ?? []) {
			const isRuntimeSrc = within(path, `${unit.directory}/src`);
			// Static syntax only; discard multiline docstrings before matching statements.
			const text = read(join(root, path)).replace(/(["']{3})[\s\S]*?\1/g, '');
			for (const match of text.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import\s+([^\n#]+))/gm)) {
				for (const module of match[1]
					? [match[1]]
					: match[2].split(',').map((value) => value.trim().split(/\s/)[0])) {
					const target = modules.get(module.split('.')[0]);
					if (target && target !== unit) {
						if (isRuntimeSrc) {
							if (!unit.requirements.some((item) => item.name === target.name))
								fail(`${path}: undeclared Python import ${module}`);
							edge(unit, target, `${path} import/type reference`);
						} else {
							buildEdge(unit, target, `${path} build-time Python import`);
						}
					}
				}
			}
		}
		for (const [rawName, value] of Object.entries(unit.data.tool?.uv?.sources ?? {}))
			if (value.path) {
				const name = registryName('pypi', rawName);
				const target = owner(resolve(root, unit.directory, value.path));
				const development = unit.devRequirements.some((item) => item.name === name);
				if (development && !unit.requirements.some((item) => item.name === name)) {
					buildEdge(unit, target, `${unit.manifestPath} dev editable source`);
					continue;
				}
				if (target && !unit.requirements.some((item) => item.name === name))
					fail(`${unit.manifestPath}: undeclared editable source ${rawName}`);
				edge(unit, target, `${unit.manifestPath} editable source`);
			}
	}
	for (const entry of exemptions) {
		if (!usedExemptions.has(entry.key)) {
			fail(
				`Stale buildTimeExemption ${entry.key}: no matching forbidden build-time edge remains; delete the entry`
			);
		}
	}
	for (const entry of runtimeExemptions) {
		if (!usedRuntimeExemptions.has(entry.key)) {
			fail(
				`Stale runtimeExemption ${entry.key}: no matching forbidden runtime edge remains; delete the entry`
			);
		}
	}

	checkLanes(resolvedRoot, config, files, filesSet, units, fail, caches);
	checkOneWay(root, config, repoFiles, units, fail, caches);
	for (const start of units) {
		const visit = (current, seen) => {
			for (const next of graph.get(current)) {
				if (next === start) {
					if (start.layer === 'endpoint') fail(`Endpoint dependency cycle involving ${start.name}`);
					continue;
				}
				if (seen.has(next)) continue;
				if (
					start.layer === 'foundation' &&
					(next.layer !== 'foundation' || next.family !== start.family)
				)
					fail(
						`${start.name}: transitive foundation coupling through ${current.name} to ${next.name}`
					);
				visit(next, new Set([...seen, next]));
			}
		};
		visit(start, new Set([start]));
	}
	const kernelDomains = checkKernelDomains(root, KERNEL_SRC, {
		getInternalEdges: (rel) => kernelEdgesCache.get(rel),
	});
	for (const error of kernelDomains.errors) fail(error);
	const boundaryFiles = repoFiles ?? files;
	const hasLoamAppManifest = boundaryFiles.some(
		(file) =>
			loamAppPrefixes.some((prefix) => file.startsWith(prefix)) &&
			(file.endsWith('/loam-app.toml') || /\/manifests\/[^/]+\.toml$/.test(file))
	);
	if (hasLoamAppManifest || existsSync(join(root, DEFAULT_ALLOWLIST))) {
		const loamAppState = checkLoamAppState(root, {
			repoFiles: boundaryFiles,
			readText: (relPath) => loamAppTextCache.get(relPath) ?? read(join(root, relPath)),
			getSourceFile: (relPath) => loamAppSourceCache.get(relPath),
		});
		for (const error of loamAppState.errors) fail(error);
	}
	return {
		errors: [...new Set(errors)],
		units,
		// Direct repository-owned runtime edges per unit name; third-party packages are not units.
		dependencies: Object.fromEntries(
			units.map((unit) => [unit.name, [...graph.get(unit)].map((target) => target.name).sort()])
		),
		// Direct repository-owned build-time edges (devDependencies, tests, scripts, non-src files).
		buildTimeDependencies: Object.fromEntries(
			units.map((unit) => [
				unit.name,
				[...buildGraph.get(unit)].map((target) => target.name).sort(),
			])
		),
		coverage: coverageMap(units),
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	try {
		const result = checkBoundaries(process.cwd());
		if (process.argv.includes('--coverage')) console.log(JSON.stringify(result.coverage, null, 2));
		const shown = process.argv.indexOf('--dependencies');
		if (shown !== -1) {
			const name = process.argv[shown + 1];
			if (!name || !Object.hasOwn(result.dependencies, name))
				throw new Error(`--dependencies needs a classified unit name, got ${name ?? 'nothing'}`);
			console.log(`${name} -> ${result.dependencies[name].join(', ') || '(none)'}`);
		}
		const shownBuild = process.argv.indexOf('--build-dependencies');
		if (shownBuild !== -1) {
			const name = process.argv[shownBuild + 1];
			if (name && !name.startsWith('--')) {
				if (!Object.hasOwn(result.buildTimeDependencies, name))
					throw new Error(`--build-dependencies needs a classified unit name, got ${name}`);
				console.log(
					`${name} (build) -> ${result.buildTimeDependencies[name].join(', ') || '(none)'}`
				);
			} else {
				for (const [unitName, deps] of Object.entries(result.buildTimeDependencies))
					if (deps.length > 0) console.log(`${unitName} (build) -> ${deps.join(', ')}`);
			}
		}
		for (const error of result.errors) console.error(`✘ ${error}`);
		if (result.errors.length) process.exitCode = 1;
		else if (!process.argv.includes('--coverage') && shownBuild === -1)
			console.log(
				`✓ Static boundaries: ${result.units.length} classified distributions; isolated consumer evidence remains separate`
			);
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
