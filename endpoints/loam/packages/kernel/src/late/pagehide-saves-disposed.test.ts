import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import { MemoryAdapter } from '@lushly-dev/local-db';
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

describe('pagehide-saves disposed guard (#3399)', () => {
	it('skips the post-settle microtask drain once the kernel is disposed', async () => {
		const store = new MemoryAdapter();
		const listSpy = vi.spyOn(store, 'list');
		const clock = createSteppingClock();
		const auth = new MockAuthAdapter({ clock: { now: clock } });
		const kernel = await createKernel({
			host: 'test',
			storeKind: 'memory',
			store,
			journal: new MemoryJournalSink(),
			clock,
			auth,
			identity: {
				mode: 'provider',
				organization: 'acme',
				path: 'api/auth',
				methods: ['passkey', 'password'],
			},
			membership: {
				mode: 'provider',
				members: new Map([[BEA, 'owner']]),
				digest: 'test-members',
			},
			environment: createFixedEnvironment(),
			deployment: documentsDeployment(),
			ports: documentsPorts(),
		});

		await auth.signIn({ method: 'credentials', email: 'bea@example.com', password: 'x' });
		listSpy.mockClear();

		// Capture microtasks queued during `session-settle` and dispose the kernel before they execute.
		const origQueueMicrotask = globalThis.queueMicrotask;
		const queued: Array<() => void> = [];
		const qmSpy = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation((fn) => {
			queued.push(fn);
		});
		try {
			await kernel.call('layout-get');
		} finally {
			qmSpy.mockRestore();
		}
		expect(queued.length).toBeGreaterThan(0);
		await kernel.dispose();
		for (const fn of queued) origQueueMicrotask(fn);
		await new Promise((resolve) => setTimeout(resolve, 25));

		const drainLists = listSpy.mock.calls.filter(([table]) => table === PAGEHIDE_SAVE_TABLE);
		expect(drainLists).toEqual([]);
	});
});
