/**
 * The resolved tokens of one node as a caller may see them: every token with inheritance applied,
 * with node ids and identifying metadata from other branches withheld from a bound caller, and only
 * ids and values for a page's key.
 */

import { z } from 'zod';
import { resolutionCacheFor } from '../engine/resolution-cache.js';
import { InheritanceResolutionError, resolveInheritance } from '../engine/resolver.js';
import { TokenDomainError } from '../tokens.js';
import { ErrorCodes } from '../types/error-codes.js';
import type { Node } from '../types/node.js';
import type { ResolvedToken } from '../types/token.js';
import { matchesGlob } from '../utils/glob.js';
import {
	type AnalysisScope,
	NodeNotFoundError,
	assertInBoundSubtree,
	isVisibleSource,
	sanitizeResolutionError,
	scopeHistoryValue,
	scopeResolvedToken,
	withholdMetadata,
} from './scope.js';

/** Which node to resolve, which of its tokens to keep and whether to include each token's lineage */
export const ResolveInputSchema = z.object({
	nodeId: z.string().min(1),
	filter: z.string().optional(), // Glob pattern like "color.*"
	excludePrefixes: z.array(z.string().min(1)).optional(), // Omit tokens starting with any prefix (e.g. ["ref."])
	includeLineage: z.boolean().optional().default(false),
});

/** A node's resolved tokens */
export const ResolvedNodeTokensSchema = z.object({
	nodeId: z.string(),
	/** Left out for a page's key (`theme:read` alone): it names the node's ancestors. */
	ancestryChain: z.array(z.string()).optional(),
	tokens: z.array(
		z.object({
			id: z.string(),
			value: z.any(),
			resolvedValue: z.union([z.string(), z.number()]),
			finalValue: z.any().optional(),
			aliasOf: z.string().optional(),
			referenceError: z
				.object({
					code: z.string(),
					message: z.string(),
					path: z.array(z.string()),
				})
				.optional(),
			reason: z.string().optional(),
			/** Left out for a page's key: it can name an owner or a replacement. */
			metadata: z.any().optional(),
			resolvedAt: z.string(),
			inheritanceChain: z.array(z.string()).optional(),
			operationHistory: z.array(z.any()).optional(),
		}),
	),
	total: z.number(),
});

export type ResolveInput = z.input<typeof ResolveInputSchema>;
export type ResolvedNodeTokens = z.infer<typeof ResolvedNodeTokensSchema>;

/** How the caller reads the tree beyond its bound subtree */
export interface ResolveView {
	/**
	 * A page's key (`theme:read` alone), read by every visitor of the page: each token's id and
	 * value at this node, and no ancestor, owner, reason, metadata or source name.
	 */
	themeOnly?: boolean;
}

/**
 * Every resolved token of a node, filtered. Broken references do not fail resolution (it is how
 * you find them): they are flagged per token. Throws `NodeNotFoundError` when the node does not
 * exist, is deleted or lies outside a bound caller's subtree, and a `CIRCULAR_REFERENCE`
 * `TokenDomainError` when its copies or includes make a loop.
 */
export async function resolveNodeTokens(
	scope: AnalysisScope,
	rawInput: ResolveInput,
	view: ResolveView = {},
): Promise<ResolvedNodeTokens> {
	return (await resolveNode(scope, rawInput, view)).resolved;
}

/** `resolveNodeTokens`, with the node record it read, for a caller that also names the node. */
export async function resolveNode(
	scope: AnalysisScope,
	rawInput: ResolveInput,
	view: ResolveView = {},
): Promise<{ node: Node; resolved: ResolvedNodeTokens }> {
	const { db } = scope;
	const input = ResolveInputSchema.parse(rawInput);
	const bound = scope.bound ?? null;
	assertInBoundSubtree(bound, input.nodeId);

	const node = await db.getNode(input.nodeId);
	if (!node) throw new NodeNotFoundError(input.nodeId);
	if (node.deletedAt) {
		throw new NodeNotFoundError(
			input.nodeId,
			`Node '${input.nodeId}' has been deleted`,
			`Use 'violet-node-list' to see the nodes that are not deleted`,
		);
	}

	const ancestryChain = await db.getAncestryChain(input.nodeId);

	// Cyclic or runaway graphs (self-copies, mutual copies, a parent including its own descendant)
	// are reported as a structured failure instead of recursing until the process runs out of
	// memory. For bound callers lineage is always loaded internally so cross-branch copy/include
	// metadata (such as sibling owner/deprecatedBy) is redacted even when includeLineage is false.
	let resolvedTokens: ResolvedToken[];
	try {
		resolvedTokens = await resolveInheritance(
			db,
			input.nodeId,
			ancestryChain,
			input.includeLineage || bound !== null,
			{ cache: resolutionCacheFor(scope) },
		);
	} catch (error) {
		if (error instanceof InheritanceResolutionError) {
			throw new TokenDomainError(
				ErrorCodes.CIRCULAR_REFERENCE,
				sanitizeResolutionError(error, bound),
				// A page's key runs neither command, so it is pointed at whoever owns the theme
				view.themeOnly
					? `Tell whoever maintains the theme that node '${input.nodeId}' does not resolve; a copy or include there makes a loop`
					: 'Remove the copy or include that creates the loop (see violet-token-lineage / violet-node-get) and resolve again',
			);
		}
		throw error;
	}

	// Apply filter and excludePrefixes after full-node resolution
	let filteredTokens = resolvedTokens;
	if (input.filter) {
		const filter = input.filter;
		filteredTokens = filteredTokens.filter((t) => matchesGlob(t.id, filter));
	}
	if (input.excludePrefixes && input.excludePrefixes.length > 0) {
		const excluded = input.excludePrefixes;
		filteredTokens = filteredTokens.filter((t) => !excluded.some((p) => t.id.startsWith(p)));
	}

	// Withhold outside-branch node ids and identifying source metadata for bound callers
	if (bound) {
		const known = new Set(resolvedTokens.map((t) => t.id));
		filteredTokens = filteredTokens.map((original) => {
			// The metadata's and the value's own origin, however many copies carried them (#3929, #4408)
			const t = scopeResolvedToken(original, bound);
			const history = t.operationHistory;
			const hiddenResolvedAt = !isVisibleSource(bound, t.resolvedAt);
			// `override` / `reset` preserve the underlying token's metadata while updating
			// `resolvedAt` to the local node; inspect the full surviving history so sibling
			// `owner` / `deprecatedBy` cannot leak after a local override.
			const hiddenMetadataSource =
				hiddenResolvedAt ||
				Boolean(
					history?.some((entry) => entry.fromNode && !isVisibleSource(bound, entry.fromNode)),
				);
			const resolvedAt = hiddenResolvedAt ? input.nodeId : t.resolvedAt;

			let metadata = t.metadata;
			if (hiddenMetadataSource && metadata) {
				metadata = withholdMetadata(metadata);
			}

			const operationHistory = input.includeLineage
				? history?.map((raw) => {
						const entry = scopeHistoryValue(raw, known, bound);
						if (entry.fromNode && !isVisibleSource(bound, entry.fromNode)) {
							const { fromNode: _fn, fromToken: _ft, ...rest } = entry;
							return { ...rest, outsideScope: true };
						}
						return entry;
					})
				: undefined;

			const { operationHistory: _dropHistory, ...tokenRest } = t;
			return {
				...tokenRest,
				resolvedAt,
				...(metadata !== undefined ? { metadata } : {}),
				...(operationHistory !== undefined ? { operationHistory } : {}),
			} as ResolvedToken;
		});
	}

	// A value whose reference does not resolve here is left out for a page's key: it is no theme
	// value, and it names the token it points at, which a copy can have brought from another branch.
	if (view.themeOnly) {
		const values = filteredTokens
			.filter((t) => !t.referenceError)
			.map((t) => ({
				id: t.id,
				value: t.value,
				resolvedValue: t.resolvedValue,
				...(t.finalValue !== undefined ? { finalValue: t.finalValue } : {}),
				resolvedAt: input.nodeId,
			}));
		return {
			node,
			resolved: {
				nodeId: input.nodeId,
				tokens: values as ResolvedNodeTokens['tokens'],
				total: values.length,
			},
		};
	}

	return {
		node,
		resolved: {
			nodeId: input.nodeId,
			ancestryChain,
			tokens: filteredTokens as ResolvedNodeTokens['tokens'],
			total: filteredTokens.length,
		},
	};
}
