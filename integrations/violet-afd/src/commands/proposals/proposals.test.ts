import { createMemoryDatabase, createSQLiteDatabase } from '@lushly-dev/violet-core';
import { createMemoryKeyStore } from '@lushly-dev/violet-core/keys';
import { checkApiKeySeeds } from '@lushly-dev/violet-core/keys/seeds';
import { beforeAll, describe, expect, it } from 'vitest';
import { type CallScope, initializeCore, registerKeyCommands, registry } from '../../index.js';

const ROOT: CallScope = { key: 'root', node: null, scopes: ['*'] };
const AUTHOR: CallScope = { key: 'author', node: null, scopes: ['read', 'write'] };
const APPROVER: CallScope = { key: 'approver', node: null, scopes: ['read', 'changes:approve'] };
const CLIENT_A_AUTHOR: CallScope = {
	key: 'client-a-author',
	node: 'client-a',
	scopes: ['read', 'write'],
};
const CLIENT_A_APPROVER: CallScope = {
	key: 'client-a-approver',
	node: 'client-a',
	scopes: ['read', 'changes:approve'],
};

async function run(
	db: ReturnType<typeof createMemoryDatabase>,
	command: string,
	input: Record<string, unknown>,
	scope: CallScope = ROOT,
	keys = createMemoryKeyStore(),
) {
	return registry.execute(command, input, { db, keys, scope, actor: scope.key });
}

describe('Phase E2: proposals, protected nodes, and separation of duties (#3633)', () => {
	beforeAll(() => {
		initializeCore();
		registerKeyCommands();
	});

	async function seedBaseTree() {
		const db = createMemoryDatabase();
		await run(db, 'violet-node-create', {
			id: 'base',
			name: 'Base',
			parentId: null,
			type: 'shared',
		});
		await run(db, 'violet-node-create', {
			id: 'client-a',
			name: 'Client A',
			parentId: 'base',
			type: 'custom',
		});
		await run(db, 'violet-node-create', {
			id: 'client-a-web',
			name: 'Client A Web',
			parentId: 'client-a',
			type: 'product',
		});
		await run(db, 'violet-node-create', {
			id: 'client-b',
			name: 'Client B',
			parentId: 'base',
			type: 'custom',
		});
		await run(db, 'violet-token-add', { nodeId: 'base', tokenId: 'color.brand', value: '#3355ff' });
		await run(db, 'violet-token-add', {
			nodeId: 'base',
			tokenId: 'color.surface',
			value: '#ffffff',
		});
		await run(db, 'violet-token-add', {
			nodeId: 'client-a',
			tokenId: 'color.a.accent',
			value: '#00aa55',
		});
		return db;
	}

	describe('protected-node write guards', () => {
		it('refuses direct token writes on protected nodes and ancestors while allowing shielded writes', async () => {
			const db = await seedBaseTree();
			// client-a-web overrides color.surface so it is shielded from base/client-a changes on color.surface
			await run(db, 'violet-token-override', {
				nodeId: 'client-a-web',
				tokenId: 'color.surface',
				value: '#111111',
			});
			// Protect client-a-web using approver key (needs changes:approve, no write scope)
			const protect = await run(
				db,
				'violet-node-update',
				{ id: 'client-a-web', updates: { protected: true } },
				APPROVER,
			);
			expect(protect.success).toBe(true);
			expect((protect.data as { node: { protected?: boolean } }).node.protected).toBe(true);

			// Direct token writes on protected node itself are refused with violet-proposal-create suggestion
			for (const [cmd, input] of [
				['violet-token-add', { nodeId: 'client-a-web', tokenId: 'color.new', value: '#123456' }],
				[
					'violet-token-override',
					{ nodeId: 'client-a-web', tokenId: 'color.brand', value: '#2244ee' },
				],
				['violet-token-subtract', { nodeId: 'client-a-web', tokenId: 'color.brand' }],
				['violet-token-reset', { nodeId: 'client-a-web', tokenId: 'color.surface' }],
				[
					'violet-import-json',
					{
						targetNode: 'client-a-web',
						content: JSON.stringify({ color: { imported: { $type: 'color', $value: '#abcdef' } } }),
					},
				],
			] as const) {
				const res = await run(db, cmd, input as Record<string, unknown>, AUTHOR);
				expect({ cmd, success: res.success, code: res.error?.code }).toEqual({
					cmd,
					success: false,
					code: 'OPERATION_NOT_ALLOWED',
				});
				expect(res.error?.suggestion, cmd).toContain('violet-proposal-create');
			}

			// Direct write on ancestor affecting client-a-web's inherited color.brand is refused
			const ancestorBlocked = await run(
				db,
				'violet-token-override',
				{ nodeId: 'client-a', tokenId: 'color.brand', value: '#0000aa' },
				AUTHOR,
			);
			expect(ancestorBlocked.success).toBe(false);
			expect(ancestorBlocked.error?.code).toBe('OPERATION_NOT_ALLOWED');
			expect(ancestorBlocked.error?.suggestion).toContain('violet-proposal-create');

			// Direct write on ancestor for color.surface is ALLOWED because client-a-web shields it
			const shieldedAllowed = await run(
				db,
				'violet-token-override',
				{ nodeId: 'client-a', tokenId: 'color.surface', value: '#f0f0f0' },
				AUTHOR,
			);
			expect(shieldedAllowed.success, JSON.stringify(shieldedAllowed.error)).toBe(true);

			// Unrelated branch (client-b) is unaffected and takes direct writes freely
			const siblingAllowed = await run(
				db,
				'violet-token-override',
				{ nodeId: 'client-b', tokenId: 'color.brand', value: '#aa0033' },
				AUTHOR,
			);
			expect(siblingAllowed.success).toBe(true);
		});

		it('refuses non-proposable writes on protected nodes (copy, remove, includes, delete, constraints, specimen) with changes:approve suggestion', async () => {
			const db = await seedBaseTree();
			await run(db, 'violet-node-create', {
				id: 'shared-mix',
				name: 'Shared Mix',
				parentId: null,
				type: 'shared',
			});
			await run(db, 'violet-token-add', {
				nodeId: 'shared-mix',
				tokenId: 'color.mix',
				value: '#999999',
			});
			await run(db, 'violet-node-update', { id: 'base', updates: { protected: true } }, APPROVER);

			const copyRes = await run(
				db,
				'violet-token-copy',
				{ nodeId: 'base', tokenId: 'color.mix', fromNode: 'shared-mix' },
				AUTHOR,
			);
			expect(copyRes.success).toBe(false);
			expect(copyRes.error?.code).toBe('OPERATION_NOT_ALLOWED');
			expect(copyRes.error?.suggestion).toContain('changes:approve');

			const removeRes = await run(
				db,
				'violet-token-remove',
				{ nodeId: 'base', tokenId: 'color.brand', force: true },
				AUTHOR,
			);
			expect(removeRes.success).toBe(false);
			expect(removeRes.error?.code).toBe('OPERATION_NOT_ALLOWED');
			expect(removeRes.error?.suggestion).toContain('changes:approve');

			const includesRes = await run(
				db,
				'violet-node-update',
				{ id: 'base', updates: { includes: ['shared-mix'] } },
				AUTHOR,
			);
			expect(includesRes.success).toBe(false);
			expect(includesRes.error?.code).toBe('OPERATION_NOT_ALLOWED');
			expect(includesRes.error?.suggestion).toContain('changes:approve');

			const constraintRes = await run(
				db,
				'violet-constraint-set',
				{
					nodeId: 'base',
					constraints: [
						{
							id: 'hex-only',
							name: 'Hex only',
							config: { type: 'pattern', pattern: '^#' },
							applyTo: 'color.*',
							severity: 'error',
						},
					],
				},
				AUTHOR,
			);
			expect(constraintRes.success).toBe(false);
			expect(constraintRes.error?.code).toBe('OPERATION_NOT_ALLOWED');
			expect(constraintRes.error?.suggestion).toContain('changes:approve');

			const specimenRes = await run(
				db,
				'violet-specimen-set',
				{ nodeId: 'base', map: { button: { background: 'color.brand' } } },
				AUTHOR,
			);
			expect(specimenRes.success).toBe(false);
			expect(specimenRes.error?.code).toBe('OPERATION_NOT_ALLOWED');
			expect(specimenRes.error?.suggestion).toContain('changes:approve');

			const deleteRes = await run(db, 'violet-node-delete', { id: 'base', force: true }, AUTHOR);
			expect(deleteRes.success).toBe(false);
			expect(deleteRes.error?.code).toBe('OPERATION_NOT_ALLOWED');
			expect(deleteRes.error?.suggestion).toContain('changes:approve');

			// Two-key flow: approver clears protected, author makes the change, approver re-protects
			expect(
				(
					await run(
						db,
						'violet-node-update',
						{ id: 'base', updates: { protected: false } },
						APPROVER,
					)
				).success,
			).toBe(true);
			expect(
				(
					await run(
						db,
						'violet-node-update',
						{ id: 'base', updates: { includes: ['shared-mix'] } },
						AUTHOR,
					)
				).success,
			).toBe(true);
			expect(
				(
					await run(
						db,
						'violet-node-update',
						{ id: 'base', updates: { protected: true } },
						APPROVER,
					)
				).success,
			).toBe(true);
		});

		it('refuses a bound write affecting an out-of-branch protected copier without naming or counting it (proposal §10)', async () => {
			const db = await seedBaseTree();
			// client-b copies color.a.accent from client-a, and client-b is protected
			await run(db, 'violet-token-copy', {
				nodeId: 'client-b',
				tokenId: 'color.a.accent',
				fromNode: 'client-a',
			});
			await run(
				db,
				'violet-node-update',
				{ id: 'client-b', updates: { protected: true } },
				APPROVER,
			);

			const refused = await run(
				db,
				'violet-token-override',
				{ nodeId: 'client-a', tokenId: 'color.a.accent', value: '#008844' },
				CLIENT_A_AUTHOR,
			);
			expect(refused.success).toBe(false);
			expect(refused.error?.code).toBe('OPERATION_NOT_ALLOWED');
			expect(refused.error?.suggestion).toContain('violet-proposal-create');
			expect(JSON.stringify(refused)).not.toContain('client-b');
		});
	});

	describe('separation of duties on keys and seeds', () => {
		it('refuses keys combining changes:approve with any write scope across key-create, key-seed, checkApiKeySeeds and apply', async () => {
			const db = await seedBaseTree();
			const keys = createMemoryKeyStore();

			for (const writeScope of ['write', 'tokens:write', 'nodes:write', 'analyze:write']) {
				const created = await run(
					db,
					'violet-key-create',
					{
						id: `bad-${writeScope.replace(':', '-')}`,
						name: 'Bad',
						scopes: [writeScope, 'changes:approve'],
					},
					ROOT,
					keys,
				);
				expect(created.success).toBe(false);
				expect(created.error?.code).toBe('VALIDATION_ERROR');
				expect(created.error?.suggestion).toContain('changes:approve');

				const seeded = await run(
					db,
					'violet-key-seed',
					{
						id: `seed-${writeScope.replace(':', '-')}`,
						name: 'Bad Seed',
						scopes: [writeScope, 'changes:approve'],
					},
					ROOT,
					keys,
				);
				expect(seeded.success).toBe(false);
				expect(seeded.error?.code).toBe('VALIDATION_ERROR');
			}

			const seedCheck = checkApiKeySeeds(
				JSON.stringify([
					{
						token: 'a'.repeat(64),
						data: {
							id: 'bad-seed',
							name: 'Bad Seed',
							createdAt: '2026-12-12T00:00:00.000Z',
							scopes: ['tokens:write', 'changes:approve'],
						},
					},
				]),
			);
			expect(seedCheck.issues).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ severity: 'error', code: 'APPROVE_WITH_WRITE' }),
				]),
			);

			// Defense-in-depth: a non-root scope holding both is refused on apply and protected updates
			const created = await run(
				db,
				'violet-proposal-create',
				{
					node: 'base',
					changes: [{ type: 'override', tokenId: 'color.brand', value: '#123123' }],
				},
				AUTHOR,
			);
			expect(created.success).toBe(true);
			const proposalId = (created.data as { id: string }).id;

			const badScope: CallScope = {
				key: 'hybrid-key',
				node: null,
				scopes: ['tokens:write', 'changes:approve'],
			};
			const applied = await run(db, 'violet-proposal-apply', { id: proposalId }, badScope);
			expect(applied.success).toBe(false);
			expect(applied.error?.code).toBe('FORBIDDEN');

			const prot = await run(
				db,
				'violet-node-update',
				{ id: 'base', updates: { protected: true } },
				badScope,
			);
			expect(prot.success).toBe(false);
			expect(prot.error?.code).toBe('FORBIDDEN');
		});
	});

	describe('revert semantics and large-tree proposal pagination', () => {
		it('reverts an override on an inherited token with a reset so future ancestor changes still flow through', async () => {
			const db = await seedBaseTree();
			// client-a inherits color.brand (#3355ff) from base; propose overriding it on client-a
			const p1 = await run(
				db,
				'violet-proposal-create',
				{
					node: 'client-a',
					changes: [{ type: 'override', tokenId: 'color.brand', value: '#2244ee' }],
				},
				CLIENT_A_AUTHOR,
			);
			expect(p1.success).toBe(true);
			const p1Id = (p1.data as { id: string }).id;
			expect(
				(await run(db, 'violet-proposal-apply', { id: p1Id }, CLIENT_A_APPROVER)).success,
			).toBe(true);

			// Revert p1: inverse must be a reset, NOT an override pinning #3355ff
			const rev = await run(
				db,
				'violet-proposal-revert',
				{ id: p1Id, reason: 'Undo' },
				CLIENT_A_AUTHOR,
			);
			expect(rev.success, JSON.stringify(rev.error)).toBe(true);
			const revData = rev.data as { id: string; changes: Array<{ type: string; tokenId: string }> };
			expect(revData.changes).toEqual([
				expect.objectContaining({ type: 'reset', tokenId: 'color.brand' }),
			]);
			expect(
				(await run(db, 'violet-proposal-apply', { id: revData.id }, CLIENT_A_APPROVER)).success,
			).toBe(true);

			// Now changing base flows through to client-a because the revert did not pin an override
			expect(
				(
					await run(db, 'violet-token-override', {
						nodeId: 'base',
						tokenId: 'color.brand',
						value: '#9900ff',
					})
				).success,
			).toBe(true);
			const lineage = await run(db, 'violet-token-lineage', {
				nodeId: 'client-a',
				tokenId: 'color.brand',
			});
			expect((lineage.data as { currentValue: string }).currentValue).toBe('#9900ff');
		});

		it('refuses reverting a proposal containing add or subtract operations with OPERATION_NOT_ALLOWED', async () => {
			const db = await seedBaseTree();
			const pAdd = await run(
				db,
				'violet-proposal-create',
				{
					node: 'base',
					changes: [{ type: 'add', tokenId: 'color.added', value: '#101010' }],
				},
				AUTHOR,
			);
			const pAddId = (pAdd.data as { id: string }).id;
			await run(db, 'violet-proposal-apply', { id: pAddId }, APPROVER);

			const rev = await run(db, 'violet-proposal-revert', { id: pAddId }, AUTHOR);
			expect(rev.success).toBe(false);
			expect(rev.error?.code).toBe('OPERATION_NOT_ALLOWED');
		});

		it('stores whole-tree impact over 205 nodes and pages violet-proposal-get cleanly, plus persists in SQLite', async () => {
			const sqlite = createSQLiteDatabase(':memory:');
			try {
				await registry.execute(
					'violet-node-create',
					{ id: 'base', name: 'Base', parentId: null, type: 'root' },
					{ db: sqlite, scope: ROOT, actor: 'root' },
				);
				await registry.execute(
					'violet-token-add',
					{ nodeId: 'base', tokenId: 'color.brand', value: '#111111' },
					{ db: sqlite, scope: ROOT, actor: 'root' },
				);
				for (let i = 1; i <= 204; i++) {
					await registry.execute(
						'violet-node-create',
						{
							id: `n-${String(i).padStart(3, '0')}`,
							name: `N ${i}`,
							parentId: 'base',
							type: 'product',
						},
						{ db: sqlite, scope: ROOT, actor: 'root' },
					);
				}

				const created = await registry.execute(
					'violet-proposal-create',
					{
						node: 'base',
						reason: 'Update 205 nodes',
						changes: [{ type: 'override', tokenId: 'color.brand', value: '#222222' }],
					},
					{ db: sqlite, scope: AUTHOR, actor: 'author' },
				);
				expect(created.success, JSON.stringify(created.error)).toBe(true);
				const proposalId = (created.data as { id: string; impact: { summary: { nodes: number } } })
					.id;
				expect(
					(created.data as { impact: { summary: { nodes: number } } }).impact.summary.nodes,
				).toBe(205);

				// Page 1 (limit 100) and Page 3 (offset 200)
				const page1 = await registry.execute(
					'violet-proposal-get',
					{ id: proposalId, nodes: { limit: 100, offset: 0 } },
					{ db: sqlite, scope: APPROVER, actor: 'approver' },
				);
				expect(page1.success).toBe(true);
				const d1 = page1.data as {
					impact: { nodes: unknown[]; page: { total: number; hasMore: boolean } };
				};
				expect(d1.impact.nodes).toHaveLength(100);
				expect(d1.impact.page).toEqual({ total: 205, offset: 0, limit: 100, hasMore: true });

				const page3 = await registry.execute(
					'violet-proposal-get',
					{ id: proposalId, nodes: { limit: 100, offset: 200 } },
					{ db: sqlite, scope: APPROVER, actor: 'approver' },
				);
				const d3 = page3.data as {
					impact: { nodes: unknown[]; page: { total: number; hasMore: boolean } };
				};
				expect(d3.impact.nodes).toHaveLength(5);
				expect(d3.impact.page).toEqual({ total: 205, offset: 200, limit: 100, hasMore: false });

				// Apply succeeds atomically on SQLite
				const applied = await registry.execute(
					'violet-proposal-apply',
					{ id: proposalId },
					{ db: sqlite, scope: APPROVER, actor: 'approver' },
				);
				expect(applied.success, JSON.stringify(applied.error)).toBe(true);
			} finally {
				sqlite.close();
			}
		}, 30_000);

		it('protects live consumers behind soft-deleted intermediates and exercises non-direct protection guards (#3633)', async () => {
			const db = await seedBaseTree();
			// Finding #10: soft-deleted intermediate copy source still triggers protection guard
			// Use an independent root consumer so base only reaches it via mid-deleted.
			await run(
				db,
				'violet-node-create',
				{ id: 'mid-deleted', name: 'Mid', parentId: 'base', type: 'product' },
				ROOT,
			);
			await run(
				db,
				'violet-node-create',
				{ id: 'isolated-consumer', name: 'Isolated', parentId: null, type: 'root' },
				ROOT,
			);
			await run(
				db,
				'violet-token-copy',
				{
					nodeId: 'isolated-consumer',
					tokenId: 'color.brand',
					fromNode: 'mid-deleted',
					asTokenId: 'color.via.deleted',
				},
				ROOT,
			);
			await db.updateNode('mid-deleted', { deletedAt: '2026-12-12T00:00:00.000Z' });
			await run(
				db,
				'violet-node-update',
				{ id: 'isolated-consumer', updates: { protected: true } },
				APPROVER,
			);
			const viaDeleted = await run(
				db,
				'violet-token-override',
				{ nodeId: 'base', tokenId: 'color.brand', value: '#444444' },
				AUTHOR,
			);
			expect(viaDeleted.success).toBe(false);
			expect(viaDeleted.error?.code).toBe('OPERATION_NOT_ALLOWED');
			await run(
				db,
				'violet-node-update',
				{ id: 'isolated-consumer', updates: { protected: false } },
				APPROVER,
			);

			// 4. Finding #7 (missing-test): non-direct simulation branches in protection.ts
			// Protect client-a (child of base) while keeping base unprotected
			await run(
				db,
				'violet-node-update',
				{ id: 'client-a', updates: { protected: true } },
				APPROVER,
			);
			await run(
				db,
				'violet-node-create',
				{ id: 'helper-src', name: 'Helper', parentId: null, type: 'shared' },
				ROOT,
			);
			await run(
				db,
				'violet-token-add',
				{ nodeId: 'helper-src', tokenId: 'color.helper', value: '#00aa00' },
				ROOT,
			);
			// Non-direct copy into unprotected base affects protected child client-a -> refused
			const indirectCopy = await run(
				db,
				'violet-token-copy',
				{ nodeId: 'base', tokenId: 'color.helper', fromNode: 'helper-src' },
				AUTHOR,
			);
			expect(indirectCopy.success).toBe(false);
			expect(indirectCopy.error?.code).toBe('OPERATION_NOT_ALLOWED');
			// Non-direct includes update on unprotected base affects protected child client-a -> refused
			const indirectIncludes = await run(
				db,
				'violet-node-update',
				{ id: 'base', updates: { includes: ['helper-src'] } },
				AUTHOR,
			);
			expect(indirectIncludes.success).toBe(false);
			expect(indirectIncludes.error?.code).toBe('OPERATION_NOT_ALLOWED');
			// Non-direct operation removal on unprotected base affects protected child client-a -> refused
			const indirectRemove = await run(
				db,
				'violet-token-remove',
				{ nodeId: 'base', tokenId: 'color.brand', force: true },
				AUTHOR,
			);
			expect(indirectRemove.success).toBe(false);
			expect(indirectRemove.error?.code).toBe('OPERATION_NOT_ALLOWED');
			// Non-direct delete of an unprotected copy source read by protected client-a -> refused
			await run(
				db,
				'violet-node-update',
				{ id: 'client-a', updates: { protected: false } },
				APPROVER,
			);
			await run(
				db,
				'violet-token-copy',
				{ nodeId: 'client-a', tokenId: 'color.helper', fromNode: 'helper-src' },
				ROOT,
			);
			await run(
				db,
				'violet-node-update',
				{ id: 'client-a', updates: { protected: true } },
				APPROVER,
			);
			const indirectDelete = await run(db, 'violet-node-delete', { id: 'helper-src' }, AUTHOR);
			expect(indirectDelete.success).toBe(false);
			expect(indirectDelete.error?.code).toBe('OPERATION_NOT_ALLOWED');
		});
	});
});
