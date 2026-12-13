import { beforeEach, describe, expect, it } from 'vitest';
import { type CallScope, checkCommandAccess, isRootScope, scopesAllow } from '../call-scope.js';
import { hashApiKeyToken } from './keys.js';
import {
	BOUND,
	BOUND_STAR,
	KEY_COMMANDS,
	ROOT,
	UNBOUND,
	useKeyHarness,
} from './keys.test-support.js';
import { hashKeyToken } from './store.js';

const h = useKeyHarness();
const { run } = h;

describe('the call scope', () => {
	it('names the root key: unbound with the * scope', () => {
		expect(isRootScope(ROOT)).toBe(true);
		expect(isRootScope({ key: 'k', scopes: ['*'] })).toBe(true);
		expect(isRootScope(BOUND_STAR)).toBe(false);
		expect(isRootScope(UNBOUND)).toBe(false);
	});

	it('reads broad and resource scopes as the service does', () => {
		expect(scopesAllow(['*'], 'audit:read')).toBe(true);
		expect(scopesAllow(['read'], 'tokens:read')).toBe(true);
		expect(scopesAllow(['read'], 'tokens:write')).toBe(false);
		expect(scopesAllow(['tokens:read'], 'tokens:read')).toBe(true);
		expect(scopesAllow(['tokens:read'], 'export:read')).toBe(false);
	});

	it.each(KEY_COMMANDS)('%s is for the root key only, before its input is read', async (name) => {
		for (const scope of [BOUND, UNBOUND, BOUND_STAR]) {
			// Input that fails validation still gets the scope refusal, so it says nothing more
			const result = await run(name, { not: 'valid' }, scope);
			expect(result.success).toBe(false);
			expect(result.error.code).toBe('INSUFFICIENT_SCOPE');
			expect(result.error.suggestion).toContain('root key');
			expect(result.error.details.scopes).toEqual(['*']);
		}
	});

	it('refuses a malformed scope rather than reading it as the root key', () => {
		const malformed = { key: 'x', scopes: '*' } as unknown as CallScope;
		expect(
			checkCommandAccess({ name: 'violet-key-list', access: 'root' }, malformed),
		).toMatchObject({ success: false, error: { code: 'INSUFFICIENT_SCOPE' } });
	});

	it('asks the same scopes of an old name as of the command it now names (#1781)', () => {
		const reader = { key: 'r', scopes: ['nodes:read'] } as CallScope;
		for (const [old, current, input] of [
			['import.tree', 'violet-import-tree', {}],
			['analyze.snapshot', 'violet-analyze-snapshot', {}],
			['tokens.resolve', 'violet-token-resolve', { nodeId: 'a', includeLineage: true }],
		] as const) {
			const byOld = checkCommandAccess({ name: old, mutation: true }, reader, input);
			const byCurrent = checkCommandAccess({ name: current, mutation: true }, reader, input);
			expect(byOld?.error?.details).toEqual(byCurrent?.error?.details);
			expect(byCurrent?.error?.details).toMatchObject({
				scopes: expect.arrayContaining([expect.any(String)]),
			});
		}
	});

	it('leaves commands without access to any caller within their bound subtree', async () => {
		expect((await run('violet-node-get', { id: 'client-a' }, BOUND)).success).toBe(true);
		expect((await run('violet-node-get', { id: 'base' }, UNBOUND)).success).toBe(true);
		const outside = await run('violet-node-get', { id: 'base' }, BOUND);
		expect(outside.success).toBe(false);
		expect(outside.error.code).toBe('NODE_NOT_FOUND');
	});
});

describe('violet-key-create', () => {
	it('stores the key with its node and origins and returns the token once, with no hash', async () => {
		const result = await run('violet-key-create', {
			id: 'client-a-site',
			name: 'Client A site',
			node: 'client-a',
			scopes: ['theme:read'],
			origins: ['https://client-a.example'],
		});
		expect(result.success).toBe(true);
		expect(result.data).toMatchObject({
			id: 'client-a-site',
			node: 'client-a',
			scopes: ['theme:read'],
			origins: ['https://client-a.example'],
		});
		expect(result.data.token).toMatch(/^[0-9a-f]{64}$/);
		expect(result.data).not.toHaveProperty('tokenHash');

		// The service finds it by the same hash the offline tools compute
		const hash = await hashKeyToken(result.data.token);
		expect(hash).toBe(hashApiKeyToken(result.data.token));
		expect(await h.keys.findByTokenHash(hash)).toMatchObject({ id: 'client-a-site' });
	});

	it('warns that an unbound key reaches the whole tree', async () => {
		const result = await run('violet-key-create', {
			id: 'ci',
			name: 'CI',
			scopes: ['tokens:read'],
		});
		expect(result.success).toBe(true);
		expect(result.data.node).toBeNull();
		expect(result.warnings.map((w: { code: string }) => w.code)).toContain('UNBOUND_KEY');
	});

	it.each([
		[{ scopes: ['*'] }, 'VALIDATION_ERROR'],
		[{ scopes: ['read', '*'] }, 'VALIDATION_ERROR'],
		[{ scopes: ['tokens:admin'] }, 'VALIDATION_ERROR'],
		[{ scopes: ['read'], node: 'client-z' }, 'NODE_NOT_FOUND'],
		[{ scopes: ['read'], origins: ['https://a.example/path'] }, 'VALIDATION_ERROR'],
		[{ scopes: ['read'], origins: ['ftp://a.example'] }, 'VALIDATION_ERROR'],
		// Phase B3: origins belong to a page's key, and a page's key is theme:read alone, bound, with origins
		[
			{ scopes: ['tokens:read'], node: 'client-a', origins: ['https://a.example'] },
			'VALIDATION_ERROR',
		],
		[
			{ scopes: ['theme:read', 'tokens:read'], node: 'client-a', origins: ['https://a.example'] },
			'VALIDATION_ERROR',
		],
		[
			{ scopes: ['theme:read', 'read'], node: 'client-a', origins: ['https://a.example'] },
			'VALIDATION_ERROR',
		],
		[{ scopes: ['theme:read'], origins: ['https://a.example'] }, 'VALIDATION_ERROR'],
		[{ scopes: ['theme:read'], node: 'client-a' }, 'VALIDATION_ERROR'],
		[{ scopes: ['theme:read'], node: 'client-a', origins: [] }, 'VALIDATION_ERROR'],
		// A page's key is checked before its node is looked up
		[{ scopes: ['theme:read'], node: 'client-z' }, 'VALIDATION_ERROR'],
		[
			{ scopes: ['theme:read'], node: 'client-z', origins: ['https://a.example'] },
			'NODE_NOT_FOUND',
		],
	])('refuses %j with %s and a suggestion', async (extra, code) => {
		const result = await run('violet-key-create', { id: 'k', name: 'K', ...extra });
		expect(result.success).toBe(false);
		expect(result.error.code).toBe(code);
		expect(result.error.suggestion).toBeTruthy();
		expect((await h.keys.list({ limit: 10, offset: 0 })).total).toBe(0);
	});

	it.each([
		'*',
		'https://*.example',
		'https://*',
		'null',
		'https://a.example/',
		'https://A.example',
		'HTTPS://a.example',
		'https://a.example:443',
		'https://bücher.example',
		'http://a.example',
		'http://localhost.a.example',
		'https://a.example?x=1',
		'https://user@a.example',
		'https://a%2a.example',
		'',
	])(
		'refuses the page key origin %j, which a browser never sends or which another page could match',
		async (origin) => {
			const result = await run('violet-key-create', {
				id: 'k',
				name: 'K',
				node: 'client-a',
				scopes: ['theme:read'],
				origins: [origin],
			});
			expect(result.success).toBe(false);
			expect(result.error.code).toBe('VALIDATION_ERROR');
			expect(result.error.suggestion).toBeTruthy();
		},
	);

	it.each([
		'https://app.example',
		'https://app.example:8443',
		'https://xn--bcher-kva.example',
		'https://192.0.2.10',
		'http://localhost:5173',
		'http://127.0.0.1:8080',
		'http://[::1]:3000',
	])('accepts the page key origin %s', async (origin) => {
		const result = await run('violet-key-create', {
			id: 'k',
			name: 'K',
			node: 'client-a',
			scopes: ['theme:read'],
			origins: [origin],
		});
		expect(result.success).toBe(true);
		expect(result.data.origins).toEqual([origin]);
	});

	it('never reuses an id, a revoked key included', async () => {
		await run('violet-key-create', { id: 'k', name: 'K', scopes: ['read'] });
		await run('violet-key-revoke', { id: 'k' });
		const again = await run('violet-key-create', { id: 'k', name: 'K', scopes: ['read'] });
		expect(again.error.code).toBe('ALREADY_EXISTS');
		expect(again.error.suggestion).toContain('violet-key-list');
	});
});

describe('violet-key-list', () => {
	beforeEach(async () => {
		for (const [id, node] of [
			['on-a', 'client-a'],
			['on-a-web', 'client-a-web'],
			['on-b', 'client-b'],
			['on-base', 'base'],
		] as const) {
			await run('violet-key-create', { id, name: id, node, scopes: ['read'] });
		}
		await run('violet-key-create', { id: 'unbound', name: 'U', scopes: ['tokens:read'] });
	});

	it('lists every key without a token or a hash', async () => {
		const result = await run('violet-key-list', {});
		expect(result.data.total).toBe(5);
		for (const key of result.data.keys) {
			expect(Object.keys(key)).not.toContain('token');
			expect(Object.keys(key)).not.toContain('tokenHash');
			expect(JSON.stringify(key)).not.toMatch(/[0-9a-f]{64}/);
		}
	});

	it('lists the keys bound to a node and to the nodes under it', async () => {
		const result = await run('violet-key-list', { node: 'client-a' });
		expect(result.data.keys.map((key: { id: string }) => key.id)).toEqual(['on-a', 'on-a-web']);
		const base = await run('violet-key-list', { node: 'base' });
		expect(base.data.total).toBe(4);
	});

	it('pages in id order', async () => {
		const first = await run('violet-key-list', { limit: 2 });
		expect(first.data.keys.map((key: { id: string }) => key.id)).toEqual(['on-a', 'on-a-web']);
		expect(first.data.hasMore).toBe(true);
		const last = await run('violet-key-list', { limit: 2, offset: 4 });
		expect(last.data.keys.map((key: { id: string }) => key.id)).toEqual(['unbound']);
		expect(last.data.hasMore).toBe(false);
	});

	it('answers NODE_NOT_FOUND for a node that does not exist', async () => {
		const result = await run('violet-key-list', { node: 'client-z' });
		expect(result.error.code).toBe('NODE_NOT_FOUND');
		expect(result.error.suggestion).toContain('violet-key-list without node');
	});
});

describe('violet-key-revoke', () => {
	it('revokes once and keeps the first time', async () => {
		await run('violet-key-create', { id: 'k', name: 'K', scopes: ['read'] });
		const first = await run('violet-key-revoke', { id: 'k' });
		expect(first.data).toMatchObject({ id: 'k', revokedNow: true });
		const second = await run('violet-key-revoke', { id: 'k' });
		expect(second.data).toMatchObject({
			id: 'k',
			revokedNow: false,
			revokedAt: first.data.revokedAt,
		});
		expect(second.warnings[0].code).toBe('ALREADY_REVOKED');
	});

	it('answers NOT_FOUND with the way to see key ids', async () => {
		const result = await run('violet-key-revoke', { id: 'missing' });
		expect(result.error.code).toBe('NOT_FOUND');
		expect(result.error.suggestion).toContain('violet-key-list');
	});
});
