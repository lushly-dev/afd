/**
 * Phase 5 Milestone B — Step 14 (9.8, D42, D181, T44, P5-B10):
 * Durable runs (`RunV1` / `RunOwnerViewV1` / `RunViewerViewV1` / `RunSummaryV1`),
 * `run-list`, `run-get`, `run-share`, `run-stop`, boot-only `run-settle`,
 * private-by-default visibility, dual-shared project B non-disclosure, live unshare & archive revocation,
 * D181 stop authorization matrix (`RUN_STOP_FORBIDDEN` / `RUN_NOT_ACTIVE` / `RUN_NOT_FOUND`),
 * child delegation stop & confirmation withdrawal, `canSeeEvent` app exclusion for all four `run-*` kinds,
 * empty-store `replayKernel` parity, retention + 2,000 cap + `limit-usage-get`, and pagination.
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import { createInProcessLauncher } from '@lushly-dev/loam-copilot';
import { createTestProvider, type ModelScriptV1 } from '@lushly-dev/loam-copilot/test-provider';
import type { IdentityV1, ManifestV5, ProjectionV4 } from '@lushly-dev/loam-manifest';
import {
	defineApp,
	type EventV1,
	type RunOwnerViewV1,
	type RunSummaryV1,
	type RunV1,
	type RunViewerViewV1,
	success,
} from '@lushly-dev/loam-sdk';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HUMAN_COMMANDS } from '../identity/identity-commands.js';
import { DESKTOP_MCP_COMMANDS } from '../inbound/index.js';
import { createKernelParts } from '../kernel.js';
import { canSeeEvent } from '../late/events.js';
import type { MembershipV1 } from '../scope/access.js';
import type { ProjectV1 } from '../scope/records.js';
import { createFixedEnvironment, replayKernel } from '../testing.js';
import { APP_CALLABLE_SHELL_COMMANDS_V3, type KernelPorts, type LoamKernel } from '../types.js';
import { COPILOT_SESSION_TABLE, COPILOT_TURN_TABLE } from './commands.js';
import { type CopilotHostV1, createCopilotHost } from './host.js';
import { RUN_CAP, RUN_SETTLE, RUN_TABLE } from './runs.js';
import type { CopilotProviderV1, CopilotTurnV1 } from './types.js';

const ADA = 'mock-user-ada@example.com';
const BEA = 'mock-user-bea@example.com';
const CARA = 'mock-user-cara@example.com';
const TEST_PROVIDER: CopilotProviderV1 = { id: 'test', kind: 'test', model: 'scripted' };
const SETTLED = { timeout: 5_000 };

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const dispose of disposers.splice(0)) await dispose();
});

const COUNTER_MANIFEST = {
	manifest_version: 4,
	protocol: 1,
	plugin: {
		id: 'counter',
		title: 'Counter',
		version: '0.1.0',
		description: 'Synthetic counter app for durable run tests.',
		kind: 'native',
		domains: ['counter'],
	},
	native: { entry: 'dist/native.js' },
	app: { scope_levels: ['workspace', 'project'] },
	commands: [
		{
			name: 'counter-get',
			title: 'Get count',
			description: 'Read the counter value.',
			effects: ['inspect'],
			input_schema: { type: 'object', properties: {}, additionalProperties: false },
		},
		{
			name: 'counter-inc',
			title: 'Increment count',
			description: 'Increment the counter.',
			effects: ['plugin-state'],
			input_schema: {
				type: 'object',
				properties: {
					by: { type: 'integer', minimum: 1, maximum: 100 },
					secretPayload: { type: 'string', maxLength: 256 },
				},
				additionalProperties: false,
			},
		},
	],
	agents: [
		{
			id: 'auditor',
			title: 'Counter Auditor',
			description: 'Reads and increments the counter.',
			instructions: 'Use counter-get and counter-inc to inspect or update the counter.',
			tools: ['counter-get', 'counter-inc'],
			input_schema: {
				type: 'object',
				properties: { goal: { type: 'string', minLength: 1, maxLength: 512 } },
				required: ['goal'],
				additionalProperties: false,
			},
			budget: { calls: 6, rounds: 4, inputTokens: 16_000, outputTokens: 2_000, seconds: 60 },
		},
	],
} as unknown as ManifestV5;

const WATCHER_MANIFEST = {
	manifest_version: 4,
	protocol: 1,
	plugin: {
		id: 'watcher',
		title: 'Event Watcher',
		version: '0.1.0',
		description: 'Synthetic app holding the events grant.',
		kind: 'native',
		domains: ['watcher'],
	},
	native: { entry: 'dist/native.js' },
	app: { scope_levels: ['workspace', 'project'] },
	grants: [{ name: 'events', reason: 'Observes shell events.' }],
	commands: [
		{
			name: 'watcher-ping',
			title: 'Ping watcher',
			description: 'No-op inspect command.',
			effects: ['inspect'],
			input_schema: { type: 'object', properties: {}, additionalProperties: false },
		},
	],
} as unknown as ManifestV5;

function makeProject(
	id: string,
	slug: string,
	access: ProjectV1['access'] = { mode: 'workspace' }
): ProjectV1 {
	return {
		id,
		workspace: 'personal',
		slug,
		name: slug.slice(0, 1).toUpperCase() + slug.slice(1),
		icon: 'system/folder',
		status: 'active',
		access,
		memberEpoch: 0,
		createdAt: 1,
		updatedAt: 1,
		createdBy: ADA,
		updatedBy: ADA,
	};
}

interface Harness {
	kernel: LoamKernel;
	parts: Awaited<ReturnType<typeof createKernelParts>>;
	store: MemoryAdapter;
	journal: MemoryJournalSink;
	auth: MockAuthAdapter;
	host: CopilotHostV1;
	deployment: ProjectionV4;
	ports: KernelPorts;
	advanceClock: (ms: number) => void;
	setClock: (ms: number) => void;
	dispose: () => Promise<void>;
}

async function createHarness(
	options: {
		scripts?: Record<string, ModelScriptV1>;
		delayMs?: number;
		projects?: ProjectV1[];
		identity?: { identity: IdentityV1; membership: MembershipV1 };
		signInEmail?: string;
		startNow?: number;
		onInc?: () => void;
	} = {}
): Promise<Harness> {
	let value = 7;
	let currentNow = options.startNow ?? 1_700_000_000_000;
	const counterDef = defineApp({
		sdk: 1,
		handlers: {
			'counter-get': async () =>
				success({ count: value, secretBody: 'RAW_RESULT_BODY_SHOULD_NOT_PERSIST' }),
			'counter-inc': async (input: { by?: number; secretPayload?: string }) => {
				options.onInc?.();
				value += input.by ?? 1;
				return success({ count: value, echoedSecret: input.secretPayload ?? 'none' });
			},
		},
	});
	const watcherDef = defineApp({
		sdk: 1,
		handlers: {
			'watcher-ping': async () => success({ ok: true }),
		},
	});

	const store = new MemoryAdapter();
	const projects =
		options.projects ??
		(options.identity
			? [
					makeProject('prj_shared', 'shared', { mode: 'restricted', members: [ADA, BEA, CARA] }),
					makeProject('prj_secret', 'secret', { mode: 'restricted', members: [ADA] }),
					makeProject('prj_closed', 'closed', { mode: 'restricted', members: [BEA] }),
				]
			: [
					makeProject('prj_shared', 'shared'),
					makeProject('prj_secret', 'secret'),
					makeProject('prj_closed', 'closed', { mode: 'restricted', members: [BEA] }),
				]);
	await store.batch(
		projects.map((p) => ({ method: 'PUT' as const, path: `/project/${p.id}`, body: p }))
	);

	const manifests: Record<string, ManifestV5> = {
		'apps/counter/app-manifest.json': COUNTER_MANIFEST,
		'apps/watcher/app-manifest.json': WATCHER_MANIFEST,
	};
	const defs: Record<string, unknown> = {
		'apps/counter/dist/native.js': counterDef,
		'apps/watcher/dist/native.js': watcherDef,
	};
	const ports: KernelPorts = {
		baseUrl: 'https://shell.loam.test/',
		async fetchJson(url) {
			const hit = Object.entries(manifests).find(([suffix]) => url.endsWith(suffix));
			if (!hit) throw new Error(`No manifest for ${url}`);
			return hit[1];
		},
		async fetchText(url) {
			throw new Error(`No text for ${url}`);
		},
		async importNative(url) {
			const hit = Object.entries(defs).find(([suffix]) => url.endsWith(suffix));
			if (!hit) throw new Error(`No native for ${url}`);
			return hit[1] as never;
		},
		async openHandlerFrame(instance) {
			throw new Error(`No handler frame for ${instance}`);
		},
		async mountTransport(entry) {
			throw new Error(`No transport for ${entry.instance}`);
		},
	};

	const deployment = {
		deployment_version: 2,
		generation: 'runs-test',
		workspace: { id: 'personal', name: 'Personal' },
		sandbox_origin: 'https://sandbox.loam.test',
		...(options.identity ? { host: { kind: 'desktop' } } : {}),
		apps: [
			{ instance: 'counter', app: 'counter', package: 'apps/counter/', order: 10 },
			{ instance: 'watcher', app: 'watcher', package: 'apps/watcher/', order: 20 },
		],
	} as unknown as ProjectionV4;

	const provider = createTestProvider({
		scripts: options.scripts ?? {},
		delayMs: options.delayMs ?? 0,
	});
	const host = createCopilotHost({
		launcher: createInProcessLauncher(),
		transport: {
			send: (_provider, body, signal) => provider.send(body, signal),
		},
	});
	const journal = new MemoryJournalSink();
	const auth = new MockAuthAdapter();
	const parts = await createKernelParts({
		store,
		storeKind: 'memory',
		journal,
		auth,
		environment: createFixedEnvironment(),
		host: 'test',
		clock: () => currentNow,
		deployment,
		ports,
		...(options.identity
			? { identity: options.identity.identity, membership: options.identity.membership }
			: {}),
		copilot: {
			providers: [TEST_PROVIDER],
			default: TEST_PROVIDER.id,
			runner: host,
			takeRunId: (session) => host.takeRunId(session),
		},
	});

	if (options.identity && options.signInEmail !== '') {
		const email = options.signInEmail ?? 'ada@example.com';
		const signed = await parts.kernel.call('auth-sign-in', {
			method: 'credentials',
			email,
			password: 'x',
		});
		expect(signed.success, JSON.stringify(signed.error)).toBe(true);
	}

	const dispose = async () => {
		await parts.kernel.dispose();
	};
	disposers.push(dispose);

	return {
		kernel: parts.kernel,
		parts,
		store,
		journal,
		auth,
		host,
		deployment,
		ports,
		advanceClock: (ms: number) => {
			currentNow += ms;
		},
		setClock: (ms: number) => {
			currentNow = ms;
		},
		dispose,
	};
}

function providerIdentity(): { identity: IdentityV1; membership: MembershipV1 } {
	const members = new Map<string, 'owner' | 'member'>([
		[ADA, 'member'],
		[BEA, 'member'],
		[CARA, 'owner'],
	]);
	return {
		identity: {
			mode: 'provider',
			organization: 'acme',
			path: 'api/auth',
			methods: ['passkey', 'password'],
		} as IdentityV1,
		membership: {
			mode: 'provider',
			members,
			digest: 'runs-test-membership',
		} as MembershipV1,
	};
}

async function signInAs(kernel: LoamKernel, email: string): Promise<void> {
	const out = await kernel.call('auth-sign-out', {});
	expect(out.success, JSON.stringify(out.error)).toBe(true);
	const res = await kernel.call('auth-sign-in', {
		method: 'credentials',
		email,
		password: 'x',
	});
	expect(res.success, JSON.stringify(res.error)).toBe(true);
}

describe('P5-B10: Durable runs (9.8, D42, D181, T44)', () => {
	it('creates durable RunV1 records for copilot turns and child/direct delegations with zero raw content', async () => {
		const h = await createHarness({
			scripts: {
				'turn-with-delegate': [
					{
						tools: [
							{
								name: 'delegate__counter__auditor',
								input: { goal: 'script:child-ok' },
							},
						],
					},
					{ text: 'Delegation summary complete.' },
				],
				'child-ok': [
					{ tools: [{ name: 'counter-get', input: {} }] },
					{
						tools: [
							{
								name: 'counter-inc',
								input: { by: 2, secretPayload: 'TOP_SECRET_TOOL_INPUT_VALUE' },
							},
						],
					},
					{ text: 'Incremented counter cleanly.' },
				],
				'direct-ok': [
					{ tools: [{ name: 'counter-get', input: {} }] },
					{ text: 'Direct delegation complete.' },
				],
			},
		});

		await h.kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'counter',
			command: 'counter-inc',
			mode: 'act',
		});

		const started = await h.kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		expect(started.success, JSON.stringify(started.error)).toBe(true);
		const sessionId = started.data?.session.id as string;

		const sent = await h.kernel.call<{ turn: CopilotTurnV1; run: string }>('copilot-message-send', {
			session: sessionId,
			text: 'script:turn-with-delegate',
		});
		expect(sent.success, JSON.stringify(sent.error)).toBe(true);
		expect(sent.data?.run).toMatch(/^run_[0-9a-f]{16}$/);
		const parentRunId = sent.data?.run as string;

		// Direct delegation also returns `data.run` and has no `parentRun`.
		const direct = await h.kernel.call<{
			session: string;
			delegation: { id: string; state: string };
			run: string;
		}>('copilot-delegate', {
			specialist: 'counter/auditor',
			input: { goal: 'script:direct-ok' },
			budget: { calls: 3, rounds: 2 },
		});
		expect(direct.success, JSON.stringify(direct.error)).toBe(true);
		expect(direct.data?.run).toMatch(/^run_[0-9a-f]{16}$/);
		expect(direct.data?.delegation.state).toBe('done');
		const directRunId = direct.data?.run as string;

		const listed = await h.kernel.call<{ runs: RunSummaryV1[] }>('run-list', { limit: 10 });
		expect(listed.success).toBe(true);
		expect(listed.data?.runs.length).toBe(3);

		const parentGet = await h.kernel.call<{ run: RunOwnerViewV1 }>('run-get', { run: parentRunId });
		expect(parentGet.success).toBe(true);
		expect(parentGet.data?.run).toMatchObject({
			id: parentRunId,
			kind: 'copilot-turn',
			state: 'done',
			session: sessionId,
		});
		expect(parentGet.data?.run.spent.calls).toBeGreaterThanOrEqual(0);
		expect(parentGet.data?.run.finishedAt).toBeTypeOf('number');

		const childSummary = listed.data?.runs.find(
			(r) => r.kind === 'delegation' && r.id !== directRunId
		);
		expect(childSummary).toBeDefined();
		const childGet = await h.kernel.call<{ run: RunOwnerViewV1 }>('run-get', {
			run: childSummary?.id as string,
		});
		expect(childGet.success).toBe(true);
		expect(childGet.data?.run).toMatchObject({
			kind: 'delegation',
			state: 'done',
			specialist: 'counter/auditor',
			parentRun: parentRunId,
		});
		expect(childGet.data?.run.calls.map((c) => c.command)).toEqual(['counter-get', 'counter-inc']);

		const directGet = await h.kernel.call<{ run: RunOwnerViewV1 }>('run-get', { run: directRunId });
		expect(directGet.success).toBe(true);
		expect(directGet.data?.run.parentRun).toBeUndefined();

		// Zero raw tool inputs, tool result bodies, attachments, or confirmation payloads in the `run` table!
		const allRunRows = (await h.store.list<RunV1>(RUN_TABLE)).data;
		const serialized = JSON.stringify(allRunRows);
		expect(serialized).not.toContain('TOP_SECRET_TOOL_INPUT_VALUE');
		expect(serialized).not.toContain('RAW_RESULT_BODY_SHOULD_NOT_PERSIST');
		expect(serialized).not.toContain('script:child-ok');
		expect(serialized).not.toContain('Incremented counter cleanly');
	});

	it('enforces command exposure invariants (DESKTOP_MCP_COMMANDS, HUMAN_COMMANDS, APP_CALLABLE_SHELL_COMMANDS_V3, boot-only)', async () => {
		expect(DESKTOP_MCP_COMMANDS).toContain('run-list');
		expect(DESKTOP_MCP_COMMANDS).toContain('run-get');
		expect(DESKTOP_MCP_COMMANDS).not.toContain('run-share');
		expect(DESKTOP_MCP_COMMANDS).not.toContain('run-stop');

		expect(HUMAN_COMMANDS).toContain('run-share');
		expect(HUMAN_COMMANDS).toContain('run-stop');
		expect(HUMAN_COMMANDS).not.toContain('run-list');
		expect(HUMAN_COMMANDS).not.toContain('run-get');

		for (const name of ['run-list', 'run-get', 'run-share', 'run-stop', RUN_SETTLE]) {
			expect(APP_CALLABLE_SHELL_COMMANDS_V3).not.toContain(name);
		}

		const h = await createHarness();
		// Apps cannot call any run-* command through their app port.
		const watcherPort = h.kernel.appPort('watcher');
		for (const cmd of ['run-list', 'run-get', 'run-share', 'run-stop'] as const) {
			const res = await watcherPort.call(
				cmd,
				cmd === 'run-list' ? {} : { run: 'run_0000000000000000', project: 'prj_shared' }
			);
			expect(res.success, cmd).toBe(false);
		}
		// Boot-only `run-settle` is unreachable from palette or agent even with a valid RunV1 payload.
		const validRunPayload: RunV1 = {
			id: 'run_deadbeefcafebabe',
			kind: 'copilot-turn',
			state: 'running',
			actor: 'agent:copilot',
			person: 'local',
			session: 'cps_0000000000000099',
			turn: 1,
			scope: { workspace: 'personal' },
			sharedProjects: [],
			budget: {
				calls: 40,
				rounds: 16,
				inputTokens: 1_000_000,
				outputTokens: 16_384,
				seconds: 600,
			},
			spent: { calls: 0, rounds: 0, inputTokens: 0, outputTokens: 0, seconds: 0 },
			calls: [],
			taintSources: [],
			startedAt: 1_700_000_000_000,
			updatedAt: 1_700_000_000_000,
		};
		const beforeRuns = (await h.store.list<RunV1>(RUN_TABLE)).data.length;
		const paletteSettle = await h.kernel.call(RUN_SETTLE, {
			event: 'started',
			run: validRunPayload,
		});
		expect(paletteSettle.success).toBe(false);
		expect(paletteSettle.error?.code).toBe('COMMAND_NOT_FOUND');
		const agentSettle = await h.kernel.agent.call(RUN_SETTLE, {
			event: 'started',
			run: validRunPayload,
		});
		expect(agentSettle.success).toBe(false);
		expect(agentSettle.error?.code).toBe('COMMAND_NOT_FOUND');
		expect((await h.store.list<RunV1>(RUN_TABLE)).data.length).toBe(beforeRuns);
		expect(await h.store.get(RUN_TABLE, validRunPayload.id)).toBeNull();
		// Agents receive HUMAN_REQUIRED on run-share and run-stop.
		const agentShare = await h.kernel.agent.call('run-share', {
			run: 'run_0000000000000000',
			project: 'prj_shared',
		});
		expect(agentShare.error?.code).toBe('HUMAN_REQUIRED');
		const agentStop = await h.kernel.agent.call('run-stop', {
			run: 'run_0000000000000000',
		});
		expect(agentStop.error?.code).toBe('HUMAN_REQUIRED');
	});

	it('T44: enforces private-by-default visibility, dual-shared project B isolation, redacted RunViewerViewV1, and immediate unshare/archive revocation across run-get, run-list, and retained event-list', async () => {
		const h = await createHarness({
			identity: providerIdentity(),
			signInEmail: 'ada@example.com',
			scripts: {
				'turn-parent': [
					{
						tools: [{ name: 'delegate__counter__auditor', input: { goal: 'script:child-run' } }],
					},
					{ text: 'Done.' },
				],
				'child-run': [{ tools: [{ name: 'counter-get', input: {} }] }, { text: 'Child done.' }],
			},
		});

		// Ada starts a session scoped to `prj_secret` (which Bea CANNOT enter).
		const started = await h.kernel.call<{ session: { id: string } }>(
			'copilot-session-start',
			{},
			{ scope: { workspace: 'personal', project: 'prj_secret' } }
		);
		expect(started.success, JSON.stringify(started.error)).toBe(true);
		const sessionId = started.data?.session.id as string;

		const sent = await h.kernel.call<{ turn: CopilotTurnV1; run: string }>(
			'copilot-message-send',
			{ session: sessionId, text: 'script:turn-parent' },
			{ scope: { workspace: 'personal', project: 'prj_secret' } }
		);
		expect(sent.success, JSON.stringify(sent.error)).toBe(true);
		const parentRunId = sent.data?.run as string;

		const adaList = await h.kernel.call<{ runs: RunSummaryV1[] }>('run-list', {});
		const childRunId = adaList.data?.runs.find((r) => r.kind === 'delegation')?.id as string;
		expect(childRunId).toMatch(/^run_[0-9a-f]{16}$/);

		// Ada cannot share into a project she cannot enter (`prj_closed`) or a nonexistent project.
		const shareClosed = await h.kernel.call('run-share', {
			run: childRunId,
			project: 'prj_closed',
		});
		expect(shareClosed.error?.code).toBe('PROJECT_NOT_FOUND');
		const shareMissing = await h.kernel.call('run-share', {
			run: childRunId,
			project: 'does-not-exist',
		});
		expect(shareMissing.error?.code).toBe('PROJECT_NOT_FOUND');

		// 1. BEFORE SHARE: Bea sees nothing in run-get, run-list, or event-list.
		await signInAs(h.kernel, 'bea@example.com');
		const beforeGet = await h.kernel.call('run-get', { run: childRunId });
		expect(beforeGet.error?.code).toBe('RUN_NOT_FOUND');
		const beforeList = await h.kernel.call<{ runs: RunSummaryV1[] }>('run-list', {});
		expect(beforeList.data?.runs).toEqual([]);
		const beforeEvents = await h.kernel.call<{ events: EventV1[] }>('event-list', {
			kinds: ['run-started', 'run-updated', 'run-shared', 'run-stopped'],
		});
		expect(beforeEvents.data?.events).toEqual([]);

		// 2. DUAL SHARE: Ada shares child run into BOTH `shared` (slug -> `prj_shared`, Bea admitted)
		// AND `prj_secret` (Bea NOT admitted).
		await signInAs(h.kernel, 'ada@example.com');
		const shareA = await h.kernel.call<{ run: string; sharedProjects: string[] }>('run-share', {
			run: childRunId,
			project: 'shared',
		});
		expect(shareA.success, JSON.stringify(shareA.error)).toBe(true);
		expect(shareA.data?.sharedProjects).toEqual(['prj_shared']);

		const shareB = await h.kernel.call<{ run: string; sharedProjects: string[] }>('run-share', {
			run: childRunId,
			project: 'prj_secret',
		});
		expect(shareB.success, JSON.stringify(shareB.error)).toBe(true);
		expect(shareB.data?.sharedProjects).toEqual(['prj_shared', 'prj_secret']);

		// Owner view keeps full RunOwnerViewV1 fields.
		const adaGet = await h.kernel.call<{ run: RunOwnerViewV1 }>('run-get', { run: childRunId });
		expect(adaGet.data?.run.session).toBe(sessionId);
		expect(adaGet.data?.run.scope).toEqual({ workspace: 'personal', project: 'prj_secret' });
		expect(adaGet.data?.run.sharedProjects).toEqual(['prj_shared', 'prj_secret']);
		expect(adaGet.data?.run.person).toBe(ADA);

		// 3. AFTER DUAL SHARE: Bea gets strictly redacted RunViewerViewV1 with zero prj_secret leakage.
		await signInAs(h.kernel, 'bea@example.com');
		const beaGet = await h.kernel.call<{ run: RunViewerViewV1 & Record<string, unknown> }>(
			'run-get',
			{ run: childRunId }
		);
		expect(beaGet.success, JSON.stringify(beaGet.error)).toBe(true);
		const view = beaGet.data?.run as RunViewerViewV1 & Record<string, unknown>;
		expect(view.id).toBe(childRunId);
		expect(view.person).toBe('human:person');
		expect(view.sharedProjects).toEqual(['prj_shared']);
		expect(view.session).toBeUndefined();
		expect(view.turn).toBeUndefined();
		expect(view.delegation).toBeUndefined();
		expect(view.scope).toBeUndefined();
		expect(view.sponsor).toBeUndefined();
		expect(view.agentMember).toBeUndefined();
		// Parent run is NOT shared yet -> parentRun omitted for Bea.
		expect(view.parentRun).toBeUndefined();
		expect(JSON.stringify(view)).not.toContain('prj_secret');
		expect(JSON.stringify(view)).not.toContain(ADA);

		// Bea's run-list omits `scope`, filters `sharedProjects` to `['prj_shared']`, and refuses `prj_secret`.
		const beaList = await h.kernel.call<{ runs: RunSummaryV1[] }>('run-list', {
			project: 'prj_shared',
		});
		expect(beaList.data?.runs).toHaveLength(1);
		expect(beaList.data?.runs[0]?.scope).toBeUndefined();
		expect(beaList.data?.runs[0]?.sharedProjects).toEqual(['prj_shared']);
		const beaSecretList = await h.kernel.call('run-list', { project: 'prj_secret' });
		expect(beaSecretList.error?.code).toBe('PROJECT_NOT_FOUND');

		// Bea's event-list sees shared run events with human actor redacted and ZERO mention of `prj_secret`.
		const beaEvents = await h.kernel.call<{ events: EventV1[] }>('event-list', {
			kinds: ['run-started', 'run-updated', 'run-shared', 'run-stopped'],
		});
		expect(beaEvents.success).toBe(true);
		expect((beaEvents.data?.events ?? []).length).toBeGreaterThanOrEqual(1);
		const eventsJson = JSON.stringify(beaEvents.data?.events);
		expect(eventsJson).not.toContain('prj_secret');
		expect(eventsJson).not.toContain(ADA);
		for (const ev of beaEvents.data?.events ?? []) {
			if (ev.actor.startsWith('human:')) expect(ev.actor).toBe('human:person');
			// Valid ResourceLinkV2 subjects only (`project` or `section: 'inbox'`).
			expect(['project', 'section']).toContain(ev.subject.kind);
		}

		// Bea cannot call run-share on Ada's run (oracle parity -> RUN_NOT_FOUND).
		const beaShare = await h.kernel.call('run-share', {
			run: childRunId,
			project: 'prj_shared',
		});
		expect(beaShare.error?.code).toBe('RUN_NOT_FOUND');

		// When Ada also shares parentRun into `prj_shared`, Bea's child run-get now includes `parentRun`.
		await signInAs(h.kernel, 'ada@example.com');
		expect(
			(await h.kernel.call('run-share', { run: parentRunId, project: 'prj_shared' })).success
		).toBe(true);
		await signInAs(h.kernel, 'bea@example.com');
		const beaWithParent = await h.kernel.call<{ run: RunViewerViewV1 }>('run-get', {
			run: childRunId,
		});
		expect(beaWithParent.data?.run.parentRun).toBe(parentRunId);

		// 4. AFTER UNSHARE: Ada unshares child & parent from `prj_shared` -> Bea IMMEDIATELY loses access
		// on BOTH `run-get` AND retained `event-list`!
		await signInAs(h.kernel, 'ada@example.com');
		const unsharedChild = await h.kernel.call<{ sharedProjects: string[] }>('run-share', {
			run: childRunId,
			project: 'prj_shared',
			unshare: true,
		});
		expect(unsharedChild.success).toBe(true);
		expect(unsharedChild.data?.sharedProjects).toEqual(['prj_secret']);
		await h.kernel.call('run-share', {
			run: parentRunId,
			project: 'prj_shared',
			unshare: true,
		});

		await signInAs(h.kernel, 'bea@example.com');
		expect((await h.kernel.call('run-get', { run: childRunId })).error?.code).toBe('RUN_NOT_FOUND');
		expect((await h.kernel.call<{ runs: RunSummaryV1[] }>('run-list', {})).data?.runs).toEqual([]);
		const afterUnshareEvents = await h.kernel.call<{ events: EventV1[] }>('event-list', {
			kinds: ['run-started', 'run-updated', 'run-shared', 'run-stopped'],
		});
		expect(afterUnshareEvents.data?.events).toEqual([]);

		// 5. ARCHIVE REVOCATION: Re-share into `prj_shared`, archive `prj_shared` -> Bea loses access immediately,
		// and Ada cannot newly share into an archived project.
		await signInAs(h.kernel, 'ada@example.com');
		await h.kernel.call('run-share', { run: childRunId, project: 'prj_shared' });
		await signInAs(h.kernel, 'cara@example.com');
		const archived = await h.kernel.call('project-archive', { project: 'prj_shared' });
		expect(archived.success, JSON.stringify(archived.error)).toBe(true);

		await signInAs(h.kernel, 'bea@example.com');
		expect((await h.kernel.call('run-get', { run: childRunId })).error?.code).toBe('RUN_NOT_FOUND');
		const afterArchiveEvents = await h.kernel.call<{ events: EventV1[] }>('event-list', {
			kinds: ['run-started', 'run-updated', 'run-shared', 'run-stopped'],
		});
		expect(afterArchiveEvents.data?.events).toEqual([]);

		await signInAs(h.kernel, 'ada@example.com');
		const shareArchived = await h.kernel.call('run-share', {
			run: parentRunId,
			project: 'prj_shared',
		});
		expect(shareArchived.error?.code).toBe('PROJECT_NOT_FOUND');
	});

	it('D181: enforces run-stop authorization matrix (owner, workspace owner, collaborator RUN_STOP_FORBIDDEN, unshared RUN_NOT_FOUND, terminal RUN_NOT_ACTIVE)', async () => {
		const h = await createHarness({
			identity: providerIdentity(),
			signInEmail: 'ada@example.com',
			scripts: {
				hang: [{ hang: true }],
			},
		});

		const started = await h.kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const sessionId = started.data?.session.id as string;
		const sent = await h.kernel.call<{ turn: CopilotTurnV1; run: string }>('copilot-message-send', {
			session: sessionId,
			text: 'script:hang',
			wait: false,
		});
		expect(sent.success).toBe(true);
		const runId = sent.data?.run as string;

		// While unshared: BOTH Bea (collaborator) AND Cara (workspace owner) get RUN_NOT_FOUND (oracle parity).
		await signInAs(h.kernel, 'bea@example.com');
		expect((await h.kernel.call('run-stop', { run: runId })).error?.code).toBe('RUN_NOT_FOUND');
		await signInAs(h.kernel, 'cara@example.com');
		expect((await h.kernel.call('run-stop', { run: runId })).error?.code).toBe('RUN_NOT_FOUND');

		// Ada shares the run into `prj_shared` (admitting Bea and Cara).
		// Note: signing out in provider mode stops in-memory turns, so re-seed an active running row in `prj_shared`
		// to test D181 stop permissions across people deterministically!
		await signInAs(h.kernel, 'ada@example.com');
		const liveRun: RunV1 = {
			id: 'run_1111222233334444',
			kind: 'copilot-turn',
			state: 'running',
			actor: 'agent:copilot',
			person: ADA,
			session: sessionId,
			turn: 99,
			scope: { workspace: 'personal', project: 'prj_secret' },
			sharedProjects: ['prj_shared'],
			budget: { calls: 40, rounds: 16, inputTokens: 1_000_000, outputTokens: 16_384, seconds: 600 },
			spent: { calls: 0, rounds: 0, inputTokens: 0, outputTokens: 0, seconds: 0 },
			calls: [],
			taintSources: [],
			startedAt: 1_700_000_000_000,
			updatedAt: 1_700_000_000_000,
		};
		await h.store.create(RUN_TABLE, liveRun as never);

		// Non-owner shared-project collaborator Bea gets RUN_STOP_FORBIDDEN.
		await signInAs(h.kernel, 'bea@example.com');
		expect((await h.kernel.call('run-stop', { run: liveRun.id })).error?.code).toBe(
			'RUN_STOP_FORBIDDEN'
		);

		// Workspace owner Cara CAN stop the shared run!
		await signInAs(h.kernel, 'cara@example.com');
		const caraStop = await h.kernel.call<{
			run: string;
			state: string;
			stopReason: string;
			withdrawnConfirmations: number;
		}>('run-stop', { run: liveRun.id });
		expect(caraStop.success, JSON.stringify(caraStop.error)).toBe(true);
		expect(caraStop.data).toMatchObject({
			run: liveRun.id,
			state: 'stopped',
			stopReason: 'user-stopped',
			withdrawnConfirmations: 0,
		});

		// Stopping an already terminal run returns RUN_NOT_ACTIVE.
		expect((await h.kernel.call('run-stop', { run: liveRun.id })).error?.code).toBe(
			'RUN_NOT_ACTIVE'
		);
	});

	it('stops a waiting copilot-turn run with confirmation withdrawal and stops child delegation runs cleanly', async () => {
		const h = await createHarness({
			scripts: {
				'ask-turn': [
					{ tools: [{ name: 'counter-inc', input: { by: 3 } }] },
					{ text: 'Should never reach here after stop.' },
				],
			},
		});

		// Require confirmation for `counter-inc` so the turn enters `waiting` with a pending confirmation.
		await h.kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'counter',
			command: 'counter-inc',
			mode: 'ask',
		});

		const started = await h.kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const sessionId = started.data?.session.id as string;
		const sent = await h.kernel.call<{ turn: CopilotTurnV1; run: string }>('copilot-message-send', {
			session: sessionId,
			text: 'script:ask-turn',
		});
		expect(sent.success, JSON.stringify(sent.error)).toBe(true);
		expect(sent.data?.turn.state).toBe('waiting');
		const parentRunId = sent.data?.run as string;

		// Seed an active child delegation run linked to `parentRunId` to verify cascade stop (`parent-stopped`).
		const childRun: RunV1 = {
			id: 'run_aaaa0000bbbb1111',
			kind: 'delegation',
			state: 'waiting',
			actor: 'agent:copilot',
			person: 'local',
			specialist: 'counter/auditor',
			session: sessionId,
			turn: sent.data?.turn.seq ?? 1,
			parentRun: parentRunId,
			scope: { workspace: 'personal' },
			sharedProjects: [],
			budget: { calls: 6, rounds: 4, inputTokens: 16_000, outputTokens: 2_000, seconds: 60 },
			spent: { calls: 1, rounds: 1, inputTokens: 100, outputTokens: 50, seconds: 0.2 },
			calls: [],
			taintSources: [],
			startedAt: 1_700_000_000_000,
			updatedAt: 1_700_000_000_000,
		};
		await h.store.create(RUN_TABLE, childRun as never);

		const stopped = await h.kernel.call<{
			run: string;
			state: string;
			stopReason: string;
			withdrawnConfirmations: number;
		}>('run-stop', { run: parentRunId });
		expect(stopped.success, JSON.stringify(stopped.error)).toBe(true);
		expect(stopped.data).toEqual({
			run: parentRunId,
			state: 'stopped',
			stopReason: 'user-stopped',
			withdrawnConfirmations: 1,
		});

		const parentAfter = await h.kernel.call<{ run: RunOwnerViewV1 }>('run-get', {
			run: parentRunId,
		});
		expect(parentAfter.data?.run).toMatchObject({
			state: 'stopped',
			stopReason: 'user-stopped',
		});
		const childAfter = await h.kernel.call<{ run: RunOwnerViewV1 }>('run-get', {
			run: childRun.id,
		});
		expect(childAfter.data?.run).toMatchObject({
			state: 'stopped',
			stopReason: 'parent-stopped',
		});

		// Pending confirmation was withdrawn.
		const inbox = await h.kernel.call<{
			notifications: Array<{ confirmation?: { state: string } }>;
		}>('notification-list', {});
		const confs = (inbox.data?.notifications ?? []).filter((n) => n.confirmation !== undefined);
		expect(confs.length).toBe(1);
		expect(confs[0]?.confirmation?.state).toBe('withdrawn');
	});

	it('stops ONLY a live child delegation run while allowing the parent turn to continue cleanly', async () => {
		const h = await createHarness({
			scripts: {
				'parent-continues': [
					{
						tools: [{ name: 'delegate__counter__auditor', input: { goal: 'script:child-hang' } }],
					},
					{ text: 'Parent recovered after child stopped.' },
				],
				'child-hang': [{ hang: true }],
			},
		});

		const started = await h.kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const sessionId = started.data?.session.id as string;

		const sending = h.kernel.call<{ turn: CopilotTurnV1; run: string }>('copilot-message-send', {
			session: sessionId,
			text: 'script:parent-continues',
		});

		// Wait until the child delegation run appears as active in `run-list`.
		let childRunId: string | undefined;
		await vi.waitFor(async () => {
			const list = await h.kernel.call<{ runs: RunSummaryV1[] }>('run-list', {
				kind: 'delegation',
				state: 'running',
			});
			childRunId = list.data?.runs[0]?.id;
			expect(childRunId).toMatch(/^run_[0-9a-f]{16}$/);
		}, SETTLED);

		const stopChild = await h.kernel.call<{
			run: string;
			state: string;
			stopReason: string;
		}>('run-stop', { run: childRunId as string });
		expect(stopChild.success, JSON.stringify(stopChild.error)).toBe(true);
		expect(stopChild.data).toMatchObject({
			run: childRunId,
			state: 'stopped',
			stopReason: 'user-stopped',
		});

		// Parent turn continues and finishes cleanly!
		const parentResult = await sending;
		expect(parentResult.success, JSON.stringify(parentResult.error)).toBe(true);
		expect(parentResult.data?.turn.state).toBe('done');
		expect(parentResult.data?.turn.reply).toContain('Parent recovered');

		const parentGet = await h.kernel.call<{ run: RunOwnerViewV1 }>('run-get', {
			run: parentResult.data?.run as string,
		});
		expect(parentGet.data?.run.state).toBe('done');
		const childGet = await h.kernel.call<{ run: RunOwnerViewV1 }>('run-get', {
			run: childRunId as string,
		});
		expect(childGet.data?.run).toMatchObject({
			state: 'stopped',
			stopReason: 'user-stopped',
		});
	});

	it('excludes viewer.app for all four run-* event kinds in canSeeEvent and app event-list', async () => {
		const h = await createHarness({
			scripts: {
				'emit-run': [{ text: 'Hello.' }],
			},
		});

		// Direct unit proof of `canSeeEvent` app exclusion for all four `run-*` kinds.
		for (const kind of ['run-started', 'run-updated', 'run-shared', 'run-stopped'] as const) {
			const seenByApp = canSeeEvent(
				{
					kind,
					scope: { workspace: 'personal', project: 'prj_shared' },
					actor: 'human:local',
					runId: 'run_0123456789abcdef',
					runOwner: 'local',
				},
				{
					person: 'local',
					app: { instance: 'watcher', plugin: 'watcher', project: true, granted: new Set() },
				},
				{
					allows: () => true,
					enabled: () => true,
					runOf: () => ({ person: 'local', sharedProjects: ['prj_shared'] }),
					projectActive: () => true,
				}
			);
			expect(seenByApp, kind).toBe(false);
		}

		// End-to-end proof: create a run, share it, create a project (normal event), and verify
		// the `watcher` app (holding the `events` grant) sees `project-created` but ZERO `run-*` events.
		const started = await h.kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const sent = await h.kernel.call<{ run: string }>('copilot-message-send', {
			session: started.data?.session.id as string,
			text: 'script:emit-run',
		});
		expect(sent.success).toBe(true);
		await h.kernel.call('run-share', {
			run: sent.data?.run as string,
			project: 'prj_shared',
		});
		const createdProj = await h.kernel.call('project-create', { name: 'Gamma' });
		expect(createdProj.success).toBe(true);

		const personEvents = await h.kernel.call<{ events: EventV1[] }>('event-list', {
			kinds: ['run-started', 'run-updated', 'run-shared', 'run-stopped'],
		});
		expect((personEvents.data?.events ?? []).length).toBeGreaterThanOrEqual(2);

		const watcherEvents = await h.kernel
			.appPort('watcher')
			.call<{ events: EventV1[] }>('event-list', {});
		expect(watcherEvents.success, JSON.stringify(watcherEvents.error)).toBe(true);
		const kinds = (watcherEvents.data?.events ?? []).map((e) => e.kind);
		expect(kinds).toContain('project-created');
		expect(kinds).not.toContain('run-started');
		expect(kinds).not.toContain('run-updated');
		expect(kinds).not.toContain('run-shared');
		expect(kinds).not.toContain('run-stopped');
	});

	it('maintains empty-store replayKernel parity via boot-only run-settle through creation, sharing, stopping, unsharing, and event-list readback', async () => {
		const h = await createHarness({
			scripts: {
				'replay-ask': [
					{ tools: [{ name: 'counter-inc', input: { by: 1 } }] },
					{ text: 'Never reached.' },
				],
			},
		});

		await h.kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'counter',
			command: 'counter-inc',
			mode: 'ask',
		});

		const started = await h.kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const sessionId = started.data?.session.id as string;
		const sent = await h.kernel.call<{ turn: CopilotTurnV1; run: string }>('copilot-message-send', {
			session: sessionId,
			text: 'script:replay-ask',
		});
		expect(sent.success).toBe(true);
		expect(sent.data?.turn.state).toBe('waiting');
		const runId = sent.data?.run as string;

		expect((await h.kernel.call('run-share', { run: runId, project: 'prj_shared' })).success).toBe(
			true
		);
		const stopped = await h.kernel.call<{ withdrawnConfirmations: number }>('run-stop', {
			run: runId,
		});
		expect(stopped.success).toBe(true);
		expect(stopped.data?.withdrawnConfirmations).toBe(1);
		expect(
			(await h.kernel.call('run-share', { run: runId, project: 'prj_shared', unshare: true }))
				.success
		).toBe(true);

		const liveEvents = await h.kernel.call<{ events: EventV1[] }>('event-list', {
			kinds: ['run-started', 'run-updated', 'run-shared', 'run-stopped'],
		});
		expect((liveEvents.data?.events ?? []).length).toBeGreaterThanOrEqual(4);
		const liveRun = await h.store.get<RunV1>(RUN_TABLE, runId);
		expect(liveRun).toMatchObject({
			id: runId,
			state: 'stopped',
			stopReason: 'user-stopped',
			sharedProjects: [],
		});

		// Replay the full journal onto a fresh store seeded ONLY with the initial projects.
		const replayStore = new MemoryAdapter();
		await replayStore.batch([
			{
				method: 'PUT',
				path: '/project/prj_shared',
				body: makeProject('prj_shared', 'shared'),
			},
			{
				method: 'PUT',
				path: '/project/prj_secret',
				body: makeProject('prj_secret', 'secret'),
			},
			{
				method: 'PUT',
				path: '/project/prj_closed',
				body: makeProject('prj_closed', 'closed', { mode: 'restricted', members: [BEA] }),
			},
		]);

		const recorded = await h.journal.read();
		const replayed = await replayKernel(recorded, {
			store: replayStore,
			deployment: h.deployment,
			ports: h.ports,
			keep: true,
		});
		if (replayed.kernel) disposers.push(() => replayed.kernel?.dispose() ?? Promise.resolve());
		expect(replayed.report.diverged).toBe(false);
		expect(replayed.report.entries.filter((e) => e.status !== 'same')).toEqual([]);

		const replayedRun = await replayStore.get<RunV1>(RUN_TABLE, runId);
		expect(replayedRun).toEqual(liveRun);

		const replayedEvents = await replayed.kernel?.call<{ events: EventV1[] }>('event-list', {
			kinds: ['run-started', 'run-updated', 'run-shared', 'run-stopped'],
		});
		expect(replayedEvents?.data?.events).toEqual(liveEvents.data?.events);
	});

	it('prunes expired runs alongside expired sessions/turns, enforces the 2,000 workspace cap, accounts runs in limit-usage-get, and paginates run-list', async () => {
		const DAY = 86_400_000;
		const startNow = 1_700_000_000_000;
		const h = await createHarness({
			startNow,
			scripts: {
				quick: [{ text: 'ok' }],
			},
		});

		// Seed an expired ended session, turn, and terminal run (40 days old > default 30 days).
		const oldAt = startNow - 40 * DAY;
		await h.store.create(COPILOT_SESSION_TABLE, {
			id: 'cps_0000000000000001',
			workspace: 'personal',
			person: 'local',
			scope: { workspace: 'personal' },
			provider: 'test',
			model: 'scripted',
			taint: [],
			createdAt: oldAt,
			endedAt: oldAt,
		} as never);
		await h.store.create(COPILOT_TURN_TABLE, {
			id: 'cps_0000000000000001~000001',
			session: 'cps_0000000000000001',
			seq: 1,
			person: 'local',
			text: 'old',
			state: 'done',
			calls: [],
			usage: { inputTokens: 1, outputTokens: 1 },
		} as never);
		await h.store.create(RUN_TABLE, {
			id: 'run_0000000000000001',
			kind: 'copilot-turn',
			state: 'done',
			actor: 'agent:copilot',
			person: 'local',
			session: 'cps_0000000000000001',
			turn: 1,
			scope: { workspace: 'personal' },
			sharedProjects: [],
			budget: { calls: 40, rounds: 16, inputTokens: 1_000_000, outputTokens: 16_384, seconds: 600 },
			spent: { calls: 0, rounds: 1, inputTokens: 1, outputTokens: 1, seconds: 0.1 },
			calls: [],
			taintSources: [],
			startedAt: oldAt,
			updatedAt: oldAt,
			finishedAt: oldAt,
		} as never);

		// Also seed 5 recent terminal runs to test pagination and limit-usage-get.
		for (let i = 2; i <= 6; i++) {
			const hex = i.toString(16).padStart(16, '0');
			await h.store.create(RUN_TABLE, {
				id: `run_${hex}`,
				kind: 'copilot-turn',
				state: 'done',
				actor: 'agent:copilot',
				person: 'local',
				session: 'cps_recent0000000001',
				turn: i,
				scope: { workspace: 'personal' },
				sharedProjects: [],
				budget: {
					calls: 40,
					rounds: 16,
					inputTokens: 1_000_000,
					outputTokens: 16_384,
					seconds: 600,
				},
				spent: { calls: 0, rounds: 1, inputTokens: 1, outputTokens: 1, seconds: 0.1 },
				calls: [],
				taintSources: [],
				startedAt: startNow - 10_000 + i * 100,
				updatedAt: startNow - 10_000 + i * 100,
				finishedAt: startNow - 10_000 + i * 100,
			} as never);
		}

		// Starting a new run triggers retention pruning via boot-only `run-settle`.
		const started = await h.kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const sent = await h.kernel.call<{ run: string }>('copilot-message-send', {
			session: started.data?.session.id as string,
			text: 'script:quick',
		});
		expect(sent.success).toBe(true);

		// Expired run, session, and turn were pruned; recent runs remain.
		expect(await h.store.get(RUN_TABLE, 'run_0000000000000001')).toBeNull();
		expect(await h.store.get(COPILOT_SESSION_TABLE, 'cps_0000000000000001')).toBeNull();
		expect(await h.store.get(COPILOT_TURN_TABLE, 'cps_0000000000000001~000001')).toBeNull();
		expect(await h.store.get(RUN_TABLE, 'run_0000000000000002')).not.toBeNull();

		// Pagination + invalid cursor check.
		const badCursor = await h.kernel.call('run-list', { cursor: 'not-a-cursor' });
		expect(badCursor.error?.code).toBe('VALIDATION_ERROR');

		const page1 = await h.kernel.call<{ runs: RunSummaryV1[]; nextCursor?: string }>('run-list', {
			limit: 3,
		});
		expect(page1.data?.runs).toHaveLength(3);
		expect(page1.data?.nextCursor).toBeTypeOf('string');
		const page2 = await h.kernel.call<{ runs: RunSummaryV1[]; nextCursor?: string }>('run-list', {
			limit: 3,
			cursor: page1.data?.nextCursor,
		});
		expect(page2.data?.runs).toHaveLength(3);
		expect(page2.data?.nextCursor).toBeUndefined();
		const seenIds = new Set([
			...(page1.data?.runs ?? []).map((r) => r.id),
			...(page2.data?.runs ?? []).map((r) => r.id),
		]);
		expect(seenIds.size).toBe(6);

		// `limit-usage-get` accounts for the `run` table with cap 2,000.
		const usage = await h.kernel.call<{
			runs?: { count: number; limit: number; bytes: number };
		}>('limit-usage-get', {});
		expect(usage.success, JSON.stringify(usage.error)).toBe(true);
		expect(usage.data?.runs?.count).toBe(6);
		expect(usage.data?.runs?.limit).toBe(RUN_CAP);
		expect(usage.data?.runs?.bytes).toBeGreaterThan(0);

		// 2,000-record workspace cap: seed up to 2,005 terminal runs and start 1 more -> trimmed to 2,000!
		const bulkOps: Array<{ method: 'PUT'; path: string; body: RunV1 }> = [];
		for (let i = 10; i < 2_010; i++) {
			const id = `run_${i.toString(16).padStart(16, '0')}`;
			bulkOps.push({
				method: 'PUT',
				path: `/${RUN_TABLE}/${id}`,
				body: {
					id,
					kind: 'copilot-turn',
					state: 'done',
					actor: 'agent:copilot',
					person: 'local',
					session: 'cps_bulk000000000001',
					turn: i,
					scope: { workspace: 'personal' },
					sharedProjects: [],
					budget: {
						calls: 40,
						rounds: 16,
						inputTokens: 1_000_000,
						outputTokens: 16_384,
						seconds: 600,
					},
					spent: { calls: 0, rounds: 1, inputTokens: 1, outputTokens: 1, seconds: 0.1 },
					calls: [],
					taintSources: [],
					startedAt: startNow - 5_000 + i,
					updatedAt: startNow - 5_000 + i,
					finishedAt: startNow - 5_000 + i,
				},
			});
		}
		for (let i = 0; i < bulkOps.length; i += 200) {
			await h.store.batch(bulkOps.slice(i, i + 200));
		}

		h.advanceClock(10_000);
		const sentCap = await h.kernel.call<{ run: string }>('copilot-message-send', {
			session: started.data?.session.id as string,
			text: 'script:quick',
		});
		expect(sentCap.success).toBe(true);

		const afterCap = (await h.store.list<RunV1>(RUN_TABLE)).data;
		expect(afterCap.length).toBe(RUN_CAP);
		// The newly created run survived and oldest terminal runs were evicted.
		expect(afterCap.some((r) => r.id === sentCap.data?.run)).toBe(true);
		expect(afterCap.some((r) => r.id === 'run_0000000000000002')).toBe(false);
	});

	it('revokes shared run and retained run-* events immediately on project member removal and excludes run-* from hosted mcpOptions()', async () => {
		const h = await createHarness({
			identity: providerIdentity(),
			signInEmail: 'ada@example.com',
			scripts: {
				'short-ok': [{ text: 'ok' }],
			},
		});

		// Hosted `mcpOptions()` excludes all `run-*` commands (`category: 'copilot'`).
		const hostedNames = (h.parts.mcpOptions()?.commands ?? []).map((c) => c.name);
		for (const name of ['run-list', 'run-get', 'run-share', 'run-stop', RUN_SETTLE]) {
			expect(hostedNames, name).not.toContain(name);
		}

		const started = await h.kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const sent = await h.kernel.call<{ run: string }>('copilot-message-send', {
			session: started.data?.session.id as string,
			text: 'script:short-ok',
		});
		const runId = sent.data?.run as string;
		expect((await h.kernel.call('run-share', { run: runId, project: 'prj_shared' })).success).toBe(
			true
		);

		// Bea sees the shared run and its run-* events.
		await signInAs(h.kernel, 'bea@example.com');
		expect((await h.kernel.call('run-get', { run: runId })).success).toBe(true);
		const beaBefore = await h.kernel.call<{ events: EventV1[] }>('event-list', {
			kinds: ['run-started', 'run-updated', 'run-shared', 'run-stopped'],
		});
		expect((beaBefore.data?.events ?? []).length).toBeGreaterThanOrEqual(1);

		// Workspace owner Cara removes Bea from `prj_shared` via `project-update`.
		await signInAs(h.kernel, 'cara@example.com');
		const updated = await h.kernel.call('project-update', {
			project: 'prj_shared',
			access: { mode: 'restricted', members: [ADA, CARA] },
		});
		expect(updated.success, JSON.stringify(updated.error)).toBe(true);

		// Bea IMMEDIATELY loses access on both `run-get` and retained `event-list`!
		await signInAs(h.kernel, 'bea@example.com');
		expect((await h.kernel.call('run-get', { run: runId })).error?.code).toBe('RUN_NOT_FOUND');
		const beaAfter = await h.kernel.call<{ events: EventV1[] }>('event-list', {
			kinds: ['run-started', 'run-updated', 'run-shared', 'run-stopped'],
		});
		expect(beaAfter.data?.events).toEqual([]);
	});
});
