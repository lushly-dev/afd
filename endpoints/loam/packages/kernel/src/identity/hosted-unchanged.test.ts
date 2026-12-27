/**
 * The browser's half of #5992 over `createHostedParts` alone: which refreshes name the generation the page holds, what
 * an `unchanged` answer does, and what a server from before it is asked. The server's half, and the two together, are in
 * `step16-hosted-phase4.test.ts` and `builder/revoke.test.ts`.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import type { NotificationV1 } from '@lushly-dev/loam-sdk';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { expect, it } from 'vitest';
import { DOCUMENT_KIT } from '../late/command-kit.js';
import type { ServerCallRequestV1, TrustRecordSnapshotV1 } from '../trust-records.js';
import {
	COPY_HOLDER,
	createHostedParts,
	type HostedDeps,
	MIGRATION_MARKER_PREFIX,
} from './hosted.js';

const WAITING = {
	id: 'sntf_waiting000000001',
	workspace: 'acme',
	person: 'olu',
	kind: 'confirmation',
	confirmation: { state: 'confirmed' },
} as unknown as NotificationV1;

const refusal = (code: string) => ({ success: false, error: { code, message: code } });

async function page() {
	const state = {
		person: 'olu' as string | undefined,
		stale: undefined as number | undefined,
		generation: 'g:1',
		/** What the server answers in place of its own: undefined for its own. */
		answer: undefined as ((input: Record<string, unknown>) => unknown) | undefined,
	};
	const store = new MemoryAdapter();
	for (const person of ['olu', 'bea'])
		await store.create(COPY_HOLDER.table, { id: `${MIGRATION_MARKER_PREFIX}${person}` });
	const asked: unknown[] = [];
	const settled: string[] = [];
	const woken: string[][] = [];
	let chain: Promise<unknown> = Promise.resolve();
	let watcher = () => {};
	const cache = { load: async () => {}, get: () => undefined };
	const parts = createHostedParts({
		store,
		scope: {
			workspace: { id: 'acme' },
			projects: cache,
			workspaceApps: cache,
			active: () => ({ workspace: 'acme' }),
		},
		agents: cache,
		async serverCall({ command, input }: ServerCallRequestV1) {
			if (command !== 'trust-record-snapshot')
				return { result: { success: true, data: {} }, generation: state.generation };
			asked.push(input);
			const { known } = input as { known?: string };
			const { generation } = state;
			const whole = {
				generation,
				projects: [],
				workspaceApps: [],
				agents: [],
				confirmations: [WAITING],
				closedProjects: { names: [], total: 0 },
			} satisfies TrustRecordSnapshotV1;
			const own = {
				success: true,
				data: known === generation ? { generation, unchanged: true } : whole,
			};
			return {
				result: (state.answer?.(input as Record<string, unknown>) ?? own) as CommandResult,
			};
		},
		runBoot: async (_name: string, input: unknown) => {
			const result = (await parts.settle.handler(input as never, {} as never)) as CommandResult;
			settled.push((input as { snapshot: TrustRecordSnapshotV1 }).snapshot.generation);
			return result;
		},
		replaying: () => false,
		follow: (job: () => Promise<unknown>) => {
			chain = chain.then(job);
		},
		person: () => state.person,
		leave: () => {},
		watch: (listener: () => void) => {
			watcher = listener;
			return () => {};
		},
		teamStale: { since: async () => state.stale, refused: async () => {} },
		onConfirmationsRefreshed: (rows: readonly NotificationV1[]) =>
			woken.push(rows.map(({ id }) => id)),
		kit: DOCUMENT_KIT,
	} as unknown as HostedDeps);
	/** What `act` made the page ask the server for, in order. */
	const during = async (act: () => unknown) => {
		asked.length = 0;
		settled.length = 0;
		woken.length = 0;
		await act();
		await chain;
		return [...asked];
	};
	return { state, store, parts, settled, woken, during, refresh: () => during(() => watcher()) };
}

const WHOLE = { closed: true };
const known = (generation: string) => ({ closed: true, known: generation });

it('names what it holds on an ordinary refresh alone, and wakes waiting confirmations on the short answer', async () => {
	const { state, store, parts, settled, woken, during, refresh } = await page();
	expect(await during(() => parts.begin())).toEqual([WHOLE]);
	expect(settled).toEqual(['g:1']);

	expect(await refresh()).toEqual([known('g:1')]);
	expect(settled).toEqual([]);
	expect(woken).toEqual([[WAITING.id]]);

	// The refresh after a call that changed the records, then an ordinary one again, which finds news of its own.
	state.generation = 'g:2';
	expect(await during(() => parts.send('project-create', {}, {} as never))).toEqual([WHOLE]);
	expect(await refresh()).toEqual([known('g:2')]);
	state.generation = 'g:3';
	expect(await refresh()).toEqual([known('g:2')]);
	expect(settled).toEqual(['g:3']);

	// While a refused snapshot's stop stands, only a whole snapshot may lift it.
	state.stale = 7;
	expect(await refresh()).toEqual([WHOLE]);
	expect(settled).toEqual(['g:3']);
	state.stale = undefined;
	expect(await refresh()).toEqual([known('g:3')]);

	// Another person, though the server's word for them is the same.
	state.person = 'bea';
	expect(await refresh()).toEqual([WHOLE]);
	expect(settled).toEqual(['g:3']);
	expect(await refresh()).toEqual([known('g:3')]);

	// Their own copy, with their one-time migration still to be marked in a settle.
	await store.remove(COPY_HOLDER.table, `${MIGRATION_MARKER_PREFIX}bea`);
	expect(await refresh()).toEqual([WHOLE]);
	expect(settled).toEqual(['g:3']);
	expect(await refresh()).toEqual([known('g:3')]);
});

it('takes no unchanged it did not ask for, or of another generation, and asks for the whole next', async () => {
	const { state, parts, settled, woken, during, refresh } = await page();
	state.answer = () => ({ success: true, data: { generation: 'g:1', unchanged: true } });
	await during(() => parts.begin());
	expect(settled.filter((generation) => generation !== '')).toEqual([]);
	expect(woken.flat()).toEqual([]);
	state.answer = undefined;
	expect(await refresh()).toEqual([WHOLE]);
	expect(settled).toEqual(['g:1']);

	state.answer = () => ({ success: true, data: { generation: 'g:other', unchanged: true } });
	expect(await refresh()).toEqual([known('g:1')]);
	expect(settled).toEqual([]);
	expect(woken).toEqual([]);
	state.answer = undefined;
	state.generation = 'g:2';
	expect(await refresh()).toEqual([WHOLE]);
	expect(settled).toEqual(['g:2']);
	expect(await refresh()).toEqual([known('g:2')]);

	// Not asked for, and of no generation at all.
	state.answer = () => ({ success: true, data: { unchanged: true } });
	expect(await during(() => parts.send('project-create', {}, {} as never))).toEqual([]);
	state.generation = 'g:3';
	expect(await during(() => parts.send('project-create', {}, {} as never))).toEqual([WHOLE]);
	expect(settled).toEqual([]);
	state.answer = undefined;
	expect(await refresh()).toEqual([WHOLE]);
	expect(settled).toEqual(['g:3']);
});

it.each([
	['from before it', 'VALIDATION_ERROR'],
	['whose body limit has no room for it', 'REQUEST_TOO_LARGE'],
])(
	'asks a server %s again at once without it, and not again on this page',
	async (_server, code) => {
		const { state, parts, settled, during, refresh } = await page();
		await during(() => parts.begin());
		state.answer = (input) => ('known' in input ? refusal(code) : undefined);
		state.generation = 'g:2';
		// The change arrives with the refresh that was refused, not one later.
		expect(await refresh()).toEqual([known('g:1'), WHOLE]);
		expect(settled).toEqual(['g:2']);
		expect(await refresh()).toEqual([WHOLE]);
		expect(settled).toEqual([]);
		state.generation = 'g:3';
		expect(await refresh()).toEqual([WHOLE]);
		expect(settled).toEqual(['g:3']);
	}
);

it('keeps asking by generation after a refresh that only failed', async () => {
	const { state, parts, during, refresh } = await page();
	await during(() => parts.begin());
	state.answer = () => refusal('SERVER_UNAVAILABLE');
	expect(await refresh()).toEqual([known('g:1')]);
	state.answer = undefined;
	expect(await refresh()).toEqual([known('g:1')]);
});
