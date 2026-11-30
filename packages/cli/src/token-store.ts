/**
 * @fileoverview Separate owner-only OAuth token store (`spec/authorization.md`, M9.4).
 *
 * Tokens are persisted in `tokens.json` beside the CLI config directory — never inside
 * `config.json`. Entries are keyed by canonical resource URI so a token obtained for one
 * server is never sent to another.
 *
 * Security hardening:
 * - POSIX: enforces a private (`0o700`) owner-owned directory on reads and writes, opens
 *   existing files with `O_NOFOLLOW` and checks ownership, regular-file type, and mode
 *   (`mode & 0o077 === 0`) on the opened descriptor before reading.
 * - Windows: creates the temporary file with a protected owner-only DACL (current user SID,
 *   SYSTEM, Administrators) at creation via `FileMode.CreateNew` + `FileShare.None` +
 *   `FileSecurity`, streams token bytes through that same handle and flushes before rename,
 *   replaces existing DACLs via handle-based `SetSecurityInfo` (no symlink/pathname race),
 *   and verifies the effective SDDL DACL before reading `tokens.json` or `--client-secret-file`.
 * - Concurrency: serializes store mutations and cross-process token refreshes with an exclusive
 *   lockfile beside `tokens.json`, and supports conditional delete on matching refresh token.
 */

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
	chmodSync,
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { getConfigPath } from './config.js';
import {
	canonicalResourceUri,
	isValidBearerToken,
	sameResource,
	type TokenAuthMethod,
} from './oauth-protocol.js';

export const TOKEN_STORE_VERSION = 1;
export const TOKEN_FILE_MODE = 0o600;
export const TOKEN_DIR_MODE = 0o700;

const SYSTEM_SID = 'S-1-5-18';
const ADMINISTRATORS_SID = 'S-1-5-32-544';
const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 5_000;
const LOCK_RETRY_MS = 25;

let cachedWindowsUserSid: string | null = null;

export interface StoredOAuthToken {
	resource: string;
	issuer: string;
	tokenEndpoint: string;
	clientId: string;
	clientAuthMethod: TokenAuthMethod;
	accessToken: string;
	refreshToken?: string;
	expiresAt?: number;
	scope?: string;
	updatedAt: string;
}

/** Public summary of a stored OAuth token: never contains accessToken or refreshToken. */
export interface StoredOAuthTokenSummary {
	resource: string;
	issuer: string;
	clientId: string;
	clientAuthMethod: TokenAuthMethod;
	scope?: string;
	expiresAt?: number;
	hasRefreshToken: boolean;
	updatedAt: string;
}

export interface TokenStoreFile {
	version: 1;
	entries: Record<string, StoredOAuthToken>;
}

/** Raised when the token store or a secret file fails a permission or integrity check. */
export class TokenStoreError extends Error {
	constructor(
		message: string,
		readonly suggestion: string
	) {
		super(message);
		this.name = 'TokenStoreError';
	}
}

/** Path to the CLI's separate OAuth token store (`tokens.json` beside `config.json`). */
export function getTokenStorePath(configPath?: string): string {
	let resolved = configPath;
	if (!resolved) {
		try {
			resolved = typeof getConfigPath === 'function' ? getConfigPath() : undefined;
		} catch {
			resolved = undefined;
		}
	}
	if (!resolved) {
		throw new TokenStoreError(
			'Could not determine the OAuth token store path.',
			'Verify CLI configuration is initialized.'
		);
	}
	return join(dirname(resolved), 'tokens.json');
}

/**
 * Return the default token store path, or `undefined` when `getConfigPath` is not available
 * (for example in unit tests that mock `config.js` without `getConfigPath`).
 */
export function tryDefaultTokenStorePath(): string | undefined {
	try {
		if (typeof getConfigPath !== 'function') return undefined;
		const configPath = getConfigPath();
		return typeof configPath === 'string' && configPath.length > 0
			? join(dirname(configPath), 'tokens.json')
			: undefined;
	} catch {
		return undefined;
	}
}

function system32Tool(exe: string): string {
	const root = process.env.SystemRoot;
	return root ? join(root, 'System32', exe) : exe;
}

function windowsPowerShellTool(): string {
	const root = process.env.SystemRoot;
	return root
		? join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
		: 'powershell.exe';
}

function windowsAclRemediation(path: string, sid: string): string {
	const sddl = `D:P(A;;FA;;;${sid})(A;;FA;;;SY)(A;;FA;;;BA)`;
	return `Replace the ACL on "${path}" with a protected owner-only DACL (${sddl}) in a single operation (for example via PowerShell FileSecurity.SetSecurityDescriptorSddlForm + Set-Acl), or remove the file and run "afd auth login" again.`;
}

const WINDOWS_RESTRICT_BY_HANDLE_CS = `
using System;
using System.Runtime.InteropServices;

public static class AfdWinAcl {
    private const uint READ_CONTROL = 0x00020000;
    private const uint WRITE_DAC = 0x00040000;
    private const uint FILE_READ_ATTRIBUTES = 0x0080;
    private const uint FILE_SHARE_READ = 1;
    private const uint FILE_SHARE_WRITE = 2;
    private const uint FILE_SHARE_DELETE = 4;
    private const uint OPEN_EXISTING = 3;
    private const uint FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
    private const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
    private const uint FILE_ATTRIBUTE_DIRECTORY = 0x0010;
    private const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x0400;
    private const uint FILE_TYPE_DISK = 1;
    private const uint SE_FILE_OBJECT = 1;
    private const uint DACL_SECURITY_INFORMATION = 0x00000004;
    private const uint PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000;

    [StructLayout(LayoutKind.Sequential)]
    private struct BY_HANDLE_FILE_INFORMATION {
        public uint FileAttributes;
        public uint CreationTimeLow;
        public uint CreationTimeHigh;
        public uint LastAccessTimeLow;
        public uint LastAccessTimeHigh;
        public uint LastWriteTimeLow;
        public uint LastWriteTimeHigh;
        public uint VolumeSerialNumber;
        public uint FileSizeHigh;
        public uint FileSizeLow;
        public uint NumberOfLinks;
        public uint FileIndexHigh;
        public uint FileIndexLow;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint GetFileType(IntPtr hFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(IntPtr hFile, out BY_HANDLE_FILE_INFORMATION lpFileInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr LocalFree(IntPtr hMem);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string StringSecurityDescriptor, uint StringSDRevision, out IntPtr SecurityDescriptor, IntPtr SecurityDescriptorSize);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetSecurityDescriptorDacl(IntPtr pSecurityDescriptor, out bool lpbDaclPresent, out IntPtr pDacl, out bool lpbDaclDefaulted);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern uint SetSecurityInfo(IntPtr handle, uint ObjectType, uint SecurityInfo, IntPtr psidOwner, IntPtr psidGroup, IntPtr pDacl, IntPtr pSacl);

    public static int RestrictByHandle(string path, string fileSddl, string dirSddl) {
        IntPtr handle = CreateFileW(path, READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, IntPtr.Zero);
        if (handle == new IntPtr(-1)) return 1;
        try {
            if (GetFileType(handle) != FILE_TYPE_DISK) return 2;
            BY_HANDLE_FILE_INFORMATION info;
            if (!GetFileInformationByHandle(handle, out info)) return 1;
            if ((info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) return 2;
            bool isDir = (info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
            IntPtr sd;
            if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(isDir ? dirSddl : fileSddl, 1, out sd, IntPtr.Zero)) return 1;
            try {
                bool present, defaulted;
                IntPtr dacl;
                if (!GetSecurityDescriptorDacl(sd, out present, out dacl, out defaulted) || !present) return 1;
                uint status = SetSecurityInfo(handle, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, dacl, IntPtr.Zero);
                return status == 0 ? 0 : 1;
            } finally {
                LocalFree(sd);
            }
        } finally {
            CloseHandle(handle);
        }
    }
}
`;

const WINDOWS_RESTRICT_BY_HANDLE_PS =
	'$ErrorActionPreference = "Stop"; Add-Type -TypeDefinition $env:AFD_ACL_CS; exit ([AfdWinAcl]::RestrictByHandle($env:AFD_ACL_PATH, $env:AFD_ACL_SDDL_FILE, $env:AFD_ACL_SDDL_DIR))';

const WINDOWS_WRITE_PRIVATE_FILE_PS = [
	'$ErrorActionPreference = "Stop"',
	'$sec = New-Object System.Security.AccessControl.FileSecurity',
	'$sec.SetSecurityDescriptorSddlForm($env:AFD_ACL_SDDL, [System.Security.AccessControl.AccessControlSections]::Access)',
	'$fs = New-Object System.IO.FileStream($env:AFD_ACL_PATH, [System.IO.FileMode]::CreateNew, [System.Security.AccessControl.FileSystemRights]::Write, [System.IO.FileShare]::None, 4096, [System.IO.FileOptions]::WriteThrough, $sec)',
	'try {',
	'  $stdin = [Console]::OpenStandardInput()',
	'  try { $stdin.CopyTo($fs); $fs.Flush($true) } finally { $stdin.Dispose() }',
	'} finally { $fs.Dispose() }',
].join('\n');

function currentWindowsUserSid(): string {
	if (cachedWindowsUserSid) return cachedWindowsUserSid;
	const stdout = execFileSync(system32Tool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		timeout: 10_000,
		windowsHide: true,
	});
	const match = /"(S-1-[0-9-]+)"/.exec(stdout.trim());
	if (!match?.[1]) {
		throw new TokenStoreError(
			'Could not determine the current Windows account SID to restrict token file permissions.',
			'Check that whoami.exe runs in this environment.'
		);
	}
	cachedWindowsUserSid = match[1];
	return cachedWindowsUserSid;
}

/**
 * Replace a Windows file or directory's DACL with a protected owner-only DACL
 * (current user SID, SYSTEM, and Administrators only).
 *
 * Opens the target without following reparse points (`FILE_FLAG_OPEN_REPARSE_POINT`),
 * verifies disk-file/directory type on that open handle, and applies the protected DACL
 * directly via `SetSecurityInfo` on the same handle so inherited ACEs and any pre-existing
 * explicit grants to unauthorized trustees are removed atomically with no pathname race.
 */
export function restrictWindowsAcl(path: string): void {
	const sid = currentWindowsUserSid();
	const remediation = windowsAclRemediation(path, sid);
	const fileSddl = `D:P(A;;FA;;;${sid})(A;;FA;;;SY)(A;;FA;;;BA)`;
	const dirSddl = `D:P(A;OICI;FA;;;${sid})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`;
	const resolvedPath = resolve(path);

	try {
		execFileSync(
			windowsPowerShellTool(),
			['-NoProfile', '-NonInteractive', '-Command', WINDOWS_RESTRICT_BY_HANDLE_PS],
			{
				env: {
					...process.env,
					AFD_ACL_CS: WINDOWS_RESTRICT_BY_HANDLE_CS,
					AFD_ACL_PATH: resolvedPath,
					AFD_ACL_SDDL_FILE: fileSddl,
					AFD_ACL_SDDL_DIR: dirSddl,
				},
				stdio: ['ignore', 'ignore', 'pipe'],
				timeout: 20_000,
				windowsHide: true,
			}
		);
	} catch (error) {
		const status = (error as { status?: number } | null)?.status;
		if (status === 2) {
			throw new TokenStoreError(
				`Cannot restrict Windows permissions on ${path}: must be a regular file or directory, not a symlink.`,
				`Remove the symlink at ${path} and re-run the command.`
			);
		}
		throw new TokenStoreError(`Could not restrict Windows permissions on ${path}.`, remediation);
	}
}

/**
 * Create a new Windows file exclusively with a protected owner-only DACL at creation
 * (`FileMode.CreateNew`, `FileShare.None`, `FileSecurity`), write `payload` through that
 * same handle via stdin (never argv or environment), and flush it to disk before closing.
 */
function writePrivateExclusiveWindowsFile(path: string, payload: string): void {
	const sid = currentWindowsUserSid();
	const sddl = `D:P(A;;FA;;;${sid})(A;;FA;;;SY)(A;;FA;;;BA)`;
	const resolvedPath = resolve(path);
	try {
		execFileSync(
			windowsPowerShellTool(),
			['-NoProfile', '-NonInteractive', '-Command', WINDOWS_WRITE_PRIVATE_FILE_PS],
			{
				input: Buffer.from(payload, 'utf8'),
				env: { ...process.env, AFD_ACL_PATH: resolvedPath, AFD_ACL_SDDL: sddl },
				stdio: ['pipe', 'ignore', 'pipe'],
				timeout: 20_000,
				windowsHide: true,
			}
		);
	} catch {
		throw new TokenStoreError(
			`Could not write OAuth token store at ${path}.`,
			windowsAclRemediation(path, sid)
		);
	}
}

/**
 * Validate that a Windows SDDL string grants allow ACEs only to the current user SID,
 * `SYSTEM`, `Administrators`, or `OWNER RIGHTS` (plus `LA` strictly when `sid` has RID `-500`).
 */
export function validateWindowsPrivateSddl(
	sddl: string,
	path: string,
	label: string,
	sid: string
): void {
	const remediation = windowsAclRemediation(path, sid);
	const allowedTrustees = new Set(['SY', 'BA', 'OW', SYSTEM_SID, ADMINISTRATORS_SID, sid]);
	// Windows SDDL abbreviates the built-in Local Administrator account (RID -500) as `LA`.
	if (sid.endsWith('-500')) {
		allowedTrustees.add('LA');
	}

	// Parse ACE tuples `(ace_type;ace_flags;rights;object_guid;inherit_guid;account_sid)` inside `D:...`.
	const daclIndex = sddl.indexOf('D:');
	if (daclIndex < 0) {
		throw new TokenStoreError(`${label} at ${path} has no Windows DACL.`, remediation);
	}
	const aceRegex = /\(([^)]+)\)/g;
	let sawAllowAce = false;
	const saclIndex = sddl.indexOf('S:', daclIndex + 2);
	const daclBody = saclIndex >= 0 ? sddl.slice(daclIndex, saclIndex) : sddl.slice(daclIndex);
	for (let match = aceRegex.exec(daclBody); match !== null; match = aceRegex.exec(daclBody)) {
		const parts = (match[1] ?? '').split(';');
		if (parts.length < 6) continue;
		const aceType = parts[0];
		const trustee = parts[5] ?? '';
		// Only allow ACEs (`A`, `OA`, `XA`, `ZA`) grant access; deny ACEs (`D`) restrict access.
		if (aceType === 'A' || aceType === 'OA' || aceType === 'XA' || aceType === 'ZA') {
			sawAllowAce = true;
			if (!allowedTrustees.has(trustee)) {
				throw new TokenStoreError(
					`${label} at ${path} has overly broad Windows permissions (accessible to ${trustee}).`,
					remediation
				);
			}
		}
	}
	if (!sawAllowAce) {
		throw new TokenStoreError(
			`${label} at ${path} has an empty or unreadable Windows DACL.`,
			remediation
		);
	}
}

/**
 * Inspect a Windows file's SDDL DACL via `icacls.exe /save` and verify that only the current user
 * SID, `SYSTEM`, `Administrators`, or `OWNER RIGHTS` hold allow ACEs (`spec/authorization.md`, M9.4).
 */
export function assertWindowsPrivateAcl(path: string, label = 'Token store'): void {
	const sid = currentWindowsUserSid();
	const aclDump = join(tmpdir(), `.afd-acl-${randomBytes(8).toString('hex')}.tmp`);
	let sddl = '';
	try {
		execFileSync(system32Tool('icacls.exe'), [path, '/save', aclDump], {
			stdio: ['ignore', 'ignore', 'pipe'],
			timeout: 15_000,
			windowsHide: true,
		});
		const raw = readFileSync(aclDump, 'utf16le').replace(/^\uFEFF/, '');
		const lines = raw
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean);
		sddl = lines[1] ?? '';
	} catch {
		throw new TokenStoreError(
			`${label} at ${path} could not be inspected for Windows ACL permissions.`,
			windowsAclRemediation(path, sid)
		);
	} finally {
		try {
			unlinkSync(aclDump);
		} catch {
			// Ignore cleanup error if dump was never created.
		}
	}

	validateWindowsPrivateSddl(sddl, path, label, sid);
}

/** Verify that a directory is a real directory (never a symlink) and owner-only on POSIX. */
function assertPrivateDirectory(dir: string, label: string): void {
	let stats: ReturnType<typeof lstatSync>;
	try {
		stats = lstatSync(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
		throw new TokenStoreError(
			`${label} directory ${dir} could not be inspected.`,
			`Check permissions on ${dir}.`
		);
	}
	if (stats.isSymbolicLink() || !stats.isDirectory()) {
		throw new TokenStoreError(
			`${label} directory ${dir} must be a real directory, not a symlink.`,
			`Fix ${dir} and try again.`
		);
	}
	if (process.platform !== 'win32') {
		if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) {
			throw new TokenStoreError(
				`${label} directory ${dir} is not owned by the current user.`,
				`Ensure ${dir} is owned by you with mode 700.`
			);
		}
		if ((stats.mode & 0o077) !== 0) {
			throw new TokenStoreError(
				`${label} directory ${dir} has overly broad permissions (accessible to group/others).`,
				`Run "chmod 700 ${dir}" and try again.`
			);
		}
	}
}

/**
 * Verify that an existing file is a regular file (never a symlink) and restricted to its owner:
 * - POSIX: owned by current UID and `mode & 0o077 === 0`
 * - Windows: SDDL DACL permits only current user SID, SYSTEM, and Administrators
 */
export function assertPrivateRegularFile(path: string, label = 'Token store'): void {
	let stats: ReturnType<typeof lstatSync>;
	try {
		stats = lstatSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
		throw new TokenStoreError(
			`${label} at ${path} could not be inspected.`,
			`Check permissions on ${path}.`
		);
	}
	if (stats.isSymbolicLink() || !stats.isFile()) {
		throw new TokenStoreError(
			`${label} at ${path} must be a regular file, not a symlink or directory.`,
			`Remove ${path} and re-run the command.`
		);
	}
	if (process.platform === 'win32') {
		assertWindowsPrivateAcl(path, label);
	} else {
		if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) {
			throw new TokenStoreError(
				`${label} at ${path} is not owned by the current user.`,
				`Ensure ${path} is owned by you with mode 600.`
			);
		}
		if ((stats.mode & 0o077) !== 0) {
			throw new TokenStoreError(
				`${label} at ${path} has overly broad permissions (readable or writable by group/others).`,
				`Run "chmod 600 ${path}" and try again.`
			);
		}
	}
}

/**
 * Open an existing credential file without following symlinks (`O_NOFOLLOW` where available),
 * verify type, ownership, and permissions directly on the open descriptor (POSIX) and ACL
 * (Windows), and return its UTF-8 content. Returns `undefined` when `missingOk` and `ENOENT`.
 */
function readPrivateRegularFile(
	filePath: string,
	label: string,
	missingOk: boolean
): string | undefined {
	// Fast pre-check for symlink (especially on Windows where O_NOFOLLOW is not defined).
	try {
		const pre = lstatSync(filePath);
		if (pre.isSymbolicLink() || !pre.isFile()) {
			throw new TokenStoreError(
				`${label} at ${filePath} must be a regular file, not a symlink or directory.`,
				`Remove ${filePath} or point to a regular owner-only file.`
			);
		}
	} catch (error) {
		if (error instanceof TokenStoreError) throw error;
		if ((error as NodeJS.ErrnoException).code === 'ENOENT' && missingOk) return undefined;
		throw new TokenStoreError(
			`${label} at ${filePath} cannot be read.`,
			`Check permissions on ${filePath}.`
		);
	}

	if (process.platform === 'win32') {
		assertWindowsPrivateAcl(filePath, label);
	}

	const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
	let fd: number;
	try {
		fd = openSync(filePath, openFlags);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === 'ENOENT' && missingOk) return undefined;
		if (code === 'ELOOP') {
			throw new TokenStoreError(
				`${label} at ${filePath} must be a regular file, not a symlink.`,
				`Remove the symlink at ${filePath} and re-run.`
			);
		}
		throw new TokenStoreError(
			`${label} at ${filePath} cannot be read.`,
			`Check permissions on ${filePath}.`
		);
	}

	try {
		const stats = fstatSync(fd);
		if (!stats.isFile()) {
			throw new TokenStoreError(
				`${label} at ${filePath} must be a regular file, not a symlink or directory.`,
				`Remove ${filePath} and re-run.`
			);
		}
		if (process.platform !== 'win32') {
			if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) {
				throw new TokenStoreError(
					`${label} at ${filePath} is not owned by the current user.`,
					`Ensure ${filePath} is owned by you with mode 600.`
				);
			}
			if ((stats.mode & 0o077) !== 0) {
				throw new TokenStoreError(
					`${label} at ${filePath} has overly broad permissions (readable or writable by group/others).`,
					`Run "chmod 600 ${filePath}" and try again.`
				);
			}
		}
		return readFileSync(fd, 'utf8');
	} catch (error) {
		if (error instanceof TokenStoreError) throw error;
		throw new TokenStoreError(
			`${label} at ${filePath} cannot be read.`,
			`Check permissions on ${filePath}.`
		);
	} finally {
		try {
			closeSync(fd);
		} catch {
			// Ignore close error.
		}
	}
}

function isValidStoredEntry(value: unknown): value is StoredOAuthToken {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
	const entry = value as Record<string, unknown>;
	if (
		typeof entry.resource !== 'string' ||
		typeof entry.issuer !== 'string' ||
		typeof entry.tokenEndpoint !== 'string' ||
		typeof entry.clientId !== 'string' ||
		!isValidBearerToken(entry.accessToken) ||
		typeof entry.updatedAt !== 'string'
	) {
		return false;
	}
	if (
		entry.clientAuthMethod !== 'none' &&
		entry.clientAuthMethod !== 'client_secret_basic' &&
		entry.clientAuthMethod !== 'client_secret_post'
	) {
		return false;
	}
	if (
		entry.refreshToken !== undefined &&
		(typeof entry.refreshToken !== 'string' || entry.refreshToken.length === 0)
	) {
		return false;
	}
	if (
		entry.expiresAt !== undefined &&
		(typeof entry.expiresAt !== 'number' || !Number.isFinite(entry.expiresAt))
	) {
		return false;
	}
	if (entry.scope !== undefined && typeof entry.scope !== 'string') return false;
	return true;
}

function lockPathFor(storePath: string): string {
	return `${storePath}.lock`;
}

function tryAcquireLockOnce(lockPath: string): boolean {
	try {
		const fd = openSync(
			lockPath,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
			TOKEN_FILE_MODE
		);
		try {
			writeSync(fd, `${process.pid}:${Date.now()}\n`);
		} finally {
			closeSync(fd);
		}
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
			throw new TokenStoreError(
				`Could not acquire lock for OAuth token store at ${lockPath}.`,
				`Check directory permissions for ${dirname(lockPath)}.`
			);
		}
		// Reclaim a stale lock left behind by a crashed process.
		try {
			const stat = lstatSync(lockPath);
			if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
				unlinkSync(lockPath);
			}
		} catch {
			// Lock disappeared or cannot be inspected; retry will resolve.
		}
		return false;
	}
}

function releaseLock(lockPath: string): void {
	try {
		unlinkSync(lockPath);
	} catch {
		// Ignore if already removed.
	}
}

function sleepSync(ms: number): void {
	const arr = new Int32Array(new SharedArrayBuffer(4));
	Atomics.wait(arr, 0, 0, ms);
}

/** Run `fn` while holding an exclusive cross-process lock beside `storePath` (synchronous). */
export function withTokenStoreLock<T>(storePath: string, fn: () => T): T {
	const dir = dirname(storePath);
	mkdirSync(dir, { recursive: true, mode: TOKEN_DIR_MODE });
	assertPrivateDirectory(dir, 'OAuth token store');

	const lockPath = lockPathFor(storePath);
	const deadline = Date.now() + LOCK_TIMEOUT_MS;
	while (!tryAcquireLockOnce(lockPath)) {
		if (Date.now() >= deadline) {
			throw new TokenStoreError(
				`Timed out waiting for OAuth token store lock at ${lockPath}.`,
				`If no other afd process is running, remove ${lockPath} and retry.`
			);
		}
		sleepSync(LOCK_RETRY_MS);
	}
	try {
		return fn();
	} finally {
		releaseLock(lockPath);
	}
}

/** Run async `fn` while holding an exclusive cross-process lock beside `storePath`. */
export async function withTokenStoreLockAsync<T>(
	storePath: string,
	fn: () => Promise<T>
): Promise<T> {
	const dir = dirname(storePath);
	mkdirSync(dir, { recursive: true, mode: TOKEN_DIR_MODE });
	assertPrivateDirectory(dir, 'OAuth token store');

	const lockPath = lockPathFor(storePath);
	const deadline = Date.now() + LOCK_TIMEOUT_MS;
	while (!tryAcquireLockOnce(lockPath)) {
		if (Date.now() >= deadline) {
			throw new TokenStoreError(
				`Timed out waiting for OAuth token store lock at ${lockPath}.`,
				`If no other afd process is running, remove ${lockPath} and retry.`
			);
		}
		await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
	}
	try {
		return await fn();
	} finally {
		releaseLock(lockPath);
	}
}

/** Read the token store, returning an empty store when `tokens.json` does not yet exist. */
export function readTokenStore(storePath = getTokenStorePath()): TokenStoreFile {
	assertPrivateDirectory(dirname(storePath), 'OAuth token store');
	const rawText = readPrivateRegularFile(storePath, 'OAuth token store', true);
	if (rawText === undefined) {
		return { version: TOKEN_STORE_VERSION, entries: Object.create(null) };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch {
		throw new TokenStoreError(
			`OAuth token store at ${storePath} is not valid JSON.`,
			`Remove ${storePath} and run "afd auth login" again.`
		);
	}
	if (
		typeof parsed !== 'object' ||
		parsed === null ||
		Array.isArray(parsed) ||
		(parsed as Record<string, unknown>).version !== TOKEN_STORE_VERSION
	) {
		throw new TokenStoreError(
			`OAuth token store at ${storePath} has an unsupported format or version.`,
			`Remove ${storePath} and run "afd auth login" again.`
		);
	}

	const rawEntries = (parsed as Record<string, unknown>).entries;
	const entries: Record<string, StoredOAuthToken> = Object.create(null);
	if (typeof rawEntries === 'object' && rawEntries !== null && !Array.isArray(rawEntries)) {
		for (const [key, value] of Object.entries(rawEntries)) {
			if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
			if (isValidStoredEntry(value) && sameResource(key, value.resource)) {
				entries[key] = value;
			}
		}
	}
	return { version: TOKEN_STORE_VERSION, entries };
}

/** Atomically write `store` to `storePath` with owner-only permissions established before writing bytes. */
export function writeTokenStore(store: TokenStoreFile, storePath = getTokenStorePath()): void {
	const dir = dirname(storePath);
	mkdirSync(dir, { recursive: true, mode: TOKEN_DIR_MODE });
	assertPrivateDirectory(dir, 'OAuth token store');
	assertPrivateRegularFile(storePath, 'OAuth token store');

	const tempPath = join(dir, `.tokens.${randomBytes(8).toString('hex')}.tmp`);
	const payload = `${JSON.stringify({ version: TOKEN_STORE_VERSION, entries: store.entries }, null, 2)}\n`;
	let fd: number | undefined;
	try {
		if (process.platform === 'win32') {
			// Create the file with its protected owner-only DACL at creation, stream bytes through
			// that same exclusive handle, and flush before renaming into place.
			writePrivateExclusiveWindowsFile(tempPath, payload);
		} else {
			// Create empty exclusive file first, establish owner-only permissions *before* writing bytes.
			fd = openSync(
				tempPath,
				constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
				TOKEN_FILE_MODE
			);
			chmodSync(tempPath, TOKEN_FILE_MODE);
			writeSync(fd, payload, 0, 'utf8');
			fsyncSync(fd);
			closeSync(fd);
			fd = undefined;
		}

		renameSync(tempPath, storePath);
	} catch (error) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Ignore secondary close error.
			}
		}
		try {
			unlinkSync(tempPath);
		} catch {
			// Ignore if temp file was never created or already renamed.
		}
		if (error instanceof TokenStoreError) throw error;
		throw new TokenStoreError(
			`Could not write OAuth token store at ${storePath}.`,
			`Check directory permissions for ${dir}.`
		);
	}
}

/** Look up the stored OAuth token for `serverUrl` (keyed by canonical resource URI). */
export function getStoredToken(
	serverUrl: string,
	storePath = getTokenStorePath()
): StoredOAuthToken | undefined {
	let key: string;
	try {
		key = canonicalResourceUri(serverUrl);
	} catch {
		return undefined;
	}
	const store = readTokenStore(storePath);
	return store.entries[key];
}

/** Persist an OAuth token entry under its canonical resource URI (serialized across processes). */
export function saveStoredToken(entry: StoredOAuthToken, storePath = getTokenStorePath()): void {
	const key = canonicalResourceUri(entry.resource);
	withTokenStoreLock(storePath, () => {
		const store = readTokenStore(storePath);
		store.entries[key] = { ...entry, resource: key };
		writeTokenStore(store, storePath);
	});
}

/** Persist an OAuth token entry when the caller already holds the store lock. */
export function saveStoredTokenUnlocked(
	entry: StoredOAuthToken,
	storePath = getTokenStorePath()
): void {
	const key = canonicalResourceUri(entry.resource);
	const store = readTokenStore(storePath);
	store.entries[key] = { ...entry, resource: key };
	writeTokenStore(store, storePath);
}

/** Remove the stored OAuth token for `serverUrl`. Returns true if an entry existed. */
export function deleteStoredToken(serverUrl: string, storePath = getTokenStorePath()): boolean {
	const key = canonicalResourceUri(serverUrl);
	return withTokenStoreLock(storePath, () => {
		const store = readTokenStore(storePath);
		if (!(key in store.entries)) return false;
		delete store.entries[key];
		writeTokenStore(store, storePath);
		return true;
	});
}

/**
 * Remove the stored OAuth token for `serverUrl` ONLY if its stored `refreshToken` still equals
 * `expectedRefreshToken` (caller already holds the store lock). Prevents a stale refresh failure
 * from clobbering a token rotated by another process.
 */
export function deleteStoredTokenIfRefreshMatchesUnlocked(
	serverUrl: string,
	expectedRefreshToken: string,
	storePath = getTokenStorePath()
): boolean {
	const key = canonicalResourceUri(serverUrl);
	const store = readTokenStore(storePath);
	const current = store.entries[key];
	if (!current || current.refreshToken !== expectedRefreshToken) return false;
	delete store.entries[key];
	writeTokenStore(store, storePath);
	return true;
}

/** Remove every stored OAuth token. Returns the number of removed entries. */
export function clearStoredTokens(storePath = getTokenStorePath()): number {
	return withTokenStoreLock(storePath, () => {
		const store = readTokenStore(storePath);
		const count = Object.keys(store.entries).length;
		if (count === 0) return 0;
		writeTokenStore({ version: TOKEN_STORE_VERSION, entries: Object.create(null) }, storePath);
		return count;
	});
}

/** Return secret-free summaries of all stored tokens. */
export function listStoredTokens(storePath = getTokenStorePath()): StoredOAuthTokenSummary[] {
	const store = readTokenStore(storePath);
	return Object.values(store.entries)
		.map((entry) => ({
			resource: entry.resource,
			issuer: entry.issuer,
			clientId: entry.clientId,
			clientAuthMethod: entry.clientAuthMethod,
			...(entry.scope !== undefined ? { scope: entry.scope } : {}),
			...(entry.expiresAt !== undefined ? { expiresAt: entry.expiresAt } : {}),
			hasRefreshToken: Boolean(entry.refreshToken),
			updatedAt: entry.updatedAt,
		}))
		.sort((a, b) => a.resource.localeCompare(b.resource));
}

/**
 * Read a client secret from an owner-only regular file (`--client-secret-file`).
 * Strips at most one trailing line break; never echoes the secret in any error.
 */
export function readSecretFile(filePath: string): string {
	const raw = readPrivateRegularFile(filePath, 'Client secret file', false);
	const value = (raw ?? '').replace(/\r?\n$/, '');
	if (!value) {
		throw new TokenStoreError(
			`Client secret file at ${filePath} is empty.`,
			'Write the OAuth client secret to the file or use AFD_OAUTH_CLIENT_SECRET.'
		);
	}
	return value;
}
