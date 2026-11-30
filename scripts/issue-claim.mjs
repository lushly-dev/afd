#!/usr/bin/env node

/**
 * Claim AFD issues before working on them, so no two sessions (or a session and a factory
 * cell) take the same one.
 *
 * Usage:
 *   node scripts/issue-claim.mjs check <n>... [--json]
 *   node scripts/issue-claim.mjs claim <n>... [--hours 24] [--branch <name>] [--machine <alias>]
 *   node scripts/issue-claim.mjs release <n>... [--reason <text>] [--force] [--closed-only]
 *   node scripts/issue-claim.mjs stale [--json]
 *
 * Every agent works through one GitHub account, so an assignee cannot say which session holds
 * an issue. A claim is the `status:in-progress` label plus a claim comment in the software
 * factory's own format (botcore_factory/claims.py: a `botcore-factory:claim` marker naming the
 * branch, the machine and when the lease runs out; extra keys record the session and the
 * status the claim replaced). A session's claim and a factory cell's are therefore one lock:
 * `cell-register` refuses an issue a session holds, and this script reports one a cell holds.
 * Change the format in both places.
 *
 * The repository is public, so a claim names neither the machine nor the session outright. The
 * machine goes by `--machine` or `FACTORY_MACHINE_ALIAS` when the operator set one (published as
 * given), else by the random alias kept in `~/.config/factory/machine-alias`, written by the
 * first claim on the machine; botcore_factory/claims.py's `machine_alias` shares the file, so a
 * cell names the machine alike. The session goes by `s-` and 12 hex digits of the SHA-256 of its
 * id, which the same session derives again to know its own claim.
 * Claims written before that carry the raw values and still read as their session's.
 *
 * An issue is held while it carries the label and its claim's lease has not run out, or the
 * claim's branch has an open PR. When several branches hold live claims, the earliest standing
 * one holds the issue: a branch keeps its place from its first live claim, and its latest one
 * gives the lease reported. The label with no claim comment (set by hand) is held by an
 * unknown holder until the issue has been quiet for the lease length. An open PR that would
 * close the issue holds it too. A claim by the same branch or session is the caller's own:
 * claiming it again renews the lease, on the current branch.
 *
 * `claim` takes several issues all or nothing: if any is held by someone else it claims none,
 * and a failed write puts back what the call claimed. It labels first (the factory refuses a
 * labelled issue), then comments, then reads back: if another branch's claim is the earliest
 * live one it releases its own. The factory does not read back, so a cell that
 * read the issue before the label landed can still claim beside it; that window is a single
 * GitHub write. On a closed issue, `release` ends standing claims and removes the claim label.
 * With `--closed-only`, it skips open issues. Otherwise, on an open issue it ends the caller's
 * claims and restores the status the claim replaced (else `status:planned` with an execution
 * profile, `status:triage` without), unless another branch's live claim still stands: the
 * label is then that holder's and stays. A caller whose claim does not hold the issue takes
 * back its own claim only; ending the holder's needs `--force`. `stale` lists claimed issues
 * whose holder has gone quiet.
 *
 * Exit codes: 0 done (free, the caller's own, or nothing to do); 3 held by someone else;
 * 1 usage or a failed gh call. Without a working `gh` login it says so and exits 1: a
 * claim that could not be checked is not a free issue.
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const IN_PROGRESS = 'status:in-progress';
const PLANNED = 'status:planned';
const TRIAGE = 'status:triage';
export const EXIT_HELD = 3;
const EXIT_ERROR = 1;
const DEFAULT_HOURS = 24; // the factory's claims.leaseHours default
const HOUR = 3_600_000;
const COMMANDS = ['check', 'claim', 'release', 'stale'];

// ---------- the claim format, shared with botcore_factory/claims.py ----------

const MARKER = /<!--\s*botcore-factory:(claim|release)\s+(\{.*?\})\s*-->/s;
const SAFE = /^[\w.:@/+-]{1,128}$/;

/** Python's json.dumps(sort_keys=True), so a claim reads the same whichever side wrote it. */
function pyJson(data) {
	const keys = Object.keys(data)
		.filter((k) => data[k] !== undefined)
		.sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}: ${JSON.stringify(data[k])}`).join(', ')}}`;
}

/** `status` is the label the claim replaced, so a release can put it back. */
export function claimBody(me, leaseUntil, status) {
	const marker = pyJson({
		branch: me.branch,
		machine: me.machine,
		leaseUntil,
		session: me.session,
		status: status ?? undefined,
	});
	return (
		`<!-- botcore-factory:claim ${marker} -->\n` +
		`Claimed by session \`${me.session}\` for branch \`${me.branch}\` on \`${me.machine}\`; ` +
		`the lease runs until ${leaseUntil}.`
	);
}

export function releaseBody(branch, reason) {
	const target = branch ? `\`${branch}\`` : 'all claims';
	return `<!-- botcore-factory:release ${pyJson({ branch })} -->\nReleased ${target}: ${reason}`;
}

/** Claim and release events, in posted order. Marker fields are untrusted: plain values only. */
function events(comments) {
	const out = [];
	comments.forEach((comment, index) => {
		const match = MARKER.exec(comment.body ?? '');
		if (!match) return;
		let data;
		try {
			data = JSON.parse(match[2]);
		} catch {
			return;
		}
		if (!data || typeof data !== 'object') return;
		const kind = match[1];
		if (kind === 'release') {
			if (data.branch === undefined || (typeof data.branch === 'string' && SAFE.test(data.branch)))
				out.push({ kind, branch: data.branch, index });
			return;
		}
		const { branch, machine, leaseUntil, session, status } = data;
		if (![branch, machine].every((v) => typeof v === 'string' && SAFE.test(v))) return;
		if (!Number.isFinite(Date.parse(leaseUntil))) return;
		out.push({
			kind,
			branch,
			machine,
			leaseUntil,
			session: typeof session === 'string' && SAFE.test(session) ? session : undefined,
			status:
				typeof status === 'string' && /^status:[a-z-]{1,40}$/.test(status) && status !== IN_PROGRESS
					? status
					: undefined,
			index,
			postedAt: comment.createdAt,
		});
	});
	return out;
}

/** Claims still standing, oldest first: a release ends its branch's claims (or all, unnamed). */
export function standingClaims(comments) {
	const standing = [];
	for (const event of events(comments)) {
		if (event.kind === 'claim') standing.push(event);
		else
			for (let i = standing.length - 1; i >= 0; i--)
				if (event.branch === undefined || standing[i].branch === event.branch)
					standing.splice(i, 1);
	}
	return standing;
}

const mineOf = (claim, me) =>
	Boolean(me) &&
	(claim.branch === me.branch ||
		(claim.session !== undefined &&
			(claim.session === me.session || claim.session === me.legacySession)));
const describe = (c) =>
	`${c.session ? `session ${c.session}, ` : ''}branch ${c.branch} on ${c.machine}, lease until ${c.leaseUntil}`;

/** An open PR that would close the issue, as the factory's dispatch counts it. */
const closes = (pr, number) =>
	(pr.closingIssuesReferences ?? []).some((ref) => ref.number === number);

/** A claim holds while its lease runs, or while its branch has an open PR. */
const liveIn = (prs, now) => (claim) =>
	Date.parse(claim.leaseUntil) > now || prs.some((pr) => pr.headRefName === claim.branch);

/**
 * The claim that holds, among standing claims oldest first: the branch with the earliest live
 * claim keeps its place, and its latest live claim gives the lease and machine, so a renewal
 * shows the current expiry (as botcore_factory/claims.py reads). Undefined when none is live.
 */
function holderOf(claims, live) {
	const first = claims.find(live);
	return first && claims.findLast((c) => c.branch === first.branch && live(c));
}

/** Whether `holder`'s branch holds for the caller: any of its live claims is the caller's. */
const heldBy = (claims, holder, live, me) =>
	claims.some((c) => c.branch === holder.branch && live(c) && mineOf(c, me));

/**
 * Who holds an issue. `issue` is gh's {number, state, labels, comments, updatedAt}; `prs` the
 * repository's open PRs {number, headRefName, closingIssuesReferences}.
 */
export function evaluate({ issue, prs, me, now, hours = DEFAULT_HOURS }) {
	if (issue.state === 'CLOSED') return { state: 'closed' };
	const hasLabel = issue.labels.some((l) => l.name === IN_PROGRESS);
	const branchPr = (branch) => prs.find((pr) => pr.headRefName === branch);
	const live = liveIn(prs, now);
	const claims = hasLabel ? standingClaims(issue.comments ?? []) : [];
	const holder = holderOf(claims, live);
	if (holder) {
		return {
			state: heldBy(claims, holder, live, me) ? 'mine' : 'held',
			holder,
			pr: branchPr(holder.branch)?.number,
		};
	}
	const namingPr = prs.find((pr) => pr.headRefName !== me?.branch && closes(pr, issue.number));
	if (namingPr) return { state: 'held', pr: namingPr.number, by: 'pr' };
	if (claims.length) return { state: 'stale', holder: claims.at(-1) };
	if (hasLabel) {
		const quiet = now - Date.parse(issue.updatedAt) > hours * HOUR;
		return { state: quiet ? 'stale' : 'held', by: 'label' };
	}
	return { state: 'free' };
}

export function sentence(number, e) {
	switch (e.state) {
		case 'closed':
			return `#${number}: closed, nothing to claim`;
		case 'free':
			return `#${number}: free`;
		case 'mine':
			return `#${number}: yours (${describe(e.holder)})`;
		case 'stale':
			return `#${number}: stale claim (${e.holder ? describe(e.holder) : `${IN_PROGRESS} with no claim comment, quiet`}): free to take`;
		default:
			if (e.by === 'pr') return `#${number}: held by open PR #${e.pr}`;
			if (e.by === 'label')
				return `#${number}: held by an unknown holder (${IN_PROGRESS} with no claim comment)`;
			return `#${number}: held by ${describe(e.holder)}${e.pr ? `, open PR #${e.pr}` : ''}`;
	}
}

// ---------- I/O ----------

function defaultGh(args) {
	return execFileSync('gh', args, {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		timeout: 60_000,
	});
}

function defaultGit(args) {
	// A hook's GIT_DIR or GIT_INDEX_FILE would point git at another checkout.
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))
	);
	return execFileSync('git', args, {
		encoding: 'utf8',
		env,
		stdio: ['ignore', 'pipe', 'ignore'],
		timeout: 30_000,
	}).trim();
}

const clean = (v) =>
	String(v ?? '')
		.replace(/[^\w.:@/+-]/g, '-')
		.slice(0, 128) || 'unknown';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
// Also a valid ref name (botcore_factory/claims.py's _ALIAS): no "/", ":", "..", or ".lock" end.
const ALIAS = /^(?!.*\.\.)(?!.*\.lock$)[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Where this user's machine alias is kept (botcore_factory/claims.py's `alias_file`). */
export const aliasFile = () => join(homedir(), '.config', 'factory', 'machine-alias');

function readAlias(path) {
	try {
		return readFileSync(path, 'utf8');
	} catch {
		return undefined;
	}
}

/**
 * The name a claim gives this machine, never derived from its host name: the operator's alias
 * when it is a plain ASCII name (written to `path` too, so every process on the machine agrees),
 * else the one kept in `path`, else a new random one written
 * there first (botcore_factory/claims.py's `machine_alias`, which shares the file).
 */
export function machineAlias(chosen, path) {
	const kept = readAlias(path)?.trim();
	const alias = chosen?.trim();
	if (alias && ALIAS.test(alias)) {
		// Kept in the file too, so a process started without the variable goes by it as well.
		if (kept !== alias) {
			try {
				if (kept && ALIAS.test(kept)) rememberAlias(path, kept);
				replaceAlias(path, alias);
			} catch {
				// This process still goes by the choice.
			}
		}
		return alias;
	}
	if (kept && ALIAS.test(kept)) return kept;
	try {
		return storeAlias(path, `host-${randomBytes(4).toString('hex')}`);
	} catch (cause) {
		throw new Error(
			`Could not keep this machine's claim alias in ${path} (${cause.message}). Set ` +
				'FACTORY_MACHINE_ALIAS to the name its claim comments should use.'
		);
	}
}

/**
 * Keep an alias this machine is leaving in `<path>.previous`: it still answers to it until
 * `lane-host-probe` moves its record and FACTORY_LANE_HOST (botcore_factory/claims.py's
 * `previous_aliases`).
 */
function rememberAlias(path, alias) {
	const previous = `${path}.previous`;
	const known = (readAlias(previous) ?? '')
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => ALIAS.test(line));
	if (!known.includes(alias)) writeWhole(previous, [...known, alias]);
}

function replaceAlias(path, alias) {
	writeWhole(path, [alias]);
}

/** Write `lines` as the file whole, by rename, so no reader sees it half-written. */
function writeWhole(path, lines) {
	mkdirSync(dirname(path), { recursive: true });
	const draft = join(dirname(path), `.${basename(path)}.${randomBytes(4).toString('hex')}`);
	writeFileSync(draft, lines.map((line) => `${line}\n`).join(''));
	try {
		renameSync(draft, path);
	} finally {
		rmSync(draft, { force: true });
	}
}

/**
 * Publish `alias` as the file whole, so no reader sees it half-written, and return what the
 * file holds after: a writer that got there first keeps its alias.
 */
function storeAlias(path, alias) {
	mkdirSync(dirname(path), { recursive: true });
	const draft = join(dirname(path), `.${basename(path)}.${randomBytes(4).toString('hex')}`);
	writeFileSync(draft, `${alias}\n`);
	try {
		try {
			linkSync(draft, path);
		} catch (cause) {
			if (cause.code !== 'EEXIST') throw cause;
			const existing = readAlias(path)?.trim();
			if (existing && ALIAS.test(existing)) return existing;
			renameSync(draft, path); // Not a plain name: replaced whole.
		}
	} finally {
		rmSync(draft, { force: true });
	}
	const held = readAlias(path)?.trim();
	return held && ALIAS.test(held) ? held : alias;
}

/** The session's id as a claim publishes it. */
export const sessionTag = (id) => `s-${sha256(String(id)).slice(0, 12)}`;

/** The caller: branch from git, machine alias from the host, session from the harness. */
export function identity(flags, { env, git, aliasPath }) {
	let branch = flags.branch;
	if (!branch) {
		try {
			branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
		} catch {
			branch = 'unknown';
		}
	}
	const session =
		flags.session ??
		env.T3CODE_THREAD_ID ??
		env.CLAUDE_CODE_SESSION_ID ??
		env.CODEX_THREAD_ID ??
		`local:${branch}`;
	let machine;
	// legacySession: a claim written before sessions were hashed carries the raw id. The machine
	// is read only when a claim is written, so `check` and `release` leave no alias file.
	return {
		branch: clean(branch),
		get machine() {
			machine ??= clean(flags.machine ?? machineAlias(env.FACTORY_MACHINE_ALIAS, aliasPath));
			return machine;
		},
		session: sessionTag(session),
		legacySession: clean(session),
	};
}

function makeContext(deps, flags) {
	const gh = deps.gh ?? defaultGh;
	const repo = flags.repo ? ['--repo', flags.repo] : [];
	let prs;
	return {
		gh,
		log: deps.log ?? console.log,
		error: deps.error ?? console.error,
		now: deps.now ?? (() => Date.now()),
		hours: Number(flags.hours ?? DEFAULT_HOURS),
		me: identity(flags, {
			env: deps.env ?? process.env,
			git: deps.git ?? defaultGit,
			aliasPath: deps.aliasFile ?? aliasFile(),
		}),
		issue: (n) =>
			JSON.parse(
				gh([
					'issue',
					'view',
					String(n),
					...repo,
					'--json',
					'number,title,state,labels,comments,updatedAt',
				])
			),
		prs: () =>
			(prs ??= JSON.parse(
				gh([
					'pr',
					'list',
					...repo,
					'--state',
					'open',
					'--limit',
					'300',
					'--json',
					'number,headRefName,closingIssuesReferences',
				])
			)),
		list: () =>
			JSON.parse(
				gh([
					'issue',
					'list',
					...repo,
					'--state',
					'open',
					'--label',
					IN_PROGRESS,
					'--limit',
					'300',
					'--json',
					'number,title',
				])
			),
		edit: (n, add, remove) =>
			gh([
				'issue',
				'edit',
				String(n),
				...repo,
				...(add ? ['--add-label', add] : []),
				...(remove.length ? ['--remove-label', remove.join(',')] : []),
			]),
		comment: (n, body) => gh(['issue', 'comment', String(n), ...repo, '--body', body]),
	};
}

const evaluateNumber = (ctx, n, issue = ctx.issue(n)) => {
	return {
		issue,
		e: evaluate({ issue, prs: ctx.prs(), me: ctx.me, now: ctx.now(), hours: ctx.hours }),
	};
};

// ---------- commands ----------

function runCheck(ctx, numbers, flags) {
	const rows = numbers.map((n) => ({ number: n, ...evaluateNumber(ctx, n).e }));
	if (flags.json) ctx.log(JSON.stringify(rows, null, 2));
	else for (const r of rows) ctx.log(sentence(r.number, r));
	return rows.some((r) => r.state === 'held') ? EXIT_HELD : 0;
}

function runClaim(ctx, numbers) {
	const checked = numbers.map((n) => ({ n, ...evaluateNumber(ctx, n) }));
	const held = checked.filter((c) => c.e.state === 'held');
	if (held.length) {
		for (const c of held) ctx.log(sentence(c.n, c.e));
		ctx.log(
			`Claimed none of ${numbers.map((n) => `#${n}`).join(' ')}: take other work, or ask the holder.`
		);
		return EXIT_HELD;
	}
	const leaseUntil = new Date(ctx.now() + ctx.hours * HOUR).toISOString().replace(/\.\d+Z$/, 'Z');
	const all = numbers.map((x) => `#${x}`).join(' ');
	const made = []; // claims this call made, for undoing; a renewal is left as it was
	let step = null;
	try {
		for (const { n, issue, e } of checked) {
			if (e.state === 'closed') {
				ctx.log(sentence(n, e));
				continue;
			}
			const statuses = issue.labels
				.map((l) => l.name)
				.filter((x) => x.startsWith('status:') && x !== IN_PROGRESS);
			// Taking over a stale claim carries forward the status the latest one saved. An older
			// claim's is not read: a claim saved with none (the factory's) replaced planned.
			const status =
				(e.state === 'mine' && e.holder.status) ||
				statuses[0] ||
				(e.state === 'stale' && e.holder?.status) ||
				null;
			step = { n, status, renewal: e.state === 'mine', commented: false };
			// Label first: the factory refuses any labelled issue, so a cell stops seeing it as
			// free before the claim comment lands.
			ctx.edit(n, IN_PROGRESS, statuses);
			ctx.comment(n, claimBody(ctx.me, leaseUntil, status));
			step.commented = true;
			// The earliest live standing claim holds, as `evaluate` reads it. Another branch's there
			// was posted first, or took the issue after this caller's lease ran out; a later one
			// backs off on its own read. A renewal beside a later rival keeps its place.
			const standing = standingClaims(ctx.issue(n).comments ?? []);
			const live = liveIn(ctx.prs(), ctx.now());
			const first = holderOf(standing, live);
			if (first && !heldBy(standing, first, live, ctx.me)) {
				// The label stays: it is the winner's now.
				ctx.comment(n, releaseBody(ctx.me.branch, `lost the claim to ${first.branch}`));
				step = null;
				ctx.log(`#${n}: ${describe(first)} holds it.`);
				undo(ctx, made, 'a claim in the same set was lost');
				ctx.log(`Claimed none of ${all}.`);
				return EXIT_HELD;
			}
			if (!step.renewal) made.push(step);
			step = null;
			ctx.log(
				`#${n}: ${e.state === 'mine' ? 'renewed' : 'claimed'} for ${ctx.me.branch} until ${leaseUntil}`
			);
		}
	} catch (cause) {
		const left = undo(
			ctx,
			step && !step.renewal ? [...made, step] : made,
			'claiming the set failed'
		);
		const detail = String(cause?.stderr || cause?.message || cause).trim();
		throw new Error(
			`${detail}\nClaimed none of ${all}${left.length ? `; could not put back ${left.join(', ')}: release them by hand` : ''}.`
		);
	}
	return 0;
}

/** Another caller's live claim on the issue: while one stands, the label is that holder's. */
function heldBeside(ctx, issue, released = new Set()) {
	const others = standingClaims(issue.comments ?? []).filter(
		(c) => !released.has(c.branch) && !mineOf(c, ctx.me)
	);
	return holderOf(others, liveIn(ctx.prs(), ctx.now()));
}

/** Put back claims this call made; returns the issues it could not. */
function undo(ctx, steps, reason) {
	const left = [];
	for (const s of steps) {
		try {
			if (s.commented) ctx.comment(s.n, releaseBody(ctx.me.branch, reason));
			if (!heldBeside(ctx, ctx.issue(s.n))) ctx.edit(s.n, s.status ?? PLANNED, [IN_PROGRESS]);
		} catch {
			left.push(`#${s.n}`);
		}
	}
	return left;
}

/**
 * End the caller's claims and those of `also`. The issue goes back to the status the claim
 * replaced (else planned with an execution profile, or triage) unless another live claim still
 * stands, which is returned: the label is then that holder's and stays.
 */
function release(ctx, n, reason, issue, also = []) {
	const standing = standingClaims(issue.comments ?? []);
	const own = standing.filter((c) => mineOf(c, ctx.me));
	const branches = new Set([ctx.me.branch, ...own.map((c) => c.branch), ...also]);
	const beside = heldBeside(ctx, issue, branches);
	if (!beside) {
		// The latest status saved by a claim this ends: the caller's own, or the holder's when
		// another session ends that holder's claim.
		const ended = standing.filter((c) => branches.has(c.branch));
		const profiled = issue.labels.some((l) => l.name.startsWith('execution:'));
		const status = ended.findLast((c) => c.status)?.status ?? (profiled ? PLANNED : TRIAGE);
		ctx.edit(n, status, [IN_PROGRESS]);
	}
	for (const branch of branches) ctx.comment(n, releaseBody(branch, reason));
	return beside;
}

function runRelease(ctx, numbers, flags) {
	const reason = String(flags.reason ?? 'released')
		.replace(/[`\p{Cc}]/gu, "'")
		.slice(0, 300);
	let refused = false;
	for (const n of numbers) {
		const issue = ctx.issue(n);
		if (issue.state === 'CLOSED') {
			if (issue.labels.some((label) => label.name === IN_PROGRESS)) {
				// End old leases before removing the label, or reclaiming after reopen revives them.
				if (standingClaims(issue.comments).length)
					ctx.comment(n, releaseBody(undefined, 'issue closed'));
				ctx.edit(n, null, [IN_PROGRESS]);
				ctx.log(`#${n}: closed, removed ${IN_PROGRESS}`);
			} else {
				ctx.log(`#${n}: closed, nothing to release`);
			}
			continue;
		}
		if (flags['closed-only']) {
			ctx.log(`#${n}: open, skipping closed-issue cleanup`);
			continue;
		}
		const { e } = evaluateNumber(ctx, n, issue);
		if (e.state === 'held' && !flags.force) {
			const own = new Set(
				standingClaims(issue.comments ?? [])
					.filter((c) => mineOf(c, ctx.me))
					.map((c) => c.branch)
			);
			if (!own.size) {
				ctx.log(
					`${sentence(n, e)}. Not released: pass --force to take another holder's claim away.`
				);
				refused = true;
				continue;
			}
			// A claim that does not hold the issue is the caller's to take back; the label and
			// the issue stay with the holder.
			for (const branch of own) ctx.comment(n, releaseBody(branch, reason));
			ctx.log(`${sentence(n, e)}. Released your own claim (${reason}); the holder's stands.`);
			continue;
		}
		if (e.state === 'free' && !issue.labels.some((l) => l.name === IN_PROGRESS)) {
			ctx.log(`#${n}: not claimed, nothing to release`);
			continue;
		}
		const holder = e.holder && !mineOf(e.holder, ctx.me) ? e.holder.branch : null;
		const beside = release(ctx, n, reason, issue, holder ? [holder] : []);
		ctx.log(
			beside
				? `#${n}: released (${reason}); still held by ${describe(beside)}`
				: `#${n}: released (${reason})`
		);
	}
	return refused ? EXIT_HELD : 0;
}

function runStale(ctx, flags) {
	const rows = [];
	for (const { number, title } of ctx.list()) {
		const { e } = evaluateNumber(ctx, number);
		if (e.state === 'stale') rows.push({ number, title, holder: e.holder ?? null });
	}
	if (flags.json) ctx.log(JSON.stringify(rows, null, 2));
	else if (!rows.length) ctx.log(`No stale ${IN_PROGRESS} claims.`);
	else
		for (const r of rows)
			ctx.log(
				`#${r.number} ${String(r.title).replace(/\p{Cc}/gu, ' ')}: ${r.holder ? describe(r.holder) : 'no claim comment'}`
			);
	return 0;
}

// ---------- CLI ----------

export function parseArgs(argv) {
	const positionals = [];
	const flags = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (!arg.startsWith('--')) {
			positionals.push(arg);
			continue;
		}
		const eq = arg.indexOf('=');
		const key = arg.slice(2, eq < 0 ? undefined : eq);
		if (eq >= 0) flags[key] = arg.slice(eq + 1);
		else if (key === 'json' || key === 'force' || key === 'closed-only') flags[key] = true;
		else flags[key] = argv[++i];
	}
	return { positionals, flags };
}

/** Run the CLI; every side effect goes through `deps`, so tests pass a fake gh. Returns the exit code. */
export function run(argv, deps = {}) {
	const { positionals, flags } = parseArgs(argv);
	const [command, ...rest] = positionals;
	const error = deps.error ?? console.error;
	if (!COMMANDS.includes(command ?? '')) {
		error(
			'Usage: issue-claim.mjs <check|claim|release|stale> [<issue>...] [--hours 24] [--reason text] [--force] [--closed-only] [--json]'
		);
		return EXIT_ERROR;
	}
	const numbers = rest.map((v) => Number.parseInt(String(v).replace(/^#/, ''), 10));
	if (command !== 'stale' && (!numbers.length || numbers.some((n) => !(n > 0)))) {
		error(`${command} needs one or more issue numbers.`);
		return EXIT_ERROR;
	}
	if (!(Number(flags.hours ?? DEFAULT_HOURS) > 0)) {
		error('--hours must be a positive number.');
		return EXIT_ERROR;
	}
	try {
		const ctx = makeContext(deps, flags);
		if (command === 'check') return runCheck(ctx, numbers, flags);
		if (command === 'claim') return runClaim(ctx, numbers);
		if (command === 'release') return runRelease(ctx, numbers, flags);
		return runStale(ctx, flags);
	} catch (cause) {
		const detail = String(cause?.stderr || cause?.message || cause).trim();
		error(`issue-claim: ${detail}`);
		if (/auth|login|token/i.test(detail))
			error('Run `gh auth status`: a claim that could not be checked is not a free issue.');
		return EXIT_ERROR;
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	process.exitCode = run(process.argv.slice(2));
}
