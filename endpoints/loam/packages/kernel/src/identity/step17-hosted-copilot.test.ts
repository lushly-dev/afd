/**
 * Phase 5 Milestone C — Step 17c2 (spec 10.2.5, P5-C6 browser rows):
 * - `COPILOT_ROUTED_COMMANDS` (13 commands) and `isCopilotRoutedCall` predicate
 * - Browser copilot routing to `POST <base>api/copilot/call` vs local commands vs A6 `HUMAN_REQUIRED`
 * - Single-confirmation `RAISED` handoff (zero local `ntf_*`, awaited refresh, verified `sntf_*`, inbox note)
 * - Waiting turn wakeup on server `sntf_*` confirmation settle (confirm & decline) + `confirmation-get`/`-withdraw` split
 * - Local `suggest` handling (browser `SuggestionV1`, zero `copilotCall` requests)
 * - `act` + taint forwarding (omitted when empty, deduplicated 1..16 when tainted, server taint-lowering to `ask`)
 * - Adversarial `RAISED` rejection (unverified / wrong-session `sntf_*` never bound to turn)
 * - A5 replay parity (`hostedRoutingVersion: 3`, copilot reads recorded vs human reads unrecorded, zero divergence)
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import type { JournalEntry } from '@lushly-dev/afd-core';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import type { IdentityV1 } from '@lushly-dev/loam-manifest';
import type { NotificationV1 } from '@lushly-dev/loam-sdk';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it } from 'vitest';
import type {
	CopilotAgentCapabilityV1,
	CopilotRunnerV1,
	CopilotRunV1,
	CopilotSessionV1,
	CopilotTurnV1,
} from '../copilot/types.js';
import { createKernelParts, type KernelParts } from '../kernel.js';
import { SCOPED_PROJECTS, scopedDeployment, scopedPorts } from '../scope/fixtures.js';
import type { ProjectV1 } from '../scope/records.js';
import { createFixedEnvironment, createSeededRandom, createSteppingClock } from '../session.js';
import { NOTIFICATION_TABLE } from '../settings/notifications.js';
import { replayKernel } from '../testing.js';
import {
	SERVER_NOTIFICATION_ID,
	type ServerCallAnswerV1,
	type ServerCallRequestV1,
	type TrustRecordSnapshotV1,
} from '../trust-records.js';
import type { KernelEvent } from '../types.js';
import { COPILOT_ROUTED_COMMANDS, isCopilotRoutedCall } from './hosted.js';

const OLU = 'mock-user-olu@example.com';
const BEA = 'mock-user-bea@example.com';
const PROVIDER: IdentityV1 = {
	mode: 'provider',
	organization: 'acme',
	path: 'api/auth',
	methods: ['passkey'],
};
const HOSTED = () =>
	({
		...scopedDeployment(),
		deployment_version: 4,
		host: { kind: 'hosted' as const },
	}) as Record<string, unknown>;

const atlas = SCOPED_PROJECTS[0] as ProjectV1;

const kernels: KernelParts[] = [];
afterEach(async () => {
	while (kernels.length > 0) await kernels.pop()?.kernel.dispose();
});

const entriesOf = (journal: MemoryJournalSink) => journal.read() as Promise<JournalEntry[]>;

const ZERO_USAGE = { inputTokens: 0, outputTokens: 0 };

type ScriptedRun = Omit<CopilotRunV1, 'settle'> & {
	settle(
		outcome:
			| { state: 'done'; reply: string }
			| { state: 'failed'; reply?: string; failure: { code: string } }
	): void;
};

/** Scripted in-process copilot runner: each `runner.start` invokes the next scripted handler. */
function scriptedRunner(scripts: Array<(run: ScriptedRun) => Promise<void> | void>): {
	runner: CopilotRunnerV1;
	starts: CopilotRunV1[];
	done: Promise<void>;
} {
	let index = 0;
	const starts: CopilotRunV1[] = [];
	let resolveAll!: () => void;
	const done = new Promise<void>((resolve) => {
		resolveAll = resolve;
	});
	const runner: CopilotRunnerV1 = {
		start(run) {
			starts.push(run);
			const wrapped: ScriptedRun = {
				...run,
				settle(outcome) {
					if (outcome.state === 'done') {
						run.settle({ state: 'done', reply: outcome.reply, usage: ZERO_USAGE });
					} else {
						run.settle({
							state: 'failed',
							reply: outcome.reply ?? '',
							failure: outcome.failure,
							usage: ZERO_USAGE,
						});
					}
				},
			};
			const step = scripts[index++];
			queueMicrotask(async () => {
				try {
					if (step) await step(wrapped);
					else wrapped.settle({ state: 'done', reply: 'ok' });
				} catch (error) {
					wrapped.settle({ state: 'failed', failure: { code: String(error) } });
				} finally {
					if (index >= scripts.length) resolveAll();
				}
			});
		},
	};
	return { runner, starts, done };
}

/** Seed a real principal-gated server kernel with human (`callAs`) and copilot (`callAsCopilot`) entrypoints. */
async function serverKernel(options: { clock?: () => number } = {}) {
	const store = new MemoryAdapter();
	const journal = new MemoryJournalSink();
	let heldParts: KernelParts | undefined;
	const parts = await createKernelParts({
		store,
		storeKind: 'memory',
		journal,
		auth: new MockAuthAdapter(),
		environment: createFixedEnvironment(),
		host: 'hosted',
		clock: options.clock ?? createSteppingClock(),
		random: createSeededRandom('step17-server'),
		deployment: HOSTED() as never,
		ports: scopedPorts(),
		identity: PROVIDER,
		gate: 'principal',
		runConfirmed: async ({ person, agentId }, dispatch) => {
			const admit = heldParts?.admitPrincipal;
			if (!admit) throw new Error('missing principal gate');
			const role = person === OLU ? 'owner' : 'member';
			const principal = admit({
				actor: { kind: 'agent', id: agentId, onBehalfOf: person },
				person,
				role,
				digest: `${person}:${role}`,
				...(agentId === 'copilot' ? { copilot: true } : {}),
			});
			try {
				const result = await dispatch(principal);
				return { result };
			} finally {
				heldParts?.retirePrincipal?.(principal);
			}
		},
	});
	heldParts = parts;
	kernels.push(parts);
	await parts.kernel.call('shell-info-get');

	const callAs = async (
		person: string,
		role: 'owner' | 'member',
		command: string,
		input: unknown = {},
		scope: { workspace: string; project?: string } = { workspace: 'personal' }
	) => {
		const admit = parts.admitPrincipal;
		const run = parts.callAs;
		if (!admit || !run) throw new Error('missing principal gate');
		const principal = admit({
			actor: { kind: 'human', id: person },
			person,
			role,
			digest: `${person}:${role}`,
		});
		try {
			return await run(principal, command, input, scope);
		} finally {
			parts.retirePrincipal?.(principal);
		}
	};

	const callAsCopilot = async (
		person: string,
		role: 'owner' | 'member',
		command: string,
		input: unknown = {},
		scope: { workspace: string; project?: string } = { workspace: 'personal' },
		copilot: { session?: string; taint?: { sources: string[] } } = {}
	) => {
		const admit = parts.admitPrincipal;
		const run = parts.callAs;
		if (!admit || !run) throw new Error('missing copilot principal gate');
		const principal = admit({
			actor: { kind: 'agent', id: 'copilot', onBehalfOf: person },
			person,
			role,
			digest: `${person}:${role}`,
			copilot: true,
		});
		try {
			return await run(principal, command, input, scope, {
				...(copilot.session ? { copilotSession: copilot.session } : {}),
				...(copilot.taint ? { taint: copilot.taint } : {}),
			});
		} finally {
			parts.retirePrincipal?.(principal);
		}
	};

	const snapshotOf = async (person: string, role: 'owner' | 'member') => {
		const snap = await callAs(person, role, 'trust-record-snapshot', {});
		return (snap.data as TrustRecordSnapshotV1 | undefined)?.generation;
	};

	return { parts, store, journal, callAs, callAsCopilot, snapshotOf };
}

/** Browser hosted kernel wired to real `serverCall` and `copilotCall` transports. */
async function browserHosted(options: {
	serverCall: (req: ServerCallRequestV1) => Promise<ServerCallAnswerV1>;
	copilotCall?: (req: ServerCallRequestV1) => Promise<ServerCallAnswerV1>;
	runner?: CopilotRunnerV1;
	signedInAs?: string | null;
	clock?: () => number;
}) {
	const store = new MemoryAdapter();
	const journal = new MemoryJournalSink();
	const auth = new MockAuthAdapter();
	if (options.signedInAs !== null) {
		await auth.signIn({
			method: 'credentials',
			email: options.signedInAs ?? 'olu@example.com',
			password: 'x',
		});
	}
	const parts = await createKernelParts({
		store,
		storeKind: 'memory',
		journal,
		auth,
		environment: createFixedEnvironment(),
		host: 'browser',
		clock: options.clock ?? createSteppingClock(),
		random: createSeededRandom('step17-browser'),
		deployment: HOSTED() as never,
		ports: {
			...scopedPorts(),
			serverCall: options.serverCall,
			...(options.copilotCall ? { copilotCall: options.copilotCall } : {}),
		},
		identity: PROVIDER,
		membership: {
			mode: 'provider',
			members: new Map([
				[OLU, 'owner'],
				[BEA, 'member'],
			]),
			digest: 'd',
		},
		copilot: {
			providers: [{ id: 'test', kind: 'test', model: 'scripted' }],
			...(options.runner ? { runner: options.runner } : {}),
		},
	});
	kernels.push(parts);
	const events: KernelEvent[] = [];
	parts.kernel.subscribe((event) => events.push(event));
	const settled = async () => {
		await parts.kernel.call('shell-info-get');
	};
	return { parts, store, journal, auth, events, settled };
}

/** Pair a browser hosted kernel with a real server kernel, recording every `serverCall` and `copilotCall`. */
async function wiredPair(
	options: { runner?: CopilotRunnerV1; role?: 'owner' | 'member'; clock?: () => number } = {}
) {
	const role = options.role ?? 'owner';
	const srv = await serverKernel({ clock: options.clock });
	const serverCalls: ServerCallRequestV1[] = [];
	const copilotCalls: ServerCallRequestV1[] = [];
	const serverCall = async (req: ServerCallRequestV1): Promise<ServerCallAnswerV1> => {
		serverCalls.push(structuredClone(req));
		const person = req.person ?? OLU;
		const result = await srv.callAs(person, role, req.command, req.input, req.scope);
		const generation =
			req.command === 'trust-record-snapshot'
				? (result.data as TrustRecordSnapshotV1 | undefined)?.generation
				: await srv.snapshotOf(person, role);
		return { result, ...(generation !== undefined ? { generation } : {}) };
	};
	const copilotCall = async (req: ServerCallRequestV1): Promise<ServerCallAnswerV1> => {
		copilotCalls.push(structuredClone(req));
		const person = req.person ?? OLU;
		const result = await srv.callAsCopilot(person, role, req.command, req.input, req.scope, {
			...(req.session ? { session: req.session } : {}),
			...(req.taint ? { taint: req.taint } : {}),
		});
		const isRead =
			req.command === 'project-list' ||
			req.command === 'project-get' ||
			req.command === 'workspace-get' ||
			req.command === 'workspace-app-list' ||
			req.command === 'member-list' ||
			req.command === 'agent-member-list' ||
			req.command === 'agent-member-get' ||
			req.command === 'confirmation-get';
		const generation = isRead ? '' : ((await srv.snapshotOf(person, role)) ?? '');
		return { result, generation };
	};
	const browser = await browserHosted({
		serverCall,
		copilotCall,
		runner: options.runner,
		clock: options.clock,
	});
	await browser.settled();
	return { srv, browser, serverCalls, copilotCalls };
}

async function startSession(kernel: KernelParts['kernel']): Promise<string> {
	const started = await kernel.call<{ session: CopilotSessionV1 }>('copilot-session-start', {});
	expect(started.success, JSON.stringify(started.error)).toBe(true);
	return (started.data as { session: CopilotSessionV1 }).session.id;
}

async function waitTurnState(
	kernel: KernelParts['kernel'],
	session: string,
	expected: CopilotTurnV1['state']
): Promise<{
	session: CopilotSessionV1;
	turns: CopilotTurnV1[];
	confirmations: Array<{
		id: string;
		state: string;
		command: string;
		input: unknown;
		session?: string;
	}>;
}> {
	for (let i = 0; i < 100; i += 1) {
		const res = await kernel.call<{
			session: CopilotSessionV1;
			turns: CopilotTurnV1[];
			confirmations: Array<{
				id: string;
				state: string;
				command: string;
				input: unknown;
				session?: string;
			}>;
		}>('copilot-session-get', { session });
		if (res.success && res.data?.turns.at(-1)?.state === expected) {
			return res.data;
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	const last = await kernel.call('copilot-session-get', { session });
	throw new Error(`Turn did not reach '${expected}': ${JSON.stringify(last.data)}`);
}

describe('P5-C6: copilot-routed command predicates (10.2.5)', () => {
	it('names the exact 13 copilot-routed commands and gates confirmation-* on sntf_*', () => {
		expect(COPILOT_ROUTED_COMMANDS).toEqual([
			'project-create',
			'project-update',
			'project-archive',
			'project-restore',
			'project-list',
			'project-get',
			'workspace-get',
			'workspace-app-list',
			'member-list',
			'agent-member-list',
			'agent-member-get',
			'confirmation-get',
			'confirmation-withdraw',
		]);

		for (const name of COPILOT_ROUTED_COMMANDS.slice(0, 11)) {
			expect(isCopilotRoutedCall(name, {}), name).toBe(true);
		}
		expect(isCopilotRoutedCall('confirmation-get', { notification: 'sntf_0123456789abcdef' })).toBe(
			true
		);
		expect(isCopilotRoutedCall('confirmation-get', { notification: 'ntf_0123456789abcdef' })).toBe(
			false
		);
		expect(
			isCopilotRoutedCall('confirmation-withdraw', { notification: 'sntf_0123456789abcdef' })
		).toBe(true);
		expect(
			isCopilotRoutedCall('confirmation-withdraw', { notification: 'ntf_0123456789abcdef' })
		).toBe(false);

		// Local commands and non-copilot server writes stay false.
		for (const local of [
			'app-list',
			'app-get',
			'shell-info-get',
			'setting-list',
			'setting-set',
			'autonomy-list',
			'autonomy-set',
			'experiment-list',
			'experiment-enable',
			'account-get',
			'persona-list',
			'workspace-app-set',
			'agent-member-add',
			'notification-act',
		]) {
			expect(isCopilotRoutedCall(local, {}), local).toBe(false);
		}
	});
});

describe('P5-C6: browser copilot routing split & A6 refusals', () => {
	it('routes the 7 server-authoritative reads for the copilot to copilotCall while keeping human reads local and refusing non-copilot server writes', async () => {
		let capturedAgent: CopilotAgentCapabilityV1 | undefined;
		const seenResults: Record<string, unknown> = {};
		const { runner } = scriptedRunner([
			async (run) => {
				capturedAgent = run.agent;
				for (const [cmd, input] of [
					['project-list', {}],
					['project-get', { project: atlas.id }],
					['workspace-get', {}],
					['workspace-app-list', {}],
					['member-list', {}],
					['agent-member-list', {}],
					['agent-member-get', { agent: 'agm_missing' }],
					// Local reads must NOT hit copilotCall
					['app-list', {}],
					['shell-info-get', {}],
					['setting-list', {}],
					// Non-copilot server writes must fail HUMAN_REQUIRED locally without hitting copilotCall or serverCall
					['workspace-app-set', { instance: 'hello', enabled: true }],
					[
						'setting-set',
						{ section: 'loam.limits', key: 'messageBytes', value: 65536, level: 'workspace' },
					],
					['autonomy-set', { level: 'person', cap: 'act' }],
					['notification-act', { notification: 'sntf_0123456789abcdef', answer: 'confirm' }],
				] as const) {
					seenResults[cmd] = await run.agent.call(cmd, input);
				}
				run.settle({ state: 'done', reply: 'checked' });
			},
		]);

		const { srv, browser, serverCalls, copilotCalls } = await wiredPair({ runner });
		// Seed a project on the server so `project-list`/`project-get` return real data.
		await srv.callAs(OLU, 'owner', 'project-create', { name: 'Atlas' });
		const projects = (await srv.callAs(OLU, 'owner', 'project-list', {})).data as {
			projects: ProjectV1[];
		};
		const createdId = projects.projects[0]?.id;
		expect(createdId).toBeDefined();

		// Human reads stay local (zero `serverCall` or `copilotCall` for reads).
		serverCalls.length = 0;
		copilotCalls.length = 0;
		const humanList = await browser.parts.kernel.call('project-list', {});
		expect(humanList.success).toBe(true);
		expect(serverCalls).toHaveLength(0);
		expect(copilotCalls).toHaveLength(0);

		const session = await startSession(browser.parts.kernel);
		await browser.parts.kernel.call('copilot-message-send', { session, text: 'inspect' });
		await waitTurnState(browser.parts.kernel, session, 'done');
		expect(capturedAgent).toBeDefined();

		// All 7 server-authoritative reads went through `copilotCall` with the session id and no taint.
		expect(copilotCalls.map((c) => c.command)).toEqual([
			'project-list',
			'project-get',
			'workspace-get',
			'workspace-app-list',
			'member-list',
			'agent-member-list',
			'agent-member-get',
		]);
		for (const call of copilotCalls) {
			expect(call.session).toBe(session);
			expect(call.taint).toBeUndefined();
		}

		// Local reads (`app-list`, `shell-info-get`, `setting-list`) succeeded locally and never reached `copilotCall`.
		expect((seenResults['app-list'] as { success?: boolean }).success).toBe(true);
		expect((seenResults['shell-info-get'] as { success?: boolean }).success).toBe(true);
		expect((seenResults['setting-list'] as { success?: boolean }).success).toBe(true);

		// Non-copilot server writes were refused HUMAN_REQUIRED locally without hitting either server endpoint.
		for (const blocked of [
			'workspace-app-set',
			'setting-set',
			'autonomy-set',
			'notification-act',
		]) {
			expect(seenResults[blocked], blocked).toMatchObject({
				success: false,
				error: { code: 'HUMAN_REQUIRED' },
			});
		}
		expect(serverCalls.filter((c) => c.command !== 'trust-record-snapshot')).toHaveLength(0);

		// A non-copilot agent (no `cps_*` session, or different agent id) is still refused HUMAN_REQUIRED on `project-create`.
		const otherAgent = await browser.parts.kernel.agent.call(
			'project-create',
			{ name: 'Sneaky' },
			{ agent: 'helper' }
		);
		expect(otherAgent).toMatchObject({ success: false, error: { code: 'HUMAN_REQUIRED' } });
		const unSessionedCopilot = await browser.parts.kernel.agent.call(
			'project-create',
			{ name: 'NoSession' },
			{ agent: 'copilot' }
		);
		expect(unSessionedCopilot).toMatchObject({
			success: false,
			error: { code: 'AGENT_NAME_RESERVED' },
		});
		// Nested agent actor on `palette` is still refused HUMAN_REQUIRED.
		const nestedPaletteAgent = await browser.parts.registries.palette.execute(
			'project-create',
			{ name: 'Nested' },
			{
				traceId: 'nested-copilot-1',
				actor: { kind: 'agent', id: 'copilot', onBehalfOf: OLU },
			}
		);
		expect(nestedPaletteAgent).toMatchObject({ success: false, error: { code: 'HUMAN_REQUIRED' } });
		expect(copilotCalls.filter((c) => c.command === 'project-create')).toHaveLength(0);
	});
});

describe('P5-C6: single-confirmation RAISED handoff & waiting-turn wakeup', () => {
	it('raises exactly one sntf_* confirmation (zero local ntf_*), wakes the waiting turn on confirm, and routes confirmation-get for sntf_* to copilotCall', async () => {
		let raisedCardId: string | undefined;
		let readBackOutcome: unknown;
		const { runner, starts } = scriptedRunner([
			// Round 1: copilot calls `project-create` under default `ask` autonomy.
			async (run) => {
				const res = (await run.agent.call('project-create', { name: 'ServerConfirmed' })) as {
					success: boolean;
					error?: { code?: string; details?: { notification?: string } };
				};
				expect(res.success).toBe(false);
				expect(res.error?.code).toBe('CONFIRMATION_PENDING');
				raisedCardId = res.error?.details?.notification;
				run.settle({ state: 'done', reply: 'Waiting for confirmation.' });
			},
			// Round 2: resumed after person clicks Confirm; reads back confirmation outcome via `agent.confirmation`.
			async (run) => {
				expect(run.text).toContain('confirmed');
				if (raisedCardId) {
					readBackOutcome = await run.agent.confirmation(raisedCardId);
				}
				run.settle({ state: 'done', reply: 'Project created.' });
			},
		]);

		const { srv, browser, copilotCalls } = await wiredPair({ runner });
		const session = await startSession(browser.parts.kernel);
		await browser.parts.kernel.call('copilot-message-send', {
			session,
			text: 'Create ServerConfirmed',
		});

		const waitingView = await waitTurnState(browser.parts.kernel, session, 'waiting');
		expect(raisedCardId).toBeDefined();
		expect(SERVER_NOTIFICATION_ID.test(raisedCardId as string)).toBe(true);

		// Zero local `ntf_*` confirmations were created; only the single server `sntf_*` row exists.
		const browserNotices = (await browser.store.list<NotificationV1>(NOTIFICATION_TABLE)).data;
		expect(browserNotices.filter((n) => n.id.startsWith('ntf_'))).toHaveLength(0);
		expect(browserNotices.filter((n) => n.id === raisedCardId)).toHaveLength(1);

		// `copilot-session-get` exposes the pending `sntf_*` card with full input.
		expect(waitingView.confirmations).toHaveLength(1);
		expect(waitingView.confirmations[0]).toMatchObject({
			id: raisedCardId,
			state: 'pending',
			command: 'project-create',
			input: { name: 'ServerConfirmed' },
			session,
		});

		// `trust-record-settle` emitted `inbox: true` so the inbox bell updates.
		expect(
			browser.events.some((e) => e.command === 'trust-record-settle' && e.inbox === true)
		).toBe(true);

		// Project does NOT exist on server yet.
		const beforeProjects = (await srv.callAs(OLU, 'owner', 'project-list', {})).data as {
			projects: ProjectV1[];
		};
		expect(beforeProjects.projects.some((p) => p.name === 'ServerConfirmed')).toBe(false);

		// Person confirms via `notification-act` (routed over `serverCall`).
		const acted = await browser.parts.kernel.call('notification-act', {
			notification: raisedCardId,
			answer: 'confirm',
		});
		expect(acted.success, JSON.stringify(acted.error)).toBe(true);

		// Waiting turn wakes up automatically via `trust-record-settle` -> `onConfirmationSettled` -> `copilot.observe` -> `resume`.
		const doneView = await waitTurnState(browser.parts.kernel, session, 'done');
		expect(starts).toHaveLength(2);
		expect(doneView.turns.at(-1)?.reply).toContain('Project created.');

		// Project now exists ONCE on the server.
		const afterProjects = (await srv.callAs(OLU, 'owner', 'project-list', {})).data as {
			projects: ProjectV1[];
		};
		expect(afterProjects.projects.filter((p) => p.name === 'ServerConfirmed')).toHaveLength(1);

		// `agent.confirmation(sntf_*)` routed `confirmation-get` to `copilotCall` and returned confirmed outcome.
		expect(
			copilotCalls.some(
				(c) =>
					c.command === 'confirmation-get' &&
					(c.input as { notification?: string })?.notification === raisedCardId
			)
		).toBe(true);
		expect(readBackOutcome).toMatchObject({
			success: true,
			data: { state: 'confirmed' },
		});

		// Approval health counted both the hosted ask and its confirmation once (confirmRate === 1, never null).
		const health = (await browser.parts.kernel.call('approval-health-get', {})) as {
			success: boolean;
			data?: {
				totals: { asked: number; confirmed: number };
				confirmRate: number | null;
			};
		};
		expect(health.success).toBe(true);
		expect(health.data?.totals).toMatchObject({ asked: 1, confirmed: 1 });
		expect(health.data?.confirmRate).toBe(1);
	});

	it('withdraws server sntf_* confirmations on copilot-turn-stop so they cannot subsequently run on the server', async () => {
		const { runner } = scriptedRunner([
			async (run) => {
				await run.agent.call('project-create', { name: 'StoppedProject' });
				run.settle({ state: 'done', reply: 'Waiting.' });
			},
		]);

		const { srv, browser, copilotCalls } = await wiredPair({ runner });
		const session = await startSession(browser.parts.kernel);
		await browser.parts.kernel.call('copilot-message-send', { session, text: 'create' });
		const waitingView = await waitTurnState(browser.parts.kernel, session, 'waiting');
		const sntfId = waitingView.confirmations[0]?.id as string;
		expect(SERVER_NOTIFICATION_ID.test(sntfId)).toBe(true);

		// Stop the waiting turn: must withdraw `sntfId` on the server via routed `confirmation-withdraw`.
		const stopped = await browser.parts.kernel.call('copilot-turn-stop', { session, turn: 1 });
		expect(stopped.success, JSON.stringify(stopped.error)).toBe(true);
		await waitTurnState(browser.parts.kernel, session, 'stopped');

		expect(
			copilotCalls.some(
				(c) =>
					c.command === 'confirmation-withdraw' &&
					(c.input as { notification?: string })?.notification === sntfId
			)
		).toBe(true);

		// Browser store settled `withdrawn`, and attempting to confirm `sntfId` on the server MUST NOT create the project.
		const browserRow = await browser.store.get<NotificationV1>(NOTIFICATION_TABLE, sntfId);
		expect(browserRow?.confirmation?.state).toBe('withdrawn');
		await browser.parts.kernel.call('notification-act', {
			notification: sntfId,
			answer: 'confirm',
		});
		const projects = (await srv.callAs(OLU, 'owner', 'project-list', {})).data as {
			projects: ProjectV1[];
		};
		expect(projects.projects.some((p) => p.name === 'StoppedProject')).toBe(false);
	});

	it('withdraws server sntf_* confirmations on run-stop so they cannot subsequently run on the server and replays cleanly', async () => {
		const { runner } = scriptedRunner([
			async (run) => {
				await run.agent.call('project-create', { name: 'RunStoppedProject' });
				run.settle({ state: 'done', reply: 'Waiting.' });
			},
		]);

		const { srv, browser, copilotCalls } = await wiredPair({ runner });
		const session = await startSession(browser.parts.kernel);
		await browser.parts.kernel.call('copilot-message-send', { session, text: 'create' });
		const waitingView = await waitTurnState(browser.parts.kernel, session, 'waiting');
		const sntfId = waitingView.confirmations[0]?.id as string;
		expect(SERVER_NOTIFICATION_ID.test(sntfId)).toBe(true);

		// Look up the durable `copilot-turn` run id and stop it via `run-stop`.
		const listed = (await browser.parts.kernel.call('run-list', {})) as {
			success: boolean;
			data?: { runs: Array<{ id: string; state: string; kind: string }> };
		};
		expect(listed.success).toBe(true);
		const waitingRun = listed.data?.runs.find(
			(r) => r.kind === 'copilot-turn' && r.state === 'waiting'
		);
		expect(waitingRun?.id).toBeTruthy();

		const stopped = await browser.parts.kernel.call('run-stop', { run: waitingRun?.id });
		expect(stopped.success, JSON.stringify(stopped.error)).toBe(true);
		await browser.settled();

		expect(
			copilotCalls.some(
				(c) =>
					c.command === 'confirmation-withdraw' &&
					(c.input as { notification?: string })?.notification === sntfId
			)
		).toBe(true);

		const serverRow = await srv.store.get<NotificationV1>(NOTIFICATION_TABLE, sntfId);
		expect(serverRow?.confirmation?.state).toBe('withdrawn');
		const browserRow = await browser.store.get<NotificationV1>(NOTIFICATION_TABLE, sntfId);
		expect(browserRow?.confirmation?.state).toBe('withdrawn');

		// Attempting to confirm `sntfId` after `run-stop` MUST NOT create the project.
		await browser.parts.kernel.call('notification-act', {
			notification: sntfId,
			answer: 'confirm',
		});
		const projects = (await srv.callAs(OLU, 'owner', 'project-list', {})).data as {
			projects: ProjectV1[];
		};
		expect(projects.projects.some((p) => p.name === 'RunStoppedProject')).toBe(false);

		// A5 replay parity: replaying the `run-stop` journal with zero server must not diverge.
		const recorded = await entriesOf(browser.journal);
		const replay = await replayKernel(recorded, {
			identity: PROVIDER,
			deployment: HOSTED() as never,
			ports: scopedPorts(),
			membership: {
				mode: 'provider',
				members: new Map([
					[OLU, 'owner'],
					[BEA, 'member'],
				]),
				digest: 'd',
			},
		});
		expect(replay.report.diverged, JSON.stringify(replay.report)).toBe(false);
	});

	it('withdraws server sntf_* confirmations on run-stop for a running turn (live.pending) and when run-stop is queued behind Stage B boot without deadlocking', async () => {
		// Part A: active `running` turn holding a pending `sntf_*` (`live.pending` -> `pendingIds`).
		let releaseRunning!: () => void;
		const paused = new Promise<void>((resolve) => {
			releaseRunning = resolve;
		});
		let callDone!: () => void;
		const asked = new Promise<void>((resolve) => {
			callDone = resolve;
		});
		const { runner } = scriptedRunner([
			async (run) => {
				await run.agent.call('project-create', { name: 'RunningStoppedProject' });
				callDone();
				await paused;
				run.settle({ state: 'done', reply: 'Never reached.' });
			},
		]);

		const { srv, browser, copilotCalls } = await wiredPair({ runner });
		const session = await startSession(browser.parts.kernel);
		const sendPromise = browser.parts.kernel.call('copilot-message-send', {
			session,
			text: 'create while running',
		});
		await asked;
		const activeRuns = (await browser.parts.kernel.call('run-list', {})) as {
			data?: { runs: Array<{ id: string; state: string; kind: string }> };
		};
		const runningRun = activeRuns.data?.runs.find(
			(r) => r.kind === 'copilot-turn' && r.state === 'running'
		);
		expect(runningRun?.id).toBeTruthy();

		const serverPending = (await srv.store.list<NotificationV1>(NOTIFICATION_TABLE)).data.find(
			(n) => n.confirmation?.session === session && n.confirmation.state === 'pending'
		);
		expect(serverPending?.id).toBeTruthy();
		const liveSntfId = serverPending?.id as string;

		const stoppedLive = await browser.parts.kernel.call('run-stop', { run: runningRun?.id });
		releaseRunning();
		await sendPromise;
		expect(stoppedLive.success, JSON.stringify(stoppedLive.error)).toBe(true);
		expect(
			copilotCalls.some(
				(c) =>
					c.command === 'confirmation-withdraw' &&
					(c.input as { notification?: string })?.notification === liveSntfId
			)
		).toBe(true);
		expect(
			(await srv.store.get<NotificationV1>(NOTIFICATION_TABLE, liveSntfId))?.confirmation?.state
		).toBe('withdrawn');

		// Part B: persisted waiting hosted turn stopped by a `run-stop` queued during Stage B (`boot` option).
		const { runner: waitingRunner } = scriptedRunner([
			async (run) => {
				await run.agent.call('project-create', { name: 'BootQueuedStoppedProject' });
				run.settle({ state: 'done', reply: 'Waiting.' });
			},
		]);
		const pair2 = await wiredPair({ runner: waitingRunner });
		const session2 = await startSession(pair2.browser.parts.kernel);
		await pair2.browser.parts.kernel.call('copilot-message-send', {
			session: session2,
			text: 'create before reload',
		});
		const waiting2 = await waitTurnState(pair2.browser.parts.kernel, session2, 'waiting');
		const sntf2 = waiting2.confirmations[0]?.id as string;
		expect(SERVER_NOTIFICATION_ID.test(sntf2)).toBe(true);
		const runs2 = (await pair2.browser.parts.kernel.call('run-list', {})) as {
			data?: { runs: Array<{ id: string; state: string; kind: string }> };
		};
		const waitingRun2 = runs2.data?.runs.find(
			(r) => r.kind === 'copilot-turn' && r.state === 'waiting'
		);
		expect(waitingRun2?.id).toBeTruthy();

		// Boot a second browser kernel on the same persisted store with Stage B `boot`,
		// and issue `run-stop` BEFORE Stage B completes so `run-stop` enters `kernel.ts`'s Stage B `queue`.
		const auth2 = new MockAuthAdapter();
		await auth2.signIn({ method: 'credentials', email: 'olu@example.com', password: 'x' });
		const queuedCopilotCalls: ServerCallRequestV1[] = [];
		const reloaded = await createKernelParts({
			store: pair2.browser.store,
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth: auth2,
			environment: createFixedEnvironment(),
			host: 'browser',
			identity: PROVIDER,
			deployment: HOSTED() as never,
			ports: {
				...scopedPorts(),
				serverCall: async (req) => {
					const result = await pair2.srv.callAs(OLU, 'owner', req.command, req.input, req.scope);
					const generation = await pair2.srv.snapshotOf(OLU, 'owner');
					return { result, ...(generation ? { generation } : {}) };
				},
				copilotCall: async (req) => {
					queuedCopilotCalls.push(req);
					const result = await pair2.srv.callAsCopilot(
						OLU,
						'owner',
						req.command,
						req.input,
						req.scope,
						{
							...(req.session ? { session: req.session } : {}),
							...(req.taint ? { taint: req.taint } : {}),
						}
					);
					const generation = await pair2.srv.snapshotOf(OLU, 'owner');
					return { result, ...(generation ? { generation } : {}) };
				},
			},
			membership: {
				mode: 'provider',
				members: new Map([
					[OLU, 'owner'],
					[BEA, 'member'],
				]),
				digest: 'd',
			},
			copilot: {
				providers: [{ id: 'test', kind: 'test', model: 'scripted' }],
			},
			clock: createSteppingClock(),
			random: createSeededRandom('reloaded'),
			boot: {
				generation: 'reloaded',
				workspace: { id: atlas.workspace, name: 'Workspace' },
				apps: [],
			},
		});
		kernels.push(reloaded);

		// Enqueue `run-stop` while Stage B has not finished yet (enters `kernel.ts`'s Stage B `queue`).
		let deadlockTimer: ReturnType<typeof setTimeout> | undefined;
		const queuedStop = await Promise.race([
			reloaded.kernel.call('run-stop', { run: waitingRun2?.id }),
			new Promise<never>((_, reject) => {
				deadlockTimer = setTimeout(
					() => reject(new Error('run-stop deadlocked on Stage B queue')),
					4_000
				);
			}),
		]).finally(() => {
			if (deadlockTimer !== undefined) clearTimeout(deadlockTimer);
		});
		expect(queuedStop.success, JSON.stringify(queuedStop.error)).toBe(true);
		expect(
			queuedCopilotCalls.some(
				(c) =>
					c.command === 'confirmation-withdraw' &&
					(c.input as { notification?: string })?.notification === sntf2
			)
		).toBe(true);
		expect(
			(await pair2.srv.store.get<NotificationV1>(NOTIFICATION_TABLE, sntf2))?.confirmation?.state
		).toBe('withdrawn');
	});

	it('routes confirmation-withdraw for sntf_* directly through the browser, settles withdrawn, and wakes the waiting turn', async () => {
		const { runner, starts } = scriptedRunner([
			async (run) => {
				await run.agent.call('project-create', { name: 'WithdrawMe' });
				run.settle({ state: 'done', reply: 'Asked.' });
			},
			async (run) => {
				expect(run.text).toContain('withdrawn');
				run.settle({ state: 'done', reply: 'Withdrawn.' });
			},
		]);

		const { srv, browser, copilotCalls } = await wiredPair({ runner });
		const session = await startSession(browser.parts.kernel);
		await browser.parts.kernel.call('copilot-message-send', { session, text: 'create' });
		const waitingView = await waitTurnState(browser.parts.kernel, session, 'waiting');
		const sntfId = waitingView.confirmations[0]?.id as string;
		expect(SERVER_NOTIFICATION_ID.test(sntfId)).toBe(true);

		// Withdraw through the browser-routed path FIRST (never mutating server state beforehand).
		const beforeCount = copilotCalls.length;
		const routedWithdraw = await browser.parts.registries.agent.execute(
			'confirmation-withdraw',
			{ notification: sntfId },
			{
				traceId: 'copilot-withdraw-1',
				actor: { kind: 'agent', id: 'copilot', onBehalfOf: OLU },
				copilotSession: session,
				turn: 1,
				trace: { session, turn: 1, call: 'cpc_withdraw' },
				scope: { workspace: 'personal' },
			}
		);
		expect(routedWithdraw.success, JSON.stringify(routedWithdraw.error)).toBe(true);
		expect(copilotCalls.length).toBe(beforeCount + 1);
		expect(copilotCalls.at(-1)?.command).toBe('confirmation-withdraw');

		// Waiting turn wakes up with `'withdrawn'` and finishes; both server and browser store hold `withdrawn`.
		const doneView = await waitTurnState(browser.parts.kernel, session, 'done');
		expect(starts).toHaveLength(2);
		expect(doneView.turns.at(-1)?.reply).toContain('Withdrawn.');
		const browserRow = await browser.store.get<NotificationV1>(NOTIFICATION_TABLE, sntfId);
		expect(browserRow?.confirmation?.state).toBe('withdrawn');
		const serverRow = await srv.store.get<NotificationV1>(NOTIFICATION_TABLE, sntfId);
		expect(serverRow?.confirmation?.state).toBe('withdrawn');
	});

	it('wakes a waiting turn when another tab already settled the terminal confirmation into shared storage', async () => {
		const { runner, starts } = scriptedRunner([
			async (run) => {
				await run.agent.call('project-create', { name: 'CrossTabProject' });
				run.settle({ state: 'done', reply: 'Asked in tab A.' });
			},
			async (run) => {
				expect(run.text).toContain('confirmed');
				run.settle({ state: 'done', reply: 'Woken in tab A.' });
			},
		]);

		const { srv, browser } = await wiredPair({ runner });
		const session = await startSession(browser.parts.kernel);
		await browser.parts.kernel.call('copilot-message-send', { session, text: 'create' });
		const waitingView = await waitTurnState(browser.parts.kernel, session, 'waiting');
		const sntfId = waitingView.confirmations[0]?.id as string;

		// Simulate Tab B confirming on the server AND writing the terminal row into shared storage first.
		const confirmedOnServer = await srv.callAs(OLU, 'owner', 'notification-act', {
			notification: sntfId,
			answer: 'confirm',
		});
		expect(confirmedOnServer.success).toBe(true);
		const snap = (await srv.callAs(OLU, 'owner', 'trust-record-snapshot', {}))
			.data as TrustRecordSnapshotV1;
		const terminalRow = snap.confirmations?.find((n) => n.id === sntfId);
		expect(terminalRow?.confirmation?.state).toBe('confirmed');
		await browser.store.update(NOTIFICATION_TABLE, sntfId, terminalRow as never);

		// Tab A now performs any hosted write/refresh: `prevPending` in shared storage no longer has `sntfId`,
		// yet Tab A MUST still wake its locally waiting turn without waiting for expiry!
		await browser.parts.kernel.call('project-create', { name: 'TriggerTabARefresh' });
		const doneView = await waitTurnState(browser.parts.kernel, session, 'done');
		expect(starts).toHaveLength(2);
		expect(doneView.turns.at(-1)?.reply).toContain('Woken in tab A.');
	});

	it('wakes the waiting turn on decline without executing the write on the server', async () => {
		let raisedId: string | undefined;
		const { runner, starts } = scriptedRunner([
			async (run) => {
				const res = (await run.agent.call('project-create', { name: 'DeclinedProject' })) as {
					error?: { details?: { notification?: string } };
				};
				raisedId = res.error?.details?.notification;
				run.settle({ state: 'done', reply: 'Asked.' });
			},
			async (run) => {
				expect(run.text).toContain('declined');
				run.settle({ state: 'done', reply: 'Understood, cancelled.' });
			},
		]);

		const { srv, browser } = await wiredPair({ runner });
		const session = await startSession(browser.parts.kernel);
		await browser.parts.kernel.call('copilot-message-send', { session, text: 'make one' });
		await waitTurnState(browser.parts.kernel, session, 'waiting');
		expect(raisedId && SERVER_NOTIFICATION_ID.test(raisedId)).toBe(true);

		const declined = await browser.parts.kernel.call('notification-act', {
			notification: raisedId,
			answer: 'decline',
		});
		expect(declined.success).toBe(true);
		const doneView = await waitTurnState(browser.parts.kernel, session, 'done');
		expect(starts).toHaveLength(2);
		expect(doneView.turns.at(-1)?.reply).toContain('Understood, cancelled.');

		const projects = (await srv.callAs(OLU, 'owner', 'project-list', {})).data as {
			projects: ProjectV1[];
		};
		expect(projects.projects.some((p) => p.name === 'DeclinedProject')).toBe(false);
	});
});

describe('P5-C6: local suggest, act execution, taint forwarding, and adversarial RAISED check', () => {
	it('handles suggest locally with a browser SuggestionV1 and zero copilotCall requests', async () => {
		let callResult: unknown;
		const { runner } = scriptedRunner([
			async (run) => {
				callResult = await run.agent.call('project-create', { name: 'SuggestedOnly' });
				run.settle({ state: 'done', reply: 'Suggested.' });
			},
		]);

		const { browser, copilotCalls } = await wiredPair({ runner });
		// Set person autonomy cap to `suggest` on the server (routed via `serverCall`) and wait for settle.
		const cap = await browser.parts.kernel.call('autonomy-set', {
			level: 'person',
			cap: 'suggest',
		});
		expect(cap.success, JSON.stringify(cap.error)).toBe(true);
		await browser.settled();

		const session = await startSession(browser.parts.kernel);
		await browser.parts.kernel.call('copilot-message-send', { session, text: 'create' });
		await waitTurnState(browser.parts.kernel, session, 'done');

		expect(callResult).toMatchObject({
			success: false,
			error: {
				code: 'AUTONOMY_SUGGEST_ONLY',
				details: { command: 'project-create', suggestion: expect.stringMatching(/^sug_/) },
			},
		});
		expect(copilotCalls).toHaveLength(0);
	});

	it('executes under act when untainted (omitting taint) and lowers to server ask when session is tainted (forwarding taint.sources)', async () => {
		const results: unknown[] = [];
		const { runner } = scriptedRunner([
			async (run) => {
				results.push(await run.agent.call('project-create', { name: 'UntaintedAct' }));
				run.settle({ state: 'done', reply: 'Created directly.' });
			},
			async (run) => {
				results.push(await run.agent.call('project-create', { name: 'TaintedAsk' }));
				run.settle({ state: 'done', reply: 'Waiting under taint.' });
			},
		]);

		const { browser, copilotCalls } = await wiredPair({ runner });
		// Allow `project-create` to `act` at workspace level.
		const allowAct = await browser.parts.kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'shell',
			command: 'project-create',
			mode: 'act',
		});
		expect(allowAct.success, JSON.stringify(allowAct.error)).toBe(true);
		await browser.settled();

		const session = await startSession(browser.parts.kernel);
		// Turn 1: untainted -> executes directly on server with `taint` omitted, counting `acted === 1`.
		await browser.parts.kernel.call('copilot-message-send', { session, text: 'act now' });
		await waitTurnState(browser.parts.kernel, session, 'done');
		expect(results[0]).toMatchObject({ success: true });
		expect(copilotCalls).toHaveLength(1);
		expect(copilotCalls[0]?.taint).toBeUndefined();
		const healthAfterAct = (await browser.parts.kernel.call('approval-health-get', {})) as {
			data?: { totals: { acted: number; asked: number } };
		};
		expect(healthAfterAct.data?.totals).toMatchObject({ acted: 1, asked: 0 });

		// Taint the session in the browser store (as an attachment or whole-label mounted read does).
		const storedSession = await browser.store.get<CopilotSessionV1>('copilot-session', session);
		expect(storedSession).not.toBeNull();
		await browser.store.update('copilot-session', session, {
			taint: [
				{ source: 'attachment', at: 1 },
				{ source: 'attachment', at: 2 },
			],
		} as never);

		// Turn 2: tainted -> forwards deduplicated `taint: { sources: ['attachment'] }` and server lowers `act` -> `ask`.
		await browser.parts.kernel.call('copilot-message-send', { session, text: 'now tainted' });
		const waitingView = await waitTurnState(browser.parts.kernel, session, 'waiting');
		expect(copilotCalls).toHaveLength(2);
		expect(copilotCalls[1]?.taint).toEqual({ sources: ['attachment'] });
		expect(results[1]).toMatchObject({
			success: false,
			error: { code: 'CONFIRMATION_PENDING' },
		});
		expect(waitingView.confirmations).toHaveLength(1);
		expect(waitingView.confirmations[0]?.id).toMatch(SERVER_NOTIFICATION_ID);
		// Deferred `acted` must stay 1 when the server asks, while `asked` becomes 1.
		const healthAfterTaintAsk = (await browser.parts.kernel.call('approval-health-get', {})) as {
			data?: { totals: { acted: number; asked: number } };
		};
		expect(healthAfterTaintAsk.data?.totals).toMatchObject({ acted: 1, asked: 1 });
	});

	it('does not route specialist delegation calls (trace.delegation set) to copilotCall', async () => {
		const { browser, copilotCalls } = await wiredPair();
		const session = await startSession(browser.parts.kernel);
		copilotCalls.length = 0;

		const delegatedWrite = await browser.parts.registries.agent.execute(
			'project-create',
			{ name: 'DelegatedWrite' },
			{
				traceId: 'dlg-write-1',
				actor: { kind: 'agent', id: 'copilot', onBehalfOf: OLU },
				copilotSession: session,
				turn: 1,
				trace: { session, turn: 1, call: 'cpc_0001', delegation: 'dlg_0123456789abcdef' },
				scope: { workspace: 'personal' },
			}
		);
		expect(delegatedWrite).toMatchObject({
			success: false,
			error: { code: 'HUMAN_REQUIRED' },
		});

		const delegatedRead = await browser.parts.registries.agent.execute(
			'project-list',
			{},
			{
				traceId: 'dlg-read-1',
				actor: { kind: 'agent', id: 'copilot', onBehalfOf: OLU },
				copilotSession: session,
				turn: 1,
				trace: { session, turn: 1, call: 'cpc_0002', delegation: 'dlg_0123456789abcdef' },
				scope: { workspace: 'personal' },
			}
		);
		expect(delegatedRead.success).toBe(true);
		expect(copilotCalls).toHaveLength(0);
	});

	it('never marks RAISED for an unverified or wrong-session sntf_* returned by copilotCall', async () => {
		const spoofedId = 'sntf_deadbeef01234567';
		const { runner } = scriptedRunner([
			async (run) => {
				await run.agent.call('project-create', { name: 'Spoofed' });
				run.settle({ state: 'done', reply: 'Done without waiting.' });
			},
		]);

		const srv = await serverKernel();
		const browser = await browserHosted({
			runner,
			serverCall: async (req) => {
				const result = await srv.callAs(OLU, 'owner', req.command, req.input, req.scope);
				const generation =
					req.command === 'trust-record-snapshot'
						? (result.data as TrustRecordSnapshotV1 | undefined)?.generation
						: await srv.snapshotOf(OLU, 'owner');
				return { result, ...(generation !== undefined ? { generation } : {}) };
			},
			// Spoofed CONFIRMATION_PENDING whose `sntf_*` is NOT present in the server's snapshot.
			copilotCall: async () => ({
				result: {
					success: false,
					error: {
						code: 'CONFIRMATION_PENDING',
						message: 'Spoofed confirmation',
						suggestion: 'Confirm',
						details: { notification: spoofedId },
					},
				},
				generation: 'spoof',
			}),
		});
		await browser.settled();

		const session = await startSession(browser.parts.kernel);
		await browser.parts.kernel.call('copilot-message-send', { session, text: 'try spoof' });
		// Because `spoofedId` was NOT verified in the refreshed snapshot, the turn settles `done` (never `waiting`)
		// and records no `notification` on the call.
		const view = await waitTurnState(browser.parts.kernel, session, 'done');
		expect(view.turns.at(-1)?.calls[0]?.notification).toBeUndefined();
		expect(view.confirmations).toHaveLength(0);
	});

	it('never marks RAISED when the server snapshot holds a pending sntf_* belonging to a different copilot session', async () => {
		const srv = await serverKernel();
		// Raise a real pending `sntf_*` on the server for a DIFFERENT session.
		const otherSession = 'cps_aaaaaaaaaaaaaaaa';
		const realPending = await srv.callAsCopilot(
			OLU,
			'owner',
			'project-create',
			{ name: 'OtherSessionProject' },
			{ workspace: 'personal' },
			{ session: otherSession }
		);
		const otherSntfId = (realPending.error?.details as { notification?: string } | undefined)
			?.notification as string;
		expect(SERVER_NOTIFICATION_ID.test(otherSntfId)).toBe(true);

		const { runner } = scriptedRunner([
			async (run) => {
				await run.agent.call('project-create', { name: 'OtherSessionProject' });
				run.settle({ state: 'done', reply: 'Done without hijacking.' });
			},
		]);

		const browser = await browserHosted({
			runner,
			serverCall: async (req) => {
				const result = await srv.callAs(OLU, 'owner', req.command, req.input, req.scope);
				const generation =
					req.command === 'trust-record-snapshot'
						? (result.data as TrustRecordSnapshotV1 | undefined)?.generation
						: await srv.snapshotOf(OLU, 'owner');
				return { result, ...(generation !== undefined ? { generation } : {}) };
			},
			// Return the real pending `sntf_*` from `otherSession` to THIS session's call.
			copilotCall: async () => ({
				result: realPending,
				generation: (await srv.snapshotOf(OLU, 'owner')) ?? '',
			}),
		});
		await browser.settled();

		const session = await startSession(browser.parts.kernel);
		expect(session).not.toBe(otherSession);
		await browser.parts.kernel.call('copilot-message-send', { session, text: 'try cross-session' });
		const view = await waitTurnState(browser.parts.kernel, session, 'done');
		expect(view.turns.at(-1)?.calls[0]?.notification).toBeUndefined();
		expect(view.confirmations).toHaveLength(0);
	});

	it('never marks RAISED when the server snapshot holds a pending sntf_* for the same session and command but different input or scope', async () => {
		const srv = await serverKernel();
		let currentSession = '';
		const { runner } = scriptedRunner([
			async (run) => {
				// Dispatches `project-create` for `InputB`, while `copilotCall` returns the pending `sntf_*` for `InputA`.
				await run.agent.call('project-create', { name: 'InputB' });
				run.settle({ state: 'done', reply: 'Done without cross-binding.' });
			},
		]);

		const browser = await browserHosted({
			runner,
			serverCall: async (req) => {
				const result = await srv.callAs(OLU, 'owner', req.command, req.input, req.scope);
				const generation =
					req.command === 'trust-record-snapshot'
						? (result.data as TrustRecordSnapshotV1 | undefined)?.generation
						: await srv.snapshotOf(OLU, 'owner');
				return { result, ...(generation !== undefined ? { generation } : {}) };
			},
			copilotCall: async () => {
				// Raise a real pending `sntf_*` on the server for the SAME session and command, but DIFFERENT input (`InputA`).
				const otherInput = await srv.callAsCopilot(
					OLU,
					'owner',
					'project-create',
					{ name: 'InputA' },
					{ workspace: 'personal' },
					{ session: currentSession }
				);
				return { result: otherInput, generation: (await srv.snapshotOf(OLU, 'owner')) ?? '' };
			},
		});
		await browser.settled();

		currentSession = await startSession(browser.parts.kernel);
		await browser.parts.kernel.call('copilot-message-send', {
			session: currentSession,
			text: 'try mismatch',
		});
		const view = await waitTurnState(browser.parts.kernel, currentSession, 'done');
		expect(view.turns.at(-1)?.calls[0]?.notification).toBeUndefined();
	});

	it('never marks RAISED from a stale cached pending row when refresh fails', async () => {
		const srv = await serverKernel();
		let failSnapshots = false;
		let cachedSntfResult: ServerCallAnswerV1 | undefined;
		const { runner } = scriptedRunner([
			async (run) => {
				// First call raises and settles a real pending `sntf_*` into the browser cache.
				await run.agent.call('project-create', { name: 'StaleCached' });
				run.settle({ state: 'done', reply: 'Round 1.' });
			},
			async (run) => {
				// Second call hits a failed snapshot refresh; must NOT authenticate the stale cached pending row.
				await run.agent.call('project-create', { name: 'StaleCached' });
				run.settle({ state: 'done', reply: 'Round 2 without RAISED.' });
			},
		]);

		const browser = await browserHosted({
			runner,
			serverCall: async (req) => {
				if (failSnapshots && req.command === 'trust-record-snapshot') {
					return {
						result: {
							success: false,
							error: { code: 'SERVER_UNAVAILABLE', message: 'offline', suggestion: 'retry' },
						},
					};
				}
				const result = await srv.callAs(OLU, 'owner', req.command, req.input, req.scope);
				const generation =
					req.command === 'trust-record-snapshot'
						? (result.data as TrustRecordSnapshotV1 | undefined)?.generation
						: await srv.snapshotOf(OLU, 'owner');
				return { result, ...(generation !== undefined ? { generation } : {}) };
			},
			copilotCall: async (req) => {
				if (cachedSntfResult) return cachedSntfResult;
				const result = await srv.callAsCopilot(OLU, 'owner', req.command, req.input, req.scope, {
					...(req.session ? { session: req.session } : {}),
				});
				cachedSntfResult = { result, generation: (await srv.snapshotOf(OLU, 'owner')) ?? '' };
				return cachedSntfResult;
			},
		});
		await browser.settled();

		const session = await startSession(browser.parts.kernel);
		await browser.parts.kernel.call('copilot-message-send', { session, text: 'first' });
		await waitTurnState(browser.parts.kernel, session, 'waiting');
		// Now fail snapshot fetches and send a new message (which ends turn 1's waiting state while keeping the cached pending row).
		failSnapshots = true;
		await browser.parts.kernel.call('copilot-message-send', {
			session,
			text: 'second while offline',
		});
		const view = await waitTurnState(browser.parts.kernel, session, 'done');
		expect(view.turns.at(-1)?.calls[0]?.notification).toBeUndefined();
	});
});

describe('P5-C6: replay parity with hostedRoutingVersion: 3 (A5)', () => {
	it('replays a hosted copilot session with zero divergence and no server, recording copilot reads while leaving human reads unrecorded and preserving confirmation-get taint', async () => {
		let raisedId: string | undefined;
		const { runner } = scriptedRunner([
			async (run) => {
				await run.agent.call('project-list', {});
				const asked = (await run.agent.call('project-create', { name: 'ReplayProject' })) as {
					error?: { details?: { notification?: string } };
				};
				raisedId = asked.error?.details?.notification;
				run.settle({ state: 'done', reply: 'Asked.' });
			},
			async (run) => {
				if (raisedId) await run.agent.confirmation(raisedId);
				run.settle({ state: 'done', reply: 'Finished.' });
			},
		]);

		const { browser } = await wiredPair({ runner });
		// Human read stays unrecorded.
		await browser.parts.kernel.call('project-list', {});

		const session = await startSession(browser.parts.kernel);
		await browser.parts.kernel.call('copilot-message-send', { session, text: 'list and create' });
		await waitTurnState(browser.parts.kernel, session, 'waiting');
		expect(raisedId).toBeDefined();

		await browser.parts.kernel.call('notification-act', {
			notification: raisedId,
			answer: 'confirm',
		});
		await waitTurnState(browser.parts.kernel, session, 'done');
		await browser.settled();

		const liveSession = await browser.store.get<CopilotSessionV1>('copilot-session', session);
		expect(liveSession?.taint.map((t) => t.source)).toContain('confirmation');

		const recorded = await entriesOf(browser.journal);
		const applyEntry = recorded.find((e) => e.command === 'workspace-deployment-apply');
		expect((applyEntry?.input as { hostedRoutingVersion?: number })?.hostedRoutingVersion).toBe(3);

		// Copilot `project-list` is marked `replay: 'recorded'`, while human `project-list` is NOT.
		const copilotRead = recorded.find(
			(e) => e.command === 'project-list' && e.actor?.kind === 'agent'
		);
		const humanRead = recorded.find(
			(e) => e.command === 'project-list' && e.actor?.kind !== 'agent'
		);
		expect(copilotRead?.context?.replay).toBe('recorded');
		expect(humanRead?.context?.replay).toBeUndefined();

		const replayStore = new MemoryAdapter();
		const replayOpts = {
			identity: PROVIDER,
			deployment: HOSTED() as never,
			ports: scopedPorts(),
			membership: {
				mode: 'provider' as const,
				members: new Map<string, 'owner' | 'member'>([
					[OLU, 'owner'],
					[BEA, 'member'],
				]),
				digest: 'd',
			},
		};
		const replay = await replayKernel(recorded, {
			...replayOpts,
			store: replayStore,
		});
		expect(replay.report.diverged, JSON.stringify(replay.report)).toBe(false);
		// Zero spurious local `ntf_*` rows were created during replay.
		const replayedNotices = (await replayStore.list<NotificationV1>(NOTIFICATION_TABLE)).data;
		expect(replayedNotices.filter((n) => n.id.startsWith('ntf_'))).toHaveLength(0);
		// Session taint acquired from `confirmation-get` on a confirmed server outcome replays identically
		// when the recorded session row is present in the replay store (`testing.ts` runs `taint.record`
		// around traced recorded reads even when the command is exempt from autonomy).
		const taintedReplayStore = new MemoryAdapter();
		await taintedReplayStore.create('copilot-session', {
			...(liveSession as CopilotSessionV1),
			taint: [],
		});
		const taintedReplay = await replayKernel(recorded, {
			...replayOpts,
			store: taintedReplayStore,
		});
		expect(taintedReplay.report.diverged, JSON.stringify(taintedReplay.report)).toBe(false);
		const replayedSession = await taintedReplayStore.get<CopilotSessionV1>(
			'copilot-session',
			session
		);
		expect(replayedSession?.taint.map((t) => t.source)).toEqual(
			liveSession?.taint.map((t) => t.source)
		);
	});
});
