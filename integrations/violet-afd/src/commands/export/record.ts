import {
	type ResolvedBoundScope,
	boundRootOrInput,
	redactNodeForScope,
	sanitizeResolutionError,
} from '@lushly-dev/violet-core/analysis';
import {
	InheritanceResolutionError,
	type ResolutionCache,
	byCodePoint,
	fileNames,
	resolveNodeTokenMap,
	withResolutionCache,
} from '@lushly-dev/violet-core/engine';
import type { Constraint, OperationRecord } from '@lushly-dev/violet-core/types';
import { z } from 'zod';
import { ErrorCodes, failure, success } from '../../types/command-result.js';
import { parseValue, scopedSourceFields } from '../node/operations.js';
import { selectSubtree } from '../node/scope.js';
import { collectRefs, nodeNotFoundForScope, resolveBoundScope } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';

/** The suffix of every record file, so a record never reads as token files violet-import-tree takes */
export const RECORD_FILE_SUFFIX = '.record.json';

/** Version of the record file layout, raised when a field changes meaning */
export const RECORD_FORMAT = 1;

const InputSchema = z.object({
	/** Subtree to record; defaults to every tree, or to the bound node of a bound key */
	rootId: z.string().min(1).optional(),
});

const FileSchema = z.object({
	/** File name, `<node>.record.json` */
	name: z.string(),
	/** The node the file records */
	node: z.string(),
	/** JSON, two-space indented, ending in a newline */
	content: z.string(),
});

const OutputSchema = z.object({
	files: z.array(FileSchema),
	/** The file layout's version (`format` in every file) */
	format: z.number(),
});

type Output = z.infer<typeof OutputSchema>;

/** One stored operation as a record holds it: everything but the store's own row id */
interface RecordedOperation {
	sequence: number;
	type: OperationRecord['type'];
	tokenId: string;
	value?: unknown;
	metadata?: unknown;
	fromNode?: string;
	asTokenId?: string;
	toAncestor?: string;
	/** True when `fromNode` is outside the caller's bound scope and withheld */
	outsideScope?: true;
	reason?: string;
	author?: string;
	createdAt: string;
}

/**
 * A stored operation for the record. A copy from a node the bound caller may not see keeps the
 * token it lands as and withholds the source, by the rule violet-node-get uses.
 */
function recordOperation(op: OperationRecord, bound: ResolvedBoundScope | null): RecordedOperation {
	const { tokenId, fromNode, asTokenId, outsideScope } = scopedSourceFields(op, bound);
	const value = parseValue(op.value);
	const metadata = parseValue(op.metadata);
	return {
		sequence: op.sequence,
		type: op.type,
		tokenId,
		...(value !== undefined ? { value } : {}),
		...(metadata !== undefined ? { metadata } : {}),
		...(fromNode ? { fromNode } : {}),
		...(asTokenId ? { asTokenId } : {}),
		...(op.toAncestor ? { toAncestor: op.toAncestor } : {}),
		...(outsideScope ? { outsideScope: true as const } : {}),
		...(op.reason ? { reason: op.reason } : {}),
		...(op.author ? { author: op.author } : {}),
		createdAt: op.createdAt,
	};
}

/**
 * A node's resolved values for the record, by token id. A node whose values cannot be resolved (a
 * cycle, or a chain past the depth limit) is still recorded: its settings and operations are the
 * history, so `tokens` is null and `unresolved` says why, worded as the registry words it for the
 * caller. For a bound caller, a value still holding a reference it could not follow is written as
 * `{ "unresolvedReference": true }`: a value copied from another branch can name that branch's
 * tokens.
 */
async function resolveTokens(
	db: CommandContext['db'],
	nodeId: string,
	cache: ResolutionCache,
	bound: ResolvedBoundScope | null,
): Promise<{ tokens: Record<string, unknown> | null; unresolved?: string }> {
	let resolved: Awaited<ReturnType<typeof resolveNodeTokenMap>>;
	try {
		resolved = await resolveNodeTokenMap(db, nodeId, cache);
	} catch (error) {
		if (!(error instanceof InheritanceResolutionError)) throw error;
		return { tokens: null, unresolved: sanitizeResolutionError(error, bound) };
	}
	// No prototype, so a stored token id can never reach Object.prototype, as in violet-export-tree
	const tokens = Object.create(null) as Record<string, unknown>;
	for (const id of [...resolved.keys()].sort(byCodePoint)) {
		const token = resolved.get(id);
		if (!token) continue;
		tokens[id] =
			bound && token.referenceError
				? { unresolvedReference: true }
				: (token.finalValue ?? token.value);
	}
	return { tokens };
}

/**
 * violet-export-record command
 *
 * Record a tree as files, one per node, for a repository to keep as the tree's history (Hosted
 * Violet phase E1, #3633). Unlike violet-export-tree, a record refuses nothing: it holds each node's
 * settings, every operation it stores in order (subtracts, resets and copies included), its
 * constraints and the values it resolves to. It is a record, not a source: violet-import-tree does not
 * read it. The files carry no time of export, so recording an unchanged tree gives the same bytes.
 */
export const exportRecordCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-export-record',
	description:
		"Record a node tree as JSON files, one per node with its settings, every operation in order, its constraints and its resolved values, so a repository keeps the tree's history; it refuses no tree, and violet-import-tree does not read it",
	category: 'export',
	mutation: false,
	expose: VIOLET_EXPOSE,
	nodeScope: {
		mode: 'custom',
		refs: (input) => collectRefs(input.rootId as string | undefined),
	},
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		const input = InputSchema.parse(rawInput);
		const scoped = withResolutionCache(context);
		const { db } = scoped;
		const bound = await resolveBoundScope(context);
		const effectiveRootId = boundRootOrInput(bound, input.rootId);

		const nodes = await selectSubtree(db, effectiveRootId);
		if (!nodes) {
			if (bound && effectiveRootId) {
				return nodeNotFoundForScope(effectiveRootId, context.scope);
			}
			return failure({
				code: ErrorCodes.NODE_NOT_FOUND,
				message: `Node '${effectiveRootId}' not found`,
				suggestion: `Use 'violet-node-list' to see available nodes`,
			});
		}

		const names = fileNames(
			nodes.map((node) => node.id),
			RECORD_FILE_SUFFIX,
		);
		const files: Output['files'] = [];
		for (const stored of nodes) {
			const node = redactNodeForScope(stored, bound);
			const ops = [...(await db.getOperations(node.id))].sort((a, b) => a.sequence - b.sequence);
			const constraints: Constraint[] = [...(await db.getConstraints(node.id))].sort((a, b) =>
				byCodePoint(a.id, b.id),
			);
			const resolution = await resolveTokens(db, node.id, scoped.resolutionCache, bound);
			const record = {
				format: RECORD_FORMAT,
				node: {
					id: node.id,
					name: node.name,
					...(node.description !== undefined ? { description: node.description } : {}),
					parentId: node.parentId,
					type: node.type,
					...(node.owner ? { owner: node.owner } : {}),
					status: node.status,
					...(node.sunsetAt ? { sunsetAt: node.sunsetAt } : {}),
					...(node.replacedBy ? { replacedBy: node.replacedBy } : {}),
					includes: node.includes,
					includePolicy: node.includePolicy,
					tags: [...node.tags].sort(byCodePoint),
					...(node.protected ? { protected: true } : {}),
					createdAt: node.createdAt,
					updatedAt: node.updatedAt,
				},
				operations: ops.map((op) => recordOperation(op, bound)),
				constraints,
				...resolution,
			};
			files.push({
				name: names.get(node.id) as string,
				node: node.id,
				content: `${JSON.stringify(record, null, 2)}\n`,
			});
		}
		files.sort((a, b) => byCodePoint(a.name, b.name));

		return success(
			{ files, format: RECORD_FORMAT },
			{
				reasoning: `Recorded ${files.length} node(s), one file each, with every operation, constraint and resolved value`,
			},
		);
	},

	examples: [
		{
			description: 'Record every tree',
			input: {},
		},
		{
			description: 'Record one subtree',
			input: { rootId: 'afd-site' },
		},
	],
});
