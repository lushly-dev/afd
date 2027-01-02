/**
 * @fileoverview The document type registry and the check on every document command (documents
 * specification, 2.2, 4.2 and 4.4; D79), in the `late` chunk. The `document-*` commands' definitions are
 * `documents.ts`, a chunk of its own. The registry is built from each admitted app's manifest whenever it
 * is read, so a disabled or failed instance's types leave it at once, and their records stay. A connected app's types
 * (D263) stay while it cannot be reached.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type {
	ConnectedDocumentType,
	KitDocumentType,
	ManifestV6,
	NativeDocumentType,
} from '@lushly-dev/loam-manifest';
import type { DocumentRecordV1, DocumentTypeV1 } from '@lushly-dev/loam-sdk';
import {
	type BatchResult,
	type DataAdapter,
	runBatch,
	type TypedBatchOperation,
} from '@lushly-dev/local-db';
import type { StoreQuota } from '../apps/store.js';
import type { AppsRuntime } from '../apps-runtime.js';
import type { KernelFieldContext } from '../context-fields.js';
import { kernelFailure } from '../errors.js';
import { byAgent } from '../journal-redact.js';
import type { KernelLimits } from '../limits.js';
import { noteNoAccess, noteWrote } from '../record-order.js';
import { type AccessActorV1, personOf } from '../scope/access.js';
import {
	archivedRefusal,
	canOpen,
	elsewhereRefusal,
	mismatchRefusal,
} from '../scope/main-state.js';
import { passes, unarchived, wasOpen } from '../scope/passed-checks.js';
import type { ProjectV1, ScopeV1 } from '../scope/records.js';
import type { ScopeRuntime } from '../scope/runtime.js';
import { checkStamped } from '../scope/stores.js';
import { DOCUMENT_TABLE } from '../scope/tables.js';

/** The record table (documents specification, 3). */
export { DOCUMENT_TABLE };

/**
 * The store key of a document's content, `doc/<id>` (3): the SDK's `documentContentKey`, which `late`
 * does not import, since the SDK's index would join the chunk it shares with `apps` (2.4). A unit test
 * holds the two equal.
 */
export const documentContentKey = (document: string): string => `doc/${document}`;

/**
 * An instance command's input, as JSON, is at most this many bytes (4.4) by default: since phase 4's step 10 the bound
 * is `loam.limits.inputBytes` (A-P2-3), whose default this is.
 */
export const DOCUMENT_INPUT_MAX_BYTES = 256 * 1024;

/**
 * A declared type: a native or view one, or a kit type (phase 7 specification, 13.1, D229), whose content and editor are
 * the shell's. A kit type's `declared` holds none of a native type's content keys, which the manifest refuses on it.
 */
type ManifestType = NativeDocumentType;

/** Whether a declared type is a native or view one, whose instance commands are its own (13.1). */
const isNativeType = (
	declared: NonNullable<NonNullable<ManifestV6['ui']>['documents']>[number]
): declared is NativeDocumentType =>
	declared.editor !== undefined && declared.editor.kit === undefined;

/** A registered type: what `document-type-list` shows, and what only the kernel reads. */
export interface RegisteredTypeV1 extends DocumentTypeV1 {
	/** Each template's content, which only `document-create` reads (2.2); a kit type's has none (13.1). */
	readonly declared: ManifestType;
	/** The app's own commands for it, where a connected app keeps its documents (D263). */
	readonly connected?: ConnectedDocumentType;
}

/** A kit type's binding (13.1): all four of `BindingV1`'s fields, the shell's own. */
const KIT_BINDING: DocumentTypeV1['binding'] = {
	model: 'command',
	selection: 'none',
	locator: 'none',
	conflict: 'last-writer-wins',
};

/** The registry (2.2): the types by id, and each conflict's notice by the instance that lost it. */
export interface DocumentTypesV1 {
	readonly types: ReadonlyMap<string, RegisteredTypeV1>;
	readonly conflicts: ReadonlyMap<string, Array<{ code: string; message: string }>>;
}

/** An app the registry may read: not refused or disabled, and not failed unless it is a connected one (D263). */
export interface TypedApp {
	instance: string;
	app: string;
	kind: 'native' | 'view' | 'mounted';
	manifest?: ManifestV6;
}

/**
 * Build the registry from the apps in deployment order (2.2). Two plugins with one type id: the later one
 * keeps its other contributions, and that type is reported in its notices, `DOCUMENT_TYPE_CONFLICT`.
 */
export function buildDocumentTypes(apps: readonly TypedApp[]): DocumentTypesV1 {
	const types = new Map<string, RegisteredTypeV1>();
	const conflicts = new Map<string, Array<{ code: string; message: string }>>();
	for (const { instance, app, kind, manifest } of apps) {
		for (const declared of (manifest?.ui?.documents ?? []) as ManifestType[]) {
			// A connected app's type names its list; without one it is no type, so it takes no id from another (D263).
			if (kind === 'mounted' && declared.list === undefined) continue;
			const held = types.get(declared.id);
			if (held) {
				conflicts.set(instance, [
					...(conflicts.get(instance) ?? []),
					{
						code: 'DOCUMENT_TYPE_CONFLICT',
						message: `The document type '${declared.id}' is already registered by '${held.instance}', so this app's is not. Rename the type.`,
					},
				]);
				continue;
			}
			const shared = {
				id: declared.id,
				title: declared.title,
				icon: declared.icon ?? 'system/document',
				instance,
				app,
				// Made in a project, unless the type itself says that its documents belong to the workspace (#5769).
				scopeLevels: [
					...(declared.scope_levels ?? [
						manifest?.app?.scope_levels?.includes('project') ? 'project' : 'workspace',
					]),
				],
				declared,
			};
			// A kit type's content and editor are the shell's (13.1): its version, template, binding and surfaces too.
			// So are a connected app's (D263), but for the document, which the app keeps: it has no editor, and its templates
			// are the kinds the app makes (D271).
			const mounted = kind === 'mounted';
			const kit = (declared.editor as Partial<KitDocumentType['editor']> | undefined)?.kit;
			types.set(
				declared.id,
				kit || mounted
					? {
							...shared,
							contentVersion: 1,
							// Titled as the type, so New tells one app's kit types apart.
							templates: (declared as Partial<ConnectedDocumentType>).kinds?.map((kind) => ({
								...kind,
							})) ?? [{ id: 'blank', title: declared.title }],
							surfaces: mounted ? [] : ['editor'],
							binding: { ...KIT_BINDING },
							instanceCommands: [],
							...(mounted
								? { editorKind: kind, connected: declared as unknown as ConnectedDocumentType }
								: { editorKind: 'kit', kit }),
							...(kit === 'table'
								? {
										rowSchema: (declared as KitDocumentType)
											.row_schema as DocumentTypeV1['rowSchema'],
									}
								: {}),
						}
					: {
							...shared,
							contentVersion: declared.content_version,
							templates: declared.templates.map(({ id, title }) => ({ id, title })),
							surfaces: (['editor', 'embed', 'inspector'] as const).filter(
								(part) => declared[part]
							),
							binding: { ...declared.binding } as DocumentTypeV1['binding'],
							instanceCommands: [...declared.instance_commands],
							editorKind: kind,
						}
			);
		}
	}
	return { types, conflicts };
}

export const sameScope = (a: ScopeV1, b: ScopeV1): boolean =>
	a.workspace === b.workspace && a.project === b.project;

/** `DOCUMENT_NOT_FOUND`: one message for "does not exist" and "you may not", in the same bytes (4.2). */
export const documentNotFound = (): CommandResult<never> =>
	kernelFailure(
		'DOCUMENT_NOT_FOUND',
		'No document with that id is available to you',
		'List the documents you can open with document-list'
	);

/**
 * The commands that may name a document in another scope than the call's (4.2): reads where the actor may
 * read, and those that state a target. Every other one is `SCOPE_MISMATCH`.
 */
const ACROSS: ReadonlySet<string> = new Set([
	'document-get',
	'document-open',
	'document-list',
	'document-link-add',
	'document-link-remove',
	'document-link-list',
	'document-trash',
	'document-restore',
	'document-move',
]);

export interface DocumentCheckDeps {
	scope: ScopeRuntime;
	store: DataAdapter;
	apps(): AppsRuntime;
	isMutation(name: string): boolean;
	/** After a record is written, so the palette's titles are read again (8.2). */
	changed?(): void;
	/** The kernel's limits, whose `inputBytes` bounds an instance command's input (A-P2-3); absent, the default. */
	limits?: KernelLimits;
	/** What document-record and content reads/writes tell the journal's order (#2117). */
	recordOrder?(
		traceId: string | undefined,
		resource: string
	): import('../journal-order.js').StoreOrderV1 | undefined;
}

export interface DocumentCheck {
	/** The registry, as the apps stand now: in a replay, with an app `call`'s entry says was on (#5933). */
	types(call?: CommandContext): DocumentTypesV1;
	/** The bound on an instance command's input and an import's envelope: `loam.limits.inputBytes` (A-P2-3). */
	inputBytes(): number;
	/** The `store` grant's quota, which a document's content the shell writes is charged to (section 11). */
	quota(): StoreQuota | undefined;
	/**
	 * 4.2's check for a command naming `document`: the record, or the refusal. `type` is an instance
	 * command's own type, which the record's must be.
	 */
	find(
		document: unknown,
		name: string,
		context: CommandContext,
		type?: string
	): Promise<DocumentRecordV1 | CommandResult<never>>;
	/** Line 5 of a call for a type's instance command, with 4.4's bound first; undefined lets it run. */
	instance(
		name: string,
		input: unknown,
		call: CommandContext
	): Promise<CommandResult<never> | undefined>;
	/**
	 * After an instance command: when it is a mutation and succeeded, the record the check found gets its
	 * `updatedAt`, and the event its `document`. The record is the one checked, held by the call, never read
	 * again from an input the handler could have changed.
	 */
	after(name: string, call: CommandContext, succeeded: boolean): Promise<void>;
	/**
	 * A record written with its workspace, actor and time, or refused (architecture section 7), in one batch
	 * with `with`, what must land with it or not at all: a new document's content, a moved one's row.
	 */
	put(
		record: DocumentRecordV1,
		with_?: readonly TypedBatchOperation[],
		traceId?: string,
		stamp?: boolean
	): Promise<void>;
	/**
	 * Operations written to the store in one batch through its typed path (`runBatch`), so a chunk that
	 * holds only type imports, such as `late-documents`, can write without importing local-db's code.
	 */
	batch(operations: readonly TypedBatchOperation[]): Promise<BatchResult>;
	/** Records were found to have changed in the store, by another window: the palette's titles are read again. */
	changed(): void;
	/** `operations` in one batch, which write the records `ids` in part or for the first time (D263). */
	write(
		operations: readonly TypedBatchOperation[],
		ids: readonly string[],
		context: Pick<CommandContext, 'traceId'>,
		stamp?: boolean
	): Promise<void>;
	/** Tell the journal's order that `context` is reading or writing document (or app content) records (#2117). */
	order(
		context: CommandContext,
		resource?: string
	): import('../journal-order.js').StoreOrderV1 | undefined;
	/** Why `type`'s instance cannot open at `at` (`canOpen`): disabled, gone, or not listing its project. */
	opens(
		type: Pick<RegisteredTypeV1, 'instance'>,
		at: ScopeV1,
		call?: CommandContext
	): CommandResult<never> | undefined;
	/**
	 * Whether `actor` may enter `at`, narrowed by the shared store's project record (#6170). The entry of `context`'s call
	 * keeps the answer both gave, and a replay believes it over both (#5933).
	 */
	allows(actor: AccessActorV1, at: ScopeV1, context?: CommandContext): Promise<boolean>;
	/** By what is set for agents, whether one that calls `name` for `projects` runs it at once. Set by `late/copilot-wiring.ts`. */
	acts?(name: string, context: CommandContext, projects: readonly string[]): Promise<boolean>;
	/** The project `id` as the shared store holds it now, ordered on `record:project` (#6170). */
	project(id: string, context?: CommandContext): Promise<ProjectV1 | undefined>;
	/** Per-call narrow-only access filter over the shared store's current projects for `actor` (#6170). */
	access(actor: AccessActorV1, context?: CommandContext): Promise<(at: ScopeV1) => boolean>;
	/**
	 * Run `run` after every earlier change to `document`'s record has finished, so each reads the record the
	 * last one wrote: rename, update, move, trash, restore and an instance command's stamp. Nothing run under
	 * it waits on another change to the same record, so it cannot wait on itself. `hold.release`, once set, lets the
	 * changes behind it go on before `run` ends: a call that waits on a person's answer (phase 4's 7.2) gives the chain up,
	 * and takes it again with `serial` before it writes (step 6's third round, A).
	 */
	serial<T>(document: string, run: () => Promise<T>, hold?: { release?: () => void }): Promise<T>;
	/**
	 * The document a type's instance mutation names, whose chain its check, its handler's write and its stamp
	 * run in together, so a move or a trash never lands between them; undefined for anything else, an instance
	 * query among them, which runs unchained.
	 */
	chained(name: string, input: unknown): string | undefined;
}

/** Leave the call without its input in the journal, and answered from its record in a replay (4.4). */
export function markOversized(scope: ScopeRuntime, call: CommandContext): void {
	if (typeof call.traceId === 'string') {
		scope.oversized ??= new Set();
		scope.oversized.add(call.traceId);
	}
	(call as CommandContext & KernelFieldContext).replay = 'recorded';
	(call as CommandContext & KernelFieldContext).oversized = true;
}

/** An instance's manifest, or undefined for a refused one, or one not deployed. Only a mounted one has no port. */
function manifestOf(apps: AppsRuntime, instance: string): ManifestV6 | undefined {
	try {
		return apps.mountedManifest?.(instance) ?? apps.port(instance).manifest;
	} catch {
		return undefined;
	}
}

/** The time of the call's clock, so a replay reproduces it. */
export const callNow = (context: CommandContext): number => context.clock?.now() ?? Date.now();

/**
 * A document record's stamp for a write (4.1): when, by whom, and which app instance wrote each of `changes`' title and
 * tags last (phase 5's 5.3, D200), the calling one, whose taint a copilot read of the record then carries. A person's
 * or the shell's write clears that field's writer alone, and so does an app's of no tags, which holds none of its words.
 * In `late`, handed to `late-documents` by its kit.
 */
export function stampOf(
	record: Pick<DocumentRecordV1, 'writers'>,
	changes: Partial<DocumentRecordV1>,
	context: CommandContext
): Pick<DocumentRecordV1, 'updatedAt' | 'updatedBy' | 'writers'> {
	const caller = (context as KernelFieldContext).caller;
	const next = { ...record.writers };
	for (const field of ['title', 'tags'] as const) {
		const value = changes[field];
		if (value === undefined) continue;
		if (caller && value.length > 0) next[field] = caller;
		else delete next[field];
	}
	return {
		updatedAt: callNow(context),
		updatedBy: personOf(context),
		// Emptied, kept as `{}`: the store's PUT merges a row, so a field left out would keep the old writers.
		...(record.writers || Object.keys(next).length ? { writers: next } : {}),
	};
}

export function createDocumentCheck(deps: DocumentCheckDeps): DocumentCheck {
	const { scope, store } = deps;
	/** The record each instance command's call was checked against, by the call itself (4.2). */
	const checked = new WeakMap<CommandContext, string>();
	/** By document, the last change to its record, which the next one waits for. */
	const chains = new Map<string, Promise<unknown>>();
	const serial = <T>(
		document: string,
		run: () => Promise<T>,
		hold?: { release?: () => void }
	): Promise<T> => {
		const next = (chains.get(document) ?? Promise.resolve()).then(run, run);
		const ended = hold
			? Promise.race([
					next,
					new Promise<void>((resolve) => {
						hold.release = resolve;
					}),
				])
			: next;
		const tail = ended.then(
			() => undefined,
			() => undefined
		);
		chains.set(document, tail);
		void tail.then(() => chains.get(document) === tail && chains.delete(document));
		return next;
	};

	function types(call?: CommandContext): DocumentTypesV1 {
		const apps = deps.apps();
		const typed: TypedApp[] = [];
		for (const summary of apps.summaries()) {
			// A refused, failed or disabled instance's types are not registered; its records stay (2.2). A refused
			// one has no port (`APP_NOT_READY`), so `manifestOf` leaves it out; a disabled one is the override. A
			// connected app that cannot be reached has failed, and its types stay with its documents (D263).
			if (
				(summary.state === 'failed' && summary.kind !== 'mounted') ||
				summary.state === 'gated' ||
				(scope.workspaceApps.get(summary.instance)?.overrides.enabled === false &&
					// Said of the call too: a look that finds it off takes back one that found it on (#5933). Not of the app
					// that calls another's command, which the type is not of.
					((call?.interface === 'apps' && call.caller === summary.instance) ||
						!passes(call, 'app', summary.instance, false)))
			)
				continue;
			const manifest = manifestOf(apps, summary.instance);
			if (manifest) {
				typed.push({ instance: summary.instance, app: summary.app, kind: summary.kind, manifest });
			}
		}
		return buildDocumentTypes(typed);
	}

	/** All document types whose `instance_commands` hold `name`, of the app that owns it, or undefined. */
	function typeOfCommand(name: string): { types: readonly string[]; instance: string } | undefined {
		const apps = deps.apps();
		const instance = apps.owners.get(name)?.instance;
		if (instance === undefined) return undefined;
		const declared = (manifestOf(apps, instance)?.ui?.documents ?? [])
			.filter((type) => isNativeType(type) && type.instance_commands.includes(name))
			.map((type) => type.id);
		return declared.length > 0 ? { types: declared, instance } : undefined;
	}

	const onRead = (context?: CommandContext, refused?: boolean) => () =>
		context && deps.recordOrder?.(context.traceId, 'record:project')?.read(refused);
	/**
	 * Orders the read of a project that lets `context`'s call in, only where its entry cannot say that it did (#5933): over
	 * MCP. A change to the project waits for no other call.
	 */
	const onEntry = (context?: CommandContext) =>
		context?.interface === 'mcp' ? onRead(context) : undefined;
	const mark = (context?: CommandContext) => {
		if (context) (context as CommandContext & KernelFieldContext).replay = 'recorded';
	};
	/** What the store's project says of `at`: `said` when `context`'s call is let through by it, for its entry (#5933). */
	const narrow = (
		actor: AccessActorV1,
		at: ScopeV1,
		stored: ProjectV1 | undefined,
		context?: CommandContext,
		said = false
	): boolean => {
		if (at.project === undefined) return true;
		const open = scope.allows(actor, at, stored ?? null);
		const ok = said ? passes(context, 'access', at.project, open) : open;
		if (!ok) mark(context);
		return ok;
	};
	const project = (id: string, context?: CommandContext) =>
		scope.projectGate
			? scope.projectGate.get(store, id, onEntry(context))
			: Promise.resolve(undefined);
	async function allows(
		actor: AccessActorV1,
		at: ScopeV1,
		context?: CommandContext
	): Promise<boolean> {
		const open =
			passes(context, 'access', at.project, scope.allows(actor, at)) &&
			(at.project === undefined ||
				narrow(actor, at, await project(at.project, context), context, true));
		if (!open && at.project !== undefined) onRead(context, true)();
		return open;
	}
	async function access(
		actor: AccessActorV1,
		context?: CommandContext
	): Promise<(at: ScopeV1) => boolean> {
		const projects = await scope.projectGate?.list(store, onRead(context));
		return (at) =>
			scope.allows(actor, at) &&
			narrow(actor, at, at.project === undefined ? undefined : projects?.get(at.project), context);
	}

	async function find(
		document: unknown,
		name: string,
		context: CommandContext,
		type?: string | readonly string[]
	): Promise<DocumentRecordV1 | CommandResult<never>> {
		const call = context as CommandContext & KernelFieldContext;
		const here = call.scope as ScopeV1;
		const id = typeof document === 'string' ? document : '';
		if (id) {
			deps.recordOrder?.(call.traceId, `doc:${id}`)?.read();
			// A type's instance command reads none of what a stamp changes, the time and the person: only a call that may
			// answer with the record does (#2705). `document-export`'s envelope carries neither (#2727).
			if (name !== 'document-export' && !typeOfCommand(name))
				deps.recordOrder?.(call.traceId, `doc-stamp:${id}`)?.read();
		}
		const record = id ? await store.get<DocumentRecordV1>(DOCUMENT_TABLE, id) : undefined;
		const pid = record?.scope.project;
		// An app's call, a document outside its scope: the same bytes as a missing one, first, so it learns
		// nothing, not its project, not that it exists, not its type. Then missing, and refused, alike.
		if (
			!record ||
			record.workspace !== here.workspace ||
			(call.caller !== undefined && !sameScope(record.scope, here)) ||
			!passes(call, 'access', record.scope.project, scope.allows(call.actor, record.scope))
		) {
			if (
				call.interface === 'mcp' &&
				(name === 'document-get' || name === 'document-export') &&
				pid &&
				record &&
				!scope.allows(call.actor, record.scope) &&
				wasOpen(scope, call, pid)
			)
				mark(call);
			if (pid !== undefined || here.project !== undefined) noteNoAccess(deps, context);
			return documentNotFound();
		}
		const cached = pid === undefined ? undefined : scope.projects.get(pid);
		const stored = pid === undefined ? undefined : await project(pid, context);
		if (pid === undefined && here.project !== undefined) onEntry(context)?.();
		if (!narrow(call.actor, record.scope, stored, context, true)) {
			noteNoAccess(deps, context);
			return documentNotFound();
		}
		const across = !sameScope(record.scope, here);
		// A refusal gives an agent no title and no project of a document outside its scope. It gives no id of a trashed
		// one, since `document-link-remove` was sent a link's.
		const unnamed = across && byAgent(call);
		if (across && !ACROSS.has(name)) {
			// It names both projects, as they are now, and the caller's own only while it is open to them.
			onRead(context, true)();
			return unnamed
				? elsewhereRefusal(id, 'Find it with document-get and run this again there.')
				: mismatchRefusal(
						record.title,
						scope.projects.get(pid ?? ''),
						scope.allows(call.actor, here)
							? scope.projects.get(here.project ?? '')
							: ({ name: 'this project' } as ProjectV1)
					);
		}
		if (deps.isMutation(name)) {
			if (record.status === 'trashed' && name !== 'document-restore' && name !== 'document-trash') {
				return kernelFailure(
					'DOCUMENT_TRASHED',
					// A connected app's words go only where they are marked as its own (D263), and no refusal is.
					`${unnamed || record.source ? 'That document' : `\`${record.title}\``} is in the trash, so it cannot change`,
					`Restore it with document-restore${unnamed ? '' : ` { document: "${id}" }`}`
				);
			}
			// Opening one changes the editor, not the document: an archived project's documents may be read.
			if (name !== 'document-open') {
				const archived = [cached, stored].find((project) => !unarchived(call, project));
				if (archived) {
					if (cached?.status !== 'archived') mark(context);
					onRead(context, true)();
					return archivedRefusal(unnamed ? undefined : archived);
				}
			}
		}
		if (type !== undefined) {
			const allowed = typeof type === 'string' ? [type] : type;
			if (!allowed.includes(record.type)) {
				const expected = allowed.map((id) => `'${id}'`).join(' or ');
				return kernelFailure(
					'DOCUMENT_TYPE_MISMATCH',
					`\`${record.id}\` is a document of the type '${record.type}', not ${expected}`,
					"Read its type with document-get, and call that type's own commands"
				);
			}
		}
		return record;
	}

	async function put(
		record: DocumentRecordV1,
		with_: readonly TypedBatchOperation[] = [],
		traceId?: string,
		stamp = false
	): Promise<void> {
		checkStamped(DOCUMENT_TABLE, record);
		await write(
			[
				...with_,
				{
					op: 'put',
					table: DOCUMENT_TABLE,
					id: record.id,
					data: record as unknown as Record<string, unknown>,
				},
			],
			[record.id],
			{ traceId },
			stamp
		);
	}

	const write: DocumentCheck['write'] = async (operations, ids, { traceId }, stamp) => {
		for (const id of ids) {
			if (!stamp) deps.recordOrder?.(traceId, `doc:${id}`)?.wrote();
			deps.recordOrder?.(traceId, `doc-stamp:${id}`)?.wrote();
		}
		noteWrote(deps, { traceId }, 'document');
		const { summary } = await runBatch(store, operations);
		deps.changed?.();
		if (summary.failed > 0) throw new Error(`The store could not write '${ids[0]}'`);
	};

	return {
		serial,
		chained(name, input) {
			const document = (input as { document?: unknown } | null)?.document;
			return typeOfCommand(name) && deps.isMutation(name) && typeof document === 'string'
				? document
				: undefined;
		},
		types,
		inputBytes: () => deps.limits?.values().inputBytes ?? DOCUMENT_INPUT_MAX_BYTES,
		quota: () => deps.apps().storeQuota,
		find,
		put,
		batch: (operations) => runBatch(store, operations),
		changed: () => deps.changed?.(),
		write,
		order: (context, resource = 'record:document') => deps.recordOrder?.(context.traceId, resource),
		opens: (type, at, call) => canOpen(deps.apps(), scope, type.instance, at.project, call),
		allows,
		project,
		access,
		async instance(name, input, call) {
			const owned = typeOfCommand(name);
			if (!owned) return undefined;
			// Measured before anything is read, and refused before the handler, so a refused save never runs;
			// the journal keeps the entry without its input (4.4).
			const bound = deps.limits?.values().inputBytes ?? DOCUMENT_INPUT_MAX_BYTES;
			if (new TextEncoder().encode(JSON.stringify(input) ?? '').length > bound) {
				// The kernel's own marks: `apps.redact` journals the call without its input, by trace ID, and
				// `replay: 'recorded'`, a field only trusted code sets, has a replay answer the entry from its
				// record, since it cannot re-run what the journal does not hold. Nothing ran.
				markOversized(scope, call);
				return kernelFailure(
					'DOCUMENT_CONTENT_TOO_LARGE',
					`The input of '${name}' is over ${bound} bytes of JSON`,
					`Report this to the owner of the app '${owned.instance}': its documents outgrow what one command carries`
				);
			}
			const id = (input as { document?: unknown } | null)?.document;
			const found = await find(id, name, call, owned.types);
			// Noted when it is refused too, for a replay that runs a decided call past this (`late/scope-change.ts`; #5769).
			if (typeof id === 'string') checked.set(call, id);
			return 'success' in found ? found : undefined;
		},
		async after(name, call, succeeded) {
			const id = checked.get(call);
			checked.delete(call);
			if (id === undefined || !succeeded || !deps.isMutation(name)) return;
			// In the document's chain already, with the check and the write (`chained`).
			const record = await store.get<DocumentRecordV1>(DOCUMENT_TABLE, id);
			if (!record) return;
			// So `document-list`'s recents are right however the content changes (3).
			await put({ ...record, ...stampOf(record, {}, call) }, [], call.traceId, true);
			scope.note(call.traceId, { document: record.id });
		},
	};
}
