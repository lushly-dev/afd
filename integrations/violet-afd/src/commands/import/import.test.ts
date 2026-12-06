/**
 * @fileoverview Unit tests for import commands
 */

import { createMemoryDatabase } from '@lushly-dev/violet-core/engine';
import { beforeEach, describe, expect, it } from 'vitest';
import { nodeCreateCommand } from '../node/create.js';
import type { CommandContext } from '../registry.js';
import { tokenAddCommand } from '../token/add.js';
import { tokensResolveCommand } from '../token/resolve.js';
import { importJsonCommand } from './json.js';
import { importValidateCommand } from './validate.js';

// ═══════════════════════════════════════════════════════════════════════════════
// TEST DATA
// ═══════════════════════════════════════════════════════════════════════════════

const validStyleDictionaryJson = JSON.stringify({
	color: {
		brand: {
			primary: { value: '#0078D4' },
			secondary: { value: '#00A4EF' },
		},
	},
	spacing: {
		small: { value: '8px' },
		medium: { value: '16px' },
	},
});

const invalidJson = '{ invalid json }';

const missingValueJson = JSON.stringify({
	color: {
		brand: {
			primary: '#0078D4', // Missing { value: ... } wrapper
		},
	},
});

// ═══════════════════════════════════════════════════════════════════════════════
// TEST SETUP
// ═══════════════════════════════════════════════════════════════════════════════

describe('import commands', () => {
	let db: ReturnType<typeof createMemoryDatabase>;
	let context: CommandContext;

	beforeEach(async () => {
		db = createMemoryDatabase();
		context = { db, actor: 'test', traceId: 'test-trace' };

		// Create a test node
		await nodeCreateCommand.handler({ name: 'test-root', type: 'root', parentId: null }, context);
	});

	// ═══════════════════════════════════════════════════════════════════════════
	// IMPORT.VALIDATE
	// ═══════════════════════════════════════════════════════════════════════════

	describe('violet-import-validate command', () => {
		it('validates a valid Style Dictionary JSON', async () => {
			const result = await importValidateCommand.handler(
				{ content: validStyleDictionaryJson, targetNode: 'test-root' },
				context,
			);

			expect(result.success).toBe(true);
			expect(result.data?.valid).toBe(true);
			expect(result.data?.tokenCount).toBe(4);
			expect(result.data?.errors).toHaveLength(0);
		});

		it('returns error for invalid JSON syntax', async () => {
			const result = await importValidateCommand.handler(
				{ content: invalidJson, targetNode: 'test-root' },
				context,
			);

			expect(result.success).toBe(true);
			expect(result.data?.valid).toBe(false);
			expect(result.data?.errors.length).toBeGreaterThan(0);
		});

		it('validates tokens and extracts them correctly', async () => {
			const result = await importValidateCommand.handler(
				{ content: validStyleDictionaryJson, targetNode: 'test-root' },
				context,
			);

			expect(result.success).toBe(true);
			expect(result.data?.tokens).toBeDefined();
			expect(result.data?.tokens?.some((t) => t.id === 'color.brand.primary')).toBe(true);
			expect(result.data?.tokens?.some((t) => t.id === 'spacing.small')).toBe(true);
		});

		it('applies prefix to token IDs', async () => {
			const result = await importValidateCommand.handler(
				{
					content: validStyleDictionaryJson,
					prefix: 'ds',
					targetNode: 'test-root',
				},
				context,
			);

			expect(result.success).toBe(true);
			expect(result.data?.tokens?.some((t) => t.id === 'ds.color.brand.primary')).toBe(true);
		});

		it('shows diff for new tokens', async () => {
			const result = await importValidateCommand.handler(
				{ content: validStyleDictionaryJson, targetNode: 'test-root' },
				context,
			);

			expect(result.success).toBe(true);
			expect(result.data?.diff?.add).toBe(4);
			expect(result.data?.diff?.update).toBe(0);
		});

		it('detects tokens that would be updated', async () => {
			// First add a token
			await tokenAddCommand.handler(
				{
					nodeId: 'test-root',
					tokenId: 'color.brand.primary',
					value: '#FF0000',
				},
				context,
			);

			const result = await importValidateCommand.handler(
				{ content: validStyleDictionaryJson, targetNode: 'test-root' },
				context,
			);

			expect(result.success).toBe(true);
			expect(result.data?.diff?.update).toBe(1);
			expect(result.data?.diff?.add).toBe(3);
		});
	});

	// ═══════════════════════════════════════════════════════════════════════════
	// IMPORT.JSON
	// ═══════════════════════════════════════════════════════════════════════════

	describe('violet-import-json command', () => {
		it('refuses the whole file when a token has a reserved path segment, writing nothing (#1957)', async () => {
			// JSON.parse creates an own '__proto__' property, so this reaches the importer
			const content =
				'{"__proto__": {"polluted": {"value": "yes"}}, "color": {"ok": {"value": "#000000"}}}';

			const result = await importJsonCommand.handler({ targetNode: 'test-root', content }, context);

			expect(result.success).toBe(false);
			expect(result.error?.code).toBe('VALIDATION_ERROR');
			expect(result.error?.message).toContain('__proto__.polluted');
			expect(result.error?.suggestion).toBeTruthy();
			expect(await db.getOperations('test-root')).toEqual([]);
		});

		it('imports tokens from Style Dictionary JSON', async () => {
			const result = await importJsonCommand.handler(
				{
					targetNode: 'test-root',
					content: validStyleDictionaryJson,
				},
				context,
			);

			expect(result.success).toBe(true);
			expect(result.data?.tokensImported).toBe(4);
			expect(result.data?.errors).toHaveLength(0);

			// Verify tokens were imported
			const resolved = await tokensResolveCommand.handler({ nodeId: 'test-root' }, context);
			expect(resolved.data?.tokens.length).toBe(4);
		});

		it('handles dry-run mode', async () => {
			const result = await importJsonCommand.handler(
				{
					targetNode: 'test-root',
					content: validStyleDictionaryJson,
					dryRun: true,
				},
				context,
			);

			expect(result.success).toBe(true);
			// In dry-run, tokensImported is 0 and tokensSkipped shows what would be imported
			expect(result.data?.tokensImported).toBe(0);
			expect(result.data?.tokensSkipped).toBe(4);
			expect(result.data?.dryRun).toBe(true);

			// Verify no tokens were actually imported
			const resolved = await tokensResolveCommand.handler({ nodeId: 'test-root' }, context);
			expect(resolved.data?.tokens.length).toBe(0);
		});

		it('applies prefix to imported tokens', async () => {
			const result = await importJsonCommand.handler(
				{
					targetNode: 'test-root',
					content: validStyleDictionaryJson,
					prefix: 'ds',
				},
				context,
			);

			expect(result.success).toBe(true);

			const resolved = await tokensResolveCommand.handler(
				{ nodeId: 'test-root', filter: 'ds.*' },
				context,
			);
			expect(resolved.data?.tokens.length).toBe(4);
		});

		it('returns error for non-existent target node', async () => {
			const result = await importJsonCommand.handler(
				{
					targetNode: 'nonexistent',
					content: validStyleDictionaryJson,
				},
				context,
			);

			expect(result.success).toBe(false);
			expect(result.error?.code).toBe('NODE_NOT_FOUND');
		});

		it('returns error for invalid JSON', async () => {
			const result = await importJsonCommand.handler(
				{
					targetNode: 'test-root',
					content: invalidJson,
				},
				context,
			);

			expect(result.success).toBe(false);
			expect(result.error?.code).toBe('VALIDATION_ERROR');
		});

		it('handles merge mode with existing tokens', async () => {
			// First add a token
			await tokenAddCommand.handler(
				{
					nodeId: 'test-root',
					tokenId: 'color.brand.primary',
					value: '#FF0000',
				},
				context,
			);

			const result = await importJsonCommand.handler(
				{
					targetNode: 'test-root',
					content: validStyleDictionaryJson,
					merge: true,
				},
				context,
			);

			expect(result.success).toBe(true);
			// Should import 4 tokens (1 override + 3 new)
			expect(result.data?.tokensImported).toBe(4);

			// Verify the token was updated
			const resolved = await tokensResolveCommand.handler(
				{ nodeId: 'test-root', filter: 'color.brand.primary' },
				context,
			);
			expect(resolved.data?.tokens[0]?.resolvedValue).toBe('#0078D4');
		});

		it('records an audit event for each token it imports, with the actor (#3715)', async () => {
			await tokenAddCommand.handler(
				{ nodeId: 'test-root', tokenId: 'color.brand.primary', value: '#FF0000' },
				context,
			);
			const before = (await db.getAuditEvents({ targetNode: 'test-root' })).length;

			const result = await importJsonCommand.handler(
				{ targetNode: 'test-root', content: validStyleDictionaryJson, merge: true },
				context,
			);
			expect(result.success).toBe(true);

			// Newest first: the import's events come before the earlier ones
			const all = await db.getAuditEvents({ targetNode: 'test-root' });
			const events = all.slice(0, all.length - before);
			expect(events).toHaveLength(4);
			expect(events.every((event) => event.actor === 'test')).toBe(true);
			const updated = events.find((event) => event.targetToken === 'color.brand.primary');
			expect(updated).toMatchObject({
				eventType: 'token_updated',
				oldValue: JSON.stringify('#FF0000'),
				newValue: JSON.stringify('#0078D4'),
			});
			const created = events.find((event) => event.targetToken === 'spacing.small');
			expect(created).toMatchObject({ eventType: 'token_created', oldValue: null });
			expect(JSON.parse(created?.newValue ?? 'null')).toMatchObject({ value: '8px' });
		});

		it('records no audit event on a dry run', async () => {
			const before = (await db.getAuditEvents({ targetNode: 'test-root' })).length;
			await importJsonCommand.handler(
				{ targetNode: 'test-root', content: validStyleDictionaryJson, dryRun: true },
				context,
			);
			expect(await db.getAuditEvents({ targetNode: 'test-root' })).toHaveLength(before);
		});
	});

	// ═══════════════════════════════════════════════════════════════════════════
	// ROUND-TRIP VALIDATION
	// ═══════════════════════════════════════════════════════════════════════════

	describe('round-trip validation', () => {
		it('import then export produces equivalent JSON', async () => {
			// Import tokens
			await importJsonCommand.handler(
				{
					targetNode: 'test-root',
					content: validStyleDictionaryJson,
				},
				context,
			);

			// Resolve tokens
			const resolved = await tokensResolveCommand.handler({ nodeId: 'test-root' }, context);

			// Verify all 4 tokens exist
			expect(resolved.data?.tokens.length).toBe(4);

			// Verify specific values - use 'id' not 'tokenId'
			const primaryToken = resolved.data?.tokens.find((t) => t.id === 'color.brand.primary');
			expect(primaryToken?.resolvedValue).toBe('#0078D4');
		});
	});

	// ═══════════════════════════════════════════════════════════════════════════
	// DTCG
	// ═══════════════════════════════════════════════════════════════════════════

	describe('DTCG input', () => {
		const dtcgJson = JSON.stringify({
			$schema: 'https://design-tokens.github.io/community-group/format/',
			color: {
				$type: 'color',
				$description: 'Brand colors',
				primary: { $value: '#0078D4', $description: 'Primary brand color' },
				muted: { $value: '#888888', $type: 'string' },
			},
			shadow: {
				card: { $type: 'shadow', $value: { offsetX: '0', offsetY: '1px', blur: '2px' } },
			},
		});

		it('reads $value, $type (including group-level) and $description', async () => {
			const result = await importJsonCommand.handler(
				{ targetNode: 'test-root', content: dtcgJson },
				context,
			);
			expect(result.success).toBe(true);
			expect(result.data?.tokensImported).toBe(3);

			const resolved = await tokensResolveCommand.handler({ nodeId: 'test-root' }, context);
			const byId = new Map(resolved.data?.tokens.map((t) => [t.id, t]));

			expect(byId.get('color.primary')?.resolvedValue).toBe('#0078D4');
			expect(byId.get('color.primary')?.metadata).toMatchObject({
				type: 'color',
				category: 'color',
				description: 'Primary brand color',
			});
			// Token-level $type wins over the group's
			expect(byId.get('color.muted')?.metadata).toMatchObject({ type: 'string' });
			// Composite $value objects are tokens, not groups
			expect(byId.get('shadow.card')?.value).toEqual({ offsetX: '0', offsetY: '1px', blur: '2px' });
			expect(byId.get('shadow.card')?.metadata).toMatchObject({ category: 'shadow' });
		});

		it('validates DTCG content', async () => {
			const result = await importValidateCommand.handler(
				{ content: dtcgJson, targetNode: 'test-root' },
				context,
			);
			expect(result.data?.valid).toBe(true);
			expect(result.data?.tokenCount).toBe(3);
		});

		it('flattens child tokens nested under a DTCG token (#2698)', async () => {
			const nestedDtcg = JSON.stringify({
				color: {
					$type: 'color',
					field: {
						border: {
							$value: '#cccccc',
							$description: 'Default field border',
							$extensions: { 'dev.lushly.violet': { reason: 'Base border' } },
							focus: { $value: '#000000' },
							state: {
								invalid: { $value: '#cc0000', $type: 'string' },
							},
						},
					},
				},
			});

			const validated = await importValidateCommand.handler(
				{ content: nestedDtcg, targetNode: 'test-root' },
				context,
			);
			expect(validated.data?.valid).toBe(true);
			expect(validated.data?.tokenCount).toBe(3);

			const result = await importJsonCommand.handler(
				{ targetNode: 'test-root', content: nestedDtcg },
				context,
			);
			expect(result.success).toBe(true);
			expect(result.data?.tokensImported).toBe(3);

			const resolved = await tokensResolveCommand.handler({ nodeId: 'test-root' }, context);
			const byId = new Map(resolved.data?.tokens.map((t) => [t.id, t]));
			expect(byId.get('color.field.border')?.resolvedValue).toBe('#cccccc');
			expect(byId.get('color.field.border')?.metadata).toMatchObject({
				type: 'color',
				description: 'Default field border',
			});
			expect(byId.get('color.field.border.focus')?.resolvedValue).toBe('#000000');
			expect(byId.get('color.field.border.focus')?.metadata).toMatchObject({
				type: 'color',
				category: 'color',
			});
			expect(byId.get('color.field.border.focus')?.metadata.description).toBeUndefined();
			expect(byId.get('color.field.border.focus')?.reason).toBeUndefined();
			expect(byId.get('color.field.border.state.invalid')?.resolvedValue).toBe('#cc0000');
			expect(byId.get('color.field.border.state.invalid')?.metadata).toMatchObject({
				type: 'string',
			});
		});

		it('rejects duplicate IDs when a token is defined both nested and as a dotted sibling (#2698)', async () => {
			const duplicateDtcg = JSON.stringify({
				color: {
					field: {
						border: { $value: '#cccccc', focus: { $value: '#000000' } },
						'border.focus': { $value: '#111111' },
					},
				},
			});

			const result = await importJsonCommand.handler(
				{ targetNode: 'test-root', content: duplicateDtcg },
				context,
			);
			expect(result.success).toBe(false);
			expect(result.error?.code).toBe('VALIDATION_ERROR');
			expect(result.error?.message).toContain('color.field.border.focus');
		});

		it('preserves traversal of array-grouped DTCG tokens (#2698)', async () => {
			const arrayGroupDtcg = JSON.stringify({
				color: { primary: { $value: '#0078D4' } },
				space: [{ $value: '8px' }, { $value: '16px' }],
			});

			const result = await importJsonCommand.handler(
				{ targetNode: 'test-root', content: arrayGroupDtcg },
				context,
			);
			expect(result.success).toBe(true);
			expect(result.data?.tokensImported).toBe(3);

			const resolved = await tokensResolveCommand.handler({ nodeId: 'test-root' }, context);
			const byId = new Map(resolved.data?.tokens.map((t) => [t.id, t]));
			expect(byId.get('color.primary')?.resolvedValue).toBe('#0078D4');
			expect(byId.get('space.0')?.resolvedValue).toBe('8px');
			expect(byId.get('space.1')?.resolvedValue).toBe('16px');
		});
	});

	describe('importing into a child node', () => {
		it('overrides inherited tokens so the child value wins', async () => {
			await importJsonCommand.handler(
				{ targetNode: 'test-root', content: validStyleDictionaryJson },
				context,
			);
			await nodeCreateCommand.handler(
				{ name: 'test-child', type: 'theme', parentId: 'test-root' },
				context,
			);

			const result = await importJsonCommand.handler(
				{
					targetNode: 'test-child',
					content: JSON.stringify({ color: { brand: { primary: { $value: '#FF0000' } } } }),
				},
				context,
			);
			expect(result.success).toBe(true);

			const resolved = await tokensResolveCommand.handler({ nodeId: 'test-child' }, context);
			const primary = resolved.data?.tokens.find((t) => t.id === 'color.brand.primary');
			expect(primary?.resolvedValue).toBe('#FF0000');
			expect(primary?.resolvedAt).toBe('test-child');
		});
	});

	describe('tiers option', () => {
		const tiered = JSON.stringify({
			global: { $type: 'color', gold: { $value: '#d4af37' } },
			semantic: { accent: { $value: '{gold}' } },
			spacing: { sm: { value: '8px' } },
		});

		it('reads tier groups, inherits tier-level $type, and leaves other groups alone', async () => {
			const result = await importJsonCommand.handler(
				{ targetNode: 'test-root', content: tiered, tiers: true },
				context,
			);
			expect(result.success).toBe(true);

			const resolved = await tokensResolveCommand.handler({ nodeId: 'test-root' }, context);
			const byId = new Map(resolved.data?.tokens.map((t) => [t.id, t]));
			expect(byId.get('gold')?.metadata).toMatchObject({ tier: 'global', category: 'color' });
			expect(byId.get('accent')?.metadata.tier).toBe('semantic');
			expect(byId.has('spacing.sm')).toBe(true);
		});

		it('reports duplicate IDs across tiers in validation', async () => {
			const result = await importValidateCommand.handler(
				{
					targetNode: 'test-root',
					content: JSON.stringify({
						global: { gold: { $value: '#d4af37' } },
						component: { gold: { $value: '#000000' } },
					}),
					tiers: true,
				},
				context,
			);
			expect(result.data?.valid).toBe(false);
			expect(result.data?.errors).toContainEqual({
				tokenId: 'gold',
				error: 'Token ID is defined more than once',
			});
		});
	});

	describe('a direct call', () => {
		const content = JSON.stringify({ color: { x: { $value: '#000000' } } });

		beforeEach(async () => {
			for (const name of ['product-a', 'product-b']) {
				await nodeCreateCommand.handler({ name, type: 'product', parentId: 'test-root' }, context);
			}
		});

		it('from a node-bound key refuses a sibling exactly as a missing node, and writes nothing', async () => {
			for (const scopes of [['tokens:write', 'tokens:read', 'nodes:read'], ['tokens:write']]) {
				// No cached boundScope: each handler resolves the key's branch itself
				const bound: CommandContext = {
					db,
					actor: 'test',
					scope: { key: 'bound-a', node: 'product-a', scopes },
				};
				const auditBefore = (await db.queryAuditEvents({ limit: 100, offset: 0 })).events.length;
				for (const handler of [importJsonCommand.handler, importValidateCommand.handler]) {
					const answers = [];
					for (const targetNode of ['product-b', 'gone']) {
						const result = await handler({ content, targetNode }, bound);
						expect(result.success).toBe(false);
						answers.push(JSON.stringify(result.error).replaceAll(targetNode, '<id>'));
					}
					expect(answers[0]).toBe(answers[1]);
				}
				expect(await db.getOperations('product-b')).toEqual([]);
				expect((await db.queryAuditEvents({ limit: 100, offset: 0 })).events.length).toBe(
					auditBefore,
				);

				// Its own node imports as usual
				const own = await importJsonCommand.handler(
					{ content, targetNode: 'product-a', merge: true },
					bound,
				);
				expect(own.success).toBe(true);
			}
		});

		it('reads the store from a context that defines it as a getter', async () => {
			class HostContext {
				actor = 'host';
				get db() {
					return db;
				}
			}
			const host = new HostContext() as unknown as CommandContext;
			const missing = await importJsonCommand.handler({ content, targetNode: 'gone' }, host);
			expect(missing.error).toMatchObject({
				code: 'NODE_NOT_FOUND',
				message: "Target node 'gone' not found",
			});
			const checked = await importValidateCommand.handler(
				{ content, targetNode: 'product-a' },
				host,
			);
			expect(checked.data?.diff).toEqual({ add: 1, update: 0, unchanged: 0 });
			const imported = await importJsonCommand.handler({ content, targetNode: 'product-a' }, host);
			expect(imported.data?.tokensImported).toBe(1);
		});
	});
});
