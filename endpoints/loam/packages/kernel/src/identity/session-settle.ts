/**
 * @fileoverview Hearing the adapter (phase 3 specification, 4.4; D88): the listener, the expiry timer, the
 * membership journaling and `session-settle`, the kernel's change of person, with `SESSION_CHANGED` for a
 * call queued across a change or carrying another person's copied actor. All `late/`'s: first paint holds only
 * the ticket `run` gives a queued call (13). Every settle runs with boot's own fields, so it is never queued and
 * runs, top-level and journaled, before any call it must come before; no person, port or agent reaches it.
 */

import type { AuthAdapter } from '@lushly-dev/afd-auth';
import type { Actor, CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { JsonSchema, ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { ViewStateRegistry } from '@lushly-dev/afd-view-state';
import type { IdentityV1 } from '@lushly-dev/loam-manifest';
import type { DataAdapter } from '@lushly-dev/local-db';
import type { AppsRuntime } from '../apps-runtime.js';
import type { EditorDraftsV1, EditorStateV1 } from '../documents/editor-state.js';
import type { OverlayStore } from '../overlays/store.js';
import { noteWrote } from '../record-order.js';
import type { AccessActorV1, MemberRoleV1 } from '../scope/access.js';
import type { DocumentKit } from '../scope/command-kit.js';
import type { LateScope } from '../scope/middleware.js';
import type { PersonalStore } from '../scope/personal.js';
import type { ScopeV1 } from '../scope/records.js';
import type { QueuedTicket, ScopeRuntime } from '../scope/runtime.js';
import type { ShellState } from '../shell-state.js';
import type { KernelPorts } from '../types.js';
import type { IdentityCommands } from './identity-commands.js';
import { OWNER_COMMANDS } from './member-commands.js';
import type { Persona } from './persona.js';

export { createProjectReviewCommand } from '../scope/project-review.js';
export { type AgentMembers, createAgentMembers } from './agent-members.js';
export {
	createIdentityCommands,
	HUMAN_COMMANDS,
	type IdentityCommands,
	PROVIDER_COMMANDS,
} from './identity-commands.js';
export {
	createMemberCommands,
	MEMBERSHIP_CHANGING_COMMANDS,
	OWNER_COMMANDS,
} from './member-commands.js';
export { createPersona, type Persona } from './persona.js';

/** Why the kernel settles (4.4): stage B's first act, an expiry, another tab or the adapter, a membership read. */
export type SessionSettleReasonV1 = 'provider' | 'expiry' | 'tab' | 'membership';

/** `session-settle`'s input: the change, as data, computed by the kernel before it runs (4.4). */
export interface SessionSettleInputV1 {
	person: string | null;
	role: MemberRoleV1 | null;
	membershipDigest: string | null;
	reason: SessionSettleReasonV1;
}

/** `session-settle`'s result: the person now, and the one the last settle named, null at each page's start. */
export interface SessionSettleResultV1 {
	person: string | null;
	left: string | null;
}

/** A person's membership as the host reads it again (7.6), from `whoami` in a browser: null for none. */
export interface MembershipReadV1 {
	role: MemberRoleV1;
	digest: string;
}

/** The longest delay `setTimeout` keeps: a later expiry is waited for in steps of this (4.4). */
export const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/**
 * After `refresh()` fails, the timer asks again after this long, doubling each time up to
 * {@link REFRESH_RETRY_MAX_MS}, for as long as the session reports the same expiry; it never settles on a
 * failure. Every enforcement point already refuses an expired session, so the page only catches up later.
 */
export const REFRESH_RETRY_FIRST_MS = 5_000;
export const REFRESH_RETRY_MAX_MS = 300_000;

/**
 * How long the kernel waits for the host's membership read, on its clock: one that has not answered by then has
 * failed, so stage B and an owner's command never wait on a provider that does not answer (the re-review of step
 * 2). Before an owner's command it refuses `MEMBERSHIP_UNAVAILABLE`; in a settle it decides with what is held.
 */
export const MEMBERSHIP_READ_TIMEOUT_MS = 10_000;

/**
 * The commands before which the kernel reads the person's membership again (7.6): every owner command, every
 * `project-create`, and every `project-update` carrying `access`; and from phase 4's step 1 (its 3.2, A-P3-1) every
 * write of a workspace value, `setting-set` and `setting-reset` with `level: 'workspace'`, whose `settingWriteRule` is
 * an owner's at that level for every section.
 */
export const needsMembershipRead = (name: string, input: unknown): boolean => {
	const asked =
		typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
	return (
		name === 'project-create' ||
		OWNER_COMMANDS.includes(name) ||
		(name === 'project-update' && 'access' in asked) ||
		((name === 'setting-set' || name === 'setting-reset') && asked.level === 'workspace') ||
		// Phase 4's step 8 (4.3): a workspace or project autonomy row is an owner's (a project's creator's too).
		(name === 'autonomy-set' && (asked.level === 'workspace' || asked.level === 'project')) ||
		// Phase 4's step 9 (5.2): a workspace enablement is an owner's.
		((name === 'experiment-enable' || name === 'experiment-disable') &&
			asked.audience === 'workspace')
	);
};

/** `session-settle`'s input schema, from the kit's Zod: this chunk imports none of first paint's (13). */
const settleInputOf = ({ z }: Pick<DocumentKit, 'z'>) =>
	z.strictObject({
		person: z.nullable(z.string().check(z.minLength(1), z.maxLength(256))),
		role: z.nullable(z.enum(['owner', 'admin', 'member'])),
		membershipDigest: z.nullable(z.string().check(z.maxLength(256))),
		reason: z.enum(['provider', 'expiry', 'tab', 'membership']),
	});

/**
 * An editor record's first shape, `emptyEditorState()`'s, held equal to it by a test: imported, the bundler would
 * part `editor-state.ts` from `late-editor` into a chunk of its own for this one (13).
 */
export const emptyEditor = (): EditorStateV1 => ({
	version: 1,
	groups: [{ id: 'g1', tabs: [], active: null }],
	activeGroup: 'g1',
	nextTab: 1,
	nextGroup: 2,
});
const NULL: JsonSchema = { type: 'null' };
const SETTLE_INPUT_JSON: JsonSchema = {
	type: 'object',
	properties: {
		person: { anyOf: [{ type: 'string', minLength: 1, maxLength: 256 }, NULL] } as JsonSchema,
		role: { anyOf: [{ type: 'string', enum: ['owner', 'admin', 'member'] }, NULL] } as JsonSchema,
		membershipDigest: { anyOf: [{ type: 'string', maxLength: 256 }, NULL] } as JsonSchema,
		reason: { type: 'string', enum: ['provider', 'expiry', 'tab', 'membership'] },
	},
	required: ['person', 'role', 'membershipDigest', 'reason'],
	additionalProperties: false,
};

/**
 * What this chunk reads of first paint's modules, given by `late/`, which imports them already: imported here, the
 * bundler would part first paint's shared modules into a chunk of their own for this one (13).
 */
export interface SessionSettleKit extends Pick<DocumentKit, 'define' | 'success' | 'z' | 'marked'> {
	/** The person the adapter reports now, on the kernel's clock: `sessionActor`. */
	actor(): AccessActorV1;
	/** `personKey`. */
	personKey(actor: AccessActorV1): string | undefined;
	/** A queued call's ticket, which `run` set. */
	ticket(call: CommandContext): QueuedTicket | undefined;
	/** `SESSION_CHANGED` (15): retryable, journaled, and decided by the page, so a replay answers it from its entry. */
	sessionChanged(): CommandResult<never>;
	/** `MEMBERSHIP_UNAVAILABLE` (15): the membership read before `name` failed, or its settle did. */
	membershipUnavailable(name: string): CommandResult<never>;
	/** `INTERNAL_COMMANDS`: the kernel's own, never refused. */
	internal: readonly string[];
}

export interface SessionSettleDeps {
	auth: AuthAdapter;
	identity?: IdentityV1 | undefined;
	scope: ScopeRuntime;
	state: ShellState;
	viewState: ViewStateRegistry;
	overlays: OverlayStore;
	apps(): AppsRuntime;
	lateScope: Pick<LateScope, 'applyScopeChange'>;
	/** The editor area's drafts in memory, live: a change of person moves them (4.5). */
	drafts: EditorDraftsV1;
	/** The editor record of a scope, registered and read: the next person's active scope's (4.5). */
	ensureEditor(project: string | undefined): Promise<unknown>;
	/** A change of person away from `person`: their pending confirmations end `withdrawn` (phase 4 specification, 7.2). */
	personLeft?(person: string, context: CommandContext): Promise<unknown>;
	/** Called when `change(to)` moves the shell to another person (`null` on sign-out; #3834). */
	onPersonChange?(person: string | null): void;
	/**
	 * A `provider` deployment's view-state store, keyed by {@link SessionSettle.person}, and `quiet`, which drops
	 * the writes `fn` queues (4.5).
	 */
	personal?: PersonalStore | undefined;
	quiet?(fn: () => void): void;
	clock?: { now(): number };
	ports?: Pick<KernelPorts, 'schedule' | 'readMembership' | 'watchMembership'> | undefined;
	/** The workspace store, whose `~signed-out` records each sign-out clears (4.5). */
	store?: DataAdapter | undefined;
	/**
	 * The persona part (phase 3 specification, 6): a person who arrives has their active persona read, and at
	 * sign-in its project and landing apply (6.2).
	 */
	persona?: Pick<Persona, 'hear' | 'recordOf' | 'projectAt' | 'land' | 'reload'> | undefined;
	/**
	 * Step 6's agent members (8.3): a settle that finds a person no member of the workspace suspends the agent members
	 * they sponsor, by a top-level `agent-member-settle` after it.
	 */
	agents?: { noteLeft(person: string): unknown; flush(): Promise<void> } | undefined;
	/** Step 3's commands, whose `HUMAN_REQUIRED` this part's line −1 answers (3.4). */
	identityCommands?: Pick<IdentityCommands, 'humanRequired'> | undefined;
	/** The page's `beforeunload`, when a held draft makes it ask (4.5); `globalThis` by default. */
	page?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> | undefined;
	/** Boot's own: never queued, top-level, journaled (phase 2 specification, 2.2). */
	runBoot(name: string, input: unknown): Promise<{ success: boolean }>;
	kit: SessionSettleKit;
	/** By interface, the `auth-*` call queued last and not yet ended: `run`'s, cleared here as one ends. */
	pending: Partial<Record<string, QueuedTicket>>;
	/**
	 * The actor stage A chose the scope for and read the records of, undefined in it when signed out; none when
	 * stage A has not chosen yet, as with no boot, where stage B runs first (the review of step 2's B1).
	 */
	stageA?: [AccessActorV1] | undefined;
	/** What `session-settle` membership changes tell the journal's order (#6164). */
	recordOrder?(
		traceId: string | undefined,
		resource: string
	): import('../journal-order.js').StoreOrderV1 | undefined;
	/**
	 * A replay's: `replaying`, and `drive`, which sets its Mock to the person an entry records, so the replay
	 * decides as the original did with no provider (4.4, 11).
	 */
	internals?: {
		replaying?: boolean;
		drive?(person: string | null): void;
		actorOf?(traceId: string | undefined): { actor?: Actor } | undefined;
	};
}

/** What the scope middleware, the auth gate and the kernel call of this part. */
export interface SessionSettle {
	command: ZodCommandDefinition;
	/**
	 * Stage B's first act: in `provider` mode the first settle, for stage A's person, then the listener and the
	 * timer, and a change since stage A heard at once (4.4).
	 */
	begin(): Promise<void>;
	/**
	 * Line −1, before line 0: a queued call the person changed under, a copied actor that is not the person
	 * signed in, or a call stamped as a person the shell is not settled for, is `SESSION_CHANGED`. The kernel's
	 * own internal commands are never refused, nor is an `auth-*` call the last.
	 */
	refuse(call: CommandContext, name: string, input?: unknown): CommandResult<never> | undefined;
	/** The auth gate keeps a call's copied actor here, before afd-auth's middleware stamps the session's. */
	copied: WeakMap<object, Actor>;
	/**
	 * Before a person's or an agent's call is stamped, in the auth gate: a change of person not yet settled, as an
	 * expiry the timer has not reached, is settled first, so the call runs on the next person's state (#854) and
	 * I1 refuses only a change that races it.
	 */
	settleFirst(name: string, call: CommandContext): Promise<void> | undefined;
	/**
	 * Around an `auth-*` call, which settles inside itself (4.4): a sign-in or sign-out that succeeded made the
	 * change, and in `provider` mode, where records are per person, it does what a settle does, on its own call;
	 * in `local` mode it holds the leaving person's drafts and takes up the next one's (4.5). On the settles'
	 * chain, so no change of person runs beside another.
	 */
	authStart(call?: CommandContext): void;
	authEnd(call: CommandContext, name: string, succeeded: boolean): Promise<void>;
	/**
	 * After an `auth-*` call, journaled: a change its command did not make, as another tab's during
	 * `auth-session-get`, is settled now, after its entry (the review of step 2's I2).
	 */
	afterAuth(): void;
	/** Whether line 0 waits for the membership read before `name`, in `run` rather than before it (I5). */
	rereadsBefore(name: string, input?: unknown): boolean;
	/**
	 * After a command that may have changed the person's own membership (an invitation accepted, a member removed or
	 * their role set, 5.3, 7.2), once its entry is journaled: the membership is read again, and the next call waits
	 * for it, as after a sign-in.
	 */
	membershipChanged(): void;
	/**
	 * Before a command that reads membership again (7.6), on the settles' chain: a changed digest is a top-level
	 * `session-settle` with `reason: 'membership'`, before the call that needed it runs. Answers a refusal:
	 * `MEMBERSHIP_UNAVAILABLE` when the host's read or the settle fails (fail closed), `SESSION_CHANGED` when the
	 * person changed while it read. A replay replays the entry instead.
	 */
	reread(name: string, input: unknown): Promise<CommandResult<never> | undefined>;
	/**
	 * After a call, top-level on the settles' chain: `job`, which journals the kernel's own work (an
	 * `agent-member-settle`, 8.3), while the next person's or agent's call waits for it, as after a sign-in. Never in a
	 * replay, which replays its entries.
	 */
	follow(job: () => Promise<unknown>): void;
	/** The person the shell is for, which the personal store keys records by; undefined before stage B. */
	person(): string | null | undefined;
	/** A reload, for a replay: each page starts settled to no one (10). */
	reload(): void;
	stop(): void;
}

export function createSessionSettle(deps: SessionSettleDeps): SessionSettle {
	const provider = deps.identity?.mode === 'provider';
	const now = (): number => (deps.clock ?? Date).now();
	const replaying = (): boolean => deps.internals?.replaying === true;
	const { kit } = deps;
	const current = (): string | null => kit.personKey(kit.actor()) ?? null;
	const actorOf = (person: string | null): AccessActorV1 =>
		person === null ? undefined : { kind: 'human', id: person };
	/** The person the last settle named, on this page: null at each page's start, the original's and the replay's. */
	let settled: string | null = null;
	/**
	 * The person the shell's state is for: stage A's, then each settle's and each `auth-*` call's. Undefined with
	 * no stage A yet, and after a replay's reload, when it is read once needed (10).
	 */
	let decided: string | null | undefined = deps.stageA && (kit.personKey(deps.stageA[0]) ?? null);
	const decidedNow = (): string | null => {
		if (decided === undefined) decided = current();
		return decided;
	};
	/**
	 * The person the shell is for, their session past its `expiresAt` on the kernel's clock and nothing else
	 * changed: phase 2's path (3.4) takes it into account at the next call, and the timer settles it (#854). It is
	 * no other person's state, so neither settled first nor refused.
	 */
	const expiredOnly = (): boolean => {
		const state = deps.auth.getSession();
		return (
			decided != null &&
			current() === null &&
			state.status === 'authenticated' &&
			state.user.id === decided
		);
	};
	/** Whether a call in this page is stamped as a person the shell is not settled for (I1). */
	const notDecided = (call: CommandContext & { actor?: AccessActorV1 }): boolean =>
		kit.marked(call) &&
		decided !== undefined &&
		!deps.internals?.actorOf?.(call.traceId) &&
		(kit.personKey(call.actor) ?? null) !== decided &&
		!(kit.personKey(call.actor) === undefined && expiredOnly());
	/** The person the last settle queued names, so two changes to them make one call (4.4). */
	let target: string | null | undefined;
	/**
	 * Every change of person runs here, one after another: the listener's settles, the membership re-read and an
	 * `auth-*` call's change (the review of step 2's B2).
	 */
	let chain: Promise<unknown> = Promise.resolve();
	const serial = <T>(job: () => Promise<T>): Promise<T> => {
		const ran = chain.then(job);
		chain = ran.catch(report);
		return ran;
	};
	/**
	 * Each change of person the adapter reports, counted, so a read it overlapped is not trusted (B2). An event that
	 * leaves the person as they were, as an `expiresAt` slid on a refetch, is not one (the re-review's N1).
	 */
	let changes = 0;
	let lastHeard: string | null | undefined;
	/** The session the adapter reported last: a new id under the same person is a change too (step 2's follow-up). */
	let lastSession: string | undefined;
	const sessionId = (): string | undefined => {
		const state = deps.auth.getSession();
		return state.status === 'authenticated' ? state.session.id : undefined;
	};
	let authRunning = 0;
	let firing = false;
	let stopped = false;
	let subscription: { unsubscribe(): void } | undefined;
	let cancel: (() => void) | undefined;
	/** The `expiresAt` the timer is armed for, so it re-arms only when the adapter reports another (4.4). */
	let armedFor: number | undefined;
	let retries = 0;
	const copied = new WeakMap<object, Actor>();
	/**
	 * By person, the drafts they left in memory, so no action of another person loses one, taken up again if they
	 * sign in again in the same page (4.5). No one's key is the empty string.
	 */
	const held = new Map<string, EditorDraftsV1>();
	/** A held draft makes the page's `beforeunload` ask, as an unsaved change would be lost (4.5). */
	const page: Partial<Pick<EventTarget, 'addEventListener' | 'removeEventListener'>> =
		deps.page ?? (globalThis as Partial<EventTarget>);
	let asking = false;
	const ask = (event: Event): void => {
		event.preventDefault();
		// The legacy way some browsers still read.
		(event as unknown as { returnValue: string }).returnValue = '';
	};
	const askIfHeld = (): void => {
		const holding = [...held.values()].some((drafts) => drafts.dirty.size > 0);
		if (holding === asking || typeof page.addEventListener !== 'function') return;
		asking = holding;
		if (holding) page.addEventListener('beforeunload', ask);
		else page.removeEventListener?.('beforeunload', ask);
	};
	const switchDrafts = (left: string | null, next: string | null): void => {
		if (left === next) return;
		const { dirty, selections } = deps.drafts;
		const back = held.get(next ?? '');
		held.delete(next ?? '');
		held.set(left ?? '', { dirty: new Map(dirty), selections: new Map(selections) });
		dirty.clear();
		selections.clear();
		for (const [tab, document] of back?.dirty ?? []) dirty.set(tab, document);
		for (const [tab, selection] of back?.selections ?? []) selections.set(tab, selection);
		askIfHeld();
	};
	// In `local` mode the page shares editors across sign-ins. A save can finish while its person
	// is away, even with the tab still open in a different scope. Do not restore that mark on return.
	if (!deps.personal)
		deps.drafts.forget = (key, document) => {
			for (const drafts of held.values())
				if (document === undefined || drafts.dirty.get(key) === document) drafts.dirty.delete(key);
			askIfHeld();
		};
	// In `provider` mode a page's editor may leave a tab while its person is away, and its clear then meets the next
	// person's records, where the tab id names another tab or none. While someone not signed in holds a mark of that
	// tab and document, `editor-dirty-set` refuses such a clear, so the chrome keeps it until they are back (#3087).
	else
		deps.drafts.heldElsewhere = (key, document) =>
			[...held.values()].some((drafts) =>
				document === undefined ? drafts.dirty.has(key) : drafts.dirty.get(key) === document
			);

	/**
	 * `~signed-out`'s records, cleared at each sign-out (4.5): what was written while no one was signed in holds
	 * defaults only, and nothing of it is left for the next person who signs out on this profile.
	 */
	async function clearSignedOut(): Promise<void> {
		const store = deps.store;
		if (!store) return;
		try {
			const { data } = await store.list<{ id: string }>('settings');
			await Promise.all(
				data
					.filter((row) => row.id.endsWith('~signed-out'))
					.map((row) => store.remove('settings', row.id))
			);
		} catch (cause) {
			report(cause);
		}
	}

	/**
	 * A membership read again later, on the refresh's backoff, after one failed or timed out (step 2's follow-up):
	 * a change it finds is settled as `reason: 'membership'`. While the person stays the one the shell is for.
	 */
	let recheck: (() => void) | undefined;
	let recheckTries = 0;
	function recheckLater(person: string): void {
		if (stopped || replaying()) return;
		recheck?.();
		const delay = Math.min(REFRESH_RETRY_FIRST_MS * 2 ** recheckTries, REFRESH_RETRY_MAX_MS);
		recheckTries++;
		recheck = schedule(now() + delay, () => {
			recheck = undefined;
			if (stopped || decided !== person || current() !== person) return;
			background(() => checkMembership(person));
		});
	}

	/**
	 * The membership of the person the shell is for, read again with no command waiting on it (4.3's refresh, a
	 * host's notice, a failed read's retry): a change is a top-level `session-settle` with `reason: 'membership'`.
	 */
	function checkMembership(person?: string): Promise<void> {
		return serial(async () => {
			const read = deps.ports?.readMembership;
			const signedIn = current();
			if (!provider || !read || stopped || replaying() || signedIn === null) return;
			if (signedIn !== decidedNow() || (person !== undefined && person !== signedIn)) return;
			const seen = changes;
			let found: Awaited<ReturnType<typeof read>>;
			try {
				found = await readMembership(read);
			} catch (cause) {
				report(cause);
				recheckLater(signedIn);
				return;
			}
			recheckTries = 0;
			if (stopped || changes !== seen || current() !== signedIn) return;
			const membership = { role: found?.role ?? null, membershipDigest: found?.digest ?? null };
			const holding = heldFor(signedIn);
			if (
				membership.role === holding.role &&
				membership.membershipDigest === holding.membershipDigest
			)
				return;
			await deps.runBoot('session-settle', {
				person: signedIn,
				...membership,
				reason: 'membership',
			});
		});
	}

	function report(cause: unknown): void {
		(globalThis as { reportError?: (error: unknown) => void }).reportError?.(cause);
	}

	/** Run `work` in the background: a failure is reported, never left unhandled. */
	const background = (work: () => Promise<unknown>): void => {
		work().catch(report);
	};

	/** The host's `schedule`, or `setTimeout` on the kernel's clock, which never holds a Node process open. */
	const schedule =
		deps.ports?.schedule ??
		((at: number, fn: () => void) => {
			const handle = setTimeout(fn, Math.max(0, at - now())) as { unref?(): void };
			handle.unref?.();
			return () => clearTimeout(handle as Parameters<typeof clearTimeout>[0]);
		});

	/** Each read's timeout while it waits, so `stop()` clears them with the kernel. */
	const timeouts = new Set<() => void>();
	/** The host's membership read, failed if it has not answered within {@link MEMBERSHIP_READ_TIMEOUT_MS}. */
	const readMembership = (
		read: NonNullable<KernelPorts['readMembership']>
	): ReturnType<typeof read> =>
		new Promise((resolve, reject) => {
			const deadline = now() + MEMBERSHIP_READ_TIMEOUT_MS;
			let clear: () => void = () => {};
			// A host's timer can run ahead of the kernel's clock: woken early, it waits again (step 2's follow-up).
			const expire = (): void => {
				timeouts.delete(clear);
				if (now() < deadline) {
					clear = schedule(deadline, expire);
					timeouts.add(clear);
					return;
				}
				reject(
					new Error(`The membership read did not answer within ${MEMBERSHIP_READ_TIMEOUT_MS} ms`)
				);
			};
			clear = schedule(deadline, expire);
			timeouts.add(clear);
			read()
				.then(resolve, reject)
				.finally(() => {
					timeouts.delete(clear);
					clear();
				});
		});

	/** The role and digest the kernel holds for `person`: what stage A was given, or the last settle journaled. */
	const heldFor = (
		person: string | null
	): Pick<SessionSettleInputV1, 'role' | 'membershipDigest'> => {
		const role = (provider && person !== null && deps.scope.membership.members.get(person)) || null;
		return { role, membershipDigest: role === null ? null : deps.scope.membership.digest };
	};

	/**
	 * Settle `person`, on the chain. The host reads the membership of whoever is signed in, so it is read only for
	 * the person signed in, and only trusted if no change overlapped it: one that did drops this settle, and the
	 * notice that change made settles instead. Another person, superseded before this ran, settles with what the
	 * kernel holds, so no change to a different person is merged away (4.4).
	 */
	async function settleNow(person: string | null, reason: SessionSettleReasonV1): Promise<void> {
		if (stopped) return;
		if (reason !== 'provider' && person === decidedNow()) return;
		let membership = heldFor(person);
		let failed = false;
		if (provider && person !== null && reason !== 'provider' && person === current()) {
			const read = deps.ports?.readMembership;
			// Read again while only the session changed under the same person, as an A→B→A an adapter merged into one
			// poll: its answer may be B's, and no notice settles A again (step 2's follow-up). A bounded few times.
			for (let attempt = 0; read && attempt < 3; attempt++) {
				const seen = changes;
				failed = false;
				try {
					const found = await readMembership(read);
					membership = { role: found?.role ?? null, membershipDigest: found?.digest ?? null };
				} catch (cause) {
					// A read that fails decides with what the kernel holds: line 0 refuses a person it does not list.
					report(cause);
					failed = true;
				}
				if (stopped || current() !== person) return;
				if (changes === seen) break;
				if (attempt === 2) return;
			}
		}
		await deps.runBoot('session-settle', { person, ...membership, reason });
		// Read later, on the refresh's backoff, so a person a timed-out read left out is let in once it answers.
		if (failed && person !== null) recheckLater(person);
	}

	/** A change no `auth-*` command made: settled, on the chain, when the person really changed. */
	async function notice(reason: SessionSettleReasonV1): Promise<void> {
		if (stopped || replaying()) return Promise.resolve();
		const person = current();
		if (person === (target === undefined ? decidedNow() : target)) return chain.then(() => {});
		target = person;
		return serial(async () => {
			try {
				await settleNow(person, reason);
			} finally {
				if (target === person) target = undefined;
			}
		});
	}

	const expiryOf = (): number | undefined => {
		const state = deps.auth.getSession();
		const at = state.status === 'authenticated' ? state.session.expiresAt : undefined;
		const ms = at === undefined ? Number.NaN : new Date(at).getTime();
		return Number.isFinite(ms) ? ms : undefined;
	};

	/** Wait for `at`, in steps no longer than `setTimeout` keeps; one timer at a time (I3). */
	const wait = (at: number, fire: () => void): void => {
		cancel?.();
		cancel = schedule(Math.min(at, now() + MAX_TIMER_DELAY_MS), fire);
	};

	/** Ask again after a failure, backing off; a new expiry resets it (4.4). */
	const retry = (at: number): void => {
		if (stopped) return;
		const delay = Math.min(REFRESH_RETRY_FIRST_MS * 2 ** retries, REFRESH_RETRY_MAX_MS);
		retries++;
		wait(now() + delay, () => background(() => fire(at)));
	};

	/** The timer for the session's `expiresAt`, re-armed only when the adapter reports another one. */
	function arm(): void {
		// While it fires, the adapter's own change during `refresh()` neither re-arms it nor resets its backoff.
		if (stopped || replaying() || firing) return;
		const at = current() === null ? undefined : expiryOf();
		if (at === armedFor && (cancel !== undefined || at === undefined)) return;
		cancel?.();
		cancel = undefined;
		armedFor = at;
		retries = 0;
		if (at !== undefined) wait(at, () => background(() => fire(at)));
	}

	async function fire(at: number): Promise<void> {
		cancel = undefined;
		if (stopped) return;
		// Woke early: a clamped delay, or a host whose timer ran ahead of the kernel's clock.
		if (now() < at) {
			wait(at, () => background(() => fire(at)));
			return;
		}
		firing = true;
		try {
			await deps.auth.refresh?.();
		} catch (cause) {
			// The provider could not be reached: never settle on a failure; ask again later.
			report(cause);
			firing = false;
			retry(at);
			return;
		}
		firing = false;
		if (stopped) return;
		// An expired session is no one's (`sessionActor`), so a refresh that kept it settles to no one here. A
		// settle that fails is reported, and the timer re-arms all the same.
		try {
			await notice('expiry');
		} catch (cause) {
			report(cause);
		}
		armedFor = undefined;
		arm();
	}

	/** Every change the adapter reports: the timer re-arms, and a change no command made is settled. */
	function heard(): void {
		const person = current();
		const session = sessionId();
		// An expiry slid on a refetch keeps the session's id; another session, even the same person's, does not.
		if (person !== lastHeard || (person !== null && session !== lastSession)) changes++;
		lastHeard = person;
		lastSession = session;
		if (stopped || replaying()) return;
		arm();
		if (authRunning === 0 && !firing) background(() => notice('tab'));
	}

	/**
	 * The next person's records, in memory, from the store: `provider` mode's records are per person (4.5), keyed
	 * by the person the shell is for, which `change` has set. With no one signed in they stay at their first
	 * shape: `~signed-out` holds defaults only.
	 */
	async function hydrate(personal: PersonalStore, to: string | null): Promise<void> {
		// What is pending is the leaving person's, keyed when it was queued: written as theirs first.
		await deps.viewState.flush();
		deps.quiet?.(() => {
			// Each record back to its first shape, so nothing of the leaving person's shows where the next has none.
			for (const { id } of deps.viewState.list()) {
				if (personal.key(id) === id) continue;
				if (id === 'loam.apps') deps.viewState.set(id, { active: null, section: null, path: '' });
				else if (id === 'loam.scope') deps.viewState.set(id, { project: null });
				else if (id.startsWith('loam.editor')) {
					deps.viewState.replace(id, emptyEditor() as unknown as Record<string, unknown>);
				} else {
					deps.viewState.replace(
						id,
						deps.state.layoutInitial(id) as unknown as Record<string, unknown>
					);
				}
			}
		});
		if (to !== null) await deps.state.hydrate();
	}

	/**
	 * A change of person (4.4), to `to`, never the adapter's live person: every open overlay closed with reason
	 * `person` (phase 4 specification, 6.2), sticky toasts too, since each is the leaving person's; the active app closed by `app-close`'s rules; selections
	 * cleared; the leaving person's drafts held; in `provider` mode the next person's records read; then the scope
	 * they may be in. `left` is read once and the shell is `to`'s before the first await (B2).
	 */
	async function change(to: string | null, context: CommandContext): Promise<void> {
		const { overlays, state, scope } = deps;
		const left = decidedNow();
		decided = to;
		const before = scope.active();
		// Every overlay is the leaving person's, sticky toasts too: closed as a change of person (6.2).
		overlays.closeAll('person');
		// And their pending confirmations end `withdrawn` (phase 4's 7.2), inside this call, so a replay ends them too.
		if (left !== null || !provider) await deps.personLeft?.(left ?? 'local', context);
		// In `provider` mode nothing written while leaving is the next person's: it is dropped (4.5).
		const leave = () => {
			if (state.activeApp() !== null && deps.apps().close().success) {
				// `setMain`'s write, as `app-close` makes it.
				deps.viewState.set('loam.apps', {
					section: before.project === undefined ? null : 'projects',
					path: '',
				});
				scope.note(context.traceId, { mainChanged: 'push' });
			}
			deps.apps().clearSelections();
		};
		if (deps.quiet) deps.quiet(leave);
		else leave();
		switchDrafts(left, to);
		if (deps.personal) await hydrate(deps.personal, to);
		if (deps.personal && to === null) await clearSignedOut();
		const recorded = deps.personal ? state.scopeProject() : before.project;
		const allowed = (where: ScopeV1) => scope.allows(actorOf(to), where);
		let at: ScopeV1 =
			recorded && allowed({ workspace: before.workspace, project: recorded })
				? { workspace: before.workspace, project: recorded }
				: { workspace: before.workspace };
		// The arriving person's persona: its id for their calls, and at sign-in its project, through
		// `decideAccess`, and its landing, through `canOpen`, each refused silently (6.2).
		const persona = to === null ? undefined : await personaOf(to);
		at = deps.persona?.projectAt(persona, at, allowed) ?? at;
		deps.lateScope.applyScopeChange(at, 'actor', context);
		await deps.ensureEditor(at.project);
		if (deps.persona?.land(persona, at)) scope.note(context.traceId, { mainChanged: 'push' });
		if (at.workspace !== before.workspace || at.project !== before.project) {
			scope.note(context.traceId, {
				scopeChanged: { from: before, to: at, reason: 'actor' },
				mainChanged: 'push',
			});
		}
		deps.onPersonChange?.(to);
	}

	/** A person's active persona, read; a read that fails is `default`, never a failed settle. */
	async function personaOf(person: string) {
		try {
			await deps.persona?.hear(person, true);
			return await deps.persona?.recordOf(person);
		} catch (cause) {
			report(cause);
			return undefined;
		}
	}

	const settleInput = settleInputOf(kit);
	const command = kit.define<typeof settleInput, SessionSettleResultV1>({
		name: 'session-settle',
		description: "The kernel's own: the person or the membership it decides with changed",
		category: 'session',
		mutation: true,
		executionTime: 'instant',
		input: settleInput,
		jsonSchema: SETTLE_INPUT_JSON,
		async handler(input, context) {
			// A replay's Mock and membership are driven to what the entry records; the original's already are.
			if (replaying()) deps.internals?.drive?.(input.person);
			if (provider && input.person !== null) {
				noteWrote(deps, context, 'membership');
				const members = new Map(deps.scope.membership.members);
				if (input.role === null) members.delete(input.person);
				else members.set(input.person, input.role);
				deps.scope.membership = {
					mode: 'provider',
					members,
					digest: input.membershipDigest ?? '',
				};
				// A person no member: the agent members they sponsor are suspended after this settle (8.3).
				if (input.role === null && !replaying() && deps.agents) {
					const agents = deps.agents;
					agents.noteLeft(input.person);
					parts.follow(() => agents.flush());
				}
			}
			const left = settled;
			settled = input.person;
			const changed = input.person !== decidedNow();
			if (changed) await change(input.person, context);
			else if (input.reason === 'membership') {
				// The same person: only the membership, and the active project if it is no longer allowed.
				const active = deps.scope.active();
				if (!deps.scope.allows(actorOf(input.person), active)) {
					deps.lateScope.applyScopeChange({ workspace: active.workspace }, 'actor', context);
				}
			}
			if (changed || input.reason === 'membership') {
				deps.scope.note(context.traceId, {
					actorChanged: true,
					...(changed ? { personChanged: true } : {}),
				});
			}
			return kit.success({ person: input.person, left });
		},
	}) as unknown as ZodCommandDefinition;

	let watching: (() => void) | undefined;
	/** The person an `auth-sign-in` brought, until `afterAuth` reads their membership. */
	let signedIn: string | undefined;
	/** That read, while it runs: `settleFirst` waits on it. */
	let reading: Promise<void> | undefined;
	// The same question of a call in this page that has waited since (#6171). A replay answers it from its entry.
	deps.scope.left = (call) =>
		!replaying() &&
		kit.marked(call) &&
		((kit.personKey(call.actor) ?? null) !== current() || notDecided(call))
			? kit.sessionChanged()
			: undefined;
	const parts: SessionSettle = {
		command,
		copied,
		async begin() {
			// A kernel disposed before stage B reached here: nothing to hear (step 7's fifth round, 1).
			if (stopped) return;
			lastHeard ??= current();
			lastSession ??= sessionId();
			subscription ??= deps.auth.onAuthStateChange(heard);
			// The host's word that membership may have changed, as 4.3's refresh reads it (7.6).
			if (!replaying() && provider)
				watching ??= deps.ports?.watchMembership?.(() => background(() => checkMembership()));
			if (replaying()) return;
			// Stage A's person, whose records stage A read: the first settle names them, a change from null in the
			// original and the replay alike, and the notice after it hears a change since stage A (B1).
			const first = decidedNow();
			if (provider) await serial(() => settleNow(first, 'provider'));
			arm();
			await notice('tab');
		},
		refuse(call, name, input) {
			// A human command through the agent interface (3.4): the same refusal in a replay, which re-runs it.
			const human = deps.identityCommands?.humanRequired(call, name, input);
			if (human) return human;
			if (replaying() || kit.internal.includes(name)) return undefined;
			const ticket = kit.ticket(call);
			const signedIn = current() ?? undefined;
			if (ticket) {
				// Queued behind an `auth-*` call of its interface: as the person that call left (4.4).
				const behind = ticket.behind;
				const expected = behind && 'left' in behind ? behind.left : ticket.person;
				if (expected !== signedIn) return kit.sessionChanged();
			}
			// A copied actor (a port's, a surface's or a nested call) acts only for the person signed in, where
			// afd-auth's middleware would stamp it as whoever is signed in now.
			const actor = copied.get(call);
			if (actor && kit.personKey(actor) !== signedIn) return kit.sessionChanged();
			// A person's or an agent's call in this page, stamped as a person the shell is not settled for: the
			// change is on its way, and nothing runs as one person on another's state (I1).
			if (!name.startsWith('auth-') && notDecided(call)) return kit.sessionChanged();
			return undefined;
		},
		settleFirst(name, call) {
			if (
				stopped ||
				replaying() ||
				decided === undefined ||
				kit.internal.includes(name) ||
				name.startsWith('auth-') ||
				!kit.marked(call)
			)
				return undefined;
			// The membership a sign-in brought, still being read: the call waits for it (afterAuth).
			if (reading) return reading;
			// Settled already, or only expired, which the timer settles; a change on its way is awaited with its notice.
			if (target === undefined && (current() === decided || expiredOnly())) return undefined;
			// A change whose settle failed or was dropped: settled again as another tab's.
			return notice('tab');
		},
		authStart(call) {
			if (
				!replaying() ||
				Array.isArray((call as { skippedClaims?: unknown } | undefined)?.skippedClaims)
			)
				decidedNow();
			authRunning++;
		},
		authEnd(call, name, succeeded) {
			authRunning--;
			const ticket = kit.ticket(call);
			// The person the call left, read as it ends, before the chain runs anything else.
			const person = current();
			if (ticket) {
				ticket.left = person ?? undefined;
				const iface = call.interface as string;
				if (deps.pending[iface] === ticket) delete deps.pending[iface];
			}
			return serial(async () => {
				// A sign-in or sign-out that succeeded settled inside itself, as phase 2's middleware caller does;
				// any other change is settled after the call (`afterAuth`).
				if (succeeded && (name === 'auth-sign-in' || name === 'auth-sign-out')) {
					settled = person;
					const from = decidedNow();
					// The person a sign-in brought is read for their membership once its entry is journaled (afterAuth):
					// the probe read only the person stage A painted for (4.4, 7.6).
					if (provider && name === 'auth-sign-in' && person !== null && !replaying())
						signedIn = person;
					if (person !== from) {
						if (deps.personal) {
							await change(person, call);
							deps.scope.note(call.traceId, { actorChanged: true, personChanged: true });
						} else {
							// `local` mode's records are everyone's: only the drafts move (4.5), and the persona the
							// next person's calls carry (6.1), read.
							decided = person;
							// Every overlay was the leaving person's (6.2), as in `provider` mode.
							deps.overlays.closeAll('person');
							// And their pending confirmations end `withdrawn` (phase 4's 7.2), inside the call.
							await deps.personLeft?.(from ?? 'local', call);
							switchDrafts(from, person);
							// Signed out, a `local` call's person is `local` (`personOf`).
							await personaOf(person ?? 'local');
						}
					}
				}
				arm();
			});
		},
		afterAuth() {
			if (authRunning !== 0) return;
			background(() => notice('tab'));
			const person = signedIn;
			signedIn = undefined;
			if (person === undefined) return;
			// A top-level `session-settle` with `reason: 'membership'` when the read differs from what the kernel holds,
			// after the sign-in's entry; the calls made meanwhile wait for it in `settleFirst`, so none is decided on
			// a membership this person never had.
			const check = checkMembership(person);
			reading = check;
			void check.finally(() => {
				if (reading === check) reading = undefined;
			});
		},
		membershipChanged() {
			const person = current();
			if (!provider || replaying() || person === null) return;
			const check = checkMembership(person);
			reading = check;
			void check.finally(() => {
				if (reading === check) reading = undefined;
			});
		},
		rereadsBefore: (name, _input?: unknown) =>
			provider &&
			(name === 'project-create' ||
				name === 'project-update' ||
				name === 'setting-set' ||
				name === 'setting-reset' ||
				name === 'autonomy-set' ||
				name === 'experiment-enable' ||
				name === 'experiment-disable' ||
				OWNER_COMMANDS.includes(name)),
		reread(name, input) {
			if (!provider || replaying() || !needsMembershipRead(name, input))
				return Promise.resolve(undefined);
			return serial(async () => {
				const person = current();
				if (person === null) return undefined;
				// The person signed in is not the one the shell is settled for: refused, as I1 would.
				if (person !== decidedNow()) return kit.sessionChanged();
				const read = deps.ports?.readMembership;
				if (!read) return undefined;
				const seen = changes;
				let found: Awaited<ReturnType<typeof read>>;
				try {
					found = await readMembership(read);
				} catch (cause) {
					report(cause);
					return kit.membershipUnavailable(name);
				}
				// Another tab changed who is signed in while it read: the answer may be anyone's (B2).
				if (changes !== seen || current() !== person) return kit.sessionChanged();
				const membership = { role: found?.role ?? null, membershipDigest: found?.digest ?? null };
				// Unchanged from what the kernel decides with, which the last settle journaled or stage A was given.
				const holding = heldFor(person);
				if (
					membership.role === holding.role &&
					membership.membershipDigest === holding.membershipDigest
				)
					return undefined;
				// A settle that fails, as for a role or digest it does not take, refuses the call (B3).
				const settledIt = await deps.runBoot('session-settle', {
					person,
					...membership,
					reason: 'membership',
				});
				return settledIt.success ? undefined : kit.membershipUnavailable(name);
			});
		},
		follow(job) {
			if (replaying() || stopped) return;
			const ran = serial(job) as Promise<void>;
			reading = ran;
			void ran
				.catch(() => undefined)
				.finally(() => {
					if (reading === ran) reading = undefined;
				});
		},
		person: () => decided,
		reload() {
			deps.persona?.reload();
			settled = null;
			decided = undefined;
			target = undefined;
		},
		stop() {
			stopped = true;
			cancel?.();
			cancel = undefined;
			recheck?.();
			recheck = undefined;
			watching?.();
			watching = undefined;
			if (asking) page.removeEventListener?.('beforeunload', ask);
			asking = false;
			// A read still waiting: its timeout goes with the kernel, which no longer settles.
			for (const clear of timeouts) clear();
			timeouts.clear();
			subscription?.unsubscribe();
			subscription = undefined;
		},
	};
	return parts;
}
