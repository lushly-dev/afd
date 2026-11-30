/**
 * Unit test for Finding 17 (#3399):
 * disposing the kernel while `pagehideSaves.drain()` is in flight (or receiving `KERNEL_DISPOSED`
 * from `runNow`) must preserve the staged draft for the next boot without reporting a spurious error.
 */

import { MemoryAdapter } from '@lushly-dev/local-db';
import { describe, expect, it } from 'vitest';
import type { AppsRuntime } from '../apps-runtime.js';
import { DOCUMENT_TABLE, type DocumentCheck } from '../documents/document-types.js';
import { PAGEHIDE_SAVE_TABLE, wirePagehideSaves } from './pagehide-saves.js';

function fakeApps(): AppsRuntime {
	return {
		summaries: () => [{ instance: 'probe', state: 'active' }],
		owners: new Map([['probe-content-set', { instance: 'probe' }]]),
	} as unknown as AppsRuntime;
}

describe('pagehide-saves in-flight disposal (#3399)', () => {
	it('preserves the staged row without reporting an error when disposal races an in-flight drain', async () => {
		const backing = new MemoryAdapter();
		await backing.create(DOCUMENT_TABLE, {
			id: 'doc-1',
			status: 'active',
			updatedAt: 100,
		});

		let disposed = false;
		let resolveGet: (() => void) | undefined;
		const getStarted = new Promise<void>((resolve) => {
			resolveGet = resolve;
		});
		let releaseGet: (() => void) | undefined;
		const gatedGet = new Promise<void>((resolve) => {
			releaseGet = resolve;
		});

		const store = Object.create(backing) as MemoryAdapter;
		store.get = async (table, id) => {
			if (table === DOCUMENT_TABLE && id === 'doc-1') {
				resolveGet?.();
				await gatedGet;
			}
			return backing.get(table, id);
		};

		const errors: unknown[] = [];
		const calls: string[] = [];
		const { store: pagehideSaves } = wirePagehideSaves(
			{
				store,
				scope: { workspace: { id: 'ws-1' } },
				apps: fakeApps,
				runNow: async (_iface, name) => {
					calls.push(name);
					return {
						success: false,
						error: { code: 'KERNEL_DISPOSED', message: 'Kernel is disposed', retryable: false },
					};
				},
				clock: { now: () => 200 },
				disposed: () => disposed,
			},
			{
				chained: (_cmd: string, input: unknown) => (input as { document?: string }).document,
			} as unknown as DocumentCheck,
			() => undefined,
			(cause) => errors.push(cause)
		);

		await pagehideSaves.stage([
			{
				scope: { workspace: 'ws-1' },
				document: 'doc-1',
				instance: 'probe',
				command: 'probe-content-set',
				input: { document: 'doc-1', text: 'Keep on dispose' },
			},
		]);

		const draining = pagehideSaves.drain();
		await getStarted;
		disposed = true;
		releaseGet?.();
		await draining;

		expect(calls).toEqual([]);
		expect(errors).toEqual([]);
		expect((await backing.list(PAGEHIDE_SAVE_TABLE)).data).toHaveLength(1);
	});

	it('preserves the staged row without reporting an error if runNow answers KERNEL_DISPOSED', async () => {
		const store = new MemoryAdapter();
		await store.create(DOCUMENT_TABLE, {
			id: 'doc-2',
			status: 'active',
			updatedAt: 100,
		});

		const errors: unknown[] = [];
		let calls = 0;
		const { store: pagehideSaves } = wirePagehideSaves(
			{
				store,
				scope: { workspace: { id: 'ws-1' } },
				apps: fakeApps,
				runNow: async () => {
					calls += 1;
					return {
						success: false,
						error: { code: 'KERNEL_DISPOSED', message: 'Kernel is disposed', retryable: false },
					};
				},
				clock: { now: () => 200 },
				disposed: () => false,
			},
			{
				chained: (_cmd: string, input: unknown) => (input as { document?: string }).document,
			} as unknown as DocumentCheck,
			() => undefined,
			(cause) => errors.push(cause)
		);

		await pagehideSaves.stage([
			{
				scope: { workspace: 'ws-1' },
				document: 'doc-2',
				instance: 'probe',
				command: 'probe-content-set',
				input: { document: 'doc-2', text: 'Keep on KERNEL_DISPOSED' },
			},
		]);

		await pagehideSaves.drain();

		expect(calls).toBe(1);
		expect(errors).toEqual([]);
		expect((await store.list(PAGEHIDE_SAVE_TABLE)).data).toHaveLength(1);
	});
});
