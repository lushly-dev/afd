/**
 * Writing a tree as token files, one per node, each holding only that node's own operations and
 * constraints: the `violet-export-tree` command's work, as a function of a store. The inverse of
 * a tree import (#1322, #2330): reading the files back builds a tree that resolves and validates
 * the same, and exporting that tree again gives the same files. Worker-safe: no Node built-ins.
 */

import { z } from 'zod';
import {
	type AnalysisScope,
	NodeNotFoundError,
	type ResolvedBoundScope,
	assertInBoundSubtree,
	boundRootOrInput,
	isVisibleSource,
	sanitizeResolutionError,
} from '../analysis/scope.js';
import { selectSubtree } from '../analysis/subtree.js';
import {
	findDuplicateConstraintIds,
	validateConstraintSemantics,
} from '../constraint-mutations.js';
import { type CssValueMetadata, checkCssTokenValue } from '../css/token-value.js';
import {
	InheritanceResolutionError,
	resolveAncestorTokenMap,
	resolveNodeTokenMap,
} from '../engine/resolver.js';
import { TokenDomainError } from '../tokens.js';
import { type Constraint, ConstraintSchema } from '../types/constraint.js';
import { ErrorCodes } from '../types/error-codes.js';
import type { Node } from '../types/node.js';
import type { OperationRecord } from '../types/operation.js';
import { type TokenMetadata, TokenMetadataSchema } from '../types/token.js';
import { validateTokenId } from '../types/token-id.js';
import { VIOLET_EXTENSION_KEY, dtcgTypeToCategory } from './flatten.js';
import { byCodePoint, fileNames, nodeIdFromFileName } from './names.js';

/** Input for writing a tree as files */
export const TokenTreeExportInputSchema = z.object({
	/** Subtree to write; defaults to every tree, or to a bound caller's own node */
	rootId: z.string().min(1).optional(),
});

export type TokenTreeExportInput = z.input<typeof TokenTreeExportInputSchema>;

export const TokenTreeFileSchema = z.object({
	/** File name, `<node>.tokens.json` */
	name: z.string(),
	/** The node the file holds */
	node: z.string(),
	/** DTCG JSON, two-space indented, ending in a newline */
	content: z.string(),
});

export const TokenTreeExportSchema = z.object({
	files: z.array(TokenTreeFileSchema),
	/** Settings the files cannot carry, so a round trip through a tree import drops them */
	dropped: z.array(
		z.object({
			node: z.string(),
			token: z.string().optional(),
			fields: z.array(z.string()),
		}),
	),
});

export type TokenTreeExport = z.infer<typeof TokenTreeExportSchema>;

/** A node's own operation that a token file cannot hold */
interface Unwritable {
	node: string;
	token: string;
	why: string;
}

const TIER_GROUPS = new Set(['global', 'component']);
const ALL_TIERS = new Set(['global', 'semantic', 'component']);

/** Token metadata fields a file carries: `$type`, `$description`, and the tier group */
const WRITTEN_FIELDS = new Set(['type', 'description', 'tier', 'category']);

/** Metadata defaults, which a file need not carry since reading it back applies them */
const DEFAULT_METADATA = TokenMetadataSchema.parse({});

function parseJson(text: string | null): unknown {
	if (text === null) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

/** Fields of stored metadata a file would drop: set, not a default, and not written */
function droppedMetadataFields(metadata: Partial<TokenMetadata>): string[] {
	return Object.entries(metadata).flatMap(([field, value]) => {
		if (value === undefined) return [];
		if (WRITTEN_FIELDS.has(field)) return [];
		const fallback = (DEFAULT_METADATA as Record<string, unknown>)[field];
		return JSON.stringify(value) === JSON.stringify(fallback) ? [] : [field];
	});
}

/** Node settings a file's extension cannot carry */
function droppedNodeFields(node: Node): string[] {
	const fields: string[] = [];
	if (node.name !== node.id) fields.push('name');
	if (node.owner) fields.push('owner');
	if (node.status !== 'active') fields.push('status');
	if (node.sunsetAt) fields.push('sunsetAt');
	if (node.replacedBy) fields.push('replacedBy');
	if (node.tags.length > 0) fields.push('tags');
	return fields;
}

/** One token as the file holds it */
interface WrittenToken {
	id: string;
	value: unknown;
	type?: string;
	category?: string;
	description?: string;
	tier?: string;
}

/**
 * The tokens a node's own operations set, one per id, each at its last value.
 * An add and the overrides after it on the same node read back as one add.
 */
function ownTokens(
	node: Node,
	ops: OperationRecord[],
	inherited: ReadonlySet<string>,
	unwritable: Unwritable[],
	dropped: TokenTreeExport['dropped'],
	bound: ResolvedBoundScope | null | undefined,
): WrittenToken[] {
	const tokens = new Map<string, WrittenToken>();
	for (const op of [...ops].sort((a, b) => a.sequence - b.sequence)) {
		if (op.type !== 'add' && op.type !== 'override') {
			const hiddenSource = Boolean(op.fromNode && !isVisibleSource(bound, op.fromNode));
			const token = hiddenSource && op.asTokenId ? op.asTokenId : op.tokenId;
			unwritable.push({ node: node.id, token, why: `a ${op.type}` });
			continue;
		}
		// An add for a token an ancestor now provides does nothing (the ancestor's add
		// wins), and read back it would be an override that does; so it is left out
		if (op.type === 'add' && inherited.has(op.tokenId)) {
			dropped.push({ node: node.id, token: op.tokenId, fields: ['add shadowed by an ancestor'] });
			continue;
		}
		const value = parseJson(op.value);
		const existing = tokens.get(op.tokenId);
		if (op.type === 'override' || existing) {
			tokens.set(op.tokenId, { ...(existing ?? { id: op.tokenId }), value });
			continue;
		}
		const metadata = (parseJson(op.metadata) ?? {}) as Partial<TokenMetadata>;
		const fields = droppedMetadataFields(metadata);
		if (fields.length > 0) dropped.push({ node: node.id, token: op.tokenId, fields });
		const derivedCategory = metadata.type
			? dtcgTypeToCategory(metadata.type)
			: DEFAULT_METADATA.category;
		const explicitCategory =
			metadata.category &&
			metadata.category !== derivedCategory &&
			metadata.category !== DEFAULT_METADATA.category
				? metadata.category
				: undefined;
		tokens.set(op.tokenId, {
			id: op.tokenId,
			value,
			...(metadata.type ? { type: metadata.type } : {}),
			...(explicitCategory ? { category: explicitCategory } : {}),
			...(metadata.description ? { description: metadata.description } : {}),
			...(metadata.tier && TIER_GROUPS.has(metadata.tier) ? { tier: metadata.tier } : {}),
		});
	}
	return [...tokens.values()].sort((a, b) => byCodePoint(a.id, b.id));
}

type Group = Record<string, unknown>;

/** A group with no prototype, so no key can reach Object.prototype */
const newGroup = (): Group => Object.create(null) as Group;

/**
 * Nest tokens as DTCG groups. A token whose id runs on from another token's id
 * (`color.border` and `color.border.focus`) cannot sit inside it, since a DTCG
 * token has no children; the rest of its path is written as one dotted key
 * beside it (`"border.focus"`), which a tree import reads back to the same id.
 * Records a token the format cannot hold: a segment DTCG reads as a keyword.
 */
function nestTokens(
	nodeId: string,
	tokens: WrittenToken[],
	tiers: boolean,
	unwritable: Unwritable[],
): Group {
	const root = newGroup();
	const leaves = new Set<object>();
	for (const token of tokens) {
		const segments = token.id.split('.');
		if (segments.some((segment) => segment === '' || segment.startsWith('$'))) {
			unwritable.push({ node: nodeId, token: token.id, why: 'an id DTCG cannot name' });
			continue;
		}
		if (validateTokenId(token.id) !== null) {
			unwritable.push({ node: nodeId, token: token.id, why: 'an unsafe token id' });
			continue;
		}
		if (tiers && !token.tier && ALL_TIERS.has(segments[0] ?? '')) {
			unwritable.push({ node: nodeId, token: token.id, why: 'an id that reads as a tier group' });
			continue;
		}
		const path = token.tier ? [token.tier, ...segments] : segments;
		let group = root;
		let index = 0;
		// Descend while the next segment is a group (or free); stop at a token
		while (index < path.length - 1) {
			const segment = path[index] as string;
			const next = Object.hasOwn(group, segment) ? group[segment] : undefined;
			if (next !== undefined && leaves.has(next as object)) break;
			if (next === undefined) group[segment] = newGroup();
			group = group[segment] as Group;
			index += 1;
		}
		const key = path.slice(index).join('.');
		if (Object.hasOwn(group, key)) {
			unwritable.push({ node: nodeId, token: token.id, why: 'an id that is also a group' });
			continue;
		}
		const leaf = {
			...(token.type ? { $type: token.type } : {}),
			$value: token.value,
			...(token.description ? { $description: token.description } : {}),
			...(token.category
				? { $extensions: { [VIOLET_EXTENSION_KEY]: { category: token.category } } }
				: {}),
		};
		leaves.add(leaf);
		group[key] = leaf;
	}
	return root;
}

/** The value checks a file's tokens must pass, as a tree import will apply them (#1325) */
function unsafeWrittenValues(
	nodeId: string,
	tokens: WrittenToken[],
	resolved: Map<string, { metadata?: CssValueMetadata }>,
): string[] {
	return tokens.flatMap((token) => {
		const metadata = token.type ? { type: token.type } : resolved.get(token.id)?.metadata;
		const problem = checkCssTokenValue(token.value, metadata);
		return problem ? [`${nodeId}: '${token.id}' ${problem}`] : [];
	});
}

/** Validate and canonically sort a node's constraints so a tree import reads them back identically (#2330) */
function serializeConstraints(
	nodeId: string,
	rawConstraints: Constraint[],
	invalid: string[],
): Constraint[] {
	const parsed: Constraint[] = [];
	for (const constraint of rawConstraints) {
		const check = ConstraintSchema.safeParse(constraint);
		if (!check.success) {
			const issues = check.error.issues
				.map((issue) => `${issue.path.join('.')} ${issue.message}`.trim())
				.join('; ');
			invalid.push(`${nodeId}: invalid constraint (${issues})`);
			continue;
		}
		parsed.push(check.data);
	}
	const duplicateIds = findDuplicateConstraintIds(parsed);
	if (duplicateIds.length > 0) {
		invalid.push(`${nodeId}: duplicate constraint IDs: ${duplicateIds.join(', ')}`);
	}
	const semanticError = validateConstraintSemantics(parsed);
	if (semanticError) {
		invalid.push(`${nodeId}: ${semanticError.message}`);
	}
	return parsed.sort((a, b) => byCodePoint(a.id, b.id));
}

/**
 * A resolver's answer, with a bound caller's inheritance failure (a cycle or depth limit) told as
 * the registry tells it: `CIRCULAR_REFERENCE`, with no node of another branch named. An unbound
 * caller's failure passes through.
 */
async function resolveForScope<T>(
	bound: ResolvedBoundScope | null | undefined,
	resolve: () => Promise<T>,
): Promise<T> {
	try {
		return await resolve();
	} catch (error) {
		if (bound && error instanceof InheritanceResolutionError) {
			throw new TokenDomainError(
				ErrorCodes.CIRCULAR_REFERENCE,
				sanitizeResolutionError(error, bound),
				'Remove the copy or include that creates the loop, then try again',
				{ retryable: false },
			);
		}
		throw error;
	}
}

/** Up to ten entries, then `; …` when there are more */
function firstTen(entries: string[]): string {
	return `${entries.slice(0, 10).join('; ')}${entries.length > 10 ? '; …' : ''}`;
}

/**
 * Write a tree as files, as `violet-export-tree` does: every tree, or the subtree under `rootId`.
 * A bound caller (`scope.bound`) writes its own node's subtree by default and is refused a root
 * outside its branch exactly as a missing one. Its files name no include or copy source outside
 * its branch except on its ancestors, and an inheritance cycle is told without naming a node. Throws `TokenDomainError` when a node holds something a file cannot carry: an invalid
 * stored constraint, a value stored before values were checked, or an operation other than an
 * add or override.
 */
export async function exportTokenTree(
	scope: AnalysisScope,
	rawInput: TokenTreeExportInput,
): Promise<TokenTreeExport> {
	const { db, bound } = scope;
	const input = TokenTreeExportInputSchema.parse(rawInput);
	const rootId = boundRootOrInput(bound, input.rootId);
	// The root actually written, a bound caller's own node by default, must be in its branch
	assertInBoundSubtree(bound, rootId);

	const nodes = await selectSubtree(db, rootId);
	if (!nodes) throw new NodeNotFoundError(rootId as string);

	const files: TokenTreeExport['files'] = [];
	const dropped: TokenTreeExport['dropped'] = [];
	const unwritable: Unwritable[] = [];
	const unsafe: string[] = [];
	const invalidConstraints: string[] = [];
	const names = fileNames(nodes.map((node) => node.id));

	for (const node of nodes) {
		const nodeFields = droppedNodeFields(node);
		if (nodeFields.length > 0) dropped.push({ node: node.id, fields: nodeFields });

		const inherited = new Set(
			(await resolveForScope(bound, () => resolveAncestorTokenMap(db, node.parentId))).keys(),
		);
		const ops = await db.getOperations(node.id);
		const tokens = ownTokens(node, ops, inherited, unwritable, dropped, bound);
		const resolved = await resolveForScope(bound, () => resolveNodeTokenMap(db, node.id));
		unsafe.push(...unsafeWrittenValues(node.id, tokens, resolved));
		const tiers = tokens.some((token) => token.tier);
		const groups = nestTokens(node.id, tokens, tiers, unwritable);
		const constraints = serializeConstraints(
			node.id,
			await db.getConstraints(node.id),
			invalidConstraints,
		);
		const name = names.get(node.id) as string;
		const visibleIncludes = node.includes.filter((id) => isVisibleSource(bound, id));
		if (visibleIncludes.length < node.includes.length) {
			dropped.push({ node: node.id, fields: ['includes (outside scope)'] });
		}
		const extension = {
			...(nodeIdFromFileName(name) === node.id ? {} : { node: node.id }),
			...(node.parentId ? { parent: node.parentId } : {}),
			type: node.type,
			...(visibleIncludes.length > 0 ? { includes: visibleIncludes } : {}),
			...(node.includePolicy !== 'merge' ? { includePolicy: node.includePolicy } : {}),
			...(tiers ? { tiers: true } : {}),
			...(constraints.length > 0 ? { constraints } : {}),
		};
		const content = { $extensions: { [VIOLET_EXTENSION_KEY]: extension }, ...groups };
		files.push({ name, node: node.id, content: `${JSON.stringify(content, null, 2)}\n` });
	}
	files.sort((a, b) => byCodePoint(a.name, b.name));

	if (invalidConstraints.length > 0) {
		throw new TokenDomainError(
			ErrorCodes.VALIDATION_ERROR,
			`${invalidConstraints.length} stored constraint(s) cannot be written as files violet-import-tree would read: ${firstTen(invalidConstraints)}`,
			"Fix each invalid constraint with 'violet-constraint-set', then export again",
		);
	}

	if (unsafe.length > 0) {
		throw new TokenDomainError(
			ErrorCodes.INVALID_TOKEN_VALUE,
			`${unsafe.length} value(s) stored before values were checked cannot be written as files violet-import-tree would read: ${firstTen(unsafe)}`,
			"Fix each value with 'violet-token-override' at the node that sets it, then export again",
		);
	}

	if (unwritable.length > 0) {
		const listed = unwritable
			.slice(0, 10)
			.map((entry) => `${entry.node}: ${entry.why} of '${entry.token}'`)
			.join('; ');
		const hasUnsafeId = unwritable.some(
			(entry) => entry.why === 'an unsafe token id' || entry.why === 'an id DTCG cannot name',
		);
		throw new TokenDomainError(
			ErrorCodes.OPERATION_NOT_ALLOWED,
			`${unwritable.length} operation(s) cannot be written as token files: ${listed}${unwritable.length > 10 ? '; …' : ''}`,
			hasUnsafeId
				? "Copy any token with an unsafe id to a safe name with 'violet-token-copy' (using asTokenId) or add its replacement, then remove the legacy operation with 'violet-token-remove' and export again"
				: "A file holds adds and overrides only: replace a subtract, reset or copy with 'violet-token-override' or 'violet-token-remove' (see violet-node-get with includeOperations), then export again",
		);
	}

	return { files, dropped };
}

/** What `exportTokenTree` wrote, as the command reports it */
export function describeTokenTreeExport(result: TokenTreeExport): string {
	return `Wrote ${result.files.length} file(s), one per node${result.dropped.length > 0 ? `; ${result.dropped.length} setting(s) the files cannot carry are listed in dropped` : ''}`;
}
