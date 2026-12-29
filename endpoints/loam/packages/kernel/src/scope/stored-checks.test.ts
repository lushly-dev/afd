/**
 * #5933 with #6170: a document's access is decided from the stored project too, which another window may have closed or
 * archived. A call that refuses keeps its answer in a replay, whatever project the replay finds. A call that was let
 * through says so, after the store's answer, and a replay believes it over the cache and the store.
 */

import { type CommandResult, type JournalEntry, MemoryJournalSink } from '@lushly-dev/afd-core';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it } from 'vitest';
import { replayKernel } from '../testing.js';
import { documentsDeployment, documentsPorts } from '../testing-documents.js';
import type { LoamKernel } from '../types.js';
import { createScopedWorkspace } from './fixtures.js';

const kernels: LoamKernel[] = [];
afterEach(async () => {
	await Promise.all(kernels.splice(0).map((kernel) => kernel.dispose()));
});

const good = <T>(result: CommandResult<T>): T => {
	expect(result.success, JSON.stringify(result.error)).toBe(true);
	return result.data as T;
};
const signIn = async (kernel: LoamKernel, email: string) =>
	good(await kernel.call('auth-sign-in', { method: 'credentials', email, password: 'x' }));
const window = async (store: MemoryAdapter, empty: boolean, agentsAct = false) => {
	const made = await createScopedWorkspace({
		store,
		empty,
		agentsAct,
		journal: new MemoryJournalSink(),
		deployment: documentsDeployment(),
		ports: documentsPorts(),
	});
	kernels.push(made.kernel);
	return made;
};

const TABLES = ['project', 'document', 'app-probe', 'workspace-app'] as const;
async function copyOf(store: MemoryAdapter): Promise<MemoryAdapter> {
	const copy = new MemoryAdapter();
	for (const table of TABLES)
		for (const row of (await store.list<{ id: string }>(table)).data)
			await copy.create(table, structuredClone(row));
	return copy;
}

/** Two windows on one store. The first made Atlas and a note in it, so the second's journal holds neither. */
async function windows(agentsAct = false) {
	const store = new MemoryAdapter();
	const other = await window(store, false);
	await signIn(other.kernel, 'bob@example.com');
	const { id } = good(
		await other.kernel.call<{ id: string }>(
			'document-create',
			{ type: 'probe', title: 'Note' },
			{ scope: other.scopes.atlas }
		)
	);
	const mine = await window(store, true, agentsAct);
	await signIn(mine.kernel, 'alice@example.com');
	return { ...mine, scope: other.scopes.atlas, note: id, open: await copyOf(store), other };
}
type Windows = Awaited<ReturnType<typeof windows>>;

const CHANGES = [
	[
		'closed',
		'project-update',
		{ project: 'atlas', access: { mode: 'restricted', members: ['mock-user-bob@example.com'] } },
	],
	['archived', 'project-archive', { project: 'atlas' }],
] as const;
const CALLS = [
	['document-create', () => ({ type: 'probe', project: 'atlas' })],
	['document-rename', (document: string) => ({ document, title: 'Again' })],
	['document-trash', (document: string) => ({ document })],
	['probe-content-set', (document: string) => ({ document, text: 'Again' })],
] as const;
const WHO = ['a person', 'an agent that asks', 'an agent that acts'] as const;

const callOf = (made: Windows, who: (typeof WHO)[number]) =>
	who === 'a person' ? made.kernel : made.kernel.agent;

async function replayed({ journal }: Windows, store: MemoryAdapter, given?: JournalEntry[]) {
	const { report } = await replayKernel(given ?? (await journal.read()), {
		deployment: documentsDeployment(),
		ports: documentsPorts(),
		store: await copyOf(store),
	});
	return report.entries.filter(({ status }) => status !== 'same');
}

describe('#5933, #6170: a call refused for what another window did to its project', () => {
	it.each(
		CHANGES.flatMap(([what, name, input]) =>
			WHO.flatMap((who) =>
				CALLS.map(([command, given]) => [who, command, what, name, input, given] as const)
			)
		)
	)(
		'keeps the refusal of %s’s %s once Atlas is %s',
		async (who, command, what, name, input, given) => {
			const made = await windows(who === 'an agent that acts');
			good(await made.other.kernel.call(name, input));
			const answer = await callOf(made, who).call(command, given(made.note), { scope: made.scope });
			expect(answer.error?.code).toBe(
				what === 'archived'
					? 'PROJECT_ARCHIVED'
					: command === 'document-create'
						? 'PROJECT_NOT_FOUND'
						: 'DOCUMENT_NOT_FOUND'
			);
			const entry = (await made.journal.read()).findLast((one) => one.command === command);
			expect(entry?.context?.replay).toBe('recorded');
			expect(entry?.context?.passed).toBeUndefined();
			// The other window's change is in no entry here: the project is open again, or gone.
			expect(await replayed(made, made.open)).toEqual([]);
			expect(await replayed(made, new MemoryAdapter())).toEqual([]);
		}
	);

	it.each(CHANGES)(
		'checks project edits and document targets before asking once Atlas is %s',
		async (...row) => {
			const [what, name, input] = row;
			const made = await windows();
			const project = 'atlas';
			const source = good(
				await made.kernel.call<{ id: string }>('document-create', {
					project: 'beacon',
					type: 'probe',
					title: 'Source',
				})
			);
			good(await made.other.kernel.call(name, input));
			const code = what === 'closed' ? 'PROJECT_NOT_FOUND' : 'PROJECT_ARCHIVED';
			const edit = { project, purpose: what === 'closed' ? '' : 'Maps' };
			expect((await made.kernel.call('project-update', edit)).error?.code).toBe(code);
			for (const [command, args] of [
				['document-move', { project, document: source.id }],
				[
					'document-import',
					{
						project,
						type: 'probe',
						envelope: {
							loam_document: 1,
							type: 'probe',
							content_version: 2,
							title: 'Import',
							tags: [],
							content: { text: 'Note' },
						},
					},
				],
				['project-update', edit],
			] as const) {
				expect((await made.kernel.agent.call(command, args)).error?.code, command).toBe(code);
			}
			expect(await replayed(made, made.open)).toEqual([]);
		}
	);

	it.each(CHANGES)(
		'keeps the refusal of a write a person allowed once Atlas is %s',
		async (...row) => {
			const [, name, input] = row;
			const made = await windows();
			const asked = await made.kernel.agent.call('document-create', {
				type: 'probe',
				project: 'atlas',
			});
			expect(asked.error?.code).toBe('CONFIRMATION_PENDING');
			const details = asked.error?.details as { notification: string } | undefined;
			good(await made.other.kernel.call(name, input));
			const act = { notification: details?.notification, answer: 'confirm' };
			good(await made.kernel.call('notification-act', act));
			const run = (await made.journal.read()).findLast((one) => one.command === 'document-create');
			expect(run?.result.success).toBe(false);
			expect(run?.context?.replay).toBe('recorded');
			const documents = (await made.store.list('document')).data;
			expect(documents).toHaveLength(1);
			expect(await replayed(made, made.open)).toEqual([]);
		}
	);
});

describe('#5933, #6170: a call let through by the cache and the store', () => {
	const OWN = [
		['closed', 'access'],
		['archived', 'status'],
	] as const;

	/** Runs `then` once as the store is about to write a document, and holds that write until it is done. */
	const beforeWrite = (store: MemoryAdapter, then: () => Promise<void>) => {
		const batch = store.batchTyped.bind(store);
		let done = false;
		store.batchTyped = (async (ops: Parameters<MemoryAdapter['batchTyped']>[0]) => {
			if (!done && ops.some(({ table }) => table === 'document')) {
				done = true;
				await then();
			}
			return batch(ops);
		}) as typeof store.batchTyped;
	};

	it.each(OWN)('is believed over both once Atlas is %s', async (what, check) => {
		const made = await windows();
		const { kernel, scope } = made;
		const [, name, input] = CHANGES[what === 'closed' ? 0 : 1];
		let changedFrom = 0;
		beforeWrite(made.store as MemoryAdapter, async () => {
			changedFrom = (await made.journal.read()).length + 1;
			// Only a person who stays on it may close a project, so the other person does, in this window.
			await kernel.call('auth-sign-out');
			await signIn(kernel, 'bob@example.com');
			good(await kernel.call(name, input));
		});
		good(await kernel.call('document-rename', { document: made.note, title: 'Again' }, { scope }));
		const entry = (await made.journal.read()).findLast((one) => one.command === 'document-rename');
		expect(entry?.context?.passed).toEqual([`${check}:${scope.project}`]);
		expect(entry?.context?.replay).toBeUndefined();
		expect(await replayed(made, made.open)).toEqual([]);
		// Closed or archived before the journal starts, so the replay's cache and its store would both refuse the write.
		const project = await (made.store as MemoryAdapter).get('project', scope.project as string);
		await made.open.update('project', scope.project as string, project as object);
		const from = entry?.seq as number;
		const entries = (await made.journal.read())
			.filter((one) => one.seq === from || one.seq < changedFrom)
			.map((one, index) => ({ ...one, seq: index + 1 })) as JournalEntry[];
		expect(entries.at(-1)?.command).toBe('document-rename');
		expect(await replayed(made, made.open, entries)).toEqual([]);
		// Its entry's word alone lets it through.
		const { passed: _passed, ...context } = entry?.context ?? {};
		const without = entries.with(-1, { ...(entries.at(-1) as JournalEntry), context });
		await expect(replayed(made, made.open, without)).rejects.toMatchObject({
			code: 'REPLAY_DIVERGED',
		});
	});

	it.each(CHANGES)(
		'replays from its own journal when another window left it %s',
		async (...row) => {
			const [, name, input] = row;
			const made = await windows();
			beforeWrite(made.store as MemoryAdapter, async () => {
				good(await made.other.kernel.call(name, input));
			});
			const { note: document, scope } = made;
			good(await made.kernel.call('document-rename', { document, title: 'Again' }, { scope }));
			const next = await made.kernel.call('document-rename', { document, title: 'No' }, { scope });
			expect(next.success).toBe(false);
			expect(await replayed(made, made.open)).toEqual([]);
		}
	);
});
