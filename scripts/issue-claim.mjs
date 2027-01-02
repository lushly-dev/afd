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
 * an issue. A gateway claim is the `status:in-progress` label plus a bot-authored
 * `botcore-factory:claim` marker naming `(branch, machine, leaseUntil)` and optional prior
 * `status` so release restores the replaced disposition. A session's claim and a factory cell's
 * share one lock on the factory gateway: `cell-register` refuses an issue a session holds, and
 * this script reports one a cell holds.
 *
 * Writes (`claim` and `release`) always go through the factory gateway's `issue-claim` and
 * `issue-release` commands on `/session` (defaulting `FACTORY_GATEWAY_ROUTE` to `session` and
 * reading `FACTORY_GATEWAY_TOKEN`, `FACTORY_GATEWAY_TOKEN_FILE`, or, for non-owner routes,
 * `~/.config/factory-gateway/<route>.token`). When the gateway is configured, ownership reads
 * use `issue-get` and `claim-list` alongside read-only `gh pr list` (with `--repo` pinned to
 * the same repository). Missing or unreachable gateway configuration fails closed (exit 1) and
 * never falls back to direct `gh` writes.
 *
 * The repository is public, so a claim names the machine by an alias, never its host name:
 * `--machine` or `FACTORY_MACHINE_ALIAS` when set, else the random alias kept in
 * `~/.config/factory/machine-alias` (shared with `botcore_factory/claims.py`).
 *
 * Limits match the gateway: `--hours` must be in `(0, 168]`, and `claim` takes at most 20 issues.
 *
 * Exit codes: 0 done (free, the caller's own, or nothing to do); 3 held by someone else, or
 * an outside account's issue the owner has not accepted, which the gateway refuses (#4167);
 * 1 usage, unconfigured/unreachable gateway, or a failed read/write call.
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
	closeSync,
	constants as fsConstants,
	fstatSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const IN_PROGRESS = 'status:in-progress';
export const EXIT_HELD = 3;
const EXIT_ERROR = 1;
const DEFAULT_HOURS = 24; // the factory's claims.leaseHours default
const MAX_HOURS = 168; // gateway issue-claim le=168
const MAX_CLAIM_NUMBERS = 20; // gateway issue-claim max_length=20
const DEFAULT_ROUTE = 'session';
const HOUR = 3_600_000;
const COMMANDS = ['check', 'claim', 'release', 'stale'];
const REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/;
const SETUP_DOC = 'docs/operations/factory-gateway.md';
const CALL_TIMEOUT_MS = 60_000;
/**
 * Claims and releases wait longer: behind a burst of slow writes the gateway may take more than
 * a minute to answer one it will still make (#5373). The answer is read back after a timeout.
 */
const CLAIM_TIMEOUT_MS = 150_000;
const SLOW_WRITES = new Set(['issue-claim', 'issue-release']);

/** Gateway refusal codes guaranteed to have written nothing before returning. */
const PRE_WRITE_ERRORS = new Set([
	'ALREADY_CLAIMED',
	'NOT_DISPATCHABLE',
	'ISSUE_CLOSED',
	'NOT_FOUND',
	'MISSING_CONFIG',
	'TOKEN_UNREADABLE',
	'INVALID_CONFIG',
	'UNAUTHORIZED',
	'FORBIDDEN',
	'REPO_NOT_ALLOWED',
	'WRITE_BUDGET_EXCEEDED',
	'VALIDATION_ERROR',
	'SECRET_DETECTED',
]);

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

/**
 * Pure decision helper for `.github/workflows/clear-closed-claim.yml` (which runs off-tailnet
 * with `GITHUB_TOKEN` on `issues: [closed]` events). Returns the exact actions to take.
 */
export function planClosedClaimCleanup(issue) {
	if (String(issue?.state ?? '').toUpperCase() !== 'CLOSED') return { action: 'skip-open' };
	const labels = (issue?.labels ?? []).map((l) => (typeof l === 'string' ? l : l?.name));
	if (!labels.includes(IN_PROGRESS)) return { action: 'noop-closed' };
	const postRelease = standingClaims(issue?.comments ?? []).length > 0;
	return {
		action: 'clear',
		postRelease,
		removeLabel: true,
		...(postRelease ? { releaseBody: releaseBody(undefined, 'issue closed') } : {}),
	};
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

function refRepo(ref) {
	if (typeof ref?.repository === 'string' && ref.repository) return ref.repository.toLowerCase();
	const r = ref?.repository;
	if (r && typeof r === 'object') {
		if (typeof r.nameWithOwner === 'string' && r.nameWithOwner)
			return r.nameWithOwner.toLowerCase();
		const owner = typeof r.owner === 'string' ? r.owner : r.owner?.login;
		if (typeof owner === 'string' && owner && typeof r.name === 'string' && r.name)
			return `${owner}/${r.name}`.toLowerCase();
	}
	if (typeof ref?.url === 'string') {
		const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/\d+/i.exec(ref.url);
		if (m) return m[1].toLowerCase();
	}
	return null;
}

/** An open PR that would close the issue in `repo`, as the factory's dispatch counts it. */
const closes = (pr, number, repo) =>
	(pr.closingIssuesReferences ?? []).some((ref) => {
		if (ref.number !== number) return false;
		if (!repo) return true;
		const target = refRepo(ref);
		return target === null || target === repo.toLowerCase();
	});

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
 * Who holds an issue from raw `gh` reads (offline fallback when the gateway is not configured).
 */
export function evaluate({ issue, prs, me, now, hours = DEFAULT_HOURS, repo }) {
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
	const namingPr = prs.find(
		(pr) => pr.headRefName !== me?.branch && closes(pr, issue.number, repo)
	);
	if (namingPr) return { state: 'held', pr: namingPr.number, by: 'pr' };
	if (claims.length) return { state: 'stale', holder: claims.at(-1) };
	if (hasLabel) {
		const quiet = now - Date.parse(issue.updatedAt) > hours * HOUR;
		return { state: quiet ? 'stale' : 'held', by: 'label' };
	}
	return { state: 'free' };
}

/**
 * Who holds an issue according to the gateway's authoritative `issue-get` payload plus open PRs.
 * Untrusted commenters are ignored by the gateway, and a stripped label never hides a live lease.
 */
export function evaluateGatewayIssue({ issue, prs, me, knownMachine, repo }) {
	if (String(issue.state ?? '').toLowerCase() === 'closed') return { state: 'closed' };
	const labels = issue.labels ?? [];
	const hasLabel = labels.includes(IN_PROGRESS);
	const claim = issue.claim ?? null;
	if (claim?.holder) {
		const holder = {
			branch: claim.holder.branch,
			machine: claim.holder.machine,
			leaseUntil: claim.leaseUntil,
		};
		const branchPr = prs.find((pr) => pr.headRefName === holder.branch);
		if (!claim.stale || branchPr) {
			const isMine =
				Boolean(me) &&
				holder.branch === me.branch &&
				knownMachine !== null &&
				holder.machine === knownMachine;
			return { state: isMine ? 'mine' : 'held', holder, pr: branchPr?.number };
		}
		const namingPr = prs.find(
			(pr) => pr.headRefName !== me?.branch && closes(pr, issue.number, repo)
		);
		if (namingPr) return { state: 'held', pr: namingPr.number, by: 'pr' };
		return { state: 'stale', holder };
	}
	const namingPr = prs.find(
		(pr) => pr.headRefName !== me?.branch && closes(pr, issue.number, repo)
	);
	if (namingPr) return { state: 'held', pr: namingPr.number, by: 'pr' };
	if (hasLabel) return { state: 'stale', by: 'label' };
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

// ---------- factory gateway client (/session) ----------

const isTokenSafe = (value) =>
	typeof value === 'string' &&
	value.length > 0 &&
	[...value].every((ch) => {
		const code = ch.charCodeAt(0);
		return code >= 33 && code < 127;
	});

const expandHome = (rawPath, home = homedir()) => {
	if (rawPath === '~') return home;
	if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) return join(home, rawPath.slice(2));
	return rawPath;
};

const gwError = (code, message, suggestion, details) => ({
	success: false,
	error: details ? { code, message, suggestion, details } : { code, message, suggestion },
});

export function configuredRoute(env = process.env) {
	const rawRoute = (env.FACTORY_GATEWAY_ROUTE ?? '').trim();
	return (rawRoute || DEFAULT_ROUTE).replace(/^\/+|\/+$/g, '');
}

const hasControlChar = (value) =>
	[...value].some((ch) => {
		const code = ch.charCodeAt(0);
		return code < 32 || code === 127;
	});

/**
 * Open a token file non-blockingly and verify it is a regular file before reading, so a FIFO or
 * directory fails closed with `ENOTREG` instead of hanging or throwing a generic read error.
 */
function readRegularTokenFile(filePath) {
	const flags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
	const fd = openSync(filePath, flags);
	try {
		if (!fstatSync(fd).isFile()) {
			throw Object.assign(new Error('not a regular file'), { code: 'ENOTREG' });
		}
		return readFileSync(fd, 'utf8');
	} finally {
		closeSync(fd);
	}
}

/**
 * Resolve factory gateway URL, route (defaulting to `session`), and bearer token from env or,
 * for non-owner routes, `~/.config/factory-gateway/<route>.token`. Fails closed without printing
 * any token.
 */
export function resolveGatewayConfig(
	env = process.env,
	readToken = readRegularTokenFile,
	home = homedir()
) {
	const docHint = ` See ${SETUP_DOC}.`;
	const url = (env.FACTORY_GATEWAY_URL ?? '').trim().replace(/\/+$/, '');
	const route = configuredRoute(env);

	if (
		!route ||
		route === '.' ||
		route === '..' ||
		/[/?#\\\s]/.test(route) ||
		hasControlChar(route)
	) {
		return {
			ok: false,
			result: gwError(
				'INVALID_CONFIG',
				'FACTORY_GATEWAY_ROUTE must be a single path segment',
				`Set FACTORY_GATEWAY_ROUTE to a valid route (for example session, foreman, lane, or owner).${docHint}`
			),
		};
	}

	const allowDefaultFile = route.toLowerCase() !== 'owner' && !route.includes(':');
	let token = (env.FACTORY_GATEWAY_TOKEN ?? '').trim();
	const explicitFile = (env.FACTORY_GATEWAY_TOKEN_FILE ?? '').trim();
	if (!token && explicitFile) {
		try {
			token = readToken(expandHome(explicitFile, home)).trim();
		} catch (error) {
			const kind = error?.code || error?.name || 'ReadError';
			return {
				ok: false,
				result: gwError(
					'TOKEN_UNREADABLE',
					`Could not read FACTORY_GATEWAY_TOKEN_FILE (${kind})`,
					`Check the path and permissions of FACTORY_GATEWAY_TOKEN_FILE, or set FACTORY_GATEWAY_TOKEN.${docHint}`
				),
			};
		}
		if (!token) {
			return {
				ok: false,
				result: gwError(
					'TOKEN_UNREADABLE',
					'FACTORY_GATEWAY_TOKEN_FILE is empty',
					`Write the route token to FACTORY_GATEWAY_TOKEN_FILE, or set FACTORY_GATEWAY_TOKEN.${docHint}`
				),
			};
		}
	} else if (!token && allowDefaultFile) {
		const defaultFile = join(home, '.config', 'factory-gateway', `${route}.token`);
		let foundDefault = false;
		try {
			token = readToken(defaultFile).trim();
			foundDefault = true;
		} catch (error) {
			let missingDefault = error?.code === 'ENOENT';
			if (missingDefault && readToken === readRegularTokenFile) {
				try {
					lstatSync(defaultFile);
					// Entry exists (dangling symlink): fail closed as unreadable rather than missing.
					missingDefault = false;
				} catch (statError) {
					if (statError?.code !== 'ENOENT') missingDefault = false;
				}
			}
			if (!missingDefault) {
				const kind = error?.code || error?.name || 'ReadError';
				return {
					ok: false,
					result: gwError(
						'TOKEN_UNREADABLE',
						`Could not read default token file (${kind})`,
						`Check permissions on ~/.config/factory-gateway/${route}.token, or set FACTORY_GATEWAY_TOKEN_FILE.${docHint}`
					),
				};
			}
		}
		if (foundDefault && !token) {
			return {
				ok: false,
				result: gwError(
					'TOKEN_UNREADABLE',
					`Default token file ~/.config/factory-gateway/${route}.token is empty`,
					`Write the route token to ~/.config/factory-gateway/${route}.token, or set FACTORY_GATEWAY_TOKEN_FILE or FACTORY_GATEWAY_TOKEN.${docHint}`
				),
			};
		}
	}

	const missing = [];
	if (!url) missing.push('FACTORY_GATEWAY_URL');
	if (!token)
		missing.push(
			allowDefaultFile
				? `FACTORY_GATEWAY_TOKEN_FILE (or ~/.config/factory-gateway/${route}.token)`
				: 'FACTORY_GATEWAY_TOKEN_FILE (or FACTORY_GATEWAY_TOKEN)'
		);
	if (missing.length > 0) {
		return {
			ok: false,
			result: gwError(
				'MISSING_CONFIG',
				`Missing required factory gateway configuration: ${missing.join(', ')}`,
				`Configure FACTORY_GATEWAY_URL and a /${route} token before running issue-claim or issue-release.${docHint}`
			),
		};
	}

	if (!isTokenSafe(token)) {
		return {
			ok: false,
			result: gwError(
				'INVALID_CONFIG',
				'Factory gateway token contains whitespace or non-ASCII characters',
				`Check FACTORY_GATEWAY_TOKEN_FILE or FACTORY_GATEWAY_TOKEN and reissue if needed.${docHint}`
			),
		};
	}

	if (url.includes('?') || url.includes('#')) {
		return {
			ok: false,
			result: gwError(
				'INVALID_CONFIG',
				'FACTORY_GATEWAY_URL must be http://<host>[:<port>] or https://<host>[:<port>] without path, credentials, query, or fragment',
				`Set FACTORY_GATEWAY_URL to http://<address>:<port> (or https://...).${docHint}`
			),
		};
	}
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		return {
			ok: false,
			result: gwError(
				'INVALID_CONFIG',
				'FACTORY_GATEWAY_URL must be a valid http:// or https:// URL',
				`Set FACTORY_GATEWAY_URL to http://<address>:<port> (or https://...).${docHint}`
			),
		};
	}
	if (
		(parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
		!parsed.hostname ||
		parsed.username ||
		parsed.password ||
		(parsed.pathname && parsed.pathname !== '/') ||
		parsed.search ||
		parsed.hash
	) {
		return {
			ok: false,
			result: gwError(
				'INVALID_CONFIG',
				'FACTORY_GATEWAY_URL must be http://<host>[:<port>] or https://<host>[:<port>] without path, credentials, query, or fragment',
				`Set FACTORY_GATEWAY_URL to http://<address>:<port> (or https://...).${docHint}`
			),
		};
	}

	return { ok: true, url, route, token };
}

/** How long a gateway call may take before it counts as unanswered. */
export function gatewayTimeoutMs(command) {
	return SLOW_WRITES.has(command) ? CLAIM_TIMEOUT_MS : CALL_TIMEOUT_MS;
}

/** Call one command on the factory gateway (`POST /<route>/call`), failing closed on any outage. */
export async function callGateway(
	command,
	args,
	{
		env = process.env,
		readToken,
		home = homedir(),
		fetchImpl = globalThis.fetch,
		timeoutMs = gatewayTimeoutMs(command),
	} = {}
) {
	const cfg = resolveGatewayConfig(env, readToken, home);
	if (!cfg.ok) return cfg.result;
	let response;
	try {
		response = await fetchImpl(`${cfg.url}/${cfg.route}/call`, {
			method: 'POST',
			redirect: 'error',
			headers: {
				Authorization: `Bearer ${cfg.token}`,
				'Content-Type': 'application/json',
				Accept: 'application/json',
			},
			body: JSON.stringify({ command, arguments: args }),
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (error) {
		return gwError(
			'GATEWAY_UNAVAILABLE',
			`Factory gateway request for ${command} failed (${error?.name || 'NetworkError'}: ${error?.message || 'unreachable'})`,
			`Check that the factory gateway is running at FACTORY_GATEWAY_URL and retry. See ${SETUP_DOC}.`
		);
	}
	let payload;
	try {
		payload = await response.json();
	} catch {
		return gwError(
			'GATEWAY_UNAVAILABLE',
			`Factory gateway returned non-JSON HTTP ${response.status} for ${command}`,
			`Check the factory gateway service and retry. See ${SETUP_DOC}.`
		);
	}
	if (payload && typeof payload === 'object' && typeof payload.success === 'boolean')
		return payload;
	return gwError(
		'GATEWAY_UNAVAILABLE',
		`Factory gateway returned an unexpected HTTP ${response.status} payload for ${command}`,
		`Check the factory gateway service and retry. See ${SETUP_DOC}.`
	);
}

/** Parse a GitHub `owner/name` repository from an origin remote URL (strictly github.com). */
export function parseGitHubRepo(remoteUrl) {
	const raw = String(remoteUrl ?? '').trim();
	if (!raw) return null;
	const scp = /^(?:git@)?github\.com:([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(raw);
	if (scp) return REPO_PATTERN.test(scp[1]) ? scp[1] : null;
	let parsed;
	try {
		parsed = new URL(raw);
	} catch {
		return null;
	}
	if (parsed.hostname.toLowerCase() !== 'github.com') return null;
	const slug = parsed.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
	return REPO_PATTERN.test(slug) ? slug : null;
}

export function resolveRepo(flags, { env, git }) {
	const explicit = (flags.repo ?? env.GH_REPO ?? '').trim();
	if (explicit) {
		if (!REPO_PATTERN.test(explicit))
			throw new Error(`Invalid repository ${JSON.stringify(explicit)}; expected owner/name.`);
		return explicit;
	}
	let remote = '';
	try {
		remote = git(['remote', 'get-url', 'origin']);
	} catch {
		remote = '';
	}
	const parsed = parseGitHubRepo(remote);
	if (!parsed)
		throw new Error(
			'Could not determine GitHub repository from origin remote; pass --repo owner/name.'
		);
	return parsed;
}

function formatGatewayError(err) {
	const code = err?.code || 'GATEWAY_ERROR';
	const message = err?.message || 'factory gateway refused the request';
	const suggestion = err?.suggestion ? ` ${err.suggestion}` : '';
	return `${code}: ${message}${suggestion}`;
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

/** Read an existing machine alias without creating or mutating `path` (for read-only `check`). */
function peekMachineAlias(flags, env, path) {
	if (flags.machine) return clean(flags.machine);
	const chosen = env.FACTORY_MACHINE_ALIAS?.trim();
	if (chosen && ALIAS.test(chosen)) return clean(chosen);
	const kept = readAlias(path)?.trim();
	if (kept && ALIAS.test(kept)) return clean(kept);
	return null;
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
	// is read only when a claim or release write runs, so `check` leaves no alias file.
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
	const git = deps.git ?? defaultGit;
	const env = deps.env ?? process.env;
	const aliasPath = deps.aliasFile ?? aliasFile();
	let prs;
	let repoSlug;
	const getRepo = () => (repoSlug ??= resolveRepo(flags, { env, git }));
	const repoArgs = () => ['--repo', getRepo()];
	const listOpen = (kind, fields, ...filters) => {
		const limit = 300;
		const rows = JSON.parse(
			gh([
				kind,
				'list',
				...repoArgs(),
				'--state',
				'open',
				...filters,
				'--limit',
				String(limit),
				'--json',
				fields,
			])
		);
		if (rows.length >= limit)
			throw new Error(
				`gh ${kind} list reached its ${limit} result limit. Cannot determine ownership from a potentially incomplete list.`
			);
		return rows;
	};
	const hasGateway = Boolean(deps.gateway || (env.FACTORY_GATEWAY_URL ?? '').trim());
	const gateway =
		deps.gateway ??
		((command, args) =>
			callGateway(command, args, {
				env,
				readToken: deps.readToken,
				home: deps.home,
				fetchImpl: deps.fetch,
			}));
	return {
		gh,
		gateway,
		hasGateway,
		route: () => configuredRoute(env),
		knownMachine: () => peekMachineAlias(flags, env, aliasPath),
		log: deps.log ?? console.log,
		error: deps.error ?? console.error,
		now: deps.now ?? (() => Date.now()),
		hours: Number(flags.hours ?? DEFAULT_HOURS),
		me: identity(flags, { env, git, aliasPath }),
		repo: getRepo,
		issue: (n) =>
			JSON.parse(
				gh([
					'issue',
					'view',
					String(n),
					...repoArgs(),
					'--json',
					'number,title,state,labels,comments,updatedAt',
				])
			),
		gatewayIssue: async (n) => {
			const res = await gateway('issue-get', { repo: getRepo(), number: n });
			if (!res?.success) throw new Error(formatGatewayError(res?.error));
			return res.data;
		},
		prs: () => (prs ??= listOpen('pr', 'number,headRefName,closingIssuesReferences')),
		list: () => listOpen('issue', 'number,title', '--label', IN_PROGRESS),
	};
}

async function inspectIssue(ctx, n, { requireGateway = false } = {}) {
	if (requireGateway || ctx.hasGateway) {
		const issue = await ctx.gatewayIssue(n);
		return {
			source: 'gateway',
			issue,
			e: evaluateGatewayIssue({
				issue,
				prs: ctx.prs(),
				me: ctx.me,
				knownMachine: ctx.knownMachine(),
				repo: ctx.repo(),
			}),
		};
	}
	let repo;
	try {
		repo = ctx.repo();
	} catch {
		repo = undefined;
	}
	const issue = ctx.issue(n);
	return {
		source: 'gh',
		issue,
		e: evaluate({ issue, prs: ctx.prs(), me: ctx.me, now: ctx.now(), hours: ctx.hours, repo }),
	};
}

// ---------- commands ----------

async function runCheck(ctx, numbers, flags) {
	const rows = [];
	for (const n of numbers) {
		const { e } = await inspectIssue(ctx, n);
		rows.push({ number: n, ...e });
	}
	if (flags.json) ctx.log(JSON.stringify(rows, null, 2));
	else for (const r of rows) ctx.log(sentence(r.number, r));
	return rows.some((r) => r.state === 'held') ? EXIT_HELD : 0;
}

async function runClaim(ctx, numbers) {
	const uniqueNumbers = [...new Set(numbers)];
	if (uniqueNumbers.length > MAX_CLAIM_NUMBERS)
		throw new Error(`claim accepts at most ${MAX_CLAIM_NUMBERS} issues at once (gateway limit).`);

	const checked = [];
	for (const n of uniqueNumbers)
		checked.push({ n, ...(await inspectIssue(ctx, n, { requireGateway: true })) });
	const held = checked.filter((c) => c.e.state === 'held');
	const all = uniqueNumbers.map((n) => `#${n}`).join(' ');
	if (held.length) {
		for (const c of held) ctx.log(sentence(c.n, c.e));
		ctx.log(`Claimed none of ${all}: take other work, or ask the holder.`);
		return EXIT_HELD;
	}
	const open = [];
	for (const item of checked) {
		if (item.e.state === 'closed') ctx.log(sentence(item.n, item.e));
		else open.push(item);
	}
	if (!open.length) return 0;

	const repo = ctx.repo();
	const holder = { branch: ctx.me.branch, machine: ctx.me.machine };
	const res = await ctx.gateway('issue-claim', {
		repo,
		numbers: open.map((item) => item.n),
		holder,
		lease_hours: ctx.hours,
	});
	if (!res?.success) {
		const code = res?.error?.code;
		if (code === 'ALREADY_CLAIMED') {
			const details = res.error.details ?? {};
			const h = details.holder;
			if (details.number && h?.branch && h?.machine) {
				ctx.log(
					`#${details.number}: held by branch ${h.branch} on ${h.machine}` +
						(details.leaseUntil ? `, lease until ${details.leaseUntil}` : '')
				);
			} else {
				ctx.log(res.error.message);
			}
			ctx.log(`Claimed none of ${all}: take other work, or ask the holder.`);
			return EXIT_HELD;
		}
		if (code === 'NOT_DISPATCHABLE') {
			// Outside work the owner has not accepted (#4167): the gateway judged the author by the
			// trusted-author list on the default branch, and only the owner can change the answer.
			ctx.log(res.error.message);
			if (res.error.suggestion) ctx.log(res.error.suggestion);
			ctx.log(`Claimed none of ${all}: leave it to the owner and take other work.`);
			return EXIT_HELD;
		}
		if (PRE_WRITE_ERRORS.has(code))
			throw new Error(`${formatGatewayError(res?.error)}\nClaimed none of ${all}.`);
		// When this client's own call went unanswered, the claim may have landed after the reply
		// was lost (#5373): read it back rather than report a failure or repeat it blindly. A
		// failure the gateway answered may leave a status swap only the same claim finishes.
		const confirmed = code === 'GATEWAY_UNAVAILABLE' ? await readBackClaims(ctx, open) : null;
		if (confirmed) {
			for (const item of open)
				ctx.log(
					`#${item.n}: claimed for ${holder.branch} until ${confirmed.get(item.n)} (confirmed by reading it back after ${code ?? 'no answer'})`
				);
			return 0;
		}
		throw new Error(
			`${formatGatewayError(res?.error)}\nOutcome uncertain for ${all}: some issues may have been claimed before the failure; retry the same claim command (safe to repeat for the same holder).`
		);
	}
	const claims = res.data?.claims ?? [];
	for (const row of claims) {
		const branch = row.holder?.branch ?? holder.branch;
		ctx.log(
			`#${row.number}: ${row.renewed ? 'renewed' : 'claimed'} for ${branch} until ${row.leaseUntil}`
		);
	}
	return 0;
}

/**
 * After an unanswered claim, the leases each issue now shows as this holder's, or null unless
 * every one is and its status swap finished (`status:in-progress` its only status label). An
 * issue already ours before the call counts only if its lease moved later, since an unchanged
 * lease does not show that the renewal landed.
 */
async function readBackClaims(ctx, items) {
	const leases = new Map();
	for (const item of items) {
		let found;
		try {
			found = await inspectIssue(ctx, item.n, { requireGateway: true });
		} catch {
			return null;
		}
		if (found.e.state !== 'mine') return null;
		const statuses = (found.issue.labels ?? []).filter((label) => label.startsWith('status:'));
		if (statuses.length !== 1 || statuses[0] !== IN_PROGRESS) return null;
		const until = found.e.holder?.leaseUntil;
		const before = item.e.state === 'mine' ? item.e.holder?.leaseUntil : undefined;
		if (!until || (before && Date.parse(until) <= Date.parse(before))) return null;
		leases.set(item.n, until);
	}
	return leases;
}

async function releaseHolder(ctx, repo, number, holder, reason, force) {
	const args = { repo, number, holder, reason };
	if (force) args.force = true;
	return await ctx.gateway('issue-release', args);
}

async function runRelease(ctx, numbers, flags) {
	if (flags.force && ctx.route() !== 'owner') {
		throw new Error(
			'--force requires the /owner gateway route (set FACTORY_GATEWAY_ROUTE=owner with an owner token).'
		);
	}
	const cleanedReason = String(flags.reason ?? 'released')
		.replace(/[`\p{Cc}]/gu, "'")
		.trim()
		.slice(0, 255);
	const reason = cleanedReason || 'released';
	let refused = false;
	const repo = ctx.repo();

	for (const n of numbers) {
		const { issue, e } = await inspectIssue(ctx, n, { requireGateway: true });
		const labels = issue.labels ?? [];
		const hasLabel = labels.includes(IN_PROGRESS);
		const hasClaim = Boolean(issue.claim);
		const isClosed = String(issue.state ?? '').toLowerCase() === 'closed';

		if (isClosed) {
			if (!hasLabel) {
				ctx.log(`#${n}: closed, nothing to release`);
				continue;
			}
			const holder = { branch: ctx.me.branch, machine: ctx.me.machine };
			const res = await releaseHolder(ctx, repo, n, holder, 'issue closed', Boolean(flags.force));
			if (!res?.success) {
				if (res?.error?.code === 'NOT_HOLDER') {
					ctx.log(`#${n}: ${res.error.message}. Pass --force on the /owner route to release.`);
					refused = true;
					continue;
				}
				if (res?.error?.code === 'NOT_CLAIMED' && hasLabel) {
					throw new Error(
						`NOT_CLAIMED: Issue #${n} has ${IN_PROGRESS} with no gateway claim record; remove the label with gateway issue-label on the /foreman or /owner route.`
					);
				}
				throw new Error(formatGatewayError(res?.error));
			}
			ctx.log(`#${n}: closed, removed ${IN_PROGRESS}`);
			continue;
		}
		if (flags['closed-only']) {
			ctx.log(`#${n}: open, skipping closed-issue cleanup`);
			continue;
		}
		if (!hasClaim && !hasLabel) {
			ctx.log(`#${n}: not claimed, nothing to release`);
			continue;
		}
		if (e.state === 'held' && e.by === 'pr' && !flags.force) {
			ctx.log(
				`${sentence(n, e)}. Not released: pass --force on the /owner route to take another holder's claim away.`
			);
			refused = true;
			continue;
		}

		// Always send the caller's actual (branch, machine) for an ordinary release — never copy
		// another machine's alias from a comment. On /owner with --force when the active holder is
		// another branch, attempt a non-forced release of the caller's own claim first (which never
		// falls back to another holder) and then force-release the active holder explicitly so a
		// single invocation never clears two unrelated holders.
		const ownHolder = { branch: ctx.me.branch, machine: ctx.me.machine };
		const activeHolder = e.holder ? { branch: e.holder.branch, machine: e.holder.machine } : null;
		const steps = [];
		if (!flags.force) {
			steps.push({ holder: ownHolder, force: false, optional: false });
		} else if (activeHolder && activeHolder.branch !== ownHolder.branch) {
			steps.push({ holder: ownHolder, force: false, optional: true });
			steps.push({ holder: activeHolder, force: true, optional: false });
		} else if (activeHolder) {
			steps.push({ holder: activeHolder, force: true, optional: false });
		} else {
			steps.push({ holder: ownHolder, force: true, optional: false });
		}

		let issueRefused = false;
		let releasedAny = false;
		for (const step of steps) {
			const res = await releaseHolder(ctx, repo, n, step.holder, reason, step.force);
			if (!res?.success) {
				if (res?.error?.code === 'NOT_HOLDER') {
					if (step.optional) continue;
					ctx.log(
						`#${n}: ${res.error.message}. Pass --force on the /owner route to take another holder's claim away.`
					);
					refused = true;
					issueRefused = true;
					break;
				}
				if (res?.error?.code === 'NOT_CLAIMED') {
					if (step.optional || releasedAny) continue;
					if (hasLabel) {
						throw new Error(
							`NOT_CLAIMED: Issue #${n} has ${IN_PROGRESS} with no gateway claim record; remove the label with gateway issue-label on the /foreman or /owner route.`
						);
					}
					break;
				}
				throw new Error(formatGatewayError(res?.error));
			}
			releasedAny = true;
		}
		if (issueRefused) continue;

		const after = await ctx.gatewayIssue(n);
		const remaining = after.claim;
		if (remaining && !remaining.stale) {
			const remainingDesc = describe({
				branch: remaining.holder.branch,
				machine: remaining.holder.machine,
				leaseUntil: remaining.leaseUntil,
			});
			ctx.log(`#${n}: released (${reason}); still held by ${remainingDesc}`);
		} else {
			ctx.log(`#${n}: released (${reason})`);
		}
	}
	return refused ? EXIT_HELD : 0;
}

async function runStale(ctx, flags) {
	const rows = [];
	if (ctx.hasGateway) {
		const repo = ctx.repo();
		const res = await ctx.gateway('claim-list', { repo, stale: true });
		if (!res?.success) throw new Error(formatGatewayError(res?.error));
		const prs = ctx.prs();
		for (const claim of res.data?.claims ?? []) {
			if (
				prs.some((pr) => pr.headRefName === claim.holder.branch || closes(pr, claim.number, repo))
			)
				continue;
			rows.push({
				number: claim.number,
				title: claim.title ?? '',
				holder: {
					branch: claim.holder.branch,
					machine: claim.holder.machine,
					leaseUntil: claim.leaseUntil,
				},
			});
		}
	} else {
		for (const { number, title } of ctx.list()) {
			const { e } = await inspectIssue(ctx, number);
			if (e.state === 'stale') rows.push({ number, title, holder: e.holder ?? null });
		}
	}
	if (flags.json) ctx.log(JSON.stringify(rows, null, 2));
	else if (!rows.length) ctx.log(`No stale ${IN_PROGRESS} claims.`);
	else
		for (const r of rows) {
			const cleanTitle = String(r.title).replace(/\p{Cc}/gu, ' ');
			const prefix = cleanTitle ? `#${r.number} ${cleanTitle}` : `#${r.number}`;
			ctx.log(`${prefix}: ${r.holder ? describe(r.holder) : 'no claim comment'}`);
		}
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

/** Run the CLI; every side effect goes through `deps`, so tests pass fakes. Returns the exit code. */
export async function run(argv, deps = {}) {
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
	const hours = Number(flags.hours ?? DEFAULT_HOURS);
	if (!(hours > 0) || hours > MAX_HOURS) {
		error(`--hours must be between 0 and ${MAX_HOURS} (gateway limit).`);
		return EXIT_ERROR;
	}
	try {
		const ctx = makeContext(deps, flags);
		if (command === 'check') return await runCheck(ctx, numbers, flags);
		if (command === 'claim') return await runClaim(ctx, numbers);
		if (command === 'release') return await runRelease(ctx, numbers, flags);
		return await runStale(ctx, flags);
	} catch (cause) {
		const detail = String(cause?.stderr || cause?.message || cause).trim();
		error(`issue-claim: ${detail}`);
		if (/auth|login/i.test(detail) && !/FACTORY_GATEWAY|gateway/i.test(detail))
			error('Run `gh auth status`: a claim that could not be checked is not a free issue.');
		return EXIT_ERROR;
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	process.exitCode = await run(process.argv.slice(2));
}
