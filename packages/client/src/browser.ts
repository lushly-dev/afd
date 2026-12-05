/**
 * @fileoverview Browser-safe entry point: `@lushly-dev/afd-client/browser`
 *
 * `BrowserMcpClient` runs AFD commands (`call`, `batch`, `pipe`) over MCP Streamable HTTP for a
 * browser, web worker or webview, with `McpClient`'s rules for reading results and lost answers
 * (#1752). It loads none of `McpClient`, the deprecated `sse` and `http` transports, the
 * in-process `direct` transport or this package's `eventsource` dependency.
 *
 * `entry-points.test.ts` bundles this entry with esbuild for the browser to enforce that and a
 * size budget.
 *
 * @packageDocumentation
 */

export type {
	BatchCommand,
	BatchOptions,
	BatchResult,
	CommandError,
	CommandResult,
	McpTool,
	PipelineOptions,
	PipelineRequest,
	PipelineResult,
	PipelineStep,
	ServerContract,
} from '@lushly-dev/afd-core';
export {
	type BrowserCallOptions,
	BrowserMcpClient,
	type BrowserMcpClientOptions,
} from './browser-client.js';
export type { ElicitationHandler, ElicitationRequest, ElicitationResponse } from './types.js';
