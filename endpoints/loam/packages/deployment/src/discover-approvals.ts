/**
 * @fileoverview Optional live discovery for `deployment check --discover` (phase 5 specification,
 * #3583): discovers `approvals = "shell"` mounted instances over HTTP or stdio before deployment
 * so held commands lacking a `preview` (or previews pointing to non-reads / missing input keys)
 * are refused by `deployment check` rather than waiting for runtime discovery.
 *
 * Nothing of a location, a credential or a command line reaches any finding message.
 */

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { ManifestV5 } from '@lushly-dev/loam-manifest';
import { deriveMutation, mountCommandName } from '@lushly-dev/loam-manifest/validate';
import type {
	DeploymentFinding,
	InstanceEffect,
	MountAccess,
	StdioMountAccess,
} from './deployment-analysis.js';
import { appKey } from './deployment-analysis.js';

const DISCOVERY_DEADLINE_MS = 10_000;
const RESPONSE_MAX_BYTES = 4 * 1024 * 1024;
const MAX_COMMANDS = 1_000;
const PLAIN_MCP_MAX_PAGES = 5;
const PLAIN_MCP_MAX_COMMANDS = 200;
const DETAIL_BATCH = 10;
const WARNING_NAME_MAX = 256;
const MODERN_VERSION = '2026-07-28';
const LEGACY_VERSION = '2025-06-18';
const MODERN_META = Object.freeze({
	'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
	'io.modelcontextprotocol/clientCapabilities': {},
	'io.modelcontextprotocol/clientInfo': { name: 'loam-cli', version: '1' },
});
const STDIO_ENV_KEYS = [
	'PATH',
	'HOME',
	'USERPROFILE',
	'SystemRoot',
	'WINDIR',
	'TEMP',
	'TMP',
	'TMPDIR',
	'LANG',
	'PATHEXT',
	'APPDATA',
	'LOCALAPPDATA',
	'ComSpec',
] as const;
/**
 * Kept on Windows alone, as the desktop's `mounts.rs` keeps them: without them a child that starts a process through
 * the shell writes a literal `%SystemDrive%` folder into its working directory (#3947).
 */
const WINDOWS_STDIO_ENV_KEYS = ['SystemDrive', 'ProgramData'] as const;

/** The variables a `stdio` mount's process keeps from this one's environment, on `platform`. */
export function stdioEnvKeys(platform: NodeJS.Platform = process.platform): readonly string[] {
	return platform === 'win32' ? [...STDIO_ENV_KEYS, ...WINDOWS_STDIO_ENV_KEYS] : STDIO_ENV_KEYS;
}

export type DiscoverInstanceFailureCode =
	| 'MOUNT_UNREACHABLE'
	| 'MOUNT_UNAUTHORIZED'
	| 'MOUNT_TIMEOUT'
	| 'MOUNT_NOT_AFD'
	| 'MOUNT_RESULT_INVALID';

export interface DiscoveredCommand {
	/** Final mounted command name (after prefix and manifest overrides). */
	name: string;
	mutation?: boolean;
	destructive?: boolean;
	approval?: 'required';
	inputSchema?: unknown;
}

export interface DiscoverInstanceRequest {
	instance: string;
	entry: InstanceEffect['entry'];
	manifest?: ManifestV5;
	prefix?: string;
	transport?: 'http' | 'stdio';
	mount?: MountAccess;
	stdio?: StdioMountAccess;
}

export type DiscoverInstanceResult =
	| { ok: true; commands: readonly DiscoveredCommand[] }
	| { ok: false; code: DiscoverInstanceFailureCode };

/** Injectable discovery port for `analyzeDeployment(..., { discover })` / `deployment check --discover`. */
export type DiscoveryPort = (request: DiscoverInstanceRequest) => Promise<DiscoverInstanceResult>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const isMetaTool = (name: string): boolean => /^\s*afd[^a-z0-9]/i.test(name);

const FAILURE_COPY: Readonly<
	Record<DiscoverInstanceFailureCode, { message: string; suggestion: string }>
> = {
	MOUNT_UNREACHABLE: {
		message: 'The `approvals = "shell"` instance could not be reached for discovery.',
		suggestion: 'Start the instance and re-run `loam deployment check --discover`.',
	},
	MOUNT_UNAUTHORIZED: {
		message: 'The `approvals = "shell"` instance refused its credential during discovery.',
		suggestion: "Check the deployment's credential reference; the token itself is never shown.",
	},
	MOUNT_TIMEOUT: {
		message: 'The `approvals = "shell"` instance did not answer discovery in time.',
		suggestion: 'Check that the instance is healthy and re-run `loam deployment check --discover`.',
	},
	MOUNT_NOT_AFD: {
		message: 'The `approvals = "shell"` instance did not answer `afd-help` with a CommandResult.',
		suggestion: 'Ensure the instance serves AFD commands (`afd-help` and `afd-detail`).',
	},
	MOUNT_RESULT_INVALID: {
		message:
			'The `approvals = "shell"` instance returned an invalid MCP response during discovery.',
		suggestion: "Report this to the server's owner.",
	},
};

function previewSpecOf(
	entry: InstanceEffect['entry'],
	command: string
): { command: string; input: readonly string[] } | undefined {
	if (!('approvals' in entry) || entry.approvals !== 'shell') return undefined;
	const named = entry.commands?.[command] as { preview?: unknown } | undefined;
	const preview = named?.preview;
	if (!isRecord(preview) || typeof preview.command !== 'string' || !Array.isArray(preview.input))
		return undefined;
	const input = preview.input.filter((key): key is string => typeof key === 'string');
	return input.length > 0 ? { command: preview.command, input } : undefined;
}

function releasableRead(command: DiscoveredCommand | undefined): boolean {
	return (
		command !== undefined &&
		command.mutation === false &&
		command.destructive !== true &&
		command.approval !== 'required'
	);
}

/**
 * Checks a discovered `approvals = "shell"` instance for held commands lacking a `preview` and
 * previews that do not name a releasable read or reference missing input keys.
 */
export function approvalsDiscoveryFindings(
	effect: InstanceEffect,
	result: DiscoverInstanceResult
): DeploymentFinding[] {
	if (!result.ok) {
		const copy = FAILURE_COPY[result.code];
		return [
			{
				code: result.code,
				key: appKey(effect.id, '/approvals'),
				message: copy.message,
				suggestion: copy.suggestion,
			},
		];
	}
	const found: DeploymentFinding[] = [];
	const byName = new Map(result.commands.map((command) => [command.name, command]));
	for (const command of result.commands) {
		const spec = previewSpecOf(effect.entry, command.name);
		const shown = command.name.slice(0, WARNING_NAME_MAX);
		if (command.approval === 'required' && !spec) {
			found.push({
				code: 'INSTANCE_APPROVAL_UNRELEASED',
				key: appKey(effect.id, `/commands/${command.name}`),
				message: `\`${shown}\` needs a person's approval, and its entry names no preview, so Loam never releases it.`,
				suggestion: `Give it \`commands."${shown}".preview = { command = "<a read of this instance>", input = ["<key>"] }\`.`,
			});
			continue;
		}
		if (!spec) continue;
		const properties = (command.inputSchema as { properties?: unknown } | undefined)?.properties;
		const missing = spec.input.filter(
			(key) => !isRecord(properties) || !Object.hasOwn(properties, key)
		);
		if (missing.length > 0) {
			found.push({
				code: 'INSTANCE_PREVIEW_INVALID',
				key: appKey(effect.id, `/commands/${command.name}/preview/input`),
				message: `The preview of \`${shown}\` reads \`${missing.join(', ').slice(0, WARNING_NAME_MAX)}\`, which its input does not name, so Loam refuses it before asking.`,
				suggestion:
					"List under `preview.input` only keys of the command's own input, as its server reports it.",
			});
		}
		const target = byName.get(spec.command);
		if (!releasableRead(target)) {
			found.push({
				code: 'INSTANCE_PREVIEW_INVALID',
				key: appKey(effect.id, `/commands/${command.name}/preview/command`),
				message: `The preview of \`${shown}\` names \`${spec.command.slice(0, WARNING_NAME_MAX)}\`, which is not a read this instance reported.`,
				suggestion:
					'Name a read of the same instance, by its final name, that shows what the command will do.',
			});
		}
	}
	return found;
}

class DiscoveryError extends Error {
	constructor(readonly code: DiscoverInstanceFailureCode) {
		super(code);
	}
}

interface JsonRpcSession {
	request(method: string, params: Record<string, unknown>): Promise<unknown>;
	notify(method: string, params?: Record<string, unknown>): Promise<void>;
	close(): Promise<void>;
}

function extractSseResponse(text: string, expectedId: number): unknown {
	const events = text.split(/\r?\n\r?\n/);
	for (const event of events) {
		const dataLines = event
			.split(/\r?\n/)
			.filter((line) => line.startsWith('data:'))
			.map((line) => {
				const rest = line.slice(5);
				return rest.startsWith(' ') ? rest.slice(1) : rest;
			});
		if (dataLines.length === 0) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(dataLines.join('\n'));
		} catch {
			throw new DiscoveryError('MOUNT_RESULT_INVALID');
		}
		if (isRecord(parsed) && parsed.id === expectedId && ('result' in parsed || 'error' in parsed)) {
			return parsed;
		}
	}
	throw new DiscoveryError('MOUNT_RESULT_INVALID');
}

async function readBoundedText(response: Response): Promise<string> {
	const body = response.body;
	if (!body) return response.text();
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > RESPONSE_MAX_BYTES) {
				void reader.cancel().catch(() => {});
				throw new DiscoveryError('MOUNT_RESULT_INVALID');
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const combined = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(combined);
}

function createHttpSession(
	mount: MountAccess,
	signal: AbortSignal
): JsonRpcSession & {
	setModern(modern: boolean): void;
} {
	let nextId = 0;
	let modern = false;
	let sessionId: string | undefined;

	const post = async (
		method: string,
		params: Record<string, unknown>,
		id?: number
	): Promise<unknown> => {
		const sentParams =
			modern && id !== undefined
				? { ...params, _meta: { ...(isRecord(params._meta) ? params._meta : {}), ...MODERN_META } }
				: params;
		const payload: Record<string, unknown> =
			id !== undefined
				? { jsonrpc: '2.0', id, method, params: sentParams }
				: { jsonrpc: '2.0', method, ...(Object.keys(params).length > 0 ? { params } : {}) };
		const headers: Record<string, string> = {
			Accept: 'application/json, text/event-stream',
			'Content-Type': 'application/json',
		};
		if (mount.bearer) headers.Authorization = `Bearer ${mount.bearer}`;
		if (modern && id !== undefined) {
			headers['MCP-Protocol-Version'] = MODERN_VERSION;
			headers['Mcp-Method'] = method;
			if (method === 'tools/call' && typeof params.name === 'string') {
				headers['Mcp-Name'] = params.name;
			}
		} else if (sessionId) {
			headers['Mcp-Session-Id'] = sessionId;
		}
		let response: Response;
		try {
			response = await fetch(mount.url, {
				method: 'POST',
				redirect: 'error',
				headers,
				body: JSON.stringify(payload),
				signal,
			});
		} catch {
			throw new DiscoveryError(signal.aborted ? 'MOUNT_TIMEOUT' : 'MOUNT_UNREACHABLE');
		}
		if (response.status === 401 || response.status === 403) {
			throw new DiscoveryError('MOUNT_UNAUTHORIZED');
		}
		if (!response.ok) {
			throw new DiscoveryError('MOUNT_UNREACHABLE');
		}
		if (method === 'initialize') {
			const sid = response.headers.get('Mcp-Session-Id');
			if (sid) sessionId = sid;
		}
		if (id === undefined) return undefined;
		const contentType = (response.headers.get('Content-Type') ?? '').toLowerCase();
		const text = await readBoundedText(response);
		const message = contentType.startsWith('text/event-stream')
			? extractSseResponse(text, id)
			: (() => {
					try {
						return JSON.parse(text);
					} catch {
						throw new DiscoveryError('MOUNT_RESULT_INVALID');
					}
				})();
		if (
			!isRecord(message) ||
			message.id !== id ||
			message.error !== undefined ||
			!('result' in message)
		) {
			throw new DiscoveryError('MOUNT_RESULT_INVALID');
		}
		return message.result;
	};

	return {
		setModern(value: boolean) {
			modern = value;
		},
		request(method, params) {
			return post(method, params, ++nextId);
		},
		async notify(method, params = {}) {
			await post(method, params);
		},
		async close() {
			const sid = sessionId;
			sessionId = undefined;
			if (!sid) return;
			const headers: Record<string, string> = { 'Mcp-Session-Id': sid };
			if (mount.bearer) headers.Authorization = `Bearer ${mount.bearer}`;
			await fetch(mount.url, {
				method: 'DELETE',
				redirect: 'error',
				headers,
				signal: AbortSignal.timeout(2_000),
			}).catch(() => {});
		},
	};
}

function createStdioSession(
	stdio: StdioMountAccess,
	signal: AbortSignal
): JsonRpcSession & {
	setModern(modern: boolean): void;
} {
	const [program, ...args] = stdio.command;
	if (!program) throw new DiscoveryError('MOUNT_UNREACHABLE');
	const env: Record<string, string> = {};
	for (const key of stdioEnvKeys()) {
		const value = process.env[key];
		if (value !== undefined) env[key] = value;
	}
	const child = spawn(program, args, {
		...(stdio.cwd ? { cwd: stdio.cwd } : {}),
		env,
		stdio: ['pipe', 'pipe', 'ignore'],
	});
	let nextId = 0;
	let modern = false;
	let closed = false;
	const pending = new Map<
		number,
		{ resolve: (value: unknown) => void; reject: (error: DiscoveryError) => void }
	>();

	const failAll = (code: DiscoverInstanceFailureCode) => {
		closed = true;
		for (const waiter of pending.values()) waiter.reject(new DiscoveryError(code));
		pending.clear();
	};

	child.on('error', () => failAll('MOUNT_UNREACHABLE'));
	child.on('exit', () => failAll(signal.aborted ? 'MOUNT_TIMEOUT' : 'MOUNT_UNREACHABLE'));
	// Node emits EPIPE on child.stdin as a stream 'error' event even when write() has a callback.
	child.stdin.on('error', () => failAll('MOUNT_UNREACHABLE'));
	child.stdout.on('error', () => failAll('MOUNT_UNREACHABLE'));
	signal.addEventListener(
		'abort',
		() => {
			failAll('MOUNT_TIMEOUT');
			child.kill();
		},
		{ once: true }
	);

	const rl = createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
	rl.on('line', (line) => {
		if (!line.trim()) return;
		if (Buffer.byteLength(line, 'utf8') > RESPONSE_MAX_BYTES) {
			failAll('MOUNT_RESULT_INVALID');
			return;
		}
		let message: unknown;
		try {
			message = JSON.parse(line);
		} catch {
			return;
		}
		if (!isRecord(message) || typeof message.id !== 'number') return;
		const waiter = pending.get(message.id);
		if (!waiter) return;
		pending.delete(message.id);
		if (message.error !== undefined || !('result' in message)) {
			waiter.reject(new DiscoveryError('MOUNT_RESULT_INVALID'));
		} else {
			waiter.resolve(message.result);
		}
	});

	return {
		setModern(value: boolean) {
			modern = value;
		},
		request(method, params) {
			if (closed || signal.aborted) {
				return Promise.reject(
					new DiscoveryError(signal.aborted ? 'MOUNT_TIMEOUT' : 'MOUNT_UNREACHABLE')
				);
			}
			const id = ++nextId;
			const sentParams = modern
				? { ...params, _meta: { ...(isRecord(params._meta) ? params._meta : {}), ...MODERN_META } }
				: params;
			const line = `${JSON.stringify({ jsonrpc: '2.0', id, method, params: sentParams })}\n`;
			return new Promise((resolve, reject) => {
				pending.set(id, { resolve, reject });
				child.stdin.write(line, (err) => {
					if (err) {
						pending.delete(id);
						reject(new DiscoveryError('MOUNT_UNREACHABLE'));
					}
				});
			});
		},
		notify(method, params = {}) {
			if (closed || signal.aborted) return Promise.resolve();
			const line = `${JSON.stringify({
				jsonrpc: '2.0',
				method,
				...(Object.keys(params).length > 0 ? { params } : {}),
			})}\n`;
			return new Promise((resolve, reject) => {
				child.stdin.write(line, (err) => {
					if (err) reject(new DiscoveryError('MOUNT_UNREACHABLE'));
					else resolve();
				});
			});
		},
		async close() {
			rl.close();
			if (!child.killed) child.kill();
		},
	};
}

function toolResultBody(result: unknown): unknown {
	if (!isRecord(result)) return undefined;
	if (result.structuredContent !== undefined) return result.structuredContent;
	const text = Array.isArray(result.content)
		? result.content.find((part) => isRecord(part) && part.type === 'text')?.text
		: undefined;
	if (typeof text !== 'string') return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

async function callMetaTool(
	session: JsonRpcSession,
	name: string,
	args: Record<string, unknown>
): Promise<Record<string, unknown>> {
	let answer: unknown;
	try {
		answer = await session.request('tools/call', { name, arguments: args });
	} catch (cause) {
		if (cause instanceof DiscoveryError) {
			throw new DiscoveryError(
				cause.code === 'MOUNT_RESULT_INVALID' ? 'MOUNT_NOT_AFD' : cause.code
			);
		}
		throw new DiscoveryError('MOUNT_UNREACHABLE');
	}
	const body = toolResultBody(answer);
	if (!isRecord(body) || body.success !== true) throw new DiscoveryError('MOUNT_NOT_AFD');
	return body;
}

/**
 * Monotonic mutation/destructive derivation matching `mounted.ts`'s `flagsOf`:
 * a server-reported `mutation: true` or `destructive: true` can never be downgraded by manifest or
 * entry overrides, and a mutating manifest `effects` can never be downgraded by an entry override.
 */
function monotonicFlags(
	reported: { mutation?: boolean; destructive?: boolean },
	manifestEffects: readonly string[] | undefined,
	named: { effects?: readonly string[]; destructive?: boolean } | undefined
): { mutation: boolean; destructive: boolean } {
	const deployerMutation = [manifestEffects, named?.effects].some(
		(effects) => effects !== undefined && deriveMutation(effects)
	);
	const mutation =
		deployerMutation ||
		(reported.mutation ??
			(manifestEffects
				? deriveMutation(manifestEffects)
				: named?.effects
					? deriveMutation(named.effects)
					: true));
	const destructive = reported.destructive === true || named?.destructive === true;
	return { mutation, destructive };
}

/** Plain MCP fallback (`tools/list`), matching runtime `discoverInstance` -> `discoverPlainMcp`. */
async function discoverPlainMcpCommands(
	session: JsonRpcSession,
	request: DiscoverInstanceRequest
): Promise<DiscoveredCommand[]> {
	const mount = request.manifest?.mount;
	const only = mount?.only ? new Set(mount.only) : undefined;
	const manifestPrefix = mount?.prefix ?? request.manifest?.plugin.id ?? request.entry.app;
	const prefix = request.prefix ?? request.entry.prefix ?? manifestPrefix;
	const nameOf = (tool: string, override?: string) =>
		mountCommandName(manifestPrefix, prefix, tool, override);
	const overrides = new Map((mount?.tools ?? []).map((tool) => [nameOf(tool.tool), tool]));
	const overrideOf = (tool: string) => {
		const base = nameOf(tool);
		return typeof base === 'string' ? overrides.get(base) : undefined;
	};

	const commands: DiscoveredCommand[] = [];
	const seen = new Set<string>();
	const seenCursors = new Set<string>();
	let cursor: string | undefined;
	for (let page = 0; page < PLAIN_MCP_MAX_PAGES; page++) {
		const listed = await session.request('tools/list', cursor !== undefined ? { cursor } : {});
		if (!isRecord(listed) || !Array.isArray(listed.tools)) {
			throw new DiscoveryError('MOUNT_RESULT_INVALID');
		}
		for (const item of listed.tools) {
			if (!isRecord(item) || typeof item.name !== 'string' || item.name === '') continue;
			if (isMetaTool(item.name) || (only && !only.has(item.name))) continue;
			const override = overrideOf(item.name);
			const named = nameOf(item.name, override?.name);
			if (typeof named !== 'string' || seen.has(named)) continue;
			seen.add(named);
			const listedOverride =
				request.entry.commands && Object.hasOwn(request.entry.commands, named)
					? request.entry.commands[named]
					: undefined;
			// Plain-MCP `annotations` are untrusted (T43 / D65 / D156), so tools fail closed to `mutation: true` unless the
			// deployer's `effects` override says otherwise. The server's word that one deletes only tightens (#5633).
			const destructive = isRecord(item.annotations) && item.annotations.destructiveHint === true;
			const flags = monotonicFlags({ destructive }, override?.effects, listedOverride);
			commands.push({
				name: named,
				...flags,
				...(item.inputSchema !== undefined ? { inputSchema: item.inputSchema } : {}),
			});
			if (commands.length >= PLAIN_MCP_MAX_COMMANDS) return commands;
		}
		if (
			typeof listed.nextCursor === 'string' &&
			listed.nextCursor !== '' &&
			!seenCursors.has(listed.nextCursor)
		) {
			seenCursors.add(listed.nextCursor);
			cursor = listed.nextCursor;
		} else {
			break;
		}
	}
	return commands;
}

/**
 * Built-in MCP discovery for `deployment check --discover`: connects to a mounted instance
 * (HTTP or stdio), runs `afd-help` + `afd-detail` (falling back to plain MCP `tools/list` when
 * `afd-help` is absent, matching runtime `discoverInstance`), and returns the resolved commands
 * with their `approval`, `mutation`, `destructive`, and `inputSchema` metadata.
 */
export async function discoverMountedInstance(
	request: DiscoverInstanceRequest
): Promise<DiscoverInstanceResult> {
	const signal = AbortSignal.timeout(DISCOVERY_DEADLINE_MS);
	let session: (JsonRpcSession & { setModern(modern: boolean): void }) | undefined;
	try {
		session = request.mount
			? createHttpSession(request.mount, signal)
			: request.stdio
				? createStdioSession(request.stdio, signal)
				: undefined;
		if (!session) return { ok: false, code: 'MOUNT_UNREACHABLE' };

		// Try MCP 2026-07-28 first (matching DesktopMountTransport), falling back to 2025-06-18.
		// Never swallow auth or timeout failures into a redundant `initialize` request.
		session.setModern(true);
		let discovered: unknown = null;
		try {
			discovered = await session.request('server/discover', {});
		} catch (cause) {
			if (
				cause instanceof DiscoveryError &&
				(cause.code === 'MOUNT_UNAUTHORIZED' || cause.code === 'MOUNT_TIMEOUT')
			) {
				throw cause;
			}
		}
		const versions = isRecord(discovered) ? discovered.supportedVersions : undefined;
		if (!(Array.isArray(versions) && versions.includes(MODERN_VERSION))) {
			session.setModern(false);
			const init = await session.request('initialize', {
				protocolVersion: LEGACY_VERSION,
				capabilities: {},
				clientInfo: { name: 'loam-cli', version: '1' },
			});
			if (!isRecord(init) || typeof init.protocolVersion !== 'string') {
				return { ok: false, code: 'MOUNT_UNREACHABLE' };
			}
			await session.notify('notifications/initialized');
		}

		let help: Record<string, unknown>;
		try {
			help = await callMetaTool(session, 'afd-help', { format: 'full' });
		} catch (cause) {
			if (cause instanceof DiscoveryError && cause.code === 'MOUNT_NOT_AFD') {
				return { ok: true, commands: await discoverPlainMcpCommands(session, request) };
			}
			throw cause;
		}
		const data = isRecord(help.data) ? help.data : {};
		const rows = Array.isArray(data.commands) ? data.commands : undefined;
		if (!rows) {
			return { ok: true, commands: await discoverPlainMcpCommands(session, request) };
		}

		const mount = request.manifest?.mount;
		const only = mount?.only ? new Set(mount.only) : undefined;
		const names = [
			...new Set(
				rows.flatMap((row): string[] => {
					const name = isRecord(row) ? row.name : undefined;
					if (typeof name !== 'string' || name === '' || isMetaTool(name)) return [];
					return only && !only.has(name) ? [] : [name];
				})
			),
		].slice(0, MAX_COMMANDS);

		const details = new Map<string, Record<string, unknown>>();
		for (let start = 0; start < names.length; start += DETAIL_BATCH) {
			const batch = names.slice(start, start + DETAIL_BATCH);
			const detail = await callMetaTool(session, 'afd-detail', { command: batch });
			const answered = Array.isArray(detail.data) ? detail.data : [];
			for (const item of answered) {
				if (isRecord(item) && typeof item.name === 'string' && batch.includes(item.name)) {
					details.set(item.name, item);
				}
			}
		}

		const manifestPrefix = mount?.prefix ?? request.manifest?.plugin.id ?? request.entry.app;
		const prefix = request.prefix ?? request.entry.prefix ?? manifestPrefix;
		const nameOf = (tool: string, override?: string) =>
			mountCommandName(manifestPrefix, prefix, tool, override);
		const overrides = new Map((mount?.tools ?? []).map((tool) => [nameOf(tool.tool), tool]));
		const overrideOf = (tool: string) => {
			const base = nameOf(tool);
			return typeof base === 'string' ? overrides.get(base) : undefined;
		};

		const commands: DiscoveredCommand[] = [];
		for (const tool of names) {
			const detail = details.get(tool);
			if (!detail || detail.found === false || detail.callable === false) continue;
			const override = overrideOf(tool);
			const named = nameOf(tool, override?.name);
			if (typeof named !== 'string') continue;
			const listedOverride =
				request.entry.commands && Object.hasOwn(request.entry.commands, named)
					? request.entry.commands[named]
					: undefined;
			const flags = monotonicFlags(
				{
					...(typeof detail.mutation === 'boolean' ? { mutation: detail.mutation } : {}),
					...(typeof detail.destructive === 'boolean' ? { destructive: detail.destructive } : {}),
				},
				override?.effects,
				listedOverride
			);
			commands.push({
				name: named,
				...flags,
				...(detail.approval === 'required' ? { approval: 'required' as const } : {}),
				...(detail.inputSchema !== undefined ? { inputSchema: detail.inputSchema } : {}),
			});
		}
		return { ok: true, commands };
	} catch (cause) {
		if (cause instanceof DiscoveryError) return { ok: false, code: cause.code };
		return { ok: false, code: signal.aborted ? 'MOUNT_TIMEOUT' : 'MOUNT_UNREACHABLE' };
	} finally {
		await session?.close().catch(() => {});
	}
}
