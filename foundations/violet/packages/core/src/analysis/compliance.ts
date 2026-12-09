/**
 * A node's compliance report: every constraint issue on its resolved tokens, a 0-100 score and
 * what to fix first.
 */

import { z } from 'zod';
import { resolutionCacheFor } from '../engine/resolution-cache.js';
import { TokenDomainError, validateConstraints } from '../tokens.js';
import { ErrorCodes } from '../types/error-codes.js';
import {
	type AnalysisScope,
	NodeNotFoundError,
	assertInBoundSubtree,
	scopeTokenForChecks,
} from './scope.js';

/** The node to report on, an optional token pattern and how much detail the caller wants */
export const ComplianceInputSchema = z.object({
	nodeId: z.string().min(1),
	filter: z.string().optional(), // Token pattern filter
	format: z.enum(['summary', 'detailed', 'json']).optional().default('summary'),
});

const ComplianceIssueSchema = z.object({
	tokenId: z.string(),
	value: z.unknown(),
	constraintId: z.string(),
	constraintName: z.string(),
	severity: z.enum(['error', 'warning', 'info']),
	message: z.string(),
	expected: z.string().optional(),
});

/** A node's compliance report */
export const ComplianceReportSchema = z.object({
	nodeId: z.string(),
	compliant: z.boolean(),
	score: z.number(), // 0-100 compliance score
	issues: z.array(ComplianceIssueSchema),
	summary: z.object({
		totalTokens: z.number(),
		totalConstraints: z.number(),
		errors: z.number(),
		warnings: z.number(),
		infos: z.number(),
	}),
	recommendations: z.array(z.string()),
});

export type ComplianceInput = z.input<typeof ComplianceInputSchema>;
export type ComplianceReport = z.infer<typeof ComplianceReportSchema>;
export type ComplianceIssue = z.infer<typeof ComplianceIssueSchema>;

/**
 * Check a node's resolved tokens against every enabled constraint it inherits or defines, and
 * score the result: 100, less 10 per error, 5 per warning and 1 per info. Throws
 * `NodeNotFoundError` when the node does not exist or lies outside a bound caller's subtree, and a
 * `VALIDATION_FAILED` `TokenDomainError` when its tokens cannot be validated (a copy loop, say).
 */
export async function analyzeCompliance(
	scope: AnalysisScope,
	rawInput: ComplianceInput,
): Promise<ComplianceReport> {
	const input = ComplianceInputSchema.parse(rawInput);
	const { db } = scope;
	assertInBoundSubtree(scope.bound, input.nodeId);

	const node = await db.getNode(input.nodeId);
	if (!node) {
		throw new NodeNotFoundError(
			input.nodeId,
			undefined,
			"Use 'violet node list' to see available nodes",
		);
	}

	let validation: Awaited<ReturnType<typeof validateConstraints>>;
	try {
		validation = await validateConstraints(db, input.nodeId, {
			filter: input.filter,
			cache: resolutionCacheFor(scope),
			view: (token) => scopeTokenForChecks(token, scope.bound),
		});
	} catch (error) {
		if (error instanceof TokenDomainError) {
			throw new TokenDomainError(
				ErrorCodes.VALIDATION_FAILED,
				'Failed to validate tokens',
				error.suggestion ?? "Use 'violet-node-list' to see available nodes",
			);
		}
		throw error;
	}

	const issues: ComplianceIssue[] = [];
	for (const result of validation.results) {
		for (const violation of result.violations) {
			issues.push({
				tokenId: result.tokenId,
				value: result.value,
				constraintId: violation.constraintId,
				constraintName: violation.constraintName,
				severity: violation.severity,
				message: violation.message,
				expected: violation.expected,
			});
		}
	}

	// Enabled constraints on the node and its ancestors
	const ancestryChain = await db.getAncestryChain(input.nodeId);
	let totalConstraints = 0;
	for (const ancestorId of [...ancestryChain, input.nodeId]) {
		const constraints = await db.getConstraints(ancestorId);
		totalConstraints += constraints.filter((c) => c.enabled).length;
	}

	const { errors, warnings, infos, totalTokens } = validation.summary;
	const score = Math.max(0, Math.min(100, 100 - (errors * 10 + warnings * 5 + infos)));

	const recommendations: string[] = [];
	if (errors > 0) {
		recommendations.push(`Fix ${errors} error(s) to achieve compliance`);
	}
	if (warnings > 0) {
		recommendations.push(`Review ${warnings} warning(s) for potential issues`);
	}

	// The constraints violated most often
	const violationCounts = new Map<string, number>();
	for (const issue of issues) {
		violationCounts.set(issue.constraintName, (violationCounts.get(issue.constraintName) || 0) + 1);
	}
	const topViolations = [...violationCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
	for (const [constraintName, count] of topViolations) {
		if (count > 1) {
			recommendations.push(
				`"${constraintName}" constraint violated ${count} times - consider reviewing related tokens`,
			);
		}
	}

	if (score === 100) {
		recommendations.push('All tokens comply with defined constraints');
	}

	return {
		nodeId: input.nodeId,
		compliant: errors === 0,
		score,
		issues,
		summary: { totalTokens, totalConstraints, errors, warnings, infos },
		recommendations,
	};
}

/** One line on a compliance report, as `violet-analyze-compliance` reasons */
export function describeComplianceReport(report: ComplianceReport): string {
	return report.score === 100
		? 'Full compliance - all tokens meet constraints'
		: `Compliance score: ${report.score}/100 with ${report.issues.length} issues found`;
}
