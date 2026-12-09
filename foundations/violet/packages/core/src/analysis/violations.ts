/**
 * Constraint violations across a subtree: which node, which token and rule, the measured and
 * required values, where the failing value is set, and who owns the node.
 */

import { z } from 'zod';
import { resolutionCacheFor, withResolutionCache } from '../engine/resolution-cache.js';
import { InheritanceResolutionError, resolveNodeTokenMap } from '../engine/resolver.js';
import { TokenDomainError, validateConstraints } from '../tokens.js';
import { ConstraintSeveritySchema } from '../types/constraint.js';
import {
	type AnalysisScope,
	NodeNotFoundError,
	assertInBoundSubtree,
	boundRootOrInput,
	isVisibleSource,
	scopeTokenForChecks,
} from './scope.js';
import { selectSubtree } from './subtree.js';

/** What to check: a subtree (every tree when omitted) and optionally one severity */
export const ViolationsInputSchema = z.object({
	rootId: z.string().min(1).optional(), // Subtree to check; defaults to every tree
	severity: ConstraintSeveritySchema.optional(), // Only this severity
});

export const NodeViolationSchema = z.object({
	nodeId: z.string(),
	owner: z.string().optional(),
	tokenId: z.string(),
	value: z.union([z.string(), z.number()]),
	/** Node where the failing value is set */
	source: z.string(),
	/** True when the node inherits the failing value rather than setting it */
	inherited: z.boolean(),
	constraintId: z.string(),
	constraintName: z.string(),
	severity: ConstraintSeveritySchema,
	code: z.string().optional(),
	message: z.string(),
	expected: z.string().optional(),
	actual: z.string().optional(),
});

/** Every violation in the subtree, worst first, with counts */
export const ViolationsReportSchema = z.object({
	violations: z.array(NodeViolationSchema),
	summary: z.object({
		total: z.number(),
		errors: z.number(),
		warnings: z.number(),
		infos: z.number(),
		/** Nodes with at least one violation */
		nodes: z.number(),
		byNode: z.record(z.string(), z.number()),
		/** Nodes that could not be checked (e.g. a copy/include cycle) */
		unresolved: z.array(z.string()),
	}),
});

export type ViolationsInput = z.input<typeof ViolationsInputSchema>;
export type ViolationsReport = z.infer<typeof ViolationsReportSchema>;
export type NodeViolation = z.infer<typeof NodeViolationSchema>;

const SEVERITY_ORDER = { error: 0, warning: 1, info: 2 } as const;

/**
 * Violations on one node, each with where its failing value is set; null when
 * the node can't be resolved or validated (e.g. a copy/include cycle). Throws
 * `NodeNotFoundError` when a bound caller names a node outside its subtree.
 */
export async function nodeViolations(
	scope: AnalysisScope,
	node: { id: string; owner?: string | null },
	severity: NodeViolation['severity'] | undefined,
): Promise<NodeViolation[] | null> {
	assertInBoundSubtree(scope.bound, node.id);
	const cache = resolutionCacheFor(scope);
	let resolved: Awaited<ReturnType<typeof resolveNodeTokenMap>>;
	let report: Awaited<ReturnType<typeof validateConstraints>>;
	try {
		resolved = await resolveNodeTokenMap(scope.db, node.id, cache);
		report = await validateConstraints(scope.db, node.id, {
			onlyViolating: true,
			cache,
			view: (token) => scopeTokenForChecks(token, scope.bound),
		});
	} catch (error) {
		if (error instanceof InheritanceResolutionError || error instanceof TokenDomainError) {
			return null;
		}
		throw error;
	}

	const bound = scope.bound;
	return report.results.flatMap((tokenResult) => {
		const rawSource = resolved.get(tokenResult.tokenId)?.resolvedAt ?? node.id;
		const source = isVisibleSource(bound, rawSource) ? rawSource : node.id;
		return tokenResult.violations
			.filter((violation) => !severity || violation.severity === severity)
			.map((violation) => ({
				nodeId: node.id,
				...(node.owner ? { owner: node.owner } : {}),
				tokenId: tokenResult.tokenId,
				value: tokenResult.value as string | number,
				source,
				inherited: rawSource !== node.id,
				constraintId: violation.constraintId,
				constraintName: violation.constraintName,
				severity: violation.severity,
				...(violation.code ? { code: violation.code } : {}),
				message: violation.message,
				...(violation.expected ? { expected: violation.expected } : {}),
				...(violation.actual ? { actual: violation.actual } : {}),
			}));
	});
}

/**
 * Every constraint violation across a subtree, or every tree when `rootId` is omitted; a bound
 * caller's omitted `rootId` is its bound node. Returns the `violet-analyze-violations` report and
 * `checked`, how many nodes were checked. Throws `NodeNotFoundError` when the root is not a live
 * node, or lies outside a bound caller's subtree.
 */
export async function analyzeViolations(
	scope: AnalysisScope,
	rawInput: ViolationsInput = {},
): Promise<ViolationsReport & { checked: number }> {
	const input = ViolationsInputSchema.parse(rawInput);
	const rootId = boundRootOrInput(scope.bound, input.rootId);
	assertInBoundSubtree(scope.bound, rootId);
	const nodes = await selectSubtree(scope.db, rootId);
	if (!nodes) throw new NodeNotFoundError(rootId as string);

	const violations: NodeViolation[] = [];
	const unresolved: string[] = [];
	const order = new Map(nodes.map((node, index) => [node.id, index]));

	// Read-only from here: share resolved chains between the nodes
	const scoped = withResolutionCache(scope);
	for (const node of nodes) {
		const found = await nodeViolations(scoped, node, input.severity);
		if (found) violations.push(...found);
		else unresolved.push(node.id);
	}

	violations.sort(
		(a, b) =>
			SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
			(order.get(a.nodeId) ?? 0) - (order.get(b.nodeId) ?? 0) ||
			a.tokenId.localeCompare(b.tokenId) ||
			a.constraintId.localeCompare(b.constraintId) ||
			(a.code ?? '').localeCompare(b.code ?? ''),
	);

	const byNode: Record<string, number> = {};
	for (const violation of violations) {
		byNode[violation.nodeId] = (byNode[violation.nodeId] ?? 0) + 1;
	}
	const count = (severity: NodeViolation['severity']) =>
		violations.filter((violation) => violation.severity === severity).length;

	return {
		violations,
		summary: {
			total: violations.length,
			errors: count('error'),
			warnings: count('warning'),
			infos: count('info'),
			nodes: Object.keys(byNode).length,
			byNode,
			unresolved,
		},
		checked: nodes.length,
	};
}
