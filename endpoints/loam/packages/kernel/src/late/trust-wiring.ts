/**
 * @fileoverview Where `late/` meets phase 6's trust records (its 6.1, 6.3, 6.4; step 5) and phase 5's step 16 (10.1):
 * on the server's kernel, `trust-record-snapshot`, `trust-record-migrate`, and `persona-list`'s `default`; in a hosted
 * `provider` deployment's browser, or a replay of one, the `late-hosted` chunk's routing, migration and copy. Each loads
 * only where it is used; anywhere else nothing changes, and every command keeps its phase 3 handler (P6-E3).
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { AnyZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { NotificationV1 } from '@lushly-dev/loam-sdk';
import type { HostedDeps, HostedParts } from '../identity/hosted.js';
import { projectionBacksPort } from '../identity/hosted-host.js';
import type { SessionSettle } from '../identity/session-settle.js';
import type { AccessActorV1 } from '../scope/access.js';
import type { LateScope } from '../scope/middleware.js';
import type { Experiments } from '../settings/experiments.js';
import type { Settings } from '../settings/types.js';
import { DOCUMENT_KIT } from './command-kit.js';
import type { LateCommandDeps } from './index.js';

/** The settles the server's kernel does not register (9.5): it holds no person's session or membership. */
export const SERVER_UNSETTLED: readonly string[] = Object.freeze([
	'session-settle',
	'membership-settle',
]);

/** Registered with the shell's own, though `SHELL_COMMAND_NAMES` does not name them: the server's alone (6.1, 10.1.3). */
export const TRUST_COMMAND_NAMES: readonly string[] = Object.freeze([
	'trust-record-snapshot',
	'trust-record-migrate',
	// Phase 7's step 11 (its 10.3): the offer `app-publish-team` sends, which no browser registers.
	'app-version-offer',
	// Phase 7's step 16 (its 13.2): the automations' internal operations, which no browser registers.
	'app-event-append',
	'automation-claim',
	'automation-settle',
	'automation-run-list',
]);

/** What `late/` built that the wiring reads. */
export interface TrustWiringParts {
	/** The `agent-member` cache, and the hold on the browser's own suspensions: the server's hook makes them here (A4). */
	agentMembers: { cache: HostedDeps['agents']; holdSettles(): void };
	/**
	 * The kernel's hearing of the adapter, absent on the server: a routed write skips its membership re-read (phase 3's
	 * 7.6), since the server reads the person's member row for that very request, so the server decides it, or the shell
	 * hears `SERVER_UNAVAILABLE` (6.1).
	 */
	sessions?: Pick<SessionSettle, 'reread' | 'rereadsBefore' | 'follow'> | undefined;
	/** The identity commands, whose `humanRequired` the session's line −1 runs first: A6 joins it. */
	identityCommands: {
		humanRequired(
			call: CommandContext,
			name: string,
			input?: unknown
		): CommandResult<never> | undefined;
	};
	settings: Pick<Settings, 'serialize' | 'readLimits' | 'readCopilotLimits'>;
	experiments: Pick<Experiments, 'declaredDigest' | 'refresh'>;
	recordId(person: string | undefined): string;
	personKey(actor: AccessActorV1): string | undefined;
	onConfirmationSettled?:
		| ((
				state: 'asked' | 'confirmed' | 'declined' | 'withdrawn' | 'expired',
				row: NotificationV1
		  ) => void | Promise<void>)
		| undefined;
	onConfirmationsRefreshed?: ((rows: readonly NotificationV1[]) => void) | undefined;
	taintOf?: ((session: string) => Promise<string[]>) | undefined;
	noteInbox?: ((context: CommandContext) => void) | undefined;
	shellPerson(): string | undefined;
	lateScope: Pick<LateScope, 'applyScopeChange'>;
	sha256(text: string): Promise<string>;
	/** Phase 7's team copy (its 10.5), the builder's. */
	team?: HostedDeps['team'];
	/** Phase 7's automations (its 13.2): their server definitions, on the server's kernel. */
	automations?: Pick<
		import('../automations/automation-commands.js').AutomationParts,
		'serverCommands'
	>;
	teamLock?: HostedDeps['teamLock'];
	/** Its step 13 (10.5, 10.6): the refused snapshot's stop, and `app-revoke`'s answer written here. */
	teamStale?: HostedDeps['teamStale'];
	afterAnswer?: HostedDeps['afterAnswer'];
}

/** What `late/` asks of the wiring after it has run; absent where nothing is routed. */
export type TrustWiring = Pick<
	HostedParts,
	| 'recorded'
	| 'routed'
	| 'servesPhase4'
	| 'servesCopilot'
	| 'copilotRouted'
	| 'after'
	| 'begin'
	| 'stop'
	| 'connected'
	| 'send'
	| 'ownCopy'
>;

/**
 * Wire phase 6's trust records and phase 5 step 16's server-authoritative phase 4 records into `byName`, the late
 * commands by name, before they are registered. Returns the browser's routing parts, or undefined on the server and
 * wherever nothing is routed.
 */
export async function wireTrustRecords(
	byName: Map<string, AnyZodCommandDefinition>,
	deps: LateCommandDeps,
	built: TrustWiringParts
): Promise<TrustWiring | undefined> {
	const workspace = deps.scope.workspace.id;
	if (deps.gated) {
		const { createTrustMigrate, createTrustSnapshot, defaultPersonaOnly, wireTeamVersions } =
			await import('./server-parts.js');
		// Phase 7's team versions (its 10.5), in a hosted `provider` deployment only: they replace the builder's names.
		const team =
			deps.identity?.mode === 'provider'
				? wireTeamVersions(byName, deps, built.personKey)
				: undefined;
		// Phase 7's automations (its 13.2): the records, the stream, the claims and the runs, for the session's person.
		if (deps.identity?.mode === 'provider' && built.automations)
			for (const command of await built.automations.serverCommands(built.personKey))
				byName.set(command.name, command);
		const serverDeps = {
			teamVersions: team,
			definitionOf: (name: string) => byName.get(name),
			workspace,
			store: deps.store,
			allows: (actor: AccessActorV1, scope: { workspace: string; project?: string }) =>
				deps.scope.allows(actor, scope),
			personKey: built.personKey,
			recordId: built.recordId,
			serializeSettings: <T>(work: () => Promise<T>) => built.settings.serialize(work),
			declaredDigest: (fullId: string) => built.experiments.declaredDigest(fullId),
			digest: built.sha256,
			kit: DOCUMENT_KIT,
		};
		const snapshot = createTrustSnapshot(serverDeps);
		const migrate = createTrustMigrate(serverDeps);
		byName.set(snapshot.name, snapshot);
		byName.set(migrate.name, migrate);
		const personas = byName.get('persona-list');
		if (personas) byName.set('persona-list', defaultPersonaOnly(personas));
		return undefined;
	}
	const ports = deps.identityPorts ?? deps.ports;
	const hostedReplay =
		(deps.internals as { hostedReplay?: boolean } | undefined)?.hostedReplay === true;
	if (deps.identity?.mode !== 'provider' || (!ports?.serverCall && !hostedReplay)) return undefined;
	// Given a deployment or a boot, only one naming `hosted` routes, whatever port the host gives (6.1; #3833); a kernel
	// given neither is not told its host, so its port decides (`projectionBacksPort`).
	if (!hostedReplay && !projectionBacksPort(deps)) return undefined;
	const loadChunk = deps.loadChunk ?? (<T>(load: () => Promise<T>) => load());
	const { createHostedParts } = await loadChunk(() => import('../identity/hosted.js'));
	const parts = createHostedParts({
		store: deps.store,
		scope: deps.scope,
		agents: built.agentMembers.cache,
		serverCall: hostedReplay ? undefined : ports?.serverCall,
		copilotCall: hostedReplay ? undefined : ports?.copilotCall,
		taintOf: built.taintOf,
		noteInbox: built.noteInbox,
		runBoot: deps.runBoot,
		replaying: () => deps.internals?.replaying === true,
		follow: (job) => built.sessions?.follow(job),
		person: built.shellPerson,
		leave: (context) => built.lateScope.applyScopeChange({ workspace }, 'actor', context),
		watch: ports?.watchMembership?.bind(ports),
		strip: (message) =>
			deps.overlays.setGlobal(
				'trust-records',
				message === null ? null : { id: 'trust-records', message, tone: 'warning' }
			),
		journalBytes: () => deps.limits?.values().journalEntryBytes ?? Number.POSITIVE_INFINITY,
		serializeSettings: (work) => built.settings.serialize(work),
		followTrust: () => deps.apps().followTrust?.(),
		onSettled: async () => {
			await built.settings.readLimits();
			await built.settings.readCopilotLimits();
			await built.experiments.refresh();
		},
		onConfirmationSettled: built.onConfirmationSettled,
		onConfirmationsRefreshed: built.onConfirmationsRefreshed,
		team: built.team,
		teamLock: built.teamLock,
		teamStale: built.teamStale,
		afterAnswer: built.afterAnswer,
		kit: DOCUMENT_KIT,
	});
	byName.set(parts.settle.name, parts.settle);
	// The server suspends a removed sponsor's agent members (A4): the browser's own settle would write the copy (6.1).
	built.agentMembers.holdSettles();
	// A replay follows each period's host and routing version, from each apply it replays (A5, 10.1.7).
	const apply = byName.get('workspace-deployment-apply');
	if (apply && hostedReplay)
		byName.set('workspace-deployment-apply', {
			...apply,
			handler: (input: unknown, context: CommandContext) => {
				parts.applied(input);
				return apply.handler(input as never, context);
			},
		} as AnyZodCommandDefinition);
	const sessions = built.sessions;
	if (sessions) {
		const reread = sessions.reread.bind(sessions);
		const rereadsBefore = sessions.rereadsBefore.bind(sessions);
		sessions.reread = (name, input) =>
			parts.routed(name, input) ? Promise.resolve(undefined) : reread(name, input);
		sessions.rereadsBefore = (name, input) =>
			!parts.routed(name, input) && rereadsBefore(name, input);
	}
	// A6 before anything else decides the call: the session's line −1 reads `humanRequired` at each call.
	const held = built.identityCommands.humanRequired.bind(built.identityCommands);
	built.identityCommands.humanRequired = (call, name, input) =>
		held(call, name, input) ?? parts.agentRefusal(call, name, input);
	for (const [name, command] of byName) byName.set(name, parts.route(command));
	return parts;
}

/**
 * The projection stage B applies, naming the host and routing version when the browser routes: the apply's journaled
 * input is what a replay reads both from (A5, 10.1.7).
 */
export const withHost = <
	T extends { host?: { kind: 'static' | 'hosted' | 'desktop' }; hostedRoutingVersion?: number },
>(
	trust: TrustWiring | undefined,
	projection: T
): T =>
	trust
		? {
				...projection,
				host: projection.host ?? { kind: 'hosted' as const },
				hostedRoutingVersion: trust.servesCopilot() ? 3 : 2,
			}
		: projection;

/** The scope middleware's preparation of a call, skipped for a routed write: the server prepares it (6.1). */
export const preparedUnlessRouted =
	(
		trust: () => TrustWiring | undefined,
		prepare: (
			name: string,
			input: unknown,
			call: CommandContext
		) => Promise<CommandResult<never> | undefined>
	) =>
	(name: string, input: unknown, call: CommandContext) =>
		trust()?.routed(name, input) ? Promise.resolve(undefined) : prepare(name, input, call);
