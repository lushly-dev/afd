/**
 * @fileoverview The scope's late commands (phase 2 specification, 4.1 and 4.3): `project-*` but
 * `project-summary-get` (step 7), `scope-set`, `section-open`, `app-route-set`, `workspace-*`, and the
 * boot-only `workspace-deployment-apply`. A named project is checked by `decideAccess` first, and missing
 * and refused answer the same `PROJECT_NOT_FOUND` (3.4). Range checks run in the handlers, so a refusal
 * reaches the journal.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import {
	defineCommandWithSchema,
	failure,
	type JsonSchema,
	success,
	type ZodCommandDefinition,
} from '@lushly-dev/afd-server/define';
import type { ViewStateRegistry } from '@lushly-dev/afd-view-state';
import type { DataAdapter } from '@lushly-dev/local-db';
import * as z from 'zod/mini';
import type { AppsRuntime } from '../apps-runtime.js';
import { EMPTY_INPUT_JSON, emptyInput } from '../boot-commands.js';
import type { KernelFieldContext } from '../context-fields.js';
import { kernelFailure } from '../errors.js';
import { noteChecked, noteNoAccess, noteRead, noteRefused, noteWrote } from '../record-order.js';
import type { ShellState } from '../shell-state.js';
import { personKey, personOf } from './access.js';
import { canOpenInboxTarget } from './inbox-target.js';
import { canOpen, setMain } from './main-state.js';
import { type LateScope, projectNotFound } from './middleware.js';
import { isOwner } from './owners.js';
import { changing, uses } from './passed-checks.js';
import { type ProjectCustomerV1, searchProjects } from './project-search.js';
import type { ProjectV1, ScopeV1, WorkspaceAppV1, WorkspaceV1 } from './records.js';
import type { ScopeRuntime } from './runtime.js';
import type { ShellStores } from './stores.js';

type ProjectWrites = typeof import('./project-writes.js').projectWrites;

export const ASK_OWNER = 'Ask an owner of the workspace';

export interface ScopeCommandDeps {
	scope: ScopeRuntime;
	/** The workspace's store, for an agent's inbox path (phase 5 specification, 9.3's `canOpenInboxTarget`). */
	store?: DataAdapter;
	viewState: ViewStateRegistry;
	state: ShellState;
	stores: ShellStores;
	lateScope: LateScope;
	apps(): AppsRuntime;
	/** The projection's generation this page booted with. */
	generation(): string;
	/** Whether stage B left the store holding that generation's entries (4.1). */
	applied(): boolean;
	/**
	 * The settings section's place for `section-open { section: 'settings', target }` (phase 4 specification, 3.5,
	 * 3.10): its path, or the refusal `setting-get` would give. Absent while `late-settings` has not loaded.
	 */
	settingTarget?(target: string, context: CommandContext): { path: string } | CommandResult<never>;
	/** What project reads and writes tell the journal's order (#2117). */
	recordOrder?(
		traceId: string | undefined,
		resource: string
	): import('../journal-order.js').StoreOrderV1 | undefined;
}

/**
 * The generation of a workspace row written before any deployment was applied: off the projection's
 * pattern, so the next stage B that reads a projection applies it (4.1).
 */
export const UNAPPLIED = 'unapplied';

/** A project's slug: the URL and what a deployment names (4.3). */
export const PROJECT_SLUG = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** A project as an app sees it: no members, no one who wrote it (5), and nothing of its customer, purpose or parts (#5769). */
export function forApp(project: ProjectV1) {
	const {
		access: _a,
		memberEpoch: _m,
		createdBy: _c,
		updatedBy: _u,
		customer: _for,
		purpose: _why,
		parts: _of,
		...shown
	} = project;
	return shown;
}

/** A refusal that says nothing of the projects, which a replay answers from its record, since there it may not happen. */
const unwritten = (
	context: CommandContext,
	...refusal: Parameters<typeof kernelFailure>
): CommandResult<never> => {
	(context as CommandContext & KernelFieldContext).replay = 'recorded';
	return kernelFailure(...refusal);
};
/** A command whose chunk did not load. */
export const notLoaded = (context: CommandContext, what: string): CommandResult<never> =>
	unwritten(
		context,
		'LATE_COMMANDS_UNAVAILABLE',
		`${what} could not load`,
		'Reload to try again, and check that the deployment serves its assets',
		{ retryable: true }
	);

export const now = (context: CommandContext): number => context.clock?.now() ?? Date.now();

/** A slug from a name: lower-cased, runs of anything else as `-`, trimmed (4.3). */
export const slugOf = (name: string): string =>
	name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');

/** A mutation with an undo. */
const UNDOABLE = { mutation: true, undoable: true } as const;
/** A closed object's JSON Schema, as Zod Mini's `strictObject` writes it. */
const object = (properties: Record<string, JsonSchema>, required?: string[]): JsonSchema =>
	({
		type: 'object',
		properties,
		...(required ? { required } : {}),
		additionalProperties: false,
	}) as JsonSchema;

const ref = z.string().check(z.minLength(1), z.maxLength(128));
const REF_JSON: JsonSchema = { type: 'string', minLength: 1, maxLength: 128 };
const projectInput = z.strictObject({ project: ref });
const PROJECT_INPUT_JSON: JsonSchema = object({ project: REF_JSON }, ['project']);
const OR_NULL = (type: string): JsonSchema => ({ type: [type, 'null'] }) as unknown as JsonSchema;
const CUSTOMER = "Who it is for, 1 to 80 characters; null for the team's own";
const PURPOSE = 'What it is for, in a sentence of 1 to 280 characters; null for none';
const QUERY = 'Words that are each in the name, slug, customer or purpose';
const FOR = "One customer's, or null for the team's own";
const CUSTOMER_JSON: JsonSchema = { ...OR_NULL('string'), description: CUSTOMER };
const PURPOSE_JSON: JsonSchema = { ...OR_NULL('string'), description: PURPOSE };
const orNull = (description: string) =>
	z.optional(z.nullable(z.string())).check(z.describe(description));
const access = z.union([
	z.strictObject({ mode: z.literal('workspace') }),
	z.strictObject({ mode: z.literal('restricted'), members: z.array(z.string()) }),
]);
const ACCESS_JSON = {
	anyOf: [
		object({ mode: { type: 'string', const: 'workspace' } }, ['mode']),
		object(
			{
				mode: { type: 'string', const: 'restricted' },
				members: { type: 'array', items: { type: 'string' } },
			},
			['mode', 'members']
		),
	],
} as unknown as JsonSchema;
const createInput = z.strictObject({
	name: z.string(),
	slug: z.optional(z.string()),
	icon: z.optional(z.string()),
	access: z.optional(access),
	customer: orNull(CUSTOMER),
	purpose: orNull(PURPOSE),
});
/** `scope/project-parts.ts`'s limits, written out: this chunk does not hold it. */
const PART_CHANGES_MOST = 48;
const PARTS =
	'What to change of its folders. An entry with an id changes that folder, or removes it with remove: true, which keeps ' +
	"its documents; one without adds a folder, which the project's page shows as a part of what the project is made of. " +
	'onPage: false makes a folder alone, or takes one off the page. after, the id of another or null for first, puts it there';
const PART_ID = '^prt_[a-z0-9]{10}$';
const partId = z.string().check(z.regex(new RegExp(PART_ID)));
const partsInput = z
	.optional(
		z
			.array(
				z.strictObject({
					id: z.optional(partId),
					title: z.optional(z.string()),
					ready: z.optional(z.boolean()),
					onPage: z.optional(z.boolean()),
					after: z.optional(z.nullable(partId)),
					remove: z.optional(z.boolean()),
				})
			)
			.check(z.maxLength(PART_CHANGES_MOST))
	)
	.check(z.describe(PARTS));
const PARTS_JSON = {
	type: 'array',
	maxItems: PART_CHANGES_MOST,
	description: PARTS,
	items: object({
		id: { type: 'string', pattern: PART_ID },
		title: { type: 'string' },
		ready: { type: 'boolean' },
		onPage: { type: 'boolean' },
		after: {
			anyOf: [{ type: 'string', pattern: PART_ID }, { type: 'null' }],
		} as unknown as JsonSchema,
		remove: { type: 'boolean' },
	}),
} as unknown as JsonSchema;
const updateInput = z.strictObject({
	project: ref,
	name: z.optional(z.string()),
	icon: z.optional(z.string()),
	access: z.optional(access),
	customer: orNull(CUSTOMER),
	purpose: orNull(PURPOSE),
	parts: partsInput,
});
const PROJECT_SORTS = ['created', 'updated', 'name', 'customer'] as const;
/** What `project-list` and `project-work-list` are both asked. */
const LIST_FIELDS = {
	status: z.optional(z.enum(['active', 'archived', 'all'])),
	query: z.optional(z.string().check(z.maxLength(200))).check(z.describe(QUERY)),
	customer: orNull(FOR),
	limit: z.optional(z.number().check(z.int(), z.minimum(1), z.maximum(200))),
	offset: z.optional(z.number().check(z.int(), z.minimum(0))),
};
const LIST_JSON: Record<keyof typeof LIST_FIELDS, JsonSchema> = {
	status: { type: 'string', enum: ['active', 'archived', 'all'] },
	query: { type: 'string', maxLength: 200, description: QUERY },
	customer: { ...OR_NULL('string'), description: FOR },
	limit: { type: 'integer', minimum: 1, maximum: 200 },
	offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
};
/** What `project-work-list` is asked too, and how a chunk that did not load is said (`project-work.ts`). */
export const LIST_KIT = { LIST_FIELDS, LIST_JSON, notLoaded };
const listInput = z.strictObject({ ...LIST_FIELDS, sort: z.optional(z.enum(PROJECT_SORTS)) });
const scopeSetInput = z.strictObject({
	project: z.nullable(ref),
	app: z.optional(z.nullable(ref)),
});
const sectionInput = z.strictObject({
	// The account section runs at workspace level and shows nothing of any project (phase 3 specification, 5.1).
	// The inbox, the person's notices, from phase 4's step 5 (its 10.3): `path` names a notice to open it at.
	// The builder, from phase 7's step 7 (its 7.1): `path` names the artifact to open it on.
	section: z.enum(['projects', 'documents', 'account', 'settings', 'inbox', 'builder']),
	path: z.optional(z.string()),
	// The settings section's key or section, as a palette row names it (phase 4 specification, 3.10).
	target: z.optional(z.string().check(z.minLength(1), z.maxLength(256))),
});
const routeInput = z.strictObject({ instance: ref, path: z.string() });

/**
 * A route the URL can hold (4.3, 6.1): at most 1,024 characters, and no `.`, `..` or empty segment, since
 * `new URL` would walk a dot segment into another project or app, and the URL holds no empty one. So an app's
 * route and a section's path always format a URL `parseRoute` reads back.
 */
function routeRefusal(path: string): CommandResult<never> | undefined {
	if (path === '') return undefined;
	if (path.length <= 1024 && !path.split('/').some((part) => part === '' || /^\.\.?$/.test(part))) {
		return undefined;
	}
	return kernelFailure(
		'APP_ROUTE_INVALID',
		'A route has no `.`, `..` or empty segment, and is at most 1,024 characters',
		"Use a path under the app's own base, with no leading, trailing or doubled `/`"
	);
}
/** Each override, or `null` to clear it, so an undo can restore one that was never set (4.1). */
const appSetInput = z.strictObject({
	instance: ref,
	enabled: z.optional(z.nullable(z.boolean())),
	trusted: z.optional(z.nullable(z.boolean())),
	order: z.optional(z.nullable(z.number())),
	title: z.optional(z.nullable(z.string())),
});

const text = z.optional(z.string());
const texts = z.optional(z.array(z.string()));
const entry = z.strictObject({
	instance: z.string(),
	app: z.string(),
	package: z.string(),
	order: z.optional(z.number()),
	title: text,
	config: z.optional(z.record(z.string(), z.unknown())),
	prefix: text,
	audience: z.optional(z.enum(['team', 'person'])),
	transport: z.optional(z.enum(['http', 'stdio'])),
	route: text,
	projects: texts,
	space: z.optional(z.record(z.string(), z.string())),
	// Whose word decides a mounted result's labels (phase 5 specification, 5.1).
	labels: z.optional(z.enum(['whole', 'per-part'])),
	approvals: z.optional(z.enum(['none', 'shell'])),
	// Whether `shell-open` may render its `ui://` views (phase 5 specification, 9.3; D169).
	views: z.optional(z.boolean()),
	// Whether this instance's commands may run as MCP tasks (Mail F8, tasks/spec.md §7.4).
	tasks: z.optional(z.boolean()),
	// Whether the deployment has reviewed the app, so agents may use its commands (#5633).
	trusted: z.optional(z.boolean()),
	// Which facts about each call its engine is told (#5639).
	caller_identity: texts,
	workspace_folder: text,
	expose: z.optional(z.record(z.string(), z.boolean())),
	commands: z.optional(z.record(z.string(), z.unknown())),
});
/** A version 4 projection's host (phase 6 specification, 3.3): journaled, so a replay knows the kind (A5). */
const HOST_KINDS = ['static', 'hosted', 'desktop'] as const;
const applyInput = z.strictObject({
	generation: z.string(),
	workspace: z.strictObject({ id: z.string(), name: z.string() }),
	entries: z.array(entry),
	host: z.optional(z.strictObject({ kind: z.enum(HOST_KINDS) })),
	hostedRoutingVersion: z.optional(z.number().check(z.int(), z.minimum(1))),
});
const STRING: JsonSchema = { type: 'string' };
const BOOLEAN: JsonSchema = { type: 'boolean' };
const STRINGS: JsonSchema = { type: 'array', items: STRING };
const RECORD_JSON = (values: object): JsonSchema =>
	({
		type: 'object',
		propertyNames: STRING,
		additionalProperties: values,
	}) as unknown as JsonSchema;
const ONE_OF = (values: string[]): JsonSchema => ({ type: 'string', enum: values });
const ENTRY_JSON: JsonSchema = object(
	{
		instance: STRING,
		app: STRING,
		package: STRING,
		order: { type: 'number' },
		title: STRING,
		config: RECORD_JSON({}),
		prefix: STRING,
		audience: ONE_OF(['team', 'person']),
		transport: ONE_OF(['http', 'stdio']),
		route: STRING,
		projects: STRINGS,
		space: RECORD_JSON(STRING),
		labels: ONE_OF(['whole', 'per-part']),
		approvals: ONE_OF(['none', 'shell']),
		views: BOOLEAN,
		tasks: BOOLEAN,
		trusted: BOOLEAN,
		caller_identity: STRINGS,
		workspace_folder: STRING,
		expose: RECORD_JSON(BOOLEAN),
		commands: RECORD_JSON({}),
	},
	['instance', 'app', 'package']
);

export function createScopeCommands(deps: ScopeCommandDeps): ZodCommandDefinition[] {
	const { scope, state, stores, lateScope } = deps;
	const workspaceId = scope.workspace.id;
	/** Every definition here is the `project` category's, a query and instant unless it says otherwise. */
	const define: typeof defineCommandWithSchema = (definition) =>
		defineCommandWithSchema({
			category: 'project',
			mutation: false,
			executionTime: 'instant',
			...definition,
		});

	/** The project `ref` names, if the call's actor may enter it; else undefined, missing or refused alike. */
	const named = (ref: string, context: CommandContext): ProjectV1 | undefined => {
		const project = scope.project(ref);
		return project &&
			uses(
				context,
				project.id,
				scope.allows(context.actor, { workspace: workspaceId, project: project.id })
			)
			? project
			: undefined;
	};
	const shown = (project: ProjectV1, context: CommandContext) =>
		(context as KernelFieldContext).caller === undefined ? project : forApp(project);

	/** Who wrote a project or workspace record (phase 5, 10.1.5 Obligation 4): `agent:<id>` for an agent, else the person. */
	const writerOf = (context: CommandContext): string =>
		context.actor?.kind === 'agent' ? `agent:${context.actor.id}` : personOf(context);

	// On the call's membership: on the server, its principal's alone (9.5).
	const ownerOf = (context: CommandContext): boolean =>
		isOwner(scope.membershipOf(context), personKey(context.actor));
	/**
	 * The project writes, each started once the one before has ended (#5769): what a write reads, a slug that is free or
	 * the project it changes, is what the last one wrote, and a replay, which runs them one by one, agrees.
	 */
	let writing: Promise<unknown> = Promise.resolve();
	const inTurn = <T>(
		context: CommandContext,
		write: () => Promise<CommandResult<T>>
	): Promise<CommandResult<T>> => {
		const mine = writing.then(async () => {
			const result = context.signal?.aborted
				? unwritten(context, 'CALL_ABORTED', 'The call was aborted', 'Run it again')
				: scope.projectGate
					? await scope.projectGate.write(write)
					: await write();
			// A refusal's entry follows the writes before it: one of them may have caused it, a slug now held, or made the
			// project that a replay's gates look for before they reach the recorded answer.
			if (!result.success) noteRefused(deps, context, 'project');
			return result;
		});
		writing = mine.catch(() => {});
		return mine;
	};
	/**
	 * A project's writes, in a chunk of their own: a page reads projects at every start and seldom makes one. Loaded
	 * before the turn is taken, so one that never loads holds up no other write.
	 */
	const written = async <T>(
		context: CommandContext,
		write: (writes: ReturnType<ProjectWrites>) => Promise<CommandResult<T>>
	): Promise<CommandResult<T>> => {
		let projectWrites: ProjectWrites;
		try {
			({ projectWrites } = await import('./project-writes.js'));
		} catch {
			return notLoaded(context, 'What changes a project');
		}
		return inTurn(context, () =>
			write(projectWrites({ deps, named, ownerOf, writerOf, published }))
		);
	};

	/**
	 * Tells the journal's order that `context`'s call changes a project, and keeps it as it was until that is journaled.
	 * `made`: the ID of one it makes, which the calls in that project alone wait for (`late/scope-change.ts`).
	 */
	const published = (context: CommandContext, made?: string) => (was?: ProjectV1) => {
		noteWrote(deps, context, 'project');
		if (made && context.traceId) deps.recordOrder?.(context.traceId, `project:${made}`)?.wrote();
		changing(scope, context, was, made);
	};

	const setStatus = async (
		project: ProjectV1,
		status: ProjectV1['status'],
		context: CommandContext
	): Promise<ProjectV1> => {
		const next: ProjectV1 = {
			...project,
			status,
			updatedAt: now(context),
			updatedBy: writerOf(context),
		};
		await stores.putProject(next, published(context));
		return next;
	};

	const projectCreate = define<typeof createInput, ProjectV1>({
		name: 'project-create',
		title: 'Create a project',
		description: 'Create a project in the workspace: its name, who it is for and what it is for',
		...UNDOABLE,
		input: createInput,
		jsonSchema: object(
			{
				name: STRING,
				slug: STRING,
				icon: STRING,
				access: ACCESS_JSON,
				customer: CUSTOMER_JSON,
				purpose: PURPOSE_JSON,
			},
			['name']
		),
		async handler(input, context) {
			return written(context, (writes) => writes.create(input, context));
		},
	});

	const projectList = define<
		typeof listInput,
		{ projects: unknown[]; total: number; customers?: ProjectCustomerV1[] }
	>({
		name: 'project-list',
		description:
			'List or search the projects you can open, active by default, with how many each customer has',
		input: listInput,
		jsonSchema: object({ ...LIST_JSON, sort: { type: 'string', enum: [...PROJECT_SORTS] } }),
		async handler(input, context) {
			noteRead(deps, context, 'project');
			const status = input.status ?? 'active';
			// An app is not told whose a project is (4.3), so nor by what it may ask.
			const app = (context as KernelFieldContext).caller !== undefined;
			if (app && (input.customer !== undefined || input.sort === 'customer')) {
				return kernelFailure(
					'VALIDATION_ERROR',
					'An app cannot ask whose a project is',
					'Call project-list with no customer, sorted by created, updated or name'
				);
			}
			// What the caller may see of each, so a search tells an app nothing the rows do not.
			const found = searchProjects(
				scope.projects
					.all()
					.filter(
						(project) =>
							(status === 'all' || project.status === status) && named(project.id, context)
					)
					.map((project) => shown(project, context)),
				input
			);
			const offset = input.offset ?? 0;
			return success({
				projects: found.rows.slice(offset, offset + (input.limit ?? found.rows.length)),
				total: found.rows.length,
				...(app ? {} : { customers: found.customers }),
			});
		},
	});

	const projectGet = define<typeof projectInput, unknown>({
		name: 'project-get',
		description: 'Get one project by its id or slug',
		input: projectInput,
		jsonSchema: PROJECT_INPUT_JSON,
		async handler(input, context) {
			noteRead(deps, context, 'project');
			const project = named(input.project, context);
			return project ? success(shown(project, context)) : projectNotFound();
		},
	});

	const projectUpdate = define<typeof updateInput, ProjectV1>({
		name: 'project-update',
		title: 'Change a project',
		description:
			"Change a project's name, customer, purpose, folders (parts), icon or access; its slug, and so its URL, stay",
		...UNDOABLE,
		input: updateInput,
		jsonSchema: object(
			{
				project: REF_JSON,
				name: STRING,
				icon: STRING,
				access: ACCESS_JSON,
				customer: CUSTOMER_JSON,
				purpose: PURPOSE_JSON,
				parts: PARTS_JSON,
			},
			['project']
		),
		async handler(input, context) {
			return written(context, (writes) => writes.update(input, context));
		},
	});

	const projectArchive = define<typeof projectInput, { project: ProjectV1; scope: ScopeV1 }>({
		name: 'project-archive',
		title: 'Archive a project',
		description: 'Archive a project: it leaves the switcher and refuses changes; reads stay',
		...UNDOABLE,
		input: projectInput,
		jsonSchema: PROJECT_INPUT_JSON,
		handler: (input, context) =>
			inTurn(context, async () => {
				const project = named(input.project, context);
				if (!project) return projectNotFound();
				if (scope.active().project === project.id) {
					// Archiving the active project moves the active scope to the workspace, in this command.
					const refused = lateScope.applyScopeChange(
						{ workspace: workspaceId },
						'project-archive',
						context
					);
					if (refused) return refused;
				}
				return success(
					{ project: await setStatus(project, 'archived', context), scope: scope.active() },
					{ undoCommand: 'project-restore', undoArgs: { project: project.id } }
				);
			}),
	});

	const projectRestore = define<typeof projectInput, { project: ProjectV1 }>({
		name: 'project-restore',
		title: 'Restore a project',
		description: 'Restore an archived project, so it can change again',
		...UNDOABLE,
		input: projectInput,
		jsonSchema: PROJECT_INPUT_JSON,
		handler: (input, context) =>
			inTurn(context, async () => {
				const project = named(input.project, context);
				if (!project) return projectNotFound();
				return success(
					{ project: await setStatus(project, 'active', context) },
					{ undoCommand: 'project-archive', undoArgs: { project: project.id } }
				);
			}),
	});

	const scopeSet = define<
		typeof scopeSetInput,
		{ scope: ScopeV1; previous: string | null; active: string | null; app: 'kept' | 'left' }
	>({
		name: 'scope-set',
		title: 'Switch project',
		description: 'Change the active project, or leave projects with null',
		category: 'scope',
		...UNDOABLE,
		input: scopeSetInput,
		jsonSchema: object(
			{
				project: { anyOf: [REF_JSON, { type: 'null' }] } as JsonSchema,
				app: { anyOf: [REF_JSON, { type: 'null' }] } as JsonSchema,
			},
			['project']
		),
		async handler(input, context) {
			let to: ScopeV1 = { workspace: workspaceId };
			if (input.project !== null) {
				const project = named(input.project, context);
				if (!project) {
					noteNoAccess(deps, context);
					return projectNotFound();
				}
				to = { workspace: workspaceId, project: project.id };
			}
			// The persisted record's, not memory's: stage A may already hold the URL's project (6.3).
			const previous = state.scopeProject();
			const before = state.activeApp();
			// Asked first, so a refusal leaves the scope where it was: the switch and the open are one (N3).
			const cannot =
				typeof input.app === 'string'
					? canOpen(deps.apps(), scope, input.app, to.project)
					: undefined;
			if (cannot) {
				noteRefused(deps, context, 'workspace-app', 'project', 'experiment-gate');
				return cannot;
			}
			if (typeof input.app === 'string') {
				noteChecked(deps, context, 'workspace-app', 'experiment-gate');
			}
			// A change of scope checks a shell modal first; with none, closing the app below refuses it.
			const refused = lateScope.applyScopeChange(to, 'scope-set', context);
			if (refused) return refused;
			if (typeof input.app === 'string') {
				const opened = deps.apps().open(input.app);
				if (!opened.success) return opened as CommandResult<never>;
				// As `app-open`: main shows the app, with no section and no path (4.3).
				if (opened.data?.active !== opened.data?.previous) {
					setMain(deps.viewState, { section: null, path: '' });
				}
				scope.note(context.traceId, { mainChanged: 'push' });
			} else if (input.app === null) {
				// The app closes, and main lands as `app-close` lands it in the new scope: the landing, or the
				// project's home (F4).
				const closed = deps.apps().close();
				if (!closed.success) return closed as CommandResult<never>;
				setMain(deps.viewState, {
					section: to.project === undefined ? null : 'projects',
					path: '',
				});
				scope.note(context.traceId, { mainChanged: 'push' });
			}
			const active = state.activeApp();
			const left = before !== null && active !== before;
			// The undo puts back what was open: the app it left, or none where an app opened from none (F4).
			const app = left ? before : before === null && active !== null ? null : undefined;
			return success(
				{ scope: scope.active(), previous, active, app: left ? 'left' : 'kept' },
				{
					undoCommand: 'scope-set',
					undoArgs: { project: previous, ...(app !== undefined ? { app } : {}) },
				}
			);
		},
	});

	const sectionOpen = define<typeof sectionInput, { section: string; previous: string | null }>({
		name: 'section-open',
		title: 'Open a section',
		description:
			'Show the projects, documents, account, settings, inbox or builder section in main; the active app closes. For settings, target names a section or a key: loam.appearance.theme; for the inbox, path names a notice; for the builder, an artifact',
		category: 'section',
		mutation: true,
		input: sectionInput,
		jsonSchema: object(
			{
				section: {
					type: 'string',
					enum: ['projects', 'documents', 'account', 'settings', 'inbox', 'builder'],
				},
				path: STRING,
				target: { type: 'string', minLength: 1, maxLength: 256 },
			},
			['section']
		),
		async handler(input, context) {
			let path = input.path ?? '';
			if (input.target !== undefined) {
				if (input.section !== 'settings' || input.path !== undefined) {
					return kernelFailure(
						'VALIDATION_ERROR',
						'`target` names a place in the settings section, in place of a path',
						"Open { section: 'settings', target } with no path, or another section with path alone"
					);
				}
				const place = deps.settingTarget?.(input.target, context);
				if (!place) {
					return kernelFailure(
						'SETTING_NOT_FOUND',
						'The settings are not loaded yet',
						'Try again once the shell has started',
						{ retryable: true }
					);
				}
				if ('success' in place) return place;
				path = place.path;
			}
			const refused = routeRefusal(path);
			if (refused) return refused;
			// An agent's inbox path is `shell-open`'s rule (phase 5 specification, 9.3): only a row it may see opens.
			if (
				input.section === 'inbox' &&
				path !== '' &&
				deps.store !== undefined &&
				(context.interface === 'agent' || context.actor?.kind === 'agent')
			) {
				const hidden =
					(await canOpenInboxTarget({ store: deps.store, scope, apps: deps.apps }, path, context, {
						requireConfirmation: false,
					})) ??
					// Its person may have left while the row was read (#6171).
					scope.left?.(context);
				if (hidden) return hidden;
			}
			const previous = state.main().section;
			const closed = deps.apps().close();
			if (!closed.success) return closed as CommandResult<never>;
			setMain(deps.viewState, { active: null, section: input.section, path });
			scope.note(context.traceId, { mainChanged: 'push' });
			return success({ section: input.section, previous });
		},
	});

	const appRouteSet = define<typeof routeInput, { path: string }>({
		name: 'app-route-set',
		title: "Set an app's route",
		description: "Set the active app's route, the rest of its URL",
		category: 'app',
		...UNDOABLE,
		input: routeInput,
		jsonSchema: object({ instance: REF_JSON, path: STRING }, ['instance', 'path']),
		async handler(input, context) {
			const { path } = input;
			const refused = routeRefusal(path);
			if (refused) return refused;
			if (state.activeApp() !== input.instance) {
				return kernelFailure(
					'APP_ROUTE_INVALID',
					`'${input.instance}' is not the active app, so it has no route to set`,
					'Open the app with app-open first'
				);
			}
			const previous = state.main().path;
			setMain(deps.viewState, { path });
			// An app's own call replaces the history entry, so a view calling this in a loop cannot flood
			// history; a person's pushes one (6.3).
			const caller = (context as KernelFieldContext).caller;
			scope.note(context.traceId, { mainChanged: caller === undefined ? 'push' : 'replace' });
			return success(
				{ path },
				{ undoCommand: 'app-route-set', undoArgs: { instance: input.instance, path: previous } }
			);
		},
	});

	const workspaceGet = define<typeof emptyInput, WorkspaceV1 | Pick<WorkspaceV1, 'id' | 'name'>>({
		name: 'workspace-get',
		description: "Get the workspace: its id, its name and the deployment's generation",
		category: 'workspace',
		input: emptyInput,
		jsonSchema: EMPTY_INPUT_JSON,
		async handler(_input, context) {
			// Signed out in `provider` mode, only the projection's id and name: `updatedBy` names a person
			// (phase 3 specification, 2.1).
			if (scope.membership.mode === 'provider' && personKey(context.actor) === undefined) {
				return success({ id: workspaceId, name: scope.workspace.name });
			}
			return success(
				(await stores.workspace()) ?? {
					id: workspaceId,
					name: scope.workspace.name,
					generation: deps.generation(),
					trashDays: 30,
					organization: null,
					tenant: null,
					createdAt: 0,
					updatedAt: 0,
					updatedBy: 'local',
				}
			);
		},
	});

	const workspaceAppList = define<typeof emptyInput, { apps: WorkspaceAppV1[] }>({
		name: 'workspace-app-list',
		description: "List the workspace's app records: the deployer's keys, and what a person changed",
		category: 'workspace',
		input: emptyInput,
		jsonSchema: EMPTY_INPUT_JSON,
		async handler(_input, context) {
			noteRead(deps, context, 'workspace-app');
			// Copies: what decides trust is never handed to a caller in this page (#5633).
			return success({
				apps: structuredClone(scope.workspaceApps.all()).sort((a, b) => (a.id < b.id ? -1 : 1)),
			});
		},
	});

	const workspaceAppSet = define<typeof appSetInput, WorkspaceAppV1>({
		name: 'workspace-app-set',
		title: 'Change an app in the workspace',
		description:
			'Enable or disable an app, trust it with agents, or change its order or title; it takes effect at once',
		category: 'workspace',
		...UNDOABLE,
		// Enabling a mounted instance waits for its discovery (4.1).
		executionTime: 'slow',
		input: appSetInput,
		jsonSchema: object(
			{
				instance: REF_JSON,
				enabled: OR_NULL('boolean'),
				trusted: OR_NULL('boolean'),
				order: OR_NULL('number'),
				title: OR_NULL('string'),
			},
			['instance']
		),
		async handler(input, context) {
			// An owner command (7.4, D73's consequence), on the membership read again before it (7.6).
			if (!ownerOf(context)) {
				noteRefused(deps, context, 'membership');
				return kernelFailure(
					'OWNER_REQUIRED',
					"Only an owner can change the workspace's apps",
					ASK_OWNER
				);
			}
			const record = scope.workspaceApps.get(input.instance);
			if (!record) {
				return kernelFailure(
					'APP_NOT_FOUND',
					`No app instance '${input.instance}' is in the workspace`,
					'List the instances with workspace-app-list'
				);
			}
			if (typeof input.trusted === 'boolean' && record.transport === undefined) {
				return kernelFailure(
					'VALIDATION_ERROR',
					`'${input.instance}' runs inside Loam, so there is nothing to trust: only a connected app has this setting`,
					'List the connected apps with app-instance-list'
				);
			}
			const { instance: _instance, ...changes } = input;
			const overrides: Record<string, unknown> = { ...record.overrides };
			// Each changed key's previous value, or `null`, which clears it again.
			const undoArgs: Record<string, unknown> = { instance: input.instance };
			for (const [key, value] of Object.entries(changes)) {
				undoArgs[key] = overrides[key] ?? null;
				if (value === null) delete overrides[key];
				else overrides[key] = value;
			}
			const next: WorkspaceAppV1 = {
				...record,
				overrides,
				updatedAt: now(context),
				updatedBy: personOf(context),
			};
			await stores.putWorkspaceApp(next, (was) => {
				noteWrote(deps, context, 'workspace-app');
				changing(scope, context, was);
			});
			// Trusted or not from now on: its commands open or close to agents before this answers (#5633).
			deps.apps().followTrust?.();
			// Off: a discovery that still runs has no more use, and the change that waits for it answers now (#5933).
			if (overrides.enabled === false) deps.apps().stopRefresh?.(input.instance);
			// Enabled again: a mounted instance left undiscovered while disabled is discovered now (4.1). The
			// change stands whatever discovery answers, and a failed one is the result's warning.
			const found =
				record.overrides.enabled === false && overrides.enabled !== false
					? await deps
							.apps()
							.refreshEnabled?.(input.instance, context.traceId as string, context.actor)
					: undefined;
			return success(structuredClone(next), {
				undoCommand: 'workspace-app-set',
				undoArgs,
				...(found?.error
					? {
							warnings: [
								{
									code: found.error.code,
									message: `Enabled, and its discovery failed: ${found.error.message}`,
								},
							],
						}
					: {}),
			});
		},
	});

	const deploymentApply = define<
		typeof applyInput,
		{ added: number; changed: number; unlisted: number }
	>({
		name: 'workspace-deployment-apply',
		description: "Boot's own: keep a new deployment's entries in the workspace store",
		category: 'workspace',
		mutation: true,
		input: applyInput,
		jsonSchema: object(
			{
				generation: STRING,
				workspace: object({ id: STRING, name: STRING }, ['id', 'name']),
				entries: { type: 'array', items: ENTRY_JSON },
				host: object({ kind: { type: 'string', enum: [...HOST_KINDS] } }, ['kind']),
				hostedRoutingVersion: { type: 'integer', minimum: 1 },
			},
			['generation', 'workspace', 'entries']
		),
		async handler(input, context) {
			if (input.workspace.id !== workspaceId) {
				return failure({
					code: 'SCOPE_WORKSPACE_UNKNOWN',
					message: `This shell serves the workspace '${workspaceId}' alone`,
					suggestion: 'Apply the deployment this page booted with',
				});
			}
			const { recordDeployment } = await import('./deployment-record.js');
			return success(
				await recordDeployment(input, { scope, stores, at: now(context), actor: personOf(context) })
			);
		},
	});

	/**
	 * Boot's own, after the apply (F3): a persisted active app that cannot open in the recorded scope, as a
	 * disabled one or an instance that no longer lists the project, is no app. Journaled, so a replay
	 * reproduces it; run only when there is one, so most boots journal nothing.
	 */
	const appSettle = define<typeof emptyInput, { left: string | null; code: string | null }>({
		name: 'app-settle',
		description: "Boot's own: an active app that cannot open in the recorded scope is none",
		category: 'app',
		mutation: true,
		input: emptyInput,
		jsonSchema: EMPTY_INPUT_JSON,
		async handler() {
			const settled = lateScope.settleActive();
			return success({ left: settled?.left ?? null, code: settled?.code ?? null });
		},
	});

	return [
		scopeSet,
		sectionOpen,
		appRouteSet,
		projectCreate,
		projectList,
		projectGet,
		projectUpdate,
		projectArchive,
		projectRestore,
		workspaceGet,
		workspaceAppList,
		workspaceAppSet,
		deploymentApply,
		appSettle,
	] as unknown as ZodCommandDefinition[];
}
