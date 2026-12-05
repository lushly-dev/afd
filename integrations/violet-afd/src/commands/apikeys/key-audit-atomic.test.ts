/**
 * Regression test for atomic key mutation + audit recording (#3819):
 * if the audit write fails during `violet-key-create` or `violet-key-revoke`,
 * the key mutation must roll back so retries succeed and stay audited.
 */

import { describe, expect, it } from 'vitest';
import { registry } from '../registry.js';
import { ROOT, useKeyHarness } from './keys.test-support.js';

describe('API key lifecycle atomic audit rollback (#3819)', () => {
	const harness = useKeyHarness();

	it('rolls back key creation and revocation when the audit write fails so retries succeed atomically', async () => {
		const rootCtx = { ...harness.context, actor: 'root', scope: ROOT };
		const originalAddAuditEvent = harness.context.db.addAuditEvent.bind(harness.context.db);
		let failNextAudit = true;
		harness.context.db.addAuditEvent = async (event) => {
			if (failNextAudit) {
				failNextAudit = false;
				throw new Error('audit write failed');
			}
			return originalAddAuditEvent(event);
		};

		// Failed audit write on create must not reserve the key id
		const failedCreate = await registry.execute(
			'violet-key-create',
			{ id: 'atomic-key', name: 'Atomic', scopes: ['tokens:read'] },
			rootCtx,
		);
		expect(failedCreate.success).toBe(false);
		expect((await harness.keys.list({ limit: 50, offset: 0 })).keys).toEqual([]);

		// Retry succeeds cleanly and writes the audit event
		const retriedCreate = await registry.execute(
			'violet-key-create',
			{ id: 'atomic-key', name: 'Atomic', scopes: ['tokens:read'] },
			rootCtx,
		);
		expect(retriedCreate.success).toBe(true);

		// Failed audit write on revoke must roll back revocation so a retry still revokes and audits
		failNextAudit = true;
		const failedRevoke = await registry.execute('violet-key-revoke', { id: 'atomic-key' }, rootCtx);
		expect(failedRevoke.success).toBe(false);
		const listedAfterFail = await harness.keys.list({ limit: 50, offset: 0 });
		expect(listedAfterFail.keys[0]?.revokedAt).toBeUndefined();

		const retriedRevoke = await registry.execute(
			'violet-key-revoke',
			{ id: 'atomic-key' },
			rootCtx,
		);
		expect(retriedRevoke.success).toBe(true);
		expect(retriedRevoke.data.revokedNow).toBe(true);

		const audit = await registry.execute(
			'violet-audit-list',
			{ eventTypes: ['api_key_created', 'api_key_revoked'] },
			rootCtx,
		);
		expect(audit.data.summary.total).toBe(2);
	});
});
