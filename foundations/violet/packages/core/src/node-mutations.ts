/**
 * Node changes as plain functions of a store: creating a node and checking its deprecation plan.
 * Each validates the change as the `violet-node-*` command does, writes it with its audit event,
 * and throws `NodeNotFoundError` or `TokenDomainError` where the command fails (a `ZodError` for
 * malformed input, and a store's own errors, pass through). Worker-safe: no Node built-ins.
 */

import { z } from 'zod';
import {
	type AnalysisScope,
	NodeNotFoundError,
	assertInBoundNamespace,
	assertInBoundSubtree,
	boundNodeIdPrefix,
} from './analysis/scope.js';
import type { Database } from './storage.js';
import type { MutationStamp } from './token-mutations.js';
import { TokenDomainError } from './tokens.js';
import { ErrorCodes } from './types/error-codes.js';
import { CreateNodeInputSchema, type Node } from './types/node.js';

/** A node's deprecation plan: the day it goes away and the node that replaces it */
export interface DeprecationPlan {
	sunsetAt?: string | null;
	replacedBy?: string | null;
}

/** A doubt about a deprecation plan, which is stored all the same */
export interface DeprecationWarning {
	code: 'SUNSET_WITHOUT_REPLACEMENT' | 'REPLACEMENT_DEPRECATED';
	message: string;
	severity: 'warning';
	details: Record<string, string>;
}

/**
 * Check the plan a node will have after a write (#117). The replacement must be another node that
 * exists, or this throws. A sunset date with no replacement, and a replacement that is itself
 * deprecated, are allowed but returned as warnings: the same cases `violet-analyze-health` flags.
 */
export async function checkDeprecationPlan(
	db: Database,
	nodeId: string,
	plan: DeprecationPlan,
): Promise<DeprecationWarning[]> {
	const warnings: DeprecationWarning[] = [];
	let replacement: Node | null = null;
	if (plan.replacedBy) {
		if (plan.replacedBy === nodeId) {
			throw new TokenDomainError(
				ErrorCodes.VALIDATION_ERROR,
				'A node cannot replace itself',
				'Set replacedBy to the node that takes over from this one',
			);
		}
		replacement = await db.getNode(plan.replacedBy);
		if (!replacement || replacement.deletedAt) {
			throw new NodeNotFoundError(
				plan.replacedBy,
				`Replacement node '${plan.replacedBy}' not found`,
				`Use 'violet-node-list' to see available nodes, or create the replacement first`,
				'replacedBy',
			);
		}
	}
	if (plan.sunsetAt && !plan.replacedBy) {
		warnings.push({
			code: 'SUNSET_WITHOUT_REPLACEMENT',
			message: `'${nodeId}' goes away on ${plan.sunsetAt}, but no node replaces it`,
			severity: 'warning',
			details: { sunsetAt: plan.sunsetAt },
		});
	}
	if (replacement?.status === 'deprecated') {
		warnings.push({
			code: 'REPLACEMENT_DEPRECATED',
			message: `The replacement '${replacement.id}' is itself deprecated`,
			severity: 'warning',
			details: {
				replacedBy: replacement.id,
				...(replacement.sunsetAt ? { replacementSunsetAt: replacement.sunsetAt } : {}),
			},
		});
	}
	return warnings;
}

/** A URL-safe node id made from a name; empty when the name has no letters or digits */
export function generateNodeId(name: string): string {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-|-$/g, '');
}

/**
 * Input for creating a node. `parentId` has no default, so an omitted parent (the bound node for a
 * bound caller, otherwise a root) is told apart from an explicit `null` (a root node, which a bound
 * caller cannot create).
 */
export const NodeCreateInputSchema = CreateNodeInputSchema.extend({
	parentId: z.string().min(1).nullable().optional(),
});

export type NodeCreateInput = z.input<typeof NodeCreateInputSchema>;

/** A created node and the doubts about its deprecation plan */
export interface NodeCreation {
	node: Node;
	warnings: DeprecationWarning[];
}

/**
 * Create a node, as `violet-node-create` does. A bound caller (`scope.bound`) names only nodes of
 * its branch as parent, includes and replacement, creates under its own node when no parent is
 * given, and makes ids under its node's prefix (`client-a.web`). Draws the time, then the audit
 * event's id, from `stamp` once the node is valid.
 */
export async function createNode(
	scope: AnalysisScope,
	rawInput: NodeCreateInput,
	stamp: MutationStamp,
): Promise<NodeCreation> {
	const { db, bound } = scope;
	const input = NodeCreateInputSchema.parse(rawInput);

	if (bound) {
		// The nodes a bound caller names, refused as the registry refuses them (#3631)
		if (typeof input.parentId === 'string') assertInBoundSubtree(bound, input.parentId);
		for (const includeId of input.includes ?? []) assertInBoundSubtree(bound, includeId);
		if (input.replacedBy) assertInBoundSubtree(bound, input.replacedBy);
		if (!bound.live) throw new NodeNotFoundError(bound.rootId);
		if (input.parentId === null) {
			throw new TokenDomainError(
				ErrorCodes.OPERATION_NOT_ALLOWED,
				`A key bound to node '${bound.rootId}' cannot create a root node outside its branch`,
				`Set parentId to '${bound.rootId}' or one of its descendants`,
				{ retryable: false },
			);
		}
	}
	const parentId: string | null = bound
		? (input.parentId ?? bound.rootId)
		: (input.parentId ?? null);

	// Generate the id if none is given; a bound caller's ids live under its node's prefix (#3858)
	const generated = input.id ? '' : generateNodeId(input.name);
	if (bound && !input.id && !generated) {
		throw new TokenDomainError(
			ErrorCodes.VALIDATION_ERROR,
			`No node id can be made from the name '${input.name}'`,
			`Give a name with letters or digits, or an id that starts with '${boundNodeIdPrefix(bound.rootId)}'`,
			{ retryable: false },
		);
	}
	const nodeId = input.id || (bound ? `${boundNodeIdPrefix(bound.rootId)}${generated}` : generated);
	assertInBoundNamespace(bound, nodeId);

	if (await db.getNode(nodeId)) {
		const canUpdate = !bound || bound.allIds.has(nodeId);
		throw new TokenDomainError(
			ErrorCodes.NODE_ALREADY_EXISTS,
			`Node '${nodeId}' already exists`,
			canUpdate
				? `Use 'violet-node-update' to modify an existing node, or choose a different ID`
				: 'Choose a different node ID',
		);
	}

	if (parentId) {
		if (!(await db.getNode(parentId))) {
			throw new TokenDomainError(
				ErrorCodes.INVALID_PARENT,
				`Parent node '${parentId}' not found`,
				'Create the parent node first, or use null for a root node',
			);
		}
		// A new node cannot be its own ancestor, but check all the same
		const ancestry = await db.getAncestryChain(parentId);
		if (ancestry.includes(nodeId)) {
			throw new TokenDomainError(
				ErrorCodes.CIRCULAR_REFERENCE,
				'Creating this node would create a circular reference',
				'Check the node hierarchy',
			);
		}
	}

	for (const includeId of input.includes ?? []) {
		if (!(await db.getNode(includeId))) {
			throw new NodeNotFoundError(
				includeId,
				`Include node '${includeId}' not found`,
				'Make sure all include nodes exist before creating this node',
				'includes',
			);
		}
	}

	const warnings = await checkDeprecationPlan(db, nodeId, input);

	const now = stamp.now();
	const node: Node = {
		id: nodeId,
		name: input.name,
		...(input.description !== undefined ? { description: input.description } : {}),
		parentId,
		type: input.type ?? 'custom',
		owner: input.owner,
		status: input.status ?? 'active',
		...(input.sunsetAt ? { sunsetAt: input.sunsetAt } : {}),
		...(input.replacedBy ? { replacedBy: input.replacedBy } : {}),
		includes: input.includes ?? [],
		includePolicy: input.includePolicy ?? 'merge',
		tags: input.tags ?? [],
		createdAt: now,
		updatedAt: now,
		deletedAt: null,
	};

	// The store gets its own arrays, so editing the returned node cannot change the stored one
	await db.createNode({ ...node, includes: [...node.includes], tags: [...node.tags] });
	await db.addAuditEvent({
		id: stamp.id(),
		timestamp: now,
		eventType: 'node_created',
		actor: stamp.actor || 'system',
		targetNode: nodeId,
		targetToken: null,
		oldValue: null,
		newValue: JSON.stringify(node),
		metadata: null,
	});

	return { node, warnings };
}

/** What `createNode` did, as the command reports it */
export function describeNodeCreation(node: Node): string {
	return `Created node '${node.id}' ${
		node.parentId ? `as child of '${node.parentId}'` : 'as root node'
	}`;
}
