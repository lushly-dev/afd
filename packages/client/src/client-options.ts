/**
 * @fileoverview Options for `McpClient` requests and streams
 */

import type { StreamOptions } from '@lushly-dev/afd-core';
import type { TaskInfo } from './types.js';

/** Options for a single `request()` or `callTool()`. */
export interface RequestOptions {
	/** Request timeout in milliseconds. Default: the client's `timeout`. */
	timeout?: number;
	/** Cancel this request and signal in-process execution to stop. */
	signal?: AbortSignal;
	/** Called when a task started by `callTool()` / `call()` changes status or `statusMessage`. */
	onTaskProgress?: (task: TaskInfo) => void;
	/**
	 * The call's idempotency key (`spec/idempotency.md`, K1), sent in
	 * `_meta["dev.afd/idempotencyKey"]` on `tools/call`. A server with the idempotency step answers
	 * a repeat of a `keyed` command with the same key and input from its store. Send the same key
	 * when you repeat a call whose outcome you do not know.
	 */
	idempotencyKey?: string;
	/**
	 * Other `_meta` values for `tools/call`, keyed by `_meta` key, such as a scenario step's
	 * `meta`. `idempotencyKey`, when given, wins over a `dev.afd/idempotencyKey` entry here.
	 */
	meta?: Record<string, unknown>;
}

/** Options for `stream()` and `streamWithCallbacks()`. */
export interface ClientStreamOptions extends StreamOptions {
	/**
	 * `_meta` values for the stream, keyed by `_meta` key, such as a declared context field or
	 * `dev.afd/outputBudget`. Over HTTP they are sent as the body's `_meta` member;
	 * `transport: 'direct'` does not take them. `dev.afd/context` names the active context for this
	 * one stream when it runs without an MCP session, as on the default `streamable-http`
	 * transport. On `sse` and `http` the stream always carries the session, so the server ignores
	 * the key and uses the session's context, if one was entered (`spec/contexts.md`, #4184).
	 */
	meta?: Record<string, unknown>;
	/**
	 * Commands whose confirmation the caller gives up front, sent as the `Afd-Confirm` header. The
	 * HTTP routes cannot ask for a confirmation, so a stream of a command with `confirmPrompt` fails
	 * with `CONFIRMATION_REQUIRED` unless its name is here.
	 */
	confirm?: readonly string[];
}
