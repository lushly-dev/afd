/**
 * @fileoverview MCP Streamable HTTP transport, built on the official MCP TypeScript SDK v2 client.
 *
 * It speaks MCP 2026-07-28 (stateless, per-request `_meta`) to servers that offer it, found by a
 * `server/discover` probe, and falls back to the 2025 `initialize` handshake otherwise. That
 * covers AFD servers' `/mcp` endpoint, the Python and Rust AFD servers, and any server built on
 * an official MCP SDK.
 *
 * `McpClient` speaks JSON-RPC to its transports, so `send()` maps the requests it makes
 * (`initialize`, `tools/list`, `tools/call`, `tasks/*`, `resources/list`,
 * `resources/templates/list`, `resources/read`, `skills/list`, `skills/get`) onto the SDK client. `initialize` is answered locally from what
 * negotiation learned: there is no handshake on the modern protocol.
 */

import type {
	McpInitializeResult,
	McpRequest,
	McpResponse,
	ServerContract,
	ServerContractProfile,
} from '@lushly-dev/afd-core';
import {
	Client,
	ProtocolError,
	StreamableHTTPClientTransport as SdkHttpTransport,
} from '@modelcontextprotocol/client';
import { raceWithAbort } from './request-abort.js';
import type { Transport } from './transport.js';
import type { ElicitationHandler, McpAuthProvider } from './types.js';

/** How the transport negotiates the protocol revision. */
export type StreamableHttpMode = 'auto' | 'legacy' | 'modern';

/** The MCP revision `mode: 'modern'` requires. */
export const MODERN_PROTOCOL_VERSION = '2026-07-28';

/**
 * Never let the SDK time a request out: `McpClient` owns timeouts and aborts the request
 * through its signal.
 */
const NO_SDK_TIMEOUT = 2_147_483_647;

const TASKS_EXTENSION_ID = 'io.modelcontextprotocol/tasks';
const TASK_SENTINEL = '__afd_mcp_task__';
const AFD_CONTRACT_META_KEY = 'dev.afd/contract';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Browser-safe parser for `_meta["dev.afd/contract"]` (`spec/tool-strategies.md#contract-advertisement`,
 * rules 3 and 4). Kept inline so `@lushly-dev/afd-client/streamable-http` adds no runtime dependency
 * on `@lushly-dev/afd-core`.
 */
function parseContractFromMeta(meta: unknown): ServerContract | undefined {
	if (!isPlainRecord(meta)) return undefined;
	const raw = meta[AFD_CONTRACT_META_KEY];
	if (!isPlainRecord(raw)) return undefined;
	if (typeof raw.version !== 'string' || raw.version.length === 0) return undefined;
	if (!isPlainRecord(raw.profiles)) return undefined;
	const entries: Array<[string, ServerContractProfile]> = [];
	for (const id of Object.keys(raw.profiles).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
		const entry = raw.profiles[id];
		if (!isPlainRecord(entry)) continue;
		if (typeof entry.version !== 'string' || entry.version.length === 0) continue;
		entries.push([id, { version: entry.version }]);
	}
	return { version: raw.version, profiles: Object.fromEntries(entries) };
}
const PASS_THROUGH_SCHEMA = {
	'~standard': {
		version: 1,
		vendor: 'afd',
		validate: (value: unknown) => ({ value }),
	},
} as const;

/**
 * Minimal page-envelope validator for `rawToolsList` `tools/list` responses (#713): validates
 * `{ tools: unknown[], nextCursor?: string }` while keeping each tool's `outputSchema` inert.
 */
const RAW_TOOLS_LIST_SCHEMA = {
	'~standard': {
		version: 1,
		vendor: 'afd',
		validate: (value: unknown) => {
			if (!isPlainRecord(value) || !Array.isArray(value.tools)) {
				return { issues: [{ message: 'Invalid tools/list response: expected tools array' }] };
			}
			if (value.nextCursor !== undefined && typeof value.nextCursor !== 'string') {
				return {
					issues: [{ message: 'Invalid tools/list response: nextCursor must be a string' }],
				};
			}
			return { value };
		},
	},
} as const;

const X_MCP_HEADER_KEY = 'x-mcp-header';
const RFC9110_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PERMITTED_X_MCP_HEADER_TYPES = new Set(['string', 'integer', 'boolean']);
const NON_REACHABLE_SUBSCHEMA_KEYWORDS = [
	'items',
	'prefixItems',
	'contains',
	'additionalProperties',
	'unevaluatedProperties',
	'unevaluatedItems',
	'propertyNames',
	'patternProperties',
	'dependentSchemas',
	'oneOf',
	'anyOf',
	'allOf',
	'not',
	'if',
	'then',
	'else',
	'$defs',
	'definitions',
] as const;
const OBJECT_VALUED_SUBSCHEMA_KEYWORDS = new Set<string>([
	'patternProperties',
	'dependentSchemas',
	'$defs',
	'definitions',
]);
const X_MCP_HEADER_MAX_NODES = 10_000;

/**
 * SEP-2243 (protocol revision 2026-07-28): check whether a tool's `inputSchema` has only valid
 * `x-mcp-header` declarations (statically reachable via `properties`, valid RFC 9110 token,
 * primitive `string`/`integer`/`boolean`, case-insensitively unique). Mirrors the SDK's
 * `_excludeInvalidXMcpHeaderTools` check on single raw pages (#713).
 */
function hasValidXMcpHeaders(inputSchema: unknown): boolean {
	if (!isPlainRecord(inputSchema)) return true;
	const seenLower = new Set<string>();
	const seenNodes = new Set<object>();
	const stack: Array<{ node: unknown; depth: number; reachable: boolean }> = [
		{ node: inputSchema, depth: 0, reachable: true },
	];
	while (stack.length > 0) {
		const frame = stack.pop();
		if (!frame || !isPlainRecord(frame.node)) continue;
		if (seenNodes.has(frame.node)) continue;
		seenNodes.add(frame.node);
		if (seenNodes.size > X_MCP_HEADER_MAX_NODES) return false;
		const schema = frame.node;
		if (Object.hasOwn(schema, X_MCP_HEADER_KEY)) {
			if (!frame.reachable || frame.depth === 0) return false;
			const raw = schema[X_MCP_HEADER_KEY];
			if (typeof raw !== 'string' || raw.length === 0 || !RFC9110_TOKEN.test(raw)) return false;
			if (typeof schema.type !== 'string' || !PERMITTED_X_MCP_HEADER_TYPES.has(schema.type)) {
				return false;
			}
			const lower = raw.toLowerCase();
			if (seenLower.has(lower)) return false;
			seenLower.add(lower);
		}
		const props = schema.properties;
		if (isPlainRecord(props)) {
			for (const child of Object.values(props)) {
				stack.push({ node: child, depth: frame.depth + 1, reachable: frame.reachable });
			}
		}
		for (const key of NON_REACHABLE_SUBSCHEMA_KEYWORDS) {
			if (!Object.hasOwn(schema, key)) continue;
			const sub = schema[key];
			if (sub === undefined) continue;
			const branches = Array.isArray(sub)
				? sub
				: isPlainRecord(sub) && OBJECT_VALUED_SUBSCHEMA_KEYWORDS.has(key)
					? Object.values(sub)
					: [sub];
			for (const branch of branches) {
				stack.push({ node: branch, depth: frame.depth + 1, reachable: false });
			}
		}
	}
	return true;
}

function excludeInvalidXMcpHeaderTools(page: { tools: unknown[]; [key: string]: unknown }): {
	tools: unknown[];
	[key: string]: unknown;
} {
	const filtered = page.tools.filter((tool) => {
		if (!isPlainRecord(tool)) return true;
		return hasValidXMcpHeaders(tool.inputSchema);
	});
	return filtered.length === page.tools.length ? page : { ...page, tools: filtered };
}

/**
 * No-op JSON Schema validator passed to the MCP SDK when `rawToolsList` is enabled so untrusted
 * server `outputSchema` definitions are never compiled or evaluated on the main thread (#713).
 */
const NOOP_JSON_SCHEMA_VALIDATOR: NonNullable<
	NonNullable<ConstructorParameters<typeof Client>[1]>['jsonSchemaValidator']
> = {
	getValidator() {
		return (input: unknown) => ({
			valid: true as const,
			data: input as never,
			errorMessage: undefined,
		});
	},
};

export interface StreamableHttpTransportOptions {
	headers?: Record<string, string>;
	clientName: string;
	clientVersion: string;
	/** Default `auto`: probe `server/discover`, fall back to `initialize`. */
	mode?: StreamableHttpMode;
	/** Answers form elicitations; without it the client declares no elicitation capability. */
	onElicitation?: ElicitationHandler;
	/** Declare the MCP Tasks extension (`io.modelcontextprotocol/tasks`) on modern requests. */
	tasks?: boolean;
	/**
	 * Send `tools/list` as a single raw JSON-RPC request without SDK auto-pagination, tool caching,
	 * or `outputSchema` validation on subsequent `tools/call` responses. Hosts talking to untrusted
	 * MCP servers (such as browser tabs) set this so an untrusted `outputSchema` cannot run on the
	 * main thread and pagination stays under the caller's own page cap (#713).
	 */
	rawToolsList?: boolean;
	/**
	 * The `fetch` every request goes through. A host that does not trust the server uses it to limit
	 * what it reads, since the SDK reads a response whole and holds an event stream open with no deadline.
	 */
	fetch?: typeof fetch;
	/**
	 * Bearer token source: asked before every request; on a 401 the SDK awaits `onUnauthorized` and
	 * retries once.
	 */
	authProvider?: McpAuthProvider;
}

/**
 * The tool result for an `input_required` answer the client cannot fulfil: an `INPUT_REQUIRED`
 * failure carrying what the server asked.
 */
function inputRequiredResult(result: { inputRequests?: unknown }) {
	const failure = {
		success: false,
		error: {
			code: 'INPUT_REQUIRED',
			message: 'The server needs input from the user before it can run this call',
			suggestion:
				'Create the client with onElicitation to answer the server, or use a client that supports elicitation',
			retryable: false,
		},
		data: { inputRequests: result.inputRequests ?? {} },
	};
	return {
		content: [{ type: 'text', text: JSON.stringify(failure) }],
		structuredContent: failure,
		isError: true,
	};
}

export class StreamableHttpTransport implements Transport {
	private client: Client | null = null;
	private connected = false;
	private messageHandler: ((response: McpResponse) => void) | null = null;
	private errorHandler: ((error: Error) => void) | null = null;
	private closeHandler: (() => void) | null = null;
	private readonly pendingTasks = new Map<string, Record<string, unknown>>();
	private handshakeMeta: Record<string, unknown> | undefined;
	private serverContract: ServerContract | undefined;

	constructor(
		readonly url: string,
		private readonly options: StreamableHttpTransportOptions
	) {}

	async connect(signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		this.disconnect();
		const mode = this.options.mode ?? 'auto';
		const onElicitation = this.options.onElicitation;
		const capabilities: Record<string, unknown> = {};
		if (onElicitation) capabilities.elicitation = { form: {} };
		if (this.options.tasks) capabilities.extensions = { [TASKS_EXTENSION_ID]: {} };
		const client = new Client(
			{ name: this.options.clientName, version: this.options.clientVersion },
			{
				capabilities: capabilities as never,
				versionNegotiation: { mode: mode === 'modern' ? { pin: MODERN_PROTOCOL_VERSION } : mode },
				// Without a handler, an input_required answer is returned to `send` as is.
				...(!onElicitation && { inputRequired: { autoFulfill: false } }),
				...(this.options.rawToolsList && { jsonSchemaValidator: NOOP_JSON_SCHEMA_VALIDATOR }),
			}
		);
		if (onElicitation) {
			client.setRequestHandler('elicitation/create', async (request) => {
				const params = request.params as { message?: string; requestedSchema?: unknown };
				return (await onElicitation({
					message: params.message ?? '',
					requestedSchema: (params.requestedSchema ?? {}) as Record<string, unknown>,
				})) as never;
			});
		}
		const transport = new SdkHttpTransport(new URL(this.url), {
			...(this.options.headers && { requestInit: { headers: this.options.headers } }),
			...(this.options.fetch && { fetch: this.options.fetch }),
			...(this.options.authProvider && { authProvider: this.options.authProvider }),
		});
		// Capture handshake `_meta` on the wire before the SDK processes it: `@modelcontextprotocol/client`
		// v2.4.0 discards `InitializeResult._meta` during legacy negotiation (#1927).
		let capturedHandshakeMeta: Record<string, unknown> | undefined;
		let sdkOnMessage = transport.onmessage;
		Object.defineProperty(transport, 'onmessage', {
			configurable: true,
			enumerable: true,
			get: () => sdkOnMessage,
			set: (handler: typeof sdkOnMessage) => {
				if (!handler) {
					sdkOnMessage = handler;
					return;
				}
				sdkOnMessage = (message) => {
					const msg = message as { result?: Record<string, unknown> };
					if (
						!capturedHandshakeMeta &&
						msg &&
						typeof msg === 'object' &&
						'result' in msg &&
						isPlainRecord(msg.result) &&
						isPlainRecord(msg.result._meta) &&
						('supportedVersions' in msg.result ||
							('protocolVersion' in msg.result && 'serverInfo' in msg.result))
					) {
						capturedHandshakeMeta = msg.result._meta;
					}
					handler(message);
				};
			},
		});
		client.onerror = (error) => {
			if (this.client === client) this.errorHandler?.(error);
		};
		client.onclose = () => {
			if (this.client !== client || !this.connected) return;
			this.connected = false;
			this.handshakeMeta = undefined;
			this.serverContract = undefined;
			this.closeHandler?.();
		};
		this.client = client;
		try {
			await (signal
				? raceWithAbort(signal, () => client.connect(transport))
				: client.connect(transport));
		} catch (error) {
			if (this.client === client) this.client = null;
			await client.close().catch(() => {});
			throw error;
		}
		if (this.client !== client) {
			await client.close().catch(() => {});
			throw new Error('Transport disconnected');
		}
		if (this.options.tasks) {
			// The MCP SDK v2.4.0 rev2026 codec rejects `resultType: 'task'` on `tools/call`.
			// Intercept it on the transport boundary and carry it to `send()` via a private token.
			const deliver = transport.onmessage;
			transport.onmessage = (message) => {
				const msg = message as { id?: string | number; result?: Record<string, unknown> };
				if (
					msg &&
					typeof msg === 'object' &&
					'result' in msg &&
					msg.result &&
					typeof msg.result === 'object'
				) {
					if (msg.result.resultType === 'task') {
						const token = crypto.randomUUID();
						this.pendingTasks.set(token, msg.result);
						deliver?.({
							jsonrpc: '2.0',
							id: msg.id as string | number,
							result: {
								resultType: 'complete',
								content: [],
								_meta: { [TASK_SENTINEL]: token },
							},
						} as never);
						return;
					}
					const meta = msg.result._meta as Record<string, unknown> | undefined;
					if (meta && typeof meta === 'object' && TASK_SENTINEL in meta) {
						const { [TASK_SENTINEL]: _stripped, ...restMeta } = meta;
						deliver?.({
							...msg,
							result: { ...msg.result, _meta: restMeta },
						} as never);
						return;
					}
				}
				deliver?.(message);
			};
		}
		const discoverMeta = (
			client.getDiscoverResult?.() as { _meta?: Record<string, unknown> } | undefined
		)?._meta;
		const resolvedHandshakeMeta =
			capturedHandshakeMeta ?? (isPlainRecord(discoverMeta) ? discoverMeta : undefined);
		this.handshakeMeta = resolvedHandshakeMeta;
		this.serverContract = parseContractFromMeta(resolvedHandshakeMeta);
		this.connected = true;
	}

	disconnect(): void {
		const client = this.client;
		const wasConnected = this.connected;
		this.client = null;
		this.connected = false;
		this.handshakeMeta = undefined;
		this.serverContract = undefined;
		this.pendingTasks.clear();
		client?.close().catch(() => {});
		if (wasConnected) this.closeHandler?.();
	}

	/**
	 * The AFD contract advertised by the server in `_meta["dev.afd/contract"]` on
	 * `server/discover` or `initialize` (`spec/tool-strategies.md#contract-advertisement`, #1927).
	 */
	getServerContract(): ServerContract | undefined {
		return this.connected ? this.serverContract : undefined;
	}

	/** The negotiated protocol revision, such as `2026-07-28` or `2025-11-25`. */
	get protocolVersion(): string | undefined {
		return this.client?.getNegotiatedProtocolVersion();
	}

	/** `modern` for 2026-07-28 and later, `legacy` for the `initialize` handshake. */
	get protocolEra(): 'modern' | 'legacy' | undefined {
		return this.client?.getProtocolEra();
	}

	async send(request: McpRequest, signal?: AbortSignal): Promise<McpResponse> {
		const client = this.client;
		if (!client || !this.connected) throw new Error('Transport not connected');
		const options = { signal, timeout: NO_SDK_TIMEOUT };
		let result: unknown;
		try {
			switch (request.method) {
				case 'initialize':
					result = this.initializeResult(client);
					break;
				case 'tools/list':
					if (this.options.rawToolsList) {
						const rawPage = (await client.request(
							{
								method: 'tools/list',
								...(request.params !== undefined && {
									params: request.params as Record<string, unknown>,
								}),
							},
							RAW_TOOLS_LIST_SCHEMA as never,
							options
						)) as { tools: unknown[]; [key: string]: unknown };
						result =
							client.getProtocolEra() === 'modern'
								? excludeInvalidXMcpHeaderTools(rawPage)
								: rawPage;
					} else {
						result = await client.listTools(request.params as never, options);
					}
					break;
				case 'tools/call': {
					const callOptions = {
						...options,
						...(!this.options.onElicitation && { allowInputRequired: true }),
					};
					// In rawToolsList mode, send tools/call directly through client.request so SDK
					// callTool() neither invokes outputSchema validation nor triggers -32020
					// HEADER_MISMATCH listTools() auto-pagination and caching (#713).
					const called = (
						this.options.rawToolsList
							? await client.request(
									{
										method: 'tools/call',
										...(request.params !== undefined && {
											params: request.params as Record<string, unknown>,
										}),
									} as never,
									callOptions
								)
							: await client.callTool(request.params as never, callOptions)
					) as { resultType?: string; inputRequests?: unknown; _meta?: Record<string, unknown> };
					const taskToken = called._meta?.[TASK_SENTINEL];
					if (typeof taskToken === 'string') {
						const taskResult = this.pendingTasks.get(taskToken);
						this.pendingTasks.delete(taskToken);
						result = taskResult ?? called;
					} else {
						result = called.resultType === 'input_required' ? inputRequiredResult(called) : called;
					}
					break;
				}
				case 'tasks/get':
				case 'tasks/update':
				case 'tasks/cancel':
				// Resources (spec/mcp-resources.md, R3 and R4), such as an MCP Apps `ui://` view, and the
				// templates a server reads others by.
				case 'resources/list':
				case 'resources/templates/list':
				case 'resources/read':
				// The Skills extension (spec/mcp-resources.md, S3 and S4).
				case 'skills/list':
				case 'skills/get':
					result = await client.request(
						{ method: request.method, params: request.params as Record<string, unknown> },
						PASS_THROUGH_SCHEMA as never,
						options
					);
					break;
				default:
					return {
						jsonrpc: '2.0',
						id: request.id,
						error: {
							code: -32601,
							message: `Method not supported by the streamable-http transport: ${request.method}`,
						},
					};
			}
		} catch (error) {
			if (error instanceof ProtocolError) {
				return {
					jsonrpc: '2.0',
					id: request.id,
					error: {
						code: error.code,
						message: error.message,
						...(error.data !== undefined && { data: error.data }),
					},
				};
			}
			throw error;
		}
		const response: McpResponse = { jsonrpc: '2.0', id: request.id, result };
		this.messageHandler?.(response);
		return response;
	}

	isConnected(): boolean {
		return this.connected;
	}

	onMessage(handler: (response: McpResponse) => void): void {
		this.messageHandler = handler;
	}

	onError(handler: (error: Error) => void): void {
		this.errorHandler = handler;
	}

	onClose(handler: () => void): void {
		this.closeHandler = handler;
	}

	private initializeResult(client: Client): McpInitializeResult & { instructions?: string } {
		const instructions = client.getInstructions();
		return {
			protocolVersion: client.getNegotiatedProtocolVersion() ?? '',
			capabilities: (client.getServerCapabilities() ?? {}) as McpInitializeResult['capabilities'],
			serverInfo: {
				name: client.getServerVersion()?.name ?? '',
				version: client.getServerVersion()?.version ?? '',
			},
			...(instructions && { instructions }),
			...(this.handshakeMeta && { _meta: this.handshakeMeta }),
		};
	}
}
