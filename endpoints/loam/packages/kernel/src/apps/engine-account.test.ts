/**
 * What a declaring engine is told about a call (#5639): `caller_identity` on its entry adds `dev.loam/account` and
 * `dev.loam/callingApp`, each only when named. An entry without it gets exactly the request it got before, and no
 * account ID is made for it.
 */
import type { CommandContext } from '@lushly-dev/afd-core';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import type { ManifestV1, ProjectionV4 } from '@lushly-dev/loam-manifest';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { describe, expect, it, vi } from 'vitest';
import { createKernelParts } from '../kernel.js';
import { LocalAuthAdapter } from '../local-auth.js';
import { createFixedEnvironment, createFixturePorts } from '../testing.js';
import type { KernelPorts, McpToolCallResult, MountTransport } from '../types.js';
import { createEngineIdentity, ENGINE_ACCOUNT_TABLE } from './engine-account.js';

const ACCOUNT = /^acct_[0-9a-f]{32}$/;
const engineApp = (id: string): ManifestV1 =>
	({
		manifest_version: 1,
		protocol: 1,
		plugin: {
			id,
			title: id,
			version: '0.1.0',
			description: 'An engine, for these tests.',
			kind: 'mounted',
			domains: [id],
		},
		mount: { prefix: id, transport: 'http' },
	}) as ManifestV1;

/** An engine that records each call's `_meta`, and can refuse any key it does not know. */
function engine(known?: readonly string[]) {
	const metas: Array<Record<string, unknown> | undefined> = [];
	const answer = (data: unknown): McpToolCallResult => ({
		structuredContent: { success: true, data },
	});
	const transport: MountTransport = {
		connect: async () => ({ protocolVersion: '2025-11-25' }),
		listTools: () => Promise.reject(new Error('Discovery lists no tools')),
		async callTool(tool, args, _signal, meta) {
			if (tool === 'afd-help')
				return answer({
					toolStrategy: 'hybrid',
					firstClassTools: ['job-list'],
					commands: [{ name: 'job-list' }],
				});
			if (tool === 'afd-detail')
				return answer(
					(args as { command: string[] }).command.map((name) => ({
						name,
						found: true,
						callable: true,
						mutation: false,
						description: 'Lists jobs',
						inputSchema: { type: 'object' },
					}))
				);
			metas.push(meta);
			if (known && Object.keys(meta ?? {}).some((key) => !known.includes(key)))
				throw new Error('unknown metadata');
			return answer({});
		},
		close: async () => {},
	};
	return { transport, metas };
}

async function boot(
	entries: Record<string, { identity?: string[]; engine: ReturnType<typeof engine> }>,
	store = new MemoryAdapter(),
	generation = 'test',
	save?: (contents: string) => void
) {
	const packages = Object.fromEntries(
		Object.keys(entries).map((id) => [`apps/${id}/`, { manifest: engineApp(id) }])
	);
	const ports: KernelPorts = {
		...createFixturePorts(packages),
		mountTransport: async (entry) =>
			(entries[entry.instance] as { engine: ReturnType<typeof engine> }).engine.transport,
	};
	const journal = new MemoryJournalSink();
	const { kernel } = await createKernelParts({
		store,
		storeKind: 'memory',
		journal,
		auth: new LocalAuthAdapter(),
		environment: createFixedEnvironment(),
		host: 'test',
		ports,
		...(save
			? {
					localWorkspace: {
						persistence: Promise.resolve('persistent' as const),
						snapshot: async () => [
							{ table: 'documents', row: { id: 'd' } },
							...(await store.list(ENGINE_ACCOUNT_TABLE)).data.map((row) => ({
								table: ENGINE_ACCOUNT_TABLE,
								row,
							})),
						],
						save: (_name: string, contents: string) => save(contents),
					},
				}
			: {}),
		deployment: {
			deployment_version: 4,
			generation,
			workspace: { id: 'personal', name: 'Personal' },
			sandbox_origin: null,
			host: { kind: 'desktop' },
			apps: Object.entries(entries).map(([id, { identity }]) => ({
				instance: id,
				app: id,
				package: `apps/${id}/`,
				prefix: id,
				audience: 'person',
				transport: 'http',
				route: `mounts/${id}/mcp`,
				...(identity ? { caller_identity: identity } : {}),
			})),
		} as unknown as ProjectionV4,
	});
	await kernel.startInstances();
	const signIn = (email: string) =>
		kernel.call('auth-sign-in', { method: 'credentials', email, password: 'x' });
	return { kernel, journal, store, signIn };
}

const accountOf = (meta: Record<string, unknown> | undefined) =>
	meta?.['dev.loam/account'] as { state: string; id?: string; source?: string } | undefined;

describe('an engine that declares caller_identity (#5639)', () => {
	it('is told each value it names, and no other', async () => {
		const jobs = engine();
		const mail = engine();
		const both = engine();
		const { kernel, signIn } = await boot({
			jobs: { identity: ['account'], engine: jobs },
			mail: { identity: ['calling-app'], engine: mail },
			both: { identity: ['calling-app', 'account'], engine: both },
		});
		await signIn('ada@example.com');
		for (const id of ['jobs', 'mail', 'both'])
			expect((await kernel.call(`${id}-job-list`, {})).success).toBe(true);
		expect(accountOf(jobs.metas[0])).toEqual({
			state: 'signed-in',
			id: expect.stringMatching(ACCOUNT),
			source: 'local',
		});
		expect(jobs.metas[0]).not.toHaveProperty('dev.loam/callingApp');
		expect(mail.metas[0]?.['dev.loam/callingApp']).toEqual({ kind: 'shell' });
		expect(mail.metas[0]).not.toHaveProperty('dev.loam/account');
		expect(Object.keys(both.metas[0] ?? {}).sort()).toEqual([
			'dev.loam/account',
			'dev.loam/callerKind',
			'dev.loam/callingApp',
			'dev.loam/scope',
		]);
		await kernel.dispose();
	});

	it('says signed out, and makes no ID, while no one is signed in', async () => {
		const jobs = engine();
		const { kernel, store } = await boot({ jobs: { identity: ['account'], engine: jobs } });
		expect((await kernel.call('jobs-job-list', {})).success).toBe(true);
		expect(accountOf(jobs.metas[0])).toEqual({ state: 'signed-out' });
		expect((await store.list(ENGINE_ACCOUNT_TABLE)).total).toBe(0);
		await kernel.dispose();
	});

	it('keeps two accounts apart, each with one ID across sign-outs and restarts', async () => {
		const jobs = engine();
		const store = new MemoryAdapter();
		const first = await boot({ jobs: { identity: ['account'], engine: jobs } }, store);
		for (const email of ['ada@example.com', 'bo@example.com', 'ada@example.com']) {
			await first.signIn(email);
			await first.kernel.call('jobs-job-list', {});
			await first.kernel.call('auth-sign-out');
		}
		await first.kernel.dispose();
		const second = await boot({ jobs: { identity: ['account'], engine: jobs } }, store);
		await second.signIn('ada@example.com');
		await second.kernel.call('jobs-job-list', {});
		const [ada, bo, again, restarted] = jobs.metas.map((meta) => accountOf(meta)?.id);
		expect(ada).toMatch(ACCOUNT);
		expect(bo).not.toBe(ada);
		expect([again, restarted]).toEqual([ada, ada]);
		await second.kernel.dispose();
	});

	it('gives two engines different IDs for one person, with no name or email in either', async () => {
		const jobs = engine();
		const mail = engine();
		const { kernel, signIn, journal } = await boot({
			jobs: { identity: ['account'], engine: jobs },
			mail: { identity: ['account'], engine: mail },
		});
		await signIn('ada@example.com');
		await kernel.call('jobs-job-list', {});
		await kernel.call('mail-job-list', {});
		const ids = [jobs, mail].map(({ metas }) => accountOf(metas[0])?.id as string);
		expect(ids[0]).not.toBe(ids[1]);
		expect(JSON.stringify([jobs.metas, mail.metas])).not.toMatch(/ada@|example|mock-user/);
		const journaled = JSON.stringify(await journal.read());
		for (const id of ids) expect(journaled).not.toContain(id);
		await kernel.dispose();
	});

	it('counts an agent as the person it acts for', async () => {
		const jobs = engine();
		const { kernel, signIn } = await boot({ jobs: { identity: ['account'], engine: jobs } });
		await signIn('ada@example.com');
		await kernel.call('jobs-job-list', {});
		await kernel.call('autonomy-set', { level: 'workspace', instance: 'jobs', mode: 'act' });
		expect((await kernel.agent.call('jobs-job-list', {})).success).toBe(true);
		expect(jobs.metas[1]?.['dev.loam/callerKind']).toBe('agent');
		expect(accountOf(jobs.metas[1])).toEqual(accountOf(jobs.metas[0]));
		await kernel.dispose();
	});

	it('refuses the call as retryable, never as signed out, when its ID cannot be read', async () => {
		const jobs = engine();
		const store = new MemoryAdapter();
		const { kernel, signIn } = await boot({ jobs: { identity: ['account'], engine: jobs } }, store);
		await signIn('ada@example.com');
		const get = store.get.bind(store);
		const broken = vi
			.spyOn(store, 'get')
			.mockImplementation((table: string, id: string) =>
				table === ENGINE_ACCOUNT_TABLE ? Promise.reject(new Error('disk')) : get(table, id)
			);
		const refused = await kernel.call('jobs-job-list', {});
		expect(refused.error).toMatchObject({ code: 'MOUNT_ACCOUNT_UNAVAILABLE', retryable: true });
		expect(jobs.metas).toEqual([]);
		broken.mockRestore();
		expect((await kernel.call('jobs-job-list', {})).success).toBe(true);
		await kernel.dispose();
	});
});

describe('an engine that declares nothing (#5639)', () => {
	it("gets exactly today's request, and no account ID is made, though it rejects unknown metadata", async () => {
		const strict = engine(['dev.loam/scope', 'dev.loam/callerKind']);
		const { kernel, signIn, store } = await boot({ jobs: { engine: strict } });
		await signIn('ada@example.com');
		expect((await kernel.call('jobs-job-list', {})).success).toBe(true);
		expect(strict.metas).toEqual([
			{ 'dev.loam/scope': { workspace: 'personal' }, 'dev.loam/callerKind': 'person' },
		]);
		expect((await store.list(ENGINE_ACCOUNT_TABLE)).total).toBe(0);
		await kernel.dispose();
	});

	it('starts on a store that holds an account ID, and leaves the record as it was', async () => {
		const store = new MemoryAdapter();
		const declared = await boot({ jobs: { identity: ['account'], engine: engine() } }, store);
		await declared.signIn('ada@example.com');
		await declared.kernel.call('jobs-job-list', {});
		await declared.kernel.dispose();
		const before = await store.list(ENGINE_ACCOUNT_TABLE);
		expect(before.total).toBe(1);
		const plain = await boot({ jobs: { engine: engine() } }, store);
		expect((await plain.kernel.call('jobs-job-list', {})).success).toBe(true);
		expect(await store.list(ENGINE_ACCOUNT_TABLE)).toEqual(before);
		await plain.kernel.dispose();
	});
});

describe('going back to an older Loam and forward again (#5639)', () => {
	it('keeps each app, what a person set on it and its account ID through a start with every plugin off', async () => {
		const store = new MemoryAdapter();
		const jobs = engine();
		const entries = { jobs: { identity: ['account'], engine: jobs } };
		const newer = await boot(entries, store);
		await newer.signIn('ada@example.com');
		await newer.kernel.call('jobs-job-list', {});
		const set = await newer.kernel.call('workspace-app-set', {
			instance: 'jobs',
			title: 'My jobs',
		});
		expect(set.success, JSON.stringify(set.error)).toBe(true);
		await newer.kernel.dispose();
		const rows = async (table: string) =>
			(await store.list<Record<string, unknown>>(table)).data.map(
				({ listed: _listed, updatedAt: _at, updatedBy: _by, ...row }) => row
			);
		const apps = await rows('workspace-app');
		const ids = await rows(ENGINE_ACCOUNT_TABLE);
		expect([apps.length, ids.length]).toEqual([1, 1]);

		// What an older Loam that cannot read the installed manifest starts with: its own empty deployment.
		const older = await boot({}, store, 'bundled');
		expect((await older.kernel.call('jobs-job-list', {})).success).toBe(false);
		await older.kernel.dispose();
		expect([await rows('workspace-app'), await rows(ENGINE_ACCOUNT_TABLE)]).toEqual([apps, ids]);

		const again = await boot(entries, store);
		await again.signIn('ada@example.com');
		expect((await again.kernel.call('jobs-job-list', {})).success).toBe(true);
		expect(accountOf(jobs.metas[1])).toEqual(accountOf(jobs.metas[0]));
		const [app] = (await store.list<{ listed: unknown }>('workspace-app')).data;
		expect(app?.listed).toBe('test');
		await again.kernel.dispose();
	});
});

describe('the workspace export (#5639)', () => {
	it('leaves out the IDs', async () => {
		const saved: string[] = [];
		const { kernel, signIn, store } = await boot(
			{ jobs: { identity: ['account'], engine: engine() } },
			undefined,
			'test',
			(contents) => saved.push(contents)
		);
		await signIn('ada@example.com');
		await kernel.call('jobs-job-list', {});
		const [row] = (await store.list<{ account: string }>(ENGINE_ACCOUNT_TABLE)).data;
		expect(row?.account).toMatch(ACCOUNT);
		expect((await kernel.call('workspace-export')).success).toBe(true);
		expect(JSON.parse(saved[0] as string).records).toEqual([
			{ table: 'documents', row: { id: 'd' } },
		]);
		await kernel.dispose();
	});
});

describe('createEngineIdentity', () => {
	const record = { instance: 'jobs', app: 'jobs' };
	const identity = (
		caller_identity: unknown,
		extra: Partial<Parameters<typeof createEngineIdentity>[0]> = {}
	) =>
		createEngineIdentity({
			entry: { caller_identity },
			record,
			store: new MemoryAdapter(),
			workspace: 'personal',
			source: 'local',
			relayed: false,
			appOf: (instance) => ({ tasks: 'tasks', board2: 'board' })[instance],
			...extra,
		});
	const from = (fields: Record<string, unknown>) => fields as unknown as CommandContext;

	it('names the app that called, by its record, and says nothing of one it cannot place', async () => {
		const of = identity(['calling-app']);
		expect(await of?.call(from({ caller: 'board2' }))).toEqual({
			'dev.loam/callingApp': { kind: 'app', app: 'board', instance: 'board2' },
		});
		expect(await of?.call(from({ caller: 'tasks' }))).toEqual({
			'dev.loam/callingApp': { kind: 'app', app: 'tasks', instance: 'tasks' },
		});
		expect(await of?.call(from({ caller: 'gone' }))).toEqual({});
	});

	it('is nothing for an undeclared entry, and for a relayed one whatever it says', () => {
		expect(identity(undefined)).toBeUndefined();
		expect(identity([])).toBeUndefined();
		expect(identity(['account', 'calling-app'], { relayed: true })).toBeUndefined();
	});

	it('gives two first calls at once the same ID, and refuses a record it cannot read as one', async () => {
		const store = new MemoryAdapter();
		const actor = { kind: 'human', id: 'ada' };
		// Two pages of one profile share the store, not the runtime.
		const pages = [identity(['account'], { store }), identity(['account'], { store })];
		const [one, two] = await Promise.all(pages.map((page) => page?.call(from({ actor }))));
		expect(one).toEqual(two);
		const [row] = (await store.list<{ id: string }>(ENGINE_ACCOUNT_TABLE)).data;
		await store.update(ENGINE_ACCOUNT_TABLE, row?.id as string, { account: 'ada@example.com' });
		await expect(pages[0]?.call(from({ actor }))).rejects.toMatchObject({
			code: 'MOUNT_ACCOUNT_UNAVAILABLE',
		});
	});

	it("gives another plugin's engine an ID of its own, though it brings an app of the same id", async () => {
		const store = new MemoryAdapter();
		const actor = { kind: 'human', id: 'ada' };
		const of = (plugin?: string) =>
			identity(['account'], { store, entry: { caller_identity: ['account'], plugin } })?.call(
				from({ actor })
			);
		const [mail, other, none] = [await of('mail'), await of('other'), await of()];
		expect(await of('mail')).toEqual(mail);
		expect(new Set([mail, other, none].map((meta) => JSON.stringify(meta))).size).toBe(3);
	});

	it('gives a subscription the account alone, since no app made it', async () => {
		const of = identity(['account', 'calling-app']);
		expect(Object.keys((await of?.subscription('ada')) ?? {})).toEqual(['dev.loam/account']);
		expect(await of?.subscription(undefined)).toEqual({
			'dev.loam/account': { state: 'signed-out' },
		});
		expect(await identity(['calling-app'])?.subscription('ada')).toEqual({});
	});
});
