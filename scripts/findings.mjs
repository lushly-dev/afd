#!/usr/bin/env node
/**
 * Records each review finding with its class, file, line and disposition, keeps the tree the
 * reviewer read, and prints and checks the pull request's Review block, so nothing about a finding
 * is carried in prose or typed twice (lushly-dev/afd#3180).
 *
 *   node scripts/findings.mjs snapshot                       before a reviewer starts
 *   node scripts/findings.mjs add --report <file> --reviewer <model> --effort <effort> \
 *     --dispositions valid,noise,declined --reason 3="<why it was skipped>"
 *   node scripts/findings.mjs amend --finding 2 --decision deferred --issue 1234
 *   node scripts/findings.mjs prove                          a check added fails on the reviewed state
 *   node scripts/findings.mjs render                         the fenced block for the Review section
 *   node scripts/findings.mjs render --parts <dir>           a long record: header block and parts
 *   node scripts/findings.mjs check-body --body-file <file> [--part-file <file>]...
 *                                                            before the body is sent
 *
 * Unlike `review-record.mjs`, which serves lane mode and binds a passing review to a clean commit,
 * this script works in every mode on a tree that is not committed yet. Its record is a file of JSON
 * lines in the worktree's git directory, one file for each branch, appended to and never rewritten:
 * a second pass adds to the first, and an amendment is a newer line for the same finding. The
 * block's format, and the record's, are written down for their readers in
 * docs/operations/findings-block.md; `BLOCK_VERSION` is the version it describes.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
	appendFileSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	CLASSES,
	DECISIONS,
	DISPOSITIONS,
	FINDING_WORDS,
	LABELS,
	MISSING_TEST,
	NO_CHECK_REASONS,
	PROOF_RESULTS,
} from './findings-lists.mjs';

/** The version of the fenced block's format (docs/operations/findings-block.md). */
export const BLOCK_VERSION = 1;
/** The version of the record's lines. */
export const RECORD_VERSION = 1;
/** The fenced block's info string. */
export const FENCE = 'afd-findings';
/** A continuation part's info string, and its header's format (docs/operations/findings-block.md). */
export const PART_FENCE = 'afd-findings-part';
/** The version of a part's format. */
export const PART_VERSION = 1;
/**
 * The most characters a rendered block or part is let grow to: GitHub refuses a body or comment
 * over 65,536, and the rest of the body needs room.
 */
export const PART_BUDGET = 60_000;
/** The most characters GitHub takes in a pull request's body or a comment. */
export const GITHUB_LIMIT = 65_536;
/** A parts header's digest of its findings' lines (findings-parts.mjs's `partsDigest`). */
const PARTS_DIGEST = /^sha256:[0-9a-f]{64}$/;
/** The exit code for a refusal: a line, word, body or state this script will not take. */
export const REFUSED = 3;
/** The exit code for a usage error. Any other non-zero exit is the script's own trouble. */
export const USAGE_ERROR = 2;

/** The bases `pnpm verify` and review-record.mjs read; a test pins them to affected/scope.mjs. */
export const DEFAULT_BASES = ['origin/main', 'main'];
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const LINES = /^([1-9]\d*)(?:-([1-9]\d*))?$/;
/** A finding's id: a plain string, given once and kept across passes and amendments. */
const FINDING_ID = /^[1-9]\d{0,5}$/;
export const list = (words) => words.join(', ');

// ---------------------------------------------------------------------------------------------
// One finding, as the block holds it. The same check runs when the record is written and when a
// block is read back, so a block this script renders always parses.

export const text = (value, max = 200) =>
	typeof value === 'string' && value.trim() !== '' && value.length <= max && !/[\r\n]/.test(value);
export const whole = (value) => Number.isInteger(value) && value >= 1;

/** A repository-relative path a finding or check names, or why it is not one. */
export function checkPath(path) {
	if (!text(path, 400)) return 'a path is one line of text';
	if (isAbsolute(path) || /^[A-Za-z]:/.test(path) || path.startsWith('/'))
		return `${path} is not relative to the repository`;
	if (path.includes('\\')) return `${path} uses backslashes: write it with /`;
	if (path.split('/').some((part) => part === '..' || part === '.' || part === ''))
		return `${path} is not a plain repository path`;
	if (/[\s`:]/.test(path)) return `${path} holds a space, backtick or colon`;
	return null;
}

/** Why `lines` ("40" or "40-52") is not a line or range, or null. */
export function checkLines(lines) {
	if (lines === null) return null;
	const match = typeof lines === 'string' && LINES.exec(lines);
	if (!match)
		return `lines must be a line ("40") or a range ("40-52"), not ${JSON.stringify(lines)}`;
	if (match[2] && Number(match[2]) < Number(match[1]))
		return `the range ${lines} ends before it starts`;
	return null;
}

function checkProof(proof) {
	if (proof === null) return null;
	if (!proof || typeof proof !== 'object' || Array.isArray(proof))
		return 'proof is null or an object';
	const extra = Object.keys(proof).filter((key) => !['result', 'run'].includes(key));
	if (extra.length) return `proof has unknown keys: ${list(extra)}`;
	if (!PROOF_RESULTS.includes(proof.result))
		return `proof.result must be one of ${list(PROOF_RESULTS)}`;
	if (!text(proof.run, 100)) return 'proof.run names the proof run: one line of text';
	return null;
}

const FINDING_KEYS = {
	common: ['id', 'pass', 'label', 'class', 'file', 'lines', 'disposition'],
	declined: ['reason'],
	decided: ['decision'],
	'check-added': ['added', 'proof'],
	'no-check': ['reason'],
	covered: ['covered_by', 'proof'],
	deferred: ['issue'],
};

/** The keys a finding in this state carries, in the order the block writes them. */
function keysFor(finding) {
	const keys = [...FINDING_KEYS.common];
	if (finding.disposition === 'declined') keys.push(...FINDING_KEYS.declined);
	if (!decides(finding)) return keys;
	keys.push(...FINDING_KEYS.decided);
	if (finding.decision === 'check-added') keys.push(...FINDING_KEYS['check-added']);
	if (finding.decision === 'no-check') {
		keys.push(...FINDING_KEYS['no-check']);
		if (finding.reason === 'covered') keys.push(...FINDING_KEYS.covered);
	}
	if (finding.decision === 'deferred') keys.push(...FINDING_KEYS.deferred);
	return keys;
}

/** A `valid` finding of a defect carries a decision; a `missing-test` request never does. */
const decides = (finding) => finding.disposition === 'valid' && finding.class !== MISSING_TEST;

/** Why a finding, as the block holds it, is not well formed, or null. */
export function checkFinding(finding) {
	if (!finding || typeof finding !== 'object' || Array.isArray(finding))
		return 'a finding is a JSON object';
	if (typeof finding.id !== 'string' || !FINDING_ID.test(finding.id))
		return 'a finding needs id: a string of digits from "1", as the record gave it';
	const where = `finding ${finding.id}`;
	if (!whole(finding.pass)) return `${where} needs pass: a whole number from 1`;
	if (!LABELS.includes(finding.label)) return `${where}'s label must be one of ${list(LABELS)}`;
	if (!FINDING_WORDS.includes(finding.class))
		return `${where}'s class must be one of ${list(FINDING_WORDS)}`;
	const path = checkPath(finding.file);
	if (path) return `${where}'s file: ${path}`;
	const lines = checkLines(finding.lines);
	if (lines) return `${where}: ${lines}`;
	if (!DISPOSITIONS.includes(finding.disposition))
		return `${where}'s disposition must be one of ${list(DISPOSITIONS)}`;
	// A blocker may be declined too: the label is the reviewer's view of severity, and the session
	// that owns the change decides what it takes, with its reason on the record (#4714).
	if (finding.disposition === 'declined' && !text(finding.reason, 300))
		return `${where} is declined and needs its reason`;
	if (decides(finding)) {
		if (!DECISIONS.includes(finding.decision))
			return `${where} is valid and needs a decision: one of ${list(DECISIONS)}`;
		if (finding.decision === 'no-check' && !NO_CHECK_REASONS.includes(finding.reason))
			return `${where}'s no-check needs a reason: one of ${list(NO_CHECK_REASONS)}`;
	}
	const allowed = keysFor(finding);
	const extra = Object.keys(finding).filter((key) => !allowed.includes(key));
	if (extra.length) return `${where} has keys its state does not take: ${list(extra)}`;
	const missing = allowed.filter((key) => !(key in finding));
	if (missing.length) return `${where} is missing ${list(missing)}`;
	if ('added' in finding) {
		const added = finding.added;
		const shape =
			added && typeof added === 'object' && !Array.isArray(added) ? Object.keys(added) : [];
		if (shape.length !== 1 || !['tests', 'command'].includes(shape[0]))
			return `${where}'s check-added needs added: {"tests": [paths]} or {"command": "<command>"}`;
		if (shape[0] === 'command' && !text(added.command, 300))
			return `${where}'s added.command is one line of text`;
		if (shape[0] === 'tests') {
			if (!Array.isArray(added.tests) || added.tests.length === 0)
				return `${where}'s added.tests names at least one test file`;
			for (const test of added.tests) {
				const reason = checkPath(test);
				if (reason) return `${where}'s added.tests: ${reason}`;
			}
			if (new Set(added.tests).size !== added.tests.length)
				return `${where}'s added.tests names a file twice`;
		}
	}
	if ('covered_by' in finding && !text(finding.covered_by, 300))
		return `${where} is covered and needs covered_by: the check that covers it`;
	if ('issue' in finding && !whole(finding.issue))
		return `${where} is deferred and needs issue: the number it was filed as`;
	if ('proof' in finding) {
		const proof = checkProof(finding.proof);
		if (proof) return `${where}'s ${proof}`;
	}
	return null;
}

/** The finding as the block writes it: its state's keys, in their order, and nothing else. */
export function blockFinding(finding) {
	const out = {};
	for (const key of keysFor(finding)) out[key] = finding[key] ?? null;
	return out;
}

// ---------------------------------------------------------------------------------------------
// A reviewer's report. A finding's line is review-code's
//   BLOCKER src/store.ts:42 — what is wrong. Evidence: ... Fix: ... Class: logic
// with the class prepare-pr's brief asks for at its end.

const LABEL_START =
	/^(?:\*\*|__|\[)?(BLOCKER|IMPROVEMENT)(?::(?=\*\*|__|\]))?(?:\*\*|__|\])?(?=[\s:]|$)/;
/** A PRAISE line is never recorded, so a class at its end is skipped with it rather than refused. */
const PRAISE_START = /^(?:\*\*|__|\[)?PRAISE(?::(?=\*\*|__|\]))?(?:\*\*|__|\])?(?=[\s:]|$)/;
const NONE =
	/^(?:\*\*|__|\[)?(?:BLOCKER|IMPROVEMENT)S?:?(?:\*\*|__|\])?\s*[:\-—–]?\s*(?:none|n\/a)(?:\s+(?:found|raised|reported|identified))?[\s.,;!]*$/i;
/** A class named anywhere on a line: a line that has one and is not read as a finding is refused. */
const CLASS_ANYWHERE = /\bClass:\s*`?[A-Za-z-]+/i;
const LOCATION =
	/^:?\s*`?([^\s`]+?)`?(?::([1-9]\d*)(?:[-–]([1-9]\d*))?)?`?(?:\s+(?:—|–|--|-|:)|:)\s+(\S.*)$/;
/**
 * A location written as a Markdown link, `[label](target)`, as a reviewer started through
 * T3 Code's delegate_task writes one (#4495): its target is the location, `path:line` or
 * `path#L40` / `path#L40-L52` (a column, `C5`, is dropped), and may be absolute under the worktree,
 * a `file://` URL or in angle brackets.
 */
const LINK_LOCATION =
	/^(:?\s*)\[[^\]\n]*\]\(<?([^\s()<>]+?)(?:#L([1-9]\d*)(?:C\d+)?(?:-L?([1-9]\d*)(?:C\d+)?)?)?>?\)/;

/** A finding's text after its label, with a Markdown-link location read as its plain target. */
const plainLocation = (rest) =>
	rest.replace(
		LINK_LOCATION,
		(_, lead, target, start, end) =>
			`${lead}${target.replace(/^file:\/\/(?:\/(?=[A-Za-z]:\/))?/, '')}${start ? `:${start}${end ? `-${end}` : ''}` : ''}`
	);
const CLASS_END = /\s*\(?(?:\*\*|__)?\bClass:\s*`?([A-Za-z-]+)`?(?:\*\*|__)?\)?\s*\.?\s*$/i;

/** Strips a quote, heading or list marker a reviewer may put before a finding's label. */
const unmark = (line) =>
	line
		.replace(/^\s*(?:>\s*)*/, '')
		.replace(/^#{1,6}\s+/, '')
		.replace(/^(?:[-*+]\s+|\d+[.)]\s+)/, '')
		.trim();

/**
 * A path as the reviewer wrote it, made relative to the repository: reviewers are briefed with
 * absolute paths, so an absolute path inside `root` is taken, and one outside it is refused.
 */
export function repositoryPath(path, roots) {
	let candidate = path.replace(/^\.\//, '');
	if (isAbsolute(candidate)) {
		const inside = roots
			.map((root) => relative(root, candidate))
			.find((rel) => rel && !rel.startsWith('..') && !isAbsolute(rel));
		if (!inside) return { reason: `${path} is outside the repository` };
		candidate = inside.split(sep).join('/');
	}
	const reason = checkPath(candidate);
	return reason ? { reason } : { path: candidate };
}

/**
 * The findings of a report, in order, and the lines that start like a finding but cannot be read.
 * Lines that do not start with BLOCKER or IMPROVEMENT (prose, PRAISE, the verdict) are not findings;
 * a PRAISE line is skipped even when it ends with a class.
 */
export function parseReport(report, roots) {
	const findings = [];
	const refused = [];
	for (const [index, raw] of report.split(/\r?\n/).entries()) {
		const at = index + 1;
		// review-code shows the format in a text fence, so a reviewer may write its findings in one:
		// a fence's own line is not a finding, and the lines inside it read like any other.
		const line = unmark(raw);
		const label = LABEL_START.exec(line);
		const refuse = (reason) => refused.push({ line: at, text: raw.trim(), reason });
		if (!label) {
			if (PRAISE_START.test(line)) continue;
			// A finding written another way (a table row, "Blocker", no label) is refused, not lost.
			if (CLASS_ANYWHERE.test(line))
				refuse('the line names a class but does not start with BLOCKER or IMPROVEMENT');
			continue;
		}
		if (NONE.test(line) && !CLASS_ANYWHERE.test(line)) continue;
		const rest = plainLocation(line.slice(label[0].length));
		const location = LOCATION.exec(rest);
		if (!location) {
			refuse('expected "<LABEL> <path>:<line> — <finding> Class: <class>"');
			continue;
		}
		const [, where, start, end, body] = location;
		const word = CLASS_END.exec(body);
		if (!word) {
			refuse(`the line does not end with "Class: <class>", one of ${list(FINDING_WORDS)}`);
			continue;
		}
		const cls = word[1].toLowerCase();
		if (!FINDING_WORDS.includes(cls)) {
			refuse(`"${word[1]}" is not a class: use one of ${list(FINDING_WORDS)}`);
			continue;
		}
		const file = repositoryPath(where, roots);
		if (file.reason) {
			refuse(file.reason);
			continue;
		}
		const lines = start ? (end ? `${start}-${end}` : start) : null;
		const range = checkLines(lines);
		if (range) {
			refuse(range);
			continue;
		}
		findings.push({
			line: at,
			label: label[1].toLowerCase(),
			file: file.path,
			lines,
			class: cls,
			summary: body.slice(0, word.index).trim().slice(0, 500),
		});
	}
	return { findings, refused };
}

// ---------------------------------------------------------------------------------------------
// The record: JSON lines in the worktree's git directory, one file for each branch.

/** Where this branch's record lives: inside the worktree's git directory, never in the tree. */
export function recordPath(git, root, branch) {
	const directory = resolve(
		root,
		git(['rev-parse', '--path-format=absolute', '--git-path', 'afd-findings']).trim()
	);
	return resolve(directory, `${encodeURIComponent(branch)}.jsonl`);
}

/** The branch checked out, or null when HEAD is detached. */
export function currentBranch(git) {
	try {
		return git(['symbolic-ref', '--quiet', '--short', 'HEAD']).trim() || null;
	} catch {
		return null;
	}
}

/**
 * The record's lines folded into its state: snapshots, passes, the newest line of each finding and,
 * in `added`, each finding as it was first added.
 */
export function readState(path) {
	const state = { snapshots: [], passes: [], findings: new Map(), added: new Map() };
	if (!existsSync(path)) return state;
	const lines = readFileSync(path, 'utf8').split('\n');
	for (const [index, line] of lines.entries()) {
		if (line.trim() === '') continue;
		let entry;
		try {
			entry = JSON.parse(line);
		} catch (error) {
			throw new Error(`line ${index + 1} of ${path} is not JSON: ${error.message}`);
		}
		if (entry.v !== RECORD_VERSION)
			throw new Error(`line ${index + 1} of ${path} has record version ${entry.v}`);
		if (entry.type === 'snapshot') state.snapshots.push(entry);
		else if (entry.type === 'pass') state.passes.push(entry);
		else if (entry.type === 'finding') {
			if (entry.rev === 1) state.added.set(entry.id, entry);
			const previous = state.findings.get(entry.id);
			if (!previous || entry.rev > previous.rev) state.findings.set(entry.id, entry);
		} else throw new Error(`line ${index + 1} of ${path} has an unknown type ${entry.type}`);
	}
	return state;
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function alive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error.code === 'EPERM';
	}
}

const readOr = (path, fallback = null) => {
	try {
		return readFileSync(path, 'utf8');
	} catch {
		return fallback;
	}
};

/**
 * Whether a lock's holder is gone: its process has ended, or the file names none (a process cut
 * off between creating it and writing to it) and is older than `graceMs`.
 */
function stale(lock, content, graceMs) {
	const pid = Number(/^(\d+) /.exec(content ?? '')?.[1]);
	if (Number.isInteger(pid) && pid > 0) return !alive(pid);
	try {
		return Date.now() - statSync(lock).mtimeMs > graceMs;
	} catch {
		return false;
	}
}

/**
 * Removes a stale lock under a second lock of its own, and only while it still holds what was
 * judged stale, so a lock another caller has taken since is never removed. Returns whether it
 * removed the lock.
 */
function reap(lock, seen, graceMs) {
	const reaper = `${lock}.reap`;
	try {
		writeFileSync(reaper, `${process.pid} ${randomUUID()}`, { flag: 'wx' });
	} catch (error) {
		if (error.code !== 'EEXIST') throw error;
		const holder = readOr(reaper);
		if (holder !== null && stale(reaper, holder, graceMs) && readOr(reaper) === holder)
			rmSync(reaper, { force: true });
		return false;
	}
	try {
		if (readOr(lock) !== seen) return false;
		rmSync(lock, { force: true });
		return true;
	} finally {
		rmSync(reaper, { force: true });
	}
}

/**
 * Runs `work` holding the record's lock, so two reports added at once cannot take one id. The lock
 * file holds the holder's process id and a token of its own; it is released only while it still
 * holds that token. A stale lock is reaped by `reap`.
 */
export function withLock(path, work, { timeoutMs = 10_000, graceMs = 2_000 } = {}) {
	mkdirSync(dirname(path), { recursive: true });
	const lock = `${path}.lock`;
	const mine = `${process.pid} ${randomUUID()}`;
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			writeFileSync(lock, mine, { flag: 'wx' });
			break;
		} catch (error) {
			if (error.code !== 'EEXIST') throw error;
		}
		const seen = readOr(lock);
		if (seen !== null && stale(lock, seen, graceMs) && reap(lock, seen, graceMs)) continue;
		if (Date.now() > deadline)
			throw new Error(
				`the record is locked by ${seen ? `process ${seen.split(' ')[0]}` : 'another process'} (${lock}); remove it if that process is gone`
			);
		sleep(25 + Math.floor(Math.random() * 50));
	}
	try {
		return work();
	} finally {
		if (readOr(lock) === mine) rmSync(lock, { force: true });
	}
}

const appendLines = (path, entries) =>
	appendFileSync(path, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));

// ---------------------------------------------------------------------------------------------
// The commands.

/**
 * Writes the working tree's objects (tracked, modified and untracked files that are not ignored)
 * into the repository through a temporary index and returns the tree's id. No ref is made, and the
 * real index and the working tree are not touched.
 */
export function snapshotTree(git, root) {
	const gitPath = (name) =>
		resolve(root, git(['rev-parse', '--path-format=absolute', '--git-path', name]).trim());
	const index = gitPath('index');
	const temporary = gitPath(`afd-findings-index.${process.pid}`);
	try {
		if (existsSync(index)) copyFileSync(index, temporary);
		const env = { GIT_INDEX_FILE: temporary };
		// ci-ok only copies the body checker. Load the Git helper only for snapshots.
		const { snapshotPaths } = createRequire(import.meta.url)('./affected/worktrees.mjs');
		git(['add', '--all', '--', ...snapshotPaths(git)], { env });
		return git(['write-tree'], { env }).trim();
	} finally {
		rmSync(temporary, { force: true });
	}
}

export const FORM = `The Review section holds one fenced block, \`\`\`${FENCE}, whose first line is the header and
each other line one finding (docs/operations/findings-block.md):

\`\`\`${FENCE}
{"format":"${FENCE}","version":${BLOCK_VERSION},"passes":[{"pass":1,"reviewer":"<model>","effort":"<effort>","tree":"<tree id>"}],"findings":1,"missing_tests":0}
{"id":"1","pass":1,"label":"blocker","class":"logic","file":"scripts/x.mjs","lines":"40-52","disposition":"valid","decision":"open"}
\`\`\`

With no findings the block is its header line alone. Print it with: node scripts/findings.mjs render

A record longer than one body holds (about ${PART_BUDGET} characters) is split by
"render --parts <dir>": the block holds the header alone, with "parts":N, and each of the N parts
is a comment by the pull request's author holding one \`\`\`${PART_FENCE} block.`;

const LISTS = `class: ${list(CLASSES)}, or ${MISSING_TEST} for a request for a test where behaviour is new
disposition: ${list(DISPOSITIONS)} (declined needs its reason)
decision, for a valid finding: ${list(DECISIONS)}
no-check reason: ${list(NO_CHECK_REASONS)} (covered names the check)`;

/** The block for a record's state, or why there is none to print. */
export function renderBlock(state) {
	const record = renderRecord(state);
	if (record.reason) return record;
	const lines = [record.header, ...record.findings].map((line) => JSON.stringify(line));
	return { block: [`\`\`\`${FENCE}`, ...lines, '```'].join('\n') };
}

/** The header and findings a record's state renders to, or why there are none. */
export function renderRecord(state) {
	if (state.passes.length === 0)
		return {
			reason:
				'no review pass is recorded: add each reviewer\'s report with "node scripts/findings.mjs add" first',
		};
	const findings = [...state.findings.values()]
		.filter((finding) => !finding.withdrawn)
		.sort((a, b) => Number(a.id) - Number(b.id))
		.map(blockFinding);
	const header = {
		format: FENCE,
		version: BLOCK_VERSION,
		passes: state.passes.map(({ pass, reviewer, effort, tree }) => ({
			pass,
			reviewer,
			effort,
			tree,
		})),
		findings: findings.filter((finding) => finding.class !== MISSING_TEST).length,
		missing_tests: findings.filter((finding) => finding.class === MISSING_TEST).length,
	};
	return { header, findings };
}

/**
 * The header and findings a block's lines hold, or why they do not parse. A header with `parts`
 * holds no findings: its block parses as `{ header, findings: [], parts }`, and the record is
 * checked once its parts are joined to it (`joinParts`, which passes `joined`).
 */
export function parseBlock(content, { joined = false } = {}) {
	const lines = content.split(/\r?\n/).filter((line) => line.trim() !== '');
	if (lines.length === 0) return { reason: 'the block is empty: its first line is the header' };
	const parsed = [];
	for (const [index, line] of lines.entries()) {
		try {
			parsed.push(JSON.parse(line));
		} catch (error) {
			return { reason: `line ${index + 1} of the block is not JSON: ${error.message}` };
		}
	}
	const [header, ...findings] = parsed;
	if (!header || typeof header !== 'object' || header.format !== FENCE)
		return { reason: `the block's first line is the header, with "format":"${FENCE}"` };
	if (header.version !== BLOCK_VERSION)
		return {
			reason: `the block is version ${JSON.stringify(header.version)}; this script reads version ${BLOCK_VERSION}`,
		};
	const headerKeys = [
		'format',
		'version',
		'passes',
		'findings',
		'missing_tests',
		'parts',
		'digest',
	];
	const extra = Object.keys(header).filter((key) => !headerKeys.includes(key));
	if (extra.length) return { reason: `the header has unknown keys: ${list(extra)}` };
	const parted = 'parts' in header;
	if (parted && !whole(header.parts))
		return { reason: "the header's parts is the number of parts: a whole number from 1" };
	const bound = typeof header.digest === 'string' && PARTS_DIGEST.test(header.digest);
	if (parted !== 'digest' in header || (parted && !bound))
		return {
			reason: `a header with parts has the digest of its parts' findings, "sha256:" and 64 hexadecimal characters, which render --parts writes; one without parts has none`,
		};
	if (parted && !joined && findings.length)
		return {
			reason: `a header with parts holds no findings: they are in its ${PART_FENCE} parts`,
		};
	if (!Array.isArray(header.passes) || header.passes.length === 0)
		return { reason: 'the header names at least one review pass' };
	for (const [index, pass] of header.passes.entries()) {
		const where = `pass ${index + 1}`;
		if (!pass || typeof pass !== 'object' || Array.isArray(pass))
			return { reason: `${where} is not an object` };
		const unknown = Object.keys(pass).filter(
			(key) => !['pass', 'reviewer', 'effort', 'tree'].includes(key)
		);
		if (unknown.length) return { reason: `${where} has unknown keys: ${list(unknown)}` };
		if (pass.pass !== index + 1) return { reason: `${where} must have "pass":${index + 1}` };
		if (!text(pass.reviewer, 100) || !text(pass.effort, 100))
			return { reason: `${where} needs reviewer and effort: one line of text each` };
		if (typeof pass.tree !== 'string' || !OBJECT_ID.test(pass.tree))
			return { reason: `${where}'s tree is not a tree id` };
	}
	if (parted && !joined) {
		for (const key of ['findings', 'missing_tests'])
			if (!Number.isInteger(header[key]) || header[key] < 0)
				return { reason: `the header's ${key} is a count: a whole number from 0` };
		return { header, findings: [], parts: header.parts };
	}
	const ids = new Set();
	for (const finding of findings) {
		const reason = checkFinding(finding);
		if (reason) return { reason };
		if (ids.has(finding.id)) return { reason: `finding ${finding.id} appears twice` };
		ids.add(finding.id);
		if (finding.pass > header.passes.length)
			return { reason: `finding ${finding.id} names pass ${finding.pass}, which the header lacks` };
	}
	const counted = findings.filter((finding) => finding.class !== MISSING_TEST).length;
	if (header.findings !== counted || header.missing_tests !== findings.length - counted)
		return {
			reason: `the header counts ${header.findings} findings and ${header.missing_tests} missing tests; the block holds ${counted} and ${findings.length - counted}`,
		};
	return { header, findings };
}

const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/;
export const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*([^`\s]*)[^`]*$/;

/**
 * The Review sections of a pull request's body, each with the fenced blocks inside it. A heading
 * inside a fence is not a heading.
 */
export function reviewSections(body) {
	const sections = [];
	let current = null;
	let fence = null;
	for (const line of body.split(/\r?\n/)) {
		if (fence) {
			const close = new RegExp(`^ {0,3}${fence.marker[0]}{${fence.marker.length},}[ \\t]*$`);
			if (close.test(line)) {
				fence.closed = true;
				fence.close = line;
				fence = null;
			} else fence.lines.push(line);
			continue;
		}
		const open = FENCE_OPEN.exec(line);
		if (open) {
			fence = { marker: open[1], info: open[2], open: line, lines: [], closed: false };
			current?.fences.push(fence);
			continue;
		}
		const heading = HEADING.exec(line);
		if (!heading) continue;
		const level = heading[1].length;
		if (current && level <= current.level) current = null;
		// "Review", and "Review (two passes)": a heading that starts with the word. One nested in a
		// Review section ("### Review notes") is part of it, not a second section.
		if (!current && /^review\b/i.test(heading[2].replace(/[*_`]/g, '').trim())) {
			current = { level, fences: [] };
			sections.push(current);
		}
	}
	return sections;
}

/**
 * Whether a body may be sent: no Review section, or each holds one block that parses. A block
 * whose header has `parts` is refused with `wantsParts`, its `count` and its `headerLine`, to be
 * checked with its parts (findings-parts.mjs's `checkBodyParts`).
 */
export function checkBody(body) {
	const sections = reviewSections(body);
	if (sections.length === 0) return { ok: true, reason: 'the body has no Review section' };
	const blocks = [];
	for (const section of sections) {
		const found = section.fences.filter((fence) => fence.info === FENCE);
		// One spelling, so a collector that reads the format as written finds every block that passes.
		const loose = found.find((fence) => fence.open !== `\`\`\`${FENCE}`);
		if (loose)
			return {
				ok: false,
				reason: `the ${FENCE} block opens with "${loose.open}": open it with exactly \`\`\`${FENCE} at the start of the line, with nothing after it`,
			};
		const unclosed = found.find((fence) => fence.closed && fence.close !== '```');
		if (unclosed)
			return {
				ok: false,
				reason: `the ${FENCE} block closes with "${unclosed.close}": close it with exactly \`\`\` at the start of the line`,
			};
		if (found.length === 0)
			return { ok: false, reason: `the Review section has no ${FENCE} block` };
		if (found.length > 1)
			return { ok: false, reason: `the Review section has ${found.length} ${FENCE} blocks` };
		if (!found[0].closed) return { ok: false, reason: `the ${FENCE} block is not closed` };
		const parsed = parseBlock(found[0].lines.join('\n'));
		if (parsed.reason) return { ok: false, reason: parsed.reason };
		blocks.push({ ...parsed, lines: found[0].lines });
	}
	if (blocks.length > 1) return { ok: false, reason: 'the body has more than one Review section' };
	const [block] = blocks;
	if (block.parts === undefined) return { ok: true, reason: parsedReason(block) };
	const { parts: count } = block;
	return {
		ok: false,
		wantsParts: true,
		count,
		headerLine: block.lines.find((line) => line.trim() !== ''),
		reason: `the header has "parts":${count}: its findings are in ${count} ${PART_FENCE} parts, so pass each part's file with --part-file (render --parts writes them; in the factory lane, pass them in part_files beside body_file)`,
	};
}

export const parsedReason = ({ header, findings }) =>
	`the Review block parses: ${header.passes.length} passes, ${header.findings} findings, ${header.missing_tests} missing tests, ${findings.filter((f) => f.decision === 'open').length} open`;

// ---------------------------------------------------------------------------------------------
// The body of a pull request on GitHub, as ci-ok checks it.

/**
 * `ci-ok` refuses a body without its block only on pull requests opened from this time on:
 * `prepare-pr` and the factory lane write the block from lushly-dev/afd#3187, and a pull request
 * opened before then was written without it.
 */
export const FINDINGS_SINCE = '2026-12-01T00:00:00Z';

/** Where `check-body` reads the body from: a file, or the pull request on GitHub. */
const BODY_SOURCES = ['body-file', 'pull-request', 'merge-group'];

// A merge group's branch, `gh-readonly-queue/<base>/pr-<n>-<sha>`, as found-by.mjs reads it.
const QUEUE_REF = /^(?:refs\/heads\/)?gh-readonly-queue\/[^/]+(?:\/[^/]+)*\/pr-(\d+)-[0-9a-f]{40}$/;

const bodyVerdict = (result) =>
	result.ok
		? { code: 0, out: `findings: ${result.reason}` }
		: refuse(`${result.reason}\n\n${FORM}\n\n${LISTS}`);

/**
 * A pull request's body and when it was opened, from GitHub's REST API. Throws on a failed read,
 * which is the script's own trouble and never a pass.
 */
export async function pullRequestBody({
	repository,
	number,
	token,
	api = 'https://api.github.com',
	fetchImpl = fetch,
}) {
	const url = `${api.replace(/\/+$/, '')}/repos/${repository}/pulls/${number}`;
	const response = await fetchImpl(url, {
		headers: {
			accept: 'application/vnd.github+json',
			'x-github-api-version': '2022-11-28',
			...(token ? { authorization: `Bearer ${token}` } : {}),
		},
	});
	if (!response.ok) throw new Error(`${url}: ${response.status} ${await response.text()}`);
	const pull = await response.json();
	if (typeof pull?.created_at !== 'string' || Number.isNaN(Date.parse(pull.created_at)))
		throw new Error(`pull request #${number} could not be read: it has no created_at`);
	// GitHub sends `body` as null when there is none; a reply without the field is not one we can read.
	if (!Object.hasOwn(pull, 'body'))
		throw new Error(`pull request #${number} could not be read: it has no body field`);
	if (pull.body !== null && typeof pull.body !== 'string')
		throw new Error(`pull request #${number} could not be read: its body is not text`);
	const author = typeof pull.user?.login === 'string' ? pull.user.login : null;
	return { body: pull.body ?? '', createdAt: pull.created_at, author };
}

/**
 * `check-body --pull-request <n>` and `check-body --merge-group <branch>`: the body of the pull
 * request as GitHub holds it now, checked as `--body-file` checks one, on pull requests opened
 * from `since` on. A merge group is read through the pull request its branch names, never through
 * a number a commit message gives; the groups queued ahead of it are checked in their own runs.
 * `env` holds GITHUB_TOKEN, GITHUB_REPOSITORY and, optionally, GITHUB_API_URL.
 */
export async function checkPullRequestBody(
	options,
	{ env = process.env, fetchImpl = fetch, since = FINDINGS_SINCE } = {}
) {
	let number = options['pull-request'];
	if (options['merge-group'] !== undefined) {
		number = QUEUE_REF.exec(options['merge-group'])?.[1];
		if (number === undefined)
			return usage(
				`--merge-group is the merge group's branch, gh-readonly-queue/<base>/pr-<n>-<sha>: ${JSON.stringify(options['merge-group'])}`
			);
	}
	if (!/^[1-9]\d*$/.test(number ?? '')) return usage("--pull-request is the pull request's number");
	const repository = env.GITHUB_REPOSITORY ?? '';
	if (!/^[\w.-]+\/[\w.-]+$/.test(repository))
		return usage('GITHUB_REPOSITORY must name the repository, as owner/name');
	const where = {
		repository,
		number: Number(number),
		token: env.GITHUB_TOKEN,
		api: env.GITHUB_API_URL || 'https://api.github.com',
		fetchImpl,
	};
	let pull;
	try {
		pull = await pullRequestBody(where);
	} catch (error) {
		return { code: 1, out: `findings: ${error.message}` };
	}
	if (Date.parse(pull.createdAt) < Date.parse(since))
		return {
			code: 0,
			out: `findings: pull request #${number} was opened at ${pull.createdAt}, before the rule (${since}): not asked`,
		};
	let checked = checkBody(pull.body);
	if (checked.wantsParts) {
		// Only a header with parts reads the comments, and only the author's count.
		if (pull.author === null)
			return {
				code: 1,
				out: `findings: pull request #${number} could not be read: it has no user.login, so its parts cannot be told from anyone else's comments`,
			};
		let parts;
		let comments;
		try {
			parts = await import('./findings-parts.mjs');
			comments = await parts.pullRequestComments(where);
		} catch (error) {
			return { code: 1, out: `findings: ${error.message}` };
		}
		checked = parts.checkBodyParts(pull.body, parts.authorParts(comments, pull.author), {
			comments: true,
		});
	}
	const verdict = bodyVerdict(checked);
	return {
		code: verdict.code,
		out: verdict.out.replace(/^findings: /, `findings: pull request #${number}: `),
	};
}

/**
 * The command line, whichever command: `check-body` with `--pull-request` or `--merge-group`
 * reads GitHub, and everything else (but `prove`, which the entry loads apart) is `run`.
 */
export async function main(argv, { git, root, readInput, env, fetchImpl, since } = {}) {
	const parsed = parseArguments(argv);
	if (
		!parsed.reason &&
		parsed.command === 'check-body' &&
		parsed.options['body-file'] === undefined &&
		BODY_SOURCES.some((name) => parsed.options[name] !== undefined)
	) {
		const given = BODY_SOURCES.filter((name) => parsed.options[name] !== undefined);
		if (given.length > 1)
			return usage(`check-body takes one of ${given.map((n) => `--${n}`).join(', ')}\n${USAGE}`);
		if (parsed.options['part-file'].length)
			return usage(
				`check-body --${given[0]} reads the parts from the pull request's comments: it takes no --part-file\n${USAGE}`
			);
		return checkPullRequestBody(parsed.options, { env, fetchImpl, since });
	}
	// The parts form is a module of its own, loaded only when it is asked for.
	const { command, options } = parsed;
	const wanted =
		(command === 'render' && options.parts !== undefined) ||
		(command === 'check-body' && options['part-file'].length > 0);
	const parts = wanted ? await import('./findings-parts.mjs') : undefined;
	return run(argv, { git, root, readInput, parts });
}

// ---------------------------------------------------------------------------------------------
// The command line.

const COMMANDS = {
	snapshot: { single: [], multi: [] },
	add: { single: ['report', 'reviewer', 'effort', 'tree', 'dispositions'], multi: ['reason'] },
	amend: {
		single: [
			'finding',
			'class',
			'file',
			'lines',
			'disposition',
			'reason',
			'decision',
			'tests',
			'command',
			'covered-by',
			'issue',
			'withdraw',
			'restore',
		],
		multi: [],
	},
	render: { single: ['parts'], multi: [] },
	'check-body': {
		single: ['body-file', 'pull-request', 'merge-group'],
		multi: ['part-file'],
	},
	show: { single: [], multi: [] },
};

export const USAGE = `Usage:
  node scripts/findings.mjs snapshot
  node scripts/findings.mjs add --report <file|-> --reviewer <model> --effort <effort>
      [--dispositions <one per finding, in order, or none>] [--reason <n>=<why declined>]...
      [--tree <id>]
  node scripts/findings.mjs amend --finding <id> [--class <c>] [--file <path>] [--lines <n|n-m>]
      [--disposition <d>] [--reason <text or no-check reason>] [--decision <d>]
      [--tests <path,path>] [--command <command>] [--covered-by <check>] [--issue <n>]
  node scripts/findings.mjs amend --finding <id> --withdraw <why>
  node scripts/findings.mjs amend --finding <id> --restore <why>
  node scripts/findings.mjs prove [--finding <id,id>] [--with <path,path>] [--timeout <seconds>]
      [--allow-build-failure] [--json]
  node scripts/findings.mjs prove (--commit <rev> | --tree <id>) (--tests <path,path> | --command <command>)
      [--with <path,path>] [--timeout <seconds>] [--allow-build-failure] [--json]
  node scripts/findings.mjs render [--parts <dir>]
  node scripts/findings.mjs check-body --body-file <file|-> [--part-file <file>]...
  node scripts/findings.mjs check-body (--pull-request <number> | --merge-group <queue branch>)
      GITHUB_TOKEN and GITHUB_REPOSITORY set, as ci-ok runs it
  node scripts/findings.mjs show

${LISTS}`;

function parseArguments(argv) {
	const [command, ...rest] = argv;
	if (!Object.hasOwn(COMMANDS, command)) return { reason: USAGE };
	const { single, multi } = COMMANDS[command];
	const options = {};
	for (const name of multi) options[name] = [];
	for (let i = 0; i < rest.length; i += 2) {
		const [key, value] = [rest[i], rest[i + 1]];
		if (!key?.startsWith('--') || value === undefined)
			return { reason: `findings: expected --name value pairs\n${USAGE}` };
		const name = key.slice(2);
		if (multi.includes(name)) options[name].push(value);
		else if (!single.includes(name))
			return { reason: `findings: ${command} takes no --${name}\n${USAGE}` };
		else if (name in options) return { reason: `findings: --${name} is given twice` };
		else options[name] = value;
	}
	return { command, options };
}

const refuse = (out) => ({ code: REFUSED, out: `findings: ${out}` });
const usage = (out) => ({ code: USAGE_ERROR, out: `findings: ${out}` });

function describe(finding) {
	const where = finding.lines ? `${finding.file}:${finding.lines}` : finding.file;
	return `${finding.label.toUpperCase()} ${where} ${finding.class}${finding.summary ? ` — ${finding.summary.slice(0, 100)}` : ''}`;
}

function addReport({ options, state, roots, readInput, git, now }) {
	for (const name of ['report', 'reviewer', 'effort'])
		if (options[name] === undefined) return usage(`add needs --${name}\n${USAGE}`);
	for (const name of ['reviewer', 'effort'])
		if (!text(options[name], 100)) return usage(`--${name} is one line of text`);
	let tree = options.tree;
	if (tree === undefined) {
		tree = state.snapshots.at(-1)?.tree;
		if (!tree)
			return refuse(
				'no snapshot is recorded for this branch: run "node scripts/findings.mjs snapshot" before the reviewer starts, or name the tree with --tree'
			);
	} else {
		if (!OBJECT_ID.test(tree)) return usage('--tree is a full tree id');
		let type = '';
		try {
			type = git(['cat-file', '-t', tree]).trim();
		} catch {}
		if (type !== 'tree') return refuse(`${tree} is not a tree in this repository`);
	}
	const report = readInput(options.report);
	const { findings, refused } = parseReport(report, roots);
	if (refused.length)
		return refuse(
			`the report has ${refused.length} finding line(s) that cannot be read; nothing was recorded:\n${refused
				.map((line) => `  line ${line.line}: ${line.reason}\n    ${line.text}`)
				.join(
					'\n'
				)}\nA finding's line is "<BLOCKER|IMPROVEMENT> <path>:<line> — <finding> Class: <class>".\n${LISTS}`
		);
	// A word taken for the file ("BLOCKER 1: ...", "scripts/a.mjs#L40") names nothing the reviewer
	// read: the file must be in the reviewed tree, or, for a finding about a deletion, in HEAD or
	// where the branch left the default branch.
	let base = null;
	for (const ref of DEFAULT_BASES)
		try {
			base = git(['merge-base', ref, 'HEAD']).trim();
			break;
		} catch {}
	const exists = (revision, path) => {
		try {
			git(['cat-file', '-e', `${revision}:${path}`]);
			return true;
		} catch {
			return false;
		}
	};
	const unknown = findings.filter(
		(finding) =>
			![tree, 'HEAD', base].some((revision) => revision && exists(revision, finding.file))
	);
	if (unknown.length)
		return refuse(
			`the report names ${unknown.length} file(s) that are neither in the reviewed tree nor in HEAD; nothing was recorded:\n${unknown
				.map((finding) => `  line ${finding.line}: ${finding.file}`)
				.join(
					'\n'
				)}\nA finding's line is "<BLOCKER|IMPROVEMENT> <path>:<line> — <finding> Class: <class>".`
		);
	const numbered = findings
		.map((finding, index) => `  ${index + 1}. ${describe(finding)}`)
		.join('\n');
	if (findings.length === 0 && options.dispositions !== 'none')
		return refuse(
			'the report holds no findings: if the reviewer reported none, confirm the empty pass with --dispositions none. Nothing was recorded.'
		);
	const words =
		options.dispositions === undefined || findings.length === 0
			? []
			: options.dispositions.split(',').map((word) => word.trim());
	if (findings.length > 0 && words.length !== findings.length)
		return refuse(
			`the report holds ${findings.length} finding(s); give one disposition each, in order, with --dispositions (${list(DISPOSITIONS)}), and --reason <n>=<why> for each declined one. Nothing was recorded.\n${numbered}`
		);
	const reasons = new Map();
	for (const entry of options.reason) {
		const match = /^([1-9]\d*)=(.+)$/s.exec(entry);
		if (!match) return usage(`--reason is <n>=<why>, not ${entry}`);
		const n = Number(match[1]);
		if (n > findings.length)
			return refuse(`--reason names finding ${n}; the report holds ${findings.length}`);
		if (reasons.has(n)) return usage(`--reason names finding ${n} twice`);
		reasons.set(n, match[2].trim());
	}
	// The same report added again (a retried call) would count each finding twice.
	const same = (finding) =>
		JSON.stringify([finding.label, finding.class, finding.file, finding.lines, finding.summary]);
	const reported = findings.map(same).join('\n');
	const repeat = state.passes.find(
		(pass) =>
			pass.tree === tree &&
			pass.reviewer === options.reviewer &&
			pass.effort === options.effort &&
			[...state.added.values()]
				.filter((finding) => finding.pass === pass.pass)
				.map(same)
				.join('\n') === reported
	);
	if (repeat)
		return refuse(
			`this report is already recorded as pass ${repeat.pass}, by the same reviewer on the same tree: amend its findings instead`
		);
	const at = new Date(now).toISOString();
	const pass = state.passes.length + 1;
	let last = Math.max(0, ...[...state.findings.keys()].map(Number));
	const entries = [
		{
			v: RECORD_VERSION,
			type: 'pass',
			pass,
			reviewer: options.reviewer,
			effort: options.effort,
			tree,
			at,
		},
	];
	for (const [index, finding] of findings.entries()) {
		const n = index + 1;
		const disposition = words[index];
		if (!DISPOSITIONS.includes(disposition))
			return refuse(`disposition ${n} "${disposition}" is not one of ${list(DISPOSITIONS)}`);
		if (disposition !== 'declined' && reasons.has(n))
			return refuse(`--reason names finding ${n}, which is ${disposition}, not declined`);
		last += 1;
		const record = {
			id: String(last),
			pass,
			label: finding.label,
			class: finding.class,
			file: finding.file,
			lines: finding.lines,
			disposition,
			...(disposition === 'declined' ? { reason: reasons.get(n) } : {}),
			...(decides({ ...finding, disposition }) ? { decision: 'open' } : {}),
		};
		const reason = checkFinding(record);
		if (reason) return refuse(`finding ${n} of the report: ${reason}. Nothing was recorded.`);
		entries.push({
			v: RECORD_VERSION,
			type: 'finding',
			rev: 1,
			...record,
			summary: finding.summary,
			at,
		});
	}
	return {
		entries,
		out: `recorded pass ${pass} (${options.reviewer}, ${options.effort}) on tree ${tree}: ${findings.length} finding(s)${findings.length ? `, ids ${entries[1].id} to ${last}` : ''}`,
	};
}

const withoutKey = (object, key) =>
	Object.fromEntries(Object.entries(object).filter(([name]) => name !== key));

const DECISION_FIELDS = ['decision', 'added', 'proof', 'covered_by', 'issue'];

function amendFinding({ options, state, now }) {
	if (options.finding === undefined) return usage(`amend needs --finding <id>\n${USAGE}`);
	const id = options.finding;
	const current = state.findings.get(id);
	if (!current) return refuse(`no finding ${options.finding} is recorded for this branch`);
	const changes = Object.keys(options).filter((key) => key !== 'finding');
	if (changes.length === 0) return usage('amend names at least one change');
	const line = { v: RECORD_VERSION, type: 'finding', rev: current.rev + 1 };
	const at = new Date(now).toISOString();
	if (options.restore !== undefined) {
		if (changes.length > 1) return usage('--restore takes no other change');
		if (!current.withdrawn) return refuse(`finding ${id} is not withdrawn`);
		if (!text(options.restore, 300)) return usage('--restore gives its reason: one line of text');
		return {
			entries: [{ ...withoutKey(current, 'withdrawn'), ...line, restored: options.restore, at }],
			out: `restored finding ${id}`,
		};
	}
	if (current.withdrawn)
		return refuse(
			`finding ${id} was withdrawn: restore it first with --restore <why>, then amend it`
		);
	if (options.withdraw !== undefined) {
		if (changes.length > 1) return usage('--withdraw takes no other change');
		if (!text(options.withdraw, 300)) return usage('--withdraw gives its reason: one line of text');
		return {
			entries: [{ ...withoutKey(current, 'restored'), ...line, withdrawn: options.withdraw, at }],
			out: `withdrew finding ${id}`,
		};
	}
	if (options.tests !== undefined && options.command !== undefined)
		return usage('a check added is --tests or --command, not both');
	const next = blockFinding(current);
	if (options.class !== undefined) next.class = options.class;
	if (options.file !== undefined) next.file = options.file;
	if (options.lines !== undefined) next.lines = options.lines === '-' ? null : options.lines;
	// A new disposition or decision starts its reason and the decision's details afresh.
	if (options.disposition !== undefined || options.decision !== undefined) delete next.reason;
	if (options.disposition !== undefined) next.disposition = options.disposition;
	if (options.decision !== undefined) {
		for (const key of DECISION_FIELDS) delete next[key];
		next.decision = options.decision;
	}
	if (options.reason !== undefined) next.reason = options.reason;
	if (options.tests !== undefined)
		next.added = { tests: options.tests.split(',').map((path) => path.trim()) };
	if (options.command !== undefined) next.added = { command: options.command };
	if (options['covered-by'] !== undefined) next.covered_by = options['covered-by'];
	if (options.issue !== undefined) {
		const issue = options.issue.replace(/^#/, '');
		if (!/^[1-9]\d*$/.test(issue)) return usage('--issue is the issue number');
		next.issue = Number(issue);
	}
	// The proof belongs to the check it ran: a new check, or a new decision, has none yet.
	if (['decision', 'tests', 'command', 'covered-by'].some((key) => options[key] !== undefined))
		next.proof = null;
	// A class change that takes away a decision would lose what was decided without a word.
	const before = blockFinding(current);
	if (
		options.class !== undefined &&
		options.decision === undefined &&
		decides(before) &&
		before.decision !== 'open' &&
		!decides(next)
	)
		return refuse(
			`finding ${id} is ${before.decision}; as ${next.class} it would take no decision: amend its decision to open first`
		);
	if (decides(next)) next.decision ??= 'open';
	else if (options.decision !== undefined)
		return refuse(
			`finding ${id} is ${next.disposition}${next.class === MISSING_TEST ? ` (${MISSING_TEST})` : ''}: only a valid finding of a defect takes a decision`
		);
	const shaped = blockFinding({ ...next, proof: next.proof ?? null });
	// An option the new state has no place for is refused, never dropped.
	const places = {
		reason: 'reason',
		tests: 'added',
		command: 'added',
		'covered-by': 'covered_by',
		issue: 'issue',
	};
	for (const [option, key] of Object.entries(places))
		if (options[option] !== undefined && !(key in shaped))
			return refuse(
				`finding ${id}, ${shaped.disposition}${shaped.decision ? ` and ${shaped.decision}` : ''}, takes no --${option}\n${LISTS}`
			);
	const reason = checkFinding(shaped);
	if (reason) return refuse(`${reason}\n${LISTS}`);
	const dropped =
		decides(before) && !decides(shaped)
			? ` (its decision, ${before.decision}, no longer applies)`
			: '';
	return {
		entries: [{ ...line, ...shaped, summary: current.summary, at }],
		out: `amended finding ${id}${dropped}: ${JSON.stringify(shaped)}`,
	};
}

/**
 * Runs one command; returns `{ code, out }` so tests need no process. `git(args, { env })` runs
 * git in `root`; `readInput(name)` reads a file or, for `-`, standard input. `parts` is
 * findings-parts.mjs, which `main` loads for `render --parts` and `check-body --part-file`.
 */
export function run(argv, { git, root, readInput, parts, now = Date.now() }) {
	const parsed = parseArguments(argv);
	if (parsed.reason) return { code: USAGE_ERROR, out: parsed.reason };
	const { command, options } = parsed;
	if (command === 'check-body') {
		const given = BODY_SOURCES.filter((name) => options[name] !== undefined);
		if (given.length !== 1)
			return usage(
				`check-body needs one of ${BODY_SOURCES.map((n) => `--${n}`).join(', ')}\n${USAGE}`
			);
		if (given[0] !== 'body-file')
			return usage(`check-body --${given[0]} reads GitHub: run it through main()\n${USAGE}`);
		const files = options['part-file'];
		const body = readInput(options['body-file']);
		const sources = files.map((name) => ({ name, text: readInput(name) }));
		const over = [{ name: options['body-file'], text: body }, ...sources].find(
			(source) => source.text.length > GITHUB_LIMIT
		);
		if (over)
			return refuse(
				`${over.name} is ${over.text.length} characters, and GitHub takes no body or comment over ${GITHUB_LIMIT}: render the block with --parts <dir>, which keeps the body's block and each part within ${PART_BUDGET} (docs/operations/findings-block.md)`
			);
		if (files.length === 0) return bodyVerdict(checkBody(body));
		if (!parts)
			return usage('check-body --part-file loads findings-parts.mjs: run it through main()');
		return bodyVerdict(parts.checkBodyParts(body, sources));
	}
	const branch = currentBranch(git);
	if (!branch)
		return refuse(
			'HEAD is detached: findings are kept for each branch, so switch to the branch first'
		);
	const path = recordPath(git, root, branch);
	return withLock(path, () => {
		const state = readState(path);
		if (command === 'show')
			return {
				code: 0,
				out: JSON.stringify(
					{
						branch,
						record: path,
						snapshots: state.snapshots,
						passes: state.passes,
						findings: [...state.findings.values()],
					},
					null,
					'\t'
				),
			};
		if (command === 'render') {
			if (options.parts !== undefined)
				return parts
					? parts.writeParts(state, options.parts)
					: usage('render --parts loads findings-parts.mjs: run it through main()');
			const rendered = renderBlock(state);
			if (rendered.reason) return refuse(rendered.reason);
			if (rendered.block.length <= PART_BUDGET) return { code: 0, out: rendered.block };
			return {
				code: 0,
				out: rendered.block,
				warn: `findings: this block is ${rendered.block.length} characters, more than a pull request body carries beside the rest of it (GitHub's limit is ${GITHUB_LIMIT}): render it with --parts <dir> instead (docs/operations/findings-block.md)`,
			};
		}
		if (command === 'snapshot') {
			const tree = snapshotTree(git, root);
			if (state.snapshots.at(-1)?.tree !== tree)
				appendLines(path, [
					{ v: RECORD_VERSION, type: 'snapshot', tree, at: new Date(now).toISOString() },
				]);
			return { code: 0, out: tree };
		}
		const roots = [...new Set([root, realpathOr(root)])];
		const result =
			command === 'add'
				? addReport({ options, state, roots, readInput, git, now })
				: amendFinding({ options, state, now });
		if (!result.entries) return result;
		appendLines(path, result.entries);
		return { code: 0, out: `findings: ${result.out}` };
	});
}

function realpathOr(path) {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/** Whether node was started on this file. Real paths, so a symlink or junction cannot skip the CLI. */
function isEntry() {
	try {
		return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (process.argv[1] && isEntry()) {
	let root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
	const gitIn =
		(cwd) =>
		(args, { env } = {}) =>
			execFileSync('git', args, {
				cwd,
				encoding: 'utf8',
				env: env ? { ...process.env, ...env } : process.env,
				stdio: ['ignore', 'pipe', 'pipe'],
				maxBuffer: 64 * 1024 * 1024,
			});
	const readInput = (name) =>
		name === '-' ? readFileSync(0, 'utf8') : readFileSync(resolve(process.cwd(), name), 'utf8');
	const report = ({ code, out, warn }) => {
		if (warn) console.error(warn);
		(code === 0 ? console.log : console.error)(out);
		process.exitCode = code;
	};
	const fail = (error) => {
		const first = String(error.stderr || error.message)
			.trim()
			.split('\n')[0];
		console.error(`findings: ${first}`);
		process.exitCode = 1;
	};
	try {
		// The checkout the script was started from: its own, or the one the caller stands in.
		const argv = process.argv.slice(2);
		try {
			// prove never takes a hook's GIT_ variables, which could name another repository.
			const clean = Object.fromEntries(
				Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))
			);
			root =
				execFileSync('git', ['rev-parse', '--show-toplevel'], {
					cwd: process.cwd(),
					encoding: 'utf8',
					env: argv[0] === 'prove' ? clean : process.env,
					stdio: ['ignore', 'pipe', 'pipe'],
				}).trim() || root;
		} catch {}
		// prove runs for minutes and waits on its checks, so it lives in its own module, which
		// imports this one: it is loaded once this module has finished, never awaited here.
		if (argv[0] === 'prove')
			import('./findings-prove.mjs')
				.then((module) => module.prove(argv.slice(1), { root }))
				.then(report, fail);
		else main(argv, { git: gitIn(root), root, readInput }).then(report, fail);
	} catch (error) {
		fail(error);
	}
} else if (process.argv[1]?.endsWith('findings.mjs')) {
	// Started as this script, yet not recognised as it: refuse rather than exit 0 silently.
	console.error('findings: could not confirm this file is the script node started');
	process.exitCode = 1;
}
