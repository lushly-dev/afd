/**
 * Importing a Style Dictionary or DTCG token file into a node, and checking one before it is
 * imported: the `violet-import-json` and `violet-import-validate` commands' work, as functions of
 * a store. Worker-safe: no Node built-ins.
 */
import { z } from 'zod';
import { type AnalysisScope, NodeNotFoundError, assertInBoundSubtree } from '../analysis/scope.js';
import { resolveAncestorTokenMap, resolveNodeTokenMap, tokenOrigin } from '../engine/resolver.js';
import {
	type MutationStamp,
	TOKEN_ID_SUGGESTION,
	UNSAFE_VALUE_SUGGESTION,
} from '../token-mutations.js';
import { TokenDomainError } from '../tokens.js';
import { ErrorCodes } from '../types/error-codes.js';
import type { Node } from '../types/node.js';
import { validateTokenId } from '../types/token-id.js';
import { unsafeImportValues } from './checks.js';
import { type FlatToken, findDuplicateTokenIds, flattenTokenFile } from './flatten.js';

/** What to import, and how */
export const TokenFileImportInputSchema = z.object({
	/** JSON content or path (CLI resolves path to content) */
	content: z.string().min(1),
	/** Target node to import into */
	targetNode: z.string().min(1),
	/** Merge with existing tokens (overrides) vs fail on conflict */
	merge: z.boolean().default(false),
	/** Dry-run: validate only, don't commit */
	dryRun: z.boolean().default(false),
	/** Prefix to add to all token IDs */
	prefix: z.string().optional(),
	/** Read top-level global/semantic/component groups as token tiers, not ID segments */
	tiers: z.boolean().default(false),
});

/** The `violet-import-json` command's report */
export const TokenFileImportSchema = z.object({
	targetNode: z.string(),
	tokensImported: z.number(),
	tokensSkipped: z.number(),
	conflicts: z.array(
		z.object({
			tokenId: z.string(),
			existingValue: z.unknown(),
			importValue: z.unknown(),
		}),
	),
	errors: z.array(
		z.object({
			tokenId: z.string(),
			error: z.string(),
		}),
	),
	dryRun: z.boolean(),
});

/** What to check */
export const TokenFileValidationInputSchema = z.object({
	/** JSON content to validate */
	content: z.string().min(1),
	/** Target node to import into (for conflict detection) */
	targetNode: z.string().min(1),
	/** Format of the content */
	format: z.enum(['json', 'yaml']).default('json'),
	/** Prefix to prepend to all token IDs */
	prefix: z.string().optional(),
	/** Read top-level global/semantic/component groups as token tiers, not ID segments */
	tiers: z.boolean().default(false),
});

/** The `violet-import-validate` command's report */
export const TokenFileValidationSchema = z.object({
	valid: z.boolean(),
	tokenCount: z.number(),
	errors: z.array(
		z.object({
			tokenId: z.string().optional(),
			error: z.string(),
		}),
	),
	warnings: z.array(
		z.object({
			tokenId: z.string(),
			warning: z.string(),
		}),
	),
	diff: z.object({
		add: z.number(),
		update: z.number(),
		unchanged: z.number(),
	}),
	tokens: z.array(
		z.object({
			id: z.string(),
			value: z.unknown(),
			status: z.enum(['add', 'update', 'unchanged']),
		}),
	),
});

export type TokenFileImportInput = z.input<typeof TokenFileImportInputSchema>;
export type TokenFileImport = z.infer<typeof TokenFileImportSchema>;
export type TokenFileValidationInput = z.input<typeof TokenFileValidationInputSchema>;
export type TokenFileValidation = z.infer<typeof TokenFileValidationSchema>;

/** The live node an import names, refused as missing outside a bound caller's branch */
async function targetNode(scope: AnalysisScope, nodeId: string): Promise<Node> {
	assertInBoundSubtree(scope.bound, nodeId);
	const node = await scope.db.getNode(nodeId);
	if (!node) {
		throw new NodeNotFoundError(
			nodeId,
			`Target node '${nodeId}' not found`,
			`Use 'violet-node-create --name ${nodeId}' to create it first`,
		);
	}
	return node;
}

/** The first ten entries of a list, joined, with an ellipsis when there are more */
function firstTen(list: string[]): string {
	return `${list.slice(0, 10).join('; ')}${list.length > 10 ? '; …' : ''}`;
}

/**
 * Import a token file into a node (`violet-import-json`). The whole file is refused, before
 * anything is written, for unreadable JSON, a token id defined twice or unusable, or a value that
 * cannot reach CSS safely as the type it will have. A token the node already defines is a
 * conflict, overridden with `merge` and refused without it; a token it inherits becomes an
 * override. With `dryRun`, nothing is written and `tokensSkipped` counts what would be imported.
 *
 * Each written token draws the time, then its operation's id, then its audit event's id from
 * `stamp`. Throws `NodeNotFoundError` for a missing target or one outside a bound caller's
 * branch, and `TokenDomainError` for a refused file.
 */
export async function importTokenFile(
	scope: AnalysisScope,
	rawInput: TokenFileImportInput,
	stamp: MutationStamp,
): Promise<TokenFileImport> {
	const input = TokenFileImportInputSchema.parse(rawInput);
	const { db } = scope;
	const node = await targetNode(scope, input.targetNode);

	let parsedContent: Record<string, unknown>;
	try {
		parsedContent = JSON.parse(input.content);
	} catch {
		throw new TokenDomainError(
			ErrorCodes.VALIDATION_ERROR,
			'Invalid JSON content',
			'Ensure the content is valid Style Dictionary or DTCG JSON',
		);
	}

	const flatTokens = flattenTokenFile(parsedContent, input.prefix, { tiers: input.tiers });

	const duplicates = findDuplicateTokenIds(flatTokens);
	if (duplicates.length > 0) {
		throw new TokenDomainError(
			ErrorCodes.VALIDATION_ERROR,
			`Token IDs defined more than once: ${duplicates.join(', ')}`,
			'Give each token a unique ID (avoid defining the same ID across tiers or both nested and as a dotted sibling)',
		);
	}

	// Refuse the whole file when any token id is reserved or cannot form a CSS name (#1957)
	const invalidIds = flatTokens.flatMap((token) => {
		const idError = validateTokenId(token.id);
		return idError ? [idError] : [];
	});
	if (invalidIds.length > 0) {
		throw new TokenDomainError(
			ErrorCodes.VALIDATION_ERROR,
			`${invalidIds.length} token id(s) cannot be imported: ${firstTen(invalidIds)}`,
			TOKEN_ID_SUGGESTION,
		);
	}

	// Tokens the node inherits must be overridden: an 'add' for an inherited
	// token is ignored by the resolver, so the imported value would never win.
	const inheritedTokens = await resolveAncestorTokenMap(db, node.parentId);

	const existingOps = await db.getOperations(input.targetNode);
	const existingTokenIds = new Set(
		existingOps.filter((op) => op.type === 'add').map((op) => op.tokenId),
	);

	// Refuse the whole file when a value cannot reach CSS safely, before anything is
	// written. A token the import overrides keeps the type the node resolves it with,
	// so its value is held to that type, not the file's (#1325).
	const resolvedHere = await resolveNodeTokenMap(db, input.targetNode);
	const unsafe = unsafeImportValues(flatTokens, (id) => ({
		metadata: resolvedHere.get(id)?.metadata,
		becomesOverride: existingTokenIds.has(id) || inheritedTokens.has(id),
	}));
	if (unsafe.length > 0) {
		throw new TokenDomainError(
			ErrorCodes.INVALID_TOKEN_VALUE,
			`${unsafe.length} value(s) cannot be imported safely: ${firstTen(unsafe)}`,
			UNSAFE_VALUE_SUGGESTION,
		);
	}

	const conflicts: TokenFileImport['conflicts'] = [];
	const errors: TokenFileImport['errors'] = [];
	const toImport: FlatToken[] = [];

	for (const token of flatTokens) {
		if (!existingTokenIds.has(token.id) || input.merge) {
			toImport.push(token);
			continue;
		}
		const existingOp = existingOps.find((op) => op.tokenId === token.id && op.type === 'add');
		conflicts.push({
			tokenId: token.id,
			existingValue: existingOp?.value ? JSON.parse(existingOp.value) : null,
			importValue: token.value,
		});
	}

	if (input.dryRun) {
		return {
			targetNode: input.targetNode,
			tokensImported: 0,
			tokensSkipped: toImport.length, // Would import these
			conflicts,
			errors,
			dryRun: true,
		};
	}

	if (conflicts.length > 0) {
		throw new TokenDomainError(
			ErrorCodes.TOKEN_ALREADY_EXISTS,
			`${conflicts.length} token(s) already exist at '${input.targetNode}'`,
			'Use --merge to override existing tokens, or resolve conflicts manually',
		);
	}

	if (typeof db.appendOperation !== 'function') {
		throw new TokenDomainError(
			ErrorCodes.INTERNAL_ERROR,
			'The configured database adapter does not implement appendOperation()',
			'Upgrade the Database adapter to implement appendOperation() for atomic operation sequencing, or use MemoryDatabase, SQLiteDatabase or PostgresDatabase',
		);
	}

	const actor = stamp.actor || 'import';
	let imported = 0;
	for (const token of toImport) {
		const opType =
			existingTokenIds.has(token.id) || inheritedTokens.has(token.id) ? 'override' : 'add';
		const now = stamp.now();

		try {
			await db.appendOperation({
				id: stamp.id(),
				nodeId: input.targetNode,
				tokenId: token.id,
				type: opType,
				value: JSON.stringify(token.value),
				// The resolver only reads metadata from 'add' ops
				metadata: opType === 'add' && token.metadata ? JSON.stringify(token.metadata) : null,
				createdAt: now,
				author: actor,
				reason: token.reason ?? null,
				fromNode: null,
				asTokenId: null,
				toAncestor: null,
			});
			imported++;
		} catch (err) {
			errors.push({
				tokenId: token.id,
				error: err instanceof Error ? err.message : String(err),
			});
			continue;
		}

		// Each imported token is in the audit log, as violet-token-add and violet-token-override record theirs
		const before = resolvedHere.get(token.id);
		await db.addAuditEvent({
			id: stamp.id(),
			timestamp: now,
			eventType: opType === 'add' ? 'token_created' : 'token_updated',
			actor,
			targetNode: input.targetNode,
			targetToken: token.id,
			oldValue: before ? JSON.stringify(before.value) : null,
			// The shapes violet-token-add and violet-token-override record for these event types
			newValue: JSON.stringify(
				opType === 'add' ? { value: token.value, metadata: token.metadata } : token.value,
			),
			// Stored data: the value audit readers already hold, kept across the rename (#1781)
			// Where the old value was written, so a bound reader is not shown another branch's reference (#3929)
			metadata: JSON.stringify({
				source: 'import.json',
				reason: token.reason,
				...(before
					? {
							oldValueWrittenAt: tokenOrigin(before).valueFrom,
							...(before.referenceError ? { oldValueUnresolved: true } : {}),
						}
					: {}),
			}),
		});
	}

	return {
		targetNode: input.targetNode,
		tokensImported: imported,
		tokensSkipped: flatTokens.length - imported,
		conflicts,
		errors,
		dryRun: false,
	};
}

/** One line for an import's reasoning */
export function describeTokenFileImport(report: TokenFileImport): string {
	return report.dryRun
		? `Dry run: ${report.tokensSkipped} tokens would be imported, ${report.conflicts.length} conflicts found`
		: `Imported ${report.tokensImported} tokens into '${report.targetNode}'`;
}

/** A token file's check, and whether its content could be read at all */
export interface TokenFileCheck {
	report: TokenFileValidation;
	parsed: boolean;
}

/**
 * Check a token file against a node without importing it (`violet-import-validate`): each
 * token's id and value, and whether it would add, update or leave a token unchanged. Unreadable
 * content is a report with `valid: false` and `parsed: false`, not an error. Throws
 * `NodeNotFoundError` for a missing target or one outside a bound caller's branch, and a
 * `VALIDATION_ERROR` `TokenDomainError` for YAML, which is not read yet.
 */
export async function validateTokenFile(
	scope: AnalysisScope,
	rawInput: TokenFileValidationInput,
): Promise<TokenFileCheck> {
	const input = TokenFileValidationInputSchema.parse(rawInput);
	await targetNode(scope, input.targetNode);

	const errors: TokenFileValidation['errors'] = [];
	const warnings: TokenFileValidation['warnings'] = [];
	const tokens: TokenFileValidation['tokens'] = [];

	let parsedContent: Record<string, unknown>;
	try {
		if (input.format === 'yaml') {
			// For now, YAML is not supported in validate - would need js-yaml
			throw new TokenDomainError(
				ErrorCodes.VALIDATION_ERROR,
				'YAML format not yet supported',
				'Use JSON format for now',
			);
		}
		parsedContent = JSON.parse(input.content);
	} catch (err) {
		if (err instanceof TokenDomainError) throw err;
		errors.push({
			error: `Invalid ${input.format.toUpperCase()} content: ${
				err instanceof Error ? err.message : String(err)
			}`,
		});
		return {
			report: {
				valid: false,
				tokenCount: 0,
				errors,
				warnings,
				diff: { add: 0, update: 0, unchanged: 0 },
				tokens: [],
			},
			parsed: false,
		};
	}

	const flatTokens = flattenTokenFile(parsedContent, input.prefix, { tiers: input.tiers });

	for (const tokenId of findDuplicateTokenIds(flatTokens)) {
		errors.push({ tokenId, error: 'Token ID is defined more than once' });
	}

	for (const token of flatTokens) {
		if (!token.id || typeof token.id !== 'string') {
			errors.push({ error: 'Token has invalid or missing ID' });
			continue;
		}

		const idError = validateTokenId(token.id);
		if (idError) {
			errors.push({ tokenId: token.id, error: idError });
			continue;
		}

		if (token.value === undefined) {
			errors.push({ tokenId: token.id, error: 'Token has undefined value' });
			continue;
		}

		if (!/^[a-z][a-z0-9._-]*$/i.test(token.id)) {
			warnings.push({ tokenId: token.id, warning: 'Token ID contains unusual characters' });
		}
	}

	// The node's own tokens, to compute the diff
	const existingOps = await scope.db.getOperations(input.targetNode);
	const existingTokens = new Map<string, unknown>();
	for (const op of existingOps) {
		if (op.type === 'add' || op.type === 'override') {
			existingTokens.set(op.tokenId, op.value ? JSON.parse(op.value) : null);
		} else if (op.type === 'subtract') {
			existingTokens.delete(op.tokenId);
		}
	}

	const diff = { add: 0, update: 0, unchanged: 0 };
	for (const token of flatTokens) {
		if (!token.id) continue;
		if (!existingTokens.has(token.id)) {
			tokens.push({ id: token.id, value: token.value, status: 'add' });
			diff.add++;
		} else if (JSON.stringify(existingTokens.get(token.id)) !== JSON.stringify(token.value)) {
			tokens.push({ id: token.id, value: token.value, status: 'update' });
			diff.update++;
		} else {
			tokens.push({ id: token.id, value: token.value, status: 'unchanged' });
			diff.unchanged++;
		}
	}

	return {
		report: {
			valid: errors.length === 0,
			tokenCount: flatTokens.length,
			errors,
			warnings,
			diff,
			tokens,
		},
		parsed: true,
	};
}

/** One line for a check's reasoning */
export function describeTokenFileCheck({ report, parsed }: TokenFileCheck): string {
	if (!parsed) return 'Content parsing failed';
	const { add, update, unchanged } = report.diff;
	return report.valid
		? `Validated ${report.tokenCount} tokens: ${add} new, ${update} updates, ${unchanged} unchanged`
		: `Validation failed with ${report.errors.length} error(s)`;
}
