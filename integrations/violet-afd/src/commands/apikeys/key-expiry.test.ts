import { describe, expect, it } from 'vitest';
import { registry } from '../registry.js';
import { ROOT, useKeyHarness } from './keys.test-support.js';
import { isApiKeyExpired } from './store.js';

describe('API key expiry (#3785)', () => {
	const harness = useKeyHarness();

	it('classifies missing, future, past, and malformed expiry timestamps (fail-closed)', () => {
		const now = Date.parse('2026-12-02T12:00:00.000Z');
		expect(isApiKeyExpired(undefined, now)).toBe(false);
		expect(isApiKeyExpired(null, now)).toBe(false);
		expect(isApiKeyExpired('2026-12-02T12:00:01.000Z', now)).toBe(false);
		expect(isApiKeyExpired('2026-12-02T12:00:00.000Z', now)).toBe(true);
		expect(isApiKeyExpired('2026-12-02T11:59:59.000Z', now)).toBe(true);
		expect(isApiKeyExpired('not-a-timestamp', now)).toBe(true);
	});

	it('stores normalized expiresAt on violet-key-create and returns it from violet-key-list and violet-audit-list', async () => {
		const ctx = {
			...harness.context,
			actor: 'root',
			scope: ROOT,
			now: () => '2026-12-02T12:00:00.000Z',
		};
		const created = await registry.execute(
			'violet-key-create',
			{
				id: 'temp-key',
				name: 'Temporary key',
				scopes: ['tokens:read'],
				expiresAt: '2027-01-15T00:00:00+00:00',
			},
			ctx,
		);
		expect(created.success).toBe(true);
		expect(created.data.expiresAt).toBe('2027-01-15T00:00:00.000Z');

		const listed = await registry.execute('violet-key-list', {}, ctx);
		expect(listed.success).toBe(true);
		expect(listed.data.keys).toEqual([
			expect.objectContaining({
				id: 'temp-key',
				expiresAt: '2027-01-15T00:00:00.000Z',
			}),
		]);

		const audit = await registry.execute(
			'violet-audit-list',
			{ eventTypes: ['api_key_created'] },
			ctx,
		);
		expect(audit.data.events[0]?.metadata).toMatchObject({
			keyId: 'temp-key',
			expiresAt: '2027-01-15T00:00:00.000Z',
		});
	});

	it('rejects malformed or non-future expiresAt with a suggestion', async () => {
		const ctx = {
			...harness.context,
			actor: 'root',
			scope: ROOT,
			now: () => '2026-12-02T12:00:00.000Z',
		};

		const bad = await registry.execute(
			'violet-key-create',
			{ id: 'bad-exp', name: 'Bad', scopes: ['tokens:read'], expiresAt: 'tomorrow' },
			ctx,
		);
		expect(bad.success).toBe(false);
		expect(bad.error?.code).toBe('VALIDATION_ERROR');
		expect(bad.error?.suggestion).toBeTruthy();

		const past = await registry.execute(
			'violet-key-create',
			{
				id: 'past-exp',
				name: 'Past',
				scopes: ['tokens:read'],
				expiresAt: '2026-12-02T12:00:00.000Z',
			},
			ctx,
		);
		expect(past.success).toBe(false);
		expect(past.error?.code).toBe('VALIDATION_ERROR');
		expect(past.error?.message).toContain('future');
		expect(past.error?.suggestion).toBeTruthy();

		const noTimezone = await registry.execute(
			'violet-key-create',
			{
				id: 'no-tz',
				name: 'No TZ',
				scopes: ['tokens:read'],
				expiresAt: '2027-01-01T00:00:00',
			},
			ctx,
		);
		expect(noTimezone.success).toBe(false);
		expect(noTimezone.error?.code).toBe('VALIDATION_ERROR');
		expect(noTimezone.error?.suggestion).toBeTruthy();
	});

	it('refuses violet-key-create while multiple active root keys exist until extras are revoked (#3785)', async () => {
		await harness.keys.insert(
			{
				id: 'root-a',
				name: 'Root A',
				scopes: ['*'],
				node: null,
				origins: [],
				createdAt: '2026-12-01T00:00:00.000Z',
			},
			'a'.repeat(64),
		);
		await harness.keys.insert(
			{
				id: 'root-b',
				name: 'Root B',
				scopes: ['*'],
				node: null,
				origins: [],
				createdAt: '2026-12-01T00:00:00.000Z',
			},
			'b'.repeat(64),
		);

		const ctx = { ...harness.context, actor: 'root-a', scope: { ...ROOT, key: 'root-a' } };
		const blocked = await registry.execute(
			'violet-key-create',
			{ id: 'blocked-child', name: 'Blocked', scopes: ['tokens:read'] },
			ctx,
		);
		expect(blocked.success).toBe(false);
		expect(blocked.error?.code).toBe('CONFLICT');
		expect(blocked.error?.suggestion).toContain('violet-key-revoke');

		// Operator can still list and revoke the extra root key
		const revoked = await registry.execute('violet-key-revoke', { id: 'root-b' }, ctx);
		expect(revoked.success).toBe(true);

		const allowed = await registry.execute(
			'violet-key-create',
			{ id: 'allowed-child', name: 'Allowed', scopes: ['tokens:read'] },
			ctx,
		);
		expect(allowed.success).toBe(true);
	});
});
