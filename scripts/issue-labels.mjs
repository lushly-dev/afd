#!/usr/bin/env node

/**
 * Triage label rules for AFD issues, read from `.github/labels.json`.
 *
 * Usage:
 *   node scripts/issue-labels.mjs check [<n>...] [--json]
 *   node scripts/issue-labels.mjs check --labels <a,b,...> [--assigned] [--author <login>]
 *   node scripts/issue-labels.mjs dispatch [--json]
 *   node scripts/issue-labels.mjs labels [--create-missing]
 *
 * `check` reads every open issue (or the numbered ones) and reports each rule an
 * issue breaks, plus the untriaged issues (no status label, or only
 * `status:triage`) and the deferred ones the owner has since accepted, which triage classifies
 * again. With `--labels` it checks a proposed label set without calling
 * GitHub, so a triage write can be verified before it is made.
 *
 * `dispatch` lists the issues a factory cell may take, in dispatch order:
 * `priority:0`, then `priority:1`, then the rest, oldest first. It leaves out
 * anything not planned (so never a `status:deferred` or owner-parked
 * `status:parked` issue), `execution:expert-escalation`, assigned issues (the
 * owner's lane), claimed issues, issues breaking a rule, issues an open PR
 * would close, and a `breaking` issue until its unit's major window is open: the
 * unit is the one whose next-major epic (`units.<unit>.epic` in
 * scripts/release/major-windows.json) is the issue's parent. The factory plugin's `issue-check` shares these rules and messages
 * (endpoints/botcore/plugins/botcore-factory/src/botcore_factory/labels.py); change both.
 *
 * An issue's author is part of the rules: one filed by an account outside
 * `scripts/policy/trusted-authors.json` may not be planned or in progress until the owner adds
 * `intake:accepted` (#4149). The author is read as a kind, a login and GitHub's numeric account
 * id, and is trusted only when all three match one entry of the list (#4168): a user and an App
 * of the same name differ, an account that took a listed login after a rename is outside, and
 * so is a listed account renamed since, until the list names its new login. `gh --json author`
 * gives neither the id nor the actor type, so the authors are read again through GraphQL
 * (`databaseId`, `__typename`); an author whose id or type cannot be read, or whose type is
 * neither a user nor a bot (a mannequin from an import), like a list that cannot be read,
 * leaves the issue outside. `check --labels` takes the author as `--author <login>`, spelt as
 * `gh` (`app/<slug>`) or GitHub's REST API (`<slug>[bot]`) reports it, and reads its id and type
 * from `gh api users/<login>`.
 * For an open outside issue carrying `intake:accepted`, `check` and `dispatch` date the label
 * through the factory gateway's `issue-get` (configured as for `scripts/issue-claim.mjs`); when
 * that read fails, the issue is held and stderr says why (#4343).
 *
 * `labels` compares the repository's labels with the file: missing, extra, and
 * changed colors or descriptions. `--create-missing` creates the missing ones
 * (never a `legacy` one); nothing else here writes to GitHub, and it never edits
 * an issue.
 *
 * Exit codes: 0 clean; 1 a violation or difference; 2 usage, file or gh failure.
 * A failed read is exit 2, never an empty, clean result.
 *
 * Not shared with Lushly's copy (#2834). The engine is the same, but every difference between
 * the two is the repository's triage policy: the labels file's format, `priority:0` against
 * `priority:p0`, Lushly's `type:log` rule and this repository's factory `dispatch`. This one's
 * twin is the factory plugin's `labels.py`, named above, so a seeded copy would be a third to keep
 * in step, and Botcore seeds no triage skill to carry it. Revisit, with the policy as
 * configuration, if a third repository takes up the factory's labels.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const DEFINITIONS_PATH = fileURLToPath(new URL('../.github/labels.json', import.meta.url));
export const TRUSTED_AUTHORS_PATH = fileURLToPath(
	new URL('./policy/trusted-authors.json', import.meta.url)
);
export const WINDOWS_PATH = fileURLToPath(new URL('./release/major-windows.json', import.meta.url));
const WINDOWS_FILE = 'scripts/release/major-windows.json';
const ISSUE_LIMIT = 2000;
const EXIT_FAIL = 1;
const EXIT_ERROR = 2;

const TRIAGE = 'status:triage';
const PLANNED = 'status:planned';
const IN_PROGRESS = 'status:in-progress';
const DEFERRED = 'status:deferred';
/** Owner-parked: no work, no questions until the owner unparks it; only the owner sets it. */
const PARKED = 'status:parked';
const STATUSES = [TRIAGE, PLANNED, IN_PROGRESS, DEFERRED, PARKED];
const P0 = 'priority:0';
const P1 = 'priority:1';
const EXPERT = 'execution:expert-escalation';
const NEEDS_OWNER = ['needs:decision', 'needs:operator'];
const NOT_PLANNABLE = ['needs:decision', 'needs:operator', 'blocked'];
export const ACCEPTED = 'intake:accepted';
const BREAKING = 'breaking';
const DAY_MS = 86_400_000;
// The window file's bounds, as scripts/release/major-windows.mjs reads them; a value outside
// them gives the same answer here as in the factory's labels.py, and never throws.
const GAP_FLOOR_DAYS = 56;
const GAP_CEILING_DAYS = 3650;
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const positiveInteger = (value) => Number.isInteger(value) && value > 0;
const gapDays = (value) =>
	Number.isInteger(value) && value >= GAP_FLOOR_DAYS && value <= GAP_CEILING_DAYS;
/** A `YYYY-MM-DD` that names a real day, as UTC milliseconds; null for anything else. */
function realDay(text) {
	if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
	const time = Date.parse(`${text}T00:00:00Z`);
	return Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== text ? null : time;
}

/** Every label a rule names; the test keeps each one defined and current in the file. */
export const RULE_LABELS = [
	...STATUSES,
	P0,
	P1,
	'risk:high',
	'risk:medium',
	EXPERT,
	...NOT_PLANNABLE,
	ACCEPTED,
	BREAKING,
];

// GitHub logins and App slugs: letters, digits and hyphens, never a leading hyphen. A user's
// login cannot hold `/` or `[`, so `app/<slug>` and `<slug>[bot]` can only name an App.
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/;
const KINDS = ['user', 'app'];
const TRUSTED_KEYS = ['schemaVersion', 'issues'];
// Keys the list shares with ci-ok's author rule (scripts/check-pr-author.mjs, #4150), which
// judges pullRequests; this reader only checks that each of its entries is a flat object
// (strings, numbers, booleans or null, so an account id can be added there).
const SHARED_KEYS = ['$comment', 'pullRequests'];
const ENTRY_KEYS = ['kind', 'login', 'id'];
// GitHub's actor type for each kind; any other type (Mannequin, Organization, ...) is outside.
const TYPES = { user: 'User', app: 'Bot' };

/** A numeric account id as JSON gives one; a node id string or a non-positive number is none. */
function accountId(value) {
	return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * An author as `{ kind, login, id }`, from a login string or an author object, or null when it
 * cannot be read. `gh --json author` spells an App `app/<slug>` with `is_bot: true`; GitHub's
 * REST API (the factory gateway's) spells it `<slug>[bot]`, with `type: "Bot"` on a user object,
 * and GraphQL gives `__typename`. A flag or type that disagrees with the spelling, or is not a
 * boolean or a user's or a bot's type, reads as null. The id (REST's `id`, GraphQL's
 * `databaseId`) is kept only beside a type that was read; otherwise `id` is null, and the list
 * never trusts an author without one.
 */
export function authorIdentity(raw) {
	if (typeof raw === 'string') return loginIdentity(raw);
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
	const identity = loginIdentity(raw.login);
	if (identity === null) return null;
	if ('is_bot' in raw && raw.is_bot !== (identity.kind === 'app')) return null;
	const types = ['type', '__typename'].filter((key) => key in raw).map((key) => raw[key]);
	if (types.some((found) => found !== TYPES[identity.kind])) return null;
	const id = accountId('databaseId' in raw ? raw.databaseId : raw.id);
	return types.length > 0 && id !== null ? { ...identity, id } : identity;
}

function loginIdentity(login) {
	if (typeof login !== 'string') return null;
	const [kind, name] = login.startsWith('app/')
		? ['app', login.slice(4)]
		: login.endsWith('[bot]')
			? ['app', login.slice(0, -5)]
			: ['user', login];
	return LOGIN.test(name) ? { kind, login: name, id: null } : null;
}

const identityKey = ({ kind, login }) => `${kind}:${login.toLowerCase()}`;
const describe = ({ kind, login, id }) => `${kind} ${login}${id === null ? '' : ` (id ${id})`}`;

// The list may hold no backslash, so no string in it can hide a quote and every key in it is a
// literal `"name":`. Counting those finds a key given twice, which JSON.parse would silently
// resolve to its last value.
const KEY = /"([^"]*)"\s*:/g;

/**
 * Parse and validate the trusted-author list:
 * `{ schemaVersion: 1, issues: [{ kind, login, id }] }`,
 * beside which only a `$comment` string and ci-ok's `pullRequests` list of flat objects may
 * stand. Throws on anything else.
 */
export function parseTrustedAuthors(text) {
	if (text.includes('\\')) throw new Error('the list holds a backslash');
	const data = JSON.parse(text);
	if (typeof data !== 'object' || data === null || Array.isArray(data)) {
		throw new Error('the list must be an object');
	}
	const extra = Object.keys(data).filter(
		(key) => !TRUSTED_KEYS.includes(key) && !SHARED_KEYS.includes(key)
	);
	if (extra.length > 0) throw new Error(`unknown key ${extra[0]}`);
	if ('$comment' in data && typeof data.$comment !== 'string') {
		throw new Error('$comment must be a string');
	}
	const shared = 'pullRequests' in data ? data.pullRequests : [];
	const flat = (entry) =>
		typeof entry === 'object' &&
		entry !== null &&
		!Array.isArray(entry) &&
		Object.values(entry).every((value) => value === null || typeof value !== 'object');
	if (!Array.isArray(shared) || !shared.every(flat)) {
		throw new Error('pullRequests must be a list of flat objects');
	}
	if (data.schemaVersion !== 1) throw new Error('schemaVersion must be 1');
	if (!Array.isArray(data.issues)) throw new Error('issues must be a list');
	const keys = new Set();
	const accounts = new Map();
	for (const entry of data.issues) {
		if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
			throw new Error('an issues entry is not an object');
		}
		const unknown = Object.keys(entry).filter((key) => !ENTRY_KEYS.includes(key));
		if (unknown.length > 0) throw new Error(`unknown key ${unknown[0]} in an issues entry`);
		if (!KINDS.includes(entry.kind)) throw new Error('an issues entry has no kind user or app');
		if (typeof entry.login !== 'string' || !LOGIN.test(entry.login)) {
			throw new Error('an issues entry has no valid login');
		}
		const id = accountId(entry.id);
		if (id === null) throw new Error(`${entry.kind} ${entry.login} has no numeric account id`);
		const key = identityKey(entry);
		if (keys.has(key)) throw new Error(`${entry.kind} ${entry.login} is listed twice`);
		if (accounts.has(id)) throw new Error(`account id ${id} is listed twice`);
		keys.add(key);
		accounts.set(id, { kind: entry.kind, login: entry.login, id });
	}
	const named = [...text.matchAll(KEY)].length;
	const expected =
		Object.keys(data).length +
		ENTRY_KEYS.length * data.issues.length +
		shared.reduce((sum, entry) => sum + Object.keys(entry).length, 0);
	if (named !== expected) {
		throw new Error('a key is given twice');
	}
	return { keys, accounts, problem: null };
}

/**
 * The trusted authors of issues, as `{ keys, accounts, problem }`. Never throws: a list that is missing,
 * unreadable or misshapen trusts no one, and `problem` says why.
 */
export function loadTrustedAuthors(path = TRUSTED_AUTHORS_PATH) {
	try {
		// Fatal decoding, as the plugin's reader: a list that is not UTF-8 trusts no one.
		const bytes = readFileSync(path);
		let text;
		try {
			text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
		} catch {
			throw new Error('it is not UTF-8');
		}
		return parseTrustedAuthors(text);
	} catch (cause) {
		const reason = cause instanceof Error ? cause.message : String(cause);
		return {
			keys: new Set(),
			accounts: new Map(),
			problem: `cannot use the trusted-author list: ${reason}`,
		};
	}
}

/** The listed account with the author's id, whatever its login now is, or null. */
function listedAccount(trust, author) {
	if (author === null || author === undefined || author.id === null) return null;
	return trust.accounts?.get(author.id) ?? null;
}

/** True only for an author whose kind, login and id were read and match one entry. */
export function isTrustedAuthor(trust, author) {
	const listed = listedAccount(trust, author);
	return listed !== null && identityKey(listed) === identityKey(author);
}

/** Parse and validate the definitions file text. */
export function parseDefinitions(text) {
	const entries = JSON.parse(text);
	if (!Array.isArray(entries)) throw new Error('labels.json must be a list of labels.');
	const seen = new Set();
	for (const entry of entries) {
		const name = entry?.name;
		if (typeof name !== 'string' || name === '') throw new Error('A label has no name.');
		if (seen.has(name)) throw new Error(`Label ${name} is defined twice.`);
		seen.add(name);
		if (!/^[0-9a-f]{6}$/i.test(String(entry.color))) throw new Error(`${name}: bad color.`);
		if (typeof entry.description !== 'string') throw new Error(`${name}: no description.`);
	}
	return entries;
}

export function loadDefinitions(path = DEFINITIONS_PATH) {
	return parseDefinitions(readFileSync(path, 'utf8'));
}

function facts(issue, definitions, trust) {
	const names = new Set(issue.labels);
	const defined = new Map(definitions.map((entry) => [entry.name, entry]));
	return {
		has: (name) => names.has(name),
		assigned: issue.assigned,
		author: issue.author ?? null,
		acceptance: issue.acceptance ?? null,
		trusted: isTrustedAuthor(trust, issue.author),
		listed: listedAccount(trust, issue.author),
		statuses: STATUSES.filter((name) => names.has(name)),
		executions: [...names].filter((name) => name.startsWith('execution:')),
		unknown: [...names].filter((name) => !defined.has(name)),
		legacy: [...names].filter((name) => defined.get(name)?.legacy),
	};
}

function statusRule(f) {
	if (f.statuses.length < 2) return null;
	if (f.statuses.length === 2 && f.has(IN_PROGRESS) && f.has(TRIAGE)) {
		return `${TRIAGE} left beside the ${IN_PROGRESS} claim: remove ${TRIAGE}`;
	}
	return `${f.statuses.length} status labels (${f.statuses.join(', ')}): keep exactly one`;
}

function executionRule(f) {
	if (f.executions.length > 1) {
		return `several execution profiles (${f.executions.join(', ')}): keep one execution profile`;
	}
	if (f.has(PLANNED) && f.executions.length === 0) return `${PLANNED} without an execution profile`;
	if (f.has(DEFERRED) && f.executions.length > 0) return `${DEFERRED} keeps ${f.executions[0]}`;
	return null;
}

/**
 * Why an issue is outside work the owner has not accepted, or null. `acceptance`
 * (`{ at, editedAt }`) comes from the factory gateway's one-issue read, which `gh` does not give:
 * `check` and `dispatch` make that read for each open outside issue carrying the label
 * (`dateAcceptances`), so they judge as `cell-register` does (#4343). An edit to the title or
 * body after the label, or a label that cannot be dated, voids the acceptance. Without it (a
 * proposed label set) the label alone counts.
 */
function outsideReason(f) {
	if (f.trusted) return null;
	let who = 'an author that cannot be read';
	if (f.author && f.author.id === null) {
		who = `account ${f.author.kind} ${f.author.login}, whose id or type cannot be read`;
	} else if (f.author && f.listed) {
		who = `account ${describe(f.author)}, which the trusted-author list names ${f.listed.kind} ${f.listed.login}: a renamed account is trusted again once the list names its new login`;
	} else if (f.author) {
		who = `outside account ${f.author.kind} ${f.author.login}`;
	}
	if (!f.has(ACCEPTED)) return `from ${who} without ${ACCEPTED}, which only the owner adds`;
	const a = f.acceptance;
	if (a !== null && !(typeof a.at === 'string' && a.at && !(a.editedAt && a.editedAt >= a.at))) {
		return `from ${who}, edited after ${ACCEPTED} or with an acceptance that cannot be dated: the owner adds it again after reading the edit`;
	}
	return null;
}

function authorRule(f) {
	const status = [PLANNED, IN_PROGRESS].find(f.has);
	if (status === undefined) return null;
	const reason = outsideReason(f);
	return reason === null ? null : `${status} ${reason}`;
}

const RULES = [
	(f) => f.unknown.map((name) => `${name} is not defined in .github/labels.json`),
	(f) => f.legacy.map((name) => `legacy label ${name}: re-evaluate and replace it`),
	statusRule,
	(f) => f.has(P0) && f.has(P1) && `both ${P0} and ${P1}`,
	(f) => f.has(P0) && !f.assigned && `${P0} unassigned`,
	(f) => f.has('risk:high') && f.has('risk:medium') && 'both risk:high and risk:medium',
	executionRule,
	(f) => f.has(EXPERT) && !f.assigned && `${EXPERT} unassigned`,
	(f) => NEEDS_OWNER.filter((name) => f.has(name) && !f.assigned).map((n) => `${n} unassigned`),
	(f) => f.has(PLANNED) && NOT_PLANNABLE.filter(f.has).map((name) => `${PLANNED} with ${name}`),
	authorRule,
];

/**
 * The rules one issue breaks. `trust` is `loadTrustedAuthors()`'s answer and is required: an
 * issue whose `author` (an `authorIdentity`) is missing or not on it is outside. Only
 * `check --labels` without `--author` passes `judgeAuthor: false`, for a label set proposed
 * before the issue exists; `check` and `dispatch` judge the author GitHub reports.
 * @param {{ labels: string[], assigned: boolean, author?: { kind: string, login: string } | null }} issue
 * @param {{ keys: Set<string> }} trust
 */
export function issueViolations(issue, definitions, trust, { judgeAuthor = true } = {}) {
	if (!(trust?.keys instanceof Set))
		throw new TypeError('issueViolations needs the trusted authors');
	const f = facts(issue, definitions, trust);
	const rules = judgeAuthor ? RULES : RULES.filter((rule) => rule !== authorRule);
	return rules.flatMap((rule) => rule(f) || []);
}

/** True when triage still has to classify the issue. */
export function isUntriaged(labels) {
	const statuses = STATUSES.filter((name) => labels.includes(name));
	return statuses.length === 0 || (statuses.length === 1 && statuses[0] === TRIAGE);
}

/** True for a deferred issue the owner has since accepted: triage classifies it again. */
export function isAcceptedDeferral(labels) {
	return labels.includes(DEFERRED) && labels.includes(ACCEPTED);
}

/**
 * The major windows file as written, or null when it is missing or not JSON: then every
 * `breaking` issue is held, as the release check closes every window.
 */
export function loadWindows(path = WINDOWS_PATH) {
	try {
		const windows = JSON.parse(readFileSync(path, 'utf8'));
		return isRecord(windows) ? windows : null;
	} catch {
		return null;
	}
}

/**
 * Why a `breaking` issue waits, or null once its unit's window is open. The unit is the one whose
 * next-major epic is the issue's parent. The window's own rules (its gap, its major) are the
 * release check's, which keeps an invalid window off main; here an `open` naming that epic opens.
 * @param {{ parent?: number | null }} issue
 */
export function breakingHold(issue, windows) {
	if (!windows) return `${BREAKING}: ${WINDOWS_FILE} cannot be read, so every breaking issue waits`;
	const units = isRecord(windows.units) ? windows.units : {};
	const found = Object.entries(units).filter(
		([, entry]) => isRecord(entry) && positiveInteger(entry.epic) && entry.epic === issue.parent
	);
	if (found.length === 0)
		return `${BREAKING}: file it under its unit's next-major epic (units.<unit>.epic in ${WINDOWS_FILE})`;
	if (found.length > 1)
		return `${BREAKING}: #${issue.parent} is the next-major epic of ${found.map(([unit]) => unit).join(' and ')}; ${WINDOWS_FILE} must name one`;
	const [[unit, entry]] = found;
	const window = entry.open;
	if (isRecord(window) && window.epic === entry.epic && positiveInteger(window.major)) return null;
	const last = realDay(isRecord(entry.lastMajor) ? entry.lastMajor.date : null);
	const gap = gapDays(windows.minimumGapDays) ? windows.minimumGapDays : GAP_FLOOR_DAYS;
	const from = last === null ? null : new Date(last + gap * DAY_MS).toISOString().slice(0, 10);
	return `${BREAKING}: ${unit}'s major window is closed; ${from ? `it may open from ${from}` : "opening it is the owner's decision"}`;
}

function priorityRank(labels) {
	if (labels.includes(P0)) return 0;
	if (labels.includes(P1)) return 1;
	return 2;
}

// Offline only. The trusted adapter supplies the verified #220 opening and the
// independently established local route, coverage, clock and mandatory head.
// Never take these from issue text or a command flag. See test_factory_order.py.
function compareOpening(ready, context) {
	const unknown = (reason) => ({
		state: 'unknown',
		reason,
		order: null,
		localOrder: null,
		excluded: [],
	});
	const exact = (value, keys) =>
		value &&
		typeof value === 'object' &&
		!Array.isArray(value) &&
		Object.keys(value).length === keys.length &&
		keys.every((k) => Object.hasOwn(value, k));
	const positive = (v) => Number.isSafeInteger(v) && v > 0;
	const key = (v) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/%-]{0,511}$/.test(v);
	const validRoute = (v) =>
		typeof v.repo === 'string' &&
		/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/.test(v.repo) &&
		key(v.lane) &&
		key(v.run);
	const { opening: s, route, now, covered, mandatoryHead: head } = context ?? {};
	if (
		!exact(context, ['opening', 'route', 'now', 'covered', 'mandatoryHead']) ||
		(head !== null && !positive(head)) ||
		!exact(route, ['repo', 'lane', 'run']) ||
		!validRoute(route) ||
		!positive(now) ||
		!exact(s, ['observedAt', 'validUntil', 'complete', 'fillFailure', 'candidates']) ||
		!positive(s.observedAt) ||
		!positive(s.validUntil) ||
		typeof s.complete !== 'boolean' ||
		typeof s.fillFailure !== 'boolean' ||
		!Array.isArray(s.candidates)
	)
		return unknown('invalid opening');
	for (const c of s.candidates) {
		if (
			!exact(c, [
				'repo',
				'lane',
				'run',
				'issue',
				'action',
				'revision',
				'outcome',
				'status',
				'unblocks',
				'readySince',
			]) ||
			!validRoute(c) ||
			!key(c.action) ||
			!key(c.revision) ||
			!positive(c.issue) ||
			!positive(c.readySince) ||
			!Number.isSafeInteger(c.unblocks) ||
			c.unblocks < 0 ||
			!['product', 'restore', 'factory'].includes(c.outcome) ||
			!['eligible', 'held', 'covered', 'incompatible', 'behind-head'].includes(c.status)
		)
			return unknown('invalid opening');
	}
	if (!s.complete || now < s.observedAt || now >= s.validUntil)
		return unknown('incomplete or stale opening');
	if (!Array.isArray(covered) || !covered.every(positive))
		return unknown('assignment coverage unavailable');
	const local = (c) => c.repo === route.repo && c.lane === route.lane && c.run === route.run;
	const seen = new Set(),
		numbers = new Set(),
		eligible = [],
		excluded = [];
	for (const c of s.candidates) {
		const id = JSON.stringify([c.repo, c.lane, c.run, c.issue]);
		if (seen.has(id) || c.readySince > s.observedAt)
			return unknown('duplicate or future candidate');
		seen.add(id);
		if (local(c)) numbers.add(c.issue);
		if (c.repo === route.repo) {
			if (c.status === 'eligible' && !ready.includes(c.issue))
				return unknown('local eligibility disagrees');
			if (covered.includes(c.issue) !== (c.status === 'covered'))
				return unknown('assignment coverage disagrees');
		}
		if (c.status === 'eligible') eligible.push({ ...c });
		else excluded.push({ ...c });
	}
	if (!ready.every((n) => numbers.has(n))) return unknown('missing local candidate');
	const tier = (c) =>
		c.outcome === 'product' ? 2 : s.fillFailure && c.outcome === 'restore' ? 0 : 1;
	eligible.sort(
		(a, b) =>
			tier(a) - tier(b) ||
			(a.outcome === 'product' ? 0 : b.unblocks - a.unblocks || a.readySince - b.readySince)
	);
	const localOrder = eligible.filter(local).map((c) => c.issue);
	let reason = null;
	if (head !== null && (head !== ready[0] || head !== localOrder[0]))
		reason = 'mandatory head differs';
	else if (!eligible.length) reason = 'no eligible candidate';
	else if (!local(eligible[0])) reason = 'another route ranks first';
	return { state: reason ? 'held' : 'verified', reason, order: eligible, localOrder, excluded };
}

/**
 * The issues a cell may take, in dispatch order, and why each other planned issue is held back.
 * @param {{ number: number, labels: string[], assigned: boolean, createdAt: string, parent?: number | null }[]} issues
 * @param {Set<number>} withOpenPr issue numbers an open PR would close
 * @param {{ keys: Set<string> }} trust the trusted authors, as `issueViolations` takes them
 * @param {object | null} windows scripts/release/major-windows.json as `loadWindows` reads it
 */
export function dispatchOrder(
	issues,
	definitions,
	withOpenPr,
	trust,
	windows = null,
	context = undefined
) {
	const dispatchable = [];
	const held = [];
	for (const issue of issues) {
		if (!issue.labels.includes(PLANNED)) continue;
		const reasons = [];
		if (issue.labels.includes(EXPERT)) reasons.push(`${EXPERT}: the owner's lane`);
		else if (issue.assigned) reasons.push("assigned: the owner's lane");
		if (issue.labels.includes(IN_PROGRESS)) reasons.push('claimed');
		if (withOpenPr.has(issue.number)) reasons.push('an open PR would close it');
		const problems = issueViolations(issue, definitions, trust);
		if (problems.length > 0) reasons.push(`breaks a rule: ${problems.join('; ')}`);
		if (issue.labels.includes(BREAKING)) {
			const hold = breakingHold(issue, windows);
			if (hold) reasons.push(hold);
		}
		if (reasons.length > 0) held.push({ number: issue.number, reasons });
		else dispatchable.push(issue);
	}
	dispatchable.sort(
		(a, b) =>
			priorityRank(a.labels) - priorityRank(b.labels) ||
			a.createdAt.localeCompare(b.createdAt) ||
			a.number - b.number
	);
	if (context === undefined) return { dispatchable, held };
	return {
		dispatchable,
		held,
		comparison: compareOpening(
			dispatchable.map((i) => i.number),
			context
		),
	};
}

/** Differences between the definitions and the repository's labels. */
export function labelDifferences(definitions, live) {
	const liveByName = new Map(live.map((label) => [label.name, label]));
	const fileNames = new Set(definitions.map((entry) => entry.name));
	const missing = definitions.filter((entry) => !liveByName.has(entry.name));
	const extra = live.filter((label) => !fileNames.has(label.name)).map((label) => label.name);
	const changed = [];
	for (const entry of definitions) {
		const label = liveByName.get(entry.name);
		if (!label) continue;
		if (label.color.toLowerCase() !== String(entry.color).toLowerCase()) {
			changed.push(`${entry.name}: color ${entry.color} in the file, ${label.color} in GitHub`);
		}
		if ((label.description ?? '') !== entry.description) {
			changed.push(`${entry.name}: description differs from GitHub ("${label.description}")`);
		}
	}
	return { missing, extra, changed };
}

function defaultGh(args) {
	return execFileSync('gh', args, {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		timeout: 60_000,
	});
}

const FIELDS = 'number,title,state,labels,assignees,createdAt,author,url,parent';

/**
 * The parent's number when it is an issue of the same repository, else null: a parent's number
 * alone would match another repository's epic of the same number. The gateway's issue-get names
 * such a parent `owner/name#N`, which the factory reads as none too.
 */
function localParent(raw) {
	const repository = (url) =>
		typeof url === 'string' ? url.replace(/\/issues\/\d+$/, '').toLowerCase() : null;
	const own = repository(raw.url);
	return Number.isInteger(raw.parent?.number) && own && repository(raw.parent.url) === own
		? raw.parent.number
		: null;
}

function toIssue(raw) {
	return {
		number: raw.number,
		title: raw.title,
		state: raw.state,
		labels: (raw.labels ?? []).map((label) => label.name),
		assigned: (raw.assignees ?? []).length > 0,
		createdAt: raw.createdAt ?? '',
		author: authorIdentity(raw.author),
		parent: localParent(raw),
		repo: issueRepository(raw.url),
	};
}

/** No date: the acceptance does not count, as when the gateway gives none. */
const UNDATED = Object.freeze({ at: null, editedAt: null });

/**
 * Date the acceptance on each open outside issue carrying `intake:accepted`, through the
 * gateway's `issue-get`, which reads the label's history (#4343). The read's labels replace the
 * listed ones, so a label taken off since the list is judged as it now is. A read that fails
 * leaves the acceptance undated, so the issue is held rather than dispatched on the label alone.
 */
async function dateAcceptances(ctx, issues) {
	const dated = [];
	for (const issue of issues) {
		if (
			issue.state !== 'OPEN' ||
			!issue.labels.includes(ACCEPTED) ||
			isTrustedAuthor(ctx.trust, issue.author)
		) {
			dated.push(issue);
			continue;
		}
		try {
			const read = await ctx.gatewayIssue(issue.number, issue.repo);
			if (read?.number !== issue.number) {
				// Worded as the plugin's gateway port words it.
				throw new Error(`issue-get for issue ${issue.number} answered for ${read?.number}`);
			}
			if (!Array.isArray(read.labels)) throw new Error('issue-get gave no labels');
			const labels = read.labels.map((label) => (typeof label === 'string' ? label : label?.name));
			const acceptance = labels.includes(ACCEPTED) ? (read.accepted ?? UNDATED) : null;
			dated.push({ ...issue, labels, acceptance });
		} catch (cause) {
			const why = cause instanceof Error ? cause.message : String(cause);
			ctx.error(
				`issue-labels: #${issue.number}'s ${ACCEPTED} could not be dated through the factory gateway (${why}); it is held`
			);
			// Kept for JSON output, as cell-register's issue-check gives it as undatedReads.
			ctx.undated.push({ number: issue.number, reason: `the gateway's dated read failed: ${why}` });
			dated.push({ ...issue, acceptance: UNDATED });
		}
	}
	return dated;
}

/** `owner/name` from an issue's github.com URL, or null: the repository the list read it from. */
export function issueRepository(url) {
	const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/\d+$/.exec(url ?? '');
	return match ? match[1] : null;
}

/**
 * The gateway's one-issue read, on the route `scripts/issue-claim.mjs` uses, of the repository
 * the issue's own URL names, so it reads the very issue the list read listed, whatever `GH_REPO`
 * or gh's default say. Imported only here, so `check --labels` runs where this file is copied
 * alone.
 */
export async function defaultGatewayIssue(number, repo, call = null) {
	if (!repo) throw new Error('the listed issue names no github.com repository');
	const callGateway = call ?? (await import('./issue-claim.mjs')).callGateway;
	const result = await callGateway('issue-get', { repo, number });
	if (!result?.success) {
		const error = result?.error ?? {};
		throw new Error([error.code, error.message].filter(Boolean).join(': ') || 'no answer');
	}
	return result.data;
}

async function readIssues(ctx, numbers = []) {
	return dateAcceptances(ctx, listIssues(ctx, numbers));
}

function listIssues(ctx, numbers) {
	if (numbers.length > 0) {
		const rows = numbers.map((n) => {
			const row = JSON.parse(ctx.gh(['issue', 'view', n, '--json', FIELDS]));
			// A read of another issue would be checked, and dated, in this one's place (#4343).
			if (!Number.isInteger(row.number) || row.number !== Number(n))
				throw new Error(`gh read #${row.number} for #${n}`);
			return row;
		});
		return withAuthors(ctx, rows).map(toIssue);
	}
	const rows = JSON.parse(
		ctx.gh(['issue', 'list', '--state', 'open', '--limit', String(ISSUE_LIMIT), '--json', FIELDS])
	);
	if (rows.length >= ISSUE_LIMIT) {
		throw new Error(`gh returned ${rows.length} issues, the read limit; the list may be cut short`);
	}
	return withAuthors(ctx, rows).map(toIssue);
}

const AUTHOR_BATCH = 100;
const ISSUE_URL = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)$/;
const AUTHOR_FIELDS = '__typename login ... on User { databaseId } ... on Bot { databaseId }';

/**
 * The rows with each author replaced by GraphQL's, which carries the actor type and the numeric
 * id `gh --json author` leaves out (#4168). GraphQL spells a bot's login without `[bot]`, so it
 * is added back as REST spells it. An author GraphQL did not give, or a row whose URL names no
 * issue, is left with no author, which reads as outside; a failed read throws.
 */
function withAuthors(ctx, rows) {
	const byRepository = new Map();
	for (const row of rows) {
		const found = ISSUE_URL.exec(row.url ?? '');
		if (!found) continue;
		const key = `${found[1]}/${found[2]}`;
		if (!byRepository.has(key)) byRepository.set(key, []);
		byRepository.get(key).push(Number(found[3]));
	}
	const authors = new Map();
	for (const [repository, numbers] of byRepository) {
		const [owner, name] = repository.split('/');
		for (let start = 0; start < numbers.length; start += AUTHOR_BATCH) {
			const batch = numbers.slice(start, start + AUTHOR_BATCH);
			const fields = batch
				.map((n) => `i${n}: issue(number: ${n}) { author { ${AUTHOR_FIELDS} } }`)
				.join(' ');
			const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`;
			const data = JSON.parse(
				ctx.gh([
					'api',
					'graphql',
					'-f',
					`query=${query}`,
					'-f',
					`owner=${owner}`,
					'-f',
					`name=${name}`,
				])
			);
			const found = data?.data?.repository ?? {};
			for (const n of batch) authors.set(`${repository}#${n}`, restAuthor(found[`i${n}`]?.author));
		}
	}
	return rows.map((row) => {
		const found = ISSUE_URL.exec(row.url ?? '');
		const key = found ? `${found[1]}/${found[2]}#${found[3]}` : null;
		return { ...row, author: key === null ? null : (authors.get(key) ?? null) };
	});
}

/** A GraphQL actor with its login spelt as REST spells it, or null. */
function restAuthor(actor) {
	if (typeof actor !== 'object' || actor === null || typeof actor.login !== 'string') return null;
	const bot = actor.__typename === 'Bot' && !actor.login.endsWith('[bot]');
	return { ...actor, login: bot ? `${actor.login}[bot]` : actor.login };
}

/**
 * The `--author` login with the id and type `gh api users/<login>` gives, or the login alone
 * (which the list never trusts) when that read fails. An App's `app/<slug>` is read as
 * `<slug>[bot]`.
 */
function readAuthor(ctx, login) {
	const identity = loginIdentity(login);
	if (identity === null) return null;
	const rest = identity.kind === 'app' ? `${identity.login}[bot]` : identity.login;
	let found;
	try {
		found = JSON.parse(ctx.gh(['api', `users/${rest}`]));
	} catch {
		return identity;
	}
	const spelt = typeof found?.login === 'string' ? found.login : rest;
	return authorIdentity({ login: spelt, id: found?.id, type: found?.type }) ?? null;
}

function readOpenPrIssues(ctx) {
	const rows = JSON.parse(
		ctx.gh([
			'pr',
			'list',
			'--state',
			'open',
			'--limit',
			String(ISSUE_LIMIT),
			'--json',
			'number,closingIssuesReferences',
		])
	);
	if (rows.length >= ISSUE_LIMIT) {
		throw new Error(`gh returned ${rows.length} PRs, the read limit; the list may be cut short`);
	}
	return new Set(rows.flatMap((pr) => (pr.closingIssuesReferences ?? []).map((ref) => ref.number)));
}

/**
 * Why issues are held without the owner having to act, for JSON output, as the plugin's
 * issue-check gives it: the acceptances that could not be dated, and why every author reads as
 * outside.
 */
function holdContext(ctx) {
	const undated = [...ctx.undated].sort((a, b) => a.number - b.number);
	return {
		...(undated.length > 0 ? { undatedReads: undated } : {}),
		...(ctx.trust.problem ? { trustedAuthors: { problem: ctx.trust.problem } } : {}),
	};
}

function report(ctx, issues, json) {
	const results = issues.map((issue) => ({
		number: issue.number,
		title: issue.title,
		untriaged: issue.state === 'OPEN' && isUntriaged(issue.labels),
		// Outside work counts only once its acceptance stands, as dispatch judges it (#4343).
		accepted:
			issue.state === 'OPEN' &&
			isAcceptedDeferral(issue.labels) &&
			outsideReason(facts(issue, ctx.definitions, ctx.trust)) === null,
		problems: issue.state === 'OPEN' ? issueViolations(issue, ctx.definitions, ctx.trust) : [],
	}));
	const failing = results.filter((result) => result.problems.length > 0);
	const untriaged = results.filter((result) => result.untriaged).map((result) => result.number);
	const accepted = results.filter((result) => result.accepted).map((result) => result.number);
	if (json) {
		const out = { checked: results.length, untriaged, accepted, violations: failing };
		ctx.log(JSON.stringify({ ...out, ...holdContext(ctx) }, null, 2));
	} else {
		for (const result of failing) {
			ctx.log(`#${result.number} ${result.title}`);
			for (const problem of result.problems) ctx.log(`  - ${problem}`);
		}
		if (untriaged.length > 0) ctx.log(`Untriaged: ${untriaged.map((n) => `#${n}`).join(', ')}`);
		if (accepted.length > 0) {
			ctx.log(`Deferred, then accepted, to classify: ${accepted.map((n) => `#${n}`).join(', ')}`);
		}
		ctx.log(
			`Checked ${results.length} issue(s): ${failing.length} with violations, ${untriaged.length} untriaged.`
		);
	}
	return failing.length > 0 ? EXIT_FAIL : 0;
}

async function runCheck(ctx, values, positionals) {
	if (values.labels !== undefined) {
		const proposed = values.labels
			.split(',')
			.map((name) => name.trim())
			.filter(Boolean);
		// With --author the author is judged as check judges it; an unreadable one is outside.
		const judgeAuthor = values.author !== undefined;
		const author = judgeAuthor ? readAuthor(ctx, values.author) : null;
		const problems = issueViolations(
			{ labels: proposed, assigned: Boolean(values.assigned), author },
			ctx.definitions,
			ctx.trust,
			{ judgeAuthor }
		);
		// A label set about to be written must leave the issue triaged.
		if (isUntriaged(proposed)) problems.push('no status label other than status:triage');
		for (const problem of problems) ctx.log(`- ${problem}`);
		if (problems.length === 0) ctx.log('Label set satisfies the triage rules.');
		return problems.length > 0 ? EXIT_FAIL : 0;
	}
	const numbers = positionals.map((value) => value.replace(/^#/, ''));
	const bad = numbers.find((value) => !/^[1-9]\d*$/.test(value));
	if (bad !== undefined) {
		ctx.error(`Not an issue number: ${bad}`);
		return EXIT_ERROR;
	}
	return report(ctx, await readIssues(ctx, numbers), values.json);
}

async function runDispatch(ctx, values) {
	const issues = await readIssues(ctx);
	const { dispatchable, held } = dispatchOrder(
		issues,
		ctx.definitions,
		readOpenPrIssues(ctx),
		ctx.trust,
		ctx.windows()
	);
	if (values.json) {
		const rows = dispatchable.map(({ number, title, labels }) => ({ number, title, labels }));
		ctx.log(JSON.stringify({ dispatchable: rows, held, ...holdContext(ctx) }, null, 2));
		return 0;
	}
	for (const issue of dispatchable) {
		const profile = issue.labels.find((name) => name.startsWith('execution:')) ?? '';
		ctx.log(`#${issue.number} ${profile.replace('execution:', '')}  ${issue.title}`);
	}
	for (const { number, reasons } of held) ctx.log(`held #${number}: ${reasons.join('; ')}`);
	ctx.log(`${dispatchable.length} dispatchable, ${held.length} planned but held.`);
	return 0;
}

function runLabels(ctx, values) {
	const live = JSON.parse(
		ctx.gh(['label', 'list', '--limit', '1000', '--json', 'name,color,description'])
	);
	const { missing, extra, changed } = labelDifferences(ctx.definitions, live);
	let remaining = extra.length + changed.length;
	for (const { name, color, description, legacy } of missing) {
		if (!legacy && values['create-missing']) {
			ctx.gh(['label', 'create', name, '--color', color, '--description', description]);
			ctx.log(`created ${name}`);
			continue;
		}
		// A retired label is never recreated; its absence means the file entry should go.
		ctx.log(
			legacy ? `legacy ${name} is gone from GitHub: remove it` : `missing from GitHub: ${name}`
		);
		remaining++;
	}
	for (const name of extra) ctx.log(`not in .github/labels.json: ${name}`);
	for (const line of changed) ctx.log(line);
	if (remaining === 0) ctx.log('GitHub labels match .github/labels.json.');
	return remaining > 0 ? EXIT_FAIL : 0;
}

const OPTIONS = {
	json: { type: 'boolean' },
	labels: { type: 'string' },
	assigned: { type: 'boolean' },
	author: { type: 'string' },
	'create-missing': { type: 'boolean' },
};

/**
 * Run the CLI. GitHub calls go through `deps.gh`, and the gateway's one-issue read through
 * `deps.gatewayIssue`, so tests supply fakes. Resolves to the process exit code.
 */
export async function run(argv, deps = {}) {
	const ctx = {
		gh: deps.gh ?? defaultGh,
		gatewayIssue: deps.gatewayIssue ?? defaultGatewayIssue,
		log: deps.log ?? console.log,
		error: deps.error ?? console.error,
		// The accepted outside issues whose acceptance the gateway could not date.
		undated: [],
		// Read only by dispatch; a test passes null for a file that cannot be read.
		windows: () => ('windows' in deps ? deps.windows : loadWindows()),
	};
	try {
		const { values, positionals } = parseArgs({
			args: argv,
			options: OPTIONS,
			allowPositionals: true,
		});
		const [command, ...rest] = positionals;
		ctx.definitions = deps.definitions ?? loadDefinitions();
		ctx.trust = deps.trust ?? loadTrustedAuthors();
		const judged =
			command !== 'labels' && !(values.labels !== undefined && values.author === undefined);
		if (ctx.trust.problem && judged) {
			ctx.error(`issue-labels: ${ctx.trust.problem}; every author reads as outside`);
		}
		if (command === 'check') return await runCheck(ctx, values, rest);
		if (command === 'dispatch' && rest.length === 0) return await runDispatch(ctx, values);
		if (command === 'labels' && rest.length === 0) return runLabels(ctx, values);
		ctx.error(
			'Usage: issue-labels.mjs check [<n>...] [--json] [--labels <a,b> [--assigned] [--author <login>]]'
		);
		ctx.error('       issue-labels.mjs dispatch [--json]');
		ctx.error('       issue-labels.mjs labels [--create-missing]');
		return EXIT_ERROR;
	} catch (cause) {
		ctx.error(`issue-labels: ${cause instanceof Error ? cause.message : String(cause)}`);
		return EXIT_ERROR;
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	process.exitCode = await run(process.argv.slice(2));
}
