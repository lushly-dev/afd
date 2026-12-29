/**
 * @fileoverview Read-only shell resource validation run before autonomy enforcement (phase 5 specification, 6.1;
 * #3577): mirrors how `scopeMiddleware` checks app commands before `enforcement.gate`, so a shell command naming an
 * invalid, missing, restricted, out-of-scope, trashed, archived, disabled or unlisted target refuses without raising a
 * confirmation or suggestion. {@link shellTargets} then says which projects the call acts on, whose rules it meets.
 *
 * Loaded lazily on the first agent/MCP call to a shell command so human sessions and stage B pay zero bytes. Imports
 * types alone so Rolldown splits no shared module out of first paint or `late`.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { NotificationV1 } from '@lushly-dev/loam-sdk';
import type { DataAdapter } from '@lushly-dev/local-db';
import type { AppsRuntime } from '../apps-runtime.js';
import type { KernelFieldContext } from '../context-fields.js';
import type { ChangeCommandV1, MakeDeps } from '../documents/connected-make.js';
import type { DocumentCheck, RegisteredTypeV1 } from '../documents/document-types.js';
import type { LoamKernelErrorCode } from '../errors.js';
import type { KernelPartsInternals } from '../replay-internals.js';
import type { AccessActorV1 } from '../scope/access.js';
import type { DocumentKit } from '../scope/command-kit.js';
import type { ProjectV1, ScopeV1 } from '../scope/records.js';
import type { ScopeRuntime } from '../scope/runtime.js';
import type { ResourceLinkV2 } from '../types.js';
import type { LateCommandDeps } from './types.js';

/** Shape of a registered settings section needed by `setting-set` / `setting-reset` preflight. */
export interface PreflightSettingSection {
	fullId: string;
	section: {
		levels: readonly string[];
		schema: { properties: Record<string, { levels?: readonly string[] } | undefined> };
	};
}

/** Runtime helpers passed from `late` so this lazy chunk imports types alone. */
export interface ShellPreflightKit {
	docKit: Pick<
		DocumentKit,
		| 'archivedRefusal'
		| 'kernelFailure'
		| 'markOversized'
		| 'passes'
		| 'projectNotFound'
		| 'unarchived'
	>;
	canOpen(
		apps: AppsRuntime,
		scope: ScopeRuntime,
		instance: string,
		project: string | undefined,
		call?: CommandContext
	): CommandResult<never> | undefined;
	disabledRefusal(scope: ScopeRuntime, instance: string): CommandResult<never> | undefined;
	documentNotFound(): CommandResult<never>;
	canOpenInboxTarget(
		deps: { store: DataAdapter; scope: ScopeRuntime; apps: () => AppsRuntime },
		id: string,
		context: CommandContext,
		options: { requireConfirmation: boolean; scope: ScopeV1 }
	): Promise<CommandResult<never> | undefined>;
}

const connected = () => import('./connected-parts.js');

/** `trust-records.ts`' `CHANGE_KEPT`, and by `Symbol.for` its `CHANGE_ASKED`. */
const CHANGE = 'dev.loam/change-asked';

/** Its `SYNC_ASKED`: what a `document-sync` let through here would ask, so its card names what was found then. */
const SYNC = 'dev.loam/sync-asked';

/** Inputs supplied lazily by `late/copilot-wiring.ts` (`late-copilot` loads this module). */
export interface ShellPreflightEnv {
	deps: {
		store: DataAdapter;
		scope: ScopeRuntime;
		apps(): AppsRuntime;
		registryLookupRefusal?: LateCommandDeps['registryLookupRefusal'];
		state?: { activeApp(): string | null };
		identity?: { mode?: string };
		clock?: { now(): number };
		internals?: Pick<KernelPartsInternals, 'replaying' | 'recordedResult'>;
	};
	documents: DocumentCheck;
	refs?: {
		settings?(): { sections?(): readonly PreflightSettingSection[] } | undefined;
		editorOwner?(): Promise<string | null> | undefined;
	};
	kit: ShellPreflightKit;
}

/** Compact tuple form passed from `late/copilot-wiring.ts` to keep `late` within budget. */
export type ShellPreflightArgs = readonly [
	ShellPreflightEnv['deps'],
	DocumentCheck,
	ShellPreflightEnv['refs'],
	ShellPreflightKit['docKit'],
	ShellPreflightKit['canOpen'],
	ShellPreflightKit['disabledRefusal'],
	ShellPreflightKit['documentNotFound'],
	ShellPreflightKit['canOpenInboxTarget'],
];

const NOTICE_ID = /^s?ntf_[a-z0-9]{16}$/;

const PROJECT_SLUG = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const slugOf = (name: string): string =>
	name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');

/** `project-create`'s and `-update`'s own refusal of a customer or a purpose (`scope/project-writes.ts`, #5769). */
function projectTextRefusal(
	arg: Record<string, unknown>,
	kernelFailure: ShellPreflightKit['docKit']['kernelFailure']
): CommandResult<never> | undefined {
	for (const [key, most, code] of [
		['customer', 80, 'PROJECT_CUSTOMER_INVALID'],
		['purpose', 280, 'PROJECT_PURPOSE_INVALID'],
	] as const) {
		const text = arg[key];
		if (typeof text !== 'string') continue;
		const { length } = text.trim().replace(/\s+/g, ' ');
		if (length === 0 || length > most)
			return kernelFailure(
				code,
				`A project's ${key} is 1 to ${most} characters`,
				`Give a shorter, nonempty ${key}, or null for none`
			);
	}
	return undefined;
}

/** `project-update`'s refusal of a change to the project's parts, by its own check. */
async function partsRefusal(
	project: ProjectV1,
	arg: Record<string, unknown>,
	archivedRefusal: ShellPreflightKit['docKit']['archivedRefusal']
): Promise<CommandResult<never> | undefined> {
	if (!Array.isArray(arg.parts)) return undefined;
	if (project.status === 'archived') return archivedRefusal(project);
	const { changedParts } = await import('../scope/project-parts.js');
	let made = 0;
	const changed = changedParts(project.parts ?? [], arg as never, () => `${++made}`);
	return 'success' in changed ? changed : undefined;
}

/** Shell commands naming one project in `input.project` that refuse missing or restricted targets. */
const PROJECT_PREFLIGHT = new Set([
	'project-update',
	'project-archive',
	'project-restore',
	'project-get',
	'project-summary-get',
	'project-review-get',
]);

/** Shell document commands whose first resource check is `documents.find(input.document, name, context)`. */
const DOC_FIND_PREFLIGHT = new Set([
	'document-rename',
	'document-update',
	'document-trash',
	'document-restore',
	'document-get',
	'document-export',
	'document-link-list',
	'document-content-get',
	'document-content-set',
]);

/** What {@link shellTargets} reads: a document's links by its id, as `document-link-list` finds them. */
export interface ShellTargetsEnv {
	deps: { store: DataAdapter; scope: ScopeRuntime };
	documents: DocumentCheck;
	linksOf(document: string): Promise<Record<'out' | 'in', readonly { from: string; to: string }[]>>;
}

/** Commands that act on the workspace whatever they are called in: they make or remove a record in no project. */
const WORKSPACE_ACTS = new Set(['project-create', 'automation-create', 'automation-delete']);

/** Commands whose `all: true` acts on the person's notices in every project. */
const ALL_NOTICES = new Set(['notification-read', 'notification-archive']);

const isRefusal = (value: object): value is CommandResult<never> => 'success' in value;

/**
 * The projects a shell command acts on beside its call's scope, `null` for the workspace (phase 5 specification, 6.1):
 * the project its input names, that of each record its input names, and that of each document whose title it answers
 * with. Empty when there is none: it acts in its call's scope. Undefined when one cannot be worked out, which asks. Read
 * after {@link runShellPreflight}, which refuses a project or record that is missing or that the caller may not enter,
 * and never for a command the gate asks nothing of, such as a read the journal leaves out.
 */
export async function shellTargets(
	name: string,
	input: unknown,
	context: CommandContext,
	{ deps: { store, scope }, documents, linksOf }: ShellTargetsEnv
): Promise<ReadonlyArray<string | null> | undefined> {
	const arg = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
	const actor = context.actor as AccessActorV1;
	const ws = scope.workspace.id;
	const may = (project: string) => scope.allows(actor, { workspace: ws, project });
	const at = new Set<string | null>();
	let unknown = false;
	const reads = (record: string) => documents.order(context, `record:${record}`)?.read();

	const project = (ref: unknown) => {
		if (ref === null) return void at.add(null);
		reads('project');
		const found = typeof ref === 'string' ? scope.project(ref) : undefined;
		if (found && may(found.id)) at.add(found.id);
		else unknown = true;
	};
	const every = () => {
		reads('project');
		at.add(null);
		for (const { id } of scope.projects.all()) if (may(id)) at.add(id);
	};
	const held = (record: { scope?: ScopeV1 } | null | undefined) => {
		if (record?.scope?.workspace === ws) project(record.scope.project ?? null);
		else unknown = true;
	};
	// `document-link-list` reads across scopes and in the trash, as each of these commands does.
	const document = async (id: unknown) => {
		const record = await documents.find(id, 'document-link-list', context);
		if (isRefusal(record)) unknown = true;
		else held(record);
	};

	if (name === 'shell-open') {
		// Where main goes, as its handler takes it: a document's own scope, a project itself, else the link's scope.
		const target = arg.target as ResourceLinkV2 | undefined;
		if (target?.kind === 'document') await document(target.document);
		else if (target) project((target.kind === 'project' ? target : target.scope).project ?? null);
		else unknown = true;
		return unknown ? undefined : [...at];
	}

	if (WORKSPACE_ACTS.has(name)) at.add(null);
	// `project-work-list` tells of the latest work in each project it finds.
	if (name === 'project-work-list' || (ALL_NOTICES.has(name) && arg.all === true)) every();
	if (arg.document !== undefined) await document(arg.document);
	if (name === 'document-list' && arg.project === 'all') every();
	else if (arg.project !== undefined) project(arg.project);
	// Moved with no project named, a document lands in the call's scope, beside the one it leaves.
	else if (name === 'document-move')
		at.add((context as { scope?: ScopeV1 }).scope?.project ?? null);

	if (name === 'document-link-add') {
		await document(arg.from);
		await document(arg.to);
	}
	if (name === 'document-link-remove') {
		reads('document-link');
		const link = await store.get<{ from: string; to: string }>('document-link', String(arg.link));
		await document(link?.from);
		await document(link?.to);
	}
	if (name === 'document-link-list') {
		reads('document-link');
		const links = await linksOf(String(arg.document));
		for (const [direction, other] of [
			['out', 'to'],
			['in', 'from'],
		] as const)
			if (arg.direction === undefined || arg.direction === 'both' || arg.direction === direction)
				for (const link of links[direction]) {
					// One the caller may not read is left out of the answer, and so of the projects it is about.
					const record = await documents.find(link[other], name, context);
					if (!isRefusal(record)) held(record);
				}
	}
	for (const table of ['task', 'notification'])
		if (typeof arg[table] === 'string') {
			reads(table);
			held(await store.get<{ scope?: ScopeV1 }>(table, arg[table]));
		}
	return unknown ? undefined : [...at];
}

/**
 * Run read-only resource validation for a shell command before autonomy mode enforcement (#3577).
 * Returns a refusal identical in code and non-leakage properties to the command's own handler, or `undefined`.
 */
export async function runShellPreflight(
	name: string,
	input: unknown,
	context: CommandContext,
	source: ShellPreflightEnv | ShellPreflightArgs
): Promise<CommandResult<never> | undefined> {
	const env: ShellPreflightEnv = Array.isArray(source)
		? {
				deps: source[0],
				documents: source[1],
				refs: source[2],
				kit: {
					docKit: source[3],
					canOpen: source[4],
					disabledRefusal: source[5],
					documentNotFound: source[6],
					canOpenInboxTarget: source[7],
				},
			}
		: (source as ShellPreflightEnv);
	const { deps, documents, refs, kit } = env;
	const { store, scope } = deps;
	const apps = deps.apps();
	const { archivedRefusal, kernelFailure, markOversized, passes, projectNotFound, unarchived } =
		kit.docKit;
	/** Line 2 for the call, whose entry keeps that it passed (#5933). */
	const enters = (at: ScopeV1): boolean =>
		passes(context, 'access', at.project, scope.allows(actor, at));
	const arg = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
	const actor = context.actor as AccessActorV1;
	const ws = scope.workspace.id;

	const targetScope = (ref: unknown): ScopeV1 | CommandResult<never> => {
		const here = (context as { scope?: ScopeV1 }).scope ?? { workspace: ws };
		if (ref === undefined) {
			if (here.project !== undefined) documents.order(context, 'record:project')?.read();
			return enters(here) ? here : projectNotFound();
		}
		if (ref === null) {
			const at = { workspace: ws };
			return scope.allows(actor, at) ? at : projectNotFound();
		}
		documents.order(context, 'record:project')?.read();
		const found = typeof ref === 'string' ? scope.project(ref) : undefined;
		const at = { workspace: ws, project: found?.id as string };
		return found && enters(at) ? at : projectNotFound();
	};

	const typeOf = (typeId: unknown): RegisteredTypeV1 | CommandResult<never> => {
		const found =
			typeof typeId === 'string' ? documents.types(context).types.get(typeId) : undefined;
		// An app that is off has no types here, so one found says that its app was on (#5933).
		if (found) passes(context, 'app', found.instance, true);
		return (
			found ??
			kernelFailure(
				'DOCUMENT_TYPE_UNAVAILABLE',
				`No app this workspace runs provides the document type '${String(typeId)}'`,
				'List the apps with app-list, or redeploy the app that provides it; the documents stay'
			)
		);
	};

	/** Only an agent's call is checked here, and that project's rule may not be read yet: it is named as the agent did. */
	const named = (held: ProjectV1): ProjectV1 => {
		const sent = arg.project;
		return typeof sent === 'string' ? { ...held, name: sent, slug: sent } : held;
	};

	const checkTargetAndType = (
		type: RegisteredTypeV1,
		at: ScopeV1
	): CommandResult<never> | undefined => {
		return type.scopeLevels.includes(at.project === undefined ? 'workspace' : 'project')
			? documents.opens(type, at, context)
			: // As `documents.ts`'s `levelRefusal` says it.
				kernelFailure(
					'DOCUMENT_SCOPE_UNSUPPORTED',
					`A ${type.title} ${at.project ? 'cannot be' : 'belongs'} in a project`,
					at.project
						? 'Name the workspace, with null'
						: "Run it in a project. Small things go in 'one-offs', which project-create makes if there is none"
				);
	};

	/**
	 * The project of `at` as the shared store has it, or why it is closed to the caller or archived, by this window's copy or
	 * by the store's (#6170), as `documents.ts` says both.
	 */
	const storedAt = async (
		at: ScopeV1,
		accessChecked = false
	): Promise<ProjectV1 | CommandResult<never> | undefined> => {
		if (!accessChecked && !(await documents.allows(actor, at, context))) return projectNotFound();
		if (at.project === undefined) return undefined;
		const cached = scope.projects.get(at.project);
		// Known archives keep the original text-before-parts validation below.
		if (name === 'project-update' && cached?.status === 'archived') return cached;
		if (!unarchived(context, cached)) {
			documents.order(context, 'record:project')?.read(true);
			return archivedRefusal(cached && named(cached));
		}
		const stored = await documents.project(at.project, context);
		if (unarchived(context, stored)) return stored;
		(context as KernelFieldContext).replay = 'recorded';
		return archivedRefusal(stored && named(stored));
	};

	/** Only the app that keeps a document may do this to it (D263). */
	const heldRefusal = async (instance: string, remedy: 'Make' | 'Rename' | 'Move' | 'Remove') =>
		(await connected()).heldRefusal({ kernelFailure }, apps, instance, remedy);

	/** What an app does with a document it keeps, checked before anybody is asked (D271). Another app's call has it do nothing. */
	const askApp = async (
		instance: string,
		remedy: 'Make' | 'Rename' | 'Remove'
	): Promise<CommandResult<never> | undefined> =>
		(context as { caller?: string }).caller === undefined
			? (await connected())
					.connectedMake(
						{ ...deps, check: documents } as unknown as MakeDeps,
						kit.docKit as DocumentKit
					)
					.asked(name as ChangeCommandV1, arg, context)
			: heldRefusal(instance, remedy);

	/** As `documents.ts`'s own says it, and in the same place of the journal's order. */
	const partRefusal = async (
		at: ScopeV1,
		part: unknown
	): Promise<CommandResult<never> | undefined> => {
		if (typeof part !== 'string') return undefined;
		// One that is closed to them in the shared store says nothing of its folders (#6170). Nothing waits after this.
		if (!(await documents.allows(actor, at, context))) return projectNotFound();
		const { parts } = scope.projects.get(at.project ?? '') ?? {};
		if (parts?.some((held) => held.id === part)) return undefined;
		documents.order(context, 'record:project')?.read(true);
		return kernelFailure(
			'PROJECT_PART_NOT_FOUND',
			'The project has no such folder',
			"Call project-get for the project's parts, which are its folders"
		);
	};

	// What a connected app did, or why it was not asked, is not found out again: it may be gone (D271).
	const past = deps.internals?.replaying && deps.internals.recordedResult?.(context.traceId);
	if (past && past.metadata?.['dev.loam/kept-by'] !== undefined)
		return past.error && { success: false, error: past.error, metadata: past.metadata };
	// Nor what a person was asked about it.
	const asked = past ? past.metadata?.[CHANGE] : undefined;
	if (asked) {
		Object.assign(context, { [Symbol.for(name === 'document-sync' ? SYNC : CHANGE)]: asked });
		return undefined;
	}

	if (PROJECT_PREFLIGHT.has(name)) {
		const found = typeof arg.project === 'string' ? scope.project(arg.project) : undefined;
		if (found && name === 'project-update') {
			const stored = await storedAt({ workspace: ws, project: found.id });
			if (stored && isRefusal(stored)) return stored;
			// Only the handler applies edits to stored parts. The journal can replay
			// preflight validation against this window's folders alone.
		}
		const refusal =
			found && scope.allows(actor, { workspace: ws, project: found.id })
				? (projectTextRefusal(arg, kernelFailure) ??
					(await partsRefusal(found, arg, archivedRefusal)))
				: projectNotFound();
		// A refusal is this call's answer, which a replay gives by checking again, so it keeps its place, as one in the
		// handler does (#5769). `project-get`'s read is its handler's too (#2117).
		if (refusal || name === 'project-get')
			documents.order(context, 'record:project')?.read(refusal !== undefined);
		return refusal;
	}

	if (DOC_FIND_PREFLIGHT.has(name)) {
		const rec = await documents.find(arg.document, name, context);
		if ('success' in rec) return rec;
		// Only the app that keeps it changes it (D263), so the app is what an agent asks for.
		if (rec.source && name === 'document-rename') return askApp(rec.instance, 'Rename');
		if (
			name === 'document-trash'
				? rec.source?.goneAt === null && rec.status !== 'trashed'
				: name === 'document-restore' && rec.source?.removed && rec.status === 'trashed'
		)
			return askApp(rec.instance, 'Remove');
		if (name === 'document-update') return partRefusal(rec.scope, arg.part);
		if (name === 'document-export') {
			const type = typeOf(rec.type);
			if ('success' in type) return type;
			if (type.declared.export_command === undefined && !type.kit) {
				return kernelFailure(
					'DOCUMENT_EXPORT_UNAVAILABLE',
					`The type '${type.id}' declares no export command, and the shell never reads content`,
					`Ask the owner of '${type.instance}' to declare export_command`
				);
			}
		}
		return undefined;
	}

	if (name === 'document-create' || name === 'document-move' || name === 'document-import') {
		if (name === 'document-import') {
			const bound = documents.inputBytes();
			if (new TextEncoder().encode(JSON.stringify(arg.envelope) ?? '').length > bound) {
				markOversized(scope, context);
				return kernelFailure(
					'DOCUMENT_CONTENT_TOO_LARGE',
					`The envelope is over ${bound} bytes of JSON`,
					'Import a smaller document; a type whose documents grow past that waits for collaboration'
				);
			}
			const envObj = arg.envelope as Record<string, unknown> | null | undefined;
			if (
				!envObj ||
				typeof envObj !== 'object' ||
				envObj.loam_document !== 1 ||
				typeof envObj.content_version !== 'number' ||
				!('content' in envObj)
			) {
				return kernelFailure(
					'VALIDATION_ERROR',
					'The envelope is not a document export: it needs loam_document 1, content_version and content',
					'Pass what document-export answered'
				);
			}
		}
		let typeId = arg.type;
		let held: string | undefined;
		if (name === 'document-move') {
			const rec = await documents.find(arg.document, name, context);
			if ('success' in rec) return rec;
			typeId = rec.type;
			held = rec.source && rec.instance;
		}
		const at = targetScope(arg.project);
		if ('success' in at) return at;
		// By the store too, before anything of a type or its app, as the command itself says it (#6170).
		if (!(await documents.allows(actor, at, context))) return projectNotFound();
		if (held !== undefined) return heldRefusal(held, 'Move');
		const type = typeOf(typeId);
		if ('success' in type) return type;
		if (name === 'document-import') {
			const envObj = arg.envelope as Record<string, unknown>;
			if (envObj.type !== type.id) {
				return kernelFailure(
					'DOCUMENT_TYPE_MISMATCH',
					`The envelope holds a '${String(envObj.type).slice(0, 64)}', not a '${type.id}'`,
					'Import it as the type it was exported from'
				);
			}
			if ((envObj.content_version as number) > type.contentVersion) {
				return kernelFailure(
					'DOCUMENT_IMPORT_VERSION_NEWER',
					`The envelope's content is version ${envObj.content_version}, newer than this app's ${type.contentVersion}`,
					`Update the app '${type.instance}', then import it again`
				);
			}
			if (type.declared.import_command === undefined && !type.kit) {
				return kernelFailure(
					'DOCUMENT_IMPORT_UNAVAILABLE',
					`The type '${type.id}' declares no import command`,
					`Ask the owner of '${type.instance}' to declare import_command`
				);
			}
		}
		const making = name === 'document-create' && type.connected;
		// Keep the earlier type and envelope refusals in their journal order.
		const stored = await storedAt(at, true);
		if (stored && isRefusal(stored)) return stored;
		const refused = checkTargetAndType(type, at);
		if (refused) return refused;
		if (making) return askApp(type.instance, 'Make');
		if (
			name === 'document-create' &&
			arg.template !== undefined &&
			!type.templates.some((candidate) => candidate.id === arg.template)
		) {
			return kernelFailure(
				'DOCUMENT_TEMPLATE_UNKNOWN',
				`The type '${type.id}' has no template '${String(arg.template)}'`,
				'List its templates with document-type-list'
			);
		}
		return name === 'document-create' ? partRefusal(at, arg.part) : undefined;
	}

	if (name === 'document-sync') {
		// What refused it live is not found out again: another window may have changed it since, or the store failed once.
		const { error } =
			(deps.internals?.replaying && deps.internals.recordedResult?.(context.traceId)) || {};
		if (error && error.code !== 'CONFIRMATION_PENDING') return { success: false, error };
		const at = targetScope(arg.project);
		if ('success' in at) return at;
		if (at.project === undefined)
			return kernelFailure(
				'SCOPE_PROJECT_REQUIRED',
				'A connected app keeps its documents in projects',
				'Name a project'
			);
		// Nobody is asked about a project or an app that Loam would then refuse, by the store.
		const asked = await (await connected()).syncAsked(
			deps,
			documents,
			storedAt,
			at,
			arg.instance,
			context
		);
		if ('code' in asked)
			return kernelFailure(
				asked.code as LoamKernelErrorCode,
				asked.message,
				asked.suggestion as string
			);
		Object.assign(context, { [Symbol.for(SYNC)]: asked });
		return undefined;
	}

	if (name === 'document-list') {
		const call = context as { caller?: string; scope?: ScopeV1 };
		const here = call.scope ?? { workspace: ws };
		const named = arg.project;
		if (
			call.caller !== undefined &&
			named !== undefined &&
			(named === 'all' ||
				(named === null
					? here.project !== undefined
					: named !== here.project &&
						(here.project === undefined || named !== scope.projects.get(here.project)?.slug)))
		) {
			return kernelFailure(
				'SCOPE_NOT_GRANTED',
				'An app lists documents only in the scope it runs in',
				"Call document-list with no project: scope is the shell's"
			);
		}
		if (named !== 'all') {
			const at = targetScope(named);
			return 'success' in at ? at : undefined;
		}
		return undefined;
	}

	if (name === 'document-link-add') {
		const from = await documents.find(arg.from, name, context);
		if ('success' in from) return from;
		const to = await documents.find(arg.to, 'document-link-list', context);
		return 'success' in to ? to : undefined;
	}

	if (name === 'document-link-remove') {
		const link =
			typeof arg.link === 'string'
				? await store.get<{ workspace: string; from: string; to: string }>(
						'document-link',
						arg.link
					)
				: undefined;
		if (!link || link.workspace !== ws) return kit.documentNotFound();
		// Same order as `document-link-remove`'s handler: check `to` before `from` so a trashed source is only
		// revealed once the caller may see both ends (documents specification, 4.2).
		const to = await documents.find(link.to, 'document-link-list', context);
		if ('success' in to) return to;
		const from = await documents.find(link.from, name, context);
		return 'success' in from ? from : undefined;
	}

	if (name === 'shell-open') {
		const target = arg.target as ResourceLinkV2 | undefined;
		if (!target) return undefined;
		const caller = (context as { caller?: string }).caller;
		if (
			caller !== undefined &&
			caller !== deps.state?.activeApp() &&
			caller !== (await refs?.editorOwner?.())
		) {
			return kernelFailure(
				'SHELL_OPEN_NOT_ACTIVE',
				'This app is not the one the person is using',
				'Only the active app or active document editor may call shell-open'
			);
		}
		if (target.scope.workspace !== ws) {
			return kernelFailure(
				'SCOPE_MISMATCH',
				'That target is in another workspace',
				'Open targets in the active workspace'
			);
		}
		const targetProject = target.kind === 'project' ? target.project : target.scope.project;
		if (caller !== undefined) {
			const levels: readonly string[] = apps.port(caller).manifest.app?.scope_levels ?? [
				'workspace',
			];
			if (targetProject !== undefined && !levels.includes('project')) {
				return kernelFailure(
					'SCOPE_NOT_GRANTED',
					'This app opens nothing in a project',
					'Open a workspace-level target'
				);
			}
			if (
				targetProject !== undefined &&
				(kit.canOpen(apps, scope, caller, targetProject) !== undefined ||
					!scope.allows(actor, { ...target.scope, project: targetProject }))
			) {
				return projectNotFound();
			}
		} else if (
			targetProject !== undefined &&
			(scope.project(targetProject) === undefined ||
				!scope.allows(actor, { ...target.scope, project: targetProject }))
		) {
			return projectNotFound();
		}
		switch (target.kind) {
			case 'project':
				return target.scope.project !== undefined && target.scope.project !== target.project
					? kernelFailure(
							'SCOPE_MISMATCH',
							'The project and its scope name two projects',
							'Give the project once, or the same in both'
						)
					: undefined;
			case 'document': {
				const rec = await documents.find(target.document, 'document-open', context);
				return 'success' in rec ? rec : undefined;
			}
			case 'app':
				return kit.canOpen(apps, scope, target.instance, target.scope.project);
			case 'section':
				return target.section === 'inbox' && target.path
					? kit.canOpenInboxTarget({ store, scope, apps: () => apps }, target.path, context, {
							requireConfirmation: false,
							scope: target.scope,
						})
					: undefined;
			case 'confirmation':
				return kit.canOpenInboxTarget(
					{ store, scope, apps: () => apps },
					target.notification,
					context,
					{
						requireConfirmation: true,
						scope: target.scope,
					}
				);
			case 'mounted-ui': {
				if (!apps.mountedView) {
					return kernelFailure(
						'VIEW_RESOURCE_UNAVAILABLE',
						'This shell serves no mounted view yet',
						'Open the instance with kind app'
					);
				}
				const summary = apps
					.summaries()
					.find((candidate) => candidate.instance === target.instance);
				if (summary?.kind !== 'mounted' || summary.state === 'refused') {
					return kernelFailure(
						'APP_NOT_FOUND',
						`There is no mounted instance '${target.instance}'`,
						'Open a mounted instance this deployment lists'
					);
				}
				const off = kit.disabledRefusal(scope, target.instance);
				if (off) return off;
				if (!scope.opensIn(target.instance, summary.scopeLevels, target.scope.project)) {
					return kernelFailure(
						'SCOPE_PROJECT_REQUIRED',
						target.scope.project === undefined
							? 'Open a project first'
							: `The app '${target.instance}' is not available in this project`,
						'Run scope-set'
					);
				}
				return undefined;
			}
		}
	}

	if (name === 'project-create') {
		if (typeof arg.name === 'string' && (arg.name.trim() === '' || arg.name.length > 80)) {
			return kernelFailure(
				'PROJECT_NAME_INVALID',
				'A project name is 1 to 80 characters',
				'Give the project a shorter, nonempty name'
			);
		}
		const text = projectTextRefusal(arg, kernelFailure);
		if (text) return text;
		const slug =
			typeof arg.slug === 'string'
				? arg.slug
				: typeof arg.name === 'string'
					? slugOf(arg.name)
					: '';
		if (!PROJECT_SLUG.test(slug)) {
			return kernelFailure(
				'PROJECT_SLUG_INVALID',
				`'${slug.slice(0, 64)}' is not a project slug`,
				'Use 1 to 63 lower-case letters, digits and inner hyphens, other than all'
			);
		}
		if (slug === 'all' || scope.projects.all().some((project) => project.slug === slug)) {
			documents.order(context, 'record:project')?.read(true);
			return kernelFailure(
				'PROJECT_SLUG_UNAVAILABLE',
				"That slug can't be used. Choose another",
				'Choose another slug; a slug cannot change once created'
			);
		}
		return undefined;
	}

	const settingSections = refs?.settings?.()?.sections?.();
	if ((name === 'setting-set' || name === 'setting-reset') && settingSections) {
		const section = typeof arg.section === 'string' ? arg.section : undefined;
		const key = typeof arg.key === 'string' ? arg.key : undefined;
		if (section !== undefined) {
			const known = settingSections.find((entry) => entry.fullId === section);
			if (!known) {
				return kernelFailure(
					'SETTING_NOT_FOUND',
					`There is no setting section '${section}'`,
					'List the sections and their keys with setting-schema-get'
				);
			}
			if (key !== undefined) {
				const declared = Object.hasOwn(known.section.schema.properties, key)
					? known.section.schema.properties[key]
					: undefined;
				if (!declared) {
					return kernelFailure(
						'SETTING_NOT_FOUND',
						`There is no setting '${key}' in '${section}'`,
						'List the sections and their keys with setting-schema-get'
					);
				}
				const levels = declared.levels ?? known.section.levels;
				if (typeof arg.level === 'string' && !levels.includes(arg.level)) {
					return kernelFailure(
						'SETTING_LEVEL_UNAVAILABLE',
						`'${known.fullId}.${key}' cannot be set at ${arg.level} level`,
						`Set it at ${levels.join(' or ')} level`,
						{ details: { levels: [...levels] } }
					);
				}
			}
		}
		return undefined;
	}

	if ((name === 'app-get' || name === 'app-command-list') && typeof arg.instance === 'string') {
		const found = apps.detail(arg.instance);
		if (!found.success) return found as CommandResult<never>;
		return undefined;
	}

	if (name === 'app-instance-refresh' && typeof arg.instance === 'string') {
		const off = kit.disabledRefusal(scope, arg.instance);
		if (off) return off;
		if (!apps.instances().some((row) => row.instance === arg.instance)) {
			return kernelFailure(
				'APP_NOT_FOUND',
				`No mounted instance '${arg.instance}' is deployed`,
				'List the mounted instances with app-instance-list'
			);
		}
	}

	if (name === 'notification-read' || name === 'notification-archive') {
		const person =
			(actor?.kind === 'human'
				? actor.id
				: actor?.kind === 'agent'
					? actor.onBehalfOf
					: undefined) ?? (deps.identity?.mode === 'provider' ? undefined : 'local');
		if (person === undefined) {
			return kernelFailure(
				'HUMAN_REQUIRED',
				'No one is signed in, so there is no inbox here',
				'Sign in, then try again'
			);
		}
		if (typeof arg.notification === 'string') {
			documents.order(context, 'record:notification')?.read();
			documents.order(context, 'record:confirmation')?.read();
			const row = await store.get<NotificationV1 & { person?: string; workspace?: string }>(
				'notification',
				arg.notification
			);
			// Before any refusal: a replay whose project has closed meanwhile reads the clock as often as it was read (#5769).
			const now = context.clock?.now() ?? deps.clock?.now() ?? Date.now();
			if (
				!row ||
				row.person !== person ||
				row.workspace !== ws ||
				!NOTICE_ID.test(row.id) ||
				!scope.allows(actor, row.scope)
			) {
				return kernelFailure(
					'NOTIFICATION_NOT_FOUND',
					`You have no notice '${arg.notification}'`,
					'List your notices with notification-list'
				);
			}
			if (
				row.kind === 'confirmation' &&
				row.confirmation?.state === 'pending' &&
				now < row.confirmation.expiresAt
			) {
				return kernelFailure(
					'HUMAN_REQUIRED',
					'A confirmation waiting for the person is read or archived only by the person',
					'Tell the person it is in their inbox'
				);
			}
			return undefined;
		}
		return arg.all === true
			? undefined
			: kernelFailure(
					'VALIDATION_ERROR',
					'all must be true',
					'Pass { all: true }, or name one notice with { notification }'
				);
	}

	return undefined;
}
