/**
 * Protected-node write guards (Hosted Violet phase E2, #3633).
 *
 * A node marked `protected: true` takes token changes only through a proposal approved by a second
 * key (`changes:approve`). Protection covers what the node resolves, not only writes directly on
 * it: a direct write on an ancestor, an included node, or a copy source that would change what a
 * protected node resolves is refused with `OPERATION_NOT_ALLOWED`.
 *
 * For a bound key whose write would affect a protected node outside its branch, the refusal never
 * names that node or gives a count of outside protected nodes (proposal section 10).
 */

import {
	type ImpactChange,
	type ResolvedBoundScope,
	affectedNodes,
	collectCopySources,
} from '@lushly-dev/violet-core/analysis';
import {
	OverlayDatabase,
	ResolutionCache,
	TokenDomainError,
	type TokenFileImportInput,
	addToken,
	importTokenFile,
	overrideToken,
	resetToken,
	resolveNodeTokenMap,
	subtractToken,
} from '@lushly-dev/violet-core/engine';
import type { Node } from '@lushly-dev/violet-core/types';
import type { Database } from '@lushly-dev/violet-core/worker';
import type { z } from 'zod';
import { type CommandResult, ErrorCodes, failure } from '../../types/command-result.js';
import { CHANGES_APPROVE_SCOPE } from '../call-scope.js';
import { mutationStamp } from '../context-sources.js';
import { collectRefs, coreScope, resolveBoundScope } from '../node-scope.js';
import { type CommandContext, VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';

/** Signature of one node's resolved token values for before/after comparison. */
async function tokenSnapshot(
	db: Database,
	nodeId: string,
	cache: ResolutionCache,
): Promise<string> {
	try {
		const map = await resolveNodeTokenMap(db, nodeId, cache);
		const entries = [...map.entries()]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([id, token]) => [
				id,
				token.value,
				token.resolvedValue,
				token.referenceError?.code ?? null,
			]);
		return JSON.stringify({ ok: true, entries });
	} catch (error) {
		return JSON.stringify({
			ok: false,
			message: error instanceof Error ? error.message : String(error),
		});
	}
}

/** Build a refusal message without naming or counting protected nodes outside a bound caller's branch. */
function protectedMessage(
	bound: ResolvedBoundScope | null,
	affectedProtected: readonly string[],
	targetNodeId: string,
	verb: string,
): string {
	if (affectedProtected.length === 1 && affectedProtected[0] === targetNodeId) {
		return `Node '${targetNodeId}' is protected and cannot be ${verb} directly`;
	}
	if (!bound) {
		const names = affectedProtected.map((id) => `'${id}'`).join(', ');
		return `This change would affect protected node${affectedProtected.length > 1 ? 's' : ''} ${names} and cannot be ${verb} directly`;
	}
	const visible = affectedProtected.filter((id) => bound.liveIds.has(id));
	const hasOutside = visible.length < affectedProtected.length;
	if (hasOutside) {
		// Never name or count protected nodes outside the caller's bound branch (proposal §10)
		return `This change would affect a protected node and cannot be ${verb} directly`;
	}
	const names = visible.map((id) => `'${id}'`).join(', ');
	return `This change would affect protected node${visible.length > 1 ? 's' : ''} ${names} and cannot be ${verb} directly`;
}

function refuseWithProposal(
	bound: ResolvedBoundScope | null,
	affectedProtected: readonly string[],
	targetNodeId: string,
): CommandResult<never> {
	return failure({
		code: ErrorCodes.OPERATION_NOT_ALLOWED,
		message: protectedMessage(bound, affectedProtected, targetNodeId, 'modified'),
		suggestion: `Propose this change with 'violet-proposal-create' so a second key with '${CHANGES_APPROVE_SCOPE}' can review and apply it`,
		retryable: false,
	});
}

function refuseNeedsUnprotect(
	bound: ResolvedBoundScope | null,
	affectedProtected: readonly string[],
	targetNodeId: string,
	verb: string,
): CommandResult<never> {
	return failure({
		code: ErrorCodes.OPERATION_NOT_ALLOWED,
		message: protectedMessage(bound, affectedProtected, targetNodeId, verb),
		suggestion: `Have a key with '${CHANGES_APPROVE_SCOPE}' clear 'protected' via 'violet-node-update', make the change, then re-enable protection`,
		retryable: false,
	});
}

/** Find live protected nodes reachable from `nodeId`, or null when no protected node exists in reach. */
async function protectedNodesInReach(
	db: Database,
	nodeId: string,
): Promise<{ target: Node; protectedInReach: Node[]; live: Node[] } | null> {
	const allStored = await db.listNodes();
	const live = allStored.filter((n) => !n.deletedAt);
	if (!live.some((n) => n.protected)) return null;
	const target = live.find((n) => n.id === nodeId);
	if (!target) return null;
	if (target.protected) return { target, protectedInReach: [target], live };
	// Traverse all stored nodes (including soft-deleted intermediates that resolveChainState still
	// follows through stored copy/include edges), then filter the reached set to live protected nodes.
	const copySources = await collectCopySources(db, allStored);
	const reach = affectedNodes(nodeId, allStored, copySources);
	const protectedInReach = live.filter((n) => n.protected && reach.has(n.id));
	if (protectedInReach.length === 0) return null;
	return { target, protectedInReach, live };
}

/** Which nodes in `protectedInReach` resolve differently on `afterDb` than on `beforeDb`. */
async function changedProtectedNodes(
	beforeDb: Database,
	afterDb: Database,
	protectedInReach: readonly Node[],
): Promise<string[]> {
	const beforeCache = new ResolutionCache(beforeDb);
	const afterCache = new ResolutionCache(afterDb);
	const changed: string[] = [];
	for (const node of protectedInReach) {
		const before = await tokenSnapshot(beforeDb, node.id, beforeCache);
		const after = await tokenSnapshot(afterDb, node.id, afterCache);
		if (before !== after) {
			changed.push(node.id);
		}
	}
	return changed;
}

/**
 * Guard for direct token changes that proposals can carry (`violet-token-add`,
 * `violet-token-override`, `violet-token-subtract`, `violet-token-reset`).
 */
export async function refuseIfProtectedTokenChange(
	context: CommandContext,
	bound: ResolvedBoundScope | null,
	nodeId: string,
	change: ImpactChange,
): Promise<CommandResult<never> | null> {
	const found = await protectedNodesInReach(context.db, nodeId);
	if (!found) return null;
	if (found.target.protected) {
		return refuseWithProposal(bound, [found.target.id], nodeId);
	}

	const overlay = new OverlayDatabase(context.db);
	const stagingScope = { db: overlay.stagingView() };
	const stamp = mutationStamp(context);
	try {
		switch (change.type) {
			case 'add':
				await addToken(stagingScope, { nodeId, ...change }, stamp);
				break;
			case 'override':
				await overrideToken(stagingScope, { nodeId, ...change }, stamp);
				break;
			case 'subtract':
				await subtractToken(stagingScope, { nodeId, ...change }, stamp);
				break;
			case 'reset':
				await resetToken(stagingScope, { nodeId, ...change }, stamp);
				break;
		}
	} catch (error) {
		// Let the command handler return its own validation / token-not-found error
		if (error instanceof TokenDomainError) return null;
		throw error;
	}

	const affected = await changedProtectedNodes(context.db, overlay, found.protectedInReach);
	return affected.length > 0 ? refuseWithProposal(bound, affected, nodeId) : null;
}

/** Serialize a direct write (or protection toggle) against concurrent tree writes and proposal applies. */
export function withTreeWriteLock<T>(context: CommandContext, fn: () => Promise<T>): Promise<T> {
	return context.db.transaction(fn, { lockTree: true });
}

/**
 * Resolve bound scope, verify protected-node guards, and run a direct token mutation atomically
 * under the tree write lock so no concurrent `protected: true` toggle can race with the write.
 */
export async function runProtectedTokenMutation<T>(
	context: CommandContext,
	nodeId: string,
	change: ImpactChange,
	run: (
		scope: ReturnType<typeof coreScope>,
		bound: ResolvedBoundScope | null,
	) => Promise<CommandResult<T>>,
): Promise<CommandResult<T>> {
	return withTreeWriteLock(context, async () => {
		const bound = await resolveBoundScope(context);
		const refusal = await refuseIfProtectedTokenChange(context, bound, nodeId, change);
		if (refusal) return refusal;
		return run(coreScope(context, bound), bound);
	});
}

/** Define a direct token mutation command guarded by protected-node checks and tree write locking. */
export function defineProtectedTokenCommand<TInputSchema extends z.ZodTypeAny, TOutput>(spec: {
	name: string;
	description: string;
	inputSchema: TInputSchema;
	outputSchema: z.ZodType<TOutput>;
	toChange: (input: z.infer<TInputSchema>) => { nodeId: string; change: ImpactChange };
	execute: (
		input: z.infer<TInputSchema>,
		scope: ReturnType<typeof coreScope>,
		bound: ResolvedBoundScope | null,
		context: CommandContext,
	) => Promise<CommandResult<TOutput>>;
	examples?: Array<{ description: string; input: z.input<TInputSchema> }>;
}) {
	return defineVioletCommand<TInputSchema, TOutput>({
		name: spec.name,
		description: spec.description,
		category: 'token',
		mutation: true,
		expose: VIOLET_EXPOSE,
		nodeScope: { mode: 'subtree', refs: (input) => collectRefs(input.nodeId as string) },
		inputSchema: spec.inputSchema,
		outputSchema: spec.outputSchema,
		...(spec.examples ? { examples: spec.examples } : {}),
		async handler(rawInput, context: CommandContext) {
			const input = spec.inputSchema.parse(rawInput);
			const { nodeId, change } = spec.toChange(input);
			return runProtectedTokenMutation(context, nodeId, change, (scope, bound) =>
				spec.execute(input, scope, bound, context),
			);
		},
	});
}

/** Guard for `violet-import-json` (proposals can carry add/override token writes). */
export async function refuseIfProtectedJsonImport(
	context: CommandContext,
	bound: ResolvedBoundScope | null,
	input: TokenFileImportInput,
): Promise<CommandResult<never> | null> {
	if (input.dryRun) return null;
	const found = await protectedNodesInReach(context.db, input.targetNode);
	if (!found) return null;
	if (found.target.protected) {
		return refuseWithProposal(bound, [found.target.id], input.targetNode);
	}

	const overlay = new OverlayDatabase(context.db);
	try {
		await importTokenFile(
			{ db: overlay.stagingView(), bound: null },
			{ ...input, dryRun: false },
			mutationStamp(context),
		);
	} catch (error) {
		if (error instanceof TokenDomainError) return null;
		throw error;
	}

	const affected = await changedProtectedNodes(context.db, overlay, found.protectedInReach);
	return affected.length > 0 ? refuseWithProposal(bound, affected, input.targetNode) : null;
}

/** Guard for `violet-token-copy` (cannot be proposed; requires unprotecting first). */
export async function refuseIfProtectedCopy(
	context: CommandContext,
	bound: ResolvedBoundScope | null,
	input: { nodeId: string; tokenId: string; fromNode: string; asTokenId?: string },
): Promise<CommandResult<never> | null> {
	const found = await protectedNodesInReach(context.db, input.nodeId);
	if (!found) return null;
	if (found.target.protected) {
		return refuseNeedsUnprotect(bound, [found.target.id], input.nodeId, 'modified');
	}

	const overlay = new OverlayDatabase(context.db);
	const view = overlay.stagingView();
	await view.appendOperation({
		id: 'sim-copy',
		nodeId: input.nodeId,
		type: 'copy',
		tokenId: input.tokenId,
		value: null,
		metadata: null,
		fromNode: input.fromNode,
		asTokenId: input.asTokenId ?? null,
		toAncestor: null,
		reason: null,
		author: null,
		createdAt: '2026-01-01T00:00:00.000Z',
	});

	const affected = await changedProtectedNodes(context.db, overlay, found.protectedInReach);
	return affected.length > 0
		? refuseNeedsUnprotect(bound, affected, input.nodeId, 'modified')
		: null;
}

/** Guard for `violet-token-remove` (cannot be proposed; requires unprotecting first). */
export async function refuseIfProtectedOperationRemoval(
	context: CommandContext,
	bound: ResolvedBoundScope | null,
	nodeId: string,
	removingOpIds: ReadonlySet<string>,
): Promise<CommandResult<never> | null> {
	const found = await protectedNodesInReach(context.db, nodeId);
	if (!found) return null;
	if (found.target.protected) {
		return refuseNeedsUnprotect(bound, [found.target.id], nodeId, 'modified');
	}

	const removalView: Database = Object.create(context.db);
	removalView.getOperations = async (id: string) => {
		const ops = await context.db.getOperations(id);
		return id === nodeId ? ops.filter((op) => !removingOpIds.has(op.id)) : ops;
	};

	const affected = await changedProtectedNodes(context.db, removalView, found.protectedInReach);
	return affected.length > 0 ? refuseNeedsUnprotect(bound, affected, nodeId, 'modified') : null;
}

/** Guard for `violet-node-update` when `includes` or `includePolicy` changes. */
export async function refuseIfProtectedIncludesUpdate(
	context: CommandContext,
	bound: ResolvedBoundScope | null,
	nodeId: string,
	nextIncludes: string[],
	nextIncludePolicy: Node['includePolicy'],
): Promise<CommandResult<never> | null> {
	const found = await protectedNodesInReach(context.db, nodeId);
	if (!found) return null;
	if (found.target.protected) {
		return refuseNeedsUnprotect(bound, [found.target.id], nodeId, 'modified');
	}

	const updatedNode: Node = {
		...found.target,
		includes: nextIncludes,
		includePolicy: nextIncludePolicy,
	};
	const nodeOverlay: Database = Object.create(context.db);
	nodeOverlay.getNode = async (id: string) =>
		id === nodeId ? updatedNode : context.db.getNode(id);
	nodeOverlay.listNodes = async (parentId?: string | null) =>
		(await context.db.listNodes(parentId)).map((n) => (n.id === nodeId ? updatedNode : n));

	const affected = await changedProtectedNodes(context.db, nodeOverlay, found.protectedInReach);
	return affected.length > 0 ? refuseNeedsUnprotect(bound, affected, nodeId, 'modified') : null;
}

/** Guard for `violet-node-delete` when the node, a deleted descendant, or a dependent is protected. */
export async function refuseIfProtectedDelete(
	context: CommandContext,
	bound: ResolvedBoundScope | null,
	rootId: string,
	deletedNodeIds: readonly string[],
): Promise<CommandResult<never> | null> {
	const allStored = await context.db.listNodes();
	const live = allStored.filter((n) => !n.deletedAt);
	if (!live.some((n) => n.protected)) return null;

	const deletedSet = new Set(deletedNodeIds);
	const protectedDeleted = live.filter((n) => n.protected && deletedSet.has(n.id)).map((n) => n.id);
	if (protectedDeleted.length > 0) {
		return refuseNeedsUnprotect(bound, protectedDeleted, rootId, 'deleted');
	}

	// Also refuse if a live protected node outside the deleted set includes or copies from a deleted
	// node (including through soft-deleted intermediates that resolveChainState still follows)
	const copySources = await collectCopySources(context.db, allStored);
	const protectedDependents = new Set<string>();
	for (const id of deletedNodeIds) {
		const reach = affectedNodes(id, allStored, copySources);
		for (const candidate of live) {
			if (candidate.protected && !deletedSet.has(candidate.id) && reach.has(candidate.id)) {
				protectedDependents.add(candidate.id);
			}
		}
	}
	if (protectedDependents.size > 0) {
		return refuseNeedsUnprotect(bound, [...protectedDependents], rootId, 'deleted');
	}
	return null;
}

/** Guard for `violet-constraint-set` when the node or any live descendant is protected. */
export async function refuseIfProtectedConstraintSet(
	context: CommandContext,
	bound: ResolvedBoundScope | null,
	nodeId: string,
): Promise<CommandResult<never> | null> {
	const live = (await context.db.listNodes()).filter((n) => !n.deletedAt);
	if (!live.some((n) => n.protected)) return null;
	const target = live.find((n) => n.id === nodeId);
	if (!target) return null;
	if (target.protected) {
		return refuseNeedsUnprotect(bound, [target.id], nodeId, 'modified');
	}
	const descendants = (await context.db.getDescendants(nodeId)).filter(
		(n) => !n.deletedAt && n.protected,
	);
	if (descendants.length > 0) {
		return refuseNeedsUnprotect(
			bound,
			descendants.map((d) => d.id),
			nodeId,
			'modified',
		);
	}
	return null;
}

/** Guard for `violet-specimen-set` when the tree root holding the specimen map is protected. */
export async function refuseIfProtectedSpecimenSet(
	context: CommandContext,
	bound: ResolvedBoundScope | null,
	rootId: string,
): Promise<CommandResult<never> | null> {
	const root = await context.db.getNode(rootId);
	if (!root?.protected) return null;
	return refuseNeedsUnprotect(bound, [rootId], rootId, 'modified');
}
