/**
 * Token changes on a node, as plain functions of a store: add, override, subtract and reset. Each
 * validates the change as the `violet-token-*` command does, appends the operation and its audit
 * event, and throws `NodeNotFoundError` or `TokenDomainError` where the command fails (a `ZodError`
 * for malformed input, and a store's own errors, pass through). Worker-safe: no Node built-ins.
 */

import { z } from 'zod';
import {
	type AnalysisScope,
	NodeNotFoundError,
	assertInBoundSubtree,
	redactNodeForScope,
	sanitizeResolutionError,
	scopeResolvedToken,
} from './analysis/scope.js';
import { checkCssTokenValue } from './css/token-value.js';
import {
	InheritanceResolutionError,
	resolveAncestorTokenMap,
	resolveNodeTokenMap,
	tokenOrigin,
} from './engine/resolver.js';
import type { Database } from './storage.js';
import { TokenDomainError } from './tokens.js';
import { ErrorCodes } from './types/error-codes.js';
import type { Node } from './types/node.js';
import type { OperationRecord } from './types/operation.js';
import { type ResolvedToken, TokenMetadataSchema, TokenValueSchema } from './types/token.js';
import { validateTokenId } from './types/token-id.js';

/** What to do about a value refused as unsafe (#1325) */
export const UNSAFE_VALUE_SUGGESTION =
	"Give a plain value of the token's type (a colour, a length, a font list…) with no ';', braces, comments, '\\', '!' or url()";

/** What to do about a token id refused as unsafe (#1957) */
export const TOKEN_ID_SUGGESTION =
	"Use non-empty dot-separated segments of letters, digits, '_' and '-' only (for example 'color.brand.primary'), avoiding '__proto__', 'constructor' and 'prototype'";

const CYCLE_SUGGESTION = 'Remove the copy or include that creates the loop, then try again';

/**
 * The ids, time and author a change is stamped with. Each function draws from it only once the
 * change is validated, in the order its command did, so a recorded run replays the same ids and
 * times: a token change draws the operation's id, the time, then the audit event's id; a
 * token-file import draws, for each token it writes, the time, the operation's id, then the audit
 * event's id.
 */
export interface MutationStamp {
	/** Draw a new record id */
	id: () => string;
	/** Read the time, as an ISO timestamp */
	now: () => string;
	/** Who makes it; audited as 'system' (a token change) or 'import' (an import) when absent */
	actor?: string | null;
}

/** A change and the node it was made on, with references a bound caller may not see removed */
export interface TokenMutation<T> {
	change: T;
	node: Node;
}

export const AddTokenInputSchema = z.object({
	nodeId: z.string().min(1),
	tokenId: z.string().min(1),
	value: TokenValueSchema,
	metadata: TokenMetadataSchema.optional(),
	reason: z.string().optional(),
});

export const AddedTokenSchema = z.object({
	nodeId: z.string(),
	tokenId: z.string(),
	value: TokenValueSchema,
	operationId: z.string(),
});

export const OverrideTokenInputSchema = z.object({
	nodeId: z.string().min(1),
	tokenId: z.string().min(1),
	value: TokenValueSchema,
	reason: z.string().optional(),
});

export const OverriddenTokenSchema = z.object({
	nodeId: z.string(),
	tokenId: z.string(),
	oldValue: TokenValueSchema.optional(),
	newValue: TokenValueSchema,
	operationId: z.string(),
});

export const SubtractTokenInputSchema = z.object({
	nodeId: z.string().min(1),
	tokenId: z.string().min(1),
	reason: z.string().optional(),
});

export const SubtractedTokenSchema = z.object({
	nodeId: z.string(),
	tokenId: z.string(),
	operationId: z.string(),
});

export const ResetTokenInputSchema = z.object({
	nodeId: z.string().min(1),
	tokenId: z.string().min(1),
	toAncestor: z.string().optional(), // Specific ancestor, defaults to parent
	reason: z.string().optional(),
});

export const ResetTokenSchema = z.object({
	nodeId: z.string(),
	tokenId: z.string(),
	toAncestor: z.string(),
	operationId: z.string(),
});

export type AddTokenInput = z.input<typeof AddTokenInputSchema>;
export type AddedToken = z.infer<typeof AddedTokenSchema>;
export type OverrideTokenInput = z.input<typeof OverrideTokenInputSchema>;
export type OverriddenToken = z.infer<typeof OverriddenTokenSchema>;
export type SubtractTokenInput = z.input<typeof SubtractTokenInputSchema>;
export type SubtractedToken = z.infer<typeof SubtractedTokenSchema>;
export type ResetTokenInput = z.input<typeof ResetTokenInputSchema>;
export type ResetToken = z.infer<typeof ResetTokenSchema>;

/**
 * What a token change replaced, for its audit event (#90): the value the node
 * resolved before the change, inherited or its own, and where it came from.
 */
export interface PreviousValue {
	/** The value before the change as JSON; null when the node had no such token */
	oldValue: string | null;
	/**
	 * Audit metadata: the node the old value resolved at, and whether that is an ancestor's; the node
	 * that wrote it, however many copies carried it (`oldValueWrittenAt`); and whether it held a
	 * reference the node could not follow (`oldValueUnresolved`), so a bound reader of the record is
	 * not shown a token id from another branch (#3929)
	 */
	metadata: {
		oldValueFrom?: string;
		inherited?: boolean;
		oldValueWrittenAt?: string;
		oldValueUnresolved?: true;
	};
}

export function previousValue(nodeId: string, previous: ResolvedToken | undefined): PreviousValue {
	if (!previous) {
		return { oldValue: null, metadata: {} };
	}
	return {
		oldValue: JSON.stringify(previous.value),
		metadata: {
			oldValueFrom: previous.resolvedAt,
			inherited: previous.resolvedAt !== nodeId,
			oldValueWrittenAt: tokenOrigin(previous).valueFrom,
			...(previous.referenceError ? { oldValueUnresolved: true as const } : {}),
		},
	};
}

/**
 * previousValue for a token, resolving the node first. A node that cannot be
 * resolved (a cycle) records no old value rather than failing the change.
 */
export async function resolvePreviousValue(
	db: Database,
	nodeId: string,
	tokenId: string,
): Promise<PreviousValue> {
	try {
		return previousValue(nodeId, (await resolveNodeTokenMap(db, nodeId)).get(tokenId));
	} catch (error) {
		if (error instanceof InheritanceResolutionError) {
			return previousValue(nodeId, undefined);
		}
		throw error;
	}
}

function refuseUnsafeTokenId(tokenId: string): void {
	const tokenIdError = validateTokenId(tokenId);
	if (tokenIdError) {
		throw new TokenDomainError(ErrorCodes.VALIDATION_ERROR, tokenIdError, TOKEN_ID_SUGGESTION);
	}
}

function refuseUnsafeValue(
	tokenId: string,
	value: unknown,
	metadata: Parameters<typeof checkCssTokenValue>[1],
): void {
	const unsafe = checkCssTokenValue(value, metadata);
	if (unsafe) {
		throw new TokenDomainError(
			ErrorCodes.INVALID_TOKEN_VALUE,
			`The value of '${tokenId}' ${unsafe}`,
			UNSAFE_VALUE_SUGGESTION,
		);
	}
}

/** The live node a change is made on, refused as missing when absent, deleted or outside the bound branch */
async function liveNode(scope: AnalysisScope, nodeId: string): Promise<Node> {
	const node = await scope.db.getNode(nodeId);
	if (!node) throw new NodeNotFoundError(nodeId);
	if (node.deletedAt) {
		throw new NodeNotFoundError(
			nodeId,
			`Node '${nodeId}' has been deleted`,
			`Use 'violet-node-list' to see the nodes that are not deleted`,
		);
	}
	return node;
}

/** A copy or include loop, reported without naming nodes a bound caller may not see */
function cycleError(error: InheritanceResolutionError, scope: AnalysisScope): TokenDomainError {
	return new TokenDomainError(
		ErrorCodes.CIRCULAR_REFERENCE,
		sanitizeResolutionError(error, scope.bound ?? null),
		CYCLE_SUGGESTION,
	);
}

/** The token as the node resolves it, refused as `TOKEN_NOT_FOUND` when it has none */
async function resolvedToken(
	scope: AnalysisScope,
	nodeId: string,
	tokenId: string,
	suggestion: string,
): Promise<ResolvedToken> {
	let previous: ResolvedToken | undefined;
	try {
		previous = (await resolveNodeTokenMap(scope.db, nodeId)).get(tokenId);
	} catch (error) {
		if (error instanceof InheritanceResolutionError) throw cycleError(error, scope);
		throw error;
	}
	if (!previous) {
		throw new TokenDomainError(
			ErrorCodes.TOKEN_NOT_FOUND,
			`Token '${tokenId}' not found in node '${nodeId}' or its ancestors`,
			suggestion,
		);
	}
	return previous;
}

/**
 * Add a new token to a node. The token must not exist on the node or in its ancestors, its id
 * must be safe, and its value one its type can hold safely.
 */
export async function addToken(
	scope: AnalysisScope,
	rawInput: AddTokenInput,
	stamp: MutationStamp,
): Promise<TokenMutation<AddedToken>> {
	const { db } = scope;
	const input = AddTokenInputSchema.parse(rawInput);
	assertInBoundSubtree(scope.bound, input.nodeId);

	// Reject ids that could reach Object.prototype or break CSS/SCSS names (#1957)
	refuseUnsafeTokenId(input.tokenId);
	// Refuse a value its type cannot hold safely, before it can reach an export (#1325)
	refuseUnsafeValue(input.tokenId, input.value, input.metadata);

	const node = await liveNode(scope, input.nodeId);

	const existingOps = await db.getOperations(input.nodeId);
	let latest: OperationRecord | undefined;
	for (const op of existingOps) {
		if (op.tokenId !== input.tokenId || (op.type !== 'add' && op.type !== 'subtract')) continue;
		if (!latest || op.sequence > latest.sequence) latest = op;
	}
	if (latest?.type === 'add') {
		throw new TokenDomainError(
			ErrorCodes.TOKEN_ALREADY_EXISTS,
			`Token '${input.tokenId}' already exists at node '${input.nodeId}'`,
			`Use 'violet-token-override' to change an existing token's value`,
		);
	}

	// The token must not already be provided by an ancestor: an add op for an id that
	// is already resolved is ignored by the resolver, so reject it instead of
	// silently doing nothing.
	let inherited: Map<string, ResolvedToken>;
	try {
		inherited = await resolveAncestorTokenMap(db, node.parentId);
	} catch (error) {
		if (error instanceof InheritanceResolutionError) throw cycleError(error, scope);
		throw error;
	}
	if (inherited.has(input.tokenId)) {
		throw new TokenDomainError(
			ErrorCodes.TOKEN_ALREADY_EXISTS,
			`Token '${input.tokenId}' already exists in an ancestor of node '${input.nodeId}'`,
			`Use 'violet-token-override' to change an inherited token's value`,
		);
	}

	const operationId = stamp.id();
	const now = stamp.now();
	await db.appendOperation({
		id: operationId,
		nodeId: input.nodeId,
		type: 'add',
		tokenId: input.tokenId,
		value: JSON.stringify(input.value),
		metadata: input.metadata ? JSON.stringify(input.metadata) : null,
		fromNode: null,
		asTokenId: null,
		toAncestor: null,
		reason: input.reason || null,
		author: stamp.actor || null,
		createdAt: now,
	});
	await db.addAuditEvent({
		id: stamp.id(),
		timestamp: now,
		eventType: 'token_created',
		actor: stamp.actor || 'system',
		targetNode: input.nodeId,
		targetToken: input.tokenId,
		oldValue: null,
		newValue: JSON.stringify({ value: input.value, metadata: input.metadata }),
		metadata: JSON.stringify({ reason: input.reason }),
	});

	return {
		change: { nodeId: input.nodeId, tokenId: input.tokenId, value: input.value, operationId },
		node: redactNodeForScope(node, scope.bound),
	};
}

/**
 * Override a token's value at a node. The token must resolve there (inherited, included, copied
 * or added), and the new value must be one its type can hold safely. `replaced` is true when the
 * node already overrode the token.
 */
export async function overrideToken(
	scope: AnalysisScope,
	rawInput: OverrideTokenInput,
	stamp: MutationStamp,
): Promise<TokenMutation<OverriddenToken> & { replaced: boolean }> {
	const { db } = scope;
	const input = OverrideTokenInputSchema.parse(rawInput);
	assertInBoundSubtree(scope.bound, input.nodeId);

	refuseUnsafeTokenId(input.tokenId);
	const node = await liveNode(scope, input.nodeId);

	// The token must exist; overriding an unknown id would otherwise create a phantom token
	const previous = await resolvedToken(
		scope,
		input.nodeId,
		input.tokenId,
		`Use 'violet-token-add' to create a new token, or 'violet-token-resolve' to see available tokens`,
	);
	refuseUnsafeValue(input.tokenId, input.value, previous.metadata);

	// The old value is what the node resolved before, even when inherited (#90)
	const existingOps = await db.getOperations(input.nodeId);
	const replaced = existingOps.some((op) => op.tokenId === input.tokenId && op.type === 'override');
	const before = previousValue(input.nodeId, previous);

	const operationId = stamp.id();
	const now = stamp.now();
	await db.appendOperation({
		id: operationId,
		nodeId: input.nodeId,
		type: 'override',
		tokenId: input.tokenId,
		value: JSON.stringify(input.value),
		metadata: null,
		fromNode: null,
		asTokenId: null,
		toAncestor: null,
		reason: input.reason || null,
		author: stamp.actor || null,
		createdAt: now,
	});
	await db.addAuditEvent({
		id: stamp.id(),
		timestamp: now,
		eventType: 'token_updated',
		actor: stamp.actor || 'system',
		targetNode: input.nodeId,
		targetToken: input.tokenId,
		oldValue: before.oldValue,
		newValue: JSON.stringify(input.value),
		metadata: JSON.stringify({ reason: input.reason, ...before.metadata }),
	});

	return {
		change: {
			nodeId: input.nodeId,
			tokenId: input.tokenId,
			// What another branch wrote stays withheld from a bound caller (#3929)
			oldValue: scopeResolvedToken(previous, scope.bound).value,
			newValue: input.value,
			operationId,
		},
		node: redactNodeForScope(node, scope.bound),
		replaced,
	};
}

/**
 * Remove a token from a node and its descendants. The token must resolve at the node: subtracting
 * one that does not would be a recorded no-op.
 */
export async function subtractToken(
	scope: AnalysisScope,
	rawInput: SubtractTokenInput,
	stamp: MutationStamp,
): Promise<TokenMutation<SubtractedToken>> {
	const { db } = scope;
	const input = SubtractTokenInputSchema.parse(rawInput);
	assertInBoundSubtree(scope.bound, input.nodeId);

	const node = await liveNode(scope, input.nodeId);
	const previous = await resolvedToken(
		scope,
		input.nodeId,
		input.tokenId,
		`Use 'violet-token-resolve ${input.nodeId}' to see available tokens`,
	);

	const operationId = stamp.id();
	const now = stamp.now();
	await db.appendOperation({
		id: operationId,
		nodeId: input.nodeId,
		type: 'subtract',
		tokenId: input.tokenId,
		value: null,
		metadata: null,
		fromNode: null,
		asTokenId: null,
		toAncestor: null,
		reason: input.reason || null,
		author: stamp.actor || null,
		createdAt: now,
	});

	// Audited with the value removed, even when inherited (#90)
	const before = previousValue(input.nodeId, previous);
	await db.addAuditEvent({
		id: stamp.id(),
		timestamp: now,
		eventType: 'token_deleted',
		actor: stamp.actor || 'system',
		targetNode: input.nodeId,
		targetToken: input.tokenId,
		oldValue: before.oldValue,
		newValue: null,
		metadata: JSON.stringify({ reason: input.reason, ...before.metadata }),
	});

	return {
		change: { nodeId: input.nodeId, tokenId: input.tokenId, operationId },
		node: redactNodeForScope(node, scope.bound),
	};
}

/**
 * Reset a token at a node to an ancestor's value (the parent's when `toAncestor` is omitted),
 * undoing local customizations. A root has no ancestor to reset to.
 */
export async function resetToken(
	scope: AnalysisScope,
	rawInput: ResetTokenInput,
	stamp: MutationStamp,
): Promise<TokenMutation<ResetToken>> {
	const { db } = scope;
	const input = ResetTokenInputSchema.parse(rawInput);
	const bound = scope.bound ?? null;
	assertInBoundSubtree(bound, input.nodeId);
	assertInBoundSubtree(bound, input.toAncestor);

	const node = await liveNode(scope, input.nodeId);

	// A reset only lands on an ancestor of the node; anything else would be a
	// stored no-op (see the reset rules in resolver.ts)
	if (!node.parentId) {
		throw new TokenDomainError(
			ErrorCodes.INVALID_PARENT,
			`'${input.nodeId}' is a root node, so it has no ancestor to reset to`,
			`Use 'violet-token-override' or 'violet-token-subtract' to change a root's token`,
		);
	}
	let targetAncestor = input.toAncestor;
	if (targetAncestor) {
		const ancestryChain = await db.getAncestryChain(input.nodeId);
		if (!ancestryChain.includes(targetAncestor)) {
			const visibleAncestors = bound
				? ancestryChain.filter((id) => bound.liveIds.has(id))
				: ancestryChain;
			throw new TokenDomainError(
				ErrorCodes.INVALID_PARENT,
				`'${targetAncestor}' is not an ancestor of '${input.nodeId}'`,
				visibleAncestors.length > 0
					? `Valid ancestors: ${visibleAncestors.join(', ')}`
					: 'Omit toAncestor to reset to the inherited value',
			);
		}
	} else {
		targetAncestor = node.parentId;
	}

	// The value the reset replaces, even when inherited (#90)
	const before = await resolvePreviousValue(db, input.nodeId, input.tokenId);

	const operationId = stamp.id();
	const now = stamp.now();
	await db.appendOperation({
		id: operationId,
		nodeId: input.nodeId,
		type: 'reset',
		tokenId: input.tokenId,
		value: null,
		metadata: null,
		fromNode: null,
		asTokenId: null,
		toAncestor: targetAncestor,
		reason: input.reason || null,
		author: stamp.actor || null,
		createdAt: now,
	});
	await db.addAuditEvent({
		id: stamp.id(),
		timestamp: now,
		eventType: 'token_updated',
		actor: stamp.actor || 'system',
		targetNode: input.nodeId,
		targetToken: input.tokenId,
		oldValue: before.oldValue,
		newValue: JSON.stringify({ reset: true, toAncestor: targetAncestor }),
		metadata: JSON.stringify({ reason: input.reason, ...before.metadata }),
	});

	return {
		change: {
			nodeId: input.nodeId,
			tokenId: input.tokenId,
			toAncestor: targetAncestor,
			operationId,
		},
		node: redactNodeForScope(node, scope.bound),
	};
}
