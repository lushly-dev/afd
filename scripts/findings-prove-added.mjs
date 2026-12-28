/**
 * Adapter connecting `report-test-changes.mjs --prove-added` (Phase 6 of test-effectiveness,
 * lushly-dev/afd#3494) to Phase 2's proof engine (`scripts/findings-prove.mjs`).
 *
 * Overlays each test file that gained cases onto one temporary worktree at `mergeBase`, runs each
 * owning check through `executeProofSession` (building prerequisites, parsing failing tests via
 * Botcore, and removing the worktree via `disk-remove-proof`), and returns per-file results and
 * unbounded failing-test names without writing to `proofs.jsonl` or `.git/afd-findings/`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import { checkPath } from './findings.mjs';
import { executeProofSession, gitIn, stepEnvironment } from './findings-prove.mjs';
import { rustCasesNotRun } from './findings-rust-added.mjs';
import { extractTestCases } from './report-test-changes-proof.mjs';

const REGULAR_FILE_MODES = new Set(['100644', '100755']);

function readBlobAtRef(root, ref, path) {
	let listed;
	try {
		listed = execFileSync('git', ['--literal-pathspecs', 'ls-tree', '-z', '--', ref, path], {
			cwd: root,
			encoding: 'utf8',
			env: stepEnvironment(),
			stdio: ['ignore', 'pipe', 'pipe'],
			maxBuffer: 1024 * 1024,
		});
	} catch {
		return { error: `${path} could not be read at ${ref}` };
	}
	const entry = listed.split('\0').find(Boolean);
	if (!entry) return { error: `${path} is not in ${ref}` };
	const meta = entry.split('\t')[0].split(' ');
	const [mode, type] = meta;
	if (type !== 'blob' || !REGULAR_FILE_MODES.has(mode)) {
		return { error: `${path} at ${ref} is a link or not a regular file (mode ${mode})` };
	}
	try {
		const bytes = execFileSync('git', ['--literal-pathspecs', 'cat-file', '-p', `${ref}:${path}`], {
			cwd: root,
			env: stepEnvironment(),
			stdio: ['ignore', 'pipe', 'pipe'],
			maxBuffer: 64 * 1024 * 1024,
		});
		return { bytes };
	} catch {
		return { error: `${path} could not be read at ${ref}` };
	}
}

function readSourceBytes({ root, realRoot, head, path }) {
	const bad =
		checkPath(path) ??
		(path.split('/').some((part) => part.toLowerCase() === '.git')
			? `${path} is inside .git`
			: null);
	if (bad) return { error: bad };
	if (head) return readBlobAtRef(root, head, path);
	const file = join(root, path);
	if (!existsSync(file)) return { error: `${path} is not in the working tree` };
	if (!lstatSync(file).isFile() || !realpathSync(file).startsWith(`${realRoot}${sep}`))
		return { error: `${path} is a link or not a file` };
	return { bytes: readFileSync(file) };
}

/** Statically extract `export const testFiles = [...]` string entries from `run-tooling-tests.mjs`. */
export function parseToolingList(source) {
	const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
	const match = /export\s+const\s+testFiles\s*=\s*\[([\s\S]*?)\]/.exec(stripped);
	if (!match) return null;
	const entries = [];
	for (const item of match[1].matchAll(/['"]([^'"]+)['"]/g)) entries.push(item[1]);
	return entries;
}

function toolingForHead(root, head) {
	if (!head) return undefined;
	const read = readBlobAtRef(root, head, 'scripts/run-tooling-tests.mjs');
	if (read.error) return null;
	return parseToolingList(read.bytes.toString('utf8'));
}

/**
 * The cases of a file a test driver ran that its output does not show running (skipped, or left
 * out by the driver's own selection), so the report never counts one as passed.
 */
function casesNotRun(file, job) {
	if (!job?.casesRun) return [];
	const ran = (name) =>
		job.rels.some((rel) =>
			job.casesRun.some((row) => row === `${rel}::${name}` || row.startsWith(`${rel}::${name}[`))
		);
	return extractTestCases({ name: 'Python' }, job.files.get(file).toString('utf8'))
		.filter((entry) => !ran(entry.name))
		.map((entry) => `${file}::${entry.name}`);
}

/**
 * Proves every test file in `files` against `mergeBase` using Phase 2's proof engine.
 * Returns `{ byFile, logs, left, notes, interrupted? }` where `byFile` maps each repo-relative path
 * to `{ check, result, why, cases, failedCases, addedCases, rels }`.
 */
export async function proveAddedFiles({
	root,
	mergeBase,
	head,
	files,
	withPaths = [],
	timeoutSeconds,
	botcore,
	proofRoot,
	env,
	err = () => {},
	now,
	sleep,
	clock,
}) {
	const uniqueFiles = [...new Set(files)];
	const byFile = new Map();
	if (uniqueFiles.length === 0) return { byFile, logs: [], left: [], notes: [] };

	const git = gitIn(root);
	let commit;
	let tree;
	try {
		commit = git(['rev-parse', '--verify', '--quiet', `${mergeBase}^{commit}`]).trim();
		tree = git(['rev-parse', `${commit}^{tree}`]).trim();
	} catch {
		const why = `${mergeBase} is not a commit in this repository`;
		for (const file of uniqueFiles)
			byFile.set(file, {
				check: null,
				result: 'could-not-replay',
				why,
				cases: [],
				failedCases: [],
				addedCases: [],
			});
		return { byFile, logs: [], left: [], notes: [why] };
	}

	const realRoot = realpathSync(root);
	const cleanWith = [...new Set(withPaths)].filter((path) => !uniqueFiles.includes(path));
	const withBuffers = new Map();
	for (const path of cleanWith) {
		const read = readSourceBytes({ root, realRoot, head, path });
		if (read.error) {
			for (const file of uniqueFiles)
				byFile.set(file, {
					check: null,
					result: 'could-not-replay',
					why: `--with file invalid: ${read.error}`,
					cases: [],
					failedCases: [],
					addedCases: [],
				});
			return { byFile, logs: [], left: [], notes: [read.error] };
		}
		withBuffers.set(path, read.bytes);
	}

	const jobs = [];
	for (const path of uniqueFiles) {
		const read = readSourceBytes({ root, realRoot, head, path });
		if (read.error) {
			byFile.set(path, {
				check: null,
				result: 'could-not-replay',
				why: read.error,
				cases: [],
				failedCases: [],
				addedCases: [],
			});
			continue;
		}
		const content = new Map([[path, read.bytes]]);
		for (const [extraPath, buf] of withBuffers) content.set(extraPath, buf);
		jobs.push({
			finding: path,
			source: 'added',
			kind: 'tests',
			tests: [path],
			overlay: true,
			with: cleanWith,
			tree,
			commit,
			files: content,
		});
	}

	if (jobs.length === 0) return { byFile, logs: [], left: [], notes: [] };

	const byTree = new Map([[`${tree}\0${commit}`, { tree, commit, jobs }]]);
	const tooling = toolingForHead(root, head);
	let session;
	try {
		session = await executeProofSession(byTree, {
			root,
			git,
			botcore,
			proofRoot,
			env,
			err,
			now,
			sleep,
			clock,
			...(timeoutSeconds !== undefined ? { stepTimeout: timeoutSeconds } : {}),
			...(tooling !== undefined ? { tooling } : {}),
		});
	} catch (error) {
		const why = error instanceof Error ? error.message : String(error);
		for (const job of jobs)
			byFile.set(job.tests[0], {
				check: null,
				result: 'could-not-replay',
				why,
				cases: [],
				failedCases: [],
				addedCases: [],
			});
		return { byFile, logs: [], left: [], notes: [why] };
	}

	if (session.interrupted) {
		for (const job of jobs)
			byFile.set(job.tests[0], {
				check: null,
				result: 'could-not-replay',
				why: session.interrupted,
				cases: [],
				failedCases: [],
				addedCases: [],
			});
		return { byFile, logs: [], left: [], notes: [session.interrupted], interrupted: true };
	}

	if (session.error) {
		for (const job of jobs)
			byFile.set(job.tests[0], {
				check: null,
				result: 'could-not-replay',
				why: session.error,
				cases: [],
				failedCases: [],
				addedCases: [],
			});
		return { byFile, logs: [], left: [], notes: [session.error] };
	}

	const notes = [];
	for (const line of session.lines) {
		for (const entry of line.items) {
			const file = entry.tests?.[0] ?? entry.finding;
			if (!file) continue;
			const rustNotRun = rustCasesNotRun(entry.job);
			byFile.set(file, {
				check: line.check,
				result: entry.result,
				...(entry.why ? { why: entry.why } : {}),
				cases: entry.cases ?? [],
				failedCases: entry.failedCases ?? [],
				addedCases: entry.addedCases ?? [],
				skippedCases: [
					...casesNotRun(file, entry.job),
					...rustNotRun.map(({ name }) => `${file}::${name}`),
				],
				skippedWhy: Object.fromEntries(
					rustNotRun.map(({ name, why }) => [`${file}::${name}`, why])
				),
				rels: entry.job?.rels ?? [file],
			});
		}
	}
	for (const { path, why } of session.left)
		notes.push(
			`the proof's worktree ${path} was left (${why}): the next prove, or the hourly disk job, removes it`
		);
	return { byFile, logs: session.logs, left: session.left, notes };
}
