#!/usr/bin/env node
/**
 * Strict YAML validator and external action-pin alignment checker for GitHub Actions workflow
 * and composite action files (`.github/workflows/**\/*.{yml,yaml}` and
 * `.github/actions/**\/*.{yml,yaml}`).
 *
 * Exports `workflowYamlProblems` (used by `scripts/sync-ci.mjs` and this script's CLI) and
 * `actionPinProblems` (run from `scripts/repository-contract.test.mjs`, not the CLI).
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
const { isAlias, isMap, isScalar, isSeq, LineCounter, parseDocument, YAMLError } = require('yaml');

export { isAlias, isMap, isScalar, isSeq };

const YAML_FILE = /\.ya?ml$/i;
const PINNED_ACTION_REF = /^([\w.-]+\/[\w.-]+)(?:\/[\w./-]+)?@([0-9a-f]{40})$/;
const PIN_VERSION_COMMENT = /^ v\d+\.\d+\.\d+$/;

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
 * @param {{ lineCounter?: import('yaml').LineCounter }} [options]
 * @returns {{ valid: true, value: Record<string, unknown>, doc: import('yaml').Document } | { valid: false, errors: string[] }}
 */
export function validateWorkflowYaml(text, options = {}) {
	const controlErrors = findForbiddenControlChars(text);
	if (controlErrors.length > 0) {
		return { valid: false, errors: controlErrors };
	}
	const doc = parseDocument(text, {
		strict: true,
		uniqueKeys: true,
		...(options.lineCounter ? { lineCounter: options.lineCounter } : {}),
	});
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

function loadWorkflowYamlDocs(root, { withLineCounter = false } = {}) {
	const { workflows, all, errors } = discoverWorkflowYamlFiles(root);
	if (workflows.length === 0 && errors.length === 0) {
		return {
			docs: [],
			problems: ['no workflow YAML files found under .github/workflows/; nothing was checked'],
		};
	}
	const problems = [...errors];
	if (workflows.length === 0) {
		problems.push('no workflow YAML files found under .github/workflows/; nothing was checked');
	}
	const docs = [];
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
		const lineCounter = withLineCounter ? new LineCounter() : undefined;
		const result = validateWorkflowYaml(text, lineCounter ? { lineCounter } : {});
		if (!result.valid) {
			for (const err of result.errors) problems.push(`${relPath}: invalid YAML (${err})`);
			continue;
		}
		docs.push({ relPath, doc: result.doc, lineCounter });
	}
	return { docs, problems };
}

/**
 * Validate every workflow and composite action YAML file under `root`.
 * Fails if no workflow files exist under `.github/workflows/`.
 *
 * @param {string} root
 * @returns {string[]}
 */
export function workflowYamlProblems(root) {
	return loadWorkflowYamlDocs(root).problems;
}

function resolveNode(doc, node) {
	const seen = new Set();
	let current = node;
	while (isAlias(current)) {
		if (seen.has(current)) return null;
		seen.add(current);
		current = current.resolve(doc);
	}
	return current;
}

function collectStepUses(doc, mapNode, lineCounter, out) {
	const resolvedMap = resolveNode(doc, mapNode);
	if (!isMap(resolvedMap)) return;
	for (const pair of resolvedMap.items) {
		const key = resolveNode(doc, pair.key);
		if (!isScalar(key) || key.value !== 'uses') continue;
		const offset = pair.key.range?.[0] ?? pair.value?.range?.[0] ?? 0;
		const line = lineCounter.linePos(offset).line;
		out.push({ line, valueNode: resolveNode(doc, pair.value) });
	}
}

/**
 * Validate that every external `uses:` reference across `.github/workflows/**` and
 * `.github/actions/**` is pinned to a full 40-character lowercase commit SHA with an inline
 * `# vX.Y.Z` comment, and that every reference to the same action repository (`owner/repo`)
 * uses the same SHA and version comment across workflows and composite actions.
 *
 * @param {string} root
 * @returns {string[]}
 */
export function actionPinProblems(root) {
	const { docs, problems } = loadWorkflowYamlDocs(root, { withLineCounter: true });

	/** @type {Map<string, { displayName: string, pins: Map<string, string[]> }>} */
	const pinsByRepo = new Map();
	let checkedPins = 0;

	for (const { relPath, doc, lineCounter } of docs) {
		const usesEntries = [];
		const jobs = resolveNode(doc, doc.get('jobs', true));
		if (isMap(jobs)) {
			for (const jobPair of jobs.items) {
				const jobNode = resolveNode(doc, jobPair.value);
				collectStepUses(doc, jobNode, lineCounter, usesEntries);
				const steps = isMap(jobNode) ? resolveNode(doc, jobNode.get('steps', true)) : null;
				if (isSeq(steps)) {
					for (const step of steps.items) collectStepUses(doc, step, lineCounter, usesEntries);
				}
			}
		}
		const runs = resolveNode(doc, doc.get('runs', true));
		if (isMap(runs)) {
			const steps = resolveNode(doc, runs.get('steps', true));
			if (isSeq(steps)) {
				for (const step of steps.items) collectStepUses(doc, step, lineCounter, usesEntries);
			}
		}

		for (const { line, valueNode } of usesEntries) {
			if (!isScalar(valueNode) || typeof valueNode.value !== 'string') {
				problems.push(`${relPath}:${line}: uses must be a string scalar`);
				continue;
			}
			const rawUses = valueNode.value;
			if (rawUses.startsWith('./')) continue;
			const comment = typeof valueNode.comment === 'string' ? valueNode.comment : '';
			const refMatch = PINNED_ACTION_REF.exec(rawUses);
			if (!refMatch || !PIN_VERSION_COMMENT.test(comment)) {
				problems.push(
					`${relPath}:${line}: pin "${rawUses}" to a commit SHA with a "# vX.Y.Z" comment`
				);
				continue;
			}
			checkedPins++;
			const repo = refMatch[1];
			const repoKey = repo.toLowerCase();
			const pin = `${refMatch[2]} #${comment}`;
			let entry = pinsByRepo.get(repoKey);
			if (!entry) {
				entry = { displayName: repo, pins: new Map() };
				pinsByRepo.set(repoKey, entry);
			}
			const locations = entry.pins.get(pin) ?? [];
			locations.push(`${relPath}:${line}`);
			entry.pins.set(pin, locations);
		}
	}

	if (checkedPins === 0 && problems.length === 0) {
		problems.push('no external GitHub Actions pins found; nothing was checked');
	}

	for (const repoKey of [...pinsByRepo.keys()].sort()) {
		const { displayName, pins } = pinsByRepo.get(repoKey);
		if (pins.size <= 1) continue;
		const details = [...pins.entries()]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([pin, locations]) => `${pin} (${locations.join(', ')})`);
		problems.push(
			`${displayName}: drifted pins across workflows and composite actions: ${details.join('; ')}`
		);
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
