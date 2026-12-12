/**
 * The command route (`POST /api/v1/command`, phase A3, #3715): any violet-afd command by name,
 * under the caller's API key, the scopes `src/command-policy.ts` gives it, the rate limit, and the
 * call scope the registry checks. Jobs 3 (load a tree through the instance) and 10 (see a change's
 * effect before it applies) of the hosted plan, and the refusals around them. Every key here is
 * made up for the test run.
 */

import {
	type CommandContext,
	createMemoryKeyStore,
	generateKeyToken,
	registry,
} from '@lushly-dev/violet-afd/worker';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { commandRoutePolicy } from '../src/command-policy.js';
import { initializeApiCore } from '../src/core.js';
import { resetDatabase } from '../src/middleware/context.js';
import { resetRateLimit } from '../src/middleware/rate-limit.js';
import { COMMAND_BODY_LIMIT_BYTES } from '../src/routes/command.js';
import type { ApiKeyData, ApiKeyStore, Bindings } from '../src/types.js';

beforeAll(() => {
	initializeApiCore();
});

afterEach(async () => {
	vi.restoreAllMocks();
	await resetDatabase();
});

/** A key store holding these keys, each under its own token. */
function keys(entries: Record<string, Omit<ApiKeyData, 'name' | 'createdAt'>>): ApiKeyStore {
	return {
		async getByToken(token) {
			const key = entries[token];
			return key ? { name: key.id, createdAt: '2026-12-01T00:00:00.000Z', ...key } : null;
		},
	};
}

const TOKENS = {
	root: generateKeyToken(),
	author: generateKeyToken(),
	reader: generateKeyToken(),
	tokensOnly: generateKeyToken(),
	bound: generateKeyToken(),
	limited: generateKeyToken(),
	snapshotWriter: generateKeyToken(),
};

const KEYS = keys({
	[TOKENS.root]: { id: 'root', scopes: ['*'] },
	[TOKENS.author]: {
		id: 'author',
		scopes: ['nodes:write', 'tokens:write', 'tokens:read', 'analyze:read', 'audit:read'],
	},
	[TOKENS.reader]: { id: 'reader', scopes: ['read'] },
	[TOKENS.tokensOnly]: { id: 'tokens-only', scopes: ['tokens:write'] },
	[TOKENS.bound]: { id: 'client-a-build', scopes: ['read'], node: 'client-a' },
	[TOKENS.limited]: { id: 'limited', scopes: ['read'], rateLimit: 1 },
	[TOKENS.snapshotWriter]: { id: 'snapshot-writer', scopes: ['analyze:write'] },
});

const PRODUCTION: Bindings = {
	ENVIRONMENT: 'production',
	USE_MEMORY_DATABASE: true,
	API_KEYS: KEYS,
};

const app = createApp();

/** The parts of a command route answer these tests read. */
interface CommandAnswer {
	success: boolean;
	data?: { nodes?: Array<{ id: string }> } & Record<string, unknown>;
	error?: { code: string; suggestion?: string; details?: { scopes?: string[] } };
	meta?: { requestId: string };
}

async function call(
	token: string | undefined,
	body: unknown,
	env: Bindings = PRODUCTION,
): Promise<{ status: number; headers: Headers; body: CommandAnswer }> {
	const res = await app.request(
		'/api/v1/command',
		{
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				...(token ? { 'X-API-Key': token } : {}),
			},
			body: typeof body === 'string' ? body : JSON.stringify(body),
		},
		env,
	);
	return { status: res.status, headers: res.headers, body: (await res.json()) as CommandAnswer };
}

const TREE = {
	files: [
		{
			name: 'brand.tokens.json',
			content: JSON.stringify({
				color: {
					surface: { $type: 'color', $value: '#FFFFFF' },
					brand: { $type: 'color', $value: '#5B2EE5' },
				},
			}),
		},
		{
			name: 'brand-dark.tokens.json',
			content: JSON.stringify({
				$extensions: { 'dev.lushly.violet': { parent: 'brand', type: 'theme' } },
				color: { surface: { $type: 'color', $value: '#101014' } },
			}),
		},
	],
};

describe('POST /api/v1/command', () => {
	it('imports a tree, previews a change, overrides a token and reads it back (jobs 3 and 10)', async () => {
		const imported = await call(TOKENS.author, { command: 'violet-import-tree', input: TREE });
		expect(imported.status).toBe(200);
		expect(imported.body).toMatchObject({ success: true, meta: { requestId: expect.any(String) } });
		expect(imported.body.data?.nodes?.map((node: { id: string }) => node.id)).toEqual([
			'brand',
			'brand-dark',
		]);

		const preview = await call(TOKENS.author, {
			command: 'violet-change-impact',
			input: {
				nodeId: 'brand',
				changes: [{ type: 'override', tokenId: 'color.brand', value: '#000000' }],
			},
		});
		expect(preview.status).toBe(200);
		expect(preview.body.success).toBe(true);

		const override = await call(TOKENS.author, {
			command: 'violet-token-override',
			input: { nodeId: 'brand-dark', tokenId: 'color.brand', value: '#7C5CFF' },
		});
		expect(override.status).toBe(200);
		expect(override.body.data).toMatchObject({ nodeId: 'brand-dark', newValue: '#7C5CFF' });

		const resolved = await call(TOKENS.reader, {
			command: 'violet-token-resolve',
			input: { nodeId: 'brand-dark' },
		});
		expect(resolved.status).toBe(200);
		expect(JSON.stringify(resolved.body.data)).toContain('#7C5CFF');

		// Every write is in the audit log under the key that made it, the import's tokens included
		const audited = async (nodeId: string) => {
			const audit = await call(TOKENS.author, { command: 'violet-audit-list', input: { nodeId } });
			expect(audit.status).toBe(200);
			return (audit.body.data?.events ?? []) as Array<Record<string, unknown>>;
		};
		expect(await audited('brand-dark')).toContainEqual(
			expect.objectContaining({
				eventType: 'token_updated',
				actor: 'author',
				targetToken: 'color.brand',
				newValue: '#7C5CFF',
			}),
		);
		expect(await audited('brand')).toContainEqual(
			expect.objectContaining({
				eventType: 'token_created',
				actor: 'author',
				targetToken: 'color.surface',
				newValue: expect.objectContaining({ value: '#FFFFFF' }),
			}),
		);
	});

	it('records a tree holding a subtract and a reset for a read key, as the record workflow asks (E1, #3633)', async () => {
		await call(TOKENS.author, { command: 'violet-import-tree', input: TREE });
		for (const [command, input] of [
			['violet-token-subtract', { nodeId: 'brand-dark', tokenId: 'color.brand' }],
			['violet-token-reset', { nodeId: 'brand-dark', tokenId: 'color.surface' }],
		] as const) {
			const written = await call(TOKENS.author, { command, input });
			expect(written.body.success, command).toBe(true);
		}
		const refused = await call(TOKENS.reader, { command: 'violet-export-tree', input: {} });
		expect(refused.body.error?.code).toBe('OPERATION_NOT_ALLOWED');

		const recorded = await call(TOKENS.reader, {
			command: 'violet-export-record',
			input: { rootId: 'brand' },
		});
		expect(recorded.status).toBe(200);
		const files = recorded.body.data?.files as Array<{ name: string; content: string }>;
		expect(files.map((file) => file.name)).toEqual(['brand-dark.record.json', 'brand.record.json']);
		const dark = JSON.parse(files[0].content);
		expect(dark.operations.map((op: { type: string }) => op.type)).toEqual([
			'override',
			'subtract',
			'reset',
		]);
		// Each operation names the key that made it
		expect(dark.operations.every((op: { author?: string }) => op.author === 'author')).toBe(true);
		expect(dark.tokens).toEqual({ 'color.surface': '#FFFFFF' });

		const tokensOnly = await call(TOKENS.tokensOnly, {
			command: 'violet-export-record',
			input: {},
		});
		expect(tokensOnly.status).toBe(403);
		expect(tokensOnly.body.error?.details?.scopes).toEqual(['export:read']);
	});

	it('refuses a key without the scopes a command needs, before running it', async () => {
		const execute = vi.spyOn(registry, 'execute');
		const refused = await call(TOKENS.reader, {
			command: 'violet-token-override',
			input: { nodeId: 'brand', tokenId: 'color.brand', value: '#000000' },
		});
		expect(refused.status).toBe(403);
		expect(refused.body.error).toMatchObject({
			code: 'INSUFFICIENT_SCOPE',
			details: { scopes: ['tokens:write'] },
			suggestion: expect.stringContaining('violet-key-create'),
		});

		// A tree import makes nodes as well as tokens
		const partial = await call(TOKENS.tokensOnly, { command: 'violet-import-tree', input: TREE });
		expect(partial.status).toBe(403);
		expect(partial.body.error?.details?.scopes).toEqual(['nodes:write']);

		// A snapshot returns the analysis it records, so it reads as well as writes, as on
		// POST /api/v1/analyze/snapshots
		const snapshot = await call(TOKENS.snapshotWriter, {
			command: 'violet-analyze-snapshot',
			input: {},
		});
		expect(snapshot.status).toBe(403);
		expect(snapshot.body.error?.details?.scopes).toEqual(['analyze:read']);
		const rest = await app.request(
			'/api/v1/analyze/snapshots',
			{ method: 'POST', headers: { 'X-API-Key': TOKENS.snapshotWriter } },
			PRODUCTION,
		);
		expect(rest.status).toBe(403);
		expect(execute).not.toHaveBeenCalled();
	});

	it('leaves the root-only key commands to the registry, which refuses every other key', async () => {
		const refused = await call(TOKENS.author, { command: 'violet-key-list', input: {} });
		expect(refused.status).toBe(403);
		expect(refused.body.error?.code).toBe('INSUFFICIENT_SCOPE');
		expect(refused.body.error?.suggestion).toContain('root key');

		const env = { ...PRODUCTION, KEY_STORE: createMemoryKeyStore() };
		const listed = await call(TOKENS.root, { command: 'violet-key-list', input: {} }, env);
		expect(listed.status).toBe(200);
	});

	it("runs the command with the caller's whole call scope, its bound node included", async () => {
		const execute = vi.spyOn(registry, 'execute');
		await call(TOKENS.bound, { command: 'violet-node-list', input: {} });
		expect(execute).toHaveBeenCalledTimes(1);
		const context = execute.mock.calls[0][2] as CommandContext;
		expect(context.scope).toEqual({ key: 'client-a-build', node: 'client-a', scopes: ['read'] });
	});

	it('has a scope rule for every command the service registers', () => {
		// The worker registry the service runs, not the Node registry the policy test walks
		const undecided = registry
			.list()
			.map((command) => command.name)
			.filter((name) => name !== 'zz-unlisted.probe' && commandRoutePolicy(name) === undefined);
		expect(undecided).toEqual([]);
	});

	it('refuses a command registered without a scope rule, and one that runs on the host', async () => {
		const handler = vi.fn(async () => ({ success: true as const, data: {} }));
		for (const name of ['zz-unlisted.probe', 'violet-system-doctor']) {
			if (!registry.get(name)) {
				registry.register({
					name,
					description: 'test probe',
					category: 'system',
					mutation: false,
					inputSchema: (await import('zod')).z.object({}),
					outputSchema: (await import('zod')).z.object({}),
					handler,
				});
			}
			const refused = await call(TOKENS.root, { command: name, input: {} });
			expect(refused.status, name).toBe(403);
			expect(refused.body.error).toMatchObject({
				code: 'COMMAND_NOT_ALLOWED',
				// An unlisted command points at the list; a refused one says why and where to run it
				suggestion: expect.stringContaining(
					name === 'violet-system-doctor'
						? 'Violet CLI on your own machine'
						: 'GET /api/v1/commands',
				),
			});
		}
		expect(handler).not.toHaveBeenCalled();
	});

	it('answers an unknown command with COMMAND_NOT_FOUND', async () => {
		const res = await call(TOKENS.root, { command: 'token.nope', input: {} });
		expect(res.status).toBe(404);
		expect(res.body.error).toMatchObject({
			code: 'COMMAND_NOT_FOUND',
			suggestion: expect.any(String),
		});
	});

	it("passes the command's own failure on, with its suggestion", async () => {
		const res = await call(TOKENS.author, {
			command: 'violet-token-override',
			input: { nodeId: 'missing-node', tokenId: 'color.brand', value: '#000000' },
		});
		expect(res.status).toBe(404);
		expect(res.body.success).toBe(false);
		expect(res.body.error?.suggestion).toEqual(expect.any(String));

		await call(TOKENS.author, { command: 'violet-import-tree', input: TREE });
		const deviations = await call(TOKENS.author, {
			command: 'violet-analyze-deviations',
			input: { nodeId: 'brand-dark', fromAncestor: 'no-such-ancestor' },
		});
		expect(deviations.status).toBe(404);
		expect(deviations.body.error).toMatchObject({
			code: 'NODE_NOT_FOUND',
			suggestion: expect.stringContaining('violet-node-get'),
		});
	});

	it('refuses a body without a command, and one that is too large', async () => {
		const missing = await call(TOKENS.root, { input: {} });
		expect(missing.status).toBe(400);
		expect(missing.body.error).toMatchObject({ code: 'VALIDATION_ERROR' });

		const huge = await call(TOKENS.root, {
			command: 'violet-import-tree',
			input: { files: [{ name: 'big.json', content: 'x'.repeat(COMMAND_BODY_LIMIT_BYTES) }] },
		});
		expect(huge.status).toBe(413);
		expect(huge.body.error).toMatchObject({
			code: 'PAYLOAD_TOO_LARGE',
			suggestion: expect.any(String),
		});
	});

	it('needs a key, and counts against its rate limit', async () => {
		const anonymous = await call(undefined, { command: 'violet-node-list', input: {} });
		expect(anonymous.status).toBe(401);
		expect(anonymous.body.error?.code).toBe('UNAUTHORIZED');

		resetRateLimit('limited');
		expect((await call(TOKENS.limited, { command: 'violet-node-list', input: {} })).status).toBe(
			200,
		);
		const limited = await call(TOKENS.limited, { command: 'violet-node-list', input: {} });
		expect(limited.status).toBe(429);
		expect(limited.body.error?.code).toBe('RATE_LIMITED');
		expect(limited.headers.get('Retry-After')).toBeTruthy();
		resetRateLimit('limited');
	});

	it('flags a deprecated command', async () => {
		const res = await call(TOKENS.reader, {
			command: 'violet-node-compare',
			input: { nodeA: 'a', nodeB: 'b' },
		});
		expect(res.headers.get('Deprecation')).toBe('true');
		expect(res.headers.get('Link')).toBe('</api/v1/tokens/compare>; rel="successor-version"');
	});

	it('runs a command under its old name with a COMMAND_RENAMED warning (#1781)', async () => {
		const res = await call(TOKENS.reader, { command: 'node.list', input: {} });
		expect(res.status).toBe(200);
		expect(res.body.success).toBe(true);
		expect(JSON.stringify(res.body)).toContain('COMMAND_RENAMED');

		// The old name of a host-only command is refused like the new one
		const doctor = await call(TOKENS.root, { command: 'doctor', input: {} });
		expect(doctor.status).toBe(403);
	});
});

describe('the dev key on the command route (#3785, point 2)', () => {
	const preview: Bindings = {
		ENVIRONMENT: 'preview',
		VERCEL_ENV: 'preview',
		ALLOW_DEV_API_KEY: 'true',
		USE_MEMORY_DATABASE: true,
	};

	it('is not the root key: it cannot make a key that would outlast the flag', async () => {
		const store = createMemoryKeyStore();
		const env = { ...preview, KEY_STORE: store };
		const created = await call(
			'violet-dev-key',
			{
				command: 'violet-key-create',
				input: { id: 'left-behind', name: 'Left behind', scopes: ['read'] },
			},
			env,
		);
		expect(created.status).toBe(403);
		expect(created.body.error?.code).toBe('INSUFFICIENT_SCOPE');
		expect((await store.list({})).keys).toEqual([]);

		const listed = await call('violet-dev-key', { command: 'violet-key-list', input: {} }, env);
		expect(listed.status).toBe(403);
	});

	it('is not the root key in development either, with or without the header', async () => {
		const development: Bindings = { ENVIRONMENT: 'development', USE_MEMORY_DATABASE: true };
		const env = { ...development, KEY_STORE: createMemoryKeyStore() };
		for (const token of ['violet-dev-key', undefined]) {
			const res = await call(token, { command: 'violet-key-list', input: {} }, env);
			expect(res.status, String(token)).toBe(403);
		}
	});

	it('still reads and writes the tree', async () => {
		expect(
			(await call('violet-dev-key', { command: 'violet-import-tree', input: TREE }, preview))
				.status,
		).toBe(200);
		const override = await call(
			'violet-dev-key',
			{
				command: 'violet-token-override',
				input: { nodeId: 'brand-dark', tokenId: 'color.brand', value: '#7C5CFF' },
			},
			preview,
		);
		expect(override.status).toBe(200);
	});
});

describe('GET /api/v1/commands', () => {
	async function list(token: string) {
		const res = await app.request(
			'/api/v1/commands',
			{ headers: { 'X-API-Key': token } },
			PRODUCTION,
		);
		expect(res.status).toBe(200);
		const body = await res.json();
		return new Map<string, Record<string, unknown>>(
			body.data.commands.map((cmd: { name: string }) => [cmd.name, cmd]),
		);
	}

	it("lists each command's scopes and whether this key may run it", async () => {
		const author = await list(TOKENS.author);
		expect(author.get('violet-import-tree')).toMatchObject({
			scopes: ['nodes:write', 'tokens:write'],
			mutation: true,
			allowed: true,
		});
		expect(author.get('violet-key-create')).toMatchObject({ root: true, allowed: false });

		const reader = await list(TOKENS.reader);
		expect(reader.get('violet-import-tree')).toMatchObject({ allowed: false });
		expect(reader.get('violet-token-resolve')).toMatchObject({ allowed: true });

		const root = await list(TOKENS.root);
		expect(root.get('violet-key-create')).toMatchObject({ allowed: true });
	});

	it('needs a key', async () => {
		const res = await app.request('/api/v1/commands', {}, PRODUCTION);
		expect(res.status).toBe(401);
	});

	it('exposes anyOfScopes explicitly on discovery and uses "or" on anyOf scope refusals (#3633)', async () => {
		const reader = await list(TOKENS.reader);
		expect(reader.get('violet-proposal-decline')).toMatchObject({
			scopes: [],
			anyOfScopes: [['changes:approve'], ['tokens:write']],
			allowed: false,
		});
		const refusal = await call(TOKENS.reader, {
			command: 'violet-proposal-decline',
			input: { id: 'prop_none' },
		});
		expect(refusal.status).toBe(403);
		expect(refusal.body.error?.code).toBe('INSUFFICIENT_SCOPE');
		expect((refusal.body.error?.details as { anyOf?: boolean } | undefined)?.anyOf).toBe(true);
		expect(refusal.body.error?.suggestion).toContain("'changes:approve' or 'tokens:write'");
	});
});
