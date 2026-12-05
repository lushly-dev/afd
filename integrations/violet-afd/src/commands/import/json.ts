import {
	resolveAncestorTokenMap,
	resolveNodeTokenMap,
	validateTokenId,
} from '@lushly-dev/violet-core/engine';
import { z } from 'zod';
import { ErrorCodes, failure, success } from '../../types/command-result.js';
import { contextId, contextNow } from '../context-sources.js';
import { collectRefs } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';
import { tokenIdSuggestion, unsafeImportValues, unsafeValueSuggestion } from '../value-checks.js';
import { type FlatToken, findDuplicateTokenIds, flattenTokenFile } from './flatten.js';

/**
 * Input schema for violet-import-json command
 */
const InputSchema = z.object({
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

/**
 * Output schema for violet-import-json command
 */
const OutputSchema = z.object({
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

type Output = z.infer<typeof OutputSchema>;

/**
 * violet-import-json command
 *
 * Import tokens from Style Dictionary or DTCG JSON.
 */
export const importJsonCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-import-json',
	description: 'Import tokens from Style Dictionary or DTCG JSON',
	category: 'import',
	mutation: true,
	expose: VIOLET_EXPOSE,
	nodeScope: { mode: 'subtree', refs: (input) => collectRefs(input.targetNode as string) },
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		const input = InputSchema.parse(rawInput);
		const { db } = context;

		// Verify target node exists
		const node = await db.getNode(input.targetNode);
		if (!node) {
			return failure({
				code: ErrorCodes.NODE_NOT_FOUND,
				message: `Target node '${input.targetNode}' not found`,
				suggestion: `Use 'violet-node-create --name ${input.targetNode}' to create it first`,
			});
		}

		// Parse JSON
		let parsedContent: Record<string, unknown>;
		try {
			parsedContent = JSON.parse(input.content);
		} catch {
			return failure({
				code: ErrorCodes.VALIDATION_ERROR,
				message: 'Invalid JSON content',
				suggestion: 'Ensure the content is valid Style Dictionary or DTCG JSON',
			});
		}

		// Flatten to tokens
		const flatTokens = flattenTokenFile(parsedContent, input.prefix, { tiers: input.tiers });

		const duplicates = findDuplicateTokenIds(flatTokens);
		if (duplicates.length > 0) {
			return failure({
				code: ErrorCodes.VALIDATION_ERROR,
				message: `Token IDs defined more than once: ${duplicates.join(', ')}`,
				suggestion:
					'Give each token a unique ID (avoid defining the same ID across tiers or both nested and as a dotted sibling)',
			});
		}

		// Refuse the whole file when any token id is reserved or cannot form a CSS name (#1957)
		const invalidIds = flatTokens.flatMap((token) => {
			const idError = validateTokenId(token.id);
			return idError ? [idError] : [];
		});
		if (invalidIds.length > 0) {
			return failure({
				code: ErrorCodes.VALIDATION_ERROR,
				message: `${invalidIds.length} token id(s) cannot be imported: ${invalidIds.slice(0, 10).join('; ')}${invalidIds.length > 10 ? '; …' : ''}`,
				suggestion: tokenIdSuggestion,
			});
		}

		// Tokens the node inherits must be overridden: an 'add' for an inherited
		// token is ignored by the resolver, so the imported value would never win.
		const inheritedTokens = await resolveAncestorTokenMap(db, node.parentId);

		// Get existing operations for the target node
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
			return failure({
				code: ErrorCodes.INVALID_TOKEN_VALUE,
				message: `${unsafe.length} value(s) cannot be imported safely: ${unsafe.slice(0, 10).join('; ')}${unsafe.length > 10 ? '; …' : ''}`,
				suggestion: unsafeValueSuggestion,
			});
		}

		const conflicts: Output['conflicts'] = [];
		const errors: Output['errors'] = [];
		const toImport: FlatToken[] = [];

		// Check each token
		for (const token of flatTokens) {
			if (existingTokenIds.has(token.id)) {
				if (input.merge) {
					// Will override
					toImport.push(token);
				} else {
					// Find existing value for conflict report
					const existingOp = existingOps.find((op) => op.tokenId === token.id && op.type === 'add');
					conflicts.push({
						tokenId: token.id,
						existingValue: existingOp?.value ? JSON.parse(existingOp.value) : null,
						importValue: token.value,
					});
				}
			} else {
				toImport.push(token);
			}
		}

		// If dry run, return without committing
		if (input.dryRun) {
			return success(
				{
					targetNode: input.targetNode,
					tokensImported: 0,
					tokensSkipped: toImport.length, // Would import these
					conflicts,
					errors,
					dryRun: true,
				},
				{
					reasoning: `Dry run: ${toImport.length} tokens would be imported, ${conflicts.length} conflicts found`,
				},
			);
		}

		// If conflicts and not merging, fail
		if (conflicts.length > 0 && !input.merge) {
			return failure({
				code: ErrorCodes.TOKEN_ALREADY_EXISTS,
				message: `${conflicts.length} token(s) already exist at '${input.targetNode}'`,
				suggestion: 'Use --merge to override existing tokens, or resolve conflicts manually',
			});
		}

		if (typeof db.appendOperation !== 'function') {
			return failure({
				code: ErrorCodes.INTERNAL_ERROR,
				message: 'The configured database adapter does not implement appendOperation()',
				suggestion:
					'Upgrade the Database adapter to implement appendOperation() for atomic operation sequencing, or use MemoryDatabase, SQLiteDatabase or PostgresDatabase',
			});
		}

		// Import tokens
		let imported = 0;

		for (const token of toImport) {
			const opType =
				existingTokenIds.has(token.id) || inheritedTokens.has(token.id) ? 'override' : 'add';
			const now = contextNow(context);

			try {
				await db.appendOperation({
					id: contextId(context),
					nodeId: input.targetNode,
					tokenId: token.id,
					type: opType as 'add' | 'override',
					value: JSON.stringify(token.value),
					// The resolver only reads metadata from 'add' ops
					metadata: opType === 'add' && token.metadata ? JSON.stringify(token.metadata) : null,
					createdAt: now,
					author: context.actor || 'import',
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
				id: contextId(context),
				timestamp: now,
				eventType: opType === 'add' ? 'token_created' : 'token_updated',
				actor: context.actor || 'import',
				targetNode: input.targetNode,
				targetToken: token.id,
				oldValue: before ? JSON.stringify(before.value) : null,
				// The shapes violet-token-add and violet-token-override record for these event types
				newValue: JSON.stringify(
					opType === 'add' ? { value: token.value, metadata: token.metadata } : token.value,
				),
				// Stored data: the value audit readers already hold, kept across the rename (#1781)
				metadata: JSON.stringify({ source: 'import.json', reason: token.reason }),
			});
		}

		return success(
			{
				targetNode: input.targetNode,
				tokensImported: imported,
				tokensSkipped: flatTokens.length - imported,
				conflicts,
				errors,
				dryRun: false,
			},
			{
				reasoning: `Imported ${imported} tokens into '${input.targetNode}'`,
			},
		);
	},

	examples: [
		{
			description: 'Import tokens into a node',
			input: {
				content: '{"color": {"primary": {"value": "#0078D4"}}}',
				targetNode: 'global-base',
			},
		},
		{
			description: 'Import with merge (override existing)',
			input: {
				content: '{"color": {"primary": {"value": "#FF0000"}}}',
				targetNode: 'global-base',
				merge: true,
			},
		},
		{
			description: 'Dry run validation',
			input: {
				content: '{"color": {"primary": {"value": "#0078D4"}}}',
				targetNode: 'global-base',
				dryRun: true,
			},
		},
	],
});
