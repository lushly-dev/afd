/**
 * Where a node departs from an ancestor: each override and subtraction on the path from that
 * ancestor down to the node, with the value it replaced.
 */

import { z } from 'zod';
import {
	InheritanceResolutionError,
	resolveInheritance,
	resolveValue,
} from '../engine/resolver.js';
import { TokenDomainError } from '../tokens.js';
import { ErrorCodes } from '../types/error-codes.js';
import { matchesGlob } from '../utils/glob.js';
import {
	type AnalysisScope,
	NodeNotFoundError,
	assertInBoundSubtree,
	sanitizeResolutionError,
	scopeResolvedToken,
} from './scope.js';

/**
 * The node, an optional token pattern and the ancestor to compare against: by default the top of
 * the node's tree, or a bound caller's bound node
 */
export const DeviationsInputSchema = z.object({
	nodeId: z.string().min(1),
	filter: z.string().optional(), // Token pattern filter
	fromAncestor: z.string().optional(), // Compare against specific ancestor
});

const DeviationSchema = z.object({
	tokenId: z.string(),
	ancestorValue: z.union([z.string(), z.number()]),
	localValue: z.union([z.string(), z.number()]),
	operation: z.enum(['override', 'subtract']),
	deviatedAt: z.string(), // Node where deviation occurred
});

/** Every deviation from the ancestor, with counts */
export const DeviationsReportSchema = z.object({
	nodeId: z.string(),
	comparedTo: z.string(),
	deviations: z.array(DeviationSchema),
	totalDeviations: z.number(),
	breakdown: z.object({
		overrides: z.number(),
		subtractions: z.number(),
	}),
});

export type DeviationsInput = z.input<typeof DeviationsInputSchema>;
export type DeviationsReport = z.infer<typeof DeviationsReportSchema>;

/**
 * Every override and subtraction between a node and an ancestor; a bound caller compares against
 * its bound node by default and sees no deviation on it. Throws `NodeNotFoundError` when the node
 * or ancestor does not exist or lies outside a bound caller's subtree, an `INVALID_ANCESTOR`
 * `TokenDomainError` when `fromAncestor` is not an ancestor, and a `CIRCULAR_REFERENCE` one when the
 * ancestor cannot be resolved.
 */
export async function analyzeDeviations(
	scope: AnalysisScope,
	rawInput: DeviationsInput,
): Promise<DeviationsReport> {
	const input = DeviationsInputSchema.parse(rawInput);
	const { db } = scope;
	const bound = scope.bound ?? null;
	assertInBoundSubtree(bound, input.nodeId);
	assertInBoundSubtree(bound, input.fromAncestor);

	const node = await db.getNode(input.nodeId);
	if (!node) {
		throw new NodeNotFoundError(
			input.nodeId,
			undefined,
			"Use 'violet node list' to see available nodes",
		);
	}

	const ancestryChain = await db.getAncestryChain(input.nodeId);
	if ((ancestryChain.length === 0 && !node.parentId) || (bound && input.nodeId === bound.rootId)) {
		// Root node (or bound branch root) has no in-branch ancestors to compare against
		return {
			nodeId: input.nodeId,
			comparedTo: input.nodeId,
			deviations: [],
			totalDeviations: 0,
			breakdown: { overrides: 0, subtractions: 0 },
		};
	}

	// Determine which ancestor to compare against (bound keys default to their bound root)
	const comparedTo =
		input.fromAncestor ||
		(bound ? bound.rootId : ancestryChain[0] || node.parentId || input.nodeId);

	if (input.fromAncestor) {
		const ancestor = await db.getNode(input.fromAncestor);
		if (!ancestor) {
			throw new NodeNotFoundError(
				input.fromAncestor,
				`Ancestor node '${input.fromAncestor}' not found`,
				`Use 'violet-node-get' on '${input.nodeId}' to see its ancestors, or leave fromAncestor out to compare with the parent`,
				'fromAncestor',
			);
		}
		const fullAncestry = [...ancestryChain, node.parentId].filter(
			(id): id is string => typeof id === 'string' && (!bound || bound.liveIds.has(id)),
		);
		if (!fullAncestry.includes(input.fromAncestor)) {
			throw new TokenDomainError(
				ErrorCodes.INVALID_ANCESTOR,
				`'${input.fromAncestor}' is not an ancestor of '${input.nodeId}'`,
				`Ancestors are: ${fullAncestry.join(', ')}`,
			);
		}
	}

	const deviations: DeviationsReport['deviations'] = [];

	// Walk up from target to comparedTo, collecting node IDs
	const nodesToCheck: string[] = [];
	let currentNodeId: string | null = input.nodeId;
	while (currentNodeId && currentNodeId !== comparedTo) {
		nodesToCheck.unshift(currentNodeId);
		const currentNode = await db.getNode(currentNodeId);
		currentNodeId = currentNode?.parentId || null;
	}

	// The baseline is the fully resolved tokens of the ancestor compared against (its own ancestors
	// first, then its own operations, includes, copies and resets). The shared resolver keeps it
	// identical to resolving that ancestor and guarantees closer ancestors win over farther ones.
	const baselineTokens = new Map<string, string | number>();
	try {
		const comparedAncestry = await db.getAncestryChain(comparedTo);
		const baseline = await resolveInheritance(db, comparedTo, comparedAncestry, false);
		for (const token of baseline) {
			// What another branch wrote stays withheld from a bound caller (#3929)
			baselineTokens.set(token.id, scopeResolvedToken(token, bound).resolvedValue);
		}
	} catch (error) {
		if (error instanceof InheritanceResolutionError) {
			throw new TokenDomainError(
				ErrorCodes.CIRCULAR_REFERENCE,
				sanitizeResolutionError(error, bound),
				'Remove the copy or include that creates the loop and analyze again',
			);
		}
		throw error;
	}

	for (const checkNodeId of nodesToCheck) {
		const operations = await db.getOperations(checkNodeId);
		for (const op of operations) {
			if (input.filter && !matchesGlob(op.tokenId, input.filter)) {
				continue;
			}
			if (op.type === 'override') {
				const ancestorValue = baselineTokens.get(op.tokenId);
				if (ancestorValue !== undefined) {
					// op.value is a JSON string; parse it before computing the display value
					const localValue = resolveValue(op.value ? JSON.parse(op.value) : null);
					deviations.push({
						tokenId: op.tokenId,
						ancestorValue,
						localValue,
						operation: 'override',
						deviatedAt: checkNodeId,
					});
					// Update baseline for subsequent checks
					baselineTokens.set(op.tokenId, localValue);
				}
			} else if (op.type === 'subtract') {
				const ancestorValue = baselineTokens.get(op.tokenId);
				if (ancestorValue !== undefined) {
					deviations.push({
						tokenId: op.tokenId,
						ancestorValue,
						localValue: '[subtracted]',
						operation: 'subtract',
						deviatedAt: checkNodeId,
					});
					baselineTokens.delete(op.tokenId);
				}
			}
		}
	}

	const overrides = deviations.filter((d) => d.operation === 'override').length;
	const subtractions = deviations.filter((d) => d.operation === 'subtract').length;
	return {
		nodeId: input.nodeId,
		comparedTo,
		deviations,
		totalDeviations: deviations.length,
		breakdown: { overrides, subtractions },
	};
}
