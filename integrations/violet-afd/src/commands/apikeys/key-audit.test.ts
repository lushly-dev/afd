import { describe, expect, it } from 'vitest';
import { registry } from '../registry.js';
import { ROOT, useKeyHarness } from './keys.test-support.js';
import { hashKeyToken } from './store.js';

describe('API key audit events (#3819)', () => {
	const harness = useKeyHarness();

	it('records api_key_created and api_key_revoked with actor and metadata, and never the token or hash', async () => {
		const rootCtx = {
			...harness.context,
			actor: 'root-admin',
			scope: { ...ROOT, key: 'root-admin' },
		};

		const created = await registry.execute(
			'violet-key-create',
			{
				id: 'client-a-build',
				name: 'Client A build',
				node: 'client-a',
				// A page's key, the one key that lists origins (phase B3)
				scopes: ['theme:read'],
				origins: ['https://client-a.example'],
				rateLimit: 250,
			},
			rootCtx,
		);
		expect(created.success).toBe(true);
		const token = created.data.token as string;
		const tokenHash = await hashKeyToken(token);

		const revoked = await registry.execute('violet-key-revoke', { id: 'client-a-build' }, rootCtx);
		expect(revoked.success).toBe(true);
		expect(revoked.data.revokedNow).toBe(true);

		// A repeat revoke is a no-op and must not record a duplicate audit event.
		const repeat = await registry.execute('violet-key-revoke', { id: 'client-a-build' }, rootCtx);
		expect(repeat.success).toBe(true);
		expect(repeat.data.revokedNow).toBe(false);

		const listed = await registry.execute(
			'violet-audit-list',
			{ eventTypes: ['api_key_created', 'api_key_revoked'] },
			rootCtx,
		);
		expect(listed.success).toBe(true);
		expect(listed.data.summary.total).toBe(2);
		expect(listed.data.events).toHaveLength(2);

		// Newest first: revoked then created
		const [revokedEvent, createdEvent] = listed.data.events;
		expect(revokedEvent).toMatchObject({
			eventType: 'api_key_revoked',
			actor: 'root-admin',
			targetNode: 'key:client-a-build',
			oldValue: expect.objectContaining({
				id: 'client-a-build',
				name: 'Client A build',
				node: 'client-a',
				scopes: ['theme:read'],
			}),
			newValue: expect.objectContaining({
				id: 'client-a-build',
				revokedAt: revoked.data.revokedAt,
			}),
			metadata: expect.objectContaining({
				keyId: 'client-a-build',
				name: 'Client A build',
				node: 'client-a',
				scopes: ['theme:read'],
				revokedAt: revoked.data.revokedAt,
			}),
		});
		expect(revokedEvent.oldValue.revokedAt).toBeUndefined();

		expect(createdEvent).toMatchObject({
			eventType: 'api_key_created',
			actor: 'root-admin',
			targetNode: 'key:client-a-build',
			newValue: expect.objectContaining({
				id: 'client-a-build',
				name: 'Client A build',
				node: 'client-a',
				scopes: ['theme:read'],
				origins: ['https://client-a.example'],
				rateLimit: 250,
			}),
			metadata: expect.objectContaining({
				keyId: 'client-a-build',
				name: 'Client A build',
				node: 'client-a',
				scopes: ['theme:read'],
				origins: ['https://client-a.example'],
				rateLimit: 250,
			}),
		});
		expect(createdEvent.oldValue).toBeUndefined();

		// Neither the plaintext token nor its hash may appear anywhere in the audit log.
		const rawAudit = JSON.stringify(listed.data);
		expect(rawAudit).not.toContain(token);
		expect(rawAudit).not.toContain(tokenHash);
		const storedEvents = await harness.context.db.getAuditEvents({});
		const rawStored = JSON.stringify(storedEvents);
		expect(rawStored).not.toContain(token);
		expect(rawStored).not.toContain(tokenHash);
	});

	it('isolates key audit events from node/subtree audit queries even when the key id matches a node id', async () => {
		const rootCtx = { ...harness.context, actor: 'root', scope: ROOT };
		const created = await registry.execute(
			'violet-key-create',
			{ id: 'base', name: 'Unbound key named base', scopes: ['tokens:read'] },
			rootCtx,
		);
		expect(created.success).toBe(true);

		const baseAudit = await registry.execute(
			'violet-audit-list',
			{ nodeId: 'base', subtree: true },
			rootCtx,
		);
		expect(baseAudit.success).toBe(true);
		expect(
			baseAudit.data.events.some(
				(e: { eventType: string }) =>
					e.eventType === 'api_key_created' || e.eventType === 'api_key_revoked',
			),
		).toBe(false);

		const keyAudit = await registry.execute(
			'violet-audit-list',
			{ eventTypes: ['api_key_created'] },
			rootCtx,
		);
		expect(keyAudit.data.events).toHaveLength(1);
		expect(keyAudit.data.events[0]).toMatchObject({
			targetNode: 'key:base',
			metadata: expect.objectContaining({ keyId: 'base', node: null }),
		});
	});

	it('writes no audit event when creation fails (duplicate id or invalid scope)', async () => {
		const rootCtx = { ...harness.context, actor: 'root', scope: ROOT };
		expect(
			(
				await registry.execute(
					'violet-key-create',
					{ id: 'bad-scope', name: 'Bad', scopes: ['*'] },
					rootCtx,
				)
			).success,
		).toBe(false);

		expect(
			(
				await registry.execute(
					'violet-key-create',
					{ id: 'dup-key', name: 'First', scopes: ['tokens:read'] },
					rootCtx,
				)
			).success,
		).toBe(true);

		expect(
			(
				await registry.execute(
					'violet-key-create',
					{ id: 'dup-key', name: 'Second', scopes: ['tokens:read'] },
					rootCtx,
				)
			).success,
		).toBe(false);

		const keyAudit = await registry.execute(
			'violet-audit-list',
			{ eventTypes: ['api_key_created'] },
			rootCtx,
		);
		expect(keyAudit.data.summary.total).toBe(1);
	});

	it('attributes key audit events to context.scope.key even when context.actor differs (#3819)', async () => {
		const mismatchedCtx = {
			...harness.context,
			actor: 'untrusted-label',
			scope: { ...ROOT, key: 'authorized-root' },
		};

		const created = await registry.execute(
			'violet-key-create',
			{ id: 'actor-check', name: 'Actor check', scopes: ['tokens:read'] },
			mismatchedCtx,
		);
		expect(created.success).toBe(true);

		const revoked = await registry.execute(
			'violet-key-revoke',
			{ id: 'actor-check' },
			mismatchedCtx,
		);
		expect(revoked.success).toBe(true);

		const listed = await registry.execute(
			'violet-audit-list',
			{ eventTypes: ['api_key_created', 'api_key_revoked'] },
			mismatchedCtx,
		);
		expect(listed.data.events.map((e: { actor: string }) => e.actor)).toEqual([
			'authorized-root',
			'authorized-root',
		]);
	});
});
