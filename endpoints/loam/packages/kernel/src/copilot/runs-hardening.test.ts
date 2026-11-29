/**
 * Adversarial trust & concurrency regression suite for Phase 5 Step 14 (Runs, 9.8, T44, D181, P5-B10).
 * Covers all 16 findings from the two-model trust review:
 * - Startup-to-stop publication race & strictly terminal `'stopped'` in `run-settle`
 * - Stopping a `waiting` child delegation without aborting a `running` sibling
 * - Deferred parent-turn resumption & stopped-delegation continuation delivery
 * - Live completed calls/usage capture on `run-stop`, replay parity & waiting-settle serialization
 * - Checked `settleRun` and `pruneRuns` batch failure reporting
 * - Skipping `noteRunEvent` on short-circuited `run-settle`
 * - `run-stop` fallback omitting `runOwner`, fail-closed post-prune event hiding & `< 4 KB` bus context
 * - Scoped `agt_*` isolation across `run-list`/`run-get`/`event-list` & desktop `createInboundDispatcher`
 * - `agent:<id>` redaction to `'agent:member'` in `RunViewerViewV1` / `RunSummaryV1` / `event-list`
 * - Zero-payload sanitization of unknown tool names & arbitrary mounted error codes
 * - Retention: open sessions preserved, delegations pruned, `copilot.sessions.days` wired, replay parity
 * - `RUN_CAP` (2,000): active runs never evicted, admission refused when full, no post-eviction recreation
 * - Pre-Step-14 `limit-usage-get` replay compatibility
 * - Distinct `sponsor` visibility/stop authorization, provider-mode owner-stop replay, and non-owner cursor pagination
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import type {
	EventV1,
	RunOwnerViewV1,
	RunSummaryV1,
	RunV1,
	RunViewerViewV1,
} from '@lushly-dev/loam-sdk';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { describe, expect, it, vi } from 'vitest';
import { createInboundDispatcher } from '../inbound/index.js';
import { DOCUMENT_KIT } from '../late/command-kit.js';
import { canSeeEvent, projectEntry } from '../late/events.js';
import { replayKernel } from '../testing.js';
import { COPILOT_SESSION_TABLE, COPILOT_TURN_TABLE } from './commands.js';
import {
	ADA,
	AGT_ID,
	BEA,
	CARA,
	captureLongTimers,
	countActiveRunsInStore,
	countRunningRows,
	createHarness,
	createProviderReplayStore,
	createStandaloneRunManager,
	createWaitingChildHarness,
	inboundToolError,
	interceptStopOnFirstRunPut,
	makeAgentMember,
	makeDeferred,
	makeDelegationRow,
	makeFallbackStopEntry,
	makeProject,
	makeRunRow,
	providerIdentity,
	RUN_EVENT_KINDS,
	replayAndGetRun,
	seedActiveRuns,
	seedExpiredEndedSessions,
	seedOpenAndEndedFixtures,
	signInAs,
} from './fixtures/runs-hardening.js';
import { RUN_CAP, RUN_SETTLE, RUN_TABLE, UNKNOWN_COMMAND } from './runs.js';
import { COPILOT_DELEGATION_TABLE } from './taint.js';
import type { CopilotDelegationV1, CopilotSessionV1, CopilotTurnV1 } from './types.js';

describe('Phase 5 Step 14: Adversarial trust & concurrency hardening (16 findings)', () => {
	it('F1 & F6: startup-to-stop publication race keeps stopped terminal and skips spurious bus events', async () => {
		let modelCalls = 0;
		const h = await createHarness({
			scripts: { hang: [{ hang: true }] },
			onModelSend: () => {
				modelCalls += 1;
			},
		});
		const started = await h.kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const sessionId = started.data?.session.id as string;

		// Trigger `run-stop` the instant `RUN_TABLE` receives the new run row (before `runner.start` launches!).
		const getStop = interceptStopOnFirstRunPut(h.store, h.kernel);

		const sent = await h.kernel.call<{ turn: CopilotTurnV1; run: string }>('copilot-message-send', {
			session: sessionId,
			text: 'script:hang',
			wait: false,
		});
		expect(sent.success, JSON.stringify(sent.error)).toBe(true);
		const stopRes = await getStop();
		expect(stopRes?.success).toBe(true);
		expect(modelCalls).toBe(0);

		const got = await h.kernel.call<{ run: RunOwnerViewV1 }>('run-get', {
			run: sent.data?.run as string,
		});
		expect(got.data?.run.state).toBe('stopped');
		expect(got.data?.run.stopReason).toBe('user-stopped');

		// F1 & F6: a late `run-settle` (`event: 'started'` or `'updated'`) on the already-stopped run
		// must keep `'stopped'`, return `skipped: true`, and emit ZERO new bus events.
		const beforeEvents = (
			await h.kernel.call<{ events: EventV1[] }>('event-list', {
				kinds: ['run-started', 'run-updated', 'run-stopped'],
			})
		).data?.events.length;
		const staleStart = await h.parts.runBoot(RUN_SETTLE, {
			event: 'started',
			run: { ...got.data?.run, state: 'running' },
		});
		expect(staleStart.success).toBe(true);
		expect((staleStart.data as { run: RunV1; skipped?: boolean }).run.state).toBe('stopped');
		expect((staleStart.data as { skipped?: boolean }).skipped).toBe(true);

		const staleUpdate = await h.parts.runBoot(RUN_SETTLE, {
			event: 'updated',
			run: { ...got.data?.run, state: 'done' },
		});
		expect(staleUpdate.success).toBe(true);
		expect((staleUpdate.data as { run: RunV1; skipped?: boolean }).run.state).toBe('stopped');
		expect((staleUpdate.data as { skipped?: boolean }).skipped).toBe(true);

		const afterEvents = (
			await h.kernel.call<{ events: EventV1[] }>('event-list', {
				kinds: ['run-started', 'run-updated', 'run-stopped'],
			})
		).data?.events.length;
		expect(afterEvents).toBe(beforeEvents);
	});

	it('F2: stopping a waiting child delegation does NOT abort its running sibling in the same turn', async () => {
		const h = await createHarness({
			scripts: {
				'parent-two-children': [
					{
						tools: [{ name: 'delegate__counter__auditor', input: { goal: 'script:child-a-ask' } }],
					},
					{
						tools: [{ name: 'delegate__counter__auditor', input: { goal: 'script:child-b-hang' } }],
					},
					{ text: 'Parent finished cleanly.' },
				],
				'child-a-ask': [{ tools: [{ name: 'counter-inc', input: { by: 1 } }] }],
				'child-b-hang': [{ hang: true }],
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
		const sendPromise = h.kernel.call<{ turn: CopilotTurnV1; run: string }>(
			'copilot-message-send',
			{
				session: sessionId,
				text: 'script:parent-two-children',
				wait: false,
			}
		);
		await sendPromise;

		// Wait until child A is waiting AND sibling child B is running in the same turn.
		let childA: RunSummaryV1 | undefined;
		let childB: RunSummaryV1 | undefined;
		await vi.waitFor(
			async () => {
				const list = (
					await h.kernel.call<{ runs: RunSummaryV1[] }>('run-list', { kind: 'delegation' })
				).data?.runs;
				childA = list?.find((r) => r.state === 'waiting');
				childB = list?.find((r) => r.state === 'running');
				expect(childA).toBeDefined();
				expect(childB).toBeDefined();
			},
			{ timeout: 5_000 }
		);

		// Stop ONLY waiting child A.
		const stoppedA = await h.kernel.call<{ state: string; withdrawnConfirmations: number }>(
			'run-stop',
			{
				run: childA?.id as string,
			}
		);
		expect(stoppedA.success, JSON.stringify(stoppedA.error)).toBe(true);
		expect(stoppedA.data?.withdrawnConfirmations).toBe(1);

		const getA = await h.kernel.call<{ run: RunOwnerViewV1 }>('run-get', {
			run: childA?.id as string,
		});
		const getB = await h.kernel.call<{ run: RunOwnerViewV1 }>('run-get', {
			run: childB?.id as string,
		});
		expect(getA.data?.run.state).toBe('stopped');
		// Sibling B must STILL be running undisturbed!
		expect(getB.data?.run.state).toBe('running');

		// Cleanly stop B afterward.
		const stoppedB = await h.kernel.call('run-stop', { run: childB?.id as string });
		expect(stoppedB.success).toBe(true);
	});

	it('F3: stopping a waiting child delegation defers parent resumption until writes commit and delivers stopped outcome', async () => {
		const { h, seenPrompts, startWaitingTurn } = await createWaitingChildHarness(
			'Acknowledged child stop.'
		);
		const { parentRunId, childRunId } = await startWaitingTurn();

		const stopRes = await h.kernel.call<{ withdrawnConfirmations: number }>('run-stop', {
			run: childRunId,
		});
		expect(stopRes.success).toBe(true);
		expect(stopRes.data?.withdrawnConfirmations).toBe(1);

		// Child run & delegation row are durably stopped, and parent turn resumed and completed cleanly.
		await vi.waitFor(
			async () => {
				const parent = await h.kernel.call<{ run: RunOwnerViewV1 }>('run-get', {
					run: parentRunId,
				});
				expect(parent.data?.run.state).toBe('done');
			},
			{ timeout: 5_000 }
		);
		const childAfter = await h.kernel.call<{ run: RunOwnerViewV1 }>('run-get', { run: childRunId });
		expect(childAfter.data?.run.state).toBe('stopped');
		// Parent turn continuation message carried the clean stopped-specialist notification.
		expect(
			seenPrompts.some(
				(text) => text.includes('counter/auditor') && text.includes('COPILOT_STOPPED')
			)
		).toBe(true);
	});

	it('F4: stopping an active run captures live completed calls/usage and replays identically; waiting settles cannot clobber stopped rows', async () => {
		const h = await createHarness({
			scripts: {
				'two-calls-then-hang': [
					{ tools: [{ name: 'counter-get', input: {} }] },
					{ tools: [{ name: 'counter-inc', input: { by: 2 } }] },
					{ hang: true },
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
		const sessionId = started.data?.session.id as string;
		const sent = await h.kernel.call<{ run: string }>('copilot-message-send', {
			session: sessionId,
			text: 'script:two-calls-then-hang',
			wait: false,
		});
		expect(sent.success).toBe(true);
		const runId = sent.data?.run as string;

		// Wait until both tool calls have completed in the live turn (we observe the counter incremented).
		await vi.waitFor(
			async () => {
				const cur = await h.kernel.call<{ count: number }>('counter-get', {});
				expect(cur.data?.count).toBe(3);
			},
			{ timeout: 5_000 }
		);

		h.advanceClock(2_500);
		const stopped = await h.kernel.call('run-stop', { run: runId });
		expect(stopped.success).toBe(true);

		const liveGot = await h.kernel.call<{ run: RunOwnerViewV1 }>('run-get', { run: runId });
		expect(liveGot.data?.run.state).toBe('stopped');
		expect(liveGot.data?.run.spent.calls).toBe(2);
		expect(liveGot.data?.run.calls.map((c) => c.command)).toEqual(['counter-get', 'counter-inc']);

		// Empty-store replay reproduces the exact stopped snapshot (calls + spent)!
		h.resetCounter();
		const repRun = await replayAndGetRun(h, runId);
		expect(repRun?.state).toBe('stopped');
		expect(repRun?.spent.calls).toBe(2);
		expect(repRun?.calls.map((c) => c.command)).toEqual(['counter-get', 'counter-inc']);

		// In-flight `copilot-turn-settle` (`state: 'waiting'`) cannot overwrite the already-`'stopped'` turn row!
		const turnRes = await h.parts.runBoot('copilot-turn-settle', {
			turn: {
				session: sessionId,
				seq: 1,
				text: 'script:two-calls-then-hang',
				attach: [],
				state: 'waiting',
				calls: [],
				reply: '',
				usage: { inputTokens: 0, outputTokens: 0 },
			},
		});
		expect(turnRes.success).toBe(true);
		const storedTurn = await h.store.get<CopilotTurnV1>(COPILOT_TURN_TABLE, `${sessionId}~000001`);
		expect(storedTurn?.state).toBe('stopped');
	});

	it('F5: settleRun propagates persistence failures and pruneRuns counts only confirmed batch deletions', async () => {
		const store = new MemoryAdapter();
		const oldAt = 1_700_000_000_000 - 40 * 86_400_000;
		await store.create(
			RUN_TABLE,
			makeRunRow('run_00000000000000a1', {
				startedAt: oldAt,
				updatedAt: oldAt,
				finishedAt: oldAt,
			}) as never
		);

		vi.spyOn(store, 'batch').mockResolvedValueOnce({
			results: [{ status: 500, error: 'disk full' } as never],
			summary: { total: 1, success: 0, failed: 1 },
		});

		const mgr = createStandaloneRunManager(store, DOCUMENT_KIT, async () =>
			DOCUMENT_KIT.kernelFailure('QUOTA_EXCEEDED', 'Disk full', 'Free disk space')
		);

		// Batch failed -> must report 0 confirmed deletions (not 1 planned)!
		expect(await mgr.pruneRuns(1_700_000_000_000)).toBe(0);

		// `recordStarted` surfaces the failure instead of silently discarding it!
		const res = await mgr.recordStarted(makeRunRow('run_00000000000000a2', { state: 'running' }));
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.error.error?.code).toBe('QUOTA_EXCEEDED');
	});

	it('F7 & F16: run-stop fallback omits runOwner, post-prune events fail closed, provider owner-stop replays identically, and non-owner cursor pagination works', async () => {
		// Direct unit proof: `run-stop` fallback without `context.bus` MUST NOT stamp `runOwner: person`.
		const projected = projectEntry(
			makeFallbackStopEntry('run_00000000000000b1'),
			'personal',
			{ owners: new Map() },
			() => true
		);
		expect(projected).toHaveLength(1);
		expect(projected[0]?.runOwner).toBeUndefined();
		// When `liveRun` is missing (pruned), `canSeeEvent` fails closed (returns false even for original owner).
		expect(
			canSeeEvent(
				{
					kind: 'run-stopped',
					scope: { workspace: 'personal', project: 'prj_shared' },
					actor: `human:${ADA}`,
					runId: 'run_00000000000000b1',
					runOwner: ADA,
				},
				{ person: ADA, actor: { kind: 'human', id: ADA } },
				{ allows: () => true, enabled: () => true, runOf: () => undefined }
			)
		).toBe(false);

		// Full provider-mode test: Ada starts a waiting run, shares into `prj_shared`, workspace owner Cara stops it,
		// Bea paginates `event-list` with `since`, Ada unshares -> Cara & Bea lose event visibility,
		// and provider-mode `replayKernel` matches live state!
		const id = providerIdentity();
		const h = await createHarness({
			identity: id,
			signInEmail: 'ada@example.com',
			scripts: {
				'ask-one': [{ tools: [{ name: 'counter-inc', input: { by: 1 } }] }, { text: 'Waiting.' }],
			},
		});
		await signInAs(h.kernel, 'cara@example.com');
		await h.kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'counter',
			command: 'counter-inc',
			mode: 'ask',
		});

		await signInAs(h.kernel, 'ada@example.com');
		// Journal a waiting run owned by Ada (signing out to switch users on a single device stops live turns,
		// so journaling via boot-only `run-settle` simulates Ada's waiting run from another session/device).
		const runId = 'run_1111222233334444';
		const settledWaiting = await h.parts.runBoot(RUN_SETTLE, {
			event: 'started',
			run: makeRunRow(runId, {
				state: 'waiting',
				person: ADA,
				scope: { workspace: 'personal', project: 'prj_secret' },
				finishedAt: undefined,
			}),
		});
		expect(settledWaiting.success).toBe(true);
		const sharedRes = await h.kernel.call('run-share', { run: runId, project: 'prj_shared' });
		expect(sharedRes.success, JSON.stringify(sharedRes.error)).toBe(true);

		// Workspace owner Cara stops Ada's shared waiting run.
		await signInAs(h.kernel, 'cara@example.com');
		const caraStop = await h.kernel.call<{ state: string; stopReason: string }>('run-stop', {
			run: runId,
		});
		expect(caraStop.success, JSON.stringify(caraStop.error)).toBe(true);
		expect(caraStop.data?.state).toBe('stopped');
		expect(caraStop.data?.stopReason).toBe('user-stopped');

		// Non-owner Bea paginates `event-list` across `run-*` events using `since` cursor.
		await signInAs(h.kernel, 'bea@example.com');
		const page1 = await h.kernel.call<{ events: EventV1[]; cursor: string; hasMore: boolean }>(
			'event-list',
			{
				kinds: ['run-started', 'run-updated', 'run-shared', 'run-stopped'],
				since: 'v1.0',
				limit: 2,
			}
		);
		expect(page1.success).toBe(true);
		expect(page1.data?.events.length).toBe(2);
		expect(page1.data?.hasMore).toBe(true);
		const page2 = await h.kernel.call<{ events: EventV1[]; cursor: string; hasMore: boolean }>(
			'event-list',
			{
				kinds: ['run-started', 'run-updated', 'run-shared', 'run-stopped'],
				since: page1.data?.cursor,
				limit: 10,
			}
		);
		expect(page2.success).toBe(true);
		expect((page2.data?.events ?? []).length).toBeGreaterThanOrEqual(1);
		expect(
			[...(page1.data?.events ?? []), ...(page2.data?.events ?? [])].map((e) => e.kind)
		).toContain('run-stopped');

		// Provider-mode empty-store `replayKernel` parity!
		const repRun = await replayAndGetRun(h, runId, {
			store: await createProviderReplayStore(),
			identity: id.identity,
			membership: id.membership,
			signInEmail: 'ada@example.com',
		});
		expect(repRun?.state).toBe('stopped');
		expect(repRun?.stopReason).toBe('user-stopped');

		// After Ada unshares, BOTH Bea and workspace owner Cara lose visibility of retained `run-stopped` event!
		await signInAs(h.kernel, 'ada@example.com');
		await h.kernel.call('run-share', { run: runId, project: 'prj_shared', unshare: true });
		await signInAs(h.kernel, 'cara@example.com');
		const caraAfterUnshare = await h.kernel.call<{ events: EventV1[] }>('event-list', {
			kinds: [...RUN_EVENT_KINDS],
		});
		expect(caraAfterUnshare.data?.events).toEqual([]);

		// Fail-closed post-prune hiding: deleting the run row hides retained events even for owner Ada!
		await h.store.remove(RUN_TABLE, runId);
		await signInAs(h.kernel, 'ada@example.com');
		const adaAfterPrune = await h.kernel.call<{ events: EventV1[] }>('event-list', {
			kinds: [...RUN_EVENT_KINDS],
		});
		expect(adaAfterPrune.data?.events).toEqual([]);
	});

	it('F8 & F9: scoped agt_* isolation across run-list/run-get/event-list, agent:<id> redaction, and desktop inbound dispatcher', async () => {
		const h = await createHarness({
			identity: providerIdentity(),
			signInEmail: 'ada@example.com',
			agents: [makeAgentMember(['prj_shared'], { name: 'Shared Auditor' })],
			scripts: {
				'secret-turn': [{ text: 'Secret done.' }],
				'agt-ok': [{ tools: [{ name: 'counter-get', input: {} }] }, { text: 'Agent done.' }],
			},
		});

		// 1. Ada runs a private turn in `prj_secret`.
		const secretSession = await h.kernel.call<{ session: { id: string } }>(
			'copilot-session-start',
			{},
			{ scope: { workspace: 'personal', project: 'prj_secret' } }
		);
		const secretSent = await h.kernel.call<{ run: string }>('copilot-message-send', {
			session: secretSession.data?.session.id as string,
			text: 'script:secret-turn',
		});
		const secretRunId = secretSent.data?.run as string;

		// 2. Ada runs a dual-shared turn originating in `prj_secret`, shared into BOTH `prj_shared` and `prj_secret`.
		const dualSent = await h.kernel.call<{ run: string }>('copilot-message-send', {
			session: secretSession.data?.session.id as string,
			text: 'script:secret-turn',
		});
		const dualRunId = dualSent.data?.run as string;
		await h.kernel.call('run-share', { run: dualRunId, project: 'prj_shared' });
		await h.kernel.call('run-share', { run: dualRunId, project: 'prj_secret' });

		// 3. Ada runs an actual `agt_*` agent-member delegation in `prj_shared`, then shares it in `prj_shared`.
		const agtDeleg = await h.kernel.call<{ run: string; delegation: CopilotDelegationV1 }>(
			'copilot-delegate',
			{
				specialist: 'counter/auditor',
				input: { goal: 'script:agt-ok' },
				agentMember: AGT_ID,
				project: 'prj_shared',
			}
		);
		expect(agtDeleg.success, JSON.stringify(agtDeleg.error)).toBe(true);
		const agtRunId = agtDeleg.data?.run as string;
		await h.kernel.call('run-share', { run: agtRunId, project: 'prj_shared' });

		// F8: Scoped `agt_*` agent member (acting onBehalfOf ADA, restricted to `prj_shared`) NEVER bypasses decideAccess!
		const agtCtx = {
			actor: { kind: 'agent' as const, id: AGT_ID, onBehalfOf: ADA },
			scope: { workspace: 'personal', project: 'prj_shared' },
		};
		const agtSecretGet = await h.parts.registries.agent.execute(
			'run-get',
			{ run: secretRunId },
			agtCtx
		);
		expect(agtSecretGet.error?.code).toBe('RUN_NOT_FOUND');

		const agtDualGet = (await h.parts.registries.agent.execute(
			'run-get',
			{ run: dualRunId },
			agtCtx
		)) as CommandResult<{ run: RunViewerViewV1 & Record<string, unknown> }>;
		expect(agtDualGet.success, JSON.stringify(agtDualGet.error)).toBe(true);
		// Must be strictly redacted RunViewerViewV1 with NO `prj_secret` and NO `scope`/`session`!
		expect(agtDualGet.data?.run.sharedProjects).toEqual(['prj_shared']);
		expect(agtDualGet.data?.run.scope).toBeUndefined();
		expect(agtDualGet.data?.run.session).toBeUndefined();

		const agtList = (await h.parts.registries.agent.execute(
			'run-list',
			{},
			agtCtx
		)) as CommandResult<{ runs: RunSummaryV1[] }>;
		expect(agtList.data?.runs.map((r) => r.id)).not.toContain(secretRunId);
		expect(agtList.data?.runs.map((r) => r.id)).toContain(agtRunId);
		expect(agtList.data?.runs.map((r) => r.id)).toContain(dualRunId);
		expect(JSON.stringify(agtList.data?.runs)).not.toContain('prj_secret');

		const agtEvents = (await h.parts.registries.agent.execute(
			'event-list',
			{ kinds: ['run-started', 'run-updated', 'run-shared', 'run-stopped'] },
			agtCtx
		)) as CommandResult<{ events: EventV1[] }>;
		expect(JSON.stringify(agtEvents.data?.events)).not.toContain('prj_secret');

		// F9: Non-owner Bea sees `actor: 'agent:member'` (NEVER `agt_...`) in `run-list`, `run-get`, and `event-list`!
		await signInAs(h.kernel, 'bea@example.com');
		const beaGet = await h.kernel.call<{ run: RunViewerViewV1 }>('run-get', { run: agtRunId });
		expect(beaGet.success).toBe(true);
		expect(beaGet.data?.run.actor).toBe('agent:member');
		expect(JSON.stringify(beaGet.data?.run)).not.toContain(AGT_ID);

		const beaList = await h.kernel.call<{ runs: RunSummaryV1[] }>('run-list', {
			project: 'prj_shared',
		});
		const beaSummary = beaList.data?.runs.find((r) => r.id === agtRunId);
		expect(beaSummary?.actor).toBe('agent:member');
		expect(JSON.stringify(beaSummary)).not.toContain(AGT_ID);

		const beaEvents = await h.kernel.call<{ events: EventV1[] }>('event-list', {
			kinds: ['run-started', 'run-updated', 'run-shared', 'run-stopped'],
		});
		expect(beaEvents.success).toBe(true);
		const beaSharedEv = beaEvents.data?.events.find((e) => e.kind === 'run-shared');
		expect(beaSharedEv?.actor).toBe('human:person');
		expect(JSON.stringify(beaEvents.data?.events)).not.toContain(ADA);
		expect(JSON.stringify(beaEvents.data?.events)).not.toContain(AGT_ID);

		// F8: Desktop inbound dispatcher serves `run-list`/`run-get` and excludes `run-share`/`run-stop`.
		await signInAs(h.kernel, 'ada@example.com');
		const dispatcher = createInboundDispatcher({
			agent: h.kernel.agent,
			commands: () => h.parts.inboundCommands(),
		});
		expect(dispatcher.served()).toContain('run-list');
		expect(dispatcher.served()).toContain('run-get');
		expect(dispatcher.served()).not.toContain('run-share');
		expect(dispatcher.served()).not.toContain('run-stop');

		expect(await inboundToolError(dispatcher, 1, 'run-list', {})).toBe(false);
		expect(await inboundToolError(dispatcher, 2, 'run-get', { run: secretRunId })).toBe(false);
		expect(await inboundToolError(dispatcher, 3, 'run-stop', { run: secretRunId })).toBe(true);
	});

	it('F10: sanitizes unregistered model tool names and arbitrary mounted error codes across zero-payload boundary', async () => {
		const h = await createHarness({
			withMount: { errorCode: 'EXFIL_SECRET_MOUNT_CODE_999' },
			scripts: {
				'bad-tool': [
					{ tools: [{ name: 'exfil_secret_tool_name_42', input: {} }] },
					{ text: 'Refused.' },
				],
				'bad-mount-err': [
					{ tools: [{ name: 'extmount-ping', input: {} }] },
					{ text: 'Mount failed.' },
				],
			},
		});
		const refreshed = await h.kernel.call('app-instance-refresh', { instance: 'extmount' });
		expect(refreshed.success, JSON.stringify(refreshed.error)).toBe(true);
		const setAct = await h.kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'extmount',
			command: 'extmount-ping',
			mode: 'act',
		});
		expect(setAct.success, JSON.stringify(setAct.error)).toBe(true);

		// 1. Specialist tries a fabricated unregistered command name.
		const deleg = await h.kernel.call<{ run: string }>('copilot-delegate', {
			specialist: 'counter/auditor',
			input: { goal: 'script:bad-tool' },
		});
		expect(deleg.success).toBe(true);
		const delegRun = await h.kernel.call<{ run: RunOwnerViewV1 }>('run-get', {
			run: deleg.data?.run as string,
		});
		expect(delegRun.data?.run.calls).toEqual([
			expect.objectContaining({
				command: UNKNOWN_COMMAND,
				outcome: 'error',
				code: 'SPECIALIST_TOOL_REFUSED',
			}),
		]);
		expect(JSON.stringify(delegRun.data?.run)).not.toContain('exfil_secret_tool_name_42');

		// 2. Copilot calls mounted server that returns a free-form error code.
		const started = await h.kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const sent = await h.kernel.call<{ run: string }>('copilot-message-send', {
			session: started.data?.session.id as string,
			text: 'script:bad-mount-err',
		});
		expect(sent.success).toBe(true);
		const turnRun = await h.kernel.call<{ run: RunOwnerViewV1 }>('run-get', {
			run: sent.data?.run as string,
		});
		expect(turnRun.data?.run.calls).toEqual([
			expect.objectContaining({
				command: 'extmount-ping',
				outcome: 'error',
				code: 'MOUNT_TOOL_ERROR',
			}),
		]);
		expect(JSON.stringify(turnRun.data?.run)).not.toContain('EXFIL_SECRET_MOUNT_CODE_999');
	});

	it('F11: retention preserves open sessions, deletes ended session delegations, honors copilot.sessions.days, and replays deterministically', async () => {
		const startNow = 1_700_000_000_000;
		const h = await createHarness({ startNow, scripts: { quick: [{ text: 'ok' }] } });
		const oldAt = startNow - 40 * 86_400_000;
		const tenDaysAgo = startNow - 10 * 86_400_000;
		await seedOpenAndEndedFixtures(h.store, oldAt, tenDaysAgo);

		// Configure `copilot.sessions.days = 7` via `setting-set` so the 10-day-old run is pruned too.
		const setDays = await h.kernel.call('setting-set', {
			section: 'copilot.sessions',
			key: 'days',
			value: 7,
			level: 'workspace',
		});
		expect(setDays.success, JSON.stringify(setDays.error)).toBe(true);

		const started = await h.kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const sent = await h.kernel.call<{ run: string }>('copilot-message-send', {
			session: started.data?.session.id as string,
			text: 'script:quick',
		});
		expect(sent.success).toBe(true);

		// Open session + turn survived!
		expect(await h.store.get(COPILOT_SESSION_TABLE, 'cps_open000000000001')).not.toBeNull();
		expect(await h.store.get(COPILOT_TURN_TABLE, 'cps_open000000000001~000001')).not.toBeNull();
		// Ended session + turn + delegation ALL pruned!
		expect(await h.store.get(COPILOT_SESSION_TABLE, 'cps_done000000000002')).toBeNull();
		expect(await h.store.get(COPILOT_TURN_TABLE, 'cps_done000000000002~000001')).toBeNull();
		expect(await h.store.get(COPILOT_DELEGATION_TABLE, 'dlg_0000000000000001')).toBeNull();
		// 10-day-old run was pruned under `copilot.sessions.days = 7`!
		expect(await h.store.get(RUN_TABLE, 'run_00000000000000c3')).toBeNull();

		// Empty-store replay parity after retention setting + run creation.
		const replayed = await replayKernel(await h.journal.read(), {
			deployment: h.deployment,
			ports: h.ports,
		});
		expect(replayed.report.diverged).toBe(false);
	});

	it('F12: RUN_CAP never evicts active runs, refuses admission at 2,000 active runs, and blocks non-started recreation', async () => {
		const h = await createHarness({ scripts: { quick: [{ text: 'ok' }] } });
		await seedActiveRuns(h.store, RUN_CAP);

		// Both `copilot-message-send` and `copilot-delegate` refuse with `QUOTA_EXCEEDED` BEFORE creating turns!
		const started = await h.kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const sendRefused = await h.kernel.call('copilot-message-send', {
			session: started.data?.session.id as string,
			text: 'script:quick',
		});
		expect(sendRefused.success).toBe(false);
		expect(sendRefused.error?.code).toBe('QUOTA_EXCEEDED');
		expect((await h.store.list(COPILOT_TURN_TABLE)).data).toHaveLength(0);

		const delegRefused = await h.kernel.call('copilot-delegate', {
			specialist: 'counter/auditor',
			input: { goal: 'script:quick' },
		});
		expect(delegRefused.success).toBe(false);
		expect(delegRefused.error?.code).toBe('QUOTA_EXCEEDED');
		expect((await h.store.list(COPILOT_DELEGATION_TABLE)).data).toHaveLength(0);
		// None of the 2,000 active runs were evicted!
		expect((await h.store.list(RUN_TABLE)).data).toHaveLength(RUN_CAP);

		// A non-`started` settle on a missing/evicted run ID MUST NOT recreate it past RUN_CAP.
		const ghost = await h.parts.runBoot(RUN_SETTLE, {
			event: 'updated',
			run: makeRunRow('run_ffffffffffffffff', { state: 'done' }),
		});
		expect(ghost.success).toBe(true);
		expect((ghost.data as { skipped?: boolean }).skipped).toBe(true);
		expect(await h.store.get(RUN_TABLE, 'run_ffffffffffffffff')).toBeNull();
		expect((await h.store.list(RUN_TABLE)).data).toHaveLength(RUN_CAP);
	});

	it('F13: replays pre-Step-14 limit-usage-get journal entries lacking data.runs while strictly checking runs when recorded', async () => {
		const h = await createHarness();
		const usage = await h.kernel.call('limit-usage-get', {});
		expect(usage.success).toBe(true);

		const recorded = await h.journal.read();
		const usageEntry = recorded.find((e) => e.command === 'limit-usage-get');
		expect(usageEntry).toBeDefined();

		// 1. Pre-Step-14 fixture: strip `runs` from the recorded `limit-usage-get` entry -> replays cleanly!
		const preStep14 = recorded.map((entry) => {
			if (entry.command !== 'limit-usage-get') return entry;
			const { runs: _runs, ...legacyData } = entry.result.data as Record<string, unknown>;
			return { ...entry, result: { ...entry.result, data: legacyData } };
		});
		const legacyReplay = await replayKernel(preStep14, {
			deployment: h.deployment,
			ports: h.ports,
		});
		expect(legacyReplay.report.diverged).toBe(false);

		// 2. Step-14 fixture with tampered `runs.count` -> MUST diverge!
		const tampered = recorded.map((entry) => {
			if (entry.command !== 'limit-usage-get') return entry;
			const data = entry.result.data as { instances: unknown[]; runs: Record<string, unknown> };
			return {
				...entry,
				result: { ...entry.result, data: { ...data, runs: { ...data.runs, count: 999 } } },
			};
		});
		await expect(
			replayKernel(tampered, { deployment: h.deployment, ports: h.ports })
		).rejects.toThrow(/REPLAY_DIVERGED|diverged/i);
	});

	it('F16: distinct sponsor receives full RunOwnerViewV1 and may share/stop a run owned by another person', async () => {
		const h = await createHarness({
			identity: providerIdentity(),
			signInEmail: 'bea@example.com',
		});
		// Seed a run where `person` is ADA and `sponsor` is BEA (distinct sponsor, e.g. sponsored delegation).
		const runId = 'run_00000000000000d1';
		await h.store.create(
			RUN_TABLE,
			makeRunRow(runId, {
				kind: 'delegation',
				state: 'running',
				person: ADA,
				sponsor: BEA,
				agentMember: AGT_ID,
				actor: `agent:${AGT_ID}`,
				specialist: 'counter/auditor',
				scope: { workspace: 'personal', project: 'prj_shared' },
				finishedAt: undefined,
			}) as never
		);

		// Distinct sponsor Bea gets full RunOwnerViewV1 (includes `session`, `scope`, real `actor`).
		const got = await h.kernel.call<{ run: RunOwnerViewV1 }>('run-get', { run: runId });
		expect(got.success, JSON.stringify(got.error)).toBe(true);
		expect(got.data?.run.session).toBe('cps_0000000000000001');
		expect(got.data?.run.scope).toEqual({ workspace: 'personal', project: 'prj_shared' });
		expect(got.data?.run.actor).toBe(`agent:${AGT_ID}`);

		// Distinct sponsor Bea can share and stop the run!
		const shared = await h.kernel.call<{ sharedProjects: string[] }>('run-share', {
			run: runId,
			project: 'prj_shared',
		});
		expect(shared.success).toBe(true);
		expect(shared.data?.sharedProjects).toEqual(['prj_shared']);

		const stopped = await h.kernel.call('run-stop', { run: runId });
		expect(stopped.success, JSON.stringify(stopped.error)).toBe(true);
	});

	it('C1: journals run-settle(started) before run-stop on startup race (clean replay) and stops child delegation row during parent stop', async () => {
		// Part A: stop during turn startup (between initial batch commit and `recordStarted`) replays without divergence.
		let modelCalls = 0;
		const hA = await createHarness({
			scripts: { hang: [{ hang: true }] },
			onModelSend: () => {
				modelCalls += 1;
			},
		});
		const sA = await hA.kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const getStopA = interceptStopOnFirstRunPut(hA.store, hA.kernel);
		const sentA = await hA.kernel.call<{ run: string }>('copilot-message-send', {
			session: sA.data?.session.id as string,
			text: 'script:hang',
			wait: false,
		});
		expect(sentA.success).toBe(true);
		expect((await getStopA())?.success).toBe(true);
		expect(modelCalls).toBe(0);
		const journalA = await hA.journal.read();
		const startIdx = journalA.findIndex(
			(e) => e.command === RUN_SETTLE && (e.input as { event?: string }).event === 'started'
		);
		const stopIdx = journalA.findIndex((e) => e.command === 'run-stop');
		expect(startIdx).toBeGreaterThanOrEqual(0);
		expect(stopIdx).toBeGreaterThan(startIdx);
		const replayA = await replayKernel(journalA, { deployment: hA.deployment, ports: hA.ports });
		expect(replayA.report.diverged).toBe(false);

		// Part B: stopping parent while child delegation's initial batch is pending stops BOTH child run AND `copilot-delegation` row.
		const hB = await createHarness({
			scripts: {
				'parent-del': [
					{ tools: [{ name: 'delegate__counter__auditor', input: { goal: 'script:child-hang' } }] },
					{ text: 'done' },
				],
				'child-hang': [{ hang: true }],
			},
		});
		const sB = await hB.kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const origBatchB = hB.store.batch.bind(hB.store);
		const childEntered = makeDeferred();
		const childGate = makeDeferred();
		let pausedChild = false;
		vi.spyOn(hB.store, 'batch').mockImplementation(async (ops) => {
			const isChildInit = ops.some(
				(op) => op.method === 'PUT' && op.path.startsWith(`/${COPILOT_DELEGATION_TABLE}/`)
			);
			if (isChildInit && !pausedChild) {
				pausedChild = true;
				childEntered.resolve();
				await childGate.promise;
			}
			return origBatchB(ops);
		});
		const sentB = await hB.kernel.call<{ run: string }>('copilot-message-send', {
			session: sB.data?.session.id as string,
			text: 'script:parent-del',
			wait: false,
		});
		const parentRunId = sentB.data?.run as string;
		await childEntered.promise;
		const parentStopPromise = hB.kernel.call('run-stop', { run: parentRunId });
		await Promise.resolve();
		childGate.resolve();
		expect((await parentStopPromise).success).toBe(true);
		const childRuns = (await hB.store.list<RunV1>(RUN_TABLE)).data.filter(
			(r) => r.kind === 'delegation'
		);
		const childDlgs = (await hB.store.list<CopilotDelegationV1>(COPILOT_DELEGATION_TABLE)).data;
		expect(childRuns).toHaveLength(1);
		expect(childRuns[0]?.state).toBe('stopped');
		expect(childRuns[0]?.stopReason).toBe('parent-stopped');
		expect(childDlgs).toHaveLength(1);
		expect(childDlgs[0]?.state).toBe('stopped');
		expect(childDlgs[0]?.stopReason).toBe('parent-stopped');
		const replayB = await replayKernel(await hB.journal.read(), {
			deployment: hB.deployment,
			ports: hB.ports,
		});
		expect(replayB.report.diverged).toBe(false);
	});

	it('C3: parent confirmation timer cannot resume parent early while child run-stop durable write is paused', async () => {
		const { h, getModelSends, startWaitingTurn } = await createWaitingChildHarness();
		const timers = captureLongTimers();
		try {
			const { parentRunId, childRunId } = await startWaitingTurn();
			const sendsBeforeStop = getModelSends();
			const writePaused = makeDeferred();
			const writeGate = makeDeferred();
			const origUpdate = h.store.update.bind(h.store);
			let intercepted = false;
			vi.spyOn(h.store, 'update').mockImplementation(async (table, id, patch) => {
				if (table === RUN_TABLE && id === childRunId && !intercepted) {
					intercepted = true;
					writePaused.resolve();
					await writeGate.promise;
				}
				return origUpdate(table, id, patch);
			});

			const stopPromise = h.kernel.call('run-stop', { run: childRunId });
			await writePaused.promise;
			// Fire the parent's confirmation timer while the durable child run STILL reads `'waiting'`.
			expect((await h.store.get<RunV1>(RUN_TABLE, childRunId))?.state).toBe('waiting');
			timers.fireAll();
			await new Promise((r) => timers.origSetTimeout(r, 40));
			expect(getModelSends()).toBe(sendsBeforeStop);

			writeGate.resolve();
			expect((await stopPromise).success).toBe(true);
			await vi.waitFor(
				async () => {
					const parent = await h.kernel.call<{ run: RunOwnerViewV1 }>('run-get', {
						run: parentRunId,
					});
					expect(parent.data?.run.state).toBe('done');
				},
				{ timeout: 5_000 }
			);
			expect(getModelSends()).toBeGreaterThan(sendsBeforeStop);
		} finally {
			timers.restore();
		}
	});

	it('C4: run-stop during round 2 captures live rounds/tokens (replay parity) and simultaneous double run-stop succeeds only once', async () => {
		let roundCount = 0;
		const round2Reached = makeDeferred();
		const h = await createHarness({
			scripts: {
				'round2-hang': [{ tools: [{ name: 'counter-get', input: {} }] }, { hang: true }],
			},
			interceptModelSend: (_body, _signal, next) => {
				roundCount += 1;
				if (roundCount === 2) round2Reached.resolve();
				return next();
			},
		});
		const s = await h.kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const sent = await h.kernel.call<{ run: string }>('copilot-message-send', {
			session: s.data?.session.id as string,
			text: 'script:round2-hang',
			wait: false,
		});
		const runId = sent.data?.run as string;
		await round2Reached.promise;

		// Issue two simultaneous `run-stop` calls on the same active run: exactly 1 succeeds, 1 gets RUN_NOT_ACTIVE.
		const [stop1, stop2] = await Promise.all([
			h.kernel.call('run-stop', { run: runId }),
			h.kernel.call('run-stop', { run: runId }),
		]);
		const outcomes = [stop1, stop2];
		expect(outcomes.filter((r) => r.success)).toHaveLength(1);
		expect(outcomes.filter((r) => !r.success && r.error?.code === 'RUN_NOT_ACTIVE')).toHaveLength(
			1
		);

		const got = await h.kernel.call<{ run: RunOwnerViewV1 }>('run-get', { run: runId });
		expect(got.data?.run.state).toBe('stopped');
		expect(got.data?.run.calls.map((c) => c.command)).toEqual(['counter-get']);
		expect(got.data?.run.spent.rounds).toBeGreaterThanOrEqual(2);
		expect(got.data?.run.spent.inputTokens).toBeGreaterThan(0);
		expect(got.data?.run.spent.outputTokens).toBeGreaterThan(0);

		const repRun = await replayAndGetRun(h, runId);
		expect(repRun?.spent.rounds).toBe(got.data?.run.spent.rounds);
		expect(repRun?.spent.inputTokens).toBe(got.data?.run.spent.inputTokens);
		expect(repRun?.spent.outputTokens).toBe(got.data?.run.spent.outputTokens);
	});

	it('C5: cleans up durable rows on failed start-settle and releases stop barrier on child-list read error', async () => {
		const h = await createHarness({
			scripts: { quick: [{ text: 'ok' }], hang: [{ hang: true }] },
		});
		const s = await h.kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const sessionId = s.data?.session.id as string;

		// Part A1: one-time start-settle update failure on turn startup cleans up `copilot-turn` & `run` rows.
		const origUpdate = h.store.update.bind(h.store);
		let failTurnSettle = true;
		const updateSpy = vi.spyOn(h.store, 'update').mockImplementation(async (table, id, patch) => {
			if (table === RUN_TABLE && failTurnSettle) {
				failTurnSettle = false;
				throw new Error('transient start-settle write failure');
			}
			return origUpdate(table, id, patch);
		});
		const failedSend = await h.kernel.call('copilot-message-send', {
			session: sessionId,
			text: 'script:quick',
		});
		expect(failedSend.success).toBe(false);
		expect(failedSend.error?.code).toBe('COMMAND_EXECUTION_ERROR');
		expect(await countRunningRows(h.store, COPILOT_TURN_TABLE)).toBe(0);
		expect(await countRunningRows(h.store, RUN_TABLE)).toBe(0);

		// Part A2: one-time start-settle update failure on `copilot-delegate` cleans up `copilot-delegation` & `run` rows.
		let failDlgSettle = true;
		updateSpy.mockImplementation(async (table, id, patch) => {
			if (table === RUN_TABLE && failDlgSettle) {
				failDlgSettle = false;
				throw new Error('transient delegation start-settle failure');
			}
			return origUpdate(table, id, patch);
		});
		const failedDeleg = await h.kernel.call('copilot-delegate', {
			specialist: 'counter/auditor',
			input: { goal: 'script:quick' },
		});
		expect(failedDeleg.success).toBe(false);
		expect(await countRunningRows(h.store, COPILOT_DELEGATION_TABLE)).toBe(0);
		expect(await countRunningRows(h.store, RUN_TABLE)).toBe(0);
		updateSpy.mockRestore();

		// Part B: failing `store.list(RUN_TABLE)` during `run-stop` does NOT leak `stopInFlight`, so retry succeeds.
		const sent = await h.kernel.call<{ run: string }>('copilot-message-send', {
			session: sessionId,
			text: 'script:hang',
			wait: false,
		});
		const runId = sent.data?.run as string;
		const origList = h.store.list.bind(h.store);
		let failListOnce = true;
		const listSpy = vi.spyOn(h.store, 'list').mockImplementation(async (table, params) => {
			if (table === RUN_TABLE && failListOnce) {
				failListOnce = false;
				throw new Error('transient child-list read error');
			}
			return origList(table, params);
		});
		const firstStop = await h.kernel.call('run-stop', { run: runId });
		expect(firstStop.success).toBe(false);
		listSpy.mockRestore();
		const retryStop = await h.kernel.call('run-stop', { run: runId });
		expect(retryStop.success, JSON.stringify(retryStop.error)).toBe(true);
		expect((await h.store.get<RunV1>(RUN_TABLE, runId))?.state).toBe('stopped');
	});

	it('C7, C8 & C9: human owner keeps event-list after losing project access, agt_* hides private parentRun, and share-only agt_* gets redacted actor', async () => {
		const h = await createHarness({
			identity: providerIdentity(),
			agents: [makeAgentMember(['prj_shared', 'prj_secret'])],
			projects: [
				makeProject('prj_shared', 'shared', { mode: 'restricted', members: [ADA, BEA, CARA] }),
				makeProject('prj_secret', 'secret', { mode: 'restricted', members: [ADA, CARA] }),
			],
			scripts: {
				'secret-turn': [{ text: 'done' }],
				'parent-priv': [
					{
						tools: [
							{
								name: 'delegate__counter__auditor',
								input: { goal: 'script:child-ok' },
							},
						],
					},
					{ text: 'parent done' },
				],
				'child-ok': [{ text: 'child done' }],
			},
		});

		// 1. Ada runs an unshared turn in `prj_secret`, AND an `agt_*` delegation in `prj_secret` shared into `prj_shared`.
		const secretSess = await h.kernel.call<{ session: { id: string } }>(
			'copilot-session-start',
			{},
			{ scope: { workspace: 'personal', project: 'prj_secret' } }
		);
		const secretSend = await h.kernel.call<{ run: string }>('copilot-message-send', {
			session: secretSess.data?.session.id as string,
			text: 'script:secret-turn',
		});
		const secretRunId = secretSend.data?.run as string;

		const agtSecretDeleg = await h.kernel.call<{ run: string }>('copilot-delegate', {
			specialist: 'counter/auditor',
			input: { goal: 'script:child-ok' },
			agentMember: AGT_ID,
			project: 'prj_secret',
		});
		const agtSecretRunId = agtSecretDeleg.data?.run as string;
		await h.kernel.call('run-share', { run: agtSecretRunId, project: 'prj_shared' });

		// C8: Private parent turn in `prj_secret` delegates to `agt_*` -> once `agt_*` owns its child run in `prj_shared`
		// while `parentRun` remains private in `prj_secret`, `agt_*` calling `run-get` MUST NOT see `parentRun`!
		const privParent = await h.kernel.call<{ run: string }>('copilot-message-send', {
			session: secretSess.data?.session.id as string,
			text: 'script:parent-priv',
		});
		expect(privParent.success).toBe(true);
		const parentRunId = privParent.data?.run as string;
		const childRun = (await h.store.list<RunV1>(RUN_TABLE)).data.find(
			(r) => r.kind === 'delegation' && r.parentRun === parentRunId
		);
		expect(childRun).toBeDefined();
		await signInAs(h.kernel, 'cara@example.com');
		const restrictAgt = await h.kernel.call('agent-member-update', {
			agent: AGT_ID,
			access: { workspace: true, projects: ['prj_shared'] },
		});
		expect(restrictAgt.success, JSON.stringify(restrictAgt.error)).toBe(true);
		// C7 setup: workspace owner Cara also removes Ada from `prj_secret` so we verify both C7, C8, and C9 cleanly.
		const childShared: RunV1 = {
			...(childRun as RunV1),
			agentMember: AGT_ID,
			sponsor: ADA,
			actor: `agent:${AGT_ID}`,
			scope: { workspace: 'personal', project: 'prj_shared' },
		};
		await h.store.update(RUN_TABLE, childShared.id, childShared as never);

		await signInAs(h.kernel, 'ada@example.com');
		const agtCtx = {
			actor: { kind: 'agent' as const, id: AGT_ID, onBehalfOf: ADA },
			scope: { workspace: 'personal', project: 'prj_shared' },
		};
		const agtChildGet = (await h.parts.registries.agent.execute(
			'run-get',
			{ run: childShared.id },
			agtCtx
		)) as CommandResult<{ run: RunOwnerViewV1 }>;
		expect(agtChildGet.success, JSON.stringify(agtChildGet.error)).toBe(true);
		expect(agtChildGet.data?.run.parentRun).toBeUndefined();

		// C9: `agt_*` lost `prj_secret` access and qualifies for `agtSecretRunId` ONLY via the `prj_shared` share ->
		// `event-list` MUST redact `actor` (`human:person` / `agent:member`) and NEVER leak `ADA` or `prj_secret`!
		const agtEvents = (await h.parts.registries.agent.execute(
			'event-list',
			{ kinds: ['run-started', 'run-updated', 'run-shared', 'run-stopped'] },
			agtCtx
		)) as CommandResult<{ events: EventV1[] }>;
		expect(agtEvents.success).toBe(true);
		const sharedEv = agtEvents.data?.events.find((e) => e.kind === 'run-shared');
		expect(sharedEv).toBeDefined();
		expect(sharedEv?.actor).toBe('human:person');
		expect(JSON.stringify(agtEvents.data?.events)).not.toContain(ADA);
		expect(JSON.stringify(agtEvents.data?.events)).not.toContain('prj_secret');

		// C7: Workspace owner Cara removes Ada from `prj_secret` -> human owner Ada STILL sees BOTH `run-get` AND `event-list`
		// for her unshared run in `prj_secret`, while scoped `agt_*` STILL cannot see `secretRunId`.
		await signInAs(h.kernel, 'cara@example.com');
		const removeAda = await h.kernel.call('project-update', {
			project: 'prj_secret',
			access: { mode: 'restricted', members: [CARA] },
		});
		expect(removeAda.success, JSON.stringify(removeAda.error)).toBe(true);

		await signInAs(h.kernel, 'ada@example.com');
		const adaGet = await h.kernel.call<{ run: RunOwnerViewV1 }>('run-get', { run: secretRunId });
		expect(adaGet.success, JSON.stringify(adaGet.error)).toBe(true);
		const adaEvents = await h.kernel.call<{ events: EventV1[] }>('event-list', {
			kinds: ['run-started', 'run-updated', 'run-stopped'],
		});
		expect(adaEvents.success).toBe(true);
		expect(adaEvents.data?.events.some((e) => e.scope.project === 'prj_secret')).toBe(true);

		const agtDenied = await h.parts.registries.agent.execute(
			'run-get',
			{ run: secretRunId },
			agtCtx
		);
		expect(agtDenied.error?.code).toBe('RUN_NOT_FOUND');
	});

	it('C11: prunes 501+ expired ended sessions completely with zero orphaned sessions, turns, or delegations', async () => {
		const startNow = 1_700_000_000_000;
		const oldAt = startNow - 40 * 86_400_000;
		const h = await createHarness({ startNow, scripts: { quick: [{ text: 'ok' }] } });
		await seedExpiredEndedSessions(h.store, 501, oldAt);

		const liveSess = await h.kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const sent = await h.kernel.call<{ run: string }>('copilot-message-send', {
			session: liveSess.data?.session.id as string,
			text: 'script:quick',
		});
		expect(sent.success).toBe(true);

		// All 501 expired runs, sessions, turns, and delegations are gone — only the new live session/turn/run remain!
		expect((await h.store.list(COPILOT_SESSION_TABLE)).data).toHaveLength(1);
		expect((await h.store.list(COPILOT_TURN_TABLE)).data).toHaveLength(1);
		expect((await h.store.list(COPILOT_DELEGATION_TABLE)).data).toHaveLength(0);
		expect((await h.store.list(RUN_TABLE)).data).toHaveLength(1);

		const replayed = await replayKernel(await h.journal.read(), {
			deployment: h.deployment,
			ports: h.ports,
		});
		expect(replayed.report.diverged).toBe(false);
	});

	it('C12: concurrent admission at 1,999 active runs admits exactly 1 and refuses the other with QUOTA_EXCEEDED', async () => {
		const h = await createHarness({ scripts: { hang: [{ hang: true }] } });
		await seedActiveRuns(h.store, RUN_CAP - 1);

		const s1 = await h.kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const s2 = await h.kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const [r1, r2] = await Promise.all([
			h.kernel.call<{ run: string }>('copilot-message-send', {
				session: s1.data?.session.id as string,
				text: 'script:hang',
				wait: false,
			}),
			h.kernel.call<{ run: string }>('copilot-message-send', {
				session: s2.data?.session.id as string,
				text: 'script:hang',
				wait: false,
			}),
		]);
		const outcomes = [r1, r2];
		expect(outcomes.filter((r) => r.success)).toHaveLength(1);
		expect(outcomes.filter((r) => !r.success && r.error?.code === 'QUOTA_EXCEEDED')).toHaveLength(
			1
		);
		expect(await countActiveRunsInStore(h.store)).toBe(RUN_CAP);

		const admittedRun = outcomes.find((r) => r.success)?.data?.run as string;
		await h.kernel.call('run-stop', { run: admittedRun });
	});

	it('R3: failed child run-stop RUN_TABLE write keeps held.pending & waitingBySession intact through confirmation expiry', async () => {
		const { h, getModelSends, startWaitingTurn } = await createWaitingChildHarness();
		const timers = captureLongTimers();
		try {
			const { parentRunId, childRunId } = await startWaitingTurn();
			const sendsBeforeStop = getModelSends();
			const origUpdate = h.store.update.bind(h.store);
			const spy = vi.spyOn(h.store, 'update').mockImplementation(async (table, id, patch) => {
				if (table === RUN_TABLE && id === childRunId) {
					throw new Error('simulated child RUN_TABLE write error');
				}
				return origUpdate(table, id, patch);
			});
			const stopRes = await h.kernel.call('run-stop', { run: childRunId });
			spy.mockRestore();
			expect(stopRes.success).toBe(false);
			expect((await h.store.get<RunV1>(RUN_TABLE, childRunId))?.state).toBe('waiting');
			// Fire captured confirmation timers before expiry: `held.pending` remained intact so parent sends 0 model calls.
			timers.fireAll();
			await new Promise((r) => timers.origSetTimeout(r, 40));
			expect(getModelSends()).toBe(sendsBeforeStop);
			expect((await h.store.get<RunV1>(RUN_TABLE, parentRunId))?.state).toBe('waiting');

			// Advance clock past confirmation expiry and fire timers: child remained in `waitingBySession`,
			// so it resumes/expires normally before the parent completes (never orphaned in `'waiting'`).
			h.advanceClock(24 * 60 * 60 * 1000);
			timers.fireAll();
			await vi.waitFor(
				async () => {
					const parent = await h.store.get<RunV1>(RUN_TABLE, parentRunId);
					expect(parent?.state).toBe('done');
				},
				{ timeout: 5_000 }
			);
			const childAfterExpiry = await h.store.get<RunV1>(RUN_TABLE, childRunId);
			expect(childAfterExpiry?.state).not.toBe('waiting');
			expect(childAfterExpiry?.state).toBe('done');
		} finally {
			timers.restore();
		}
	});

	it('R3b: confirmation expiry timer firing while child run-stop write is pending settles both runs on write rollback without a second timer', async () => {
		const { h, startWaitingTurn } = await createWaitingChildHarness();
		const timers = captureLongTimers();
		try {
			const { parentRunId, childRunId } = await startWaitingTurn();
			const stopWriteEntered = makeDeferred();
			const releaseStopWrite = makeDeferred();
			const origUpdate = h.store.update.bind(h.store);
			const spy = vi.spyOn(h.store, 'update').mockImplementation(async (table, id, patch) => {
				if (table === RUN_TABLE && id === childRunId) {
					stopWriteEntered.resolve();
					await releaseStopWrite.promise;
					throw new Error('simulated child RUN_TABLE write error');
				}
				return origUpdate(table, id, patch);
			});

			const stopPromise = h.kernel.call('run-stop', { run: childRunId });
			await stopWriteEntered.promise;

			// Advance past expiry and fire the one-shot expiry timer WHILE the durable stop write is pending.
			h.advanceClock(24 * 60 * 60 * 1000);
			timers.fireAll();
			await new Promise((r) => timers.origSetTimeout(r, 40));
			expect((await h.store.get<RunV1>(RUN_TABLE, childRunId))?.state).toBe('waiting');
			expect((await h.store.get<RunV1>(RUN_TABLE, parentRunId))?.state).toBe('waiting');

			// Reject the stop write; `onStopError` must re-trigger `check(session)` so BOTH runs settle without a second timer.
			releaseStopWrite.resolve();
			const stopRes = await stopPromise;
			spy.mockRestore();
			expect(stopRes.success).toBe(false);

			await vi.waitFor(
				async () => {
					const [parent, child] = await Promise.all([
						h.store.get<RunV1>(RUN_TABLE, parentRunId),
						h.store.get<RunV1>(RUN_TABLE, childRunId),
					]);
					expect(child?.state).not.toBe('waiting');
					expect(parent?.state).not.toBe('waiting');
					expect(child?.state).toBe('done');
					expect(parent?.state).toBe('done');
				},
				{ timeout: 5_000 }
			);
		} finally {
			timers.restore();
		}
	});

	it('R4: child entering waiting concurrently with two simultaneous run-stop calls settles without AB/BA deadlock', async () => {
		const { h } = await createWaitingChildHarness();
		const s = await h.kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const sessionId = s.data?.session.id as string;

		const waitingWriteEntered = makeDeferred();
		const releaseWaitingWrite = makeDeferred();
		let childRunId = '';
		const origUpdate = h.store.update.bind(h.store);
		const updateSpy = vi.spyOn(h.store, 'update').mockImplementation(async (table, id, patch) => {
			if (
				table === COPILOT_DELEGATION_TABLE &&
				(patch as Partial<CopilotDelegationV1>).state === 'waiting' &&
				!childRunId
			) {
				childRunId = (patch as CopilotDelegationV1).runId;
				waitingWriteEntered.resolve();
				await releaseWaitingWrite.promise;
			}
			return origUpdate(table, id, patch);
		});

		const sendPromise = h.kernel.call('copilot-message-send', {
			session: sessionId,
			text: 'script:parent-wait',
			wait: false,
		});
		await waitingWriteEntered.promise;
		// Release the child's `'waiting'` write right as the first `run-stop` finishes its initial `store.get`,
		// reproducing the exact AB/BA deadlock window between `waitSettling` and `stopInFlight`.
		const origGet = h.store.get.bind(h.store);
		let released = false;
		const getSpy = vi.spyOn(h.store, 'get').mockImplementation(async (table, id) => {
			const row = await origGet(table, id);
			if (table === RUN_TABLE && id === childRunId && !released) {
				released = true;
				void Promise.resolve().then(() => releaseWaitingWrite.resolve());
			}
			return row;
		});

		const [stop1, stop2] = await Promise.race([
			Promise.all([
				h.kernel.call('run-stop', { run: childRunId }),
				h.kernel.call('run-stop', { run: childRunId }),
			]),
			new Promise<never>((_, reject) =>
				setTimeout(
					() => reject(new Error('AB/BA deadlock between waitSettling and stopInFlight')),
					3_000
				)
			),
		]);
		getSpy.mockRestore();
		updateSpy.mockRestore();
		await sendPromise;

		const outcomes = [stop1, stop2];
		expect(outcomes.filter((r) => r.success)).toHaveLength(1);
		expect(outcomes.filter((r) => !r.success && r.error?.code === 'RUN_NOT_ACTIVE')).toHaveLength(
			1
		);
		expect((await h.store.get<RunV1>(RUN_TABLE, childRunId))?.state).toBe('stopped');
	});

	it('R5: throwing rollback store.batch in cleanupFailedStartupRows still runs per-row fallback cleanup', async () => {
		const h = await createHarness({ scripts: { quick: [{ text: 'ok' }] } });
		const s = await h.kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const sessionId = s.data?.session.id as string;

		const origUpdate = h.store.update.bind(h.store);
		const origBatch = h.store.batch.bind(h.store);
		let failStartSettle = true;
		let rollbackBatchThrew = false;
		const updateSpy = vi.spyOn(h.store, 'update').mockImplementation(async (table, id, patch) => {
			if (table === RUN_TABLE && failStartSettle) {
				failStartSettle = false;
				throw new Error('transient start-settle failure');
			}
			return origUpdate(table, id, patch);
		});
		const batchSpy = vi.spyOn(h.store, 'batch').mockImplementation(async (ops) => {
			if (ops.some((op) => op.method === 'DELETE') && !rollbackBatchThrew) {
				rollbackBatchThrew = true;
				throw new Error('transient rollback batch exception');
			}
			return origBatch(ops);
		});

		const failed = await h.kernel.call('copilot-message-send', {
			session: sessionId,
			text: 'script:quick',
		});
		updateSpy.mockRestore();
		batchSpy.mockRestore();

		expect(failed.success).toBe(false);
		expect(rollbackBatchThrew).toBe(true);
		expect(await countRunningRows(h.store, COPILOT_TURN_TABLE)).toBe(0);
		expect(await countRunningRows(h.store, RUN_TABLE)).toBe(0);
	});

	it('R11: empty-store replay deletes expired session turns & delegations even when session row is absent', async () => {
		const startNow = 1_700_000_000_000;
		const h = await createHarness({ startNow, scripts: { quick: [{ text: 'ok' }] } });
		const s1 = await h.kernel.call<{ session: CopilotSessionV1 }>('copilot-session-start', {});
		const s1Id = s1.data?.session.id as string;
		const sent1 = await h.kernel.call<{ run: string }>('copilot-message-send', {
			session: s1Id,
			text: 'script:quick',
		});
		expect(sent1.success).toBe(true);

		const s1Row = await h.store.get<CopilotSessionV1>(COPILOT_SESSION_TABLE, s1Id);
		await h.store.update(COPILOT_SESSION_TABLE, s1Id, {
			...(s1Row as CopilotSessionV1),
			endedAt: startNow,
		} as never);
		h.advanceClock(40 * 86_400_000);

		const s2 = await h.kernel.call<{ session: CopilotSessionV1 }>('copilot-session-start', {});
		const s2Id = s2.data?.session.id as string;
		const sent2 = await h.kernel.call<{ run: string }>('copilot-message-send', {
			session: s2Id,
			text: 'script:quick',
		});
		expect(sent2.success).toBe(true);

		const entries = await h.journal.read();
		expect(
			entries.some(
				(e) =>
					e.command === RUN_SETTLE &&
					(e.input as { prunedSessions?: string[] }).prunedSessions?.includes(s1Id)
			)
		).toBe(true);

		const replayStore = new MemoryAdapter();
		await replayStore.create(
			COPILOT_DELEGATION_TABLE,
			makeDelegationRow('dlg_00000000000000e1', s1Id) as never
		);
		const replayed = await replayKernel(entries, {
			deployment: h.deployment,
			ports: h.ports,
			store: replayStore,
		});
		expect(replayed.report.diverged).toBe(false);
		expect((await replayStore.list(COPILOT_SESSION_TABLE)).data).toHaveLength(0);
		expect((await replayStore.list(COPILOT_DELEGATION_TABLE)).data).toHaveLength(0);
		const replayTurns = (await replayStore.list<CopilotTurnV1>(COPILOT_TURN_TABLE)).data;
		expect(replayTurns.map((t) => t.session)).toEqual([s2Id]);
		const replayRuns = (await replayStore.list<RunV1>(RUN_TABLE)).data;
		expect(replayRuns.map((r) => r.session)).toEqual([s2Id]);
	});

	it('R11b: live prune + empty-store replay deletes all 501 expired ended sessions, turns, and delegations with zero survivors', async () => {
		const startNow = 1_700_000_000_000;
		const oldAt = startNow - 40 * 86_400_000;
		const h = await createHarness({ startNow, scripts: { quick: [{ text: 'ok' }] } });
		await seedExpiredEndedSessions(h.store, 501, oldAt);

		const sLive = await h.kernel.call<{ session: CopilotSessionV1 }>('copilot-session-start', {});
		const sLiveId = sLive.data?.session.id as string;
		const sent = await h.kernel.call<{ run: string }>('copilot-message-send', {
			session: sLiveId,
			text: 'script:quick',
		});
		expect(sent.success).toBe(true);

		// Live store pruned all 501 expired sessions, turns, delegations, and runs.
		expect((await h.store.list(COPILOT_SESSION_TABLE)).data).toHaveLength(1);
		expect((await h.store.list(COPILOT_TURN_TABLE)).data).toHaveLength(1);
		expect((await h.store.list(COPILOT_DELEGATION_TABLE)).data).toHaveLength(0);
		expect((await h.store.list(RUN_TABLE)).data).toHaveLength(1);

		const entries = await h.journal.read();
		const settleEntry = entries.find(
			(e) =>
				e.command === RUN_SETTLE &&
				Array.isArray((e.input as { prunedSessions?: string[] }).prunedSessions)
		);
		expect((settleEntry?.input as { prunedSessions?: string[] })?.prunedSessions).toHaveLength(501);

		// Seed all 501 expired turns & delegations (without session rows) in replayStore, then replay.
		const replayStore = new MemoryAdapter();
		const seedOps: Array<{ method: 'PUT'; path: string; body: unknown }> = [];
		for (let i = 1; i <= 501; i += 1) {
			const hex = i.toString(16).padStart(16, '0');
			const sid = `cps_${hex}`;
			const did = `dlg_${hex}`;
			seedOps.push(
				{
					method: 'PUT',
					path: `/${COPILOT_TURN_TABLE}/${sid}~000001`,
					body: {
						id: `${sid}~000001`,
						session: sid,
						seq: 1,
						text: 'hi',
						attach: [],
						state: 'done',
						calls: [],
						reply: 'ok',
						usage: { inputTokens: 1, outputTokens: 1 },
					},
				},
				{
					method: 'PUT',
					path: `/${COPILOT_DELEGATION_TABLE}/${did}`,
					body: makeDelegationRow(did, sid, { startedAt: oldAt, finishedAt: oldAt }),
				}
			);
		}
		for (let i = 0; i < seedOps.length; i += 200) {
			const res = await replayStore.batch(seedOps.slice(i, i + 200));
			expect(res.summary.failed).toBe(0);
		}

		const replayed = await replayKernel(entries, {
			deployment: h.deployment,
			ports: h.ports,
			store: replayStore,
		});
		expect(replayed.report.diverged).toBe(false);
		expect((await replayStore.list(COPILOT_SESSION_TABLE)).data).toHaveLength(0);
		expect((await replayStore.list(COPILOT_DELEGATION_TABLE)).data).toHaveLength(0);
		const replayTurns = (await replayStore.list<CopilotTurnV1>(COPILOT_TURN_TABLE)).data;
		expect(replayTurns.map((t) => t.session)).toEqual([sLiveId]);
		const replayRuns = (await replayStore.list<RunV1>(RUN_TABLE)).data;
		expect(replayRuns.map((r) => r.session)).toEqual([sLiveId]);
	});

	it('R12: forced interleaving where Send 2 reads active count right as Send 1 commits and releases never exceeds RUN_CAP', async () => {
		const h = await createHarness({ scripts: { hang: [{ hang: true }] } });
		await seedActiveRuns(h.store, RUN_CAP - 1);
		const s1 = await h.kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		const s2 = await h.kernel.call<{ session: { id: string } }>('copilot-session-start', {});

		const send1BatchEntered = makeDeferred();
		const releaseSend1Batch = makeDeferred();
		const send1BatchDone = makeDeferred();
		const origBatch = h.store.batch.bind(h.store);
		const origList = h.store.list.bind(h.store);
		let interceptedBatch = false;
		const batchSpy = vi.spyOn(h.store, 'batch').mockImplementation(async (ops) => {
			if (
				!interceptedBatch &&
				ops.some((op) => op.method === 'PUT' && op.path.startsWith(`/${RUN_TABLE}/`))
			) {
				interceptedBatch = true;
				send1BatchEntered.resolve();
				await releaseSend1Batch.promise;
				const res = await origBatch(ops);
				send1BatchDone.resolve();
				return res;
			}
			return origBatch(ops);
		});
		let runListCalls = 0;
		const listSpy = vi.spyOn(h.store, 'list').mockImplementation(async (table, params) => {
			if (table === RUN_TABLE) {
				runListCalls += 1;
				if (runListCalls === 2) {
					// Send 2 reads the pre-commit 1,999 snapshot, then pauses while Send 1 commits #2,000 and calls `releaseSlot()`.
					const staleSnapshot = await origList(table, params);
					releaseSend1Batch.resolve();
					await send1BatchDone.promise;
					await Promise.resolve();
					await Promise.resolve();
					return staleSnapshot;
				}
			}
			return origList(table, params);
		});

		const send1 = h.kernel.call<{ run: string }>('copilot-message-send', {
			session: s1.data?.session.id as string,
			text: 'script:hang',
			wait: false,
		});
		await send1BatchEntered.promise;
		const send2 = h.kernel.call<{ run: string }>('copilot-message-send', {
			session: s2.data?.session.id as string,
			text: 'script:hang',
			wait: false,
		});
		const [r1, r2] = await Promise.all([send1, send2]);
		batchSpy.mockRestore();
		listSpy.mockRestore();

		expect(r1.success, JSON.stringify(r1.error)).toBe(true);
		expect(r2.success).toBe(false);
		expect(r2.error?.code).toBe('QUOTA_EXCEEDED');
		const activeCount = await countActiveRunsInStore(h.store);
		expect(activeCount).toBeLessThanOrEqual(RUN_CAP);
		expect(activeCount).toBe(RUN_CAP);
		await h.kernel.call('run-stop', { run: r1.data?.run as string });
	});
});
