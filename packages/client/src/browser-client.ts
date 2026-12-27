/**
 * @fileoverview `BrowserMcpClient`: AFD's `call`, `batch` and `pipe` over MCP Streamable HTTP alone,
 * for a browser, web worker or webview (`@lushly-dev/afd-client/browser`, #1752).
 *
 * It reads results and failures by the same rules as `McpClient` (`tool-outcomes.ts`): a result
 * comes from `structuredContent` when the server sends it, a definite refusal keeps its AFD code,
 * and a failure that leaves the outcome unknown is `OUTCOME_UNKNOWN`, not retryable, unless the
 * tool is positively read-only. Unlike `McpClient` it never reconnects by itself, polls no MCP
 * tasks and has no `stream()`: a page reconnects with `connect()` when a call fails with
 * `CONNECTION_ERROR`, or `OUTCOME_UNKNOWN` caused by one.
 */

import type {
	BatchCommand,
	BatchOptions,
	BatchResult,
	CommandResult,
	McpTool,
	McpToolCallResult,
	McpToolsListResult,
	PipelineOptions,
	PipelineRequest,
	PipelineResult,
	PipelineStep,
	ServerContract,
} from '@lushly-dev/afd-core';
import { AFD_IDEMPOTENCY_KEY_META_KEY, createMcpRequest } from '@lushly-dev/afd-core';
import { clampTimerDelay } from '@lushly-dev/afd-core/internal/timer';
import {
	InsufficientScopeError,
	SdkHttpError,
	UnauthorizedError,
} from '@modelcontextprotocol/client';
import {
	HttpStatusError,
	JsonRpcResponseError,
	NotConnectedError,
	RequestTimeoutError,
} from './client-errors.js';
import {
	StreamableHttpTransport,
	type StreamableHttpTransportOptions,
} from './streamable-http-transport.js';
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

/** Options for {@link BrowserMcpClient}: the transport's, and the request timeout. */
export interface BrowserMcpClientOptions
	extends Omit<StreamableHttpTransportOptions, 'clientName' | 'clientVersion' | 'tasks'> {
	/** Sent in the handshake. Default `afd-browser-client`. */
	clientName?: string;
	/** Sent in the handshake. Default `1.0.0`. */
	clientVersion?: string;
	/** Milliseconds a request may take. Values above 2,147,483,647 ms count as that maximum. Default 30,000. */
	timeout?: number;
}

/** Options for one `call()`. */
export interface BrowserCallOptions {
	/** Milliseconds this call may take. Default: the client's `timeout`. */
	timeout?: number;
	/** Cancels the call; it then fails as a timeout would. */
	signal?: AbortSignal;
	/** The call's idempotency key (`spec/idempotency.md`, K1), in `_meta["dev.afd/idempotencyKey"]`. */
	idempotencyKey?: string;
	/** Other request `_meta` values; `idempotencyKey` wins over an entry for it. */
	meta?: Record<string, unknown>;
}

/**
 * AFD commands over MCP Streamable HTTP, browser-safe.
 *
 * @example
 * ```typescript
 * import { BrowserMcpClient } from '@lushly-dev/afd-client/browser';
 *
 * const client = new BrowserMcpClient('http://localhost:3100/mcp');
 * await client.connect();
 * const result = await client.call('todo-create', { title: 'Hello' });
 * ```
 */
export class BrowserMcpClient {
	private transport: StreamableHttpTransport | undefined;
	private tools: McpTool[] = [];
	private readonly timeout: number;

	constructor(
		readonly url: string,
		private readonly options: BrowserMcpClientOptions = {}
	) {
		this.timeout = options.timeout ?? 30_000;
	}

	/**
	 * Connect, replacing any current connection, and read the tool list, which says which tools
	 * are read-only. Rejects when the server cannot be reached, refuses the handshake or does not
	 * finish it within `timeout`.
	 */
	async connect(signal?: AbortSignal): Promise<void> {
		this.disconnect();
		const { timeout: _timeout, clientName, clientVersion, ...rest } = this.options;
		const transport = new StreamableHttpTransport(this.url, {
			...rest,
			clientName: clientName ?? 'afd-browser-client',
			clientVersion: clientVersion ?? '1.0.0',
		});
		this.transport = transport;
		// The handshake is bounded by `timeout`, as each request is, and fails as a request would.
		const bounded = new AbortController();
		const timer = setTimeout(
			() => bounded.abort(new RequestTimeoutError('initialize', this.timeout)),
			clampTimerDelay(this.timeout)
		);
		try {
			await transport.connect(signal ? AbortSignal.any([signal, bounded.signal]) : bounded.signal);
			clearTimeout(timer);
			const listed = await this.request<McpToolsListResult>('tools/list', undefined, { signal });
			if (this.transport === transport) this.tools = listed.tools;
		} catch (error) {
			clearTimeout(timer);
			if (this.transport === transport) this.disconnect();
			throw error;
		}
	}

	/** Close the connection. Calls made afterwards fail with `NOT_CONNECTED`. */
	disconnect(): void {
		const transport = this.transport;
		this.transport = undefined;
		this.tools = [];
		void transport?.disconnect();
	}

	isConnected(): boolean {
		return this.transport?.isConnected() === true;
	}

	/** The tools listed at `connect()`. */
	getTools(): McpTool[] {
		return [...this.tools];
	}

	/** The AFD contract the server advertised (`_meta["dev.afd/contract"]`), if any. */
	getServerContract(): ServerContract | undefined {
		return this.transport?.getServerContract();
	}

	private async checkAtomicBatchSupport(): Promise<boolean> {
		if (supportsAtomicBatch(this.getServerContract(), this.tools)) return true;
		if (this.tools.length === 0) {
			try {
				const listed = await this.request<McpToolsListResult>('tools/list', undefined, {});
				this.tools = Array.isArray(listed?.tools) ? listed.tools : [];
			} catch {
				return false;
			}
		}
		return supportsAtomicBatch(this.getServerContract(), this.tools);
	}

	/**
	 * Run a command. Never rejects: every outcome is a `CommandResult`, including
	 * `NOT_CONNECTED`, a refusal with its AFD code, and `OUTCOME_UNKNOWN` (`retryable: false`)
	 * when a mutation's answer was lost.
	 */
	async call<T = unknown>(
		name: string,
		args: Record<string, unknown> = {},
		options: BrowserCallOptions = {}
	): Promise<CommandResult<T>> {
		if (isAtomicBatchCall(name, args) && this.isConnected()) {
			if (!(await this.checkAtomicBatchSupport())) {
				const cmds = Array.isArray(args.commands) ? (args.commands as BatchCommand[]) : [];
				return callResult<T>(atomicBatchUnsupportedToolResult(cmds, new Date().toISOString()));
			}
		}
		// Read before sending, so a later tool list cannot change how this call's failure reads.
		const readOnly = isReadOnlyTool(this.tools.find((tool) => tool.name === name));
		const meta = {
			...options.meta,
			...(options.idempotencyKey !== undefined && {
				[AFD_IDEMPOTENCY_KEY_META_KEY]: options.idempotencyKey,
			}),
		};
		try {
			const result = await this.request<McpToolCallResult>(
				'tools/call',
				{ name, arguments: args, ...(Object.keys(meta).length > 0 && { _meta: meta }) },
				options
			);
			return callResult<T>(result);
		} catch (error) {
			return callFailure<T>(error, readOnly);
		}
	}

	/** Run commands through `afd-batch`. Never rejects; a lost answer is `OUTCOME_UNKNOWN`. */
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
			const result = await this.request<McpToolCallResult>(
				'tools/call',
				{ name: 'afd-batch', arguments: { commands, options } },
				{ timeout: this.withMargin(options?.timeout) }
			);
			return batchResult<T>(result, commands, startedAt);
		} catch (error) {
			return batchFailure<T>(error, commands, startedAt);
		}
	}

	/** Run a pipeline through `afd-pipe`. Never rejects; a lost answer is `OUTCOME_UNKNOWN`. */
	async pipe<T = unknown>(
		stepsOrRequest: PipelineStep[] | PipelineRequest,
		options?: PipelineOptions
	): Promise<PipelineResult<T>> {
		const request: PipelineRequest = Array.isArray(stepsOrRequest)
			? { steps: stepsOrRequest, options }
			: stepsOrRequest;
		try {
			const result = await this.request<McpToolCallResult>(
				'tools/call',
				{ name: 'afd-pipe', arguments: request as unknown as Record<string, unknown> },
				{ timeout: this.withMargin(request.options?.timeoutMs) }
			);
			return pipeResult<T>(result, request);
		} catch (error) {
			return pipeFailure<T>(error, request);
		}
	}

	/** A request timeout that outlasts a server-side deadline by the margin. */
	private withMargin(serverDeadlineMs: number | undefined): number {
		if (
			typeof serverDeadlineMs !== 'number' ||
			!Number.isFinite(serverDeadlineMs) ||
			serverDeadlineMs < 0
		) {
			return this.timeout;
		}
		return Math.max(this.timeout, serverDeadlineMs + SERVER_DEADLINE_MARGIN_MS);
	}

	/**
	 * Send one request; throws what `McpClient.request()` throws, so the outcome rules read it the
	 * same way.
	 */
	private async request<R>(
		method: string,
		params: Record<string, unknown> | undefined,
		options: { timeout?: number; signal?: AbortSignal | undefined }
	): Promise<R> {
		const transport = this.transport;
		if (!transport?.isConnected()) throw new NotConnectedError();
		const timeoutMs = options.timeout ?? this.timeout;
		const controller = new AbortController();
		const timer = setTimeout(
			() => controller.abort(new RequestTimeoutError(method, timeoutMs)),
			clampTimerDelay(timeoutMs)
		);
		const onAbort = () => controller.abort(new RequestTimeoutError(method, timeoutMs));
		options.signal?.addEventListener('abort', onAbort, { once: true });
		try {
			if (options.signal?.aborted) onAbort();
			const response = await transport.send(createMcpRequest(method, params), controller.signal);
			if (response.error) throw new JsonRpcResponseError(response.error);
			return response.result as R;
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
			clearTimeout(timer);
			options.signal?.removeEventListener('abort', onAbort);
		}
	}
}
