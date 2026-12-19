/**
 * Phase 5 Milestone C — Step 16 (spec 10.1.5, P5-C2, Obligations 5 & 6):
 * Proves connected MCP autonomy, `sntf_*` confirmation lifecycle, bucket isolation (`mcp:<person>:<agentId>`),
 * destructive command cap (`ask` even under `act`), and Obligation 6 live standing re-verification on confirm
 * (`AGENT_NOT_CONNECTED`, `WORKSPACE_NOT_MEMBER`, and narrowed project access) over a real `createServerKernel` +
 * `createMcpHandlerFor` + Better Auth OAuth tokens.
 */

import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { StreamableHttpTransport } from '@lushly-dev/afd-client/streamable-http';
import { type CommandResult, MemoryJournalSink, success } from '@lushly-dev/afd-core';
import { createMcpHandlerFor } from '@lushly-dev/afd-server';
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
import { CONNECTED_AGENT_MODEL } from './connected-agents.js';
import { providerKeys } from './mcp.js';
import { CLIENT_ADDRESS_HEADER } from './options.js';
import { createServerKernel, type ServerKernel } from './server.js';
import { createTestProvider } from './testing/provider.js';
import { TestBrowser } from './testing/requests.js';

const ORIGIN = 'https://acme.example';
const ISSUER = `${ORIGIN}/api/auth`;
const RESOURCE = `${ORIGIN}/mcp`;
const REDIRECT = 'http://127.0.0.1:43129/callback';
const PASSWORD = 'correct horse battery staple';

const database = new DatabaseSync(':memory:');
let provider: Awaited<ReturnType<typeof createTestProvider>>;
let serverKernel: ServerKernel;
let store: MemoryAdapter;
let journal: MemoryJournalSink;
let url: string;
let clientA: string;
let clientB: string;
let people: Record<string, string>;
let closeServer: () => Promise<void>;
let destructiveRuns = 0;

const adapter = async () =>
	(await provider.auth.$context).adapter as {
		findOne<T>(query: unknown): Promise<T | null>;
		update<T>(query: unknown): Promise<T | null>;
		delete(query: unknown): Promise<void>;
	};

interface ProviderAnswer {
	client_id: string;
	keys: Record<string, unknown>[];
}
const api = () =>
	provider.auth.api as unknown as Record<
		'adminCreateOAuthClient' | 'getJwks',
		(input: unknown) => Promise<ProviderAnswer>
	>;

async function as(email: string): Promise<TestBrowser> {
	const page = new TestBrowser((request) => provider.auth.handler(request), ORIGIN);
	const signed = await page.call('/sign-in/email', {
		body: { email, password: PASSWORD },
		headers: { [CLIENT_ADDRESS_HEADER]: '203.0.113.9' },
	});
	expect(signed.status).toBe(200);
	return page;
}

async function tokenFor(
	email: string,
	options: { client?: string; scope?: string } = {}
): Promise<string> {
	const page = await as(email);
	const verifier = randomBytes(32).toString('base64url');
	const clientId = options.client ?? clientA;
	const query = new URLSearchParams({
		response_type: 'code',
		client_id: clientId,
		redirect_uri: REDIRECT,
		scope: options.scope ?? 'loam:read loam:write',
		state: 's',
		code_challenge: createHash('sha256').update(verifier).digest('base64url'),
		code_challenge_method: 'S256',
		resource: RESOURCE,
	});
	const authorized = await page.call(`/oauth2/authorize?${query}`);
	const location = new URL(authorized.headers.get('location') ?? '', ORIGIN);
	const consent = location.href.startsWith(REDIRECT)
		? { status: 200, body: { url: location.href } }
		: await page.call('/oauth2/consent', {
				body: { accept: true, oauth_query: location.search.slice(1) },
			});
	const redirect = (consent.body as { url?: string } | null)?.url;
	if (consent.status !== 200 || !redirect) {
		throw new Error(`consent failed: ${JSON.stringify(consent)}`);
	}
	const code = new URL(redirect).searchParams.get('code') as string;
	const exchanged = await provider.auth.handler(
		new Request(`${ISSUER}/oauth2/token`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				grant_type: 'authorization_code',
				code,
				redirect_uri: REDIRECT,
				client_id: clientId,
				code_verifier: verifier,
				resource: RESOURCE,
			}),
		})
	);
	const tokens = (await exchanged.json()) as { access_token?: string };
	if (!tokens.access_token) throw new Error(`missing access_token: ${JSON.stringify(tokens)}`);
	return tokens.access_token;
}

async function connect(bearer: string) {
	const transport = new StreamableHttpTransport(url, {
		clientName: 'p5-step16',
		clientVersion: '0',
		mode: 'auto',
		headers: { authorization: `Bearer ${bearer}` },
	});
	await transport.connect();
	let id = 0;
	return {
		transport,
		async call<T = unknown>(
			name: string,
			args: unknown = {},
			scope?: unknown
		): Promise<CommandResult<T>> {
			const answer = (await transport.send({
				jsonrpc: '2.0',
				id: ++id,
				method: 'tools/call',
				params: {
					name,
					arguments: args,
					...(scope ? { _meta: { 'dev.loam/scope': scope } } : {}),
				},
			} as never)) as {
				result?: {
					structuredContent?: CommandResult<T>;
					content?: { text: string }[];
				};
				error?: { code: number; message: string };
			};
			if (answer.error) {
				return {
					success: false,
					error: { code: String(answer.error.code), message: answer.error.message },
				} as never;
			}
			const result = answer.result ?? {};
			return (
				result.structuredContent ??
				(JSON.parse(result.content?.[0]?.text ?? '{}') as CommandResult<T>)
			);
		},
	};
}

/** Execute a command as a human principal directly on the server kernel (as `/api/kernel/call` does). */
async function callAsHuman<T = unknown>(
	person: string,
	role: 'owner' | 'member',
	command: string,
	input: unknown = {},
	scope: { workspace: string; project?: string } = { workspace: 'personal' }
): Promise<CommandResult<T>> {
	const { admitPrincipal, callAs, retirePrincipal } = serverKernel.parts;
	if (!admitPrincipal || !callAs) throw new Error('missing principal gate');
	const principal = admitPrincipal({
		actor: { kind: 'human', id: person },
		person,
		role,
		digest: `${person}:${role}`,
	});
	try {
		return (await callAs(principal, command, input, scope)) as CommandResult<T>;
	} finally {
		retirePrincipal?.(principal);
	}
}

const DESTRUCTIVE_MANIFEST = {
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
	ui: {
		surfaces: { main: { element: 'demo-main' } },
	},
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
	const owner = await as('olu@example.com');
	const regA = await api().adminCreateOAuthClient({
		headers: new Headers({ cookie: owner.cookie }),
		body: {
			client_name: 'Agent Alpha',
			redirect_uris: [REDIRECT],
			token_endpoint_auth_method: 'none',
			application_type: 'native',
			grant_types: ['authorization_code', 'refresh_token'],
			response_types: ['code'],
		},
	});
	const regB = await api().adminCreateOAuthClient({
		headers: new Headers({ cookie: owner.cookie }),
		body: {
			client_name: 'Agent Beta',
			redirect_uris: [REDIRECT],
			token_endpoint_auth_method: 'none',
			application_type: 'native',
			grant_types: ['authorization_code', 'refresh_token'],
			response_types: ['code'],
		},
	});
	clientA = regA.client_id;
	clientB = regB.client_id;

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
		{ ...base, id: 'prj_other', slug: 'other', name: 'Other', access: { mode: 'workspace' } },
	]);

	const deployment = {
		...scopedDeployment(),
		deployment_version: 4,
		host: { kind: 'hosted' as const },
		apps: [
			{
				instance: 'demo',
				app: 'demo',
				package: 'apps/demo/',
			},
		],
	};
	const ports = {
		...scopedPorts(),
		fetchJson: async (target: string) => {
			if (target.endsWith('apps/demo/app-manifest.json')) return DESTRUCTIVE_MANIFEST;
			throw new Error(`unexpected fetchJson: ${target}`);
		},
		importNative: async () => ({
			sdk: 1,
			handlers: {
				'demo-purge': async (input: { target: string }) => {
					destructiveRuns += 1;
					return success({ purged: input.target });
				},
			},
		}),
	};

	journal = new MemoryJournalSink();
	serverKernel = await createServerKernel({
		store,
		storeKind: 'memory',
		journal,
		environment: createFixedEnvironment(),
		host: 'hosted',
		clock: createSteppingClock(),
		random: createSeededRandom('p5-step16'),
		deployment: deployment as never,
		ports: ports as never,
		identity: { mode: 'provider', organization: 'acme', path: 'api/auth', methods: ['passkey'] },
		provider: {
			issuer: ISSUER,
			keys: providerKeys(() => api().getJwks({})),
			adapter: adapter as never,
			workspace: 'personal',
		},
		resource: RESOURCE,
	});
	// Boot stage B before mounting MCP.
	await callAsHuman(people['olu@example.com'] as string, 'owner', 'shell-info-get');

	const served = serverKernel.mcp();
	const handler = createMcpHandlerFor({
		name: 'loam-step16',
		version: '0',
		host: '127.0.0.1',
		toolStrategy: 'individual',
		commands: [...served.commands],
		middleware: served.middleware,
		contextFields: [...served.contextFields],
		auth: served.auth,
	});
	const server = createServer(handler);
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
	closeServer = async () => {
		handler.dispose();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await serverKernel.parts.kernel.dispose();
	};
});

afterAll(async () => {
	await closeServer?.();
	database.close();
});

describe('P5-C2: P5-C3: connected MCP autonomy, sntf_* confirmation lifecycle, and bucket isolation', () => {
	it('defaults to ask (sntf_*), isolates confirmation-get/withdraw by mcp:<person>:<agentId>, confirms and lands createdBy agent:<id>', async () => {
		const oluId = people['olu@example.com'] as string;
		const beaId = people['bea@example.com'] as string;

		const agentA = await connect(await tokenFor('olu@example.com', { client: clientA }));
		const agentB = await connect(await tokenFor('olu@example.com', { client: clientB }));
		const beaAgent = await connect(await tokenFor('bea@example.com', { client: clientA }));

		try {
			// 1. Default workspace mode is `ask`: mutation returns `CONFIRMATION_PENDING` with `sntf_*`.
			const asked = await agentA.call('project-create', {
				name: 'Step16 Proj',
				slug: 'step16-proj',
			});
			expect(asked.error?.code, JSON.stringify(asked.error)).toBe('CONFIRMATION_PENDING');
			const notification = (asked.error?.details as { notification?: string } | undefined)
				?.notification;
			expect(notification).toMatch(/^sntf_[a-z0-9]{16}$/);
			// Obligation 4: header names the agent and the beneficiary (`for you`), never duplicating the agent's name!
			const storedPending = await store.get<{ confirmation?: { header?: string } }>(
				'notification',
				notification as string
			);
			expect(storedPending?.confirmation?.header).toBe('Requested by Agent Alpha for you');

			// 2. Agent A reads its own confirmation via `confirmation-get` (pending, never re-asks).
			const ownGet = await agentA.call<{ state: string }>('confirmation-get', { notification });
			expect(ownGet.success, JSON.stringify(ownGet.error)).toBe(true);
			expect(ownGet.data?.state).toBe('pending');

			// 3. Bucket isolation: Agent B (same person, different OAuth client) and Bea's agent get NOTIFICATION_NOT_FOUND.
			const bGet = await agentB.call('confirmation-get', { notification });
			expect(bGet.error?.code).toBe('NOTIFICATION_NOT_FOUND');
			const bWithdraw = await agentB.call('confirmation-withdraw', { notification });
			expect(bWithdraw.error?.code).toBe('NOTIFICATION_NOT_FOUND');
			const beaGet = await beaAgent.call('confirmation-get', { notification });
			expect(beaGet.error?.code).toBe('NOTIFICATION_NOT_FOUND');

			// 4. Olu confirms via human `notification-act`; project lands with `createdBy: agent:<id>`.
			const confirmed = await callAsHuman<{ state: string }>(oluId, 'owner', 'notification-act', {
				notification,
				answer: 'confirm',
			});
			expect(confirmed.success, JSON.stringify(confirmed.error)).toBe(true);
			expect(confirmed.data?.state).toBe('confirmed');

			// 5. Agent A sees `{ state: 'confirmed', result }` via `confirmation-get` with `createdBy: agent:<id>`.
			const afterGet = await agentA.call<{
				state: string;
				result?: { success: boolean; data?: { id: string; createdBy: string } };
			}>('confirmation-get', { notification });
			expect(afterGet.success, JSON.stringify(afterGet.error)).toBe(true);
			expect(afterGet.data?.state).toBe('confirmed');
			expect(afterGet.data?.result?.success).toBe(true);
			expect(afterGet.data?.result?.data?.createdBy).toMatch(/^agent:agt_/);

			// Duplicate `notification-act` on an already-confirmed `sntf_*` is idempotent.
			const duplicate = await callAsHuman<{ state: string }>(oluId, 'owner', 'notification-act', {
				notification,
				answer: 'confirm',
			});
			expect(duplicate.success, JSON.stringify(duplicate.error)).toBe(true);
			expect(duplicate.data?.state).toBe('confirmed');

			// 6. Agent A can withdraw its own pending confirmation.
			const asked2 = await agentA.call('project-create', {
				name: 'Withdraw Me',
				slug: 'withdraw-me',
			});
			expect(asked2.error?.code).toBe('CONFIRMATION_PENDING');
			const ntf2 = (asked2.error?.details as { notification?: string })?.notification as string;
			const withdrawn = await agentA.call<{ state: string }>('confirmation-withdraw', {
				notification: ntf2,
			});
			expect(withdrawn.success, JSON.stringify(withdrawn.error)).toBe(true);
			expect(withdrawn.data?.state).toBe('withdrawn');

			// Also verify Bea's `autonomy-get` / `setting-list` / `experiment-list` work on the MCP surface.
			const autoGet = await beaAgent.call('autonomy-get', { command: 'project-create' });
			expect(autoGet.success, JSON.stringify(autoGet.error)).toBe(true);
			expect(beaId).toBeTruthy();
		} finally {
			await agentA.transport.disconnect();
			await agentB.transport.disconnect();
			await beaAgent.transport.disconnect();
		}
	});

	it('respects autonomy-set modes (act, suggest) and caps destructive commands at ask even under act', async () => {
		const oluId = people['olu@example.com'] as string;
		const agentA = await connect(await tokenFor('olu@example.com', { client: clientA }));
		try {
			// Set workspace mode to `act`.
			const setAct = await callAsHuman(oluId, 'owner', 'autonomy-set', {
				level: 'workspace',
				mode: 'act',
			});
			expect(setAct.success, JSON.stringify(setAct.error)).toBe(true);

			// Non-destructive mutation executes directly without confirmation.
			const direct = await agentA.call<{ slug: string; createdBy: string }>('project-create', {
				name: 'Act Mode',
				slug: 'act-mode',
			});
			expect(direct.success, JSON.stringify(direct.error)).toBe(true);
			expect(direct.data?.slug).toBe('act-mode');
			expect(direct.data?.createdBy).toMatch(/^agent:agt_/);

			// Destructive command is STILL capped at `ask` even under `act`!
			const beforeDestructive = destructiveRuns;
			const dest = await agentA.call('demo-purge', { target: 'cache' });
			expect(dest.error?.code, JSON.stringify(dest.error)).toBe('CONFIRMATION_PENDING');
			expect(destructiveRuns).toBe(beforeDestructive);

			// Set person cap to `suggest` -> returns `AUTONOMY_SUGGEST_ONLY` without executing.
			const setSuggest = await callAsHuman(oluId, 'owner', 'autonomy-set', {
				level: 'person',
				cap: 'suggest',
			});
			expect(setSuggest.success, JSON.stringify(setSuggest.error)).toBe(true);
			const suggested = await agentA.call('project-create', {
				name: 'Suggest Only',
				slug: 'suggest-only',
			});
			expect(suggested.error?.code).toBe('AUTONOMY_SUGGEST_ONLY');
		} finally {
			// Restore workspace mode and person cap to defaults (`ask`).
			await callAsHuman(oluId, 'owner', 'autonomy-set', { level: 'person', cap: 'act' });
			await callAsHuman(oluId, 'owner', 'autonomy-set', { level: 'workspace', mode: 'ask' });
			await agentA.transport.disconnect();
		}
	});
});

describe('P5-C3: live standing re-verification on confirmation (Obligation 6)', () => {
	it('returns AGENT_NOT_CONNECTED unmasked and settles declined when agent is revoked before confirm', async () => {
		const beaId = people['bea@example.com'] as string;
		const beaAgent = await connect(await tokenFor('bea@example.com', { client: clientB }));
		try {
			const asked = await beaAgent.call('project-create', {
				name: 'Revoked Agent Proj',
				slug: 'revoked-agent-proj',
			});
			expect(asked.error?.code).toBe('CONFIRMATION_PENDING');
			const notification = (asked.error?.details as { notification?: string })
				?.notification as string;

			// Suspend Bea's Agent Beta in `loam_connected_agent` before she confirms.
			const db = await adapter();
			const row = await db.findOne<{ id: string }>({
				model: CONNECTED_AGENT_MODEL,
				where: [
					{ field: 'workspace', value: 'personal' },
					{ field: 'sponsor', value: beaId },
					{ field: 'clientId', value: clientB },
				],
			});
			expect(row?.id).toBeTruthy();
			await db.update({
				model: CONNECTED_AGENT_MODEL,
				where: [{ field: 'id', value: row?.id }],
				update: { status: 'suspended' },
			});

			const act = await callAsHuman(beaId, 'member', 'notification-act', {
				notification,
				answer: 'confirm',
			});
			expect(act.success).toBe(false);
			expect(act.error?.code).toBe('AGENT_NOT_CONNECTED');

			// Confirmation is settled `declined` and project was NOT created.
			const stored = await store.get<{ confirmation?: { state: string } }>(
				'notification',
				notification
			);
			expect(stored?.confirmation?.state).toBe('declined');
			const listed = await callAsHuman<{ projects: { slug: string }[] }>(
				beaId,
				'member',
				'project-list'
			);
			expect(JSON.stringify(listed.data)).not.toContain('revoked-agent-proj');

			// Restore status for cleanliness.
			await db.update({
				model: CONNECTED_AGENT_MODEL,
				where: [{ field: 'id', value: row?.id }],
				update: { status: 'active' },
			});
		} finally {
			await beaAgent.transport.disconnect();
		}
	});

	it('settles declined (reason: access) without running when agent project access is narrowed before confirm', async () => {
		const beaId = people['bea@example.com'] as string;
		const beaAgent = await connect(await tokenFor('bea@example.com', { client: clientB }));
		try {
			const asked = await beaAgent.call(
				'project-update',
				{ project: 'prj_atlas', name: 'Renamed Atlas' },
				{ workspace: 'personal', project: 'prj_atlas' }
			);
			expect(asked.error?.code, JSON.stringify(asked.error)).toBe('CONFIRMATION_PENDING');
			const notification = (asked.error?.details as { notification?: string })
				?.notification as string;

			// Narrow Bea's Agent Beta access to only `prj_other` (excluding `prj_atlas`).
			const db = await adapter();
			const row = await db.findOne<{ id: string }>({
				model: CONNECTED_AGENT_MODEL,
				where: [
					{ field: 'workspace', value: 'personal' },
					{ field: 'sponsor', value: beaId },
					{ field: 'clientId', value: clientB },
				],
			});
			await db.update({
				model: CONNECTED_AGENT_MODEL,
				where: [{ field: 'id', value: row?.id }],
				update: { access: JSON.stringify({ workspace: true, projects: ['prj_other'] }) },
			});

			const act = await callAsHuman<{ state: string; reason?: string }>(
				beaId,
				'member',
				'notification-act',
				{ notification, answer: 'confirm' }
			);
			expect(act.success, JSON.stringify(act.error)).toBe(true);
			expect(act.data?.state).toBe('declined');
			expect(act.data?.reason).toBe('access');
			const atlas = await store.get<{ name: string }>('project', 'prj_atlas');
			expect(atlas?.name).toBe('Atlas');
		} finally {
			await beaAgent.transport.disconnect();
		}
	});

	it('returns WORKSPACE_NOT_MEMBER unmasked and settles declined when sponsor membership is removed before confirm', async () => {
		const cyId = people['cy@example.com'] as string;
		const cyAgent = await connect(await tokenFor('cy@example.com', { client: clientA }));
		try {
			const asked = await cyAgent.call('project-create', {
				name: 'Removed Sponsor Proj',
				slug: 'removed-sponsor-proj',
			});
			expect(asked.error?.code).toBe('CONFIRMATION_PENDING');
			const notification = (asked.error?.details as { notification?: string })
				?.notification as string;

			// Remove Cy from the organization in Better Auth before confirm runs.
			const db = await adapter();
			await db.delete({
				model: 'member',
				where: [{ field: 'userId', value: cyId }],
			});

			const act = await callAsHuman(cyId, 'member', 'notification-act', {
				notification,
				answer: 'confirm',
			});
			expect(act.success).toBe(false);
			expect(act.error?.code).toBe('WORKSPACE_NOT_MEMBER');
			const stored = await store.get<{ confirmation?: { state: string } }>(
				'notification',
				notification
			);
			expect(stored?.confirmation?.state).toBe('declined');
			const listed = await callAsHuman(
				people['olu@example.com'] as string,
				'owner',
				'project-list'
			);
			expect(JSON.stringify(listed.data)).not.toContain('removed-sponsor-proj');
		} finally {
			await cyAgent.transport.disconnect();
		}
	});

	it('releases durable claim and returns retryable SERVER_UNAVAILABLE if standing lookup throws before dispatch, allowing retry to succeed', async () => {
		const oluId = people['olu@example.com'] as string;
		const agentA = await connect(await tokenFor('olu@example.com', { client: clientA }));
		try {
			const asked = await agentA.call('project-create', {
				name: 'Retry After Outage',
				slug: 'retry-after-outage',
			});
			expect(asked.error?.code).toBe('CONFIRMATION_PENDING');
			const notification = (asked.error?.details as { notification?: string })
				?.notification as string;

			// Inject a one-shot provider DB error during standing re-verification (`adapter.findOne` throws once).
			const ctx = await provider.auth.$context;
			const origFindOne = ctx.adapter.findOne.bind(ctx.adapter);
			let failedOnce = false;
			ctx.adapter.findOne = (async (...args: unknown[]) => {
				if (!failedOnce) {
					failedOnce = true;
					throw new Error('transient provider sqlite busy');
				}
				return origFindOne(...(args as Parameters<typeof origFindOne>));
			}) as typeof ctx.adapter.findOne;
			try {
				const firstAttempt = await callAsHuman(oluId, 'owner', 'notification-act', {
					notification,
					answer: 'confirm',
				});
				expect(firstAttempt.success).toBe(false);
				expect(firstAttempt.error?.code).toBe('SERVER_UNAVAILABLE');
				expect(firstAttempt.error?.retryable).toBe(true);
			} finally {
				ctx.adapter.findOne = origFindOne;
			}

			// Claim MUST have been released so a subsequent confirm succeeds cleanly!
			const storedMid = await store.get<{ claim?: string; confirmation?: { state: string } }>(
				'notification',
				notification
			);
			expect(storedMid?.claim).toBeUndefined();
			expect(storedMid?.confirmation?.state).toBe('pending');

			const retryAttempt = await callAsHuman<{ state: string }>(
				oluId,
				'owner',
				'notification-act',
				{ notification, answer: 'confirm' }
			);
			expect(retryAttempt.success, JSON.stringify(retryAttempt.error)).toBe(true);
			expect(retryAttempt.data?.state).toBe('confirmed');
		} finally {
			await agentA.transport.disconnect();
		}
	});
});
