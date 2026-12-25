#!/usr/bin/env node
/**
 * New file size guard: a change may not add a source file of NEW_FILE_LIMIT lines or more.
 *
 * A new file is the cheapest one to split, since nothing depends on it yet. The weekly sweep
 * (sweep-bloat, #1098) fixes a few large files a pass while about 60 a week reached 500 lines, so
 * the owner adopted this check on 2026-12-24. Replayed over the 690 commits on main since
 * 2026-12-06, it stops 32; stopping any file that reaches 500 lines would have stopped 118.
 *
 * Only added files count, among those both the sweep (botcore.toml [sweep]) and check-file-size.mjs
 * measure, so tests and generated files are left out. A file git sees as moved is not new, even
 * with a shim left at its old path, unless it comes from a path that was not measured. An existing
 * file may grow until check-file-size.mjs blocks it. Settings are read from the working tree.
 *
 * A file with one job that takes many lines (a table, a barrel, one state machine) takes an entry
 * in the sweep's cohesive file, sweep-cohesive.json: "<path>": { "lines": <now>, "reason": "<the
 * one job>" }. As in the sweep, the entry lapses once the file has grown by a fifth. Every run also
 * fails an entry whose file is gone, is not measured or is back under the sweep's threshold.
 *
 * Usage: node scripts/check-new-file-size.mjs [--staged | --head <rev>]
 *   --staged      the index against HEAD (pre-commit), or MERGE_HEAD while a merge is open
 *   --head <rev>  <rev> against its merge base (pre-push: --head HEAD)
 *   (default)     the working tree's tracked files against the merge base (pnpm check, and so CI)
 * The merge base is check-clone-spread.mjs's: with AFD_BASE when set, else origin/main or main.
 * Exit code 1 = a new file is too long, or an entry is malformed or stale; 2 = it could not run.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
	countLines,
	isJudgedCohesive,
	isMeasured,
	loadSettings,
	trackedFiles,
	withSeededSkillsExcluded,
} from '../endpoints/botcore/src/botcore/skills/bloat-sweeper/scripts/sweep.mjs';
import { git, mergeBase, tryGit } from './check-clone-spread.mjs';
import { shouldSkip } from './check-file-size.mjs';
import { isEntry } from './check-tailnet-literals.mjs';

export const NEW_FILE_LIMIT = 800;

/** What to diff, and how to read a path on the side being checked (`undefined` if absent). */
function sideOf({ staged, head }, root) {
	const at = { cwd: root };
	const object = (rev) => (path) => {
		try {
			return git(['cat-file', 'blob', `${rev}:${path}`], at);
		} catch {
			return undefined;
		}
	};
	if (staged) {
		const from = ['MERGE_HEAD', 'HEAD']
			.map((ref) => tryGit(['rev-parse', '--verify', '-q', `${ref}^{commit}`], at))
			.find(Boolean);
		// No HEAD: a first commit, whose every file is new.
		return { diff: ['--cached', ...(from ? [from] : [])], read: object('') };
	}
	if (head) {
		const to = git(['rev-parse', '--verify', `${head}^{commit}`], at).trim();
		return { diff: [mergeBase(to, at), to], read: object(to) };
	}
	const read = (path) =>
		existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : undefined;
	return { diff: [mergeBase('HEAD', at)], read };
}

/** The files the diff adds to those `counted`, each with its line count. */
function addedFiles({ diff, read }, counted, root) {
	// -B lets git pair a file moved out of a path that now holds only a shim.
	const options = ['--name-status', '-z', '--no-ext-diff', '-B', '-M', '-l0', '--diff-filter=AR'];
	const fields = git(['diff', ...options, ...diff, '--'], { cwd: root }).split('\0');
	const added = [];
	for (let at = 0; at + 1 < fields.length; ) {
		const renamed = fields[at].startsWith('R');
		const from = renamed ? fields[at + 1] : undefined;
		const path = fields[at + (renamed ? 2 : 1)];
		at += renamed ? 3 : 2;
		if (!counted(path) || (renamed && counted(from))) continue;
		// Counted from the contents: git's own count is empty for a file it calls binary.
		const contents = read(path);
		if (contents === undefined) throw new Error(`could not read the new file ${path}`);
		added.push({ path, lines: countLines(contents) });
	}
	return added;
}

/** The cohesive file's entries that are malformed, or that nothing needs any more. */
export function staleEntries(verdicts, { measured, read, threshold }) {
	if (verdicts === null || typeof verdicts !== 'object' || Array.isArray(verdicts))
		return ['must be an object of "<path>": { "lines", "reason" } entries'];
	const problems = [];
	for (const [path, verdict] of Object.entries(verdicts)) {
		if (!Number.isInteger(verdict?.lines) || verdict.lines < 1)
			problems.push(`${path}: "lines" is the file's line count when it was judged`);
		if (typeof verdict?.reason !== 'string' || verdict.reason.trim() === '')
			problems.push(`${path}: "reason" names the file's one job`);
		const contents = read(path);
		if (contents === undefined) problems.push(`${path}: no longer exists: remove the entry`);
		else if (!measured(path))
			problems.push(`${path}: is not source the sweep measures: remove the entry`);
		else if (countLines(contents) < threshold)
			problems.push(`${path}: is under ${threshold} lines now: remove the entry`);
	}
	return problems;
}

export function main(argv = process.argv.slice(2)) {
	const { values } = parseArgs({
		args: argv,
		options: {
			staged: { type: 'boolean', default: false },
			head: { type: 'string' },
			root: { type: 'string' },
		},
	});
	if (values.staged && values.head) throw new Error('--staged does not combine with --head');
	const root = resolve(values.root ?? fileURLToPath(new URL('..', import.meta.url)));
	const tracked = trackedFiles(root);
	const settings = withSeededSkillsExcluded(root, tracked, loadSettings(root));
	const measured = (path) => isMeasured(path, settings);
	const counted = (path) => measured(path) && !shouldSkip(path, root);
	// A scan that measures nothing would pass every change: the repository has source to measure.
	if (!tracked.some(counted))
		throw new Error('no tracked file is measured source: check [sweep] in botcore.toml');

	const side = sideOf(values, root);
	const { read } = side;
	const verdicts = JSON.parse(read(settings.cohesive) ?? '{}');
	const added = addedFiles(side, counted, root);
	const tooLong = added.filter(
		(file) => file.lines >= NEW_FILE_LIMIT && !isJudgedCohesive(file, verdicts ?? {})
	);
	const problems = staleEntries(verdicts, { measured, read, threshold: settings.threshold });

	if (tooLong.length > 0) {
		console.error(
			`New file size: ${tooLong.length} new file(s) of ${NEW_FILE_LIMIT} lines or more.\n`
		);
		for (const { path, lines } of tooLong) console.error(`  ${path}: ${lines} lines`);
		console.error(
			'\nSplit it by responsibility while nothing depends on it. If it has one job that takes this' +
				` many lines, record it in ${settings.cohesive}: "<path>": { "lines": <now>, "reason": "<the one job>" }.`
		);
	}
	if (problems.length > 0) console.error(`${settings.cohesive}:\n  ${problems.join('\n  ')}`);
	if (tooLong.length > 0 || problems.length > 0) return 1;
	console.log(`New file size: ${added.length} new source file(s), none over the limit.`);
	return 0;
}

if (isEntry(process.argv[1], import.meta.url)) {
	try {
		process.exitCode = main();
	} catch (error) {
		console.error(`check-new-file-size: ${error.message}`);
		process.exitCode = 2;
	}
}
