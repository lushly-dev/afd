/**
 * @fileoverview What `late/` gives phase 5's enforcement and the copilot of phase 4's confirmations (phase 5
 * specification, 3.5, 6.1 to 6.3): a confirmation as the panel's card draws it, the confirmations an agent raised that
 * still wait, and the shell's own words for a command asked with no `confirm_prompt`. Reads of the inbox's table, by
 * its own rules, so neither the `late-copilot` nor the `late-settings` chunk is imported here.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { AnyZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type {
	ConfirmationAskedV1,
	ConfirmationRecordV1,
	NotificationV1,
} from '@lushly-dev/loam-sdk';
import type { DataAdapter } from '@lushly-dev/local-db';
import type { AppsRuntime } from '../apps-runtime.js';
import { INTERNAL_COMMANDS } from '../commands.js';
import type { CopilotConfirmationCardV1, CopilotParts } from '../copilot/commands.js';
import type { CopilotDeps } from '../copilot/deps.js';
import type { CopilotTurnLimitsV1 } from '../copilot/types.js';
import { type DocumentCheck, documentNotFound } from '../documents/document-types.js';
import { noteRead, noteRefused } from '../record-order.js';
import type { AccessActorV1 } from '../scope/access.js';
import { personOf } from '../scope/access.js';
import { canOpenInboxTarget } from '../scope/inbox-target.js';
import { canOpen, disabledRefusal } from '../scope/main-state.js';
import { sessionActor } from '../scope/middleware.js';
import { isOwner, teamListed } from '../scope/owners.js';
import type { ScopeV1 } from '../scope/records.js';
import { PREVIEW_MARK, type ScopeRuntime } from '../scope/runtime.js';
import { slugOf } from '../scope/scope-commands.js';
import type { Autonomy } from '../settings/autonomy.js';
import type { Confirmations } from '../settings/confirmations.js';
import { DOCUMENT_KIT } from './command-kit.js';
import type { LateCommandDeps } from './index.js';

/** `documents/connected-sync.ts`' mark on the list command it runs, by `Symbol.for`, as that chunk loads later. */
const LISTING = Symbol.for('dev.loam/listing');

/** The inbox's table (phase 4's 10.1), where a confirmation is a row. */
const TABLE = 'notification';
const ID = /^s?ntf_[a-z0-9]{16}$/;

type Row = NotificationV1 & { kind: 'confirmation'; confirmation: ConfirmationRecordV1 };

const stateOf = (record: ConfirmationRecordV1, now: number): CopilotConfirmationCardV1['state'] =>
	record.state === 'pending' && now >= record.expiresAt ? 'expired' : record.state;

const isConfirmation = (row: unknown, workspace: string, person: string): row is Row =>
	typeof row === 'object' &&
	row !== null &&
	(row as Row).kind === 'confirmation' &&
	(row as Row).workspace === workspace &&
	(row as Row).person === person &&
	typeof (row as Row).confirmation === 'object' &&
	(row as { cslot?: unknown }).cslot === undefined;

/** One of the person's confirmations, as the panel's card draws it (6.2), or undefined for none of theirs. */
export async function confirmationCardOf(
	store: DataAdapter,
	workspace: string,
	id: string,
	person: string,
	now: number,
	live?: {
		heldBy?: (command: string) => 'destructive' | 'approval' | undefined;
		declares?: (command: string) => boolean;
	}
): Promise<CopilotConfirmationCardV1 | undefined> {
	if (!ID.test(id)) return undefined;
	const row = await store.get<Row>(TABLE, id);
	if (!isConfirmation(row, workspace, person)) return undefined;
	const record = row.confirmation;
	const liveHeld = live?.heldBy?.(record.command);
	const declaredPrompt = live?.declares?.(record.command) === true;
	return {
		id: row.id,
		state: stateOf(record, now),
		title: record.title,
		header: record.header,
		prompt: record.prompt,
		command: record.command,
		// Whole: the person confirms what they read (the review's B11); the card is read by id, as the inbox's whole read.
		input: structuredClone(record.input ?? {}),
		scope: row.scope,
		danger: record.danger === true,
		...(liveHeld !== undefined ? { heldBy: liveHeld } : {}),
		...(declaredPrompt ? { declaredPrompt: true as const } : {}),
		...(record.session !== undefined ? { session: record.session } : {}),
		...(record.group !== undefined ? { group: record.group } : {}),
		...(record.trace !== undefined
			? {
					raisedBy: {
						turn: record.trace.turn,
						call: record.trace.call,
						...((record.trace as { delegation?: string }).delegation !== undefined
							? { delegation: (record.trace as { delegation?: string }).delegation }
							: {}),
					},
				}
			: {}),
		...(record.asked !== undefined ? { asked: structuredClone(record.asked) } : {}),
		// A released mounted command's preview, for the person who reads the card (phase 5 specification, 7.2).
		...(record.preview !== undefined ? { preview: structuredClone(record.preview) } : {}),
		expiresAt: record.expiresAt,
	};
}

/** The person's confirmations an agent raised that still wait now, for approval health's `expired` (6.3). */
export async function pendingAskedOf(
	store: DataAdapter,
	workspace: string,
	person: string,
	now: number
): Promise<
	Array<{ command: string; scope: ScopeV1; reason: 'policy' | 'taint' | 'unit'; createdAt: number }>
> {
	const listed = await store.list<Row>(TABLE, { person } as never);
	return listed.data.flatMap((row) =>
		isConfirmation(row, workspace, person) &&
		row.confirmation.asked !== undefined &&
		stateOf(row.confirmation, now) === 'pending'
			? [
					{
						command: row.confirmation.command,
						scope: row.scope,
						reason: row.confirmation.asked.reason,
						createdAt: row.createdAt,
					},
				]
			: []
	);
}

/**
 * A mounted instance's refusal of a project it does not serve, as `apps/mounted.ts`'s `unlistedProject` words it (its
 * `copilot/enforce.test.ts` holds the two alike), so enforcement refuses before asking (6.1's order). Not imported
 * from there, so `late` parts no chunk of the apps'.
 */
export function mountProjectRefusal(
	listed: readonly string[] | undefined,
	slug: string | undefined,
	visible: (slug: string) => boolean
): CommandResult<never> | undefined {
	if (listed === undefined || (slug !== undefined && listed.includes(slug))) return undefined;
	const shown = listed.filter(visible);
	return {
		success: false,
		error: {
			code: 'MOUNT_PROJECT_NOT_LISTED',
			message:
				slug === undefined
					? 'This instance serves only its projects'
					: `This instance does not serve the project \`${slug}\``,
			suggestion: `Switch to a project this instance serves${shown.length > 0 ? `: ${shown.join(', ')}` : ''}`,
			retryable: false,
		},
	};
}

/**
 * The shell's own words for an agent's call asked with no `confirm_prompt` (6.1, 6.2): the command's title, and why it
 * asked. The chain of rows is on the record, which the card and the inbox draw in words.
 */
export function genericAskedOf(
	command: { name: string; title?: string | undefined; destructive?: boolean | undefined },
	instance: string,
	held: 'destructive' | 'approval' | 'sends' | 'unsaid' | 'outside' | 'target' | undefined,
	/** The sources a taint names, when taint asked (5.3). */
	tainted?: readonly string[]
): { prompt: string; instance: string; title: string; danger: boolean } {
	return {
		prompt:
			tainted && tainted.length > 0 && held === undefined
				? `Asked because the conversation includes content from ${tainted.join(', ')}.`
				: held === 'destructive'
					? 'Agents always ask before a command that cannot be undone.'
					: held === 'approval'
						? 'Agents always ask before a command that needs a person’s approval.'
						: held === 'sends'
							? 'Agents ask before a command that sends something out.'
							: held === 'unsaid'
								? 'The app does not say what this command changes, so agents ask before they run it.'
								: held === 'outside'
									? 'Agents outside Loam ask before they use an app that is not trusted.'
									: held === 'target'
										? 'Loam could not tell which project this acts on, so agents ask before they run it.'
										: 'Your autonomy setting asks before agents run this.',
		instance,
		title: (command.title ?? command.name).slice(0, 120),
		danger: held === 'destructive' || command.destructive === true,
	};
}

/**
 * Phase 3's 3.4 fifth row: an agent's `project-create` of a slug a team instance lists, or with `access`, and
 * `project-update` with `access`, are `HUMAN_REQUIRED` in their handlers, never asked (phase 5's 6.1). By value, as
 * the handlers decide (the reviews' I5): an `access` key holding `undefined` is no `access`.
 */
export function membersHandOff(
	name: string,
	input: unknown,
	listed: (slug: string) => boolean
): boolean {
	if (name !== 'project-create' && name !== 'project-update') return false;
	const asked =
		typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
	if (asked.access !== undefined) return true;
	if (name !== 'project-create') return false;
	const slug =
		typeof asked.slug === 'string'
			? asked.slug
			: typeof asked.name === 'string'
				? slugOf(asked.name)
				: undefined;
	return slug !== undefined && listed(slug);
}

/**
 * What bounds a command at `ask` for an agent (6.1): a destructive definition, an AFD `approval`, or a mounted tool's
 * `approval: 'required'`, which is the mount's, not its definition's (the review's B6).
 */
export function heldByOf(
	name: string,
	definition: (AnyZodCommandDefinition & { approval?: unknown }) | undefined,
	apps: AppsRuntime
): 'destructive' | 'approval' | undefined {
	if (definition?.destructive === true) return 'destructive';
	// `required`, or a policy decided per call (held, failing safe); `not-required` holds nothing (re-check 2, B6).
	if (definition?.approval !== undefined && definition.approval !== 'not-required')
		return 'approval';
	const owner = apps.owners.get(name);
	if (!owner?.recorded) return undefined;
	// Its registration's, which an agent-only command's palette row would not show (the review's B6).
	if (owner.approval === 'required') return 'approval';
	const rows = apps.commandList(owner.instance);
	const row = rows.success ? rows.data?.commands.find((each) => each.name === name) : undefined;
	// `required` alone: a server's `not-required` holds nothing (the re-check's N3).
	return (row as { approval?: unknown } | undefined)?.approval === 'required'
		? 'approval'
		: undefined;
}

/** A mounted instance that does not serve the call's project, refused before any question (6.1's order, B7). */
export function mountPreflight(
	name: string,
	context: CommandContext,
	apps: AppsRuntime,
	scope: ScopeRuntime
): CommandResult<never> | undefined {
	const owner = apps.owners.get(name);
	if (!owner?.recorded) return undefined;
	const call = context as { actor?: AccessActorV1; scope?: ScopeV1 };
	const project = call.scope?.project;
	return mountProjectRefusal(
		scope.workspaceApps.get(owner.instance)?.projects,
		project === undefined ? undefined : scope.projects.get(project)?.slug,
		(slug) => {
			const found = scope.projects.all().find((each) => each.slug === slug);
			return (
				found !== undefined &&
				scope.allows(call.actor as AccessActorV1, {
					workspace: scope.workspace.id,
					project: found.id,
				})
			);
		}
	);
}

/**
 * A confirmation's card for the copilot (6.2): a reader's, by the inbox's rule, an absent actor too (a signed-out
 * `local` page), so a row of a scope they may not enter now is none (re-checks 3 and 4); the kernel's own lookups name
 * no reader.
 */
export const readerCard =
	(
		store: DataAdapter,
		scope: ScopeRuntime,
		clock: () => number,
		live?: {
			heldBy?: (command: string) => 'destructive' | 'approval' | undefined;
			declares?: (command: string) => boolean;
		}
	) =>
	async (
		id: string,
		person: string,
		options: { now?: number; reader?: { actor: unknown } }
	): Promise<CopilotConfirmationCardV1 | undefined> => {
		const card = await confirmationCardOf(
			store,
			scope.workspace.id,
			id,
			person,
			options.now ?? clock(),
			live
		);
		if (card && options.reader && !scope.allows(options.reader.actor as AccessActorV1, card.scope))
			return undefined;
		return card;
	};

/** Which pending rows a turn or delegation's end withdraws (3.5, 9.8): by session+turn(+delegation), or one by id. */
export const withdrawalMatch =
	(match: { session: string; turn: number; delegation?: string } | { id: string }) =>
	(row: { id: string; confirmation: ConfirmationRecordV1 }): boolean =>
		'id' in match
			? row.id === match.id
			: row.confirmation.session === match.session &&
				row.confirmation.trace?.turn === match.turn &&
				(match.delegation === undefined ||
					(row.confirmation.trace as { delegation?: string } | undefined)?.delegation ===
						match.delegation);

/** A native or view app's `confirm_prompt` (phase 4's 7.2); a mounted tool's is refused. */
export function confirmPromptFor(
	apps: AppsRuntime,
	command: string
): { prompt: string; instance: string; title: string; danger: boolean } | undefined {
	const owner = apps.owners.get(command);
	const definition = owner && apps.commands.find((each) => each.name === command);
	const prompt = (definition as { confirmPrompt?: string } | undefined)?.confirmPrompt;
	if (!owner || !definition || typeof prompt !== 'string' || owner.recorded) return undefined;
	return {
		prompt,
		instance: owner.instance,
		title: definition.title ?? command,
		danger: definition.destructive === true,
	};
}

/**
 * A mounted command as 4.5 and 5.1 read it: its instance, its entry's `labels`, whether the entry names it, and the
 * deployer's words for the instance (its entry's or manifest's title), never the server's.
 */
export function mountOf(
	apps: AppsRuntime,
	name: string
):
	| {
			instance: string;
			labels: 'whole' | 'per-part';
			named: boolean;
			deployerText: string;
			task?: 'optional' | 'required';
			taskState?: string;
			trusted?: true;
			sends?: true;
	  }
	| undefined {
	const owner = apps.owners.get(name);
	if (!owner?.recorded) return undefined;
	const title = apps.summaries().find((app) => app.instance === owner.instance)?.title;
	const base = title ? `A command of ${title.slice(0, 80)}, a mounted server.` : '';
	const desc = owner.description?.trim().slice(0, 500) ?? '';
	return {
		instance: owner.instance,
		labels: owner.labels === 'per-part' ? 'per-part' : 'whole',
		named: owner.named === true,
		deployerText: base && desc ? `${base} ${desc}` : base || desc,
		...(owner.task !== undefined ? { task: owner.task } : {}),
		...(owner.taskState !== undefined ? { taskState: owner.taskState } : {}),
		...(owner.trust ? { trusted: true as const } : {}),
		...(owner.sends || owner.trust === 'sends' ? { sends: true as const } : {}),
	};
}

/** Shell reads whose result lists a mounted catalog: its servers' names, descriptions and schemas (B1). */
const CATALOG_READS: readonly string[] = [
	'app-command-list',
	'app-instance-list',
	'app-instance-refresh',
	'app-get',
	'app-list',
	'palette-search',
];

/** A list a result holds, or none. */
const listOf = <T>(value: unknown): T[] => (Array.isArray(value) ? value : []);

/**
 * The app instances whose own words a shell read's `data` gives back (phase 5's 5.3, T20 and D200), for the copilot's
 * taint to mark its read with the mounts each holds: the source of each notice listed, the instance whose selection is
 * read, an app's status items, an event an app's own call made, and the app that wrote a document's title or tags
 * last. Here, not in `late-copilot`, for that chunk's budget. Anything not an instance's name is dropped by the caller.
 */
export function appWordsIn(name: string, input: unknown, data: Record<string, unknown>): unknown[] {
	if (name === 'notification-list')
		return listOf<{ source?: unknown }>(data.notifications).map((row) => row.source);
	if (name === 'app-selection-get')
		return data.id === null ? [] : [(input as { instance?: unknown }).instance];
	// Only the app that declares a status item sets it (`status-item-set`), so any value is its words.
	if (name === 'app-get')
		return Object.values(data.statusItems ?? {}).join('') ? [data.instance] : [];
	// An event holds no input or content (9.2); one an app's own call made, `app:<instance>`, is that app's act. One the
	// person, an agent or the shell made is the shell's, though it names an app (an `app-mutated` the copilot called).
	if (name === 'event-list')
		return listOf<{ actor?: string }>(data.events).map(
			(event) => /^app:(.+)/.exec(event.actor ?? '')?.[1]
		);
	// A document's record names the app that wrote its title or its tags last, field by field.
	if (name.startsWith('document-'))
		return [data, ...listOf(data.documents)].flatMap((row) =>
			Object.values((row as { writers?: object } | null)?.writers ?? {})
		);
	return [];
}

/**
 * The mounted instances whose servers' words a shell read's result can carry (B1): the instance it names, and every
 * mounted instance or command of one the result names.
 */
export function mountWordsIn(
	apps: AppsRuntime,
	name: string,
	input: unknown,
	result: CommandResult
): { whole: string[]; vouched: string[] } {
	// Mail F8 (spec §6.7, T-K9): every `statusMessage` on `task-*` is the instance's words (content).
	if (
		name === 'task-start' ||
		name === 'task-get' ||
		name === 'task-list' ||
		name === 'task-cancel'
	) {
		const data = (result as { data?: unknown }).data as
			| {
					task?: { instance?: unknown; statusMessage?: unknown };
					tasks?: Array<{ instance?: unknown; statusMessage?: unknown }>;
			  }
			| undefined;
		const rows = name === 'task-list' ? (data?.tasks ?? []) : data?.task ? [data.task] : [];
		const named = new Set<string>();
		for (const row of rows) {
			if (
				typeof row?.instance === 'string' &&
				typeof row.statusMessage === 'string' &&
				row.statusMessage.length > 0
			) {
				named.add(row.instance);
			}
		}
		return { whole: [...named], vouched: [] };
	}
	if (!CATALOG_READS.includes(name)) return { whole: [], vouched: [] };
	const text = JSON.stringify((result as { data?: unknown }).data ?? {});
	const asked = (input as { instance?: unknown } | null)?.instance;
	const named = new Set<string>();
	// A `per-part` instance's words are its claims, which taint nothing (5.1); an instance with no command known yet is
	// read as `whole`.
	const vouched = new Set(
		[...apps.owners.values()].flatMap((owner) =>
			owner.recorded && owner.labels === 'per-part' ? [owner.instance] : []
		)
	);
	for (const [command, owner] of apps.owners) {
		if (!owner.recorded || vouched.has(owner.instance)) continue;
		if (
			owner.instance === asked ||
			text.includes(`"${command}"`) ||
			text.includes(`"${owner.instance}"`)
		)
			named.add(owner.instance);
	}
	for (const row of apps.instances())
		if (
			!vouched.has(row.instance) &&
			(row.instance === asked || text.includes(`"${row.instance}"`))
		)
			named.add(row.instance);
	const claims = [...vouched].filter(
		(instance) =>
			instance === asked ||
			text.includes(`"${instance}"`) ||
			[...apps.owners].some(
				([command, owner]) => owner.instance === instance && text.includes(`"${command}"`)
			)
	);
	return { whole: [...named], vouched: claims };
}

/** Whether the app owning a native or view command holds `grant`, served (5.3's `http`). */
export function holdsGrant(apps: AppsRuntime, name: string, grant: string): boolean {
	const owner = apps.owners.get(name);
	if (!owner || owner.recorded) return false;
	const detail = apps.detail(owner.instance);
	return (
		detail.success === true &&
		(detail.data?.grants ?? []).some((each) => each.name === grant && each.served)
	);
}

/** What the copilot's wiring reads of `late/`, built after it: each by a getter, read at a call, never at the wiring. */
export interface CopilotWiringRefs {
	settings():
		| {
				refusesAgent(name: string, input: unknown): boolean;
				copilotTurnLimits(): CopilotTurnLimitsV1;
				copilotSessionDays?(): number;
				sections?(): readonly {
					fullId: string;
					section: {
						levels: readonly string[];
						schema: { properties: Record<string, { levels?: readonly string[] } | undefined> };
					};
				}[];
		  }
		| undefined;
	autonomy(): Pick<Autonomy, 'resolveFor'>;
	confirmations(): Pick<Confirmations, 'withdraw' | 'chain'>;
	definitionOf(name: string): (AnyZodCommandDefinition & { approval?: unknown }) | undefined;
	confirmPromptOf(name: string): unknown;
	digest(value: unknown): Promise<string>;
	/** `HUMAN_COMMANDS` and `OWNER_COMMANDS`, from the `late-identity` chunk, which this module does not import. */
	humanOnly(name: string): boolean;
	/** `PERSON_SESSION`, `late/`'s own. */
	personSession(name: string): boolean;
	/** True once the applied projection or kernel host is `'desktop'` (amendment 8.3). */
	isDesktop?(): boolean;
	/** Stage-B agent packs runtime (phase 5 specification, 9.6). */
	packs?(): import('./packs.js').PacksRuntime;
	/** Hosted browser: defers confirmation/execution to `POST <base>api/copilot/call` (phase 5, 10.2.5). */
	deferredToServer?(name: string, input: unknown, context: CommandContext): boolean;
	/** True only on a live hosted browser with `copilotCall` (false during replay). */
	canWithdrawServer?(): boolean;
	/** Active document editor owner for `shell-open` preflight (#3577). */
	editorOwner?(): Promise<string | null> | undefined;
	/** Builder hooks (phase 7's 3.7 taint + preflight before autonomy enforcement). */
	builder?: {
		taintSources(name: string, input: unknown, result: CommandResult): string[];
		previewDefinitionOf?(name: string): AnyZodCommandDefinition | undefined;
		preflight(
			name: string,
			input: unknown,
			context: CommandContext
		): Promise<CommandResult<never> | undefined>;
		ceilingOf?(
			name: string,
			input: unknown,
			context: CommandContext,
			tainted: boolean
		): Promise<string | undefined>;
	} & NonNullable<CopilotDeps['builder']>;
	/** Phase 7's automations (13.2): their runs, an agent's create always asked, and their reads' taint. */
	automations?: NonNullable<CopilotDeps['automations']> & {
		taintSources(name: string, result: CommandResult): string[];
		admit(
			actor: string,
			onBehalfOf: string | undefined,
			final?: boolean
		): CommandResult<never> | undefined;
	};
	/** Mail F8 (spec §6.3 steps 1–4): preflight `task-start` before autonomy and confirmation. */
	taskPreflight?: CopilotDeps['taskPreflight'];
	/** A document's links, as `document-link-list` finds them, for the projects a shell command acts on (6.1). */
	linksOf: import('./shell-preflight.js').ShellTargetsEnv['linksOf'];
	/** Mail F8 (phase 5 §6.1): `task-cancel` ownership/readability preflight before confirmation. */
	taskCancelPreflight?(
		input: unknown,
		context: CommandContext
	): Promise<CommandResult<never> | undefined>;
}

const DESKTOP_PROVIDER_MISSING =
	'Open Loam → Copilot Models… (or click Configure model…) to add a model provider.';

/**
 * The copilot's records, commands and phase 5's enforcement (its 6.1), wired to `late/`'s parts: the `late-copilot`
 * chunk's factory is given, so this module imports nothing of that chunk.
 */
export function copilotPartsOf(
	create: typeof import('../copilot/commands.js').createCopilotParts,
	deps: LateCommandDeps,
	documents: DocumentCheck,
	refs: CopilotWiringRefs
): CopilotParts {
	const { apps, scope } = deps;
	const now = () => deps.clock?.now() ?? Date.now();
	const preflight = () => import('./shell-preflight.js');
	const shellTargets: NonNullable<CopilotDeps['shellTargets']> = async (name, input, context) =>
		(await preflight()).shellTargets(name, input, context, {
			deps,
			documents,
			linksOf: refs.linksOf,
		});
	const parts = create({
		providerMissing: () =>
			refs.isDesktop?.() || deps.host === 'desktop' ? DESKTOP_PROVIDER_MISSING : undefined,
		store: deps.store,
		workspace: scope.workspace.id,
		options: deps.copilot,
		kit: DOCUMENT_KIT,
		// A preview's own command (3.7) by its definition, which the kernel's map of mutations does not hold.
		isMutation: (name) =>
			deps.isMutation(name) || refs.builder?.previewDefinitionOf?.(name)?.mutation === true,
		isMounted: (name) => apps().owners.get(name)?.recorded === true,
		instanceOf: (name) => apps().owners.get(name)?.instance,
		// 7.3: a unit's submit names its server's tool; the shell's name for it is the instance's own.
		commandOfTool: (instance, tool) => {
			for (const [name, owner] of apps().owners)
				if (owner.recorded && owner.instance === instance && owner.tool === tool) return name;
			return undefined;
		},
		// 4.5 and 5.1: the entry's `labels`, whether it names the command, and the deployer's words for the instance.
		mountOf: (name) => mountOf(apps(), name),
		trusts: (instance) => apps().trusted?.(instance) === true,
		// 5.3: a native or view app whose `http` grant is served.
		holdsHttp: (name) => holdsGrant(apps(), name, 'http'),
		instanceHoldsHttp: (instance) => {
			const detail = apps().detail(instance);
			return (
				detail.success === true &&
				(detail.data?.grants ?? []).some((each) => each.name === 'http' && each.served)
			);
		},
		// B1 & phase 7's 3.7: a shell read listing a mounted catalog or artifact text carries untrusted content.
		mountWordsOf: (name, input, result) => {
			const base = mountWordsIn(apps(), name, input, result);
			const extra = [
				...(refs.builder?.taintSources(name, input, result) ?? []),
				...(refs.automations?.taintSources(name, result) ?? []),
			];
			return extra.length > 0 ? { ...base, whole: [...base.whole, ...extra] } : base;
		},
		// T20 and D200: what a shell read gives back of an app's own words.
		appWordsOf: appWordsIn,
		agentCommands: () => deps.agentCommands?.() ?? [],
		// A kernel always gives it; a test of `late/` alone has no copilot, so its calls fail closed.
		callAsCopilot: (name, input, trace, scope, agent, specialistTools) =>
			deps.callAsCopilot?.(name, input, trace, scope, agent, specialistTools) ??
			Promise.resolve(
				DOCUMENT_KIT.kernelFailure(
					'COPILOT_PORT_REFUSED',
					'This kernel has no copilot',
					'None: only the runtime uses the port'
				)
			),
		runBoot: (name, input) => deps.runBoot(name, input) as Promise<CommandResult>,
		humanOnly: refs.humanOnly,
		// A write whose own handler refuses every agent with its hand-off reaches that handler (phase 4's 3.2, F2).
		handlerRefuses: (name, input) =>
			refs.settings()?.refusesAgent(name, input) === true ||
			membersHandOff(name, input, (slug) => teamListed(scope.workspaceApps.all(), slug)),
		enterable: (context) => {
			const allowed = scope.allows(
				context.actor as AccessActorV1,
				(context as { scope?: ScopeV1 }).scope ?? {
					workspace: scope.workspace.id,
				}
			);
			// Refused by a write that ended since the call's checks: its entry keeps its place after it (#5769).
			if (!allowed && context.traceId !== undefined) noteRefused(deps, context, 'project');
			return allowed;
		},
		...(deps.suspendOrder ? { suspendOrder: deps.suspendOrder } : {}),
		internal: (name) => INTERNAL_COMMANDS.includes(name),
		digest: async (value) => refs.digest(value),
		now,
		person: () => personOf({ actor: sessionActor(deps.auth, deps.clock) }),
		// Phase 5's enforcement (its 6.1), over phase 4's autonomy and confirmations, built below.
		// A preview's call is never suggested: a suggestion runs by its name, which the installed copy has too. It is asked,
		// which the confirmations' gate refuses for a preview (phase 7's 5.5).
		resolve: async (name, context, targets) => {
			const resolved = await refs.autonomy().resolveFor(name, context, targets);
			return resolved?.mode === 'suggest' && PREVIEW_MARK in context
				? { ...resolved, mode: 'ask' }
				: resolved;
		},
		// A preview's call by its draft too, whatever the installed copy of its name says (phase 7's 5.5).
		heldBy: (name, call) =>
			heldByOf(name, refs.definitionOf(name), apps()) ??
			(call && PREVIEW_MARK in call
				? heldByOf(name, refs.builder?.previewDefinitionOf?.(name), apps())
				: undefined),
		// A mounted instance that does not serve the call's project refuses before any question (6.1's order, B7).
		preflight: (name, context) => mountPreflight(name, context, apps(), scope),
		// Lazy shell resource preflight (#3577) + builder preflight (phase 7 step 4), before autonomy enforcement.
		shellPreflight: async (name, input, context) => {
			if (name === 'task-cancel') {
				const taskRefusal = await refs.taskCancelPreflight?.(input, context);
				if (taskRefusal) return taskRefusal;
			}
			const builderRefusal = await refs.builder?.preflight(name, input, context);
			if (builderRefusal) return builderRefusal;
			return preflight().then(
				(mod) =>
					mod.runShellPreflight(name, input, context, [
						deps,
						documents,
						refs,
						DOCUMENT_KIT,
						canOpen,
						disabledRefusal,
						documentNotFound,
						canOpenInboxTarget,
					]),
				() => undefined
			);
		},
		shellTargets,
		// A connected app's list, as `document-sync` runs it (D263): what was asked for was the sync, by `ceilingOf` below.
		journaled: (name, context) =>
			!(context as { [LISTING]?: true } | undefined)?.[LISTING] &&
			(deps.journaled?.(name, context) ?? true),
		// Phase 7's 3.7: an agent's `app-preview` beyond the person's confirmed baseline asks.
		// Phase 7's 13.2: an agent's `automation-create` is asked whatever the rows say, since it acts after the session.
		automationAdmit: refs.automations?.admit,
		ceilingOf: async (name, input, context, tainted) =>
			name === 'automation-create'
				? 'automation'
				: name === 'document-sync'
					? (await preflight()).syncAskedOf(context)
					: refs.builder?.ceilingOf?.(name, input, context, tainted),
		declares: (name) => refs.confirmPromptOf(name) !== undefined,
		personSession: refs.personSession,
		confirmationOf: (id, person, options = {}) => {
			if (options.traceId !== undefined) {
				noteRead(deps, options, 'confirmation');
				if (options.reader) noteRead(deps, options, 'project');
			}
			// Serialize with the person's confirmation writes so a reshow batch and its observe swap
			// are never observed mid-transition (#2307).
			return refs.confirmations().chain(person, () =>
				readerCard(deps.store, scope, now, {
					heldBy: (name) => heldByOf(name, refs.definitionOf(name), apps()),
					declares: (name) => refs.confirmPromptOf(name) !== undefined,
				})(id, person, options)
			);
		},
		allows: (actor, target) => scope.allows(actor as AccessActorV1, target),
		pendingAsked: (person, traceId) => {
			noteRead(deps, { traceId }, 'confirmation');
			return pendingAskedOf(deps.store, scope.workspace.id, person, now());
		},
		// By the session and turn the kernel stored on each, or one id; with no call, on the kernel's clock (3.5).
		withdraw: (context, match, person) =>
			refs
				.confirmations()
				.withdraw(
					context ?? ({ clock: { now } } as CommandContext),
					withdrawalMatch(match),
					person
				),
		// Read each attached link as the calling person under `decideAccess` (3.5, 5.1, #1508, #3586).
		readAttachment: async (link, context, signal) => {
			const { readAttachment } = await import('./copilot-attachment-read.js');
			return readAttachment(
				deps,
				documents,
				refs.confirmPromptOf,
				link,
				context ??
					({
						actor: sessionActor(deps.auth, deps.clock),
						clock: { now },
					} as CommandContext),
				signal
			);
		},
		turnLimits: () => refs.settings()?.copilotTurnLimits(),
		runRetentionDays: () => refs.settings()?.copilotSessionDays?.(),
		knownCommand: (name) => refs.definitionOf(name) !== undefined || apps().owners.has(name),
		specialists: () => [...(apps().specialists?.() ?? []), ...(refs.packs?.().specialists() ?? [])],
		giveWay: (listed, ...rest) => apps().giveWay?.(listed, ...rest) ?? [...listed],
		canOpenApp: (instance, project) => canOpen(apps(), scope, instance, project) === undefined,
		resolveProject: (ref) => scope.project(ref)?.id,
		isProjectActive: (id) => scope.projects.get(id)?.status === 'active',
		provider: deps.identity?.mode === 'provider',
		gated: deps.gated === true,
		isOwner: (person, call) => isOwner(scope.membershipOf(call), person),
		agentMemberOf: (id) => scope.agents?.get(id),
		ownerOf: (name) => {
			const owner = apps().owners.get(name);
			return owner ? { instance: owner.instance, app: owner.app } : undefined;
		},
		isAppReady: (instance) =>
			apps()
				.summaries()
				.some((app) => app.instance === instance && app.state === 'ready'),
		projectSlugOf: (projectId) => scope.projects.get(projectId)?.slug,
		packSkills: (target, text) => refs.packs?.().skillsFor(target, text) ?? [],
		builder: refs.builder,
		automations: refs.automations,
		...(refs.taskPreflight ? { taskPreflight: refs.taskPreflight } : {}),
		...(refs.deferredToServer ? { deferredToServer: refs.deferredToServer } : {}),
		...(refs.canWithdrawServer ? { canWithdrawServer: refs.canWithdrawServer } : {}),
	});
	return Object.assign(parts, { targetsOf: shellTargets });
}

/**
 * Phase 5's `ask` of a command that declares no `confirm_prompt` (6.1, 6.2), in the shell's words, naming the bound
 * enforcement put in the chain, if any.
 */
export function genericAskedFor(
	definition: (AnyZodCommandDefinition & { approval?: unknown }) | undefined,
	instance: string | undefined,
	enforced: {
		asked: Omit<Partial<ConfirmationAskedV1>, 'chain'> & { chain: ReadonlyArray<{ id: string }> };
	},
	titleOf: (id: string) => string = (id) => id
): ReturnType<typeof genericAskedOf> | undefined {
	if (!definition) return undefined;
	const named = (...ids: string[]) =>
		enforced.asked.chain.find((step) => ids.includes(step.id))?.id as Parameters<
			typeof genericAskedOf
		>[2];
	// What no setting changes first; then taint, which the sources say; then a trusted app's own label, or an outside
	// agent's use of an app that is not trusted (#5633).
	const held =
		named('destructive', 'approval') ??
		(enforced.asked.reason === 'taint' ? undefined : named('sends', 'unsaid', 'outside', 'target'));
	const { reason, sources, apps } = enforced.asked;
	const made = genericAskedOf(
		definition,
		instance ?? 'shell',
		held,
		reason === 'taint' ? sources?.map(titleOf) : undefined
	);
	// `document-sync` (D263).
	if (apps?.length) made.prompt += ` It asks ${apps.map(titleOf).join(', ')} what they hold.`;
	return made;
}
