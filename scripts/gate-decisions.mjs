#!/usr/bin/env node
/**
 * Decision files: every change made on the test-effectiveness evidence, one file each in
 * `scripts/policy/gate-decisions/`, written by this script and never by hand.
 *
 *   node scripts/gate-decisions.mjs add finding --pull-request 21 --finding 1 --class parity \
 *     --disposition valid --decision no-check --reason one-off \
 *     --file packages/beds/src/rows.ts:40-52 --evidence "..." --expected "..." --look-again 90d
 *   node scripts/gate-decisions.mjs add found-by --commit <sha> --line "use contract #123" ...
 *   node scripts/gate-decisions.mjs add check-added --id beds-parity-vectors --class parity \
 *     --area packages/beds --command "pnpm check:beds-vectors" \
 *     --example pr=12,finding=1,proof=failed-as-expected,run=<proof run> ...
 *   node scripts/gate-decisions.mjs check            (in `pnpm check`)
 *   node scripts/gate-decisions.mjs read --area packages/beds [--json]
 *
 * The file format, its version and what each field means are in the folder's README.md, which
 * Botcore's collector reads them by. `check` refuses a file whose stamp does not match it (a
 * digest over the entry's content, so a value edited or written by hand fails; it is a stamp,
 * not a signature), a file that breaks the format, a `replaces` that names nothing, something
 * already replaced or a loop, two standing entries for one finding or one commit, a `found-by`
 * commit that is no landed fix or whose lines are not its `was`, and, against the merge base with
 * `origin/main` (AFD_BASE overrides the ref, as in scripts/affected.mjs), an entry changed or
 * removed: a decision is replaced by a newer entry, never edited. No entry fails because its date
 * to look again has passed.
 * `read` answers what `prepare-pr` asks before a test is added: the decisions already recorded
 * for an area, with the files and lines each was about, however old.
 *
 * Exit code 1 = refused or problems found, each printed with its file.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	CHANNELS,
	CLASSES,
	DECISIONS,
	DISPOSITIONS,
	FINDING_WORDS,
	MISSING_TEST,
	NO_CHECK_REASONS,
	PROOF_RESULTS,
} from './findings-lists.mjs';
import { foundBy, gitSubject, isFix } from './found-by.mjs';
import { archiveMoveProver, readBaseWorkflows } from './gate-decisions-base.mjs';
import {
	checkWorkflowsAndEntries,
	readCurrentWorkflows,
	WORKFLOW_FILE,
	WORKFLOWS_DIR,
} from './gate-decisions-workflows.mjs';

/** The version of the file format this script writes. Readers accept every version up to this one. */
export const FORMAT = 2;
export const FOLDER = 'scripts/policy/gate-decisions';
/** Kinds valid in format 1 (also valid in format 2). */
export const FORMAT_1_KINDS = ['check-added', 'finding', 'found-by'];
/** Workflow and check decision kinds added in format 2 (phase 4). */
export const WORKFLOW_KINDS = ['kept', 'moved-to-daily', 'restored', 'retired', 'trigger-narrowed'];
/** Kinds that narrow, defer or retire checks and require owner approval metadata. */
export const NARROWING_KINDS = ['moved-to-daily', 'retired', 'trigger-narrowed'];
/** Every kind this script writes and reads. */
export const KINDS = [
	'check-added',
	'finding',
	'found-by',
	'kept',
	'moved-to-daily',
	'restored',
	'retired',
	'trigger-narrowed',
];
/** Retained empty export for callers checking whether any planned kinds remain unbuilt. */
export const PLANNED_KINDS = [];
// The plan's lists come from the one module findings.mjs and found-by.mjs read, so they cannot
// drift apart; findings-lists.test.mjs holds them to Botcore's record.py. A commit's Found-by
// lines are read by found-by.mjs, as Botcore reads them.
export {
	CHANNELS,
	CLASSES,
	DECISIONS,
	DISPOSITIONS,
	MISSING_TEST,
	NO_CHECK_REASONS,
	PROOF_RESULTS,
};

/** Which kinds an entry of each kind may replace. */
export const REPLACES = {
	'check-added': ['check-added'],
	finding: ['finding'],
	'found-by': ['found-by'],
	kept: ['kept', 'restored'],
	'moved-to-daily': ['moved-to-daily', 'trigger-narrowed', 'kept', 'restored'],
	restored: ['trigger-narrowed', 'moved-to-daily', 'retired'],
	retired: ['retired', 'moved-to-daily', 'trigger-narrowed', 'kept', 'restored'],
	'trigger-narrowed': ['trigger-narrowed', 'kept', 'restored'],
};
/** affected/scope.mjs's DEFAULT_BASES, kept here so the script needs only findings-lists.mjs. */
export const DEFAULT_BASES = ['origin/main', 'main'];

const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ID_MAX = 80;
/** A finding's id in its pull request's findings block: a string of digits (scripts/findings.mjs). */
const FINDING_ID = /^[1-9]\d{0,5}$/;
/** A git object id: SHA-1, or SHA-256 in a repository that uses it, as findings.mjs takes. */
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** A proof run's id, as findings-prove.mjs makes it (`randomUUID()`). */
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TEXT_MAX = 1000;
/** A reason, a check's name or a command: one line, as findings.mjs takes it. */
const SHORT_MAX = 300;
const LIST_MAX = 100;
const PATH_MAX = 400; // as findings.mjs's checkPath
const DAY = 86_400_000;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isCount = (value) => Number.isInteger(value) && value > 0;
/** One line of text, trimmed, from 1 to `max` characters. */
const isText = (value, max = TEXT_MAX) =>
	typeof value === 'string' &&
	value.trim() === value &&
	value.length > 0 &&
	value.length <= max &&
	!/[\r\n]/.test(value);
const isShort = (value) => isText(value, SHORT_MAX);
const words = (list) => list.join(', ');

/** A date as YYYY-MM-DD that is a real day. */
export function isDate(value) {
	if (typeof value !== 'string' || !DATE.test(value)) return false;
	const day = new Date(`${value}T00:00:00Z`);
	return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

export const today = () => new Date().toISOString().slice(0, 10);
const daysBetween = (from, to) =>
	Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY);

/** A repository path: relative, forward slashes, no `.` or `..` segment. */
export function isRepoPath(value) {
	if (typeof value !== 'string' || value.length === 0 || value.length > PATH_MAX) return false;
	if (value.startsWith('/') || /[\\\s`:]/.test(value)) return false;
	return value.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

/** `path`, `path:N` or `path:N-M`, split; null when it is none of them. */
export function parseFileRef(value) {
	if (typeof value !== 'string') return null;
	const match = /^(.+?)(?::(\d+)(?:-(\d+))?)?$/.exec(value);
	if (!match || !isRepoPath(match[1])) return null;
	const first = match[2] === undefined ? null : Number(match[2]);
	const last = match[3] === undefined ? first : Number(match[3]);
	if (first !== null && (first < 1 || last < first)) return null;
	return { path: match[1], first, last };
}

/** JSON with every object's keys sorted, so a digest does not depend on layout. */
export function stableJson(value) {
	if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
	if (isObject(value))
		return `{${Object.keys(value)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
			.join(',')}}`;
	return JSON.stringify(value);
}

/** The digest an entry carries: sha256 over its content without the digest itself. */
export function digestOf(entry) {
	const { digest: _digest, ...content } = entry;
	return createHash('sha256').update(stableJson(content), 'utf8').digest('hex');
}

/**
 * `use contract #123` as a corrected line, read by found-by.mjs exactly as Botcore reads a
 * commit's line; a string saying what is wrong otherwise. A corrected line names a real issue.
 */
export function parseFoundByLine(text) {
	const value = String(text).trim();
	const { lines, unread } = /[\r\n]/.test(value)
		? { lines: [], unread: [value] }
		: foundBy(`Found-by: ${value}`);
	if (lines.length !== 1 || unread.length > 0)
		return `"${text}" is not "<channel> <class> [#issue]": use one of ${words(CHANNELS)} for the channel and one of ${words(CLASSES)} for the class`;
	const [channel, cls, issue] = lines[0];
	if (issue !== null && !(Number.isSafeInteger(issue) && issue > 0))
		return `"#${issue}" is not an issue; write it as #123`;
	return { channel, class: cls, issue };
}

/**
 * A commit message's `Found-by:` lines as Botcore reads them (found-by.mjs's `foundBy`), as
 * objects; a line it cannot read is left out, as Botcore leaves it. Botcore reads `#0` as an issue,
 * so a commit's own line may hold it. An issue past 2^53 stays a BigInt, which no entry can hold.
 */
export function foundByLines(message) {
	return foundBy(message).lines.map(([channel, cls, issue]) => ({ channel, class: cls, issue }));
}

// ---------------------------------------------------------------------------------------------
// Validation: one entry by itself

function exactKeys(value, required, optional, where, problems) {
	if (!isObject(value)) {
		problems.push(`${where} is not an object`);
		return false;
	}
	for (const key of required) if (!(key in value)) problems.push(`${where} has no "${key}"`);
	for (const key of Object.keys(value))
		if (!required.includes(key) && !optional.includes(key))
			problems.push(`${where} has "${key}", which the format does not have`);
	return true;
}

function checkList(value, where, problems, { min = 1, item, what }) {
	if (!Array.isArray(value)) {
		problems.push(`${where} is not a list`);
		return;
	}
	if (value.length < min) problems.push(`${where} is empty; give at least ${min}`);
	if (value.length > LIST_MAX)
		problems.push(`${where} has ${value.length} items, over ${LIST_MAX}`);
	const seen = new Set();
	value.forEach((one, index) => {
		if (!item(one)) problems.push(`${where}[${index}] is not ${what}: ${JSON.stringify(one)}`);
		const key = stableJson(one);
		if (seen.has(key)) problems.push(`${where}[${index}] repeats ${JSON.stringify(one)}`);
		seen.add(key);
	});
}

function checkAdded(added, where, problems) {
	if (!isObject(added)) {
		problems.push(`${where} is not an object`);
		return;
	}
	const keys = Object.keys(added);
	if (keys.length !== 1 || !['tests', 'command'].includes(keys[0])) {
		problems.push(`${where} must hold exactly one of "tests" (the test files) or "command"`);
		return;
	}
	if (keys[0] === 'tests')
		checkList(added.tests, `${where}.tests`, problems, { item: isRepoPath, what: 'a path' });
	else if (!isShort(added.command)) problems.push(`${where}.command is not a one-line command`);
}

const isLineOf = (zero) => (line) =>
	isObject(line) &&
	Object.keys(line).length === 3 &&
	CHANNELS.includes(line.channel) &&
	CLASSES.includes(line.class) &&
	(line.issue === null || isCount(line.issue) || (zero && line.issue === 0));
/** A corrected line names a real issue; a line as the commit carries it may say `#0`. */
const isLine = isLineOf(false);
const isLineAsRead = isLineOf(true);

/** A proof as `findings.mjs prove` reports it, `{ result, run }`, or null when none was run. */
function checkProof(proof, where, problems) {
	if (proof === null) return;
	if (!exactKeys(proof, ['result', 'run'], [], where, problems)) return;
	if (!PROOF_RESULTS.includes(proof.result))
		problems.push(`${where}.result "${proof.result}" is not one of ${words(PROOF_RESULTS)}`);
	if (typeof proof.run !== 'string' || !RUN_ID.test(proof.run))
		problems.push(
			`${where}.run is not a proof run's id: the UUID findings.mjs prove --json prints as runs[].run`
		);
}

/** The keys a finding's `sets` may hold: the findings block's own names for them. */
const SETS_KEYS = [
	'class',
	'disposition',
	'reason',
	'decision',
	'covered_by',
	'issue',
	'added',
	'proof',
];

function checkSets(sets, problems) {
	const where = '"sets"';
	if (!exactKeys(sets, [], SETS_KEYS, where, problems)) return;
	// An entry states the finding whole: its class and disposition, and the decision a valid
	// finding of a defect has, so applying it never leaves a state findings.mjs would refuse.
	if (!('class' in sets) || !('disposition' in sets))
		problems.push(
			`${where} must give the finding's class and disposition; an entry states the finding whole`
		);
	if ('class' in sets && !FINDING_WORDS.includes(sets.class))
		problems.push(`${where}.class "${sets.class}" is not one of ${words(FINDING_WORDS)}`);
	if ('disposition' in sets && !DISPOSITIONS.includes(sets.disposition))
		problems.push(
			`${where}.disposition "${sets.disposition}" is not one of ${words(DISPOSITIONS)}`
		);
	if ('decision' in sets && !DECISIONS.includes(sets.decision))
		problems.push(`${where}.decision "${sets.decision}" is not one of ${words(DECISIONS)}`);
	if ('decision' in sets && 'disposition' in sets && sets.disposition !== 'valid')
		problems.push(`${where}: only a valid finding has a decision, not a ${sets.disposition} one`);
	// A disposition and a decision are one group: an entry that sets one states the group whole, so a
	// finding made valid gets its decision here, never the one an earlier state left behind.
	if (sets.disposition === 'valid' && !('decision' in sets) && sets.class !== MISSING_TEST)
		problems.push(
			`${where}: a valid finding of a defect needs its decision here too (one of ${words(DECISIONS)})`
		);
	if ('decision' in sets && sets.class === MISSING_TEST)
		problems.push(`${where}: a ${MISSING_TEST} request is no defect and takes no decision`);
	const declined = sets.disposition === 'declined';
	const noCheck = sets.decision === 'no-check';
	if ((declined || noCheck) !== 'reason' in sets)
		problems.push(
			`${where}: a "declined" disposition or a "no-check" decision, and only those, has a reason`
		);
	if (declined && 'reason' in sets && !isShort(sets.reason))
		problems.push(`${where}.reason does not say why the finding was declined`);
	if (noCheck && 'reason' in sets && !NO_CHECK_REASONS.includes(sets.reason))
		problems.push(`${where}.reason "${sets.reason}" is not one of ${words(NO_CHECK_REASONS)}`);
	const covered = noCheck && sets.reason === 'covered';
	if (covered !== 'covered_by' in sets)
		problems.push(`${where}: a "covered" reason, and only that, names the check (covered_by)`);
	if ('covered_by' in sets && !isShort(sets.covered_by))
		problems.push(`${where}.covered_by is not a check's name`);
	if ((sets.decision === 'deferred') !== 'issue' in sets)
		problems.push(`${where}: a "deferred" decision, and only that, has the issue it was filed as`);
	if ('issue' in sets && !isCount(sets.issue))
		problems.push(`${where}.issue is not an issue number`);
	if ((sets.decision === 'check-added') !== 'added' in sets)
		problems.push(`${where}: a "check-added" decision, and only that, says what was added`);
	if ('added' in sets) checkAdded(sets.added, `${where}.added`, problems);
	if ((sets.decision === 'check-added' || covered) !== 'proof' in sets)
		problems.push(
			`${where}: a "check-added" decision or a "covered" reason, and only those, cites its proof (null until one is run)`
		);
	if ('proof' in sets) checkProof(sets.proof, `${where}.proof`, problems);
}

function checkExample(example, where, problems) {
	if (!isObject(example)) {
		problems.push(`${where} is not an object`);
		return;
	}
	if ('pull_request' in example) {
		if (!exactKeys(example, ['pull_request', 'finding', 'proof'], ['tree'], where, problems))
			return;
		if (!isCount(example.pull_request)) problems.push(`${where}.pull_request is not a number`);
		if (typeof example.finding !== 'string' || !FINDING_ID.test(example.finding))
			problems.push(`${where}.finding is not a finding id`);
		if ('tree' in example && !SHA.test(String(example.tree)))
			problems.push(`${where}.tree is not a tree id`);
	} else {
		if (!exactKeys(example, ['issue', 'commit', 'proof'], [], where, problems)) return;
		if (!isCount(example.issue)) problems.push(`${where}.issue is not an issue number`);
		if (!SHA.test(String(example.commit))) problems.push(`${where}.commit is not a full commit id`);
	}
	checkProof(example.proof, `${where}.proof`, problems);
}

const CRON = /^\S+(?: \S+){4}$/;
const isNonNegInt = (value) => Number.isSafeInteger(value) && value >= 0;

function checkWorkflowTarget(target, problems) {
	if (!exactKeys(target, ['workflow'], ['job', 'check'], '"target"', problems)) return;
	if (typeof target.workflow !== 'string' || !WORKFLOW_FILE.test(target.workflow))
		problems.push(
			`"target".workflow ${JSON.stringify(target.workflow)} is not a workflow file name such as ci.yml`
		);
	if ('job' in target && !isShort(target.job))
		problems.push('"target".job is not a one-line job name');
	if ('check' in target && !isShort(target.check))
		problems.push('"target".check is not a one-line check name');
}

function checkApproved(approved, problems) {
	if (!exactKeys(approved, ['by', 'at', 'how'], [], '"approved"', problems)) return;
	if (!isShort(approved.by)) problems.push('"approved".by does not say who approved it');
	if (!isDate(approved.at))
		problems.push(`"approved".at ${JSON.stringify(approved.at)} is not YYYY-MM-DD`);
	if (!isShort(approved.how)) problems.push('"approved".how does not say how it was approved');
}

function checkReplay(replay, problems) {
	if (replay === null) return;
	if (
		!exactKeys(
			replay,
			['days', 'runs_considered', 'runs_skipped', 'minutes'],
			['failures', 'not_replayed', 'paths', 'events'],
			'"replay"',
			problems
		)
	)
		return;
	if (!Number.isInteger(replay.days) || replay.days < 1 || replay.days > 365)
		problems.push('"replay".days must be a whole number from 1 to 365');
	if (!isNonNegInt(replay.runs_considered))
		problems.push('"replay".runs_considered is not a non-negative integer');
	if (!isNonNegInt(replay.runs_skipped))
		problems.push('"replay".runs_skipped is not a non-negative integer');
	else if (isNonNegInt(replay.runs_considered) && replay.runs_skipped > replay.runs_considered)
		problems.push('"replay".runs_skipped exceeds "replay".runs_considered');
	if (!isNonNegInt(replay.minutes))
		problems.push('"replay".minutes is not a non-negative whole number');
	if ('failures' in replay && !isNonNegInt(replay.failures))
		problems.push('"replay".failures is not a non-negative integer');
	if ('not_replayed' in replay && !isNonNegInt(replay.not_replayed))
		problems.push('"replay".not_replayed is not a non-negative integer');
	if ('paths' in replay)
		checkList(replay.paths, '"replay".paths', problems, {
			item: isShort,
			what: 'a path filter',
		});
	if ('events' in replay)
		checkList(replay.events, '"replay".events', problems, {
			item: isShort,
			what: 'an event name',
		});
}

const COMMON_HEAD = ['format', 'id', 'kind', 'date', 'target'];
const COMMON_TAIL = ['files', 'evidence', 'expected', 'look_again', 'replaces', 'digest'];
/** Each kind's own fields, in the order the writer puts them between the common ones. */
const OWN_FIELDS = {
	finding: ['sets'],
	'found-by': ['was', 'lines'],
	'check-added': ['added', 'examples'],
	'trigger-narrowed': ['approved', 'replay'],
	'moved-to-daily': ['schedule', 'approved', 'replay'],
	retired: ['approved', 'replay'],
	kept: ['replay'],
	restored: [],
};

/** What is wrong with one entry by itself, as messages; empty when nothing is. */
export function validateEntry(entry) {
	const problems = [];
	if (!isObject(entry)) return ['the file does not hold a JSON object'];
	if (entry.format !== 1 && entry.format !== FORMAT) {
		problems.push(
			`"format" is ${JSON.stringify(entry.format)}; this script reads format 1 or ${FORMAT}`
		);
		return problems;
	}
	if (!KINDS.includes(entry.kind)) {
		problems.push(`"kind" ${JSON.stringify(entry.kind)} is not one of ${words(KINDS)}`);
		return problems;
	}
	if (entry.format === 1 && !FORMAT_1_KINDS.includes(entry.kind)) {
		problems.push(`"kind" ${JSON.stringify(entry.kind)} requires format ${FORMAT}, not format 1`);
		return problems;
	}
	exactKeys(
		entry,
		[...COMMON_HEAD, ...OWN_FIELDS[entry.kind], ...COMMON_TAIL],
		[],
		'the entry',
		problems
	);
	if (typeof entry.id !== 'string' || !ID.test(entry.id) || entry.id.length > ID_MAX)
		problems.push(`"id" ${JSON.stringify(entry.id)} is not lowercase words joined by hyphens`);
	if (!isDate(entry.date)) problems.push(`"date" ${JSON.stringify(entry.date)} is not YYYY-MM-DD`);
	if (!isDate(entry.look_again))
		problems.push(`"look_again" ${JSON.stringify(entry.look_again)} is not YYYY-MM-DD`);
	else if (isDate(entry.date) && entry.look_again < entry.date)
		problems.push(`"look_again" ${entry.look_again} is before the entry's date ${entry.date}`);
	checkList(entry.evidence, '"evidence"', problems, { item: isText, what: 'a sentence' });
	if (!isText(entry.expected))
		problems.push('"expected" does not say what the decision is expected to do');
	if (entry.replaces !== null && (typeof entry.replaces !== 'string' || !ID.test(entry.replaces)))
		problems.push(`"replaces" is neither null nor an entry's id`);
	if (entry.replaces === entry.id) problems.push('the entry replaces itself');
	if (entry.kind === 'restored' && entry.replaces === null)
		problems.push(
			'"replaces" is required for a restored entry: name the narrowing, move or retirement it undoes'
		);
	const minFiles = entry.kind === 'finding' ? 1 : 0;
	checkList(entry.files, '"files"', problems, {
		min: minFiles,
		item: (one) => parseFileRef(one) !== null,
		what: 'a path, path:N or path:N-M',
	});

	if (entry.kind === 'finding') {
		if (exactKeys(entry.target, ['pull_request', 'finding'], [], '"target"', problems)) {
			if (!isCount(entry.target.pull_request))
				problems.push('"target".pull_request is not a number');
			if (typeof entry.target.finding !== 'string' || !FINDING_ID.test(entry.target.finding))
				problems.push(
					`"target".finding ${JSON.stringify(entry.target.finding)} is not a finding id`
				);
		}
		checkSets(entry.sets, problems);
	} else if (entry.kind === 'found-by') {
		if (
			exactKeys(entry.target, ['commit'], [], '"target"', problems) &&
			!SHA.test(String(entry.target.commit))
		)
			problems.push('"target".commit is not a full commit id');
		checkList(entry.was, '"was"', problems, {
			min: 0,
			item: isLineAsRead,
			what: 'a Found-by line',
		});
		checkList(entry.lines, '"lines"', problems, { item: isLine, what: 'a Found-by line' });
		if (
			Array.isArray(entry.was) &&
			Array.isArray(entry.lines) &&
			stableJson(entry.was) === stableJson(entry.lines)
		)
			problems.push('"lines" are the commit\'s lines as they were; there is nothing to correct');
	} else if (entry.kind === 'check-added') {
		if (exactKeys(entry.target, ['class', 'area'], [], '"target"', problems)) {
			if (!CLASSES.includes(entry.target.class))
				problems.push(`"target".class "${entry.target.class}" is not one of ${words(CLASSES)}`);
			if (!isRepoPath(entry.target.area)) problems.push('"target".area is not a folder path');
		}
		checkAdded(entry.added, '"added"', problems);
		if (!Array.isArray(entry.examples) || entry.examples.length === 0)
			problems.push(
				'"examples" is empty; a check is proven against the examples it was proposed for'
			);
		else {
			entry.examples.forEach((one, index) => {
				checkExample(one, `"examples"[${index}]`, problems);
			});
			checkList(entry.examples, '"examples"', problems, {
				item: isObject,
				what: 'an example',
			});
		}
	} else {
		checkWorkflowTarget(entry.target, problems);
		if (entry.kind === 'moved-to-daily') {
			if (typeof entry.schedule !== 'string' || !CRON.test(entry.schedule))
				problems.push(
					`"schedule" ${JSON.stringify(entry.schedule)} is not a 5-field cron expression from the workflow's on.schedule`
				);
		}
		if (NARROWING_KINDS.includes(entry.kind)) checkApproved(entry.approved, problems);
		if ('replay' in entry) checkReplay(entry.replay, problems);
	}
	if (typeof entry.digest !== 'string' || entry.digest !== digestOf(entry))
		problems.push(
			'its digest does not match its content: the file was written or edited by hand. Write a new entry with this script, with --replaces for one that changes a decision'
		);
	return problems;
}

/** What an entry's target is, as one key: two standing entries must not share it. */
const targetKey = (entry) =>
	entry.kind === 'finding'
		? stableJson(['finding', entry.target.pull_request, entry.target.finding])
		: entry.kind === 'found-by'
			? stableJson(['found-by', entry.target.commit])
			: WORKFLOW_KINDS.includes(entry.kind)
				? stableJson([
						'workflow',
						entry.target.workflow,
						entry.target.job ?? null,
						entry.target.check ?? null,
					])
				: null;

// ---------------------------------------------------------------------------------------------
// The folder

/** Every file in the folder: `{ file, entry }` or `{ file, error }`, and files that are no entry. */
export function readFolder(folder) {
	const entries = [];
	const strays = [];
	if (!existsSync(folder)) return { missing: true, entries, strays };
	const dirStat = lstatSync(folder);
	if (dirStat.isSymbolicLink()) return { missing: false, symlink: true, entries, strays };
	if (!dirStat.isDirectory()) return { missing: true, entries, strays };
	for (const name of readdirSync(folder).sort()) {
		const path = join(folder, name);
		// README.md documents the format, and a system's own dotfile (.DS_Store) is no entry. A hidden
		// JSON file, folder, or symbolic link could hide an entry from the scan or disagree with git.
		const st = lstatSync(path);
		if (st.isSymbolicLink()) {
			strays.push(name);
			continue;
		}
		const folderHere = st.isDirectory();
		if (name === 'README.md' || (name.startsWith('.') && !folderHere && !name.endsWith('.json')))
			continue;
		if (folderHere || !name.endsWith('.json') || name.startsWith('.')) {
			strays.push(name);
			continue;
		}
		const text = readFileSync(path, 'utf8');
		try {
			entries.push({ file: name, entry: JSON.parse(text), text });
		} catch (error) {
			entries.push({ file: name, error: `is not JSON (${error.message})`, text });
		}
	}
	return { missing: false, entries, strays };
}

/** Problems across the folder's entries, as `file: message` lines. */
export function checkEntries(read) {
	const problems = [];
	if (read.missing) return [`${FOLDER} does not exist`];
	if (read.symlink)
		return [`${FOLDER} is a symbolic link; decision files must live in a real directory`];
	for (const name of read.strays)
		problems.push(`${name}: not a decision file; the folder holds <id>.json entries and README.md`);
	const good = [];
	for (const one of read.entries) {
		if (one.error) {
			problems.push(`${one.file}: ${one.error}`);
			continue;
		}
		const found = validateEntry(one.entry);
		for (const message of found) problems.push(`${one.file}: ${message}`);
		if (found.length === 0) {
			if (one.file !== `${one.entry.id}.json`)
				problems.push(
					`${one.file}: its id is "${one.entry.id}", so its file is ${one.entry.id}.json`
				);
			good.push(one);
		}
	}
	const byId = new Map(good.map((one) => [one.entry.id, one.entry]));
	const replacedBy = new Map();
	for (const { file, entry } of good) {
		if (entry.replaces === null) continue;
		const old = byId.get(entry.replaces);
		if (!old) {
			problems.push(`${file}: it replaces "${entry.replaces}", which is not in the folder`);
			continue;
		}
		if (!REPLACES[entry.kind].includes(old.kind))
			problems.push(`${file}: a ${entry.kind} entry cannot replace a ${old.kind} entry`);
		else if (
			(entry.kind === 'finding' || entry.kind === 'found-by' || entry.kind === 'restored') &&
			targetKey(entry) !== targetKey(old)
		)
			problems.push(`${file}: it replaces "${old.id}", which is about another target`);
		if (old.date > entry.date)
			problems.push(`${file}: it replaces "${old.id}", which is dated later (${old.date})`);
		if (replacedBy.has(old.id))
			problems.push(
				`${file}: "${old.id}" is already replaced by "${replacedBy.get(old.id)}"; replace that one`
			);
		else replacedBy.set(old.id, entry.id);
	}
	// A chain of replacements ends in the entry that stands; one that loops leaves none standing.
	const looped = new Set();
	for (const { file, entry } of good) {
		const seen = [entry.id];
		for (let at = byId.get(entry.replaces); at; at = byId.get(at.replaces)) {
			if (at.id === entry.id) {
				if (!seen.some((id) => looped.has(id)))
					problems.push(
						`${file}: its replacements loop (${[...seen, entry.id].join(' -> ')}), so no entry stands; a replacement names an older entry, never a newer one`
					);
				for (const id of seen) looped.add(id);
				break;
			}
			if (seen.includes(at.id)) break;
			seen.push(at.id);
		}
	}
	const standing = new Map();
	for (const { file, entry } of good) {
		const key = targetKey(entry);
		if (key === null || replacedBy.has(entry.id)) continue;
		if (standing.has(key)) {
			const noun =
				entry.kind === 'finding' ? 'finding' : entry.kind === 'found-by' ? 'commit' : 'target';
			problems.push(
				`${file}: "${standing.get(key)}" already stands for the same ${noun}; replace it (--replaces ${standing.get(key)}) instead`
			);
		} else standing.set(key, entry.id);
	}
	return problems;
}

function gitIn(root) {
	return (args) =>
		execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

/** The merge base with the default branch, or why there is none. */
export function mergeBase(git, bases = [process.env.AFD_BASE, ...DEFAULT_BASES]) {
	const refs = bases.filter((ref) => ref && !/^0+$/.test(ref));
	for (const ref of refs) {
		try {
			return { base: git(['merge-base', ref, 'HEAD']).trim(), ref };
		} catch {}
	}
	return { unread: `none of ${refs.join(', ')} has a merge base with HEAD` };
}

/**
 * Entries the merge base holds that were changed or removed since: a decision is only replaced.
 * Returns `{ problems }`, or `{ unread }` when git could not read the base's folder or one of its
 * entries, which the caller treats as it treats a missing base.
 */
export function checkAgainstBase(git, base, folderRel, read) {
	const problems = [];
	let names;
	try {
		names = git(['ls-tree', '--name-only', base, `${folderRel}/`])
			.split('\n')
			.filter((line) => line.endsWith('.json'));
	} catch (error) {
		return { unread: `git could not list ${folderRel} at ${base.slice(0, 8)} (${error.message})` };
	}
	const now = new Map(read.entries.map((one) => [one.file, one]));
	const at = `the merge base ${base.slice(0, 8)}`;
	const baseFiles = new Set();
	for (const path of names) {
		const file = path.slice(folderRel.length + 1);
		baseFiles.add(file);
		let text;
		try {
			text = git(['show', `${base}:${path}`]);
		} catch (error) {
			return { unread: `git could not read ${path} at ${base.slice(0, 8)} (${error.message})` };
		}
		let before;
		try {
			before = JSON.parse(text);
		} catch {
			continue; // Broken at the base already: the entry's own check reports it now.
		}
		const current = now.get(file);
		if (!current)
			problems.push(
				`${file}: removed since ${at}; a decision is never removed, write one that replaces it`
			);
		else if (current.error || stableJson(current.entry) !== stableJson(before))
			problems.push(
				`${file}: changed since ${at}; a decision is never edited, write a new entry with --replaces ${file.replace(/\.json$/, '')}`
			);
	}
	return { problems, baseFiles };
}

/**
 * A found-by entry's commit, read again: a `fix` commit, landed on `ref`, whose own lines are the
 * entry's `was`. The writer checks the same when it writes; this keeps a sealed entry for another
 * commit from passing. `{ problems }`, or `{ unread }` when a commit is not in this clone.
 */
export function checkFoundByCommits(git, ref, read) {
	const problems = [];
	for (const { file, entry } of read.entries) {
		if (entry?.kind !== 'found-by' || validateEntry(entry).length > 0) continue;
		const sha = entry.target.commit;
		let commit;
		try {
			commit = readCommit(git, sha);
		} catch {
			return { unread: `${file}: commit ${sha.slice(0, 12)} is not in this clone` };
		}
		if (!isFix(commit.subject))
			problems.push(`${file}: ${sha.slice(0, 12)} "${commit.subject}" is not a fix commit`);
		try {
			git(['merge-base', '--is-ancestor', sha, ref]);
		} catch {
			problems.push(
				`${file}: ${sha.slice(0, 12)} is not on ${ref}; only a landed commit's line is corrected`
			);
		}
		const lines = foundByLines(commit.message);
		// An issue past 2^53 stays a BigInt, which no entry can hold, so such a commit's `was` is wrong.
		if (
			lines.some((line) => typeof line.issue === 'bigint') ||
			stableJson(lines) !== stableJson(entry.was)
		)
			problems.push(`${file}: "was" is not the Found-by lines ${sha.slice(0, 12)} carries`);
	}
	return { problems };
}

/** Valid non-replaced entries in `read`. */
function standingOf(read) {
	const good = read.entries.filter((one) => !one.error && validateEntry(one.entry).length === 0);
	const replaced = new Set();
	const byId = new Map(good.map((one) => [one.entry.id, one.entry]));
	for (const { entry } of good) {
		if (entry.replaces && byId.has(entry.replaces)) replaced.add(entry.replaces);
	}
	return good.filter(({ entry }) => !replaced.has(entry.id));
}

/** The whole check: the folder's entries, then against the merge base and workflows. */
export function checkFolder({ root, folder = FOLDER, git = gitIn(root), env = process.env }) {
	const read = readFolder(resolve(root, folder));
	const problems = checkEntries(read);
	for (const { file, entry } of read.entries) {
		if (!entry || typeof entry !== 'object' || typeof entry.approved?.by !== 'string') continue;
		if (entry.approved.by.trim().toLowerCase() === 'pending-owner') {
			problems.push(
				`${file}: draft decision still carries placeholder approval ("pending-owner"); get owner approval and rewrite the entry before merging`
			);
		}
	}
	const notes = [];
	// Refuse any symlink along the path from root to folder (e.g. `scripts/policy` -> elsewhere).
	if (!read.missing && !read.symlink) {
		let cur = resolve(root);
		for (const part of folder.split('/')) {
			cur = join(cur, part);
			if (existsSync(cur) && lstatSync(cur).isSymbolicLink()) {
				problems.push(
					`${folder}: path contains symbolic link "${part}"; decision files must live in a real directory`
				);
				break;
			}
		}
	}
	if (!read.missing) {
		const found = mergeBase(git, [env.AFD_BASE, ...DEFAULT_BASES]);
		const unread = (what, why) => {
			const note = `${what}: ${why}`;
			if (env.CI) problems.push(note);
			else notes.push(note);
		};
		const compared = found.unread ? found : checkAgainstBase(git, found.base, folder, read);
		if (compared.unread)
			unread('the entries were not compared with the merge base', compared.unread);
		else problems.push(...compared.problems);
		// Landed means on the default branch, never on AFD_BASE, which names the base of a diff.
		const landing = mergeBase(git, DEFAULT_BASES);
		const commits = landing.unread ? landing : checkFoundByCommits(git, landing.ref, read);
		if (commits.unread) unread('the found-by commits were not read again', commits.unread);
		else problems.push(...commits.problems);

		// Workflow-change guard and standing workflow/check target validation.
		const currentWorkflows = readCurrentWorkflows(root);
		const baseWorkflows = found.unread ? found : readBaseWorkflows(git, found.base);
		if (baseWorkflows.unread)
			unread('the workflows were not compared with the merge base', baseWorkflows.unread);
		const baseFiles = compared.baseFiles ?? new Set();
		const addedFiles = new Set(
			read.entries.filter((one) => !baseFiles.has(one.file)).map((one) => one.file)
		);
		problems.push(
			...checkWorkflowsAndEntries({
				root,
				currentWorkflows,
				baseWorkflows: baseWorkflows.workflows ?? null,
				standingEntries: standingOf(read),
				addedFiles,
				proveMoves: found.unread ? null : archiveMoveProver(git, found.base, notes),
			})
		);
	}
	return { problems, notes, count: read.entries.length };
}

// ---------------------------------------------------------------------------------------------
// Reading by area

const folderOf = (value) => value.replace(/^\.\/+/, '').replace(/\/+$/, '');
const under = (path, folder) => path === folder || path.startsWith(`${folder}/`);

/** Whether an entry is about an area: a file of it lies there, or its target area holds it. */
export function aboutArea(entry, area) {
	const files = entry.files.map((one) => parseFileRef(one)?.path).filter(Boolean);
	if (files.some((path) => under(path, area))) return true;
	const target = entry.kind === 'check-added' ? entry.target.area : null;
	return target !== null && (under(target, area) || under(area, target));
}

/** Whether an entry settles a finding of that pull request or names one as an example. */
const aboutPullRequest = (entry, number) =>
	entry.kind === 'finding'
		? entry.target.pull_request === number
		: entry.kind === 'check-added' && entry.examples.some((one) => one.pull_request === number);

/**
 * What the entry says of its check's proof: `cited` when a proof it cites is `failed-as-expected`,
 * `unproven` when none is (or none has run), `null` when it records no check. `cited` is only the
 * entry's claim. Nothing here reads the machine's proof record, so nothing here can call a check
 * proven: Botcore's collector compares the citation with that record (`recorded` or `claimed`).
 */
export function proofStateOf(entry) {
	const proofs =
		entry.kind === 'check-added'
			? entry.examples.map((one) => one.proof)
			: entry.kind === 'finding' && 'proof' in entry.sets
				? [entry.sets.proof]
				: null;
	if (proofs === null) return null;
	return proofs.some((proof) => proof?.result === 'failed-as-expected') ? 'cited' : 'unproven';
}

/** The decisions for an area (or all), newest first, each with what replaced it. */
export function readDecisions(read, { area, pullRequest, kind, workflow, on = today() } = {}) {
	const entries = read.entries.filter((one) => !one.error && validateEntry(one.entry).length === 0);
	const replacedBy = new Map(
		entries.filter((one) => one.entry.replaces).map((one) => [one.entry.replaces, one.entry.id])
	);
	return entries
		.map((one) => one.entry)
		.filter((entry) => area === undefined || aboutArea(entry, folderOf(area)))
		.filter((entry) => pullRequest === undefined || aboutPullRequest(entry, pullRequest))
		.filter((entry) => kind === undefined || entry.kind === kind)
		.filter(
			(entry) =>
				workflow === undefined ||
				(WORKFLOW_KINDS.includes(entry.kind) && entry.target.workflow === workflow)
		)
		.sort((a, b) => (a.date === b.date ? a.id.localeCompare(b.id) : b.date.localeCompare(a.date)))
		.map(({ digest: _digest, format: _format, ...entry }) => ({
			...entry,
			path: `${FOLDER}/${entry.id}.json`,
			age_days: daysBetween(entry.date, on),
			due: entry.look_again <= on,
			replaced_by: replacedBy.get(entry.id) ?? null,
			proof_state: proofStateOf(entry),
		}));
}

function describe(decision) {
	const head = `${decision.id}  ${decision.kind}  ${decision.date} (${decision.age_days} days)${decision.replaced_by ? `  replaced by ${decision.replaced_by}` : ''}`;
	const lines = [head];
	if (decision.kind === 'finding') {
		const { sets } = decision;
		const said = Object.entries(sets)
			.map(([key, value]) => `${key} ${typeof value === 'object' ? JSON.stringify(value) : value}`)
			.join(', ');
		lines.push(
			`  pull request #${decision.target.pull_request}, finding ${decision.target.finding}: ${said}`
		);
	} else if (decision.kind === 'found-by') {
		const text = (line) => `${line.channel} ${line.class}${line.issue ? ` #${line.issue}` : ''}`;
		lines.push(
			`  commit ${decision.target.commit.slice(0, 12)}: Found-by ${decision.lines.map(text).join('; ')} (was ${decision.was.map(text).join('; ') || 'absent'})`
		);
	} else if (decision.kind === 'check-added') {
		const added = decision.added.command ?? decision.added.tests.join(', ');
		const proofs = decision.examples.map((one) => one.proof?.result ?? 'not run').join(', ');
		lines.push(
			`  ${decision.target.class} in ${decision.target.area}: ${added} (proofs: ${proofs}; ${decision.proof_state === 'cited' ? 'a failing proof cited, not verified here' : 'unproven'})`
		);
	} else {
		const scope = [decision.target.workflow, decision.target.job, decision.target.check]
			.filter(Boolean)
			.join(' / ');
		const extra = [];
		if (decision.schedule) extra.push(`schedule "${decision.schedule}"`);
		if (decision.approved)
			extra.push(
				`approved by ${decision.approved.by} on ${decision.approved.at} (${decision.approved.how})`
			);
		if (decision.replay)
			extra.push(
				`replay: ${decision.replay.runs_skipped}/${decision.replay.runs_considered} runs skipped, ${decision.replay.minutes} min over ${decision.replay.days}d`
			);
		lines.push(`  ${scope}${extra.length > 0 ? ` (${extra.join('; ')})` : ''}`);
	}
	if (decision.files.length > 0) lines.push(`  files: ${decision.files.join(', ')}`);
	lines.push(`  expected: ${decision.expected}`);
	lines.push(`  look again: ${decision.look_again}${decision.due ? ' (due)' : ''}`);
	return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------
// Writing

/** `2027-03-01` or `90d` (days from `on`) as a date; null when it is neither. */
export function lookAgainDate(value, on) {
	if (isDate(value)) return value;
	const match = /^(\d{1,4})d$/.exec(String(value ?? ''));
	if (!match) return null;
	return new Date(Date.parse(`${on}T00:00:00Z`) + Number(match[1]) * DAY)
		.toISOString()
		.slice(0, 10);
}

const slug = (value) =>
	String(value)
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');

const EXAMPLE_FORMS =
	'pr=<n>,finding=<id>[,tree=<sha>] or issue=<n>,commit=<the fix parent>, each with proof=<result>,run=<proof run> once the proof has run';

/**
 * `pr=12,finding=1[,tree=<sha>]` (a finding's reviewed state) or `issue=27,commit=<sha>` (the state
 * before an escape's fix, its parent), with `proof=<result>,run=<id>` once `findings.mjs prove`
 * has run on it (`--tree` or `--commit`; the id is `--json`'s `runs[].run`).
 */
export function parseExample(text) {
	const pairs = {};
	for (const part of String(text).split(',')) {
		const at = part.indexOf('=');
		const key = part.slice(0, at).trim();
		if (at < 1) return `"${part}" in "${text}" is not key=value`;
		if (key in pairs) return `${key} appears twice in "${text}"`;
		pairs[key] = part.slice(at + 1).trim();
	}
	const { proof: result, run, ...rest } = pairs;
	if ((result === undefined) !== (run === undefined))
		return `"${text}" gives ${result === undefined ? 'run' : 'proof'} alone; a proof is proof=<result>,run=<proof run>`;
	const proof = result === undefined ? null : { result, run };
	const keys = Object.keys(rest).sort().join(',');
	if (keys === 'finding,pr' || keys === 'finding,pr,tree') {
		if (!/^\d+$/.test(rest.pr)) return `pr=${rest.pr} is not a pull request number`;
		const example = { pull_request: Number(rest.pr), finding: rest.finding };
		if (rest.tree !== undefined) example.tree = rest.tree;
		example.proof = proof;
		return example;
	}
	if (keys === 'commit,issue') {
		if (!/^\d+$/.test(rest.issue)) return `issue=${rest.issue} is not an issue number`;
		return { issue: Number(rest.issue), commit: rest.commit, proof };
	}
	return `"${text}" is not ${EXAMPLE_FORMS}`;
}

/** The entry with its fields in the format's order and its digest. */
export function seal(entry) {
	const ordered = {};
	for (const key of [...COMMON_HEAD, ...OWN_FIELDS[entry.kind], ...COMMON_TAIL])
		if (key !== 'digest' && key in entry) ordered[key] = entry[key];
	ordered.digest = digestOf(ordered);
	return ordered;
}

class Refusal extends Error {}
const refuse = (message) => {
	throw new Refusal(message);
};

const one = (options, name) => {
	const value = options[name];
	if (Array.isArray(value)) refuse(`--${name} is given more than once`);
	return value;
};
const many = (options, name) => {
	const value = options[name];
	return value === undefined ? [] : Array.isArray(value) ? value : [value];
};
const count = (options, name) => {
	const value = one(options, name);
	if (value === undefined) return undefined;
	if (!/^\d+$/.test(value) || Number(value) < 1) refuse(`--${name} ${value} is not a number`);
	return Number(value);
};

/**
 * An example's commit named as git takes it (`<fix>~1`, a short id) as its full id, as
 * `findings.mjs prove --commit` resolves it. A full id this clone lacks is kept as given; one it
 * holds that is no commit (a tree's id) is refused, as prove refuses it.
 */
function resolveCommit(git, ref) {
	try {
		return git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim();
	} catch {
		if (!SHA.test(ref)) {
			if (ambiguous(git, ref))
				return refuse(`${ref} is ambiguous: several objects start with it; give more of the id`);
			return refuse(`no commit ${ref} here; name it by its full id or fetch it first`);
		}
		if (objectType(git, ref) === null) return ref; // Not in this clone: kept as given.
		return refuse(`${ref} is not a commit; an escape's example names the commit before its fix`);
	}
}

/** The type git gives a full id (`commit`, `tree`, ...), or null when this clone lacks it. */
function objectType(git, id) {
	try {
		return git(['cat-file', '-t', id]).trim();
	} catch {
		return null;
	}
}

/** Whether a short hex id names several objects, which `rev-parse --verify` refuses silently. */
function ambiguous(git, ref) {
	if (!/^[0-9a-f]{4,63}$/.test(ref)) return false;
	try {
		return (
			git(['rev-parse', `--disambiguate=${ref}`])
				.trim()
				.split('\n')
				.filter(Boolean).length > 1
		);
	} catch {
		return false;
	}
}

/**
 * An example's tree as `findings.mjs prove --tree` takes it: a full tree id, kept as given. One this
 * clone holds that is no tree (a commit's id) is refused, since prove could only answer
 * `could-not-replay` for it; one the clone lacks is kept, as a reviewed tree may be gone by now.
 */
function checkTree(git, id) {
	if (!SHA.test(id)) return id; // The entry's own check refuses it with the format's words.
	const type = objectType(git, id);
	if (type !== null && type !== 'tree')
		refuse(
			`${id} is a ${type}, not a tree; a finding's example names the tree its reviewer read (git rev-parse ${id}^{tree} gives a commit's)`
		);
	return id;
}

/** Reads a commit: full id, subject, message and changed paths. */
function readCommit(git, ref) {
	let sha;
	try {
		sha = git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim();
	} catch {
		refuse(`no commit ${ref} here; fetch the default branch and give the fix commit's id`);
	}
	const message = git(['log', '-1', '--format=%B', sha]);
	const files = git([
		'diff-tree',
		'--root',
		'--no-commit-id',
		'--name-only',
		'-r',
		'-m',
		'--first-parent',
		sha,
	])
		.split('\n')
		.filter(Boolean);
	return { sha, message, subject: gitSubject(message), files: [...new Set(files)] };
}

/** Builds the entry `add <kind>` writes; refuses with a message what it cannot write. */
export function buildEntry(kind, options, { git, on, existing, root }) {
	if (!KINDS.includes(kind)) {
		refuse(`no kind "${kind}"; use one of ${words(KINDS)}.`);
	}
	const lookAgain = lookAgainDate(one(options, 'look-again'), on);
	if (!lookAgain) refuse('--look-again is required: a date (2027-03-01) or days from today (90d)');
	const replaces = one(options, 'replaces') ?? null;
	const entry = {
		format: FORMAT,
		kind,
		date: on,
		files: many(options, 'file'),
		evidence: many(options, 'evidence').map((text) => text.trim()),
		expected: one(options, 'expected')?.trim(),
		look_again: lookAgain,
		replaces,
	};
	if (entry.evidence.length === 0) refuse('--evidence is required: what the decision rests on');
	if (entry.expected === undefined)
		refuse('--expected is required: what the decision is expected to do');
	const added = () => {
		const tests = many(options, 'test');
		const command = one(options, 'command');
		if (tests.length > 0 === (command !== undefined))
			refuse(
				'give the check added as --test <file> (repeatable) or --command "<command>", not both'
			);
		return command === undefined ? { tests } : { command };
	};
	let defaultId;
	if (kind === 'finding') {
		const pullRequest = count(options, 'pull-request');
		const finding = one(options, 'finding');
		if (pullRequest === undefined || finding === undefined)
			refuse('--pull-request and --finding name the finding this entry settles');
		entry.target = { pull_request: pullRequest, finding };
		const sets = {};
		for (const [flag, key] of [
			['class', 'class'],
			['disposition', 'disposition'],
			['reason', 'reason'],
			['decision', 'decision'],
			['covered-by', 'covered_by'],
		]) {
			const value = one(options, flag);
			if (value !== undefined) sets[key] = value;
		}
		const issue = count(options, 'issue');
		if (issue !== undefined) sets.issue = issue;
		if (sets.decision === 'check-added') sets.added = added();
		else if (many(options, 'test').length > 0 || one(options, 'command') !== undefined)
			refuse('--test and --command say what a check-added decision added; this one adds none');
		const result = one(options, 'proof');
		const run = one(options, 'proof-run');
		if ((result === undefined) !== (run === undefined))
			refuse('a proof is --proof <result> with --proof-run <the run findings.mjs prove named>');
		if (sets.decision === 'check-added' || sets.reason === 'covered')
			sets.proof = result === undefined ? null : { result, run };
		else if (result !== undefined)
			refuse('--proof goes with a check-added decision or a covered reason');
		entry.sets = sets;
		defaultId = `pr${pullRequest}-finding-${slug(finding)}`;
	} else if (kind === 'found-by') {
		const ref = one(options, 'commit');
		if (ref === undefined) refuse('--commit names the fix commit whose Found-by line is corrected');
		const commit = readCommit(git, ref);
		if (!isFix(commit.subject))
			refuse(
				`${commit.sha.slice(0, 12)} "${commit.subject}" is not a fix commit; only a fix commit's line is read`
			);
		// The default branch, never AFD_BASE: that names the base of a diff (HEAD^1 in CI).
		const found = mergeBase(git, DEFAULT_BASES);
		if (found.unread)
			refuse(
				`cannot tell whether ${commit.sha.slice(0, 12)} has landed: ${found.unread}. Fetch the default branch (git fetch origin main) and run it again`
			);
		try {
			git(['merge-base', '--is-ancestor', commit.sha, found.ref]);
		} catch {
			refuse(
				`${commit.sha.slice(0, 12)} is not on ${found.ref}; a line is corrected once its commit has landed`
			);
		}
		const lines = many(options, 'line').map((text) => {
			const line = parseFoundByLine(text);
			if (typeof line === 'string') refuse(`--line ${line}`);
			return line;
		});
		if (lines.length === 0)
			refuse('--line "<channel> <class> [#issue]" gives the corrected line (repeatable)');
		entry.target = { commit: commit.sha };
		entry.was = foundByLines(commit.message);
		if (entry.was.some((line) => typeof line.issue === 'bigint'))
			refuse(
				`${commit.sha.slice(0, 12)} has a Found-by issue past 2^53, which an entry cannot hold as a JSON number`
			);
		entry.lines = lines;
		if (entry.files.length === 0) {
			if (commit.files.length > LIST_MAX)
				refuse(
					`${commit.sha.slice(0, 12)} changes ${commit.files.length} files, more than an entry lists (${LIST_MAX}); name the files the line is about with --file`
				);
			entry.files = commit.files;
		}
		defaultId = `found-by-${commit.sha.slice(0, 12)}`;
	} else if (kind === 'check-added') {
		const cls = one(options, 'class');
		const area = one(options, 'area');
		if (cls === undefined || area === undefined)
			refuse('--class and --area name the class and the area the check is added for');
		const folder = folderOf(area);
		if (isRepoPath(folder) && git(['ls-files', '--', `${folder}/`]).trim() === '')
			refuse(`--area ${area} holds no tracked file; name the unit's folder`);
		entry.target = { class: cls, area: folder };
		entry.added = added();
		entry.examples = many(options, 'example').map((text) => {
			const example = parseExample(text);
			if (typeof example === 'string') refuse(`--example ${example}`);
			// As prove takes --commit (resolved) and --tree (a full tree id, kept as given), so what is
			// written is what its record line names.
			if ('commit' in example) example.commit = resolveCommit(git, example.commit);
			if ('tree' in example) example.tree = checkTree(git, example.tree);
			return example;
		});
		if (one(options, 'id') === undefined)
			refuse('--id names a check-added entry: lowercase words joined by hyphens');
	} else {
		const workflow = one(options, 'workflow');
		if (workflow === undefined)
			refuse(`--workflow names the workflow file (such as ci.yml) this ${kind} decision is about`);
		const job = one(options, 'job');
		const check = one(options, 'check');
		const target = { workflow };
		if (job !== undefined) target.job = job;
		if (check !== undefined) target.check = check;
		entry.target = target;
		if (kind === 'moved-to-daily') {
			const schedule = one(options, 'schedule');
			if (schedule === undefined)
				refuse('--schedule "<cron>" names the workflow schedule this job moves to');
			entry.schedule = schedule.trim();
			if (root) {
				const workflows = readCurrentWorkflows(root);
				const wf = workflows.get(workflow);
				if (wf && !wf.schedules.includes(entry.schedule))
					refuse(
						`${workflow} has no schedule "${entry.schedule}" in on.schedule (${wf.schedules.join(', ') || 'none'})`
					);
			}
		}
		if (NARROWING_KINDS.includes(kind)) {
			const by = one(options, 'approved-by')?.trim();
			const at = one(options, 'approved-at')?.trim();
			const how = one(options, 'approved-how')?.trim();
			if (by === undefined || at === undefined || how === undefined)
				refuse(
					`a ${kind} entry requires owner approval metadata: --approved-by <who> --approved-at <YYYY-MM-DD> --approved-how <how>`
				);
			entry.approved = { by, at, how };
		}
		if (kind !== 'restored') {
			const rawReplay = one(options, 'replay');
			if (rawReplay === undefined) {
				entry.replay = null;
			} else {
				try {
					entry.replay = JSON.parse(rawReplay);
				} catch (error) {
					refuse(`--replay is not valid JSON (${error.message})`);
				}
			}
		} else if (replaces === null) {
			refuse('--replaces <id> is required for a restored entry');
		}
		if (entry.files.length === 0 && WORKFLOW_FILE.test(workflow)) {
			entry.files = [`${WORKFLOWS_DIR}/${workflow}`];
		}
		const stem = slug(workflow.replace(/\.ya?ml$/i, ''));
		defaultId = [stem, job ? slug(job) : '', kind].filter(Boolean).join('-');
	}
	let id = one(options, 'id');
	if (id === undefined) {
		id = defaultId;
		for (let n = 2; existing.has(id); n++) id = `${defaultId}-${n}`;
	} else if (existing.has(id)) refuse(`an entry "${id}" exists; choose another --id`);
	entry.id = id;
	return seal(entry);
}

const FLAGS = {
	common: ['id', 'file', 'evidence', 'expected', 'look-again', 'replaces', 'json'],
	finding: [
		'pull-request',
		'finding',
		'class',
		'disposition',
		'decision',
		'reason',
		'covered-by',
		'issue',
		'test',
		'command',
		'proof',
		'proof-run',
	],
	'found-by': ['commit', 'line'],
	'check-added': ['class', 'area', 'test', 'command', 'example'],
	'trigger-narrowed': [
		'workflow',
		'job',
		'check',
		'approved-by',
		'approved-at',
		'approved-how',
		'replay',
	],
	'moved-to-daily': [
		'workflow',
		'job',
		'check',
		'schedule',
		'approved-by',
		'approved-at',
		'approved-how',
		'replay',
	],
	retired: ['workflow', 'job', 'check', 'approved-by', 'approved-at', 'approved-how', 'replay'],
	kept: ['workflow', 'job', 'check', 'replay'],
	restored: ['workflow', 'job', 'check'],
	read: ['area', 'pull-request', 'kind', 'workflow', 'json'],
	check: [],
};

/** `--name value` pairs (repeated names collect into lists); `--json` takes no value. */
export function parseOptions(args, allowed) {
	const options = {};
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (!arg.startsWith('--')) refuse(`"${arg}" is not an option`);
		const name = arg.slice(2);
		if (!allowed.includes(name))
			refuse(
				`--${name} is not an option here; the options are ${allowed.map((one) => `--${one}`).join(', ')}`
			);
		if (name === 'json') {
			options.json = true;
			continue;
		}
		const value = args[++i];
		if (value === undefined) refuse(`--${name} needs a value`);
		options[name] = name in options ? [options[name], value].flat() : value;
	}
	return options;
}

/** `add`: builds the entry, checks the folder with it, then writes it. Returns the entry and path. */
export function addDecision({
	root,
	kind,
	args,
	git = gitIn(root),
	on = today(),
	folder = FOLDER,
}) {
	const options = parseOptions(args, [...FLAGS.common, ...(FLAGS[kind] ?? [])]);
	const dir = resolve(root, folder);
	const read = readFolder(dir);
	if (read.missing) refuse(`${folder} does not exist; run this from the repository`);
	const existing = new Set(read.entries.map((one) => one.file.replace(/\.json$/, '')));
	const entry = buildEntry(kind, options, { git, on, existing, root });
	const own = validateEntry(entry);
	if (own.length > 0) refuse(own.join('\n'));
	const file = `${entry.id}.json`;
	const text = `${JSON.stringify(entry, null, '\t')}\n`;
	const after = checkEntries({ ...read, entries: [...read.entries, { file, entry, text }] });
	const before = new Set(checkEntries(read));
	const added = after.filter((message) => !before.has(message));
	if (added.length > 0) refuse(added.join('\n'));
	const path = join(dir, file);
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, text, { flag: 'wx' });
	renameSync(temporary, path);
	return { entry, path: `${folder}/${file}`, json: options.json === true };
}

function main(argv, root) {
	const [command, ...rest] = argv;
	if (command === 'check') {
		parseOptions(rest, FLAGS.check);
		const { problems, notes, count: total } = checkFolder({ root });
		for (const note of notes) console.log(`gate-decisions: note: ${note}`);
		if (problems.length > 0) {
			for (const message of problems)
				console.error(message.startsWith(`${WORKFLOWS_DIR}/`) ? message : `${FOLDER}/${message}`);
			console.error(
				`gate-decisions: ${problems.length} problem(s). Entries are written by \`node scripts/gate-decisions.mjs add\`; ${FOLDER}/README.md has the format`
			);
			return 1;
		}
		console.log(`gate-decisions: ${total} decision(s), all well formed`);
		return 0;
	}
	if (command === 'read') {
		const options = parseOptions(rest, FLAGS.read);
		const pullRequest = count(options, 'pull-request');
		const area = one(options, 'area');
		const kind = one(options, 'kind');
		const workflow = one(options, 'workflow');
		if (area !== undefined && !isRepoPath(folderOf(area)))
			refuse(`--area ${area} is not a folder path such as packages/core`);
		if (kind !== undefined && !KINDS.includes(kind))
			refuse(`--kind ${kind} is not one of ${words(KINDS)}`);
		if (workflow !== undefined && !WORKFLOW_FILE.test(workflow))
			refuse(`--workflow ${workflow} is not a workflow file name such as ci.yml`);
		const read = readFolder(resolve(root, FOLDER));
		const broken = checkEntries(read);
		const decisions = readDecisions(read, { area, pullRequest, kind, workflow });
		if (options.json) console.log(JSON.stringify({ decisions, problems: broken }, null, 2));
		else {
			for (const message of broken) console.error(`gate-decisions: warning: ${message}`);
			console.log(
				decisions.length === 0
					? 'No decisions recorded here.'
					: decisions.map(describe).join('\n\n')
			);
		}
		return 0;
	}
	if (command === 'add') {
		const [kind, ...args] = rest;
		const { entry, path, json } = addDecision({ root, kind, args });
		console.log(json ? JSON.stringify(entry, null, 2) : `gate-decisions: wrote ${path}`);
		return 0;
	}
	refuse(
		`usage: gate-decisions.mjs add <${KINDS.join('|')}> ... | check | read [--area <folder>] [--workflow <file.yml>]`
	);
}

const isMain = () => {
	try {
		return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
};

if (isMain()) {
	const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
	try {
		process.exitCode = main(process.argv.slice(2), root);
	} catch (error) {
		if (!(error instanceof Refusal)) throw error;
		console.error(`gate-decisions: ${error.message}`);
		process.exitCode = 1;
	}
}
