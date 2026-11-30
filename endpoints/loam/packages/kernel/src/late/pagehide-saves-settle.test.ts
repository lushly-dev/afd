import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import { IndexedDbAdapter } from '@lushly-dev/local-db/indexeddb';
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { createKernel } from '../kernel.js';
import {
	createFixedEnvironment,
	createSteppingClock,
	documentsDeployment,
	documentsPorts,
} from '../testing.js';
import { PAGEHIDE_SAVE_TABLE } from './pagehide-saves.js';

const BEA = 'mock-user-bea@example.com';
const CAL = 'mock-user-cal@example.com';

describe('pagehide-saves session-settle drain (#3399)', () => {
	it('drains staged saves after a cross-tab or provider session-settle without an auth-* call', async () => {
		const factory = new IDBFactory();
		const journal = new MemoryJournalSink();
		const clock = createSteppingClock();
		const identity = {
			mode: 'provider' as const,
			organization: 'acme',
			path: 'api/auth',
			methods: ['passkey' as const, 'password' as const],
		};
		const membership = {
			mode: 'provider' as const,
			members: new Map([
				[BEA, 'owner' as const],
				[CAL, 'member' as const],
			]),
			digest: 'test-members',
		};
		const auth1 = new MockAuthAdapter({ clock: { now: clock } });
		const store1 = new IndexedDbAdapter({ name: 'editor-pagehide-settle', indexedDB: factory });
		const first = await createKernel({
			host: 'test',
			storeKind: 'indexeddb',
			store: store1,
			journal,
			clock,
			auth: auth1,
			identity,
			membership,
			environment: createFixedEnvironment(),
			deployment: documentsDeployment(),
			ports: documentsPorts(),
		});
		expect(
			(
				await first.call('auth-sign-in', {
					method: 'credentials',
					email: 'bea@example.com',
					password: 'x',
				})
			).success
		).toBe(true);
		const doc = (
			await first.call<{ id: string; scope: { workspace: string } }>('document-create', {
				type: 'probe',
				title: 'Cross-tab Note',
			})
		).data;
		if (!doc || !first.pagehideSaves) throw new Error('expected document and pagehideSaves');
		await first.pagehideSaves.stage([
			{
				document: doc.id,
				scope: doc.scope,
				instance: 'probe',
				command: 'probe-content-set',
				input: { document: doc.id, text: 'Recovered via session-settle' },
				person: BEA,
			},
		]);
		await first.dispose();
		await store1.close();

		// Boot signed out, then Bea signs in out-of-band (as in another tab / passkey autofill);
		// the next kernel call runs `session-settle` without an `auth-*` command, which triggers drain.
		const auth2 = new MockAuthAdapter({ clock: { now: clock } });
		const store2 = new IndexedDbAdapter({ name: 'editor-pagehide-settle', indexedDB: factory });
		const second = await createKernel({
			host: 'test',
			storeKind: 'indexeddb',
			store: store2,
			journal,
			clock,
			auth: auth2,
			identity,
			membership,
			environment: createFixedEnvironment(),
			deployment: documentsDeployment(),
			ports: documentsPorts(),
		});
		await auth2.signIn({ method: 'credentials', email: 'bea@example.com', password: 'x' });
		expect((await second.call('layout-get')).success).toBe(true);
		await vi.waitFor(async () => {
			expect((await store2.list(PAGEHIDE_SAVE_TABLE)).data).toEqual([]);
		});
		expect(
			(await second.call<{ content: { text: string } }>('probe-content-get', { document: doc.id }))
				.data?.content?.text
		).toBe('Recovered via session-settle');

		await second.dispose();
		await store2.close();
	});
});
