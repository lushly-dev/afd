/**
 * Phase 5 step 17c (spec 10.2.4, P5-C6, T11, T19, T36): the hosted copilot on the server kernel. The reserved
 * `copilot` principal is admitted only as `{ kind: 'agent', id: 'copilot', onBehalfOf: person }` with `copilot: true`
 * and no agent record; `callAs` runs it on `interface: 'agent'` under the server's enforcement: autonomy rows, the
 * destructive ceiling, the main frame's taint narrowing `act` to `ask`, `sntf_*` confirmations in the person's shared
 * `copilot:<person>` bucket (T11) bound to the copilot session (T19), confirmed through the person's `notification-act`
 * and run again as the copilot, journaled as it, with `HUMAN_REQUIRED` and `OWNER_REQUIRED` as defence in depth.
 */

import { DatabaseSync } from 'node:sqlite';
import { type CommandResult, MemoryJournalSink, success } from '@lushly-dev/afd-core';
import {
	createFixedEnvironment,
	createSeededRandom,
	createSteppingClock,
	scopedDeployment,
	scopedPorts,
	seedProjects,
} from '@lushly-dev/loam-kernel/testing';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { providerKeys } from './mcp.js';
import { createServerKernel, type ServerKernel } from './server.js';
import { createTestProvider } from './testing/provider.js';

const ORIGIN = 'https://acme.example';
const ISSUER = `${ORIGIN}/api/auth`;
const PASSWORD = 'correct horse battery staple';
const SESSION_A = 'cps_0123456789abcdef';
const SESSION_B = 'cps_fedcba9876543210';

const database = new DatabaseSync(':memory:');
let provider: Awaited<ReturnType<typeof createTestProvider>>;
let serverKernel: ServerKernel;
let store: MemoryAdapter;
let journal: MemoryJournalSink;
let people: Record<string, string>;
let purges = 0;

const MANIFEST = {
	manifest_version: 4,
	protocol: 1,
	plugin: {
		id: 'demo',
		title: 'Demo',
		version: '1.0.0',
		description: 'Destructive command test fixture.',
		kind: 'native',
		domains: ['demo'],
	},
	native: { entry: 'dist/native.js' },
	grants: [{ name: 'store', reason: 'Destructive test purge.' }],
	commands: [
		{
			name: 'demo-purge',
			title: 'Purge',
			description: 'Destructive test purge.',
			effects: ['store-write'],
			destructive: true,
			input_schema: {
				type: 'object',
				properties: { target: { type: 'string' } },
				required: ['target'],
				additionalProperties: false,
			},
		},
	],
	ui: { surfaces: { main: { element: 'demo-main' } } },
};

const roleOf = (person: string) => (person === people['olu@example.com'] ? 'owner' : 'member');

async function asHuman<T = unknown>(
	person: string,
	command: string,
	input: unknown = {},
	scope: { workspace: string; project?: string } = { workspace: 'personal' }
): Promise<CommandResult<T>> {
	const { admitPrincipal, callAs, retirePrincipal } = serverKernel.parts;
	if (!admitPrincipal || !callAs) throw new Error('missing principal gate');
	const principal = admitPrincipal({
		actor: { kind: 'human', id: person },
		person,
		role: roleOf(person),
		digest: `${person}:${roleOf(person)}`,
	});
	try {
		return (await callAs(principal, command, input, scope)) as CommandResult<T>;
	} finally {
		retirePrincipal?.(principal);
	}
}

/** What `api/copilot/call`'s `callAsCopilot` runs (10.2.4 step 4). */
async function asCopilot<T = unknown>(
	person: string,
	command: string,
	input: unknown,
	options: { session?: string; taint?: string[]; project?: string } = {}
): Promise<CommandResult<T>> {
	const { admitPrincipal, callAs, retirePrincipal } = serverKernel.parts;
	if (!admitPrincipal || !callAs) throw new Error('missing principal gate');
	const principal = admitPrincipal({
		actor: { kind: 'agent', id: 'copilot', onBehalfOf: person },
		person,
		role: roleOf(person),
		digest: `${person}:${roleOf(person)}`,
		copilot: true,
	});
	try {
		return (await callAs(
			principal,
			command,
			input,
			options.project
				? { workspace: 'personal', project: options.project }
				: { workspace: 'personal' },
			{
				copilotSession: options.session ?? SESSION_A,
				...(options.taint ? { taint: { sources: options.taint } } : {}),
			}
		)) as CommandResult<T>;
	} finally {
		retirePrincipal?.(principal);
	}
}

const pendingId = (result: CommandResult) => {
	expect(result.error?.code, JSON.stringify(result.error)).toBe('CONFIRMATION_PENDING');
	const id = (result.error?.details as { notification?: string } | undefined)?.notification;
	expect(id).toMatch(/^sntf_[a-z0-9]{16}$/);
	return id as string;
};

beforeAll(async () => {
	provider = await createTestProvider({
		baseURL: ISSUER,
		secret: 'b'.repeat(32),
		database,
		workspace: 'personal',
		organization: { slug: 'acme', name: 'Acme' },
		people: [
			{ email: 'olu@example.com', name: 'Olu', role: 'owner', password: PASSWORD },
			{ email: 'bea@example.com', name: 'Bea', role: 'member', password: PASSWORD },
			{ email: 'cy@example.com', name: 'Cy', role: 'member', password: PASSWORD },
		],
		methods: ['passkey', 'password'],
		send: async () => {},
	});
	people = provider.people;
	store = new MemoryAdapter();
	const base = {
		workspace: 'personal',
		icon: 'system/folder',
		status: 'active' as const,
		memberEpoch: 0,
		createdAt: 1,
		updatedAt: 1,
		createdBy: people['olu@example.com'] as string,
		updatedBy: people['olu@example.com'] as string,
	};
	await seedProjects(store, [
		{ ...base, id: 'prj_atlas', slug: 'atlas', name: 'Atlas', access: { mode: 'workspace' } },
	]);
	journal = new MemoryJournalSink();
	serverKernel = await createServerKernel({
		store,
		storeKind: 'memory',
		journal,
		environment: createFixedEnvironment(),
		clock: createSteppingClock(),
		random: createSeededRandom('p5-step17c'),
		host: 'hosted',
		identity: { mode: 'provider', path: 'api/auth', organization: 'acme', methods: ['password'] },
		deployment: {
			...scopedDeployment(),
			deployment_version: 4,
			host: { kind: 'hosted' as const },
			apps: [{ instance: 'demo', app: 'demo', package: 'apps/demo/' }],
		} as never,
		ports: {
			...scopedPorts(),
			fetchJson: async (target: string) => {
				if (target.endsWith('apps/demo/app-manifest.json')) return MANIFEST;
				throw new Error(`unexpected fetchJson: ${target}`);
			},
			importNative: async () => ({
				sdk: 1,
				handlers: {
					'demo-purge': async (input: { target: string }) => {
						purges += 1;
						return success({ purged: input.target });
					},
				},
			}),
		} as never,
		provider: {
			issuer: ISSUER,
			keys: providerKeys(async () => ({ keys: [] })),
			adapter: async () => (await provider.auth.$context).adapter as never,
			workspace: 'personal',
		},
		resource: `${ORIGIN}/mcp`,
	});
	await asHuman(people['olu@example.com'] as string, 'shell-info-get');
});

afterAll(async () => {
	await serverKernel?.parts.kernel.dispose();
	database.close();
});

describe('P5-C6: the reserved copilot principal (10.2.4, T36)', () => {
	it('P5-C6: admits `copilot` only for its person, with `copilot: true` and no agent record', () => {
		const admit = serverKernel.parts.admitPrincipal;
		if (!admit) throw new Error('missing principal gate');
		const olu = people['olu@example.com'] as string;
		const bad = [
			// No `copilot: true`: an agent actor needs its own agent member record.
			{ actor: { kind: 'agent', id: 'copilot', onBehalfOf: olu }, person: olu, role: 'owner' },
			// Another id, another person, a human, or an agent record beside it.
			{
				actor: { kind: 'agent', id: 'agt_x', onBehalfOf: olu },
				person: olu,
				role: 'owner',
				copilot: true,
			},
			{
				actor: { kind: 'agent', id: 'copilot', onBehalfOf: 'someone' },
				person: olu,
				role: 'owner',
				copilot: true,
			},
			{ actor: { kind: 'human', id: olu }, person: olu, role: 'owner', copilot: true },
			{
				actor: { kind: 'agent', id: 'copilot', onBehalfOf: olu },
				person: olu,
				role: 'owner',
				copilot: true,
				agent: { id: 'copilot', sponsor: olu },
			},
		];
		for (const input of bad) expect(() => admit(input as never), JSON.stringify(input)).toThrow();
		const good = admit({
			actor: { kind: 'agent', id: 'copilot', onBehalfOf: olu },
			person: olu,
			role: 'owner',
			copilot: true,
		});
		expect(good.actor).toEqual({ kind: 'agent', id: 'copilot', onBehalfOf: olu });
		serverKernel.parts.retirePrincipal?.(good);
	});

	it('P5-C6: reads as the person, journaled as the copilot on `interface: agent`', async () => {
		const olu = people['olu@example.com'] as string;
		const listed = await asCopilot<{ projects?: unknown[] }>(olu, 'project-list', {});
		expect(listed.success, JSON.stringify(listed.error)).toBe(true);
		const entry = (await journal.read()).findLast((each) => each.command === 'project-list');
		expect(entry?.actor).toEqual({ kind: 'agent', id: 'copilot', onBehalfOf: olu });
		expect(
			(entry as unknown as { contextDigest?: { interface?: string } }).contextDigest?.interface
		).toBe('agent');
		expect(
			(entry as unknown as { context?: { copilotSession?: string } }).context?.copilotSession
		).toBe(SESSION_A);
	});

	it('P5-C6: refuses a human or an owner command as HUMAN_REQUIRED (A6, defence in depth)', async () => {
		const olu = people['olu@example.com'] as string;
		// An owner command, as the owner's copilot, and a human command.
		for (const [command, input] of [
			['workspace-app-set', { instance: 'demo', enabled: false }],
			['agent-member-confirm', { agent: 'agt_aaaaaaaaaaaaaaaaaaaa' }],
		] as const) {
			const refused = await asCopilot(olu, command, input);
			expect(refused.error?.code, command).toBe('HUMAN_REQUIRED');
		}
		// Refused by its own handler first, as before this step.
		expect(
			(await asCopilot(olu, 'autonomy-set', { level: 'workspace', mode: 'act' })).success
		).toBe(false);
	});
});

describe('P5-C6: server autonomy, T11 and T19 for the copilot (10.2.4)', () => {
	it('P5-C6: asks by default with an sntf_* in `copilot:<person>`, bound to its session (T19)', async () => {
		const olu = people['olu@example.com'] as string;
		const notification = pendingId(await asCopilot(olu, 'project-create', { name: 'Copilot One' }));
		const row = await store.get<
			Record<string, unknown> & { confirmation: Record<string, unknown> }
		>('notification', notification);
		expect(row).toMatchObject({
			person: olu,
			cbucket: `copilot:${olu}`,
			ciface: 'agent',
			raiserAgent: 'copilot',
			source: 'agent:copilot',
		});
		expect(row?.confirmation.session).toBe(SESSION_A);
		// Its own session reads and withdraws it; another session of the same person does neither.
		const own = await asCopilot<{ state: string }>(olu, 'confirmation-get', { notification });
		expect(own.data?.state, JSON.stringify(own.error)).toBe('pending');
		for (const command of ['confirmation-get', 'confirmation-withdraw'])
			expect(
				(await asCopilot(olu, command, { notification }, { session: SESSION_B })).error?.code
			).toBe('NOTIFICATION_NOT_FOUND');
		const withdrawn = await asCopilot<{ state: string }>(olu, 'confirmation-withdraw', {
			notification,
		});
		expect(withdrawn.success, JSON.stringify(withdrawn.error)).toBe(true);
	});

	it("P5-C6: shares the person's 5-pending cap across every session (T11)", async () => {
		const bea = people['bea@example.com'] as string;
		const sessions = ['cps_aaaaaaaaaaaaaaa1', 'cps_aaaaaaaaaaaaaaa2', 'cps_aaaaaaaaaaaaaaa3'];
		for (let at = 0; at < 5; at += 1)
			pendingId(
				await asCopilot(
					bea,
					'project-create',
					{ name: `Capped ${at}` },
					{ session: sessions[at % 3] }
				)
			);
		const sixth = await asCopilot(
			bea,
			'project-create',
			{ name: 'Capped 5' },
			{ session: 'cps_bbbbbbbbbbbbbbbb' }
		);
		expect(sixth.error?.code).toBe('RATE_LIMITED');
	});

	it('P5-C6: a confirmed call runs again as the copilot and lands, journaled as it', async () => {
		const olu = people['olu@example.com'] as string;
		const notification = pendingId(
			await asCopilot(olu, 'project-create', { name: 'Confirmed Copilot' })
		);
		const confirmed = await asHuman<{ state: string }>(olu, 'notification-act', {
			notification,
			answer: 'confirm',
		});
		expect(confirmed.data?.state, JSON.stringify(confirmed.error)).toBe('confirmed');
		const after = await asCopilot<{ state: string; result?: { success: boolean } }>(
			olu,
			'confirmation-get',
			{ notification }
		);
		expect(after.data?.state).toBe('confirmed');
		expect(after.data?.result?.success).toBe(true);
		const ran = (await journal.read()).findLast(
			(each) =>
				each.command === 'project-create' && JSON.stringify(each).includes('Confirmed Copilot')
		);
		expect(ran?.actor).toEqual({ kind: 'agent', id: 'copilot', onBehalfOf: olu });
	});

	it('P5-C6: taint never raises: under `suggest` a tainted call is still only a suggestion', async () => {
		const olu = people['olu@example.com'] as string;
		expect(
			(await asHuman(olu, 'autonomy-set', { level: 'workspace', mode: 'suggest' })).success
		).toBe(true);
		try {
			const tainted = await asCopilot(
				olu,
				'project-create',
				{ name: 'Suggested' },
				{ taint: ['demo'] }
			);
			expect(tainted.error?.code).toBe('AUTONOMY_SUGGEST_ONLY');
		} finally {
			await asHuman(olu, 'autonomy-set', { level: 'workspace', mode: 'ask' });
		}
	});

	it('P5-C6: a confirmed copilot call is declined when its person is no longer a member', async () => {
		const cy = people['cy@example.com'] as string;
		const notification = pendingId(
			await asCopilot(
				cy,
				'project-create',
				{ name: 'Gone Member' },
				{ session: 'cps_dddddddddddddddd' }
			)
		);
		const row = database.prepare('SELECT * FROM member WHERE userId = ?').get(cy) as Record<
			string,
			unknown
		>;
		database.prepare('DELETE FROM member WHERE userId = ?').run(cy);
		try {
			const answered = await asHuman(cy, 'notification-act', { notification, answer: 'confirm' });
			expect(JSON.stringify(answered)).toContain('WORKSPACE_NOT_MEMBER');
		} finally {
			const keys = Object.keys(row);
			database
				.prepare(
					`INSERT INTO member (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`
				)
				.run(...(keys.map((key) => row[key]) as never[]));
		}
	});

	it('P5-C6: under `act`, runs at once, and taint narrows it to `ask` with reason `taint`; destructive stays `ask`', async () => {
		const olu = people['olu@example.com'] as string;
		const set = await asHuman(olu, 'autonomy-set', { level: 'workspace', mode: 'act' });
		expect(set.success, JSON.stringify(set.error)).toBe(true);
		try {
			const direct = await asCopilot<{ slug: string }>(olu, 'project-create', { name: 'Acted' });
			expect(direct.success, JSON.stringify(direct.error)).toBe(true);
			const tainted = pendingId(
				await asCopilot(olu, 'project-create', { name: 'Tainted' }, { taint: ['demo'] })
			);
			const row = await store.get<{
				confirmation: { asked?: { reason?: string; sources?: string[] } };
			}>('notification', tainted);
			expect(row?.confirmation.asked).toMatchObject({ reason: 'taint', sources: ['demo'] });
			const before = purges;
			pendingId(await asCopilot(olu, 'demo-purge', { target: 'all' }));
			expect(purges).toBe(before);
		} finally {
			await asHuman(olu, 'autonomy-set', { level: 'workspace', mode: 'ask' });
		}
	});

	it("P5-C6: a person's decline holds across the copilot's sessions (T11)", async () => {
		const olu = people['olu@example.com'] as string;
		const asked = pendingId(await asCopilot(olu, 'project-create', { name: 'Declined Once' }));
		const declined = await asHuman<{ state: string }>(olu, 'notification-act', {
			notification: asked,
			answer: 'decline',
		});
		expect(declined.data?.state, JSON.stringify(declined.error)).toBe('declined');
		const again = await asCopilot(
			olu,
			'project-create',
			{ name: 'Declined Once' },
			{ session: 'cps_cccccccccccccccc' }
		);
		expect(again.success).toBe(false);
		expect(again.error?.code).not.toBe('CONFIRMATION_PENDING');
		expect(again.error?.code).toBe('CONFIRMATION_DECLINED');
	});

	it('P5-C6: that decline covers the projects its card named, and no more (6.2)', async () => {
		const olu = people['olu@example.com'] as string;
		const cy = people['cy@example.com'] as string;
		const list = (session: string) =>
			asCopilot(cy, 'document-list', { project: 'all' }, { session });
		const asked = pendingId(await list('cps_1111111111111111'));
		await asHuman(cy, 'notification-act', { notification: asked, answer: 'decline' });
		expect((await list('cps_2222222222222222')).error?.code).toBe('CONFIRMATION_DECLINED');
		const made = await asHuman(olu, 'project-create', { name: 'Made Since' });
		expect(made.success, JSON.stringify(made.error)).toBe(true);
		expect((await list('cps_3333333333333333')).error?.code).toBe('CONFIRMATION_PENDING');
	});
});

describe('P5-C6: the server refuses what the route would never send (10.2.4, defence in depth)', () => {
	it('P5-C6: a copilot call with no session runs nothing', async () => {
		const olu = people['olu@example.com'] as string;
		const { admitPrincipal, callAs, retirePrincipal } = serverKernel.parts;
		if (!admitPrincipal || !callAs) throw new Error('missing principal gate');
		const principal = admitPrincipal({
			actor: { kind: 'agent', id: 'copilot', onBehalfOf: olu },
			person: olu,
			role: 'owner',
			copilot: true,
		});
		try {
			const refused = await callAs(
				principal,
				'project-create',
				{ name: 'Sessionless' },
				{ workspace: 'personal' }
			);
			expect(refused.error?.code).toBe('REQUEST_INVALID');
		} finally {
			retirePrincipal?.(principal);
		}
	});

	it("P5-C6: an owner-sponsored agent member's palette call to an owner command is HUMAN_REQUIRED", async () => {
		const olu = people['olu@example.com'] as string;
		const { admitPrincipal, callAs, retirePrincipal } = serverKernel.parts;
		if (!admitPrincipal || !callAs) throw new Error('missing principal gate');
		const principal = admitPrincipal({
			actor: { kind: 'agent', id: 'agt_aaaaaaaaaaaaaaaaaaaa', onBehalfOf: olu },
			person: olu,
			role: 'owner',
			agent: {
				id: 'agt_aaaaaaaaaaaaaaaaaaaa',
				workspace: 'personal',
				kind: 'installed',
				name: 'Helper',
				sponsor: olu,
				installedBy: olu,
				access: { workspace: true, projects: 'sponsor' },
				status: 'active',
				createdAt: 1,
				updatedAt: 1,
				updatedBy: olu,
			},
		});
		try {
			const refused = await callAs(
				principal,
				'workspace-app-set',
				{ instance: 'demo', enabled: false },
				{ workspace: 'personal' }
			);
			expect(refused.error?.code).toBe('HUMAN_REQUIRED');
		} finally {
			retirePrincipal?.(principal);
		}
	});
});
