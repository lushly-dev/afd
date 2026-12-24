/**
 * @fileoverview The hosted relay (phase 6 specification, section 8; D105; phase 3's 10.2 item 5 with A1 and A3):
 * `<base>mounts/<instance>/mcp`, the boundary between a person's browser and a team's mounted instance. In 8.1's
 * order, with nothing read past a refusal:
 *
 * - **The gate** (steps 1 to 4): `POST` and `DELETE` only, the exact path, the same-origin rule, the session's person
 *   (always the human), and an instance the deployment mounts over `http` and the server's record enables.
 * - **Parse, decide, rebuild** (steps 5 to 14): `message.ts`, `decide.ts` and `rebuild.ts`, against the server's records
 *   read for this request and the catalog the relay discovered itself (8.2), so the meta-tools and AFD's `grouped`
 *   strategy reach nothing the kernel would not.
 * - **The answer** (steps 15 to 17): `answer.ts`'s allow-list, `sessions.ts`'s bindings, cancellation and limits.
 *
 * Every refusal of the relay's own is `{ code, message, suggestion }` with `Loam-Relay-Refusal: 1`; nothing of a refused
 * request reaches the instance. Each forwarded `tools/call`, and every refusal from step 4 on, is journaled as
 * `mount-relay` with no argument, result, header or token (8.4); the refusals before step 3 are only counted.
 */

import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { JournalRecord } from '@lushly-dev/afd-core';
import {
	APPROVER_PROTOCOL,
	type CallsV1,
	DISCOVERY_LIMITS,
	type EngineIdentity,
	type EngineIdentityMeta,
	type MembershipV1,
	MOUNTED_VIEW_LIMITS,
	type ProjectV1,
	previewReady,
	previewSpecOf,
	type ScopeV1,
	trustedApp,
	type WorkspaceAppV1,
} from '@lushly-dev/loam-kernel/mounted';
import type { ProjectionAppV1 } from '@lushly-dev/loam-manifest';
import type { ServerLimitsV1 } from '@lushly-dev/loam-manifest/server';
import { type DataAdapter, MemoryAdapter } from '@lushly-dev/local-db';
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/client';
import { readBody, tooLarge } from '../body.js';
import { INERT_POLICY } from '../headers.js';
import { recordRequestActor } from '../log.js';
import { type ReadAnswer, type RpcResponse, readAnswer, StreamCut } from './answer.js';
import { type ApprovedCall, createApprovals } from './approvals.js';
import type { CatalogInstance, Catalogs } from './catalogs.js';
import { createCatalogs } from './catalogs.js';
import {
	type DecideContext,
	type DecideRefusal,
	type Decision,
	decideMessage,
	decideSubscriptionAccess,
	decideTaskAccess,
	decideWorkspaceLevel,
} from './decide.js';
import {
	CLIENT_CAPABILITIES_KEY,
	CLIENT_INFO_KEY,
	type ParsedMessage,
	PROTOCOL_VERSION_KEY,
	parseMessage,
	type RpcId,
	TASKS_EXTENSION_ID,
} from './message.js';
import { rebuildMessage, requestHeaders } from './rebuild.js';
import {
	isRefusal,
	RELAY_REFUSAL_HEADER,
	type RelayCode,
	type RelayRefusal,
	refusal,
} from './refusals.js';
import { type Rewrite, templateList, viewList, viewRead, withoutApprovals } from './rewrite.js';
import { type Binding, createRelayState, type RelayState } from './sessions.js';
import {
	createRelaySubscriptions,
	type RelayServerInfo,
	type RelaySubscriptionLimits,
	type StreamRevalidateResult,
	type StreamRevokeFilter,
	streamSubscription,
} from './subscriptions.js';
import {
	checkCreateTaskResult,
	createRelayTasks,
	hasDeclaredPreview,
	isValidTaskId,
	type RelayTaskSlot,
} from './tasks.js';

/** The relay's route below `<base>`: one instance's name, as the CLI writes `mounts/<instance>/mcp`. */
const ROUTE = /^mounts\/([a-z][a-z0-9]{0,31})\/mcp$/;

/** The answer to a session the session read refused, or the person it is for. */
export type SessionRead =
	| {
			person: string;
			label?: string;
			/** Opaque verified auth session identifier (hashed), for per-session stream caps and revocation. */
			sessionId?: string;
			/** Verified session or access-token expiry in epoch milliseconds (`<= clock()` fails closed). */
			expiresAt?: number;
	  }
	| { refused: 'UNAUTHORIZED' | 'AGENT_CANNOT_SIGN_IN' | 'SERVER_UNAVAILABLE' };

/** One mounted `http` instance of the deployment, with what only the server holds: its URL and bearer (section 13). */
export interface RelayInstance {
	entry: ProjectionAppV1;
	url: string;
	bearer?: string;
	manifest: CatalogInstance['manifest'];
	/** What the instance is told of the session's person, when its entry names `account` in `caller_identity` (#5639). */
	identity?: Pick<EngineIdentity, 'subscription'>;
}

export interface RelayOptions {
	/** `origin` of `loam.server.toml`. */
	origin: string;
	/** The deployment's workspace. */
	workspace: string;
	limits: ServerLimitsV1;
	/** Live workspace `loam.limits.messageBytes` bound (phase 5, 10.1.8); enforces `min(request_body_bytes, messageBytes)`. */
	messageBytes?: () => number;
	instances: readonly RelayInstance[];
	/** The session's person, from the provider with no cookie cache (8.1 step 3). */
	session(incoming: IncomingMessage, options?: { recheck?: boolean }): Promise<SessionRead>;
	/** The person's membership, read on every request with no cache (phase 3's 7.6). */
	membership(person: string): Promise<MembershipV1>;
	/** The server's `workspace-app` record for an instance. */
	workspaceApp(instance: string): Promise<WorkspaceAppV1 | null>;
	/** The server's `project` table. */
	projects(): Promise<readonly ProjectV1[]>;
	/**
	 * Reads a deployed calling app's served grants, `[[calls]]`, and experiment-gate state from its
	 * on-disk `app-manifest.json` so the relay can verify `expose.apps`-only mounted calls against
	 * server records (#3836).
	 */
	caller?: (
		instance: string
	) => Promise<{ grants: ReadonlySet<string>; calls: CallsV1; gated?: boolean } | undefined>;
	/** Whether a mounted callee instance's `requires_experiment` gate is closed by an unenableable stage (#3836). */
	calleeGated?: (instance: string) => Promise<boolean>;
	/** Appends to the server's journal (8.4). */
	journal(record: JournalRecord): Promise<unknown>;
	/** Hosted server store holding hashed relay task rows (Mail F8 §7.3); defaults to in-memory for units. */
	taskStore?: DataAdapter;
	/** Whether the provider still has the person's account, read before and after each new task row (#5678). */
	accountExists?: (person: string) => Promise<boolean>;
	/** The upstream `fetch`, for a test. */
	fetch?: typeof fetch;
	clock?: () => number;
	/** Off in a unit that drives discovery itself. */
	scheduleDiscovery?: boolean;
	/** Called whenever a refusal before step 3 (no session/actor) increments its counter (8.4). */
	onPreSessionRefusal?: (code: string, count: number) => void;
	/** Optional relay-side per-URI authorizer for `subscriptions/listen` (Step 2b, #5068). */
	canSubscribe?: (
		uri: string,
		caller: { person: string; instance: string; scope: ScopeV1; slug?: string }
	) => boolean | Promise<boolean>;
	/** Optional overrides for subscription stream limits (tests); defaults to `RELAY_SUBSCRIPTION_LIMITS`. */
	subscriptionLimits?: Partial<RelaySubscriptionLimits>;
	/** Server name/version included in relay-generated `SubscriptionsListenResult` completions (RS2). */
	serverInfo?: RelayServerInfo;
}

export interface Relay {
	/** Answers `<base>mounts/…` (`rest` is the raw path below `<base>`, with no query). */
	handle(incoming: IncomingMessage, outgoing: ServerResponse, rest: string): Promise<void>;
	/** The refusals made before a session was read, by code (8.4): counted, never journaled. */
	readonly counts: ReadonlyMap<string, number>;
	readonly catalogs: Catalogs;
	readonly state: RelayState;
	/** Count of currently active (pending or acknowledged) relayed `subscriptions/listen` streams. */
	readonly activeSubscriptions: number;
	/** Immediately closes active relayed subscription streams matching `filter` (or all when omitted). */
	revokeStreams(filter?: StreamRevokeFilter): void;
	/** Re-checks live session, membership, project, and instance authorization for matching (or all) active streams. */
	revalidateStreams(filter?: StreamRevokeFilter): Promise<void>;
	/** Stops accepting new subscription streams and sends graceful completion frames on active ones before listener drain. */
	closeStreams(): void;
	/** Waits for nothing in flight: every upstream request is aborted, and each binding `DELETE`d. */
	close(): Promise<void>;
}

/** The headers every answer of the relay's carries: 3.5's for anything that is not a page. */
const ANSWER_HEADERS = Object.freeze({
	'cache-control': 'no-store',
	'content-security-policy': INERT_POLICY,
	'x-content-type-options': 'nosniff',
});

/** A refusal of the relay's own, marked, with nothing of the instance's. */
function writeRefusal(
	outgoing: ServerResponse,
	refused: RelayRefusal,
	extra: Record<string, string> = {}
): void {
	if (outgoing.headersSent) return void outgoing.destroy();
	const body = `${JSON.stringify({ code: refused.code, message: refused.message, suggestion: refused.suggestion })}\n`;
	outgoing.writeHead(refused.status, {
		...ANSWER_HEADERS,
		'content-type': 'application/json; charset=utf-8',
		'content-length': Buffer.byteLength(body),
		[RELAY_REFUSAL_HEADER]: '1',
		...(refused.status === 413 ? tooLarge(outgoing) : {}),
		...extra,
	});
	outgoing.end(body);
}

/** An empty answer: a notification's `202`, a session `DELETE`'s, with no body and no `Content-Type`. */
function writeEmpty(
	outgoing: ServerResponse,
	status: number,
	extra: Record<string, string> = {}
): void {
	if (outgoing.headersSent) return void outgoing.destroy();
	outgoing.writeHead(status, { ...ANSWER_HEADERS, ...extra });
	outgoing.end();
}

/** Unknown, foreign, expired or re-decision-refused task: JSON-RPC `-32602` without `Loam-Relay-Refusal` (§7.3 step 5). */
function writeUnknownTask(outgoing: ServerResponse, id: RpcId): void {
	if (outgoing.headersSent) return void outgoing.destroy();
	const body = `${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Task not found' } })}\n`;
	outgoing.writeHead(200, {
		...ANSWER_HEADERS,
		'content-type': 'application/json',
		'content-length': Buffer.byteLength(body),
	});
	outgoing.end(body);
}

/** A header the request sent exactly once, or undefined; twice is never one value. */
function single(incoming: IncomingMessage, name: string): string | undefined | null {
	const all = incoming.headersDistinct?.[name];
	if (all !== undefined) return all.length === 1 ? (all[0] as string) : null;
	const one = incoming.headers[name];
	return Array.isArray(one) ? null : one;
}

/** 6.2's first row (8.1 step 2): `Origin` exact and a same-site fetch; for `POST`, the JSON media type (A1). */
function sameOrigin(incoming: IncomingMessage, origin: string): boolean {
	if (single(incoming, 'origin') !== origin) return false;
	const site = single(incoming, 'sec-fetch-site');
	if (site !== undefined && site !== 'same-origin') return false;
	if (incoming.method !== 'POST') return true;
	const type = single(incoming, 'content-type');
	return (
		typeof type === 'string' && type.split(';')[0]?.trim().toLowerCase() === 'application/json'
	);
}

/** Whether a `DELETE` carries a body: any length but none or zero, or a transfer encoding. */
function hasBody(incoming: IncomingMessage): boolean {
	const length = single(incoming, 'content-length');
	if (incoming.headers['transfer-encoding'] !== undefined) return true;
	return length !== undefined && length !== '0';
}

/**
 * The body as text, at most `limit` bytes; `undefined` when it is over. `api/kernel/call`'s reader, which never destroys
 * the request on the way (leaving an async iterator early did, resetting the socket before the `413`, #3540).
 */
async function readText(incoming: IncomingMessage, limit: number): Promise<string | undefined> {
	const body = await readBody(incoming, limit);
	return body === undefined ? undefined : new TextDecoder().decode(body);
}

const SUPPORTED: ReadonlySet<string> = new Set(SUPPORTED_PROTOCOL_VERSIONS);

/** The most of a page's own tool name a refusal's record keeps (8.4), so a refused name never grows the journal. */
const RECORDED_NAME_MAX = 128;

/**
 * Waits for the page to take more of a stream: its `drain`, its `close`, or the request's own abort (the deadline, the
 * page gone, a cancellation), whichever is first, with every listener removed after it (the trust review, Astra).
 */
export function drained(outgoing: ServerResponse, signal: AbortSignal): Promise<void> {
	if (signal.aborted || outgoing.destroyed) return Promise.resolve();
	return new Promise<void>((done) => {
		const finish = () => {
			outgoing.off('drain', finish);
			outgoing.off('close', finish);
			signal.removeEventListener('abort', finish);
			done();
		};
		outgoing.on('drain', finish);
		outgoing.on('close', finish);
		signal.addEventListener('abort', finish, { once: true });
	});
}

/** Waits for `work`, at most `ms`: whether it ended in that time. */
async function within(work: Promise<void>, ms: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<false>((done) => {
		timer = setTimeout(() => done(false), Math.max(0, ms));
	});
	return Promise.race([work.then(() => true), late]).finally(() => clearTimeout(timer));
}

/** One request's record (8.4): never an argument, a result, a header or a token. */
interface Outcome {
	instance: string;
	command: string;
	scope?: ScopeV1;
	/** Client-cited calling app instance whose server-side grant admitted an `expose.apps`-only call (#3836). */
	claimedCaller?: string;
	status: number;
	code?: RelayCode | string;
	/** The call carried a person's approval to the instance: that it did, never the handle or the token (7.2). */
	approved?: boolean;
	/** A `tools/call` or a `resources/read`, journaled when forwarded. */
	call?: boolean;
}

export function createRelay(options: RelayOptions): Relay {
	const { origin, workspace, limits } = options;
	const clock = options.clock ?? Date.now;
	const fetcher = options.fetch ?? fetch;
	const byInstance = new Map(
		options.instances.map((instance) => [instance.entry.instance, instance])
	);
	const counts = new Map<string, number>();
	const count = (code: string) => {
		const next = (counts.get(code) ?? 0) + 1;
		counts.set(code, next);
		options.onPreSessionRefusal?.(code, next);
	};
	const writes = new Set<Promise<unknown>>();
	/** Set by `close()`: a request already past the host's own check is refused before it forwards anything. */
	let closed = false;
	const controllers = new Set<AbortController>();

	const enabled = async (instance: string): Promise<boolean> => {
		const record = await options.workspaceApp(instance);
		return record !== null && record.listed !== null && record.overrides.enabled !== false;
	};
	const calleeLevels = new Map<string, Promise<readonly ('workspace' | 'project')[]>>();
	const scopeLevelsOf = (target: RelayInstance): Promise<readonly ('workspace' | 'project')[]> => {
		if (target.entry.projects !== undefined) return Promise.resolve(['project'] as const);
		const key = target.entry.instance;
		const existing = calleeLevels.get(key);
		if (existing) return existing;
		const next: Promise<readonly ('workspace' | 'project')[]> = target
			.manifest()
			.then(
				(manifest) =>
					(manifest.app?.scope_levels ?? ['workspace']) as readonly ('workspace' | 'project')[]
			)
			.catch(() => {
				if (calleeLevels.get(key) === next) calleeLevels.delete(key);
				return [] as const;
			});
		calleeLevels.set(key, next);
		return next;
	};
	const catalogs = createCatalogs({
		instances: options.instances.map((instance) => ({
			entry: instance.entry,
			url: instance.url,
			...(instance.bearer !== undefined ? { bearer: instance.bearer } : {}),
			manifest: instance.manifest,
			enabled: () => enabled(instance.entry.instance),
		})),
		...(options.fetch ? { fetch: options.fetch } : {}),
		...(options.clock ? { clock: options.clock } : {}),
		...(options.scheduleDiscovery === false ? { schedule: false } : {}),
	});

	/** A binding's upstream `DELETE`, with the relay's headers only: the page's own, or one the relay ends itself. */
	function deleteUpstream(
		binding: Binding,
		signal: AbortSignal = AbortSignal.timeout(limits.relay_timeout_ms)
	): Promise<Response> | undefined {
		const instance = byInstance.get(binding.instance);
		if (!instance) return undefined;
		const headers: Record<string, string> = {
			'mcp-session-id': binding.id,
			'accept-encoding': 'identity',
		};
		if (binding.protocolVersion !== undefined)
			headers['mcp-protocol-version'] = binding.protocolVersion;
		if (instance.bearer !== undefined) headers.authorization = `Bearer ${instance.bearer}`;
		return fetcher(instance.url, {
			method: 'DELETE',
			headers,
			redirect: 'manual',
			signal,
		});
	}

	/** An idle or evicted binding, or one open at close, ended upstream (step 16). */
	async function endUpstream(binding: Binding): Promise<void> {
		const response = await deleteUpstream(binding);
		await response?.body?.cancel().catch(() => {});
	}
	const approvals = createApprovals(clock);
	const relayTasks = createRelayTasks(
		options.taskStore ?? new MemoryAdapter(),
		clock,
		options.accountExists
	);
	const subscriptions = createRelaySubscriptions(options.subscriptionLimits);
	const state = createRelayState({
		concurrency: limits.relay_concurrency_per_person,
		idleMs: limits.relay_session_idle_ms,
		end: endUpstream,
		clock,
	});

	/** Best-effort upstream `tasks/cancel` when a created task is malformed or cannot be persisted (§7.3 step 4, R-T4). */
	async function cancelUpstream(
		instance: RelayInstance,
		taskId: string,
		timeoutMs: number
	): Promise<void> {
		if (timeoutMs <= 0 || !isValidTaskId(taskId)) return;
		const body = JSON.stringify({
			jsonrpc: '2.0',
			id: 'relay-cancel',
			method: 'tasks/cancel',
			params: {
				taskId,
				_meta: {
					[PROTOCOL_VERSION_KEY]: APPROVER_PROTOCOL,
					[CLIENT_INFO_KEY]: { name: 'loam-host', version: '1' },
					[CLIENT_CAPABILITIES_KEY]: { extensions: { [TASKS_EXTENSION_ID]: {} } },
				},
			},
		});
		const headers: Record<string, string> = {
			'content-type': 'application/json',
			accept: 'application/json, text/event-stream',
			'accept-encoding': 'identity',
			'mcp-method': 'tasks/cancel',
			'mcp-name': taskId,
			'mcp-protocol-version': APPROVER_PROTOCOL,
			...(instance.bearer !== undefined ? { authorization: `Bearer ${instance.bearer}` } : {}),
		};
		try {
			const response = await fetcher(instance.url, {
				method: 'POST',
				headers,
				body,
				redirect: 'manual',
				signal: AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs))),
			});
			await response.body?.cancel().catch(() => {});
		} catch {
			// Best-effort cleanup cancel: never masks the 502 MOUNT_RESULT_INVALID refusal.
		}
	}

	/**
	 * The call a person's approval would be for, when the shell may release it (phase 5, 7.2): a command whose entry says
	 * `approvals = "shell"` and previews it by a read the relay's own catalog holds, on the one era AFD takes an approval.
	 */
	function approvable(
		instance: RelayInstance,
		person: string,
		message: ParsedMessage,
		decision: Decision
	): ApprovedCall | undefined {
		if (decision.kind !== 'command' || message.modern?.protocolVersion !== APPROVER_PROTOCOL)
			return undefined;
		const { command, input, scope, claimedCaller } = decision;
		const { entry } = instance;
		if (!previewReady(entry, catalogs.get(entry.instance)?.commands ?? [], command.name))
			return undefined;
		return {
			person,
			instance: entry.instance,
			command: command.tool,
			input,
			scope,
			claimedCaller,
			agentRequest: message.agentRequest,
			workspaceFolder: command.workspaceFolder,
		};
	}

	/**
	 * Whether the catalog may be behind the instance for this message, so it is discovered again once (8.2): it lacks the
	 * command or the view, or the entry previews the command by a read or a key the catalog does not hold (phase 5, 7.2).
	 */
	function stale(
		instance: RelayInstance,
		message: ParsedMessage,
		decision: Decision | DecideRefusal
	): boolean {
		if ('missing' in decision) return decision.missing === true;
		if (!('kind' in decision) || decision.kind !== 'command') return false;
		const { entry } = instance;
		const { name } = decision.command;
		return (
			message.modern?.protocolVersion === APPROVER_PROTOCOL &&
			previewSpecOf(entry, name) !== undefined &&
			!previewReady(entry, catalogs.get(entry.instance)?.commands ?? [], name)
		);
	}

	function record(person: string, started: number, outcome: Outcome): void {
		const actor = { kind: 'human' as const, id: person };
		const hash = createHash('sha256')
			.update(JSON.stringify({ actor, interface: 'relay' }))
			.digest('hex');
		const result = outcome.code
			? {
					success: false as const,
					error: {
						code: String(outcome.code),
						message: 'The relay refused the request',
						suggestion: 'See the code',
					},
					data: { status: outcome.status },
				}
			: { success: true as const, data: { status: outcome.status } };
		const write = options
			.journal({
				timestamp: new Date(started).toISOString(),
				command: 'mount-relay',
				input: {
					instance: outcome.instance,
					command: outcome.command,
					...(outcome.scope ? { scope: outcome.scope } : {}),
					...(outcome.claimedCaller ? { claimedCaller: outcome.claimedCaller } : {}),
					...(outcome.approved ? { approved: true } : {}),
				},
				actor,
				contextDigest: { hash: `sha256:${hash}`, interface: 'relay' },
				result: result as JournalRecord['result'],
				durationMs: Math.max(0, clock() - started),
			})
			.catch(() => {});
		writes.add(write);
		void write.finally(() => writes.delete(write));
	}

	/** Sends the rebuilt message and passes the answer back by allow-list (steps 14 to 16). */
	async function forward(request: {
		incoming: IncomingMessage;
		outgoing: ServerResponse;
		instance: RelayInstance;
		person: string;
		message: ParsedMessage;
		decision: Decision;
		binding: Binding | undefined;
		/** The server's own token, for the call a person approved (phase 5, 7.2). */
		approval?: string;
		/** What the instance is told of the person (#5639). */
		account?: EngineIdentityMeta;
		/** Whether to forward the MCP Tasks extension on the rebuilt request (Mail F8 §7.3 step 2, R-T2). */
		forwardTasks?: boolean;
		/**
		 * Set for a task-declaring `tools/call`: buffers JSON and SSE streams up to the single response and
		 * validates/persists the hashed task row before any HTTP status is written (§7.3 step 4, R-T4).
		 */
		onTaskCreate?: (response: RpcResponse) => Promise<boolean>;
		/** Updates the stored relay task row after an upstream `tasks/get` or `tasks/cancel` answer (§7.3 step 6). */
		onTaskResponse?: (response: RpcResponse) => Promise<void>;
		/** What passes back of the instance's response (step 15). */
		rewrite: Rewrite;
		/** False for a call the shell may release: no notification passes back before its answer is known. */
		notifications: boolean;
		/** What is left of the request's deadline. */
		timeoutMs: number;
		/** An `initialize`'s reserved place, given up once the answer binds a session or does not. */
		reservation?: () => void;
	}): Promise<{ status: number; code?: RelayCode }> {
		const { incoming, outgoing, instance, person, message, decision, binding } = request;
		/** A refusal of the relay's own while forwarding, written and returned so the record holds its code. */
		const fail = (code: RelayCode, message: string) => {
			const refused = refusal(code, message);
			writeRefusal(outgoing, refused);
			return { status: refused.status, code };
		};
		const rebuilt = rebuildMessage(
			message,
			decision,
			request.approval,
			request.forwardTasks === true,
			request.account
		);
		const pageVersion = single(incoming, 'mcp-protocol-version');
		const headers = requestHeaders({
			rebuilt,
			...(instance.bearer !== undefined ? { bearer: instance.bearer } : {}),
			...(binding
				? {
						session: {
							id: binding.id,
							...(binding.protocolVersion !== undefined
								? { protocolVersion: binding.protocolVersion }
								: {}),
						},
					}
				: {}),
			...(typeof pageVersion === 'string' && SUPPORTED.has(pageVersion)
				? { statelessVersion: pageVersion }
				: {}),
		});
		const controller = new AbortController();
		controllers.add(controller);
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			controller.abort(new Error('The instance did not answer in time'));
		}, request.timeoutMs);
		// An aborted page request aborts its upstream request and frees its slot (step 15).
		const pageGone = () => {
			if (!outgoing.writableFinished) controller.abort(new Error('The page went away'));
		};
		outgoing.on('close', pageGone);
		const landed =
			message.id !== undefined
				? state.fly(
						{ person, instance: instance.entry.instance, binding: binding?.id, id: message.id },
						controller
					)
				: () => {};
		try {
			let response: Response;
			try {
				response = await fetcher(instance.url, {
					method: 'POST',
					headers,
					body: rebuilt.body,
					redirect: 'manual',
					signal: controller.signal,
				});
			} catch {
				if (outgoing.destroyed) return { status: 499 };
				return fail(
					timedOut ? 'MOUNT_TIMEOUT' : 'MOUNT_UNREACHABLE',
					'The instance did not answer'
				);
			}
			// Step 16: an upstream `404` on a bound id drops the binding.
			if (response.status === 404 && binding) state.drop(binding.id);
			const issued =
				message.method === 'initialize' ? response.headers.get('mcp-session-id') : null;
			let answer: ReadAnswer;
			try {
				answer = await readAnswer(response, {
					id: message.id,
					max: limits.relay_response_bytes,
					rewrite: request.rewrite,
					notifications: request.notifications,
				});
			} catch {
				if (outgoing.destroyed) return { status: 499 };
				return fail(
					timedOut ? 'MOUNT_TIMEOUT' : 'MOUNT_UNREACHABLE',
					'The instance did not answer'
				);
			}
			if (answer.kind === 'invalid')
				return fail('MOUNT_RESULT_INVALID', 'The instance answered outside the protocol');
			// Step 16: `Mcp-Session-Id` passes back only on a legacy `initialize`'s answer, bound to its person and instance.
			const back: Record<string, string> = {};
			let bound: Binding | undefined;
			if (issued !== null && response.status >= 200 && response.status < 300) {
				const made = state.bind(issued, person, instance.entry.instance);
				request.reservation?.();
				if (made === false) {
					if (answer.kind === 'stream') await answer.events.return();
					// Refused because the relay is closing: the session it opened is ended upstream, so none stays open
					// (the re-check, Opus). Another person's id is theirs, and is left alone.
					if (closed)
						void endUpstream({
							id: issued,
							person,
							instance: instance.entry.instance,
							lastUsed: clock(),
							inFlight: 0,
						}).catch(() => {});
					return closed
						? fail('SERVER_UNAVAILABLE', 'The hosted server is stopping')
						: fail('MOUNT_RESULT_INVALID', 'The instance issued a session another holds');
				}
				bound = made;
				back['mcp-session-id'] = issued;
			}
			const version = (result: unknown) => {
				const named = (result as { protocolVersion?: unknown } | undefined)?.protocolVersion;
				if (bound && typeof named === 'string') bound.protocolVersion = named;
			};
			request.reservation?.();
			if (answer.kind === 'empty') {
				writeEmpty(outgoing, answer.status, back);
				return { status: answer.status };
			}
			if (answer.kind === 'body') {
				if (answer.response) {
					version(answer.response.result);
					if (request.onTaskCreate && answer.status === 200) {
						const ok = await request.onTaskCreate(answer.response);
						if (!ok) return fail('MOUNT_RESULT_INVALID', 'The instance returned an invalid task');
					}
					if (request.onTaskResponse) {
						await request.onTaskResponse(answer.response);
					}
				}
				if (outgoing.headersSent) {
					outgoing.destroy();
					return { status: 499 };
				}
				if (answer.text === undefined) {
					writeEmpty(outgoing, answer.status, back);
					return { status: answer.status };
				}
				const body = `${answer.text}\n`;
				outgoing.writeHead(answer.status, {
					...ANSWER_HEADERS,
					...back,
					'content-type': 'application/json',
					'content-length': Buffer.byteLength(body),
				});
				outgoing.end(body);
				return { status: answer.status };
			}
			// A task-declaring `tools/call` buffers the SSE stream up to its single response so the hashed task
			// row is validated and written before any HTTP status leaves the relay (§7.3 step 4, R-T4).
			if (request.onTaskCreate) {
				const buffered: string[] = [];
				let finalResponse: RpcResponse | undefined;
				try {
					try {
						for await (const event of answer.events) {
							buffered.push(event.text);
							if (event.response) {
								version(event.response.result);
								finalResponse = event.response;
							}
						}
					} catch {
						if (outgoing.destroyed) return { status: 499 };
						return fail(
							timedOut ? 'MOUNT_TIMEOUT' : 'MOUNT_RESULT_INVALID',
							timedOut
								? 'The instance did not answer in time'
								: 'The instance answered outside the protocol'
						);
					}
					if (!finalResponse) {
						return fail('MOUNT_RESULT_INVALID', 'The instance answered outside the protocol');
					}
					const ok = await request.onTaskCreate(finalResponse);
					if (!ok) return fail('MOUNT_RESULT_INVALID', 'The instance returned an invalid task');
					if (outgoing.headersSent || outgoing.destroyed) {
						outgoing.destroy();
						return { status: 499 };
					}
					outgoing.writeHead(200, {
						...ANSWER_HEADERS,
						...back,
						'content-type': 'text/event-stream',
					});
					for (const chunk of buffered) {
						if (!outgoing.write(chunk)) await drained(outgoing, controller.signal);
						if (outgoing.destroyed || controller.signal.aborted) {
							outgoing.destroy();
							return timedOut ? { status: 200, code: 'MOUNT_TIMEOUT' } : { status: 499 };
						}
					}
					outgoing.end();
					return { status: 200 };
				} finally {
					controller.abort(new Error('The stream ended'));
				}
			}
			// A stream: the status now, then each event the allow-list keeps, ended after the one response.
			outgoing.writeHead(200, { ...ANSWER_HEADERS, ...back, 'content-type': 'text/event-stream' });
			let answered = false;
			try {
				for await (const event of answer.events) {
					if (event.response) {
						version(event.response.result);
						if (request.onTaskResponse) await request.onTaskResponse(event.response);
						answered = true;
					}
					if (!outgoing.write(event.text)) await drained(outgoing, controller.signal);
					if (outgoing.destroyed || controller.signal.aborted) throw new StreamCut('size');
				}
				outgoing.end();
			} catch (cause) {
				// Past the size or the deadline after the status, or a response for another request: the stream is cut,
				// and its record says why (the re-check, Opus).
				outgoing.destroy();
				if (timedOut) return { status: 200, code: 'MOUNT_TIMEOUT' };
				if (cause instanceof StreamCut || !answered)
					return { status: 200, code: 'MOUNT_RESULT_INVALID' };
			} finally {
				controller.abort(new Error('The stream ended'));
			}
			// A stream that ended with no response is no answer either.
			return answered ? { status: 200 } : { status: 200, code: 'MOUNT_RESULT_INVALID' };
		} finally {
			request.reservation?.();
			clearTimeout(timer);
			outgoing.off('close', pageGone);
			controllers.delete(controller);
			landed();
		}
	}

	async function handle(
		incoming: IncomingMessage,
		outgoing: ServerResponse,
		rest: string
	): Promise<void> {
		const started = clock();
		const method = incoming.method ?? 'GET';
		const early = (refused: RelayRefusal, extra?: Record<string, string>) => {
			count(refused.code);
			writeRefusal(outgoing, refused, extra);
		};
		// Step 1: the method and the path, exact: no query or fragment, no other spelling.
		if (method !== 'POST' && method !== 'DELETE') {
			return early(
				refusal('MOUNT_METHOD_REFUSED', 'The relay takes POST and DELETE only', undefined, 405),
				{ allow: 'POST, DELETE' }
			);
		}
		const name = ROUTE.exec(rest)?.[1];
		if (name === undefined || /[?#]/.test(incoming.url ?? ''))
			return early(refusal('INSTANCE_UNKNOWN', 'No such instance'));
		// Step 2: the same-origin rule; a `DELETE` carries no body and names its session (A1).
		if (!sameOrigin(incoming, origin))
			return early(refusal('REQUEST_NOT_SAME_ORIGIN', 'Only the shell calls this route'));
		const sessionId = single(incoming, 'mcp-session-id');
		if (sessionId === null) return early(refusal('REQUEST_INVALID', 'One session id at most'));
		if (method === 'DELETE' && (hasBody(incoming) || !sessionId))
			return early(
				refusal('REQUEST_INVALID', 'A session DELETE carries no body and names its session')
			);
		// Step 3: the session and the principal, always the human.
		let read: SessionRead;
		try {
			read = await options.session(incoming);
		} catch {
			read = { refused: 'SERVER_UNAVAILABLE' };
		}
		if ('refused' in read) {
			const messages = {
				UNAUTHORIZED: 'Authentication required',
				AGENT_CANNOT_SIGN_IN: 'An agent never signs in as a person',
				SERVER_UNAVAILABLE: 'The sign-in provider did not answer',
			} as const;
			return early(refusal(read.refused, messages[read.refused]));
		}
		const { person } = read;
		recordRequestActor(incoming, 'human');
		// From here every refusal is journaled with its code (8.4).
		let outcome: Outcome = { instance: name, command: method, status: 0 };
		const refuse = (refused: RelayRefusal, extra?: Record<string, string>) => {
			outcome = { ...outcome, status: refused.status, code: refused.code };
			writeRefusal(outgoing, refused, extra);
		};
		try {
			// Step 4: the instance, in the deployment, mounted over `http`, enabled in the server's record; the same bytes
			// for one that is disabled as for one that does not exist.
			const instance = byInstance.get(name);
			if (instance?.entry.transport !== 'http' || !(await enabled(name)))
				return refuse(refusal('INSTANCE_UNKNOWN', 'No such instance'));
			// The records each decision reads, read for it: after the body arrives, and again after a rediscovery, so a
			// project closed or caller disabled while a request was still arriving is closed to it (the trust review, Astra).
			const contextNow = async (callerName?: string): Promise<DecideContext> => {
				const [membership, projects, record, calleeScopeLevels, calleeGated, callerRecord] =
					await Promise.all([
						options.membership(person),
						options.projects(),
						options.workspaceApp(name),
						scopeLevelsOf(instance),
						options.calleeGated
							? options.calleeGated(name).catch(() => true)
							: Promise.resolve(false),
						callerName !== undefined && options.caller !== undefined
							? Promise.all([
									enabled(callerName),
									options.caller(callerName).catch(() => undefined),
								]).then(([callerEnabled, manifest]) =>
									manifest
										? {
												instance: callerName,
												enabled: callerEnabled,
												...(manifest.gated ? { gated: true } : {}),
												grants: manifest.grants,
												calls: manifest.calls,
											}
										: undefined
								)
							: Promise.resolve(undefined),
					]);
				return {
					workspace,
					entry: instance.entry,
					person,
					membership,
					projects,
					trusted: trustedApp(record ?? undefined, instance.entry),
					catalog: catalogs.get(name),
					calleeScopeLevels,
					...(calleeGated ? { calleeGated: true } : {}),
					...(callerRecord ? { caller: callerRecord } : {}),
				};
			};
			if (method === 'DELETE') {
				const context = await contextNow();
				// A session `DELETE` is decided at workspace level, and forwarded only for the person's own bound id; an
				// unknown, evicted or foreign id is answered `204` with the same bytes, and nothing is forwarded.
				const member = decideWorkspaceLevel(context, undefined);
				if (member) return refuse(member);
				const binding = state.binding(sessionId as string, person, name);
				if (!binding) {
					outcome.status = 204;
					return writeEmpty(outgoing, 204);
				}
				const release = state.acquire(person);
				if (!release)
					return refuse(refusal('MOUNT_LIMIT', 'Too many requests in flight'), {
						'retry-after': '1',
					});
				try {
					state.drop(binding.id);
					// The instance's answer by the same allow-list: an empty `2xx` as it is, anything else with no body.
					let answer: ReadAnswer;
					const deadline = AbortSignal.timeout(limits.relay_timeout_ms);
					try {
						const response = (await deleteUpstream(binding, deadline)) as Response;
						answer = await readAnswer(response, {
							id: undefined,
							max: limits.relay_response_bytes,
							rewrite: withoutApprovals(),
						});
					} catch {
						// The same deadline as a `POST`'s: no answer in `relay_timeout_ms` is `504`.
						return refuse(
							deadline.aborted
								? refusal('MOUNT_TIMEOUT', 'The instance did not answer in time')
								: refusal('MOUNT_UNREACHABLE', 'The instance did not answer')
						);
					}
					if (answer.kind === 'invalid' || answer.kind === 'stream')
						return refuse(
							refusal('MOUNT_RESULT_INVALID', 'The instance answered outside the protocol')
						);
					outcome.status = answer.status;
					if (answer.kind === 'body' && answer.text !== undefined) {
						// A JSON-RPC error the allow-list kept passes back as a `POST`'s does.
						const text = `${answer.text}\n`;
						outgoing.writeHead(answer.status, {
							...ANSWER_HEADERS,
							'content-type': 'application/json',
							'content-length': Buffer.byteLength(text),
						});
						outgoing.end(text);
					} else writeEmpty(outgoing, answer.status);
				} finally {
					release();
				}
				return;
			}
			// Step 5: one message, within the tighter of `limits.request_body_bytes` and workspace `loam.limits.messageBytes` (10.1.8).
			const configuredMessageBytes = options.messageBytes?.();
			const maxBodyBytes =
				typeof configuredMessageBytes === 'number' &&
				Number.isFinite(configuredMessageBytes) &&
				configuredMessageBytes > 0
					? Math.min(limits.request_body_bytes, configuredMessageBytes)
					: limits.request_body_bytes;
			const body = await readText(incoming, maxBodyBytes);
			if (body === undefined)
				return refuse(refusal('REQUEST_TOO_LARGE', 'The message is over the body limit'));
			const tasksEnabled = (instance.entry as { tasks?: unknown }).tasks === true;
			const message = parseMessage(body, {
				depth: DISCOVERY_LIMITS.depth,
				workspace,
				views: (instance.entry as { views?: unknown }).views === true,
				tasks: tasksEnabled,
				maxSubscriptionUris: subscriptions.limits.maxUris,
			});
			if (isRefusal(message)) return refuse(message);
			const taskMethod = message.method === 'tasks/get' || message.method === 'tasks/cancel';
			// The page's own name, bounded, until the decision names the catalog's (8.4): a refusal records no more.
			outcome.command =
				message.method === 'tools/call'
					? (message.name as string).slice(0, RECORDED_NAME_MAX)
					: message.method;
			outcome.call =
				message.method === 'tools/call' ||
				message.method === 'resources/read' ||
				message.method === 'subscriptions/listen' ||
				taskMethod;
			if (message.scope) outcome.scope = message.scope;
			// Mail F8 §7.3 step 5 (R-T3): `tasks/get` and `tasks/cancel` look up the hashed row and re-decide
			// the row's command, scope and caller now; any missing/expired/foreign/refused case is `-32602`.
			if (taskMethod) {
				if (!(await enabled(name))) return refuse(refusal('INSTANCE_UNKNOWN', 'No such instance'));
				const row = await relayTasks.lookup(name, message.taskId as string, person);
				if (!row) {
					outcome.status = 200;
					outcome.code = 'MOUNT_TASK_UNKNOWN';
					return writeUnknownTask(outgoing, message.id as RpcId);
				}
				let redecided = decideTaskAccess(row, await contextNow(row.caller));
				if ('missing' in redecided && redecided.missing === true) {
					await catalogs.rediscover(name);
					if (!(await enabled(name)))
						return refuse(refusal('INSTANCE_UNKNOWN', 'No such instance'));
					redecided = decideTaskAccess(row, await contextNow(row.caller));
				}
				if (isRefusal(redecided)) {
					outcome.status = 200;
					outcome.code = 'MOUNT_TASK_UNKNOWN';
					return writeUnknownTask(outgoing, message.id as RpcId);
				}
				if (row.scope) outcome.scope = row.scope;
				if (redecided.claimedCaller) outcome.claimedCaller = redecided.claimedCaller;
				if (closed) return refuse(refusal('SERVER_UNAVAILABLE', 'The hosted server is stopping'));
				const release = state.acquire(person);
				if (!release)
					return refuse(refusal('MOUNT_LIMIT', 'Too many requests in flight'), {
						'retry-after': '1',
					});
				try {
					const forwarded = await forward({
						incoming,
						outgoing,
						instance,
						person,
						message,
						decision: { kind: 'task' },
						binding: undefined,
						forwardTasks: message.tasksExtension === true,
						onTaskResponse: (rpcResponse) => relayTasks.updateAfterAnswer(row, rpcResponse),
						rewrite: withoutApprovals(),
						notifications: true,
						timeoutMs: Math.max(1, limits.relay_timeout_ms),
					});
					outcome.status = forwarded.status;
					if (forwarded.code !== undefined) outcome.code = forwarded.code;
				} finally {
					release();
				}
				return;
			}
			// Steps 9 to 11; a command the catalog does not hold is discovered again once (8.2).
			if (!(await enabled(name))) return refuse(refusal('INSTANCE_UNKNOWN', 'No such instance'));
			let decision = decideMessage(message, await contextNow(message.caller));
			// A view has the kernel's own deadline (phase 5, 9.3), and a rediscovery for it is within that.
			const view = message.method.startsWith('resources/');
			const began = performance.now();
			const left = () =>
				view
					? Math.min(limits.relay_timeout_ms, MOUNTED_VIEW_LIMITS.ms) - (performance.now() - began)
					: limits.relay_timeout_ms;
			if (stale(instance, message, decision)) {
				const rediscovered = catalogs.rediscover(name);
				const ended = view ? await within(rediscovered, left()) : await rediscovered;
				if (ended === false)
					return refuse(refusal('MOUNT_TIMEOUT', 'The instance did not answer in time'));
				if (!(await enabled(name))) return refuse(refusal('INSTANCE_UNKNOWN', 'No such instance'));
				decision = decideMessage(message, await contextNow(message.caller));
			}
			if (isRefusal(decision)) return refuse(decision);
			if (decision.kind === 'command') {
				outcome.command = decision.command.tool;
				if (decision.scope) outcome.scope = decision.scope;
				else delete outcome.scope;
				if (decision.claimedCaller) outcome.claimedCaller = decision.claimedCaller;
				else delete outcome.claimedCaller;
			}
			// The account an instance asks to be told (#5639), from the session's person and never from the page. Read before
			// a slot, a session or an approval is taken, so a failure costs none of them and nothing is forwarded.
			let account: EngineIdentityMeta | undefined;
			if (instance.identity && (decision.kind === 'command' || decision.kind === 'subscribe')) {
				try {
					account = await instance.identity.subscription(person);
				} catch {
					return refuse(
						refusal(
							'MOUNT_ACCOUNT_UNAVAILABLE',
							"The instance's ID for this account could not be read"
						)
					);
				}
			}
			if (decision.kind === 'subscribe') {
				outcome.scope = decision.scope;
				// Step 16: any supplied `Mcp-Session-Id` must name this person's own binding at this instance.
				let subBinding: Binding | undefined;
				if (sessionId) {
					subBinding = state.binding(sessionId, person, name);
					if (!subBinding) {
						return refuse(refusal('MOUNT_SESSION_UNKNOWN', 'The relay does not know this session'));
					}
				}
				if (read.expiresAt !== undefined && read.expiresAt <= clock()) {
					return refuse(refusal('UNAUTHORIZED', 'Session expired'));
				}
				if (closed) return refuse(refusal('SERVER_UNAVAILABLE', 'The hosted server is stopping'));
				let admittedUris = decision.uris;
				if (options.canSubscribe) {
					const allowed: string[] = [];
					for (const uri of decision.uris) {
						try {
							const ok = await options.canSubscribe(uri, {
								person,
								instance: name,
								scope: decision.scope,
								...(decision.slug !== undefined ? { slug: decision.slug } : {}),
							});
							if (ok === true) allowed.push(uri);
						} catch {
							// Fail closed on authorizer error.
						}
					}
					if (allowed.length === 0) {
						return refuse(
							refusal(
								'MOUNT_COMMAND_NOT_EXPOSED',
								'No requested resource URI is subscribable in this scope'
							)
						);
					}
					admittedUris = allowed;
				}
				const maxLifetimeDeadline = clock() + subscriptions.limits.maxStreamLifetimeMs;
				const deadlineAt =
					read.expiresAt !== undefined
						? Math.min(maxLifetimeDeadline, read.expiresAt)
						: maxLifetimeDeadline;
				const rebuilt = rebuildMessage(
					message,
					{ ...decision, uris: admittedUris },
					undefined,
					false,
					account
				);
				const headers = requestHeaders({
					rebuilt,
					...(instance.bearer !== undefined ? { bearer: instance.bearer } : {}),
					...(subBinding ? { session: subBinding } : {}),
				});
				const revalidate = async (uri?: string): Promise<StreamRevalidateResult> => {
					let currentSession: SessionRead;
					try {
						currentSession = await options.session(incoming, { recheck: true });
					} catch {
						return {
							ok: false,
							refusal: refusal('SERVER_UNAVAILABLE', 'The sign-in provider did not answer'),
						};
					}
					if ('refused' in currentSession) {
						return {
							ok: false,
							refusal: refusal(currentSession.refused, 'Session is no longer valid'),
						};
					}
					if (
						currentSession.person !== person ||
						(read.sessionId !== undefined && currentSession.sessionId !== read.sessionId) ||
						(currentSession.expiresAt !== undefined && currentSession.expiresAt <= clock())
					) {
						return { ok: false, refusal: refusal('UNAUTHORIZED', 'Session is no longer valid') };
					}
					if (!(await enabled(name))) {
						return { ok: false, refusal: refusal('INSTANCE_UNKNOWN', 'No such instance') };
					}
					const freshContext = await contextNow();
					const redecided = decideSubscriptionAccess(decision.scope, freshContext);
					if (isRefusal(redecided)) {
						return { ok: false, refusal: redecided };
					}
					if (uri !== undefined && options.canSubscribe) {
						try {
							const ok = await options.canSubscribe(uri, {
								person,
								instance: name,
								scope: redecided.scope,
								...(redecided.slug !== undefined ? { slug: redecided.slug } : {}),
							});
							if (ok !== true) {
								return {
									ok: false,
									refusal: refusal(
										'MOUNT_COMMAND_NOT_EXPOSED',
										'Resource subscription is no longer authorized'
									),
								};
							}
						} catch {
							return {
								ok: false,
								refusal: refusal(
									'MOUNT_COMMAND_NOT_EXPOSED',
									'Resource subscription is no longer authorized'
								),
							};
						}
					}
					return { ok: true };
				};
				const usingBinding = subBinding ? state.use(subBinding) : () => {};
				let streamed: { status: number; code?: RelayCode };
				try {
					streamed = await streamSubscription({
						outgoing,
						instanceName: name,
						instanceUrl: instance.url,
						person,
						sessionId: read.sessionId,
						scope: decision.scope,
						requestId: message.id as RpcId,
						requestedUris: admittedUris,
						rebuilt,
						headers,
						answerHeaders: ANSWER_HEADERS,
						...(options.serverInfo ? { serverInfo: options.serverInfo } : {}),
						fetcher,
						clock,
						deadlineAt,
						ackTimeoutMs: Math.min(limits.relay_timeout_ms, subscriptions.limits.ackTimeoutMs),
						subscriptions,
						revalidate,
						writeRefusal,
						writeEmpty,
						drained,
					});
				} finally {
					usingBinding();
				}
				outcome.status = streamed.status;
				if (streamed.code !== undefined) outcome.code = streamed.code;
				return;
			}
			// Mail F8 §7.3 step 2 (R-T2, R-T6): a task-declaring `tools/call` is allowed only for an
			// eligible command (`tasks = true`, command decision, no `preview`, `task: optional|required`,
			// no `approval: 'required'`, no approval handle).
			const taskCreate = message.method === 'tools/call' && message.tasksExtension === true;
			if (taskCreate) {
				if (
					!tasksEnabled ||
					decision.kind !== 'command' ||
					hasDeclaredPreview(instance.entry, decision.command.name) ||
					(decision.command.task !== 'optional' && decision.command.task !== 'required') ||
					decision.command.approval === 'required' ||
					message.approval !== undefined
				) {
					return refuse(refusal('REQUEST_INVALID', 'This command cannot run as a task'));
				}
			}
			// Step 16: the page's session id must be its own binding at this instance; an `initialize` starts a new one.
			let binding: Binding | undefined;
			if (message.method !== 'initialize' && sessionId) {
				binding = state.binding(sessionId, person, name);
				if (!binding)
					return refuse(refusal('MOUNT_SESSION_UNKNOWN', 'The relay does not know this session'));
			}
			// Step 17: cancellation is the relay's own, holds no slot, and is answered `202` whatever it aborted.
			if (decision.kind === 'cancel') {
				state.cancel(person, name, binding?.id, decision.requestId);
				outcome.status = 202;
				return writeEmpty(outgoing, 202);
			}
			// A view's deadline may have passed while the records were read again.
			if (left() <= 0)
				return refuse(refusal('MOUNT_TIMEOUT', 'The instance did not answer in time'));
			// The relay closed while this request's body or records were read: nothing more leaves for the instance.
			if (closed) return refuse(refusal('SERVER_UNAVAILABLE', 'The hosted server is stopping'));
			const release = state.acquire(person);
			if (!release)
				return refuse(refusal('MOUNT_LIMIT', 'Too many requests in flight'), {
					'retry-after': '1',
				});
			// An `initialize` takes its slot first, then a place among the person's four sessions, held until it binds.
			let reservation: (() => void) | undefined;
			if (message.method === 'initialize') {
				reservation = state.reserve(person, name);
				if (!reservation) {
					release();
					return refuse(refusal('MOUNT_LIMIT', 'Every session of this instance is busy'), {
						'retry-after': '1',
					});
				}
			}
			const using = binding ? state.use(binding) : () => {};
			let taskSlot: RelayTaskSlot | undefined;
			try {
				// Mail F8 §7.3 step 3 (R-T8): at most 8 unexpired running tasks per person on one instance.
				if (taskCreate) {
					taskSlot = await relayTasks.reserveSlot(person, name);
					if (!taskSlot) {
						return refuse(refusal('RATE_LIMITED', 'Too many tasks are held on this instance'));
					}
				}
				// A person's approval (phase 5, 7.2), read last, so no refusal above spends it: the token the handle stands for
				// goes to the instance on this call alone, or nothing does.
				const released = taskCreate ? undefined : approvable(instance, person, message, decision);
				let approval: string | undefined;
				if (message.approval !== undefined && released) {
					approval = approvals.take(released, message.approval);
					if (approval === undefined)
						return refuse(
							refusal(
								'REQUEST_INVALID',
								'This approval is spent, has expired or was for another call',
								'Run the command again and confirm it'
							)
						);
					outcome.approved = true;
				}
				const modern = message.modern?.protocolVersion === APPROVER_PROTOCOL;
				const rewrite =
					message.method === 'resources/list'
						? viewList(modern)
						: message.method === 'resources/templates/list'
							? templateList(modern)
							: message.method === 'resources/read'
								? viewRead(message.uri as string, modern)
								: withoutApprovals({
										...(released ? { hold: (token) => approvals.hold(released, token) } : {}),
										carried: approval,
									});
				const commandDecision = decision.kind === 'command' ? decision : undefined;
				const activeTaskSlot = taskSlot;
				const forwarded = await forward({
					incoming,
					outgoing,
					instance,
					person,
					message,
					decision,
					binding,
					...(approval !== undefined ? { approval } : {}),
					...(account ? { account } : {}),
					...(taskCreate && commandDecision && activeTaskSlot
						? {
								forwardTasks: true,
								onTaskCreate: async (rpcResponse) => {
									if (rpcResponse.error) return true;
									const checked = checkCreateTaskResult(rpcResponse.result);
									if (checked === null) return true;
									const remainingMs = () =>
										Math.max(0, Math.floor(limits.relay_timeout_ms - (performance.now() - began)));
									if (!checked.ok) {
										if (checked.cancelId !== undefined) {
											await cancelUpstream(instance, checked.cancelId, remainingMs());
										}
										return false;
									}
									try {
										await activeTaskSlot.commit({
											taskId: checked.taskId,
											...(commandDecision.scope ? { scope: commandDecision.scope } : {}),
											command: commandDecision.command.tool,
											...(message.caller !== undefined ? { caller: message.caller } : {}),
											ttlMs: checked.ttlMs,
										});
										return true;
									} catch {
										await cancelUpstream(instance, checked.taskId, remainingMs());
										return false;
									}
								},
							}
						: {}),
					rewrite,
					notifications: released === undefined,
					timeoutMs: Math.max(1, left()),
					...(reservation ? { reservation } : {}),
				});
				outcome.status = forwarded.status;
				if (forwarded.code !== undefined) outcome.code = forwarded.code;
			} finally {
				taskSlot?.release();
				reservation?.();
				using();
				release();
			}
		} catch {
			if (!outgoing.headersSent)
				refuse(refusal('MOUNT_UNREACHABLE', 'The relay could not complete the request'));
			else outgoing.destroy();
		} finally {
			// Each forwarded `tools/call`, and every refusal from step 4 on; a session's own message that passed is not.
			if (outcome.code !== undefined || outcome.call) record(person, started, outcome);
		}
	}

	return {
		handle,
		counts,
		catalogs,
		state,
		get activeSubscriptions() {
			return subscriptions.activeCount;
		},
		revokeStreams(filter) {
			subscriptions.revoke(filter);
		},
		revalidateStreams(filter) {
			return subscriptions.revalidate(filter);
		},
		closeStreams() {
			subscriptions.close();
		},
		async close() {
			closed = true;
			subscriptions.close();
			catalogs.close();
			approvals.clear();
			for (const controller of controllers) controller.abort(new Error('The relay closed'));
			await state.close();
			await Promise.allSettled([...writes]);
		},
	};
}
