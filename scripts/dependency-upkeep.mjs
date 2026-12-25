#!/usr/bin/env node
/**
 * Dependabot policy for AFD (#5111): which update merges unattended, and the Wednesday upkeep.
 *
 * Run by `.github/workflows/dependency-upkeep.yml` (reusable) from its two thin callers, always
 * from the base branch's copy of this file and never with a pull request's code checked out:
 *
 *   node scripts/dependency-upkeep.mjs auto-merge   one pull request (PR_NUMBER): is it routine?
 *     Writes `eligible`, `head-sha`, `auto-merge` and `reason` to GITHUB_OUTPUT. The workflow, not
 *     this script, enables or disables auto-merge, so the merge queue and `ci-ok` stay the gate.
 *   node scripts/dependency-upkeep.mjs weekly       every open Dependabot pull request:
 *     asks `@dependabot recreate` once per conflicted head, closes a pull request a newer one
 *     demonstrably covers, and keeps one workflow-owned "Dependency upkeep" report issue.
 *
 * Routine means: a same-repository `dependabot/<ecosystem>/` branch, every commit by
 * `dependabot[bot]` and verified, the head the event named, and every updated dependency a
 * patch or minor update by Dependabot's label *and* by caret semver (in 0.x the leftmost
 * non-zero part must hold, so 0.61 → 0.101 is major whatever the label says). A dependency with
 * no update type (a Docker digest) is unknown. Anything not routine stays with a reviewer.
 *
 * The report counts each open pull request once when `ci-ok` on its current head has failed for
 * at least FAILING_HOURS, timed from the first failure on that head (never from the pull
 * request's age), or when an update held for review (major, mixed, unknown, or refused by the auto-merge rule) has waited
 * REVIEW_HOURS since it opened without an approval, or when a routine one has been green for
 * UNQUEUED_HOURS and is still open. It is closed at zero only after a complete
 * read; a partial read updates it and closes nothing.
 *
 * Uses only GitHub's REST API (githubApi) and GITHUB_TOKEN. Pure functions are exported for the tests.
 */
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEPENDABOT = 'dependabot[bot]';
export const WORKFLOW_BOT = 'github-actions[bot]';
export const ECOSYSTEMS = new Set(['npm_and_yarn', 'uv', 'cargo', 'github_actions', 'docker']);
export const REQUIRED_CHECK = 'ci-ok';
export const FAILING_HOURS = 72;
export const REVIEW_HOURS = 168;
export const UNQUEUED_HOURS = 72;
export const REPORT_MARKER = '<!-- dependency-upkeep-report-v1 -->';
export const REPORT_LABELS = ['type:chore', 'area:ci', 'status:planned', 'execution:integrative'];
export const RECREATE_COMMAND = '@dependabot recreate';
const FAILED = new Set(['failure', 'timed_out', 'startup_failure', 'action_required']);
const PASSED = new Set(['success', 'neutral', 'skipped']);
const HOUR = 3_600_000;

export const recreateMarker = (sha) => `<!-- dependency-upkeep-recreate: ${sha} -->`;
export const reportTitle = (count) => `Dependency upkeep: ${count} PRs need a fix`;

const unquote = (value) => value.trim().replace(/^(['"])(.*)\1$/, '$2');

/**
 * The dependencies a Dependabot commit message updates: the `updated-dependencies` YAML block
 * Dependabot appends, with each `from` read from the message's prose or table.
 */
export function parseUpdate(message = '') {
	const text = message.replaceAll('\r\n', '\n');
	const start = text.indexOf('\nupdated-dependencies:\n');
	if (start < 0) return [];
	const end = text.indexOf('\n...', start);
	const block = text.slice(start + 1, end < 0 ? undefined : end).split('\n');
	const deps = [];
	for (const line of block.slice(1)) {
		const item = line.match(/^- ([\w-]+):\s*(.*)$/);
		const field = line.match(/^ {2}([\w-]+):\s*(.*)$/);
		if (item) deps.push({ [item[1]]: unquote(item[2]) });
		else if (field && deps.length) deps.at(-1)[field[1]] = unquote(field[2]);
	}
	const literal = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	return deps
		.filter((d) => d['dependency-name'])
		.map((d) => {
			const name = d['dependency-name'];
			const n = literal(name);
			const found =
				text.match(new RegExp(`Updates \`${n}\` from (\\S+) to (\\S+?)\\.?\\n`)) ??
				text.match(new RegExp(`Bumps \\[${n}\\]\\([^)]*\\) from (\\S+) to (\\S+?)\\.?(?:\\n|$)`)) ??
				text.match(
					new RegExp(`Bumps ${n} from \`?([^\\s\`]+)\`? to \`?([^\\s\`]+?)\`?\\.?(?:\\n|$)`)
				) ??
				text.match(new RegExp(`\\| \\[${n}\\]\\([^)]*\\) \\| \`([^\`]+)\` \\| \`([^\`]+)\` \\|`));
			return {
				name,
				from: found?.[1] ?? null,
				to: d['dependency-version'] ?? (found ? found[2] : null),
				updateType: d['update-type'] ?? null,
				group: d['dependency-group'] ?? null,
			};
		});
}

/**
 * `[major, minor, patch]` of a release version (a leading `v` and `+build` dropped), or null. A
 * pre-release (`-rc.1`) is null too, so every comparison with one is held for a reviewer.
 */
export function parseVersion(version) {
	const m = String(version ?? '').match(/^v?(\d+)\.(\d+)(?:\.(\d+))?(?:\+[\w.-]+)?$/);
	return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null;
}

export function compareVersions(a, b) {
	const x = parseVersion(a);
	const y = parseVersion(b);
	if (!x || !y) return null;
	for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
	return 0;
}

/** Whether `to` satisfies `^from`: forward, with the leftmost non-zero part unchanged. */
export function caretCompatible(from, to) {
	const x = parseVersion(from);
	const y = parseVersion(to);
	if (!x || !y || compareVersions(from, to) > 0) return false;
	const lead = x.findIndex((part) => part !== 0);
	if (lead < 0) return compareVersions(from, to) === 0;
	return x.slice(0, lead + 1).every((part, i) => part === y[i]);
}

/** One dependency: `routine`, `major` or `unknown`. */
export function classifyMember(dep) {
	if (dep.updateType === 'version-update:semver-major') return 'major';
	if (
		dep.updateType !== 'version-update:semver-minor' &&
		dep.updateType !== 'version-update:semver-patch'
	)
		return 'unknown';
	if (!parseVersion(dep.from) || !parseVersion(dep.to)) return 'unknown';
	return caretCompatible(dep.from, dep.to) ? 'routine' : 'major';
}

/** The whole update: one class when every member shares it, `mixed` otherwise, `unknown` when empty. */
export function classifyUpdate(deps) {
	if (!deps.length) return 'unknown';
	const classes = new Set(deps.map(classifyMember));
	return classes.size === 1 ? [...classes][0] : 'mixed';
}

export const ecosystemOf = (branch = '') => branch.match(/^dependabot\/([^/]+)\//)?.[1] ?? null;

/** The files each ecosystem's update may change; any other file makes the update unknown. */
export const DEPENDENCY_FILES = {
	npm_and_yarn: /(?:^|\/)(?:package\.json|pnpm-lock\.yaml)$/,
	cargo: /(?:^|\/)Cargo\.(?:toml|lock)$/,
	uv: /(?:^|\/)(?:pyproject\.toml|uv\.lock)$/,
	github_actions: /^\.github\/(?:workflows\/[^/]+|actions\/.+\/action)\.ya?ml$/,
	docker: /(?:^|\/)(?:Containerfile|Dockerfile)[^/]*$/,
};
const LOCKFILE = /(?:^|\/)(?:Cargo\.lock|uv\.lock|pnpm-lock\.yaml)$/;

/**
 * Every package version a lockfile diff moves, transitive ones included, which Dependabot's
 * metadata leaves out (#5048 and #5050 moved r-efi 6.0.0 → 7.2.0 under a minor-patch group).
 *
 * Package entries: Cargo.lock and uv.lock list `name = "…"` then `version = "…"`, and
 * pnpm-lock.yaml keys each package as `name@version` two spaces in. Each side of the diff keeps
 * its own current package, so a `+version` is never credited to a name only the old side has.
 *
 * References: a consumer can move between copies already in the lockfile with no entry added or
 * removed. Each reference is paired by its consumer (the package or importer it sits under, on
 * its own side) and its dependency: Cargo.lock's `"name version"` lines, uv.lock's
 * `{ name = "…", version = "…" }`, pnpm's `name: version` snapshot lines and its importers'
 * `version:` under a dependency key. A reference only one side has (a dependency gained or
 * dropped) points at a copy the entries account for.
 *
 * Within one name (or one consumer's dependency), every version removed and not added back needs
 * a caret-compatible successor among those added, and every version added and not removed a
 * caret-compatible predecessor; otherwise it is a member to hold: major when the other side has a
 * version, unknown (`from` or `to` null) when it has none.
 */
export function lockfileMembers(file) {
	const entries = { '-': new Map(), '+': new Map() };
	const refs = { '-': new Map(), '+': new Map() };
	const put = (map, key, version) => map.set(key, new Set([...(map.get(key) ?? []), version]));
	const blank = () => ({ '-': null, '+': null });
	let pkg = blank();
	let consumer = blank();
	let depKey = blank();
	for (const line of (file.patch ?? '').split('\n')) {
		if (line.startsWith('@@')) {
			pkg = blank();
			consumer = blank();
			depKey = blank();
			continue;
		}
		const sign = line[0] === '-' || line[0] === '+' ? line[0] : ' ';
		const sides = sign === ' ' ? ['-', '+'] : [sign];
		const body = line.slice(1);
		const set = (state, value) => {
			for (const side of sides) state[side] = value;
		};
		const toml = body.match(/^name = "([^"]+)"$/);
		if (toml) set(pkg, toml[1]);
		const top = body.match(/^ {2}(\S.*?):$/);
		if (top) set(consumer, top[1]);
		const dep = body.match(/^ {6}'?(@?[^:'\s]+)'?:$/);
		if (dep) set(depKey, dep[1]);
		if (sign === ' ') continue;
		const version = body.match(/^version = "([^"]+)"$/);
		if (version && pkg[sign]) put(entries[sign], pkg[sign], version[1]);
		const key = body.match(/^ {2}'?(@?[^@'\s]+)@(\d[^('\s:]*)/);
		if (key) put(entries[sign], key[1], key[2]);
		const ref =
			body.match(/^ "([^" ]+) (\d[^"]*)",?$/) ??
			body.match(/\{ name = "([^"]+)", version = "([^"]+)"/) ??
			body.match(/^ {6}'?(@?[^:'\s]+)'?: '?(\d[^\s('"]*)/);
		const owner = pkg[sign] ?? consumer[sign];
		if (ref) put(refs[sign], `${owner}\u0000${ref[1]}`, ref[2]);
		const pinned = body.match(/^ {8}version: '?(\d[^\s('"]*)/);
		if (pinned && depKey[sign])
			put(refs[sign], `${consumer[sign]}\u0000${depKey[sign]}`, pinned[1]);
	}
	const members = new Map();
	const add = (name, from, to) =>
		members.set(`${name} ${from} ${to}`, {
			name,
			from,
			to,
			updateType: 'lockfile',
			file: file.filename,
		});
	const moves = (removed, added, name = (key) => key, bothSides = false) => {
		for (const key of new Set([...removed.keys(), ...added.keys()])) {
			const before = [...(removed.get(key) ?? [])];
			const after = [...(added.get(key) ?? [])];
			if (bothSides && (!before.length || !after.length)) continue;
			for (const from of before.filter((v) => !after.includes(v)))
				add(name(key), from, after.find((v) => caretCompatible(from, v)) ?? after[0] ?? null);
			for (const to of after.filter((v) => !before.includes(v)))
				if (!before.some((v) => caretCompatible(v, to))) add(name(key), before[0] ?? null, to);
		}
	};
	moves(entries['-'], entries['+']);
	moves(refs['-'], refs['+'], (key) => key.split('\u0000')[1], true);
	return [...members.values()];
}

/** One lockfile member: `routine` when caret-compatible with what it replaced, `major` when not, `unknown` when new or gone. */
const classifyLockMember = (m) =>
	m.from === null || m.to === null
		? 'unknown'
		: caretCompatible(m.from, m.to)
			? 'routine'
			: 'major';

/**
 * The update's class from its metadata *and* its files: only dependency files of its ecosystem,
 * every lockfile diff readable, and every version a lockfile moves counted as a member.
 */
export function classifyChange({ deps, files, ecosystem }) {
	if (!files?.length) return { classification: 'unknown', reason: 'no changed files were read' };
	const allowed = DEPENDENCY_FILES[ecosystem];
	const other = files.find((f) => !allowed?.test(f.filename));
	if (other)
		return {
			classification: 'unknown',
			reason: `${other.filename} is not a dependency file of ${ecosystem}`,
		};
	const unread = files.find((f) => LOCKFILE.test(f.filename) && !f.patch);
	if (unread)
		return {
			classification: 'unknown',
			reason: `the ${unread.filename} diff is too large to read`,
		};
	const lock = files.filter((f) => LOCKFILE.test(f.filename)).flatMap(lockfileMembers);
	const classes = new Set([...deps.map(classifyMember), ...lock.map(classifyLockMember)]);
	// No metadata: nothing says what Dependabot meant to move, whatever the lockfile shows.
	const classification = !deps.length ? 'unknown' : classes.size === 1 ? [...classes][0] : 'mixed';
	const outside = lock.filter((m) => classifyLockMember(m) !== 'routine');
	const reason = outside.length
		? `the lockfile moves ${outside.map((m) => `${m.name} ${m.from ?? '(new)'} → ${m.to ?? '(removed)'}`).join(', ')}`
		: `${deps.length} listed update(s), ${lock.length} lockfile move(s)`;
	return { classification, reason, lock };
}

/**
 * A commit Dependabot made: authored by it, and committed and signed by GitHub (web-flow) for it.
 * Someone with write access can sign their own commit naming Dependabot as author; that signature
 * attests them, so their commit is not Dependabot's.
 */
export function isDependabotCommit(c) {
	return (
		c?.author?.login === DEPENDABOT &&
		c?.committer?.login === 'web-flow' &&
		c?.commit?.verification?.verified === true
	);
}

/**
 * Whether one pull request may merge unattended. `commits` are the pull request's commits as the
 * REST API lists them, oldest first; the last one's message carries the metadata. `files` are its
 * changed files with their patches.
 */
export function autoMergeDecision({ pr, commits, files, expectedHead }) {
	const no = (reason, extra = {}) => ({
		eligible: false,
		reason,
		headSha: pr?.head?.sha,
		...extra,
	});
	if (!pr) return no('no pull request was read');
	if (pr.user?.login !== DEPENDABOT) return no(`opened by ${pr.user?.login}, not ${DEPENDABOT}`);
	if (pr.state !== 'open' || pr.draft) return no('not an open, ready pull request');
	if (!pr.head?.repo || pr.head.repo.full_name !== pr.base?.repo?.full_name)
		return no('the head branch is not in this repository');
	const ecosystem = ecosystemOf(pr.head.ref);
	if (!ECOSYSTEMS.has(ecosystem))
		return no(`ecosystem ${ecosystem ?? 'unknown'} is not configured`);
	if (expectedHead && pr.head.sha !== expectedHead)
		return no(`the head moved from ${expectedHead} to ${pr.head.sha}`);
	// Dependabot opens one commit; a second, even its own, carries metadata this does not read.
	if (commits?.length !== 1 || commits[0].sha !== pr.head.sha)
		return no('the pull request is not one commit ending at the head');
	const stranger = commits.find((c) => !isDependabotCommit(c));
	if (stranger)
		return no(`commit ${stranger.sha.slice(0, 12)} is not a verified ${DEPENDABOT} commit`);
	const deps = parseUpdate(commits.at(-1).commit?.message);
	const { classification, reason } = classifyChange({ deps, files, ecosystem });
	if (classification !== 'routine')
		return no(`the update is ${classification} (${reason}): a reviewer decides`, {
			classification,
			deps,
		});
	return {
		eligible: true,
		reason: `${reason} in ${ecosystem}`,
		headSha: pr.head.sha,
		classification,
		deps,
	};
}

/**
 * The required check's state on one head from every run of it there (`filter=all`): `missing`,
 * `pending`, or `passing` or `failing` with `since`, the first such result after the last other one.
 */
export function requiredCheckState(runs = []) {
	const done = runs
		.filter((r) => r.name === REQUIRED_CHECK)
		.sort((a, b) => Date.parse(a.started_at ?? 0) - Date.parse(b.started_at ?? 0));
	if (!done.length) return { state: 'missing' };
	const last = done.at(-1);
	if (last.status !== 'completed') return { state: 'pending' };
	const [same, other, state] = PASSED.has(last.conclusion)
		? [PASSED, FAILED, 'passing']
		: [FAILED, PASSED, 'failing'];
	if (!same.has(last.conclusion)) return { state: 'missing', note: `last ${last.conclusion}` };
	let since = last.completed_at;
	for (let i = done.length - 1; i >= 0; i--) {
		const run = done[i];
		if (run.status === 'completed' && same.has(run.conclusion)) since = run.completed_at;
		else if (run.status === 'completed' && other.has(run.conclusion)) break;
	}
	return { state, since };
}

/**
 * The newer open pull request that covers every version `older` moves, listed or transitive, at
 * or past its target, on the same base, in the same ecosystem and the same files; null when none
 * does. A member with no release version to compare (removed, a digest, a pre-release) covers
 * nothing and is covered by nothing.
 */
export function supersededBy(older, all) {
	const members = older.members ?? [];
	if (!older.membersComplete || !members.length || !older.files?.length || !older.baseRef)
		return null;
	if (members.some((m) => !parseVersion(m.to))) return null;
	const newer = all
		.filter((pr) => pr.number > older.number && pr.ecosystem === older.ecosystem)
		.filter((pr) => pr.baseRef === older.baseRef && pr.membersComplete)
		.filter((pr) => older.files.every((file) => pr.files?.includes(file)))
		.filter((pr) =>
			members.every((member) =>
				(pr.members ?? []).some(
					(m) => m.name === member.name && (compareVersions(m.to, member.to) ?? -1) >= 0
				)
			)
		)
		.sort((a, b) => b.number - a.number);
	return newer[0] ?? null;
}

const hoursSince = (iso, now) => (now - Date.parse(iso)) / HOUR;

/** Why one open pull request needs a fix, or null. Each pull request counts once. */
export function needsFix(pr, now) {
	if (pr.check?.state === 'failing' && hoursSince(pr.check.since, now) >= FAILING_HOURS)
		return {
			reason: `\`${REQUIRED_CHECK}\` failing on \`${pr.headSha.slice(0, 12)}\``,
			since: pr.check.since,
			label: 'failing',
		};
	// Held: anything the auto-merge rule refused, a routine update with a hand commit included.
	const held = pr.held ?? pr.classification !== 'routine';
	if (held && !pr.approved && hoursSince(pr.createdAt, now) >= REVIEW_HOURS)
		return {
			reason:
				pr.classification === 'routine'
					? `not armed for auto-merge (${pr.heldReason ?? 'held'}), awaiting review`
					: `${pr.classification} update awaiting review`,
			since: pr.createdAt,
			label: 'review',
		};
	if (!held && pr.check?.state === 'passing' && hoursSince(pr.check.since, now) >= UNQUEUED_HOURS)
		return {
			reason: 'routine, green, still open (#5812)',
			since: pr.check.since,
			label: 'unqueued',
		};
	return null;
}

const day = (iso) => (iso ? iso.slice(0, 10) : 'unknown');

export function buildReport({ rows, missing, errors, complete, now, runUrl }) {
	const lines = [
		REPORT_MARKER,
		'Kept by `.github/workflows/dependency-upkeep-weekly.yml` (#5111). Each open Dependabot pull request is listed once: `ci-ok` failing on its current head for at least 72 hours, an update held for review (major, mixed, unknown, or refused by the auto-merge rule) waiting at least 168 hours, or a routine update green for at least 72 hours and still open. The workflow token cannot put a pull request in the merge queue (#5812), so queue one of that last group by hand unless it is queued already or conflicted.',
		'',
		`- **Read:** ${new Date(now).toISOString()}${runUrl ? ` ([run](${runUrl}))` : ''}`,
		`- **Read complete:** ${complete ? 'yes' : 'no, so this count is a floor and the report stays open'}`,
		'',
	];
	if (rows.length) {
		lines.push('| Pull request | Reason | Since | Days |', '| --- | --- | --- | --- |');
		for (const { pr, fix } of rows)
			lines.push(
				`| #${pr.number} ${pr.title.replaceAll('|', '\\|')} | ${fix.reason} | ${day(fix.since)} | ${(hoursSince(fix.since, now) / 24).toFixed(1)} |`
			);
	} else lines.push('No pull request needs a fix.');
	if (missing.length)
		lines.push(
			'',
			`Not counted, no \`${REQUIRED_CHECK}\` result on the current head: ${missing.map((n) => `#${n}`).join(', ')}.`
		);
	if (errors.length) lines.push('', 'Not read:', ...errors.map((e) => `- ${e}`));
	return lines.join('\n');
}

/** The open report issues this workflow owns, oldest first. */
export function reportIssues(issues) {
	return issues
		.filter(
			(i) => !i.pull_request && i.user?.login === WORKFLOW_BOT && i.body?.includes(REPORT_MARKER)
		)
		.sort((a, b) => a.number - b.number);
}

/**
 * Every write the weekly run makes, from what it read. `prs` are enriched records (see
 * `readPullRequest`); `issues` are the open issues the workflow bot opened.
 */
export function planWeekly({ prs, issues, complete, errors = [], now, runUrl = '', keep = [] }) {
	const closes = [];
	for (const pr of prs) {
		// `keep`: closes the run skipped because a pull request moved after the read.
		const by = keep.includes(pr.number) ? null : supersededBy(pr, prs);
		if (by)
			closes.push({
				number: pr.number,
				headSha: pr.headSha,
				baseRef: pr.baseRef,
				by: by.number,
				byHeadSha: by.headSha,
				body: `Superseded by #${by.number}, which moves ${pr.members
					.map((m) => `\`${m.name}\``)
					.join(
						', '
					)} to the same or a newer version on the same base and in the same files. Closed by the dependency upkeep workflow.`,
			});
	}
	const closed = new Set(closes.map((c) => c.number));
	const open = prs.filter((pr) => !closed.has(pr.number));
	// Recreate rebuilds the branch and drops any commit on it, so only an all-Dependabot head.
	const comments = open
		.filter((pr) => pr.mergeable === false && pr.dependabotOnly === true)
		.filter((pr) => !pr.recreateAsked?.includes(pr.headSha))
		.map((pr) => ({
			number: pr.number,
			body: `${RECREATE_COMMAND}\n\n${recreateMarker(pr.headSha)}`,
		}));
	const rows = open
		.map((pr) => ({ pr, fix: needsFix(pr, now) }))
		.filter((row) => row.fix)
		.sort((a, b) => a.pr.number - b.pr.number);
	const missing = open.filter((pr) => pr.check?.state === 'missing').map((pr) => pr.number);
	const body = buildReport({ rows, missing, errors, complete, now, runUrl });
	const [report, ...duplicates] = reportIssues(issues);
	const title = reportTitle(rows.length);
	let issue;
	if (rows.length || (!complete && report)) {
		if (report) {
			const owned =
				(report.assignees?.length ?? 0) > 0 ||
				report.labels?.some(
					(l) => (l.name ?? l).startsWith('status:') && (l.name ?? l) !== 'status:planned'
				);
			// A family triage already set (type, area, status, execution) is left as triage set it.
			const families = new Set(report.labels?.map((l) => (l.name ?? l).split(':')[0]));
			issue = {
				action: 'update',
				number: report.number,
				title,
				body,
				addLabels: owned ? [] : REPORT_LABELS.filter((l) => !families.has(l.split(':')[0])),
			};
		} else issue = { action: 'create', title, body, labels: REPORT_LABELS };
	} else if (report && complete) issue = { action: 'close', number: report.number, title, body };
	else issue = { action: 'noop' };
	return {
		comments,
		closes,
		issue,
		duplicates: report ? duplicates.map((d) => ({ number: d.number, of: report.number })) : [],
		count: rows.length,
	};
}

// Every write the weekly task may send; the auto-merge task sends none. Reads are any GET under
// the repository. A comment may give Dependabot no command but `@dependabot recreate`; a pull
// request may only be closed; an issue (whose endpoint also takes pull requests) may be edited and
// closed, never reopened. Never a new pull request, a review, an approval or a merge.
const ONLY_RECREATE = (body) =>
	typeof body?.body === 'string' &&
	[...body.body.matchAll(/@dependabot\b\s*(\S*)/gi)].every(([, command]) => command === 'recreate');
const EDIT_ISSUE = (body) =>
	Object.keys(body ?? {}).every((key) =>
		['title', 'body', 'state', 'state_reason'].includes(key)
	) &&
	(body?.state === undefined || body.state === 'closed') &&
	(body?.state_reason === undefined || ['completed', 'not_planned'].includes(body.state_reason));
export const WRITES = [
	['POST', /^\/issues\/\d+\/comments$/, ONLY_RECREATE],
	['PATCH', /^\/pulls\/\d+$/, (body) => JSON.stringify(body) === '{"state":"closed"}'],
	['POST', /^\/issues$/],
	['PATCH', /^\/issues\/\d+$/, EDIT_ISSUE],
	['POST', /^\/issues\/\d+\/labels$/],
];
export const TASK_WRITES = { 'auto-merge': [], weekly: WRITES };

/** Whether the script may send this request; githubApi refuses anything else before it is sent. */
export function allowedRequest(method = 'GET', path = '', body, writes = WRITES) {
	const bare = path.split('?')[0];
	// No dot segments, empty segments or anything URL parsing would turn into one (%2e, \\).
	if (!bare.startsWith('/') || /\.\.|\/\/|[#\s%\\]/.test(bare) || /[#\s\\]/.test(path))
		return false;
	if (method === 'GET') return true;
	// A write's parameters are its body alone.
	if (path.includes('?')) return false;
	let parsed;
	try {
		parsed = body === undefined ? undefined : JSON.parse(body);
	} catch {
		return false;
	}
	return writes.some(
		([m, pattern, bodyOk]) => m === method && pattern.test(bare) && (!bodyOk || bodyOk(parsed))
	);
}

export async function githubApi(repository, token, path, options = {}, writes = WRITES) {
	if (!allowedRequest(options.method, path, options.body, writes))
		throw new Error(
			`refused ${options.method ?? 'GET'} ${path}: not a request this script may send`
		);
	const response = await fetch(`https://api.github.com/repos/${repository}${path}`, {
		...options,
		headers: {
			Accept: 'application/vnd.github+json',
			Authorization: `Bearer ${token}`,
			'X-GitHub-Api-Version': '2022-11-28',
			...(options.body ? { 'Content-Type': 'application/json' } : {}),
		},
	});
	if (!response.ok)
		throw new Error(
			`GitHub API ${options.method ?? 'GET'} ${path} failed (${response.status}): ${await response.text()}`
		);
	return response.status === 204 ? null : response.json();
}

async function pages(api, path, pick = (x) => x) {
	const out = [];
	for (let page = 1; ; page++) {
		const batch = pick(
			await api(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`)
		);
		out.push(...batch);
		if (batch.length < 100) return out;
	}
}

/** Whether the reviews leave an approval standing: each reviewer's last decisive review counts. */
export function approvedBy(reviews) {
	const decisive = new Map();
	for (const r of reviews) {
		if (r.state === 'APPROVED' || r.state === 'CHANGES_REQUESTED')
			decisive.set(r.user?.login, r.state);
		else if (r.state === 'DISMISSED') decisive.delete(r.user?.login);
	}
	const states = [...decisive.values()];
	return states.includes('APPROVED') && !states.includes('CHANGES_REQUESTED');
}

/** One open Dependabot pull request with what the weekly plan reads. Throws on a failed read. */
export async function readPullRequest(
	api,
	listed,
	wait = () => new Promise((r) => setTimeout(r, 3000))
) {
	let pr = await api(`/pulls/${listed.number}`);
	if (pr.mergeable === null) {
		await wait();
		pr = await api(`/pulls/${listed.number}`);
	}
	const headSha = pr.head.sha;
	const [files, commits, runs] = await Promise.all([
		pages(api, `/pulls/${pr.number}/files`),
		pages(api, `/pulls/${pr.number}/commits`),
		pages(
			api,
			`/commits/${headSha}/check-runs?check_name=${REQUIRED_CHECK}&filter=all`,
			(r) => r.check_runs
		),
	]);
	const deps = parseUpdate(commits.at(-1)?.commit?.message);
	const ecosystem = ecosystemOf(pr.head.ref);
	const { classification, lock } = classifyChange({ deps, files, ecosystem });
	const decision = autoMergeDecision({ pr, commits, files });
	const record = {
		number: pr.number,
		title: pr.title,
		headSha,
		baseRef: pr.base?.ref,
		dependabotOnly: commits.length > 0 && commits.every(isDependabotCommit),
		held: !decision.eligible,
		heldReason: decision.reason,
		// Without the lockfile's moves (a diff GitHub omits, a file outside the ecosystem), what it
		// moves is not known, so it is never closed as covered.
		membersComplete: Array.isArray(lock),
		members: [...deps, ...(lock ?? [])],
		createdAt: pr.created_at,
		mergeable: pr.mergeable,
		ecosystem,
		files: files.map((f) => f.filename),
		deps,
		classification,
		check: requiredCheckState(runs),
		approved: false,
		recreateAsked: [],
	};
	if (pr.mergeable === false) {
		const comments = await pages(api, `/issues/${pr.number}/comments`);
		record.recreateAsked = comments
			.filter((c) => c.user?.login === WORKFLOW_BOT)
			.flatMap((c) =>
				[...(c.body ?? '').matchAll(/<!-- dependency-upkeep-recreate: ([0-9a-f]+) -->/g)].map(
					(m) => m[1]
				)
			);
	}
	if (record.held) record.approved = approvedBy(await pages(api, `/pulls/${pr.number}/reviews`));
	return record;
}

function output(env, values) {
	const text = Object.entries(values)
		.map(([k, v]) => `${k}=${String(v).replaceAll('\n', ' ')}`)
		.join('\n');
	if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${text}\n`);
	console.log(text);
}

export async function runAutoMerge(env = process.env, api) {
	const number = Number(env.PR_NUMBER);
	if (!Number.isInteger(number) || number <= 0)
		throw new Error('PR_NUMBER must be a pull request number');
	// Required: without the head the event named, a head pushed after it could be decided on.
	if (!/^[0-9a-f]{40}$/.test(env.HEAD_SHA ?? ''))
		throw new Error('HEAD_SHA must be the 40-character head commit the event named');
	const pr = await api(`/pulls/${number}`);
	const commits = await pages(api, `/pulls/${number}/commits`);
	const files = await pages(api, `/pulls/${number}/files`);
	const decision = autoMergeDecision({
		pr,
		commits,
		files,
		expectedHead: env.HEAD_SHA,
	});
	output(env, {
		eligible: decision.eligible,
		'head-sha': decision.headSha ?? '',
		'auto-merge': pr?.auto_merge ? 'enabled' : 'disabled',
		reason: decision.reason,
	});
	return decision;
}

export async function runWeekly(env = process.env, api, now = Date.now()) {
	const errors = [];
	let complete = true;
	let prs = [];
	try {
		const listed = (await pages(api, '/pulls?state=open')).filter(
			(p) => p.user?.login === DEPENDABOT
		);
		for (const p of listed) {
			try {
				prs.push(await readPullRequest(api, p));
			} catch (error) {
				complete = false;
				errors.push(`#${p.number}: ${error.message.slice(0, 200)}`);
			}
		}
	} catch (error) {
		complete = false;
		prs = [];
		errors.push(`open pull requests: ${error.message.slice(0, 200)}`);
	}
	const issues = await pages(api, `/issues?state=open&creator=${encodeURIComponent(WORKFLOW_BOT)}`);
	const read = { prs, issues, complete, errors, now, runUrl: env.RUN_URL ?? '' };
	let plan = planWeekly(read);
	const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body) });
	const patch = (path, body) => api(path, { method: 'PATCH', body: JSON.stringify(body) });
	const planned = plan.closes;
	for (const c of planned) {
		// Read both again: close only if neither moved since the plan read them.
		const [older, newer] = await Promise.all([api(`/pulls/${c.number}`), api(`/pulls/${c.by}`)]);
		const still =
			older.state === 'open' &&
			newer.state === 'open' &&
			older.head?.sha === c.headSha &&
			newer.head?.sha === c.byHeadSha &&
			older.base?.ref === c.baseRef &&
			newer.base?.ref === c.baseRef;
		if (!still) {
			c.skipped = true;
			continue;
		}
		await post(`/issues/${c.number}/comments`, { body: c.body });
		await patch(`/pulls/${c.number}`, { state: 'closed' });
	}
	// A skipped close leaves its pull request open: plan again so it is reported and checked.
	const keep = planned.filter((c) => c.skipped).map((c) => c.number);
	if (keep.length) plan = { ...planWeekly({ ...read, keep }), closes: planned };
	for (const c of plan.comments) await post(`/issues/${c.number}/comments`, { body: c.body });
	const issue = plan.issue;
	if (issue.action === 'create') {
		const created = await post('/issues', {
			title: issue.title,
			body: issue.body,
			labels: issue.labels,
		});
		issue.number = created.number;
	} else if (issue.action === 'update') {
		await patch(`/issues/${issue.number}`, { title: issue.title, body: issue.body });
		if (issue.addLabels.length)
			await post(`/issues/${issue.number}/labels`, { labels: issue.addLabels });
	} else if (issue.action === 'close') {
		await patch(`/issues/${issue.number}`, {
			title: issue.title,
			body: issue.body,
			state: 'closed',
			state_reason: 'completed',
		});
	}
	for (const d of plan.duplicates) {
		await post(`/issues/${d.number}/comments`, {
			body: `Duplicate of #${d.of}, the dependency upkeep report this workflow keeps.`,
		});
		await patch(`/issues/${d.number}`, { state: 'closed', state_reason: 'not_planned' });
	}
	console.log(
		`recreate asked: ${plan.comments.map((c) => `#${c.number}`).join(', ') || 'none'}; closed: ${plan.closes.map((c) => `#${c.number} (by #${c.by}${c.skipped ? ', skipped: moved' : ''})`).join(', ') || 'none'}; report: ${issue.action}${issue.number ? ` #${issue.number}` : ''}, ${plan.count} need a fix; read ${complete ? 'complete' : 'partial'}`
	);
	if (!complete) process.exitCode = 1;
	return plan;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const env = process.env;
	if (!env.GITHUB_REPOSITORY || !env.GITHUB_TOKEN) {
		console.error('GITHUB_REPOSITORY and GITHUB_TOKEN are required');
		process.exit(2);
	}
	const task = process.argv[2];
	const writes = TASK_WRITES[task] ?? [];
	const api = (path, options) =>
		githubApi(env.GITHUB_REPOSITORY, env.GITHUB_TOKEN, path, options, writes);
	const runner = task === 'auto-merge' ? runAutoMerge : task === 'weekly' ? runWeekly : null;
	if (!runner) {
		console.error('usage: dependency-upkeep.mjs auto-merge|weekly');
		process.exit(2);
	}
	runner(env, api).catch((error) => {
		console.error(error.message);
		process.exitCode = 1;
	});
}
