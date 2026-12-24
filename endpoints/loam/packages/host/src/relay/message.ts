/**
 * @fileoverview The relay's parse (phase 6 specification, 8.1 steps 5 to 8; A3): one JSON-RPC message, read strictly,
 * and only the fields the relay names, each checked for its type. Nothing here forwards anything: `decide.ts` decides
 * on what this reads, and `rebuild.ts` builds the one message that leaves.
 */

import {
	APPROVAL_META_KEY,
	APPROVER_PROTOCOL,
	claimsIdentity,
	holdsApprovalKey,
	SCOPE_V1,
	type ScopeV1,
	UI_VIEW_URI,
} from '@lushly-dev/loam-kernel/mounted';
import { APPROVAL_HANDLE } from './approvals.js';
import { isRefusal, type RelayRefusal, refusal } from './refusals.js';

/** The six methods the relay accepts; `notifications/cancelled` is its own and never forwarded (step 17). */
export const ACCEPTED_METHODS = Object.freeze([
	'initialize',
	'server/discover',
	'notifications/initialized',
	'notifications/cancelled',
	'ping',
	'tools/call',
] as const);

/**
 * The four more it accepts for an instance whose entry says `views = true` (phase 5 specification, 9.3; #3571;
 * Step 2b, #5068), including resource templates (#4859) and modern `2026-07-28` `subscriptions/listen` streaming.
 */
export const VIEW_METHODS = Object.freeze([
	'resources/list',
	'resources/read',
	'resources/templates/list',
	'subscriptions/listen',
] as const);

/** The two more it accepts for an instance whose entry says `tasks = true` (Mail tasks/spec.md §7.3, R-T1). */
export const TASK_METHODS = Object.freeze(['tasks/get', 'tasks/cancel'] as const);

/** MCP Tasks extension identifier in `io.modelcontextprotocol/clientCapabilities.extensions` (SEP-2663). */
export const TASKS_EXTENSION_ID = 'io.modelcontextprotocol/tasks';

export type AcceptedMethod =
	| (typeof ACCEPTED_METHODS)[number]
	| (typeof VIEW_METHODS)[number]
	| (typeof TASK_METHODS)[number];

const ACCEPTED: ReadonlySet<string> = new Set(ACCEPTED_METHODS);
const VIEWS: ReadonlySet<string> = new Set(VIEW_METHODS);
const TASKS: ReadonlySet<string> = new Set(TASK_METHODS);

/** A JSON-RPC id the relay takes: a string, or a safe integer. */
export type RpcId = string | number;

/** The modern era's `_meta` keys (MCP 2026-07-28), read and kept only as step 7 reads them. */
export const PROTOCOL_VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
export const CLIENT_INFO_KEY = 'io.modelcontextprotocol/clientInfo';
export const CLIENT_CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities';
export const SUBSCRIPTION_ID_META_KEY = 'io.modelcontextprotocol/subscriptionId';

/** Maximum distinct resource URIs accepted in one relayed `subscriptions/listen` request (matches `SLOT_MAX_WATCHED_URIS`). */
export const MAX_SUBSCRIPTION_URIS = 16;
const SUBSCRIPTION_URI_MAX = 1024;
const URI_SCHEME_PREFIX = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const SKILL_URI_SCHEME = /^skill:/i;
const FORBIDDEN_URI_CHAR = /[\p{White_Space}\p{Cc}]/u;

/** The kernel's context fields (phase 2 specification, 3.1; phase 5, 7.5; #3836). */
export const SCOPE_KEY = 'dev.loam/scope';
export const CALLER_KEY = 'dev.loam/caller';

const CALLER_ID = /^[a-z][a-z0-9]{0,31}$/;

/** Wire MCP task id: 1 to 128 printable non-whitespace ASCII characters (safe for `Mcp-Name`, §7.3). */
export const TASK_ID_PATTERN = /^[\x21-\x7e]{1,128}$/;

/** Whether `value` is a syntactically usable upstream task id (1 to 128 printable non-whitespace ASCII chars). */
export function isValidTaskId(value: unknown): value is string {
	return typeof value === 'string' && TASK_ID_PATTERN.test(value);
}

/** The meta-tools whose `arguments.meta` AFD lifts, and the relay reads scope from (`meta-argument.ts:65`). */
const META_LIFTED: ReadonlySet<string> = new Set(['afd-call', 'afd-detail']);

export interface ClientInfo {
	name: string;
	version: string;
}

/** What the relay read of one message, and nothing more. */
export interface ParsedMessage {
	method: AcceptedMethod;
	/** A request's id; a notification has none. */
	id?: RpcId;
	/** `tools/call`'s `params.name`. */
	name?: string;
	/** `tools/call`'s `params.arguments`, an object; `{}` when absent. */
	arguments?: Readonly<Record<string, unknown>>;
	/** `resources/read`'s `params.uri`, a `ui://` view's. */
	uri?: string;
	/** `subscriptions/listen`'s validated, deduplicated, non-`skill://` URIs (Step 2b, #5068). */
	subscriptions?: readonly string[];
	/**
	 * Set for a `resources/read` of any other URI, which is a view's read of one of its instance's images (9.3's amendment
	 * for #4859): decided as one this relay does not carry, and never forwarded.
	 */
	asset?: true;
	/** `tasks/get` and `tasks/cancel`'s `params.taskId`, 1 to 128 characters (§7.3 step 1). */
	taskId?: string;
	/** True when `params._meta['io.modelcontextprotocol/clientCapabilities']` declares the Tasks extension. */
	tasksExtension?: boolean;
	/** The handle of a person's approval, from `tools/call`'s `params._meta` (phase 5, 7.2). */
	approval?: string;
	/** `initialize`'s `params.protocolVersion` and `params.clientInfo`. */
	initialize?: { protocolVersion: string; clientInfo: ClientInfo };
	/** A modern-era request's protocol version and client, from `params._meta`. */
	modern?: { protocolVersion: string; clientInfo?: ClientInfo };
	/** `params._meta.progressToken`, when present. */
	progressToken?: RpcId;
	/** `notifications/cancelled`'s `params.requestId`. */
	cancelled?: RpcId;
	/** The message's scope (step 8), or none. */
	scope?: ScopeV1;
	/** The calling app instance for an `expose.apps`-only command (#3836), or none. */
	caller?: string;
	agentRequest?: true;
}

export const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const isId = (value: unknown): value is RpcId =>
	typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value));

/** Whether a JSON value nests past `limit`, by a walk with no recursion. */
export function deeperThan(value: unknown, limit: number): boolean {
	const stack: Array<[unknown, number]> = [[value, 1]];
	while (stack.length > 0) {
		const [item, depth] = stack.pop() as [unknown, number];
		if (typeof item !== 'object' || item === null) continue;
		if (depth > limit) return true;
		for (const child of Object.values(item)) stack.push([child, depth + 1]);
	}
	return false;
}

function clientInfoOf(value: unknown): ClientInfo | undefined {
	if (!isRecord(value)) return undefined;
	const { name, version } = value;
	return typeof name === 'string' && typeof version === 'string' ? { name, version } : undefined;
}

const invalid = (message: string): RelayRefusal => refusal('REQUEST_INVALID', message);

/** One scope value, parsed with the kernel's strict `SCOPE_V1`, in this deployment's workspace; `null` is absent. */
function scopeOf(value: unknown, workspace: string): ScopeV1 | undefined | RelayRefusal {
	if (value === undefined || value === null) return undefined;
	const parsed = SCOPE_V1.safeParse(value);
	if (!parsed.success) return invalid('The scope is not a scope');
	if (parsed.data.workspace !== workspace)
		return invalid("The scope names another workspace than this server's");
	return parsed.data.project === undefined
		? { workspace: parsed.data.workspace }
		: { workspace: parsed.data.workspace, project: parsed.data.project };
}

const sameScope = (a: ScopeV1, b: ScopeV1) =>
	a.workspace === b.workspace && a.project === b.project;

/** One caller instance id, or undefined when absent; anything else is refused as invalid (#3836). */
function callerOf(value: unknown): string | undefined | RelayRefusal {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== 'string' || !CALLER_ID.test(value))
		return invalid('The caller is not an instance id');
	return value;
}

/**
 * Steps 5 to 8 on a request body already bounded by `request_body_bytes` (step 5's `413` is the route's): the message,
 * or the refusal the first broken rule gives.
 */
export function parseMessage(
	body: string,
	options: {
		depth: number;
		workspace: string;
		/** The instance's entry says `views = true`: the relay takes its resources' methods and `subscriptions/listen` too. */
		views?: boolean;
		/** The instance's entry says `tasks = true`: the relay takes `tasks/get`, `tasks/cancel` and the Tasks extension. */
		tasks?: boolean;
		/** Maximum raw URIs accepted in one `subscriptions/listen` request (defaults to `MAX_SUBSCRIPTION_URIS`). */
		maxSubscriptionUris?: number;
	}
): ParsedMessage | RelayRefusal {
	let value: unknown;
	try {
		value = JSON.parse(body);
	} catch {
		return invalid('The body is not JSON');
	}
	// Step 5: one message. MCP 2025-06-18 removed batching (A3).
	if (Array.isArray(value)) return refusal('MOUNT_BATCH_REFUSED', 'A JSON-RPC batch is refused');
	if (deeperThan(value, options.depth)) return invalid('The message nests too deeply');
	if (!isRecord(value) || value.jsonrpc !== '2.0')
		return invalid('The body is not one JSON-RPC message');
	// Step 6: the methods. A response from the page (no `method`) is a method the relay refuses.
	if (!('method' in value))
		return refusal('MOUNT_METHOD_REFUSED', 'The relay takes no JSON-RPC response from the page');
	const { method } = value;
	if (typeof method !== 'string') return invalid('The method is not a string');
	if (
		!ACCEPTED.has(method) &&
		!(options.views === true && VIEWS.has(method)) &&
		!(options.tasks === true && TASKS.has(method))
	)
		return refusal('MOUNT_METHOD_REFUSED', 'The relay does not forward this method');
	const accepted = method as AcceptedMethod;
	const notification = accepted.startsWith('notifications/');
	const message: ParsedMessage = { method: accepted };
	if (notification) {
		if ('id' in value) return invalid('A notification carries no id');
	} else {
		if (!isId(value.id)) return invalid('A request needs a string or safe-integer id');
		message.id = value.id;
	}
	const params = value.params;
	if (params !== undefined && !isRecord(params)) return invalid('`params` is not an object');
	const meta = params?._meta;
	if (meta !== undefined && !isRecord(meta)) return invalid('`params._meta` is not an object');
	// The relay alone says whose call this is (#5639): a page that names either value is refused, wherever AFD reads it.
	const lifted =
		typeof params?.name === 'string' && META_LIFTED.has(params.name) && isRecord(params.arguments)
			? { _meta: params.arguments.meta }
			: undefined;
	if (claimsIdentity(params) || claimsIdentity(lifted))
		return invalid('The message says which account or app is calling');
	// Step 7: the fields the relay reads, each for its type.
	if (meta && 'progressToken' in meta) {
		if (!isId(meta.progressToken))
			return invalid('`progressToken` is not a string or safe integer');
		message.progressToken = meta.progressToken;
	}
	if (meta && PROTOCOL_VERSION_KEY in meta) {
		const version = meta[PROTOCOL_VERSION_KEY];
		if (typeof version !== 'string') return invalid('The protocol version is not a string');
		let clientInfo: ClientInfo | undefined;
		if (CLIENT_INFO_KEY in meta) {
			clientInfo = clientInfoOf(meta[CLIENT_INFO_KEY]);
			if (!clientInfo) return invalid('The client information is not `{ name, version }`');
		}
		message.modern = { protocolVersion: version, ...(clientInfo ? { clientInfo } : {}) };
	}
	if (meta && CLIENT_CAPABILITIES_KEY in meta) {
		const caps = meta[CLIENT_CAPABILITIES_KEY];
		if (
			isRecord(caps) &&
			isRecord(caps.extensions) &&
			Object.hasOwn(caps.extensions, TASKS_EXTENSION_ID) &&
			caps.extensions[TASKS_EXTENSION_ID] !== undefined &&
			caps.extensions[TASKS_EXTENSION_ID] !== false
		) {
			message.tasksExtension = true;
		}
	}
	switch (accepted) {
		case 'tools/call': {
			const { name, arguments: args } = params ?? {};
			if (typeof name !== 'string') return invalid('`params.name` is not a string');
			if (args !== undefined && !isRecord(args))
				return invalid('`params.arguments` is not an object');
			// Approval evidence is never input (phase 5, 7.2): refused anywhere in the arguments, as AFD's rule 5 refuses it,
			// the parts of them the rebuild would drop too.
			if (holdsApprovalKey(args)) return invalid('The arguments hold no approval');
			message.name = name;
			message.arguments = args ?? {};
			// A person's approval is read on a call alone, and is the handle the relay gave: nothing else is one.
			if (meta && APPROVAL_META_KEY in meta) {
				const approval = meta[APPROVAL_META_KEY];
				if (typeof approval !== 'string' || !APPROVAL_HANDLE.test(approval))
					return invalid('The approval is not one this server gave');
				message.approval = approval;
			}
			break;
		}
		case 'resources/read': {
			const uri = params?.uri;
			if (typeof uri !== 'string') return invalid('`params.uri` is not a string');
			// A URI of any other scheme is an image's read, which `decideMessage` refuses: its value is never kept.
			if (!/^ui:/i.test(uri)) message.asset = true;
			else if (UI_VIEW_URI.test(uri)) message.uri = uri;
			else return invalid('`params.uri` is not a `ui://` view');
			break;
		}
		case 'subscriptions/listen': {
			if (message.modern?.protocolVersion !== APPROVER_PROTOCOL)
				return invalid('`subscriptions/listen` requires MCP 2026-07-28');
			const notifications = params?.notifications;
			if (!isRecord(notifications) || !Array.isArray(notifications.resourceSubscriptions))
				return invalid('`params.notifications.resourceSubscriptions` must be an array of URIs');
			const raw = notifications.resourceSubscriptions;
			const maxUris = options.maxSubscriptionUris ?? MAX_SUBSCRIPTION_URIS;
			if (raw.length === 0 || raw.length > maxUris)
				return invalid(
					`\`resourceSubscriptions\` must hold between 1 and ${maxUris} resource URIs`
				);
			const seen = new Set<string>();
			const kept: string[] = [];
			for (const entry of raw) {
				if (
					typeof entry !== 'string' ||
					entry.length === 0 ||
					entry.length > SUBSCRIPTION_URI_MAX ||
					!URI_SCHEME_PREFIX.test(entry) ||
					FORBIDDEN_URI_CHAR.test(entry)
				) {
					return invalid('`resourceSubscriptions` must contain valid absolute URIs');
				}
				if (SKILL_URI_SCHEME.test(entry) || seen.has(entry)) continue;
				seen.add(entry);
				kept.push(entry);
			}
			if (kept.length === 0)
				return invalid('`resourceSubscriptions` holds no subscribable resource URIs');
			message.subscriptions = kept;
			break;
		}
		case 'tasks/get':
		case 'tasks/cancel': {
			const taskId = params?.taskId;
			if (!isValidTaskId(taskId))
				return invalid(
					'`params.taskId` must be 1 to 128 printable non-whitespace ASCII characters'
				);
			message.taskId = taskId;
			break;
		}
		case 'initialize': {
			const protocolVersion = params?.protocolVersion;
			const clientInfo = clientInfoOf(params?.clientInfo);
			if (typeof protocolVersion !== 'string' || !clientInfo)
				return invalid('`initialize` needs a protocol version and `{ name, version }`');
			message.initialize = { protocolVersion, clientInfo };
			break;
		}
		case 'server/discover':
			if (!message.modern) return invalid('`server/discover` needs the modern protocol version');
			break;
		case 'notifications/cancelled': {
			const requestId = params?.requestId;
			const reason = params?.reason;
			if (!isId(requestId)) return invalid('`requestId` is not a string or safe integer');
			if (reason !== undefined && typeof reason !== 'string')
				return invalid('`reason` is not a string');
			message.cancelled = requestId;
			break;
		}
		default:
			break;
	}
	// Step 8: the scope the message carries, from `_meta` and, for `afd-call` and `afd-detail` only, `arguments.meta`.
	const fromMeta = scopeOf(meta?.[SCOPE_KEY], options.workspace);
	if (isRefusal(fromMeta)) return fromMeta;
	let fromArguments: ScopeV1 | undefined;
	if (message.name !== undefined && META_LIFTED.has(message.name)) {
		const lifted = message.arguments?.meta;
		const read = isRecord(lifted) ? scopeOf(lifted[SCOPE_KEY], options.workspace) : undefined;
		if (isRefusal(read)) return read;
		fromArguments = read;
	}
	if (fromMeta && fromArguments && !sameScope(fromMeta, fromArguments))
		return invalid('The scope in `_meta` and in `arguments.meta` differ');
	const scope = fromMeta ?? fromArguments;
	if (scope) message.scope = scope;
	const callerFromMeta = callerOf(meta?.[CALLER_KEY]);
	if (isRefusal(callerFromMeta)) return callerFromMeta;
	let callerFromArguments: string | undefined;
	if (message.name !== undefined && META_LIFTED.has(message.name)) {
		const lifted = message.arguments?.meta;
		const read = isRecord(lifted) ? callerOf(lifted[CALLER_KEY]) : undefined;
		if (isRefusal(read)) return read;
		callerFromArguments = read;
	}
	if (callerFromMeta && callerFromArguments && callerFromMeta !== callerFromArguments)
		return invalid('The caller in `_meta` and in `arguments.meta` differ');
	const caller = callerFromMeta ?? callerFromArguments;
	if (caller) message.caller = caller;
	// A session acts as its person (D54). The trusted kernel can restrict a copilot call to agent authority.
	if (accepted === 'tools/call' && meta?.['dev.loam/agentRequest'] === true)
		message.agentRequest = true;
	if (accepted === 'subscriptions/listen' && message.caller !== undefined) {
		return invalid('`subscriptions/listen` carries no caller');
	}
	// Mail F8 §7.3 step 1–2: task methods take no scope/caller, and the Tasks extension is only
	// admitted on `tasks = true` entries on MCP 2026-07-28 for `tools/call` (without approval),
	// `tasks/get`, `tasks/cancel`, or the SDK's `server/discover` probe (stripped on rebuild).
	if (accepted === 'tasks/get' || accepted === 'tasks/cancel') {
		if (message.scope !== undefined)
			return invalid('Task methods carry no scope; the recorded task holds its scope');
		if (message.caller !== undefined)
			return invalid('Task methods carry no caller; the recorded task holds its caller');
		if (message.modern?.protocolVersion !== APPROVER_PROTOCOL)
			return invalid('Task methods require MCP 2026-07-28');
		if (message.tasksExtension !== true)
			return invalid('Task methods must declare the Tasks extension');
	}
	if (message.tasksExtension) {
		if (options.tasks !== true) return invalid('This instance does not allow MCP Tasks');
		if (message.modern?.protocolVersion !== APPROVER_PROTOCOL)
			return invalid('The Tasks extension requires MCP 2026-07-28');
		if (
			accepted !== 'tools/call' &&
			accepted !== 'tasks/get' &&
			accepted !== 'tasks/cancel' &&
			accepted !== 'server/discover'
		)
			return invalid('This method cannot declare the Tasks extension');
		if (accepted === 'tools/call' && message.approval !== undefined)
			return invalid('A task-declaring call cannot carry an approval handle');
	}
	return message;
}
