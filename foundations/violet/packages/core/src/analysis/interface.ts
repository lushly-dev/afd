/**
 * Whether a component library's token interface resolves in each theme node: every id present,
 * to a value its type can hold, with no private-prefix or global-tier token leaked into it (#1323).
 */

import { z } from 'zod';
import { checkCssTokenValue } from '../css/token-value.js';
import { withResolutionCache } from '../engine/resolution-cache.js';
import { InheritanceResolutionError, resolveNodeTokenMap } from '../engine/resolver.js';
import { TokenDomainError } from '../tokens.js';
import { ErrorCodes } from '../types/error-codes.js';
import {
	type AnalysisScope,
	NodeNotFoundError,
	assertInBoundSubtree,
	sanitizeResolutionError,
} from './scope.js';

/**
 * A token interface: every token id a component library reads, as
 * `violet-elements`' `tokens/interface.json` publishes it
 */
export const TokenInterfaceSchema = z.object({
	contractVersion: z.number().int().nonnegative(),
	package: z.string().optional(),
	/** The prefix of every property (`violet` from contract version 4): `--<cssPrefix>-<kebab id>` */
	cssPrefix: z.string().optional(),
	tokens: z.record(
		z.string().min(1),
		z.object({
			property: z.string().optional(),
			/** DTCG `$type` the value must hold */
			type: z.string().optional(),
			reserved: z.boolean().optional(),
		}),
	),
});

/** The interface, the nodes to check and the token id prefixes a public interface may not use */
export const InterfaceCheckInputSchema = z.object({
	/** The interface file's content, such as violet-elements' tokens/interface.json */
	interface: TokenInterfaceSchema,
	/** Nodes to check; defaults to every theme node, or every node when the tree has none */
	nodes: z.array(z.string().min(1)).min(1).max(200).optional(),
	/** Token id prefixes forbidden in a public component interface (default: ['ref.']) */
	privatePrefixes: z.array(z.string().min(1)).default(['ref.']),
});

/** Whether the interface is complete in every node, and what is missing, invalid or leaked */
export const InterfaceCheckReportSchema = z.object({
	interface: z.object({ version: z.number(), package: z.string().optional() }),
	/** Every id resolves, to a value its type can hold, with no leaked private/global tokens */
	complete: z.boolean(),
	nodes: z.array(z.string()),
	/** Ids a node does not resolve, or resolves only through a broken reference */
	missing: z.array(
		z.object({
			node: z.string(),
			token: z.string(),
			reason: z.enum(['absent', 'broken-reference']),
		}),
	),
	/** Ids a node resolves to a value the interface's type cannot hold */
	invalid: z.array(
		z.object({ node: z.string(), token: z.string(), type: z.string(), problem: z.string() }),
	),
	/** Private-prefix or global-tier tokens leaked into the public component interface */
	leaked: z.array(
		z.object({
			token: z.string(),
			reason: z.enum(['private-prefix', 'global-tier']),
		}),
	),
});

export type TokenInterface = z.infer<typeof TokenInterfaceSchema>;
export type InterfaceCheckInput = z.input<typeof InterfaceCheckInputSchema>;
export type InterfaceCheckReport = z.infer<typeof InterfaceCheckReportSchema>;

/**
 * Check every id of a token interface in the given nodes, or every theme node (every node when the
 * tree has none) a caller can see. Throws `NodeNotFoundError` when a named node does not exist, is
 * deleted or lies outside a bound caller's subtree, and a `CIRCULAR_REFERENCE` `TokenDomainError`
 * when a node cannot be resolved.
 */
export async function checkInterface(
	scope: AnalysisScope,
	rawInput: InterfaceCheckInput,
): Promise<InterfaceCheckReport> {
	const input = InterfaceCheckInputSchema.parse(rawInput);
	const scoped = withResolutionCache(scope);
	const { db } = scoped;
	const bound = scope.bound ?? null;

	let nodeIds: string[];
	if (input.nodes) {
		nodeIds = input.nodes;
		for (const nodeId of nodeIds) {
			assertInBoundSubtree(bound, nodeId);
			const node = await db.getNode(nodeId);
			if (!node || node.deletedAt) throw new NodeNotFoundError(nodeId);
		}
	} else {
		const live = (await db.listNodes()).filter(
			(node) => !node.deletedAt && (!bound || bound.liveIds.has(node.id)),
		);
		const themes = live.filter((node) => node.type === 'theme');
		nodeIds = (themes.length > 0 ? themes : live).map((node) => node.id).sort();
	}

	const ids = Object.keys(input.interface.tokens).sort();
	const missing: InterfaceCheckReport['missing'] = [];
	const invalid: InterfaceCheckReport['invalid'] = [];
	const leakedByToken = new Map<string, 'private-prefix' | 'global-tier'>();

	for (const id of ids) {
		if (input.privatePrefixes.some((prefix) => id.startsWith(prefix))) {
			leakedByToken.set(id, 'private-prefix');
		}
	}

	for (const nodeId of nodeIds) {
		let tokens: Awaited<ReturnType<typeof resolveNodeTokenMap>>;
		try {
			tokens = await resolveNodeTokenMap(db, nodeId, scoped.resolutionCache);
		} catch (error) {
			if (error instanceof InheritanceResolutionError) {
				throw new TokenDomainError(
					ErrorCodes.CIRCULAR_REFERENCE,
					sanitizeResolutionError(error, bound),
					`Remove the copy or include that creates the loop (see violet-node-get for '${nodeId}')`,
				);
			}
			throw error;
		}
		for (const id of ids) {
			const token = tokens.get(id);
			if (!token) {
				missing.push({ node: nodeId, token: id, reason: 'absent' });
				continue;
			}
			if (token.metadata.tier === 'global' && !leakedByToken.has(id)) {
				leakedByToken.set(id, 'global-tier');
			}
			if (token.referenceError) {
				missing.push({ node: nodeId, token: id, reason: 'broken-reference' });
				continue;
			}
			const type = input.interface.tokens[id]?.type;
			const problem = type ? checkCssTokenValue(token.resolvedValue, { type }) : null;
			if (type && problem) invalid.push({ node: nodeId, token: id, type, problem });
		}
	}

	const leaked: InterfaceCheckReport['leaked'] = [...leakedByToken.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([token, reason]) => ({ token, reason }));
	return {
		interface: {
			version: input.interface.contractVersion,
			...(input.interface.package ? { package: input.interface.package } : {}),
		},
		complete: missing.length === 0 && invalid.length === 0 && leaked.length === 0,
		nodes: nodeIds,
		missing,
		invalid,
		leaked,
	};
}
