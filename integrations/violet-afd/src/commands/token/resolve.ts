import {
	InheritanceResolutionError,
	matchesGlob,
	resolutionCacheFor,
	resolveInheritance,
} from '@lushly-dev/violet-core/engine';
import type { ResolvedToken } from '@lushly-dev/violet-core/types';
import { z } from 'zod';
import { ErrorCodes, failure, success } from '../../types/command-result.js';
import { isThemeOnlyScope } from '../call-scope.js';
import {
	collectRefs,
	isVisibleSource,
	resolveBoundScope,
	sanitizeResolutionError,
} from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';

/**
 * Input schema for violet-token-resolve command
 */
const InputSchema = z.object({
	nodeId: z.string().min(1),
	filter: z.string().optional(), // Glob pattern like "color.*"
	excludePrefixes: z.array(z.string().min(1)).optional(), // Omit tokens starting with any prefix (e.g. ["ref."])
	includeLineage: z.boolean().optional().default(false),
});

/**
 * Output schema for violet-token-resolve command
 */
const OutputSchema = z.object({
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

type Output = z.infer<typeof OutputSchema>;

/**
 * violet-token-resolve command
 *
 * Get all resolved tokens for a node with full inheritance applied.
 */
export const tokensResolveCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-token-resolve',
	description: 'Get all resolved tokens for a node with inheritance',
	category: 'token',
	mutation: false,
	expose: VIOLET_EXPOSE,
	nodeScope: { mode: 'subtree', refs: (input) => collectRefs(input.nodeId as string) },
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		const { db } = context;

		// Parse input to apply defaults
		const input = InputSchema.parse(rawInput);
		const bound = await resolveBoundScope(context);

		// Verify node exists
		const node = await db.getNode(input.nodeId);
		if (!node) {
			return failure({
				code: ErrorCodes.NODE_NOT_FOUND,
				message: `Node '${input.nodeId}' not found`,
				suggestion: `Use 'violet-node-list' to see available nodes`,
			});
		}

		if (node.deletedAt) {
			return failure({
				code: ErrorCodes.NODE_NOT_FOUND,
				message: `Node '${input.nodeId}' has been deleted`,
				suggestion: `Use 'violet-node-list' to see the nodes that are not deleted`,
			});
		}

		// Build ancestry chain
		const ancestryChain = await db.getAncestryChain(input.nodeId);

		// Resolve tokens through inheritance. Cyclic or runaway graphs (self-copies,
		// mutual copies, a parent including its own descendant) are reported as a
		// structured failure instead of recursing until the process runs out of memory.
		// For bound callers we always load lineage internally so cross-branch copy/include
		// metadata (such as sibling owner/deprecatedBy) is redacted even when includeLineage=false.
		let resolvedTokens: ResolvedToken[];
		try {
			resolvedTokens = await resolveInheritance(
				db,
				input.nodeId,
				ancestryChain,
				input.includeLineage || bound !== null,
				{ cache: resolutionCacheFor(context) },
			);
		} catch (error) {
			if (error instanceof InheritanceResolutionError) {
				return failure({
					code: ErrorCodes.CIRCULAR_REFERENCE,
					message: sanitizeResolutionError(error, bound),
					// A page's key runs neither command, so it is pointed at whoever owns the theme
					suggestion: isThemeOnlyScope(context.scope)
						? `Tell whoever maintains the theme that node '${input.nodeId}' does not resolve; a copy or include there makes a loop`
						: 'Remove the copy or include that creates the loop (see violet-token-lineage / violet-node-get) and resolve again',
				});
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
			filteredTokens = filteredTokens.map((t) => {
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
					const { owner: _owner, deprecatedBy: _dep, ...safeMetadata } = metadata;
					metadata = safeMetadata;
				}

				const operationHistory = input.includeLineage
					? history?.map((entry) => {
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
				};
			});
		}

		// A page's key (theme:read alone) is read by every visitor of the page: it gets each token's
		// id and value at this node, and no ancestor, owner, reason, metadata or source name. A value
		// whose reference does not resolve here is left out: it is no theme value, and it names the
		// token it points at, which a copy can have brought from another branch.
		if (isThemeOnlyScope(context.scope)) {
			const values = filteredTokens
				.filter((t) => !t.referenceError)
				.map((t) => ({
					id: t.id,
					value: t.value,
					resolvedValue: t.resolvedValue,
					...(t.finalValue !== undefined ? { finalValue: t.finalValue } : {}),
					resolvedAt: input.nodeId,
				}));
			return success(
				{ nodeId: input.nodeId, tokens: values as Output['tokens'], total: values.length },
				{ reasoning: `Resolved ${values.length} tokens for '${input.nodeId}'` },
			);
		}

		// Broken references don't fail resolve (it is how you find them); they are
		// flagged per token and as warnings. Exports refuse them.
		const broken = filteredTokens.filter((t) => t.referenceError);

		return success(
			{
				nodeId: input.nodeId,
				ancestryChain,
				tokens: filteredTokens,
				total: filteredTokens.length,
			},
			{
				reasoning: `Resolved ${filteredTokens.length} tokens for '${input.nodeId}' through ${ancestryChain.length} ancestor(s)`,
				sources: [{ type: 'node', id: input.nodeId, title: node.name }],
				warnings:
					broken.length > 0
						? broken.map((t) => ({
								code: t.referenceError?.code ?? 'TOKEN_REFERENCE_NOT_FOUND',
								message: t.referenceError?.message ?? `Token '${t.id}' has a broken reference`,
								severity: 'warning' as const,
							}))
						: undefined,
			},
		);
	},

	examples: [
		{
			description: 'Get all tokens for a node',
			input: {
				nodeId: 'xbox-ios-dark',
			},
		},
		{
			description: 'Get only color tokens',
			input: {
				nodeId: 'xbox-ios-dark',
				filter: 'color.*',
			},
		},
		{
			description: 'Get tokens with lineage information',
			input: {
				nodeId: 'xbox-ios-dark',
				includeLineage: true,
			},
		},
	],
});
