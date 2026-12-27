/**
 * #2118, #2325: a copilot call a replay answers from its record still runs the gates, as any other agent's does
 * (#1936). Its entry journals the copilot's `trace`, `copilotSession` and `turn`, which the replay restores to the
 * call's context, so the enforcement gate decides it again with the same trace: an `ask` raises its confirmation
 * again, and the person's answer to it replays. The session's taint sources the gate read are journaled with it
 * (`taint`), so a confirmation the taint asked for replays with the same reason, sources and chain.
 *
 * A replay has no model or copilot runner, so `copilot-*` entries are answered from the record (#2325), allowing
 * the full journal to replay directly without stripping or renumbering.
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import type { CommandContext, JournalEntry, JournalRecord } from '@lushly-dev/afd-core';
import { MemoryJournalSink, success } from '@lushly-dev/afd-core';
import type { ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { NotificationV1 } from '@lushly-dev/loam-sdk';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it } from 'vitest';
import * as z from 'zod/mini';
import { p5Base, type SeededKernel, TEST_PROVIDER } from '../../scenarios/seeds.js';
import { LoamKernelError } from '../errors.js';
import { RECORDED_AUTONOMY, RECORDED_TAINT } from '../journal-order.js';
import { redactJournalRecord } from '../journal-redact.js';
import { createKernel, createKernelParts } from '../kernel.js';
import { LocalAuthAdapter } from '../local-auth.js';
import { createScopedWorkspace, scopedDeployment, scopedPackages } from '../scope/fixtures.js';
import { createFixedEnvironment } from '../session.js';
import { ENFORCED } from '../settings/confirmation-parts.js';
import { createFixturePorts, nestedReplay, replayKernel } from '../testing.js';
import type { MountTransport } from '../types.js';
import { COPILOT_SESSION_TABLE } from './commands.js';
import {
	createEnforcement,
	SUGGESTION_TABLE,
	SUGGESTION_TTL_MS,
	type SuggestionV1,
} from './enforce.js';
import { OUTCOME_LABELS_TABLE, type OutcomeLabelsV1 } from './taint.js';
import type { CopilotSessionV1, CopilotTurnV1 } from './types.js';

const seeded: SeededKernel[] = [];

const optionsOf = (made: SeededKernel) => ({
	...(made.deployment ? { deployment: made.deployment } : {}),
	...(made.ports ? { ports: made.ports } : {}),
});
afterEach(async () => {
	for (const each of seeded.splice(0)) await each.dispose();
});

describe('#2118, #2325: a recorded copilot call replays its gates', () => {
	it('asks again for a mounted tool the copilot called under an ask row, and replays the full journal including copilot-* entries', async () => {
		const made = await p5Base({
			provider: true,
			scripts: {
				go: [
					{ tools: [{ name: 'mailfix-thread-open', input: { thread: 'thr_1' } }] },
					{ text: 'Asked.' },
				],
			},
		});
		seeded.push(made);
		const { kernel, journal } = made;
		const row = await kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'mailfix',
			command: 'mailfix-thread-open',
			mode: 'ask',
		});
		expect(row.success, JSON.stringify(row.error)).toBe(true);
		const started = await kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const sent = await kernel.call<{ turn: CopilotTurnV1 }>('copilot-message-send', {
			session: started.data?.session.id,
			text: 'script:go',
		});
		const [call] = sent.data?.turn.calls ?? [];
		expect(call).toMatchObject({ command: 'mailfix-thread-open', mode: 'ask', outcome: 'pending' });
		const acted = await kernel.call('notification-act', {
			notification: (call as { notification?: string }).notification,
			answer: 'confirm',
		});
		expect(acted.data).toMatchObject({ state: 'confirmed' });

		const entries = await journal.read();
		const copilotSeqs = entries
			.filter(({ command }) => command.startsWith('copilot-'))
			.map(({ seq }) => seq);
		expect(copilotSeqs.length).toBeGreaterThanOrEqual(2);
		// The copilot's call, a mounted one the replay answers from its record, journaled with its trace.
		const asked = entries.find(
			(entry) =>
				entry.command === 'mailfix-thread-open' && entry.context?.confirmation === undefined
		);
		expect(asked?.context).toMatchObject({
			autonomy: 'ask',
			replay: 'recorded',
			copilotSession: started.data?.session.id,
			trace: { session: started.data?.session.id, turn: 1 },
		});
		// Replays the full journal directly, answering copilot-* from the record (#2325) while re-running the gates (#2118).
		const { report } = await replayKernel(entries, optionsOf(made));
		expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
		for (const seq of copilotSeqs) expect(report.recorded).toContain(seq);
	});

	it('asks again under the taint the session had live, with its reason, sources and chain', async () => {
		const made = await p5Base({
			provider: true,
			mailfixb: true,
			scripts: {
				go: [
					{ tools: [{ name: 'mailfix-thread-open', input: { thread: 'thr_2' } }] },
					{ tools: [{ name: 'mailfixb-thread-list', input: {} }] },
					{ text: 'Asked.' },
				],
			},
		});
		seeded.push(made);
		const { kernel, journal } = made;
		await kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'mailfixb',
			command: 'mailfixb-thread-list',
			mode: 'act',
		});
		const started = await kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const sent = await kernel.call<{ turn: CopilotTurnV1 }>('copilot-message-send', {
			session: started.data?.session.id,
			text: 'script:go',
		});
		expect(sent.data?.turn.calls[1]).toMatchObject({ mode: 'ask', reason: 'taint' });
		const asked = async (on: typeof kernel) =>
			(
				await on.call<{ notifications: NotificationV1[] }>('notification-list', {
					kind: 'confirmation',
					body: true,
				})
			).data?.notifications.map((each) => each.confirmation?.asked);
		const live = await asked(kernel);
		expect(live).toEqual([expect.objectContaining({ reason: 'taint', sources: ['mailfix'] })]);
		const entries = await journal.read();
		expect(
			entries.find(({ command }) => command === 'mailfixb-thread-list')?.context
		).toMatchObject({
			autonomy: 'ask',
			taint: ['mailfix'],
		});
		const { report, kernel: replayed } = await replayKernel(entries, {
			...optionsOf(made),
			keep: true,
		});
		expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
		if (!replayed) throw new Error('replayKernel kept no kernel');
		try {
			// The confirmation as the replay raised it again, not only its id in the result.
			expect(await asked(replayed)).toEqual(live);
		} finally {
			await replayed.dispose();
		}
	});
});

describe('#5769: a call that was decided is not refused by its checks in a replay', () => {
	it('runs them all the same, so what follows a check that read the clock has the times it had', async () => {
		for (const mode of ['ask', 'act'] as const) {
			const { kernel, journal } = await createScopedWorkspace({ empty: true });
			try {
				await kernel.call('autonomy-set', { level: 'workspace', mode });
				for (const command of ['notification-read', 'notification-archive']) {
					const pushed = await kernel.call<{ notification: { id: string } }>('notification-push', {
						title: 'Ready',
					});
					const answer = await kernel.agent.call(command, {
						notification: pushed.data?.notification.id,
					});
					expect(answer.error?.code, command).toBe(
						mode === 'ask' ? 'CONFIRMATION_PENDING' : undefined
					);
				}
				await kernel.call('notification-list', { state: 'all' });
				const { report } = await replayKernel(await journal.read(), {
					deployment: scopedDeployment(),
					ports: createFixturePorts(scopedPackages()),
				});
				expect(report.diverged, mode).toBe(false);
			} finally {
				await kernel.dispose();
			}
		}
	});
});

describe('#2325: replay residuals', () => {
	it('re-runs a write nested inside a re-run notice action, keeps nested reads from record, and forwards taint', () => {
		const OUTER = {
			name: 'book-outer',
			mutation: true,
			inputSchema: z.object({ name: z.string() }),
		} as unknown as ZodCommandDefinition;
		const INNER_READ = {
			name: 'book-read',
			mutation: false,
			inputSchema: z.object({}),
		} as unknown as ZodCommandDefinition;
		const INNER_WRITE = {
			name: 'book-inner',
			mutation: true,
			inputSchema: z.object({ name: z.string() }),
		} as unknown as ZodCommandDefinition;
		const entry = (
			seq: number,
			traceId: string,
			command: string,
			input: unknown,
			result: unknown,
			context?: Record<string, unknown>
		): JournalEntry =>
			({
				seq,
				timestamp: '2026-11-24T00:00:00.000Z',
				traceId,
				command,
				input,
				contextDigest: { interface: 'palette' },
				...(context ? { context } : {}),
				result,
				durationMs: 1,
			}) as JournalEntry;
		const entries: JournalEntry[] = [
			entry(
				1,
				'loam-t-3',
				'book-read',
				{},
				{ success: true, data: { items: [] } },
				{ parent: 'loam-t-2' }
			),
			entry(
				2,
				'loam-t-4',
				'book-inner',
				{ name: 'Bob' },
				{ success: true, data: { wrote: true } },
				{ parent: 'loam-t-2', taint: ['mailfix'] }
			),
			entry(
				3,
				'loam-t-2',
				'book-outer',
				{ name: 'Bob' },
				{ success: true, data: { ok: true } },
				{ parent: 'loam-t-1' }
			),
			entry(
				4,
				'loam-t-1',
				'notification-act',
				{ notification: 'ntf_1', action: 'run' },
				{ success: true }
			),
		];
		const nested = nestedReplay(entries);
		const outer = nested.take('loam-t-1', 'book-outer', { name: 'Bob' }, OUTER);
		expect(outer && 'rerun' in outer).toBe(true);
		// A nested read inside a re-run notice action stays answered from record.
		const read = nested.take('loam-t-2', 'book-read', {}, INNER_READ);
		expect(read).toEqual({ success: true, data: { items: [] } });
		// A nested write inside a re-run notice action re-runs and carries its recorded taint.
		const inner = nested.take('loam-t-2', 'book-inner', { name: 'Bob' }, INNER_WRITE);
		expect(inner && 'rerun' in inner).toBe(true);
		if (inner && 'rerun' in inner) {
			expect(inner.rerun.traceId).toBe('loam-t-4');
			expect((inner.rerun.context as { taint?: unknown }).taint).toEqual(['mailfix']);
			inner.rerun.done({ success: true, data: { wrote: true } });
		}
		if (outer && 'rerun' in outer) outer.rerun.done({ success: true, data: { ok: true } });
		expect([...nested.problems.entries()]).toEqual([]);

		// A diverging nested write records a problem naming the nested write.
		const diverged = nestedReplay(entries);
		const outer2 = diverged.take('loam-t-1', 'book-outer', { name: 'Bob' }, OUTER);
		diverged.take('loam-t-2', 'book-read', {}, INNER_READ);
		const inner2 = diverged.take('loam-t-2', 'book-inner', { name: 'Bob' }, INNER_WRITE);
		if (inner2 && 'rerun' in inner2) inner2.rerun.done({ success: true, data: { wrote: false } });
		if (outer2 && 'rerun' in outer2) outer2.rerun.done({ success: true, data: { ok: true } });
		expect(diverged.problems.get('loam-t-4')).toContain("The nested write 'book-inner'");
	});

	it('calls rerun.done when a re-run nested action throws in registry.execute', async () => {
		const doneResults: unknown[] = [];
		const parts = await createKernelParts(
			{
				store: new MemoryAdapter(),
				storeKind: 'memory',
				journal: new MemoryJournalSink(),
				auth: new MockAuthAdapter(),
				environment: createFixedEnvironment(),
				host: 'test',
			},
			{
				replaying: true,
				answerNested: (_parent, name) =>
					name === 'layout-get'
						? {
								rerun: {
									traceId: 'loam-t-99',
									context: {},
									done: (result) => {
										doneResults.push(result);
									},
								},
							}
						: undefined,
			}
		);
		try {
			const pushed = await parts.kernel.call<{ notification: { id: string } }>(
				'notification-push',
				{
					title: 'Throw on rerun',
					action: { command: 'layout-get', label: 'Run', input: {} },
				}
			);
			expect(pushed.success, JSON.stringify(pushed.error)).toBe(true);
			const originalExecute = parts.registries.palette.execute.bind(parts.registries.palette);
			parts.registries.palette.execute = async (name, input, context) => {
				if (name === 'layout-get' && (context as { parent?: unknown }).parent !== undefined)
					throw new Error('boom during replay');
				return originalExecute(name, input, context);
			};
			await parts.kernel.call('notification-act', {
				notification: pushed.data?.notification.id,
			});
			expect(doneResults).toHaveLength(1);
			expect(doneResults[0]).toMatchObject({
				success: false,
				error: { code: 'COMMAND_EXECUTION_ERROR', message: 'boom during replay' },
			});
		} finally {
			await parts.kernel.dispose();
		}
	});

	it('marks an entry with contextOmitted taint unreplayable and stops replay there', async () => {
		const record = {
			timestamp: '2026-11-24T00:00:00.000Z',
			traceId: 'loam-t-1',
			command: 'mailfixb-thread-list',
			input: {},
			contextDigest: { interface: 'agent' },
			context: { autonomy: 'ask' },
			contextOmitted: ['taint'],
			result: { success: true, data: {} },
			durationMs: 1,
		} as unknown as JournalRecord;
		const redacted = redactJournalRecord(record) as JournalRecord & {
			unreplayable?: boolean;
			lossy?: boolean;
		};
		expect(redacted.unreplayable).toBe(true);
		expect(redacted.lossy).toBe(true);

		// Even an older journal entry with contextOmitted: ['taint'] and no unreplayable flag stops replay.
		const entry = { seq: 1, ...record } as unknown as JournalEntry;
		await expect(replayKernel([entry])).rejects.toThrowError(LoamKernelError);
		await expect(replayKernel([entry])).rejects.toMatchObject({
			code: 'REPLAY_ENTRY_TRUNCATED',
			details: { seq: 1, command: 'mailfixb-thread-list' },
		});
	});

	it('nestedGate journals taint live and uses RECORDED_TAINT on replay without calling live taintOf', async () => {
		let liveCalls = 0;
		const enforcement = createEnforcement({
			store: {} as never,
			workspace: 'ws',
			health: {} as never,
			resolve: async () => undefined,
			isMutation: () => true,
			isMounted: () => false,
			heldBy: () => undefined,
			preflight: () => undefined,
			journaled: () => true,
			declares: () => false,
			exempt: () => false,
			handOff: async () => undefined,
			instanceOf: () => 'book',
			taintOf: async () => {
				liveCalls++;
				return ['mailfix'];
			},
			labelsOf: () => undefined,
			holdsHttp: () => false,
			personOf: () => 'p1',
			now: () => 0,
			decided: () => {},
			nestedRaised: () => {},
			enterable: () => true,
			letGo: () => {},
			projectNotFound: () => ({
				success: false,
				error: { code: 'PROJECT_NOT_FOUND', message: '' },
			}),
			kernelFailure: (code, message, suggestion) => ({
				success: false,
				error: { code, message, suggestion },
			}),
		});

		const liveContext = {
			parent: 'loam-t-1',
			trace: { session: 'cop_1', turn: 1, call: 'c1' },
		} as unknown as CommandContext & { taint?: string[] };
		await enforcement.gate('book-write', {}, liveContext, async () => success({ ok: true }));
		expect(liveCalls).toBe(1);
		expect(liveContext.taint).toEqual(['mailfix']);

		const replayContext = {
			parent: 'loam-t-1',
			trace: { session: 'cop_1', turn: 1, call: 'c1' },
			[RECORDED_TAINT]: ['mailfixb'],
		} as unknown as CommandContext & { taint?: string[] };
		await enforcement.gate('book-write', {}, replayContext, async () => success({ ok: true }));
		expect(liveCalls).toBe(1);
		expect(replayContext.taint).toEqual(['mailfixb']);
	});

	it('takes no refusal of a decided call’s checks, a task’s among them, and every one of a call not decided', async () => {
		const refused = { success: false as const, error: { code: 'PROJECT_NOT_FOUND', message: '' } };
		const enforcement = createEnforcement({
			store: {} as never,
			workspace: 'ws',
			health: { bump: async () => undefined } as never,
			resolve: async () => undefined,
			isMutation: () => true,
			isMounted: () => false,
			heldBy: () => undefined,
			preflight: () => refused,
			journaled: () => true,
			declares: () => false,
			exempt: () => false,
			handOff: async () => undefined,
			instanceOf: () => 'book',
			taintOf: async () => [],
			taskPreflight: async () => ({ ok: false, result: refused }),
			labelsOf: () => undefined,
			holdsHttp: () => false,
			personOf: () => 'p1',
			now: () => 0,
			decided: () => {},
			nestedRaised: () => {},
			enterable: () => true,
			letGo: () => {},
			projectNotFound: () => refused,
			kernelFailure: (code, message, suggestion) => ({
				success: false,
				error: { code, message, suggestion },
			}),
		});
		for (const [name, input] of [
			['book-write', {}],
			['task-start', { command: 'book-write', input: {} }],
			// The task's input may be left out, and is asked about as the live check reads it.
			['task-start', { command: 'book-write' }],
		] as const)
			for (const decided of [true, false]) {
				const context = {
					interface: 'agent',
					actor: { kind: 'agent', id: 'agent', onBehalfOf: 'p1' },
					...(decided ? { [RECORDED_AUTONOMY]: 'act' } : {}),
				} as unknown as CommandContext;
				const answer = await enforcement.gate(name, input, context, async () =>
					success({ ok: true })
				);
				expect(answer.success, `${name} ${decided}`).toBe(decided);
				if (decided && name === 'task-start')
					expect((context as unknown as Record<symbol, unknown>)[ENFORCED]).toMatchObject({
						taskTarget: { command: 'book-write', input: {} },
					});
			}
	});
});

describe('#3581: full copilot session and mounted-preview replay parity', () => {
	const copilotOptions = { providers: [TEST_PROVIDER], default: TEST_PROVIDER.id };

	it('replays copilot-session-start and copilot-provider-list live against options.copilot and diverges on provider mismatch', async () => {
		const made = await p5Base({ provider: true });
		seeded.push(made);
		const { kernel, journal } = made;
		const listed = await kernel.call('copilot-provider-list', {});
		expect(listed.success).toBe(true);
		const started = await kernel.call<{ session: CopilotSessionV1 }>('copilot-session-start', {
			title: 'Parity session',
		});
		expect(started.success).toBe(true);
		const sessionId = started.data?.session.id as string;

		const entries = await journal.read();
		const startSeq = entries.find((e) => e.command === 'copilot-session-start')?.seq;
		const listSeq = entries.find((e) => e.command === 'copilot-provider-list')?.seq;
		expect(startSeq).toBeDefined();
		expect(listSeq).toBeDefined();

		const store = new MemoryAdapter();
		const { report } = await replayKernel(entries, {
			...optionsOf(made),
			copilot: copilotOptions,
			store,
		});
		expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
		expect(report.recorded).not.toContain(startSeq);
		expect(report.recorded).not.toContain(listSeq);
		const rebuilt = await store.get<CopilotSessionV1>(COPILOT_SESSION_TABLE, sessionId);
		expect(rebuilt).toMatchObject({
			id: sessionId,
			provider: TEST_PROVIDER.id,
			title: 'Parity session',
			taint: [],
		});

		// Passing a mismatched provider diverges on copilot-session-start's provider.
		await expect(
			replayKernel(entries, {
				...optionsOf(made),
				copilot: {
					providers: [{ id: 'other', kind: 'test', model: 'scripted' }],
					default: 'other',
				},
			})
		).rejects.toMatchObject({
			code: 'REPLAY_DIVERGED',
		});
	});

	it('rebuilds session taint and copilot-outcome-labels in replay across act and confirmed mounted calls', async () => {
		const made = await p5Base({
			provider: true,
			mailfixb: true,
			scripts: {
				go: [
					{ tools: [{ name: 'mailfix-thread-open', input: { thread: 'thr_1' } }] },
					{ tools: [{ name: 'mailfixb-thread-open', input: { thread: 'thr_2' } }] },
					{ text: 'Done.' },
				],
			},
		});
		seeded.push(made);
		const { kernel, journal } = made;
		await kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'mailfixb',
			command: 'mailfixb-thread-open',
			mode: 'ask',
		});
		const started = await kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const sessionId = started.data?.session.id as string;
		const sent = await kernel.call<{ turn: CopilotTurnV1 }>('copilot-message-send', {
			session: sessionId,
			text: 'script:go',
		});
		const pendingCall = sent.data?.turn.calls[1] as { notification?: string } | undefined;
		expect(pendingCall?.notification).toBeDefined();
		const notificationId = pendingCall?.notification as string;
		const acted = await kernel.call('notification-act', {
			notification: notificationId,
			answer: 'confirm',
		});
		expect(acted.data).toMatchObject({ state: 'confirmed' });

		const liveSession = await made.store?.get<CopilotSessionV1>(COPILOT_SESSION_TABLE, sessionId);
		const liveOutcome = await made.store?.get<OutcomeLabelsV1>(
			OUTCOME_LABELS_TABLE,
			notificationId
		);
		expect(liveSession?.taint.map((t) => t.source)).toEqual(['mailfix', 'mailfixb']);
		expect(liveOutcome?.labels.sources).toEqual(['mailfixb']);

		const replayStore = new MemoryAdapter();
		const { report } = await replayKernel(await journal.read(), {
			...optionsOf(made),
			copilot: copilotOptions,
			store: replayStore,
		});
		expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);

		const replayedSession = await replayStore.get<CopilotSessionV1>(
			COPILOT_SESSION_TABLE,
			sessionId
		);
		expect(replayedSession?.taint.map((t) => t.source)).toEqual(['mailfix', 'mailfixb']);
		const replayedOutcome = await replayStore.get<OutcomeLabelsV1>(
			OUTCOME_LABELS_TABLE,
			notificationId
		);
		expect(replayedOutcome).toMatchObject({
			id: notificationId,
			session: sessionId,
			labels: liveOutcome?.labels,
		});
	});

	it('routes recorded copilotSession entries (without trace) through gated in replay', async () => {
		const made = await p5Base({ provider: true });
		seeded.push(made);
		const { kernel, journal } = made;
		await kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'mailfix',
			command: 'mailfix-thread-open',
			mode: 'ask',
		});
		const asked = await kernel.agent.call('mailfix-thread-open', { thread: 'thr_1' });
		expect(asked.error?.code).toBe('CONFIRMATION_PENDING');
		// Simulate a recorded hosted-copilot entry carrying `copilotSession` without `trace` or `autonomy`,
		// with `success: true`: when `gated` handles `copilotSession`, enforcement runs and raises
		// `CONFIRMATION_PENDING` (diverging from `success: true` at `mailfix-thread-open`).
		const entries = (await journal.read()).map((entry) => {
			if (entry.command !== 'mailfix-thread-open') return entry;
			const { autonomy: _dropped, ...restCtx } = (entry.context ?? {}) as Record<string, unknown>;
			return {
				...entry,
				context: {
					...restCtx,
					copilotSession: 'cps_0000000000000001',
					replay: 'recorded' as const,
				},
				result: { success: true, data: { thread: 'thr_1' } },
			};
		});
		const openSeq = entries.find((e) => e.command === 'mailfix-thread-open')?.seq;
		await expect(
			replayKernel(entries, {
				...optionsOf(made),
				copilot: copilotOptions,
			})
		).rejects.toMatchObject({
			code: 'REPLAY_DIVERGED',
			details: {
				firstDifference: expect.objectContaining({
					seq: openSeq,
					command: 'mailfix-thread-open',
				}),
			},
		});
	});

	it('journals mounted confirmation previews and rebuilds them faithfully in replay', async () => {
		const made = await p5Base({ provider: true });
		seeded.push(made);
		const { kernel, journal } = made;
		const started = await kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const sent = await kernel.call<{ turn: CopilotTurnV1 }>('copilot-message-send', {
			session: started.data?.session.id,
			text: 'script:reply-thr-1',
		});
		expect(sent.data?.turn.calls.map((c) => [c.command, c.outcome])).toEqual([
			['mailfix-thread-open', 'ok'],
			['mailfix-draft-create', 'ok'],
			['mailfix-draft-send', 'pending'],
		]);
		const liveList = await kernel.call<{ notifications: NotificationV1[] }>('notification-list', {
			kind: 'confirmation',
			body: true,
		});
		const liveRow = liveList.data?.notifications[0];
		expect(liveRow?.confirmation?.preview).toMatchObject({
			command: 'mailfix-draft-show',
			labels: 'per-part',
			data: expect.objectContaining({ draft: 'drf_1', revision: 1 }),
		});

		const entries = await journal.read();
		expect(
			entries.some(
				(e) =>
					e.command === 'prompt-settle' &&
					(e.input as { preview?: { id?: unknown } })?.preview?.id === liveRow?.id
			)
		).toBe(true);

		const callsBefore = made.mailfix?.transport.calls.length ?? 0;
		const { report, kernel: replayed } = await replayKernel(entries, {
			...optionsOf(made),
			copilot: copilotOptions,
			keep: true,
		});
		try {
			expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
			const replayedList = await replayed?.call<{ notifications: NotificationV1[] }>(
				'notification-list',
				{ kind: 'confirmation', body: true }
			);
			expect(replayedList?.data?.notifications[0]?.confirmation?.preview).toEqual(
				liveRow?.confirmation?.preview
			);
			// Replay never contacted the mounted server for previews or sends.
			expect(made.mailfix?.transport.calls.length).toBe(callsBefore);
		} finally {
			await replayed?.dispose();
		}
	});

	it('journals changed-preview reshow transitions so replay withdraws the old row and raises the replacement', async () => {
		const made = await p5Base({ provider: true });
		seeded.push(made);
		const { kernel, journal } = made;
		const started = await kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		await kernel.call<{ turn: CopilotTurnV1 }>('copilot-message-send', {
			session: started.data?.session.id,
			text: 'script:reply-thr-1',
		});
		const firstList = await kernel.call<{ notifications: NotificationV1[] }>('notification-list', {
			kind: 'confirmation',
			body: true,
		});
		const oldId = firstList.data?.notifications[0]?.id as string;
		expect(oldId).toBeDefined();

		// Mutate the draft on the server so the preview digest changes before confirm.
		await made.mailfix?.server.execute('mailfix-draft-update', {
			draft: 'drf_1',
			body: 'Changed before confirm.',
		});

		const reshown = await kernel.call<{
			state: string;
			changed?: boolean;
			notification?: string;
		}>('notification-act', { notification: oldId, answer: 'confirm' });
		expect(reshown.data).toMatchObject({ state: 'pending', changed: true });
		const freshId = reshown.data?.notification as string;
		expect(freshId).toBeDefined();
		expect(freshId).not.toBe(oldId);

		const afterReshow = await kernel.call<{ notifications: NotificationV1[] }>(
			'notification-list',
			{ kind: 'confirmation', body: true }
		);
		expect(afterReshow.data?.notifications.find((n) => n.id === oldId)?.confirmation?.state).toBe(
			'withdrawn'
		);
		const freshLive = afterReshow.data?.notifications.find((n) => n.id === freshId);
		expect(freshLive?.confirmation?.state).toBe('pending');
		expect(freshLive?.confirmation?.preview).toMatchObject({
			changed: true,
			data: expect.objectContaining({ revision: 2 }),
		});

		// Re-acting on the withdrawn old confirmation returns withdrawn.
		const oldAgain = await kernel.call('notification-act', {
			notification: oldId,
			answer: 'confirm',
		});
		expect(oldAgain.data).toEqual({ state: 'withdrawn' });

		// Confirming the replacement confirmation settles it as confirmed.
		const confirmedFresh = await kernel.call('notification-act', {
			notification: freshId,
			answer: 'confirm',
		});
		expect(confirmedFresh.data).toEqual({ state: 'confirmed' });

		const entries = await journal.read();
		const { report, kernel: replayed } = await replayKernel(entries, {
			...optionsOf(made),
			copilot: copilotOptions,
			keep: true,
		});
		try {
			expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
			const finalReplayed = await replayed?.call<{ notifications: NotificationV1[] }>(
				'notification-list',
				{ kind: 'confirmation', body: true }
			);
			const oldReplayed = finalReplayed?.data?.notifications.find((n) => n.id === oldId);
			const freshReplayed = finalReplayed?.data?.notifications.find((n) => n.id === freshId);
			expect(oldReplayed?.confirmation?.state).toBe('withdrawn');
			expect(freshReplayed?.confirmation?.state).toBe('confirmed');
			expect(freshReplayed?.confirmation?.preview).toEqual(freshLive?.confirmation?.preview);
		} finally {
			await replayed?.dispose();
		}

		const reshowSettleSeq = entries.find(
			(e) =>
				e.command === 'prompt-settle' &&
				(e.input as { preview?: { fresh?: unknown } })?.preview?.fresh === freshId
		)?.seq;
		expect(reshowSettleSeq).toBeDefined();

		// Forging a reshow prompt-settle without a matching MOUNT_PREVIEW_CHANGED run is refused at that prompt-settle entry.
		const tampered = entries.map((entry) =>
			entry.command === 'mailfix-draft-send' && entry.result.error?.code === 'MOUNT_PREVIEW_CHANGED'
				? {
						...entry,
						result: {
							success: false,
							error: { code: 'OTHER_ERROR', message: 'tampered', suggestion: 'none' },
						},
					}
				: entry
		);
		await expect(
			replayKernel(tampered, { ...optionsOf(made), copilot: copilotOptions })
		).rejects.toMatchObject({
			code: 'REPLAY_DIVERGED',
			details: {
				firstDifference: expect.objectContaining({
					seq: reshowSettleSeq,
					command: 'prompt-settle',
				}),
			},
		});
	});

	it('rejects tampered reshow prompt-settle entries with same-id overwrite or mismatched preview command', async () => {
		const made = await p5Base({ provider: true });
		seeded.push(made);
		const { kernel, journal } = made;
		const started = await kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		await kernel.call<{ turn: CopilotTurnV1 }>('copilot-message-send', {
			session: started.data?.session.id,
			text: 'script:reply-thr-1',
		});
		const firstList = await kernel.call<{ notifications: NotificationV1[] }>('notification-list', {
			kind: 'confirmation',
			body: true,
		});
		const oldId = firstList.data?.notifications[0]?.id as string;
		await made.mailfix?.server.execute('mailfix-draft-update', {
			draft: 'drf_1',
			body: 'Changed for tamper test.',
		});
		const reshown = await kernel.call<{ notification?: string }>('notification-act', {
			notification: oldId,
			answer: 'confirm',
		});
		const freshId = reshown.data?.notification as string;
		const entries = await journal.read();
		const reshowSettleSeq = entries.find(
			(e) =>
				e.command === 'prompt-settle' &&
				(e.input as { preview?: { fresh?: unknown } })?.preview?.fresh === freshId
		)?.seq;
		expect(reshowSettleSeq).toBeDefined();

		// Forging `fresh === id` (same-id overwrite) is rejected at prompt-settle.
		const sameIdTampered = entries.map((entry) => {
			if (
				entry.command === 'mailfix-draft-send' &&
				entry.result.error?.code === 'MOUNT_PREVIEW_CHANGED'
			) {
				return {
					...entry,
					result: {
						...entry.result,
						error: {
							...entry.result.error,
							details: {
								...(entry.result.error.details as Record<string, unknown>),
								notification: oldId,
							},
						},
					},
				};
			}
			if (entry.seq === reshowSettleSeq) {
				const input = entry.input as { preview: Record<string, unknown> };
				return { ...entry, input: { preview: { ...input.preview, fresh: oldId } } };
			}
			if (
				entry.command === 'notification-act' &&
				(entry.result.data as { changed?: unknown })?.changed === true
			) {
				return {
					...entry,
					result: {
						...entry.result,
						data: { ...(entry.result.data as Record<string, unknown>), notification: oldId },
					},
				};
			}
			return entry;
		});
		await expect(
			replayKernel(sameIdTampered, { ...optionsOf(made), copilot: copilotOptions })
		).rejects.toMatchObject({
			code: 'REPLAY_DIVERGED',
			details: {
				firstDifference: expect.objectContaining({
					seq: reshowSettleSeq,
					command: 'prompt-settle',
				}),
			},
		});

		// Forging a reshow whose preview has a mismatched preview command is rejected at prompt-settle.
		const badPreviewTampered = entries.map((entry) => {
			if (entry.seq !== reshowSettleSeq) return entry;
			const input = entry.input as { preview: { preview: Record<string, unknown> } };
			return {
				...entry,
				input: {
					preview: {
						...input.preview,
						preview: { ...input.preview.preview, command: 'other-preview-cmd' },
					},
				},
			};
		});
		await expect(
			replayKernel(badPreviewTampered, { ...optionsOf(made), copilot: copilotOptions })
		).rejects.toMatchObject({
			code: 'REPLAY_DIVERGED',
			details: {
				firstDifference: expect.objectContaining({
					seq: reshowSettleSeq,
					command: 'prompt-settle',
				}),
			},
		});
	});
});

describe('#6163: a replay spends a suggestion whose fill is answered from the record', () => {
	const MAIL_SYNC_DEPLOYMENT = {
		deployment_version: 5 as const,
		generation: 'sug-replay-6163',
		workspace: { id: 'personal', name: 'Personal' },
		identity: { mode: 'local' as const },
		host: { kind: 'desktop' as const },
		apps: [
			{
				instance: 'mail',
				app: 'mail',
				package: 'apps/mail/',
				order: 1,
				prefix: 'mail',
				audience: 'person' as const,
				transport: 'http' as const,
				route: 'mounts/mail/mcp',
				tasks: true,
				commands: {
					'mail-sync': {
						expose: { palette: true, agent: true },
						task_state: 'mail-status',
					},
					'mail-status': {
						expose: { palette: true, agent: true },
					},
				},
			},
		],
	};

	const MAIL_SYNC_MANIFEST = {
		manifest_version: 5,
		protocol: 1,
		plugin: {
			id: 'mail',
			title: 'Mail',
			version: '0.1.0',
			description: 'Mail fixture',
			kind: 'mounted',
			domains: ['mail'],
		},
		mount: { prefix: 'mail', transport: 'http' },
	};

	function createMailSyncTransport(options?: {
		failInline?: boolean;
		onCall?: () => Promise<void> | void;
	}): MountTransport {
		return {
			async connect() {
				return { protocolVersion: '2026-07-28' };
			},
			async listTools() {
				return [
					{
						name: 'afd-help',
						description: 'List commands',
						inputSchema: { type: 'object', properties: {} },
					},
					{
						name: 'afd-detail',
						description: 'Describe commands',
						inputSchema: {
							type: 'object',
							properties: { command: { type: 'array', items: { type: 'string' } } },
						},
					},
				];
			},
			async callTool(name, args) {
				if (name === 'afd-help') {
					const body = {
						success: true,
						data: {
							toolStrategy: 'hybrid',
							firstClassTools: ['mail-sync', 'mail-status'],
							commands: [
								{ name: 'mail-sync', title: 'Sync mail', description: 'Sync accounts' },
								{ name: 'mail-status', title: 'Mail status', description: 'Sync status' },
							],
						},
					};
					return {
						structuredContent: body,
						content: [{ type: 'text', text: JSON.stringify(body) }],
					};
				}
				if (name === 'afd-detail') {
					const asked = Array.isArray((args as { command?: unknown })?.command)
						? (args as { command: string[] }).command
						: [];
					const details: Record<string, Record<string, unknown>> = {
						'mail-sync': {
							name: 'mail-sync',
							title: 'Sync mail',
							description: 'Sync accounts',
							mutation: true,
							task: 'optional',
							inputSchema: {
								type: 'object',
								properties: {
									account: { type: 'integer', title: 'Account' },
								},
								required: ['account'],
							},
							found: true,
							callable: true,
						},
						'mail-status': {
							name: 'mail-status',
							title: 'Mail status',
							description: 'Sync status',
							mutation: false,
							inputSchema: { type: 'object', properties: {} },
							found: true,
							callable: true,
						},
					};
					const body = {
						success: true,
						data: asked.map((cmd) => details[cmd] ?? { name: cmd, found: false }),
					};
					return {
						structuredContent: body,
						content: [{ type: 'text', text: JSON.stringify(body) }],
					};
				}
				if (options?.onCall) await options.onCall();
				if (options?.failInline) {
					return {
						structuredContent: {
							success: false,
							error: {
								code: 'SYNC_FAILED',
								message: 'Account temporarily unreachable',
								suggestion: 'Try again later',
							},
						},
					};
				}
				return { structuredContent: { success: true, data: { synced: args } } };
			},
			async callToolAsTask(_name, _args) {
				return {
					task: {
						taskId: 'up_sug_6163',
						status: 'working',
						statusMessage: 'syncing account 3',
						createdAt: new Date(1_700_000_000_000).toISOString(),
						ttlMs: 3_600_000,
						pollIntervalMs: 2_000,
					},
				};
			},
			async getTask(taskId) {
				return {
					taskId,
					status: 'working',
					statusMessage: 'syncing account 3',
					createdAt: new Date(1_700_000_000_000).toISOString(),
					ttlMs: 3_600_000,
					pollIntervalMs: 2_000,
				};
			},
			async cancelTask() {
				return { status: 'cancelled' };
			},
			async close() {},
		};
	}

	async function bootMailSyncSuggestion(options?: {
		asTask?: true;
		failInline?: boolean;
		onCall?: () => Promise<void> | void;
		extraSuggestionIds?: readonly string[];
	}) {
		const now = 1_700_000_000_000;
		const suggestionId = 'sug_6163616361636163';
		const makeRecord = (id: string, account: number): SuggestionV1 => ({
			id,
			workspace: 'personal',
			person: 'local',
			session: 'cps_6163',
			turn: 1,
			command: 'mail-sync',
			input: { account },
			scope: { workspace: 'personal' },
			reasons: ['policy'],
			sources: [],
			createdAt: now,
			expiresAt: now + SUGGESTION_TTL_MS,
			...(options?.asTask ? { asTask: true as const } : {}),
		});
		const records = [
			makeRecord(suggestionId, 3),
			...(options?.extraSuggestionIds ?? []).map((id, idx) => makeRecord(id, idx + 4)),
		];
		const store = new MemoryAdapter();
		const replayStore = new MemoryAdapter();
		for (const record of records) {
			await store.create(SUGGESTION_TABLE, structuredClone(record));
			await replayStore.create(SUGGESTION_TABLE, structuredClone(record));
		}
		const journal = new MemoryJournalSink();
		const transport = createMailSyncTransport({
			failInline: options?.failInline,
			onCall: options?.onCall,
		});
		const ports = {
			baseUrl: 'http://127.0.0.1/',
			fetchJson: async () => MAIL_SYNC_MANIFEST,
			fetchBytes: async () => new Uint8Array(),
			fetchText: async () => '',
			importNative: async () => ({ views: {} }) as never,
			openHandlerFrame: () => {
				throw new Error('unused');
			},
			openHandlerWorker: async () => {
				throw new Error('unused');
			},
			mountTransport: async () => transport,
		};
		const kernel = await createKernel({
			store,
			storeKind: 'memory',
			journal,
			auth: new LocalAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'desktop',
			clock: () => now,
			deployment: MAIL_SYNC_DEPLOYMENT as never,
			ports,
		});
		await kernel.startApps();
		await kernel.startInstances();
		return { kernel, journal, replayStore, suggestionId, ports };
	}

	it('refuses a second try of a mounted command suggestion on replay and updates suggestion and approval health', async () => {
		const { kernel, journal, replayStore, suggestionId, ports } = await bootMailSyncSuggestion();
		try {
			const opened = await kernel.call<{ prompt: { overlayId: string } }>('palette-run', {
				command: 'mail-sync',
				suggestion: suggestionId,
			});
			expect(opened.success, JSON.stringify(opened.error)).toBe(true);
			const prompt = opened.data?.prompt.overlayId as string;

			const ran = await kernel.call('palette-run', {
				command: 'mail-sync',
				prompt,
				input: { account: 3 },
			});
			expect(ran.success, JSON.stringify(ran.error)).toBe(true);

			const again = await kernel.call('palette-run', {
				command: 'mail-sync',
				suggestion: suggestionId,
			});
			expect(again.success).toBe(false);
			expect(again.error?.code).toBe('NOTIFICATION_NOT_FOUND');

			const refill = await kernel.call('palette-run', {
				command: 'mail-sync',
				prompt,
				input: { account: 3 },
			});
			expect(refill.success).toBe(false);
			expect(refill.error?.code).toBe('OVERLAY_NOT_FOUND');

			const liveHealth = await kernel.call<{ totals: Record<string, number> }>(
				'approval-health-get',
				{}
			);
			expect(liveHealth.data?.totals).toMatchObject({ ranSuggestion: 1 });

			const entries = await journal.read();
			const { report } = await replayKernel(entries, {
				deployment: MAIL_SYNC_DEPLOYMENT as never,
				ports,
				store: replayStore,
			});
			expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
			const row = await replayStore.get<SuggestionV1>(SUGGESTION_TABLE, suggestionId);
			expect(row?.ranAt).toBeDefined();
		} finally {
			await kernel.dispose();
		}
	});

	it('refuses a second try of a background task suggestion (asTask) on replay', async () => {
		const { kernel, journal, replayStore, suggestionId, ports } = await bootMailSyncSuggestion({
			asTask: true,
		});
		try {
			const opened = await kernel.call<{ prompt: { overlayId: string } }>('palette-run', {
				command: 'mail-sync',
				suggestion: suggestionId,
			});
			expect(opened.success, JSON.stringify(opened.error)).toBe(true);
			const prompt = opened.data?.prompt.overlayId as string;

			const ran = await kernel.call<{ task: { command: string; state: string } }>('palette-run', {
				command: 'mail-sync',
				prompt,
				input: { account: 3 },
			});
			expect(ran.success, JSON.stringify(ran.error)).toBe(true);
			expect(ran.data?.task).toMatchObject({ command: 'mail-sync', state: 'working' });

			const again = await kernel.call('palette-run', {
				command: 'mail-sync',
				suggestion: suggestionId,
			});
			expect(again.success).toBe(false);
			expect(again.error?.code).toBe('NOTIFICATION_NOT_FOUND');

			const entries = await journal.read();
			const { report } = await replayKernel(entries, {
				deployment: MAIL_SYNC_DEPLOYMENT as never,
				ports,
				store: replayStore,
			});
			expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
			const row = await replayStore.get<SuggestionV1>(SUGGESTION_TABLE, suggestionId);
			expect(row?.ranAt).toBeDefined();
		} finally {
			await kernel.dispose();
		}
	});

	it('leaves the suggestion unspent on replay when a fill is refused before spending, then spends it on the valid fill', async () => {
		const { kernel, journal, replayStore, suggestionId, ports } = await bootMailSyncSuggestion();
		try {
			const opened = await kernel.call<{ prompt: { overlayId: string } }>('palette-run', {
				command: 'mail-sync',
				suggestion: suggestionId,
			});
			expect(opened.success, JSON.stringify(opened.error)).toBe(true);
			const prompt = opened.data?.prompt.overlayId as string;

			// Input does not fit the command's schema: refused before spending the suggestion.
			const bad = await kernel.call('palette-run', {
				command: 'mail-sync',
				prompt,
				input: 'not-an-object',
			});
			expect(bad.success).toBe(false);
			expect(bad.error?.code).toBe('VALIDATION_ERROR');

			// Wrong command for this open prompt: refused before spending the suggestion.
			const wrongCommand = await kernel.call('palette-run', {
				command: 'mail-status',
				prompt,
				input: {},
			});
			expect(wrongCommand.success).toBe(false);
			expect(wrongCommand.error?.code).toBe('OVERLAY_NOT_FOUND');

			// Closing the prompt and reopening the suggestion proves it stayed live.
			const closed = await kernel.call('overlay-dismiss', {
				overlayId: prompt,
				result: 'cancel',
			});
			expect(closed.success, JSON.stringify(closed.error)).toBe(true);

			const reopened = await kernel.call<{ prompt: { overlayId: string } }>('palette-run', {
				command: 'mail-sync',
				suggestion: suggestionId,
			});
			expect(reopened.success, JSON.stringify(reopened.error)).toBe(true);
			const prompt2 = reopened.data?.prompt.overlayId as string;

			// Now fill validly: spends the suggestion.
			const ran = await kernel.call('palette-run', {
				command: 'mail-sync',
				prompt: prompt2,
				input: { account: 3 },
			});
			expect(ran.success, JSON.stringify(ran.error)).toBe(true);

			const again = await kernel.call('palette-run', {
				command: 'mail-sync',
				suggestion: suggestionId,
			});
			expect(again.success).toBe(false);
			expect(again.error?.code).toBe('NOTIFICATION_NOT_FOUND');

			const entries = await journal.read();
			const { report } = await replayKernel(entries, {
				deployment: MAIL_SYNC_DEPLOYMENT as never,
				ports,
				store: replayStore,
			});
			expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
		} finally {
			await kernel.dispose();
		}
	});

	it('spends the suggestion on replay even when the mounted command itself fails after dispatch', async () => {
		const { kernel, journal, replayStore, suggestionId, ports } = await bootMailSyncSuggestion({
			failInline: true,
		});
		try {
			const opened = await kernel.call<{ prompt: { overlayId: string } }>('palette-run', {
				command: 'mail-sync',
				suggestion: suggestionId,
			});
			expect(opened.success, JSON.stringify(opened.error)).toBe(true);
			const prompt = opened.data?.prompt.overlayId as string;

			const failed = await kernel.call('palette-run', {
				command: 'mail-sync',
				prompt,
				input: { account: 3 },
			});
			expect(failed.success).toBe(false);
			expect(failed.error?.code).toBe('SYNC_FAILED');

			const again = await kernel.call('palette-run', {
				command: 'mail-sync',
				suggestion: suggestionId,
			});
			expect(again.success).toBe(false);
			expect(again.error?.code).toBe('NOTIFICATION_NOT_FOUND');

			const entries = await journal.read();
			const { report } = await replayKernel(entries, {
				deployment: MAIL_SYNC_DEPLOYMENT as never,
				ports,
				store: replayStore,
			});
			expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
		} finally {
			await kernel.dispose();
		}
	});

	it('spends the suggestion at prompt-settle so an overlapping retry and approval-health read during an in-flight mounted run replay identically', async () => {
		let started!: () => void;
		const callStarted = new Promise<void>((resolve) => {
			started = resolve;
		});
		let release!: () => void;
		const callHeld = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { kernel, journal, replayStore, suggestionId, ports } = await bootMailSyncSuggestion({
			onCall: async () => {
				started();
				await callHeld;
			},
		});
		try {
			const opened = await kernel.call<{ prompt: { overlayId: string } }>('palette-run', {
				command: 'mail-sync',
				suggestion: suggestionId,
			});
			expect(opened.success, JSON.stringify(opened.error)).toBe(true);
			const prompt = opened.data?.prompt.overlayId as string;

			const running = kernel.call('palette-run', {
				command: 'mail-sync',
				prompt,
				input: { account: 3 },
			});
			await callStarted;

			// While mail-sync is still in flight, the suggestion is already spent and counted.
			const retry = await kernel.call('palette-run', {
				command: 'mail-sync',
				suggestion: suggestionId,
			});
			expect(retry.success).toBe(false);
			expect(retry.error?.code).toBe('NOTIFICATION_NOT_FOUND');

			const health = await kernel.call<{ totals: Record<string, number> }>(
				'approval-health-get',
				{}
			);
			expect(health.data?.totals).toMatchObject({ ranSuggestion: 1 });

			release();
			const ran = await running;
			expect(ran.success, JSON.stringify(ran.error)).toBe(true);

			const entries = await journal.read();
			const { report } = await replayKernel(entries, {
				deployment: MAIL_SYNC_DEPLOYMENT as never,
				ports,
				store: replayStore,
			});
			expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
		} finally {
			release();
			await kernel.dispose();
		}
	});

	it('spends the first suggestion at prompt-settle even when a second suggestion opens while the first mounted run is in flight', async () => {
		const secondId = 'sug_6163616361636164';
		let callIndex = 0;
		let startedFirst!: () => void;
		const firstStarted = new Promise<void>((resolve) => {
			startedFirst = resolve;
		});
		let releaseFirst!: () => void;
		const firstHeld = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const { kernel, journal, replayStore, suggestionId, ports } = await bootMailSyncSuggestion({
			extraSuggestionIds: [secondId],
			onCall: async () => {
				if (callIndex++ === 0) {
					startedFirst();
					await firstHeld;
				}
			},
		});
		try {
			const opened1 = await kernel.call<{ prompt: { overlayId: string } }>('palette-run', {
				command: 'mail-sync',
				suggestion: suggestionId,
			});
			expect(opened1.success, JSON.stringify(opened1.error)).toBe(true);
			const prompt1 = opened1.data?.prompt.overlayId as string;

			const running1 = kernel.call('palette-run', {
				command: 'mail-sync',
				prompt: prompt1,
				input: { account: 3 },
			});
			await firstStarted;

			// Opening a second suggestion while the first run is in flight prunes closed prompt1 from `suggested`.
			const opened2 = await kernel.call<{ prompt: { overlayId: string } }>('palette-run', {
				command: 'mail-sync',
				suggestion: secondId,
			});
			expect(opened2.success, JSON.stringify(opened2.error)).toBe(true);
			const prompt2 = opened2.data?.prompt.overlayId as string;

			releaseFirst();
			const ran1 = await running1;
			expect(ran1.success, JSON.stringify(ran1.error)).toBe(true);

			// Finish the second suggestion, then confirm the first suggestion is still refused.
			const ran2 = await kernel.call('palette-run', {
				command: 'mail-sync',
				prompt: prompt2,
				input: { account: 4 },
			});
			expect(ran2.success, JSON.stringify(ran2.error)).toBe(true);

			const retry1 = await kernel.call('palette-run', {
				command: 'mail-sync',
				suggestion: suggestionId,
			});
			expect(retry1.success).toBe(false);
			expect(retry1.error?.code).toBe('NOTIFICATION_NOT_FOUND');

			const entries = await journal.read();
			const { report } = await replayKernel(entries, {
				deployment: MAIL_SYNC_DEPLOYMENT as never,
				ports,
				store: replayStore,
			});
			expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
		} finally {
			releaseFirst();
			await kernel.dispose();
		}
	});

	it('does not spend an unspent suggestion on a recorded NOTIFICATION_NOT_FOUND fill with no prompt-settle', async () => {
		const { kernel, journal, replayStore, suggestionId, ports } = await bootMailSyncSuggestion();
		try {
			const opened = await kernel.call<{ prompt: { overlayId: string } }>('palette-run', {
				command: 'mail-sync',
				suggestion: suggestionId,
			});
			expect(opened.success, JSON.stringify(opened.error)).toBe(true);
			const prompt = opened.data?.prompt.overlayId as string;

			// Record a clean journal with only the open, then append a forged recorded NOTIFICATION_NOT_FOUND fill.
			const entries = await journal.read();
			const last = entries.at(-1) as JournalEntry;
			const tracePrefix = (last.traceId ?? 'loam-0-1').slice(
				0,
				(last.traceId ?? 'loam-0-1').lastIndexOf('-')
			);
			const forged: JournalEntry = {
				seq: last.seq + 1,
				timestamp: last.timestamp,
				traceId: `${tracePrefix}-${last.seq + 1}`,
				command: 'palette-run',
				input: { command: 'mail-sync', prompt, input: { account: 3 } },
				contextDigest: last.contextDigest,
				context: { replay: 'recorded' },
				result: {
					success: false,
					error: {
						code: 'NOTIFICATION_NOT_FOUND',
						message: 'This suggestion has already run, or is no longer offered',
						suggestion: 'Ask the copilot again',
					},
				},
				durationMs: 1,
			};

			const { report } = await replayKernel([...entries, forged], {
				deployment: MAIL_SYNC_DEPLOYMENT as never,
				ports,
				store: replayStore,
			});
			expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
			const row = await replayStore.get<SuggestionV1>(SUGGESTION_TABLE, suggestionId);
			expect(row?.ranAt).toBeUndefined();
		} finally {
			await kernel.dispose();
		}
	});
});
