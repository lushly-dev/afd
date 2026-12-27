/**
 * @fileoverview Every shell command's definition but the boot commands' (phase 2 specification, 2.3),
 * in a chunk that loads after the first frame: the view-state and auth commands with them, on Zod Mini.
 */

import { createAuthMutationCommands } from '@lushly-dev/afd-auth/commands';
import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { AnyZodCommandDefinition, ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { DirectCommandRegistry } from '@lushly-dev/afd-server/direct';
import { ICONS_V1 } from '@lushly-dev/loam-manifest';
import * as z from 'zod/mini';
import { APPEARANCE_DENSITIES, APPEARANCE_THEMES } from '../appearance.js';
import { createAppCommands } from '../apps/app-commands.js';
import { appCallable } from '../apps/port-callable.js';
import { createPortRefusals } from '../apps/port-refusals.js';
import { BOOT_ONLY, INTERNAL_COMMANDS, type InboundFactsV1 } from '../commands.js';
import type { CopilotParts } from '../copilot/commands.js';
import { createDocumentCheck, DOCUMENT_TABLE } from '../documents/document-types.js';
import type { EditorParts } from '../documents/editor-commands.js';
import type { EditorDraftsV1 } from '../documents/editor-state.js';
import { createDocumentIndex, createLinkCommands, expireLinks } from '../documents/links.js';
import { createNewParts } from '../documents/new-list.js';
import { createDocumentRows, type DocumentRows } from '../documents/palette-documents.js';
import {
	agentActor,
	createAuthGate,
	membershipUnavailable,
	SIGNED_OUT_COMMANDS,
	sessionChanged,
} from '../identity/auth-gate.js';
import { PERSON_SESSION } from '../identity/person-session.js';
import { personalWrites } from '../identity/personal-writes.js';
import type { SessionSettle } from '../identity/session-settle.js';
import { journalsCommand } from '../journal-redact.js';
import { SHELL_KEY_ACTIONS } from '../keybindings.js';
import { createDefaultLayout } from '../layout.js';
import { createOverlayCommands, openerOf, ownerTitle } from '../overlays/commands.js';
import { AGENT_PUSH_RATE, APP_PUSH_RATE, createPushRate } from '../overlays/push-rate.js';
import { createPaletteIndex } from '../palette-index.js';
import { type AccessActorV1, decideAccess, personKey, personOf } from '../scope/access.js';
import { archivedRefusal, canOpen, setMain, writeThrough } from '../scope/main-state.js';
import { sessionActor } from '../scope/middleware.js';
import { isOwner, teamListed } from '../scope/owners.js';
import { createProjectSummaryCommand } from '../scope/project-summary.js';
import type { QueuedTicket } from '../scope/runtime.js';
import { createScopeCommands, LIST_KIT, UNAPPLIED } from '../scope/scope-commands.js';
import { createShellStores } from '../scope/stores.js';
import { emptyMeets } from '../settings/empty-meets.js';
import { experimentHost, isManifestTypeGated, sha256 } from '../settings/experiment-host.js';
import type { Experiments } from '../settings/experiments.js';
import type { Settings } from '../settings/settings.js';
import { type TabSync, wireTabSync } from '../settings/tab-sync.js';
import { SHELL_COMMAND_NAMES } from '../shell-command-names.js';
import { canonicalJson } from '../trust-records.js';
import type { AppsLoad } from '../types.js';
import { type AppliedProjection, applyDeployment } from './apply-deployment.js';
import { DOCUMENT_KIT } from './command-kit.js';
import { busLocal, createBus } from './events.js';
import { wirePagehideSaves } from './pagehide-saves.js';
import { createLateScope, documentChainOf } from './scope-change.js';
import { createShellCommands, paletteGroupOf } from './shell-commands.js';
import { createShellOpen, type ShellOpenParts } from './shell-open.js';
import {
	preparedUnlessRouted,
	SERVER_UNSETTLED,
	TRUST_COMMAND_NAMES,
	type TrustWiring,
	wireTrustRecords,
	withHost,
} from './trust-wiring.js';

/** `DOCUMENTS_LAYOUT_ID` literal, avoiding an extra first-paint export (`literals.test.ts` holds equal). */
export const DOCUMENTS_LAYOUT = 'loam.layout.~documents';

import { landsInInbox, type OverlayOwner, SHELL } from '../overlays/store.js';
import type { Confirmations } from '../settings/confirmations.js';
import { overBound } from '../settings/input-bound.js';
import type { ActionVerdict } from '../settings/notifications.js';
import { withActivity } from './activity.js';
import { confirmPromptFor, copilotPartsOf, genericAskedFor, heldByOf } from './copilot-wiring.js';
import { createJournalWrappers } from './journal-wrappers.js';
import { buildMcpOptions, connectionList, hiddenApps, inboundFacts } from './mcp-options.js';
import { createMountedApprovals } from './mounted-approvals.js';
import { createPacksRuntime, packPromptBindings } from './packs.js';
import { createShellKeyCommands } from './shell-key-commands.js';
import { createTasks } from './tasks.js';
import type { LateCommandDeps, LateParts, Presented } from './types.js';

export { createOverlayStore } from '../overlays/store.js';
export { withBootActions } from './boot-actions.js';
export {
	type AppliedProjection,
	applyDeployment,
	type LateCommandDeps,
	type LateParts,
	PERSON_SESSION,
};

/** The signed-out commands as a set, the palette's filter on a signed-out `provider` page (2.1). */
const SIGNED_OUT_SET: ReadonlySet<string> = new Set(SIGNED_OUT_COMMANDS);
/** JSON with object keys sorted at every level, as AFD's journal digests it: a turn's call's `inputDigest` (phase 5's 3.4). */
const canonical = canonicalJson;
/** Report a failure of stage B's own work, which fails alone (2.2). */
const reportLate = (cause: unknown): void =>
	(globalThis as { reportError?: (error: unknown) => void }).reportError?.(cause);

/**
 * The late parts, once the `late-documents` chunk has loaded: its `document-*` definitions are awaited
 * here, inside `loadLate`, so they register in stage B with the rest (phase 2 specification, 2.4).
 */
export async function createLateParts(
	boot: readonly ZodCommandDefinition[],
	deps: LateCommandDeps
): Promise<LateParts> {
	// The palette's titles are read again after any record is written (documents specification, 8.2).
	let rows: DocumentRows | undefined;
	const documents = createDocumentCheck({ ...deps, changed: () => rows?.changed() });
	rows = createDocumentRows(
		deps.store,
		deps.scope,
		(type) => documents.types().types.get(type)?.title
	);
	const loadChunk = deps.loadChunk ?? (<T>(load: () => Promise<T>) => load());
	// The late load's chunks, awaited together in `loadLate` (stage B); one failing fails it whole (documents spec, Status, 9
	// and 14). The third, `late-identity`: the adapter's hearing, with `session-settle` (phase 3 specification, 4.4, 13).
	const [
		{ createDocumentCommands, trashBefore },
		{ createEditorParts },
		{
			createAgentMembers,
			createSessionSettle,
			createIdentityCommands,
			createMemberCommands,
			createPersona,
			createProjectReviewCommand,
			HUMAN_COMMANDS,
			MEMBERSHIP_CHANGING_COMMANDS,
			OWNER_COMMANDS,
			PROVIDER_COMMANDS,
		},
		// Phase 4's `late-settings` (its section 1): the settings commands and their pure rules, beside `late-identity`.
		{
			createSettings,
			createNotifications,
			createAutonomy,
			createExperiments,
			createConfirmations,
			bucketOf,
			clientOpener,
			createKeybindingCommands,
			createLimitCommands,
			KEYBINDING_RESOLVER,
			limitNotice,
			isHumanGesture,
			orphanNotice,
			orphanRecipients,
		},
		// Phase 7's step 4: builder artifacts, draft store and kit allow-list, in its own dynamic chunk.
		{ createArtifactParts },
		{ automationPartsOf, humanOnlyOf, personOrLocalOf },
		localWorkspaceModule,
		// Phase 7's step 15: a kit document's content and its two commands (13.1), a chunk of their own.
		{ createKitContent },
		// `project-work-list` (#5769): definition in its own chunk so `late-settings` keeps room; rows load on first call.
		{ createProjectWorkCommand },
	] = await Promise.all([
		loadChunk(() => import('../documents/documents.js')),
		loadChunk(() => import('../documents/editor-commands.js')),
		loadChunk(() => import('../identity/session-settle.js')),
		loadChunk(() => import('../settings/settings.js')),
		loadChunk(() => import('../builder/artifacts.js')),
		loadChunk(() => import('./automation-wiring.js')),
		deps.localWorkspace ? loadChunk(() => import('./local-workspace-commands.js')) : undefined,
		loadChunk(() => import('../documents/kit-content.js')),
		loadChunk(() => import('../scope/project-work.js')),
	]);
	// The copilot's records and commands, `late-copilot`, beside them (phase 5 specification, 2 and 3.5).
	const { createCopilotParts } = await loadChunk(() => import('../copilot/commands.js'));
	/**
	 * The kernel disposed while the load awaited: it ends there, reading and writing nothing more, and the kernel's
	 * `loadLate`, which knows it is disposed, says nothing of it (step 7's fifth and sixth rounds, 1 and 2).
	 */
	const endIfDisposed = () => {
		if (deps.disposed?.()) throw new Error('The kernel was disposed');
	};
	endIfDisposed();
	const packs = createPacksRuntime({ scope: deps.scope });
	/** The connections of agents outside Loam, which the desktop's dispatcher fills (phase 6's 10.8). */
	const connections: InboundFactsV1['connections'] = {};
	/** The registries `copy: 'preview'` reaches, by interface, built again once a preview opens or ends (7.2). */
	let previewRegistries: Map<string, DirectCommandRegistry> | undefined;
	const shellPersonOrLocal = personOrLocalOf(deps, () => shellPerson());
	const humanOnly = humanOnlyOf(HUMAN_COMMANDS, OWNER_COMMANDS);
	const builder = createArtifactParts({
		...deps,
		isHostedOwner: (person, call) => {
			const m = deps.scope.membershipOf(call);
			return m.mode === 'provider' && isOwner(m, person);
		},
		replaying: () => deps.internals?.replaying === true,
		kit: DOCUMENT_KIT,
		// Step 6's preview (phase 7's 3.7, 7.2) reads the kernel's own of these, in the builder's chunk.
		preview: deps,
		previewChanged: () => {
			previewRegistries = undefined;
		},
		// Step 8: whose installed versions load with the apps (phase 7's section 10).
		person: shellPersonOrLocal,
		// Step 11: the hosted wiring and the shell's notices (phase 7's 10.1, 10.5).
		trust: () => trust,
		notice: (context, person, fields) => notifications.shellNotice(context, person, fields),
	});
	const kitContent = createKitContent(
		{ ...deps, check: documents, artifactOf: builder.artifactOf },
		DOCUMENT_KIT
	);
	let trust: TrustWiring | undefined; // Phase 6's trust records (6.1, 6.3, A5), wired once the commands are built.
	const automations = automationPartsOf(deps, {
		person: shellPersonOrLocal,
		humanOnly,
		artifactOf: (instance) => builder.installedArtifactOf(instance),
		trust: () => trust,
		sanitizeCode: (command, code) => copilot.sanitizeCode(command, code),
		shellNotice: (context, person, fields) => notifications.shellNotice(context, person, fields),
	});
	let editor: EditorParts | undefined;
	const tasks = createTasks({ deps, definitionOf: (name) => definitionOf(name) });
	const copilot: CopilotParts = copilotPartsOf(createCopilotParts, deps, documents, {
		linksOf: (document) => index.of(document),
		settings: () => settings,
		autonomy: () => autonomy,
		confirmations: () => confirmations,
		definitionOf: (name) => definitionOf(name),
		confirmPromptOf: (name) => confirmPromptOf(name),
		digest: (value) => sha256(canonical(value)),
		humanOnly,
		personSession: (name) => PERSON_SESSION.includes(name),
		isDesktop: () =>
			desktop ||
			deps.host === 'desktop' ||
			typeof (globalThis as { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__
				?.invoke === 'function',
		packs: () => packs,
		deferredToServer: (name, input, context) => trust?.copilotRouted(name, input, context) === true,
		canWithdrawServer: () => deps.internals?.replaying !== true && trust?.servesCopilot() === true,
		editorOwner: () => editor?.owner(),
		builder,
		automations,
		taskPreflight: tasks.preflight,
		taskCancelPreflight: tasks.cancelPreflight,
	});
	/** A command's definition, an app's or the shell's, for 6.1's destructive and approval-held bound. */
	const definitionOf = (name: string): AnyZodCommandDefinition | undefined =>
		deps.apps().commands.find((each) => each.name === name) ??
		byName.get(name) ??
		deps.definitionOf?.(name) ??
		// A preview's, which only `copy: 'preview'` reaches and whose name no loaded app holds (3.7).
		builder.previewDefinitionOf(name);
	/** A native or view app's `confirm_prompt` (phase 4's 7.2); a mounted tool's is refused. */
	const confirmPromptOf = (command: string) => confirmPromptFor(deps.apps(), command);
	// The port reads its list from here, so `apps` does not hold it (2.4): set once both chunks load, before any app.
	deps.scope.callable = appCallable;
	let sessions: SessionSettle | undefined;
	let settings: Settings | undefined;
	let experiments: Experiments | undefined;
	let tabSync: TabSync | undefined;
	/** The person the shell is for: the last settle's once there is one, the adapter's until then (4.4, B2). */
	const shellPerson = (): string | undefined => {
		// The server's kernel is for no one person and reads no adapter (9.5).
		if (deps.gated) return undefined;
		const settledFor = sessions?.person();
		return settledFor === undefined
			? personKey(sessionActor(deps.auth, deps.clock))
			: (settledFor ?? undefined);
	};
	const bus = createBus(deps, shellPerson);
	const { store: pagehideSaves, scheduleDrain } = wirePagehideSaves(
		deps,
		documents,
		shellPerson,
		reportLate
	);
	// Keyed by the person the shell is for, once `session-settle` is built; the adapter's until then (4.4, B2).
	const quiet =
		deps.personal && personalWrites(deps.personal, deps.store, deps.viewState, shellPerson);
	// Agent members (phase 3 specification, 8): the `agent-member` table, which line 4 of the access decision reads
	// (3.3), and its commands. Boot's own `runBoot` journals the sponsor's read and the suspensions, top-level (4.4).
	const agentMembers = createAgentMembers({
		auth: deps.auth,
		gated: deps.gated === true,
		identity: deps.identity,
		store: deps.store,
		scope: deps.scope,
		runBoot: deps.runBoot,
		replaying: () => deps.internals?.replaying === true,
		// The shell's window for restoring what was removed, the workspace's `trashDays` (documents specification, 4.1).
		undoWindowMs: async () => ((await stores.workspace())?.trashDays ?? 30) * 86_400_000,
		kit: { ...DOCUMENT_KIT, decideAccess, isOwner, membershipUnavailable },
	});
	await agentMembers.cache.load(deps.store);
	endIfDisposed();
	deps.scope.agents = agentMembers.cache;
	/** `shell-open`'s, told of each call's moves of main (9.3); made with the commands below. */
	let shellOpen: ShellOpenParts | undefined;
	// `loam.layout.~documents` declares the inspector while the editor owner, the active tab's plugin, has a
	// type with one (5.1): recomputed after a call that may move the active tab, main or the scope, and at boot.
	let inspector = false;
	const declare = async () => {
		const owner = await editor?.owner();
		const has = [...documents.types().types.values()].some(
			(type) => type.instance === owner && type.surfaces.includes('inspector')
		);
		if (has === inspector) return;
		inspector = has;
		deps.state.registerAppLayout(
			'~documents',
			createDefaultLayout(),
			new Set(has ? ['sidebar', 'inspector'] : ['sidebar'])
		);
	};
	// Step 3's identity commands (4.6, 5.2); in `local` mode the Mock's capabilities are attached first (4.1).
	const identityCommands = await createIdentityCommands({
		auth: deps.auth,
		identity: deps.identity,
		kit: DOCUMENT_KIT,
	});
	endIfDisposed();
	// Step 4's account and member commands (5.1, 5.3, 5.4, 7.2), decided on the membership the kernel holds.
	const memberCommands = createMemberCommands({
		auth: deps.auth,
		identity: deps.identity,
		kit: { ...DOCUMENT_KIT, personKey, isOwner },
		membership: (context) => deps.scope.membershipOf(context),
		// `account-agent-update`'s projects (9.2, #2784): one the call's person may enter, by id or slug, else none.
		enterable: (ref, context) => {
			const found = deps.scope.project(ref);
			const person = personKey(context.actor as AccessActorV1);
			return found &&
				person !== undefined &&
				deps.scope.allows(
					{ kind: 'human', id: person },
					{ workspace: deps.scope.workspace.id, project: found.id }
				)
				? found.id
				: undefined;
		},
		gated: deps.gated === true,
		agents: agentMembers,
		// Step 5's persona, built below: what other members see, and the active persona's id (step 5's deviation 8).
		personas: {
			presentationOf: (person) => persona.presentationOf(person),
			activeOf: async (person) => (await persona.recordOf(person))?.id ?? 'default',
		},
		lifecycle: {
			deps,
			clearStagedSaves: pagehideSaves.purge,
			// Phase 7's 10.7: a purge deletes a team copy no install names under the lock every install takes.
			teamLock: builder.teamLock,
		},
	});
	/** `appearance-set`'s handler, once the commands are built: `persona-set` applies a persona's through it (6.2). */
	let appearance: AnyZodCommandDefinition | undefined;
	// Persona (phase 3 specification, 6): the commands, each person's active persona, and its emphasis.
	const persona = createPersona({
		store: deps.store,
		scope: deps.scope,
		apps: deps.apps,
		personas: deps.personas ?? new Map(),
		icons: ICONS_V1,
		themes: APPEARANCE_THEMES,
		densities: APPEARANCE_DENSITIES,
		canOpen: (instance, project) => canOpen(deps.apps(), deps.scope, instance, project),
		setMain: (main) => setMain(deps.viewState, main),
		appearance: (patch, context) =>
			(appearance as AnyZodCommandDefinition).handler(patch, context) as Promise<CommandResult>,
		kit: DOCUMENT_KIT,
	});
	const lateScope = createLateScope({
		...deps,
		recorded: PROVIDER_COMMANDS,
		recordedCall: (name, input, context) =>
			agentMembers.recordedCall(name, input) || trust?.recorded(name, input, context) === true,
		session: () => sessions,
		prepare: preparedUnlessRouted(() => trust, agentMembers.prepare),
		documents,
		async settle(name, call) {
			// Page state after a call (editor, settings, inspector); the server holds no page (9.5).
			if (deps.gated) return;
			// The person's settings, and so the appearance the shell paints, follow a change of person (phase 4's 3.6).
			await settings?.follow();
			// The gates follow the person too, and an unload waiting on a dirty tab completes once it is saved (5.3, R14).
			const person = shellPerson();
			if (experiments && (person !== gatesPerson || experiments.waiting())) {
				const changed = person !== gatesPerson;
				gatesPerson = person;
				await experiments.refresh(call);
				if (changed) sessions?.follow(() => settleExperiments());
			}
			await editor?.settle(name, call);
			const s = deps.scope.seen.get(call.traceId as string);
			shellOpen?.settled(name, s, call.traceId);
			if (/^(editor-|document-)/.test(name) || s?.mainChanged || s?.scopeChanged || s?.experiments)
				await declare();
		},
	});
	// The editor area's dirty tabs and selections, made here so a change of person can move them (4.5).
	const drafts: EditorDraftsV1 = { dirty: new Map(), selections: new Map() };
	/** The person the gates were last read for (phase 4's 5.3). */
	let gatesPerson: string | undefined;
	const editorParts = createEditorParts(
		{
			...deps,
			lateScope,
			check: documents,
			drafts,
			isTypeGated: (type) => isManifestTypeGated(deps.apps(), experiments, type),
			// The active tab's owner and type, which a binding's `when` reads (phase 4 specification, 8.1).
			...(deps.keybindings ? { editorHeld: (held) => deps.keybindings?.setEditor(held) } : {}),
		},
		DOCUMENT_KIT
	);
	editor = editorParts;
	/** Whether `startInstances` has run once (after first paint), so a change of person rediscovers (#3834). */
	let instancesStarted = false;
	/** Set by `session-settle`'s `change(to)` when another person arrives (`null` clears); consumed in `authGate.after`. */
	let rediscoverAfterAuth = false;
	// The server reads each person's membership per request and hears no adapter (9.5): no session logic at all.
	if (!deps.gated)
		sessions = createSessionSettle({
			...deps,
			ports: deps.identityPorts ?? deps.ports,
			identityCommands,
			persona,
			agents: agentMembers,
			lateScope,
			drafts,
			ensureEditor: (project) => editorParts.ensure(project),
			// Phase 4's 7.2: a change of person withdraws the leaving person's pending confirmations, built below.
			// And ends the leaving person's previews (phase 7's 7.2: this person's session only).
			personLeft: (person, context) => {
				builder.endPreviews();
				return confirmations.withdraw(context, () => true, person, true);
			},
			// Phase 6 (#3834): a person-changing settle or sign-in rediscovers mounted instances once `startInstances` has run.
			onPersonChange: (person) => {
				rediscoverAfterAuth = person !== null;
			},
			kit: {
				define: DOCUMENT_KIT.define,
				success: DOCUMENT_KIT.success,
				z: DOCUMENT_KIT.z,
				actor: () => sessionActor(deps.auth, deps.clock),
				personKey,
				ticket: (call) =>
					(call as unknown as Record<symbol, QueuedTicket | undefined>)[deps.queued],
				sessionChanged,
				membershipUnavailable,
				marked: DOCUMENT_KIT.marked,
				internal: INTERNAL_COMMANDS,
			},
			...(quiet ? { quiet } : {}),
		});
	if (deps.disposed?.()) sessions?.stop();
	// The kernel's `dispose` destroys the view state last: the listener and the timer stop with it.
	const destroy = deps.viewState.destroy.bind(deps.viewState);
	deps.viewState.destroy = () => {
		sessions?.stop();
		trust?.stop();
		tabSync?.stop();
		settings?.stop();
		experiments?.stop();
		automations.stop();
		return destroy();
	};
	// The active scope's editor record registers in stage B, read then (documents specification, 6; stage A drops it);
	// each person's `loam.new.recent~<actor>` on their first use, read before anything writes it (7).
	const created = createNewParts({ ...deps, check: documents });
	// The link index, built by one `list` at its first read, and kept by the link commands and expiry (9.3).
	const index = createDocumentIndex(deps.store);
	await editor.ensure(deps.scope.active().project);
	endIfDisposed();
	await declare();
	endIfDisposed();
	/** Whether the store holds the booted projection's entries, so a new workspace row may claim it. */
	let applied = false;
	/** Whether the applied projection's host is the desktop, as `shell-info-get` says (phase 6 specification, 10.1). */
	let desktop = false;
	const stores = createShellStores(deps.store, deps.scope);
	const provider = deps.identity?.mode === 'provider';
	/**
	 * The deployment's host kind (phase 6 specification, 3.3), decided apart from its apps: a deployment the kernel was
	 * given names it at once, a version 4 file by its `host` and an older one `static`. A boot decides it from
	 * `readBoot`'s `hosted`: `hosted` when its projection's host names it, otherwise `static` (the desktop is not told
	 * apart, as only `hosted` refuses), so a boot that lists no app, or whose loader fails, keeps what it read (#3975).
	 * Stage B's loader corrects it from the projection it reads. Unknown only to a kernel given neither, which fails closed.
	 */
	let hostKind: 'static' | 'hosted' | 'desktop' | undefined = deps.deployment
		? ((deps.deployment as { host?: { kind: 'static' | 'hosted' | 'desktop' } }).host?.kind ??
			'static')
		: deps.boot
			? deps.boot.hosted
				? 'hosted'
				: 'static'
			: undefined;
	/**
	 * Section 13's hosted `provider` deployment refusal: true only in a browser without step 16's server routing
	 * (P4-E17 tests without `serverCall`, or replay of pre-step-16 hosted journals). False on the server itself
	 * (`deps.gated`) and in a live hosted browser with `serverCall` (phase 5, 10.1).
	 */
	const recordId = (person: string | undefined) =>
		provider ? `loam.settings~${person ?? 'signed-out'}` : 'loam.settings';
	const hosted = () =>
		!deps.gated &&
		provider &&
		(hostKind === undefined || hostKind === 'hosted') &&
		trust?.servesPhase4() !== true;
	settings = createSettings({
		store: deps.store,
		scope: deps.scope,
		apps: deps.apps,
		state: deps.state,
		provider,
		person: shellPerson,
		// `personalRecordId`'s shape in `provider` mode, held equal to it by a unit; `local` keeps one record (3.6).
		recordId,
		hosted,
		replaying: () => deps.internals?.replaying === true,
		isOwner: (person, call) => isOwner(deps.scope.membershipOf(call), person),
		canOpen: (instance, project) => canOpen(deps.apps(), deps.scope, instance, project),
		// `loam.documents.trashDays` written through to the workspace row the trash's expiry reads (A-P2-2), in one batch.
		async trashDays(days, context, also) {
			const row = await stores.workspace();
			const at = DOCUMENT_KIT.callNow(context);
			const by = personOf(context);
			await stores.putWorkspace(
				row
					? { ...row, trashDays: days, updatedAt: at, updatedBy: by }
					: {
							id: deps.scope.workspace.id,
							name: deps.scope.workspace.name,
							generation: applied ? deps.generation() : UNAPPLIED,
							trashDays: days,
							organization: null,
							tenant: null,
							createdAt: at,
							updatedAt: at,
							updatedBy: by,
						},
				also
			);
		},
		paletteIndex: createPaletteIndex,
		...(deps.limits ? { limits: deps.limits } : {}),
		...(deps.keybindings ? { keybindings: deps.keybindings } : {}),
		experimentOpen: (experiment) => experiments?.open(experiment) === true,
		onTabWrite: (kind, person) => tabSync?.notify(kind, person),
		kit: { ...DOCUMENT_KIT, archivedRefusal, personKey },
	});
	// Made after a disposal, it reads nothing (the fifth round's 1).
	if (deps.disposed?.()) settings.stop();
	// The workspace's `loam.limits` and `copilot.turn` read into the limits enforced since boot (4.4 / 9.5 / 11).
	await settings.readLimits();
	await settings.readCopilotLimits();
	endIfDisposed();
	const keybindingCommands = createKeybindingCommands({
		...(deps.keybindings ? { keybindings: deps.keybindings } : {}),
		activeApp: () => deps.state.activeApp(),
		kit: DOCUMENT_KIT,
	});
	const limitCommands = createLimitCommands({
		store: deps.store,
		scope: deps.scope,
		apps: deps.apps,
		...(deps.limits ? { limits: deps.limits } : {}),
		isOwner: (person, call) => isOwner(deps.scope.membershipOf(call), person),
		provider,
		// The owners' notice (section 11), through step 5's inbox: in `local` mode to the one person; in `provider` none.
		async notice(context, { instance, limit }) {
			if (deps.scope.membership.mode !== 'local') return 0;
			await notifications.shellNotice(
				context,
				shellPerson() ?? 'local',
				limitNotice(instance, limit)
			);
			return 1;
		},
		kit: { ...DOCUMENT_KIT, personKey },
	});
	// The first refusal of an instance in an hour, told through boot's journaled `limit-notice-push`, after the call that
	// met it: never in a replay, whose entries hold it, and never in `provider` mode (above).
	if (deps.limits) {
		deps.limits.notify = ({ instance, limit }) => {
			if (deps.internals?.replaying === true || deps.scope.membership.mode !== 'local') return;
			void Promise.resolve()
				.then(() => deps.runBoot('limit-notice-push', { instance, limit }))
				.catch(reportLate);
		};
	}
	// Phase 4's autonomy (its section 4), in `late-settings` beside the settings: stored, resolved and shown, never
	// enforced here (D41), so it is an input to no access decision (P4-E2).
	const autonomy = createAutonomy({
		store: deps.store,
		scope: deps.scope,
		apps: deps.apps,
		agentCommandNames: () => new Set(deps.agentCommands?.().map(({ name }) => name)),
		commandNames: () => deps.commandNames?.() ?? SHELL_COMMAND_NAMES,
		internal: (name) => INTERNAL_COMMANDS.includes(name),
		isMutation: deps.isMutation,
		hosted,
		isOwner: (person, call) => isOwner(deps.scope.membershipOf(call), person),
		// The rule `project-update { access }` decides by (D87, D110): a `team` instance still listed names it.
		teamListed: (project) => teamListed(deps.scope.workspaceApps.all(), project.slug),
		ownValue: (section, key, context) => (settings as Settings).ownValue(section, key, context),
		writeOwn: (section, key, entry, context) =>
			(settings as Settings).writeOwn(section, key, entry, context),
		replaying: () => deps.internals?.replaying === true,
		// The orphan notice (4.2, 10.2), through step 5's inbox: in `local` mode to the one person, an owner. In `provider`
		// mode none (the coordinator's ruling) until the owner roster is a server record: the kernel holds only the people
		// it settled, and the boot settle's membership is unjournaled, so a replay could not send it. Flags shown either way.
		async orphaned(rows, context) {
			if (deps.scope.membership.mode !== 'local') return;
			const owners = [shellPerson() ?? 'local'];
			const heard = orphanRecipients(rows, owners, (person, project) =>
				deps.scope.allows(
					{ kind: 'human', id: person },
					{ workspace: deps.scope.workspace.id, project }
				)
			);
			for (const [owner, theirs] of heard)
				await notifications.shellNotice(context, owner, orphanNotice(theirs));
		},
		kit: { ...DOCUMENT_KIT, personKey },
	});
	/** The autonomy rows the apps no longer back, or back again, flagged by boot's journaled settle; never in a replay or hosted browser copy. */
	const settleAutonomy = async (): Promise<void> => {
		if (deps.internals?.replaying === true || trust?.servesPhase4() === true) return;
		const changed = await autonomy.orphanChanges();
		if (changed.orphaned.length > 0 || changed.restored.length > 0)
			await deps.runBoot('autonomy-settle', changed);
	};
	const scoped = createScopeCommands({
		...deps,
		stores,
		lateScope,
		applied: () => applied,
		settingTarget: (target, context) => (settings as Settings).target(target, context),
	});
	/** The signed-in person's name, never an email; null for none, and the chrome says "for you" (6.6, 10.1.4). */
	const personLabel = (context?: CommandContext): string | null => {
		if (deps.gated) {
			const actor = context?.actor as { kind?: unknown; label?: unknown } | undefined;
			if (actor?.kind !== 'human') return null;
			return typeof actor.label === 'string' &&
				actor.label.trim() !== '' &&
				!actor.label.includes('@')
				? actor.label.trim()
				: null;
		}
		const session = deps.auth.getSession();
		if (!sessionActor(deps.auth, deps.clock) || session.status !== 'authenticated') return null;
		const name = (session.user as { name?: unknown }).name;
		return typeof name === 'string' && name.trim() !== '' && !name.includes('@')
			? name.trim()
			: null;
	};
	/** Path opener for overlays, inbox and confirmations; on a hosted server, MCP agents get isolated `mcp:<person>:<agentId>` buckets (10.1.5). */
	const callOpener = (context: CommandContext) => {
		if (deps.gated && context.interface === 'mcp' && context.actor?.kind === 'agent') {
			const person = context.actor.onBehalfOf ?? 'local';
			return {
				kind: 'agent' as const,
				owner: { kind: 'agent' as const, id: `agent:${context.actor.id}` },
				bucket: `mcp:${person}:${context.actor.id}`,
			};
		}
		return openerOf(context, isHumanGesture);
	};
	/**
	 * A caller to its confirmations (phase 5's 6.1): as {@link callOpener}, but a call by a client of the desktop's inbound
	 * endpoint is that client's, one an app makes for it too ({@link clientOpener}). The name is the client's own word, so
	 * the push rate keeps the bucket every agent name shares.
	 */
	const confirmationOpener = (context: CommandContext) =>
		clientOpener(callOpener(context), context.actor);
	// The push rate (phase 4 specification, 6.1, 10.2): the agents' toasts and every source's notices, one object.
	const pushRate = createPushRate();
	/**
	 * What a command is to an owner (6.4, 10.1): one of its own palette commands; a human or owner command, which no
	 * menu or notice offers; another owner's, or none the palette lists; or one whose input its schema refuses.
	 */
	const paletteVerdict = (
		owner: OverlayOwner,
		item: { command: string; input?: unknown }
	): ActionVerdict => {
		const { command } = item;
		if (humanOnly(command))
			return {
				kind: 'reserved',
				why: `'${command}' is a person's or an owner's command, which no menu or notice offers`,
			};
		const app = deps.apps().owners.get(command)?.instance;
		const own =
			!INTERNAL_COMMANDS.includes(command) &&
			!BOOT_ONLY.includes(command) &&
			(owner.kind === 'shell'
				? app === undefined && (SHELL_COMMAND_NAMES as readonly string[]).includes(command)
				: owner.kind === 'app' && app === owner.id);
		const definition = own
			? owner.kind === 'shell'
				? byName.get(command)
				: deps.apps().commands.find((each) => each.name === command)
			: undefined;
		if (!definition)
			return {
				kind: 'foreign',
				why: `'${command}' is not one of this owner's own palette commands`,
			};
		if (definition.expose?.palette === false)
			return { kind: 'foreign', why: `'${command}' is not listed in the palette` };
		const parsed = z.safeParse(definition.inputSchema as z.ZodMiniType, item.input ?? {});
		return parsed.success
			? { kind: 'own' }
			: { kind: 'invalid', why: parsed.error.issues[0]?.message ?? 'the input is invalid' };
	};
	const wrappers = createJournalWrappers(
		deps.journaled ?? journalsCommand,
		undefined,
		builder.redactResultData,
		builder.redactRecord
	);
	// The inbox (phase 4 specification, section 10), in `late-settings` beside the settings it reads (3.7).
	const notifications = createNotifications({
		store: deps.store,
		workspace: () => deps.scope.workspace.id,
		provider,
		allows: (actor, scope) => deps.scope.allows(actor, scope),
		sourceOf(context) {
			const opener = callOpener(context);
			if (opener.kind === 'app')
				return { kind: 'app', instance: opener.owner.id, bucket: `app:${opener.owner.id}` };
			if (opener.kind === 'agent')
				return { kind: 'agent', id: opener.owner.id, bucket: opener.bucket };
			if (opener.kind === 'shell')
				return {
					kind: 'shell',
					bucket: `shell:${personOf({ actor: context.actor as AccessActorV1 })}`,
				};
			return { kind: 'none' };
		},
		humanGesture: isHumanGesture,
		actionCheck: (owner, action) =>
			paletteVerdict(owner.kind === 'shell' ? SHELL : { kind: 'app', id: owner.instance }, action),
		pushRate,
		limits: { agent: AGENT_PUSH_RATE, app: APP_PUSH_RATE },
		prefs: (context) => (settings as Settings).notificationPrefs(context),
		landsInInbox,
		overlays: deps.overlays,
		fromOf: (source) =>
			source === 'shell'
				? undefined
				: source.startsWith('agent:')
					? { kind: 'agent', agent: source.slice('agent:'.length), person: personLabel() }
					: { kind: 'app', title: ownerTitle(deps.summaries(), source) },
		run: (name, input, fields) =>
			deps.run('palette', name, input, {}, fields as Parameters<typeof deps.run>[4]),
		confirmationChain: (person, work) => confirmations.chain(person, work),
		noteAction: wrappers.noteAction,
		noteReturned: wrappers.noteReturned,
		queueOf: (context) => {
			const ticket = (context as unknown as Record<symbol, QueuedTicket | undefined>)[deps.queued];
			return ticket ? { [deps.queued]: ticket } : {};
		},
		kit: { ...DOCUMENT_KIT, archivedRefusal, personKey },
		answer: (row, answer, context) => confirmations.answer(row, answer, context),
		bucketOf: (context) => bucketOf(confirmationOpener(context)),
		...(deps.recordOrder ? { recordOrder: deps.recordOrder } : {}),
	});
	/** Whether an app is active, or owns the active tab (6.1). */
	const appActive = async (instance: string): Promise<boolean> =>
		instance === deps.state.activeApp() || instance === (await editor?.owner());
	// Phase 4's confirmations (its 7.1, 7.2), in `late-settings` beside the inbox whose table holds a pending one, with
	// phase 5's mounted approvals around them (its 7.2).
	const released = createMountedApprovals({
		apps: deps.apps,
		replaying: () => deps.internals?.replaying === true,
	});
	const confirmations: Confirmations = released.wrap(
		createConfirmations({
			store: deps.store,
			workspace: () => deps.scope.workspace.id,
			provider,
			overlays: deps.overlays,
			openerOf: confirmationOpener,
			idPrefix: deps.gated ? 'sntf' : 'ntf',
			gated: deps.gated === true,
			isMutation: deps.isMutation,
			...(deps.runConfirmed ? { runConfirmed: deps.runConfirmed } : {}),
			isActive: appActive,
			appAsk: (command, call, input) =>
				command === 'app-install' || command === 'app-uninstall'
					? builder.installAsk(command, input, call)
					: deps.apps().documentAppAsk?.(command, call, appActive),
			askedFor: (command) => confirmPromptOf(command) ?? released.askedFor(command),
			previewFor: released.previewFor,
			factsFor: (command, input, call) => builder.confirmationFacts(command, input, call),
			release: released.release,
			...packPromptBindings(packs, deps),
			// Phase 5's `ask` of a command that declares none (its 6.1, 6.2), in the shell's words.
			genericAsked: (command, enforced) =>
				genericAskedFor(
					definitionOf(command),
					deps.apps().owners.get(command)?.instance,
					enforced,
					(id) => ownerTitle(deps.summaries(), id)
				),
			heldBy: (command) => heldByOf(command, definitionOf(command), deps.apps()),
			// Approval health and the copilot's waiting turn (phase 5's 6.3, 3.5).
			observe: (event, row, replacedBy) => copilot.observe(event, row, replacedBy),
			suggestions: copilot.suggestions,
			taskPreflight: tasks.preflightCommand,
			paletteCommand(command) {
				if (command === 'palette-run' || INTERNAL_COMMANDS.includes(command)) return undefined;
				if (!deps.paletteRows().some((row) => row.name === command)) return undefined;
				const definition =
					byName.get(command) ??
					deps.apps().commands.find((each) => each.name === command) ??
					// A host's own command, which the palette lists too (the re-check's B7).
					deps.definitionOf?.(command);
				const json = deps.paletteCommands?.().find((each) => each.name === command)?.inputSchema;
				return definition ? { definition, json } : undefined;
			},
			journaled: (command, context) => deps.journaled?.(command, context) ?? true,
			inputFault(command, input) {
				const parsed = z.safeParse(command.inputSchema as z.ZodMiniType, input);
				return parsed.success ? undefined : (parsed.error.issues[0]?.message ?? 'it is invalid');
			},
			allows: (actor, scope) => deps.scope.allows(actor, scope),
			// The re-check past access (7.2): the command's app still enabled for the project and loaded, and a calling app
			// still the command's own (an app calls no other app's command in phase 4).
			served(command, caller, scope, input) {
				const owner = deps.apps().owners.get(command);
				// A shell command an agent was asked for (phase 5's 6.1): the shell's own, which no app serves; access, re-checked
				// beside this, is all it needs, and no app may call it.
				if (
					!owner &&
					(byName.has(command) || deps.definitionOf?.(command) !== undefined) &&
					!INTERNAL_COMMANDS.includes(command)
				)
					return caller === undefined ||
						deps.apps().documentCallAllowed?.(caller, command, scope, input) === true
						? undefined
						: `'${caller}' may not call it`;
				if (!owner) return `'${command}' is no longer registered`;
				const app = deps.summaries().find((each) => each.instance === owner.instance);
				if (app?.state !== 'ready') return `'${owner.instance}' is not loaded`;
				const refused = canOpen(deps.apps(), deps.scope, owner.instance, scope.project);
				if (refused) return refused.error?.message ?? `'${owner.instance}' cannot open here`;
				return caller === undefined ||
					caller === owner.instance ||
					deps.apps().callsGranted?.(caller, command) === true
					? undefined
					: `'${caller}' may not call it`;
			},
			appTitle: (instance) => ownerTitle(deps.summaries(), instance),
			projectName: (project) => deps.scope.project(project)?.name,
			personLabel,
			runBoot: (name, input) => deps.runBoot(name, input) as Promise<CommandResult>,
			replaying: () => deps.internals?.replaying === true,
			noteInbox: (context) => deps.scope.note(context.traceId, { inbox: true }),
			archived: (command, scope) =>
				scope.project !== undefined &&
				deps.scope.projects.get(scope.project)?.status === 'archived' &&
				deps.isMutation(command),
			chainOf: documentChainOf,
			targetsOf: copilot.targetsOf,
			// The settled person, and only while the adapter reports the same one: a sign-in the shell is still settling (its
			// membership read in flight) is no one's yet, so a confirmed run fails closed (step 6's sixth round, B1).
			// On a principal-gated server, reads `context.actor` (its freshly minted principal, phase 5, 10.1.5).
			personNow: (context) => {
				if (deps.gated) return personKey(context?.actor as AccessActorV1);
				const settled = shellPerson() ?? (provider ? undefined : 'local');
				const adapter =
					personKey(sessionActor(deps.auth, deps.clock)) ?? (provider ? undefined : 'local');
				return settled === adapter ? settled : undefined;
			},
			inputOver: (input) => overBound(deps.limits?.values().inputBytes, input),
			releaseQueue: (context) => {
				if (context.traceId !== undefined) deps.suspendOrder?.(context.traceId);
				(context as unknown as Record<symbol, QueuedTicket | undefined>)[deps.queued]?.release?.();
			},
			digest: (value) => sha256(canonical(value)),
			...(deps.recordOrder ? { recordOrder: deps.recordOrder } : {}),
			kit: { ...DOCUMENT_KIT, archivedRefusal, personKey },
		})
	);
	// Phase 4's experiments (its section 5), in `late-settings` beside the settings: gates decide presence, never access.
	experiments = createExperiments({
		store: deps.store,
		scope: deps.scope,
		apps: deps.apps,
		provider,
		hosted,
		isOwner: (person, call) => isOwner(deps.scope.membershipOf(call), person),
		person: () => shellPerson() ?? (provider ? undefined : 'local'),
		ownSection: (person, section) => (settings as Settings).ownSection(person, section),
		writeOwn: (section, key, entry, context) =>
			(settings as Settings).writeOwn(section, key, entry, context),
		digest: sha256,
		notice: (context, person, fields) =>
			notifications.shellNotice(context, person, fields).then(() => undefined),
		...experimentHost({
			...deps,
			drafts,
			documentTable: DOCUMENT_TABLE,
			closeTabs: (instance, context) => editorParts.closeApp(instance, context),
			person: () => shellPerson() ?? (provider ? undefined : 'local'),
			now: () => deps.clock?.now() ?? Date.now(),
			confirmations,
		}),
		regate: () => deps.regate?.(),
		onTabWrite: (person) => tabSync?.notify('experiments', person),
		replaying: () => deps.internals?.replaying === true,
		kit: { ...DOCUMENT_KIT, personKey },
	});
	if (deps.disposed?.()) experiments.stop();
	let tabSyncReady = false;
	/** The removed experiments' enablements, deleted by boot's journaled settle, and changed ones told; never in a replay. */
	let settlingExperiments: Promise<void> = Promise.resolve();
	const settleExperiments = (postRefresh = false): Promise<void> => {
		const run = settlingExperiments.then(async () => {
			if (deps.internals?.replaying === true || !experiments || deps.disposed?.()) return;
			// On a hosted browser, the server owns `experiment-enablement` and person experiments; never drop or
			// rewrite them locally (phase 5, 10.1.3).
			if (trust?.servesPhase4() === true && !postRefresh) return;
			const changed = await experiments.settleChanges(
				postRefresh ? { postRefresh: true } : undefined
			);
			if (changed && !deps.disposed?.()) await deps.runBoot('experiment-settle', changed);
		});
		settlingExperiments = run.catch(() => undefined);
		return run;
	};
	if (!deps.gated && deps.internals?.replaying !== true && !deps.disposed?.()) {
		tabSync = wireTabSync({
			workspace: deps.scope.workspace.id,
			provider,
			person: () => shellPerson() ?? (provider ? undefined : 'local'),
			ready: () => tabSyncReady && !deps.disposed?.(),
			readLimits: () =>
				Promise.all([
					(settings as Settings).readLimits(),
					(settings as Settings).readCopilotLimits(),
				]).then(([a, b]) => a || b),
			readOverrides: () => (settings as Settings).readOverrides(),
			refreshExperiments: async () => {
				const changed = await (experiments as Experiments).refresh();
				if (changed && !deps.disposed?.()) await declare();
				if (!deps.disposed?.()) await settleExperiments(true);
				return changed;
			},
			emit: deps.emit,
		});
	}
	shellOpen = createShellOpen(deps, editor.owner, (name) => byName.get(name), bus.mounts);
	const byName: Map<string, AnyZodCommandDefinition> = new Map(
		[
			...boot,
			...createShellCommands({
				...deps,
				writeAppearance: (patch, context) => (settings as Settings).writeAppearance(patch, context),
				editorOwner: editor.owner,
				documentRows: rows,
				settingRows: () => settings?.rows,
				packCommandRows: () => packs.paletteRows,
				appTitle: (instance) => ownerTitle(deps.summaries(), instance),
				desktop: () => desktop,
				// A signed-out `provider` page lists only the signed-out commands, filtered before the search ranks (2.1, I4).
				paletteOnly: () =>
					deps.identity?.mode === 'provider' && deps.auth.getSession().status !== 'authenticated'
						? SIGNED_OUT_SET
						: undefined,
				instanceCommands: (instance) =>
					new Set(
						[...documents.types().types.values()].flatMap((type) =>
							type.instance === instance ? type.instanceCommands : []
						)
					),
			}),
			...createAuthMutationCommands(deps.auth),
			...createAppCommands({
				...deps,
				documentNotices: (instance) => documents.types().conflicts.get(instance) ?? [],
			}),
			...createOverlayCommands({
				overlays: deps.overlays,
				activeApp: () => deps.state.activeApp(),
				editorOwner: editor.owner,
				pushRate,
				humanGesture: isHumanGesture,
				appTitle: (instance) => ownerTitle(deps.summaries(), instance),
				isNative: (instance) =>
					deps.summaries().find((app) => app.instance === instance)?.kind === 'native',
				// The signed-in person's name, never an email; null for none, and the chrome says "for you" (6.6).
				personLabel,
				...(deps.recordOrder ? { recordOrder: deps.recordOrder } : {}),
				// A menu offers only the owner's own commands that the palette lists (6.4): an app's, or the shell's own for
				// the shell, never a human, owner or internal one; each item's input checked against the command's schema.
				itemCheck: (owner, item) => {
					const verdict = paletteVerdict(owner, item);
					return verdict.kind === 'foreign' ? { kind: 'reserved', why: verdict.why } : verdict;
				},
				anchorFound: (owner, anchor) =>
					owner.kind !== 'agent' &&
					(deps.overlayAnchors?.resolve?.({ kind: owner.kind, id: owner.id }, anchor) ?? false),
				allows: (actor, scope) => deps.scope.allows(actor, scope),
			}),
			...scoped,
			createProjectSummaryCommand(deps),
			createProjectWorkCommand(deps, LIST_KIT),
			createProjectReviewCommand(deps, LIST_KIT),
			...createDocumentCommands(
				{
					...deps,
					check: documents,
					editor,
					links: { expire: expireLinks(index) },
					kit: kitContent,
				},
				DOCUMENT_KIT
			),
			...kitContent.commands,
			...createLinkCommands({ ...deps, check: documents, index }),
			...editor.commands,
			created.command,
			...(sessions ? [sessions.command] : []),
			...identityCommands.commands,
			...memberCommands.commands,
			...persona.commands,
			...agentMembers.commands,
			...copilot.commands,
			...copilot.bootOnly,
			...settings.commands,
			...notifications.commands,
			...autonomy.commands,
			autonomy.settleCommand,
			...experiments.commands,
			experiments.settleCommand,
			...confirmations.commands,
			confirmations.settle,
			...limitCommands.commands,
			bus.command,
			bus.ack,
			shellOpen.command,
			...packs.commands,
			...builder.commands,
			...automations.commands,
			...tasks.commands,
			tasks.settleCommand,
			connectionList(connections),
			...keybindingCommands,
			...createShellKeyCommands(SHELL_KEY_ACTIONS, deps.performShellKey),
			...(deps.localWorkspace && localWorkspaceModule
				? localWorkspaceModule.createLocalWorkspaceCommands(deps.localWorkspace, async () => {
						if ((await deps.viewState.flush()).failed.length) throw new Error();
						await bus.catchUp();
					})
				: []),
			limitCommands.settleCommand,
			limitCommands.noticeCommand,
		].map((command) => [command.name, command])
	);
	// A sticky toast lands in the inbox, a muted app's unseen one too (6.1, 3.7).
	byName.set(
		'toast-show',
		notifications.toastShow(byName.get('toast-show') as AnyZodCommandDefinition)
	);
	appearance = byName.get('appearance-set');
	const own = {
		agentMembers,
		shellPerson,
		lateScope,
		sha256,
		identityCommands,
		sessions,
		settings: settings as Settings,
		experiments: experiments as Experiments,
		recordId,
		personKey,
		onConfirmationSettled: (
			state: 'asked' | 'confirmed' | 'declined' | 'withdrawn' | 'expired',
			row: import('@lushly-dev/loam-sdk').NotificationV1
		) => {
			if (row.kind === 'confirmation' && row.confirmation) {
				return copilot.observe(state, row as unknown as Parameters<typeof copilot.observe>[1]);
			}
		},
		onConfirmationsRefreshed: (rows: readonly import('@lushly-dev/loam-sdk').NotificationV1[]) => {
			copilot.recheck(rows);
		},
		taintOf: (session: string) => copilot.taintOf(session),
		noteInbox: (context: CommandContext) => deps.scope.note(context.traceId, { inbox: true }),
		team: builder.teamSettle,
		teamLock: builder.teamLock,
		automations,
		teamStale: builder.teamStale,
		afterAnswer: builder.afterAnswer,
	};
	trust = await wireTrustRecords(byName, deps, own);
	automations.publishThrough(trust !== undefined || busLocal(deps)); // Before any app loads (13.2).
	// 8.1's precedence for kernel keybindings and overrides (8.3).
	deps.keybindings?.setResolver(KEYBINDING_RESOLVER, {
		person: shellPerson,
		// Expired sessions still name their user until settled; sign-out names no one.
		adapter: () => {
			const state = deps.auth.getSession();
			return (
				personKey(sessionActor(deps.auth, deps.clock)) ??
				(state.status === 'authenticated' ? state.user.id : undefined)
			);
		},
		info(command, target) {
			const app = deps.apps().owners.get(command)?.instance;
			const definition =
				INTERNAL_COMMANDS.includes(command) ||
				BOOT_ONLY.includes(command) ||
				command === 'layout-set'
					? undefined
					: app !== undefined
						? deps.apps().commands.find((each) => each.name === command)
						: byName.get(command);
			const input = command === 'section-open' ? { section: target } : {};
			// A mounted command takes any input at run time; whether it needs some is its advertised schema's (the
			// re-check's 6). Every other command's input is parsed as the chord would give it, `section-open`'s section.
			const owner = deps.apps().owners.get(command);
			const mounted = owner?.recorded === true;
			const runnable =
				definition !== undefined &&
				definition.expose?.palette !== false &&
				(mounted
					? owner?.replaced !== true &&
						deps.needsInput !== undefined &&
						!deps.needsInput(definition.jsonSchema) &&
						emptyMeets(definition.jsonSchema)
					: z.safeParse(definition.inputSchema as z.ZodMiniType, input).success);
			return { runnable, ...(app !== undefined ? { app } : {}) };
		},
	});
	await settings.readOverrides();
	endIfDisposed();
	// The person's own rail order on each row `app-list` gives, which the rail honours (phase 4 specification, 3.7; R8).
	const appList = byName.get('app-list') as AnyZodCommandDefinition;
	byName.set('app-list', {
		...appList,
		async handler(input: unknown, context: CommandContext) {
			const result = (await appList.handler(input, context)) as CommandResult<{
				apps: Array<{ instance: string; railRank?: number }>;
			}>;
			if (!result.success || !result.data) return result;
			// A read that fails leaves the rail in the workspace's order: the list itself stands.
			const order = (await settings?.railOrder(context).catch(() => undefined)) ?? [];
			if (order.length === 0) return result;
			return {
				...result,
				data: {
					...result.data,
					apps: result.data.apps.map((app) =>
						order.includes(app.instance) ? { ...app, railRank: order.indexOf(app.instance) } : app
					),
				},
			};
		},
	} as AnyZodCommandDefinition);
	// The kernel's wrapper of `auth-sign-in`, and a signed-out `provider` page's palette (phase 3 specification, 2.1, 4.6).
	byName.set(
		'auth-sign-in',
		identityCommands.signIn(byName.get('auth-sign-in') as AnyZodCommandDefinition)
	);
	const categories = new Map(
		[...byName.values()].map((command) => [command.name, command.category])
	);
	byName.set(
		'palette-search',
		identityCommands.paletteSearch(
			persona.paletteSearch(
				byName.get('palette-search') as AnyZodCommandDefinition,
				deps.paletteRows,
				(name) => categories.get(name),
				paletteGroupOf
			),
			SIGNED_OUT_COMMANDS
		)
	);
	// The New menu's `document-create { recent: true }` keeps its type and template first (documents specification, 7).
	byName.set(
		'document-create',
		created.recording(byName.get('document-create') as AnyZodCommandDefinition)
	);
	// After stage B, layout reads present `~documents` inspector as closed when no inspector is declared (5.1).
	const presented = (layout: Presented): Presented =>
		inspector
			? layout
			: {
					...layout,
					inspector: { ...layout.inspector, open: false },
					compact:
						layout.compact.drawer === 'inspector'
							? { ...layout.compact, drawer: null }
							: layout.compact,
				};
	for (const name of ['layout-get', 'layout-set', 'layout-reset', 'view-state-get']) {
		const command = byName.get(name) as AnyZodCommandDefinition;
		byName.set(name, {
			...command,
			async handler(input: unknown, context: CommandContext) {
				const result = (await command.handler(input, context)) as CommandResult<
					Presented | { id: string; state: Presented }
				>;
				const data = result.data;
				const id = name === 'view-state-get' ? (input as { id: string }).id : 'loam.layout';
				const documents =
					id === DOCUMENTS_LAYOUT ||
					(id === 'loam.layout' && deps.state.layoutId() === DOCUMENTS_LAYOUT);
				if (!data || !documents) return result;
				return {
					...result,
					data: 'state' in data ? { ...data, state: presented(data.state) } : presented(data),
				};
			},
		} as AnyZodCommandDefinition);
	}
	byName.set(
		'section-get',
		editor.sectionGet(byName.get('section-get') as AnyZodCommandDefinition)
	);
	const parts: Omit<LateParts, 'activity'> = {
		shell: [
			...SHELL_COMMAND_NAMES.map((name) => byName.get(name) as AnyZodCommandDefinition),
			...[...TRUST_COMMAND_NAMES, 'storage-persistence-get', 'workspace-export'].flatMap(
				(name) => byName.get(name) ?? []
			),
		],
		internal: [
			...createPortRefusals(deps.limits),
			...copilot.internal,
			// The shell's strip under the title bar (phase 4 specification, 6.1).
			byName.get('overlay-global-set') as AnyZodCommandDefinition,
		],
		copilot,
		confirmations,
		bus,
		wrappers,
		writeThrough: writeThrough(deps.viewState, deps.state, quiet?.active),
		// From `BOOT_ONLY` itself, so the boot registry can hold nothing else (2.2).
		// The server registers two of the three settles (9.5), and `agent-member-settle` for the provider's hook (A4).
		bootOnly: BOOT_ONLY.filter((name) => !(deps.gated && SERVER_UNSETTLED.includes(name))).flatMap(
			(name) => byName.get(name) ?? []
		),
		lateScope,
		// The builder's own closures, which read no `this`.
		previewView: builder.previewView,
		previewEnd: builder.endPreview,
		preview(iface, build) {
			if (iface === 'apps') return undefined;
			const on = iface === 'mcp' ? 'agent' : iface;
			previewRegistries ??= new Map();
			let registry = previewRegistries.get(on);
			if (!registry) {
				registry = build(on, builder.previewDefinitions());
				previewRegistries.set(on, registry);
			}
			return registry;
		},
		authGate: (held) =>
			createAuthGate(deps.auth, held, {
				identity: deps.identity ?? { mode: 'local' },
				clock: deps.clock,
				copied: sessions?.copied,
				after: (name) => {
					if (name.startsWith('auth-')) {
						sessions?.afterAuth();
						sessions?.follow(scheduleDrain);
					} else if (name === 'session-settle' && shellPerson() !== undefined) {
						void scheduleDrain();
					} else if (MEMBERSHIP_CHANGING_COMMANDS.includes(name)) sessions?.membershipChanged();
					// A sponsor a call found no member, as `member-remove`'s: their agent members are suspended by a
					// top-level `agent-member-settle` after its entry, and the next call waits for it (4.4, 8.3).
					if (agentMembers.pending()) sessions?.follow(() => agentMembers.flush());
					// A catalog installed or an instance changed, an artifact's version installed among them (phase 7's section
					// 10): the autonomy rows it no longer backs, or backs again, are settled by a top-level `autonomy-settle`
					// after its entry (phase 4's 4.2; step 8's blocker 1).
					if (
						name === 'app-instance-refresh' ||
						name === 'workspace-app-set' ||
						name === 'app-publish' ||
						name === 'app-install' ||
						name === 'app-uninstall'
					)
						sessions?.follow(() => settleAutonomy());
					trust?.after(name);
					if (rediscoverAfterAuth && (name === 'auth-sign-in' || name === 'session-settle')) {
						rediscoverAfterAuth = false;
						if (
							instancesStarted &&
							deps.internals?.replaying !== true &&
							!deps.disposed?.() &&
							deps.apps().mountedInstances().length > 0
						) {
							void parts.startInstances().catch(reportLate);
						}
					}
				},
				before: (name, context) => sessions?.settleFirst(name, context),
			}),
		// An agent named as an app is, by instance or plugin id, would read in its owner line as that app (6.6).
		agentActor: (name) => {
			const named = agentActor(name);
			if (
				'kind' in named &&
				name !== undefined &&
				deps.summaries().some((app) => app.instance === name || app.app === name)
			) {
				return DOCUMENT_KIT.kernelFailure(
					'AGENT_NAME_RESERVED',
					`'${name}' names an app in this workspace`,
					'Name the agent something no app is named'
				);
			}
			return named;
		},
		mcpOptions: (current, listeners) =>
			buildMcpOptions(
				deps,
				current,
				listeners,
				{ human: HUMAN_COMMANDS, owner: OWNER_COMMANDS },
				reportLate
			),
		hidden: hiddenApps,
		inboundFacts: (apps) => inboundFacts(deps, apps, copilot.listed, connections),
		experimentOpen: (experiment) => experiments?.open(experiment) === true,
		appGated: (instance) => experiments?.gated(instance) === true,
		pagehideSaves,
		async migrate(run) {
			try {
				await (settings as Settings).migrate(run);
			} catch (cause) {
				// As the apply: a failure fails the move alone, which the next stage B tries again.
				reportLate(cause);
			}
			try {
				await pagehideSaves.drain();
			} catch (cause) {
				reportLate(cause);
			}
		},
		async apply(projection, run, settle) {
			desktop = projection.host?.kind === 'desktop';
			// A replay's entries are what ran (10): it reads its own `internals`, so first paint passes nothing.
			const replaying = deps.internals?.replaying === true;
			// A replay applies through its entries; an empty projection there holds nothing to apply. A
			// failure fails the apply alone, which the next stage B tries again: the shell's commands load.
			try {
				applied = replaying
					? projection.apps.length === 0
					: await applyDeployment(stores, withHost(trust, projection), run);
			} catch (cause) {
				reportLate(cause);
			}
			// Then the trash older than the workspace's `trashDays`, journaled, and only when there is some
			// (documents specification, 4.1); a replay's entries are what ran. A failure fails it alone.
			try {
				const before = replaying
					? undefined
					: await trashBefore(
							DOCUMENT_KIT,
							deps.store,
							deps.scope.workspace.id,
							(await stores.workspace())?.trashDays ?? 30,
							deps.clock?.now() ?? Date.now()
						);
				if (before !== undefined) await run('document-trash-expire', { before });
			} catch (cause) {
				reportLate(cause);
			}
			// Autonomy rows no longer backed (or backed again): journaled only when changed (4.2).
			// On a hosted browser, the server owns `autonomy` and settles it on `loam.sqlite` (phase 5, 10.1.2).
			try {
				const changed =
					replaying || trust?.servesPhase4() ? undefined : await autonomy.orphanChanges();
				if (changed && (changed.orphaned.length > 0 || changed.restored.length > 0))
					await run('autonomy-settle', changed);
			} catch (cause) {
				reportLate(cause);
			}
			// Removed/changed experiments settled before any enable can run (5.1, I6); none is removed while a plugin is left
			// out, as the projection's host says (#5670).
			// On a hosted browser, skip before `trust.begin()` so pre-existing browser-local entries are migrated first (10.1.3).
			try {
				const kept = replaying || trust?.servesPhase4();
				const changed = kept ? undefined : await experiments?.settleChanges(projection.host);
				if (changed) await run('experiment-settle', changed);
			} catch (cause) {
				reportLate(cause);
			}
			// Read gates for the shell's person before app commands register (5.3), then withdraw held-out confirmations (R14).
			try {
				gatesPerson = shellPerson();
				await experiments?.refresh();
				await declare();
				const held =
					replaying || trust?.servesPhase4()
						? undefined
						: await experiments?.settleChanges({ postRefresh: true });
				if (held) await run('experiment-settle', held);
			} catch (cause) {
				reportLate(cause);
			}
			// Recount app stored bytes where rows differ (section 11), and reconcile persisted MCP task records (F8 §6.3–6.4).
			try {
				const usage = replaying
					? []
					: await limitCommands.usageChanges(deps.clock?.now() ?? Date.now());
				if (usage.length > 0) await run('store-usage-settle', { usage });
				if (!replaying) await tasks.reconcile();
			} catch (cause) {
				reportLate(cause);
			}
			if (settle) await parts.settle(run);
		},
		async settle(run) {
			try {
				if (deps.internals?.replaying !== true && lateScope.activeRefusal())
					await run('app-settle', {});
			} catch (cause) {
				reportLate(cause);
			}
		},
		async reload() {
			deps.overlays.reset();
			pushRate.reset();
			deps.limits?.reset();
			deps.apps().resetSession();
			await deps.auth.signOut();
			deps.internals?.startPage?.();
			lateScope.forgetActor();
			sessions?.reload();
			editor?.reset();
			confirmations.reset();
		},
		begin: async () => {
			await sessions?.begin();
			await trust?.begin();
			tabSyncReady = true;
		},
		async readApps() {
			try {
				const listed = deps.deployment;
				const hasListed =
					listed !== undefined &&
					(listed.apps.length > 0 ||
						('packs' in listed && Array.isArray(listed.packs) && listed.packs.length > 0));
				const loaded = deps.boot
					? await deps.appsLoader?.()
					: !hasListed
						? undefined
						: ({
								deployment: listed,
								...(deps.ports !== undefined ? { ports: deps.ports } : {}),
							} as AppsLoad);
				if (loaded && 'deployment' in loaded) {
					hostKind =
						(loaded.deployment as { host?: { kind: 'static' | 'hosted' | 'desktop' } }).host
							?.kind ?? 'static';
					// Both rows, as the late load, tab sync and trust read them: the host decides each (R3, #4042).
					await settings?.readLimits();
					await settings?.readCopilotLimits();
				}
				return loaded ?? { unavailable: 'no apps loader' };
			} catch (cause) {
				reportLate(cause);
				return { unavailable: String((cause as Error)?.message ?? cause) };
			}
		},
		setPacks: packs.setLoaded,
		async startInstances() {
			instancesStarted = true;
			// The person's automations' executor, loaded once they hold one (13.2): after first paint, as instances are.
			void automations.begin();
			const instances = deps.apps().mountedInstances();
			const fields = deps.instanceFields ?? {};
			await Promise.all(
				instances.map((instance) =>
					deps.run('palette', 'app-instance-refresh', { instance }, {}, fields)
				)
			);
		},
	};
	return withActivity(parts, deps);
}
