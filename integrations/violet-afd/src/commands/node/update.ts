import {
	formatPathForScope,
	isVisibleSource,
	redactNodeForScope,
} from '@lushly-dev/violet-core/analysis';
import { findDependencyPath } from '@lushly-dev/violet-core/engine';
import { NodeSchema, UpdateNodeInputSchema } from '@lushly-dev/violet-core/types';
import { z } from 'zod';
import { ErrorCodes, failure, success } from '../../types/command-result.js';
import { checkApproveWriteSeparation } from '../call-scope.js';
import { contextId, contextNow } from '../context-sources.js';
import { collectRefs, resolveBoundScope } from '../node-scope.js';
import { refuseIfProtectedIncludesUpdate, withTreeWriteLock } from '../proposals/protection.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';
import { checkDeprecationPlan } from './deprecation.js';

/**
 * Input schema for violet-node-update command
 */
const InputSchema = z.object({
	id: z.string().min(1),
	updates: UpdateNodeInputSchema,
});

/**
 * Output schema for violet-node-update command
 */
const OutputSchema = z.object({
	node: NodeSchema,
	changedFields: z.array(z.string()),
});

type Output = z.infer<typeof OutputSchema>;

/**
 * violet-node-update command
 *
 * Update a node's properties.
 */
export const nodeUpdateCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-node-update',
	description: 'Update a node in the design system tree',
	category: 'node',
	mutation: true,
	expose: VIOLET_EXPOSE,
	nodeScope: {
		mode: 'subtree',
		refs: (input) => {
			const u = (input.updates ?? {}) as Record<string, unknown>;
			return collectRefs(
				input.id as string,
				u.includes as string[] | undefined,
				typeof u.replacedBy === 'string' ? u.replacedBy : undefined,
			);
		},
	},
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		const { db, actor } = context;

		// Parse input to apply defaults
		const input = InputSchema.parse(rawInput);
		if (input.updates.protected !== undefined) {
			const separationRefusal = checkApproveWriteSeparation(context.scope);
			if (separationRefusal) return separationRefusal;
		}
		return withTreeWriteLock(context, async () => {
			const bound = await resolveBoundScope(context);

			const node = await db.getNode(input.id);

			if (!node) {
				return failure({
					code: ErrorCodes.NODE_NOT_FOUND,
					message: `Node '${input.id}' not found`,
					suggestion: `Use 'violet-node-list' to see available nodes`,
				});
			}

			if (node.deletedAt) {
				return failure({
					code: ErrorCodes.NODE_NOT_FOUND,
					message: `Node '${input.id}' has been deleted`,
					suggestion: 'Deleted nodes cannot be updated. Contact an admin to restore.',
				});
			}

			// Validate includes if being updated
			if (input.updates.includes) {
				for (const includeId of input.updates.includes) {
					// Prevent self-reference
					if (includeId === input.id) {
						return failure({
							code: ErrorCodes.CIRCULAR_REFERENCE,
							message: 'Node cannot include itself',
							suggestion: `Remove '${input.id}' from the includes list`,
						});
					}

					const includeNode = await db.getNode(includeId);
					if (!includeNode) {
						return failure({
							code: ErrorCodes.NODE_NOT_FOUND,
							message: `Include node '${includeId}' not found`,
							suggestion: 'Make sure all include nodes exist',
						});
					}

					// Check for circular reference. Resolving a node depends on its parent
					// chain, its includes, and its copy sources, so the include would be
					// circular if input.id is reachable from includeId through ANY of those
					// edges (e.g. a parent including its own descendant).
					const cyclePath = await findDependencyPath(db, includeId, input.id);
					if (cyclePath) {
						return failure({
							code: ErrorCodes.CIRCULAR_REFERENCE,
							message: `Including '${includeId}' would create a circular reference`,
							suggestion: `'${includeId}' already depends on '${input.id}' (${formatPathForScope(cyclePath, bound)}) through parent, include, or copy relationships`,
						});
					}
				}
			}

			// The plan the node will have, so a write that leaves it alone still warns about it.
			// When a bound caller leaves an existing out-of-scope replacedBy untouched, skip checking
			// it so updating an unrelated field cannot leak a sibling replacement's status or deletion.
			const effectiveReplacedBy =
				input.updates.replacedBy === undefined
					? bound && node.replacedBy && !isVisibleSource(bound, node.replacedBy)
						? undefined
						: node.replacedBy
					: input.updates.replacedBy;
			const plan = await checkDeprecationPlan(db, input.id, {
				sunsetAt: input.updates.sunsetAt === undefined ? node.sunsetAt : input.updates.sunsetAt,
				replacedBy: effectiveReplacedBy,
			});
			if ('error' in plan) return failure(plan.error);
			const warnings = [...plan.warnings];

			// Track what changed
			const changedFields: string[] = [];
			const oldNode = { ...node };

			// Apply updates
			const now = contextNow(context);
			const updates: Partial<typeof node> = {
				updatedAt: now,
			};

			if (input.updates.name !== undefined && input.updates.name !== node.name) {
				updates.name = input.updates.name;
				changedFields.push('name');
			}
			if (
				input.updates.description !== undefined &&
				input.updates.description !== node.description
			) {
				updates.description = input.updates.description;
				changedFields.push('description');
			}
			if (input.updates.type !== undefined && input.updates.type !== node.type) {
				updates.type = input.updates.type;
				changedFields.push('type');
			}
			if (input.updates.owner !== undefined && input.updates.owner !== node.owner) {
				updates.owner = input.updates.owner;
				changedFields.push('owner');
			}
			if (input.updates.status !== undefined && input.updates.status !== node.status) {
				updates.status = input.updates.status;
				changedFields.push('status');
			}
			if (
				input.updates.sunsetAt !== undefined &&
				input.updates.sunsetAt !== (node.sunsetAt ?? null)
			) {
				updates.sunsetAt = input.updates.sunsetAt;
				changedFields.push('sunsetAt');
			}
			if (
				input.updates.replacedBy !== undefined &&
				input.updates.replacedBy !== (node.replacedBy ?? null)
			) {
				updates.replacedBy = input.updates.replacedBy;
				changedFields.push('replacedBy');
			}
			if (
				input.updates.includes !== undefined &&
				JSON.stringify(input.updates.includes) !== JSON.stringify(node.includes)
			) {
				updates.includes = input.updates.includes;
				changedFields.push('includes');
			}
			if (
				input.updates.includePolicy !== undefined &&
				input.updates.includePolicy !== node.includePolicy
			) {
				updates.includePolicy = input.updates.includePolicy;
				changedFields.push('includePolicy');
			}
			if (
				input.updates.tags !== undefined &&
				JSON.stringify(input.updates.tags) !== JSON.stringify(node.tags)
			) {
				updates.tags = input.updates.tags;
				changedFields.push('tags');
			}
			if (
				input.updates.protected !== undefined &&
				input.updates.protected !== Boolean(node.protected)
			) {
				updates.protected = input.updates.protected;
				changedFields.push('protected');
			}

			if (changedFields.length === 0) {
				return success(
					{ node: redactNodeForScope(node, bound), changedFields: [] },
					{
						reasoning: 'No changes detected',
						...(warnings.length > 0 ? { warnings } : {}),
					},
				);
			}

			// Changing includes or includePolicy on a protected node (or a node a protected node reads from)
			// requires taking protection off first with a changes:approve key (proposal 5.3)
			if (updates.includes !== undefined || updates.includePolicy !== undefined) {
				const refusal = await refuseIfProtectedIncludesUpdate(
					context,
					bound,
					input.id,
					updates.includes ?? node.includes,
					updates.includePolicy ?? node.includePolicy,
				);
				if (refusal) return refusal;
			}

			// Deprecating a node other nodes name as their replacement leaves them pointing at it
			if (updates.status === 'deprecated') {
				const replaced = (await db.listNodes())
					.filter(
						(other) =>
							other.replacedBy === input.id &&
							!other.deletedAt &&
							(!bound || bound.liveIds.has(other.id)),
					)
					.map((other) => other.id);
				if (replaced.length > 0) {
					warnings.push({
						code: 'REPLACEMENT_DEPRECATED',
						message: `'${input.id}' is the replacement for ${replaced.join(', ')}, and is now deprecated itself`,
						severity: 'warning',
						details: { replaces: replaced },
					});
				}
			}

			await db.updateNode(input.id, updates);

			// Get updated node
			const updatedNode = await db.getNode(input.id);
			if (!updatedNode) {
				return failure({
					code: ErrorCodes.INTERNAL_ERROR,
					message: 'Failed to retrieve updated node',
					suggestion: `Run 'violet-node-get' on '${input.id}' to see whether the update applied, then retry`,
				});
			}

			// Log audit event
			await db.addAuditEvent({
				id: contextId(context),
				timestamp: now,
				eventType: 'node_updated',
				actor: actor || 'system',
				targetNode: input.id,
				targetToken: null,
				oldValue: JSON.stringify(oldNode),
				newValue: JSON.stringify(updatedNode),
				metadata: JSON.stringify({ changedFields }),
			});

			return success(
				{ node: redactNodeForScope(updatedNode, bound), changedFields },
				{
					reasoning: `Updated ${changedFields.length} field(s): ${changedFields.join(', ')}`,
					sources: [{ type: 'node', id: updatedNode.id, title: updatedNode.name }],
					...(warnings.length > 0 ? { warnings } : {}),
				},
			);
		});
	},

	examples: [
		{
			description: 'Update node name',
			input: {
				id: 'xbox',
				updates: {
					name: 'Xbox Gaming',
				},
			},
		},
		{
			description: 'Update node status',
			input: {
				id: 'old-product',
				updates: {
					status: 'deprecated',
				},
			},
		},
		{
			description: 'Plan a deprecated node: the day it goes away and what replaces it',
			input: {
				id: 'old-product',
				updates: {
					status: 'deprecated',
					sunsetAt: '2027-03-31',
					replacedBy: 'new-product',
				},
			},
		},
		{
			description: 'Add includes to a node',
			input: {
				id: 'my-app',
				updates: {
					includes: ['accessibility-enhanced', 'motion-reduced'],
				},
			},
		},
	],
});
