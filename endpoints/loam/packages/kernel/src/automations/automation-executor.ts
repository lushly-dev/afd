/**
 * @fileoverview The automations' executor (phase 7 specification, 13.2's runs; D217, D231; step 16): one per profile,
 * workspace and person, elected with the Web Lock `loam-automations:<workspace>:<person>`, which claims the owner's
 * next events, calls each action as the agent `automation:<id>` for its owner and settles the run. The lock only saves
 * work: the claim's `createOnly` row is what stops an event running an automation twice, across tabs, browsers and
 * devices.
 *
 * Loaded by `automation-commands.ts` once the person holds an automation, never during a replay.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import type { RunCallSummaryV1 } from '@lushly-dev/loam-sdk';
import type { AutomationDeps } from './automation-commands.js';
import {
	AUTOMATION_LIMITS,
	type AutomationClaimInputV1,
	type AutomationClaimV1,
	type AutomationMappingV1,
	type AutomationSettledV1,
	type AutomationSettleInputV1,
	type AutomationV1,
} from './records.js';
import type { AutomationClaimRoundV1 } from './store.js';

/**
 * The builder's tables a claim reads revocation from (`builder/records.ts`: a self version's `revoked`, the team copy's,
 * and the revocations this browser knows), named here so this chunk imports nothing of the builder's.
 */
const SELF_VERSIONS = 'app_artifact_version';
const SELF_REVOKED = 'app_self_revoked';
const TEAM_VERSIONS = 'app_team_version';
const TEAM_REVOKED = 'app_team_revoked';
/** `builder/records.ts`'s install rows, keyed `<workspace>/<artifact>/<person>`, read whether or not a version loads. */
const INSTALLS = 'app_artifact_install';

export interface AutomationExecutorOptions {
	deps: AutomationDeps;
	/** Undefined when the list could not be read (the hosted lane's transport), so the poll keeps going. */
	list(person: string): Promise<AutomationV1[] | undefined>;
	claim(person: string, input: AutomationClaimInputV1): Promise<AutomationClaimRoundV1>;
	/** Whether a claim has anything to do, writing nothing; no `pending` from a server that cannot say (#5991). */
	check(
		person: string,
		input: AutomationClaimInputV1
	): Promise<{ pending: boolean | undefined; retryAt?: number }>;
	settle(person: string, input: AutomationSettleInputV1): Promise<AutomationSettledV1 | undefined>;
	hosted(): boolean;
	assemble(
		mapping: Record<string, AutomationMappingV1>,
		payload: Record<string, unknown>
	): Record<string, unknown>;
	actionRefusal(instance: string, command: string): string | undefined;
	/** Tell the gate whose call `actor` is and until when it may start; `release` once it has answered. */
	expect(actor: string, person: string, deadline: number): void;
	/** Whether the gate's last check let the call start, so its answer is the run's own. */
	release(actor: string): boolean;
}

interface LockManagerLike {
	request(
		name: string,
		options: { mode: 'exclusive'; signal?: AbortSignal; ifAvailable?: boolean },
		callback: (lock?: unknown) => Promise<unknown>
	): Promise<unknown>;
}

/** Most claim rounds one wake runs before it yields, so a stream of events never holds the page. */
const ROUNDS = 64;

/** A call's longest run, the handler's 30 seconds (13.2's lease is four of them): less lease left starts no call. */
const CALL_MS = AUTOMATION_LIMITS.leaseMs / 4;

/** The executor: woken by a publish, another tab's, the lock, boot and, on the hosted lane, a 30-second poll. */
export function createAutomationExecutor(options: AutomationExecutorOptions) {
	const { deps } = options;
	const channelName = `loam-automations:${deps.workspace}`;
	const lockName = (person: string) => `loam-automations:${deps.workspace}:${person}`;
	let executor = 'exe_';
	for (let i = 0; i < 16; i++) executor += Math.floor(Math.random() * 16).toString(16);
	let leader = false;
	let lockedPerson: string | undefined;
	let lockAbort: AbortController | undefined;
	let lockRelease: (() => void) | undefined;
	let lockCheck: Promise<void> | undefined;
	let halted = false;
	let pending = false;
	/**
	 * Whether the next round reads revocations though nothing waits, so an idle automation is turned off for one (#5991): at
	 * start, once told of one or shown again, and until each automation it found is off. A claim reads them either way.
	 */
	let unread = true;
	/** The person and automations of the last read, so one made since, or whose app has loaded since, is read for. */
	let readFor: string | undefined;
	/** The last pass's automations whose app this tab ran. */
	let ran: AutomationV1[] = [];
	/**
	 * Automations found to turn off while this tab ran their app, until the list shows each off: read for though the app
	 * has stopped since. One whose app had stopped before is left on: the person's other device may run a good version.
	 */
	let found: string[] = [];
	/** The read a shown tab makes at once, for `idle`. */
	let looking: Promise<void> | undefined;
	const ready = () =>
		deps
			.apps()
			.summaries()
			.filter((app) => app.state === 'ready')
			.map((app) => app.instance);
	let running: Promise<void> | undefined;
	let poll: ReturnType<typeof setTimeout> | undefined;

	let ended: () => void = () => {};
	const stopped = new Promise<void>((resolve) => {
		ended = resolve;
	});
	const channel =
		typeof BroadcastChannel === 'function' ? new BroadcastChannel(channelName) : undefined;
	if (channel) {
		channel.onmessage = (event) => wake(event.data === 'revoked');
		// Outside a page (Node), the channel never holds the process open.
		(channel as { unref?(): void }).unref?.();
	}

	// A tab shown again has every tab read revocations, so one whose message was lost is corrected then (#5991).
	const page = (globalThis as { document?: EventTarget & { visibilityState?: string } }).document;
	const shown = () => {
		if (page?.visibilityState !== 'visible') return;
		looking = look()
			.catch(() => {})
			.finally(() => {
				looking = undefined;
				if (!halted) announce(true);
			});
	};
	/** Read for what this tab runs now, from its own store alone: the refresh a shown tab makes stops a revoked app. */
	async function look(): Promise<void> {
		const person = lockedPerson;
		const running = ready();
		const here = ran.filter((each) => running.includes(each.action.instance));
		if (person === undefined || here.length === 0) return;
		const known = await revocation(person, here);
		if (known && person === lockedPerson) found = [...new Set([...found, ...known.disable])];
	}
	page?.addEventListener?.('visibilitychange', shown);

	// The election: per-person Web Lock (#4711), so two people in one profile never block each other.
	const locks = (globalThis as { navigator?: { locks?: LockManagerLike } }).navigator?.locks;
	function releaseLock(): void {
		lockAbort?.abort();
		lockAbort = undefined;
		lockRelease?.();
		lockRelease = undefined;
		leader = false;
		ran = [];
		found = [];
	}
	function ensureLock(person: string | undefined): void {
		if (halted || person === lockedPerson) return;
		releaseLock();
		lockedPerson = person;
		if (person === undefined) return;
		if (!locks) {
			leader = true;
			return;
		}
		const myAbort = typeof AbortController === 'function' ? new AbortController() : undefined;
		lockAbort = myAbort;
		let acquired = false;
		let doneProbe: () => void = () => {};
		const probe = new Promise<void>((resolve) => {
			doneProbe = resolve;
		});
		lockCheck = probe;
		void locks
			.request(lockName(person), { mode: 'exclusive', ifAvailable: true }, (lock) => {
				if (lock === null || halted || lockedPerson !== person) {
					doneProbe();
					return Promise.resolve();
				}
				acquired = true;
				leader = true;
				wake();
				doneProbe();
				return new Promise<void>((resolve) => {
					lockRelease = resolve;
				});
			})
			.then(() => {
				if (acquired || halted || lockedPerson !== person || myAbort?.signal.aborted) return;
				return locks.request(
					lockName(person),
					{ mode: 'exclusive', ...(myAbort ? { signal: myAbort.signal } : {}) },
					() => {
						if (halted || lockedPerson !== person) return Promise.resolve();
						leader = true;
						wake();
						return new Promise<void>((resolve) => {
							lockRelease = resolve;
						});
					}
				);
			})
			.catch(() => {
				doneProbe();
			});
	}
	ensureLock(deps.person());

	/** Tell the profile's other tabs that events were written here, or, here too, to read revocations again. */
	function announce(revoked?: boolean): void {
		if (revoked) wake(true);
		channel?.postMessage(revoked ? 'revoked' : 'published');
	}

	function wake(revoked?: boolean): void {
		if (halted) return;
		if (revoked) unread = true;
		ensureLock(deps.person());
		pending = true;
		running ??= loop().finally(() => {
			running = undefined;
			if (pending && !halted) wake();
		});
	}

	async function loop(): Promise<void> {
		while (pending && !halted) {
			pending = false;
			try {
				await pass();
			} catch (cause) {
				(globalThis as { reportError?: (error: unknown) => void }).reportError?.(cause);
			}
		}
	}

	/**
	 * The versions revoked here, and the owner's automations whose action's artifact the owner has installed at one
	 * (section 10), read from the install rows: the loaded instance may still run a version revoked since it loaded.
	 * Undefined when a read fails, so no round claims past a revocation it could not read.
	 */
	async function revocation(
		person: string,
		automations: readonly AutomationV1[]
	): Promise<
		{ revoked: Array<{ artifact: string; version: number }>; disable: string[] } | undefined
	> {
		try {
			return await revocationRead(person, automations);
		} catch {
			return undefined;
		}
	}

	async function revocationRead(
		person: string,
		automations: readonly AutomationV1[]
	): Promise<{ revoked: Array<{ artifact: string; version: number }>; disable: string[] }> {
		// #4711: avoid listing `app_artifact_version` (which carries files up to 2 MiB per draft); read the lightweight
		// revocation indices and only the installed versions' rows by key.
		const [teamVersions, teamRevoked, selfRevoked, installs] = await Promise.all([
			deps.store
				.list<{
					id: string;
					workspace?: string;
					artifact?: string;
					version?: number;
					revoked?: unknown;
				}>(TEAM_VERSIONS)
				.then((listed) => listed.data),
			deps.store.list<{ id: string }>(TEAM_REVOKED).then((listed) => listed.data),
			deps.store.list<{ id: string }>(SELF_REVOKED).then((listed) => listed.data),
			deps.store
				.list<{
					id: string;
					workspace?: string;
					artifact?: string;
					person?: string;
					version?: number;
				}>(INSTALLS)
				.then((listed) => listed.data),
		]);
		const rows: Array<{ artifact: string; version: number }> = [];
		for (const row of teamVersions) {
			if (
				row.workspace === deps.workspace &&
				row.revoked &&
				typeof row.artifact === 'string' &&
				typeof row.version === 'number'
			)
				rows.push({ artifact: row.artifact, version: row.version });
		}
		for (const row of [...teamRevoked, ...selfRevoked]) {
			const [workspace, artifact, version] = row.id.split('/');
			if (decodeURIComponent(workspace ?? '') === deps.workspace && artifact)
				rows.push({ artifact, version: Number(version) });
		}
		const keys = new Set(rows.map((row) => `${row.artifact}@${row.version}`));
		const installed = new Map<string, number>();
		for (const row of installs) {
			if (
				typeof row.version === 'number' &&
				typeof row.artifact === 'string' &&
				row.workspace === deps.workspace &&
				row.person === person
			)
				installed.set(row.artifact, row.version);
		}
		// Check each installed version's self row by key (handles revocations seeded directly in `app_artifact_version`).
		await Promise.all(
			[...installed.entries()].map(async ([artifact, version]) => {
				const key = `${artifact}@${version}`;
				if (keys.has(key)) return;
				const selfRow = await deps.store.get<{ workspace?: string; revoked?: unknown }>(
					SELF_VERSIONS,
					`${artifact}/v${version}`
				);
				if (selfRow?.workspace === deps.workspace && selfRow.revoked) {
					rows.push({ artifact, version });
					keys.add(key);
				}
			})
		);
		const disable: string[] = [];
		for (const automation of automations) {
			const artifact = automation.action.artifact;
			if (artifact === undefined) continue;
			const version = installed.get(artifact);
			if (version !== undefined && keys.has(`${artifact}@${version}`)) disable.push(automation.id);
		}
		const revoked = [
			...new Map(rows.map((row) => [`${row.artifact}@${row.version}`, row])).values(),
		];
		return { revoked, disable };
	}

	async function pass(): Promise<void> {
		if (deps.disposed?.()) return stop();
		const person = deps.person();
		ensureLock(person);
		if (!leader || deps.replaying() || person === undefined) return;
		const listed = await options.list(person);
		// A failed read keeps the hosted poll: only a read that lists none stops it.
		if (listed === undefined) return schedule(true);
		// #4711: retry any failing notice not yet written before checking whether any enabled automations remain.
		const unnotified = listed
			.filter((each) => each.disabledReason === 'failing' && !each.failingNotified)
			.map((each) => each.id);
		const retryNotice = unnotified.length > 0 && (await deliverFailingNotices(person, unnotified));
		const automations = listed.filter((each) => each.enabled);
		schedule(automations.length > 0, retryNotice ? deps.now() + CALL_MS : undefined);
		if (automations.length === 0) return;
		const loaded = new Set(ready());
		const here = automations.filter((each) => loaded.has(each.action.instance));
		const watched = automations.filter(
			({ id, action }) => loaded.has(action.instance) || found.includes(id)
		);
		ran = here;
		if (watched.length === 0) return;
		const byId = new Map(here.map((each) => [each.id, each]));
		const ids = [...byId.keys()];
		const reader = [person, ...watched.map((each) => each.id)].join();
		// With no channel, nothing tells this tab of another's revocation: it reads them each wake.
		let read = !channel || readFor !== reader;
		for (let round = 0; round < ROUNDS && !halted; round++) {
			if (!read && !unread) {
				if (ids.length === 0) return;
				const asked = await options.check(person, { executor, automations: [], check: ids });
				if (asked.retryAt !== undefined) schedule(true, asked.retryAt);
				// Only a plain no stops here: a server that does not know the question gets the claim it always had.
				if (asked.pending === false) return;
				// Told of a revocation, or an app stopped, while the server answered: a new pass lists and takes what runs again.
				const running = ready();
				if (unread || here.some((each) => !running.includes(each.action.instance))) {
					pending = true;
					return;
				}
			}
			// Cleared before the read, so a revocation told of during it is read for next.
			unread = false;
			// Read each round: a version revoked during a round's runs is read before the next claims (section 10).
			const known = await revocation(person, watched);
			// Claims nothing it cannot vouch for, and reads again soon on every lane.
			if (known === undefined) {
				unread = true;
				return schedule(true, deps.now() + CALL_MS);
			}
			// Told of one during the read, which may have missed it: that wake's pass lists and reads again before claiming.
			if (unread) return;
			readFor = reader;
			const { revoked, disable } = known;
			found = disable;
			// Until the list shows each of these off: a claim that failed, or a write that lost, is tried again.
			if (disable.length > 0) unread = true;
			else if (ids.length === 0) return;
			const claimedAt = deps.now();
			const { claims, failing, more, retryAt } = await options.claim(person, {
				executor,
				automations: ids.filter((id) => !disable.includes(id)),
				...(revoked.length > 0 ? { revoked } : {}),
				...(disable.length > 0 ? { disable } : {}),
			});
			if (failing.length > 0) await deliverFailingNotices(person, failing);
			// A live lease another executor holds: a wake once it lapses ends that run and claims on.
			if (retryAt !== undefined) schedule(true, retryAt);
			if (claims.length === 0) {
				read = more === true;
				if (read) continue;
				return;
			}
			read = false;
			for (const claim of claims) {
				const automation = byId.get(claim.automation);
				// The rest's leases lapse unrun, never called once another executor may have ended them (13.2's lease):
				// when the person changed, or too little of the lease is left for a call.
				const deadline = claimedAt + AUTOMATION_LIMITS.leaseMs - CALL_MS;
				if (!automation || deps.person() !== person || deps.now() > deadline) {
					// Their leases lapse; a wake then interrupts them, so none stays running.
					schedule(true, claimedAt + AUTOMATION_LIMITS.leaseMs);
					return;
				}
				if (!(await runOne(person, automation, claim, deadline))) {
					schedule(true, claimedAt + AUTOMATION_LIMITS.leaseMs);
					return;
				}
			}
		}
		pending = true;
	}

	/** One claimed run: its checks, its call and its settle (13.2's 2 and 3). */
	/** False when the call was not made and its run left claimed, for its lease to lapse. */
	async function runOne(
		person: string,
		automation: AutomationV1,
		claim: AutomationClaimV1,
		deadline: number
	): Promise<boolean> {
		const { command, instance } = automation.action;
		const actor = { kind: 'agent' as const, id: `automation:${automation.id}`, onBehalfOf: person };
		const failed = (code: string, call: RunCallSummaryV1 | null = null) =>
			options.settle(person, { executor, run: claim.run, state: 'failed', call, errorCode: code });
		const offered = (
			(() => {
				try {
					return deps.apps().port(instance).manifest.ui?.automations?.actions ?? [];
				} catch {
					return [];
				}
			})() as readonly string[]
		).includes(command);
		let settled: AutomationSettledV1 | undefined;
		if (!offered || options.actionRefusal(instance, command) !== undefined)
			settled = await failed('AUTOMATION_ACTION_UNAVAILABLE');
		else if (!deps.allows(actor, claim.event.scope))
			settled = await failed('AUTOMATION_ACCESS_LOST');
		else if (
			claim.event.source === 'artifact' &&
			Object.values(automation.inputMapping).some((entry) => 'event' in entry)
		)
			// Q14 (b): the trigger's app has become an artifact's since the record was made.
			settled = await failed('AUTOMATION_MAPPING_INVALID');
		else {
			const input = options.assemble(automation.inputMapping, claim.event.payload);
			let result: CommandResult;
			// Signed out, or another person signed in, since the claim: the call would be theirs, so it is not made. The
			// gate checks again after the session settles, and the lease's time too (`expect`).
			if (deps.person() !== person) return false;
			options.expect(actor.id, person, deadline);
			let started = false;
			try {
				result = await deps.run(command, input, actor, claim.event.scope);
			} catch {
				result = {
					success: false,
					error: { code: 'COMMAND_FAILED', message: '' },
				} as CommandResult;
			} finally {
				started = options.release(actor.id);
			}
			// Refused by the gate's admission before its handler: left claimed for its lease to lapse. A handler's own answer,
			// whatever its code, is the run's.
			const refusal = result.success ? undefined : result.error?.code;
			if (!started && (refusal === 'SESSION_CHANGED' || refusal === 'AUTOMATION_INTERRUPTED'))
				return false;
			if (result.success) {
				settled = await options.settle(person, {
					executor,
					run: claim.run,
					state: 'done',
					call: { command, mode: 'act', outcome: 'ok' },
				});
			} else {
				const code = result.error?.code;
				const notAct = code === 'AUTOMATION_NOT_ACT';
				const mode = notAct
					? ((result.error?.details as { mode?: 'ask' | 'suggest' } | undefined)?.mode ?? 'ask')
					: 'act';
				const kept = notAct ? code : (deps.sanitizeCode(command, code) ?? 'COMMAND_FAILED');
				settled = await failed(kept as string, {
					command,
					mode,
					outcome: 'error',
					code: kept as string,
				});
			}
		}
		if (settled?.disabled === 'failing') await deliverFailingNotices(person, [automation.id]);
		return true;
	}

	/** The owner's notice that an automation was turned off, by a failed run or an interrupted one (13.2). */
	async function failingNotice(person: string): Promise<boolean> {
		if (!deps.notice) return true;
		try {
			await deps.notice(person, {
				title: `An automation was turned off after ${AUTOMATION_LIMITS.failures} failed runs`,
				tone: 'warning',
				action: {
					command: 'section-open',
					label: 'Open Automations',
					input: { section: 'settings', target: 'loam.automations' },
				},
			});
			return true;
		} catch {
			return false;
		}
	}

	/** Send each failing notice and persist `failingNotified` only when the write succeeds (#4711). Returns true if a retry is needed. */
	async function deliverFailingNotices(person: string, ids: readonly string[]): Promise<boolean> {
		const succeeded: string[] = [];
		let retry = false;
		for (const id of new Set(ids)) {
			if (await failingNotice(person)) succeeded.push(id);
			else retry = true;
		}
		if (succeeded.length > 0) {
			try {
				await options.claim(person, { executor, automations: [], notified: succeeded });
			} catch {
				retry = true;
			}
		}
		if (retry) schedule(true, deps.now() + CALL_MS);
		return retry;
	}

	/**
	 * On the hosted lane, a wake every 30 seconds while the person holds automations: another device posts no channel.
	 * On any lane, a wake once a lease another executor holds lapses (`at`), sooner than the poll when it is.
	 */
	function schedule(holds: boolean, at?: number): void {
		if (poll !== undefined) clearTimeout(poll);
		poll = undefined;
		if (halted) return;
		const leaseWake = at === undefined ? undefined : Math.max(0, at - deps.now()) + 1;
		const pollWake = holds && options.hosted() ? AUTOMATION_LIMITS.pollMs : undefined;
		const ms =
			leaseWake === undefined
				? pollWake
				: Math.min(leaseWake, pollWake ?? Number.POSITIVE_INFINITY);
		if (ms === undefined) return;
		poll = setTimeout(() => wake(), ms);
		(poll as { unref?(): void }).unref?.();
	}

	function stop(): void {
		if (halted) return;
		halted = true;
		if (poll !== undefined) clearTimeout(poll);
		channel?.close();
		page?.removeEventListener?.('visibilitychange', shown);
		releaseLock();
		ended();
	}

	return {
		wake,
		announce,
		/** Resolves once nothing is claimed or running (the scenario runner's wait). */
		async idle(): Promise<void> {
			if (lockCheck) await lockCheck;
			while (looking || running) await (looking ?? running);
		},
		stop,
		/** Resolves once it has stopped. */
		stopped,
	};
}
