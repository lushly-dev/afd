/**
 * A bound subtree: what a caller whose key is bound to one node may see (Hosted Violet phase B2,
 * #3631). A bound caller reaches that node and its descendants. Value sources on its ancestors may
 * be named by id; sources in other branches resolve their values as normal but their node ids are
 * withheld. Every function here takes `null` for an unbound caller, who sees the whole tree.
 */

import type { ResolutionScope } from '../engine/resolution-cache.js';
import type { Database } from '../storage.js';
import { TokenDomainError } from '../tokens.js';
import { ErrorCodes } from '../types/error-codes.js';
import type { Node } from '../types/node.js';

/** Pre-resolved subtree membership for a node-bound caller. */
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

/** A store, its optional resolution cache and the caller's bound subtree (`null` or absent when unbound). */
export interface AnalysisScope extends ResolutionScope {
	bound?: ResolvedBoundScope | null;
}

/** The clock an analysis measures time from, so a host's injected clock reaches it */
export interface AnalysisClock {
	/** Now, in epoch milliseconds (default: the wall clock) */
	now?: number;
}

/**
 * A node a request named does not exist, is deleted, or lies outside the caller's bound subtree.
 * `reference` names the input it came from when that is not the node the request is about, such
 * as a health baseline.
 */
export class NodeNotFoundError extends TokenDomainError {
	constructor(
		readonly nodeId: string,
		message = `Node '${nodeId}' not found`,
		suggestion = `Use 'violet-node-list' to see available nodes`,
		readonly reference?: string,
	) {
		super(ErrorCodes.NODE_NOT_FOUND, message, suggestion);
		this.name = 'NodeNotFoundError';
	}
}

/**
 * Refuse a node a bound caller names that is not a live node of its subtree, exactly as a node
 * that does not exist is refused, so the shape of the tree never leaks. Unbound callers pass.
 */
export function assertInBoundSubtree(
	bound: ResolvedBoundScope | null | undefined,
	nodeId: string | undefined,
): void {
	if (bound && nodeId !== undefined && !bound.liveIds.has(nodeId)) {
		throw new NodeNotFoundError(nodeId);
	}
}

/**
 * Joins a bound node's id to the local part of a node id a caller bound to it creates (#3858).
 *
 * `.` because generated ids never contain one (they use `-`, so `-` would let a key bound to
 * `client` own `client-b`), the service routes already carry dotted token ids in a path segment,
 * and export file names keep it (`client-a.web.tokens.json` imports back as `client-a.web`).
 */
export const BOUND_NODE_ID_SEPARATOR = '.';

/** The prefix every node id a caller bound to `rootId` creates must start with: `client-a.` */
export function boundNodeIdPrefix(rootId: string): string {
	return `${rootId}${BOUND_NODE_ID_SEPARATOR}`;
}

/**
 * Refuse a new node id outside a bound caller's namespace. Unbound callers pass.
 *
 * Runs before the id is looked up, so the answer depends only on the id given and never on whether
 * a node with that id exists in another branch: a bound caller cannot probe for a sibling's ids
 * (#3858).
 */
export function assertInBoundNamespace(
	bound: ResolvedBoundScope | null | undefined,
	nodeId: string,
): void {
	if (!bound) return;
	const prefix = boundNodeIdPrefix(bound.rootId);
	if (nodeId.startsWith(prefix) && nodeId.length > prefix.length) return;
	const local = nodeId.startsWith(prefix) ? '' : nodeId;
	throw new TokenDomainError(
		ErrorCodes.VALIDATION_ERROR,
		`A key bound to node '${bound.rootId}' can only create node ids that start with '${prefix}', not '${nodeId}'`,
		local
			? `Use '${prefix}${local}', or leave the id out to have one made from the name`
			: `Add a name after '${prefix}', such as '${prefix}web'`,
		{ retryable: false },
	);
}

/** Resolve the subtree and ancestors of the node a caller is bound to. */
export async function resolveBoundSubtree(
	db: Database,
	rootId: string,
): Promise<ResolvedBoundScope> {
	const root = await db.getNode(rootId);
	if (!root || root.deletedAt) {
		return { rootId, live: false, liveIds: new Set(), allIds: new Set(), ancestors: new Set() };
	}

	const [descendants, ancestry] = await Promise.all([
		db.getDescendants(rootId),
		db.getAncestryChain(rootId),
	]);
	const liveIds = new Set<string>([rootId]);
	const allIds = new Set<string>([rootId]);
	for (const node of descendants) {
		allIds.add(node.id);
		if (!node.deletedAt) {
			liveIds.add(node.id);
		}
	}

	return { rootId, live: true, liveIds, allIds, ancestors: new Set(ancestry) };
}

/**
 * Whether `nodeId` may be named as a value/dependency source to the caller:
 * yes when unbound, when `nodeId` is in the bound branch, or when `nodeId` is an ancestor of the
 * bound node. False for sibling/unrelated branches, whose ids must be withheld.
 */
export function isVisibleSource(
	bound: ResolvedBoundScope | null | undefined,
	nodeId: string,
): boolean {
	if (!bound) return true;
	return bound.liveIds.has(nodeId) || bound.ancestors.has(nodeId);
}

/**
 * Return a copy of `node` safe for a bound caller: hides cross-branch `includes` and `replacedBy`
 * references that point outside both the caller's branch and its ancestors.
 */
export function redactNodeForScope(node: Node, bound: ResolvedBoundScope | null | undefined): Node {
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
	bound: ResolvedBoundScope | null | undefined,
): boolean {
	if (!bound) return true;
	return typeof webhook.nodeFilter === 'string' && bound.liveIds.has(webhook.nodeFilter);
}

/** Default an omitted `rootId` to the bound node, never the whole tree. */
export function boundRootOrInput(
	bound: ResolvedBoundScope | null | undefined,
	rootId: string | undefined,
): string | undefined {
	return rootId ?? bound?.rootId;
}

/**
 * Format a dependency path (`a -> b -> c`) for error suggestions, replacing any node id outside
 * the caller's bound branch or ancestors with `[outside scope]`.
 */
export function formatPathForScope(
	path: readonly string[],
	bound: ResolvedBoundScope | null | undefined,
): string {
	return path.map((id) => (isVisibleSource(bound, id) ? id : '[outside scope]')).join(' -> ');
}

/**
 * Sanitize an `InheritanceResolutionError` message for bound callers so raw traversal chains
 * (`resolving` node ids across branches) never leak sibling node ids.
 */
export function sanitizeResolutionError(
	error: Error,
	bound: ResolvedBoundScope | null | undefined,
): string {
	if (!bound) return error.message;
	if (/circular/i.test(error.message)) {
		return 'Circular token inheritance or copy dependency detected';
	}
	if (/depth/i.test(error.message)) {
		return 'Token inheritance or copy resolution exceeded maximum depth';
	}
	return 'Token inheritance resolution failed due to a dependency cycle or depth limit';
}
