/**
 * @fileoverview MCP Client implementation
 */

import type {
	BatchCommand,
	BatchOptions,
	BatchResult,
	CommandResult,
	McpInitializeResult,
	McpResponse,
	McpTool,
	McpToolCallResult,
	McpToolsListResult,
	PipelineOptions,
	PipelineRequest,
	PipelineResult,
	PipelineStep,
	ServerContract,
	StreamCallbacks,
	StreamChunk,
	StreamOptions,
} from '@lushly-dev/afd-core';
import {
	AFD_IDEMPOTENCY_KEY_META_KEY,
	createMcpRequest,
	failure,
	isCompleteChunk,
	isDataChunk,
	isErrorChunk,
	isProgressChunk,
	parseServerContract,
	validateCommandName,
} from '@lushly-dev/afd-core';
import { clampTimerDelay } from '@lushly-dev/afd-core/internal/timer';
import {
	InsufficientScopeError,
	SdkHttpError,
	UnauthorizedError,
} from '@modelcontextprotocol/client';
import { backoffDelay, CancellableDelay } from './backoff.js';
import {
	HttpStatusError,
	JsonRpcResponseError,
	NotConnectedError,
	RequestTimeoutError,
} from './client-errors.js';
import { McpClientEventEmitter } from './client-events.js';
import type { ClientStreamOptions, RequestOptions } from './client-options.js';
import { DirectTransport } from './direct-transport.js';
import type { DirectRegistry } from './direct-types.js';
import {
	deriveStreamUrl,
	type StreamAbortState,
	streamBaseUrl,
	streamDirect,
	streamErrorChunk,
	streamOverHttp,
} from './mcp-stream.js';
import { DEFAULT_MAX_SSE_EVENT_SIZE } from './sse-parser.js';
import { StreamableHttpTransport } from './streamable-http-transport.js';
import {
	atomicBatchUnsupportedResult,
	atomicBatchUnsupportedToolResult,
	batchFailure,
	batchResult,
	callFailure,
	callResult,
	isAtomicBatchCall,
	isReadOnlyTool,
	pipeFailure,
	pipeResult,
	SERVER_DEADLINE_MARGIN_MS,
	supportsAtomicBatch,
} from './tool-outcomes.js';
import { createTransport, type Transport } from './transport.js';
import type {
	ClientStatus,
	ConnectionState,
	DetailedTask,
	McpClientConfig,
	McpTransportType,
	PendingRequest,
	TaskInfo,
} from './types.js';

/**
 * Resolved config type where url is always a string (resolved from url or endpoint).
 */
type ResolvedConfig = Omit<
	Required<McpClientConfig>,
	'url' | 'endpoint' | 'registry' | 'onElicitation' | 'authProvider' | 'fetch'
> &
	Pick<McpClientConfig, 'endpoint' | 'onElicitation' | 'authProvider' | 'fetch'> & { url: string };

export type { ClientStreamOptions, RequestOptions } from './client-options.js';

const SUPPORTED_TRANSPORTS: ReadonlySet<string> = new Set<McpTransportType>([
	'streamable-http',
	'sse',
	'http',
	'direct',
]);

export { SERVER_DEADLINE_MARGIN_MS };

/**
 * MCP Client for AFD servers (`createMcpServer()` from `@lushly-dev/afd-server`) and in-process
 * registries.
 *
 * The default `streamable-http` transport speaks MCP Streamable HTTP through the official MCP
 * SDK: MCP 2026-07-28 when the server offers it, else the 2025 `initialize` handshake. It talks
 * to an AFD server's `/mcp` endpoint and to any official MCP SDK server. The deprecated `sse` and
 * `http` transports speak only the AFD server's `/sse` + `POST /message` lane. `stream()` uses
 * the AFD server's `POST /stream/<command>` in every case.
 *
 * @example
 * ```typescript
 * const client = new McpClient({ url: 'http://localhost:3100/mcp' });
 *
 * await client.connect();
 *
 * // List available tools
 * const tools = await client.listTools();
 *
 * // Call a tool
 * const result = await client.call('document-create', { title: 'Test' });
 *
 * await client.disconnect();
 * ```
 */
export class McpClient extends McpClientEventEmitter {
	private readonly config: ResolvedConfig;
	private readonly registry: DirectRegistry | undefined;
	private transport: Transport | null = null;
	private state: ConnectionState = 'disconnected';
	private serverInfo: McpInitializeResult['serverInfo'] | null = null;
	private capabilities: McpInitializeResult['capabilities'] | null = null;
	private serverContract: ServerContract | undefined = undefined;
	private tools: McpTool[] = [];
	private connectedAt: Date | null = null;
	private reconnectAttempts = 0;
	private pendingRequests = new Map<string | number, PendingRequest>();
	private activeStreams = new Set<AbortController>();
	private activeTaskPolls = new Set<AbortController>();
	private failedTaskPollErrors = new WeakSet<object>();
	private intentionalDisconnect = false;
	private connectionGeneration = 0;
	private connectionController: AbortController | null = null;
	private readonly reconnectWait = new CancellableDelay();
	private reconnectPromise: Promise<{ initResult?: McpInitializeResult; error?: Error }> | null =
		null;
	private reconnectGeneration: number | null = null;

	constructor(config: McpClientConfig) {
		super();
		const url = config.url ?? config.endpoint;
		const transport: string =
			config.transport ?? (url && /\/sse\/?$/.test(url) ? 'sse' : 'streamable-http');
		if (!SUPPORTED_TRANSPORTS.has(transport)) {
			throw new Error(
				`Unsupported transport '${transport}'. McpClient supports 'streamable-http', 'sse', 'http' and 'direct' (with a registry).`
			);
		}
		if (transport === 'direct' && !config.registry) {
			throw new Error(
				"transport: 'direct' requires a registry: pass { transport: 'direct', registry: createDirectRegistry(commands) } (from @lushly-dev/afd-server), or use createDirectClient(registry)."
			);
		}

		// Resolve url from url or endpoint
		const resolvedUrl =
			config.url ?? config.endpoint ?? (transport === 'direct' ? 'direct://in-process' : undefined);
		if (!resolvedUrl) {
			throw new Error('Either url or endpoint must be provided');
		}

		if (config.authProvider && transport !== 'streamable-http') {
			throw new Error(
				`authProvider needs the 'streamable-http' transport; the '${transport}' transport takes only static headers.`
			);
		}

		this.registry = transport === 'direct' ? config.registry : undefined;
		this.config = {
			url: resolvedUrl,
			endpoint: config.endpoint,
			transport: transport as McpTransportType,
			clientName: config.clientName ?? '@lushly-dev/afd-client',
			clientVersion: config.clientVersion ?? '0.1.0',
			protocolMode: config.protocolMode ?? 'auto',
			onElicitation: config.onElicitation,
			tasks: config.tasks ?? false,
			timeout: config.timeout ?? 30000,
			autoReconnect: config.autoReconnect ?? true,
			refreshToolsOnConnect: config.refreshToolsOnConnect ?? true,
			maxReconnectAttempts: config.maxReconnectAttempts ?? 5,
			reconnectDelay: config.reconnectDelay ?? 1000,
			maxReconnectDelay: config.maxReconnectDelay ?? 30000,
			maxStreamEventSize: config.maxStreamEventSize ?? DEFAULT_MAX_SSE_EVENT_SIZE,
			headers: config.headers ?? {},
			authProvider: config.authProvider,
			fetch: config.fetch,
			debug: config.debug ?? false,
		};
	}

	// ═══════════════════════════════════════════════════════════════════════════
	// CONNECTION MANAGEMENT
	// ═══════════════════════════════════════════════════════════════════════════

	/**
	 * Connect to the MCP server. Resolves, and `connected` is emitted, once the server is
	 * initialized and the tools list has been fetched (a failed tools refresh leaves the list
	 * empty while the transport stays open; a drop during `initialize` rejects, and a drop during
	 * `tools/list` follows the reconnect rules when `autoReconnect` is enabled and rejects
	 * otherwise). With `refreshToolsOnConnect: false` the list is not fetched.
	 */
	async connect(): Promise<McpInitializeResult> {
		if (this.state === 'connected') {
			throw new Error('Already connected');
		}

		this.intentionalDisconnect = false;
		this.reconnectWait.cancel();
		this.reconnectAttempts = 0;
		const generation = ++this.connectionGeneration;
		return this.establishConnection(generation, false);
	}

	/**
	 * Disconnect from the MCP server. Pending requests reject and active streams end with a
	 * `STREAM_CANCELLED` error chunk.
	 */
	async disconnect(): Promise<void> {
		this.intentionalDisconnect = true;
		this.connectionGeneration++;
		this.reconnectWait.cancel();
		this.connectionController?.abort(new Error('Client disconnected'));
		this.connectionController = null;

		const transport = this.transport;
		this.transport = null;
		transport?.disconnect();

		// Reject all pending requests and abort all streams
		for (const pending of this.pendingRequests.values()) {
			clearTimeout(pending.timeout);
			pending.controller.abort(new Error('Client disconnected'));
		}
		this.pendingRequests.clear();
		for (const controller of this.activeStreams) {
			controller.abort(new Error('Client disconnected'));
		}
		this.activeStreams.clear();
		for (const controller of this.activeTaskPolls) {
			controller.abort(new NotConnectedError());
		}
		this.activeTaskPolls.clear();

		this.setState('disconnected');
		this.emit('disconnected', 'Manual disconnect');

		this.serverInfo = null;
		this.capabilities = null;
		this.serverContract = undefined;
		this.connectedAt = null;
		this.tools = [];
	}

	/**
	 * The AFD contract advertised by the connected server in `_meta["dev.afd/contract"]` on
	 * `server/discover` or `initialize` (`spec/tool-strategies.md#contract-advertisement`, #1927).
	 * Returns `undefined` when disconnected, when the server omitted the key, or when the
	 * advertisement was malformed.
	 */
	getServerContract(): ServerContract | undefined {
		return this.state === 'connected' ? this.serverContract : undefined;
	}

	/**
	 * Get current client status.
	 */
	getStatus(): ClientStatus {
		return {
			state: this.state,
			url: this.state !== 'disconnected' ? this.config.url : null,
			serverInfo: this.serverInfo,
			capabilities: this.capabilities,
			connectedAt: this.connectedAt,
			reconnectAttempts: this.reconnectAttempts,
			pendingRequests: this.pendingRequests.size,
		};
	}

	/**
	 * Check if connected.
	 */
	isConnected(): boolean {
		return this.state === 'connected' && this.transport?.isConnected() === true;
	}

	// ═══════════════════════════════════════════════════════════════════════════
	// MCP OPERATIONS
	// ═══════════════════════════════════════════════════════════════════════════

	/**
	 * List available tools.
	 */
	async listTools(): Promise<McpTool[]> {
		const response = await this.request<McpToolsListResult>('tools/list');
		this.tools = Array.isArray(response?.tools) ? response.tools : [];
		return this.tools;
	}

	/**
	 * Get cached tools list.
	 */
	getTools(): McpTool[] {
		return this.tools;
	}

	/**
	 * Refresh tools list from server.
	 */
	async refreshTools(): Promise<McpTool[]> {
		const tools = await this.listTools();
		this.emit('toolsChanged', tools);
		return tools;
	}

	/**
	 * Fetch the current state of an MCP task (`tasks/get`).
	 */
	async getTask(taskId: string, options?: RequestOptions): Promise<DetailedTask> {
		return this.request<DetailedTask>('tasks/get', { taskId }, options);
	}

	/**
	 * Submit answers to a task's pending input requests (`tasks/update`).
	 */
	async updateTask(
		taskId: string,
		inputResponses: Record<string, unknown>,
		options?: RequestOptions
	): Promise<void> {
		await this.request('tasks/update', { taskId, inputResponses }, options);
	}

	/**
	 * Request cooperative cancellation of an MCP task (`tasks/cancel`).
	 */
	async cancelTask(taskId: string, options?: RequestOptions): Promise<void> {
		await this.request('tasks/cancel', { taskId }, options);
	}

	/**
	 * Call a tool and return raw MCP result. If the server responds with an MCP task
	 * (`resultType: 'task'`), polls `tasks/get` until the task completes.
	 *
	 * @param name - Tool name
	 * @param args - Tool arguments
	 * @param options - Request options such as `timeout`, `signal`, `onTaskProgress`
	 */
	private async checkAtomicBatchSupport(): Promise<boolean> {
		if (supportsAtomicBatch(this.serverContract, this.tools)) return true;
		if (this.tools.length === 0) {
			try {
				await this.listTools();
			} catch {
				// Probe failed before sending `afd-batch`; fail closed as unsupported rather than
				// reporting `OUTCOME_UNKNOWN`.
				return false;
			}
		}
		return supportsAtomicBatch(this.serverContract, this.tools);
	}

	async callTool(
		name: string,
		args?: Record<string, unknown>,
		options?: RequestOptions
	): Promise<McpToolCallResult> {
		if (isAtomicBatchCall(name, args) && this.isConnected()) {
			if (!(await this.checkAtomicBatchSupport())) {
				const cmds = Array.isArray(args?.commands) ? (args.commands as BatchCommand[]) : [];
				return atomicBatchUnsupportedToolResult(cmds, new Date().toISOString());
			}
		}
		const totalTimeoutMs = options?.timeout ?? this.config.timeout;
		const deadline = Date.now() + totalTimeoutMs;
		const meta = {
			...options?.meta,
			...(options?.idempotencyKey !== undefined && {
				[AFD_IDEMPOTENCY_KEY_META_KEY]: options.idempotencyKey,
			}),
		};
		const params = {
			name,
			arguments: args,
			...(Object.keys(meta).length > 0 && { _meta: meta }),
		};

		const raw = await this.request<McpToolCallResult | (TaskInfo & { resultType: 'task' })>(
			'tools/call',
			params as Record<string, unknown>,
			options
		);
		if (raw && typeof raw === 'object' && 'resultType' in raw && raw.resultType === 'task') {
			return this.pollTask(raw, deadline, totalTimeoutMs, options);
		}
		return raw as McpToolCallResult;
	}

	private markTaskPollFailure<E>(error: E): E {
		if (typeof error === 'object' && error !== null) {
			this.failedTaskPollErrors.add(error);
		}
		return error;
	}

	private isTaskPollFailure(error: unknown): boolean {
		return typeof error === 'object' && error !== null && this.failedTaskPollErrors.has(error);
	}

	private async pollTask(
		initial: TaskInfo & { resultType: 'task' },
		deadline: number,
		totalTimeoutMs: number,
		options?: RequestOptions
	): Promise<McpToolCallResult> {
		const callerSignal = options?.signal;
		const pollController = new AbortController();
		this.activeTaskPolls.add(pollController);
		const signal = callerSignal
			? AbortSignal.any([callerSignal, pollController.signal])
			: pollController.signal;
		const taskId = initial.taskId;
		let pollIntervalMs =
			typeof initial.pollIntervalMs === 'number' &&
			Number.isFinite(initial.pollIntervalMs) &&
			initial.pollIntervalMs > 0
				? Math.max(10, initial.pollIntervalMs)
				: 250;
		let lastStatus = initial.status;
		let lastMessage = initial.statusMessage;
		const answeredKeys = new Set<string>();

		const toInfo = (t: TaskInfo): TaskInfo => ({
			taskId: t.taskId,
			status: t.status,
			...(t.statusMessage !== undefined && { statusMessage: t.statusMessage }),
			createdAt: t.createdAt,
			lastUpdatedAt: t.lastUpdatedAt,
			ttlMs: t.ttlMs,
			...(t.pollIntervalMs !== undefined && { pollIntervalMs: t.pollIntervalMs }),
		});

		const cancelledResult = (): McpToolCallResult => {
			const payload = failure({
				code: 'COMMAND_CANCELLED',
				message: 'Task was cancelled',
				suggestion: 'Start the command again if the work is still needed',
				retryable: false,
			});
			return {
				content: [{ type: 'text', text: JSON.stringify(payload) }],
				isError: true,
			};
		};

		const inputRequiredTaskResult = (inputRequests: Record<string, unknown>): McpToolCallResult => {
			const payload = {
				success: false,
				error: {
					code: 'INPUT_REQUIRED',
					message: 'The server needs input from the user before it can run this call',
					suggestion:
						'Create the client with onElicitation to answer the server, or use a client that supports elicitation',
					retryable: false,
				},
				data: { taskId, inputRequests },
			};
			return {
				content: [{ type: 'text', text: JSON.stringify(payload) }],
				structuredContent: payload,
				isError: true,
			};
		};

		const cancelBestEffort = () => {
			if (!this.isConnected()) return;
			void this.cancelTask(taskId, { timeout: 5_000 }).catch(() => {});
		};

		try {
			options?.onTaskProgress?.(toInfo(initial));

			for (;;) {
				if (pollController.signal.aborted) {
					throw this.markTaskPollFailure(new NotConnectedError());
				}
				if (callerSignal?.aborted) {
					cancelBestEffort();
					return cancelledResult();
				}
				const remainingBeforeWait = deadline - Date.now();
				if (remainingBeforeWait <= 0) {
					cancelBestEffort();
					throw this.markTaskPollFailure(new RequestTimeoutError('tools/call', totalTimeoutMs));
				}

				const waitMs = clampTimerDelay(Math.min(pollIntervalMs, remainingBeforeWait));
				await new Promise<void>((resolve) => {
					const timer = setTimeout(() => {
						signal.removeEventListener('abort', onAbort);
						resolve();
					}, waitMs);
					const onAbort = () => {
						clearTimeout(timer);
						resolve();
					};
					if (signal.aborted) {
						clearTimeout(timer);
						resolve();
					} else {
						signal.addEventListener('abort', onAbort, { once: true });
					}
				});

				if (pollController.signal.aborted) {
					throw this.markTaskPollFailure(new NotConnectedError());
				}
				if (callerSignal?.aborted) {
					cancelBestEffort();
					return cancelledResult();
				}
				const remaining = deadline - Date.now();
				if (remaining <= 0) {
					cancelBestEffort();
					throw this.markTaskPollFailure(new RequestTimeoutError('tools/call', totalTimeoutMs));
				}

				let detailed: DetailedTask;
				try {
					detailed = await this.getTask(taskId, { timeout: remaining, signal });
				} catch (error) {
					if (pollController.signal.aborted) {
						throw this.markTaskPollFailure(new NotConnectedError());
					}
					if (callerSignal?.aborted) {
						cancelBestEffort();
						return cancelledResult();
					}
					if (error instanceof RequestTimeoutError) {
						cancelBestEffort();
						throw this.markTaskPollFailure(new RequestTimeoutError('tools/call', totalTimeoutMs));
					}
					throw this.markTaskPollFailure(error);
				}

				if (detailed.status !== lastStatus || detailed.statusMessage !== lastMessage) {
					lastStatus = detailed.status;
					lastMessage = detailed.statusMessage;
					options?.onTaskProgress?.(toInfo(detailed));
				}

				if (detailed.status === 'completed') {
					return detailed.result ?? { content: [], isError: false };
				}
				if (detailed.status === 'failed') {
					throw new JsonRpcResponseError(
						detailed.error ?? { code: -32603, message: 'Task failed' }
					);
				}
				if (detailed.status === 'cancelled') {
					return cancelledResult();
				}
				if (detailed.status === 'input_required') {
					const requests =
						detailed.inputRequests &&
						typeof detailed.inputRequests === 'object' &&
						!Array.isArray(detailed.inputRequests)
							? detailed.inputRequests
							: undefined;
					if (requests) {
						const pending = Object.entries(requests).filter(([key]) => !answeredKeys.has(key));
						if (pending.length > 0) {
							const handler = this.config.onElicitation;
							const allFormElicitations = pending.every(([, req]) => {
								if (!req || typeof req !== 'object' || req.method !== 'elicitation/create') {
									return false;
								}
								const mode = (req.params as { mode?: unknown } | undefined)?.mode;
								return mode === undefined || mode === 'form';
							});
							if (!handler || !allFormElicitations) {
								return inputRequiredTaskResult(requests);
							}
							const runElicitation = async (reqParams: {
								message?: string;
								requestedSchema?: unknown;
							}): Promise<
								| { kind: 'answer'; answer: unknown }
								| { kind: 'disconnected' }
								| { kind: 'cancelled' }
								| { kind: 'timeout' }
							> => {
								if (pollController.signal.aborted) return { kind: 'disconnected' };
								if (callerSignal?.aborted) return { kind: 'cancelled' };
								const remainingForPrompt = deadline - Date.now();
								if (remainingForPrompt <= 0) return { kind: 'timeout' };

								const handlerPromise = Promise.resolve().then(() =>
									handler({
										message: reqParams.message ?? '',
										requestedSchema: (reqParams.requestedSchema ?? {}) as Record<string, unknown>,
									})
								);
								// Suppress unhandled rejections if the callback settles after abandonment.
								handlerPromise.catch(() => {});

								let timer: ReturnType<typeof setTimeout> | undefined;
								let onPollAbort: (() => void) | undefined;
								let onCallerAbort: (() => void) | undefined;
								try {
									return await new Promise<
										| { kind: 'answer'; answer: unknown }
										| { kind: 'disconnected' }
										| { kind: 'cancelled' }
										| { kind: 'timeout' }
									>((resolve, reject) => {
										let settled = false;
										const finish = (
											outcome:
												| { kind: 'answer'; answer: unknown }
												| { kind: 'disconnected' }
												| { kind: 'cancelled' }
												| { kind: 'timeout' }
										) => {
											if (settled) return;
											settled = true;
											resolve(outcome);
										};
										onPollAbort = () => finish({ kind: 'disconnected' });
										onCallerAbort = () => finish({ kind: 'cancelled' });
										pollController.signal.addEventListener('abort', onPollAbort, { once: true });
										callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
										const armDeadlineTimer = () => {
											const left = deadline - Date.now();
											if (left <= 0) {
												finish({ kind: 'timeout' });
												return;
											}
											timer = setTimeout(armDeadlineTimer, clampTimerDelay(left));
										};
										armDeadlineTimer();
										handlerPromise.then(
											(answer) => finish({ kind: 'answer', answer }),
											(err) => {
												if (settled) return;
												settled = true;
												reject(err);
											}
										);
									});
								} finally {
									if (timer !== undefined) clearTimeout(timer);
									if (onPollAbort) {
										pollController.signal.removeEventListener('abort', onPollAbort);
									}
									if (onCallerAbort) {
										callerSignal?.removeEventListener('abort', onCallerAbort);
									}
								}
							};

							const responses: Record<string, unknown> = {};
							for (const [key, req] of pending) {
								const params = (req.params ?? {}) as {
									message?: string;
									requestedSchema?: unknown;
								};
								let elicited: Awaited<ReturnType<typeof runElicitation>>;
								try {
									elicited = await runElicitation(params);
								} catch (error) {
									if (pollController.signal.aborted) {
										throw this.markTaskPollFailure(new NotConnectedError());
									}
									if (callerSignal?.aborted) {
										cancelBestEffort();
										return cancelledResult();
									}
									cancelBestEffort();
									throw error;
								}
								if (elicited.kind === 'disconnected') {
									throw this.markTaskPollFailure(new NotConnectedError());
								}
								if (elicited.kind === 'cancelled') {
									cancelBestEffort();
									return cancelledResult();
								}
								if (elicited.kind === 'timeout') {
									cancelBestEffort();
									throw this.markTaskPollFailure(
										new RequestTimeoutError('tools/call', totalTimeoutMs)
									);
								}
								responses[key] = elicited.answer;
							}
							const remainingForUpdate = deadline - Date.now();
							if (remainingForUpdate <= 0) {
								cancelBestEffort();
								throw this.markTaskPollFailure(
									new RequestTimeoutError('tools/call', totalTimeoutMs)
								);
							}
							try {
								await this.updateTask(taskId, responses, {
									timeout: remainingForUpdate,
									signal,
								});
							} catch (error) {
								if (pollController.signal.aborted) {
									throw this.markTaskPollFailure(new NotConnectedError());
								}
								if (callerSignal?.aborted) {
									cancelBestEffort();
									return cancelledResult();
								}
								if (error instanceof RequestTimeoutError) {
									cancelBestEffort();
									throw this.markTaskPollFailure(
										new RequestTimeoutError('tools/call', totalTimeoutMs)
									);
								}
								throw this.markTaskPollFailure(error);
							}
							for (const key of Object.keys(responses)) {
								answeredKeys.add(key);
							}
						}
					}
				}
				if (
					typeof detailed.pollIntervalMs === 'number' &&
					Number.isFinite(detailed.pollIntervalMs) &&
					detailed.pollIntervalMs > 0
				) {
					pollIntervalMs = Math.max(10, detailed.pollIntervalMs);
				}
			}
		} finally {
			this.activeTaskPolls.delete(pollController);
		}
	}

	/**
	 * Call a command and return a CommandResult.
	 *
	 * This is the preferred method for AFD - it wraps the MCP response
	 * in a standardized CommandResult. It never rejects: a definite refusal becomes a failure with
	 * a matching AFD code (`INVALID_INPUT` for -32602, `SESSION_NOT_FOUND` for -32001, `HTTP_4xx`,
	 * `NOT_CONNECTED`, ...). When a timeout, connection loss, HTTP 5xx, JSON-RPC `-32603`, or a
	 * lost task poll leaves the outcome unknown, tools not positively declared `_meta.mutation === false`
	 * (without contradicting mutation/destructive/non-read-only markers) return `OUTCOME_UNKNOWN` with
	 * `retryable: false` and the underlying cause in `details.cause`; read-only tools return the
	 * underlying error (`TIMEOUT`, `CONNECTION_ERROR`, `HTTP_5xx`, `INTERNAL_ERROR`, ...).
	 *
	 * @param name - Command/tool name
	 * @param args - Command arguments
	 */
	async call<T = unknown>(
		name: string,
		args?: Record<string, unknown>,
		options?: RequestOptions
	): Promise<CommandResult<T>> {
		// Capture read-only metadata before dispatch so a later tools/list refresh cannot
		// flip an in-flight call's outcome classification.
		const readOnly = this.isReadOnlyTool(name);
		try {
			return callResult<T>(await this.callTool(name, args, options));
		} catch (error) {
			return callFailure<T>(error, readOnly, this.isTaskPollFailure(error));
		}
	}

	/**
	 * Offer a known inverse once after a successful MCP command. Both commands use ordinary
	 * dispatch. A declined, unavailable or failed prompt leaves the original result intact.
	 */
	async callWithUndo<T = unknown>(
		name: string,
		args: Record<string, unknown>,
		expectedUndo: string
	): Promise<{ result: CommandResult<T>; undo?: CommandResult }> {
		const transport = this.transport;
		const readOnly = this.isReadOnlyTool(name);
		let result: CommandResult<T>;
		try {
			const raw = await this.callTool(name, args);
			result = callResult<T>(raw);
			if (raw.isError) return { result };
		} catch (error) {
			return { result: callFailure<T>(error, readOnly, this.isTaskPollFailure(error)) };
		}
		const { undoCommand, undoArgs = {} } = result;
		const ask = this.config.onElicitation;
		if (
			this.config.transport !== 'streamable-http' ||
			!ask ||
			this.transport !== transport ||
			result.success !== true ||
			result.error ||
			!undoCommand ||
			undoCommand !== expectedUndo ||
			!validateCommandName(undoCommand).valid ||
			undoCommand.startsWith('afd-') ||
			!validateCommandName(name).valid ||
			name.startsWith('afd-') ||
			!undoArgs ||
			typeof undoArgs !== 'object' ||
			Array.isArray(undoArgs) ||
			Object.hasOwn(undoArgs, 'confirm')
		)
			return { result };
		try {
			const answer = await ask({
				message: `Undo ${name} by calling ${undoCommand} with ${JSON.stringify(undoArgs)}?`,
				requestedSchema: {
					type: 'object',
					properties: { undo: { type: 'boolean', title: 'Undo' } },
					required: ['undo'],
				},
			});
			if (
				answer.action !== 'accept' ||
				answer.content?.undo !== true ||
				Object.keys(answer.content).length !== 1
			)
				return { result };
		} catch {
			return { result };
		}
		if (this.transport !== transport || !this.isConnected()) return { result };
		// Use the meta-tool so args cannot become envelope fields or acknowledge a gate.
		const undo = await this.call('afd-call', { command: undoCommand, input: undoArgs });
		return { result, undo };
	}

	/**
	 * Execute multiple commands in a single batch request.
	 *
	 * Batch execution provides partial success semantics - the batch
	 * succeeds if at least one command succeeds, with aggregated
	 * confidence scores and detailed timing information.
	 *
	 * The request waits for `options.timeout` (the server-side batch deadline) plus
	 * {@link SERVER_DEADLINE_MARGIN_MS}, and never less than the client's `timeout`. If no result
	 * arrives (timeout or connection failure), the server may already have run some commands, so
	 * the result is an `OUTCOME_UNKNOWN` failure with `retryable: false`, no per-command results
	 * and zero success and failure counts.
	 *
	 * @param commands - Array of commands to execute
	 * @param options - Batch execution options
	 * @returns BatchResult with individual command results
	 *
	 * @example
	 * ```typescript
	 * const result = await client.batch([
	 *   { command: 'todo-create', input: { title: 'First' } },
	 *   { command: 'todo-create', input: { title: 'Second' } },
	 *   { command: 'todo-list', input: {} }
	 * ], { stopOnError: false });
	 *
	 * console.log(`${result.summary.successCount}/${result.summary.total} succeeded`);
	 * console.log(`Confidence: ${(result.confidence * 100).toFixed(1)}%`);
	 * ```
	 */
	async batch<T = unknown>(
		commands: BatchCommand[],
		options?: BatchOptions
	): Promise<BatchResult<T>> {
		const startedAt = new Date().toISOString();

		try {
			if (options?.atomic === true && this.isConnected()) {
				if (!(await this.checkAtomicBatchSupport())) {
					return atomicBatchUnsupportedResult<T>(commands, startedAt);
				}
			}
			const result = await this.callTool(
				'afd-batch',
				{ commands, options },
				{ timeout: this.timeoutWithMargin(options?.timeout) }
			);
			return batchResult<T>(result, commands, startedAt);
		} catch (error) {
			return batchFailure<T>(error, commands, startedAt, this.isTaskPollFailure(error));
		}
	}

	/**
	 * Execute a pipeline of chained commands.
	 *
	 * Pipelines enable declarative composition of commands where the output
	 * of one becomes the input of the next via variable resolution.
	 *
	 * The request waits for `timeoutMs` (the server-side pipeline deadline) plus
	 * {@link SERVER_DEADLINE_MARGIN_MS}, and never less than the client's `timeout`. If no result
	 * arrives (timeout or connection failure), earlier steps may already have run, so the result
	 * carries an `OUTCOME_UNKNOWN` error (`retryable: false`) on a single pipeline-level entry
	 * (`index: -1`) instead of a status for each step.
	 *
	 * @param stepsOrRequest - Array of pipeline steps or full PipelineRequest
	 * @param options - Optional pipeline options (used with an array of steps)
	 * @returns Pipeline result with aggregated metadata
	 *
	 * @example
	 * ```typescript
	 * const result = await client.pipe([
	 *   { command: 'user-get', input: { id: 123 }, as: 'user' },
	 *   { command: 'order-list', input: { userId: '$prev.id' } },
	 *   { command: 'order-summarize', input: {
	 *     orders: '$prev',
	 *     userName: '$steps.user.name'
	 *   }}
	 * ]);
	 *
	 * console.log(`Confidence: ${(result.metadata.confidence * 100).toFixed(1)}%`);
	 * console.log(`Completed: ${result.metadata.completedSteps}/${result.metadata.totalSteps}`);
	 * ```
	 */
	async pipe<T = unknown>(
		stepsOrRequest: PipelineStep[] | PipelineRequest,
		options?: PipelineOptions
	): Promise<PipelineResult<T>> {
		const request: PipelineRequest = Array.isArray(stepsOrRequest)
			? { steps: stepsOrRequest, options }
			: stepsOrRequest;

		try {
			// SAFETY: PipelineRequest is a plain object that serializes correctly as Record<string, unknown>
			// for the MCP tool call wire format.
			const result = await this.callTool(
				'afd-pipe',
				request as unknown as Record<string, unknown>,
				{ timeout: this.timeoutWithMargin(request.options?.timeoutMs) }
			);
			return pipeResult<T>(result, request);
		} catch (error) {
			return pipeFailure<T>(error, request, this.isTaskPollFailure(error));
		}
	}

	/**
	 * Stream command execution results with real-time progress.
	 *
	 * Returns an async generator that yields StreamChunk objects
	 * containing progress updates, incremental data, completion,
	 * or error information.
	 *
	 * The last chunk is always a `complete` or `error` chunk. The client makes the error chunk
	 * itself when the stream ends early (`STREAM_TRUNCATED`), `options.timeout` passes
	 * (`STREAM_TIMEOUT`), the caller's signal or `disconnect()` stops it (`STREAM_CANCELLED`),
	 * one event exceeds `maxStreamEventSize` (`STREAM_EVENT_TOO_LARGE`), or the client is not
	 * connected (`NOT_CONNECTED`).
	 *
	 * Over HTTP it posts to `<base>/stream/<command>`, where `<base>` is the client URL without
	 * a trailing `/sse`, `/message` or `/messages`, in the client's MCP session: the request
	 * carries the `Mcp-Session-Id` from `initialize`, so the stream sees the session's active
	 * context (`afd-context-enter`). If the server has expired that session (404), the client
	 * starts a new one and retries once, as it does for other requests. With
	 * `transport: 'direct'` it runs the command in process through core's `executeStream()`.
	 *
	 * @param name - Command name to execute
	 * @param args - Command arguments
	 * @param options - Stream options (abort signal, timeout)
	 * @returns AsyncGenerator of StreamChunk objects
	 *
	 * @example
	 * ```typescript
	 * for await (const chunk of client.stream('llm-generate', { prompt: 'Hello' })) {
	 *   if (chunk.type === 'progress') {
	 *     console.log(`Progress: ${(chunk.progress * 100).toFixed(0)}%`);
	 *   } else if (chunk.type === 'data') {
	 *     process.stdout.write(String(chunk.data));
	 *   } else if (chunk.type === 'complete') {
	 *     console.log('Done!', chunk.data);
	 *   } else if (chunk.type === 'error') {
	 *     console.error('Error:', chunk.error.message);
	 *   }
	 * }
	 * ```
	 */
	// The StreamOptions signature is kept beside the wider one, so the change is additive (#4264).
	stream<T = unknown>(
		name: string,
		args?: Record<string, unknown>,
		options?: StreamOptions
	): AsyncGenerator<StreamChunk<T>, void, unknown>;
	/**
	 * Stream a command with `_meta` values (`meta`) and up-front confirmations (`confirm`); see
	 * {@link ClientStreamOptions}.
	 */
	stream<T = unknown>(
		name: string,
		args?: Record<string, unknown>,
		options?: ClientStreamOptions
	): AsyncGenerator<StreamChunk<T>, void, unknown>;
	async *stream<T = unknown>(
		name: string,
		args?: Record<string, unknown>,
		options?: ClientStreamOptions
	): AsyncGenerator<StreamChunk<T>, void, unknown> {
		if (!this.isConnected()) {
			yield streamErrorChunk(
				{
					code: 'NOT_CONNECTED',
					message: 'The client is not connected',
					suggestion: 'Call connect() before stream()',
					retryable: false,
				},
				0
			);
			return;
		}

		const controller = new AbortController();
		const abort: StreamAbortState = { timedOut: false, callerSignal: options?.signal, controller };
		const signal = options?.signal
			? AbortSignal.any([options.signal, controller.signal])
			: controller.signal;
		const timeoutMs =
			typeof options?.timeout === 'number' && options.timeout > 0 ? options.timeout : undefined;
		const timeoutId =
			timeoutMs === undefined
				? undefined
				: setTimeout(() => {
						abort.timedOut = true;
						controller.abort(new Error(`Stream timed out after ${timeoutMs}ms`));
					}, clampTimerDelay(timeoutMs));
		this.activeStreams.add(controller);

		try {
			if (this.registry) {
				if (options?.meta !== undefined || (options?.confirm?.length ?? 0) > 0) {
					yield streamErrorChunk(
						{
							code: 'INVALID_INPUT',
							message:
								"stream() takes meta and confirm only over HTTP, not with transport: 'direct'",
							suggestion:
								'Give the direct registry its activeContext and confirmation handling instead, or stream over HTTP',
							retryable: false,
						},
						0
					);
					return;
				}
				yield* streamDirect<T>(this.registry, name, args, signal, abort, timeoutMs);
				return;
			}
			yield* streamOverHttp<T>({
				url: deriveStreamUrl(streamBaseUrl(this.config.url, this.config.transport), name),
				args,
				headers: this.config.headers,
				meta: options?.meta,
				confirm: options?.confirm,
				authProvider: this.config.authProvider,
				fetch: this.config.fetch,
				serverUrl: this.config.url,
				session: this.transport ?? undefined,
				signal,
				abort,
				timeoutMs,
				maxEventSize: this.config.maxStreamEventSize,
				debug: (message, data) => this.debug(message, data),
			});
		} finally {
			clearTimeout(timeoutId);
			controller.abort();
			this.activeStreams.delete(controller);
		}
	}

	/**
	 * Stream with callback-style API for convenience.
	 *
	 * This is a convenience wrapper around stream() that uses callbacks
	 * instead of async iteration.
	 *
	 * @param name - Command name to execute
	 * @param args - Command arguments
	 * @param callbacks - Callback handlers for stream events
	 * @param options - Stream options
	 * @returns Promise that resolves when stream completes
	 *
	 * @example
	 * ```typescript
	 * await client.streamWithCallbacks('llm-generate', { prompt: 'Hello' }, {
	 *   onProgress: (chunk) => console.log(`${(chunk.progress * 100).toFixed(0)}% - ${chunk.message}`),
	 *   onData: (chunk) => process.stdout.write(String(chunk.data)),
	 *   onComplete: (chunk) => console.log('Done!', chunk.data),
	 *   onError: (chunk) => console.error('Error:', chunk.error.message),
	 * });
	 * ```
	 */
	streamWithCallbacks<T = unknown>(
		name: string,
		args: Record<string, unknown> | undefined,
		callbacks: StreamCallbacks<T>,
		options?: StreamOptions
	): Promise<void>;
	/**
	 * Stream a command with callbacks, `_meta` values (`meta`) and up-front confirmations
	 * (`confirm`); see {@link ClientStreamOptions}.
	 */
	streamWithCallbacks<T = unknown>(
		name: string,
		args: Record<string, unknown> | undefined,
		callbacks: StreamCallbacks<T>,
		options?: ClientStreamOptions
	): Promise<void>;
	async streamWithCallbacks<T = unknown>(
		name: string,
		args: Record<string, unknown> | undefined,
		callbacks: StreamCallbacks<T>,
		options?: ClientStreamOptions
	): Promise<void> {
		for await (const chunk of this.stream<T>(name, args, options)) {
			if (isProgressChunk(chunk) && callbacks.onProgress) {
				callbacks.onProgress(chunk);
			} else if (isDataChunk(chunk) && callbacks.onData) {
				callbacks.onData(chunk);
			} else if (isCompleteChunk(chunk) && callbacks.onComplete) {
				callbacks.onComplete(chunk);
			} else if (isErrorChunk(chunk) && callbacks.onError) {
				callbacks.onError(chunk);
			}
		}
	}

	// ═══════════════════════════════════════════════════════════════════════════
	// LOW-LEVEL REQUEST/RESPONSE
	// ═══════════════════════════════════════════════════════════════════════════

	/**
	 * Send a raw MCP request and wait for response.
	 *
	 * @throws NotConnectedError when not connected; RequestTimeoutError when no response arrives
	 *   in time; JsonRpcResponseError when the server answers with a JSON-RPC error;
	 *   HttpStatusError for another non-2xx HTTP status
	 */
	async request<T = unknown>(
		method: string,
		params?: Record<string, unknown>,
		options?: RequestOptions
	): Promise<T> {
		// Initialization requests must work during both initial connection and reconnection.
		const canRequest =
			this.transport &&
			(this.state === 'connected' ||
				this.state === 'connecting' ||
				this.state === 'reconnecting') &&
			this.transport.isConnected();

		if (!canRequest || !this.transport) {
			throw new NotConnectedError();
		}

		const request = createMcpRequest(method, params);
		this.debug(`Request [${request.id}]: ${method}`, params);
		const transport = this.transport;
		const controller = new AbortController();
		const timeoutMs = options?.timeout ?? this.config.timeout;
		const timeout = setTimeout(() => {
			controller.abort(new RequestTimeoutError(method, timeoutMs));
		}, clampTimerDelay(timeoutMs));
		this.pendingRequests.set(request.id, { controller, timeout, method });

		try {
			const signal = options?.signal
				? AbortSignal.any([options.signal, controller.signal])
				: controller.signal;
			const response = await transport.send(request, signal);
			this.debug(`Response [${request.id}]:`, response);

			if (response.error) throw new JsonRpcResponseError(response.error);
			return response.result as T;
		} catch (error) {
			if (controller.signal.aborted && controller.signal.reason instanceof Error) {
				throw controller.signal.reason;
			}
			if (error instanceof SdkHttpError) {
				throw new HttpStatusError(error.status, error.statusText || error.message, {
					cause: error,
				});
			}
			// The SDK throws this for a 401 when the authProvider has no onUnauthorized to refresh with.
			if (error instanceof UnauthorizedError) {
				throw new HttpStatusError(401, error.message || 'Unauthorized', { cause: error });
			}
			if (error instanceof InsufficientScopeError) {
				throw new HttpStatusError(403, error.message || 'Forbidden', { cause: error });
			}
			throw error;
		} finally {
			clearTimeout(timeout);
			this.pendingRequests.delete(request.id);
		}
	}

	// ═══════════════════════════════════════════════════════════════════════════
	// INTERNAL
	// ═══════════════════════════════════════════════════════════════════════════

	/**
	 * Whether the cached tool listing positively declares `_meta.mutation === false` for `name`.
	 *
	 * Unknown tools, tools without `_meta.mutation: false`, and tools with any contradicting
	 * mutation, destructive, or non-read-only flag return `false` so ambiguous transport failures
	 * fail closed as `OUTCOME_UNKNOWN`.
	 */
	private isReadOnlyTool(name: string): boolean {
		return isReadOnlyTool(this.tools.find((entry) => entry.name === name));
	}

	/** A request timeout that outlasts a server-side deadline by the margin. */
	private timeoutWithMargin(serverDeadlineMs: number | undefined): number {
		if (
			typeof serverDeadlineMs !== 'number' ||
			!Number.isFinite(serverDeadlineMs) ||
			serverDeadlineMs < 0
		) {
			return this.config.timeout;
		}
		return Math.max(this.config.timeout, serverDeadlineMs + SERVER_DEADLINE_MARGIN_MS);
	}

	private async initialize(signal?: AbortSignal): Promise<McpInitializeResult> {
		const params = {
			protocolVersion: '2024-11-05',
			capabilities: {
				roots: { listChanged: false },
			},
			clientInfo: {
				name: this.config.clientName,
				version: this.config.clientVersion,
			},
		};

		return this.request<McpInitializeResult>(
			'initialize',
			params as Record<string, unknown>,
			signal ? { signal } : undefined
		);
	}

	private async refreshToolsOnHandshake(transport: Transport, signal: AbortSignal): Promise<void> {
		const response = await this.request<McpToolsListResult>('tools/list', undefined, { signal });
		if (signal.aborted || !transport.isConnected()) return;
		this.tools = Array.isArray(response?.tools) ? response.tools : [];
		this.emit('toolsChanged', this.tools);
	}

	private createConnectionTransport(): Transport {
		if (this.registry) return new DirectTransport(this.registry);
		if (this.config.transport === 'streamable-http') {
			return new StreamableHttpTransport(this.config.url, {
				headers: this.config.headers,
				clientName: this.config.clientName,
				clientVersion: this.config.clientVersion,
				mode: this.config.protocolMode,
				onElicitation: this.config.onElicitation,
				tasks: this.config.tasks,
				...(this.config.authProvider && { authProvider: this.config.authProvider }),
				...(this.config.fetch && { fetch: this.config.fetch }),
			});
		}
		// SAFETY: the constructor only admits these four, and 'direct' has a registry.
		const type = this.config.transport as 'sse' | 'http';
		return createTransport(type, this.config.url, this.config.headers);
	}

	private assertCurrent(generation: number): void {
		if (generation !== this.connectionGeneration || this.intentionalDisconnect) {
			throw new Error('Connection attempt is no longer current');
		}
	}

	/**
	 * Connect, initialize and refresh tools. An initial connection reports its failure through
	 * the `error` event and the rejection; reconnection attempts report nothing themselves, and
	 * the reconnect loop emits one `error` when it gives up.
	 */
	private async establishConnection(
		generation: number,
		reconnecting: boolean
	): Promise<McpInitializeResult> {
		this.setState(reconnecting ? 'reconnecting' : 'connecting');

		const transport = this.createConnectionTransport();
		this.transport = transport;
		const closeAbort = new AbortController();
		transport.onMessage((response) => this.handleMessage(response));
		transport.onError((error) => this.handleError(transport, error));
		transport.onClose(() => {
			closeAbort.abort(new Error('Connection closed during initialization'));
			this.handleClose(generation, transport);
		});

		const controller = new AbortController();
		this.connectionController = controller;
		const timeout = setTimeout(() => {
			controller.abort(new Error(`Connection timed out after ${this.config.timeout}ms`));
		}, clampTimerDelay(this.config.timeout));

		const droppedAfterInit = new Error('Connection closed during initialization');
		try {
			await transport.connect(controller.signal);
			clearTimeout(timeout);
			this.assertCurrent(generation);

			const initResult = await this.initialize(closeAbort.signal);
			this.assertCurrent(generation);
			if (closeAbort.signal.aborted || !transport.isConnected()) {
				throw new Error('Connection closed during initialization');
			}

			this.tools = [];
			if (this.config.refreshToolsOnConnect) {
				try {
					await this.refreshToolsOnHandshake(transport, closeAbort.signal);
				} catch (error) {
					this.debug('Tools refresh after connect failed; the tools list stays empty', error);
				}
			}
			this.assertCurrent(generation);
			if (closeAbort.signal.aborted || !transport.isConnected()) {
				if (!reconnecting && this.config.autoReconnect) {
					if (this.transport === transport) this.transport = null;
					transport.disconnect();
				} else {
					throw droppedAfterInit;
				}
			} else {
				this.serverInfo = initResult.serverInfo;
				this.capabilities = initResult.capabilities;
				this.serverContract = parseServerContract(initResult._meta);
				this.connectedAt = new Date();
				this.setState('connected');
				this.emit('connected', initResult);
				return initResult;
			}
		} catch (error) {
			const err =
				controller.signal.aborted && controller.signal.reason instanceof Error
					? controller.signal.reason
					: error instanceof Error
						? error
						: new Error(String(error));
			if (this.transport === transport) this.transport = null;
			transport.disconnect();
			if (
				!reconnecting &&
				generation === this.connectionGeneration &&
				!this.intentionalDisconnect
			) {
				this.setState('error');
				this.emit('error', err);
			}
			throw err;
		} finally {
			clearTimeout(timeout);
			if (this.connectionController === controller) this.connectionController = null;
		}

		const outcome = await this.attemptReconnect(generation, droppedAfterInit);
		if (outcome.initResult) return outcome.initResult;
		throw outcome.error ?? droppedAfterInit;
	}

	private async runReconnectLoop(
		generation: number,
		initialError?: unknown
	): Promise<{ initResult?: McpInitializeResult; error?: Error }> {
		let lastError: unknown = initialError;
		while (
			!this.intentionalDisconnect &&
			generation === this.connectionGeneration &&
			this.reconnectAttempts < this.config.maxReconnectAttempts
		) {
			this.reconnectAttempts++;
			this.setState('reconnecting');
			this.emit('reconnecting', this.reconnectAttempts, this.config.maxReconnectAttempts);
			if (this.intentionalDisconnect || generation !== this.connectionGeneration) {
				return { error: new Error('Connection attempt is no longer current') };
			}
			await this.reconnectWait.wait(
				backoffDelay(
					this.reconnectAttempts,
					this.config.reconnectDelay,
					this.config.maxReconnectDelay
				)
			);
			if (this.intentionalDisconnect || generation !== this.connectionGeneration) {
				return { error: new Error('Connection attempt is no longer current') };
			}

			try {
				const initResult = await this.establishConnection(generation, true);
				this.reconnectAttempts = 0;
				return { initResult };
			} catch (error) {
				// Continue until the configured attempt bound is reached.
				lastError = error;
			}
		}

		if (!this.intentionalDisconnect && generation === this.connectionGeneration) {
			const err = new Error('Max reconnection attempts reached', { cause: lastError });
			this.setState('error');
			this.emit('error', err);
			return { error: err };
		}
		return { error: new Error('Connection attempt is no longer current') };
	}

	private setState(state: ConnectionState): void {
		if (this.state !== state) {
			this.state = state;
			this.emit('stateChange', state);
		}
	}

	private handleMessage(response: McpResponse): void {
		this.emit('message', response);
	}

	/**
	 * Forward transport errors of the current, established connection. While connecting or
	 * reconnecting, failures are reported by `connect()` and the reconnect loop instead.
	 */
	private handleError(transport: Transport, error: Error): void {
		if (transport !== this.transport) return;
		if (this.state === 'connecting' || this.state === 'reconnecting') return;
		this.emit('error', error);
	}

	private handleClose(generation: number, transport: Transport): void {
		if (generation !== this.connectionGeneration || transport !== this.transport) return;
		if (this.state === 'connecting' || this.state === 'reconnecting') return;

		this.serverContract = undefined;
		if (!this.intentionalDisconnect && this.state === 'connected' && this.config.autoReconnect) {
			void this.attemptReconnect(generation);
		} else {
			this.setState('disconnected');
			this.emit('disconnected', 'Connection closed');
		}
	}

	private attemptReconnect(
		generation: number,
		initialError?: unknown
	): Promise<{ initResult?: McpInitializeResult; error?: Error }> {
		if (this.reconnectPromise && this.reconnectGeneration === generation) {
			return this.reconnectPromise;
		}

		const reconnectPromise = this.runReconnectLoop(generation, initialError).finally(() => {
			if (this.reconnectPromise === reconnectPromise) {
				this.reconnectPromise = null;
				this.reconnectGeneration = null;
			}
		});
		this.reconnectPromise = reconnectPromise;
		this.reconnectGeneration = generation;
		return reconnectPromise;
	}

	private debug(message: string, data?: unknown): void {
		if (this.config.debug) {
			console.log(`[McpClient] ${message}`, data ?? '');
		}
	}
}

/**
 * Create a new MCP client.
 *
 * @param config - Client configuration
 * @returns New McpClient instance
 */
export function createClient(config: McpClientConfig): McpClient {
	return new McpClient(config);
}
