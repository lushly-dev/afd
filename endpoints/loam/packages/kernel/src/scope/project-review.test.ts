/** Where a project stands, part by part: `project-review-get` (#5769). */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import type { DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTaint } from '../copilot/taint.js';
import {
	createScopedWorkspace,
	createTestKernel,
	replayKernel,
	type ScopedWorkspace,
	type ScopedWorkspaceOptions,
} from '../testing.js';
import { documentsDeployment, documentsPorts } from '../testing-documents.js';
import type { LoamKernel, ProjectV1 } from '../types.js';
import { type ProjectReviewV1, projectReview } from './project-review-rows.js';
import type { ProjectWorkListV1 } from './project-work-rows.js';

const kernels: LoamKernel[] = [];
afterEach(async () => {
	await Promise.all(kernels.splice(0).map((kernel) => kernel.dispose()));
});

const INES = 'mock-user-ines@example.com';
const TOM = 'mock-user-tom@example.com';
const probe = () => ({ deployment: documentsDeployment(), ports: documentsPorts() });
const provider = (): Pick<ScopedWorkspaceOptions, 'identity' | 'membership'> => ({
	identity: { mode: 'provider', organization: 'acme', path: 'api/auth', methods: ['password'] },
	membership: {
		mode: 'provider',
		members: new Map([
			[INES, 'owner'],
			[TOM, 'member'],
		]),
		digest: 'd1',
	},
});

/** A team of two, and Shop, made of a logo and a home page. */
async function shop() {
	const auth = new MockAuthAdapter();
	const person = (id: string, name: string, role: string) => ({
		id,
		memberId: `m-${name}`,
		name,
		image: null,
		role,
		email: `${name}@example.com`,
	});
	const people = [person(INES, 'Ines Ruiz', 'owner'), person(TOM, 'Tom Ek', 'member')];
	const members = vi.fn(async () => ({ people, total: people.length }));
	Object.assign(auth, { account: { members }, organization: {} });
	const workspace: ScopedWorkspace = await createScopedWorkspace({
		empty: true,
		auth,
		...probe(),
		...provider(),
	});
	const { kernel } = workspace;
	kernels.push(kernel);
	const as = async (name: 'ines' | 'tom') => {
		await kernel.call('auth-sign-out');
		await kernel.call('auth-sign-in', {
			method: 'credentials',
			email: `${name}@example.com`,
			password: 'x',
		});
		await kernel.call('scope-set', { project: 'shop' });
	};
	await as('ines');
	await kernel.call('project-create', { name: 'Shop', purpose: 'Sell candles' });
	await kernel.call('scope-set', { project: 'shop' });
	const { data } = await kernel.call<ProjectV1>('project-update', {
		project: 'shop',
		parts: [{ title: 'Logo' }, { title: 'Home page' }],
	});
	const [logo, home] = (data?.parts ?? []).map(({ id }) => id) as [string, string];
	const make = async (title: string, part?: string): Promise<string> => {
		const made = await kernel.call<DocumentRecordV1>('document-create', {
			type: 'probe',
			title,
			...(part && { part }),
		});
		expect(made.error).toBeFalsy();
		return made.data?.id as string;
	};
	const review = async (project = 'shop') =>
		(await kernel.call<ProjectReviewV1>('project-review-get', { project })).data as ProjectReviewV1;
	return { ...workspace, as, members, id: data?.id as string, logo, home, make, review };
}

describe('where a project stands', () => {
	it('tells of each part, its latest work and who is on it, and of every document and its part', async () => {
		const made = await shop();
		const { kernel, logo, home, make, review, journal } = made;
		const mark = await make('Mark', logo);
		await made.as('tom');
		const sketch = await make('Sketch', logo);
		const plan = await make('Plan');
		const gone = await make('Gone', home);
		await kernel.call('document-trash', { document: gone });
		await kernel.call('project-update', { project: 'shop', parts: [{ id: logo, ready: true }] });
		const found = await review();
		expect(found.project).toMatchObject({
			name: 'Shop',
			purpose: 'Sell candles',
			access: { mode: 'workspace' },
		});
		expect(found.project).not.toHaveProperty('parts');
		expect(found.parts).toEqual([
			{
				id: logo,
				title: 'Logo',
				ready: true,
				latest: {
					document: sketch,
					title: 'Sketch',
					type: 'probe',
					at: expect.any(Number),
					by: TOM,
					made: true,
				},
				people: [TOM, INES],
				documents: 2,
			},
			{ id: home, title: 'Home page', ready: false, latest: null, people: [], documents: 0 },
		]);
		expect(found.documents.map(({ document, part }) => [document, part])).toEqual([
			[plan, null],
			[sketch, logo],
			[mark, logo],
		]);
		expect(found.total).toBe(3);
		expect(found.people).toEqual([
			{ id: TOM, name: 'Tom Ek' },
			{ id: INES, name: 'Ines Ruiz' },
		]);
		expect(found.teamRead).toBe(true);
		// The hub is told how far it is, and not of each part.
		const { data } = await kernel.call<ProjectWorkListV1>('project-work-list');
		expect(data?.projects[0]?.parts).toEqual({ ready: 1, total: 2 });
		const { report } = await replayKernel(await journal.read(), { ...probe(), ...provider() });
		expect(report.diverged).toBe(false);
	});

	it('counts a document in no part once its part is taken out, and in it again once that is undone', async () => {
		const { kernel, logo, make, review } = await shop();
		await make('Mark', logo);
		const out = await kernel.call('project-update', {
			project: 'shop',
			parts: [{ id: logo, remove: true }],
		});
		expect((await review()).documents[0]?.part).toBeNull();
		await kernel.call('project-update', out.undoArgs);
		expect((await review()).documents[0]?.part).toBe(logo);
		expect((await review()).parts[0]?.documents).toBe(1);
	});

	it('answers a project closed to the caller, while the team is read too, as one that is not there', async () => {
		const { kernel, as, members, id, journal } = await shop();
		const ask = () => kernel.call('project-review-get', { project: 'shop' });
		const missing = await kernel.call('project-review-get', { project: 'nowhere' });
		expect(missing.error?.code).toBe('PROJECT_NOT_FOUND');
		// Its owner gives it to Tom alone while their own agent reads, which closes it to that agent.
		const answer = members.getMockImplementation() as () => Promise<never>;
		let release = (): void => {};
		members.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					release = () => resolve(answer());
				})
		);
		const { length } = members.mock.calls;
		const reading = kernel.agent.call('project-review-get', { project: 'shop' });
		await vi.waitFor(() => expect(members.mock.calls.length).toBeGreaterThan(length));
		const access = { mode: 'restricted', members: [TOM] };
		expect((await kernel.call('project-update', { project: id, access })).error).toBeFalsy();
		release();
		expect((await reading).error).toEqual(missing.error);
		expect((await ask()).error).toEqual(missing.error);
		await as('tom');
		expect((await ask()).success).toBe(true);
		const { report } = await replayKernel(await journal.read(), { ...probe(), ...provider() });
		expect(report.diverged).toBe(false);
	});

	it.each([
		['whose names the journal writes at their longest', '\u0001', 200],
		['of whom most worked in some part', '字', 250],
		['whose names leave little room beside them', '字', 151],
	])(
		'keeps within what the journal keeps whole, telling of every part and its latest work, with people %s',
		async (_who, letter, team) => {
			const { kernel, store, members, id, review } = await shop();
			const long = (text: string, length: number) => text + letter.repeat(length - text.length);
			const { data } = await kernel.call<ProjectV1>('project-update', {
				project: 'shop',
				parts: Array.from({ length: 22 }, (_, at) => ({ title: long(`${at}`, 80) })),
			});
			const everyone = Array.from({ length: team }, (_, at) => ({
				id: long(`m${at}`, 60),
				memberId: `m${at}`,
				name: long(`Member ${at}`, 200),
				image: null,
				role: 'member',
				email: `${at}@example.com`,
			}));
			members.mockImplementation((async () => ({ people: everyone, total: team })) as never);
			const parts = data?.parts ?? [];
			for (let at = 0; at < 480; at++)
				await store.create('document', {
					id: `doc_${at}`,
					workspace: 'personal',
					type: 'probe',
					title: long(`Page ${at}`, 200),
					scope: { workspace: 'personal', project: id },
					scopeKey: `p:${id}`,
					part: parts[at % 24]?.id,
					status: 'active',
					createdAt: at,
					updatedAt: at,
					createdBy: everyone[at % team]?.id,
					updatedBy: everyone[at % team]?.id,
				} as never);
			const found = await review();
			expect(Buffer.byteLength(JSON.stringify(found))).toBeLessThanOrEqual(192 * 1024);
			expect(found.parts).toHaveLength(24);
			for (const part of found.parts) {
				expect(part.latest).not.toBeNull();
				expect(found.documents.map((each) => each.document)).toContain(part.latest?.document);
			}
			expect(found.total).toBe(480);
			const named = new Set(found.people.map(({ id }) => id));
			for (const { by } of found.documents) expect(named.has(by)).toBe(true);
		}
	);

	it('tells of the latest work in a quiet part as in a busy one, and that one with none but archived work has none to show', async () => {
		const { kernel, logo, home, make, review } = await shop();
		const { data } = await kernel.call<ProjectV1>('project-update', {
			project: 'shop',
			parts: [{ title: 'Film' }],
		});
		const film = data?.parts?.[2]?.id as string;
		const quiet = await make('Home page', home);
		await kernel.call('document-update', {
			document: await make('Reel', film),
			status: 'archived',
		});
		for (let at = 0; at < 14; at++) await make(`Mark ${at}`, logo);
		const loose = await make('Loose');
		const found = await review();
		expect(found.documents.map(({ part }) => part)).toEqual([null, ...Array(12).fill(logo), home]);
		expect(found.documents[0]?.document).toBe(loose);
		expect(found.documents.at(-1)?.document).toBe(quiet);
		expect(found.total).toBe(16);
		expect(found.parts.map(({ documents, latest }) => [documents, latest?.document])).toEqual([
			[14, found.documents[1]?.document],
			[1, quiet],
			[0, undefined],
		]);
	});

	it('marks a copilot’s session by what the apps that wrote the titles it is given had read', async () => {
		const { kernel, store, logo, home, make } = await shop();
		const { data } = await kernel.call<ProjectV1>('project-get', { project: 'shop' });
		// `mail` is mounted, and what `memo` wrote after it read there is its words.
		const taint = createTaint({
			store,
			sessionTable: 'copilot-session',
			commandOf: (name) => ({
				instance: name.split('-')[0] as string,
				mounted: name.startsWith('mail-'),
				labels: 'per-part' as const,
			}),
			mountWordsOf: () => ({ whole: [], vouched: [] }),
			personOf: () => 'local',
			now: () => 2,
		});
		const ok = async () => ({ success: true, data: {} });
		await taint.record('mail-read', {}, { caller: 'memo' } as never, ok);
		const sources = async (session: string) => {
			await store.create('copilot-session', { id: session, taint: [] } as never);
			const context = { trace: { session, turn: 1, call: 'cpc_1' }, traceId: 't1' } as never;
			await taint.record('project-review-get', {}, context, () =>
				projectReview(
					{
						store,
						apps: () => ({ summaries: () => [] }) as never,
						scope: {
							workspace: { id: 'personal' },
							project: () => data,
							allows: () => true,
						} as never,
						run: (async () => ({ success: true, data: { people: [], total: 0 } })) as never,
					},
					{ project: 'shop' },
					context
				)
			);
			return taint.sourcesOf(session);
		};
		const theirs = await make('Theirs', logo);
		const later = await make('Mine', home);
		expect(await sources('cps_0000000000000a01')).toEqual([]);
		// The only title given of an older part's work, and one of a document in another.
		for (const [at, document] of [theirs, later].entries()) {
			await store.update('document', document, { writers: { title: 'memo' } } as never);
			expect(await sources(`cps_0000000000000b0${at}`)).toEqual(['mail']);
			await store.update('document', document, { writers: {} } as never);
		}
	});

	it('does not admit a project created in another kernel in list, search, open or work-list (#6170)', async () => {
		const store = new MemoryAdapter();
		const windowA = await createScopedWorkspace({ store, ...probe() });
		kernels.push(windowA.kernel);
		const windowB = await createTestKernel({ store, ...probe() });
		kernels.push(windowB.kernel);

		const newbie = await windowB.kernel.call<ProjectV1>('project-create', { name: 'Newbie' });
		expect(newbie.error).toBeFalsy();
		const newbieScope = { workspace: 'personal', project: (newbie.data as ProjectV1).id };
		const newbieDoc = (
			await windowB.kernel.call<DocumentRecordV1>(
				'document-create',
				{ type: 'probe', title: 'Newbie plan' },
				{ scope: newbieScope }
			)
		).data as DocumentRecordV1;

		expect(
			(
				await windowA.kernel.call<{ documents: DocumentRecordV1[] }>('document-list', {
					project: 'all',
				})
			).data?.documents.map((doc) => doc.id)
		).toEqual([]);
		expect(
			(
				await windowA.kernel.call<{ items: Array<{ kind?: string }> }>('palette-search', {
					query: 'Newbie plan',
				})
			).data?.items.filter((item) => item.kind === 'document')
		).toEqual([]);
		expect(
			(await windowA.kernel.call('document-get', { document: newbieDoc.id })).error?.code
		).toBe('DOCUMENT_NOT_FOUND');
		expect(
			(await windowA.kernel.call('document-open', { document: newbieDoc.id })).error?.code
		).toBe('DOCUMENT_NOT_FOUND');
		expect(
			(await windowA.kernel.call<ProjectWorkListV1>('project-work-list', {})).data?.projects.map(
				(p) => p.id
			)
		).not.toContain(newbieScope.project);
	});
});
