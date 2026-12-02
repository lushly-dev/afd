#!/usr/bin/env node
/**
 * Strict YAML validator for GitHub Actions workflow and composite action files
 * (`.github/workflows/**\/*.{yml,yaml}` and `.github/actions/**\/*.{yml,yaml}`).
 *
 * Uses the `yaml` package already installed for `@lushly-dev/afd-testing` (the same
 * pattern as `scripts/check-doc-scenarios.mjs`), so it runs straight after `pnpm install`
 * without building any workspace package.
 *
 * Note: keep this module separate from `scripts/ci/parse-workflow.mjs` and
 * `scripts/affected.mjs`, which run in `.github/workflows/queue.yml` without `node_modules`.
 *
 * Usage:
 *   node scripts/ci/check-workflow-yaml.mjs [<root>]
 * Exit 0 when every workflow/action YAML parses strictly as a top-level mapping, 1 otherwise.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(new URL('../../packages/testing/package.json', import.meta.url));
const { isAlias, isMap, isScalar, isSeq, parseDocument, YAMLError } = require('yaml');

export { isAlias, isMap, isScalar, isSeq };

const YAML_FILE = /\.ya?ml$/i;

/**
 * YAML 1.2.2 §5.1 excludes C0 controls except TAB/LF/CR, DEL, C1 controls except NEL (U+0085),
 * and non-characters U+FFFE/U+FFFF. The `yaml` parser accepts some literal controls such as NUL
 * inside plain scalars, while GitHub Actions and Go/YAML parsers reject them.
 */
function findForbiddenControlChars(text) {
	const errors = [];
	let line = 1;
	let column = 1;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code === 0x0a) {
			line++;
			column = 1;
			continue;
		}
		if (code === 0x0d) {
			if (text.charCodeAt(i + 1) === 0x0a) i++;
			line++;
			column = 1;
			continue;
		}
		const forbidden =
			code <= 0x08 ||
			code === 0x0b ||
			code === 0x0c ||
			(code >= 0x0e && code <= 0x1f) ||
			(code >= 0x7f && code <= 0x84) ||
			(code >= 0x86 && code <= 0x9f) ||
			code === 0xfffe ||
			code === 0xffff;
		if (forbidden) {
			const hex = code.toString(16).toUpperCase().padStart(4, '0');
			errors.push(`line ${line}, column ${column}: forbidden control character U+${hex}`);
		}
		column++;
	}
	return errors;
}

function formatYamlError(error, source) {
	const raw = error instanceof Error ? error.message : String(error);
	const firstLine = (raw.split('\n')[0] ?? '').replace(/:\s*$/, '').trim();
	if (error instanceof YAMLError) {
		if (/\bat line \d+/.test(firstLine)) return firstLine;
		const pos = error.linePos?.[0];
		if (pos) return `line ${pos.line}, column ${pos.col}: ${firstLine}`;
		if (Array.isArray(error.pos) && typeof error.pos[0] === 'number') {
			const line = source.slice(0, error.pos[0]).split('\n').length;
			return `line ${line}: ${firstLine}`;
		}
	}
	return firstLine || 'invalid YAML';
}

/**
 * Strictly parse a single workflow or composite action YAML string.
 * Rejects forbidden YAML 1.2.2 literal control characters, syntax errors, duplicate keys,
 * multi-document streams, unresolved aliases, tagged non-mappings, and files whose top-level
 * value is not a plain YAML mapping.
 *
 * @param {string} text
 * @returns {{ valid: true, value: Record<string, unknown>, doc: import('yaml').Document } | { valid: false, errors: string[] }}
 */
export function validateWorkflowYaml(text) {
	const controlErrors = findForbiddenControlChars(text);
	if (controlErrors.length > 0) {
		return { valid: false, errors: controlErrors };
	}
	const doc = parseDocument(text, { strict: true, uniqueKeys: true });
	if (doc.errors.length > 0) {
		return {
			valid: false,
			errors: doc.errors.map((error) => formatYamlError(error, text)),
		};
	}
	if (!isMap(doc.contents)) {
		return {
			valid: false,
			errors: ['workflow YAML must be a top-level mapping'],
		};
	}
	let value;
	try {
		value = doc.toJS();
	} catch (error) {
		return {
			valid: false,
			errors: [formatYamlError(error, text)],
		};
	}
	if (
		typeof value !== 'object' ||
		value === null ||
		Object.getPrototypeOf(value) !== Object.prototype
	) {
		return {
			valid: false,
			errors: ['workflow YAML must be a top-level mapping'],
		};
	}
	return { valid: true, value, doc };
}

function collectYamlEntries(root, dirRel) {
	const start = join(root, dirRel);
	if (!existsSync(start)) return { files: [], errors: [] };
	const files = [];
	const errors = [];
	const activeDirs = new Set();
	const visitedDirs = new Set();
	let startReal;
	try {
		startReal = realpathSync(start);
	} catch (error) {
		errors.push(
			`${dirRel}: unreadable directory (${error instanceof Error ? error.message : String(error)})`
		);
		return { files, errors };
	}
	const enterDir = (dir, real) => {
		activeDirs.add(real);
		visitedDirs.add(real);
		try {
			walk(dir);
		} finally {
			activeDirs.delete(real);
		}
	};
	const walk = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			const rel = relative(root, full).replaceAll('\\', '/');
			if (entry.isSymbolicLink()) {
				let target;
				try {
					target = statSync(full);
				} catch (error) {
					errors.push(
						`${rel}: unreadable symlink (${error instanceof Error ? error.message : String(error)})`
					);
					continue;
				}
				if (target.isDirectory()) {
					const real = realpathSync(full);
					if (activeDirs.has(real)) {
						errors.push(`${rel}: symlink directory cycle`);
						continue;
					}
					if (visitedDirs.has(real)) continue;
					enterDir(full, real);
				} else if (target.isFile() && YAML_FILE.test(entry.name)) {
					files.push(rel);
				}
			} else if (entry.isDirectory()) {
				const real = realpathSync(full);
				if (visitedDirs.has(real)) continue;
				enterDir(full, real);
			} else if (entry.isFile() && YAML_FILE.test(entry.name)) {
				files.push(rel);
			}
		}
	};
	enterDir(start, startReal);
	return { files: files.sort(), errors: errors.sort() };
}

/**
 * Discover all workflow and composite action YAML files under `root`.
 * Walks both `.github/workflows` and `.github/actions` recursively, following symlinks
 * and reporting broken or cyclic symlinks.
 */
export function discoverWorkflowYamlFiles(root) {
	const workflows = collectYamlEntries(root, '.github/workflows');
	const actions = collectYamlEntries(root, '.github/actions');
	return {
		workflows: workflows.files,
		actions: actions.files,
		all: [...workflows.files, ...actions.files].sort(),
		errors: [...workflows.errors, ...actions.errors],
	};
}

/**
 * Validate every workflow and composite action YAML file under `root`.
 * Fails if no workflow files exist under `.github/workflows/`.
 *
 * @param {string} root
 * @returns {string[]}
 */
export function workflowYamlProblems(root) {
	const { workflows, all, errors } = discoverWorkflowYamlFiles(root);
	if (workflows.length === 0 && errors.length === 0) {
		return ['no workflow YAML files found under .github/workflows/; nothing was checked'];
	}
	const problems = [...errors];
	if (workflows.length === 0) {
		problems.push('no workflow YAML files found under .github/workflows/; nothing was checked');
	}
	for (const relPath of all) {
		let text;
		try {
			text = readFileSync(join(root, relPath), 'utf8');
		} catch (error) {
			problems.push(
				`${relPath}: failed to read (${error instanceof Error ? error.message : String(error)})`
			);
			continue;
		}
		const result = validateWorkflowYaml(text);
		if (!result.valid) {
			for (const err of result.errors) problems.push(`${relPath}: invalid YAML (${err})`);
		}
	}
	return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const root = process.argv[2]
		? resolve(process.argv[2])
		: resolve(dirname(fileURLToPath(import.meta.url)), '../..');
	const { all } = discoverWorkflowYamlFiles(root);
	const problems = workflowYamlProblems(root);
	for (const problem of problems) console.error(`check-workflow-yaml: ${problem}`);
	if (problems.length > 0) process.exitCode = 1;
	else console.log(`check-workflow-yaml: ${all.length} workflow/action YAML file(s) valid`);
}
