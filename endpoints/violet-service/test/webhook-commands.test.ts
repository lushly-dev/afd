/**
 * Webhook events for writes made by command (#3816): `POST /api/v1/command` delivers the same
 * events as the REST write routes, from the one hook both pass (`middleware/webhook-delivery.ts`).
 * The registry walk at the end fails when a command the registry marks as mutating would apply a
 * write without delivering, unless it is on the short exemption list below. Every key and URL here
 * is made up for the test run.
 */

import { generateKeyToken, registry } from '@lushly-dev/violet-afd/worker';
import type { AuditEvent, Webhook } from '@lushly-dev/violet-core/types';
import type { PinnedWebhookTransportRequest } from '@lushly-dev/violet-core/webhooks';
import type { Database } from '@lushly-dev/violet-core/worker';
import { createMemoryDatabase } from '@lushly-dev/violet-core/worker';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { commandRoutePolicy } from '../src/command-policy.js';
import { initializeApiCore } from '../src/core.js';
import { resetDatabase } from '../src/middleware/context.js';
import type { ApiKeyData, ApiKeyStore, Bindings } from '../src/types.js';
import { changeFromAuditEvent, journalTreeChanges } from '../src/webhooks.js';

beforeAll(() => {
	initializeApiCore();
});

const TOKENS = {
	root: generateKeyToken(),
	author: generateKeyToken(),
	reader: generateKeyToken(),
	betaAuthor: generateKeyToken(),
};

/** Each key's rate limit is set high: this file makes a few hundred requests in a minute. */
const KEY_DATA: Record<string, Omit<ApiKeyData, 'name' | 'createdAt'>> = {
	[TOKENS.root]: { id: 'root', scopes: ['*'], rateLimit: 10_000 },
	[TOKENS.author]: {
		id: 'author',
		scopes: ['nodes:write', 'tokens:write', 'tokens:read', 'analyze:read'],
		rateLimit: 10_000,
	},
	[TOKENS.reader]: { id: 'reader', scopes: ['read'], rateLimit: 10_000 },
	// Bound to division-beta: acts on that branch only (Phase B2)
	[TOKENS.betaAuthor]: {
		id: 'beta-author',
		scopes: ['nodes:write', 'tokens:write', 'tokens:read'],
		node: 'division-beta',
		rateLimit: 10_000,
	},
};

const KEYS: ApiKeyStore = {
	async getByToken(token) {
		const key = KEY_DATA[token];
		return key ? { name: key.id, createdAt: '2026-12-02T00:00:00.000Z', ...key } : null;
	},
};

interface Delivered {
	url: string;
	event: string;
	body: {
		type: string;
		data: Record<string, unknown>;
		affectedNodes: string[];
		changes?: Array<Record<string, unknown>>;
	};
}

const app = createApp();
let delivered: Delivered[] = [];

const transportMock = vi.fn(async (req: PinnedWebhookTransportRequest) => {
	delivered.push({
		url: req.url.toString(),
		event: req.headers['X-Violet-Event'] ?? '',
		body: JSON.parse(req.body),
	});
	return { status: 200, redirected: false };
});

const ENV: Bindings = {
	ENVIRONMENT: 'production',
	USE_MEMORY_DATABASE: true,
	API_KEYS: KEYS,
	WEBHOOK_TRANSPORT: transportMock,
	WEBHOOK_LOOKUP: async () => [{ address: '93.184.216.34', family: 4 }],
};

async function request(
	method: string,
	path: string,
	body: unknown,
	token: string = TOKENS.author,
): Promise<Response> {
	return app.request(
		path,
		{
			method,
			headers: { 'Content-Type': 'application/json', 'X-API-Key': token },
			body: body === undefined ? undefined : JSON.stringify(body),
		},
		ENV,
	);
}

async function runCommand(
	command: string,
	input: Record<string, unknown>,
	token: string = TOKENS.author,
): Promise<{ status: number; body: { success: boolean; error?: { code: string } } }> {
	const res = await request('POST', '/api/v1/command', { command, input }, token);
	return { status: res.status, body: await res.json() };
}

/** The in-memory store the app runs on (a shared singleton opened by the first request). */
async function appDb(): Promise<Database> {
	const { Hono } = await import('hono');
	const { createContext, getDb } = await import('../src/middleware/context.js');
	let captured: Database | undefined;
	const probe = new Hono<{ Bindings: Bindings }>();
	probe.use('*', createContext);
	probe.get('/probe', (c) => {
		captured = getDb(c);
		return c.text('ok');
	});
	await probe.request('/probe', {}, ENV);
	if (!captured) throw new Error('Failed to obtain in-memory database');
	return captured;
}

function webhook(id: string, events: Webhook['events'], nodeFilter?: string): Webhook {
	return {
		id,
		url: `https://${id.replace(/_/g, '-')}.example.com/hook`,
		secret: `secret-${id}`,
		events,
		...(nodeFilter ? { nodeFilter } : {}),
		active: true,
		createdAt: '2026-12-02T00:00:00.000Z',
		updatedAt: '2026-12-02T00:00:00.000Z',
	};
}

const TOKEN_EVENTS: Webhook['events'] = ['token.added', 'token.updated', 'token.removed'];
const ALL_TREE_EVENTS: Webhook['events'] = [
	'node.created',
	'node.updated',
	'node.deleted',
	...TOKEN_EVENTS,
];

/**
 * foundation -> division-alpha -> aurora-web
 *            -> division-beta  -> borealis-web
 * Ids that do not follow their parents', so an id-prefix match would miss every descendant.
 */
async function seedTree(): Promise<void> {
	for (const node of [
		{ name: 'foundation', type: 'root' },
		{ name: 'division-alpha', type: 'product', parentId: 'foundation' },
		{ name: 'aurora-web', type: 'theme', parentId: 'division-alpha' },
		{ name: 'division-beta', type: 'product', parentId: 'foundation' },
		{ name: 'borealis-web', type: 'theme', parentId: 'division-beta' },
	]) {
		expect((await runCommand('violet-node-create', node)).body.success).toBe(true);
	}
	expect(
		(
			await runCommand('violet-token-add', {
				nodeId: 'foundation',
				tokenId: 'color.brand',
				value: '#111111',
			})
		).body.success,
	).toBe(true);
}

let db: Database;

beforeEach(async () => {
	await resetDatabase();
	db = await appDb();
	delivered = [];
	transportMock.mockClear();
});

afterEach(async () => {
	await resetDatabase();
});

describe('webhook events for writes made through the command route', () => {
	it('delivers to a webhook registered for a descendant and to none registered for a sibling', async () => {
		await seedTree();
		await db.createWebhook(webhook('wh_aurora', TOKEN_EVENTS, 'aurora-web'));
		await db.createWebhook(webhook('wh_beta', TOKEN_EVENTS, 'division-beta'));
		await db.createWebhook(webhook('wh_borealis', TOKEN_EVENTS, 'borealis-web'));
		await db.createWebhook(webhook('wh_foundation', ['token.updated'], 'foundation'));
		delivered = [];

		const overridden = await runCommand('violet-token-override', {
			nodeId: 'division-alpha',
			tokenId: 'color.brand',
			value: '#222222',
		});
		expect(overridden.body.success).toBe(true);

		expect(delivered.map((d) => d.url)).toEqual(['https://wh-aurora.example.com/hook']);
		const [event] = delivered;
		expect(event?.event).toBe('token.updated');
		expect(event?.body.data).toEqual({
			nodeId: 'division-alpha',
			tokenId: 'color.brand',
			oldValue: '#111111',
			newValue: '#222222',
		});
		// Scoped to wh_aurora's own branch, never naming nodes outside it
		expect(event?.body.affectedNodes).toEqual(['aurora-web']);
		expect(await db.listDeliveries({ webhookId: 'wh_aurora' })).toHaveLength(1);
		for (const id of ['wh_beta', 'wh_borealis', 'wh_foundation']) {
			expect(await db.listDeliveries({ webhookId: id })).toHaveLength(0);
		}
	});

	it("never tells a branch's webhook about another branch's node ids or values", async () => {
		await seedTree();
		await db.createWebhook(webhook('wh_aurora', TOKEN_EVENTS, 'aurora-web'));
		await db.createWebhook(webhook('wh_beta', TOKEN_EVENTS, 'division-beta'));
		delivered = [];

		// A change at the shared root reaches both branches, each told only of its own nodes
		expect(
			(
				await runCommand('violet-token-override', {
					nodeId: 'foundation',
					tokenId: 'color.brand',
					value: '#333333',
				})
			).body.success,
		).toBe(true);
		const byUrl = Object.fromEntries(delivered.map((d) => [d.url, d.body]));
		expect(byUrl['https://wh-aurora.example.com/hook']?.affectedNodes).toEqual(['aurora-web']);
		expect(byUrl['https://wh-beta.example.com/hook']?.affectedNodes).toEqual([
			'borealis-web',
			'division-beta',
		]);

		// A change on one branch carries its value to that branch alone
		delivered = [];
		expect(
			(
				await runCommand('violet-token-override', {
					nodeId: 'division-beta',
					tokenId: 'color.brand',
					value: '#BEBEBE',
				})
			).body.success,
		).toBe(true);
		expect(delivered.map((d) => d.url)).toEqual(['https://wh-beta.example.com/hook']);
		expect(JSON.stringify(delivered)).not.toContain('aurora');
	});

	it('delivers one event per webhook and event type for a bulk write, listing every change in reach', async () => {
		await seedTree();
		await db.createWebhook(webhook('wh_all', ['node.created', 'token.added']));
		await db.createWebhook(webhook('wh_alpha', ['token.added'], 'division-alpha'));
		delivered = [];

		// import.tree creates nodes and imports their tokens by calling other commands' handlers
		const imported = await runCommand('violet-import-tree', {
			files: [
				{
					name: 'kit.tokens.json',
					content: JSON.stringify({
						color: {
							accent: { $type: 'color', $value: '#0B6E4F' },
							text: { $type: 'color', $value: '#F4F4F5' },
						},
					}),
				},
				{
					name: 'kit-dark.tokens.json',
					content: JSON.stringify({
						$extensions: { 'dev.lushly.violet': { parent: 'kit', type: 'theme' } },
						color: { surface: { $type: 'color', $value: '#101014' } },
					}),
				},
			],
		});
		expect(imported.body.success, JSON.stringify(imported.body.error)).toBe(true);

		const all = delivered.filter((d) => d.url === 'https://wh-all.example.com/hook');
		expect(all.map((d) => d.event)).toEqual(['node.created', 'token.added']);
		const created = all[0]?.body;
		expect(created?.changes?.map((change) => (change.node as { id: string }).id)).toEqual([
			'kit',
			'kit-dark',
		]);
		const added = all[1]?.body;
		expect(added?.changes?.map((change) => `${change.nodeId}:${change.tokenId}`)).toEqual([
			'kit:color.accent',
			'kit:color.text',
			'kit-dark:color.surface',
		]);
		expect(added?.data).toEqual(added?.changes?.[0]);
		expect(added?.affectedNodes).toEqual(['kit', 'kit-dark']);

		// A new tree outside division-alpha reaches no webhook registered there
		expect(delivered.filter((d) => d.url === 'https://wh-alpha.example.com/hook')).toEqual([]);
		expect(await db.listDeliveries({ webhookId: 'wh_all' })).toHaveLength(2);
	});

	it("gives a branch's webhook only the part of a bulk write that reaches its branch", async () => {
		await db.createWebhook(webhook('wh_all', ['token.added']));
		await db.createWebhook(webhook('wh_dark', ['node.created', 'token.added'], 'kit-dark'));
		delivered = [];

		const theme = (name: string, color: Record<string, unknown>) => ({
			name: `${name}.tokens.json`,
			content: JSON.stringify({
				$extensions: { 'dev.lushly.violet': { parent: 'kit', type: 'theme' } },
				color,
			}),
		});
		const imported = await runCommand('violet-import-tree', {
			files: [
				{
					name: 'kit.tokens.json',
					content: JSON.stringify({ color: { accent: { $type: 'color', $value: '#0B6E4F' } } }),
				},
				theme('kit-dark', { surface: { $type: 'color', $value: '#101014' } }),
				theme('kit-light', { surface: { $type: 'color', $value: '#FAFAFA' } }),
			],
		});
		expect(imported.body.success, JSON.stringify(imported.body.error)).toBe(true);

		const dark = delivered.filter((d) => d.url === 'https://wh-dark.example.com/hook');
		expect(dark.map((d) => d.event)).toEqual(['node.created', 'token.added']);
		const added = dark[1]?.body;
		expect(added?.changes?.map((change) => `${change.nodeId}:${change.tokenId}`)).toEqual([
			'kit:color.accent',
			'kit-dark:color.surface',
		]);
		for (const event of dark) expect(event.body.affectedNodes).toEqual(['kit-dark']);
		// Not the sibling theme's id, nor its value
		expect(JSON.stringify(dark)).not.toContain('kit-light');
		expect(JSON.stringify(dark)).not.toContain('#FAFAFA');

		// The unfiltered webhook hears of all of it, in an event of its own
		const all = delivered.find((d) => d.url === 'https://wh-all.example.com/hook');
		expect(all?.body.changes).toHaveLength(3);
		const ids = delivered.map((d) => (d.body as { id?: string }).id);
		expect(new Set(ids).size).toBe(ids.length);
	});

	it("never carries another branch's token values over a copy edge for tokens it does not copy", async () => {
		await seedTree();
		// aurora-web borrows one token from the other branch
		expect(
			(
				await runCommand('violet-token-copy', {
					nodeId: 'aurora-web',
					tokenId: 'color.brand',
					fromNode: 'division-beta',
					asTokenId: 'color.borrowed',
				})
			).body.success,
		).toBe(true);
		await db.createWebhook(webhook('wh_aurora', TOKEN_EVENTS, 'aurora-web'));
		delivered = [];

		const imported = await runCommand('violet-import-json', {
			targetNode: 'division-beta',
			content: JSON.stringify({
				secret: {
					a: { $type: 'color', $value: '#ABABAB' },
					b: { $type: 'color', $value: '#CDCDCD' },
				},
			}),
		});
		expect(imported.body.success, JSON.stringify(imported.body.error)).toBe(true);
		expect(delivered).toEqual([]);

		// The token it copies does reach it, under the id it copies it as
		expect(
			(
				await runCommand('violet-token-override', {
					nodeId: 'division-beta',
					tokenId: 'color.brand',
					value: '#0A0A0A',
				})
			).body.success,
		).toBe(true);
		expect(delivered.map((d) => d.url)).toEqual(['https://wh-aurora.example.com/hook']);
		expect(delivered[0]?.body.affectedNodes).toEqual(['aurora-web']);
	});

	it("tells a copier's webhook when the node it copies from changes what it includes, and not of its other fields", async () => {
		await seedTree();
		expect(
			(await runCommand('violet-node-create', { name: 'palette', type: 'root' })).body.success,
		).toBe(true);
		expect(
			(
				await runCommand('violet-token-copy', {
					nodeId: 'aurora-web',
					tokenId: 'color.brand',
					fromNode: 'division-beta',
					asTokenId: 'color.borrowed',
				})
			).body.success,
		).toBe(true);
		await db.createWebhook(webhook('wh_aurora', ['node.updated'], 'aurora-web'));
		delivered = [];

		const deprecated = await runCommand('violet-node-update', {
			id: 'division-beta',
			updates: { status: 'deprecated' },
		});
		expect(deprecated.body.success).toBe(true);
		expect(delivered).toEqual([]);

		// A webhook on the updated node's own branch is told the whole change
		await db.createWebhook(webhook('wh_beta', ['node.updated'], 'division-beta'));
		const included = await runCommand('violet-node-update', {
			id: 'division-beta',
			updates: { includes: ['palette'], name: 'Beta Private', tags: ['confidential'] },
		});
		expect(included.body.success, JSON.stringify(included.body.error)).toBe(true);
		expect(delivered.map((d) => d.url).sort()).toEqual([
			'https://wh-aurora.example.com/hook',
			'https://wh-beta.example.com/hook',
		]);
		const beta = delivered.find((d) => d.url === 'https://wh-beta.example.com/hook');
		expect(beta?.body.data).toMatchObject({
			nodeId: 'division-beta',
			changes: { name: { new: 'Beta Private' } },
		});
		const event = delivered.find((d) => d.url === 'https://wh-aurora.example.com/hook');
		expect(event?.body.affectedNodes).toEqual(['aurora-web']);
		// division-beta is outside what a webhook on aurora-web sees (its subtree and ancestors), so
		// it is told only that something it reads from changed (Phase B2's rule)
		expect(event?.body.data).toEqual({ nodeId: 'aurora-web', sourceOutsideScope: true });
		for (const secret of ['division-beta', 'palette', 'Beta Private', 'confidential']) {
			expect(JSON.stringify(event)).not.toContain(secret);
		}
	});

	it('sends token.updated when token.remove takes away an add that another node still supplies', async () => {
		await seedTree();
		expect(
			(
				await runCommand('violet-token-add', {
					nodeId: 'aurora-web',
					tokenId: 'color.extra',
					value: '#1',
				})
			).body.success,
		).toBe(true);
		// An ancestor adds the same token later, so the node keeps it without its own add
		expect(
			(
				await runCommand('violet-token-add', {
					nodeId: 'foundation',
					tokenId: 'color.extra',
					value: '#2',
				})
			).body.success,
		).toBe(true);
		await db.createWebhook(webhook('wh_aurora', TOKEN_EVENTS, 'aurora-web'));
		delivered = [];

		const removed = await runCommand('violet-token-remove', {
			nodeId: 'aurora-web',
			tokenId: 'color.extra',
		});
		expect(removed.body.success, JSON.stringify(removed.body.error)).toBe(true);
		expect(delivered.map((d) => [d.event, d.body.data])).toEqual([
			[
				'token.updated',
				{
					nodeId: 'aurora-web',
					tokenId: 'color.extra',
					oldValue: '#1',
					newValue: { removed: 'add' },
				},
			],
		]);
	});

	it('sends token.removed when token.remove takes away a copy that was the only source of the token', async () => {
		await seedTree();
		expect(
			(
				await runCommand('violet-token-copy', {
					nodeId: 'aurora-web',
					tokenId: 'color.brand',
					fromNode: 'foundation',
					asTokenId: 'color.borrowed',
				})
			).body.success,
		).toBe(true);
		expect(
			(
				await runCommand('violet-token-override', {
					nodeId: 'aurora-web',
					tokenId: 'color.brand',
					value: '#777777',
				})
			).body.success,
		).toBe(true);
		await db.createWebhook(webhook('wh_aurora', TOKEN_EVENTS, 'aurora-web'));
		delivered = [];

		// The copy brought in a token the node has from nowhere else: removing it takes the token away
		const removedCopy = await runCommand('violet-token-remove', {
			nodeId: 'aurora-web',
			tokenId: 'color.borrowed',
		});
		expect(removedCopy.body.success, JSON.stringify(removedCopy.body.error)).toBe(true);
		expect(delivered.map((d) => [d.event, d.body.data])).toEqual([
			['token.removed', { nodeId: 'aurora-web', tokenId: 'color.borrowed' }],
		]);

		// Removing an override returns the token to its inherited value: an update
		delivered = [];
		const removedOverride = await runCommand('violet-token-remove', {
			nodeId: 'aurora-web',
			tokenId: 'color.brand',
		});
		expect(removedOverride.body.success, JSON.stringify(removedOverride.body.error)).toBe(true);
		expect(delivered.map((d) => d.event)).toEqual(['token.updated']);
		expect(delivered[0]?.body.data).toMatchObject({
			nodeId: 'aurora-web',
			tokenId: 'color.brand',
			oldValue: '#777777',
		});
	});

	it('delivers each REST and command write exactly once', async () => {
		await seedTree();
		await db.createWebhook(webhook('wh_all', ALL_TREE_EVENTS));
		delivered = [];

		const rest = await request('PUT', '/api/v1/nodes/division-alpha/tokens/color.brand', {
			value: '#444444',
		});
		expect(rest.status).toBe(200);
		expect(delivered.map((d) => d.event)).toEqual(['token.updated']);

		delivered = [];
		expect(
			(
				await runCommand('violet-token-override', {
					nodeId: 'division-beta',
					tokenId: 'color.brand',
					value: '#555555',
				})
			).body.success,
		).toBe(true);
		expect(delivered.map((d) => d.event)).toEqual(['token.updated']);

		delivered = [];
		expect((await request('DELETE', '/api/v1/nodes/borealis-web', undefined)).status).toBe(200);
		expect(delivered.map((d) => d.event)).toEqual(['node.deleted']);
		expect(await db.listDeliveries({ webhookId: 'wh_all' })).toHaveLength(3);
	});

	it('delivers node.deleted by command to webhooks under the removed node, captured before removal', async () => {
		await seedTree();
		await db.createWebhook(webhook('wh_aurora', ['node.deleted'], 'aurora-web'));
		await db.createWebhook(webhook('wh_beta', ['node.deleted'], 'division-beta'));
		delivered = [];

		const deleted = await runCommand('violet-node-delete', { id: 'division-alpha', force: true });
		expect(deleted.body.success).toBe(true);
		expect(delivered.map((d) => d.url)).toEqual(['https://wh-aurora.example.com/hook']);
		expect(delivered[0]?.body.data).toEqual({ nodeId: 'division-alpha' });
		expect(delivered[0]?.body.affectedNodes).toEqual(['aurora-web']);
	});

	it('delivers nothing for a dry run, a refusal, an invalid input, a failure or a no-op', async () => {
		await seedTree();
		await db.createWebhook(webhook('wh_all', ALL_TREE_EVENTS));
		delivered = [];

		const dryRun = await runCommand('violet-import-json', {
			targetNode: 'foundation',
			content: JSON.stringify({ color: { dry: { $type: 'color', $value: '#123456' } } }),
			dryRun: true,
		});
		expect(dryRun.body.success).toBe(true);

		const noScope = await runCommand(
			'violet-token-override',
			{ nodeId: 'foundation', tokenId: 'color.brand', value: '#000000' },
			TOKENS.reader,
		);
		expect(noScope.body.error?.code).toBe('INSUFFICIENT_SCOPE');

		const refused = await runCommand('violet-webhook-register', {
			url: 'https://elsewhere.example.com/hook',
			events: ['token.updated'],
		});
		expect(refused.body.error?.code).toBe('COMMAND_NOT_ALLOWED');

		const invalid = await runCommand('violet-token-override', { nodeId: 'foundation' });
		expect(invalid.body.error?.code).toBe('VALIDATION_ERROR');

		const missing = await runCommand('violet-token-override', {
			nodeId: 'no-such-node',
			tokenId: 'color.brand',
			value: '#000000',
		});
		expect(missing.body.success).toBe(false);

		const noOp = await runCommand('violet-node-update', {
			id: 'foundation',
			updates: { status: 'active' },
		});
		expect(noOp.body.success).toBe(true);

		const read = await runCommand('violet-token-resolve', { nodeId: 'aurora-web' });
		expect(read.body.success).toBe(true);

		expect(delivered).toEqual([]);
		expect(await db.listDeliveries({ webhookId: 'wh_all' })).toHaveLength(0);
	});
});

describe('writes by a key bound to a node', () => {
	it('delivers nothing for a write the key is refused outside its branch, by command or by route', async () => {
		await seedTree();
		await db.createWebhook(webhook('wh_all', ALL_TREE_EVENTS));
		await db.createWebhook(webhook('wh_aurora', ALL_TREE_EVENTS, 'aurora-web'));
		delivered = [];

		const byCommand = await runCommand(
			'violet-token-add',
			{ nodeId: 'aurora-web', tokenId: 'color.intruder', value: '#666666' },
			TOKENS.betaAuthor,
		);
		expect(byCommand.body.success).toBe(false);
		expect(byCommand.body.error?.code).toBe('NODE_NOT_FOUND');

		const byRoute = await request(
			'POST',
			'/api/v1/nodes/aurora-web/tokens',
			{ token: 'color.intruder', value: '#666666' },
			TOKENS.betaAuthor,
		);
		expect(byRoute.status).toBe(404);
		expect(JSON.stringify(await byRoute.json())).toContain('NODE_NOT_FOUND');

		const updated = await runCommand(
			'violet-node-update',
			{ id: 'division-alpha', updates: { includes: ['division-beta'] } },
			TOKENS.betaAuthor,
		);
		expect(updated.body.success).toBe(false);
		expect(updated.body.error?.code).toBe('NODE_NOT_FOUND');

		expect(delivered).toEqual([]);
		expect(await db.listDeliveries({ webhookId: 'wh_all' })).toHaveLength(0);
	});

	it("tells another branch's copier of a bound key's write only that its source changed", async () => {
		await seedTree();
		expect(
			(
				await runCommand('violet-token-add', {
					nodeId: 'division-beta',
					tokenId: 'color.beta',
					value: '#123456',
				})
			).body.success,
		).toBe(true);
		expect(
			(
				await runCommand('violet-token-copy', {
					nodeId: 'aurora-web',
					tokenId: 'color.beta',
					fromNode: 'division-beta',
					asTokenId: 'color.borrowed',
				})
			).body.success,
		).toBe(true);
		await db.createWebhook(webhook('wh_aurora', TOKEN_EVENTS, 'aurora-web'));
		await db.createWebhook(webhook('wh_beta', TOKEN_EVENTS, 'division-beta'));
		await db.createWebhook(webhook('wh_borealis', TOKEN_EVENTS, 'borealis-web'));
		delivered = [];

		const overridden = await runCommand(
			'violet-token-override',
			{ nodeId: 'division-beta', tokenId: 'color.beta', value: '#beef00' },
			TOKENS.betaAuthor,
		);
		expect(overridden.body.success, JSON.stringify(overridden.body.error)).toBe(true);

		const byUrl = Object.fromEntries(delivered.map((d) => [d.url, d.body]));
		expect(Object.keys(byUrl).sort()).toEqual([
			'https://wh-aurora.example.com/hook',
			'https://wh-beta.example.com/hook',
			'https://wh-borealis.example.com/hook',
		]);
		// Its own branch sees the change
		expect(byUrl['https://wh-beta.example.com/hook']?.data).toMatchObject({
			nodeId: 'division-beta',
			tokenId: 'color.beta',
		});
		expect(byUrl['https://wh-borealis.example.com/hook']?.affectedNodes).toEqual(['borealis-web']);
		// The copier on the other branch learns nothing of division-beta
		const aurora = byUrl['https://wh-aurora.example.com/hook'];
		expect(aurora?.affectedNodes).toEqual(['aurora-web']);
		expect(aurora?.data).toEqual({ nodeId: 'aurora-web', sourceOutsideScope: true });
		for (const secret of ['division-beta', 'color.beta', '#beef00', 'borealis']) {
			expect(JSON.stringify(aurora)).not.toContain(secret);
		}
		expect(delivered).toHaveLength(3);
	});
});

describe('the change journal', () => {
	function audit(eventType: AuditEvent['eventType']): AuditEvent {
		return {
			id: `aud_${eventType}`,
			timestamp: '2026-12-02T00:00:00.000Z',
			eventType,
			actor: 'test',
			targetNode: 'n1',
			targetToken: 'color.x',
			oldValue: null,
			newValue: JSON.stringify({ value: '#fff' }),
			metadata: null,
		};
	}

	it('keeps what a transaction commits and drops what one rolls back', async () => {
		const journal = journalTreeChanges(createMemoryDatabase());

		await journal.db.transaction(async () => {
			await journal.db.addAuditEvent(audit('token_created'));
		});
		await expect(
			journal.db.transaction(async () => {
				await journal.db.addAuditEvent(audit('token_deleted'));
				throw new Error('rolled back');
			}),
		).rejects.toThrow('rolled back');

		expect(journal.changes().map((change) => change.eventType)).toEqual(['token.added']);
	});

	it('names no tree change for records that are not one', () => {
		for (const type of ['constraint_set', 'specimen_map_updated', 'webhook_registered'] as const) {
			expect(changeFromAuditEvent(audit(type))).toBeUndefined();
		}
	});
});

/**
 * Mutating commands whose writes are not changes to the token tree, so no webhook event type
 * stands for them. A command named here delivers nothing; one not named here must deliver.
 */
const NO_TREE_CHANGE: Record<string, string> = {
	'violet-analyze-snapshot':
		'records a rule-check snapshot, the history of checks, not a token value',
	'violet-constraint-set':
		'sets rules on token values; no webhook event type stands for a rule change',
	'violet-specimen-set': "maps component roles to tokens; it changes no token's value",
	'violet-key-create': 'adds an API key to the key store, not the tree',
	'violet-key-revoke': 'revokes an API key in the key store, not the tree',
	'violet-proposal-create': 'stages a proposal for review without writing to the token tree',
	'violet-proposal-decline': 'closes a proposal without writing to the token tree',
	'violet-proposal-revert': 'stages a revert proposal for review without writing to the token tree',
};

type WriteInput = Record<string, unknown> | (() => Promise<Record<string, unknown>>);

/** An input for each mutating command that applies a write to the tree `seedTree` builds. */
const WRITES: Record<string, WriteInput> = {
	'violet-node-create': { name: 'gamma', type: 'product', parentId: 'foundation' },
	'violet-node-update': { id: 'division-alpha', updates: { status: 'deprecated' } },
	'violet-node-delete': { id: 'borealis-web' },
	'violet-token-add': { nodeId: 'foundation', tokenId: 'color.new', value: '#123456' },
	'violet-token-override': { nodeId: 'aurora-web', tokenId: 'color.brand', value: '#654321' },
	'violet-token-subtract': { nodeId: 'aurora-web', tokenId: 'color.brand' },
	'violet-token-reset': { nodeId: 'aurora-web', tokenId: 'color.brand' },
	'violet-token-copy': {
		nodeId: 'division-beta',
		tokenId: 'color.brand',
		fromNode: 'foundation',
		asTokenId: 'color.copied',
	},
	'violet-token-remove': { nodeId: 'foundation', tokenId: 'color.brand', force: true },
	'violet-import-json': {
		targetNode: 'division-beta',
		content: JSON.stringify({ color: { imported: { $type: 'color', $value: '#ABCDEF' } } }),
	},
	'violet-import-tree': {
		files: [
			{
				name: 'walk.tokens.json',
				content: JSON.stringify({ color: { walk: { $type: 'color', $value: '#0F0F0F' } } }),
			},
		],
	},
	'violet-proposal-apply': async () => {
		const created = await runCommand(
			'violet-proposal-create',
			{
				node: 'foundation',
				reason: 'Webhook walk proposal',
				changes: [{ type: 'override', tokenId: 'color.brand', value: '#424242' }],
			},
			TOKENS.author,
		);
		expect(created.body.success, JSON.stringify(created.body.error)).toBe(true);
		const id = (created.body as { data?: { id?: string } }).data?.id;
		expect(id).toBeTypeOf('string');
		return { id };
	},
};

describe('the registry walk: every mutating command delivers', () => {
	it('every command the service registers says whether it mutates', () => {
		const undeclared = registry
			.list()
			.filter((cmd) => cmd.mutation === undefined)
			.map((cmd) => cmd.name);
		expect(undeclared, 'set `mutation` on each command definition').toEqual([]);
	});

	it('names only mutating commands the registry has, and none twice', () => {
		for (const name of [...Object.keys(NO_TREE_CHANGE), ...Object.keys(WRITES)]) {
			expect(registry.get(name)?.mutation, name).toBe(true);
		}
		expect(Object.keys(WRITES).filter((name) => name in NO_TREE_CHANGE)).toEqual([]);
	});

	it('gives each mutating command a write that proves it delivers, or a reason it does not', () => {
		const unproven = registry
			.list()
			.filter((cmd) => cmd.mutation !== false)
			.map((cmd) => cmd.name)
			.filter((name) => !(name in WRITES) && !(name in NO_TREE_CHANGE));
		expect(
			unproven,
			'add an input to WRITES that applies a write, or a reason to NO_TREE_CHANGE',
		).toEqual([]);
	});

	it.each(Object.keys(WRITES))(
		'%s delivers when it applies a write through the command route',
		async (name) => {
			const policy = commandRoutePolicy(name);
			expect(policy && !('refused' in policy), `${name} runs on the command route`).toBe(true);

			await seedTree();
			await db.createWebhook(webhook('wh_all', ALL_TREE_EVENTS));
			delivered = [];

			const entry = WRITES[name];
			const input =
				typeof entry === 'function' ? await entry() : (entry as Record<string, unknown>);
			delivered = [];
			const result = await runCommand(name, input, TOKENS.root);
			expect(result.body.success, JSON.stringify(result.body.error)).toBe(true);
			expect(delivered.length, `${name} applied a write and delivered nothing`).toBeGreaterThan(0);
			expect(await db.listDeliveries({ webhookId: 'wh_all' })).toHaveLength(delivered.length);
		},
	);
});
