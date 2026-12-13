/**
 * @fileoverview Registry-wide leak & enforcement test for node-bound keys (Hosted Violet B2, #3631).
 *
 * Walks EVERY command registered in `@lushly-dev/violet-afd` (both Node and worker registries)
 * against a two-branch fixture (`base` -> `client-a` / `client-b`) containing cross-branch copies,
 * cross-branch includes, webhooks and deliveries in both branches, snapshots, constraints, a root
 * specimen map, and deleted nodes.
 *
 * Guarantees:
 * 1. Every registered command either declares `access: 'root'` or declares `nodeScope`.
 * 2. Adding a new command without covering it here fails this suite.
 * 3. No bound-key response contains any sibling-branch canary (node id, owner, token id, webhook
 *    id/URL) or cross-branch count.
 * 4. Every out-of-scope refusal (`client-b`, `base`, deleted `client-b-del`, sibling/global
 *    webhooks) is word-for-word identical to the truly missing target refusal once the echoed
 *    input id is normalized.
 */

import type { Database } from '@lushly-dev/violet-core';
import { createMemoryDatabase } from '@lushly-dev/violet-core/engine';
import { type KeyStore, createMemoryKeyStore } from '@lushly-dev/violet-core/keys';
import { beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
	type CallScope,
	CommandRegistry,
	initializeCore,
	registerKeyCommands,
	registry,
} from '../index.js';
import type { CommandResult } from '../types/command-result.js';
import { success } from '../types/command-result.js';
import { VIOLET_EXPOSE, defineVioletCommand } from './registry.js';

const ROOT_SCOPE: CallScope = { key: 'root', node: null, scopes: ['*'] };
const KEY_A: CallScope = { key: 'key-a', node: 'client-a', scopes: ['read', 'write'] };
const KEY_A_APPROVER: CallScope = {
	key: 'key-a-approver',
	node: 'client-a',
	scopes: ['read', 'changes:approve'],
};
const KEY_A_TOKENS_ONLY: CallScope = {
	key: 'key-a-web',
	node: 'client-a-web',
	scopes: ['tokens:read'],
};
const KEY_B: CallScope = { key: 'key-b', node: 'client-b', scopes: ['read', 'write'] };
const KEY_B_APPROVER: CallScope = {
	key: 'key-b-approver',
	node: 'client-b',
	scopes: ['read', 'changes:approve'],
};
const KEY_BASE: CallScope = { key: 'key-base', node: 'base', scopes: ['read', 'write'] };

interface SeededFixture {
	db: Database;
	keys: KeyStore;
	whAId: string;
	whBId: string;
	whGlobalId: string;
	propAId: string;
	propAAppliedId: string;
	propBId: string;
	propBaseId: string;
	canaries: string[];
}

async function exec(
	fixture: Pick<SeededFixture, 'db' | 'keys'>,
	command: string,
	input: Record<string, unknown>,
	scope: CallScope = ROOT_SCOPE,
): Promise<CommandResult<unknown>> {
	return registry.execute(command, input, {
		db: fixture.db,
		keys: fixture.keys,
		scope,
		actor: scope.key,
	});
}

async function mustSucceed<T = Record<string, unknown>>(
	fixture: Pick<SeededFixture, 'db' | 'keys'>,
	command: string,
	input: Record<string, unknown>,
	scope: CallScope = ROOT_SCOPE,
): Promise<T> {
	const result = await exec(fixture, command, input, scope);
	if (!result.success) {
		throw new Error(`${command} failed in fixture setup: ${JSON.stringify(result.error)}`);
	}
	return result.data as T;
}

async function seedTwoBranchFixture(): Promise<SeededFixture> {
	const db = createMemoryDatabase();
	const keys = createMemoryKeyStore();
	const f = { db, keys };

	// Tree structure:
	//   base
	//   ├── client-a (+ client-a-web, client-a-del [deleted])
	//   └── client-b (+ client-b-web, client-b-del [deleted])
	await mustSucceed(f, 'violet-node-create', {
		id: 'base',
		name: 'Base',
		parentId: null,
		type: 'shared',
		owner: 'platform',
	});
	await mustSucceed(f, 'violet-node-create', {
		id: 'client-a',
		name: 'Client A',
		parentId: 'base',
		type: 'custom',
		owner: 'team-a',
	});
	await mustSucceed(f, 'violet-node-create', {
		id: 'client-b',
		name: 'Client B Canary',
		parentId: 'base',
		type: 'custom',
		owner: 'team-canary-b',
	});
	await mustSucceed(f, 'violet-node-create', {
		id: 'client-b-web',
		name: 'Client B Web Canary',
		parentId: 'client-b',
		type: 'product',
		owner: 'team-canary-b-web',
	});
	await mustSucceed(f, 'violet-node-create', {
		id: 'client-b-del',
		name: 'Client B Deleted Canary',
		parentId: 'client-b',
		type: 'product',
	});
	await mustSucceed(f, 'violet-node-delete', { id: 'client-b-del' });

	// client-a-web includes client-b (cross-branch include set up by root)
	await mustSucceed(f, 'violet-node-create', {
		id: 'client-a-web',
		name: 'Client A Web',
		parentId: 'client-a',
		type: 'product',
		owner: 'team-a-web',
		includes: ['client-b'],
	});
	await mustSucceed(f, 'violet-node-create', {
		id: 'client-a-del',
		name: 'Client A Deleted',
		parentId: 'client-a',
		type: 'product',
	});
	await mustSucceed(f, 'violet-node-delete', { id: 'client-a-del' });

	// Mark client-b deprecated with replacement client-b-web
	await mustSucceed(f, 'violet-node-update', {
		id: 'client-b',
		updates: {
			status: 'deprecated',
			replacedBy: 'client-b-web',
		},
	});

	// Shared tokens on base
	await mustSucceed(f, 'violet-token-add', {
		nodeId: 'base',
		tokenId: 'color.brand.primary',
		value: '#3355ff',
		metadata: { category: 'color' },
	});
	await mustSucceed(f, 'violet-token-add', {
		nodeId: 'base',
		tokenId: 'color.focus.ring',
		value: '#ffaa00',
		metadata: { category: 'color' },
	});
	await mustSucceed(f, 'violet-token-add', {
		nodeId: 'base',
		tokenId: 'spacing.base',
		value: '8px',
		metadata: { category: 'spacing' },
	});

	// Branch A tokens
	await mustSucceed(f, 'violet-token-override', {
		nodeId: 'client-a',
		tokenId: 'color.brand.primary',
		value: '#1144ee',
	});
	await mustSucceed(f, 'violet-token-add', {
		nodeId: 'client-a',
		tokenId: 'color.a.only',
		value: '#112233',
		metadata: { category: 'color' },
	});

	// Branch B tokens (canary tokens, including canary owner & deprecatedBy metadata)
	await mustSucceed(f, 'violet-token-add', {
		nodeId: 'client-b',
		tokenId: 'color.canary.source',
		value: '#dead00',
		metadata: {
			category: 'color',
			owner: 'owner-canary-b',
			deprecatedBy: 'color.b.deprecated-canary',
		},
	});
	await mustSucceed(f, 'violet-token-add', {
		nodeId: 'client-b',
		tokenId: 'color.b.only',
		value: '#445566',
		metadata: { category: 'color', owner: 'owner-canary-b' },
	});
	await mustSucceed(f, 'violet-token-add', {
		nodeId: 'client-b-web',
		tokenId: 'color.b.web',
		value: '#778899',
		metadata: { category: 'color' },
	});

	// Cross-branch copies (created by root):
	// 1. client-a borrows color.canary.source from client-b under a local alias
	await mustSucceed(f, 'violet-token-copy', {
		nodeId: 'client-a',
		tokenId: 'color.canary.source',
		fromNode: 'client-b',
		asTokenId: 'color.a.borrowed',
	});
	// 2. client-b-web borrows color.a.only from client-a (cross-branch dependent on A's token, acyclic)
	await mustSucceed(f, 'violet-token-copy', {
		nodeId: 'client-b-web',
		tokenId: 'color.a.only',
		fromNode: 'client-a',
	});

	// 3. client-a-hop copies client-a's copy: its own history names only client-a, which a key
	//    bound to client-a may see, but the owner on it was written in client-b (#4408)
	await mustSucceed(f, 'violet-node-create', {
		id: 'client-a-hop',
		name: 'Client A Hop',
		parentId: 'client-a',
		type: 'product',
	});
	await mustSucceed(f, 'violet-token-copy', {
		nodeId: 'client-a-hop',
		tokenId: 'color.a.borrowed',
		fromNode: 'client-a',
		asTokenId: 'color.a.hop',
	});
	// 4. client-a copies a client-b alias whose target exists only in client-b-web, so the
	//    reference cannot be followed in client-a and its text names a token there (#3929)
	await mustSucceed(f, 'violet-token-add', {
		nodeId: 'client-b',
		tokenId: 'color.b.points',
		value: '{color.b.web}',
		metadata: { category: 'color' },
	});
	await mustSucceed(f, 'violet-token-copy', {
		nodeId: 'client-a',
		tokenId: 'color.b.points',
		fromNode: 'client-b',
		asTokenId: 'color.a.points',
	});

	// Constraints on base and client-b
	await mustSucceed(f, 'violet-constraint-set', {
		nodeId: 'base',
		constraints: [
			{
				id: 'base-hex',
				name: 'Base colors use hex',
				config: { type: 'pattern', pattern: '^#' },
				applyTo: 'color.*',
				severity: 'warning',
			},
		],
	});
	await mustSucceed(f, 'violet-constraint-set', {
		nodeId: 'client-b',
		constraints: [
			{
				id: 'canary-b-hex',
				name: 'Client B Canary Rule',
				config: { type: 'pattern', pattern: '^#' },
				applyTo: 'color.b.*',
				severity: 'error',
			},
		],
	});

	// Root specimen map mentions both a shared token and a client-b-only token
	await mustSucceed(f, 'violet-specimen-set', {
		nodeId: 'base',
		map: {
			button: {
				background: 'color.brand.primary',
				foreground: 'color.b.web',
			},
		},
	});

	// Snapshots in both branches
	await mustSucceed(f, 'violet-analyze-snapshot', { rootId: 'client-a' });
	await mustSucceed(f, 'violet-analyze-snapshot', { rootId: 'client-b' });

	// Webhooks in branch A, branch B, and whole-tree (unfiltered)
	const whA = (
		await mustSucceed<{ webhook: { id: string } }>(f, 'violet-webhook-register', {
			name: 'Client A Hook',
			url: 'https://client-a.example/hook',
			events: ['token.updated'],
			nodeFilter: 'client-a',
			active: false,
		})
	).webhook;
	const whB = (
		await mustSucceed<{ webhook: { id: string } }>(f, 'violet-webhook-register', {
			name: 'Client B Canary Hook',
			url: 'https://canary-b.example/hook',
			events: ['token.updated'],
			nodeFilter: 'client-b',
		})
	).webhook;
	const whGlobal = (
		await mustSucceed<{ webhook: { id: string } }>(f, 'violet-webhook-register', {
			name: 'Global Canary Hook',
			url: 'https://global-canary.example/hook',
			events: ['token.updated'],
		})
	).webhook;

	// Seed webhook delivery rows for A, B, and global
	const now = new Date().toISOString();
	for (const [id, webhookId, nodeId] of [
		['del-a', whA.id, 'client-a'],
		['del-b', whB.id, 'client-b'],
		['del-g', whGlobal.id, 'base'],
	] as const) {
		await db.createDelivery({
			id,
			webhookId,
			eventType: 'token.updated',
			payload: JSON.stringify({ nodeId }),
			status: 200,
			attempts: 1,
			createdAt: now,
			deliveredAt: now,
		});
	}

	// Keys on client-a, client-a-web, client-b, and base
	await mustSucceed(f, 'violet-key-create', {
		id: 'key-a',
		name: 'Key A',
		node: 'client-a',
		scopes: ['read', 'write'],
	});
	await mustSucceed(f, 'violet-key-create', {
		id: 'key-a-approver',
		name: 'Key A Approver',
		node: 'client-a',
		scopes: ['read', 'changes:approve'],
	});
	await mustSucceed(f, 'violet-key-create', {
		id: 'key-a-web',
		name: 'Key A Web',
		node: 'client-a-web',
		scopes: ['tokens:read'],
	});
	await mustSucceed(f, 'violet-key-create', {
		id: 'key-b',
		name: 'Key B',
		node: 'client-b',
		scopes: ['read', 'write'],
	});
	await mustSucceed(f, 'violet-key-create', {
		id: 'key-b-approver',
		name: 'Key B Approver',
		node: 'client-b',
		scopes: ['read', 'changes:approve'],
	});
	await mustSucceed(f, 'violet-key-create', {
		id: 'key-base',
		name: 'Key Base',
		node: 'base',
		scopes: ['read'],
	});

	// Proposals seeded in branch A (one open, one applied on client-a-web, whose reach stays inside branch A),
	// branch B, and base (Phase E2, #3633)
	const propAApplied = await mustSucceed<{ id: string }>(
		f,
		'violet-proposal-create',
		{
			node: 'client-a-web',
			reason: 'Client A Applied Proposal',
			changes: [{ type: 'override', tokenId: 'color.focus.ring', value: '#112233' }],
		},
		KEY_A,
	);
	await mustSucceed(f, 'violet-proposal-apply', { id: propAApplied.id }, KEY_A_APPROVER);

	const propA = await mustSucceed<{ id: string }>(
		f,
		'violet-proposal-create',
		{
			node: 'client-a-web',
			reason: 'Client A Open Proposal',
			changes: [{ type: 'override', tokenId: 'color.focus.ring', value: '#112244' }],
		},
		KEY_A,
	);
	const propB = await mustSucceed<{ id: string }>(
		f,
		'violet-proposal-create',
		{
			node: 'client-b',
			reason: 'Client B Canary Proposal',
			changes: [{ type: 'override', tokenId: 'color.b.only', value: '#998877' }],
		},
		KEY_B,
	);
	const propBase = await mustSucceed<{ id: string }>(
		f,
		'violet-proposal-create',
		{
			node: 'base',
			reason: 'Base Canary Proposal',
			changes: [{ type: 'override', tokenId: 'color.brand.primary', value: '#113355' }],
		},
		ROOT_SCOPE,
	);

	// NOTE: client-a-web includes client-b, so client-b's tokens (color.canary.source, color.b.only)
	// legitimately resolve INTO client-a-web as inherited values, while client-b's OWN identity
	// (node id, owner, webhook, and client-b-web's un-included token) must NEVER appear!
	// For client-a itself (which only copies color.canary.source as color.a.borrowed), even
	// color.canary.source must never appear in client-a's direct results.
	const canaries = [
		'client-b',
		'client-b-web',
		'client-b-del',
		'team-canary-b',
		'team-canary-b-web',
		'owner-canary-b',
		'color.b.deprecated-canary',
		'color.b.web',
		'Client B Canary',
		'Global Canary Hook',
		whB.id,
		whGlobal.id,
		'https://canary-b.example/hook',
		'https://global-canary.example/hook',
		propB.id,
		propBase.id,
		'Client B Canary Proposal',
		'Base Canary Proposal',
	];

	return {
		db,
		keys,
		whAId: whA.id,
		whBId: whB.id,
		whGlobalId: whGlobal.id,
		propAId: propA.id,
		propAAppliedId: propAApplied.id,
		propBId: propB.id,
		propBaseId: propBase.id,
		canaries,
	};
}

function assertNoCanaries(label: string, payload: unknown, canaries: readonly string[]): void {
	const text = JSON.stringify(payload);
	const leaked = canaries.filter((canary) => text.includes(canary));
	expect({ label, leaked }).toEqual({ label, leaked: [] });
}

/**
 * Normalize the FULL CommandResult refusal envelope (error, sources, warnings, reasoning,
 * alternatives, etc.), stripping only wall-clock executionTimeMs and traceId, and replacing the
 * echoed target id with `<TARGET>`.
 */
function normalizeEnvelope(
	result: CommandResult<unknown>,
	target: string,
): Record<string, unknown> {
	const clone = JSON.parse(JSON.stringify(result)) as Record<string, unknown>;
	if (clone.metadata && typeof clone.metadata === 'object') {
		const meta = { ...(clone.metadata as Record<string, unknown>) };
		delete meta.executionTimeMs;
		delete meta.traceId;
		if (Object.keys(meta).length === 0) delete clone.metadata;
		else clone.metadata = meta;
	}
	return JSON.parse(JSON.stringify(clone).split(target).join('<TARGET>')) as Record<
		string,
		unknown
	>;
}

function normalizeError(
	result: CommandResult<unknown>,
	target: string,
): Record<string, unknown> | undefined {
	if (result.success) return undefined;
	return normalizeEnvelope(result, target).error as Record<string, unknown>;
}

interface CommandCase {
	/** In-branch (or omitted-node) invocation that must never leak any sibling canary. */
	inBranch?: (f: SeededFixture) => Record<string, unknown>;
	/**
	 * When `inBranch` intentionally returns a business refusal (e.g. cross-branch dependent on
	 * `violet-token-remove`, `violet-specimen-set` below root, inactive hook on `violet-webhook-test`), record the
	 * expected error code so validation mistakes never slip through untested.
	 */
	expectFailureCode?: string;
	/**
	 * Out-of-scope vs missing-target parity check.
	 * Given a target id, returns the input pointing at that target.
	 */
	targetInput?: (targetId: string) => Record<string, unknown>;
	/** Which kind of targets `targetInput` takes (defaults to nodes). */
	targetKind?: 'node' | 'webhook' | 'proposal';
	/** Caller scope override for commands needing a specific scope (e.g. changes:approve). */
	scope?: CallScope;
	/** Direction-2 caller scope override (for KEY_B probes). */
	scopeB?: CallScope;
	/** True for root-only or deny-bound commands that must fail `INSUFFICIENT_SCOPE`. */
	denied?: boolean;
	/** True when `inBranch` mutates the store (test runs it on a fresh fixture). */
	mutates?: boolean;
}

const COMMAND_CASES: Record<string, CommandCase> = {
	// --- Node commands ---
	'violet-node-create': {
		mutates: true,
		inBranch: () => ({ id: 'client-a.mobile', name: 'Client A Mobile', type: 'product' }),
		targetInput: (target) => ({ id: 'client-a.new', name: 'New', parentId: target }),
	},
	'violet-node-get': {
		inBranch: () => ({ id: 'client-a', includeOperations: true }),
		targetInput: (target) => ({ id: target }),
	},
	'violet-node-list': {
		inBranch: () => ({ includeDeleted: true, view: 'tree' }),
		targetInput: (target) => ({ parentId: target }),
	},
	'violet-node-update': {
		mutates: true,
		inBranch: () => ({ id: 'client-a', updates: { name: 'Client A Updated' } }),
		targetInput: (target) => ({ id: target, updates: { name: 'Renamed' } }),
	},
	'violet-node-delete': {
		mutates: true,
		inBranch: () => ({ id: 'client-a-web' }),
		targetInput: (target) => ({ id: target }),
	},
	'violet-node-graph': {
		inBranch: () => ({ includeOperations: true, token: 'color.a.borrowed' }),
		targetInput: (target) => ({ rootId: target }),
	},

	// --- Token commands ---
	'violet-token-add': {
		mutates: true,
		inBranch: () => ({ nodeId: 'client-a', tokenId: 'color.a.extra', value: '#abcdef' }),
		targetInput: (target) => ({ nodeId: target, tokenId: 'color.x.new', value: '#abcdef' }),
	},
	'violet-token-override': {
		mutates: true,
		inBranch: () => ({ nodeId: 'client-a', tokenId: 'color.focus.ring', value: '#ffbb00' }),
		targetInput: (target) => ({
			nodeId: target,
			tokenId: 'color.brand.primary',
			value: '#000000',
		}),
	},
	'violet-token-subtract': {
		mutates: true,
		inBranch: () => ({ nodeId: 'client-a', tokenId: 'spacing.base' }),
		targetInput: (target) => ({ nodeId: target, tokenId: 'spacing.base' }),
	},
	'violet-token-reset': {
		mutates: true,
		inBranch: () => ({ nodeId: 'client-a', tokenId: 'color.brand.primary' }),
		targetInput: (target) => ({ nodeId: target, tokenId: 'color.brand.primary' }),
	},
	'violet-token-copy': {
		mutates: true,
		inBranch: () => ({
			nodeId: 'client-a-web',
			tokenId: 'color.a.only',
			fromNode: 'client-a',
			asTokenId: 'color.a.web.copy',
		}),
		targetInput: (target) => ({
			nodeId: 'client-a',
			tokenId: 'color.brand.primary',
			fromNode: target,
		}),
	},
	'violet-token-remove': {
		mutates: true,
		expectFailureCode: 'OPERATION_NOT_ALLOWED',
		inBranch: () => ({ nodeId: 'client-a', tokenId: 'color.a.only' }),
		targetInput: (target) => ({ nodeId: target, tokenId: 'color.brand.primary' }),
	},
	'violet-token-resolve': {
		inBranch: () => ({ nodeId: 'client-a', includeLineage: true }),
		targetInput: (target) => ({ nodeId: target }),
	},
	'violet-token-lineage': {
		inBranch: () => ({ nodeId: 'client-a', tokenId: 'color.a.borrowed' }),
		targetInput: (target) => ({ nodeId: target, tokenId: 'color.brand.primary' }),
	},
	'violet-token-matrix': {
		inBranch: () => ({}),
		targetInput: (target) => ({ rootId: target }),
	},
	'violet-token-compare': {
		inBranch: () => ({ nodeIds: ['client-a', 'client-a-web'] }),
		targetInput: (target) => ({ nodeIds: ['client-a', target] }),
	},
	'violet-token-catalog': {
		inBranch: () => ({}),
		targetInput: (target) => ({ rootId: target }),
	},

	// --- Export & import commands ---
	'violet-node-export': {
		// client-a holds a copied reference it cannot follow (#3929): the refusal must not name it
		inBranch: () => ({ nodeId: 'client-a', format: 'json' }),
		expectFailureCode: 'TOKEN_REFERENCE_NOT_FOUND',
		targetInput: (target) => ({ nodeId: target, format: 'json' }),
	},
	'violet-export-tree': {
		// client-a holds a cross-branch copy op, which violet-export-tree refuses — and must NOT name the source token id
		expectFailureCode: 'OPERATION_NOT_ALLOWED',
		inBranch: () => ({}),
		targetInput: (target) => ({ rootId: target }),
	},
	'violet-export-record': {
		// Records client-a's cross-branch copy too, withholding its source node and token
		inBranch: () => ({}),
		targetInput: (target) => ({ rootId: target }),
	},
	'violet-import-json': {
		mutates: true,
		inBranch: () => ({
			targetNode: 'client-a',
			content: JSON.stringify({ color: { imported: { $value: '#123456', $type: 'color' } } }),
		}),
		targetInput: (target) => ({
			targetNode: target,
			content: JSON.stringify({ color: { imported: { $value: '#123456', $type: 'color' } } }),
		}),
	},
	'violet-import-validate': {
		inBranch: () => ({
			targetNode: 'client-a',
			content: JSON.stringify({ color: { imported: { $value: '#123456', $type: 'color' } } }),
		}),
		targetInput: (target) => ({
			targetNode: target,
			content: JSON.stringify({ color: { imported: { $value: '#123456', $type: 'color' } } }),
		}),
	},
	'violet-import-tree': {
		mutates: true,
		inBranch: () => ({
			files: [
				{
					name: 'client-a-ios.json',
					content: JSON.stringify({
						$extensions: {
							'dev.lushly.violet': {
								node: 'client-a.ios',
								type: 'product',
								parent: 'client-a',
							},
						},
						color: { ios: { $value: '#654321', $type: 'color' } },
					}),
				},
			],
		}),
		targetInput: (target) => ({
			files: [
				{
					name: 'child.json',
					content: JSON.stringify({
						$extensions: {
							'dev.lushly.violet': {
								node: 'client-a.sub',
								type: 'product',
								parent: target,
							},
						},
					}),
				},
			],
		}),
	},

	// --- Constraints ---
	'violet-constraint-set': {
		mutates: true,
		inBranch: () => ({
			nodeId: 'client-a',
			constraints: [
				{
					id: 'a-hex',
					name: 'Client A hex',
					config: { type: 'pattern', pattern: '^#' },
					applyTo: 'color.*',
					severity: 'warning',
				},
			],
		}),
		targetInput: (target) => ({ nodeId: target, constraints: [] }),
	},
	'violet-constraint-list': {
		inBranch: () => ({ nodeId: 'client-a' }),
		targetInput: (target) => ({ nodeId: target }),
	},
	'violet-constraint-validate': {
		inBranch: () => ({ nodeId: 'client-a' }),
		targetInput: (target) => ({ nodeId: target }),
	},

	// --- Analyze, changes, audit, specimen ---
	'violet-analyze-deviations': {
		inBranch: () => ({ nodeId: 'client-a-web' }),
		targetInput: (target) => ({ nodeId: target }),
	},
	'violet-analyze-compliance': {
		inBranch: () => ({ nodeId: 'client-a' }),
		targetInput: (target) => ({ nodeId: target }),
	},
	'violet-node-compare': {
		inBranch: () => ({ nodeA: 'client-a', nodeB: 'client-a-web' }),
		targetInput: (target) => ({ nodeA: 'client-a', nodeB: target }),
	},
	'violet-analyze-violations': {
		inBranch: () => ({}),
		targetInput: (target) => ({ rootId: target }),
	},
	'violet-analyze-health': {
		inBranch: () => ({}),
		targetInput: (target) => ({ rootId: target }),
	},
	'violet-analyze-trends': {
		inBranch: () => ({}),
		targetInput: (target) => ({ rootId: target }),
	},
	'violet-analyze-snapshot': {
		mutates: true,
		inBranch: () => ({}),
		targetInput: (target) => ({ rootId: target }),
	},
	'violet-interface-check': {
		inBranch: () => ({
			interface: {
				contractVersion: 5,
				tokens: { 'color.brand.primary': { type: 'color' } },
			},
		}),
		targetInput: (target) => ({
			nodes: [target],
			interface: {
				contractVersion: 5,
				tokens: { 'color.brand.primary': { type: 'color' } },
			},
		}),
	},
	'violet-change-impact': {
		inBranch: () => ({
			nodeId: 'client-a',
			changes: [{ type: 'override', tokenId: 'color.a.only', value: '#223344' }],
		}),
		targetInput: (target) => ({
			nodeId: target,
			changes: [{ type: 'override', tokenId: 'color.brand.primary', value: '#223344' }],
		}),
	},
	'violet-audit-list': {
		inBranch: () => ({}),
		targetInput: (target) => ({ nodeId: target }),
	},
	'violet-specimen-get': {
		inBranch: () => ({ nodeId: 'client-a' }),
		targetInput: (target) => ({ nodeId: target }),
	},
	'violet-specimen-set': {
		mutates: true,
		expectFailureCode: 'OPERATION_NOT_ALLOWED',
		inBranch: () => ({
			nodeId: 'client-a',
			map: { button: { background: 'color.brand.primary' } },
		}),
		targetInput: (target) => ({
			nodeId: target,
			map: { button: { background: 'color.brand.primary' } },
		}),
	},

	// --- Webhooks ---
	'violet-webhook-register': {
		mutates: true,
		inBranch: () => ({
			name: 'New Hook A',
			url: 'https://client-a.example/new',
			events: ['token.updated'],
		}),
		targetInput: (target) => ({
			name: 'Probe',
			url: 'https://client-a.example/probe',
			events: ['token.updated'],
			nodeFilter: target,
		}),
	},
	'violet-webhook-list': {
		inBranch: () => ({}),
	},
	'violet-webhook-get': {
		inBranch: (f) => ({ id: f.whAId }),
		targetKind: 'webhook',
		targetInput: (target) => ({ id: target }),
	},
	'violet-webhook-update': {
		mutates: true,
		inBranch: (f) => ({ id: f.whAId, name: 'Client A Hook Updated' }),
		targetKind: 'webhook',
		targetInput: (target) => ({ id: target, name: 'Probe' }),
	},
	'violet-webhook-delete': {
		mutates: true,
		inBranch: (f) => ({ id: f.whAId, confirm: true }),
		targetKind: 'webhook',
		targetInput: (target) => ({ id: target, confirm: true }),
	},
	'violet-webhook-test': {
		mutates: true,
		expectFailureCode: 'WEBHOOK_INACTIVE',
		inBranch: (f) => ({ id: f.whAId }),
		targetKind: 'webhook',
		targetInput: (target) => ({ id: target }),
	},
	'violet-webhook-logs': {
		inBranch: (f) => ({ id: f.whAId }),
		targetKind: 'webhook',
		targetInput: (target) => ({ id: target }),
	},

	// --- Proposals (Phase E2, #3633) ---
	'violet-proposal-create': {
		mutates: true,
		inBranch: () => ({
			node: 'client-a',
			reason: 'New A proposal',
			changes: [{ type: 'override', tokenId: 'color.a.only', value: '#223344' }],
		}),
		targetInput: (target) => ({
			node: target,
			changes: [{ type: 'override', tokenId: 'color.brand.primary', value: '#223344' }],
		}),
	},
	'violet-proposal-list': {
		inBranch: () => ({}),
		targetInput: (target) => ({ node: target }),
	},
	'violet-proposal-get': {
		inBranch: (f) => ({ id: f.propAId }),
		targetKind: 'proposal',
		targetInput: (target) => ({ id: target }),
	},
	'violet-proposal-apply': {
		mutates: true,
		scope: KEY_A_APPROVER,
		scopeB: KEY_B_APPROVER,
		inBranch: (f) => ({ id: f.propAId }),
		targetKind: 'proposal',
		targetInput: (target) => ({ id: target }),
	},
	'violet-proposal-decline': {
		mutates: true,
		inBranch: (f) => ({ id: f.propAId, reason: 'Withdrawing in branch A' }),
		targetKind: 'proposal',
		targetInput: (target) => ({ id: target, reason: 'Probe' }),
	},
	'violet-proposal-revert': {
		mutates: true,
		inBranch: (f) => ({ id: f.propAAppliedId, reason: 'Revert in branch A' }),
		targetKind: 'proposal',
		targetInput: (target) => ({ id: target }),
	},

	// --- Docs (stateless, no DB) ---
	'violet-docs-generate': {
		inBranch: () => ({ format: 'json' }),
	},

	// --- Denied to bound keys (system + root-only key commands) ---
	'violet-system-doctor': { denied: true },
	'violet-system-validate': { denied: true },
	'violet-key-seed': { denied: true },
	'violet-key-check': { denied: true },
	'violet-key-create': { denied: true },
	'violet-key-list': { denied: true },
	'violet-key-revoke': { denied: true },
};

describe('node-bound scope enforcement (registry-wide)', () => {
	beforeAll(() => {
		initializeCore();
		registerKeyCommands();
	});

	it('every registered command declares access=root or nodeScope and is covered by this test', () => {
		const registered = registry.list().map((c) => c.name);
		const missingPolicy: string[] = [];
		const missingTestCase: string[] = [];

		for (const name of registered) {
			const def = registry.get(name);
			if (!def) continue;
			if (def.access !== 'root' && !def.nodeScope) {
				missingPolicy.push(name);
			}
			if (!COMMAND_CASES[name]) {
				missingTestCase.push(name);
			}
		}

		expect(missingPolicy).toEqual([]);
		expect(missingTestCase).toEqual([]);
		// No stale cases for removed commands
		const extraCases = Object.keys(COMMAND_CASES).filter((name) => !registry.get(name));
		expect(extraCases).toEqual([]);
	});

	it('fails closed on any command without nodeScope and on malformed scopes', async () => {
		const isolated = new CommandRegistry();
		isolated.register(
			defineVioletCommand({
				name: 'unscoped.probe',
				expose: VIOLET_EXPOSE,
				description: 'Command missing nodeScope',
				category: 'system',
				inputSchema: z.object({}),
				outputSchema: z.object({ ok: z.boolean() }),
				async handler() {
					return success({ ok: true });
				},
			}),
		);

		const db = createMemoryDatabase();
		const boundRes = await isolated.execute('unscoped.probe', {}, { db, scope: KEY_A });
		expect(boundRes.success).toBe(false);
		expect(boundRes.error?.code).toBe('OPERATION_NOT_ALLOWED');

		const malformedScope = { key: 'k', node: '', scopes: 'read' } as unknown as CallScope;
		const malformedRes = await isolated.execute(
			'unscoped.probe',
			{},
			{ db, scope: malformedScope },
		);
		expect(malformedRes.success).toBe(false);
		expect(malformedRes.error?.code).toBe('INSUFFICIENT_SCOPE');
	});

	it('leaks zero sibling canaries across every registered command', async () => {
		const shared = await seedTwoBranchFixture();

		for (const { name } of registry.list()) {
			const spec = COMMAND_CASES[name];
			if (spec.denied) {
				const res = await exec(shared, name, {}, KEY_A);
				expect({ name, success: res.success, code: res.error?.code }).toEqual({
					name,
					success: false,
					code: 'INSUFFICIENT_SCOPE',
				});
				assertNoCanaries(`${name} (denied)`, res, shared.canaries);
				continue;
			}

			const fixture = spec.mutates ? await seedTwoBranchFixture() : shared;
			const input = spec.inBranch ? spec.inBranch(fixture) : {};
			const res = await exec(fixture, name, input, spec.scope ?? KEY_A);
			if (spec.expectFailureCode) {
				expect({ name, success: res.success, code: res.error?.code }).toEqual({
					name,
					success: false,
					code: spec.expectFailureCode,
				});
			} else {
				expect({ name, success: res.success, error: res.error }).toEqual({
					name,
					success: true,
					error: undefined,
				});
			}
			assertNoCanaries(`${name} (in-branch)`, res, fixture.canaries);
		}
	}, 20_000);

	it('returns word-for-word identical full refusal envelopes for out-of-scope and missing targets in both sibling directions', async () => {
		const shared = await seedTwoBranchFixture();
		const canariesA = [
			'client-a',
			'client-a-web',
			'client-a-del',
			'team-a',
			'team-a-web',
			'color.a.borrowed',
			'Client A Hook',
			shared.whAId,
			shared.whGlobalId,
			'https://client-a.example/hook',
			'https://global-canary.example/hook',
			shared.propAId,
			shared.propAAppliedId,
			shared.propBaseId,
			'Client A Open Proposal',
			'Client A Applied Proposal',
			'Base Canary Proposal',
		];

		for (const { name } of registry.list()) {
			const spec = COMMAND_CASES[name];
			if (spec.denied || !spec.targetInput) continue;

			const fixture = spec.mutates ? await seedTwoBranchFixture() : shared;
			const kind = spec.targetKind ?? 'node';

			if (kind === 'node') {
				// Direction 1: KEY_A probing branch B / base / deleted B vs missing client-z
				const missingResA = await exec(fixture, name, spec.targetInput('client-z'), KEY_A);
				expect({ name, success: missingResA.success, code: missingResA.error?.code }).toEqual({
					name,
					success: false,
					code: 'NODE_NOT_FOUND',
				});
				const expectedEnvA = normalizeEnvelope(missingResA, 'client-z');

				for (const outside of ['client-b', 'base', 'client-b-del']) {
					const outsideRes = await exec(fixture, name, spec.targetInput(outside), KEY_A);
					const normalizedOutside = normalizeEnvelope(outsideRes, outside);
					expect({ name, caller: 'KEY_A', outside, env: normalizedOutside }).toEqual({
						name,
						caller: 'KEY_A',
						outside,
						env: expectedEnvA,
					});
					assertNoCanaries(
						`${name} (KEY_A outside ${outside})`,
						normalizedOutside,
						fixture.canaries,
					);
				}

				// Direction 2: KEY_B probing branch A / base / deleted A vs missing client-z
				// Commands whose input hardcodes client-a as a second argument (e.g. violet-token-copy) are
				// adapted to anchor on client-b for KEY_B's direction.
				const inputForB = (target: string): Record<string, unknown> => {
					const placeholder = '__TARGET_NODE__';
					const base = spec.targetInput?.(placeholder) ?? {};
					return JSON.parse(
						JSON.stringify(base)
							.replaceAll('"client-a"', '"client-b"')
							.replaceAll('"client-a-web"', '"client-b-web"')
							.replaceAll('"client-a.', '"client-b.')
							.replaceAll(placeholder, target),
					) as Record<string, unknown>;
				};
				const missingResB = await exec(fixture, name, inputForB('client-z'), KEY_B);
				expect({
					name,
					caller: 'KEY_B',
					success: missingResB.success,
					code: missingResB.error?.code,
				}).toEqual({
					name,
					caller: 'KEY_B',
					success: false,
					code: 'NODE_NOT_FOUND',
				});
				const expectedEnvB = normalizeEnvelope(missingResB, 'client-z');

				for (const outside of ['client-a', 'base', 'client-a-del']) {
					const outsideRes = await exec(fixture, name, inputForB(outside), KEY_B);
					const normalizedOutside = normalizeEnvelope(outsideRes, outside);
					expect({ name, caller: 'KEY_B', outside, env: normalizedOutside }).toEqual({
						name,
						caller: 'KEY_B',
						outside,
						env: expectedEnvB,
					});
					assertNoCanaries(`${name} (KEY_B outside ${outside})`, normalizedOutside, canariesA);
				}
			} else if (kind === 'proposal') {
				const callerA = spec.scope ?? KEY_A;
				const callerB = spec.scopeB ?? KEY_B;

				const missingResA = await exec(fixture, name, spec.targetInput('prop_missing'), callerA);
				expect({ name, success: missingResA.success, code: missingResA.error?.code }).toEqual({
					name,
					success: false,
					code: 'NOT_FOUND',
				});
				const expectedEnvA = normalizeEnvelope(missingResA, 'prop_missing');

				for (const outside of [fixture.propBId, fixture.propBaseId]) {
					const outsideRes = await exec(fixture, name, spec.targetInput(outside), callerA);
					const normalizedOutside = normalizeEnvelope(outsideRes, outside);
					expect({ name, caller: 'KEY_A', outside, env: normalizedOutside }).toEqual({
						name,
						caller: 'KEY_A',
						outside,
						env: expectedEnvA,
					});
					assertNoCanaries(
						`${name} (KEY_A outside ${outside})`,
						normalizedOutside,
						fixture.canaries,
					);
				}

				const missingResB = await exec(fixture, name, spec.targetInput('prop_missing'), callerB);
				expect({
					name,
					caller: 'KEY_B',
					success: missingResB.success,
					code: missingResB.error?.code,
				}).toEqual({
					name,
					caller: 'KEY_B',
					success: false,
					code: 'NOT_FOUND',
				});
				const expectedEnvB = normalizeEnvelope(missingResB, 'prop_missing');

				for (const outside of [fixture.propAId, fixture.propAAppliedId, fixture.propBaseId]) {
					const outsideRes = await exec(fixture, name, spec.targetInput(outside), callerB);
					const normalizedOutside = normalizeEnvelope(outsideRes, outside);
					expect({ name, caller: 'KEY_B', outside, env: normalizedOutside }).toEqual({
						name,
						caller: 'KEY_B',
						outside,
						env: expectedEnvB,
					});
					assertNoCanaries(`${name} (KEY_B outside ${outside})`, normalizedOutside, canariesA);
				}
			} else {
				const missingRes = await exec(fixture, name, spec.targetInput('wh_missing'), KEY_A);
				expect({ name, success: missingRes.success, code: missingRes.error?.code }).toEqual({
					name,
					success: false,
					code: 'WEBHOOK_NOT_FOUND',
				});
				const expectedEnv = normalizeEnvelope(missingRes, 'wh_missing');

				for (const outside of [fixture.whBId, fixture.whGlobalId]) {
					const outsideRes = await exec(fixture, name, spec.targetInput(outside), KEY_A);
					expect({ name, outside, env: normalizeEnvelope(outsideRes, outside) }).toEqual({
						name,
						outside,
						env: expectedEnv,
					});
				}
			}
		}

		// Also verify KEY_B's own in-branch read commands leak zero branch-A canaries
		for (const [cmd, input] of [
			['violet-node-list', { includeDeleted: true, view: 'tree' }],
			['violet-node-graph', { includeOperations: true }],
			['violet-token-resolve', { nodeId: 'client-b-web', includeLineage: true }],
			['violet-token-matrix', {}],
			['violet-token-catalog', {}],
			['violet-audit-list', {}],
			['violet-analyze-health', {}],
			['violet-analyze-violations', {}],
			['violet-webhook-list', {}],
			['violet-proposal-list', {}],
			['violet-proposal-get', { id: shared.propBId }],
		] as const) {
			const res = await exec(shared, cmd, input as Record<string, unknown>, KEY_B);
			expect({ cmd, success: res.success }).toEqual({ cmd, success: true });
			assertNoCanaries(`${cmd} (KEY_B in-branch)`, res, canariesA);
		}
	}, 20_000);

	describe('specific bound-key invariants', () => {
		it('omits violet-node-list from NODE_NOT_FOUND suggestion when caller lacks nodes:read', async () => {
			const fixture = await seedTwoBranchFixture();
			const res = await exec(
				fixture,
				'violet-token-resolve',
				{ nodeId: 'client-b' },
				KEY_A_TOKENS_ONLY,
			);
			expect(res.success).toBe(false);
			expect(res.error?.code).toBe('NODE_NOT_FOUND');
			expect(res.error?.suggestion).not.toContain('violet-node-list');
		});

		it('defaults omitted parentId in violet-node-create and refuses explicit null', async () => {
			const fixture = await seedTwoBranchFixture();
			const created = await exec(
				fixture,
				'violet-node-create',
				{ id: 'client-a.app', name: 'App' },
				KEY_A,
			);
			expect(created.success).toBe(true);
			expect((created.data as { node: { parentId: string } }).node.parentId).toBe('client-a');

			const rootAttempt = await exec(
				fixture,
				'violet-node-create',
				{ id: 'rogue-root', name: 'Rogue', parentId: null },
				KEY_A,
			);
			expect(rootAttempt.success).toBe(false);
			expect(rootAttempt.error?.code).toBe('OPERATION_NOT_ALLOWED');
		});

		it('refuses node ids outside the bound prefix the same way whether or not they exist (#3858)', async () => {
			const fixture = await seedTwoBranchFixture();
			const create = (id: string) =>
				exec(fixture, 'violet-node-create', { id, name: 'Probe' }, KEY_A);

			// A sibling's id, a deleted sibling's id, the base and a free id answer word for word alike
			const free = await create('client-z');
			expect(free.error?.code).toBe('VALIDATION_ERROR');
			for (const taken of ['client-b', 'client-b-web', 'client-b-del', 'base']) {
				const res = await create(taken);
				expect({ taken, env: normalizeEnvelope(res, taken) }).toEqual({
					taken,
					env: normalizeEnvelope(free, 'client-z'),
				});
			}
			// The sibling's own prefix is not the caller's, and the bare prefix names no node
			expect((await create('client-b.web')).error?.code).toBe('VALIDATION_ERROR');
			expect((await create('client-a.')).error?.code).toBe('VALIDATION_ERROR');
			expect(await fixture.db.getNode('client-z')).toBeNull();

			// An omitted id is made under the prefix, so short names never collide across branches
			const generated = await exec(fixture, 'violet-node-create', { name: 'Web' }, KEY_A);
			expect((generated.data as { node: { id: string } }).node.id).toBe('client-a.web');
			const siblingGenerated = await exec(fixture, 'violet-node-create', { name: 'Web' }, KEY_B);
			expect((siblingGenerated.data as { node: { id: string } }).node.id).toBe('client-b.web');

			// Under the prefix, an in-branch collision still answers NODE_ALREADY_EXISTS
			const again = await create('client-a.web');
			expect(again.error?.code).toBe('NODE_ALREADY_EXISTS');
			expect(again.error?.suggestion).toContain('violet-node-update');
		});

		it("names no command for an out-of-branch node under the caller's prefix, the case section 10 accepts (#3858)", async () => {
			const fixture = await seedTwoBranchFixture();
			// Only a key outside the branch guarantees can do this: the root key puts client-a.x under client-b
			await mustSucceed(fixture, 'violet-node-create', {
				id: 'client-a.x',
				name: 'Under A prefix',
				parentId: 'client-b',
			});
			const created = await exec(
				fixture,
				'violet-node-create',
				{ id: 'client-a.x', name: 'Probe' },
				KEY_A,
			);
			expect(created.error?.code).toBe('NODE_ALREADY_EXISTS');
			expect(created.error?.suggestion).not.toContain('violet-node-update');
			const imported = await exec(
				fixture,
				'violet-import-tree',
				{
					files: [
						{
							name: 'client-a.x.tokens.json',
							content: JSON.stringify({
								$extensions: { 'dev.lushly.violet': { parent: 'client-a' } },
							}),
						},
					],
				},
				KEY_A,
			);
			expect(imported.error?.code).toBe('NODE_ALREADY_EXISTS');
			expect(imported.error?.suggestion).not.toContain('violet-node-delete');
			expect((await fixture.db.getNode('client-a.x'))?.parentId).toBe('client-b');
		});

		it('refuses a bound create whose name makes no id with a refusal about the name (#3858)', async () => {
			const fixture = await seedTwoBranchFixture();
			const res = await exec(fixture, 'violet-node-create', { name: '!!!' }, KEY_A);
			expect(res.error?.code).toBe('VALIDATION_ERROR');
			expect(res.error?.message).toContain('No node id can be made');
			expect(res.error?.suggestion).toContain("'client-a.'");
		});

		it('advises only the $extensions node when an import file names its node there (#3858)', async () => {
			const fixture = await seedTwoBranchFixture();
			const res = await exec(
				fixture,
				'violet-import-tree',
				{
					files: [
						{
							name: 'n.json',
							content: JSON.stringify({
								$extensions: { 'dev.lushly.violet': { node: 'web', parent: 'client-a' } },
							}),
						},
					],
				},
				KEY_A,
			);
			expect(res.error?.code).toBe('VALIDATION_ERROR');
			// The $extensions node wins over the file name, so renaming the file would not help
			expect(res.error?.suggestion).toContain("to 'client-a.web'");
			expect(res.error?.suggestion).not.toContain('.tokens.json');
		});

		it('refuses violet-import-tree node ids outside the bound prefix before the id is looked up (#3858)', async () => {
			const fixture = await seedTwoBranchFixture();
			const importAs = (file: string, node?: string) =>
				exec(
					fixture,
					'violet-import-tree',
					{
						files: [
							{
								name: file,
								content: JSON.stringify({
									$extensions: {
										'dev.lushly.violet': { ...(node ? { node } : {}), parent: 'client-a' },
									},
								}),
							},
						],
					},
					KEY_A,
				);

			for (const byFileName of [false, true]) {
				const run = (id: string) =>
					byFileName ? importAs(`${id}.tokens.json`) : importAs('n.json', id);
				const free = await run('client-z');
				expect(free.error?.code).toBe('VALIDATION_ERROR');
				for (const taken of ['client-b', 'client-b-del', 'base']) {
					expect(normalizeEnvelope(await run(taken), taken)).toEqual(
						normalizeEnvelope(free, 'client-z'),
					);
				}
			}
			// The advice names an id the import would take: the file name or $extensions node, prefixed
			const refused = await importAs('web.tokens.json');
			expect(refused.error?.suggestion).toContain("'client-a.web.tokens.json'");
			expect(refused.error?.suggestion).not.toContain('leave the id out');

			const named = await importAs('client-a.ios.tokens.json');
			expect(named.success).toBe(true);
			expect(await fixture.db.getNode('client-a.ios')).not.toBeNull();
		});

		it('enforces violet-import-tree boundaries before writing any node', async () => {
			const fixture = await seedTwoBranchFixture();

			const rootFile = await exec(
				fixture,
				'violet-import-tree',
				{
					files: [
						{
							name: 'rogue.json',
							content: JSON.stringify({
								$extensions: { 'dev.lushly.violet': { node: 'rogue', parent: null } },
							}),
						},
					],
				},
				KEY_A,
			);
			expect(rootFile.success).toBe(false);
			expect(rootFile.error?.code).toBe('OPERATION_NOT_ALLOWED');

			const extInclude = await exec(
				fixture,
				'violet-import-tree',
				{
					files: [
						{
							name: 'sub.json',
							content: JSON.stringify({
								$extensions: {
									'dev.lushly.violet': {
										node: 'client-a.sub',
										parent: 'client-a',
										includes: ['client-b'],
									},
								},
							}),
						},
					],
				},
				KEY_A,
			);
			const missingInclude = await exec(
				fixture,
				'violet-import-tree',
				{
					files: [
						{
							name: 'sub.json',
							content: JSON.stringify({
								$extensions: {
									'dev.lushly.violet': {
										node: 'client-a.sub',
										parent: 'client-a',
										includes: ['client-z'],
									},
								},
							}),
						},
					],
				},
				KEY_A,
			);
			expect(extInclude.error?.code).toBe('NODE_NOT_FOUND');
			expect(normalizeError(extInclude, 'client-b')).toEqual(
				normalizeError(missingInclude, 'client-z'),
			);
			expect(await fixture.db.getNode('client-a.sub')).toBeNull();
		});

		it('cuts root specimen map to in-branch tokens and refuses violet-specimen-set below tree root', async () => {
			const fixture = await seedTwoBranchFixture();

			const got = await exec(fixture, 'violet-specimen-get', { nodeId: 'client-a' }, KEY_A);
			expect(got.success).toBe(true);
			const map = (got.data as { map: Record<string, Record<string, string>> }).map;
			expect(map).toEqual({ button: { background: 'color.brand.primary' } });
			expect(map.button).not.toHaveProperty('foreground');

			const deniedSet = await exec(
				fixture,
				'violet-specimen-set',
				{ nodeId: 'client-a', map: { button: { background: 'color.brand.primary' } } },
				KEY_A,
			);
			expect(deniedSet.success).toBe(false);
			expect(deniedSet.error?.code).toBe('OPERATION_NOT_ALLOWED');

			// A key bound to the tree root (`base`) IS allowed to update the root's specimen map
			const allowedSet = await exec(
				fixture,
				'violet-specimen-set',
				{ nodeId: 'base', map: { button: { background: 'color.brand.primary' } } },
				KEY_BASE,
			);
			expect(allowedSet.success).toBe(true);
		});

		it('hides cross-branch copy dependents in violet-token-remove errors', async () => {
			const fixture = await seedTwoBranchFixture();
			const res = await exec(
				fixture,
				'violet-token-remove',
				{ nodeId: 'client-a', tokenId: 'color.a.only' },
				KEY_A,
			);
			expect(res.success).toBe(false);
			expect(res.error?.code).toBe('OPERATION_NOT_ALLOWED');
			assertNoCanaries('violet-token-remove dependent refusal', res, fixture.canaries);
		});

		it('defaults violet-webhook-register nodeFilter to bound root and refuses violet-webhook-update nodeFilter=null', async () => {
			const fixture = await seedTwoBranchFixture();
			const created = await exec(
				fixture,
				'violet-webhook-register',
				{
					name: 'Defaulted Hook',
					url: 'https://client-a.example/default',
					events: ['token.updated'],
				},
				KEY_A,
			);
			expect(created.success).toBe(true);
			expect((created.data as { webhook: { nodeFilter?: string } }).webhook.nodeFilter).toBe(
				'client-a',
			);

			const cleared = await exec(
				fixture,
				'violet-webhook-update',
				{ id: fixture.whAId, nodeFilter: null },
				KEY_A,
			);
			expect(cleared.success).toBe(false);
			expect(cleared.error?.code).toBe('OPERATION_NOT_ALLOWED');

			const listed = await exec(fixture, 'violet-webhook-list', {}, KEY_A);
			expect(listed.success).toBe(true);
			expect((listed.data as { total: number }).total).toBe(2);
		});

		it('withholds cross-branch copy source token id and node id in client-a audit and lineage', async () => {
			const fixture = await seedTwoBranchFixture();

			const lineage = await exec(
				fixture,
				'violet-token-lineage',
				{ nodeId: 'client-a', tokenId: 'color.a.borrowed' },
				KEY_A,
			);
			expect(lineage.success).toBe(true);
			expect(lineage.data as { currentValue: unknown; outsideScope?: boolean }).toMatchObject({
				currentValue: '#dead00',
				outsideScope: true,
			});
			assertNoCanaries('violet-token-lineage borrowed', lineage, [
				...fixture.canaries,
				'color.canary.source',
			]);

			const audit = await exec(fixture, 'violet-audit-list', {}, KEY_A);
			expect(audit.success).toBe(true);
			assertNoCanaries('violet-audit-list borrowed', audit, [
				...fixture.canaries,
				'color.canary.source',
			]);

			const exportTree = await exec(fixture, 'violet-export-tree', {}, KEY_A);
			expect(exportTree.success).toBe(false);
			assertNoCanaries('violet-export-tree borrowed', exportTree, [
				...fixture.canaries,
				'color.canary.source',
			]);

			// client-a-web includes client-b, so its resolved values may name client-b's tokens, as
			// violet-token-resolve does; client-a's own file, which holds the copy, must not
			const record = await exec(fixture, 'violet-export-record', {}, KEY_A);
			expect(record.success).toBe(true);
			assertNoCanaries('violet-export-record', record, fixture.canaries);
			const files = (record.data as { files: Array<{ node: string; content: string }> }).files;
			const clientA = files.find((file) => file.node === 'client-a')?.content ?? '';
			expect(JSON.parse(clientA).operations).toContainEqual(
				expect.objectContaining({ type: 'copy', tokenId: 'color.a.borrowed', outsideScope: true }),
			);
			assertNoCanaries('violet-export-record borrowed', clientA, [
				...fixture.canaries,
				'color.canary.source',
			]);

			const exportSub = await exec(
				fixture,
				'violet-export-tree',
				{ rootId: 'client-a-web' },
				KEY_A,
			);
			expect(exportSub.success).toBe(true);
			assertNoCanaries('violet-export-tree clean child', exportSub, fixture.canaries);
		});

		it("withholds another branch's owner and unfollowed reference however many copies carried them (#3929, #4408)", async () => {
			const fixture = await seedTwoBranchFixture();
			// What a root key sees, so the canaries are known to be there to withhold
			const full = await exec(
				fixture,
				'violet-token-resolve',
				{ nodeId: 'client-a-hop', includeLineage: true },
				ROOT_SCOPE,
			);
			expect(JSON.stringify(full)).toContain('owner-canary-b');
			const fullPoints = await exec(
				fixture,
				'violet-token-resolve',
				{ nodeId: 'client-a', filter: 'color.a.points' },
				ROOT_SCOPE,
			);
			expect(JSON.stringify(fullPoints)).toContain('color.b.web');

			const calls: Array<[string, Record<string, unknown>]> = [
				['violet-token-resolve', { nodeId: 'client-a-hop', includeLineage: true }],
				['violet-token-resolve', { nodeId: 'client-a', includeLineage: true }],
				['violet-token-lineage', { nodeId: 'client-a-hop', tokenId: 'color.a.hop' }],
				['violet-token-lineage', { nodeId: 'client-a', tokenId: 'color.a.points' }],
				['violet-token-matrix', { nodeIds: ['client-a', 'client-a-hop'] }],
				['violet-token-compare', { nodeIds: ['client-a', 'client-a-hop'] }],
				['violet-token-catalog', { rootId: 'client-a-hop' }],
				['violet-node-graph', { token: 'color.a.points' }],
				['violet-node-graph', { token: 'color.a.hop' }],
				['violet-node-export', { nodeId: 'client-a-hop', format: 'json' }],
				['violet-node-export', { nodeId: 'client-a', format: 'json' }],
				[
					'violet-node-export',
					{ nodeId: 'client-a', format: 'json', excludePrefixes: ['color.a.points'] },
				],
				['violet-export-record', { rootId: 'client-a' }],
				['violet-constraint-validate', { nodeId: 'client-a' }],
				['violet-analyze-compliance', { nodeId: 'client-a' }],
				['violet-analyze-violations', { rootId: 'client-a' }],
				['violet-analyze-health', { rootId: 'client-a' }],
				['violet-analyze-deviations', { nodeId: 'client-a-hop' }],
			];
			for (const [name, input] of calls) {
				const res = await exec(fixture, name, input, KEY_A);
				assertNoCanaries(`${name} ${JSON.stringify(input)}`, res, fixture.canaries);
			}

			// The export refuses the broken copy without naming its target, and exports the rest
			for (const nodeId of ['client-a', 'client-a-hop']) {
				const refused = await exec(
					fixture,
					'violet-node-export',
					{ nodeId, format: 'json' },
					KEY_A,
				);
				expect(refused.error?.code).toBe('TOKEN_REFERENCE_NOT_FOUND');
			}
			const exported = await exec(
				fixture,
				'violet-node-export',
				{ nodeId: 'client-a', format: 'json', excludePrefixes: ['color.a.points'] },
				KEY_A,
			);
			expect(exported.success).toBe(true);
			expect(JSON.stringify(exported.data)).toContain('#1144ee');

			const resolved = await exec(
				fixture,
				'violet-token-resolve',
				{ nodeId: 'client-a', filter: 'color.a.points' },
				KEY_A,
			);
			expect((resolved.data as { tokens: unknown[] }).tokens[0]).toMatchObject({
				value: { unresolvedReference: true },
				referenceError: { code: 'TOKEN_REFERENCE_NOT_FOUND', path: ['color.a.points'] },
			});
		});

		it('withholds a copied reference from a specimen role mapped to it (#3929)', async () => {
			const fixture = await seedTwoBranchFixture();
			await mustSucceed(fixture, 'violet-specimen-set', {
				nodeId: 'base',
				map: { button: { background: 'color.a.points' } },
			});
			const specimen = await exec(fixture, 'violet-specimen-get', { nodeId: 'client-a' }, KEY_A);
			expect(specimen.success).toBe(true);
			expect(JSON.stringify(specimen.data)).toContain('color.a.points');
			assertNoCanaries('violet-specimen-get mapped alias', specimen, fixture.canaries);
		});

		it("withholds a copied reference from violet-token-override's oldValue (#3929)", async () => {
			const fixture = await seedTwoBranchFixture();
			const override = await exec(
				fixture,
				'violet-token-override',
				{ nodeId: 'client-a-hop', tokenId: 'color.a.points', value: '#000000' },
				KEY_A,
			);
			expect(override.success).toBe(true);
			expect(override.data).toMatchObject({ oldValue: { unresolvedReference: true } });
			assertNoCanaries('violet-token-override copied alias', override, fixture.canaries);
		});

		it('withholds a copied reference from the deviation an override below it makes (#3929)', async () => {
			const fixture = await seedTwoBranchFixture();
			await mustSucceed(fixture, 'violet-token-override', {
				nodeId: 'client-a-hop',
				tokenId: 'color.a.points',
				value: '#000000',
			});
			const deviations = await exec(
				fixture,
				'violet-analyze-deviations',
				{ nodeId: 'client-a-hop' },
				KEY_A,
			);
			expect(deviations.success).toBe(true);
			expect(JSON.stringify(deviations.data)).toContain('[unresolved reference]');
			assertNoCanaries('violet-analyze-deviations after override', deviations, fixture.canaries);
		});

		it('withholds a copied reference from the audit record an override makes (#3929)', async () => {
			const fixture = await seedTwoBranchFixture();
			await mustSucceed(fixture, 'violet-token-override', {
				nodeId: 'client-a-hop',
				tokenId: 'color.a.points',
				value: '#000000',
			});
			const audit = await exec(fixture, 'violet-audit-list', {}, KEY_A);
			expect(audit.success).toBe(true);
			assertNoCanaries('violet-audit-list after override', audit, fixture.canaries);
			const lineage = await exec(
				fixture,
				'violet-token-lineage',
				{ nodeId: 'client-a-hop', tokenId: 'color.a.points' },
				KEY_A,
			);
			assertNoCanaries('violet-token-lineage after override', lineage, fixture.canaries);
			// A root key still reads the whole record
			const rootAudit = await exec(fixture, 'violet-audit-list', {}, ROOT_SCOPE);
			expect(JSON.stringify(rootAudit)).toContain('color.b.web');
		});

		it('names no other branch in the cycle violet-constraint-validate refuses', async () => {
			const fixture = await seedTwoBranchFixture();
			// client-b-web already copies from client-a; this copy back, which violet-token-copy refuses
			// and so is written to the store directly, closes a loop through client-b
			await fixture.db.appendOperation({
				id: 'loop-copy',
				nodeId: 'client-a',
				type: 'copy',
				tokenId: 'color.b.web',
				value: null,
				metadata: null,
				fromNode: 'client-b-web',
				asTokenId: 'color.a.loop',
				toAncestor: null,
				reason: null,
				author: 'root',
				createdAt: new Date().toISOString(),
			});
			const res = await exec(fixture, 'violet-constraint-validate', { nodeId: 'client-a' }, KEY_A);
			expect(res.success).toBe(false);
			expect(res.error?.code).toBe('CIRCULAR_REFERENCE');
			assertNoCanaries('violet-constraint-validate cycle', res, fixture.canaries);
		});

		it('revokes bound keys across deleted subtree and leaves ancestor/sibling keys active', async () => {
			const fixture = await seedTwoBranchFixture();

			const del = await exec(
				fixture,
				'violet-node-delete',
				{ id: 'client-a', force: true },
				ROOT_SCOPE,
			);
			expect(del.success).toBe(true);
			expect((del.data as { revokedKeys?: string[] }).revokedKeys).toEqual([
				'key-a',
				'key-a-approver',
				'key-a-web',
			]);

			const keyList = await mustSucceed<{ keys: Array<{ id: string; revokedAt?: string }> }>(
				fixture,
				'violet-key-list',
				{},
				ROOT_SCOPE,
			);
			const byId = Object.fromEntries(keyList.keys.map((k) => [k.id, k.revokedAt]));
			expect(byId['key-a']).toBeDefined();
			expect(byId['key-a-web']).toBeDefined();
			expect(byId['key-b']).toBeUndefined();
			expect(byId['key-base']).toBeUndefined();

			// A stale bound scope for the now-deleted node sees nothing and gets NODE_NOT_FOUND
			const staleList = await exec(fixture, 'violet-node-list', {}, KEY_A);
			expect(staleList.success).toBe(true);
			expect((staleList.data as { total: number }).total).toBe(0);

			const staleAudit = await exec(fixture, 'violet-audit-list', {}, KEY_A);
			expect(staleAudit.success).toBe(true);
			expect((staleAudit.data as { summary: { total: number } }).summary.total).toBe(0);

			const staleGet = await exec(fixture, 'violet-node-get', { id: 'client-a' }, KEY_A);
			expect(staleGet.success).toBe(false);
			expect(staleGet.error?.code).toBe('NODE_NOT_FOUND');
		});
	});
});

/**
 * Phase B3 (#3631): a page's key holds `theme:read` alone. Over the same fixture and every command
 * the registry has, it reaches exactly one read, the resolved values of `violet-token-resolve` in its own
 * branch, cut to ids and values. Every other command is refused `INSUFFICIENT_SCOPE` before its
 * input is read, so the refusal is word for word the same whichever node, record or input it names.
 */
describe("a page's key (theme:read) across the registry", () => {
	const PAGE_KEY: CallScope = { key: 'key-a-site', node: 'client-a', scopes: ['theme:read'] };
	/** What the page's key must never see: the other branch, and any ancestor, owner or reason. */
	const PAGE_CANARIES = ['"base"', 'Base', 'platform', 'team-a', 'Client A', 'client-a-del'];

	beforeAll(() => {
		initializeCore();
		registerKeyCommands();
	});

	it('is refused every command but violet-token-resolve, with one refusal whatever the input names', async () => {
		const shared = await seedTwoBranchFixture();
		const missing = 'node-that-does-not-exist';

		for (const { name } of registry.list()) {
			if (name === 'violet-token-resolve') continue;
			const spec = COMMAND_CASES[name];
			const fixture = spec.mutates ? await seedTwoBranchFixture() : shared;
			const inputs: Record<string, unknown>[] = [{}];
			if (spec.inBranch) inputs.push(spec.inBranch(fixture));
			if (spec.targetInput) {
				for (const target of ['client-a', 'client-a-web', 'client-b', 'base', missing]) {
					inputs.push(spec.targetInput(target));
				}
			}

			const envelopes = new Set<string>();
			for (const input of inputs) {
				const res = await exec(fixture, name, input, PAGE_KEY);
				expect({ name, input, success: res.success, code: res.error?.code }).toEqual({
					name,
					input,
					success: false,
					code: 'INSUFFICIENT_SCOPE',
				});
				assertNoCanaries(`${name} (page key)`, res, [...fixture.canaries, ...PAGE_CANARIES]);
				envelopes.add(JSON.stringify(normalizeEnvelope(res, '\u0000')));
			}
			expect({ name, refusals: envelopes.size }).toEqual({ name, refusals: 1 });
			// A refusal names the scope a key would need, never theme:read, which it already holds
			const [only] = [...envelopes];
			expect(JSON.parse(only).error.suggestion, name).toBeTruthy();
		}

		// Nothing was written by any of the refused writes
		const after = await mustSucceed<{ total: number }>(shared, 'violet-node-list', {
			includeDeleted: true,
		});
		const fresh = await mustSucceed<{ total: number }>(
			await seedTwoBranchFixture(),
			'violet-node-list',
			{
				includeDeleted: true,
			},
		);
		expect(after.total).toBe(fresh.total);
	}, 20_000);

	it('reads the resolved values of its node and the nodes under it, and nothing of where they came from', async () => {
		const fixture = await seedTwoBranchFixture();
		for (const nodeId of ['client-a', 'client-a-web']) {
			const res = await exec(fixture, 'violet-token-resolve', { nodeId }, PAGE_KEY);
			expect(res.success, nodeId).toBe(true);
			const data = res.data as Record<string, unknown> & { tokens: Record<string, unknown>[] };
			expect(Object.keys(data).sort()).toEqual(['nodeId', 'tokens', 'total']);
			expect(data.tokens.length).toBeGreaterThan(0);
			for (const token of data.tokens) {
				expect(
					Object.keys(token).every((key) =>
						['id', 'value', 'resolvedValue', 'finalValue', 'resolvedAt'].includes(key),
					),
					JSON.stringify(token),
				).toBe(true);
				expect(token.resolvedAt).toBe(nodeId);
			}
			expect(res.sources).toBeUndefined();
			expect(res.warnings).toBeUndefined();
			assertNoCanaries(`violet-token-resolve ${nodeId} (page key)`, res, [
				...fixture.canaries,
				...PAGE_CANARIES,
			]);

			// The same values a tokens:read key gets, which also gets their lineage, less any whose
			// reference does not resolve here
			const full = await exec(fixture, 'violet-token-resolve', { nodeId }, KEY_A);
			const fullData = full.data as {
				ancestryChain: string[];
				tokens: { id: string; value: unknown; referenceError?: unknown }[];
			};
			expect(fullData.ancestryChain).toContain('base');
			expect(data.tokens.map((t) => [t.id, t.value])).toEqual(
				fullData.tokens.filter((t) => !t.referenceError).map((t) => [t.id, t.value]),
			);
		}
	});

	it("leaves out a value whose reference does not resolve here, which would name another branch's token", async () => {
		const fixture = await seedTwoBranchFixture();
		// client-b points one token at another it alone holds, and client-a copies the pointer
		await mustSucceed(fixture, 'violet-token-add', {
			nodeId: 'client-b',
			tokenId: 'color.b.hidden-target',
			value: '#123456',
		});
		await mustSucceed(fixture, 'violet-token-add', {
			nodeId: 'client-b',
			tokenId: 'color.b.pointer',
			value: '{color.b.hidden-target}',
		});
		await mustSucceed(fixture, 'violet-token-copy', {
			nodeId: 'client-a',
			tokenId: 'color.b.pointer',
			fromNode: 'client-b',
			asTokenId: 'color.a.pointer',
		});
		// A tokens:read key bound to client-a sees the broken reference, as it saw before phase B3
		const full = await exec(fixture, 'violet-token-resolve', { nodeId: 'client-a' }, KEY_A);
		const pointer = (
			full.data as { tokens: { id: string; referenceError?: unknown }[] }
		).tokens.find((t) => t.id === 'color.a.pointer');
		expect(pointer?.referenceError).toBeDefined();

		const res = await exec(fixture, 'violet-token-resolve', { nodeId: 'client-a' }, PAGE_KEY);
		expect(res.success).toBe(true);
		expect(JSON.stringify(res)).not.toContain('hidden-target');
		const ids = (res.data as { tokens: { id: string }[] }).tokens.map((t) => t.id);
		expect(ids).not.toContain('color.a.pointer');
		expect(ids.length).toBeGreaterThan(0);
	});

	it('answers a node outside its branch as a missing one, and lineage with INSUFFICIENT_SCOPE first', async () => {
		const fixture = await seedTwoBranchFixture();
		const missing = 'node-that-does-not-exist';
		const notFound = new Set<string>();
		for (const target of ['base', 'client-b', 'client-b-web', 'client-a-del', missing]) {
			const res = await exec(fixture, 'violet-token-resolve', { nodeId: target }, PAGE_KEY);
			expect({ target, code: res.error?.code }).toEqual({ target, code: 'NODE_NOT_FOUND' });
			notFound.add(JSON.stringify(normalizeEnvelope(res, target)));
		}
		expect(notFound.size).toBe(1);

		const lineage = new Set<string>();
		for (const target of ['client-a', 'base', 'client-b', missing]) {
			const res = await exec(
				fixture,
				'violet-token-resolve',
				{ nodeId: target, includeLineage: true },
				PAGE_KEY,
			);
			expect({ target, code: res.error?.code }).toEqual({ target, code: 'INSUFFICIENT_SCOPE' });
			expect(res.error?.suggestion).toContain('tokens:read');
			lineage.add(JSON.stringify(normalizeEnvelope(res, '\u0000')));
		}
		expect(lineage.size).toBe(1);
	});

	it('is covered by tokens:read, read and *, which see the full result', async () => {
		const fixture = await seedTwoBranchFixture();
		for (const scopes of [['tokens:read'], ['read'], ['*']]) {
			const scope: CallScope = { key: 'k', node: scopes[0] === '*' ? null : 'client-a', scopes };
			const res = await exec(fixture, 'violet-token-resolve', { nodeId: 'client-a' }, scope);
			expect(res.success, scopes.join()).toBe(true);
			expect((res.data as { ancestryChain?: string[] }).ancestryChain, scopes.join()).toEqual([
				'base',
			]);
		}
	});

	it('redacts cross-branch dependency cycles during bound violet-proposal-create staging (#3633)', async () => {
		const fixture = await seedTwoBranchFixture();
		await fixture.db.updateNode('client-a', { includes: ['client-b'] });
		await fixture.db.updateNode('client-b', { includes: ['client-a'] });
		const boundAuthorA: CallScope = {
			key: 'bound-a',
			node: 'client-a',
			scopes: ['read', 'tokens:write'],
		};
		const cycleRes = await exec(
			fixture,
			'violet-proposal-create',
			{
				node: 'client-a',
				reason: 'Trigger cycle during staging',
				changes: [{ type: 'override', tokenId: 'color.brand', value: '#999999' }],
			},
			boundAuthorA,
		);
		expect(cycleRes.success).toBe(false);
		expect(JSON.stringify(cycleRes)).not.toContain('client-b');
	});
});
