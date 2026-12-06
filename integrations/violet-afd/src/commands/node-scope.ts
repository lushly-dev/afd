/**
 * Node-bound call scope enforcement (Hosted Violet phase B2, #3631).
 *
 * When `CommandContext.scope.node` is set, the caller's API key is bound to that node and its
 * descendants:
 * - Any explicit node reference outside that subtree fails with the exact same `NODE_NOT_FOUND`
 *   answer as a node that does not exist, so the shape of the tree never leaks.
 * - An omitted node input defaults to the key's bound node, never the whole tree.
 * - Records tied to a node (webhooks, deliveries, history events) are reachable only when their
 *   node is inside the bound subtree.
 * - Value sources on ancestors may be named by id; value sources in other branches (copies or
 *   includes created by an unbound/root key) resolve their values as normal, while their source
 *   node id is withheld and marked `outsideScope: true`.
 */

import {
	type AnalysisScope,
	NodeNotFoundError,
	type ResolvedBoundScope,
	boundRootOrInput,
	formatPathForScope,
	isVisibleSource,
	isWebhookInScope,
	redactNodeForScope,
	resolveBoundSubtree,
	sanitizeResolutionError,
} from '@lushly-dev/violet-core/analysis';
import { TokenDomainError } from '@lushly-dev/violet-core/engine';
import { type CommandResult, ErrorCodes, failure } from '../types/command-result.js';
import { type CallScope, scopesAllow } from './call-scope.js';
import type { CommandContext } from './registry.js';

export type { ResolvedBoundScope };
export {
	boundRootOrInput,
	formatPathForScope,
	isVisibleSource,
	isWebhookInScope,
	redactNodeForScope,
	sanitizeResolutionError,
};

/**
 * How a command declares its node-scope enforcement for bound keys.
 *
 * Every non-root command must declare `nodeScope`; the registry fails closed for any bound caller
 * on a command without one so a newly added command cannot leak across branches.
 */
export interface CommandNodeScope {
	/**
	 * - `'subtree'`: registry verifies every node id from `refs` is in the bound subtree.
	 * - `'custom'`: registry verifies `refs` (if given), and the handler enforces extra rules
	 *   (defaulting omitted inputs, webhook filtering, `violet-import-tree` files, `violet-specimen-set` root check).
	 * - `'deny-bound'`: refused to any bound key with `INSUFFICIENT_SCOPE` (host/system commands).
	 */
	mode: 'subtree' | 'custom' | 'deny-bound';
	/** Explicit node ids referenced in the validated input that must lie inside the bound subtree. */
	refs?: (input: Record<string, unknown>) => readonly string[];
	/** Allow deleted nodes inside the bound branch for `refs` (e.g. `violet-audit-list` on a removed node). */
	allowDeletedRefs?: (input: Record<string, unknown>) => boolean;
}

/**
 * Resolve the bound key's reachable subtree and ancestor set, or null when the caller is unbound.
 * Reuses `context.boundScope` when the registry already resolved it for this call.
 */
export async function resolveBoundScope(
	context: CommandContext,
): Promise<ResolvedBoundScope | null> {
	const boundRoot = context.scope?.node;
	if (!boundRoot) return null;
	if (context.boundScope && context.boundScope.rootId === boundRoot) {
		return context.boundScope;
	}
	return resolveBoundSubtree(context.db, boundRoot);
}

/**
 * The store, resolution cache and bound branch a violet-core function takes. Read property by
 * property, not spread, so a host whose context defines them as getters still passes them.
 */
export function coreScope(
	context: CommandContext,
	bound: ResolvedBoundScope | null,
): AnalysisScope {
	return { db: context.db, resolutionCache: context.resolutionCache, bound };
}

/**
 * Canonical missing-node refusal for a bound caller. Used identically for nodes that do not exist
 * and nodes outside the caller's bound subtree, and never suggests `violet-node-list` when the caller's
 * scopes forbid it.
 */
export function nodeNotFoundForScope(nodeId: string, scope?: CallScope): CommandResult<never> {
	const canListNodes = !scope || scopesAllow(scope.scopes, 'nodes:read');
	return failure({
		code: ErrorCodes.NODE_NOT_FOUND,
		message: `Node '${nodeId}' not found`,
		suggestion: canListNodes
			? `Use 'violet-node-list' to see available nodes`
			: 'Check the node id and try again',
		retryable: false,
	});
}

/**
 * The failure for an error a violet-core analysis threw, or the error rethrown when it is not a
 * domain error. A bound caller's missing or out-of-subtree node reads exactly as
 * `nodeNotFoundForScope` does; a missing reference such as a baseline keeps its own message.
 */
export function analysisFailure(
	error: unknown,
	context: CommandContext,
	bound: ResolvedBoundScope | null,
): CommandResult<never> {
	if (error instanceof NodeNotFoundError && bound && !error.reference) {
		return nodeNotFoundForScope(error.nodeId, context.scope);
	}
	if (error instanceof TokenDomainError) {
		return failure({
			code: error.code,
			message: error.message,
			...(error.suggestion ? { suggestion: error.suggestion } : {}),
		});
	}
	throw error;
}

/**
 * Joins a bound node's id to the local part of a node id a key bound to it creates (#3858).
 *
 * `.` because generated ids never contain one (they use `-`, so `-` would let a key bound to
 * `client` own `client-b`), the service routes already carry dotted token ids in a path segment,
 * and export file names keep it (`client-a.web.tokens.json` imports back as `client-a.web`).
 */
export const BOUND_NODE_ID_SEPARATOR = '.';

/** The prefix every node id a key bound to `rootId` creates must start with: `client-a.` */
export function boundNodeIdPrefix(rootId: string): string {
	return `${rootId}${BOUND_NODE_ID_SEPARATOR}`;
}

/**
 * Refuses a new node id outside a bound key's namespace, or returns null when it is inside.
 *
 * Runs before the id is looked up, so the answer depends only on the id given and never on whether
 * a node with that id exists in another branch: a bound key cannot probe for a sibling's ids (#3858).
 * Checks made before it read only the caller's own subtree, its ancestors and its input.
 */
export function refuseOutsideBoundNamespace(
	nodeId: string,
	bound: ResolvedBoundScope,
): CommandResult<never> | null {
	const prefix = boundNodeIdPrefix(bound.rootId);
	if (nodeId.startsWith(prefix) && nodeId.length > prefix.length) return null;
	const local = nodeId.startsWith(prefix) ? '' : nodeId;
	return failure({
		code: ErrorCodes.VALIDATION_ERROR,
		message: `A key bound to node '${bound.rootId}' can only create node ids that start with '${prefix}', not '${nodeId}'`,
		suggestion: local
			? `Use '${prefix}${local}', or leave the id out to have one made from the name`
			: `Add a name after '${prefix}', such as '${prefix}web'`,
		retryable: false,
	});
}

/** Refusal when a bound key calls a command marked `mode: 'deny-bound'`. */
export function denyBoundCommand(commandName: string, boundRoot: string): CommandResult<never> {
	return failure({
		code: 'INSUFFICIENT_SCOPE',
		message: `${commandName} cannot run with a key bound to node '${boundRoot}'`,
		suggestion:
			'Use an unbound key with the required scope, or run the command locally with the Violet CLI',
		retryable: false,
		details: { bound: boundRoot },
	});
}

/**
 * Helper to collect optional string / string[] node references from validated command inputs.
 * Empty strings are kept (never dropped) so a schema missing `.min(1)` still fails closed in
 * `registry.execute` instead of bypassing subtree membership.
 */
export function collectRefs(
	...values: Array<string | null | undefined | readonly string[]>
): string[] {
	const refs: string[] = [];
	for (const value of values) {
		if (typeof value === 'string') {
			refs.push(value);
		} else if (Array.isArray(value)) {
			for (const item of value) {
				if (typeof item === 'string') refs.push(item);
			}
		}
	}
	return refs;
}

/**
 * Return `suggestion` when the caller's scope allows `requiredScope` (or when unscoped); otherwise
 * return `fallback`, so a refusal never recommends a command the caller's scopes forbid.
 */
export function scopedSuggestion(
	scope: CallScope | undefined,
	requiredScope: string,
	suggestion: string,
	fallback: string,
): string {
	return !scope || scopesAllow(scope.scopes, requiredScope) ? suggestion : fallback;
}
