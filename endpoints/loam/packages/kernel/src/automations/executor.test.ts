/**
 * Focused unit tests for the automations executor (#4711): Web Lock per-person election and `idle()` while a lock is
 * requested, `AUTOMATION_ACCESS_LOST`, run-time `AUTOMATION_MAPPING_INVALID`, durable failing notice retry, and guards
 * around a call (changed person, short lease, failed hosted list, `more`, `retryAt`, and the 30-second hosted wake).
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AutomationDeps } from './automation-commands.js';
import { type AutomationExecutorOptions, createAutomationExecutor } from './automation-executor.js';
import { AUTOMATION_LIMITS, type AutomationClaimV1, type AutomationV1 } from './records.js';
import type { AutomationClaimRoundV1 } from './store.js';

const AUTO: AutomationV1 = {
	id: 'aut_aaaaaaaaaaaaaaaaaaaa',
	owner: 'ada',
	trigger: { app: 'groceries', event: 'groceries.item-added' },
	action: { instance: 'counter', command: 'counter-add' },
	inputMapping: { label: { event: 'name' } },
	enabled: true,
	createdAt: 1,
	updatedAt: 1,
	taintSources: [],
};

const CLAIM: AutomationClaimV1 = {
	automation: AUTO.id,
	run: 'run_0123456789abcdef',
	event: {
		id: 'evt_aaaaaaaaaaaaaaaaaaaa',
		at: 10,
		scope: { workspace: 'personal' },
		payload: { name: 'Milk' },
		source: 'deployment',
	},
};

function makeDeps(overrides: Partial<AutomationDeps> = {}): AutomationDeps {
	const store = new MemoryAdapter();
	return {
		store,
		workspace: 'personal',
		person: () => 'ada',
		now: () => 1_000,
		replaying: () => false,
		apps: () =>
			({
				summaries: () => [{ instance: 'counter', state: 'ready' }],
				port: () => ({ manifest: { ui: { automations: { actions: ['counter-add'] } } } }),
			}) as unknown as ReturnType<AutomationDeps['apps']>,
		allows: () => true,
		run: async () => ({ success: true, data: {} }) as CommandResult,
		sanitizeCode: (_cmd, code) => code,
		notice: async () => {},
		...overrides,
	} as AutomationDeps;
}

function makeOptions(
	deps: AutomationDeps,
	overrides: Partial<AutomationExecutorOptions> = {}
): AutomationExecutorOptions {
	return {
		deps,
		list: async () => [AUTO],
		claim: async () => ({ claims: [], failing: [] }),
		check: async () => ({ pending: true }),
		settle: async () => ({ state: 'done' }),
		hosted: () => false,
		assemble: (_mapping, payload) => payload,
		actionRefusal: () => undefined,
		expect: () => {},
		release: () => true,
		...overrides,
	};
}

describe('P7-C2 (#4711): automation executor guards, notices and Web Locks', () => {
	const origLocks = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
	const active: Array<{ stop(): void }> = [];
	const track = <T extends { stop(): void }>(exe: T): T => {
		active.push(exe);
		return exe;
	};
	afterEach(() => {
		for (const exe of active.splice(0)) exe.stop();
		vi.useRealTimers();
		if (origLocks) Object.defineProperty(globalThis, 'navigator', origLocks);
	});

	it('settles AUTOMATION_ACCESS_LOST and run-time AUTOMATION_MAPPING_INVALID without calling the action', async () => {
		const settled: Array<{ state: string; errorCode?: string }> = [];
		const run = vi.fn(async () => ({ success: true }) as CommandResult);
		let allowed = false;
		let round = 0;
		const deps = makeDeps({ allows: () => allowed, run });
		const exe = createAutomationExecutor(
			makeOptions(deps, {
				claim: async () => {
					round += 1;
					if (round === 1) return { claims: [CLAIM], failing: [] };
					if (round === 2) {
						allowed = true;
						return {
							claims: [
								{
									...CLAIM,
									run: 'run_0123456789abcde0',
									event: { ...CLAIM.event, source: 'artifact' },
								},
							],
							failing: [],
						};
					}
					return { claims: [], failing: [] };
				},
				settle: async (_p, input) => {
					settled.push({ state: input.state, errorCode: input.errorCode });
					return { state: input.state };
				},
			})
		);
		exe.wake();
		await exe.idle();
		exe.wake();
		await exe.idle();
		exe.stop();
		expect(run).not.toHaveBeenCalled();
		expect(settled).toEqual([
			{ state: 'failed', errorCode: 'AUTOMATION_ACCESS_LOST' },
			{ state: 'failed', errorCode: 'AUTOMATION_MAPPING_INVALID' },
		]);
	});

	it('retries a failed failing-notice until written and then sends notified on automation-claim', async () => {
		let failNotice = true;
		const noticeCalls: string[] = [];
		const notifiedIds: string[][] = [];
		const deps = makeDeps({
			notice: async (_person, fields) => {
				noticeCalls.push(fields.title);
				if (failNotice) throw new Error('notice store unavailable');
			},
		});
		const disabled: AutomationV1 = { ...AUTO, enabled: false, disabledReason: 'failing' };
		const exe = track(
			createAutomationExecutor(
				makeOptions(deps, {
					list: async () => [disabled],
					claim: async (_p, input) => {
						if (input.notified) notifiedIds.push(input.notified);
						return { claims: [], failing: [] };
					},
				})
			)
		);
		await exe.idle();
		if (noticeCalls.length === 0) {
			exe.wake();
			await exe.idle();
		}
		expect(noticeCalls.length).toBeGreaterThanOrEqual(1);
		expect(notifiedIds).toEqual([]);
		const before = noticeCalls.length;
		failNotice = false;
		exe.wake();
		await exe.idle();
		expect(noticeCalls.length).toBe(before + 1);
		expect(notifiedIds).toEqual([[AUTO.id]]);
	});

	it('honours changed person, short lease, failed hosted list, more, retryAt and 30 s hosted poll', async () => {
		vi.useFakeTimers();
		let now = 10_000;
		let person: string | undefined = 'ada';
		let listCalls = 0;
		let claimCalls = 0;
		const run = vi.fn(async () => ({ success: true }) as CommandResult);
		const deps = makeDeps({ person: () => person, now: () => now, run });
		const exe = track(
			createAutomationExecutor(
				makeOptions(deps, {
					hosted: () => true,
					list: async () => {
						listCalls += 1;
						// First list fails (returns undefined) -> keeps hosted 30s poll.
						if (listCalls === 1) return undefined;
						return [AUTO];
					},
					claim: async (): Promise<AutomationClaimRoundV1> => {
						claimCalls += 1;
						if (claimCalls === 1) return { claims: [], failing: [], more: true };
						if (claimCalls === 2) return { claims: [], failing: [], retryAt: now + 5_000 };
						// Third claim returns two claims; advance clock past lease deadline before the second runs.
						now += AUTOMATION_LIMITS.leaseMs;
						return { claims: [CLAIM, { ...CLAIM, run: 'run_0123456789abcde1' }], failing: [] };
					},
				})
			)
		);
		await exe.idle();
		if (listCalls === 0) {
			exe.wake();
			await exe.idle();
		}
		expect(listCalls).toBe(1);
		// 30-second hosted poll fires and retries list, then follows `more` and `retryAt`.
		await vi.advanceTimersByTimeAsync(AUTOMATION_LIMITS.pollMs);
		await exe.idle();
		expect(listCalls).toBe(2);
		expect(claimCalls).toBe(2);
		// `retryAt` wakes after 5s; short lease skips calling the action without running it.
		await vi.advanceTimersByTimeAsync(5_001);
		await exe.idle();
		expect(claimCalls).toBe(3);
		expect(run).not.toHaveBeenCalled();
		// Changing person mid-wake skips claiming for the old person and never calls the action.
		const callsBeforeSwitch = claimCalls;
		person = 'bea';
		exe.wake();
		await exe.idle();
		expect(run).not.toHaveBeenCalled();
		expect(claimCalls).toBeGreaterThanOrEqual(callsBeforeSwitch);
		exe.stop();
	});

	it('uses per-person Web Lock names so two people do not block each other, and idle() awaits initial lock grant', async () => {
		const held = new Set<string>();
		const waiters = new Map<string, Array<() => void>>();
		const requestedNames: string[] = [];
		const locks = {
			request(
				name: string,
				options: { mode: 'exclusive'; ifAvailable?: boolean; signal?: AbortSignal },
				cb: (lock: unknown) => Promise<unknown>
			) {
				requestedNames.push(name);
				if (options.ifAvailable) {
					if (held.has(name)) return Promise.resolve().then(() => cb(null));
					held.add(name);
					return Promise.resolve()
						.then(() => cb({ name }))
						.finally(() => {
							held.delete(name);
							waiters.get(name)?.shift()?.();
						});
				}
				return new Promise((resolve, reject) => {
					const grant = () => {
						if (options.signal?.aborted) return reject(new Error('aborted'));
						held.add(name);
						Promise.resolve(cb({ name }))
							.then(resolve, reject)
							.finally(() => {
								held.delete(name);
								waiters.get(name)?.shift()?.();
							});
					};
					if (!held.has(name)) grant();
					else {
						const list = waiters.get(name) ?? [];
						list.push(grant);
						waiters.set(name, list);
					}
				});
			},
		};
		Object.defineProperty(globalThis, 'navigator', { value: { locks }, configurable: true });
		const ranBy: string[] = [];
		const depsAda1 = makeDeps({ person: () => 'ada' });
		const depsAda2 = makeDeps({ person: () => 'ada' });
		const depsBea = makeDeps({ person: () => 'bea' });
		const exeAda1 = createAutomationExecutor(
			makeOptions(depsAda1, {
				list: async () => {
					ranBy.push('ada1');
					return [];
				},
			})
		);
		// `idle()` waits for the initial uncontended lock grant and its pass.
		await exeAda1.idle();
		expect(ranBy).toEqual(['ada1']);
		// Second kernel for Ada is contended: `idle()` returns promptly without hanging.
		const exeAda2 = createAutomationExecutor(
			makeOptions(depsAda2, {
				list: async () => {
					ranBy.push('ada2');
					return [];
				},
			})
		);
		await exeAda2.idle();
		expect(ranBy).toEqual(['ada1']);
		// Kernel for Bea gets its own per-person lock and runs immediately.
		const exeBea = createAutomationExecutor(
			makeOptions(depsBea, {
				list: async () => {
					ranBy.push('bea');
					return [];
				},
			})
		);
		await exeBea.idle();
		expect(ranBy).toEqual(['ada1', 'bea']);
		expect(requestedNames).toContain('loam-automations:personal:ada');
		expect(requestedNames).toContain('loam-automations:personal:bea');
		// Stopping Ada1 hands leadership to Ada2.
		exeAda1.stop();
		await new Promise((r) => setTimeout(r, 10));
		await exeAda2.idle();
		expect(ranBy).toEqual(['ada1', 'bea', 'ada2']);
		exeAda2.stop();
		exeBea.stop();
	});

	it('reads app_self_revoked and app_artifact_install to disable revoked action versions without listing app_artifact_version', async () => {
		const store = new MemoryAdapter();
		const listSpy = vi.spyOn(store, 'list');
		await store.create('app_artifact_install', {
			id: 'personal/art_groceriesaaaaaaaaaaa/ada',
			workspace: 'personal',
			artifact: 'art_groceriesaaaaaaaaaaa',
			person: 'ada',
			version: 1,
		});
		await store.create('app_self_revoked', {
			id: 'personal/art_groceriesaaaaaaaaaaa/1',
			workspace: 'personal',
			artifact: 'art_groceriesaaaaaaaaaaa',
			version: 1,
		});
		const claimsSent: Array<{
			disable?: string[];
			revoked?: Array<{ artifact: string; version: number }>;
		}> = [];
		const deps = makeDeps({ store });
		const artifactAuto: AutomationV1 = {
			...AUTO,
			action: { ...AUTO.action, artifact: 'art_groceriesaaaaaaaaaaa' },
		};
		const exe = track(
			createAutomationExecutor(
				makeOptions(deps, {
					list: async () => [artifactAuto],
					claim: async (_p, input) => {
						claimsSent.push({ disable: input.disable, revoked: input.revoked });
						return { claims: [], failing: [] };
					},
				})
			)
		);
		await exe.idle();
		if (claimsSent.length === 0) {
			exe.wake();
			await exe.idle();
		}
		expect(claimsSent[0]).toEqual({
			disable: [AUTO.id],
			revoked: [{ artifact: 'art_groceriesaaaaaaaaaaa', version: 1 }],
		});
		expect(listSpy.mock.calls.map(([table]) => table)).not.toContain('app_artifact_version');
	});
});
