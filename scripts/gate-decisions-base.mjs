/**
 * What the merge base says for `scripts/gate-decisions.mjs check`: its workflows, read through git,
 * and the archive moves its history proves (lushly-dev/afd#4961). An archived feature's
 * `docs/features/active/<name>/scenarios/**` path filter may be dropped with no gate decision only
 * when git proves every file it matched moved one-for-one to `docs/features/complete/<name>/`
 * under a filter that still selects it on both `pull_request` and `push`. The guard itself, in
 * gate-decisions-workflows.mjs, takes the proofs through its `proveMoves` callback.
 */

import {
	globToRegex,
	parseWorkflow,
	WORKFLOW_FILE,
	WORKFLOWS_DIR,
} from './gate-decisions-workflows.mjs';

/** The merge base's workflows, or `{ unread }` when git could not read one. */
export function readBaseWorkflows(git, base) {
	let listed;
	try {
		listed = git(['ls-tree', '--name-only', base, `${WORKFLOWS_DIR}/`]);
	} catch (error) {
		return {
			unread: `git could not list ${WORKFLOWS_DIR} at ${base.slice(0, 8)} (${error.message})`,
		};
	}
	const map = new Map();
	for (const path of listed.split('\n').filter(Boolean)) {
		const name = path.slice(WORKFLOWS_DIR.length + 1);
		if (!WORKFLOW_FILE.test(name)) continue;
		try {
			const text = git(['show', `${base}:${path}`]);
			map.set(name, parseWorkflow(text));
		} catch (error) {
			return { unread: `git could not read ${path} at ${base.slice(0, 8)} (${error.message})` };
		}
	}
	return { workflows: map };
}

/** The one glob shape a proved move can drop: a single, literal feature's active scenarios. */
const ARCHIVED_SCENARIOS = /^docs\/features\/active\/([a-z0-9][a-z0-9._-]*)\/scenarios\/\*\*$/;
/** Both events must drop the old glob and cover every moved file. */
export const ARCHIVE_MOVE_EVENTS = ['pull_request', 'push'];
/** GitHub filter syntax `globToRegex` does not model (`?`, `+`, ranges, escapes): never proved. */
const UNMODELED = /[?+[\]\\]/;
/** A name the proof cannot compare: a replaced byte, a control character or a line separator. */
const UNREADABLE = /[\p{Cc}\p{Zl}\p{Zp}\ufffd]/u;

/** Whether a GitHub `paths` list selects `path`: the last matching pattern decides. */
function pathsSelect(patterns, path) {
	let selected = false;
	for (const pattern of patterns) {
		if (pattern.startsWith('!')) {
			if (globToRegex(pattern.slice(1)).test(path)) selected = false;
		} else if (globToRegex(pattern).test(path)) selected = true;
	}
	return selected;
}

/**
 * Every tracked file under `dir` at a revision (or in the index when `rev` is null), each with its
 * mode and object id. The glob is `<dir>/**`, so every descendant is a match. Throws on a name it
 * cannot compare, which refuses the proof.
 */
function trackedUnder(git, rev, dir) {
	const args =
		rev === null
			? ['ls-files', '-s', '-z', '--', dir]
			: ['ls-tree', '-r', '-z', '--full-tree', rev, '--', dir];
	const entries = new Map();
	for (const record of git(args).split('\0').filter(Boolean)) {
		const tab = record.indexOf('\t');
		const path = record.slice(tab + 1);
		if (UNREADABLE.test(path)) throw new Error(`a file name under ${dir} cannot be compared`);
		const [mode, a, b] = record.slice(0, tab).split(' ');
		entries.set(path, `${mode} ${rev === null ? a : b}`);
	}
	return entries;
}

/**
 * Whether git proves that removing `pattern`, an archived feature's
 * `docs/features/active/<name>/scenarios/**` glob, narrows nothing. The source set is every file the
 * old folder tracked just before the move: at the base when it still holds them (a move in this
 * change, landing at HEAD), else at the single parent of the last base commit that touched the
 * folder (an empty glob today proves nothing), and no other commit on the base may have removed a
 * file from the folder. Git must confirm the repository is not shallow to prove this.
 * Each source must arrive unchanged (same mode and
 * object) at its own `docs/features/complete/<name>/scenarios/` path, in a folder that held nothing
 * before the move, so an archive split over commits is not proved; each destination must still be
 * tracked at HEAD and in the index and be selected by the `after` workflow's `paths` on both
 * `pull_request` and `push`; and neither HEAD nor the index may track a file under the old path.
 * Returns `{ proved: true, source, destination, moves }` or `{ proved: false, reason }`; any git
 * failure refuses.
 */
export function proveArchivedScenarioMove({ git, base, head = 'HEAD', pattern, before, after }) {
	const refuse = (reason) => ({ proved: false, reason });
	const shape = ARCHIVED_SCENARIOS.exec(pattern);
	if (!shape) return refuse('only a literal docs/features/active/<name>/scenarios/** glob');
	const oldDir = `docs/features/active/${shape[1]}/scenarios`;
	const newDir = `docs/features/complete/${shape[1]}/scenarios`;

	for (const event of ARCHIVE_MOVE_EVENTS) {
		if (!before?.events?.has(event) || !after?.events?.has(event))
			return refuse(`${event} is not a trigger before and after`);
		const was = before.filters[event]?.paths;
		const now = after.filters[event]?.paths;
		if (!was?.includes(pattern)) return refuse(`${event} did not list it`);
		if (!now) return refuse(`${event} has no paths list after`);
		if (now.includes(pattern)) return refuse(`${event} still lists it`);
		if (after.filters[event]?.pathsIgnore) return refuse(`${event} also has paths-ignore`);
		const unmodeled = now.find((one) => UNMODELED.test(one));
		if (unmodeled)
			return refuse(`${event}.paths uses syntax this proof does not model: ${unmodeled}`);
	}

	try {
		for (const rev of [head, null]) {
			const [left] = trackedUnder(git, rev, oldDir).keys();
			if (left)
				return refuse(`${left} is still tracked under the old path at ${rev ?? 'the index'}`);
		}

		let source = base;
		let destination = head;
		let sources = trackedUnder(git, base, oldDir);
		if (sources.size === 0) {
			const line = git(['log', '-1', '--format=%H%x00%P', base, '--', oldDir]).trim();
			if (!line) return refuse(`no commit on the base touched ${oldDir}`);
			const [commit, parents = ''] = line.split('\0');
			const parentList = parents.split(' ').filter(Boolean);
			if (parentList.length !== 1)
				return refuse(`the move commit ${commit.slice(0, 8)} has no single parent`);
			git(['cat-file', '-e', `${parentList[0]}^{commit}`]);
			source = parentList[0];
			destination = commit;
			sources = trackedUnder(git, source, oldDir);
			if (sources.size === 0) return refuse(`${oldDir} held no tracked file before the move`);
			if (trackedUnder(git, destination, oldDir).size)
				return refuse(`${oldDir} still held files after ${commit.slice(0, 8)}`);
		}

		// A shallow boundary looks like a root commit and can hide a deletion.
		if (git(['rev-parse', '--is-shallow-repository']).trim() !== 'false')
			return refuse(`the history is shallow, so earlier removals from ${oldDir} cannot be read`);

		// Any earlier removal from the old folder (a delete, or part of the move) is unproved.
		// A merge's own removals count too; `--diff-merges` brings a patch, so print names only and
		// read the marked commit lines.
		const removals = git([
			'log',
			'--format=commit %H',
			'--name-only',
			'--diff-filter=D',
			'--diff-merges=first-parent',
			'--no-renames',
			base,
			'--',
			oldDir,
		])
			.split('\n')
			.filter((line) => line.startsWith('commit '))
			.map((line) => line.slice('commit '.length));
		const allowed = source === base ? [] : [destination];
		if (removals.some((sha) => !allowed.includes(sha)))
			return refuse(`an earlier commit removed files from ${oldDir}, so the move is not whole`);
		const [earlier] = trackedUnder(git, source, newDir).keys();
		if (earlier) return refuse(`${earlier} already held a place under complete/ before the move`);
		const landed = trackedUnder(git, destination, newDir);
		const atHead = trackedUnder(git, head, newDir);
		const staged = trackedUnder(git, null, newDir);
		const moves = [];
		for (const [from, entry] of sources) {
			const to = `${newDir}/${from.slice(oldDir.length + 1)}`;
			if (!landed.has(to)) return refuse(`${from} has no destination at ${to}`);
			if (landed.get(to) !== entry) return refuse(`${to} changed mode or content in the move`);
			if (!atHead.has(to) || !staged.has(to))
				return refuse(`${to} is no longer tracked at ${head} and in the index`);
			for (const event of ARCHIVE_MOVE_EVENTS) {
				if (!pathsSelect(after.filters[event].paths, to))
					return refuse(`${event}.paths does not cover ${to}`);
			}
			moves.push([from, to]);
		}
		return { proved: true, source, destination, moves };
	} catch (error) {
		return refuse(`git could not read the move (${error.message.split('\n')[0]})`);
	}
}

/**
 * The archived globs `after` drops from `before`, each with its own proof result. A glob absent
 * from the result was never a candidate.
 */
export function archivedMoveProofs({ git, base, before, after }) {
	const results = new Map();
	for (const event of ARCHIVE_MOVE_EVENTS) {
		for (const pattern of before.filters[event]?.paths ?? []) {
			if (results.has(pattern) || !ARCHIVED_SCENARIOS.test(pattern)) continue;
			if (after.filters[event]?.paths?.includes(pattern)) continue;
			results.set(pattern, proveArchivedScenarioMove({ git, base, pattern, before, after }));
		}
	}
	return results;
}

/**
 * The `proveMoves` callback `checkWorkflowsAndEntries` takes: each workflow's archived-glob proofs
 * against `base`, with a note for each proved move.
 */
export function archiveMoveProver(git, base, notes = []) {
	return (file, before, after) => {
		const proofs = archivedMoveProofs({ git, base, before, after });
		for (const [pattern, proof] of proofs) {
			if (!proof.proved) continue;
			notes.push(
				`${WORKFLOWS_DIR}/${file}: dropped "${pattern}" as a proved archive move (${proof.moves.length} files moved in ${proof.destination.slice(0, 8)})`
			);
		}
		return proofs;
	};
}
