/**
 * Pure Node parsers for `check-test-discovery.mjs`: globs, runner configs (Vitest, Vite,
 * Playwright, Jest, pytest, Cargo, CMake), workspace manifests, CI/hook shell commands and the
 * discovery register.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { maskSource } from './check-test-quarantine.mjs';

export const CPP_TEST_FILE = /\.(?:cpp|cc|cxx)$/;

export const INSTALL_COMMANDS = [
	['pnpm-lock.yaml', 'pnpm install'],
	['package-lock.json', 'npm ci'],
	['yarn.lock', 'yarn install'],
	['bun.lock', 'bun install'],
	['bun.lockb', 'bun install'],
];

export const UV_VALUE_FLAGS = new Set([
	'--directory',
	'--extra',
	'--group',
	'--index',
	'--package',
	'--project',
	'--python',
	'--resolution',
	'--with',
	'--with-editable',
	'--with-requirements',
]);

export const PYTEST_VALUE_FLAGS = new Set([
	'-c',
	'-k',
	'-m',
	'-n',
	'-o',
	'-p',
	'-W',
	'--asyncio-mode',
	'--basetemp',
	'--confcutdir',
	'--cov',
	'--cov-config',
	'--cov-fail-under',
	'--cov-report',
	'--deselect',
	'--durations',
	'--durations-min',
	'--import-mode',
	'--junitxml',
	'--log-cli-level',
	'--log-level',
	'--maxfail',
	'--numprocesses',
	'--override-ini',
	'--rootdir',
	'--tb',
]);

export const CONFIG_NAMES = {
	vitest: [
		'vitest.config.ts',
		'vitest.config.mts',
		'vitest.config.cts',
		'vitest.config.js',
		'vitest.config.mjs',
		'vitest.config.cjs',
		'vite.config.ts',
		'vite.config.mts',
		'vite.config.cts',
		'vite.config.js',
		'vite.config.mjs',
		'vite.config.cjs',
	],
	playwright: [
		'playwright.config.ts',
		'playwright.config.mts',
		'playwright.config.js',
		'playwright.config.mjs',
		'playwright.config.cjs',
	],
	jest: [
		'jest.config.ts',
		'jest.config.mts',
		'jest.config.js',
		'jest.config.mjs',
		'jest.config.cjs',
		'jest.config.json',
	],
};

/** Non-hook top-level keys in `lefthook.yml`. */
const LEFTHOOK_META_KEYS = new Set([
	'assert_lefthook_installed',
	'colors',
	'extends',
	'min_version',
	'no_tty',
	'output',
	'rc',
	'remote',
	'remotes',
	'skip_output',
	'source_dir',
	'source_dir_local',
	'templates',
]);

/** Normalizes a repository-relative path to git's forward-slash form with no leading `./`. */
export const gitPath = (value) =>
	value
		.replaceAll('\\', '/')
		.replace(/^(\.\/)+/, '')
		.replace(/\/+$/, '');

export const joinPosix = (base, rel) => {
	const cleaned = rel.replaceAll('\\', '/');
	const joined =
		!base || base === '.' ? posix.normalize(cleaned) : posix.normalize(`${base}/${cleaned}`);
	return joined === '.' ? '' : joined.replace(/^(\.\/)+/, '').replace(/\/+$/, '');
};

export const under = (file, prefix) => !prefix || file === prefix || file.startsWith(`${prefix}/`);

export const dirOf = (file) => {
	const dir = posix.dirname(file);
	return dir === '.' ? '' : dir;
};

export function readText(root, file) {
	try {
		return readFileSync(resolve(root, file), 'utf8');
	} catch {
		return null;
	}
}

export function findMatching(text, openIndex, openChar, closeChar) {
	let depth = 0;
	for (let i = openIndex; i < text.length; i++) {
		if (text[i] === openChar) depth += 1;
		else if (text[i] === closeChar && --depth === 0) return i;
	}
	return -1;
}

export function splitTopLevel(text, sep) {
	const parts = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === '{' || c === '(' || c === '[') depth += 1;
		else if (c === '}' || c === ')' || c === ']') depth -= 1;
		else if (c === sep && depth === 0) {
			parts.push(text.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(text.slice(start));
	return parts;
}

/** Converts a glob pattern (`**`, `*`, `?`, `{a,b}`, `?(a|b)`, `@(a|b)`, `[...]`) to a RegExp. */
export function globToRegExp(glob) {
	const clean = gitPath(glob);
	const convert = (src) => {
		let out = '';
		for (let i = 0; i < src.length; i++) {
			const c = src[i];
			if (c === '*' && src[i + 1] === '*') {
				const slash = src[i + 2] === '/' && (i === 0 || src[i - 1] === '/');
				out += slash ? '(?:.*/)?' : '.*';
				i += slash ? 2 : 1;
			} else if ((c === '?' || c === '@') && src[i + 1] === '(') {
				const close = findMatching(src, i + 1, '(', ')');
				if (close !== -1) {
					const alts = splitTopLevel(src.slice(i + 2, close), '|').map(convert);
					out += c === '?' ? `(?:${alts.join('|')})?` : `(?:${alts.join('|')})`;
					i = close;
				} else {
					out += c === '?' ? '[^/]' : '@';
				}
			} else if (c === '{') {
				const close = findMatching(src, i, '{', '}');
				if (close !== -1) {
					const alts = splitTopLevel(src.slice(i + 1, close), ',').map(convert);
					out += `(?:${alts.join('|')})`;
					i = close;
				} else {
					out += '\\{';
				}
			} else if (c === '[') {
				const close = src.indexOf(']', i + 1);
				if (close !== -1) {
					out += src.slice(i, close + 1);
					i = close;
				} else {
					out += '\\[';
				}
			} else if (c === '*') out += '[^/]*';
			else if (c === '?') out += '[^/]';
			else out += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
		}
		return out;
	};
	return new RegExp(`^${convert(clean)}$`);
}

// ---------------------------------------------------------------------------
// JS/TS literal & object extractors (masked structure, raw string slices)
// ---------------------------------------------------------------------------

export function extractQuotedString(raw, masked) {
	const start = masked.search(/\S/);
	if (start === -1) return null;
	const end = masked.trimEnd().length;
	const token = raw.slice(start, end);
	if (
		token.length >= 2 &&
		((token.startsWith("'") && token.endsWith("'")) ||
			(token.startsWith('"') && token.endsWith('"')) ||
			(token.startsWith('`') && token.endsWith('`') && !token.includes('${')))
	) {
		return token.slice(1, -1);
	}
	return null;
}

function extractStringArray(raw, masked, constArrays = new Map()) {
	const values = [];
	const innerRaw = raw.slice(1, -1);
	const innerMasked = masked.slice(1, -1);
	let offset = 0;
	for (const itemMasked of splitTopLevel(innerMasked, ',')) {
		const itemRaw = innerRaw.slice(offset, offset + itemMasked.length);
		offset += itemMasked.length + 1;
		const trimmed = itemMasked.trim();
		if (!trimmed) continue;
		const spread = /^\.\.\.\s*([A-Za-z_$][\w$]*)$/.exec(trimmed);
		if (spread) {
			const expanded = constArrays.get(spread[1]);
			if (expanded) values.push(...expanded);
			continue;
		}
		const str = extractQuotedString(itemRaw, itemMasked);
		if (str !== null) values.push(str);
	}
	return values;
}

function extractConstStringArrays(raw, masked) {
	const result = new Map();
	for (const match of masked.matchAll(
		/\b(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*\[/g
	)) {
		const open = match.index + match[0].length - 1;
		const close = findMatching(masked, open, '[', ']');
		if (close === -1) continue;
		result.set(
			match[1],
			extractStringArray(raw.slice(open, close + 1), masked.slice(open, close + 1), result)
		);
	}
	return result;
}

function findTopLevelColon(masked) {
	let depth = 0;
	for (let i = 0; i < masked.length; i++) {
		const c = masked[i];
		if (c === '(' || c === '[' || c === '{') depth += 1;
		else if (c === ')' || c === ']' || c === '}') depth -= 1;
		else if (c === ':' && depth === 0) return i;
	}
	return -1;
}

function extractObjectProperties(raw, masked) {
	const props = new Map();
	const spreads = [];
	const bodyRaw = raw.slice(1, -1);
	const bodyMasked = masked.slice(1, -1);
	let offset = 0;
	for (const segMasked of splitTopLevel(bodyMasked, ',')) {
		const segRaw = bodyRaw.slice(offset, offset + segMasked.length);
		offset += segMasked.length + 1;
		const trimmed = segMasked.trim();
		if (!trimmed) continue;
		if (trimmed.startsWith('...')) {
			spreads.push(trimmed.slice(3).trim());
			continue;
		}
		const colon = findTopLevelColon(segMasked);
		if (colon === -1) continue;
		const keyMasked = segMasked.slice(0, colon);
		const keyStart = keyMasked.search(/\S/);
		if (keyStart === -1) continue;
		const key = segRaw.slice(keyStart, keyMasked.trimEnd().length).replace(/^['"]|['"]$/g, '');
		props.set(key, { raw: segRaw.slice(colon + 1), masked: segMasked.slice(colon + 1) });
	}
	return { props, spreads };
}

/**
 * Finds the exported config object literal, handling plain objects, `defineConfig({ ... })` and
 * top-level arrow/function callbacks (`defineConfig(({ mode }) => ({ ... }))`) without being
 * misled by arrow functions nested inside config properties (e.g. `onConsoleLog: () => false`).
 */
function findDefaultObject(raw, masked) {
	const exp = /\bexport\s+default\b|\bmodule\.exports\s*=/.exec(masked);
	let pos = exp ? exp.index + exp[0].length : 0;
	// Skip optional wrapper call such as `defineConfig(`.
	const wrapper = /^\s*(?:[A-Za-z_$][\w$.]*\s*\(\s*)?/.exec(masked.slice(pos));
	if (wrapper) pos += wrapper[0].length;

	const rest = masked.slice(pos);
	// Check whether the exported value itself is a callback (`(params) => ...`, `env => ...`, `function(...)`).
	const fnCallback = /^(?:async\s+)?function\b[^(]*\(/.exec(rest);
	if (fnCallback) {
		const closeParen = findMatching(masked, pos + fnCallback[0].length - 1, '(', ')');
		if (closeParen !== -1) {
			const ret = /\breturn\s*\{/.exec(masked.slice(closeParen + 1));
			if (ret) pos = closeParen + 1 + ret.index + ret[0].length - 1;
		}
	} else {
		const asyncPrefix = /^(?:async\s+)?/.exec(rest)?.[0].length ?? 0;
		const head = pos + asyncPrefix;
		let afterArrow = -1;
		if (masked[head] === '(') {
			const closeParen = findMatching(masked, head, '(', ')');
			const arrow =
				closeParen === -1 ? null : /^\s*(?::[^{=]+)?=>/.exec(masked.slice(closeParen + 1));
			if (arrow) afterArrow = closeParen + 1 + arrow[0].length;
		} else {
			const identArrow = /^[A-Za-z_$][\w$]*\s*=>/.exec(masked.slice(head));
			if (identArrow) afterArrow = head + identArrow[0].length;
		}
		if (afterArrow !== -1) {
			pos = afterArrow;
			if (masked.slice(pos).trimStart().startsWith('{')) {
				const ret = /\breturn\s*\{/.exec(masked.slice(pos));
				if (ret) pos += ret.index + ret[0].length - 1;
			}
		}
	}

	const brace = masked.indexOf('{', pos);
	if (brace === -1) return null;
	const close = findMatching(masked, brace, '{', '}');
	if (close === -1) return null;
	return { raw: raw.slice(brace, close + 1), masked: masked.slice(brace, close + 1) };
}

function extractDefaultImports(raw, masked) {
	const imports = new Map();
	for (const match of masked.matchAll(/\bimport\s+([A-Za-z_$][\w$]*)\s+from\s+(['"][^'"]*['"])/g)) {
		const spec = /from\s+['"]([^'"]+)['"]/.exec(
			raw.slice(match.index, match.index + match[0].length)
		);
		if (spec) imports.set(match[1], spec[1]);
	}
	return imports;
}

export function resolveRelativeJsFile(root, fromFile, spec, fileSet) {
	if (!spec.startsWith('.')) return null;
	const base = joinPosix(dirOf(fromFile), spec);
	const stripped = base.replace(/\.[cm]?[jt]sx?$/, '');
	for (const candidate of [
		base,
		`${base}.ts`,
		`${base}.mts`,
		`${base}.js`,
		`${base}.mjs`,
		`${stripped}.ts`,
		`${stripped}.mts`,
		`${stripped}.js`,
		`${stripped}.mjs`,
		`${base}/index.ts`,
		`${base}/index.js`,
	]) {
		if (fileSet ? fileSet.has(candidate) : existsSync(resolve(root, candidate))) return candidate;
	}
	return null;
}

const readArrayProp = (prop, constArrays) => {
	if (!prop) return null;
	const open = prop.masked.indexOf('[');
	const close = open === -1 ? -1 : findMatching(prop.masked, open, '[', ']');
	return close === -1
		? null
		: extractStringArray(
				prop.raw.slice(open, close + 1),
				prop.masked.slice(open, close + 1),
				constArrays
			);
};

// ---------------------------------------------------------------------------
// Runner config parsers
// ---------------------------------------------------------------------------

export function parseVitestConfig(text, file = '', rootDir = null, visited = new Set()) {
	const masked = maskSource(text);
	const isStorybook = /\bstorybookTest\s*\(/.test(masked);
	const constArrays = extractConstStringArrays(text, masked);
	const imports = extractDefaultImports(text, masked);
	const outer = findDefaultObject(text, masked);
	if (!outer) {
		const exp = /\bexport\s+default\b/.exec(masked);
		const open = exp ? masked.indexOf('[', exp.index) : -1;
		const close = open === -1 ? -1 : findMatching(masked, open, '[', ']');
		if (close !== -1) {
			const entries = extractStringArray(
				text.slice(open, close + 1),
				masked.slice(open, close + 1),
				constArrays
			).map((value) => ({ kind: 'path', value }));
			return {
				hasTest: true,
				isStorybook,
				root: null,
				include: null,
				exclude: [],
				projects: entries,
			};
		}
		return { hasTest: false, isStorybook, root: null, include: null, exclude: [], projects: [] };
	}

	const { props: outerProps } = extractObjectProperties(outer.raw, outer.masked);
	const rootProp = outerProps.get('root');
	const configRoot = rootProp ? extractQuotedString(rootProp.raw, rootProp.masked) : null;
	const testProp = outerProps.get('test');
	if (!testProp) {
		return {
			hasTest: false,
			isStorybook,
			root: configRoot,
			include: null,
			exclude: [],
			projects: [],
		};
	}
	const openBrace = testProp.masked.indexOf('{');
	const closeBrace = openBrace === -1 ? -1 : findMatching(testProp.masked, openBrace, '{', '}');
	if (closeBrace === -1) {
		return {
			hasTest: true,
			isStorybook,
			root: configRoot,
			include: null,
			exclude: [],
			projects: [],
		};
	}

	const { props: testProps, spreads } = extractObjectProperties(
		testProp.raw.slice(openBrace, closeBrace + 1),
		testProp.masked.slice(openBrace, closeBrace + 1)
	);

	let inheritedInclude = null;
	let inheritedExclude = [];
	if (rootDir && file && !visited.has(file)) {
		visited.add(file);
		for (const spread of spreads) {
			const ident = /^([A-Za-z_$][\w$]*)\.test\b/.exec(spread)?.[1];
			if (!ident || !imports.has(ident)) continue;
			const target = resolveRelativeJsFile(rootDir, file, imports.get(ident), null);
			const baseText = target ? readText(rootDir, target) : null;
			if (!baseText) continue;
			const baseParsed = parseVitestConfig(baseText, target, rootDir, visited);
			if (baseParsed.include) inheritedInclude = baseParsed.include;
			if (baseParsed.exclude.length > 0) inheritedExclude = [...baseParsed.exclude];
		}
	}

	const projects = [];
	const projectsProp = testProps.get('projects');
	if (projectsProp) {
		const open = projectsProp.masked.indexOf('[');
		const close = open === -1 ? -1 : findMatching(projectsProp.masked, open, '[', ']');
		if (close !== -1) {
			const innerRaw = projectsProp.raw.slice(open + 1, close);
			const innerMasked = projectsProp.masked.slice(open + 1, close);
			let offset = 0;
			for (const itemMasked of splitTopLevel(innerMasked, ',')) {
				const itemRaw = innerRaw.slice(offset, offset + itemMasked.length);
				offset += itemMasked.length + 1;
				if (!itemMasked.trim()) continue;
				const str = extractQuotedString(itemRaw, itemMasked);
				if (str !== null) {
					projects.push({ kind: 'path', value: str });
					continue;
				}
				const bOpen = itemMasked.indexOf('{');
				const bClose = bOpen === -1 ? -1 : findMatching(itemMasked, bOpen, '{', '}');
				if (bClose === -1) continue;
				const { props: pProps } = extractObjectProperties(
					itemRaw.slice(bOpen, bClose + 1),
					itemMasked.slice(bOpen, bClose + 1)
				);
				const pRoot = pProps.get('root')
					? extractQuotedString(pProps.get('root').raw, pProps.get('root').masked)
					: null;
				const pTest = pProps.get('test');
				let targetProps = pProps;
				if (pTest) {
					const tOpen = pTest.masked.indexOf('{');
					const tClose = tOpen === -1 ? -1 : findMatching(pTest.masked, tOpen, '{', '}');
					if (tClose !== -1) {
						targetProps = extractObjectProperties(
							pTest.raw.slice(tOpen, tClose + 1),
							pTest.masked.slice(tOpen, tClose + 1)
						).props;
					}
				}
				const tRoot = targetProps.get('root')
					? extractQuotedString(targetProps.get('root').raw, targetProps.get('root').masked)
					: null;
				projects.push({
					kind: 'inline',
					root: tRoot ?? pRoot,
					include: readArrayProp(targetProps.get('include'), constArrays),
					exclude: readArrayProp(targetProps.get('exclude'), constArrays) ?? [],
				});
			}
		}
	}

	const testRootProp = testProps.get('root');
	return {
		hasTest: true,
		isStorybook,
		root:
			(testRootProp && extractQuotedString(testRootProp.raw, testRootProp.masked)) ?? configRoot,
		include: readArrayProp(testProps.get('include'), constArrays) ?? inheritedInclude,
		exclude: readArrayProp(testProps.get('exclude'), constArrays) ?? inheritedExclude,
		projects,
	};
}

export function parsePlaywrightConfig(text) {
	const masked = maskSource(text);
	const constArrays = extractConstStringArrays(text, masked);
	const outer = findDefaultObject(text, masked);
	if (!outer) return { testDir: '.', testMatch: null, testIgnore: [] };
	const { props } = extractObjectProperties(outer.raw, outer.masked);
	const dirProp = props.get('testDir');
	const parseMatcher = (prop) => {
		if (!prop) return null;
		const str = extractQuotedString(prop.raw, prop.masked);
		if (str !== null) return [{ kind: 'glob', value: str }];
		const arr = readArrayProp(prop, constArrays);
		if (arr) return arr.map((value) => ({ kind: 'glob', value }));
		const regexMatch = /^\/(.+)\/([a-z]*)$/.exec(prop.raw.trim());
		return regexMatch ? [{ kind: 'regex', value: new RegExp(regexMatch[1], regexMatch[2]) }] : null;
	};
	return {
		testDir: (dirProp && extractQuotedString(dirProp.raw, dirProp.masked)) ?? '.',
		testMatch: parseMatcher(props.get('testMatch')),
		testIgnore: parseMatcher(props.get('testIgnore')) ?? [],
	};
}

export function parseJestConfig(text) {
	const masked = maskSource(text);
	const constArrays = extractConstStringArrays(text, masked);
	const outer = findDefaultObject(text, masked);
	if (!outer) return { roots: ['.'], testMatch: null, testPathIgnorePatterns: [] };
	const { props } = extractObjectProperties(outer.raw, outer.masked);
	return {
		roots: (readArrayProp(props.get('roots'), constArrays) ?? ['.']).map(
			(r) => r.replace(/^<rootDir>\/?/, '') || '.'
		),
		testMatch: readArrayProp(props.get('testMatch'), constArrays)?.map((g) =>
			g.replace(/^<rootDir>\/?/, '')
		),
		testPathIgnorePatterns: readArrayProp(props.get('testPathIgnorePatterns'), constArrays) ?? [],
	};
}

function extractIniSection(text, headerRe, nextSectionRe) {
	const lines = text.split(/\r?\n/);
	const start = lines.findIndex((line) => headerRe.test(line));
	if (start === -1) return null;
	const body = [];
	for (let i = start + 1; i < lines.length; i++) {
		if (nextSectionRe.test(lines[i])) break;
		body.push(lines[i]);
	}
	return body;
}

export function parsePytestConfig(text, filename) {
	if (filename.endsWith('.toml')) {
		const body = extractIniSection(
			text,
			/^[ \t]*\[tool\.pytest\.ini_options\][ \t]*(?:#.*)?$/,
			/^[ \t]*\[+[^\]"'=,\s]+\]+[ \t]*(?:#.*)?$/
		);
		if (!body) return { configured: false, testpaths: null, norecursedirs: null };
		const section = body.join('\n');
		const readList = (key) => {
			const match = new RegExp(`^\\s*${key}\\s*=\\s*\\[([\\s\\S]*?)\\]`, 'm').exec(section);
			return match ? [...match[1].matchAll(/["']([^"']+)["']/g)].map((m) => gitPath(m[1])) : null;
		};
		return {
			configured: true,
			testpaths: readList('testpaths'),
			norecursedirs: readList('norecursedirs'),
		};
	}
	// pytest reads `[tool:pytest]` only in setup.cfg (rejecting legacy `[pytest]` there) and
	// `[pytest]` only in pytest.ini / tox.ini.
	const headerRe =
		posix.basename(filename) === 'setup.cfg'
			? /^[ \t]*\[tool:pytest\][ \t]*(?:[#;].*)?$/
			: /^[ \t]*\[pytest\][ \t]*(?:[#;].*)?$/;
	const body = extractIniSection(text, headerRe, /^\[[^\]]+\][ \t]*(?:[#;].*)?$/);
	if (!body) return { configured: false, testpaths: null, norecursedirs: null };
	const readIniList = (key) => {
		const keyRe = new RegExp(`^([ \\t]*)${key}[ \\t]*=[ \\t]*(.*)$`);
		const idx = body.findIndex((line) => keyRe.test(line));
		if (idx === -1) return null;
		const [, indent, first] = keyRe.exec(body[idx]);
		const chunks = [first];
		for (let i = idx + 1; i < body.length; i++) {
			const line = body[i];
			if (!line.trim() || /^[ \t]*[#;]/.test(line)) continue;
			if (/^[ \t]*/.exec(line)[0].length <= indent.length) break;
			chunks.push(line);
		}
		// pytest parses testpaths and norecursedirs as type="args" (whitespace-separated only).
		const items = chunks.join(' ').trim().split(/\s+/).filter(Boolean).map(gitPath);
		return items.length > 0 ? items : null;
	};
	return {
		configured: true,
		testpaths: readIniList('testpaths'),
		norecursedirs: readIniList('norecursedirs'),
	};
}

export function parseCargoToml(text) {
	const cleaned = text
		.split(/\r?\n/)
		.map((line) => line.replace(/#.*$/, ''))
		.join('\n');
	const pkgSection = /\[package\]([\s\S]*?)(?=\n\[|$)/.exec(cleaned)?.[1] ?? '';
	const wsSection = /\[workspace\]([\s\S]*?)(?=\n\[|$)/.exec(cleaned)?.[1] ?? '';
	const readArr = (sec, key) => {
		const m = new RegExp(`^\\s*${key}\\s*=\\s*\\[([\\s\\S]*?)\\]`, 'm').exec(sec);
		return m ? [...m[1].matchAll(/"([^"]+)"/g)].map((x) => gitPath(x[1])) : [];
	};
	const explicitTests = [];
	for (const match of cleaned.matchAll(/\[\[test\]\]([\s\S]*?)(?=\n\[|$)/g)) {
		const name = /^\s*name\s*=\s*"([^"]+)"/m.exec(match[1])?.[1] ?? null;
		const path = /^\s*path\s*=\s*"([^"]+)"/m.exec(match[1])?.[1];
		if (path) explicitTests.push({ name, path: gitPath(path) });
	}
	return {
		name: /^\s*name\s*=\s*"([^"]+)"/m.exec(pkgSection)?.[1] ?? null,
		autotests: /^\s*autotests\s*=\s*(true|false)\b/m.exec(pkgSection)?.[1] !== 'false',
		explicitTests,
		members: readArr(wsSection, 'members'),
		exclude: readArr(wsSection, 'exclude'),
	};
}

const CMAKE_VAR_REF = /^\$\{([A-Za-z_][A-Za-z0-9_.-]*)\}$/;
const CMAKE_NESTED_VAR = /\$\{[^}]*\$[{<]/;
const CMAKE_INLINE_VAR = /\$\{([A-Za-z_][A-Za-z0-9_.-]*)\}/g;
const CMAKE_MUTATING_CMDS = new Set([
	'file',
	'list',
	'string',
	'foreach',
	'aux_source_directory',
	'separate_arguments',
	'get_filename_component',
	'cmake_path',
]);
const CMAKE_LIST_PRESERVING_OPS = new Set([
	'APPEND',
	'PREPEND',
	'INSERT',
	'REVERSE',
	'SORT',
	'REMOVE_DUPLICATES',
]);
const CMAKE_LIST_OUTVAR_LAST_OPS = new Set(['GET', 'JOIN', 'LENGTH', 'FIND', 'SUBLIST']);
const CMAKE_PATH_READONLY_INPUT_OPS = new Set(['GET', 'HASH', 'COMPARE']);

function tokenizeCmakeArgs(body) {
	return [...body.matchAll(/"((?:\\.|[^"\\])*)"|([^\s]+)/g)].map((m) =>
		m[1] !== undefined
			? { value: m[1], quoted: true }
			: { value: m[2].replace(/^'|'$/g, ''), quoted: false }
	);
}

const replaceCmakeInline = (str, vars) =>
	str.replace(CMAKE_INLINE_VAR, (full, name) => {
		const items = vars.get(name);
		return items && items.length === 1 && !items[0].includes('$') ? items[0] : full;
	});

function expandCmakeToken({ value, quoted }, vars, inSet = false) {
	if (!value) return [];
	// Keep non-TARGET_FILE generator expressions whole so semicolons inside `$<...>` never split.
	if (value.includes('$<')) {
		return /^\$<TARGET_FILE:([^>]+)>$/i.test(value) && !CMAKE_NESTED_VAR.test(value)
			? [replaceCmakeInline(value, vars)]
			: [value];
	}
	const parts = !quoted || inSet ? value.split(';').filter(Boolean) : [value];
	const expanded = [];
	for (const part of parts) {
		const exact = CMAKE_VAR_REF.exec(part);
		if (exact) {
			const items = vars.get(exact[1]);
			if (!items) expanded.push(part);
			else if (quoted && !inSet) {
				if (items.length > 0) expanded.push(items.join(';'));
			} else expanded.push(...items);
			continue;
		}
		if (!part.includes('${') || CMAKE_NESTED_VAR.test(part)) {
			expanded.push(part);
			continue;
		}
		const replaced = replaceCmakeInline(part, vars);
		if ((!quoted || inSet) && !replaced.includes('$'))
			expanded.push(...replaced.split(';').filter(Boolean));
		else expanded.push(replaced);
	}
	return expanded;
}

function invalidateCmakeVars(fn, rawTokens, vars) {
	const dropBare = (tok) => {
		if (tok && !tok.quoted && tok.value && !tok.value.includes('$')) vars.delete(tok.value);
	};
	if (fn === 'list') {
		const op = rawTokens[0]?.value.toUpperCase();
		if (!op || CMAKE_LIST_PRESERVING_OPS.has(op)) return;
		if (CMAKE_LIST_OUTVAR_LAST_OPS.has(op)) dropBare(rawTokens.at(-1));
		else if (op === 'POP_BACK' || op === 'POP_FRONT')
			for (const tok of rawTokens.slice(1)) dropBare(tok);
		else dropBare(rawTokens[1]);
	} else if (fn === 'string' || fn === 'file') {
		for (const tok of rawTokens.slice(1)) dropBare(tok);
	} else if (fn === 'foreach') {
		const inIdx = rawTokens.findIndex((t) => !t.quoted && t.value === 'IN');
		for (const tok of rawTokens.slice(0, inIdx > 0 ? inIdx : 1)) dropBare(tok);
	} else if (fn === 'cmake_path') {
		const op = rawTokens[0]?.value.toUpperCase();
		const outIdx = rawTokens.findIndex((t) => !t.quoted && t.value === 'OUTPUT_VARIABLE');
		if (outIdx !== -1) dropBare(rawTokens[outIdx + 1]);
		else if (op && CMAKE_PATH_READONLY_INPUT_OPS.has(op)) dropBare(rawTokens.at(-1));
		else {
			dropBare(rawTokens[1]);
			if (op === 'NATIVE_PATH' || op === 'CONVERT') dropBare(rawTokens.at(-1));
		}
	} else {
		for (const tok of rawTokens) dropBare(tok);
	}
}

export function parseCmakeTestSources(root, projectDir, listedSet) {
	let hasAddTest = false;
	const testTargets = new Set();
	const targetSources = new Map();
	const targetDeps = new Map();
	const visited = new Set();

	const unwrapTarget = (token) => {
		const gen = /^\$<TARGET_FILE:([^>]+)>$/i.exec(token);
		return gen ? gen[1] : token;
	};

	const visitDir = (dir, inheritedVars = new Map()) => {
		const cmakeFile = joinPosix(dir, 'CMakeLists.txt');
		if (visited.has(cmakeFile) || !listedSet.has(cmakeFile)) return;
		visited.add(cmakeFile);
		const raw = readText(root, cmakeFile);
		if (!raw) return;
		const vars = new Map(inheritedVars);
		let defDepth = 0;
		const text = raw
			.split(/\r?\n/)
			.map((line) => line.replace(/#.*$/, ''))
			.join('\n');
		const pattern =
			/\b(function|endfunction|macro|endmacro|set|unset|file|list|string|foreach|aux_source_directory|separate_arguments|get_filename_component|cmake_path|add_subdirectory|add_executable|add_library|target_sources|add_test|gtest_discover_tests|catch_discover_tests|doctest_discover_tests|add_dependencies|target_link_libraries)\s*\(([^()]*)\)/gi;
		for (const match of text.matchAll(pattern)) {
			const fn = match[1].toLowerCase();
			if (fn === 'function' || fn === 'macro') {
				defDepth += 1;
				continue;
			}
			if (fn === 'endfunction' || fn === 'endmacro') {
				if (defDepth > 0) defDepth -= 1;
				continue;
			}
			const rawTokens = tokenizeCmakeArgs(match[2]);
			if (rawTokens.length === 0) continue;
			if (fn === 'set' || fn === 'unset') {
				const name = rawTokens[0].value;
				const rest = rawTokens.slice(1);
				if (
					defDepth > 0 ||
					!name ||
					name.includes('$') ||
					name.startsWith('ENV{') ||
					rest.some((t) => !t.quoted && (t.value === 'CACHE' || t.value === 'PARENT_SCOPE'))
				)
					continue;
				if (fn === 'unset' || rest.length === 0) vars.delete(name);
				else
					vars.set(
						name,
						rest.flatMap((t) => expandCmakeToken(t, vars, true))
					);
				continue;
			}
			if (CMAKE_MUTATING_CMDS.has(fn)) {
				if (defDepth === 0) invalidateCmakeVars(fn, rawTokens, vars);
				continue;
			}
			const tokens = rawTokens.flatMap((t) => expandCmakeToken(t, vars, false));
			if (tokens.length === 0) continue;
			if (fn === 'add_subdirectory' && !tokens[0].includes('$')) {
				visitDir(joinPosix(dir, tokens[0]), vars);
			} else if (fn === 'add_executable' || fn === 'add_library' || fn === 'target_sources') {
				const set = targetSources.get(tokens[0]) ?? new Set();
				targetSources.set(tokens[0], set);
				for (const tok of tokens.slice(1)) {
					if (!tok.includes('$') && CPP_TEST_FILE.test(tok)) set.add(joinPosix(dir, tok));
				}
			} else if (fn === 'add_test') {
				hasAddTest = true;
				const cmdIdx = tokens.findIndex((t) => t.toUpperCase() === 'COMMAND');
				const rawTarget = cmdIdx !== -1 ? tokens[cmdIdx + 1] : tokens[1];
				if (rawTarget) testTargets.add(unwrapTarget(rawTarget));
			} else if (
				fn === 'gtest_discover_tests' ||
				fn === 'catch_discover_tests' ||
				fn === 'doctest_discover_tests'
			) {
				hasAddTest = true;
				testTargets.add(unwrapTarget(tokens[0]));
			} else if (fn === 'add_dependencies' || fn === 'target_link_libraries') {
				const set = targetDeps.get(tokens[0]) ?? new Set();
				targetDeps.set(tokens[0], set);
				for (const dep of tokens.slice(1)) set.add(dep);
			}
		}
	};

	visitDir(projectDir);
	if (!hasAddTest) return { hasTest: false, sources: new Set() };
	const sources = new Set();
	const seen = new Set();
	const queue = [...testTargets];
	while (queue.length > 0) {
		const target = queue.shift();
		if (seen.has(target)) continue;
		seen.add(target);
		for (const src of targetSources.get(target) ?? []) sources.add(src);
		for (const dep of targetDeps.get(target) ?? []) queue.push(dep);
	}
	return { hasTest: true, sources };
}

// ---------------------------------------------------------------------------
// Workflow, hook, shell & workspace extractors
// ---------------------------------------------------------------------------

/**
 * Extracts `{ cwd, cmd, source }` commands from a GitHub Actions workflow YAML file.
 * Buffers each step so `working-directory:` applies regardless of key order relative to `run:`.
 */
export function extractWorkflowCommands(text, source) {
	const commands = [];
	const lines = text.split(/\r?\n/);
	let inJobs = false;
	let jobIndent = null;
	let stepsIndent = null;
	let stepItemIndent = null;
	let jobDefaultCwd = '';
	let currentStep = null;
	const unquote = (s) => s.trim().replace(/^(['"])(.*)\1$/, '$2');

	const flushStep = () => {
		if (!currentStep) return;
		const cwd = currentStep.cwd ?? jobDefaultCwd;
		for (const cmd of currentStep.runs) commands.push({ cwd, cmd, source });
		currentStep = null;
	};

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (!line.trim() || /^\s*#/.test(line)) continue;
		const indent = line.length - line.trimStart().length;
		if (indent === 0) {
			flushStep();
			inJobs = /^jobs:\s*(#.*)?$/.test(line);
			jobIndent = null;
			stepsIndent = null;
			stepItemIndent = null;
			continue;
		}
		if (!inJobs) continue;
		if (jobIndent === null || indent === jobIndent) {
			if (/^[A-Za-z0-9_-]+:\s*(#.*)?$/.test(line.trim())) {
				flushStep();
				jobIndent = indent;
				stepsIndent = null;
				stepItemIndent = null;
				jobDefaultCwd = '';
				continue;
			}
		}
		if (stepsIndent !== null && indent <= stepsIndent) {
			flushStep();
			stepsIndent = null;
			stepItemIndent = null;
		}
		if (/^steps:\s*(#.*)?$/.test(line.trim())) {
			flushStep();
			stepsIndent = indent;
			stepItemIndent = null;
			continue;
		}
		if (stepsIndent === null) {
			const wdMatch = /^working-directory:\s*(.+)$/.exec(line.trim());
			if (wdMatch) jobDefaultCwd = gitPath(unquote(wdMatch[1].replace(/\s+#.*$/, '')));
			continue;
		}
		if (line.trimStart().startsWith('- ')) {
			if (stepItemIndent === null || indent === stepItemIndent) {
				flushStep();
				stepItemIndent = indent;
				currentStep = { cwd: null, runs: [] };
			}
		}
		if (!currentStep) continue;
		const wdMatch = /^(?:-\s+)?working-directory:\s*(.+)$/.exec(line.trim());
		if (wdMatch) {
			currentStep.cwd = gitPath(unquote(wdMatch[1].replace(/\s+#.*$/, '')));
			continue;
		}
		const runMatch = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(line);
		if (!runMatch) continue;
		const baseIndent = runMatch[1].length + (line.trimStart().startsWith('- ') ? 2 : 0);
		const rest = runMatch[2].trim();
		if (/^[|>][+-]?$/.test(rest)) {
			const block = [];
			let j = i + 1;
			while (j < lines.length) {
				const next = lines[j];
				if (!next.trim()) {
					block.push('');
					j += 1;
					continue;
				}
				if (next.length - next.trimStart().length <= baseIndent) break;
				block.push(next.trim());
				j += 1;
			}
			i = j - 1;
			currentStep.runs.push(rest.startsWith('>') ? block.join(' ') : block.join('\n'));
		} else if (rest) {
			currentStep.runs.push(rest);
		}
	}
	flushStep();
	return commands;
}

/**
 * Extracts `{ section, cwd, cmd, source }` commands from all hook sections of `lefthook.yml`,
 * respecting per-command `root:` regardless of key order relative to `run:`.
 */
export function extractLefthookCommands(text, source) {
	const commands = [];
	const lines = text.split(/\r?\n/);
	let section = '';
	let inCommands = false;
	let commandsIndent = 0;
	let cmdNameIndent = null;
	let current = null;
	const unquote = (s) => s.trim().replace(/^(['"])(.*)\1$/, '$2');

	const flush = () => {
		if (current?.cmd) {
			commands.push({ section, cwd: current.root ?? '', cmd: current.cmd, source });
		}
		current = null;
	};

	for (const line of lines) {
		if (!line.trim() || /^\s*#/.test(line)) continue;
		const indent = line.length - line.trimStart().length;
		if (indent === 0) {
			flush();
			const top = /^([A-Za-z0-9_-]+):\s*(#.*)?$/.exec(line);
			section = top && !LEFTHOOK_META_KEYS.has(top[1]) ? top[1] : '';
			inCommands = false;
			cmdNameIndent = null;
			continue;
		}
		if (!section) continue;
		if (/^commands:\s*(#.*)?$/.test(line.trim())) {
			flush();
			inCommands = true;
			commandsIndent = indent;
			cmdNameIndent = null;
			continue;
		}
		if (!inCommands) continue;
		if (indent <= commandsIndent) {
			flush();
			inCommands = false;
			cmdNameIndent = null;
			continue;
		}
		if (cmdNameIndent === null || indent === cmdNameIndent) {
			if (/^[A-Za-z0-9_.-]+:\s*(#.*)?$/.test(line.trim())) {
				flush();
				cmdNameIndent = indent;
				current = { root: '', cmd: null };
				continue;
			}
		}
		if (!current) continue;
		const rootMatch = /^root:\s*(.+)$/.exec(line.trim());
		if (rootMatch) {
			current.root = gitPath(unquote(rootMatch[1].replace(/\s+#.*$/, '')));
			continue;
		}
		const runMatch = /^run:\s*(.+)$/.exec(line.trim());
		if (runMatch) current.cmd = unquote(runMatch[1].trim());
	}
	flush();
	return commands;
}

export function loadPackages(root, listed, listedSet) {
	let wsPatterns = null;
	if (listedSet.has('pnpm-workspace.yaml')) {
		const text = readText(root, 'pnpm-workspace.yaml') ?? '';
		const section = /^packages:\s*\r?\n((?:[ \t]*-.*|[ \t]*#.*|\s*)\r?\n?)*/m.exec(text)?.[0] ?? '';
		const pats = [...section.matchAll(/^\s*-\s+(['"]?)([^'"#\s]+)\1/gm)].map((m) => gitPath(m[2]));
		if (pats.length > 0) wsPatterns = pats;
	} else if (listedSet.has('package.json')) {
		try {
			const pkg = JSON.parse(readText(root, 'package.json') ?? '{}');
			const ws = Array.isArray(pkg.workspaces) ? pkg.workspaces : pkg.workspaces?.packages;
			if (Array.isArray(ws) && ws.length > 0) wsPatterns = ws.map(gitPath);
		} catch {}
	}
	const wsMatchers = wsPatterns?.map((pat) => ({
		negated: pat.startsWith('!'),
		re: globToRegExp(pat.startsWith('!') ? pat.slice(1) : pat),
	}));
	const inWorkspace = (dir) => {
		if (!wsMatchers) return dir === '';
		let matched = false;
		for (const { negated, re } of wsMatchers) if (re.test(dir)) matched = !negated;
		return matched;
	};
	const packages = [];
	const byName = new Map();
	const byDir = new Map();
	for (const file of listed) {
		if (posix.basename(file) !== 'package.json') continue;
		let data;
		try {
			data = JSON.parse(readText(root, file) ?? '');
		} catch {
			continue;
		}
		const dir = dirOf(file);
		const pkg = {
			file,
			dir,
			name: typeof data.name === 'string' ? data.name : null,
			scripts: typeof data.scripts === 'object' && data.scripts ? data.scripts : {},
			jest: typeof data.jest === 'object' && data.jest ? data.jest : null,
			workspace: inWorkspace(dir),
		};
		packages.push(pkg);
		if (pkg.name) byName.set(pkg.name, pkg);
		byDir.set(dir, pkg);
	}
	return { packages, byName, byDir, hasWorkspace: wsPatterns !== null };
}

export function loadRegister(root, registerPath) {
	const full = resolve(root, registerPath);
	if (!existsSync(full)) {
		return {
			runners: [],
			unrun: new Map(),
			vitestList: new Map(),
			exclusive: false,
			failUntracked: false,
			issues: [
				`${registerPath} is missing. Create it with {"unrun": []} (and optional "runners": []).`,
			],
		};
	}
	let parsed;
	try {
		parsed = JSON.parse(readFileSync(full, 'utf8'));
	} catch (cause) {
		return {
			runners: [],
			unrun: new Map(),
			vitestList: new Map(),
			exclusive: false,
			failUntracked: false,
			issues: [`${registerPath} is not valid JSON: ${cause.message}`],
		};
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		return {
			runners: [],
			unrun: new Map(),
			vitestList: new Map(),
			exclusive: false,
			failUntracked: false,
			issues: [`${registerPath} must be a JSON object.`],
		};
	}
	const issues = [];
	const runners = [];
	const unrun = new Map();
	const vitestList = new Map();
	let exclusive = false;
	let failUntracked = false;
	const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';
	const isOutsideRepo = (raw, normalized) =>
		/^(?:\/|\\|[A-Za-z]:)/.test(raw.trim()) || normalized === '..' || normalized.startsWith('../');

	if (parsed.exclusive !== undefined) {
		if (typeof parsed.exclusive !== 'boolean') {
			issues.push(`${registerPath}: "exclusive" must be a boolean.`);
		} else {
			exclusive = parsed.exclusive;
		}
	}

	if (parsed.failUntracked !== undefined) {
		if (typeof parsed.failUntracked !== 'boolean') {
			issues.push(`${registerPath}: "failUntracked" must be a boolean.`);
		} else {
			failUntracked = parsed.failUntracked;
		}
	}

	if (parsed.vitest !== undefined && !Array.isArray(parsed.vitest)) {
		issues.push(
			`${registerPath}: "vitest" must be an array of {"config": "<path>", "mode": "list"} entries.`
		);
	}
	for (const entry of Array.isArray(parsed.vitest) ? parsed.vitest : []) {
		const { config, mode } = entry ?? {};
		const key = nonEmpty(config) ? joinPosix('', config) : '';
		if (!key || isOutsideRepo(config, key) || mode !== 'list') {
			issues.push(
				`${registerPath}: malformed vitest entry ${JSON.stringify(entry)}; it needs config (a Vitest or Vite config path) and "mode": "list".`
			);
			continue;
		}
		if (vitestList.has(key))
			issues.push(`${registerPath}: vitest entry ${config} is listed twice.`);
		vitestList.set(key, entry);
	}

	if (parsed.runners !== undefined && !Array.isArray(parsed.runners)) {
		issues.push(`${registerPath}: "runners" must be an array of runner entries.`);
	}
	const seenVitestDrivers = new Set();
	const seenListDrivers = new Set();
	for (const entry of Array.isArray(parsed.runners) ? parsed.runners : []) {
		const { script, include, exclude, vitest, cwd, projects, list } = entry ?? {};
		if (list !== undefined) {
			const scriptKey = nonEmpty(script) ? joinPosix('', script) : '';
			if (
				!scriptKey ||
				isOutsideRepo(script, scriptKey) ||
				!Array.isArray(list) ||
				list.length === 0 ||
				!list.every(nonEmpty) ||
				include !== undefined ||
				exclude !== undefined ||
				vitest !== undefined ||
				cwd !== undefined ||
				projects !== undefined
			) {
				issues.push(
					`${registerPath}: malformed runner entry ${JSON.stringify(entry)}; a listed runner needs script and list, a non-empty array naming a command and its arguments (and no include, exclude, vitest, cwd or projects).`
				);
				continue;
			}
			const dedupeKey = `${scriptKey}|${JSON.stringify(list)}`;
			if (seenListDrivers.has(dedupeKey)) {
				issues.push(`${registerPath}: runner entry for ${script} with that list is listed twice.`);
				continue;
			}
			seenListDrivers.add(dedupeKey);
			runners.push({ kind: 'list', script: scriptKey, list: [...list] });
			continue;
		}
		if (vitest !== undefined) {
			const scriptKey = nonEmpty(script) ? joinPosix('', script) : '';
			const configKey = nonEmpty(vitest) ? joinPosix('', vitest) : '';
			const hasBadCwd =
				cwd !== undefined && (!nonEmpty(cwd) || isOutsideRepo(cwd, joinPosix('', cwd)));
			const hasBadProjects =
				projects !== undefined &&
				(!Array.isArray(projects) || projects.length === 0 || !projects.every(nonEmpty));
			if (
				!scriptKey ||
				isOutsideRepo(script, scriptKey) ||
				!configKey ||
				isOutsideRepo(vitest, configKey) ||
				include !== undefined ||
				exclude !== undefined ||
				hasBadCwd ||
				hasBadProjects
			) {
				issues.push(
					`${registerPath}: malformed runner entry ${JSON.stringify(entry)}; a Vitest driver needs script and vitest config path (optional cwd and non-empty projects, and no include/exclude).`
				);
				continue;
			}
			const normCwd = cwd !== undefined ? joinPosix('', cwd) : null;
			const normProjects = projects ? projects.map((p) => p.trim()) : [];
			const effectiveCwd = normCwd ?? dirOf(configKey);
			const dedupeKey = `${scriptKey}|${configKey}|${effectiveCwd}|${[...normProjects].sort().join(',')}`;
			if (seenVitestDrivers.has(dedupeKey)) {
				issues.push(`${registerPath}: runner entry for ${script} -> ${vitest} is listed twice.`);
				continue;
			}
			seenVitestDrivers.add(dedupeKey);
			runners.push({
				kind: 'vitest',
				script: scriptKey,
				vitest: configKey,
				cwd: normCwd,
				projects: normProjects,
			});
			continue;
		}
		if (
			!nonEmpty(script) ||
			!Array.isArray(include) ||
			include.length === 0 ||
			!include.every(nonEmpty) ||
			(exclude !== undefined && (!Array.isArray(exclude) || !exclude.every(nonEmpty))) ||
			cwd !== undefined ||
			projects !== undefined
		) {
			issues.push(
				`${registerPath}: malformed runner entry ${JSON.stringify(entry)}; it needs script and a non-empty include array of globs (or script and a vitest config path, or script and a list command).`
			);
			continue;
		}
		runners.push({
			kind: 'glob',
			script: gitPath(script),
			include: include.map(gitPath),
			exclude: (exclude ?? []).map(gitPath),
		});
	}

	if (parsed.unrun !== undefined && !Array.isArray(parsed.unrun)) {
		issues.push(`${registerPath}: "unrun" must be an array of exemption entries.`);
	}
	for (const entry of Array.isArray(parsed.unrun) ? parsed.unrun : []) {
		const { path, owner, reason, issue } = entry ?? {};
		if (
			!nonEmpty(path) ||
			!nonEmpty(owner) ||
			!nonEmpty(reason) ||
			reason.trim().length < 20 ||
			!nonEmpty(issue)
		) {
			issues.push(
				`${registerPath}: malformed unrun entry ${JSON.stringify(entry)}; it needs path, owner, a reason of at least 20 characters and a tracking issue.`
			);
			continue;
		}
		const key = gitPath(path);
		if (!key || key === '.') {
			issues.push(
				`${registerPath}: unrun path "${path}" normalizes to the repository root; name a specific file or subdirectory.`
			);
			continue;
		}
		if (unrun.has(key)) issues.push(`${registerPath}: ${path} is listed twice.`);
		unrun.set(key, entry);
	}
	return { runners, unrun, vitestList, exclusive, failUntracked, issues };
}

// What a runner runs, asked of the process that runs it: the installed Vitest, or a listed
// runner's own command. Neither falls back to reading the policy or the config.

const LIST_TIMEOUT_MS = 300_000;

/** The `vitest` package the repository installed, found from `dir` up to `root` as Node would. */
export function findInstalledVitest(root, dir) {
	let current = resolve(root, dir);
	const top = resolve(root);
	for (;;) {
		const manifest = join(current, 'node_modules', 'vitest', 'package.json');
		if (existsSync(manifest)) {
			try {
				const { bin } = JSON.parse(readFileSync(manifest, 'utf8'));
				const entry = typeof bin === 'string' ? bin : bin?.vitest;
				if (entry) return resolve(dirname(manifest), entry);
			} catch {
				// An unreadable manifest is no install; keep looking, then report it missing.
			}
		}
		if (current === top) return null;
		const parent = dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

/**
 * Asks the installed Vitest which files `configFile` collects when started from `invokeDir` with
 * the runner's file `filters`. Returns `{ files, rows }` (repository-relative paths, untracked and
 * outside ones included; `rows` keeps each listed row's printed path and project) or `{ error }`.
 */
export function listVitestFiles(
	root,
	invokeDir,
	configFile,
	installHint,
	filters = [],
	projects = []
) {
	const bin = findInstalledVitest(root, invokeDir);
	if (!bin) {
		return {
			error: `${configFile}: the register asks Vitest to list this config's files, but no vitest is installed under node_modules from ${invokeDir || '.'} up to the repository root. Run \`${installHint}\` before the check; it does not fall back to reading the config.`,
		};
	}
	const scratch = mkdtempSync(join(tmpdir(), 'test-discovery-'));
	const out = join(scratch, 'files.json');
	const from = invokeDir || '.';
	const configArg = gitPath(relative(resolve(root, invokeDir), resolve(root, configFile)));
	const selection = [...projects.map((name) => `--project=${name}`), ...filters];
	const rerun = `Run \`node ${gitPath(relative(resolve(root, invokeDir), bin))} list --filesOnly --config ${configArg}${selection.map((arg) => ` ${arg}`).join('')}\` from ${from} to see why, and fix the config or the install; the check does not fall back to reading the config.`;
	try {
		const result = spawnSync(
			process.execPath,
			[
				bin,
				'list',
				'--filesOnly',
				`--json=${out}`,
				'--config',
				resolve(root, configFile),
				...selection,
			],
			{
				cwd: resolve(root, invokeDir),
				encoding: 'utf8',
				maxBuffer: 64 * 1024 * 1024,
				timeout: LIST_TIMEOUT_MS,
			}
		);
		const tail = (text) => (text ?? '').trim().split('\n').slice(-5).join(' | ');
		if (result.error) {
			return {
				error: `${configFile}: \`vitest list\` could not run from ${from}: ${result.error.message}. ${rerun}`,
			};
		}
		if (result.status !== 0) {
			return {
				error: `${configFile}: \`vitest list\` exited ${result.status ?? result.signal} from ${from}, so its files are unknown: ${tail(result.stderr) || tail(result.stdout)}. ${rerun}`,
			};
		}
		let listed;
		try {
			listed = JSON.parse(readFileSync(out, 'utf8'));
		} catch {
			listed = null;
		}
		if (!Array.isArray(listed) || !listed.every((item) => typeof item?.file === 'string')) {
			return {
				error: `${configFile}: \`vitest list\` printed no JSON file list from ${from}, so its files are unknown. ${rerun}`,
			};
		}
		const realRoot = realpathSync(root);
		// One row per project and file: `file` is where the path leads, `printedAs` the path Vitest
		// runs, which a checkout must hold, and `project` the project that collects it. Vitest starts
		// from a resolved folder, so a root reached through a link (macOS /tmp) comes back resolved,
		// while a link inside the root comes back as the path through it.
		const givenRoot = resolve(root);
		const rows = listed.map(({ file, projectName }) => {
			const printed = resolve(root, invokeDir, file);
			let absolute = printed;
			try {
				absolute = realpathSync(printed);
			} catch {
				// A listed file that no longer exists stays as listed and matches nothing tracked.
			}
			const fromReal = relative(realRoot, printed);
			const underReal =
				fromReal !== '..' && !fromReal.startsWith(`..${sep}`) && !isAbsolute(fromReal);
			return {
				file: gitPath(relative(realRoot, absolute)),
				printedAs: gitPath(underReal ? fromReal : relative(givenRoot, printed)),
				project: typeof projectName === 'string' ? projectName : '',
			};
		});
		return { files: rows.map(({ file }) => file), rows };
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

/**
 * Runs a listed runner's `command` from the repository root and reads the files it prints, one
 * per line, relative to the root. `node` names the Node running this check; any other program is
 * found on PATH and started with no shell, so it must be an executable: on Windows a `.cmd` shim
 * such as `pnpm` or `npx` cannot start, and `node <script>` is the portable form. Returns
 * `{ files: [{ file, printedAs, exists }] }` or `{ error }`.
 */
export function listCommandFiles(root, script, command) {
	const [program, ...args] = command;
	const shown = command.join(' ');
	const result = spawnSync(program === 'node' ? process.execPath : program, args, {
		cwd: root,
		encoding: 'utf8',
		maxBuffer: 64 * 1024 * 1024,
		timeout: LIST_TIMEOUT_MS,
	});
	const tail = (text) => (text ?? '').trim().split('\n').slice(-5).join(' | ');
	const fix = `Run \`${shown}\` from the repository root to see why, and fix the command or ${script}; the check does not fall back to trusting the runner.`;
	if (result.error)
		return {
			error: `${script}: its list command \`${shown}\` could not run: ${result.error.message}. ${fix}`,
		};
	if (result.status !== 0)
		return {
			error: `${script}: its list command \`${shown}\` exited ${result.status ?? result.signal}, so the files it runs are unknown: ${tail(result.stderr) || tail(result.stdout) || 'it printed nothing'}. ${fix}`,
		};
	const lines = result.stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	if (lines.length === 0)
		return { error: `${script}: its list command \`${shown}\` printed no file. ${fix}` };
	const realRoot = realpathSync(root);
	return {
		files: lines.map((line) => {
			const printed = resolve(root, line);
			const exists = existsSync(printed);
			let absolute = printed;
			try {
				absolute = realpathSync(printed);
			} catch {
				// A printed file that does not exist stays as printed, and is reported.
			}
			// `file` is the file it resolves to, which a test runner claims; `printedAs` is the
			// path the runner uses, link or not, which a checkout must hold.
			return {
				file: gitPath(relative(realRoot, absolute)),
				printedAs: gitPath(relative(resolve(root), printed)),
				exists,
			};
		}),
	};
}
