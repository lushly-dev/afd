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
import { createKernelParts } from '../kernel.js';
import { createScopedWorkspace, scopedDeployment, scopedPackages } from '../scope/fixtures.js';
import { createFixedEnvironment } from '../session.js';
import { ENFORCED } from '../settings/confirmation-parts.js';
import { createFixturePorts, nestedReplay, replayKernel } from '../testing.js';
import { COPILOT_SESSION_TABLE } from './commands.js';
import { createEnforcement } from './enforce.js';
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
