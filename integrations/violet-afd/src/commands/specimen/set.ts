import { scopeResolvedToken } from '@lushly-dev/violet-core/analysis';
import { specimenRoleDeclaration } from '@lushly-dev/violet-core/css';
import { InheritanceResolutionError, resolveNodeTokenMap } from '@lushly-dev/violet-core/engine';
import { type SpecimenMap, SpecimenMapSchema } from '@lushly-dev/violet-core/types';
import { z } from 'zod';
import { ErrorCodes, type Warning, failure, success } from '../../types/command-result.js';
import { contextId, contextNow } from '../context-sources.js';
import { collectRefs, resolveBoundScope } from '../node-scope.js';
import { refuseIfProtectedSpecimenSet, withTreeWriteLock } from '../proposals/protection.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';
import { SPECIMEN_INTERFACE_MAP, specimenRolesOf, specimenTakesRole } from './model.js';
import { KNOWN_COMPONENTS, treeRootOf, treeTokenIds } from './shared.js';

/**
 * Input schema for violet-specimen-set command
 */
const InputSchema = z.object({
	nodeId: z.string().min(1), // Any node; the map is stored on the root of its tree
	/** `{ component: { role: tokenId } }`; a null token removes the role (and an empty component) */
	map: z.record(z.string(), z.record(z.string(), z.string().min(1).nullable())),
	/** Replace the stored map instead of merging into it */
	replace: z.boolean().optional().default(false),
});

/**
 * Output schema for violet-specimen-set command
 */
const OutputSchema = z.object({
	rootId: z.string(),
	/** The map now stored; empty when it was removed */
	map: SpecimenMapSchema,
	/** Roles whose token changed, as `component.role` */
	changed: z.array(z.string()),
	updatedAt: z.string().nullable(),
});

type Output = z.infer<typeof OutputSchema>;

const has = (record: object, key: string) => Object.hasOwn(record, key);

/** The stored map with `changes` applied; null entries remove roles */
function applyChanges(
	stored: SpecimenMap,
	changes: Record<string, Record<string, string | null>>,
	replace: boolean,
): SpecimenMap {
	const next: SpecimenMap = replace ? {} : structuredClone(stored);
	for (const [component, roles] of Object.entries(changes)) {
		const entry = { ...(next[component] ?? {}) };
		for (const [role, tokenId] of Object.entries(roles)) {
			if (tokenId === null) delete entry[role];
			else entry[role] = tokenId;
		}
		if (Object.keys(entry).length > 0) next[component] = entry;
		else delete next[component];
	}
	return next;
}

/** `component.role` for every role whose token differs between two maps */
function changedRoles(before: SpecimenMap, after: SpecimenMap): string[] {
	const keys = new Set<string>();
	for (const map of [before, after]) {
		for (const [component, roles] of Object.entries(map)) {
			for (const role of Object.keys(roles)) keys.add(`${component}.${role}`);
		}
	}
	return [...keys]
		.filter((key) => {
			const [component, ...rest] = key.split('.');
			const role = rest.join('.');
			return before[component]?.[role] !== after[component]?.[role];
		})
		.sort();
}

/**
 * violet-specimen-set command
 *
 * Store which token draws each role of each component specimen, for systems
 * whose tokens do not use the ids the components read from their token
 * interface (#118, #1786). The map is kept once per tree, on its root. Components and roles must be ones the
 * Specimens view draws, and every token must be defined in the tree.
 */
export const specimenSetCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-specimen-set',
	description:
		"Store which tokens draw each component specimen's roles, on the root of a node's tree",
	category: 'specimen',
	mutation: true,
	expose: VIOLET_EXPOSE,
	nodeScope: { mode: 'custom', refs: (input) => collectRefs(input.nodeId as string) },
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		const { db, actor } = context;
		const input = InputSchema.parse(rawInput);
		const bound = await resolveBoundScope(context);

		const tree = await treeRootOf(db, input.nodeId);
		if (!tree) {
			return failure({
				code: ErrorCodes.NODE_NOT_FOUND,
				message: `Node '${input.nodeId}' not found`,
				suggestion: `Use 'violet-node-list' to see available nodes`,
			});
		}

		if (bound && !bound.liveIds.has(tree.rootId)) {
			return failure({
				code: ErrorCodes.OPERATION_NOT_ALLOWED,
				message: `The specimen map is stored on the tree root '${tree.rootId}', outside the branch this key is bound to`,
				suggestion: `Ask an unbound key holder or a key bound to '${tree.rootId}' to update the specimen map`,
				retryable: false,
			});
		}

		return withTreeWriteLock(context, async () => {
			const protectedRefusal = await refuseIfProtectedSpecimenSet(context, bound, tree.rootId);
			if (protectedRefusal) return protectedRefusal;

			const unknownComponents = Object.keys(input.map).filter(
				(component) => !has(SPECIMEN_INTERFACE_MAP, component),
			);
			if (unknownComponents.length > 0) {
				return failure({
					code: ErrorCodes.VALIDATION_ERROR,
					message: `Unknown component(s): ${unknownComponents.join(', ')}`,
					suggestion: `Map one of: ${KNOWN_COMPONENTS.join(', ')}`,
				});
			}
			const unknownRoles = Object.entries(input.map).flatMap(([component, roles]) =>
				Object.keys(roles)
					.filter((role) => !specimenTakesRole(component, role))
					.map((role) => ({ component, role })),
			);
			if (unknownRoles.length > 0) {
				const components = [...new Set(unknownRoles.map(({ component }) => component))];
				return failure({
					code: ErrorCodes.VALIDATION_ERROR,
					message: `Role(s) the component does not take: ${unknownRoles.map(({ component, role }) => `${component}.${role}`).join(', ')}`,
					suggestion: components
						.map((component) => `${component} roles are: ${specimenRolesOf(component).join(', ')}`)
						.join('; '),
				});
			}

			const known = await treeTokenIds(db, tree.rootId);
			const unknownTokens = Object.entries(input.map).flatMap(([component, roles]) =>
				Object.entries(roles)
					.filter(([, tokenId]) => tokenId !== null && !known.has(tokenId))
					.map(([role, tokenId]) => `${component}.${role} → ${tokenId}`),
			);
			if (unknownTokens.length > 0) {
				return failure({
					code: ErrorCodes.TOKEN_NOT_FOUND,
					message: `No token with these ids in the '${tree.rootId}' tree: ${unknownTokens.join(', ')}`,
					suggestion: `Use 'violet-token-catalog' to find the token ids defined in the tree`,
				});
			}

			const stored = await db.getSpecimenMap(tree.rootId);
			const before = stored?.map ?? {};
			const after = applyChanges(before, input.map, input.replace);
			const changed = changedRoles(before, after);
			if (changed.length === 0) {
				return success(
					{ rootId: tree.rootId, map: before, changed, updatedAt: stored?.updatedAt ?? null },
					{ reasoning: 'No changes to the specimen map' },
				);
			}

			// A mapped value that fails its validator on the root is drawn nowhere it is inherited
			const warnings: Warning[] = [];
			try {
				const tokens = await resolveNodeTokenMap(db, tree.rootId);
				for (const [component, roles] of Object.entries(after)) {
					for (const [role, tokenId] of Object.entries(roles)) {
						const resolved = tokens.get(tokenId);
						// Named as a bound caller reads it: what another branch wrote stays withheld (#3929)
						const token = resolved && scopeResolvedToken(resolved, bound);
						if (token && specimenRoleDeclaration(role, token.resolvedValue) === null) {
							warnings.push({
								code: 'ROLE_VALUE_INVALID',
								message: `${tokenId} (${String(token.resolvedValue)}) is not a valid ${role} on '${tree.rootId}', so ${component}.${role} is not drawn there`,
								severity: 'warning',
								details: { component, role, tokenId },
							});
						}
					}
				}
			} catch (error) {
				if (!(error instanceof InheritanceResolutionError)) throw error;
			}

			const now = contextNow(context);
			const empty = Object.keys(after).length === 0;
			await db.setSpecimenMap(
				tree.rootId,
				empty
					? null
					: { rootId: tree.rootId, map: after, updatedAt: now, updatedBy: actor ?? null },
			);
			await db.addAuditEvent({
				id: contextId(context),
				timestamp: now,
				eventType: 'specimen_map_updated',
				actor: actor || 'system',
				targetNode: tree.rootId,
				targetToken: null,
				oldValue: stored ? JSON.stringify(before) : null,
				newValue: empty ? null : JSON.stringify(after),
				metadata: JSON.stringify({ changed }),
			});

			return success(
				{ rootId: tree.rootId, map: after, changed, updatedAt: empty ? null : now },
				{
					reasoning: empty
						? `Removed the specimen map from '${tree.rootId}'; specimens use the interface ids`
						: `Stored the specimen map on '${tree.rootId}': ${changed.length} role(s) changed`,
					sources: [{ type: 'node', id: tree.rootId, title: tree.rootId }],
					...(warnings.length > 0 ? { warnings } : {}),
				},
			);
		});
	},

	examples: [
		{
			description: 'Draw the button from tokens named btn.*',
			input: {
				nodeId: 'global',
				map: { button: { background: 'btn.bg', foreground: 'btn.fg', radius: 'btn.corner' } },
			},
		},
		{
			description: 'Draw the focus ring from tokens named focus-indicator.*',
			input: {
				nodeId: 'global',
				map: { focus: { ring: 'focus-indicator.color', 'ring.width': 'focus-indicator.width' } },
			},
		},
		{
			description: 'Go back to the interface id for the button background',
			input: { nodeId: 'global', map: { button: { background: null } } },
		},
		{
			description: 'Remove the whole map',
			input: { nodeId: 'global', map: {}, replace: true },
		},
	],
});
