#!/usr/bin/env node
/**
 * Stdio MCP launcher for the Factory Gateway (`.mcp.json`'s `"gateway"` server).
 *
 * Checks `FACTORY_GATEWAY_URL`, `FACTORY_GATEWAY_ROUTE` and `FACTORY_GATEWAY_TOKEN` (or
 * `FACTORY_GATEWAY_TOKEN_FILE`) before starting `uv`:
 * - When the machine is not configured yet (or the token file is unreadable/invalid), serves a
 *   minimal stdio MCP stub in Node without creating or syncing a Python `.venv` in the worktree,
 *   so agents receive the refusal and setup suggestion instead of `CONNECTION_CLOSED`.
 * - When configured, spawns `uv run --frozen --project endpoints/botcore/plugins/botcore-factory
 *   factory-gateway mcp` with inherited stdio.
 *
 * No gateway address or token lives in this file or in `.mcp.json`. Stdout carries only JSON-RPC;
 * the token never appears in stdout, stderr or JSON-RPC payloads.
 */

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const GATEWAY_PROJECT = 'endpoints/botcore/plugins/botcore-factory';
export const SETUP_DOC = 'docs/operations/factory-gateway.md';
export const CHECK_PROTOCOL_VERSION = '2025-03-26';
const META_PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const isTokenSafe = (value) =>
	typeof value === 'string' &&
	value.length > 0 &&
	[...value].every((ch) => {
		const code = ch.charCodeAt(0);
		return code >= 33 && code < 127;
	});

const isHeaderSafe = (value) =>
	typeof value === 'string' &&
	value.length > 0 &&
	[...value].every((ch) => {
		const code = ch.charCodeAt(0);
		return code >= 32 && code < 127;
	});

const expandHome = (rawPath) => {
	if (rawPath === '~') return homedir();
	if (rawPath.startsWith('~/') || rawPath.startsWith('~\\'))
		return join(homedir(), rawPath.slice(2));
	return rawPath;
};

const refused = (code, message, suggestion, details) => ({
	success: false,
	error: details ? { code, message, suggestion, details } : { code, message, suggestion },
});

/**
 * Validate gateway environment variables without leaking any token or URL credentials.
 * Returns `{ ok: true }` when ready to launch `factory-gateway mcp`, or `{ ok: false, result }`
 * holding the AFD error CommandResult to surface to callers.
 */
export function checkGatewayEnv(
	env = process.env,
	readToken = (filePath) => readFileSync(filePath, 'utf8')
) {
	const docHint = ` See ${SETUP_DOC}.`;
	const url = (env.FACTORY_GATEWAY_URL ?? '').trim();
	const route = (env.FACTORY_GATEWAY_ROUTE ?? '').trim().replace(/^\/+|\/+$/g, '');
	let token = (env.FACTORY_GATEWAY_TOKEN ?? '').trim();
	const tokenFile = (env.FACTORY_GATEWAY_TOKEN_FILE ?? '').trim();

	if (!token && tokenFile) {
		try {
			token = readToken(expandHome(tokenFile)).trim();
		} catch (error) {
			const kind = error?.code || error?.name || 'ReadError';
			return {
				ok: false,
				result: refused(
					'TOKEN_UNREADABLE',
					`Could not read FACTORY_GATEWAY_TOKEN_FILE (${kind})`,
					`Check the path and permissions of FACTORY_GATEWAY_TOKEN_FILE, or set FACTORY_GATEWAY_TOKEN.${docHint}`
				),
			};
		}
		if (!token) {
			return {
				ok: false,
				result: refused(
					'TOKEN_UNREADABLE',
					'FACTORY_GATEWAY_TOKEN_FILE is empty',
					`Write the route's token to FACTORY_GATEWAY_TOKEN_FILE, or set FACTORY_GATEWAY_TOKEN.${docHint}`
				),
			};
		}
	}

	const missing = [];
	if (!url) missing.push('URL');
	if (!route) missing.push('ROUTE');
	if (!token) missing.push('TOKEN');

	if (missing.length > 0) {
		const names = missing
			.map((label) =>
				label === 'TOKEN'
					? 'FACTORY_GATEWAY_TOKEN_FILE (or FACTORY_GATEWAY_TOKEN)'
					: `FACTORY_GATEWAY_${label}`
			)
			.join(', ');
		const missingVars = missing.flatMap((label) =>
			label === 'TOKEN'
				? ['FACTORY_GATEWAY_TOKEN_FILE', 'FACTORY_GATEWAY_TOKEN']
				: [`FACTORY_GATEWAY_${label}`]
		);
		return {
			ok: false,
			result: refused(
				'MISSING_CONFIG',
				`Missing required factory-gateway configuration: ${names}`,
				`Set ${names} in your environment.${docHint}`,
				{ missing: missingVars }
			),
		};
	}

	if (!isTokenSafe(token)) {
		return {
			ok: false,
			result: refused(
				'INVALID_CONFIG',
				'FACTORY_GATEWAY_TOKEN contains whitespace or non-ASCII characters',
				`Check FACTORY_GATEWAY_TOKEN_FILE or FACTORY_GATEWAY_TOKEN for stray characters or reissue the token.${docHint}`
			),
		};
	}

	const cleanedUrl = url.replace(/\/+$/, '');
	if (cleanedUrl.includes('?') || cleanedUrl.includes('#')) {
		return {
			ok: false,
			result: refused(
				'INVALID_CONFIG',
				'Host URL must be http://<host>[:<port>] or https://<host>[:<port>] without credentials, query, or fragment',
				`Set FACTORY_GATEWAY_URL to http://<address>:<port> (or https://...).${docHint}`
			),
		};
	}

	let parsed;
	try {
		parsed = new URL(cleanedUrl);
	} catch {
		return {
			ok: false,
			result: refused(
				'INVALID_CONFIG',
				'Host URL must be http://<host>[:<port>] or https://<host>[:<port>] without credentials, query, or fragment',
				`Set FACTORY_GATEWAY_URL to http://<address>:<port> (or https://...).${docHint}`
			),
		};
	}
	if (
		(parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
		!parsed.hostname ||
		parsed.username ||
		parsed.password ||
		parsed.search ||
		parsed.hash
	) {
		return {
			ok: false,
			result: refused(
				'INVALID_CONFIG',
				'Host URL must be http://<host>[:<port>] or https://<host>[:<port>] without credentials, query, or fragment',
				`Set FACTORY_GATEWAY_URL to http://<address>:<port> (or https://...).${docHint}`
			),
		};
	}

	if (route === '.' || route === '..' || /[/?#\s]/.test(route)) {
		return {
			ok: false,
			result: refused(
				'INVALID_CONFIG',
				'Host route must be a single path segment',
				`Set FACTORY_GATEWAY_ROUTE to a single route name (for example session, foreman, lane, owner, cell, or heartbeat).${docHint}`
			),
		};
	}

	return { ok: true };
}

const STUB_SUPPORTED_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'];
const isModernVersion = (version) => typeof version === 'string' && version >= '2026-07-28';

/** Build one JSON-RPC reply for the unconfigured stdio MCP stub, or `null` for notifications. */
export function handleUnconfiguredRpc(message, errorResult, state = { protocolVersion: null }) {
	if (!Object.hasOwn(message, 'id')) return null;
	const id = message.id;
	const method = message.method;
	const params = isObject(message.params) ? message.params : {};
	const metaVersion = isObject(params._meta) ? params._meta[META_PROTOCOL_VERSION] : undefined;
	const effectiveMeta =
		typeof metaVersion === 'string' && isHeaderSafe(metaVersion) ? metaVersion : null;
	const modern = isModernVersion(effectiveMeta ?? state.protocolVersion);
	const err = isObject(errorResult?.error) ? errorResult.error : {};
	const instructions =
		`${err.code || 'MISSING_CONFIG'}: ${err.message || 'factory-gateway is not configured'}. ${err.suggestion || ''}`.trim();
	const setupTool = {
		name: 'gateway-setup',
		description: instructions,
		inputSchema: { type: 'object', properties: {}, additionalProperties: false },
		annotations: { readOnlyHint: true, destructiveHint: false },
	};

	if (method === 'initialize') {
		const version =
			typeof params.protocolVersion === 'string' && isHeaderSafe(params.protocolVersion)
				? params.protocolVersion
				: CHECK_PROTOCOL_VERSION;
		state.protocolVersion = version;
		return {
			jsonrpc: '2.0',
			id,
			result: {
				protocolVersion: version,
				capabilities: { tools: {} },
				serverInfo: { name: 'factory-gateway', version: '0.1.0' },
				instructions,
			},
		};
	}
	if (method === 'server/discover') {
		state.protocolVersion = effectiveMeta ?? '2026-07-28';
		return {
			jsonrpc: '2.0',
			id,
			result: {
				supportedVersions: [...STUB_SUPPORTED_VERSIONS],
				capabilities: { tools: {} },
				instructions,
				cacheScope: 'private',
				ttlMs: 0,
				resultType: 'complete',
			},
		};
	}
	if (method === 'tools/list') {
		const result = modern
			? { tools: [setupTool], cacheScope: 'private', ttlMs: 0, resultType: 'complete' }
			: { tools: [setupTool] };
		return { jsonrpc: '2.0', id, result };
	}
	if (method === 'tools/call') {
		const result = {
			content: [{ type: 'text', text: JSON.stringify(errorResult) }],
			structuredContent: errorResult,
			isError: true,
			...(modern ? { resultType: 'complete' } : {}),
		};
		return { jsonrpc: '2.0', id, result };
	}
	if (method === 'ping') {
		return { jsonrpc: '2.0', id, result: {} };
	}
	return {
		jsonrpc: '2.0',
		id,
		error: { code: -32601, message: `Method not found: ${method}` },
	};
}

/** Serve the minimal stdio MCP stub until EOF on `input`. */
export function serveUnconfigured(errorResult, input = process.stdin, output = process.stdout) {
	return new Promise((done) => {
		const state = { protocolVersion: null };
		const writeLine = (payload) => {
			try {
				output.write(`${JSON.stringify(payload)}\n`);
			} catch {
				// Ignore EPIPE when the MCP client disconnects.
			}
		};
		const rl = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
		rl.on('line', (line) => {
			const stripped = line.trim();
			if (!stripped) return;
			let message;
			try {
				message = JSON.parse(stripped);
			} catch {
				writeLine({
					jsonrpc: '2.0',
					id: null,
					error: { code: -32700, message: 'Invalid JSON' },
				});
				return;
			}
			if (!isObject(message)) {
				writeLine({
					jsonrpc: '2.0',
					id: null,
					error: { code: -32600, message: 'JSON-RPC message must be an object' },
				});
				return;
			}
			const reply = handleUnconfiguredRpc(message, errorResult, state);
			if (reply !== null) writeLine(reply);
		});
		rl.on('close', () => done(0));
	});
}

async function main() {
	const checked = checkGatewayEnv(process.env);
	if (!checked.ok) {
		await serveUnconfigured(checked.result);
		process.exit(0);
	}
	const child = spawn(
		'uv',
		['run', '--frozen', '--project', GATEWAY_PROJECT, 'factory-gateway', 'mcp'],
		{ cwd: REPO_ROOT, stdio: 'inherit' }
	);
	for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
		process.on(signal, () => child.kill(signal));
	child.on('error', async (error) => {
		const result = refused(
			'UV_UNAVAILABLE',
			`Could not launch uv (${error?.code || error?.message || 'spawn error'})`,
			`Install uv or ensure it is on PATH so factory-gateway mcp can run. See ${SETUP_DOC}.`
		);
		await serveUnconfigured(result);
		process.exit(0);
	});
	child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
