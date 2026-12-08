/**
 * @fileoverview Phase 7's hosted harness (its 10.9; step 11): one in-process server kernel, principal-gated, with the
 * team versions' handlers over a memory store and the CLI's check loaded from its source, and one browser kernel per
 * person, each whose `serverCall` sends as that person and answers the snapshot's `generation` after each call, as
 * `api/kernel/call` does. `kernel/src/builder/team.test.ts` and the runner's `[person: <name>]` share it.
 *
 * A hosted seed (`P7SeedV1` with `people`) writes each draft, its self version and its self install only into its
 * owner's browser (10.9), so in `p7-team` Groceries is Bea's and Ada's browser holds no artifact.
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { type CommandResult, MemoryJournalSink } from '@lushly-dev/afd-core';
import type { IdentityV1 } from '@lushly-dev/loam-manifest';
import { type DataAdapter, MemoryAdapter } from '@lushly-dev/local-db';
import type { AppCheckPortV1 } from '../src/builder/records.js';
import { ARTIFACT_TABLE, type StoredAppArtifactV1 } from '../src/builder/records.js';
import { createKernelParts, type KernelParts } from '../src/kernel.js';
import type { MemberRoleV1 } from '../src/scope/access.js';
import { scopedDeployment, scopedPorts } from '../src/scope/fixtures.js';
import { createFixedEnvironment, createSeededRandom, createSteppingClock } from '../src/session.js';
import type { ServerCallRequestV1, TrustRecordSnapshotV1 } from '../src/trust-records.js';
import type { KernelPorts } from '../src/types.js';
import type { P7SeedV1, SeededDraftV1 } from './p7-drafts.js';
import { builderOptions } from './seeds.js';

export const TEAM_PROVIDER: IdentityV1 = {
	mode: 'provider',
	organization: 'acme',
	path: 'api/auth',
	methods: ['passkey'],
};

/** A hosted `provider` deployment, as phase 6's units hold one: `scopedDeployment`'s apps on the hosted host. */
export const teamDeployment = () =>
	({
		...scopedDeployment(),
		deployment_version: 4,
		host: { kind: 'hosted' as const },
	}) as never;

/** One person's browser: its kernel, store and journal, and a focus, which runs phase 3's 4.3 refresh. */
export interface TeamBrowserV1 {
	person: string;
	parts: KernelParts;
	store: DataAdapter;
	journal: MemoryJournalSink;
	/** The session read a focus runs (phase 3's 4.3): the copy settles before the next call. */
	focus(): Promise<void>;
	/** What the server was sent from this browser, in order. */
	sent: ServerCallRequestV1[];
}

export interface TeamHarnessV1 {
	server: {
		parts: KernelParts;
		store: MemoryAdapter;
		journal: MemoryJournalSink;
		/** The provider's members now: a test removes one or changes a role here. */
		roster: Map<string, MemberRoleV1>;
		/** `command` on the server as `person`, through the principal chain, with the person's role now. */
		call(person: string, command: string, input?: unknown): Promise<CommandResult>;
	};
	/** `person`'s browser, made on first use; `options.store` puts two people in one browser profile. */
	browser(person: string, options?: { store?: DataAdapter }): Promise<TeamBrowserV1>;
	dispose(): Promise<void>;
}

/** The CLI's check, loaded from its source, as `p7-base`'s is. */
let port: Promise<AppCheckPortV1> | undefined;
const checkPort = (): Promise<AppCheckPortV1> => {
	port ??= builderOptions().then((built) => built.appCheck());
	return port;
};

/** Phase 7's hosted lane in this process, its people as `people` gives them (the owner first). */
export async function createTeamHarness(
	people: readonly { id: string; role: MemberRoleV1 }[],
	options: {
		appCheck?: () => Promise<AppCheckPortV1>;
		/**
		 * Run after each read of the roster by the server's team commands (10.2), before it answers: a unit holds an offer
		 * or an answer here, inside the workspace's queue, to change the roster across it.
		 */
		afterRosterRead?: (person: string) => Promise<void>;
	} = {}
): Promise<TeamHarnessV1> {
	const appCheck = options.appCheck ?? checkPort;
	const roster = new Map(people.map((each) => [each.id, each.role]));
	const clock = createSteppingClock();
	const store = new MemoryAdapter();
	const journal = new MemoryJournalSink();
	const auth = Object.assign(new MockAuthAdapter({ clock: { now: clock } }), {
		// The provider's account access by person, as `loam-identity`'s server gives it: the roster read at each call.
		accountFor: (person: string) => ({
			members: async () => {
				// As `readMembers` does: a caller who holds no member row is refused, by a thrown `APIError`'s body code.
				if (!roster.has(person))
					throw Object.assign(new Error('You are not a member of this workspace'), {
						body: { code: 'WORKSPACE_NOT_MEMBER' },
					});
				const read = {
					people: [...roster].map(([id, role]) => ({ id, role, name: id, image: null })),
					total: roster.size,
				};
				await options.afterRosterRead?.(person);
				return read;
			},
			agents: async () => [],
		}),
	});
	const server = await createKernelParts({
		store,
		storeKind: 'memory',
		journal,
		auth: auth as never,
		environment: createFixedEnvironment(),
		host: 'hosted',
		clock,
		random: createSeededRandom('team-server'),
		deployment: teamDeployment(),
		ports: scopedPorts(),
		identity: TEAM_PROVIDER,
		gate: 'principal',
		appCheck,
	});
	await server.kernel.call('shell-info-get');
	const call = async (person: string, command: string, input: unknown = {}) => {
		const admit = server.admitPrincipal;
		const run = server.callAs;
		if (!admit || !run) throw new Error('The server kernel has no principal gate');
		const role = roster.get(person) ?? null;
		const principal = admit({
			actor: { kind: 'human', id: person },
			person,
			role,
			digest: `${person}:${role}`,
		});
		try {
			return await run(principal, command, input, { workspace: 'personal' });
		} finally {
			server.retirePrincipal?.(principal);
		}
	};
	const browsers = new Map<string, TeamBrowserV1>();
	const made: KernelParts[] = [server];
	const browser = async (
		person: string,
		options: { store?: DataAdapter } = {}
	): Promise<TeamBrowserV1> => {
		const held = browsers.get(person);
		if (held && options.store === undefined) return held;
		const browserStore = options.store ?? new MemoryAdapter();
		const browserJournal = new MemoryJournalSink();
		const browserAuth = new MockAuthAdapter({ clock: { now: clock } });
		await browserAuth.signIn({
			method: 'credentials',
			email: person.replace(/^mock-user-/, ''),
			password: 'x',
		});
		const listeners = new Set<() => void>();
		const sent: ServerCallRequestV1[] = [];
		const builder = await builderOptions();
		// What `api/kernel/call` answers (phase 6's 6.2): the result, and the person's snapshot digest after it.
		const serverCall: NonNullable<KernelPorts['serverCall']> = async (request) => {
			sent.push(structuredClone(request));
			if (request.person !== undefined && request.person !== person)
				return {
					result: {
						success: false,
						error: {
							code: 'SESSION_CHANGED',
							message: 'The session is now another person’s',
							suggestion: 'Reload',
						},
					},
				};
			const result = await call(person, request.command, request.input);
			const snapshot = await call(person, 'trust-record-snapshot', {});
			const generation = snapshot.success
				? (snapshot.data as TrustRecordSnapshotV1).generation
				: '';
			return { result, generation };
		};
		const parts = await createKernelParts({
			store: browserStore,
			storeKind: 'memory',
			journal: browserJournal,
			auth: browserAuth,
			environment: createFixedEnvironment(),
			host: 'browser',
			clock,
			random: createSeededRandom(`team-browser-${person}`),
			deployment: teamDeployment(),
			ports: {
				...scopedPorts(),
				serverCall,
				openHandlerWorker: builder.openHandlerWorker,
				watchMembership(listener) {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
			},
			identity: TEAM_PROVIDER,
			membership: { mode: 'provider', members: new Map(roster), digest: 'team' },
			appCheck,
		});
		made.push(parts);
		await parts.kernel.call('shell-info-get');
		const opened: TeamBrowserV1 = {
			person,
			parts,
			store: browserStore,
			journal: browserJournal,
			sent,
			async focus() {
				for (const listener of listeners) listener();
				// The next call waits for what the refresh queued, as a person's next gesture does (phase 3's 4.4).
				await parts.kernel.call('shell-info-get');
			},
		};
		if (options.store === undefined) browsers.set(person, opened);
		return opened;
	};
	return {
		server: { parts: server, store, journal, roster, call },
		browser,
		async dispose() {
			for (const parts of made.reverse()) await parts.kernel.dispose();
		},
	};
}

/**
 * Write `draft` into its owner's browser as a checked draft, as `p7-base` does, and publish its version 1 to them
 * when `publish` says so (10.9's per-browser seed).
 */
export async function seedDraft(
	browser: TeamBrowserV1,
	draft: SeededDraftV1,
	publish: boolean
): Promise<void> {
	if (draft.owner !== browser.person)
		throw new Error(
			`${draft.id} is ${draft.owner}'s, so it is not seeded into ${browser.person}'s browser`
		);
	const at = new Date(3).toISOString();
	const row: StoredAppArtifactV1 = {
		id: draft.id,
		workspace: 'personal',
		instance: draft.instance,
		title: draft.title,
		owner: draft.owner,
		draft: 'editing',
		publication: 'none',
		revision: draft.revision,
		files: { ...draft.files },
		check: null,
		versions: 0,
		createdAt: at,
		updatedAt: at,
	};
	await browser.store.create(ARTIFACT_TABLE, row as never);
	const checked = await browser.parts.kernel.call('app-check', { artifact: draft.id });
	if (!checked.success || (checked.data as { report: { ok: boolean } }).report.ok !== true)
		throw new Error(`seed: app-check of ${draft.id}: ${JSON.stringify(checked)}`);
	if (!publish) return;
	const published = await browser.parts.kernel.call('app-publish', {
		artifact: draft.id,
		revision: draft.revision,
		changelog: 'First version.',
	});
	if (!published.success)
		throw new Error(`seed: app-publish of ${draft.id}: ${JSON.stringify(published)}`);
}

/** A hosted seed of phase 7's (`p7-team`): its people, and each draft in its owner's browser. */
export async function seedTeam(seed: P7SeedV1): Promise<TeamHarnessV1> {
	if (seed.lane !== 'hosted' || !seed.people) throw new Error('Not a hosted seed');
	const harness = await createTeamHarness(seed.people);
	for (const draft of seed.drafts) {
		const owner = await harness.browser(draft.owner);
		await seedDraft(owner, draft, seed.publishedToSelf.includes(draft.id));
	}
	for (const person of seed.people) await harness.browser(person.id);
	return harness;
}
