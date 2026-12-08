/**
 * @fileoverview Phase 7's member-removed settle (its 10.2; step 11) on the hosted server: the provider's removal hook
 * and its account-deleted hook each withdraw the person's pending team offers, and touch no one else's.
 */

import { MemoryAdapter } from '@lushly-dev/local-db';
import { describe, expect, it } from 'vitest';
import { createAccountDeletedHook, createRemovalHook } from './kernel-call.js';

const TABLE = 'app_team_version';
const BEA = 'mock-user-bea@example.com';
const CY = 'mock-user-cy@example.com';

const offer = (artifact: string, publishedBy: string, state: string) => ({
	id: `${artifact}/1`,
	workspace: 'acme',
	artifact,
	version: 1,
	digest: 'sha256-x',
	changelog: 'First.',
	publishedBy,
	audience: 'team',
	approval: { state },
	at: '2026-12-07T00:00:00.000Z',
	instance: artifact.slice(4),
	title: 'App',
	grants: [],
	commands: [],
	sizes: { files: 1 },
	offeredAt: '2026-12-07T00:00:00.000Z',
});

async function seeded(): Promise<MemoryAdapter> {
	const store = new MemoryAdapter();
	await store.batch(
		[
			offer('art_aaaaaaaaaaaaaaaaaaaa', BEA, 'pending'),
			offer('art_bbbbbbbbbbbbbbbbbbbb', BEA, 'approved'),
			offer('art_cccccccccccccccccccc', CY, 'pending'),
		].map((row) => ({
			method: 'PUT' as const,
			path: `/${TABLE}/${encodeURIComponent(`acme/${row.artifact}/1`)}`,
			body: row,
		}))
	);
	return store;
}

const states = async (store: MemoryAdapter) =>
	Object.fromEntries(
		(await store.list<ReturnType<typeof offer>>(TABLE)).data.map((row) => [
			row.artifact,
			row.approval.state,
		])
	);

const WANT = {
	art_aaaaaaaaaaaaaaaaaaaa: 'withdrawn',
	art_bbbbbbbbbbbbbbbbbbbb: 'approved',
	art_cccccccccccccccccccc: 'pending',
};

describe('P7-B1: the member-removed settle on the hosted server (10.2)', () => {
	it("the removal hook withdraws the removed member's pending offers alone", async () => {
		const store = await seeded();
		await createRemovalHook({ parts: {} } as never, store, 'acme')({ userId: BEA });
		expect(await states(store)).toEqual(WANT);
	});

	it("the account-deleted hook withdraws the deleted person's pending offers alone", async () => {
		const store = await seeded();
		await createAccountDeletedHook({ parts: {} } as never, store, 'acme')({ userId: BEA } as never);
		expect(await states(store)).toEqual(WANT);
	});
});
