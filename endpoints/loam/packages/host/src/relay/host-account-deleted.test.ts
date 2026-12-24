/** An account deleted while its call is running keeps no ID in the server's store (#5639), on the real host. */

import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteAdapter } from '@lushly-dev/local-db/sqlite';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { KERNEL_DATABASE } from '../mcp.js';
import { providerOf } from '../testing-only.js';
import { createHostSubHarness, type HostSubHarness } from './subscriptions-test-support.js';

let host: HostSubHarness;

beforeAll(async () => {
	host = await createHostSubHarness('loam-account-deleted-', ['account']);
}, 120_000);

afterAll(async () => {
	vi.restoreAllMocks();
	await host?.close();
});

it("refuses the call and leaves no ID of a deleted account, and keeps another person's", async () => {
	const uris = ['notes://state/workspace'];
	const olu = await host.openStream(host.ownerCookie, uris, { id: 'olu' });
	expect(olu.status, olu.errorText).toBe(200);

	// The whole deletion lands between the call's read of the record and its write.
	const write = SqliteAdapter.prototype.batchTyped;
	let deleted: number | undefined;
	vi.spyOn(SqliteAdapter.prototype, 'batchTyped').mockImplementation(async function (
		this: SqliteAdapter,
		operations
	) {
		const [first] = operations;
		if (deleted === undefined && first?.op === 'create' && first.table === 'engine-account') {
			deleted = 0;
			const answer = await host.hostFetch(
				`${host.profile.origin}${host.base}api/auth/loam/account/delete`,
				{
					method: 'POST',
					headers: {
						origin: host.profile.origin,
						'content-type': 'application/json',
						cookie: host.beaCookie2,
					},
					body: '{}',
				}
			);
			deleted = answer.status;
		}
		return write.call(this, operations);
	});
	const bea = await host.openStream(host.beaCookie1, uris, { id: 'bea' });
	bea.abort();
	olu.abort();
	await Promise.all([bea.done, olu.done]);

	expect(deleted).toBe(200);
	const db = new DatabaseSync(join(host.profile.data, KERNEL_DATABASE), { readOnly: true });
	const rows = db.prepare("SELECT id FROM records WHERE tbl = 'engine-account'").all();
	db.close();
	expect(rows).toEqual([
		{ id: expect.stringMatching(new RegExp(`~${host.ids['olu@acme.example']}$`)) },
	]);
	expect(bea.status).toBe(503);
});

it('reads the user only once an open deletion has ended, so one that rolls back takes no live ID', async () => {
	const { adapter } = await providerOf(host.profile.host).auth.$context;
	const user = [{ field: 'id', value: host.ids['olu@acme.example'] as string }];
	let read: Promise<unknown> | undefined;
	await expect(
		adapter.transaction(async (open) => {
			await open.deleteMany({ model: 'user', where: user });
			expect(await open.findOne({ model: 'user', where: user })).toBeNull();
			read = adapter.findOne({ model: 'user', where: user });
			await new Promise((done) => setTimeout(done, 50));
			throw new Error('rolled back');
		})
	).rejects.toThrow('rolled back');
	expect(await read).toMatchObject({ id: host.ids['olu@acme.example'] });
});
