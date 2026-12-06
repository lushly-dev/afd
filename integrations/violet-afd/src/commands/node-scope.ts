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

import type { Node } from '@lushly-dev/violet-core/types';
import { type CommandResult, ErrorCodes, failure } from '../types/command-result.js';
import { type CallScope, scopesAllow } from './call-scope.js';
import type { CommandContext } from './registry.js';

/** Pre-resolved subtree membership for a node-bound key during one command execution. */
export interface ResolvedBoundScope {
	/** The node the caller's key is bound to. */
	readonly rootId: string;
	/** Whether `rootId` exists and is not deleted. */
	readonly live: boolean;
	/** Live node ids in the bound subtree (`rootId` and its live descendants). Empty when `!live`. */
	readonly liveIds: ReadonlySet<string>;
	/** All node ids in the bound subtree (`rootId` and all descendants, deleted included). Empty when `!live`. */
	readonly allIds: ReadonlySet<string>;
	/** Ancestor node ids above `rootId` (root -> parent of `rootId`). Empty when `!live`. */
	readonly ancestors: ReadonlySet<string>;
}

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

	const root = await context.db.getNode(boundRoot);
	if (!root || root.deletedAt) {
		return {
			rootId: boundRoot,
			live: false,
			liveIds: new Set(),
			allIds: new Set(),
			ancestors: new Set(),
		};
	}

	const [descendants, ancestry] = await Promise.all([
		context.db.getDescendants(boundRoot),
		context.db.getAncestryChain(boundRoot),
	]);
	const liveIds = new Set<string>([boundRoot]);
	const allIds = new Set<string>([boundRoot]);
	for (const node of descendants) {
		allIds.add(node.id);
		if (!node.deletedAt) {
			liveIds.add(node.id);
		}
	}

	return {
		rootId: boundRoot,
		live: true,
		liveIds,
		allIds,
		ancestors: new Set(ancestry),
	};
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
 * Whether `nodeId` may be named as a value/dependency source to the caller:
 * yes when unbound, when `nodeId` is in the bound branch, or when `nodeId` is an ancestor of the
 * bound node. False for sibling/unrelated branches, whose ids must be withheld.
 */
export function isVisibleSource(bound: ResolvedBoundScope | null, nodeId: string): boolean {
	if (!bound) return true;
	return bound.liveIds.has(nodeId) || bound.ancestors.has(nodeId);
}

/**
 * Return a copy of `node` safe for a bound caller: hides cross-branch `includes` and `replacedBy`
 * references that point outside both the caller's branch and its ancestors.
 */
export function redactNodeForScope(node: Node, bound: ResolvedBoundScope | null): Node {
	if (!bound) return node;
	const includes = (node.includes ?? []).filter((id) => isVisibleSource(bound, id));
	const replacedBy =
		node.replacedBy && isVisibleSource(bound, node.replacedBy) ? node.replacedBy : undefined;
	const copy: Node = { ...node, includes };
	if (replacedBy === undefined) {
		delete copy.replacedBy;
	} else {
		copy.replacedBy = replacedBy;
	}
	return copy;
}

/**
 * Whether a webhook record is reachable by a bound caller: only when its `nodeFilter` names a live
 * node in the bound subtree. Whole-tree webhooks (no `nodeFilter`) and webhooks on other branches
 * are hidden.
 */
export function isWebhookInScope(
	webhook: { nodeFilter?: string | null },
	bound: ResolvedBoundScope | null,
): boolean {
	if (!bound) return true;
	return typeof webhook.nodeFilter === 'string' && bound.liveIds.has(webhook.nodeFilter);
}

/** Default an omitted `rootId` to the bound node, never the whole tree. */
export function boundRootOrInput(
	bound: ResolvedBoundScope | null,
	rootId: string | undefined,
): string | undefined {
	return rootId ?? bound?.rootId;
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
 * Format a dependency path (`a -> b -> c`) for error suggestions, replacing any node id outside
 * the caller's bound branch or ancestors with `[outside scope]`.
 */
export function formatPathForScope(
	path: readonly string[],
	bound: ResolvedBoundScope | null,
): string {
	return path.map((id) => (isVisibleSource(bound, id) ? id : '[outside scope]')).join(' -> ');
}

/**
 * Sanitize an `InheritanceResolutionError` message for bound callers so raw traversal chains
 * (`resolving` node ids across branches) never leak sibling node ids.
 */
export function sanitizeResolutionError(error: Error, bound: ResolvedBoundScope | null): string {
	if (!bound) return error.message;
	if (/circular/i.test(error.message)) {
		return 'Circular token inheritance or copy dependency detected';
	}
	if (/depth/i.test(error.message)) {
		return 'Token inheritance or copy resolution exceeded maximum depth';
	}
	return 'Token inheritance resolution failed due to a dependency cycle or depth limit';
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
