/**
 * @fileoverview @lushly-dev/afd-client - MCP client library for Agent-First Development
 *
 * This package provides clients for AFD command servers:
 *
 * - **McpClient**: Client for AFD MCP servers (`createMcpServer()`), with connection management
 * - **Transports**: MCP Streamable HTTP (default; MCP 2026-07-28 and 2025), the deprecated SSE
 *   and HTTP transports of AFD's `/sse` lane, and direct for an in-process registry
 * - **DirectClient**: Zero-overhead in-process command execution
 * - **Type-safe**: Full TypeScript support with CommandResult integration
 * - **Handoff Support**: Protocol handlers for streaming connections
 *
 * The `streamable-http` transport talks to an AFD server's `/mcp` endpoint and to any server
 * built on an official MCP SDK.
 *
 * @packageDocumentation
 */

// Re-export core types that are commonly used with client
export type {
	CommandMiddleware,
	CommandResult,
	McpRequest,
	McpResponse,
	McpTool,
	McpToolCallParams,
	McpToolCallResult,
	ServerContract,
	ServerContractProfile,
} from '@lushly-dev/afd-core';
export {
	type BrowserCallOptions,
	BrowserMcpClient,
	type BrowserMcpClientOptions,
} from './browser-client.js';
export {
	type ClientStreamOptions,
	createClient,
	McpClient,
	type RequestOptions,
	SERVER_DEADLINE_MARGIN_MS,
} from './client.js';
export {
	HttpStatusError,
	JsonRpcResponseError,
	NotConnectedError,
	RequestTimeoutError,
	SESSION_LIMIT_REACHED,
	SessionLimitError,
} from './client-errors.js';
export {
	type CommandDefinition,
	type CommandParameter,
	createDirectClient,
	type DirectApprovalHook,
	type DirectApprovalRequest,
	type DirectCallContext,
	DirectClient,
	type DirectClientOptions,
	type DirectCommandSummary,
	type DirectExecuteOptions,
	type DirectListToolsOptions,
	type DirectRegistry,
	DirectTransport,
	type EmptyResultState,
	type ErrorResultState,
	isUnknownToolError,
	type LoadingResultState,
	loadingResultState,
	type NormalizedResultState,
	type NormalizeResultOptions,
	normalizeResultState,
	type OutputBudgetAsk,
	type ReadyResultState,
	type ResultEnvelopeFields,
	type ResultStateStatus,
	type SettledResultState,
	type UnknownToolError,
	type UnknownToolFailureResult,
} from './direct.js';
// Built-in protocol handlers
export { builtinHandlers, sseHandler, websocketHandler } from './handlers.js';
// Handoff protocol handlers and utilities
export {
	// Helper functions
	buildAuthenticatedEndpoint,
	clearProtocolHandlers,
	// Connection utilities
	connectHandoff,
	createReconnectingHandoff,
	getHandoffTTL,
	getProtocolHandler,
	type HandoffCommandClient,
	type HandoffConnection,
	type HandoffConnectionOptions,
	type HandoffConnectionState,
	type HandoffCredentials,
	type HandoffMetadata,
	type HandoffProtocol,
	// Types
	type HandoffResult,
	hasProtocolHandler,
	// Type guards (re-exported from core)
	isHandoff,
	isHandoffExpired,
	isHandoffProtocol,
	listProtocolHandlers,
	type ProtocolHandler,
	parseHandoffEndpoint,
	type ReconnectingHandoffConnection,
	type ReconnectionOptions,
	// Protocol handler registry
	registerProtocolHandler,
	unregisterProtocolHandler,
} from './handoff.js';
export {
	MODERN_PROTOCOL_VERSION,
	StreamableHttpTransport,
	type StreamableHttpTransportOptions,
} from './streamable-http-transport.js';
export { createTransport, HttpTransport, SseTransport, type Transport } from './transport.js';
export type {
	ClientStatus,
	ConnectionState,
	DetailedTask,
	ElicitationHandler,
	ElicitationRequest,
	ElicitationResponse,
	McpAuthProvider,
	McpClientConfig,
	McpClientEvents,
	McpTransportType,
	McpUnauthorizedContext,
	PendingRequest,
	ProtocolMode,
	TaskInfo,
	TaskInputRequest,
	TaskStatus,
	TransportType,
} from './types.js';
