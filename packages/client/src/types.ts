/**
 * @fileoverview Client configuration and event types
 */

import type {
	McpInitializeResult,
	McpResponse,
	McpServerCapabilities,
	McpTool,
	McpToolCallResult,
} from '@lushly-dev/afd-core';
import type { DirectRegistry } from './direct-types.js';

/**
 * Transport names that appear in AFD configuration. `McpClient` accepts only
 * {@link McpTransportType}; `websocket` and `stdio` are not implemented.
 */
export type TransportType = 'streamable-http' | 'sse' | 'http' | 'websocket' | 'stdio' | 'direct';

/**
 * Transports `McpClient` supports:
 *
 * - `'streamable-http'`: MCP Streamable HTTP, such as an AFD server's `/mcp` or any official MCP
 *   SDK server. Speaks MCP 2026-07-28 when the server offers it, else the 2025 handshake.
 * - `'sse'`: deprecated, an AFD server's `/sse` stream plus `POST /message`
 * - `'http'`: deprecated, `POST /message` request/response against an AFD server
 * - `'direct'`: an in-process `DirectRegistry` (set `registry`), no network
 */
export type McpTransportType = 'streamable-http' | 'sse' | 'http' | 'direct';

/**
 * How the `streamable-http` transport negotiates the MCP revision:
 *
 * - `'auto'` (default): probe `server/discover`; use 2026-07-28 when offered, else `initialize`
 * - `'legacy'`: always use the 2025 `initialize` handshake
 * - `'modern'`: require 2026-07-28 and fail otherwise
 */
export type ProtocolMode = 'auto' | 'legacy' | 'modern';

/** A form elicitation a server asks the user to answer (MCP `elicitation/create`). */
export interface ElicitationRequest {
	/** The question to show. */
	message: string;
	/** JSON Schema of the form: a flat object of primitive properties. */
	requestedSchema: Record<string, unknown>;
}

/** The user's answer: `accept` with the form content, `decline` (an explicit no) or `cancel`. */
export interface ElicitationResponse {
	action: 'accept' | 'decline' | 'cancel';
	content?: Record<string, string | number | boolean | string[]>;
}

/** Answers a server's elicitation, such as a confirmation of a destructive command. */
export type ElicitationHandler = (request: ElicitationRequest) => Promise<ElicitationResponse>;

/** MCP Task lifecycle status (MCP 2026-07-28 Tasks extension, SEP-2663). */
export type TaskStatus = 'working' | 'input_required' | 'completed' | 'failed' | 'cancelled';

/** One input request a task asks the caller to answer while `status` is `'input_required'`. */
export interface TaskInputRequest {
	method: string;
	params?: Record<string, unknown>;
}

/** Summary of an MCP task returned by `tools/call` (`resultType: 'task'`) or progress updates. */
export interface TaskInfo {
	taskId: string;
	status: TaskStatus;
	statusMessage?: string;
	createdAt: string;
	lastUpdatedAt: string;
	ttlMs: number;
	pollIntervalMs?: number;
}

/** Detailed MCP task state returned by `tasks/get`. */
export interface DetailedTask extends TaskInfo {
	result?: McpToolCallResult;
	error?: { code: number; message: string; data?: unknown };
	inputRequests?: Record<string, TaskInputRequest>;
}

/** What {@link McpAuthProvider.onUnauthorized} is told about a 401 answer. */
export interface McpUnauthorizedContext {
	/** The 401 response: its `WWW-Authenticate` header names the resource metadata and scope. */
	response: Response;
	/** The client's MCP endpoint URL, also for a refused `/stream` request. */
	serverUrl: URL;
	/** The `fetch` the client sends with, for the provider's own auth requests. */
	fetchFn: (url: string | URL, init?: RequestInit) => Promise<Response>;
}

/**
 * A bearer-token source for {@link McpClientConfig.authProvider}. It has the shape of the MCP SDK's
 * `AuthProvider`, so an SDK provider can be passed as is.
 */
export interface McpAuthProvider {
	/** The current bearer token, or `undefined` for none. Called before every request. */
	token(): Promise<string | undefined>;
	/** Refresh credentials after a 401; the client then retries the request once. */
	onUnauthorized?(context: McpUnauthorizedContext): Promise<void>;
}

/**
 * Client configuration options.
 */
export interface McpClientConfig {
	/**
	 * Server URL to connect to. Required unless `transport` is `'direct'`.
	 * For Streamable HTTP: http://localhost:3100/mcp
	 * For SSE (deprecated): http://localhost:3100/sse
	 * For HTTP (deprecated): http://localhost:3100/message
	 */
	url?: string;

	/**
	 * Server endpoint (alias for url).
	 * Preferred for browser SDK usage.
	 * @example 'http://localhost:3100/message'
	 */
	endpoint?: string;

	/**
	 * Transport type to use. Default: `'sse'` for a URL ending in `/sse`, otherwise
	 * `'streamable-http'`.
	 */
	transport?: McpTransportType;

	/**
	 * Protocol negotiation of the `streamable-http` transport; ignored by the others.
	 * @default 'auto'
	 */
	protocolMode?: ProtocolMode;

	/**
	 * Answers servers' form elicitations, such as an AFD server's confirmation of a command with
	 * `confirmPrompt` (`streamable-http` transport only). With a handler the client declares form
	 * elicitation and the SDK retries the call with the answer. Without one, a server's
	 * `input_required` result becomes an `INPUT_REQUIRED` failure whose `data.inputRequests` holds
	 * what it asked.
	 */
	onElicitation?: ElicitationHandler;

	/**
	 * Declare the MCP Tasks extension (`io.modelcontextprotocol/tasks`) on `streamable-http`
	 * requests and poll returned tasks to completion (`spec/tasks.md`).
	 * @default false
	 */
	tasks?: boolean;

	/**
	 * Registry for `transport: 'direct'`, such as `createDirectRegistry(commands)` from
	 * `@lushly-dev/afd-server`. Required with that transport and ignored otherwise.
	 */
	registry?: DirectRegistry;

	/**
	 * Client name for identification.
	 * @default '@lushly-dev/afd-client'
	 */
	clientName?: string;

	/**
	 * Client version.
	 * @default '0.1.0'
	 */
	clientVersion?: string;

	/**
	 * Request timeout in milliseconds.
	 * Values above 2,147,483,647 ms count as that maximum.
	 * @default 30000
	 */
	timeout?: number;

	/**
	 * Reconnect automatically when the connection is lost. The SSE transport notices a closed
	 * event stream; the HTTP transport, which has no persistent connection, reports the
	 * connection as lost after 3 consecutive requests get no HTTP response.
	 * @default true
	 */
	autoReconnect?: boolean;

	/**
	 * Fetch the tools list (`tools/list`) when connecting and reconnecting. `false` skips that
	 * request, for a one-shot caller that only makes one call: `getTools()` then stays empty until
	 * `refreshTools()` or `listTools()` is called. Without the list the client knows no tool is
	 * read-only, so a call whose outcome is unknown always returns `OUTCOME_UNKNOWN`.
	 * @default true
	 */
	refreshToolsOnConnect?: boolean;

	/**
	 * Maximum reconnection attempts.
	 * @default 5
	 */
	maxReconnectAttempts?: number;

	/**
	 * Base delay between reconnection attempts in ms. The delay doubles with each attempt, gets
	 * up to 100 ms of random jitter, and is capped at `maxReconnectDelay`.
	 * @default 1000
	 */
	reconnectDelay?: number;

	/**
	 * Upper bound for the delay between reconnection attempts in ms.
	 * @default 30000
	 */
	maxReconnectDelay?: number;

	/**
	 * Largest server-sent event `stream()` accepts, in characters. A bigger event ends the
	 * stream with a `STREAM_EVENT_TOO_LARGE` error chunk instead of buffering without bound.
	 * @default 1048576 (1 MiB)
	 */
	maxStreamEventSize?: number;

	/**
	 * Custom headers to include in requests.
	 */
	headers?: Record<string, string>;

	/**
	 * Supplies the bearer token for `streamable-http` requests and `stream()`. The client asks for
	 * the token before every request, so a refreshed token takes effect without rebuilding the
	 * client. When the server answers 401, the client awaits `onUnauthorized` (if given) and retries
	 * the request once; a second 401 fails it with `HTTP_401`. A non-empty token replaces an
	 * `Authorization` entry in `headers`. The token also goes to the sibling `/stream/<command>`
	 * route, which an AFD server guards with the same token. Accepted only with the
	 * `streamable-http` transport.
	 */
	authProvider?: McpAuthProvider;

	/**
	 * The `fetch` every `streamable-http` request and every HTTP `stream()` goes through (with any
	 * transport but `direct`), such as one that adds headers, logs, or limits how much of a
	 * response it reads. Default: the global `fetch`. The `sse` and `http` transports' own requests
	 * do not use it.
	 */
	fetch?: typeof fetch;

	/**
	 * Enable debug logging.
	 * @default false
	 */
	debug?: boolean;
}

/**
 * Connection state.
 */
export type ConnectionState =
	| 'disconnected'
	| 'connecting'
	| 'connected'
	| 'reconnecting'
	| 'error';

/**
 * Client events.
 */
export interface McpClientEvents {
	/** Emitted when connection state changes */
	stateChange: (state: ConnectionState) => void;

	/** Emitted when connected, initialized and the tools list is loaded (or failed to load) */
	connected: (result: McpInitializeResult) => void;

	/** Emitted when disconnected */
	disconnected: (reason?: string) => void;

	/** Emitted when a reconnection attempt starts */
	reconnecting: (attempt: number, maxAttempts: number) => void;

	/**
	 * Emitted on error: a failed `connect()`, a transport error on an established connection, or
	 * once when every reconnection attempt has failed (not for each failed attempt)
	 */
	error: (error: Error) => void;

	/** Emitted when a message is received */
	message: (response: McpResponse) => void;

	/** Emitted when tools list changes */
	toolsChanged: (tools: McpTool[]) => void;
}

/**
 * Pending request tracking.
 */
export interface PendingRequest {
	controller: AbortController;
	timeout: ReturnType<typeof setTimeout>;
	method: string;
}

/**
 * Client status information.
 */
export interface ClientStatus {
	state: ConnectionState;
	url: string | null;
	serverInfo: McpInitializeResult['serverInfo'] | null;
	capabilities: McpServerCapabilities | null;
	connectedAt: Date | null;
	reconnectAttempts: number;
	pendingRequests: number;
}
