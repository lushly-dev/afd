import type { CssValueMetadata } from '@lushly-dev/violet-core/css';
import {
	MAX_RESOLUTION_DEPTH,
	nodeIdFromFileName,
	resolveChainState,
	resolveNodeTokenMap,
	validateTokenId,
} from '@lushly-dev/violet-core/engine';
import {
	type Constraint,
	ConstraintSchema,
	ContrastConfigSchema,
	EnumConfigSchema,
	IncludePolicySchema,
	NodeTypeSchema,
	PatternConfigSchema,
	RampConfigSchema,
	RampPairWithSchema,
	RampWarnUnevenSchema,
	RangeConfigSchema,
	ReferenceConfigSchema,
	ScaleConfigSchema,
} from '@lushly-dev/violet-core/types';
import { z } from 'zod';
import { ErrorCodes, failure, success } from '../../types/command-result.js';
import { findDuplicateConstraintIds, validateConstraintSemantics } from '../constraints/set.js';
import { deriveContext } from '../context-sources.js';
import { nodeCreateCommand } from '../node/create.js';
import {
	type ResolvedBoundScope,
	boundNodeIdPrefix,
	nodeNotFoundForScope,
	refuseOutsideBoundNamespace,
	resolveBoundScope,
} from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';
import {
	type KnownToken,
	tokenIdSuggestion,
	unsafeImportValues,
	unsafeValueSuggestion,
} from '../value-checks.js';
import { VIOLET_EXTENSION_KEY, findDuplicateTokenIds, flattenTokenFile } from './flatten.js';
import { importJsonCommand } from './json.js';

/** The extension key and a file's node id, shared with violet-export-tree; violet-core's */
export { VIOLET_EXTENSION_KEY, nodeIdFromFileName };

/**
 * Strict constraint schema for DTCG tree files: rejects unrecognized top-level or nested
 * config fields (such as `minimum: 7` instead of `min: 7`) instead of silently stripping them (#2330).
 */
const StrictConstraintConfigSchema = z.discriminatedUnion('type', [
	EnumConfigSchema.strict(),
	RangeConfigSchema.strict(),
	PatternConfigSchema.strict(),
	ScaleConfigSchema.strict(),
	ContrastConfigSchema.strict(),
	ReferenceConfigSchema.strict(),
	RampConfigSchema.extend({
		pairWith: RampPairWithSchema.strict().optional(),
		warnUneven: RampWarnUnevenSchema.strict().optional(),
	}).strict(),
]);

const StrictConstraintSchema = ConstraintSchema.extend({
	config: StrictConstraintConfigSchema,
}).strict();

/**
 * Node settings read from a file's root `$extensions["dev.lushly.violet"]`
 */
const NodeExtensionSchema = z.object({
	/** Node ID (default: file name without `.tokens.json` / `.json`) */
	node: z.string().min(1).optional(),
	/** Parent node ID (default: none, a root node) */
	parent: z.string().min(1).nullable().optional(),
	type: NodeTypeSchema.optional(),
	includes: z.array(z.string()).optional(),
	/** How included tokens meet the node's own: `merge` (default) or `override` */
	includePolicy: IncludePolicySchema.optional(),
	/** Read top-level global/semantic/component groups as token tiers (see violet-import-json) */
	tiers: z.boolean().optional(),
	/** Design constraints attached to this node (#2330) */
	constraints: z.array(StrictConstraintSchema).optional(),
});

/**
 * Input schema for violet-import-tree command
 */
const InputSchema = z.object({
	/** Token files, one node per file. CLI reads a directory into this list. */
	files: z
		.array(
			z.object({
				/** File name, used as the node ID when the file doesn't set one */
				name: z.string().min(1),
				/** DTCG or Style Dictionary JSON */
				content: z.string().min(1),
			}),
		)
		.min(1),
});

/**
 * Output schema for violet-import-tree command
 */
const OutputSchema = z.object({
	nodes: z.array(
		z.object({
			id: z.string(),
			parentId: z.string().nullable(),
			file: z.string(),
			tokensImported: z.number(),
		}),
	),
});

type Output = z.infer<typeof OutputSchema>;

interface PlannedNode {
	id: string;
	/** True when the file set its id under `$extensions`, which wins over the file name */
	idFromExtension: boolean;
	parentId: string | null;
	/** True when the file explicitly set `"parent": null` (as opposed to omitting `parent`). */
	explicitNullParent: boolean;
	type?: z.infer<typeof NodeTypeSchema>;
	includes: string[];
	includePolicy?: z.infer<typeof IncludePolicySchema>;
	tiers: boolean;
	constraints: Constraint[];
	file: string;
	content: string;
}

/**
 * violet-import-tree command
 *
 * Build a node tree from token files, one node per file. Each file names its
 * node and parent under `$extensions["dev.lushly.violet"]`, so a whole tree can
 * live in a repo and be exported in CI without a persistent database.
 */
export const importTreeCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-import-tree',
	description:
		'Create a node tree from DTCG token files (one node per file, each naming its parent)',
	category: 'import',
	mutation: true,
	expose: VIOLET_EXPOSE,
	nodeScope: { mode: 'custom' },
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		const input = InputSchema.parse(rawInput);

		try {
			const bound = await resolveBoundScope(context);
			const planned = planNodes(input.files);
			if (bound) {
				checkPlannedNodesInBoundScope(planned, bound, context);
			}
			const ordered = await orderNodes(planned, context.db);
			await refuseBeforeWriting(ordered, context, bound);

			// All planned nodes are verified to sit inside the bound subtree; run nested handlers
			// with boundScope refreshed as each new node lands, so its token import and its
			// children see it. The sets are this call's own copies.
			const nodes: Output['nodes'] = [];
			const liveIds = bound ? new Set(bound.liveIds) : null;
			const allIds = bound ? new Set(bound.allIds) : null;
			const stepContext: CommandContext =
				bound && liveIds && allIds
					? deriveContext(context, { boundScope: { ...bound, liveIds, allIds } })
					: context;
			for (const node of ordered) {
				nodes.push(
					await createNodeFromFile(node, stepContext, () => {
						liveIds?.add(node.id);
						allIds?.add(node.id);
					}),
				);
			}

			const tokenCount = nodes.reduce((sum, node) => sum + node.tokensImported, 0);
			return success(
				{ nodes },
				{ reasoning: `Created ${nodes.length} nodes with ${tokenCount} tokens from files` },
			);
		} catch (error) {
			if (error instanceof TreeImportError) {
				return failure(error.details);
			}
			throw error;
		}
	},

	examples: [
		{
			description: 'Build a base node and a dark theme that inherits from it',
			input: {
				files: [
					{
						name: 'base.tokens.json',
						content: '{"color": {"$type": "color", "bg": {"$value": "#FFFFFF"}}}',
					},
					{
						name: 'dark.tokens.json',
						content:
							'{"$extensions": {"dev.lushly.violet": {"parent": "base", "type": "theme"}}, "color": {"bg": {"$value": "#111111"}}}',
					},
				],
			},
		},
	],
});

/**
 * Carries a failure out of the violet-import-tree helpers to the handler
 */
class TreeImportError extends Error {
	constructor(readonly details: { code: string; message: string; suggestion?: string }) {
		super(details.message);
	}
}

/**
 * Read each file's node settings, keyed by node ID
 */
function planNodes(files: Array<{ name: string; content: string }>): Map<string, PlannedNode> {
	const planned = new Map<string, PlannedNode>();

	for (const file of files) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(file.content);
		} catch {
			throw new TreeImportError({
				code: ErrorCodes.VALIDATION_ERROR,
				message: `Invalid JSON in '${file.name}'`,
				suggestion: 'Ensure each file is valid DTCG or Style Dictionary JSON',
			});
		}

		// A record (violet-export-record) holds operations, not tokens; read as tokens it would make a node
		// named after the file with its fields as tokens
		if (/\.record\.json$/i.test(file.name)) {
			throw new TreeImportError({
				code: ErrorCodes.VALIDATION_ERROR,
				message: `'${file.name}' is a record written by violet-export-record, which violet-import-tree does not read`,
				suggestion:
					"Import the DTCG files violet-export-tree writes (<node>.tokens.json); a record is the tree's history, not a source",
			});
		}

		const rawExtension =
			(parsed as { $extensions?: Record<string, unknown> } | null)?.$extensions?.[
				VIOLET_EXTENSION_KEY
			] ?? {};
		const extension = NodeExtensionSchema.safeParse(rawExtension);
		if (!extension.success) {
			throw new TreeImportError({
				code: ErrorCodes.VALIDATION_ERROR,
				message: `Invalid $extensions["${VIOLET_EXTENSION_KEY}"] in '${file.name}': ${extension.error.issues
					.map((issue) => `${issue.path.join('.')} ${issue.message}`)
					.join('; ')}`,
				suggestion:
					'Expected { node?: string, parent?: string, type?: string, includes?: string[], includePolicy?: "merge" | "override", tiers?: boolean, constraints?: Constraint[] }',
			});
		}

		const constraints = extension.data.constraints ?? [];
		if (constraints.length > 0) {
			const duplicateIds = findDuplicateConstraintIds(constraints);
			if (duplicateIds.length > 0) {
				throw new TreeImportError({
					code: ErrorCodes.VALIDATION_ERROR,
					message: `Duplicate constraint IDs in '${file.name}': ${duplicateIds.join(', ')}`,
					suggestion: 'Ensure each constraint in the file has a unique ID',
				});
			}
			const semanticError = validateConstraintSemantics(constraints);
			if (semanticError) {
				throw new TreeImportError({
					code: ErrorCodes.VALIDATION_ERROR,
					message: `Invalid constraints in '${file.name}': ${semanticError.message}`,
					suggestion: semanticError.suggestion,
				});
			}
		}

		const id = extension.data.node ?? nodeIdFromFileName(file.name);
		// A name that is only an extension ('.tokens.json') leaves no id; refuse it here, before any
		// node is written, rather than at node creation once earlier files' nodes exist (#4525)
		if (id === '') {
			throw new TreeImportError({
				code: ErrorCodes.VALIDATION_ERROR,
				message: `No node id can be made from the file name '${file.name}'`,
				suggestion: `Rename the file (<node>.tokens.json), or set $extensions["${VIOLET_EXTENSION_KEY}"].node in it`,
			});
		}
		const existing = planned.get(id);
		if (existing) {
			throw new TreeImportError({
				code: ErrorCodes.NODE_ALREADY_EXISTS,
				message: `Node '${id}' is defined by both '${existing.file}' and '${file.name}'`,
				suggestion: `Give one of the files a different $extensions["${VIOLET_EXTENSION_KEY}"].node`,
			});
		}

		planned.set(id, {
			id,
			idFromExtension: extension.data.node !== undefined,
			parentId: extension.data.parent ?? null,
			explicitNullParent: extension.data.parent === null,
			type: extension.data.type,
			includes: extension.data.includes ?? [],
			includePolicy: extension.data.includePolicy,
			tiers: extension.data.tiers ?? false,
			constraints,
			file: file.name,
			content: file.content,
		});
	}

	return planned;
}

/**
 * Order nodes so parents and includes are created before the nodes that use them.
 * Dependencies outside the files must already exist in the database.
 */
async function orderNodes(
	planned: Map<string, PlannedNode>,
	db: CommandContext['db'],
): Promise<PlannedNode[]> {
	const ordered: PlannedNode[] = [];
	const visited = new Set<string>();
	const visiting: string[] = [];

	const visit = async (node: PlannedNode): Promise<void> => {
		if (visited.has(node.id)) return;
		if (visiting.includes(node.id)) {
			throw new TreeImportError({
				code: ErrorCodes.CIRCULAR_REFERENCE,
				message: `Circular parent/include chain: ${[...visiting, node.id].join(' -> ')}`,
				suggestion: 'Check the parent and includes set in each file',
			});
		}

		visiting.push(node.id);
		for (const dependencyId of [node.parentId, ...node.includes]) {
			if (!dependencyId) continue;
			const dependency = planned.get(dependencyId);
			if (dependency) {
				await visit(dependency);
			} else if (!(await db.getNode(dependencyId))) {
				throw new TreeImportError({
					code: ErrorCodes.INVALID_PARENT,
					message: `'${node.file}' refers to node '${dependencyId}', which isn't in the files or the database`,
					suggestion: `Add a file for '${dependencyId}' or fix the parent/includes in '${node.file}'`,
				});
			}
		}
		visiting.pop();

		visited.add(node.id);
		ordered.push(node);
	};

	for (const node of planned.values()) {
		await visit(node);
	}
	return ordered;
}

/**
 * Verify every planned node sits inside a bound key's subtree before any ordering or DB reads:
 * root nodes are refused, and external parent or include references outside the bound branch
 * answer the exact same `NODE_NOT_FOUND` as missing nodes.
 */
function checkPlannedNodesInBoundScope(
	planned: Map<string, PlannedNode>,
	bound: ResolvedBoundScope,
	context: CommandContext,
): void {
	if (!bound.live) {
		const refusal = nodeNotFoundForScope(bound.rootId, context.scope).error;
		throw new TreeImportError({
			code: refusal?.code ?? ErrorCodes.NODE_NOT_FOUND,
			message: refusal?.message ?? `Node '${bound.rootId}' not found`,
			suggestion: refusal?.suggestion,
		});
	}
	for (const node of planned.values()) {
		if (node.explicitNullParent) {
			throw new TreeImportError({
				code: ErrorCodes.OPERATION_NOT_ALLOWED,
				message: `A key bound to node '${bound.rootId}' cannot import root node '${node.id}' outside its branch`,
				suggestion: `Set $extensions["${VIOLET_EXTENSION_KEY}"].parent to '${bound.rootId}' or one of its descendants`,
			});
		}
		// Before the id is looked up, so the answer never depends on another branch's ids (#3858).
		// An import takes an omitted id from the file name as it is, so the advice names both places.
		const outside = refuseOutsideBoundNamespace(node.id, bound)?.error;
		if (outside) {
			const prefix = boundNodeIdPrefix(bound.rootId);
			const local = node.id.startsWith(prefix) ? 'web' : node.id;
			throw new TreeImportError({
				code: outside.code,
				message: `'${node.file}': ${outside.message}`,
				suggestion: node.idFromExtension
					? `Set $extensions["${VIOLET_EXTENSION_KEY}"].node in '${node.file}' to '${prefix}${local}'`
					: `Name the file '${prefix}${local}.tokens.json', or set $extensions["${VIOLET_EXTENSION_KEY}"].node in it to '${prefix}${local}'`,
			});
		}
		// Match violet-node-create: an omitted parent defaults to the bound key's root node
		if (node.parentId === null) {
			node.parentId = bound.rootId;
		}
		for (const depId of [node.parentId, ...node.includes]) {
			if (!depId || planned.has(depId)) continue;
			if (!bound.liveIds.has(depId)) {
				const refusal = nodeNotFoundForScope(depId, context.scope).error;
				throw new TreeImportError({
					code: refusal?.code ?? ErrorCodes.NODE_NOT_FOUND,
					message: refusal?.message ?? `Node '${depId}' not found`,
					suggestion: refusal?.suggestion,
				});
			}
		}
	}
}

/**
 * Check the whole plan before any node is created, so a later file's failure
 * leaves nothing behind: no planned node may exist yet, and every value must
 * reach CSS safely for the type it will have (#1325), and every node must resolve
 * within the inheritance depth limit. A token a file overrides keeps the type the
 * node resolves it with before the file: its parent's, or under `includePolicy:
 * "override"` an included one's; one it adds over an included token takes the
 * file's `$type`, or the included one's. Each node's types follow the resolver's
 * order, so the check agrees with each file's import (#4525).
 */
async function refuseBeforeWriting(
	ordered: PlannedNode[],
	context: CommandContext,
	bound: ResolvedBoundScope | null = null,
): Promise<void> {
	for (const node of ordered) {
		if (await context.db.getNode(node.id)) {
			const inBranch = !bound || bound.allIds.has(node.id);
			throw new TreeImportError({
				code: ErrorCodes.NODE_ALREADY_EXISTS,
				message: `Node '${node.id}' (from '${node.file}') already exists, so no node was created`,
				suggestion: inBranch
					? `Import into an empty database, or delete '${node.id}' with 'violet-node-delete' first`
					: `Give '${node.file}' a different $extensions["${VIOLET_EXTENSION_KEY}"].node`,
			});
		}
	}

	const typesByNode = new Map<string, Map<string, CssValueMetadata | undefined>>();
	const typesOf = async (nodeId: string) =>
		typesByNode.get(nodeId) ?? (await storedTypes(nodeId, context));
	// How many include levels each node's resolution needs, as the resolver counts them: a node's
	// chain needs as many as its deepest ancestor, and one more than each node it includes (#4525)
	const heightByNode = new Map<string, number>();
	const heightOf = async (nodeId: string) => {
		let height = heightByNode.get(nodeId);
		if (height === undefined) {
			height = await storedHeight(nodeId, context);
			heightByNode.set(nodeId, height);
		}
		return height;
	};
	for (const node of ordered) {
		let height = node.parentId === null ? 0 : await heightOf(node.parentId);
		for (const id of node.includes) height = Math.max(height, 1 + (await heightOf(id)));
		if (height >= MAX_RESOLUTION_DEPTH) {
			throw new TreeImportError({
				code: ErrorCodes.CIRCULAR_REFERENCE,
				message: `'${node.file}' would make node '${node.id}' resolve through ${height} levels of includes, past the limit of ${MAX_RESOLUTION_DEPTH - 1}, so no node was created`,
				suggestion: `Include a node with a shorter include chain in '${node.file}'`,
			});
		}
		heightByNode.set(node.id, height);
	}

	const duplicateIds: string[] = [];
	const invalidIds: string[] = [];
	const unsafe: string[] = [];
	for (const node of ordered) {
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(node.content);
		} catch {
			// violet-import-json reports the file as invalid JSON when it reaches it
			typesByNode.set(node.id, new Map());
			continue;
		}
		const inherited = node.parentId === null ? new Map() : await typesOf(node.parentId);
		const includedTypes: Map<string, CssValueMetadata | undefined>[] = [];
		for (const id of node.includes) includedTypes.push(await typesOf(id));
		// The resolver walks a node's chain, then its own operations, then its includes: under
		// `override` each include replaces what came before, otherwise it only fills gaps (#4525)
		const applyIncludes = (types: Map<string, CssValueMetadata | undefined>) => {
			for (const included of includedTypes)
				for (const [token, type] of included)
					if (node.includePolicy === 'override' || !types.has(token)) types.set(token, type);
			return types;
		};

		const tokens = flattenTokenFile(parsed, undefined, { tiers: node.tiers });
		for (const duplicate of findDuplicateTokenIds(tokens)) {
			duplicateIds.push(`${node.file}: ${duplicate}`);
		}
		for (const token of tokens) {
			const idError = validateTokenId(token.id);
			if (idError) invalidIds.push(`${node.file}: ${idError}`);
		}
		// The types the node resolves before its own tokens, the ones the import checks against
		const before = applyIncludes(new Map(inherited));
		const known = (id: string): KnownToken => ({
			metadata: before.get(id),
			becomesOverride: inherited.has(id),
		});
		for (const problem of unsafeImportValues(tokens, known))
			unsafe.push(`${node.file}: ${problem}`);

		// The types it resolves after them, for its children and the nodes that include it: an
		// inherited token is overridden and keeps its type, any other is added with the file's own
		const after = new Map(inherited);
		for (const token of tokens) {
			if (!inherited.has(token.id)) after.set(token.id, token.metadata);
		}
		typesByNode.set(node.id, applyIncludes(after));
	}
	if (duplicateIds.length > 0) {
		throw new TreeImportError({
			code: ErrorCodes.VALIDATION_ERROR,
			message: `Token IDs defined more than once, so no node was created: ${duplicateIds.slice(0, 10).join('; ')}${duplicateIds.length > 10 ? '; …' : ''}`,
			suggestion:
				'Give each token a unique ID (avoid defining the same ID across tiers or both nested and as a dotted sibling)',
		});
	}
	if (invalidIds.length > 0) {
		throw new TreeImportError({
			code: ErrorCodes.VALIDATION_ERROR,
			message: `${invalidIds.length} token id(s) cannot be imported, so no node was created: ${invalidIds.slice(0, 10).join('; ')}${invalidIds.length > 10 ? '; …' : ''}`,
			suggestion: tokenIdSuggestion,
		});
	}
	if (unsafe.length > 0) {
		throw new TreeImportError({
			code: ErrorCodes.INVALID_TOKEN_VALUE,
			message: `${unsafe.length} value(s) cannot be imported safely, so no node was created: ${unsafe.slice(0, 10).join('; ')}${unsafe.length > 10 ? '; …' : ''}`,
			suggestion: unsafeValueSuggestion,
		});
	}
}

/** The types of the tokens a stored node resolves, for a file whose parent or include is not in the import */
async function storedTypes(
	nodeId: string,
	context: CommandContext,
): Promise<Map<string, CssValueMetadata | undefined>> {
	if (!(await context.db.getNode(nodeId))) return new Map();
	const resolved = await resolveNodeTokenMap(context.db, nodeId);
	return new Map([...resolved].map(([id, token]) => [id, token.metadata]));
}

/** The include levels a stored node's resolution needs, for a file that sits under or includes it */
async function storedHeight(nodeId: string, context: CommandContext): Promise<number> {
	if (!(await context.db.getNode(nodeId))) return 0;
	const ancestry = await context.db.getAncestryChain(nodeId);
	return (await resolveChainState(context.db, nodeId, ancestry)).height;
}

/**
 * Create one node and import its file's tokens
 */
async function createNodeFromFile(
	node: PlannedNode,
	context: CommandContext,
	created: () => void,
): Promise<Output['nodes'][number]> {
	const made = await nodeCreateCommand.handler(
		{
			id: node.id,
			name: node.id,
			parentId: node.parentId,
			type: node.type,
			includes: node.includes,
			...(node.includePolicy ? { includePolicy: node.includePolicy } : {}),
		},
		context,
	);
	if (!made.success) {
		throw new TreeImportError({
			code: made.error?.code ?? ErrorCodes.INTERNAL_ERROR,
			message: `Failed to create node from '${node.file}': ${made.error?.message}`,
			suggestion: made.error?.suggestion,
		});
	}
	// The import keeps a bound caller inside its branch, which now holds the node just created
	created();

	const imported = await importJsonCommand.handler(
		{ targetNode: node.id, content: node.content, tiers: node.tiers },
		context,
	);
	if (!imported.success || !imported.data) {
		throw new TreeImportError({
			code: imported.error?.code ?? ErrorCodes.INTERNAL_ERROR,
			message: `Failed to import tokens from '${node.file}': ${imported.error?.message}`,
			suggestion: imported.error?.suggestion,
		});
	}
	if (imported.data.errors.length > 0) {
		throw new TreeImportError({
			code: ErrorCodes.VALIDATION_ERROR,
			message: `Invalid tokens in '${node.file}': ${imported.data.errors
				.map((e) => `${e.tokenId} (${e.error})`)
				.join(', ')}`,
			suggestion: 'Fix the token IDs and run again',
		});
	}

	if (node.constraints.length > 0) {
		await context.db.setConstraints(node.id, structuredClone(node.constraints));
	}

	return {
		id: node.id,
		parentId: node.parentId,
		file: node.file,
		tokensImported: imported.data.tokensImported,
	};
}
