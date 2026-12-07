/**
 * Building a node tree from token files, one node per file: the `violet-import-tree` command's
 * work, as a function of a store. Each file names its node and parent under
 * `$extensions["dev.lushly.violet"]`, so a whole tree can live in a repository and be exported in
 * CI without a persistent database. The inverse of the tree export. Worker-safe: no Node built-ins.
 */

import { z } from 'zod';
import {
	type AnalysisScope,
	NodeNotFoundError,
	type ResolvedBoundScope,
	assertInBoundNamespace,
	boundNodeIdPrefix,
} from '../analysis/scope.js';
import {
	findDuplicateConstraintIds,
	validateConstraintSemantics,
} from '../constraint-mutations.js';
import type { CssValueMetadata } from '../css/token-value.js';
import { MAX_RESOLUTION_DEPTH } from '../engine/inheritance-graph.js';
import { resolveChainState, resolveNodeTokenMap } from '../engine/resolver.js';
import { createNode } from '../node-mutations.js';
import type { Database } from '../storage.js';
import {
	type MutationStamp,
	TOKEN_ID_SUGGESTION,
	UNSAFE_VALUE_SUGGESTION,
} from '../token-mutations.js';
import { TokenDomainError } from '../tokens.js';
import {
	type Constraint,
	ConstraintSchema,
	ContrastConfigSchema,
	EnumConfigSchema,
	PatternConfigSchema,
	RampConfigSchema,
	RampPairWithSchema,
	RampWarnUnevenSchema,
	RangeConfigSchema,
	ReferenceConfigSchema,
	ScaleConfigSchema,
} from '../types/constraint.js';
import { ErrorCodes } from '../types/error-codes.js';
import { IncludePolicySchema, NodeTypeSchema } from '../types/node.js';
import { validateTokenId } from '../types/token-id.js';
import { type KnownToken, unsafeImportValues } from './checks.js';
import { VIOLET_EXTENSION_KEY, findDuplicateTokenIds, flattenTokenFile } from './flatten.js';
import { importTokenFile } from './import.js';
import { nodeIdFromFileName } from './names.js';
import { resolveForScope } from './scoped-resolve.js';

/**
 * Strict constraint schema for tree files: refuses unrecognized top-level or nested config fields
 * (such as `minimum: 7` instead of `min: 7`) instead of silently stripping them (#2330).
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

/** Node settings read from a file's root `$extensions["dev.lushly.violet"]` */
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

/** The files to build a tree from */
export const TokenTreeImportInputSchema = z.object({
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

export type TokenTreeImportInput = z.input<typeof TokenTreeImportInputSchema>;

/** The `violet-import-tree` command's report: each node made, in the order made */
export const TokenTreeImportSchema = z.object({
	nodes: z.array(
		z.object({
			id: z.string(),
			parentId: z.string().nullable(),
			file: z.string(),
			tokensImported: z.number(),
		}),
	),
});

export type TokenTreeImport = z.infer<typeof TokenTreeImportSchema>;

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
 * Build a node tree from token files, one node per file. Parents and includes are made before the
 * nodes that use them; one outside the files must already exist. The whole plan is checked before
 * any node is made: a node that exists already, a token id defined twice or unusable, or a value
 * that cannot reach CSS safely as the type it will have is refused with nothing written when the
 * check finds it. Some refusals still come after earlier files' nodes are written: the check can
 * miss a value's type, and a step can fail on its own (#4525).
 *
 * A bound caller (`scope.bound`) builds only inside its branch: no root node, ids under its node's
 * prefix, parents and includes from its branch, and an omitted parent is its own node. Each node
 * draws from `stamp` as `createNode` and `importTokenFile` do, in order; a file's constraints are
 * stored as given, with no audit event of their own. Throws `NodeNotFoundError` for a missing or
 * out-of-branch node and `TokenDomainError` for a refused file.
 */
export async function importTokenTree(
	scope: AnalysisScope,
	rawInput: TokenTreeImportInput,
	stamp: MutationStamp,
): Promise<TokenTreeImport> {
	const input = TokenTreeImportInputSchema.parse(rawInput);
	const { db, bound } = scope;

	const planned = planNodes(input.files);
	if (bound) {
		checkPlannedNodesInBoundScope(planned, bound);
	}
	const ordered = await orderNodes(planned, db);
	await refuseBeforeWriting(ordered, db, bound ?? null);

	// Every planned node sits inside the bound subtree; each step sees the nodes made before it,
	// in this call's own copies of the branch's ids
	const liveIds = bound ? new Set(bound.liveIds) : null;
	const allIds = bound ? new Set(bound.allIds) : null;
	// Built field by field: a scope or bound scope may hold its fields in getters a spread drops
	const stepScope: AnalysisScope = {
		db,
		resolutionCache: scope.resolutionCache,
		bound:
			bound && liveIds && allIds
				? {
						rootId: bound.rootId,
						live: bound.live,
						liveIds,
						allIds,
						ancestors: bound.ancestors,
					}
				: bound,
	};

	const nodes: TokenTreeImport['nodes'] = [];
	for (const node of ordered) {
		nodes.push(
			await createNodeFromFile(node, stepScope, stamp, () => {
				liveIds?.add(node.id);
				allIds?.add(node.id);
			}),
		);
	}
	return { nodes };
}

/** One line for a tree import's reasoning */
export function describeTokenTreeImport(report: TokenTreeImport): string {
	const tokenCount = report.nodes.reduce((sum, node) => sum + node.tokensImported, 0);
	return `Created ${report.nodes.length} nodes with ${tokenCount} tokens from files`;
}

/** Read each file's node settings, keyed by node ID */
function planNodes(files: Array<{ name: string; content: string }>): Map<string, PlannedNode> {
	const planned = new Map<string, PlannedNode>();

	for (const file of files) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(file.content);
		} catch {
			throw new TokenDomainError(
				ErrorCodes.VALIDATION_ERROR,
				`Invalid JSON in '${file.name}'`,
				'Ensure each file is valid DTCG or Style Dictionary JSON',
			);
		}

		// A record (violet-export-record) holds operations, not tokens; read as tokens it would make a node
		// named after the file with its fields as tokens
		if (/\.record\.json$/i.test(file.name)) {
			throw new TokenDomainError(
				ErrorCodes.VALIDATION_ERROR,
				`'${file.name}' is a record written by violet-export-record, which violet-import-tree does not read`,
				"Import the DTCG files violet-export-tree writes (<node>.tokens.json); a record is the tree's history, not a source",
			);
		}

		const rawExtension =
			(parsed as { $extensions?: Record<string, unknown> } | null)?.$extensions?.[
				VIOLET_EXTENSION_KEY
			] ?? {};
		const extension = NodeExtensionSchema.safeParse(rawExtension);
		if (!extension.success) {
			throw new TokenDomainError(
				ErrorCodes.VALIDATION_ERROR,
				`Invalid $extensions["${VIOLET_EXTENSION_KEY}"] in '${file.name}': ${extension.error.issues
					.map((issue) => `${issue.path.join('.')} ${issue.message}`)
					.join('; ')}`,
				'Expected { node?: string, parent?: string, type?: string, includes?: string[], includePolicy?: "merge" | "override", tiers?: boolean, constraints?: Constraint[] }',
			);
		}

		const constraints = extension.data.constraints ?? [];
		if (constraints.length > 0) {
			const duplicateIds = findDuplicateConstraintIds(constraints);
			if (duplicateIds.length > 0) {
				throw new TokenDomainError(
					ErrorCodes.VALIDATION_ERROR,
					`Duplicate constraint IDs in '${file.name}': ${duplicateIds.join(', ')}`,
					'Ensure each constraint in the file has a unique ID',
				);
			}
			const semanticError = validateConstraintSemantics(constraints);
			if (semanticError) {
				throw new TokenDomainError(
					ErrorCodes.VALIDATION_ERROR,
					`Invalid constraints in '${file.name}': ${semanticError.message}`,
					semanticError.suggestion,
				);
			}
		}

		const id = extension.data.node ?? nodeIdFromFileName(file.name);
		// A name that is only an extension ('.tokens.json') leaves no id; refuse it here, before any
		// node is written, rather than at node creation once earlier files' nodes exist (#4525)
		if (id === '') {
			throw new TokenDomainError(
				ErrorCodes.VALIDATION_ERROR,
				`No node id can be made from the file name '${file.name}'`,
				`Rename the file (<node>.tokens.json), or set $extensions["${VIOLET_EXTENSION_KEY}"].node in it`,
			);
		}
		const existing = planned.get(id);
		if (existing) {
			throw new TokenDomainError(
				ErrorCodes.NODE_ALREADY_EXISTS,
				`Node '${id}' is defined by both '${existing.file}' and '${file.name}'`,
				`Give one of the files a different $extensions["${VIOLET_EXTENSION_KEY}"].node`,
			);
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
async function orderNodes(planned: Map<string, PlannedNode>, db: Database): Promise<PlannedNode[]> {
	const ordered: PlannedNode[] = [];
	const visited = new Set<string>();
	const visiting: string[] = [];

	const visit = async (node: PlannedNode): Promise<void> => {
		if (visited.has(node.id)) return;
		if (visiting.includes(node.id)) {
			throw new TokenDomainError(
				ErrorCodes.CIRCULAR_REFERENCE,
				`Circular parent/include chain: ${[...visiting, node.id].join(' -> ')}`,
				'Check the parent and includes set in each file',
			);
		}

		visiting.push(node.id);
		for (const dependencyId of [node.parentId, ...node.includes]) {
			if (!dependencyId) continue;
			const dependency = planned.get(dependencyId);
			if (dependency) {
				await visit(dependency);
			} else if (!(await db.getNode(dependencyId))) {
				throw new TokenDomainError(
					ErrorCodes.INVALID_PARENT,
					`'${node.file}' refers to node '${dependencyId}', which isn't in the files or the database`,
					`Add a file for '${dependencyId}' or fix the parent/includes in '${node.file}'`,
				);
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
 * Verify every planned node sits inside a bound caller's subtree before any ordering or store
 * read: root nodes are refused, and parents or includes outside the files and the bound branch
 * are refused exactly as missing nodes are.
 */
function checkPlannedNodesInBoundScope(
	planned: Map<string, PlannedNode>,
	bound: ResolvedBoundScope,
): void {
	if (!bound.live) {
		throw new NodeNotFoundError(bound.rootId);
	}
	for (const node of planned.values()) {
		if (node.explicitNullParent) {
			throw new TokenDomainError(
				ErrorCodes.OPERATION_NOT_ALLOWED,
				`A key bound to node '${bound.rootId}' cannot import root node '${node.id}' outside its branch`,
				`Set $extensions["${VIOLET_EXTENSION_KEY}"].parent to '${bound.rootId}' or one of its descendants`,
			);
		}
		// Before the id is looked up, so the answer never depends on another branch's ids (#3858).
		// An import takes an omitted id from the file name as it is, so the advice names both places.
		try {
			assertInBoundNamespace(bound, node.id);
		} catch (error) {
			if (!(error instanceof TokenDomainError)) throw error;
			const prefix = boundNodeIdPrefix(bound.rootId);
			const local = node.id.startsWith(prefix) ? 'web' : node.id;
			throw new TokenDomainError(
				error.code,
				`'${node.file}': ${error.message}`,
				node.idFromExtension
					? `Set $extensions["${VIOLET_EXTENSION_KEY}"].node in '${node.file}' to '${prefix}${local}'`
					: `Name the file '${prefix}${local}.tokens.json', or set $extensions["${VIOLET_EXTENSION_KEY}"].node in it to '${prefix}${local}'`,
			);
		}
		// As createNode does: an omitted parent is the bound caller's own node
		if (node.parentId === null) {
			node.parentId = bound.rootId;
		}
		for (const depId of [node.parentId, ...node.includes]) {
			if (!depId || planned.has(depId)) continue;
			if (!bound.liveIds.has(depId)) {
				throw new NodeNotFoundError(depId);
			}
		}
	}
}

/**
 * Check the whole plan before any node is created, so a later file's failure leaves nothing
 * behind: no planned node may exist yet, every value must reach CSS safely for the type it will
 * have (#1325), and every node must resolve within the inheritance depth limit. A token a file
 * overrides keeps the type the node resolves it with before the file: its parent's, or under
 * `includePolicy: "override"` an included one's; one it adds over an included token takes the
 * file's `$type`, or the included one's. Each node's types follow the resolver's order, so the
 * check agrees with each file's import (#4525).
 */
async function refuseBeforeWriting(
	ordered: PlannedNode[],
	db: Database,
	bound: ResolvedBoundScope | null,
): Promise<void> {
	for (const node of ordered) {
		if (await db.getNode(node.id)) {
			const inBranch = !bound || bound.allIds.has(node.id);
			throw new TokenDomainError(
				ErrorCodes.NODE_ALREADY_EXISTS,
				`Node '${node.id}' (from '${node.file}') already exists, so no node was created`,
				inBranch
					? `Import into an empty database, or delete '${node.id}' with 'violet-node-delete' first`
					: `Give '${node.file}' a different $extensions["${VIOLET_EXTENSION_KEY}"].node`,
			);
		}
	}

	const typesByNode = new Map<string, Map<string, CssValueMetadata | undefined>>();
	const typesOf = async (nodeId: string) =>
		typesByNode.get(nodeId) ?? (await storedTypes(nodeId, db, bound));
	// How many include levels each node's resolution needs, as the resolver counts them: a node's
	// chain needs as many as its deepest ancestor, and one more than each node it includes (#4525)
	const heightByNode = new Map<string, number>();
	const heightOf = async (nodeId: string) => {
		let height = heightByNode.get(nodeId);
		if (height === undefined) {
			height = await storedHeight(nodeId, db, bound);
			heightByNode.set(nodeId, height);
		}
		return height;
	};
	for (const node of ordered) {
		let height = node.parentId === null ? 0 : await heightOf(node.parentId);
		for (const id of node.includes) height = Math.max(height, 1 + (await heightOf(id)));
		if (height >= MAX_RESOLUTION_DEPTH) {
			throw new TokenDomainError(
				ErrorCodes.CIRCULAR_REFERENCE,
				`'${node.file}' would make node '${node.id}' resolve through ${height} levels of includes, past the limit of ${MAX_RESOLUTION_DEPTH - 1}, so no node was created`,
				`Include a node with a shorter include chain in '${node.file}'`,
			);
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
			// The file's own import reports it as invalid JSON when it reaches it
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
		throw new TokenDomainError(
			ErrorCodes.VALIDATION_ERROR,
			`Token IDs defined more than once, so no node was created: ${firstTen(duplicateIds)}`,
			'Give each token a unique ID (avoid defining the same ID across tiers or both nested and as a dotted sibling)',
		);
	}
	if (invalidIds.length > 0) {
		throw new TokenDomainError(
			ErrorCodes.VALIDATION_ERROR,
			`${invalidIds.length} token id(s) cannot be imported, so no node was created: ${firstTen(invalidIds)}`,
			TOKEN_ID_SUGGESTION,
		);
	}
	if (unsafe.length > 0) {
		throw new TokenDomainError(
			ErrorCodes.INVALID_TOKEN_VALUE,
			`${unsafe.length} value(s) cannot be imported safely, so no node was created: ${firstTen(unsafe)}`,
			UNSAFE_VALUE_SUGGESTION,
		);
	}
}

/** The types of the tokens a stored node resolves, for a file whose parent or include is not in the import */
async function storedTypes(
	nodeId: string,
	db: Database,
	bound: ResolvedBoundScope | null,
): Promise<Map<string, CssValueMetadata | undefined>> {
	if (!(await db.getNode(nodeId))) return new Map();
	const resolved = await resolveForScope(bound, () => resolveNodeTokenMap(db, nodeId));
	return new Map([...resolved].map(([id, token]) => [id, token.metadata]));
}

/** The include levels a stored node's resolution needs, for a file that sits under or includes it */
async function storedHeight(
	nodeId: string,
	db: Database,
	bound: ResolvedBoundScope | null,
): Promise<number> {
	if (!(await db.getNode(nodeId))) return 0;
	const ancestry = await db.getAncestryChain(nodeId);
	return (await resolveForScope(bound, () => resolveChainState(db, nodeId, ancestry))).height;
}

/**
 * A step's failure, told with the file it came from. A bound caller's missing node is refused as
 * every missing node is, naming no file, so the refusal reads the same whichever branch holds it.
 */
function fromFile(error: unknown, scope: AnalysisScope, what: string, file: string): unknown {
	if (!(error instanceof TokenDomainError)) return error;
	if (error instanceof NodeNotFoundError && scope.bound && !error.reference) return error;
	return new TokenDomainError(
		error.code,
		`Failed to ${what} from '${file}': ${error.message}`,
		error.suggestion,
	);
}

/** Create one node and import its file's tokens */
async function createNodeFromFile(
	node: PlannedNode,
	scope: AnalysisScope,
	stamp: MutationStamp,
	created: () => void,
): Promise<TokenTreeImport['nodes'][number]> {
	try {
		await createNode(
			scope,
			{
				id: node.id,
				name: node.id,
				parentId: node.parentId,
				type: node.type,
				includes: node.includes,
				...(node.includePolicy ? { includePolicy: node.includePolicy } : {}),
			},
			stamp,
		);
	} catch (error) {
		throw fromFile(error, scope, 'create node', node.file);
	}
	// The import keeps a bound caller inside its branch, which now holds the node just created
	created();

	// The new node's tokens resolve through stored includes, which can fail deeper than the plan's
	// check reached: a bound caller's failure is told without naming a node, as the registry tells
	// it (unprefixed, not retryable), and any other failure names the file
	const imported = await resolveForScope(scope.bound, async () => {
		try {
			return await importTokenFile(
				scope,
				{ targetNode: node.id, content: node.content, tiers: node.tiers },
				stamp,
			);
		} catch (error) {
			throw fromFile(error, scope, 'import tokens', node.file);
		}
	});
	if (imported.errors.length > 0) {
		throw new TokenDomainError(
			ErrorCodes.VALIDATION_ERROR,
			`Invalid tokens in '${node.file}': ${imported.errors
				.map((e) => `${e.tokenId} (${e.error})`)
				.join(', ')}`,
			'Fix the token IDs and run again',
		);
	}

	if (node.constraints.length > 0) {
		await scope.db.setConstraints(node.id, structuredClone(node.constraints));
	}

	return {
		id: node.id,
		parentId: node.parentId,
		file: node.file,
		tokensImported: imported.tokensImported,
	};
}

/** Up to ten entries, then `; …` when there are more */
function firstTen(entries: string[]): string {
	return `${entries.slice(0, 10).join('; ')}${entries.length > 10 ? '; …' : ''}`;
}
