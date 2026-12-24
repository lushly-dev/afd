/**
 * @fileoverview In-process MCP transport over a `DirectRegistry`.
 *
 * `DirectTransport` answers the MCP methods `McpClient` sends (`initialize`, `tools/list`,
 * `tools/call`) from a registry in the same process. `McpClient` uses it for
 * `transport: 'direct'`, so a client can switch between a remote AFD server and an in-process
 * registry without changing its calls.
 */

import type { McpRequest, McpResponse, McpTool } from '@lushly-dev/afd-core';
import {
	AFD_IDEMPOTENCY_KEY_META_KEY,
	type BatchRequest,
	type CommandContext,
	type CommandExecutor,
	executePipeline,
	executionFailure,
	isPipelineResult,
	type PipelineRequest,
	truncateName,
} from '@lushly-dev/afd-core';
import { executeOrdinaryBatch } from '@lushly-dev/afd-core/internal/bare-batch';
import type { DirectRegistry } from './direct-types.js';
import { raceWithAbort } from './request-abort.js';
import type { Transport } from './transport.js';
import { unknownToolFailure } from './unknown-tool.js';

/** Tool call parameters from the MCP protocol. */
interface ToolCallParams {
	name: string;
	arguments?: Record<string, unknown>;
	_meta?: Record<string, unknown>;
}

function isToolCallParams(value: unknown): value is ToolCallParams {
	return (
		typeof value === 'object' &&
		value !== null &&
		'name' in value &&
		typeof value.name === 'string' &&
		(!('arguments' in value) ||
			value.arguments === undefined ||
			(typeof value.arguments === 'object' && value.arguments !== null))
	);
}

/**
 * Direct transport for in-process command execution.
 *
 * This transport calls the command registry directly, bypassing
 * all MCP protocol overhead. It provides:
 *
 * - **In process**: calls the registry directly without a network round trip
 * - **No network**: Results are serialized into MCP tool content, but never leave the process
 * - **Same API**: Compatible with Transport interface for drop-in use
 *
 * `tools/call` always answers with a `CommandResult` in the tool content: an unknown name gives
 * an `UNKNOWN_TOOL` failure with a suggestion, and a registry that throws gives a
 * `COMMAND_EXECUTION_ERROR` failure (without the exception text). `afd-batch` and `afd-pipe`
 * run through core's `executeBatch()` and `executePipeline()` unless the registry defines
 * commands with those names or routes them (a registry with a tool surface).
 *
 * `tools/list` answers with the registry's `listTools()` when it has a tool surface, so the list
 * matches what an AFD server with the same commands and strategy offers, and one tool per command
 * otherwise.
 */
export class DirectTransport implements Transport {
	private connected = false;
	private messageHandler: ((response: McpResponse) => void) | null = null;
	private errorHandler: ((error: Error) => void) | null = null;
	private closeHandler: (() => void) | null = null;
	private requestIdCounter = 0;
	private activeControllers = new Set<AbortController>();

	constructor(private readonly registry: DirectRegistry) {
		// Its tools/list and name check would answer an app before the grant check.
		if ((registry as { interface?: unknown }).interface === 'apps') {
			throw new TypeError('An app-call registry is called through its own execute');
		}
	}

	/**
	 * Connect (no-op for direct transport, always succeeds immediately).
	 */
	async connect(signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		this.connected = true;
	}

	/**
	 * Disconnect (marks as disconnected).
	 */
	disconnect(): void {
		this.connected = false;
		for (const controller of this.activeControllers) {
			controller.abort(new Error('Transport disconnected'));
		}
		this.activeControllers.clear();
		if (this.closeHandler) {
			this.closeHandler();
		}
	}

	/**
	 * Send a request by executing the command directly.
	 */
	async send(request: McpRequest, callerSignal?: AbortSignal): Promise<McpResponse> {
		const controller = new AbortController();
		const signal = callerSignal
			? AbortSignal.any([callerSignal, controller.signal])
			: controller.signal;
		this.activeControllers.add(controller);
		const requestId = request.id ?? ++this.requestIdCounter;
		try {
			return await raceWithAbort(signal, () => this.dispatch(requestId, request, signal));
		} catch (error) {
			if (signal.aborted) throw signal.reason;
			// Only registry listing and lookup reach here; command execution failures are results.
			this.errorHandler?.(error instanceof Error ? error : new Error(String(error)));
			return {
				jsonrpc: '2.0',
				id: requestId,
				error: { code: -32603, message: 'The direct registry failed to handle the request' },
			};
		} finally {
			this.activeControllers.delete(controller);
		}
	}

	private async dispatch(
		requestId: string | number,
		request: McpRequest,
		signal: AbortSignal
	): Promise<McpResponse> {
		if (request.method === 'initialize') {
			return this.handleInitialize(requestId);
		}
		if (request.method === 'tools/list') {
			return this.handleToolsList(requestId);
		}
		if (request.method === 'tools/call') {
			if (!isToolCallParams(request.params)) {
				return {
					jsonrpc: '2.0',
					id: requestId,
					error: {
						code: -32602,
						message: 'tools/call requires a string name and an optional arguments object',
					},
				};
			}
			return this.handleToolCall(requestId, request.params, signal);
		}

		return {
			jsonrpc: '2.0',
			id: requestId,
			error: {
				code: -32601,
				message: `Method not found: ${truncateName(request.method)}`,
			},
		};
	}

	/**
	 * Check if connected.
	 */
	isConnected(): boolean {
		return this.connected;
	}

	/**
	 * Set message handler (called after each response).
	 */
	onMessage(handler: (response: McpResponse) => void): void {
		this.messageHandler = handler;
	}

	/**
	 * Set error handler, called with the exception when the registry throws.
	 */
	onError(handler: (error: Error) => void): void {
		this.errorHandler = handler;
	}

	/**
	 * Set close handler.
	 */
	onClose(handler: () => void): void {
		this.closeHandler = handler;
	}

	private handleInitialize(requestId: string | number): McpResponse {
		return {
			jsonrpc: '2.0',
			id: requestId,
			result: {
				protocolVersion: '2024-11-05',
				capabilities: {
					tools: { listChanged: false },
				},
				serverInfo: {
					name: 'direct-transport',
					version: '1.0.0',
				},
			},
		};
	}

	private handleToolsList(requestId: string | number): McpResponse {
		return { jsonrpc: '2.0', id: requestId, result: { tools: this.listTools() } };
	}

	/**
	 * The registry's MCP tool list when it has a tool surface (`listTools`, which
	 * `createDirectRegistry()` throws a `TypeError` from without one), so `tools/list` names the
	 * meta-tools and grouped tools `tools/call` routes; otherwise one tool per command.
	 */
	private listTools(): McpTool[] {
		if (this.registry.listTools) {
			try {
				return this.registry.listTools();
			} catch (error) {
				if (!(error instanceof TypeError)) throw error;
			}
		}
		return this.registry.listCommands().map((cmd) => {
			const {
				name,
				title,
				description,
				inputSchema,
				confirmPrompt: _confirmPrompt,
				tags: _tags,
				...rawMeta
			} = cmd;
			const metadata = Object.fromEntries(
				Object.entries(rawMeta).filter(([, value]) => value !== undefined)
			);
			return {
				name,
				...(title !== undefined ? { title } : {}),
				description,
				// Validating registries advertise object input schemas; legacy registries may omit one.
				inputSchema: (inputSchema ?? { type: 'object', properties: {} }) as McpTool['inputSchema'],
				...(Object.keys(metadata).length > 0 ? { _meta: metadata } : {}),
			};
		});
	}

	private async handleToolCall(
		requestId: string | number,
		params: ToolCallParams,
		signal: AbortSignal
	): Promise<McpResponse> {
		// The call's idempotency key, as a server reads it from `_meta` (spec/idempotency.md, K1); the
		// registry validates it. A batch or pipeline derives its items' keys from it (K4).
		const key = params._meta?.[AFD_IDEMPOTENCY_KEY_META_KEY];
		const base = key === undefined || key === null ? {} : { idempotencyKey: key as string };
		const { payload, isError } = await this.runTool(
			params.name,
			params.arguments ?? {},
			signal,
			base
		);
		const response: McpResponse = {
			jsonrpc: '2.0',
			id: requestId,
			result: {
				content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
				isError,
			},
		};
		if (!signal.aborted) this.messageHandler?.(response);
		return response;
	}

	/** Run a tool the way the AFD server's tool router does: its content and error flag. */
	private async runTool(
		name: string,
		args: Record<string, unknown>,
		signal: AbortSignal,
		base: CommandContext = {}
	): Promise<{ payload: unknown; isError: boolean }> {
		const execute: CommandExecutor = async (command, input, context) => {
			try {
				const executionSignal =
					context.signal instanceof AbortSignal
						? AbortSignal.any([signal, context.signal])
						: signal;
				executionSignal.throwIfAborted();
				return await this.registry.execute(command, input, { ...context, signal: executionSignal });
			} catch (error) {
				if (!signal.aborted) {
					this.errorHandler?.(error instanceof Error ? error : new Error(String(error)));
				}
				return executionFailure(error);
			}
		};

		if (this.registry.hasCommand(name)) {
			const result = await execute(name, args, { ...base, signal });
			const isError =
				name === 'afd-pipe' && isPipelineResult(result)
					? result.steps.some((step) => step.status === 'failure')
					: !result.success;
			return { payload: result, isError };
		}
		if (name === 'afd-batch') {
			// SAFETY: executeOrdinaryBatch validates the whole envelope with isBatchRequest() before running
			// and refuses options.atomic: true (no up-front validator on a bare registry without a tool surface).
			const batch = await executeOrdinaryBatch(args as unknown as BatchRequest, execute, {
				...base,
				signal,
			});
			return { payload: batch, isError: !batch.success };
		}
		if (name === 'afd-pipe') {
			// SAFETY: executePipeline validates the whole envelope before running any step.
			const pipeline = await executePipeline(args as unknown as PipelineRequest, execute, {
				...base,
				signal,
			});
			return {
				payload: pipeline,
				isError: pipeline.steps.some((step) => step.status === 'failure'),
			};
		}
		return { payload: unknownToolFailure(name, this.registry.listCommandNames()), isError: true };
	}
}
