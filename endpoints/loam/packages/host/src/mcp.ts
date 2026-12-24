/**
 * @fileoverview The hosted MCP surface (phase 6 specification, 3.6 and 7; step 4): the server kernel on the data
 * directory's store, journal and lock, and AFD's handler mounted at `<base>mcp` over it, serving exactly
 * `HOSTED_MCP_COMMANDS`.
 *
 * - **The kernel** is phase 3's `createServerKernel` (its 9.5) over `SqliteAdapter` on `<data>/loam.sqlite` and
 *   `FileJournalSink` on `<data>/journal.jsonl` (section 4), each created 0600 before it is opened. The host holds the
 *   data directory's lock for the process's life, so the kernel is the store's one writer.
 * - **The served list** is applied here, on the server only: `hostedCommands` keeps the commands of the kernel's
 *   `mcp()` that `HOSTED_MCP_COMMANDS` names, as copies with `expose.mcp: true`. `SHELL_EXPOSE` does not change, so the
 *   browser's kernel and first paint are untouched (7).
 * - **The handler** is `createMcpHandlerFor` with the host's command tracking first, then `credentialsGate`, and
 *   `createMcpAuth`'s bearer layer (phase 3's
 *   9.2 to 9.4), AFD's Host and Origin checks held to the configured origin, no CORS, and the body limit from `[limits]`.
 *   Only `<base>mcp` is rewritten to the handler's `/mcp`; RFC 9728's two metadata paths reach it unchanged, and no other
 *   path of AFD's handler is ever routed (3.4).
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, open, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { type CommandMiddleware, failure } from '@lushly-dev/afd-core';
import { FileJournalSink } from '@lushly-dev/afd-core/journal-file';
import {
	type AnyZodCommandDefinition,
	createMcpHandlerFor,
	type McpHandler,
} from '@lushly-dev/afd-server';
import type { MountAccess } from '@lushly-dev/loam-deployment';
import {
	connectionOf,
	createServerKernel,
	type McpProviderV1,
	membershipOf,
	providerKeys,
	type ServerKernel,
} from '@lushly-dev/loam-identity';
import type { KernelEnvironment, KernelPorts } from '@lushly-dev/loam-kernel';
import {
	type CallsV1,
	createEngineIdentity,
	type ProjectV1,
	type WorkspaceAppV1,
} from '@lushly-dev/loam-kernel/mounted';
import {
	type IdentityV1,
	type ManifestV5,
	type ProjectionV4,
	type ProjectionV5,
	SERVED_GRANTS_V2,
} from '@lushly-dev/loam-manifest';
import type { ServerLimitsV1 } from '@lushly-dev/loam-manifest/server';
import { readManifest } from '@lushly-dev/loam-manifest/validate';
import { SqliteAdapter } from '@lushly-dev/local-db/sqlite';
import { SKILLS_DIRECTORY } from './data.js';
import { originAllowed } from './gate.js';
import { INERT_POLICY } from './headers.js';
import {
	createAccountDeletedHook,
	createAccountExportHook,
	createConnectedAgentProjectsHook,
	createKernelCall,
	createRemovalHook,
	runAsCopilot,
	runAsPerson,
	sessionOf,
} from './kernel-call.js';
import { type HostLogWriter, logHostEvent, recordRequestActor } from './log.js';
import type { ModuleRouteHandler } from './module.js';
import { createHostServices, type MintedServices } from './module-services.js';
import type { HostProvider } from './provider.js';
import { whileAccountExists } from './relay/identity.js';
import { createRelay, type Relay, type RelayInstance } from './relay/route.js';
import { serveSite } from './site.js';
import { buildHostedSkillCatalog } from './skills.js';

/** Served over MCP by the hosted server (phase 6 section 7, widened by phase 5 step 16, 10.1.5); never in a browser's graph. */
export const HOSTED_MCP_COMMANDS = Object.freeze([
	'shell-info-get',
	'workspace-get',
	'workspace-app-list',
	'app-list',
	'app-get',
	'project-list',
	'project-get',
	'project-create',
	'project-update',
	'project-archive',
	'project-restore',
	'account-get',
	'persona-list',
	'member-list',
	'agent-member-list',
	'agent-member-get',
	'setting-schema-get',
	'setting-list',
	'setting-get',
	'autonomy-get',
	'autonomy-list',
	'experiment-list',
	'confirmation-get',
	'confirmation-withdraw',
] as const);

export type HostedMcpCommand = (typeof HOSTED_MCP_COMMANDS)[number];

/**
 * What the hosted copilot may run on `<base>api/copilot/call` (phase 5's 10.2.4 step 3): exactly what a connected agent
 * may call over `<base>mcp`. Everything else, a human's or an owner's command included, is `404 SERVER_COMMAND_NOT_SERVED`
 * before any principal is minted.
 */
export const COPILOT_SERVER_COMMANDS: readonly HostedMcpCommand[] = HOSTED_MCP_COMMANDS;

/** The server kernel's workspace store and journal in the data directory (section 4). */
export const KERNEL_DATABASE = 'loam.sqlite';
export const KERNEL_JOURNAL = 'journal.jsonl';

const served: ReadonlySet<string> = new Set(HOSTED_MCP_COMMANDS);

/**
 * The commands of the kernel's `mcp()` that `HOSTED_MCP_COMMANDS` names, as copies with `expose.mcp: true`, in the
 * registry's order (7). Every other command, an app's included, is left out, whatever its own `expose` says.
 */
export function hostedCommands(
	commands: readonly AnyZodCommandDefinition[]
): AnyZodCommandDefinition[] {
	return commands
		.filter((command) => served.has(command.name))
		.map((command) => ({ ...command, expose: { ...command.expose, mcp: true } }));
}

/** A server has no page: no media query matches, and none changes. */
const NO_PAGE: KernelEnvironment = {
	matches: () => false,
	onChange: () => () => {},
};

/** Why the server runs no app's code: its handlers, views and mounted instances run in each browser (D46, D54). */
const serverRefusal = (what: string) =>
	Object.assign(new Error(`The hosted server's kernel runs no app's ${what}`), {
		code: 'APP_NOT_READY',
		suggestion:
			"Open the app in the shell: its code runs in each person's browser until the collaboration service",
	});

/**
 * The server kernel's ports: an app's package files are read from the written site, below the shell's address, so the
 * kernel knows each app's manifest and commands; its code (a native module, a handler frame, a mounted instance) is
 * never run here. The relay reaches mounted instances, in step 6.
 */
export function serverPorts(site: string, baseUrl: string): KernelPorts {
	const read = serveSite(site);
	const missing = (url: string, why: string) =>
		Object.assign(new Error(`${url} ${why}`), {
			code: 'APP_PACKAGE_INVALID',
			suggestion:
				"Write the deployment again with `loam deployment write`; an app's files are in the site",
		});
	const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
	const readBytes = async (
		url: string,
		options?: { signal?: AbortSignal; maxBytes?: number }
	): Promise<Uint8Array<ArrayBuffer>> => {
		if (options?.signal?.aborted) throw missing(url, 'was aborted');
		if (!url.startsWith(baseUrl)) throw missing(url, "is not under the shell's address");
		// The raw remainder, never a parsed URL's resolved path, so `serveSite`'s own refusals decide it.
		const path = url.slice(baseUrl.length).split(/[?#]/)[0] as string;
		const answer = await read({ method: 'GET', path });
		if (answer.status !== 200) throw missing(url, 'is not in the written site');
		if (options?.signal?.aborted) throw missing(url, 'was aborted');
		const maxBytes = options?.maxBytes;
		if (maxBytes !== undefined && (!Number.isInteger(maxBytes) || maxBytes < 0)) {
			throw missing(url, 'has an invalid maxBytes limit');
		}
		const handle = await open(answer.file, 'r');
		try {
			if (maxBytes !== undefined) {
				const cap = maxBytes + 1;
				const buf = Buffer.allocUnsafe(cap);
				let offset = 0;
				while (offset < cap) {
					if (options?.signal?.aborted) throw missing(url, 'was aborted');
					const { bytesRead } = await handle.read(buf, offset, cap - offset, offset);
					if (bytesRead === 0) break;
					offset += bytesRead;
				}
				if (offset > maxBytes) {
					throw missing(url, `exceeds maximum size of ${maxBytes} bytes`);
				}
				const out = new Uint8Array(new ArrayBuffer(offset));
				out.set(buf.subarray(0, offset));
				return out;
			}
			const raw = await handle.readFile({ signal: options?.signal });
			const out = new Uint8Array(new ArrayBuffer(raw.byteLength));
			out.set(raw);
			return out;
		} finally {
			await handle.close().catch(() => {});
		}
	};
	const file = async (
		url: string,
		options?: { signal?: AbortSignal; maxBytes?: number }
	): Promise<string> => decoder.decode(await readBytes(url, options));
	return {
		baseUrl,
		fetchBytes: readBytes,
		fetchText: file,
		fetchJson: async (url) => JSON.parse(await file(url)) as unknown,
		importNative: () => Promise.reject(serverRefusal('module')),
		openHandlerFrame: () => Promise.reject(serverRefusal('handlers')),
		mountTransport: () => Promise.reject(serverRefusal('mounted instance')),
	};
}

/** Creates `path` 0600 when it is missing, so SQLite's `-wal` and `-shm` files and the journal's appends are too. */
async function privateFile(path: string): Promise<void> {
	await writeFile(path, '', { mode: 0o600, flag: 'a' });
	await chmod(path, 0o600);
}

/** The version `initialize` reports: this package's own. `api/health` and the server card report none (11.5). */
function hostVersion(): string {
	try {
		const read = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
			version?: unknown;
		};
		return typeof read.version === 'string' ? read.version : '0.0.0';
	} catch {
		return '0.0.0';
	}
}

export interface HostedMcp {
	/** The server kernel, for the step's tests and the later steps' transport and relay. */
	readonly kernel: ServerKernel;
	/** The served list, as the handler holds it. */
	readonly commands: readonly AnyZodCommandDefinition[];
	/** `<base>api/kernel/call` (6.2): a browser's trust-record command, run as the session's person. */
	kernelCall(incoming: IncomingMessage, outgoing: ServerResponse): void;
	/** `<base>mounts/<instance>/mcp` (section 8): the hosted relay; `rest` is the raw path below `<base>`. */
	relay(incoming: IncomingMessage, outgoing: ServerResponse, rest: string): void;
	/** The relay itself, for the step's tests. */
	readonly mountRelay: Relay;
	/** Reads the caller's verified session (`disableRefresh: true`) for targeted relay stream revocation. */
	readRelaySession(
		incoming: IncomingMessage
	): Promise<{ person: string; sessionId?: string } | undefined>;
	/** The `HostModule` seam's services over this kernel (10.2.1), with the host's own check of what they minted. */
	readonly modules: MintedServices;
	/**
	 * `<base>api/<name><subpath>`: one module's request, its headers already held, tracked as the handler's requests are
	 * so `close()` waits for it, and answered 500 if the module throws before it writes.
	 */
	serveModule(
		handler: ModuleRouteHandler,
		incoming: IncomingMessage,
		outgoing: ServerResponse,
		subpath: string
	): void;
	/** `<base>mcp`: the request handed to AFD's handler at its own `/mcp`, its query kept. */
	route(incoming: IncomingMessage, outgoing: ServerResponse, search: string): void;
	/** RFC 9728's metadata, at one of the two paths the handler serves it from (`metadataPaths`). */
	metadata(incoming: IncomingMessage, outgoing: ServerResponse): void;
	/** `[mcp] client_origins` (3.6), which `<base>mcp`, its metadata and the authorization server's admit with CORS. */
	readonly clientOrigins: ReadonlySet<string>;
	/** The request paths of RFC 9728's metadata for `<origin><base>mcp`: the path-inserted form, then the root's. */
	readonly metadataPaths: readonly string[];
	/** Closes the relay, drains in-flight commands within optional absolute `deadlineMs`, and closes the store. */
	close(deadlineMs?: number): Promise<void>;
}

/** `writeHead`'s headers without any `Cache-Control`, as an object or a flat list, the shapes Node takes. */
function withoutCacheControl(headers: unknown): unknown {
	if (Array.isArray(headers)) {
		// A flat `[name, value, …]` list, the only array `writeHead` takes (a list of pairs is refused).
		const kept: unknown[] = [];
		for (let index = 0; index < headers.length; index += 2)
			if (String(headers[index]).toLowerCase() !== 'cache-control')
				kept.push(headers[index], headers[index + 1]);
		return kept;
	}
	if (headers && typeof headers === 'object')
		return Object.fromEntries(
			Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'cache-control')
		);
	return headers;
}

/**
 * The headers 3.5 gives every answer the handler writes on the host's behalf: the inert policy and `cache`
 * (`no-store` for `<base>mcp`, `no-cache` for the metadata), held against the handler's own writes: the MCP SDK's
 * stream answers set `Cache-Control: no-cache, no-transform` in `writeHead`, which would replace a header set before it.
 */
export function holdMcpHeaders(outgoing: ServerResponse, cache = 'no-store'): void {
	outgoing.setHeader('content-security-policy', INERT_POLICY);
	outgoing.setHeader('cache-control', cache);
	const held = (name: string) => name.toLowerCase() === 'cache-control';
	const setHeader = outgoing.setHeader.bind(outgoing);
	outgoing.setHeader = ((name: string, value: number | string | readonly string[]) =>
		held(name) ? outgoing : setHeader(name, value)) as ServerResponse['setHeader'];
	const appendHeader = outgoing.appendHeader.bind(outgoing);
	outgoing.appendHeader = ((name: string, value: string | readonly string[]) =>
		held(name) ? outgoing : appendHeader(name, value)) as ServerResponse['appendHeader'];
	const writeHead = outgoing.writeHead.bind(outgoing) as (...args: unknown[]) => ServerResponse;
	outgoing.writeHead = ((status: number, ...rest: unknown[]) => {
		const last = rest.length - 1;
		if (last >= 0 && typeof rest[last] !== 'string') rest[last] = withoutCacheControl(rest[last]);
		return writeHead(status, ...rest);
	}) as ServerResponse['writeHead'];
}

/**
 * How long `close()` waits for commands in flight: 3.8's 10 s figure. Waiting for the requests themselves is `start`'s
 * shutdown, step 8's: `close()` drops connections first, so a command that finishes during the drain commits, unanswered.
 */
export const DRAIN_MS = 10_000;

/**
 * Tracks every command the handler runs, as its outermost middleware, so `close()` can wait for each one's whole chain,
 * the journal's append included, before the store closes and the lock is released: AFD's handler settles when its
 * socket closes, while the command it started runs on. Once `drain` begins, a command that has not started, such as a
 * batch's or a pipeline's next step, is refused before anything runs.
 */
export function trackCommands(drainMs = DRAIN_MS): {
	middleware: CommandMiddleware;
	/** Refuses new commands, then waits until `extra` and every command have settled, or `budgetMs` has passed. */
	drain(extra?: readonly Promise<unknown>[], budgetMs?: number): Promise<{ settled: boolean }>;
	readonly size: number;
} {
	const running = new Set<Promise<unknown>>();
	let draining = false;
	return {
		get size() {
			return running.size;
		},
		middleware: (_name, _input, _context, next) => {
			if (draining) {
				return Promise.resolve(
					failure({
						code: 'SERVICE_UNAVAILABLE',
						message: 'The hosted server is stopping',
						suggestion: 'Try again in a moment, once the server has restarted',
						retryable: true,
					})
				);
			}
			const call = next();
			running.add(call);
			const done = () => running.delete(call);
			void call.then(done, done);
			return call;
		},
		async drain(extra = [], budgetMs = drainMs) {
			draining = true;
			if (budgetMs <= 0) return { settled: extra.length === 0 && running.size === 0 };
			let timer: ReturnType<typeof setTimeout> | undefined;
			const expired = new Promise<'expired'>((done) => {
				timer = setTimeout(() => done('expired'), budgetMs);
			});
			try {
				let pending: readonly Promise<unknown>[] = extra;
				while (pending.length > 0 || running.size > 0) {
					const settled = await Promise.race([
						Promise.allSettled([...pending, ...running]),
						expired,
					]);
					if (settled === 'expired') return { settled: false };
					pending = [];
				}
				return { settled: true };
			} finally {
				clearTimeout(timer);
			}
		},
	};
}

/** A refusal the host writes itself on the MCP surface: plain text, with 3.5's headers. */
function refuse(outgoing: ServerResponse, status: number, text: string, cache: string): void {
	const body = `${text}\n`;
	outgoing.writeHead(status, {
		'content-type': 'text/plain; charset=utf-8',
		'content-length': Buffer.byteLength(body),
		'cache-control': cache,
		'content-security-policy': INERT_POLICY,
	});
	outgoing.end(body);
}

const FOREIGN_ORIGIN =
	'Forbidden: this server answers only its configured origin. Call it from that origin, or send no Origin.';

/**
 * Opens the server kernel on the data directory and mounts AFD's handler over it (3.6). The caller holds the lock and
 * has opened the provider; the kernel's stage B has run once this resolves, so `mcp()` is defined.
 */
export async function openHostedMcp(options: {
	data: string;
	/** `origin` of `loam.server.toml`. */
	origin: string;
	/**
	 * `[mcp] client_origins` (3.6): browser MCP clients' origins, admitted to `<base>mcp` and its metadata with CORS, the
	 * preflight included, and never cookie credentials. Empty, the default, serves no CORS.
	 */
	clientOrigins?: readonly string[];
	/** The deployment's `base_path`, with its trailing slash. */
	basePath: string;
	/** The written site's directory, `<data>/public/site`. */
	site: string;
	/** What `writeDeployment` wrote into the site. */
	projection: ProjectionV4 | ProjectionV5;
	identity: Extract<IdentityV1, { mode: 'provider' }>;
	provider: HostProvider;
	/** `[limits]`, with every default filled in. */
	limits: ServerLimitsV1;
	/** How the relay reaches each instance, with its bearer: held in memory, never written (section 13). */
	mounts: readonly MountAccess[];
	/** Structured operational log writer (8.4 relay pre-session refusal metrics). */
	log?: HostLogWriter;
	/** Private host-only skills directory (`<data>/skills`, phase 8 specification, 2.2). Default: `<data>/skills`. */
	skillsDir?: string;
	/** Whether `<base>mcp` emits skills (`[skills] emit`, default `true`). */
	skillsEmit?: boolean;
}): Promise<HostedMcp> {
	const { data, origin, basePath, provider } = options;
	const clientOrigins = options.clientOrigins ?? [];
	// The configured origin and each listed client's: no other `Origin` reaches the handler (3.2, 3.6).
	const admitted: ReadonlySet<string> = new Set([origin, ...clientOrigins]);
	const resource = `${origin}${basePath}mcp`;
	await privateFile(join(data, KERNEL_DATABASE));
	await privateFile(join(data, KERNEL_JOURNAL));
	const store = new SqliteAdapter({ path: join(data, KERNEL_DATABASE) });
	let handler: McpHandler | undefined;
	let kernel: ServerKernel | undefined;
	try {
		const journal = new FileJournalSink(join(data, KERNEL_JOURNAL));
		const auth = provider.auth;
		const providerOf: McpProviderV1 & { oidc: readonly string[] } = {
			issuer: provider.issuer,
			keys: providerKeys(() => (auth.api as unknown as { getJwks(): Promise<unknown> }).getJwks()),
			adapter: async () => (await auth.$context).adapter as never,
			workspace: provider.workspace,
			oidc: provider.oidc,
		};
		kernel = await createServerKernel({
			store,
			storeKind: 'sqlite',
			journal,
			environment: NO_PAGE,
			host: 'hosted',
			identity: options.identity,
			deployment: options.projection,
			ports: serverPorts(options.site, `${origin}${basePath}`),
			resource,
			provider: providerOf,
			// Phase 7's offers (its 10.5): the check, loaded when the first one arrives.
			appCheck: () => import('./app-check.js'),
		});
		const mcp = kernel.mcp();
		const commands = hostedCommands(mcp.commands);
		const commandsRunning = trackCommands();
		const activeIncoming = new AsyncLocalStorage<IncomingMessage>();
		const recordActor: CommandMiddleware = (_name, _input, context, next) => {
			const inc = activeIncoming.getStore();
			const kind = context.actor?.kind;
			if (inc && (kind === 'human' || kind === 'agent' || kind === 'service')) {
				recordRequestActor(inc, kind);
			}
			return next();
		};
		const baseVerifier = mcp.auth.verifier;
		const wrappedAuth = {
			...mcp.auth,
			verifier: {
				...baseVerifier,
				async verify(
					...args: Parameters<typeof baseVerifier.verify>
				): ReturnType<typeof baseVerifier.verify> {
					const verified = await baseVerifier.verify(...args);
					const inc = activeIncoming.getStore();
					// Every verified `<base>mcp` bearer belongs to a connected agent acting on a person's behalf
					// (`principalOf` in `identity/src/mcp.ts:185` sets `actor.kind = 'agent'`).
					if (inc && verified.ok) {
						recordRequestActor(inc, 'agent');
					}
					return verified;
				},
			},
		};
		const emitSkills = options.skillsEmit !== false && options.projection.host?.skills !== false;
		const skillCatalog = emitSkills
			? await buildHostedSkillCatalog({
					skillsDir: options.skillsDir ?? join(data, SKILLS_DIRECTORY),
					site: options.site,
					projection: options.projection,
					baseUrl: `${origin}${basePath}`,
					warn(warning) {
						if (options.log) {
							logHostEvent(options.log, 'skills-warning', {
								code: warning.code,
								...(warning.instance ? { instance: warning.instance } : {}),
							});
						}
					},
				})
			: undefined;
		let relay: Relay | undefined;
		const revalidateCommands = new Set([
			'project-update',
			'project-archive',
			'project-restore',
			'workspace-app-set',
			'experiment-enable',
			'experiment-disable',
			'experiment-settle',
		]);
		const maybeRevalidateRelay = (command: string): void => {
			if (revalidateCommands.has(command) && relay) {
				// Coalesced inside `RelaySubscriptions.revalidate()`; run asynchronously so a slow provider never
				// stalls a committed mutation (every delivered update still re-verifies synchronously).
				void relay.revalidateStreams().catch(() => {});
			}
		};
		const revalidateRelayMiddleware: CommandMiddleware = async (name, _input, _context, next) => {
			const res = await next();
			if (res.success) maybeRevalidateRelay(name);
			return res;
		};
		handler = createMcpHandlerFor({
			name: 'loam',
			version: hostVersion(),
			commands,
			middleware: [
				commandsRunning.middleware,
				...mcp.middleware,
				recordActor,
				revalidateRelayMiddleware,
			],
			contextFields: [...mcp.contextFields],
			auth: wrappedAuth,
			...(skillCatalog ? { skills: skillCatalog } : {}),
			// Phase 8 T7: verify live connected-agent standing and workspace membership directly against
			// the store on every skills/* and resources/* request without minting a principal in PrincipalRegistry.
			authorize: async (credentials) => {
				if (!credentials.clientId || !credentials.subject) {
					return {
						ok: false,
						code: 'AGENT_NOT_CONNECTED',
						message: 'This app is not connected to the workspace for you',
					};
				}
				const adapter = await providerOf.adapter();
				const row = await connectionOf(
					adapter,
					providerOf.workspace,
					credentials.clientId,
					credentials.subject
				);
				if (row?.status !== 'active') {
					return {
						ok: false,
						code: 'AGENT_NOT_CONNECTED',
						message: 'This app is not connected to the workspace for you',
					};
				}
				const membership = await membershipOf(adapter, providerOf.workspace, credentials.subject);
				if (membership === null) {
					return {
						ok: false,
						code: 'WORKSPACE_NOT_MEMBER',
						message: 'You are not a member of this workspace',
					};
				}
				return { ok: true };
			},
			// Each command its own tool, so `tools/list` is the served list and AFD's meta-tools (7, P6-H4).
			toolStrategy: 'individual',
			allowedHosts: [new URL(origin).hostname],
			// Behind a TLS proxy AFD reads the scheme as `http`, so the browser's `https` origin is named (3.6).
			allowedOrigins: [...admitted],
			// AFD echoes only an origin `allowedOrigins` admitted, never `*`, and sends no `Access-Control-Allow-Credentials`.
			cors: clientOrigins.length > 0,
			maxBodyBytes: options.limits.request_body_bytes,
		});
		const mounted = handler;
		const held = kernel;
		// Every request the handler admitted, which `close()` waits for too, with the commands they started.
		const inFlight = new Set<Promise<void>>();
		const serve = (incoming: IncomingMessage, outgoing: ServerResponse) => {
			const request = activeIncoming
				.run(incoming, () => mounted(incoming, outgoing))
				.catch(() => {
					if (!outgoing.headersSent) refuse(outgoing, 500, 'Internal Server Error', 'no-store');
					else outgoing.destroy();
				});
			inFlight.add(request);
			void request.finally(() => inFlight.delete(request));
		};
		let closing = false;
		// The trust-record transport (6.2, step 5) on the same kernel, tracked as the handler's requests are.
		const call = createKernelCall({
			origin,
			maxBodyBytes: options.limits.request_body_bytes,
			kernel: held,
			provider,
			onMutated: maybeRevalidateRelay,
		});
		// The `HostModule` seam's services (10.2.1): a module reaches the kernel only through `callAs`.
		const baseRunAsPerson = runAsPerson(held);
		const baseRunAsCopilot = runAsCopilot(held);
		const modules = createHostServices({
			origin,
			base: basePath,
			limits: options.limits,
			provider,
			async run(who, command, input, scope) {
				const answered = await baseRunAsPerson(who, command, input, scope);
				if (answered.result.success) maybeRevalidateRelay(command);
				return answered;
			},
			async runCopilot(who, command, input, scope, copilotOptions) {
				const answered = await baseRunAsCopilot(who, command, input, scope, copilotOptions);
				if (answered.result.success) maybeRevalidateRelay(command);
				return answered;
			},
			copilotCommands: new Set<string>(COPILOT_SERVER_COMMANDS),
		});
		// The removal and account-lifecycle hooks are tracked as requests are, so `close()` waits for them before the store closes (A4, D184).
		const trackHook = <T>(work: Promise<T>): Promise<T> => {
			const tracked = work.then(
				() => undefined,
				() => undefined
			);
			inFlight.add(tracked);
			void tracked.finally(() => inFlight.delete(tracked));
			return work;
		};
		const removal = createRemovalHook(held, store, provider.workspace);
		provider.hearRemovals((event) => {
			if (closing) return Promise.reject(new Error('The hosted server is stopping'));
			relay?.revokeStreams({ person: event.userId });
			return trackHook(removal(event));
		});
		const accountDeleted = createAccountDeletedHook(held, store, provider.workspace);
		provider.hearAccountDeleted((event) => {
			if (closing) return Promise.reject(new Error('The hosted server is stopping'));
			relay?.revokeStreams({ person: event.userId });
			return trackHook(accountDeleted(event));
		});
		const accountExport = createAccountExportHook(
			store,
			journal,
			provider.workspace,
			async (userId) => {
				const adapter = (await provider.auth.$context).adapter as never;
				return (await membershipOf(adapter, provider.workspace, userId)) !== null;
			}
		);
		provider.hearAccountExport((userId) => {
			if (closing) return Promise.reject(new Error('The hosted server is stopping'));
			return trackHook(accountExport(userId));
		});
		const connectedAgentProjects = createConnectedAgentProjectsHook(store, provider.workspace);
		provider.hearConnectedAgentProjects((query) => {
			if (closing) return Promise.resolve(undefined);
			return trackHook(Promise.resolve(connectedAgentProjects(query)));
		});
		await provider.drainAccountCleanups();
		// The hosted relay (section 8) over the server's records and journal, reaching each mounted `http` instance.
		const openedRelay = openRelay({
			origin,
			basePath,
			site: options.site,
			projection: options.projection,
			mounts: options.mounts,
			limits: options.limits,
			messageBytes: () => held.parts.limits.values().messageBytes,
			...(options.log ? { log: options.log } : {}),
			provider,
			store,
			journal,
		});
		relay = openedRelay;
		const metadataPaths = Object.freeze([
			`/.well-known/oauth-protected-resource${basePath}mcp`,
			'/.well-known/oauth-protected-resource',
		]);
		return {
			kernel: held,
			commands,
			metadataPaths,
			clientOrigins: new Set(clientOrigins),
			mountRelay: openedRelay,
			async readRelaySession(incoming) {
				const prior = await sessionOf(provider, incoming, { disableRefresh: true });
				if (typeof prior !== 'object') return undefined;
				const rawSid = prior.session?.id ?? prior.session?.token;
				return {
					person: prior.user.id,
					...(typeof rawSid === 'string' && rawSid.length > 0
						? { sessionId: createHash('sha256').update(rawSid).digest('hex') }
						: {}),
				};
			},
			modules,
			serveModule(handler, incoming, outgoing, subpath) {
				if (closing) return refuse(outgoing, 503, 'Service Unavailable', 'no-store');
				const request = (async () => handler(incoming, outgoing, subpath))().catch(() => {
					if (!outgoing.headersSent) refuse(outgoing, 500, 'Internal Server Error', 'no-store');
					else outgoing.destroy();
				});
				inFlight.add(request);
				void request.finally(() => inFlight.delete(request));
			},
			relay(incoming, outgoing, rest) {
				if (closing) return refuse(outgoing, 503, 'Service Unavailable', 'no-store');
				const request = openedRelay.handle(incoming, outgoing, rest).catch(() => {
					if (!outgoing.headersSent) refuse(outgoing, 500, 'Internal Server Error', 'no-store');
					else outgoing.destroy();
				});
				inFlight.add(request);
				void request.finally(() => inFlight.delete(request));
			},
			kernelCall(incoming, outgoing) {
				if (closing) return refuse(outgoing, 503, 'Service Unavailable', 'no-store');
				const request = call(incoming, outgoing).catch(() => {
					if (!outgoing.headersSent) refuse(outgoing, 500, 'Internal Server Error', 'no-store');
					else outgoing.destroy();
				});
				inFlight.add(request);
				void request.finally(() => inFlight.delete(request));
			},
			route(incoming, outgoing, search) {
				if (closing) return refuse(outgoing, 503, 'Service Unavailable', 'no-store');
				if (!originAllowed(incoming, admitted))
					return refuse(outgoing, 403, FOREIGN_ORIGIN, 'no-store');
				// AFD names `Vary: Origin` only when an `Origin` is sent; a cache must not hand a listed client another answer.
				if (clientOrigins.length > 0) outgoing.setHeader('vary', 'Origin');
				holdMcpHeaders(outgoing);
				// The handler's own path; `<base>` is the host's (3.6).
				incoming.url = `/mcp${search}`;
				serve(incoming, outgoing);
			},
			metadata(incoming, outgoing) {
				if (closing) return refuse(outgoing, 503, 'Service Unavailable', 'no-cache');
				if (!originAllowed(incoming, admitted))
					return refuse(outgoing, 403, FOREIGN_ORIGIN, 'no-cache');
				// AFD names `Vary: Origin` only when an `Origin` is sent; a cache must not hand a listed client another answer.
				if (clientOrigins.length > 0) outgoing.setHeader('vary', 'Origin');
				holdMcpHeaders(outgoing, 'no-cache');
				serve(incoming, outgoing);
			},
			async close(deadlineMs?: number) {
				closing = true;
				// The relay's upstream requests are aborted and its bindings ended upstream before the store closes,
				// bounded by the shared shutdown deadline so cleanup cannot exceed the server's drain ceiling.
				const relayClose = openedRelay.close().catch(() => {});
				if (deadlineMs !== undefined) {
					const relayBudget = Math.max(0, deadlineMs - Date.now());
					let relayTimer: ReturnType<typeof setTimeout> | undefined;
					try {
						await Promise.race([
							relayClose,
							new Promise<void>((done) => {
								relayTimer = setTimeout(done, relayBudget);
								relayTimer.unref?.();
							}),
						]);
					} finally {
						if (relayTimer !== undefined) clearTimeout(relayTimer);
					}
				} else {
					await relayClose;
				}
				const commandBudget =
					deadlineMs === undefined ? undefined : Math.max(0, deadlineMs - Date.now());
				await commandsRunning.drain([...inFlight], commandBudget);
				provider.hearRemovals(undefined);
				provider.hearAccountDeleted(undefined);
				provider.hearAccountExport(undefined);
				provider.hearConnectedAgentProjects(undefined);
				try {
					await held.parts.kernel.dispose();
				} finally {
					try {
						await mounted.dispose?.();
					} finally {
						store.close();
					}
				}
			},
		};
	} catch (cause) {
		provider.hearRemovals(undefined);
		provider.hearAccountDeleted(undefined);
		provider.hearAccountExport(undefined);
		provider.hearConnectedAgentProjects(undefined);
		await kernel?.parts.kernel.dispose().catch(() => {});
		await handler?.dispose?.();
		store.close();
		throw cause;
	}
}

/**
 * Server-side lookup of deployed apps' served grants, `[[calls]]`, and experiment-gate stages from
 * the written site (#3836): reads each non-refused app's `app-manifest.json` on disk once and
 * caches against the immutable site directory. An app whose `app.requires_experiment` names an
 * experiment that is undeclared, `hidden`, or `removed` cannot be enabled by any person or
 * workspace and is marked `gated: true`.
 */
export function createRelayCallerLookup(
	projection: Pick<ProjectionV4 | ProjectionV5, 'apps'>,
	ports: Pick<KernelPorts, 'fetchJson'>,
	baseUrl: string
): {
	caller: (
		instance: string
	) => Promise<{ grants: ReadonlySet<string>; calls: CallsV1; gated?: boolean } | undefined>;
	calleeGated: (instance: string) => Promise<boolean>;
} {
	const servedGrants: ReadonlySet<string> = new Set(SERVED_GRANTS_V2);
	const entries = new Map(
		projection.apps
			.filter((entry) => entry.boot?.refusal == null)
			.map((entry) => [entry.instance, entry])
	);
	let loaded:
		| Promise<{
				manifests: Map<string, ManifestV5>;
				experimentStages: Map<string, string>;
		  }>
		| undefined;
	const loadAll = () => {
		if (!loaded) {
			loaded = (async () => {
				const manifests = new Map<string, ManifestV5>();
				const experimentStages = new Map<string, string>();
				await Promise.all(
					[...entries.entries()].map(async ([instance, entry]) => {
						try {
							const url = new URL('app-manifest.json', new URL(entry.package, baseUrl)).href;
							const read = readManifest(await ports.fetchJson(url));
							if (!read.ok || read.manifest.plugin.id !== entry.app) return;
							manifests.set(instance, read.manifest);
							for (const exp of read.manifest.ui?.experiments ?? []) {
								experimentStages.set(`${read.manifest.plugin.id}.${exp.id}`, exp.stage);
							}
						} catch {
							// Unreadable manifest stays absent (fail closed).
						}
					})
				);
				return { manifests, experimentStages };
			})();
		}
		return loaded;
	};
	const isUnenableableGate = (
		manifest: ManifestV5,
		stages: ReadonlyMap<string, string>
	): boolean => {
		const req = manifest.app?.requires_experiment;
		if (req === undefined) return false;
		const stage = stages.get(req);
		return stage !== 'visible' && stage !== 'graduated';
	};
	return {
		async caller(instance) {
			if (!entries.has(instance)) return undefined;
			const { manifests, experimentStages } = await loadAll();
			const manifest = manifests.get(instance);
			if (!manifest || manifest.plugin.kind === 'mounted') return undefined;
			const grants = new Set(
				(manifest.grants ?? []).map((grant) => grant.name).filter((name) => servedGrants.has(name))
			);
			const gated = isUnenableableGate(manifest, experimentStages);
			return { grants, calls: manifest.calls, ...(gated ? { gated: true } : {}) };
		},
		async calleeGated(instance) {
			if (!entries.has(instance)) return true;
			const { manifests, experimentStages } = await loadAll();
			const manifest = manifests.get(instance);
			if (!manifest) return true;
			return isUnenableableGate(manifest, experimentStages);
		},
	};
}

/**
 * The hosted relay over the server kernel's store and journal (section 8): each of the projection's mounted `http`
 * entries with the URL and bearer only the server holds, its manifest read from the written site, the session read as
 * the trust-record transport reads it, and membership and the records read for each request.
 */
function openRelay(options: {
	origin: string;
	basePath: string;
	site: string;
	projection: ProjectionV4 | ProjectionV5;
	mounts: readonly MountAccess[];
	limits: ServerLimitsV1;
	messageBytes?: () => number;
	log?: HostLogWriter;
	provider: HostProvider;
	store: SqliteAdapter;
	journal: FileJournalSink;
}): Relay {
	const { provider, store } = options;
	const baseUrl = `${options.origin}${options.basePath}`;
	const ports = serverPorts(options.site, baseUrl);
	const access = new Map(options.mounts.map((mount) => [mount.instance, mount]));
	// The provider's one connection runs a deletion's transaction to its end first, so a user it lacks is gone for good.
	const userExists = async (person: string) =>
		(await (
			await provider.auth.$context
		).adapter.findOne({
			model: 'user',
			where: [{ field: 'id', value: person }],
		})) !== null;
	const instances: RelayInstance[] = options.projection.apps.flatMap((entry): RelayInstance[] => {
		const mount = access.get(entry.instance);
		if (entry.transport !== 'http' || !mount) return [];
		// The IDs an instance knows its people by (#5639), in the server's own store, where an account's deletion finds them.
		const identity = createEngineIdentity({
			entry,
			record: { instance: entry.instance, app: entry.app },
			store,
			workspace: provider.workspace,
			source: 'provider',
			relayed: false,
			appOf: () => undefined,
		});
		return [
			{
				entry,
				...(identity ? { identity: whileAccountExists(identity, store, userExists) } : {}),
				url: mount.url,
				...(mount.bearer !== undefined ? { bearer: mount.bearer } : {}),
				async manifest(): Promise<ManifestV5> {
					const url = new URL('app-manifest.json', new URL(entry.package, baseUrl)).href;
					const read = readManifest(await ports.fetchJson(url));
					if (!read.ok) throw new Error(`The manifest of ${entry.instance} is refused`);
					return read.manifest;
				},
			},
		];
	});
	const workspace = provider.workspace;
	const { caller, calleeGated } = createRelayCallerLookup(options.projection, ports, baseUrl);
	return createRelay({
		origin: options.origin,
		workspace,
		limits: options.limits,
		serverInfo: { name: 'loam-host', version: hostVersion() },
		...(options.messageBytes ? { messageBytes: options.messageBytes } : {}),
		instances,
		caller,
		calleeGated,
		async session(incoming, sessionOptions) {
			const read = await sessionOf(provider, incoming, {
				...(sessionOptions?.recheck ? { disableRefresh: true } : {}),
			});
			if (read === 'none') return { refused: 'UNAUTHORIZED' };
			if (read === 'agent') return { refused: 'AGENT_CANNOT_SIGN_IN' };
			if (read === 'unavailable') return { refused: 'SERVER_UNAVAILABLE' };
			const rawExpiry = read.session?.expiresAt;
			const expiresAt =
				rawExpiry instanceof Date
					? rawExpiry.getTime()
					: typeof rawExpiry === 'number'
						? rawExpiry
						: typeof rawExpiry === 'string'
							? Date.parse(rawExpiry)
							: undefined;
			const rawSid = read.session?.id ?? read.session?.token;
			const sessionId =
				typeof rawSid === 'string' && rawSid.length > 0
					? createHash('sha256').update(rawSid).digest('hex')
					: undefined;
			return {
				person: read.user.id,
				...(sessionId !== undefined ? { sessionId } : {}),
				...(expiresAt !== undefined && Number.isFinite(expiresAt) ? { expiresAt } : {}),
			};
		},
		async membership(person) {
			const adapter = (await provider.auth.$context).adapter as never;
			const row = await membershipOf(adapter, workspace, person);
			return {
				mode: 'provider',
				members: row ? new Map([[person, row.role]]) : new Map(),
				digest: row?.digest ?? '',
			};
		},
		workspaceApp: (instance) => store.get<WorkspaceAppV1>('workspace-app', instance),
		projects: async () => (await store.list<ProjectV1>('project')).data,
		taskStore: store,
		accountExists: userExists,
		journal: (record) => options.journal.append(record),
		...(options.log
			? {
					onPreSessionRefusal: (code, count) =>
						logHostEvent(options.log as HostLogWriter, 'relay-refusal', { code, count }),
				}
			: {}),
	});
}
