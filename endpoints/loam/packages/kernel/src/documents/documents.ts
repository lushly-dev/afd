/**
 * @fileoverview The `document-*` commands (documents specification, section 4; D79), in a chunk of their
 * own, `late-documents`, which `loadLate` imports before stage B's last `setAppCommands` (scope and projects
 * specification, 2.4). `document-open` is the editor area's, in `late-editor` with `editor-*` (step 10), and
 * `document-link-*` are `late`'s, with their index (`links.ts`), which expiry deletes from. Each command that names
 * a document runs 4.2's check first, and each `project` it names `decideAccess`, answering
 * `PROJECT_NOT_FOUND` for missing and refused alike. The shell never reads a document's content: it writes
 * a template's, and moves the row whole (3).
 */

import type { AuthAdapter } from '@lushly-dev/afd-auth';
import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { JsonSchema, ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import type { DataAdapter, TypedBatchOperation } from '@lushly-dev/local-db';
import type { AppStoreRecord } from '../apps/store.js';
import type { AppsRuntime } from '../apps-runtime.js';
import type { KernelCallFields, KernelFieldContext } from '../context-fields.js';
import type { KernelPartsInternals } from '../replay-internals.js';
import type { DocumentKit } from '../scope/command-kit.js';
import type { ScopeV1 } from '../scope/records.js';
import type { ScopeRuntime } from '../scope/runtime.js';
import type { CallOptions } from '../types.js';
import type { AgentRegistry } from './connected-asked.js';
import type { ChangeCommandV1 } from './connected-make.js';
import type { ConnectedCommands, DocumentSyncV1 } from './connected-sync.js';
import type { DocumentEnvelopeV1, ImportedDocumentV1 } from './document-envelope.js';
import type { DocumentCheck, RegisteredTypeV1 } from './document-types.js';
import type { KitContentHooks } from './kit-content.js';
import type { expireTrash as ExpireTrash } from './trash-expire.js';

export interface DocumentCommandDeps extends AgentRegistry {
	scope: ScopeRuntime;
	store: DataAdapter;
	check: DocumentCheck;
	/** Who is signed in, for what a connected app does in their name (D271). */
	auth: AuthAdapter;
	clock?: { now(): number } | undefined;
	/**
	 * The editor area's, so a trashed or moved document's tabs close (4.1, 5.7), and neither runs while one of
	 * them holds an unsaved change (Status deviation 16).
	 */
	editor?: {
		closeDocument(
			document: string,
			at: ScopeV1,
			context: CommandContext
		): Promise<CommandResult<never> | undefined>;
	};
	/**
	 * The link index's part of expiry (9.3): `run` gets the DELETE of every link from or to `documents`, to put
	 * in its batch, after every earlier change to the link table, and they leave the index once it returns.
	 */
	links?: {
		expire<T>(
			documents: readonly string[],
			run: (operations: TypedBatchOperation[]) => Promise<T>
		): Promise<T>;
	};
	/** A kit type's content (phase 7 specification, 13.1), from the `kit-content` chunk. */
	kit?: KitContentHooks;
	/** The apps, whose own commands list what a connected one holds (D263). */
	apps(): AppsRuntime;
	/** In a replay, what the journal holds of a `document-sync`, which decides nothing again (D263). */
	internals?:
		| Pick<KernelPartsInternals, 'replaying' | 'recordedResult' | 'recordedAnswers'>
		| undefined;
	isMutation(name: string): boolean;
	/** The kernel's `run`, for `document-export`'s nested query (11.1). */
	run<T>(
		iface: 'palette' | 'agent' | 'apps',
		name: string,
		input: unknown,
		options: CallOptions,
		fields: KernelCallFields
	): Promise<CommandResult<T>>;
}

const DAY_MS = 86_400_000;

/** A mutation with an undo. */
const UNDOABLE = { mutation: true, undoable: true } as const;

/** The workspace's records trashed before `before`, which expiry deletes (4.1). */
const trashedBefore = (records: DocumentRecordV1[], workspace: string, before: number) =>
	records.filter(
		(record) =>
			record.workspace === workspace &&
			record.status === 'trashed' &&
			record.trashedAt !== null &&
			record.trashedAt < before
	);

export function createDocumentCommands(
	deps: DocumentCommandDeps,
	kit: DocumentKit<ConnectedCommands>
): ZodCommandDefinition[] {
	const { scope, store, check } = deps;
	const {
		z,
		define: defineWithSchema,
		success,
		kernelFailure,
		projectNotFound,
		archivedRefusal,
		passes,
		unarchived,
		documentContentKey,
		scopeKeyOf,
		storeRecordId,
		callNow,
		stampOf,
		sameScope,
		table: DOCUMENT_TABLE,
		contentBytes,
	} = kit;
	// Destructured, so the minifier names each once: a property access keeps its name.
	const {
		array,
		boolean,
		enum: choice,
		int,
		maximum,
		maxLength,
		minimum,
		minLength,
		nullable,
		number,
		optional,
		strictObject,
		string,
		unknown,
	} = z;
	/** Every definition here is the `document` category's, a query and instant unless it says otherwise. */
	const defineCommandWithSchema: typeof defineWithSchema = (definition) =>
		defineWithSchema({
			category: 'document',
			executionTime: 'instant',
			mutation: false,
			...definition,
		});
	/** A closed object's JSON Schema, as Zod Mini's `strictObject` writes it. */
	const object = (properties: Record<string, JsonSchema>, required?: string[]): JsonSchema =>
		({
			type: 'object',
			properties,
			...(required ? { required } : {}),
			additionalProperties: false,
		}) as JsonSchema;
	const id = string().check(minLength(1), maxLength(128));
	const ID_JSON: JsonSchema = { type: 'string', minLength: 1, maxLength: 128 };
	const STRING: JsonSchema = { type: 'string' };
	const documentInput = strictObject({ document: id });
	/** It may go for good, for a connected app that cannot bring one back (D271). */
	const trashInput = strictObject({ document: id, forever: optional(boolean()) });
	const DOCUMENT_JSON: JsonSchema = object({ document: ID_JSON }, ['document']);
	const project = optional(nullable(id));
	const PROJECT_JSON = { anyOf: [ID_JSON, { type: 'null' }] } as JsonSchema;
	const typeListInput = strictObject({ all: optional(boolean()) });
	const createInput = strictObject({
		type: id,
		template: optional(id),
		title: optional(string()),
		project,
		part: optional(id),
		// The New menu's: `loam.new.recent` keeps its type and template first (7), which `late` writes.
		recent: optional(boolean()),
	});
	const listInput = strictObject({
		type: optional(id),
		status: optional(choice(['active', 'archived', 'trashed'])),
		project,
		part: optional(nullable(id)),
		tag: optional(string()),
		query: optional(string().check(minLength(1), maxLength(200))),
		sort: optional(choice(['recent', 'title', 'type'])),
		limit: optional(number().check(int(), minimum(1), maximum(200))),
		offset: optional(number().check(int(), minimum(0))),
		gone: optional(boolean()),
	});
	const renameInput = strictObject({ document: id, title: string() });
	const updateInput = strictObject({
		document: id,
		tags: optional(array(string())),
		status: optional(choice(['active', 'archived'])),
		part: optional(nullable(id)),
	});
	const moveInput = strictObject({ document: id, project: nullable(id) });
	const importInput = strictObject({
		type: id,
		envelope: unknown(),
		title: optional(string()),
		project,
	});
	const syncInput = strictObject({ project: optional(id), instance: optional(id) });
	const expireInput = strictObject({ before: number() });

	/** `doc_` and twelve base-36 characters from the command's random, so a replay reproduces it (3). */
	const documentId = (context: CommandContext): string =>
		`doc_${`${(context.random?.next() ?? Math.random()).toString(36).slice(2)}000000000000`.slice(0, 12)}`;

	const invalid = (message: string, suggestion: string): CommandResult<never> =>
		kernelFailure('VALIDATION_ERROR', message, suggestion);

	/** A title is 1 to 200 characters, and not only spaces (3). */
	const titleRefusal = (title: string): CommandResult<never> | undefined =>
		title.trim() === '' || title.length > 200
			? invalid(
					'A document title is 1 to 200 characters',
					'Give the document a shorter, nonempty title'
				)
			: undefined;

	/** At most 20 tags, each 1 to 40 characters (3). */
	const tagsRefusal = (tags: readonly string[]): CommandResult<never> | undefined =>
		tags.length > 20 || tags.some((tag) => tag.length < 1 || tag.length > 40)
			? invalid('A document has at most 20 tags, each 1 to 40 characters', 'Shorten or drop tags')
			: undefined;

	const isRefusal = (found: unknown): found is CommandResult<never> =>
		typeof found === 'object' && found !== null && 'success' in found;

	const workspace = scope.workspace.id;
	const callOf = (context: CommandContext) => context as CommandContext & KernelFieldContext;

	/** This window's access decision on `at`, or the entry's word for it in a replay (#5933). */
	const enters = (at: ScopeV1, context: CommandContext): boolean =>
		passes(context, 'access', at.project, scope.allows(context.actor, at));

	/** Synchronously resolve `named` against this window's cache; only an early refusal registers `record:project`. */
	function resolveTarget(
		named: string | null | undefined,
		context: CommandContext
	): ScopeV1 | CommandResult<never> {
		const here = callOf(context).scope as ScopeV1;
		if (named === undefined) {
			if (enters(here, context)) return here;
			if (here.project !== undefined) check.order(context, 'record:project')?.read(true);
			return projectNotFound();
		}
		// The workspace is a scope like any other: decided too, so an agent member with `workspace: false` reaches no
		// workspace-level document by naming `null` (phase 3 specification, 3.3; step 6's final check, B1).
		if (named === null) {
			const at = { workspace };
			return scope.allows(context.actor, at) ? at : projectNotFound();
		}
		const found = scope.project(named);
		const at = { workspace, project: found?.id as string };
		if (found && enters(at, context)) return at;
		check.order(context, 'record:project')?.read(true);
		return projectNotFound();
	}

	/** The scope a named `project` means, narrowed by the shared store's project record (#6170). */
	async function target(
		named: string | null | undefined,
		context: CommandContext
	): Promise<ScopeV1 | CommandResult<never>> {
		const at = resolveTarget(named, context);
		if (isRefusal(at) || at.project === undefined) return at;
		return (await check.allows(context.actor, at, context)) ? at : projectNotFound();
	}

	/** An archived project's documents change no more (4.2); checked against the shared store too (#6170). */
	async function archived(
		at: ScopeV1,
		context: CommandContext
	): Promise<CommandResult<never> | undefined> {
		if (at.project === undefined) return undefined;
		const cached = scope.projects.get(at.project);
		if (!unarchived(context, cached)) {
			check.order(context, 'record:project')?.read(true);
			return archivedRefusal(cached);
		}
		const stored = await check.project(at.project, context);
		if (unarchived(context, stored)) return undefined;
		callOf(context).replay = 'recorded';
		return archivedRefusal(stored);
	}

	/** Whether the project of `at` has the part (scope and projects specification, 4.3). */
	const hasPart = (at: ScopeV1, part: string | null | undefined): boolean =>
		scope.projects.get(at.project ?? '')?.parts?.some((held) => held.id === part) === true;

	const noPart = (): CommandResult<never> =>
		kernelFailure(
			'PROJECT_PART_NOT_FOUND',
			'The project has no such folder',
			"Call project-get for the project's parts, which are its folders"
		);

	/** A part the project of `at` does not have; a refusal, or undefined. */
	function partRefusal(
		at: ScopeV1,
		part: string | null | undefined,
		context: CommandContext
	): CommandResult<never> | undefined {
		if (part === undefined) return undefined;
		// Refused or not, it keeps its place: a replay after a write that takes the part out, or the one the document was in,
		// would answer otherwise.
		check.order(context, 'record:project')?.read(true);
		return part === null || hasPart(at, part) ? undefined : noPart();
	}

	/** What only the app that keeps a document may do to it (D263). */
	const heldRefusal = (
		context: CommandContext,
		{ instance }: Pick<DocumentRecordV1, 'instance'>,
		remedy: 'Make' | 'Rename' | 'Move' | 'Remove'
	) => kit.connected(context, (made) => made.heldRefusal(kit, deps.apps(), instance, remedy));

	/** The registered type `id`, or `DOCUMENT_TYPE_UNAVAILABLE`: its plugin is refused, failed, disabled or gone. */
	function typeOf(type: string, context: CommandContext): RegisteredTypeV1 | CommandResult<never> {
		const found = check.types(context).types.get(type);
		// An app that is off has no types here, so one found says that its app was on (#5933).
		if (found) passes(context, 'app', found.instance, true);
		return (
			found ??
			kernelFailure(
				'DOCUMENT_TYPE_UNAVAILABLE',
				`No app this workspace runs provides the document type '${type}'`,
				'List the apps with app-list, or redeploy the app that provides it; the documents stay'
			)
		);
	}

	/** A type at the level of `at`, or `DOCUMENT_SCOPE_UNSUPPORTED`, saying where it is made. */
	const levelRefusal = (type: RegisteredTypeV1, at: ScopeV1): CommandResult<never> | undefined =>
		type.scopeLevels.includes(at.project === undefined ? 'workspace' : 'project')
			? undefined
			: kernelFailure(
					'DOCUMENT_SCOPE_UNSUPPORTED',
					`A ${type.title} ${at.project ? 'cannot be' : 'belongs'} in a project`,
					at.project
						? 'Name the workspace, with null'
						: "Run it in a project. Small things go in 'one-offs', which project-create makes if there is none"
				);

	/** A document's content row table and id in its type's `store`, at the document's scope (3). */
	const contentTarget = (instance: string, at: ScopeV1, document: string) => ({
		table: `app-${instance}`,
		id: storeRecordId(at, documentContentKey(document)),
	});

	/** A new record, with no content (3). */
	function recordOf(
		type: RegisteredTypeV1,
		at: ScopeV1,
		title: string,
		tags: string[],
		context: CommandContext
	): DocumentRecordV1 {
		// Its stamp names a calling app as the writer of its title, and of its tags when it has some (phase 5's 5.3, D200).
		const stamp = stampOf({}, { title, tags }, context);
		const actor = stamp.updatedBy;
		return {
			id: documentId(context),
			workspace,
			type: type.id,
			instance: type.instance,
			title,
			scope: at,
			scopeKey: scopeKeyOf(at),
			owner: actor,
			tags,
			status: 'active',
			trashedAt: null,
			trashedFrom: null,
			contentVersion: type.contentVersion,
			binding: { ...type.binding },
			epoch: 0,
			createdAt: stamp.updatedAt,
			createdBy: actor,
			...stamp,
		};
	}

	/**
	 * Write what changed of a record, stamped by the call, with `undo` of the same command restoring it. Only that: another
	 * window may have written the rest since it was read here, as a connected app's new title (D263).
	 */
	async function change(
		record: DocumentRecordV1,
		changes: Partial<DocumentRecordV1>,
		context: CommandContext,
		undo: { command: string; args: Record<string, unknown> }
	): Promise<CommandResult<DocumentRecordV1>> {
		const patch: Partial<DocumentRecordV1> = {
			...changes,
			// Putting a document in a part is no work on the document: who changed it last, and when, stay.
			...(changes.part !== undefined && Object.keys(changes).length === 1
				? {}
				: stampOf(record, changes, context)),
		};
		await check.write(
			[{ op: 'update', table: DOCUMENT_TABLE, id: record.id, patch }],
			[record.id],
			context
		);
		return success({ ...record, ...patch }, { undoCommand: undo.command, undoArgs: undo.args });
	}

	/** The common opening of a shell mutation naming a document: 4.2's check. */
	const found = (document: string, name: string, context: CommandContext) =>
		check.find(document, name, context);

	/** What exports and imports, in a chunk of its own: a page seldom does either. */
	const envelopes = async (context: CommandContext) => {
		try {
			const { documentEnvelopes } = await import('./document-envelope.js');
			return documentEnvelopes(shared);
		} catch {
			return kit.notLoaded(context, 'What exports and imports documents');
		}
	};
	const shared = {
		deps,
		kit,
		target,
		archived,
		typeOf,
		levelRefusal,
		titleRefusal,
		tagsRefusal,
		recordOf,
		isRefusal,
		invalid,
	};

	const typeList = defineCommandWithSchema<typeof typeListInput, { types: unknown[] }>({
		name: 'document-type-list',
		description: 'List the document types the active scope allows, or every type with all',
		input: typeListInput,
		jsonSchema: object({ all: { type: 'boolean' } }),
		async handler(input, context) {
			const here = callOf(context).scope as ScopeV1;
			// The types the scope allows: of its level, and of an instance that can open here (`canOpen`).
			const types = [...check.types().types.values()].filter(
				(type) => input.all || !(levelRefusal(type, here) ?? check.opens(type, here))
			);
			// What a connected app does with one (D271). With what tells not loaded, that says why, of no type, and none is offered.
			const told = (
				types.some(({ connected }) => connected)
					? await kit.connected(context, ({ canOf }) => canOf(deps.apps(), types))
					: []
			) as object[];
			// Another window may have closed the project (#6170). Nothing waits after this.
			const at = input.all ? here : await target(undefined, context);
			if (isRefusal(at)) return at;
			return success({
				types: types.map(({ declared: _declared, connected: _connected, ...shown }, index) => ({
					...shown,
					...told[index],
				})),
			});
		},
	});

	const create = defineCommandWithSchema<typeof createInput, DocumentRecordV1>({
		name: 'document-create',
		title: 'Create a document',
		description:
			"Create a document of a type from one of its templates, in the call's scope or a named project, and in one of its folders (part)",
		...UNDOABLE,
		input: createInput,
		jsonSchema: object(
			{
				type: ID_JSON,
				template: ID_JSON,
				title: STRING,
				project: PROJECT_JSON,
				part: ID_JSON,
				recent: { type: 'boolean' },
			},
			['type']
		),
		async handler(input, context) {
			const at = await target(input.project, context);
			if (isRefusal(at)) return at;
			const type = typeOf(input.type, context);
			if (isRefusal(type)) return type;
			const refused =
				(await archived(at, context)) ?? levelRefusal(type, at) ?? check.opens(type, at, context);
			if (refused) return refused;
			if (type.connected) return heldRefusal(context, type, 'Make');
			// A kit type's one template is the shell's, `blank` (phase 7 specification, 13.1).
			const templates: Array<{ id: string; title: string; content?: unknown }> = type.kit
				? type.templates
				: type.declared.templates;
			const template =
				input.template === undefined
					? templates[0]
					: templates.find((candidate) => candidate.id === input.template);
			if (!template) {
				return kernelFailure(
					'DOCUMENT_TEMPLATE_UNKNOWN',
					`The type '${type.id}' has no template '${input.template}'`,
					'List its templates with document-type-list'
				);
			}
			const title = input.title ?? template.title;
			const bad = partRefusal(at, input.part, context) ?? titleRefusal(title);
			if (bad) return bad;
			const record = recordOf(type, at, title, [], context);
			if (input.part) record.part = input.part;
			const undo = { undoCommand: 'document-trash', undoArgs: { document: record.id } };
			// A kit type's content is the shell's own row, revision 0 and empty, written with the record (13.1).
			if (type.kit && deps.kit) {
				await check.put(record, [deps.kit.created(record, type, context)], context.traceId);
				return success(record, undo);
			}
			const key = documentContentKey(record.id);
			// Charged to the type's instance as its own store's write is (section 11; the trust review's 3).
			const bytes = contentBytes(key, template.content);
			const content: AppStoreRecord = {
				id: storeRecordId(at, key),
				key,
				value: template.content,
				app: type.app,
				instance: type.instance,
				workspace,
				actor: context.actor ?? null,
				updatedAt: record.createdAt,
				scope: at,
				scopeKey: record.scopeKey,
				bytes,
			};
			// The record, its template's content and the instance's count in one batch, so none lands alone (4.1).
			const write = (usage: readonly TypedBatchOperation[]) => {
				check.order(context, `app:${type.instance}`)?.wrote();
				return check.put(
					record,
					[
						{
							op: 'put',
							...contentTarget(type.instance, at, record.id),
							data: content as unknown as Record<string, unknown>,
						},
						...usage,
					],
					context.traceId
				);
			};
			const quota = check.quota();
			try {
				if (quota)
					await quota.charge(type.instance, workspace, bytes, callNow(context), (usage) =>
						write([usage])
					);
				else await write([]);
			} catch (cause) {
				const refused = cause as {
					code?: unknown;
					message?: string;
					suggestion?: string;
					details?: Record<string, unknown>;
				};
				if (refused?.code !== 'QUOTA_EXCEEDED') throw cause;
				return kernelFailure(
					'QUOTA_EXCEEDED',
					refused.message as string,
					refused.suggestion as string,
					{
						...(refused.details ? { details: refused.details } : {}),
					}
				);
			}
			return success(record, undo);
		},
	});

	const get = defineCommandWithSchema<typeof documentInput, DocumentRecordV1>({
		name: 'document-get',
		description: "Get one document's record: its title, type, scope and status, never its content",
		input: documentInput,
		jsonSchema: DOCUMENT_JSON,
		async handler(input, context) {
			const record = await check.find(input.document, 'document-get', context);
			return isRefusal(record) ? record : success(record);
		},
	});

	const list = defineCommandWithSchema<
		typeof listInput,
		{ documents: DocumentRecordV1[]; total: number }
	>({
		name: 'document-list',
		description:
			"List documents in the call's scope, a named project or every one you may enter; those in one folder (part), or in none with null",
		input: listInput,
		jsonSchema: object({
			type: ID_JSON,
			status: { type: 'string', enum: ['active', 'archived', 'trashed'] },
			project: PROJECT_JSON,
			part: PROJECT_JSON,
			tag: STRING,
			query: { type: 'string', minLength: 1, maxLength: 200 },
			sort: { type: 'string', enum: ['recent', 'title', 'type'] },
			limit: { type: 'integer', minimum: 1, maximum: 200 },
			offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
			gone: { type: 'boolean' },
		}),
		async handler(input, context) {
			const call = callOf(context);
			const here = call.scope as ScopeV1;
			const named = input.project;
			const all = named === 'all';
			// An app never chooses a project (3.2): through its port only the call's own level, and anything
			// else, another project or `all`, is refused before any project is looked up, so the answer is the
			// same whether that project exists, is restricted or is missing, and names no document (4.2).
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
			const at = all ? here : resolveTarget(named, context);
			if (isRefusal(at)) return at;
			const { actor } = context;
			const status = input.status ?? 'active';
			const query = input.query?.toLowerCase();
			check.order(context)?.read();
			// The equality keys go to the store, so the desktop's file reads one scope in SQL (phase 6 specification,
			// 10.5); the predicate below still decides, and applying it to rows already filtered changes nothing.
			const keys = {
				workspace,
				status,
				...(all ? {} : { scopeKey: scopeKeyOf(at) }),
				...(input.type === undefined ? {} : { type: input.type }),
			};
			const raw = (await store.list<DocumentRecordV1>(DOCUMENT_TABLE, keys)).data;
			let allows: ((at: ScopeV1) => boolean) | undefined;
			if (all) {
				if (raw.length > 0) allows = await check.access(actor, context);
				else check.order(context, 'record:project')?.read();
			} else if (at.project !== undefined) {
				if (!(await check.allows(actor, at, context))) return projectNotFound();
				// Its folders are read below only for a folder asked for, and no entry says what they were.
				if (input.part !== undefined) check.order(context, 'record:project')?.read();
			}
			const { part } = input;
			// After who may enter it, so a project that is closed to them says nothing of its folders.
			if (part && !all && !hasPart(at, part)) return noPart();
			/** The folder it is in: one its project no longer has, as after a move, is none. */
			const partOf = (record: DocumentRecordV1) =>
				hasPart(record.scope, record.part) ? record.part : null;
			const rows = raw.filter(
				(record) =>
					record.workspace === workspace &&
					(allows ? allows(record.scope) : sameScope(record.scope, at)) &&
					record.status === status &&
					(input.type === undefined || record.type === input.type) &&
					(part === undefined || partOf(record) === part) &&
					(input.gone !== false || !record.source?.goneAt) &&
					(input.tag === undefined || record.tags.includes(input.tag)) &&
					(query === undefined || record.title.toLowerCase().includes(query))
			);
			const words = (a: string, b: string) => a.toLowerCase().localeCompare(b.toLowerCase());
			const { types } = check.types();
			// By the type's title, which is what a person reads, then by its own.
			const typeTitle = ({ type }: DocumentRecordV1) => types.get(type)?.title ?? type;
			rows.sort(
				(a, b) =>
					(input.sort === 'type' ? words(typeTitle(a), typeTitle(b)) : 0) ||
					(input.sort === 'title' || input.sort === 'type'
						? words(a.title, b.title)
						: b.updatedAt - a.updatedAt) ||
					(a.id < b.id ? -1 : 1)
			);
			const offset = input.offset ?? 0;
			return success({
				documents: rows.slice(offset, offset + (input.limit ?? 50)),
				total: rows.length,
			});
		},
	});

	const rename = defineCommandWithSchema<typeof renameInput, DocumentRecordV1>({
		name: 'document-rename',
		title: 'Rename a document',
		description: "Change a document's title",
		...UNDOABLE,
		input: renameInput,
		jsonSchema: object({ document: ID_JSON, title: STRING }, ['document', 'title']),
		// After every earlier change to this record, so it changes the one the last wrote (4.1).
		handler: (input, context) =>
			check.serial(input.document, async () => {
				const record = await found(input.document, 'document-rename', context);
				if (isRefusal(record)) return record;
				if (record.source) return heldRefusal(context, record, 'Rename');
				const bad = titleRefusal(input.title);
				if (bad) return bad;
				return change(record, { title: input.title }, context, {
					command: 'document-rename',
					args: { document: record.id, title: record.title },
				});
			}),
	});

	const update = defineCommandWithSchema<typeof updateInput, DocumentRecordV1>({
		name: 'document-update',
		title: 'Update a document',
		description:
			"Change a document's tags, put it in a folder (part) of its project or in none, or archive or unarchive it",
		...UNDOABLE,
		input: updateInput,
		jsonSchema: object(
			{
				document: ID_JSON,
				tags: { type: 'array', items: STRING },
				status: { type: 'string', enum: ['active', 'archived'] },
				part: PROJECT_JSON,
			},
			['document']
		),
		// After every earlier change to this record, so it changes the one the last wrote (4.1).
		handler: (input, context) =>
			check.serial(input.document, async () => {
				const record = await found(input.document, 'document-update', context);
				if (isRefusal(record)) return record;
				const bad =
					partRefusal(record.scope, input.part, context) ??
					(input.tags === undefined ? undefined : tagsRefusal(input.tags));
				if (bad) return bad;
				const { document: _document, ...changes } = input;
				const args: Record<string, unknown> = { document: record.id };
				// One its project does not have, as after a move, is none, and none is what an undo puts back.
				if (changes.part !== undefined)
					args.part = hasPart(record.scope, record.part) ? record.part : null;
				if (changes.tags !== undefined) args.tags = record.tags;
				if (changes.status !== undefined) args.status = record.status;
				return change(record, changes, context, { command: 'document-update', args });
			}),
	});

	const move = defineCommandWithSchema<typeof moveInput, DocumentRecordV1>({
		name: 'document-move',
		title: 'Move a document',
		description: 'Move a document to another project, or to the workspace with null',
		...UNDOABLE,
		input: moveInput,
		jsonSchema: object({ document: ID_JSON, project: PROJECT_JSON }, ['document', 'project']),
		// After every earlier change to this record, so it changes the one the last wrote (4.1).
		handler: (input, context) =>
			check.serial(input.document, async () => {
				const record = await found(input.document, 'document-move', context);
				if (isRefusal(record)) return record;
				const to = await target(input.project, context);
				if (isRefusal(to)) return to;
				if (record.source) return heldRefusal(context, record, 'Move');
				const type = typeOf(record.type, context);
				if (isRefusal(type)) return type;
				const refused =
					(await archived(to, context)) ?? levelRefusal(type, to) ?? check.opens(type, to, context);
				if (refused) return refused;
				const from = record.scope;
				const back = { document: record.id, project: from.project ?? null };
				if (sameScope(from, to)) return success(record);
				// Its tabs in the scope it leaves close, or it is refused while one of them is unsaved, so no draft
				// is lost (4.1, Status deviation 16).
				const unsaved = await deps.editor?.closeDocument(record.id, from, context);
				if (unsaved) return unsaved;
				const next: DocumentRecordV1 = {
					...record,
					scope: to,
					scopeKey: scopeKeyOf(to),
					epoch: record.epoch + 1,
					...stampOf(record, {}, context),
				};
				// The content row whole, read only to move it: the shell does not look inside it (3).
				const key = documentContentKey(record.id);
				const table = `app-${record.instance}`;
				const content = await store.get<AppStoreRecord>(table, storeRecordId(from, key));
				if (content) check.order(context, `app:${record.instance}`)?.wrote();
				await check.put(
					next,
					content
						? [
								{
									op: 'put' as const,
									...contentTarget(record.instance, to, record.id),
									data: {
										...content,
										id: storeRecordId(to, key),
										scope: to,
										scopeKey: next.scopeKey,
									},
								},
								{ op: 'remove' as const, ...contentTarget(record.instance, from, record.id) },
							]
						: [],
					context.traceId
				);
				// Out of a level its type is no longer made at, there is no way back.
				return success(
					next,
					levelRefusal(type, from) ? {} : { undoCommand: 'document-move', undoArgs: back }
				);
			}),
	});

	const trash = defineCommandWithSchema<typeof trashInput, DocumentRecordV1>({
		name: 'document-trash',
		title: 'Move a document to the trash',
		description:
			"Move a document to the trash, kept for the workspace's trash days; restore undoes it",
		...UNDOABLE,
		input: trashInput,
		jsonSchema: object({ document: ID_JSON, forever: { type: 'boolean' } }, ['document']),
		// After every earlier change to this record, so it changes the one the last wrote (4.1).
		handler: (input, context) =>
			check.serial(input.document, async () => {
				const record = await found(input.document, 'document-trash', context);
				if (isRefusal(record)) return record;
				// Already in the trash: nothing changes, so nothing is there to undo.
				if (record.status === 'trashed') return success(record);
				// One its app no longer holds may go; one it holds would be listed again at once.
				if (record.source?.goneAt === null) return heldRefusal(context, record, 'Remove');
				// Its tabs close, as `app-switch` closes a surface, or it is refused while one of them is unsaved, so
				// no draft is lost (4.1, Status deviation 16).
				const unsaved = await deps.editor?.closeDocument(record.id, record.scope, context);
				if (unsaved) return unsaved;
				// The status it had, so a restore brings an archived document back archived.
				return change(
					record,
					{ status: 'trashed', trashedAt: callNow(context), trashedFrom: record.status },
					context,
					{ command: 'document-restore', args: { document: record.id } }
				);
			}),
	});

	const restore = defineCommandWithSchema<typeof documentInput, DocumentRecordV1>({
		name: 'document-restore',
		title: 'Restore a document',
		description: 'Restore a document from the trash',
		...UNDOABLE,
		input: documentInput,
		jsonSchema: DOCUMENT_JSON,
		// After every earlier change to this record, so it changes the one the last wrote (4.1).
		handler: (input, context) =>
			check.serial(input.document, async () => {
				const record = await found(input.document, 'document-restore', context);
				if (isRefusal(record)) return record;
				// Not in the trash: nothing changes, so nothing is there to undo.
				if (record.status !== 'trashed') return success(record);
				// The app removed it, and brings it back (D271).
				if (record.source?.removed) return heldRefusal(context, record, 'Remove');
				return change(
					record,
					{ status: record.trashedFrom ?? 'active', trashedAt: null, trashedFrom: null },
					context,
					{ command: 'document-trash', args: { document: record.id } }
				);
			}),
	});

	const exportCommand = defineCommandWithSchema<typeof documentInput, DocumentEnvelopeV1>({
		name: 'document-export',
		description: "Export a document as an envelope, through its type's export command",
		executionTime: 'fast',
		input: documentInput,
		jsonSchema: DOCUMENT_JSON,
		async handler(input, context) {
			const made = await envelopes(context);
			return isRefusal(made) ? made : made.exported(input.document, context);
		},
	});

	const importCommand = defineCommandWithSchema<typeof importInput, ImportedDocumentV1>({
		name: 'document-import',
		title: 'Import a document',
		description:
			"Create a document from an exported envelope; data.next names the type's import command to run",
		...UNDOABLE,
		input: importInput,
		jsonSchema: object(
			{ type: ID_JSON, envelope: {} as JsonSchema, title: STRING, project: PROJECT_JSON },
			['type', 'envelope']
		),
		async handler(input, context) {
			const made = await envelopes(context);
			return isRefusal(made) ? made : made.imported(input, context);
		},
	});

	const sync = defineCommandWithSchema<typeof syncInput, DocumentSyncV1>({
		name: 'document-sync',
		title: 'Read what connected apps hold',
		description: 'Ask connected apps what they hold in a project',
		mutation: true,
		executionTime: 'fast',
		input: syncInput,
		jsonSchema: object({ project: ID_JSON, instance: ID_JSON }),
		handler: (input, context) =>
			kit.connected(context, (made) =>
				made.connectedSync(deps, kit)(
					async () => {
						const at = await target(input.project, context);
						return isRefusal(at) ? at : ((await archived(at, context)) ?? at);
					},
					input.instance,
					context
				)
			),
	});

	const expire = defineCommandWithSchema<typeof expireInput, { deleted: string[] }>({
		name: 'document-trash-expire',
		description:
			"Boot's own: delete each document trashed before `before`, with its content and its links",
		mutation: true,
		input: expireInput,
		jsonSchema: object({ before: { type: 'number' } }, ['before']),
		async handler(input, context) {
			// In a chunk of its own: a boot with nothing to delete never runs this.
			let expireTrash: typeof ExpireTrash;
			try {
				({ expireTrash } = await import('./trash-expire.js'));
			} catch {
				return kit.notLoaded(context, 'What empties the trash');
			}
			return expireTrash({ deps, kit, contentTarget }, trashedBefore, input.before, context);
		},
	});

	return [
		typeList,
		create,
		get,
		list,
		rename,
		update,
		move,
		trash,
		restore,
		exportCommand,
		importCommand,
		sync,
		expire,
	].map((command) => within(command as unknown as ZodCommandDefinition, deps, kit));
}

/**
 * `command` as its caller may have it. An app is not told what part a document is in, since that would tell it which ones
 * belong together (4.3): nothing it is answered says so, and it may not choose one. Nor is it told another app's own id for
 * one (D263), or may have another do anything to its documents.
 *
 * What a connected app keeps, that app is asked to change by `connected-make.ts` (D271), once Loam's own checks of the call
 * have said that the app keeps it. A replay takes what one did from the journal, before it asks anything of an app that may
 * be gone.
 */
function within(
	command: ZodCommandDefinition,
	deps: DocumentCommandDeps,
	kit: DocumentKit<ConnectedCommands>
): ZodCommandDefinition {
	const strip = ({ part: _part, source: _source, ...shown }: Record<string, unknown>) => shown;
	return {
		...command,
		async handler(input: unknown, context: CommandContext) {
			const app = (context as CommandContext & KernelFieldContext).caller !== undefined;
			if (app && (input as { part?: unknown }).part !== undefined)
				return kit.kernelFailure(
					'VALIDATION_ERROR',
					'An app cannot choose the folder of a project a document is in',
					'Call it without part'
				);
			const { internals } = deps;
			const done =
				internals?.replaying &&
				internals.recordedResult?.(context.traceId)?.metadata?.['dev.loam/kept-by'] !== undefined;
			const result = done ? undefined : await command.handler(input as never, context);
			// A move alone is never an app's to do.
			if (
				!result ||
				(!app && result.error?.code === 'DOCUMENT_HELD_BY_APP' && command.name !== 'document-move')
			)
				return kit.connected(context, (made) =>
					made
						.connectedMake(deps, kit)
						.run(command.name as ChangeCommandV1, input as object, context)
				);
			const data = result.data as { documents?: unknown } | null | undefined;
			if (!app || typeof data !== 'object' || data === null) return result;
			const { documents } = data;
			return {
				...result,
				data: Array.isArray(documents)
					? { ...data, documents: documents.map(strip) }
					: strip(data as Record<string, unknown>),
			};
		},
	} as ZodCommandDefinition;
}

/**
 * Whether stage B has trash to expire, and its `before` (4.1): a trashed record older than the workspace's
 * `trashDays`. With none, nothing runs, and nothing is journaled.
 */
export async function trashBefore(
	kit: DocumentKit,
	store: DataAdapter,
	workspace: string,
	trashDays: number,
	now: number
): Promise<number | undefined> {
	const before = now - trashDays * DAY_MS;
	const { data } = await store.list<DocumentRecordV1>(kit.table, { workspace, status: 'trashed' });
	return trashedBefore(data, workspace, before).length > 0 ? before : undefined;
}
