/**
 * P8-C2 (phase 8 specification, 4.2 and 6.1; D243): Mail stays a consumer under `endpoints/loam/plugins/mail/`
 * with zero Loam core changes. No non-test file under `endpoints/loam/packages/` or `endpoints/loam/apps/`
 * imports anything from `endpoints/loam/plugins/` (including any plugin package or crate manifest under
 * `endpoints/loam/plugins/`) or hard-codes `"mailapp"` or `"loam-mail"`, outside the explicit narrow
 * allow-list in `spec.md` §4.2. Placed beside `document-types.test.ts` so `web`'s unit suite runs it on
 * every Loam change.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const LOAM = fileURLToPath(new URL('../../../..', import.meta.url));
const cliRequire = createRequire(join(LOAM, 'packages/cli/package.json'));
const { parse: parseToml } = cliRequire('smol-toml') as {
	parse(input: string): Record<string, unknown>;
};
const SCANNED = ['packages', 'apps'] as const;

const SKIP_DIRS = new Set([
	'node_modules',
	'dist',
	'coverage',
	'target',
	'test-results',
	'gen',
	'test',
	'tests',
	'scenarios',
]);

const SKIP_FILES =
	/\.(?:test|spec)\.[^.]+$|_tests\.rs$|\.dockerignore$|\.(?:png|jpe?g|gif|webp|ico|icns|woff2?|ttf|otf|wasm|zip|tar|gz|pdf|bin|exe|so|dylib|dll)$/i;

/** Parses a Cargo.toml `[package]` `name` using the workspace's TOML 1.0 parser (`smol-toml`). */
function parseCargoPackageName(raw: string): string | undefined {
	const doc = parseToml(raw);
	const pkg = doc.package;
	if (!pkg || typeof pkg !== 'object') return undefined;
	const name = (pkg as Record<string, unknown>).name;
	return typeof name === 'string' && name.length > 0 ? name : undefined;
}

/** Returns both the manifest crate name and its Rust import identifier spelling (`-` -> `_`). */
function crateImportSpellings(name: string): string[] {
	const rustIdent = name.replaceAll('-', '_');
	return rustIdent === name ? [name] : [name, rustIdent];
}

/**
 * Discovers every npm package name (`package.json`) and Cargo crate name (`Cargo.toml`) under
 * `endpoints/loam/plugins/` so adding a new plugin automatically extends the boundary check.
 */
function discoverPluginManifestNames(pluginsRoot: string): {
	npmPackages: string[];
	cargoCrates: string[];
} {
	const npmPackages = new Set<string>();
	const cargoCrates = new Set<string>();
	const walk = (dir: string) => {
		for (const name of readdirSync(dir)) {
			const full = join(dir, name);
			const stats = statSync(full);
			if (stats.isDirectory()) {
				if (['node_modules', 'dist', 'target', 'coverage'].includes(name)) continue;
				walk(full);
				continue;
			}
			if (name === 'package.json') {
				const pkg = JSON.parse(readFileSync(full, 'utf8')) as { name?: unknown };
				if (typeof pkg.name === 'string' && pkg.name.length > 0) npmPackages.add(pkg.name);
			} else if (name === 'Cargo.toml') {
				const crateName = parseCargoPackageName(readFileSync(full, 'utf8'));
				if (crateName) {
					for (const spelling of crateImportSpellings(crateName)) cargoCrates.add(spelling);
				}
			}
		}
	};
	walk(pluginsRoot);
	return {
		npmPackages: [...npmPackages].sort(),
		cargoCrates: [...cargoCrates].sort(),
	};
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const DISCOVERED_PLUGINS = discoverPluginManifestNames(join(LOAM, 'plugins'));

const PLUGIN_PACKAGE_ALTERNATIVES = [
	...DISCOVERED_PLUGINS.npmPackages.map(escapeRegExp),
	...DISCOVERED_PLUGINS.cargoCrates.map((crate) => `\\b${escapeRegExp(crate)}\\b`),
	'@lushly-dev\\/loam-plugin-',
].join('|');

/**
 * Matches:
 * - Hard-coded Mail plugin/engine names (`mailapp`, `loam-mail`, `loam_mail`)
 * - Any discovered npm package or Cargo crate under `endpoints/loam/plugins/`
 * - Any repo-rooted or relative path referencing `plugins/` (e.g. `../../../plugins/...`,
 *   `endpoints/loam/plugins/...`)
 *
 * Distinct from third-party `better-auth/plugins/*` imports, SMTP `[mail]` tables, and generic
 * runtime `<data>/plugins/<id>/` paths.
 */
const FORBIDDEN = new RegExp(
	`mailapp|loam[-_]mail|${PLUGIN_PACKAGE_ALTERNATIVES}|endpoints\\/loam\\/plugins\\/|['"\`](?:\\.\\.?\\/)+(?:[^'"\`]*\\/)?plugins\\/`,
	'i'
);

/**
 * The only lines let through (exact file + verbatim line text, matching `spec.md` §4.2):
 * error-suggestion examples in `packages/manifest/src/read-plugin.ts:288,349-350`.
 */
const ALLOWED: ReadonlyArray<{ file: string; line: string }> = [
	{
		file: 'packages/manifest/src/read-plugin.ts',
		line: "\t\t\t\t\t'Name the app after what it does, such as `mailapp`.'",
	},
	{
		file: 'packages/manifest/src/read-plugin.ts',
		line: "\t\t\t\t\t\t? 'Name it like `loam-mail.exe`.'",
	},
	{
		file: 'packages/manifest/src/read-plugin.ts',
		line: "\t\t\t\t\t\t: 'Name it like `loam-mail`, and build it as a native binary.'",
	},
];

function collectNonTestFiles(directory: string): string[] {
	return readdirSync(directory).flatMap((name) => {
		const path = join(directory, name);
		const stats = statSync(path);
		if (stats.isDirectory()) {
			return SKIP_DIRS.has(name) ? [] : collectNonTestFiles(path);
		}
		return SKIP_FILES.test(name) ? [] : [path];
	});
}

/** Strips `# ...` comments outside quoted strings in a TOML file while keeping line numbers intact. */
function stripTomlComments(text: string): string[] {
	return text.split(/\r?\n/).map((line) => {
		let inSingle = false;
		let inDouble = false;
		for (let i = 0; i < line.length; i++) {
			const ch = line[i];
			if (ch === '\\' && inDouble) {
				i += 1;
				continue;
			}
			if (ch === "'" && !inDouble) inSingle = !inSingle;
			else if (ch === '"' && !inSingle) inDouble = !inDouble;
			else if (ch === '#' && !inSingle && !inDouble) return line.slice(0, i);
		}
		return line;
	});
}

/**
 * Returns true only when a Rust `cfg(...)` predicate guarantees `test` is active (i.e. `test`
 * itself, or `all(...)` containing a test-only sub-predicate). `any(test, ...)` and `not(test)`
 * return false because the item compiles in non-test builds.
 */
function isTestOnlyCfgPredicate(raw: string): boolean {
	const trimmed = raw.trim();
	if (trimmed === 'test') return true;
	const allMatch = /^all\s*\(([\s\S]*)\)$/.exec(trimmed);
	if (!allMatch) return false;
	const inner = allMatch[1] ?? '';
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < inner.length; i++) {
		const ch = inner[i];
		if (ch === '(') depth += 1;
		else if (ch === ')') depth -= 1;
		else if (ch === ',' && depth === 0) {
			parts.push(inner.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(inner.slice(start));
	return parts.some((part) => isTestOnlyCfgPredicate(part));
}

const RUST_ITEM_MODIFIERS = new Set(['pub', 'async', 'unsafe', 'default', 'auto']);

const RUST_ITEM_KEYWORDS = new Set([
	'fn',
	'mod',
	'struct',
	'enum',
	'trait',
	'impl',
	'type',
	'const',
	'static',
	'use',
	'extern',
	'union',
	'macro_rules',
]);

type RustToken =
	| {
			kind: 'attr';
			text: string;
			startLine: number;
			endLine: number;
			parenDepth: number;
			bracketDepth: number;
	  }
	| { kind: 'ident'; text: string; line: number; parenDepth: number; bracketDepth: number }
	| {
			kind: 'punct';
			ch: '{' | '}' | ';' | ',' | ')' | ']' | ':';
			line: number;
			parenDepth: number;
			bracketDepth: number;
	  };

/**
 * Rust-aware lexical scan producing attributes, identifiers, and item punctuation while properly
 * skipping line comments, nested block comments, normal/byte strings, multiline raw strings
 * (`r#"..."#`, `br#"..."#`, `cr#"..."#`), and char/byte literals (`'{'`, `'\''`), and flagging
 * any unterminated lexical construct.
 */
function tokenizeRust(text: string): { tokens: RustToken[]; unterminated: boolean } {
	const tokens: RustToken[] = [];
	const len = text.length;
	let i = 0;
	let line = 0;
	let parenDepth = 0;
	let bracketDepth = 0;
	let unterminated = false;

	const advance = (count = 1) => {
		for (let k = 0; k < count && i < len; k++, i++) {
			if (text[i] === '\n') line += 1;
		}
	};

	const skipLineComment = () => {
		while (i < len && text[i] !== '\n') i += 1;
	};

	const skipBlockComment = () => {
		advance(2); // /*
		let depth = 1;
		while (i < len && depth > 0) {
			if (text[i] === '/' && text[i + 1] === '*') {
				depth += 1;
				advance(2);
			} else if (text[i] === '*' && text[i + 1] === '/') {
				depth -= 1;
				advance(2);
			} else {
				advance(1);
			}
		}
		if (depth > 0) unterminated = true;
	};

	const skipQuotedString = () => {
		advance(1); // opening "
		while (i < len) {
			if (text[i] === '\\') {
				if (i + 1 >= len) {
					unterminated = true;
					advance(1);
					return;
				}
				advance(2);
			} else if (text[i] === '"') {
				advance(1);
				return;
			} else {
				advance(1);
			}
		}
		unterminated = true;
	};

	const trySkipRawString = (): boolean => {
		let j = i;
		if ((text[j] === 'b' || text[j] === 'c') && text[j + 1] === 'r') j += 1;
		if (text[j] !== 'r') return false;
		// Ensure `r` is not part of an identifier like `foo_r"`.
		if (i > 0 && /[A-Za-z0-9_]/.test(text[i - 1] ?? '')) return false;
		j += 1;
		let hashes = 0;
		while (j < len && text[j] === '#') {
			hashes += 1;
			j += 1;
		}
		if (text[j] !== '"') return false;
		advance(j - i + 1); // consume prefix + r###"
		while (i < len) {
			if (text[i] === '"') {
				let matched = 0;
				while (matched < hashes && text[i + 1 + matched] === '#') matched += 1;
				if (matched === hashes) {
					advance(1 + hashes);
					return true;
				}
			}
			advance(1);
		}
		unterminated = true;
		return true;
	};

	const trySkipCharLiteral = (): boolean => {
		let j = i;
		if (text[j] === 'b' && text[j + 1] === "'") {
			if (i > 0 && /[A-Za-z0-9_]/.test(text[i - 1] ?? '')) return false;
			j += 1;
		}
		if (text[j] !== "'") return false;
		const next = text[j + 1];
		if (next === '\\') {
			// Escaped char literal like '\'' or '\u{7b}': skip the escaped character before scanning for closing `'`.
			if (j + 2 >= len || text[j + 2] === '\n') return false;
			let k = j + 3;
			while (k < len && text[k] !== "'" && text[k] !== '\n') k += 1;
			if (text[k] === "'") {
				advance(k - i + 1);
				return true;
			}
			return false;
		}
		if (next !== undefined && next !== "'" && next !== '\n' && text[j + 2] === "'") {
			advance(j - i + 3);
			return true;
		}
		return false;
	};

	while (i < len) {
		const ch = text[i];
		if (ch === '/' && text[i + 1] === '/') {
			skipLineComment();
			continue;
		}
		if (ch === '/' && text[i + 1] === '*') {
			skipBlockComment();
			continue;
		}
		if (trySkipRawString()) continue;
		if (
			(ch === 'b' || ch === 'c') &&
			text[i + 1] === '"' &&
			!(i > 0 && /[A-Za-z0-9_]/.test(text[i - 1] ?? ''))
		) {
			advance(1);
			skipQuotedString();
			continue;
		}
		if (ch === '"') {
			skipQuotedString();
			continue;
		}
		if (trySkipCharLiteral()) continue;

		if (ch === '#' && text[i + 1] === '[') {
			const start = i;
			const startLine = line;
			advance(2);
			let attrDepth = 1;
			while (i < len && attrDepth > 0) {
				if (text[i] === '/' && text[i + 1] === '/') skipLineComment();
				else if (text[i] === '/' && text[i + 1] === '*') skipBlockComment();
				else if (trySkipRawString()) continue;
				else if (text[i] === '"') skipQuotedString();
				else if (trySkipCharLiteral()) continue;
				else if (text[i] === '[') {
					attrDepth += 1;
					advance(1);
				} else if (text[i] === ']') {
					attrDepth -= 1;
					advance(1);
				} else {
					advance(1);
				}
			}
			if (attrDepth > 0) unterminated = true;
			tokens.push({
				kind: 'attr',
				text: text.slice(start, i),
				startLine,
				endLine: line,
				parenDepth,
				bracketDepth,
			});
			continue;
		}

		if (ch === '(') {
			parenDepth += 1;
			advance(1);
			continue;
		}
		if (ch === ')') {
			if (parenDepth === 0) {
				unterminated = true;
			} else {
				tokens.push({ kind: 'punct', ch: ')', line, parenDepth, bracketDepth });
				parenDepth -= 1;
			}
			advance(1);
			continue;
		}
		if (ch === '[') {
			bracketDepth += 1;
			advance(1);
			continue;
		}
		if (ch === ']') {
			if (bracketDepth === 0) {
				unterminated = true;
			} else {
				tokens.push({ kind: 'punct', ch: ']', line, parenDepth, bracketDepth });
				bracketDepth -= 1;
			}
			advance(1);
			continue;
		}

		if (ch === ':' && text[i + 1] === ':') {
			advance(2);
			continue;
		}
		if (ch === ':' || ch === '{' || ch === '}' || ch === ';' || ch === ',') {
			tokens.push({ kind: 'punct', ch, line, parenDepth, bracketDepth });
			advance(1);
			continue;
		}

		if (ch !== undefined && /[A-Za-z_]/.test(ch)) {
			const start = i;
			const identLine = line;
			while (i < len && /[A-Za-z0-9_]/.test(text[i] ?? '')) i += 1;
			tokens.push({
				kind: 'ident',
				text: text.slice(start, i),
				line: identLine,
				parenDepth,
				bracketDepth,
			});
			continue;
		}

		advance(1);
	}

	if (parenDepth !== 0 || bracketDepth !== 0) unterminated = true;
	return { tokens, unterminated };
}

/**
 * Blanks only Rust items/variants/fields annotated with a test-only `#[cfg(...)]` attribute
 * (such as `#[cfg(test)]` or `#[cfg(all(test, windows))]`), preserving 1-based line numbers so
 * production code before or after any test item is still scanned accurately. Reports
 * `balanced: false` on brace underflow or unfinished lexical constructs.
 */
function stripRustCfgTest(text: string): { lines: string[]; balanced: boolean } {
	const lines = text.split(/\r?\n/);
	const { tokens, unterminated } = tokenizeRust(text);
	const blankLines = new Set<number>();

	const markRange = (startLine: number, endLine: number) => {
		for (let l = startLine; l <= endLine; l++) blankLines.add(l);
	};

	let depth = 0;
	let underflow = false;
	let pending: {
		startLine: number;
		braceDepth: number;
		parenDepth: number;
		bracketDepth: number;
		atItemHead: boolean;
		sawItemKeyword: boolean;
	} | null = null;
	let skippingItem: { startLine: number; targetDepth: number } | null = null;

	const atPendingDepth = (
		p: NonNullable<typeof pending>,
		parenDepth: number,
		bracketDepth: number
	) => depth === p.braceDepth && parenDepth === p.parenDepth && bracketDepth === p.bracketDepth;

	for (const token of tokens) {
		if (skippingItem !== null) {
			if (token.kind === 'punct') {
				if (token.ch === '{') {
					depth += 1;
				} else if (token.ch === '}') {
					if (depth === 0) {
						underflow = true;
					} else {
						depth -= 1;
						if (depth === skippingItem.targetDepth) {
							markRange(skippingItem.startLine, token.line);
							skippingItem = null;
						}
					}
				}
			}
			continue;
		}

		if (token.kind === 'attr') {
			const cfgMatch = /^#\[\s*cfg\s*\(([\s\S]*)\)\s*\]$/.exec(token.text);
			if (cfgMatch && isTestOnlyCfgPredicate(cfgMatch[1] ?? '')) {
				pending ??= {
					startLine: token.startLine,
					braceDepth: depth,
					parenDepth: token.parenDepth,
					bracketDepth: token.bracketDepth,
					atItemHead: true,
					sawItemKeyword: false,
				};
			}
			continue;
		}

		if (token.kind === 'ident') {
			// Only an item keyword directly after optional item modifiers (`pub`, `async`, `unsafe`,
			// etc.) at the attribute's own delimiter depth starts an item declaration — never a
			// function-pointer field type (`on_event: fn()`) or tuple variant payload (`Callback(fn())`).
			if (pending?.atItemHead && atPendingDepth(pending, token.parenDepth, token.bracketDepth)) {
				if (RUST_ITEM_KEYWORDS.has(token.text)) {
					pending.sawItemKeyword = true;
					pending.atItemHead = false;
				} else if (!RUST_ITEM_MODIFIERS.has(token.text)) {
					pending.atItemHead = false;
				}
			}
			continue;
		}

		if (token.ch === '{') {
			if (pending !== null && atPendingDepth(pending, token.parenDepth, token.bracketDepth)) {
				skippingItem = { startLine: pending.startLine, targetDepth: depth };
				pending = null;
			}
			depth += 1;
		} else if (token.ch === '}') {
			if (pending !== null && atPendingDepth(pending, token.parenDepth, token.bracketDepth)) {
				// Test-only trailing variant/field without trailing comma before closing `}`.
				markRange(pending.startLine, Math.max(pending.startLine, token.line - 1));
				pending = null;
			}
			if (depth === 0) underflow = true;
			else depth -= 1;
		} else if (token.ch === ')') {
			if (
				pending !== null &&
				!pending.sawItemKeyword &&
				atPendingDepth(pending, token.parenDepth, token.bracketDepth)
			) {
				// Test-only trailing tuple field or parameter without trailing comma before closing `)`.
				markRange(pending.startLine, Math.max(pending.startLine, token.line - 1));
				pending = null;
			}
		} else if (token.ch === ']') {
			if (
				pending !== null &&
				!pending.sawItemKeyword &&
				atPendingDepth(pending, token.parenDepth, token.bracketDepth)
			) {
				// Test-only trailing array element without trailing comma before closing `]`.
				markRange(pending.startLine, Math.max(pending.startLine, token.line - 1));
				pending = null;
			}
		} else if (token.ch === ':') {
			// A single `:` introduces a field/binding type (e.g. `default: fn()`), ending the item head.
			if (pending?.atItemHead && atPendingDepth(pending, token.parenDepth, token.bracketDepth)) {
				pending.atItemHead = false;
			}
		} else if (token.ch === ';') {
			if (pending !== null && atPendingDepth(pending, token.parenDepth, token.bracketDepth)) {
				markRange(pending.startLine, token.line);
				pending = null;
			}
		} else if (token.ch === ',') {
			// A comma at the annotated member's own delimiter depth terminates a test-only enum
			// variant, struct/tuple field, parameter, or array element without bleeding into the next.
			if (
				pending !== null &&
				!pending.sawItemKeyword &&
				(pending.braceDepth > 0 || pending.parenDepth > 0 || pending.bracketDepth > 0) &&
				atPendingDepth(pending, token.parenDepth, token.bracketDepth)
			) {
				markRange(pending.startLine, token.line);
				pending = null;
			}
		}
	}

	return {
		lines: lines.map((line, index) => (blankLines.has(index) ? '' : line)),
		balanced:
			!unterminated && !underflow && depth === 0 && skippingItem === null && pending === null,
	};
}

/** Every offending line in `files`, formatted as `file:line: text`, excluding `ALLOWED`. */
function offenders(files: Record<string, string>): string[] {
	return Object.entries(files).flatMap(([file, text]) => {
		let lines: string[];
		if (file.endsWith('.rs')) {
			const stripped = stripRustCfgTest(text);
			if (!stripped.balanced) return [`${file}:1: unbalanced Rust cfg(test) scanner state`];
			lines = stripped.lines;
		} else if (basename(file) === 'Cargo.toml') {
			lines = stripTomlComments(text);
		} else {
			lines = text.split(/\r?\n/);
		}
		return lines.flatMap((line, index) =>
			FORBIDDEN.test(line) &&
			!ALLOWED.some((allowed) => allowed.file === file && allowed.line === line)
				? [`${file}:${index + 1}: ${line.trim()}`]
				: []
		);
	});
}

describe('P8-C2: plugin boundary (packages/ and apps/ never import plugins/ or hard-code Mail)', () => {
	it('P8-C2: discovers every plugin manifest under endpoints/loam/plugins/ and finds zero violations in packages/ or apps/', () => {
		expect(DISCOVERED_PLUGINS.npmPackages).toContain('@lushly-dev/loam-app-health');
		expect(DISCOVERED_PLUGINS.npmPackages).toContain('@lushly-dev/loam-app-mail');
		expect(DISCOVERED_PLUGINS.npmPackages).toContain('@lushly-dev/loam-app-violet');
		expect(DISCOVERED_PLUGINS.cargoCrates).toContain('loam_mail');

		const files = Object.fromEntries(
			SCANNED.flatMap((directory) => collectNonTestFiles(join(LOAM, directory))).map((path) => [
				relative(LOAM, path).split(sep).join('/'),
				readFileSync(path, 'utf8'),
			])
		);
		expect(Object.keys(files).length).toBeGreaterThan(100);
		expect(Object.keys(files).some((file) => file.startsWith('packages/chrome/specimens/'))).toBe(
			true
		);
		expect(Object.keys(files).some((file) => file.startsWith('apps/'))).toBe(true);
		expect(offenders(files)).toEqual([]);
		// Every allow-listed line must still exist verbatim so the allow-list cannot outlive what it exempts.
		for (const { file, line } of ALLOWED) {
			expect(files[file]?.split(/\r?\n/), file).toContain(line);
		}
	});

	it('P8-C2: catches planted plugin/Mail boundary violations and handles Rust cfg(test) and Cargo.toml accurately', () => {
		for (const text of [
			"import { x } from '../../../plugins/mail/app/src/index.js';",
			"const mod = await import('@lushly-dev/loam-app-mail');",
			"const mod = await import('@lushly-dev/loam-app-health');",
			"const mod = await import('@lushly-dev/loam-app-violet');",
			"const mod = await import('@lushly-dev/loam-plugin-calendar');",
			'loam_mail = { path = "../../../../plugins/mail/engine" }',
			"const id = 'mailapp';",
			'const bin = "loam-mail";',
			'const env = process.env.LOAM_MAIL_HOME;',
			'const spec = "endpoints/loam/plugins/mail/loam-plugin.toml";',
		]) {
			expect(offenders({ 'packages/kernel/src/planted.ts': text }), text).toHaveLength(1);
		}

		// Legitimate non-plugin references (SMTP mail config, better-auth plugins, generic runtime paths) stay clean.
		for (const text of [
			"import { jwt } from 'better-auth/plugins/jwt';",
			'const dir = join(dataDir, "plugins", pluginId);',
			'const smtp = config.mail?.host;',
		]) {
			expect(offenders({ 'packages/host/src/clean.ts': text }), text).toEqual([]);
		}

		// Cargo.toml comments stay clean, while actual Cargo dependencies on plugin crates fail.
		expect(
			offenders({ 'packages/desktop/src-tauri/Cargo.toml': '# aligned with `loam-mail` lock' })
		).toEqual([]);
		expect(
			offenders({ 'packages/desktop/src-tauri/Cargo.toml': 'loam_mail = "0.1.0"' })
		).toHaveLength(1);

		// Allow-listed lines pass only in their exact file and fail if altered or copied elsewhere.
		const [first] = ALLOWED as [{ file: string; line: string }];
		expect(offenders({ [first.file]: first.line })).toEqual([]);
		expect(offenders({ 'packages/kernel/src/other.ts': first.line })).toHaveLength(1);
		expect(offenders({ [first.file]: `${first.line} // mailapp` })).toHaveLength(1);

		// Rust tokenizer handles `//` inside strings, unmatched braces inside multiline raw strings,
		// `cfg(all(test, ...))`, test-only enum variants before production variants, and rejects
		// `cfg(any(test, ...))`, brace underflow, and unterminated block comments.
		const rustSample = [
			'pub fn ok() {}',
			'pub enum Kind {',
			'    #[cfg(test)]',
			'    TestOnly,',
			'    #[cfg(test)]',
			'    Callback(fn()),',
			'    #[serde(rename = "mailapp")]',
			'    ProdVariant { x: u8 },',
			'}',
			'pub struct Tuple(',
			'    #[cfg(test)] u8,',
			'    #[serde(rename = "mailapp")] u8,',
			');',
			'pub struct Hooks {',
			'    #[cfg(test)] on_event: fn(),',
			'    #[cfg(test)] default: fn(),',
			'    #[serde(rename = "mailapp")]',
			'    pub prod: u8,',
			'}',
			'#[cfg(test)]',
			'mod tests {',
			'    const URI: &str = "mail://drafts/1"; // brace { in comment',
			'    const RAW: &str = r#"',
			'        unmatched brace { inside raw string',
			'        loam-mail',
			'    "#;',
			"    const CHAR_BRACE: char = '{';",
			"    const COMPACT_QUOTE_BRACE: [char; 2] = ['\\'','{'];",
			'}',
			'#[cfg(all(test, windows))]',
			'mod win_tests {',
			'    const WIN: &str = "loam-mail";',
			'}',
			'#[cfg(any(test, feature = "prod"))]',
			'pub const STILL_PROD: &str = "mailapp";',
			'pub const LEAK: &str = "loam-mail";',
		].join('\n');
		expect(offenders({ 'packages/desktop/src-tauri/src/sample.rs': rustSample })).toEqual([
			'packages/desktop/src-tauri/src/sample.rs:7: #[serde(rename = "mailapp")]',
			'packages/desktop/src-tauri/src/sample.rs:12: #[serde(rename = "mailapp")] u8,',
			'packages/desktop/src-tauri/src/sample.rs:17: #[serde(rename = "mailapp")]',
			'packages/desktop/src-tauri/src/sample.rs:35: pub const STILL_PROD: &str = "mailapp";',
			'packages/desktop/src-tauri/src/sample.rs:36: pub const LEAK: &str = "loam-mail";',
		]);

		expect(
			offenders({ 'packages/desktop/src-tauri/src/underflow.rs': 'pub fn ok() {} }' })
		).toEqual([
			'packages/desktop/src-tauri/src/underflow.rs:1: unbalanced Rust cfg(test) scanner state',
		]);
		expect(
			offenders({ 'packages/desktop/src-tauri/src/unterminated.rs': '/* unterminated comment' })
		).toEqual([
			'packages/desktop/src-tauri/src/unterminated.rs:1: unbalanced Rust cfg(test) scanner state',
		]);

		// Cargo.toml parser uses real TOML 1.0 parsing (quoted keys, spaced dotted keys, single quotes)
		// and derives Rust `_` import spellings.
		for (const sample of [
			"[package]\nname = 'pocket-engine'\n",
			'[package]\n"name" = "pocket-engine"\n',
			'package . name = "pocket-engine"\n',
		]) {
			const parsedName = parseCargoPackageName(sample);
			expect(parsedName, sample).toBe('pocket-engine');
			expect(crateImportSpellings(parsedName ?? '')).toEqual(['pocket-engine', 'pocket_engine']);
		}
	});
});
