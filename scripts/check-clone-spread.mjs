#!/usr/bin/env node
/**
 * Clone spread guard: a change may not spread a copy into a third file, or a further one.
 *
 * Copies in three or more files are the bloat that grows costlier every week: agents copy what
 * they find. The weekly sweep (sweep-bloat, #1098) fell behind on them, so the owner adopted a
 * per-commit check on 2026-12-06 that counts only the copies a change creates or widens. It
 * never asks a change to remove a copy that was there before it.
 *
 * A copy is what the sweep measures: a run of CLONE_WINDOW comparable lines (whitespace aside,
 * trivial lines and import lists skipped) found in several measured files. The measured files,
 * the window and the spread come from the bloat-sweeper skill's own script, so this check and the
 * sweep's "copies in 3+ files" count the same things. For each window a changed file holds after
 * the change, the check counts the files holding it before and after. It fails when the count
 * reaches SPREADING_FILES and rose, and names the changed files that newly hold it. A copy moved
 * from one file to another keeps its count, so moving code passes, and a renamed file counts once
 * on each side. An edit made to every copy of an existing copy (a renamed identifier, a codemod)
 * gives the copy text nobody held before; that is an edit, not a spread, when it replaces text
 * every holder held and the change removed from each, or when it is the same edit made earlier
 * in the other holders (`findSpread` has the rules). A near-copy pasted beside the old text is
 * still a spread.
 *
 * Modes:
 *   --staged            the index against HEAD (pre-commit); against MERGE_HEAD while a merge is
 *                       open, and against nothing on a first commit
 *   --head <rev>        <rev> against the merge base (pre-push: --head HEAD)
 *   --base <rev> [--head <rev>]
 *                       a commit range: <head> (default HEAD) against <base>
 *   (default)           the working tree's tracked files against the merge base (pnpm check, and
 *                       so CI, whose checkout is the commit under test)
 * The merge base is with AFD_BASE when it is set (CI), and then only with it; otherwise with
 * origin/main, else main.
 *
 * A copy that cannot go yet (a line added to near-copies that makes them full ones, say) takes an
 * entry in scripts/policy/clone-spread.json: the copy's id, which a finding prints, its files, a
 * reason and the issue that removes it. A finding is accepted when one entry names one of its
 * windows and all its files. Every run reads the register on the side it checks, and an entry
 * whose files are gone or no longer all hold that copy fails until it is removed.
 *
 * Usage: node scripts/check-clone-spread.mjs [--staged | --head <rev> | --base <rev> [--head <rev>]]
 *          [--register <path> | --no-register] [--json]
 * --no-register reads no register, for replaying commits made before it existed.
 * Exit code 1 = a copy spread, or a register entry is malformed or stale; 2 = it could not run.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
	CLONE_WINDOW,
	comparableLines,
	isMeasured,
	loadSettings,
	SPREADING_FILES,
	withSeededSkillsExcluded,
} from '../endpoints/botcore/src/botcore/skills/bloat-sweeper/scripts/sweep.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
/** The repository read: this one, or `--root` (the tests' temporary repositories). */
let root = ROOT;
/** Fixtures repeat setup by design; the sweep leaves them out of its copies too. */
const FIXTURE = /fixtures?\b/u;
export const DEFAULT_REGISTER = 'scripts/policy/clone-spread.json';
const COPY_ID = /^[0-9a-f]{12}$/u;

/** A window's id: what a finding prints and a register entry names. */
export function copyId(key) {
	return createHash('sha256').update(key).digest('hex').slice(0, 12);
}

/** Each window of `window` comparable lines in `contents`, with the lines it spans. */
export function windowsOf(contents, window = CLONE_WINDOW) {
	const lines = comparableLines(contents);
	const windows = [];
	for (let start = 0; start + window <= lines.length; start++) {
		windows.push({
			key: lines
				.slice(start, start + window)
				.map(({ text }) => text)
				.join('\n'),
			line: lines[start].line,
			endLine: lines[start + window - 1].line,
		});
	}
	return windows;
}

/** Whether two windows share at least half their lines, as a multiset: one is an edit of the other. */
export function similarWindows(left, right) {
	const counts = new Map();
	const leftLines = left.split('\n');
	for (const line of leftLines) counts.set(line, (counts.get(line) ?? 0) + 1);
	let shared = 0;
	for (const line of right.split('\n')) {
		const count = counts.get(line) ?? 0;
		if (count > 0) {
			shared += 1;
			counts.set(line, count - 1);
		}
	}
	return shared * 2 >= leftLines.length;
}

function addHolder(map, key, path) {
	const holders = map.get(key) ?? new Set();
	holders.add(path);
	map.set(key, holders);
}

/**
 * The lines `before` and `after` share, as `[i, j]` index pairs in order: a shortest edit script
 * (Myers), or `undefined` when it needs more than `limit` edits.
 */
function commonLines(before, after, limit) {
	const n = before.length;
	const m = after.length;
	const offset = n + m + 1;
	const v = new Int32Array(2 * offset + 1);
	const trace = [];
	let end;
	for (let d = 0; d <= Math.min(n + m, limit) && end === undefined; d++) {
		trace.push(v.slice(offset - d - 1, offset + d + 2));
		for (let k = -d; k <= d; k += 2) {
			let x =
				k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])
					? v[offset + k + 1]
					: v[offset + k - 1] + 1;
			let y = x - k;
			while (x < n && y < m && before[x] === after[y]) {
				x += 1;
				y += 1;
			}
			v[offset + k] = x;
			if (x >= n && y >= m) {
				end = d;
				break;
			}
		}
	}
	if (end === undefined) return undefined;
	const pairs = [];
	let x = n;
	let y = m;
	for (let d = end; d >= 0; d--) {
		// trace[d] holds v[k] for k in [-d - 1, d + 1] as it stood before step d.
		const saved = (k) => trace[d][k + d + 1];
		const k = x - y;
		let previousX = 0;
		let previousY = 0;
		if (d > 0) {
			const previousK = k === -d || (k !== d && saved(k - 1) < saved(k + 1)) ? k + 1 : k - 1;
			previousX = saved(previousK);
			previousY = previousX - previousK;
		}
		while (x > previousX && y > previousY) {
			x -= 1;
			y -= 1;
			pairs.push([x, y]);
		}
		x = previousX;
		y = previousY;
	}
	return pairs.reverse();
}

/**
 * How the lines after a change line up with those before it: `origins[j]` is the index of the
 * line before that line `j` keeps or replaces, or -1 for one the change inserted. A shortest
 * edit script pairs the lines each changed run deleted and added, in order; added lines past the
 * deleted ones are inserted. A middle needing more than `limit` edits is one changed run, paired
 * in order: its windows are still edits only of old windows this file and every other holder
 * lost, which new text pasted in place of a file's own code is not.
 */
export function alignLines(before, after, limit = 2_000) {
	const origins = new Array(after.length).fill(-1);
	let head = 0;
	while (head < before.length && head < after.length && before[head] === after[head]) {
		origins[head] = head;
		head += 1;
	}
	let endBefore = before.length;
	let endAfter = after.length;
	while (endBefore > head && endAfter > head && before[endBefore - 1] === after[endAfter - 1]) {
		endBefore -= 1;
		endAfter -= 1;
		origins[endAfter] = endBefore;
	}
	const matches = commonLines(before.slice(head, endBefore), after.slice(head, endAfter), limit);
	let i = 0;
	let j = 0;
	for (const [matchI, matchJ] of [...(matches ?? []), [endBefore - head, endAfter - head]]) {
		for (let step = 0; i + step < matchI && j + step < matchJ; step++) {
			origins[head + j + step] = head + i + step;
		}
		if (head + matchJ < endAfter) origins[head + matchJ] = head + matchI;
		i = matchI + 1;
		j = matchJ + 1;
	}
	return { origins };
}

/**
 * The copies a change spreads. `base` maps every measured path before the change to its
 * contents; `changed` maps each measured path the change touched to its contents after it, or
 * `undefined` when the change deleted it; `renamedFrom` maps a path the change renamed to its old
 * path. Returns one finding per run of spread windows in a changed file with the same holders:
 * its lines, the ids of its windows, the files holding it after the change, and how many held it
 * before.
 *
 * A window spreads when the files holding it reach `spread` and outnumber those that held it
 * before, and this file did not hold it. It is an edit, not a spread, when fewer than half its
 * lines, counted from the old window's start, are new (`alignLines`: inserted, not keeping or
 * replacing an old line in place), and the old window holding the lines it keeps or replaces
 * (the one starting at the first, when they span more) is one this file lost in the change and
 * each other holder either lost too (an edit made to every copy at once, however much of each
 * line changed, or part of a copy swapped for other lines in the same place, six lines of a
 * larger copy or more) or already holds the new window in its stead, the two sharing half their
 * lines (the same edit made earlier, one file at a time, or a near-copy converging on a copy two
 * files hold). Inserted lines are new text, so a copy or near-copy pasted beside the text it
 * imitates spreads, whatever else the change does to that text. Not seen as edits, so reported:
 * a copy grown by half a window or more in one change, an edited copy moved past unchanged
 * lines, and a line added at a copy's edge in every file at once when the files' code around it
 * differs, unless the change also edits the copy's lines next to it.
 */
export function findSpread({
	base,
	changed,
	renamedFrom = new Map(),
	window = CLONE_WINDOW,
	spread = SPREADING_FILES,
}) {
	const changedBase = new Map();
	const after = new Map();
	const afterChanged = new Map();
	const wanted = new Set();
	for (const [path, contents] of changed) {
		if (base.has(path)) {
			const windows = windowsOf(base.get(path), window);
			changedBase.set(path, windows);
			for (const { key } of windows) wanted.add(key);
		}
		if (contents === undefined) continue;
		const windows = windowsOf(contents, window);
		after.set(path, windows);
		for (const { key } of windows) {
			wanted.add(key);
			addHolder(afterChanged, key, path);
		}
	}
	if (after.size === 0) return [];
	// Only windows a changed file holds on either side matter, so only those are indexed.
	const before = new Map();
	for (const [path, contents] of base) {
		const windows = changedBase.get(path) ?? windowsOf(contents, window);
		for (const { key } of windows) if (wanted.has(key)) addHolder(before, key, path);
	}
	const holdersBefore = (key) => before.get(key) ?? new Set();
	// A file the change left alone holds the same windows after it as before it.
	const afterCache = new Map();
	const holdersAfter = (key) => {
		let holders = afterCache.get(key);
		if (!holders) {
			holders = new Set([
				...[...holdersBefore(key)].filter((path) => !changed.has(path)),
				...(afterChanged.get(key) ?? []),
			]);
			afterCache.set(key, holders);
		}
		return holders;
	};
	const basePath = (path) => renamedFrom.get(path) ?? path;
	// How many times a changed file holds a window, before and after: a file holding a copy twice
	// that edits one of them has lost one.
	const tallies = new Map();
	const tally = (windows) => {
		if (!windows) return new Map();
		let counts = tallies.get(windows);
		if (!counts) {
			counts = new Map();
			for (const { key } of windows) counts.set(key, (counts.get(key) ?? 0) + 1);
			tallies.set(windows, counts);
		}
		return counts;
	};
	const dropped = (old, other) =>
		changed.has(other) &&
		(tally(changedBase.get(basePath(other))).get(old) ?? 0) >
			(tally(after.get(other)).get(old) ?? 0);
	/** For `path`, whether the window at a position is an edit (see above). */
	const edits = (path) => {
		const oldPath = basePath(path);
		const old = changedBase.get(oldPath) ?? [];
		let origins;
		return (position, key, holders) => {
			if (old.length === 0) return false;
			if (!origins) {
				const texts = (contents) => comparableLines(contents).map(({ text }) => text);
				({ origins } = alignLines(texts(base.get(oldPath)), texts(changed.get(path))));
			}
			const mapped = origins.slice(position, position + window).filter((origin) => origin >= 0);
			if ((window - mapped.length) * 2 >= window) return false;
			// The old windows holding every line this window keeps or replaces, or the one starting at
			// its first when they span more (the last, past the old end): what it took the place of.
			const top = Math.min(Math.min(...mapped), old.length - 1);
			const bottom = Math.max(0, Math.min(Math.max(...mapped) - window + 1, top));
			const others = [...holders].filter((other) => other !== path);
			for (let start = top; start >= bottom; start--) {
				// Lines inserted since the old window's first line count against it too, so growth
				// woven through a copy adds up across its windows.
				let from = position;
				while (
					from > 0 &&
					position - from < window &&
					!(origins[from - 1] >= 0 && origins[from - 1] < start)
				) {
					from -= 1;
				}
				let grown = 0;
				for (let line = from; line < position + window; line++) if (origins[line] < 0) grown += 1;
				if (grown * 2 >= window) continue;
				const previous = old[start].key;
				if (
					dropped(previous, path) &&
					others.every(
						(other) =>
							dropped(previous, other) ||
							(holdersBefore(key).has(basePath(other)) &&
								!holdersAfter(previous).has(other) &&
								similarWindows(key, previous))
					)
				) {
					return true;
				}
			}
			return false;
		};
	};

	const findings = [];
	for (const [path, windows] of [...after].sort(([left], [right]) => left.localeCompare(right))) {
		const isEdit = edits(path);
		let run;
		let previous = -2;
		const close = () => {
			if (run) findings.push({ ...run, files: [...run.files].sort() });
			run = undefined;
		};
		for (const [position, { key, line, endLine }] of windows.entries()) {
			const now = holdersAfter(key);
			const was = holdersBefore(key);
			if (
				now.size < spread ||
				now.size <= was.size ||
				was.has(basePath(path)) ||
				isEdit(position, key, now)
			) {
				close();
				continue;
			}
			const holders = [...now].sort().join('\n');
			if (run && previous === position - 1 && run.holders === holders) {
				run.endLine = endLine;
				run.copies.push(copyId(key));
				run.before = Math.max(run.before, was.size);
			} else {
				close();
				run = {
					path,
					line,
					endLine,
					copies: [copyId(key)],
					files: new Set(now),
					holders,
					before: was.size,
				};
			}
			previous = position;
		}
		close();
	}
	return findings.map(({ holders: _holders, ...finding }) => finding);
}

export function git(args, options = {}) {
	return execFileSync('git', args, {
		cwd: root,
		encoding: 'utf8',
		maxBuffer: 1024 * 1024 * 1024,
		stdio: ['pipe', 'pipe', 'pipe'],
		...options,
	});
}

export function tryGit(args, options) {
	try {
		return git(args, options).trim();
	} catch {
		return undefined;
	}
}

/** The contents of `specs` (`<rev>:<path>` or `:<path>`), read in one `git cat-file --batch`. */
export function readObjects(specs) {
	const contents = new Map();
	if (specs.length === 0) return contents;
	const out = execFileSync('git', ['cat-file', '--batch'], {
		cwd: root,
		input: `${specs.join('\n')}\n`,
		maxBuffer: 1024 * 1024 * 1024,
	});
	let offset = 0;
	for (const spec of specs) {
		const end = out.indexOf(0x0a, offset);
		if (end === -1) throw new Error(`git cat-file ended before ${spec}`);
		const header = out.subarray(offset, end).toString('utf8');
		offset = end + 1;
		if (header === `${spec} missing`) {
			contents.set(spec, undefined);
			continue;
		}
		const parsed = /^[0-9a-f]+ (\w+) (\d+)$/u.exec(header);
		const size = Number(parsed?.[2]);
		if (parsed?.[1] !== 'blob' || offset + size > out.length)
			throw new Error(`git cat-file could not read ${spec}: ${header}`);
		contents.set(spec, out.subarray(offset, offset + size).toString('utf8'));
		offset += size + 1;
	}
	return contents;
}

/** `paths` mapped to their contents in the object `spec(path)` names, `undefined` if none. */
function byPath(paths, spec) {
	const objects = readObjects(paths.map(spec));
	return new Map(paths.map((path) => [path, objects.get(spec(path))]));
}

function fromWorkingTree(paths) {
	return new Map(
		paths.map((path) => {
			const file = join(root, path);
			return [path, existsSync(file) ? readFileSync(file, 'utf8') : undefined];
		})
	);
}

function measuredFilter() {
	const settings = loadSettings(root);
	const tracked = git(['ls-files', '-z']).split('\0').filter(Boolean);
	const measured = withSeededSkillsExcluded(root, tracked, settings);
	return (path) => isMeasured(path, measured) && !FIXTURE.test(path);
}

/** The merge base with AFD_BASE when it names a commit, and then only it; else origin/main or main. */
export function mergeBase(head = 'HEAD', options) {
	const named = process.env.AFD_BASE;
	if (named && !/^0+$/u.test(named)) {
		const base = tryGit(['merge-base', named, head], options);
		if (!base) throw new Error(`AFD_BASE (${named}) has no merge base with ${head}`);
		return base;
	}
	for (const ref of ['origin/main', 'main']) {
		const base = tryGit(['merge-base', ref, head], options);
		if (base) return base;
	}
	throw new Error(
		'neither origin/main nor main has a merge base with HEAD: fetch main, or set AFD_BASE'
	);
}

/**
 * The change to check, as `findSpread` takes it, read from git, with `read` reading any path on
 * the side being checked (the register and the files it names).
 */
export function readChange({ staged = false, base: baseRev, head } = {}) {
	const measured = measuredFilter();
	let from;
	let diff;
	let read;
	if (staged) {
		read = (paths) => byPath(paths, (path) => `:${path}`);
		from = tryGit(['rev-parse', '--verify', '-q', 'MERGE_HEAD^{commit}']);
		from ??= tryGit(['rev-parse', '--verify', '-q', 'HEAD^{commit}']);
		if (from === undefined && tryGit(['symbolic-ref', '-q', 'HEAD']) === undefined)
			throw new Error('HEAD is neither a commit nor an unborn branch');
		// No HEAD: a first commit, checked against nothing.
		diff = from ? ['diff', '--cached', '--name-only', '-z', from] : undefined;
	} else if (baseRev || head) {
		const to = git(['rev-parse', '--verify', `${head ?? 'HEAD'}^{commit}`]).trim();
		from = baseRev ? git(['rev-parse', '--verify', `${baseRev}^{commit}`]).trim() : mergeBase(to);
		read = (paths) => byPath(paths, (path) => `${to}:${path}`);
		diff = ['diff', '--name-only', '-z', from, to];
	} else {
		from = mergeBase();
		read = fromWorkingTree;
		diff = ['diff', '--name-only', '-z', from];
	}
	const touched = (diff ? git([...diff, '--no-renames']) : git(['ls-files', '--cached', '-z']))
		.split('\0')
		.filter(Boolean)
		.filter(measured);
	const basePaths = from
		? git(['ls-tree', '-r', '--name-only', '-z', from]).split('\0').filter(Boolean).filter(measured)
		: [];
	// A scan that measures nothing would pass every change: the repository has source to measure.
	if (from && basePaths.length === 0)
		throw new Error('measured no source files before the change: check [sweep] in botcore.toml');
	if (touched.length === 0)
		return { base: new Map(), changed: new Map(), renamedFrom: new Map(), read };
	// A path the change left alone reads the same on both sides, so it is read where the change is
	// (the index, the working tree or <head>): a partial clone has the base's trees but fetches
	// each blob on demand, and only the touched paths need the base's blobs.
	const touchedSet = new Set(touched);
	const base = new Map([
		...read(basePaths.filter((path) => !touchedSet.has(path))),
		...byPath(
			basePaths.filter((path) => touchedSet.has(path)),
			(path) => `${from}:${path}`
		),
	]);
	const changed = read(touched);
	const renamedFrom = new Map();
	if (diff) {
		const renames = git([
			...diff.filter((arg) => arg !== '--name-only'),
			'-M',
			'--name-status',
			'--diff-filter=R',
		])
			.split('\0')
			.filter(Boolean);
		for (let at = 0; at + 2 < renames.length; at += 3)
			renamedFrom.set(renames[at + 2], renames[at + 1]);
	}
	return { base, changed, renamedFrom, read };
}

/**
 * The accepted copies in `register` (`{"accepted": [{copy, files, reason, issue}]}`), checked
 * with `read` (paths to contents, `undefined` for a missing file). Each entry names a copy's id,
 * three or more files holding it, a reason and the issue that will remove it. It goes stale, and
 * fails, once a file is gone or no longer holds that copy, so an entry never outlives its copy.
 */
export function checkRegister(register, read, window = CLONE_WINDOW) {
	const problems = [];
	const entries = register?.accepted;
	if (!Array.isArray(entries))
		return { entries: [], problems: ['the register has no "accepted" list'] };
	const valid = [];
	for (const [at, entry] of entries.entries()) {
		const name = `accepted[${at}]`;
		const files = entry?.files;
		const before = problems.length;
		if (typeof entry?.copy !== 'string' || !COPY_ID.test(entry.copy))
			problems.push(`${name}: "copy" is the id the finding printed (12 hex characters)`);
		if (
			!Array.isArray(files) ||
			files.length < SPREADING_FILES ||
			!files.every((file) => typeof file === 'string' && file !== '') ||
			new Set(files).size !== files.length
		)
			problems.push(`${name}: "files" lists ${SPREADING_FILES} or more distinct paths`);
		if (typeof entry?.reason !== 'string' || entry.reason.trim() === '')
			problems.push(`${name}: "reason" says why the copy stays for now`);
		if (typeof entry?.issue !== 'string' || !/^#\d+$/u.test(entry.issue))
			problems.push(`${name}: "issue" names the issue that removes the copy, as "#123"`);
		if (problems.length > before) continue;
		const contents = read(files);
		const missing = files.filter((file) => contents.get(file) === undefined);
		if (missing.length > 0) {
			problems.push(`${name}: stale, ${missing.join(', ')} no longer exists: remove the entry`);
			continue;
		}
		const without = files.filter(
			(file) => !windowsOf(contents.get(file), window).some(({ key }) => copyId(key) === entry.copy)
		);
		if (without.length > 0) {
			problems.push(
				`${name}: stale, copy ${entry.copy} is no longer in ${without.join(', ')}: remove the entry`
			);
			continue;
		}
		valid.push(entry);
	}
	return { entries: valid, problems };
}

/** Whether one entry names one of `finding`'s windows and all of its files. */
export function isAccepted(finding, entries) {
	return entries.some(
		(entry) =>
			finding.copies.includes(entry.copy) &&
			finding.files.every((file) => entry.files.includes(file))
	);
}

export function formatFindings(findings) {
	const lines = [];
	for (const { path, line, endLine, copies, files, before } of findings) {
		const others = files.filter((file) => file !== path);
		lines.push(
			`${path}:${line}-${endLine}: copy ${copies[0]} is now in ${files.length} files (was ${before}); it is also in:`,
			...others.map((file) => `    ${file}`)
		);
	}
	return lines.join('\n');
}

export function main(argv = process.argv.slice(2)) {
	const { values } = parseArgs({
		args: argv,
		options: {
			staged: { type: 'boolean', default: false },
			base: { type: 'string' },
			head: { type: 'string' },
			json: { type: 'boolean', default: false },
			register: { type: 'string', default: DEFAULT_REGISTER },
			'no-register': { type: 'boolean', default: false },
			root: { type: 'string' },
		},
	});
	root = values.root ? resolve(values.root) : ROOT;
	if (values.staged && (values.base || values.head))
		throw new Error('--staged does not combine with --base or --head');
	const { base, changed, renamedFrom, read } = readChange(values);
	let entries = [];
	let problems = [];
	if (!values['no-register']) {
		const register = read([values.register]).get(values.register);
		if (register === undefined) throw new Error(`no register at ${values.register}`);
		({ entries, problems } = checkRegister(JSON.parse(register), read));
	}
	const all = findSpread({ base, changed, renamedFrom });
	const findings = all.filter((finding) => !isAccepted(finding, entries));
	if (values.json) {
		console.log(
			JSON.stringify(
				{ changed: changed.size, findings, accepted: all.length - findings.length, problems },
				null,
				2
			)
		);
	} else {
		if (findings.length > 0) {
			console.error(
				`Clone spread: ${findings.length} cop${findings.length === 1 ? 'y' : 'ies'} this change spreads to ${SPREADING_FILES} or more files.\n`
			);
			console.error(formatFindings(findings));
			console.error(
				'\nUse the copy that is already there, or extract one shared helper and call it from every copy.' +
					` A copy that cannot go yet takes an entry in ${values.register}: its copy id, its files, a` +
					' reason and the issue that removes it. A copy in three or more files before this change is not counted.'
			);
		}
		if (problems.length > 0)
			console.error(`Clone spread register (${values.register}):\n  ${problems.join('\n  ')}`);
		if (findings.length === 0 && problems.length === 0)
			console.log(
				`Clone spread: no copy spread (${changed.size} measured file(s) changed${all.length ? `, ${all.length} accepted` : ''}).`
			);
	}
	return findings.length > 0 || problems.length > 0 ? 1 : 0;
}

function invokedDirectly() {
	try {
		return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (invokedDirectly()) {
	try {
		process.exitCode = main();
	} catch (error) {
		console.error(`check-clone-spread: ${error.message}`);
		process.exitCode = 2;
	}
}
