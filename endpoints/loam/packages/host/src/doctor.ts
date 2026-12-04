/**
 * @fileoverview `loam-host doctor` (phase 6 specification, 3.8 and section 9): runs `check`, then opens both
 * `<data>/loam.sqlite` and `<data>/auth.sqlite` strictly read-only without ever taking or opening `lock.sqlite`:
 * reports the lock's holder from `.lock`, the organization binding and `IDENTITY_BINDING_MISMATCH`, the workspace
 * store's readability, each mounted `http` instance's reachability with its bearer (`MOUNT_UNREACHABLE` or
 * `MOUNT_UNAUTHORIZED`, never the token), the data directory's files and sizes, and which of them to back up.
 */

import { existsSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { MountAccess } from '@lushly-dev/loam-deployment';
import { readServerConfig, type ServerConfigV1 } from '@lushly-dev/loam-manifest/server';
import {
	BACKUP_FILES,
	backupIsStale,
	backupsDirectory,
	listBackups,
	newestBackup,
} from './backup.js';
import { checkHost } from './check.js';
import type { HostFinding } from './errors.js';
import { type LockInfo, readLockInfo } from './lock.js';

const DEFAULT_PROBE_TIMEOUT_MS = 5_000;

export interface DataFile {
	/** The path in the data directory, `/`-separated; a directory ends with `/`. */
	path: string;
	/** Bytes: a directory's is the sum of the files below it. */
	bytes: number;
}

export interface DoctorBinding {
	readonly workspace: string;
	readonly organizationId: string;
	readonly organizationSlug: string | null;
	readonly expectedSlug: string;
	readonly matches: boolean;
}

export interface DoctorStore {
	readonly exists: boolean;
	readonly readable: boolean;
	readonly records?: number;
}

export interface DoctorMount {
	readonly instance: string;
	readonly reachable: boolean;
	readonly code?: 'MOUNT_UNREACHABLE' | 'MOUNT_UNAUTHORIZED';
}

export interface DoctorReport {
	refusals: HostFinding[];
	warnings: HostFinding[];
	/** `.lock`'s holder, or `null` when there is none or it cannot be read. Informational only. */
	lock: LockInfo | null;
	/** The workspace's pinned organization binding from `auth.sqlite` (read-only), or `null` if absent. */
	binding: DoctorBinding | null;
	/** Read-only check of `loam.sqlite` without taking the lock. */
	store: DoctorStore;
	/** Reachability of each enabled `http` mounted instance using its resolved bearer (never reporting the token). */
	mounts: DoctorMount[];
	/** The data directory's top-level entries, or `null` when it does not exist yet. */
	files: DataFile[] | null;
	/** Which files to back up, and whether each exists yet. */
	backup: Array<{ path: string; exists: boolean }>;
	/** The server's own backups (4.1): where they go, how many complete sets there are, and when the newest was made. */
	backups: DoctorBackups;
}

export interface DoctorBackups {
	readonly enabled: boolean;
	readonly directory: string;
	readonly sets: number;
	readonly newest: string | null;
}

/** `read`'s answer, or `gone` when what it reads no longer exists: a server that runs removes files as `doctor` walks. */
async function unlessGone<T>(read: Promise<T>, gone: T): Promise<T> {
	try {
		return await read;
	} catch (cause) {
		if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return gone;
		throw cause;
	}
}

async function bytesBelow(path: string): Promise<number> {
	const info = await unlessGone(lstat(path), undefined);
	if (!info?.isDirectory()) return info?.isFile() ? info.size : 0;
	let total = 0;
	for (const entry of await unlessGone(readdir(path), []))
		total += await bytesBelow(join(path, entry));
	return total;
}

async function listData(data: string): Promise<DataFile[] | null> {
	let entries: string[];
	try {
		entries = (await readdir(data)).sort();
	} catch {
		return null;
	}
	const files: DataFile[] = [];
	for (const name of entries) {
		const path = join(data, name);
		const info = await unlessGone(lstat(path), undefined);
		if (!info) continue;
		files.push({ path: info.isDirectory() ? `${name}/` : name, bytes: await bytesBelow(path) });
	}
	return files;
}

/**
 * Reads the workspace binding from `<data>/auth.sqlite` strictly read-only without opening or taking `lock.sqlite`.
 * Adds an `IDENTITY_BINDING_MISMATCH` warning when the bound organization is missing or its slug differs, and a
 * redacted warning when `auth.sqlite` exists but cannot be opened or queried.
 */
function inspectAuthBinding(
	data: string,
	workspace: string | undefined,
	expectedSlug: string | undefined,
	warnings: HostFinding[]
): DoctorBinding | null {
	if (!workspace || !expectedSlug) return null;
	const authFile = join(data, 'auth.sqlite');
	if (!existsSync(authFile)) return null;
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(authFile, { readOnly: true });
		const bindingRow = db
			.prepare('SELECT organizationId FROM loam_binding WHERE workspace = ?')
			.get(workspace) as { organizationId: string } | undefined;
		if (!bindingRow) {
			warnings.push({
				code: 'HOST_NOT_BOOTSTRAPPED',
				key: 'identity.organization',
				message: `\`auth.sqlite\` exists but holds no organization binding for workspace \`${workspace}\`.`,
				suggestion: 'Run `loam-host bootstrap` before starting the server.',
			});
			return null;
		}
		const orgRow = db
			.prepare('SELECT slug FROM organization WHERE id = ?')
			.get(bindingRow.organizationId) as { slug: string } | undefined;
		const actualSlug = orgRow?.slug ?? null;
		const matches = actualSlug === expectedSlug;
		if (!matches) {
			warnings.push({
				code: 'IDENTITY_BINDING_MISMATCH',
				key: 'identity.organization',
				message:
					actualSlug === null
						? `Workspace \`${workspace}\` is bound to organization \`${bindingRow.organizationId}\`, which does not exist in \`auth.sqlite\`.`
						: `Workspace \`${workspace}\` is bound to organization \`${actualSlug}\`, not the deployment's \`${expectedSlug}\`.`,
				suggestion:
					'Fix the binding on the server or match `[identity] organization` to the bound slug.',
			});
		}
		return {
			workspace,
			organizationId: bindingRow.organizationId,
			organizationSlug: actualSlug,
			expectedSlug,
			matches,
		};
	} catch {
		warnings.push({
			code: 'HOST_CONFIG_INVALID',
			key: 'auth.sqlite',
			message: '`auth.sqlite` exists but could not be opened or read strictly read-only.',
			suggestion: 'Check file permissions and SQLite integrity on `auth.sqlite`.',
		});
		return null;
	} finally {
		db?.close();
	}
}

interface WorkspaceAppRecord {
	readonly id?: unknown;
	readonly listed?: unknown;
	readonly overrides?: unknown;
}

/**
 * Validates that a `workspace-app` row read from `loam.sqlite` matches `WorkspaceAppV1`'s contract
 * (`listed`: non-empty generation string; `overrides`: plain object with `enabled` either omitted or `true`).
 * Malformed or missing rows fail closed so `doctor` never sends a mount bearer on unverified rows.
 */
function isEnabledWorkspaceApp(record: WorkspaceAppRecord | undefined): boolean {
	if (!record || typeof record !== 'object') return false;
	if (typeof record.listed !== 'string' || record.listed.length === 0) return false;
	if (
		typeof record.overrides !== 'object' ||
		record.overrides === null ||
		Array.isArray(record.overrides)
	) {
		return false;
	}
	const { enabled } = record.overrides as { enabled?: unknown };
	if (enabled !== undefined && typeof enabled !== 'boolean') return false;
	return enabled !== false;
}

/**
 * Opens `<data>/loam.sqlite` strictly read-only via `SqliteAdapter({ readOnly: true })` (11c), returning both the
 * store health and the map of `workspace-app` records so `doctor` probes only enabled mounts (matching `relay/route.ts`).
 */
async function inspectWorkspaceStore(
	data: string,
	warnings: HostFinding[]
): Promise<{ store: DoctorStore; workspaceApps: Map<string, WorkspaceAppRecord> | null }> {
	const loamFile = join(data, 'loam.sqlite');
	if (!existsSync(loamFile))
		return { store: { exists: false, readable: false }, workspaceApps: null };
	let adapter: { close(): void } | undefined;
	try {
		const { SqliteAdapter } = await import('@lushly-dev/local-db/sqlite');
		const opened = new SqliteAdapter({ path: loamFile, readOnly: true });
		adapter = opened;
		const [projects, apps] = await Promise.all([
			opened.list('project'),
			opened.list<WorkspaceAppRecord>('workspace-app'),
		]);
		const workspaceApps = new Map<string, WorkspaceAppRecord>();
		for (const row of apps.data) {
			if (typeof row.id === 'string') workspaceApps.set(row.id, row);
		}
		return {
			store: { exists: true, readable: true, records: projects.data.length },
			workspaceApps,
		};
	} catch {
		warnings.push({
			code: 'HOST_CONFIG_INVALID',
			key: 'loam.sqlite',
			message: '`loam.sqlite` exists but could not be opened read-only.',
			suggestion: 'Check file permissions and SQLite integrity on `loam.sqlite`.',
		});
		return { store: { exists: true, readable: false }, workspaceApps: null };
	} finally {
		adapter?.close();
	}
}

const MAX_PROBE_BODY_BYTES = 256 * 1024;
const CLEANUP_TIMEOUT_MS = 3_000;

/**
 * Probes one mounted `http` instance with its resolved bearer using AFD's `StreamableHttpTransport` (`mode: 'auto'`),
 * matching `relay/catalogs.ts`'s modern `server/discover` (`Mcp-Method`, `_meta`) and legacy `initialize` negotiation
 * including streaming SSE frames. Never follows redirects, caps response bytes, cleans up any issued legacy session in
 * `finally`, and never logs or returns the bearer.
 */
async function probeMount(
	mount: MountAccess,
	fetcher: typeof fetch,
	timeoutMs: number
): Promise<DoctorMount> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	timer.unref?.();
	const session: { id?: string } = {};
	let authRefused = false;
	const probeFetch: typeof fetch = async (input, init) => {
		if (authRefused) throw new Error('MOUNT_UNAUTHORIZED');
		if ((init?.method ?? 'GET').toUpperCase() === 'GET') return new Response(null, { status: 405 });
		const signal = init?.signal
			? AbortSignal.any([init.signal, controller.signal])
			: controller.signal;
		const response = await fetcher(input, { ...init, redirect: 'manual', signal });
		const issued = response.headers.get('mcp-session-id');
		if (issued) session.id = issued;
		if (response.status === 401 || response.status === 403) {
			authRefused = true;
			await response.body?.cancel().catch(() => {});
			throw new Error('MOUNT_UNAUTHORIZED');
		}
		if (!response.body) return response;
		let read = 0;
		const limited = response.body.pipeThrough(
			new TransformStream<Uint8Array, Uint8Array>({
				transform(chunk, streamController) {
					read += chunk.byteLength;
					if (read > MAX_PROBE_BODY_BYTES) {
						streamController.error(new Error('Probe answer exceeded size limit'));
					} else {
						streamController.enqueue(chunk);
					}
				},
			})
		);
		return new Response(limited, { status: response.status, headers: response.headers });
	};
	const { StreamableHttpTransport } = await import('@lushly-dev/afd-client/streamable-http');
	const transport = new StreamableHttpTransport(mount.url, {
		clientName: 'loam-host-doctor',
		clientVersion: '0.1.0',
		mode: 'auto',
		fetch: probeFetch,
		...(mount.bearer !== undefined ? { headers: { authorization: `Bearer ${mount.bearer}` } } : {}),
	});
	try {
		await transport.connect(controller.signal);
		if (transport.protocolVersion === undefined) {
			return { instance: mount.instance, reachable: false, code: 'MOUNT_UNREACHABLE' };
		}
		return { instance: mount.instance, reachable: true };
	} catch {
		return {
			instance: mount.instance,
			reachable: false,
			code: authRefused ? 'MOUNT_UNAUTHORIZED' : 'MOUNT_UNREACHABLE',
		};
	} finally {
		clearTimeout(timer);
		const negotiatedVersion = transport.protocolVersion;
		transport.disconnect();
		if (session.id !== undefined) {
			const cleanup = await fetcher(mount.url, {
				method: 'DELETE',
				redirect: 'manual',
				signal: AbortSignal.timeout(Math.min(timeoutMs, CLEANUP_TIMEOUT_MS)),
				headers: {
					'mcp-session-id': session.id,
					...(negotiatedVersion !== undefined ? { 'mcp-protocol-version': negotiatedVersion } : {}),
					...(mount.bearer !== undefined ? { authorization: `Bearer ${mount.bearer}` } : {}),
				},
			}).catch(() => undefined);
			await cleanup?.body?.cancel().catch(() => {});
		}
	}
}

/** Reads the backups' directory and warns when the newest set is too old, once the server has data to back up. */
async function inspectBackups(
	server: ServerConfigV1,
	hasData: boolean,
	warnings: HostFinding[]
): Promise<DoctorBackups> {
	const directory = backupsDirectory(server);
	const read = readServerConfig(server);
	const enabled = read.ok && read.backups.enabled;
	let sets: Awaited<ReturnType<typeof listBackups>> = [];
	let readable = true;
	try {
		sets = await listBackups(directory);
	} catch {
		readable = false;
	}
	const now = Date.now();
	const newest = newestBackup(sets, now);
	if (read.ok && enabled && hasData && backupIsStale(newest, read.backups, now)) {
		warnings.push({
			code: 'HOST_BACKUP_STALE',
			key: 'backups',
			message: !readable
				? 'The backups directory cannot be read.'
				: newest
					? `The newest backup is from ${new Date(newest.time).toISOString()}, over two intervals ago.`
					: sets.length > 0
						? "Every backup is dated after this machine's clock."
						: 'There is no backup yet.',
			suggestion:
				"Run the server, which backs up soon after it starts, and read its log for `backup-failed`: a full disk or the directory's permissions are the usual cause.",
		});
	}
	return {
		enabled,
		directory,
		sets: sets.length,
		newest: newest ? new Date(newest.time).toISOString() : null,
	};
}

export async function doctorReport(options: {
	server: ServerConfigV1;
	deployment: string;
	environment?: NodeJS.ProcessEnv;
	fetch?: typeof fetch;
	probeTimeoutMs?: number;
}): Promise<DoctorReport> {
	const { refusals, warnings, analysis } = await checkHost({
		server: options.server,
		deployment: options.deployment,
		purpose: 'start',
		...(options.environment ? { environment: options.environment } : {}),
	});
	const expectedSlug =
		analysis?.identity?.mode === 'provider' ? analysis.identity.organization : undefined;
	const binding = inspectAuthBinding(
		options.server.data,
		analysis?.workspace?.id,
		expectedSlug,
		warnings
	);
	const { store, workspaceApps } = await inspectWorkspaceStore(options.server.data, warnings);
	const mounts: DoctorMount[] = [];
	const fetcher = options.fetch ?? globalThis.fetch;
	const timeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
	const configuredMounts = analysis?.mounts ?? [];
	if (configuredMounts.length > 0 && !workspaceApps) {
		// Fail closed like `relay/route.ts:238`: never send mount bearers unless `loam.sqlite` affirmatively confirms
		// each mount's `workspace-app` record is listed and enabled.
		if (!store.exists) {
			warnings.push({
				code: 'HOST_CONFIG_INVALID',
				key: 'loam.sqlite',
				message:
					'Configured mounted instances were not probed because `loam.sqlite` does not exist yet to confirm they are enabled.',
				suggestion: 'Start the host once or verify `loam.sqlite` before probing mounted instances.',
			});
		}
	} else {
		for (const mount of configuredMounts) {
			const record = workspaceApps?.get(mount.instance);
			if (!isEnabledWorkspaceApp(record)) {
				continue;
			}
			const probed = await probeMount(mount, fetcher, timeoutMs);
			mounts.push(probed);
			if (!probed.reachable && probed.code) {
				warnings.push({
					code: probed.code,
					key: `apps.${probed.instance}`,
					message:
						probed.code === 'MOUNT_UNAUTHORIZED'
							? `Mounted instance \`${probed.instance}\` refused its configured bearer.`
							: `Mounted instance \`${probed.instance}\` could not be reached.`,
					suggestion:
						probed.code === 'MOUNT_UNAUTHORIZED'
							? 'Check the bearer credential for this instance.'
							: 'Check that the mounted instance is running and reachable from this server.',
				});
			}
		}
	}
	const files = await listData(options.server.data);
	const hasData = BACKUP_FILES.every((path) => files?.some((file) => file.path === path));
	const backups = await inspectBackups(options.server, hasData, warnings);
	return {
		refusals,
		warnings,
		lock: readLockInfo(options.server.data),
		binding,
		store,
		mounts,
		files,
		backup: BACKUP_FILES.map((path) => ({
			path,
			exists: files?.some((file) => file.path === path) ?? false,
		})),
		backups,
	};
}
