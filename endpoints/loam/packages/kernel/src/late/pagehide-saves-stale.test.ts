import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { describe, expect, it } from 'vitest';
import { createKernel } from '../kernel.js';
import {
	createFixedEnvironment,
	createSteppingClock,
	documentsDeployment,
	documentsPorts,
} from '../testing.js';
import { PAGEHIDE_SAVE_TABLE } from './pagehide-saves.js';

describe('pagehide-saves stale draft protection (#3399)', () => {
	it('drops a stale staged draft without overwriting a newer save or trashed document', async () => {
		const store = new MemoryAdapter();
		const clock = createSteppingClock();
		const kernel = await createKernel({
			host: 'test',
			storeKind: 'memory',
			store,
			journal: new MemoryJournalSink(),
			clock,
			auth: new MockAuthAdapter({ clock: { now: clock } }),
			environment: createFixedEnvironment(),
			deployment: documentsDeployment(),
			ports: documentsPorts(),
		});
		const docA = (
			await kernel.call<{ id: string; scope: { workspace: string } }>('document-create', {
				type: 'probe',
				title: 'Stale Note',
			})
		).data;
		const docB = (
			await kernel.call<{ id: string; scope: { workspace: string } }>('document-create', {
				type: 'probe',
				title: 'Trashed Note',
			})
		).data;
		if (!docA || !docB || !kernel.pagehideSaves) {
			throw new Error('expected documents and pagehideSaves');
		}

		// Stage drafts at T1.
		await kernel.pagehideSaves.stage([
			{
				document: docA.id,
				scope: docA.scope,
				instance: 'probe',
				command: 'probe-content-set',
				input: { document: docA.id, text: 'Older staged draft' },
			},
			{
				document: docB.id,
				scope: docB.scope,
				instance: 'probe',
				command: 'probe-content-set',
				input: { document: docB.id, text: 'Draft of trashed note' },
			},
		]);

		// Newer save on docA and trash on docB happen at T2 > T1 (e.g. another tab or person).
		expect(
			(
				await kernel.call('probe-content-set', {
					document: docA.id,
					text: 'Newer saved content',
				})
			).success
		).toBe(true);
		expect((await kernel.call('document-trash', { document: docB.id })).success).toBe(true);

		// Draining must drop both stale rows without overwriting docA or touching docB.
		await kernel.pagehideSaves.drain();
		expect((await store.list(PAGEHIDE_SAVE_TABLE)).data).toEqual([]);
		expect(
			(await kernel.call<{ content: { text: string } }>('probe-content-get', { document: docA.id }))
				.data?.content?.text
		).toBe('Newer saved content');
		expect(
			(await kernel.call<{ status: string }>('document-get', { document: docB.id })).data?.status
		).toBe('trashed');

		await kernel.dispose();
	});
});
