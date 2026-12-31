/**
 * @fileoverview A request's scope view on its command context (`spec/authorization.md`, M6).
 *
 * The HTTP layer of a server with MCP authorization binds each admitted request's view
 * (`mcp-auth-view.ts`) in the context's host state (`host-state.ts`), so every copy the router, the
 * engine and the meta-tools make carries it, and a nested call that passes its context on is
 * decided too. Tool arguments and `createContext` values are JSON and string keys, so they cannot
 * carry one. This module loads only `host-state.ts`, which loads nothing, so the engine and
 * router, which `/direct` also bundles, read a view without bringing the authorization layer:
 * nothing binds one in process.
 */

import type { CommandContext, CommandError } from '@lushly-dev/afd-core';
import { hostState, withHostState } from './host-state.js';
import type { Credentials } from './mcp-auth-rules.js';
import type { RequestDecision } from './mcp-auth-scopes.js';
import type { AnyZodCommandDefinition } from './schema.js';
import type { McpServerOptions } from './server-types.js';

/** What one request may do: its credentials, the commands that exist for it, its decisions. */
export interface ScopeView {
	readonly credentials: Credentials;
	/** Whether the listings are filtered by scope (`filterToolsByScope`). */
	readonly filtered: boolean;
	/** Whether a registered command exists for this caller (M6, "Hidden commands"). */
	known(name: string): boolean;
	/** Whether this caller is shown a command on the listings and in suggestions. */
	shown(name: string): boolean;
	/** The decision on a `tools/call` of `tool` with `args`, over every call it names. */
	decideCall(tool: string, args: unknown): RequestDecision;
	/** The decision on calls of these commands, as `afd-call` and `afd-batch` name them. */
	decideCommands(calls: readonly { command: string; input: unknown }[]): RequestDecision;
	/** The decision on a request that names no command: the required scopes. */
	decideRequest(): RequestDecision;
	/** The decision on one command about to run, on its validated input (resolver only). */
	decideExecution(command: string, input: unknown): RequestDecision;
	/** The decision on reading or updating a task that runs `command` (`tasks/get`, `tasks/update`). */
	decideTask(command: string): RequestDecision;
	/**
	 * The input-specific decision on a gated task's creation, a `tasks/get` that would carry
	 * `inputRequests` or a stored approval refusal, and a `tasks/update` carrying a response under
	 * the outstanding key (`spec/tasks.md`, "Asking a person in a task"): requires the command's
	 * `scopes`, or under a resolver `resolve` returning `'allowed'` (`'defer'` counts as a failure).
	 */
	decideTaskInput(command: string, input: unknown): RequestDecision;
	/**
	 * Decide `known` and `shown` now if no question has yet: a task the request creates does so
	 * before it starts, so its runner never asks the resolver after the request is answered.
	 */
	settle(): void;
	/** The `INSUFFICIENT_SCOPE` failure naming `missing`. */
	insufficientScope(missing: readonly string[]): CommandError;
}

/** `context` carrying `view`, or `context` itself without one. */
export function bindScopeView<T extends CommandContext>(
	context: T,
	view: ScopeView | undefined
): T {
	return view ? withHostState(context, { scopeView: view }) : context;
}

/** The scope view bound to `context`, if any. */
export function scopeViewOf(context: CommandContext | undefined): ScopeView | undefined {
	return hostState(context).scopeView;
}

/** `items` that exist for the caller of `context` (all of them without a view). */
export function knownOnly<T extends { name: string }>(items: T[], context?: CommandContext): T[] {
	const view = scopeViewOf(context);
	return view ? items.filter((item) => view.known(item.name)) : items;
}

/** A fresh listing, shared by discovery and suggestions. Never use it for command lookup. */
export function listedCommands(
	items: AnyZodCommandDefinition[],
	context?: CommandContext,
	isCommandListed?: McpServerOptions['isCommandListed']
): AnyZodCommandDefinition[] {
	const view = scopeViewOf(context);
	if (!view && !isCommandListed) return items;
	const shown = items.filter((item) => {
		if (view && !view.shown(item.name)) return false;
		if (!isCommandListed) return true;
		try {
			return isCommandListed(item, context ?? {}) === true;
		} catch {
			return false;
		}
	});
	// Reuse this listing's decisions even if a prerequisite occurs in several commands.
	// Scope filtering alone preserves M6's distinction between known and shown.
	const names = isCommandListed && new Set(shown.map((item) => item.name));
	const include = (name: string) => (names ? names.has(name) : (view?.known(name) ?? true));
	return shown.map((item) =>
		item.requires?.some((name) => !include(name))
			? { ...item, requires: item.requires.filter(include) }
			: item
	);
}
