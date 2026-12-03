#!/usr/bin/env node
/**
 * Factory cell hooks for Claude Code (`.claude/settings.json`) and Codex (`.codex/hooks.json`).
 *
 * Interactive sessions are unaffected until G5. Inside a factory cell (detected via
 * `FACTORY_CELL` / `FACTORY_CELL_BRANCH`, `<worktree>/.factory/cell.json`, or the active cell
 * list in `botcore-factory`'s `state.json`), this hook:
 * - Enforces a cooperative G1 shell denylist via `scripts/factory-cell-command.mjs` (which imports
 *   `DOOR_PATTERNS` directly from `scripts/check-process.mjs`), covering both Bash and PowerShell.
 * - Requires verified read-only token provenance before allowing `gh` reads: matching process
 *   `GH_TOKEN`/`GITHUB_TOKEN` (for Codex, PowerShell, or launched cells) or a validated
 *   `SessionStart` injection record bound to `session_id` + worktree + token hash (for Claude Bash).
 * - Refuses Write/Edit tool changes to `.claude/settings.json`, `.codex/hooks.json`,
 *   `scripts/factory-cell-*`, and `.factory/cell.json` via `guard-edit` (ancestor-canonicalized,
 *   case-insensitive on macOS/Windows, fail-closed on malformed input).
 * - On Claude Code `SessionStart`, validates source and destination descriptors (`O_NOFOLLOW`,
 *   `0600`/owner on POSIX, private ACL on Windows) before writing `GH_TOKEN` to `CLAUDE_ENV_FILE`.
 *
 * - On every Claude Code `SessionStart`, also writes a guard (`factory-cell-guard.mjs`) that does nothing
 *   until the worktree is a cell, and from then on puts each Bash command on the read-only token,
 *   or on one GitHub refuses when there is none. `delegate_task` starts a cell before
 *   `cell-attach` can mark its worktree, so `UserPromptSubmit` marks it from the brief's
 *   `Factory cell: <branch>` line before the agent's first tool call (#4007).
 *
 * Usage:
 *   node scripts/factory-cell-hook.mjs claude
 *   node scripts/factory-cell-hook.mjs user-prompt
 *   node scripts/factory-cell-hook.mjs codex
 *   node scripts/factory-cell-hook.mjs guard-edit
 *   node scripts/factory-cell-hook.mjs session-start
 *   node scripts/factory-cell-hook.mjs codex-session-start
 */
import { spawnSync } from 'node:child_process';
import {
	closeSync,
	existsSync,
	constants as fsConstants,
	fstatSync,
	lstatSync,
	openSync,
	readFileSync,
	statSync,
	writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateCellCommand, shellSingleQuote } from './factory-cell-command.mjs';
import {
	installCellExports,
	installFirstSessionGuard,
	netrcSignIn,
	unresettableHeader,
	writeCellMarker,
} from './factory-cell-guard.mjs';
import {
	canonicalPath,
	clearSessionInjection,
	hasValidSessionInjection,
	recordSessionInjection,
	sessionGuardBase,
	sessionProofDir,
} from './factory-cell-session.mjs';

export { clearSessionInjection, evaluateCellCommand };

const DEFAULT_READ_ONLY_TOKEN_PARTS = ['.config', 'factory-gateway', 'read-only.token'];
const ACTIVE_CELL_EXCLUDED_STATES = new Set(['merged', 'dropped']);
const SHELL_TOOL_NAMES = new Set([
	'Bash',
	'bash',
	'PowerShell',
	'powershell',
	'pwsh',
	'shell',
	'exec_command',
]);
const POWERSHELL_TOOL_NAMES = new Set(['PowerShell', 'powershell', 'pwsh']);
const EDIT_TOOL_NAMES = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const PROTECTED_GUARDRAIL_PATHS = new Set([
	'.claude/settings.json',
	'.claude/settings.local.json',
	'.codex/hooks.json',
	'scripts/factory-cell-hook.mjs',
	'scripts/factory-cell-command.mjs',
	'scripts/factory-cell-guard.mjs',
	'scripts/factory-cell-session.mjs',
	'.factory/cell.json',
]);
/** The line of a cell brief that names its branch (run-fleet's runbook, "The cell brief"). */
const CELL_BRIEF_LINE = /^Factory cell:(.*)$/gmu;
/** What T3 Code puts above a brief: these lines, and blank ones. */
const T3_WRAPPER_LINE = /^(?:\[T3 Code:.*\]|Act as the .* sub-agent for this task\.)?$/u;
const BRANCH_NAME = /^[^\s~^:?*[\\<>]+$/u;

/**
 * Canonicalize a path even when its leaf (or intermediate directories) do not exist yet,
 * by resolving the nearest existing ancestor through `realpathSync` and rejoining remaining parts.
 */
function canonicalizeWithNonexistent(target) {
	let current = resolve(target);
	const trailing = [];
	while (!existsSync(current)) {
		const parent = dirname(current);
		if (parent === current) break;
		trailing.unshift(basename(current));
		current = parent;
	}
	const base = canonicalPath(current);
	return trailing.length > 0 ? join(base, ...trailing) : base;
}

/** Walk upward from `startDir` to find the enclosing git worktree root (`.git` file or dir). */
export function findWorktreeRoot(startDir) {
	if (!startDir) return null;
	let current = resolve(startDir);
	while (true) {
		if (existsSync(join(current, '.git'))) return current;
		const parent = dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

function resolveGitDirs(worktreeRoot) {
	const dotGit = join(worktreeRoot, '.git');
	try {
		const stat = statSync(dotGit);
		if (stat.isDirectory()) return { gitDir: dotGit, commonDir: dotGit };
		if (!stat.isFile()) return null;
		const content = readFileSync(dotGit, 'utf8');
		const match = content.match(/^gitdir:\s*(.+)$/mu);
		if (!match) return null;
		const gitDir = resolve(worktreeRoot, match[1].trim());
		const commonFile = join(gitDir, 'commondir');
		let commonDir = gitDir;
		if (existsSync(commonFile)) {
			const rel = readFileSync(commonFile, 'utf8').trim();
			if (rel) commonDir = resolve(gitDir, rel);
		}
		return { gitDir, commonDir };
	} catch {
		return null;
	}
}

function readCurrentBranch(gitDir) {
	try {
		const head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim();
		const prefix = 'ref: refs/heads/';
		return head.startsWith(prefix) ? head.slice(prefix.length) : null;
	} catch {
		return null;
	}
}

function readOriginRepo(commonDir) {
	try {
		const config = readFileSync(join(commonDir, 'config'), 'utf8');
		const section = config.match(/\[remote\s+"origin"\]([\s\S]*?)(?:\n\[|$)/u);
		if (!section) return null;
		const urlMatch = section[1].match(/^\s*url\s*=\s*(.+)$/mu);
		if (!urlMatch) return null;
		const repoMatch = urlMatch[1]
			.trim()
			.match(/github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/iu);
		return repoMatch ? repoMatch[1] : null;
	} catch {
		return null;
	}
}

/** Compute `botcore-factory`'s default data directory, matching `botcore_factory.state.default_base`. */
export function factoryDataDir(env = process.env, platform = process.platform, home = homedir()) {
	if (env.BOTCORE_FACTORY_DATA_DIR?.trim()) return resolve(env.BOTCORE_FACTORY_DATA_DIR.trim());
	if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'botcore-factory');
	if (platform === 'win32') {
		return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'botcore-factory');
	}
	return join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'botcore-factory');
}

/** Default path for the cell read-only GitHub token file. */
export function defaultReadOnlyTokenPath(env = process.env, home = homedir()) {
	if (env.FACTORY_CELL_READ_ONLY_TOKEN_FILE?.trim()) {
		return resolve(env.FACTORY_CELL_READ_ONLY_TOKEN_FILE.trim());
	}
	return join(home, ...DEFAULT_READ_ONLY_TOKEN_PARTS);
}

const WINDOWS_SID_RE = /^S-1-\d+(?:-\d+)+$/u;
const SYSTEM_SID = 'S-1-5-18';
const ADMINISTRATORS_SID = 'S-1-5-32-544';
const SDDL_TRUSTEE_SIDS = Object.freeze({
	SY: SYSTEM_SID,
	BA: ADMINISTRATORS_SID,
	WD: 'S-1-1-0',
	CO: 'S-1-3-0',
	CG: 'S-1-3-1',
	OW: 'S-1-3-4',
	NU: 'S-1-5-2',
	IU: 'S-1-5-4',
	SU: 'S-1-5-6',
	AN: 'S-1-5-7',
	PS: 'S-1-5-10',
	AU: 'S-1-5-11',
	RC: 'S-1-5-12',
	LS: 'S-1-5-19',
	NS: 'S-1-5-20',
	WR: 'S-1-5-33',
	SS: 'S-1-5-64-10',
	UD: 'S-1-5-84-0-0-0-0-0',
	BU: 'S-1-5-32-545',
	BG: 'S-1-5-32-546',
	PU: 'S-1-5-32-547',
	AO: 'S-1-5-32-548',
	SO: 'S-1-5-32-549',
	PO: 'S-1-5-32-550',
	BO: 'S-1-5-32-551',
	RO: 'S-1-5-32-552',
	RU: 'S-1-5-32-554',
	RD: 'S-1-5-32-555',
	NO: 'S-1-5-32-556',
	MU: 'S-1-5-32-558',
	LU: 'S-1-5-32-559',
	IS: 'S-1-5-32-568',
	CY: 'S-1-5-32-569',
	ER: 'S-1-5-32-573',
	CD: 'S-1-5-32-574',
	RA: 'S-1-5-32-575',
	ES: 'S-1-5-32-576',
	MS: 'S-1-5-32-577',
	HA: 'S-1-5-32-578',
	AA: 'S-1-5-32-579',
	RM: 'S-1-5-32-580',
	AC: 'S-1-15-2-1',
});

const WINDOWS_ACL_INSPECT_PS = [
	"$ErrorActionPreference = 'Stop'",
	'$p = $env:AFD_ACL_TARGET',
	'$item = Get-Item -LiteralPath $p -Force',
	'$reparse = [bool]($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)',
	'$acl = Get-Acl -LiteralPath $p',
	'$sidType = [System.Security.Principal.SecurityIdentifier]',
	'$userSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
	'$ownerSid = $acl.GetOwner($sidType).Value',
	"$sddl = $acl.GetSecurityDescriptorSddlForm('Owner,Access')",
	"$nullDacl = ($sddl -match 'D:NO_ACCESS_CONTROL') -or (-not ($sddl -match 'D:'))",
	'$aces = @($acl.GetAccessRules($true, $true, $sidType) | ForEach-Object { @{ type = $_.AccessControlType.ToString(); sid = $_.IdentityReference.Value } })',
	'@{ userSid = $userSid; ownerSid = $ownerSid; reparse = $reparse; nullDacl = $nullDacl; aces = $aces } | ConvertTo-Json -Compress -Depth 4',
].join('; ');

let cachedWindowsUserSid = null;

/**
 * Resolve a trusted Windows System32 executable by absolute path so CreateProcess never searches
 * the cell worktree's current directory or a tampered PATH.
 */
export function windowsSystemBinary(relativeParts) {
	const root = (
		process.env.SystemRoot ||
		process.env.SYSTEMROOT ||
		process.env.WINDIR ||
		// portability-ok: Windows SystemRoot fallback when SystemRoot and WINDIR env vars are unset
		'C:\\Windows'
	).replace(/[\\/]+$/u, '');
	return `${root}\\System32\\${relativeParts.join('\\')}`;
}

/** Extract the current Windows user's SID from `whoami /user /fo csv /nh` (or plain `whoami /user`) output. */
export function parseWhoamiUserSid(stdout) {
	const lines = String(stdout || '')
		.replace(/^\uFEFF/u, '')
		.split(/\r?\n/u)
		.map((l) => l.trim())
		.filter(Boolean);
	for (const line of lines) {
		const match = line.match(/(?:^|[\s,])"?(S-1-\d+(?:-\d+)+)"?\s*$/iu);
		if (match) return match[1].toUpperCase();
	}
	return null;
}

/** Resolve the current Windows user's SID via System32 `whoami.exe /user /fo csv /nh` (locale-independent). */
export function getWindowsCurrentUserSid(run = spawnSync) {
	if (run === spawnSync && cachedWindowsUserSid) return cachedWindowsUserSid;
	try {
		const res = run(windowsSystemBinary(['whoami.exe']), ['/user', '/fo', 'csv', '/nh'], {
			encoding: 'utf8',
			windowsHide: true,
		});
		if (!res || res.error || res.status !== 0) return null;
		const sid = parseWhoamiUserSid(res.stdout);
		if (run === spawnSync && sid) cachedWindowsUserSid = sid;
		return sid;
	} catch {
		return null;
	}
}

/**
 * Inspect a Windows file/directory's owner SID, DACL ACEs (as raw SIDs), reparse-point bit, and
 * current process user SID directly via System32 Windows PowerShell without creating any temp file.
 */
export function readWindowsAclDescriptor(filePath, run = spawnSync) {
	try {
		const res = run(
			windowsSystemBinary(['WindowsPowerShell', 'v1.0', 'powershell.exe']),
			['-NoProfile', '-NonInteractive', '-Command', WINDOWS_ACL_INSPECT_PS],
			{
				encoding: 'utf8',
				windowsHide: true,
				env: { ...process.env, AFD_ACL_TARGET: filePath },
			}
		);
		if (!res || res.error || res.status !== 0) {
			return { ok: false, error: `Cannot verify Windows ACL on ${filePath}.` };
		}
		const parsed = JSON.parse(String(res.stdout || '').trim());
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			return { ok: false, error: `Cannot verify Windows ACL on ${filePath} (malformed output).` };
		}
		return { ok: true, descriptor: parsed };
	} catch (error) {
		return {
			ok: false,
			error: `Cannot verify Windows ACL on ${filePath} (${error?.code || error?.message || 'unknown error'}).`,
		};
	}
}

function canonicalizeSddlTrustee(trustee) {
	const upper = trustee.trim().toUpperCase();
	if (!upper) return null;
	return SDDL_TRUSTEE_SIDS[upper] || upper;
}

function extractSddlLine(savedAclOrSddl) {
	const lines = String(savedAclOrSddl || '')
		.replace(/^\uFEFF/u, '')
		.split(/\r?\n/u)
		.map((l) => l.trim())
		.filter(Boolean);
	if (lines.length === 1 && /^[OGDS]:/u.test(lines[0])) return lines[0];
	if (lines.length === 2 && /^[OGDS]:/u.test(lines[1])) return lines[1];
	return null;
}

function verifyStructuredWindowsAcl(descriptor, userSidOverride) {
	const rawUserSid =
		typeof userSidOverride === 'string' && userSidOverride.trim()
			? userSidOverride
			: typeof descriptor.userSid === 'string'
				? descriptor.userSid
				: '';
	const normalizedUserSid = rawUserSid.trim().toUpperCase();
	if (!WINDOWS_SID_RE.test(normalizedUserSid)) {
		return { ok: false, principal: 'unknown current user SID' };
	}
	if (descriptor.reparse === true) {
		return { ok: false, principal: 'reparse point' };
	}
	if (descriptor.nullDacl === true) {
		return { ok: false, principal: 'NO_ACCESS_CONTROL' };
	}
	const allowed = new Set([SYSTEM_SID, ADMINISTRATORS_SID, normalizedUserSid]);

	const ownerSid =
		typeof descriptor.ownerSid === 'string' ? descriptor.ownerSid.trim().toUpperCase() : '';
	if (!WINDOWS_SID_RE.test(ownerSid)) {
		return { ok: false, principal: 'unknown owner' };
	}
	if (!allowed.has(ownerSid)) {
		return { ok: false, principal: ownerSid };
	}

	if (!Array.isArray(descriptor.aces)) {
		return { ok: false, principal: 'unreadable ACL' };
	}
	let seenAllowAce = false;
	for (const ace of descriptor.aces) {
		if (!ace || typeof ace !== 'object') {
			return { ok: false, principal: 'unreadable ACL' };
		}
		const aceType = String(ace.type || '')
			.trim()
			.toLowerCase();
		if (aceType === 'deny') continue;
		if (aceType !== 'allow') {
			return { ok: false, principal: `unsupported ACE (${aceType || 'empty'})` };
		}
		seenAllowAce = true;
		const sid = typeof ace.sid === 'string' ? ace.sid.trim().toUpperCase() : '';
		if (!WINDOWS_SID_RE.test(sid)) {
			return { ok: false, principal: sid || 'unreadable ACL' };
		}
		if (!allowed.has(sid)) {
			return { ok: false, principal: sid };
		}
	}
	if (!seenAllowAce) return { ok: false, principal: 'unreadable ACL' };
	return { ok: true };
}

/**
 * Verify a Windows security descriptor (either the structured JSON/object emitted by
 * `readWindowsAclDescriptor` or an SDDL string with both `O:` owner and `D:` DACL) grants access
 * and ownership ONLY to the current user's SID, SYSTEM (`S-1-5-18`), and Administrators
 * (`S-1-5-32-544`). Compares principals strictly by SID so localized Windows installs match
 * reliably without relying on English display names or ambiguous aliases like `LA`.
 */
export function isWindowsAclPrivate(descriptorOrSddl, { userSid } = {}) {
	if (descriptorOrSddl && typeof descriptorOrSddl === 'object') {
		return verifyStructuredWindowsAcl(descriptorOrSddl, userSid);
	}
	const rawText = String(descriptorOrSddl || '').trim();
	if (rawText.startsWith('{')) {
		try {
			const parsed = JSON.parse(rawText);
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
				return verifyStructuredWindowsAcl(parsed, userSid);
			}
		} catch {
			return { ok: false, principal: 'unreadable ACL' };
		}
	}

	const normalizedUserSid = typeof userSid === 'string' ? userSid.trim().toUpperCase() : '';
	if (!WINDOWS_SID_RE.test(normalizedUserSid)) {
		return { ok: false, principal: 'unknown current user SID' };
	}
	const allowed = new Set([SYSTEM_SID, ADMINISTRATORS_SID, normalizedUserSid]);

	const sddl = extractSddlLine(rawText);
	if (!sddl) return { ok: false, principal: 'unreadable ACL' };

	let rest = sddl;
	const ownerMatch = rest.match(/^O:([^:()]+)(?=(?:[GDS]:|$))/u);
	if (!ownerMatch) {
		return { ok: false, principal: 'missing owner' };
	}
	const ownerSid = canonicalizeSddlTrustee(ownerMatch[1]);
	if (!ownerSid || !allowed.has(ownerSid)) {
		return { ok: false, principal: ownerSid || ownerMatch[1].trim() };
	}
	rest = rest.slice(ownerMatch[0].length);

	const groupMatch = rest.match(/^G:([^:()]+)(?=(?:[DS]:|$))/u);
	if (groupMatch) {
		rest = rest.slice(groupMatch[0].length);
	}
	if (!rest.startsWith('D:')) {
		return { ok: false, principal: 'unreadable ACL' };
	}
	rest = rest.slice(2);
	if (rest.startsWith('NO_ACCESS_CONTROL')) {
		return { ok: false, principal: 'NO_ACCESS_CONTROL' };
	}

	const flagMatch = rest.match(/^[A-Z]*/u);
	let pos = flagMatch ? flagMatch[0].length : 0;
	let seenAllowAce = false;

	while (pos < rest.length && rest[pos] === '(') {
		let depth = 0;
		let end = pos;
		for (; end < rest.length; end++) {
			if (rest[end] === '(') depth++;
			else if (rest[end] === ')') {
				depth--;
				if (depth === 0) break;
			}
		}
		if (depth !== 0 || end >= rest.length) {
			return { ok: false, principal: 'unreadable ACL' };
		}
		const aceBody = rest.slice(pos + 1, end);
		const fields = aceBody.split(';');
		const aceType = (fields[0] || '').trim().toUpperCase();
		const validFieldCount =
			fields.length === 6 || (fields.length === 7 && (aceType === 'XA' || aceType === 'XD'));
		if (!validFieldCount) {
			return { ok: false, principal: 'unreadable ACL' };
		}
		if (aceType === 'D' || aceType === 'OD' || aceType === 'XD') {
			pos = end + 1;
			continue;
		}
		if (aceType !== 'A' && aceType !== 'OA' && aceType !== 'XA') {
			return { ok: false, principal: `unsupported ACE (${aceType || 'empty'})` };
		}
		seenAllowAce = true;
		const canonical = canonicalizeSddlTrustee(fields[5] || '');
		if (!canonical) {
			return { ok: false, principal: 'unreadable ACL' };
		}
		if (!allowed.has(canonical)) {
			return { ok: false, principal: canonical };
		}
		pos = end + 1;
	}

	const trailing = rest.slice(pos);
	if (trailing && !trailing.startsWith('S:')) {
		return { ok: false, principal: 'unreadable ACL' };
	}
	if (!seenAllowAce) return { ok: false, principal: 'unreadable ACL' };
	return { ok: true };
}

function verifyWindowsPathIdentity(filePath, openFdStat = null) {
	try {
		const lst = lstatSync(filePath, { bigint: true });
		if (lst.isSymbolicLink()) {
			return {
				ok: false,
				error: `${filePath} must be a regular file, not a symlink/reparse point.`,
			};
		}
		if (openFdStat) {
			if (
				openFdStat.ino === 0n ||
				lst.ino === 0n ||
				openFdStat.dev !== lst.dev ||
				openFdStat.ino !== lst.ino
			) {
				return {
					ok: false,
					error: `${filePath} changed on disk while validating permissions; refusing secret I/O.`,
				};
			}
		}
		return { ok: true };
	} catch (error) {
		if (error?.code !== 'ENOENT') {
			return { ok: false, error: `Cannot inspect ${filePath} (${error?.code || error?.message}).` };
		}
		return { ok: false, error: `${filePath} not found.` };
	}
}

function checkWindowsPrivatePath(filePath, run = spawnSync, openFdStat = null) {
	const pre = verifyWindowsPathIdentity(filePath, openFdStat);
	if (!pre.ok) return pre;
	const inspected = readWindowsAclDescriptor(filePath, run);
	if (!inspected.ok) return inspected;
	const verdict = isWindowsAclPrivate(inspected.descriptor);
	if (!verdict.ok) {
		return {
			ok: false,
			error: `${filePath} is not private on Windows (accessible or owned by ${verdict.principal}); grant access and ownership only to the current user, SYSTEM, and Administrators.`,
		};
	}
	const post = verifyWindowsPathIdentity(filePath, openFdStat);
	if (!post.ok) return post;
	return { ok: true, userSid: inspected.descriptor.userSid };
}

function lockWindowsNewFileAcl(filePath, run = spawnSync, userSid = null) {
	const sid =
		typeof userSid === 'string' && WINDOWS_SID_RE.test(userSid.trim().toUpperCase())
			? userSid.trim().toUpperCase()
			: getWindowsCurrentUserSid(run);
	if (!sid) {
		return { ok: false, error: 'Cannot determine Windows current user SID for private ACL.' };
	}
	try {
		const res = run(
			windowsSystemBinary(['icacls.exe']),
			[
				filePath,
				'/inheritance:r',
				'/grant:r',
				`*${sid}:(F)`,
				`*${SYSTEM_SID}:(F)`,
				`*${ADMINISTRATORS_SID}:(F)`,
			],
			{ encoding: 'utf8', windowsHide: true }
		);
		if (!res || res.error || res.status !== 0) {
			return { ok: false, error: `Failed to apply private Windows ACL on ${filePath}.` };
		}
		return { ok: true };
	} catch (error) {
		return {
			ok: false,
			error: `Failed to apply private Windows ACL on ${filePath} (${error?.code || error?.message || 'unknown error'}).`,
		};
	}
}

/**
 * Detect whether the current hook invocation is inside a factory cell.
 * Interactive sessions return `{ isCell: false, reason: 'interactive', ... }` and are unaffected.
 */
export function detectCellContext({
	cwd,
	env = process.env,
	platform = process.platform,
	home = homedir(),
} = {}) {
	const worktreeRoot = findWorktreeRoot(cwd || env.CLAUDE_PROJECT_DIR || process.cwd());
	const gitDirs = worktreeRoot ? resolveGitDirs(worktreeRoot) : null;
	const branch = gitDirs ? readCurrentBranch(gitDirs.gitDir) : null;

	const envFlag = (env.FACTORY_CELL || '').trim().toLowerCase();
	const envBranch = (env.FACTORY_CELL_BRANCH || '').trim();
	if (envFlag === '1' || envFlag === 'true' || envFlag === 'yes' || envBranch) {
		return { isCell: true, reason: 'env', branch: envBranch || branch, worktreeRoot };
	}

	if (worktreeRoot) {
		const markerFile = join(worktreeRoot, '.factory', 'cell.json');
		if (existsSync(markerFile)) {
			let markerBranch = branch;
			try {
				const parsed = JSON.parse(readFileSync(markerFile, 'utf8'));
				if (typeof parsed?.branch === 'string' && parsed.branch.trim()) {
					markerBranch = parsed.branch.trim();
				}
			} catch {
				// A malformed marker in a cell worktree still marks the worktree as a cell.
			}
			return { isCell: true, reason: 'marker', branch: markerBranch, worktreeRoot };
		}
	}

	const repo = env.FACTORY_REPO?.trim() || (gitDirs ? readOriginRepo(gitDirs.commonDir) : null);
	if (repo && (branch || worktreeRoot)) {
		const repoKey = repo.replace('/', '--').toLowerCase();
		const statePath = join(factoryDataDir(env, platform, home), repoKey, 'state.json');
		if (existsSync(statePath)) {
			try {
				const state = JSON.parse(readFileSync(statePath, 'utf8'));
				const cells = Array.isArray(state?.cells) ? state.cells : [];
				const canonicalWorktree = worktreeRoot ? canonicalPath(worktreeRoot) : null;
				for (const cell of cells) {
					if (!cell || typeof cell !== 'object') continue;
					if (ACTIVE_CELL_EXCLUDED_STATES.has(cell.state)) continue;
					if (cell.session === true) continue; // An interactive session's hand-off.
					const branchMatches = Boolean(branch && cell.branch === branch);
					const worktreeMatches = Boolean(
						canonicalWorktree &&
							typeof cell.worktree === 'string' &&
							cell.worktree.trim() &&
							canonicalPath(cell.worktree) === canonicalWorktree
					);
					if (branchMatches || worktreeMatches) {
						return {
							isCell: true,
							reason: 'lane-state',
							branch: cell.branch || branch,
							worktreeRoot,
						};
					}
				}
			} catch {
				// Unreadable state file: fall through unless another signal matched.
			}
		}
	}

	return { isCell: false, reason: 'interactive', branch, worktreeRoot };
}

/**
 * Load the cell's read-only GitHub token from `FACTORY_CELL_READ_ONLY_TOKEN` or a private file.
 * Verifies owner-only permissions on POSIX (single open fd, `O_NOFOLLOW`) and ACL/reparse-point
 * privacy on Windows. Never echoes the token.
 */
export function loadReadOnlyToken({
	env = process.env,
	home = homedir(),
	platform = process.platform,
	run = spawnSync,
} = {}) {
	const inline = env.FACTORY_CELL_READ_ONLY_TOKEN;
	if (typeof inline === 'string' && inline.trim()) {
		const value = inline.trim();
		if (/[\r\n\0]/u.test(value)) {
			return {
				ok: false,
				error:
					'FACTORY_CELL_READ_ONLY_TOKEN must be a single-line token without control characters.',
			};
		}
		return { ok: true, token: value, source: 'env' };
	}

	const tokenPath = defaultReadOnlyTokenPath(env, home);
	let fd = -1;
	try {
		const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
		fd = openSync(tokenPath, flags);
		const info = fstatSync(fd, { bigint: true });
		if (!info.isFile()) {
			return { ok: false, error: `${tokenPath} is not a regular file.` };
		}
		if (platform === 'win32') {
			const aclCheck = checkWindowsPrivatePath(tokenPath, run, info);
			if (!aclCheck.ok) return aclCheck;
		} else {
			if ((Number(info.mode) & 0o077) !== 0) {
				return {
					ok: false,
					error: `${tokenPath} is readable by group or others; run chmod 600 on it.`,
				};
			}
			if (typeof process.getuid === 'function' && Number(info.uid) !== process.getuid()) {
				return {
					ok: false,
					error: `${tokenPath} is owned by another user; make it owned by the cell user.`,
				};
			}
		}
		const raw = readFileSync(fd, 'utf8').replace(/\r?\n$/u, '');
		if (!raw.trim()) {
			return { ok: false, error: `${tokenPath} is empty.` };
		}
		if (/[\r\n\0]/u.test(raw)) {
			return { ok: false, error: `${tokenPath} must contain a single-line token.` };
		}
		return { ok: true, token: raw.trim(), source: tokenPath };
	} catch (error) {
		const code = error?.code;
		if (code === 'ENOENT') {
			return { ok: false, error: `Read-only token file not found at ${tokenPath}.` };
		}
		if (code === 'ELOOP') {
			return { ok: false, error: `${tokenPath} must be a regular file, not a symlink.` };
		}
		return {
			ok: false,
			error: `Cannot read ${tokenPath} (${code || error?.message || 'unknown error'}).`,
		};
	} finally {
		if (fd >= 0) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close errors.
			}
		}
	}
}

/**
 * Append secret lines to `CLAUDE_ENV_FILE` through one validated open descriptor:
 * refuses symlinks (`O_NOFOLLOW`), non-regular files, wrong owner, and group/world-accessible
 * pre-existing files (plus Windows private ACL enforcement on both new and existing files) before
 * writing any secret bytes.
 */
export function appendPrivateEnvFile(
	envFilePath,
	content,
	{ platform = process.platform, run = spawnSync } = {}
) {
	let existed = false;
	try {
		const preStat = lstatSync(envFilePath);
		if (preStat.isSymbolicLink()) {
			return { ok: false, error: `${envFilePath} is a symlink; refusing to write secret.` };
		}
		existed = true;
	} catch (error) {
		if (error?.code !== 'ENOENT') {
			return {
				ok: false,
				error: `Cannot inspect ${envFilePath} (${error?.code || error?.message || 'unknown error'}).`,
			};
		}
	}
	let detectedUserSid = null;
	if (platform === 'win32') {
		// On Windows, verify privacy BEFORE creating/opening: an existing file must already have a
		// private ACL, and a newly created file requires a private parent directory so no other
		// principal can open a read handle against an inherited ACL during creation.
		const preCheckPath = existed ? envFilePath : dirname(envFilePath);
		const aclCheck = checkWindowsPrivatePath(preCheckPath, run);
		if (!aclCheck.ok) return aclCheck;
		detectedUserSid = aclCheck.userSid || null;
	}
	let fd = -1;
	try {
		const flags =
			fsConstants.O_WRONLY |
			fsConstants.O_CREAT |
			fsConstants.O_APPEND |
			(fsConstants.O_NOFOLLOW ?? 0);
		fd = openSync(envFilePath, flags, 0o600);
		const info = fstatSync(fd, { bigint: true });
		if (!info.isFile()) {
			return { ok: false, error: `${envFilePath} is not a regular file.` };
		}
		if (platform === 'win32') {
			if (!existed) {
				const locked = lockWindowsNewFileAcl(envFilePath, run, detectedUserSid);
				if (!locked.ok) return locked;
			}
			const verified = checkWindowsPrivatePath(envFilePath, run, info);
			if (!verified.ok) return verified;
		} else {
			if ((Number(info.mode) & 0o077) !== 0) {
				return {
					ok: false,
					error: `${envFilePath} is readable by group or others; refusing to write secret.`,
				};
			}
			if (typeof process.getuid === 'function' && Number(info.uid) !== process.getuid()) {
				return {
					ok: false,
					error: `${envFilePath} is owned by another user; refusing to write secret.`,
				};
			}
		}
		writeSync(fd, content, null, 'utf8');
		return { ok: true };
	} catch (error) {
		const code = error?.code;
		if (code === 'ELOOP') {
			return { ok: false, error: `${envFilePath} is a symlink; refusing to write secret.` };
		}
		return {
			ok: false,
			error: `Cannot write ${envFilePath} (${code || error?.message || 'unknown error'}).`,
		};
	} finally {
		if (fd >= 0) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close errors.
			}
		}
	}
}

/** Build the PreToolUse deny JSON envelope supported by both Claude Code and Codex. */
export function denyEnvelope(reason) {
	return {
		hookSpecificOutput: {
			hookEventName: 'PreToolUse',
			permissionDecision: 'deny',
			permissionDecisionReason: reason,
		},
	};
}

/**
 * Determine whether the executing shell has verified read-only token provenance for `gh` reads:
 * - Always requires the configured read-only token (`loadReadOnlyToken().ok`); an arbitrary
 *   inherited `GH_TOKEN` with no configured read-only token is never trusted.
 * - If the process env already carries the exact configured token (`GH_TOKEN === loaded.token` or
 *   `GITHUB_TOKEN === loaded.token`), provenance is verified for any client/shell.
 * - For Codex (no `CLAUDE_ENV_FILE`) or native PowerShell (given its variables only when every line
 *   is a plain assignment, which this hook cannot prove), process env match is mandatory.
 * - For Claude Bash, requires a valid `SessionStart` proof record bound to `session_id`, worktree,
 *   and token hash proving `CLAUDE_ENV_FILE` received the configured read-only token.
 */
function resolveReadOnlyTokenState(mode, { event, cell, isPowerShell, env, home, platform }) {
	const loaded = loadReadOnlyToken({ env, home, platform });
	if (!loaded.ok) {
		return {
			hasReadOnlyToken: false,
			code: 'READ_ONLY_TOKEN_MISSING',
			reason: `Refused in factory cell: ${loaded.error} Configure the cell read-only token (\`FACTORY_CELL_READ_ONLY_TOKEN_FILE\`, default \`~/.config/factory-gateway/read-only.token\`) or use the gateway read commands (\`issue-get\`, \`pr-status\`, \`claim-list\`, \`comment-list\`).`,
		};
	}

	const active = (env.GH_TOKEN || env.GITHUB_TOKEN || '').trim();
	if (active === loaded.token) {
		return { hasReadOnlyToken: true };
	}

	if (mode === 'codex' || isPowerShell) {
		if (active) {
			return {
				hasReadOnlyToken: false,
				code: 'READ_ONLY_TOKEN_MISMATCH',
				reason:
					'Refused in factory cell: `GH_TOKEN` does not match the configured cell read-only token (refusing inherited credentials). Launch the cell via `botcore_factory.cell_env.build_cell_env` or use the gateway read commands (`issue-get`, `pr-status`, `claim-list`, `comment-list`).',
			};
		}
		return {
			hasReadOnlyToken: false,
			code: 'READ_ONLY_TOKEN_MISSING',
			reason:
				'Refused in factory cell: this shell does not source bash `CLAUDE_ENV_FILE`, so the cell process must be launched with `GH_TOKEN` set to the configured read-only token (via `botcore_factory.cell_env.build_cell_env`). Use the gateway read commands (`issue-get`, `pr-status`, `claim-list`, `comment-list`).',
		};
	}

	if (
		hasValidSessionInjection(event?.session_id, cell?.worktreeRoot, loaded.token, { env, platform })
	) {
		return { hasReadOnlyToken: true };
	}

	return {
		hasReadOnlyToken: false,
		code: 'READ_ONLY_TOKEN_NOT_INJECTED',
		reason:
			'Refused in factory cell: `SessionStart` has not confirmed injecting the read-only token into `CLAUDE_ENV_FILE` for this session (and `GH_TOKEN` is not set to it). Restart the session after binding `.factory/cell.json` or `FACTORY_CELL=1`, or use the gateway read commands (`issue-get`, `pr-status`, `claim-list`, `comment-list`).',
	};
}

/**
 * Evaluate a Claude Code or Codex PreToolUse shell event.
 * Returns `{ allow: true }` or `{ allow: false, code, reason, output }`.
 */
export function evaluatePreToolUse(
	event,
	{ mode = 'claude', cwd, env = process.env, platform = process.platform, home = homedir() } = {}
) {
	const cell = detectCellContext({
		cwd: event?.cwd || cwd || env.CLAUDE_PROJECT_DIR || process.cwd(),
		env,
		platform,
		home,
	});
	if (!cell.isCell) return { allow: true, cell };

	if (!event || typeof event !== 'object') {
		const reason =
			'Refused in factory cell: hook received unreadable tool input (failing closed). Use the factory gateway MCP commands (`issue-get`, `pr-status`, `branch-push`) for GitHub operations.';
		return {
			allow: false,
			code: 'MALFORMED_HOOK_INPUT',
			reason,
			output: denyEnvelope(reason),
			cell,
		};
	}

	const tool = String(event.tool_name || '');
	if (tool && !SHELL_TOOL_NAMES.has(tool)) return { allow: true, cell };

	const input = event.tool_input;
	const command =
		input && typeof input === 'object'
			? typeof input.command === 'string'
				? input.command
				: typeof input.cmd === 'string'
					? input.cmd
					: null
			: null;
	if (command === null) {
		const reason =
			'Refused in factory cell: shell tool event is missing a string `command` field (failing closed). Use the factory gateway MCP commands for GitHub operations.';
		return {
			allow: false,
			code: 'MALFORMED_HOOK_INPUT',
			reason,
			output: denyEnvelope(reason),
			cell,
		};
	}

	const isPowerShell = POWERSHELL_TOOL_NAMES.has(tool);
	const tokenState = resolveReadOnlyTokenState(mode, {
		event,
		cell,
		isPowerShell,
		env,
		home,
		platform,
	});
	if (
		isPowerShell &&
		!tokenState.hasReadOnlyToken &&
		existsSync(`${sessionGuardBase(event.session_id, cell.worktreeRoot, env)}.sh`)
	) {
		// Its other commands would reach GitHub through scripts and git on the inherited credential.
		const reason =
			"Refused in factory cell: PowerShell does not have the cell's read-only token in its first session. Use Bash.";
		const code = 'POWERSHELL_NOT_GUARDED';
		return { allow: false, code, reason, output: denyEnvelope(reason), cell };
	}
	const verdict = evaluateCellCommand(command, {
		hasReadOnlyToken: tokenState.hasReadOnlyToken,
		tokenRefusalCode: tokenState.code,
		tokenRefusalReason: tokenState.reason,
		isPowerShell,
	});
	if (!verdict) return { allow: true, cell };

	return {
		allow: false,
		code: verdict.code,
		reason: verdict.reason,
		output: denyEnvelope(verdict.reason),
		cell,
	};
}

/**
 * Guardrail edit protection: inside a factory cell, refuse Write/Edit tool calls targeting the
 * cell's own hook config, hook scripts, or `.factory/cell.json` marker (canonicalizing existing
 * ancestors for nonexistent targets and comparing case-insensitively on macOS/Windows).
 * Fails closed on malformed input in cell mode; interactive sessions pass.
 */
export function evaluateGuardEdit(
	event,
	{ cwd, env = process.env, platform = process.platform, home = homedir() } = {}
) {
	const cell = detectCellContext({
		cwd: event?.cwd || cwd || env.CLAUDE_PROJECT_DIR || process.cwd(),
		env,
		platform,
		home,
	});
	if (!cell.isCell) return { allow: true, cell };
	if (!event || typeof event !== 'object') {
		const reason =
			'Refused in factory cell: guard-edit hook received unreadable tool input (failing closed).';
		return {
			allow: false,
			code: 'MALFORMED_HOOK_INPUT',
			reason,
			output: denyEnvelope(reason),
			cell,
		};
	}
	if (event.tool_name && !EDIT_TOOL_NAMES.has(event.tool_name)) return { allow: true, cell };
	const filePath = event.tool_input?.file_path || event.tool_input?.notebook_path;
	if (typeof filePath !== 'string' || !filePath.trim()) {
		const reason =
			'Refused in factory cell: edit tool event is missing a target path (failing closed).';
		return {
			allow: false,
			code: 'MALFORMED_HOOK_INPUT',
			reason,
			output: denyEnvelope(reason),
			cell,
		};
	}

	const root = cell.worktreeRoot || findWorktreeRoot(event.cwd || cwd || process.cwd());
	if (!root) return { allow: true, cell };
	const canonRoot = canonicalPath(root);
	const canonTarget = canonicalizeWithNonexistent(resolve(root, filePath));
	const caseInsensitive = platform === 'darwin' || platform === 'win32';
	const rawRel = relative(
		caseInsensitive ? canonRoot.toLowerCase() : canonRoot,
		caseInsensitive ? canonTarget.toLowerCase() : canonTarget
	)
		.split(sep)
		.join('/');
	const compareRel = caseInsensitive ? rawRel.toLowerCase() : rawRel;
	if (PROTECTED_GUARDRAIL_PATHS.has(compareRel)) {
		const reason = `Refused in factory cell: editing \`${rawRel}\` is not allowed from inside a cell because it weakens the cell's GitHub write and \`git push\` guardrail.`;
		return {
			allow: false,
			code: 'GUARDRAIL_EDIT_REFUSED',
			reason,
			output: denyEnvelope(reason),
			cell,
		};
	}
	return { allow: true, cell };
}

/**
 * Handle Claude Code's `UserPromptSubmit`: a prompt with the brief's `Factory cell: <branch>` line
 * makes this linked worktree a cell before the agent acts on it. Returns `{ block, reason }` when
 * the session would not then be held to the read-only token, so the brief is never started on an
 * inherited credential; `{}` otherwise, and for every other prompt.
 */
export function handleUserPrompt(
	event,
	{ cwd, env = process.env, platform = process.platform, home = homedir() } = {}
) {
	const prompt = String(event?.prompt ?? '');
	const named = [...prompt.matchAll(CELL_BRIEF_LINE)].map(([, name]) => name.trim());
	const branch = named.find((name) => BRANCH_NAME.test(name));
	const lines = prompt.split('\n').map((line) => line.trim());
	const head = lines.find((line) => !T3_WRAPPER_LINE.test(line));
	// A prompt that only mentions the line is no brief.
	if (!branch && !head?.startsWith('Factory cell:')) return {};
	const stop = (why) => ({
		block: true,
		reason: `This factory cell was not started: ${why} Tell the foreman (docs/operations/factory-gateway.md, "Cells' read-only token and hooks").`,
	});
	const at = { cwd: event.cwd || cwd || env.CLAUDE_PROJECT_DIR || process.cwd(), env };
	const cell = detectCellContext({ ...at, platform, home });
	const root = cell.worktreeRoot;
	if (!branch) {
		return stop('the "Factory cell:" line of its brief does not name a branch.');
	}
	if (!root || !lstatSync(join(root, '.git')).isFile()) {
		return stop('a cell runs in a linked worktree of its own, and this is not one.');
	}
	const netrc = netrcSignIn(home);
	if (netrc) return stop(`${netrc} signs git in to github.com, and a cell's git would use it.`);
	const header = unresettableHeader(root, platform);
	if (header) return stop(`git is configured to send its own ${header}. Remove that setting.`);
	const marked = existsSync(join(root, '.factory', 'cell.json'));
	if (!marked) {
		try {
			writeCellMarker(root, branch);
		} catch (error) {
			return stop(`its marker could not be written (${error?.code || error?.message}).`);
		}
	}
	const loaded = loadReadOnlyToken({ env, home, platform });
	if (!loaded.ok) return stop(`it has no usable read-only token. ${loaded.error}`);
	if (!hasValidSessionInjection(event.session_id, root, loaded.token, { env, platform })) {
		return stop(
			'its shell does not have the read-only token guard. Start its session again: the worktree is marked now.'
		);
	}
	return marked
		? {}
		: {
				context: `The "Factory cell: ${branch}" line made this worktree a factory cell: its Bash now holds the cells' read-only GitHub token. A cell does nothing about this. If this is an interactive session that only quoted a brief, tell the user to delete .factory/cell.json and start a new session.`,
			};
}

/**
 * Handle `SessionStart` in Claude Code or Codex.
 * In Claude mode, invalidates any prior session proof before attempting injection, writes the
 * validated read-only token into `CLAUDE_ENV_FILE` through a validated private descriptor without
 * printing the secret, and records a fresh session-keyed token-hash proof only on success.
 * Reports `configured: false` whenever neither `CLAUDE_ENV_FILE` injection nor matching process
 * `GH_TOKEN` succeeded. Interactive sessions return `{ active: false }` untouched.
 */
export function handleSessionStart(
	event,
	{
		mode = 'session-start',
		cwd,
		env = process.env,
		platform = process.platform,
		home = homedir(),
	} = {}
) {
	const cell = detectCellContext({
		cwd: event?.cwd || cwd || env.CLAUDE_PROJECT_DIR || process.cwd(),
		env,
		platform,
		home,
	});
	const envFile = mode === 'codex-session-start' ? null : env.CLAUDE_ENV_FILE?.trim();
	const guarded = cell.isCell
		? installCellExports(envFile, cell.worktreeRoot, platform)
		: installFirstSessionGuard(envFile, cell.worktreeRoot, {
				base: sessionGuardBase(event?.session_id, cell.worktreeRoot, env),
				tokenPath: defaultReadOnlyTokenPath(env, home),
				platform,
			});

	// Invalidate any stale injection proof for this session before attempting a fresh start/resume.
	const cleared = clearSessionInjection(event?.session_id, cell.worktreeRoot, { env });
	if (!cell.isCell) {
		// The proof is for the marker a first session gets later: from the brief, or cell-attach.
		const ready = guarded && cleared.ok ? loadReadOnlyToken({ env, home, platform }) : null;
		if (ready?.ok) {
			recordSessionInjection(event?.session_id, cell.worktreeRoot, ready.token, {
				env,
				platform,
				firstSession: true,
			});
		}
		return { active: false, cell };
	}
	if (!cleared.ok) {
		return {
			active: true,
			configured: false,
			cell,
			output: {
				hookSpecificOutput: {
					hookEventName: 'SessionStart',
					additionalContext: `Factory cell could not invalidate prior session proof (${cleared.error}). Start a fresh session or clear ${sessionProofDir(env)}.`,
				},
			},
		};
	}

	const loaded = loadReadOnlyToken({ env, home, platform });
	if (!loaded.ok) {
		return {
			active: true,
			configured: false,
			cell,
			output: {
				hookSpecificOutput: {
					hookEventName: 'SessionStart',
					additionalContext: `Factory cell read-only token not loaded (${loaded.error}). Direct \`gh\` calls will be refused in this cell until configured; use the gateway MCP read commands (\`issue-get\`, \`pr-status\`, \`claim-list\`, \`comment-list\`) and \`factory-cell call lane-enqueue\`.`,
				},
			},
		};
	}

	const activeToken = (env.GH_TOKEN || env.GITHUB_TOKEN || '').trim();
	if (mode === 'codex-session-start') {
		if (activeToken === loaded.token) {
			return { active: true, configured: true, cell, output: null };
		}
		return {
			active: true,
			configured: false,
			cell,
			output: {
				hookSpecificOutput: {
					hookEventName: 'SessionStart',
					additionalContext:
						'Codex SessionStart cannot export environment variables into the shell. Launch Codex cells via `botcore_factory.cell_env.build_cell_env` so `GH_TOKEN` carries the read-only token; until then, direct `gh` reads are refused and you should use the gateway MCP read commands (`issue-get`, `pr-status`, `claim-list`, `comment-list`).',
				},
			},
		};
	}

	if (!env.CLAUDE_ENV_FILE?.trim()) {
		if (activeToken === loaded.token) {
			return { active: true, configured: true, cell, output: null };
		}
		return {
			active: true,
			configured: false,
			cell,
			output: {
				hookSpecificOutput: {
					hookEventName: 'SessionStart',
					additionalContext:
						'CLAUDE_ENV_FILE is not set and GH_TOKEN does not carry the cell read-only token; direct `gh` calls will be refused in this cell. Use the gateway MCP read commands (`issue-get`, `pr-status`, `claim-list`, `comment-list`).',
				},
			},
		};
	}

	const lines = [
		`export GH_TOKEN=${shellSingleQuote(loaded.token)}`,
		`export GITHUB_TOKEN=${shellSingleQuote(loaded.token)}`,
		`export FACTORY_CELL='1'`,
	];
	if (cell.branch) {
		lines.push(`export FACTORY_CELL_BRANCH=${shellSingleQuote(cell.branch)}`);
	}
	const written = appendPrivateEnvFile(env.CLAUDE_ENV_FILE.trim(), `${lines.join('\n')}\n`, {
		platform,
	});
	if (!written.ok) {
		return {
			active: true,
			configured: false,
			cell,
			output: {
				hookSpecificOutput: {
					hookEventName: 'SessionStart',
					additionalContext: `Factory cell refused to write read-only token to CLAUDE_ENV_FILE (${written.error}). Use the gateway MCP read commands (\`issue-get\`, \`pr-status\`, \`claim-list\`, \`comment-list\`).`,
				},
			},
		};
	}

	recordSessionInjection(event?.session_id, cell.worktreeRoot, loaded.token, { env, platform });
	return { active: true, configured: true, cell, output: null };
}

function readStdinJson() {
	try {
		const raw = readFileSync(0, 'utf8').trim();
		if (!raw) return null;
		return JSON.parse(raw);
	} catch {
		return null;
	}
}

/** Run the hook CLI entrypoint for a given mode (`claude`, `codex`, `guard-edit`, `user-prompt`, `session-start`, `codex-session-start`). */
export function runCli(mode = 'claude') {
	if (mode === 'user-prompt') {
		const event = readStdinJson();
		let result;
		try {
			result = handleUserPrompt(event);
		} catch (error) {
			result = { block: true, reason: `Factory cell hook error (${error?.message}).` };
		}
		const output = result.block
			? { decision: 'block', reason: result.reason }
			: result.context && {
					hookSpecificOutput: {
						hookEventName: 'UserPromptSubmit',
						additionalContext: result.context,
					},
				};
		if (output) process.stdout.write(`${JSON.stringify(output)}\n`);
		return;
	}
	try {
		const event = readStdinJson();
		if (mode === 'session-start' || mode === 'codex-session-start') {
			const result = handleSessionStart(event, { mode });
			if (result.output) process.stdout.write(`${JSON.stringify(result.output)}\n`);
			return;
		}
		if (mode === 'guard-edit') {
			const result = evaluateGuardEdit(event);
			if (!result.allow) process.stdout.write(`${JSON.stringify(result.output)}\n`);
			return;
		}
		const result = evaluatePreToolUse(event, { mode });
		if (!result.allow) process.stdout.write(`${JSON.stringify(result.output)}\n`);
	} catch (error) {
		const cell = detectCellContext();
		if (cell.isCell && mode !== 'session-start' && mode !== 'codex-session-start') {
			const reason = `Refused in factory cell: hook error (${error?.message || 'unknown error'}). Use the factory gateway MCP commands instead.`;
			process.stdout.write(`${JSON.stringify(denyEnvelope(reason))}\n`);
		}
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	runCli(process.argv[2] || 'claude');
}
