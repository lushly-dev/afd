/**
 * Change impact: dry-run token changes on a node and report their effect across the graph, per
 * affected node before and after, whether a closer customization shields it, how the change
 * reaches it and which constraint violations it would introduce or resolve. The changes are staged
 * through the token change functions on an overlay of the store, so they are validated exactly as
 * real changes and nothing is written. Worker-safe: no Node built-ins.
 */

import { z } from 'zod';
import { OverlayDatabase } from '../db/overlay.js';
import { withResolutionCache } from '../engine/resolution-cache.js';
import {
	type MutationStamp,
	addToken,
	overrideToken,
	resetToken,
	subtractToken,
} from '../token-mutations.js';
import { TokenDomainError } from '../tokens.js';
import { ErrorCodes } from '../types/error-codes.js';
import type { Node } from '../types/node.js';
import { TokenMetadataSchema, TokenValueSchema } from '../types/token.js';
import {
	MAX_MATRIX_NODES,
	type MatrixCell,
	MatrixCellSchema,
	computeTokenMatrix,
} from './matrix.js';
import {
	type AnalysisScope,
	NodeNotFoundError,
	type ResolvedBoundScope,
	assertInBoundSubtree,
	isVisibleSource,
	redactNodeForScope,
} from './scope.js';
import { selectSubtree } from './subtree.js';
import { type NodeViolation, NodeViolationSchema, nodeViolations } from './violations.js';

/** Upper bound on proposed changes in one preview */
export const MAX_IMPACT_CHANGES = 50;

const tokenId = z.string().min(1);

/**
 * A proposed token operation on the previewed node. Copies are left out: they
 * add a dependency edge rather than change a value.
 */
export const ImpactChangeSchema = z.discriminatedUnion('type', [
	z.object({
		type: z.literal('add'),
		tokenId,
		value: TokenValueSchema,
		metadata: TokenMetadataSchema.optional(),
		reason: z.string().optional(),
	}),
	z.object({
		type: z.literal('override'),
		tokenId,
		value: TokenValueSchema,
		reason: z.string().optional(),
	}),
	z.object({ type: z.literal('subtract'), tokenId }),
	z.object({ type: z.literal('reset'), tokenId, toAncestor: z.string().min(1).optional() }),
]);

export type ImpactChange = z.infer<typeof ImpactChangeSchema>;

/** What to preview: changes on one node, in order */
export const ChangeImpactInputSchema = z.object({
	nodeId: z.string().min(1),
	changes: z.array(ImpactChangeSchema).min(1).max(MAX_IMPACT_CHANGES),
	includeViolations: z.boolean().optional().default(true), // Diff constraint violations per node
});

/**
 * What a change does to one token at one node.
 *
 * - changes: the value differs afterwards
 * - added / removed: the token appears or disappears
 * - shielded: the value stays because a customization closer to the node
 *   (its own, an ancestor's, or a mixed-in set's) wins; see `shieldedBy`
 * - unaffected: the value stays and nothing shields it (e.g. a no-op change,
 *   or a node that never had the token)
 * - unresolved: the node could not be resolved (e.g. a copy/include cycle)
 */
export const ImpactEffectSchema = z.enum([
	'changes',
	'added',
	'removed',
	'shielded',
	'unaffected',
	'unresolved',
]);

export type ImpactEffect = z.infer<typeof ImpactEffectSchema>;

/**
 * How the change reaches a node: it is the changed node, a descendant, a node
 * that mixes in an affected node, or one that borrows (copies) from one.
 */
export const ImpactViaSchema = z.enum(['direct', 'inheritance', 'include', 'copy']);

export type ImpactVia = z.infer<typeof ImpactViaSchema>;

const ImpactTokenSchema = z.object({
	tokenId: z.string(),
	effect: ImpactEffectSchema,
	before: MatrixCellSchema,
	after: MatrixCellSchema,
	/** Shielded: the node whose customization keeps the value (or removal) in place */
	shieldedBy: z.string().optional(),
	/** The node this one copied the token from, when the change removes the copy's source */
	copySourceRemoved: z.string().optional(),
	/** False for tokens that change only because they refer to a changed token */
	direct: z.boolean(),
});

const ImpactNodeSchema = z.object({
	id: z.string(),
	name: z.string(),
	type: z.string(),
	status: z.string(),
	parentId: z.string().nullable(),
	depth: z.number(),
	via: ImpactViaSchema,
	/** Include or copy: the affected node that is mixed in or copied from */
	through: z.string().optional(),
	/** The strongest effect across this node's tokens */
	effect: ImpactEffectSchema,
	tokens: z.array(ImpactTokenSchema),
	violations: z.object({
		introduced: z.array(NodeViolationSchema),
		resolved: z.array(NodeViolationSchema),
	}),
	error: z.string().optional(),
});

export const ImpactApplyStepSchema = z.object({
	command: z.string(),
	input: z.record(z.string(), z.unknown()),
	/** The `violet` command line that applies this step */
	cli: z.string(),
});

/** The `violet-change-impact` command's report */
export const ChangeImpactReportSchema = z.object({
	nodeId: z.string(),
	changes: z.array(ImpactChangeSchema),
	nodes: z.array(ImpactNodeSchema),
	/** The commands that would apply the previewed changes, in order */
	apply: z.array(ImpactApplyStepSchema),
	summary: z.object({
		nodes: z.number(),
		/** Affected nodes per effect */
		effects: z.object({
			changes: z.number(),
			added: z.number(),
			removed: z.number(),
			shielded: z.number(),
			unaffected: z.number(),
			unresolved: z.number(),
		}),
		violationsIntroduced: z.number(),
		violationsResolved: z.number(),
		/** Nodes with at least one introduced violation */
		breakingNodes: z.number(),
		violationsChecked: z.boolean(),
	}),
});

export type ChangeImpactInput = z.input<typeof ChangeImpactInputSchema>;
export type ChangeImpactReport = z.infer<typeof ChangeImpactReportSchema>;
type Output = ChangeImpactReport;
type ImpactNode = Output['nodes'][number];
type ImpactToken = ImpactNode['tokens'][number];
type ApplyStep = Output['apply'][number];

/** A change the preview could not stage, with the refusal its token change function threw */
export class ChangePreviewError extends TokenDomainError {
	constructor(
		readonly change: ImpactChange,
		override readonly cause: TokenDomainError,
	) {
		super(
			cause.code,
			`Cannot preview ${change.type} '${change.tokenId}': ${cause.message}`,
			cause.suggestion,
		);
		this.name = 'ChangePreviewError';
	}
}

/** Strongest first: a node's effect is the first of these any of its tokens has */
const EFFECT_PRIORITY: ImpactEffect[] = [
	'unresolved',
	'changes',
	'removed',
	'added',
	'shielded',
	'unaffected',
];

/**
 * A node's effect: the strongest effect on the changed tokens themselves.
 * Tokens that move only because they refer to a changed one turn a shielded
 * or unaffected node into one that changes.
 */
function nodeEffect(tokens: ImpactToken[]): ImpactEffect {
	const strongest = (list: ImpactToken[]) =>
		EFFECT_PRIORITY.find((effect) => list.some((token) => token.effect === effect));
	const direct = strongest(tokens.filter((token) => token.direct)) ?? 'unaffected';
	if (direct !== 'shielded' && direct !== 'unaffected') return direct;
	const dependents = strongest(tokens.filter((token) => !token.direct));
	return dependents === 'unresolved' || !dependents ? direct : 'changes';
}

/** Effects where the value at the node differs afterwards */
const VALUE_EFFECTS = new Set<ImpactEffect>(['changes', 'added', 'removed']);

const PRESENT = (cell: MatrixCell) =>
	cell.state !== 'absent' && cell.state !== 'subtracted' && cell.state !== 'unresolved';

/** The value a cell shows, or null when the token is not there */
function valueKey(cell: MatrixCell): string | null {
	return PRESENT(cell) ? JSON.stringify([cell.value, cell.resolvedValue]) : null;
}

/** Compare one token at one node before and after the change */
function describeToken(
	tokenId: string,
	before: MatrixCell,
	after: MatrixCell,
	nodeId: string,
	changed: { id: string; ancestors: Set<string> },
	direct: boolean,
	bound: ResolvedBoundScope | null,
): ImpactToken {
	const entry: ImpactToken = { tokenId, effect: 'unaffected', before, after, direct };
	if (
		before.state === 'copy' &&
		after.state !== 'copy' &&
		before.fromNode &&
		isVisibleSource(bound, before.fromNode)
	) {
		entry.copySourceRemoved = before.fromNode;
	}
	if (before.state === 'unresolved' || after.state === 'unresolved') {
		entry.effect = 'unresolved';
		return entry;
	}
	const was = valueKey(before);
	const now = valueKey(after);
	if (was === null && now !== null) {
		entry.effect = 'added';
	} else if (was !== null && now === null) {
		entry.effect = 'removed';
	} else if (was !== now) {
		entry.effect = 'changes';
	} else if (
		nodeId !== changed.id &&
		after.source !== null &&
		after.source !== changed.id &&
		!changed.ancestors.has(after.source)
	) {
		// Same value (or still removed) because a node closer than the change sets it;
		// a value from above the changed node means the change simply made no difference
		entry.effect = 'shielded';
		if (isVisibleSource(bound, after.source)) {
			entry.shieldedBy = after.source;
		}
	}
	return entry;
}

/** Quote an argument for a POSIX shell only when it needs it */
function shellArg(value: string): string {
	return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

/** A value as the CLI's --value expects it: raw text, or JSON when raw text would be misread */
function cliValue(value: unknown): string {
	if (typeof value === 'string') {
		try {
			JSON.parse(value);
		} catch {
			return value;
		}
	}
	return JSON.stringify(value);
}

/** The mutation command and `violet` command line that applies one change */
function applyStep(nodeId: string, change: ImpactChange): ApplyStep {
	const base = ['violet', 'token', change.type, '--node', nodeId, '--token', change.tokenId];
	switch (change.type) {
		case 'add': {
			const input = {
				nodeId,
				tokenId: change.tokenId,
				value: change.value,
				...(change.metadata ? { metadata: change.metadata } : {}),
				...(change.reason !== undefined ? { reason: change.reason } : {}),
			};
			const metadataKeys = Object.keys(change.metadata ?? {});
			const simple = metadataKeys.every((key) => key === 'category');
			const cli = simple
				? [
						...base,
						'--value',
						cliValue(change.value),
						...(change.metadata?.category ? ['--category', change.metadata.category] : []),
						...(change.reason ? ['--reason', change.reason] : []),
					]
				: ['violet', 'call', 'violet-token-add', '--input', JSON.stringify(input)];
			return { command: 'violet-token-add', input, cli: cli.map(shellArg).join(' ') };
		}
		case 'override':
			return {
				command: 'violet-token-override',
				input: {
					nodeId,
					tokenId: change.tokenId,
					value: change.value,
					...(change.reason !== undefined ? { reason: change.reason } : {}),
				},
				cli: [
					...base,
					'--value',
					cliValue(change.value),
					...(change.reason ? ['--reason', change.reason] : []),
				]
					.map(shellArg)
					.join(' '),
			};
		case 'subtract':
			return {
				command: 'violet-token-subtract',
				input: { nodeId, tokenId: change.tokenId },
				cli: base.map(shellArg).join(' '),
			};
		case 'reset':
			return {
				command: 'violet-token-reset',
				input: { nodeId, tokenId: change.tokenId, toAncestor: change.toAncestor },
				cli: [...base, ...(change.toAncestor ? ['--ancestor', change.toAncestor] : [])]
					.map(shellArg)
					.join(' '),
			};
	}
}

/**
 * Run one change through its token change function against the overlay, so it is validated
 * exactly as a real change would be. Returns the change with defaults filled in (a reset's target
 * ancestor); throws `ChangePreviewError` when the change is refused.
 */
async function stageChange(
	nodeId: string,
	change: ImpactChange,
	scope: AnalysisScope,
	stamp: MutationStamp,
): Promise<ImpactChange> {
	try {
		switch (change.type) {
			case 'add':
				await addToken(scope, { nodeId, ...change }, stamp);
				return change;
			case 'override':
				await overrideToken(scope, { nodeId, ...change }, stamp);
				return change;
			case 'subtract':
				await subtractToken(scope, { nodeId, ...change }, stamp);
				return change;
			case 'reset': {
				const reset = await resetToken(scope, { nodeId, ...change }, stamp);
				return { ...change, toAncestor: reset.change.toAncestor };
			}
		}
	} catch (error) {
		if (error instanceof TokenDomainError) throw new ChangePreviewError(change, error);
		throw error;
	}
}

type Reach = { via: ImpactVia; through?: string };

/** The affected node a node mixes in or copies from, if any */
function reachedThrough(
	node: Node,
	affected: Map<string, Reach>,
	copySources: Map<string, string[]>,
): Reach | null {
	const included = (node.includes ?? []).find((id) => affected.has(id));
	if (included) return { via: 'include', through: included };
	const copied = (copySources.get(node.id) ?? []).find((id) => affected.has(id));
	return copied ? { via: 'copy', through: copied } : null;
}

/**
 * Every node a change at `nodeId` can reach, with how it gets there: the node
 * and its descendants, then (repeatedly) nodes that mix in or copy from an
 * affected node, with their descendants. Cycle-safe.
 */
function affectedNodes(
	nodeId: string,
	live: Node[],
	copySources: Map<string, string[]>,
): Map<string, Reach> {
	const children = new Map<string, Node[]>();
	for (const node of live) {
		if (node.parentId) {
			children.set(node.parentId, [...(children.get(node.parentId) ?? []), node]);
		}
	}

	const affected = new Map<string, Reach>();
	const addTree = (id: string, reach: Reach) => {
		if (affected.has(id)) return;
		affected.set(id, reach);
		const childReach: Reach = reach.via === 'direct' ? { via: 'inheritance' } : reach;
		for (const child of children.get(id) ?? []) {
			addTree(child.id, childReach);
		}
	};
	addTree(nodeId, { via: 'direct' });

	let grew = true;
	while (grew) {
		grew = false;
		for (const node of live) {
			const reach = affected.has(node.id) ? null : reachedThrough(node, affected, copySources);
			if (reach) {
				addTree(node.id, reach);
				grew = true;
			}
		}
	}
	return affected;
}

/**
 * Compare the before and after matrices node by node. Each node lists the
 * changed tokens (first, in the order proposed) plus any other token whose
 * value moves, such as one that refers to a changed token.
 */
function compareNodes(
	before: Awaited<ReturnType<typeof computeTokenMatrix>>,
	after: Awaited<ReturnType<typeof computeTokenMatrix>>,
	reach: Map<string, Reach>,
	changedTokens: string[],
	changed: { id: string; ancestors: Set<string> },
	bound: ResolvedBoundScope | null,
): ImpactNode[] {
	const beforeRows = new Map(before.rows.map((row) => [row.id, row]));
	const afterRows = new Map(after.rows.map((row) => [row.id, row]));
	const tokenIds = [...new Set([...beforeRows.keys(), ...afterRows.keys()])];
	const missing = (): MatrixCell => ({ state: 'absent', source: null });
	const rank = (token: ImpactToken) =>
		token.direct ? changedTokens.indexOf(token.tokenId) : changedTokens.length;

	const compareTokens = (nodeId: string): ImpactToken[] =>
		tokenIds.flatMap((id) => {
			const was = beforeRows.get(id)?.cells[nodeId] ?? missing();
			const now = afterRows.get(id)?.cells[nodeId] ?? missing();
			const direct = changedTokens.includes(id);
			if (!direct && valueKey(was) === valueKey(now)) return [];
			const entry = describeToken(id, was, now, nodeId, changed, direct, bound);
			return direct || entry.effect !== 'unaffected' ? [entry] : [];
		});

	return after.nodes.map((column) => {
		const tokens = compareTokens(column.id);
		tokens.sort((a, b) => rank(a) - rank(b) || a.tokenId.localeCompare(b.tokenId));

		const error = column.error ?? before.nodes.find((entry) => entry.id === column.id)?.error;
		const rawReach = reach.get(column.id) as Reach;
		const nodeReach: Reach =
			rawReach.through && !isVisibleSource(bound, rawReach.through)
				? { via: rawReach.via }
				: rawReach;
		return {
			id: column.id,
			name: column.name,
			type: column.type,
			status: column.status,
			parentId: column.parentId,
			depth: column.depth,
			...nodeReach,
			effect: error ? 'unresolved' : nodeEffect(tokens),
			tokens,
			violations: { introduced: [], resolved: [] },
			...(error ? { error } : {}),
		};
	});
}

const violationKey = (violation: NodeViolation) =>
	`${violation.tokenId}\u0000${violation.constraintId}\u0000${violation.code ?? ''}\u0000${violation.severity}`;

/**
 * Fill in the violations each node gains or loses. Staged `add`/`override`/`reset`
 * changes can alter an operation's `reason` without moving `[value, resolvedValue]`,
 * so nodes touched by them are checked even when `VALUE_EFFECTS` did not fire.
 */
async function diffViolations(
	nodes: ImpactNode[],
	owners: Map<string, string | undefined>,
	beforeScope: AnalysisScope,
	afterScope: AnalysisScope,
	checkUnchanged: boolean,
): Promise<void> {
	for (const entry of nodes) {
		const moved = entry.tokens.some((token) => VALUE_EFFECTS.has(token.effect));
		if (entry.error || (!moved && !checkUnchanged)) continue;
		const target = { id: entry.id, owner: owners.get(entry.id) };
		const was = (await nodeViolations(beforeScope, target, undefined)) ?? [];
		const now = (await nodeViolations(afterScope, target, undefined)) ?? [];
		const wasKeys = new Set(was.map(violationKey));
		const nowKeys = new Set(now.map(violationKey));
		entry.violations.introduced = now.filter((violation) => !wasKeys.has(violationKey(violation)));
		entry.violations.resolved = was.filter((violation) => !nowKeys.has(violationKey(violation)));
	}
}

function summarize(nodes: ImpactNode[], violationsChecked: boolean): Output['summary'] {
	const effects: Record<ImpactEffect, number> = {
		changes: 0,
		added: 0,
		removed: 0,
		shielded: 0,
		unaffected: 0,
		unresolved: 0,
	};
	const summary = {
		nodes: nodes.length,
		effects,
		violationsIntroduced: 0,
		violationsResolved: 0,
		breakingNodes: 0,
		violationsChecked,
	};
	for (const entry of nodes) {
		effects[entry.effect] += 1;
		summary.violationsIntroduced += entry.violations.introduced.length;
		summary.violationsResolved += entry.violations.resolved.length;
		if (entry.violations.introduced.length > 0) summary.breakingNodes += 1;
	}
	return summary;
}

/** One line for the result's reasoning, e.g. "1 changed, 34 shielded; 0 violation(s) introduced" */
export function describeImpactSummary(summary: Output['summary']): string {
	const { effects } = summary;
	const parts = [`${effects.changes} changed`];
	if (effects.removed > 0) parts.push(`${effects.removed} lose the token`);
	if (effects.added > 0) parts.push(`${effects.added} gain the token`);
	parts.push(`${effects.shielded} shielded`);
	if (effects.unresolved > 0) parts.push(`${effects.unresolved} unresolved`);
	const violations = summary.violationsChecked
		? `; ${summary.violationsIntroduced} violation(s) introduced, ${summary.violationsResolved} resolved`
		: '';
	return `${parts.join(', ')}${violations}`;
}

/** A preview's report and the node the changes were staged on */
export interface ChangeImpact {
	report: ChangeImpactReport;
	node: Node;
}

/**
 * Preview token changes on a node without writing them (`violet-change-impact`). Each change is
 * staged in order through `addToken`, `overrideToken`, `subtractToken` or `resetToken` on an
 * overlay, drawing from `stamp` as a real change would. Throws `NodeNotFoundError` for a missing
 * node, `ChangePreviewError` for a change its function refuses, and a `VALIDATION_ERROR`
 * `TokenDomainError` when the change reaches more than `MAX_MATRIX_NODES` nodes. A bound caller's
 * changes stay inside its branch, and the preview covers only the branch's nodes.
 */
export async function analyzeChangeImpact(
	scope: AnalysisScope,
	rawInput: ChangeImpactInput,
	stamp: MutationStamp,
): Promise<ChangeImpact> {
	const { db } = scope;
	const bound = scope.bound ?? null;
	const input = ChangeImpactInputSchema.parse(rawInput);

	// A node outside the branch is refused as a missing one is, before the store is read
	assertInBoundSubtree(bound, input.nodeId);
	const node = await db.getNode(input.nodeId);
	if (!node || node.deletedAt) {
		throw new NodeNotFoundError(input.nodeId);
	}

	// Stage each change through its own token change function, in order, so later
	// changes see earlier ones and invalid changes fail the same way
	const overlay = new OverlayDatabase(db);
	const stagingScope: AnalysisScope = { db: overlay.stagingView(), bound };
	const changes: ImpactChange[] = [];
	for (const change of input.changes) {
		changes.push(await stageChange(input.nodeId, change, stagingScope, stamp));
	}

	// The affected set: descendants, then mix-ins and borrows of anything affected
	const live = (await selectSubtree(db)) ?? [];
	const copySources = new Map<string, string[]>();
	for (const candidate of live) {
		const sources = (await db.getOperations(candidate.id))
			.filter((op) => op.type === 'copy' && op.fromNode)
			.map((op) => op.fromNode as string);
		if (sources.length > 0) copySources.set(candidate.id, sources);
	}
	const reach = affectedNodes(input.nodeId, live, copySources);
	// Cut the preview to the caller's bound branch before counting or capping nodes
	const columns = live.filter(
		(candidate) => reach.has(candidate.id) && (!bound || bound.liveIds.has(candidate.id)),
	);
	if (columns.length > MAX_MATRIX_NODES) {
		throw new TokenDomainError(
			ErrorCodes.VALIDATION_ERROR,
			`The change reaches ${columns.length} nodes (max ${MAX_MATRIX_NODES})`,
			'Preview the change on a node lower in the hierarchy',
		);
	}

	// Every change is staged by now, so each side can cache its resolutions
	// for the rest of this run (the matrix and the violation diff share them)
	// Each field by property: a spread drops a store a host defines as a getter (#4459)
	const beforeScope = withResolutionCache({
		db: scope.db,
		resolutionCache: scope.resolutionCache,
		bound,
	});
	const afterScope = withResolutionCache<AnalysisScope>({ db: overlay, bound });
	const before = await computeTokenMatrix(beforeScope, columns);
	const after = await computeTokenMatrix(afterScope, columns);
	const changed = {
		id: input.nodeId,
		ancestors: new Set(await db.getAncestryChain(input.nodeId)),
	};
	const changedTokens = [...new Set(changes.map((change) => change.tokenId))];
	const nodes = compareNodes(before, after, reach, changedTokens, changed, bound);
	if (input.includeViolations) {
		const owners = new Map(columns.map((column) => [column.id, column.owner]));
		const hasReasonAffectingChange = changes.some(
			(change) => change.type === 'add' || change.type === 'override' || change.type === 'reset',
		);
		await diffViolations(nodes, owners, beforeScope, afterScope, hasReasonAffectingChange);
	}
	const summary = summarize(nodes, input.includeViolations);

	return {
		report: {
			nodeId: input.nodeId,
			changes,
			nodes,
			apply: changes.map((change) => applyStep(input.nodeId, change)),
			summary,
		},
		node: redactNodeForScope(node, bound),
	};
}
