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
import { ICONS_V1 } from '@lushly-dev/loam-manifest';
import type { DataAdapter } from '@lushly-dev/local-db';
import * as z from 'zod/mini';
import type { AppsRuntime } from '../apps-runtime.js';
import { EMPTY_INPUT_JSON, emptyInput } from '../boot-commands.js';
import type { KernelFieldContext } from '../context-fields.js';
import { kernelFailure } from '../errors.js';
import type { ShellState } from '../shell-state.js';
import { personKey, personOf } from './access.js';
import { canOpenInboxTarget } from './inbox-target.js';
import { canOpen, setMain } from './main-state.js';
import { type LateScope, projectNotFound } from './middleware.js';
import { isOwner, teamListed } from './owners.js';
import type {
	ProjectAccessV1,
	ProjectV1,
	ScopeV1,
	WorkspaceAppV1,
	WorkspaceV1,
} from './records.js';
import type { ScopeRuntime } from './runtime.js';
import type { ShellStores } from './stores.js';

/**
 * #852's rules (phase 3 specification, 7.3; D87, D110): who may create a project a team instance serves, and who may
 * change a project's members. In a browser they are right answers for honest people, and they bind a team from step
 * 10, when the hosted server's kernel holds `ProjectV1.access` (2.5).
 */
const OWNER_LISTED =
	'Only an owner can create or change the members of a project a team instance serves';
const OWNER_MEMBERS = "Only an owner or the project's creator can change who is in it";
const ASK_OWNER = 'Ask an owner of the workspace';
/** Agent ids, and the agent interface's names, that a project's members never hold: persons only (7.3). */
const NOT_A_PERSON = /^(agt_|shell-agent$|signed-out$)/;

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

/** A project as an app sees it: no members, and no one who wrote it (5). */
export function forApp(project: ProjectV1) {
	const { access: _a, memberEpoch: _m, createdBy: _c, updatedBy: _u, ...shown } = project;
	return shown;
}

const now = (context: CommandContext): number => context.clock?.now() ?? Date.now();

/** `prj_` and ten base-36 characters from the command's random, so a replay reproduces it (4). */
const projectId = (context: CommandContext): string =>
	`prj_${`${(context.random?.next() ?? Math.random()).toString(36).slice(2)}0000000000`.slice(0, 10)}`;

/** A slug from a name: lower-cased, runs of anything else as `-`, trimmed (4.3). */
export const slugOf = (name: string): string =>
	name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');

const ref = z.string().check(z.minLength(1), z.maxLength(128));
const REF_JSON: JsonSchema = { type: 'string', minLength: 1, maxLength: 128 };
const projectInput = z.strictObject({ project: ref });
const PROJECT_INPUT_JSON: JsonSchema = {
	type: 'object',
	properties: { project: REF_JSON },
	required: ['project'],
	additionalProperties: false,
};
const access = z.union([
	z.strictObject({ mode: z.literal('workspace') }),
	z.strictObject({ mode: z.literal('restricted'), members: z.array(z.string()) }),
]);
const ACCESS_JSON = {
	anyOf: [
		{
			type: 'object',
			properties: { mode: { type: 'string', const: 'workspace' } },
			required: ['mode'],
			additionalProperties: false,
		},
		{
			type: 'object',
			properties: {
				mode: { type: 'string', const: 'restricted' },
				members: { type: 'array', items: { type: 'string' } },
			},
			required: ['mode', 'members'],
			additionalProperties: false,
		},
	],
} as unknown as JsonSchema;
const createInput = z.strictObject({
	name: z.string(),
	slug: z.optional(z.string()),
	icon: z.optional(z.string()),
	access: z.optional(access),
});
const updateInput = z.strictObject({
	project: ref,
	name: z.optional(z.string()),
	icon: z.optional(z.string()),
	access: z.optional(access),
});
const listInput = z.strictObject({
	status: z.optional(z.enum(['active', 'archived', 'all'])),
	limit: z.optional(z.number().check(z.int(), z.minimum(1), z.maximum(200))),
	offset: z.optional(z.number().check(z.int(), z.minimum(0))),
});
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
const OR_NULL = (type: string): JsonSchema => ({ type: [type, 'null'] }) as unknown as JsonSchema;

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
const ENTRY_JSON: JsonSchema = {
	type: 'object',
	properties: {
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
	required: ['instance', 'app', 'package'],
	additionalProperties: false,
};

/** Keys of a projection entry `workspace-app` keeps; never a location, a credential or a command (D63). */
const KEPT = [
	'app',
	'package',
	'config',
	'prefix',
	'audience',
	'transport',
	'route',
	'projects',
	'space',
	'labels',
	'approvals',
	'views',
	'tasks',
	'trusted',
	'caller_identity',
	'workspace_folder',
	'expose',
	'commands',
	'order',
	'title',
] as const;

/** The overrides without an owner's yes to trusting the app; their no stays (#5633). */
function untrusted(overrides: WorkspaceAppV1['overrides']): WorkspaceAppV1['overrides'] {
	const { trusted, ...rest } = overrides;
	return trusted === false ? overrides : rest;
}

export function createScopeCommands(deps: ScopeCommandDeps): ZodCommandDefinition[] {
	const { scope, state, stores, lateScope } = deps;
	const workspaceId = scope.workspace.id;

	/** The project `ref` names, if the call's actor may enter it; else undefined, missing or refused alike. */
	const named = (ref: string, context: CommandContext): ProjectV1 | undefined => {
		const project = scope.project(ref);
		return project && scope.allows(context.actor, { workspace: workspaceId, project: project.id })
			? project
			: undefined;
	};
	const shown = (project: ProjectV1, context: CommandContext) =>
		(context as KernelFieldContext).caller === undefined ? project : forApp(project);

	/** Who wrote a project or workspace record (phase 5, 10.1.5 Obligation 4): `agent:<id>` for an agent, else the person. */
	const writerOf = (context: CommandContext): string =>
		context.actor?.kind === 'agent' ? `agent:${context.actor.id}` : personOf(context);

	/**
	 * The workspace row, created from the projection's values when no deployment wrote it yet (4.1). Its
	 * generation is the projection's only when stage B applied it, or it was empty: otherwise a row that
	 * claimed it would keep every later stage B from applying it.
	 */
	async function ensureWorkspace(context: CommandContext): Promise<void> {
		if (await stores.workspace()) return;
		const at = now(context);
		await stores.putWorkspace({
			id: workspaceId,
			name: scope.workspace.name,
			generation: deps.applied() ? deps.generation() : UNAPPLIED,
			trashDays: 30,
			organization: null,
			tenant: null,
			createdAt: at,
			updatedAt: at,
			updatedBy: writerOf(context),
		});
	}

	/** Whether `slug` is one a `workspace-app` record still listed names in `projects` (7.3). */
	const listedSlug = (slug: string): boolean => teamListed(scope.workspaceApps.all(), slug);
	// On the call's membership: on the server, its principal's alone (9.5).
	const ownerOf = (context: CommandContext): boolean =>
		isOwner(scope.membershipOf(context), personKey(context.actor));
	/**
	 * An owner's exemptions from the members rules (D96): leaving themselves out of a restricted project, and finding
	 * one they cannot see to add themselves. `provider` mode's: in `local` mode every actor is an owner, and phase 2's
	 * rules stand unchanged (2.1, E12).
	 */
	const exemptOwner = (context: CommandContext): boolean =>
		scope.membershipOf(context).mode === 'provider' && ownerOf(context);
	/**
	 * An agent's `project-create` of a listed slug, and any agent's `project-create` or `project-update` whose input has
	 * `access`, is `HUMAN_REQUIRED` (3.4's fifth row): no agent changes who is in a project, however Q2 was answered.
	 */
	const agentRefusal = (
		context: CommandContext,
		asks: boolean
	): CommandResult<never> | undefined =>
		asks && context.actor?.kind === 'agent'
			? kernelFailure(
					'HUMAN_REQUIRED',
					'An agent cannot choose who is in a project, or create one a team instance serves',
					'A person must do this in the shell'
				)
			: undefined;

	/**
	 * A member list that names someone twice (the review of step 4's B1): refused for every caller, so no rule that reads
	 * the list, D110's "remove only yourself" above all, is decided on a count.
	 */
	const duplicateRefusal = (
		asked: ProjectAccessV1 | undefined
	): CommandResult<never> | undefined =>
		asked?.mode === 'restricted' && new Set(asked.members).size !== asked.members.length
			? kernelFailure(
					'VALIDATION_ERROR',
					"A project's members name each person once",
					'List each member once, with no repeated id'
				)
			: undefined;

	/** Name, icon and access, each checked; a refusal, or undefined. */
	function checkFields(
		fields: { name?: string; icon?: string; access?: ProjectAccessV1 },
		context: CommandContext,
		selfExempt = false
	): CommandResult<never> | undefined {
		const { name, icon, access: asked } = fields;
		const repeated = duplicateRefusal(asked);
		if (repeated) return repeated;
		if (name !== undefined && (name.trim() === '' || name.length > 80)) {
			return kernelFailure(
				'PROJECT_NAME_INVALID',
				'A project name is 1 to 80 characters',
				'Give the project a shorter, nonempty name'
			);
		}
		if (icon !== undefined && !ICONS_V1.includes(icon)) {
			return kernelFailure(
				'VALIDATION_ERROR',
				`'${icon.slice(0, 64)}' is not an icon the shell has`,
				'Use one of ICONS_V1, such as system/folder'
			);
		}
		if (asked?.mode === 'restricted' && asked.members.some((member) => NOT_A_PERSON.test(member))) {
			return kernelFailure(
				'PROJECT_MEMBER_NOT_PERSON',
				"A project's members are people: an agent member enters through its own access",
				'List person ids in members; give an agent member access to the project with agent-member-update'
			);
		}
		// An owner may leave themselves out, since an owner can always enter (D96); a member removing only themselves
		// may too (D110).
		if (
			asked?.mode === 'restricted' &&
			!selfExempt &&
			!exemptOwner(context) &&
			!asked.members.includes(personOf(context))
		) {
			return kernelFailure(
				'PROJECT_MEMBER_SELF_REQUIRED',
				'A restricted project must list you among its members',
				'Add yourself to members, or keep the workspace access: nobody could change it afterwards'
			);
		}
		return undefined;
	}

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
		await stores.putProject(next, () =>
			deps.recordOrder?.(context.traceId, 'record:project')?.wrote()
		);
		return next;
	};

	const projectCreate = defineCommandWithSchema<typeof createInput, ProjectV1>({
		name: 'project-create',
		title: 'Create a project',
		description: 'Create a project in the workspace, with a slug for its URL',
		category: 'project',
		mutation: true,
		undoable: true,
		executionTime: 'instant',
		input: createInput,
		jsonSchema: {
			type: 'object',
			properties: { name: STRING, slug: STRING, icon: STRING, access: ACCESS_JSON },
			required: ['name'],
			additionalProperties: false,
		},
		async handler(input, context) {
			const slug = input.slug ?? slugOf(input.name);
			const listed = listedSlug(slug);
			const agent = agentRefusal(context, listed || input.access !== undefined);
			if (agent) return agent;
			if (listed && !ownerOf(context)) {
				return kernelFailure('OWNER_REQUIRED', OWNER_LISTED, ASK_OWNER);
			}
			const refused = checkFields(input, context);
			if (refused) return refused;
			if (!PROJECT_SLUG.test(slug)) {
				return kernelFailure(
					'PROJECT_SLUG_INVALID',
					`'${slug.slice(0, 64)}' is not a project slug`,
					'Use 1 to 63 lower-case letters, digits and inner hyphens, other than all'
				);
			}
			// One answer for a slug any project holds, visible or restricted, and a reserved one (7.3): a non-member
			// learns only that the slug is held, never by what (accepted by the coordinator).
			if (slug === 'all' || scope.projects.all().some((project) => project.slug === slug)) {
				return kernelFailure(
					'PROJECT_SLUG_UNAVAILABLE',
					"That slug can't be used. Choose another",
					'Choose another slug; a slug cannot change once created'
				);
			}
			await ensureWorkspace(context);
			const at = now(context);
			const actor = writerOf(context);
			const project: ProjectV1 = {
				id: projectId(context),
				workspace: workspaceId,
				slug,
				name: input.name,
				icon: input.icon ?? 'system/folder',
				status: 'active',
				access: input.access ?? { mode: 'workspace' },
				memberEpoch: 0,
				createdAt: at,
				updatedAt: at,
				createdBy: actor,
				updatedBy: actor,
			};
			await stores.putProject(project, () =>
				deps.recordOrder?.(context.traceId, 'record:project')?.wrote()
			);
			return success(project, {
				undoCommand: 'project-archive',
				undoArgs: { project: project.id },
			});
		},
	});

	const projectList = defineCommandWithSchema<
		typeof listInput,
		{ projects: unknown[]; total: number }
	>({
		name: 'project-list',
		description: 'List the projects you can open, active by default',
		category: 'project',
		mutation: false,
		executionTime: 'instant',
		input: listInput,
		jsonSchema: {
			type: 'object',
			properties: {
				status: { type: 'string', enum: ['active', 'archived', 'all'] },
				limit: { type: 'integer', minimum: 1, maximum: 200 },
				offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
			},
			additionalProperties: false,
		},
		async handler(input, context) {
			deps.recordOrder?.(context.traceId, 'record:project')?.read();
			const status = input.status ?? 'active';
			const rows = scope.projects
				.all()
				.filter(
					(project) => (status === 'all' || project.status === status) && named(project.id, context)
				)
				.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
			const offset = input.offset ?? 0;
			return success({
				projects: rows
					.slice(offset, offset + (input.limit ?? rows.length))
					.map((project) => shown(project, context)),
				total: rows.length,
			});
		},
	});

	const projectGet = defineCommandWithSchema<typeof projectInput, unknown>({
		name: 'project-get',
		description: 'Get one project by its id or slug',
		category: 'project',
		mutation: false,
		executionTime: 'instant',
		input: projectInput,
		jsonSchema: PROJECT_INPUT_JSON,
		async handler(input, context) {
			deps.recordOrder?.(context.traceId, 'record:project')?.read();
			const project = named(input.project, context);
			return project ? success(shown(project, context)) : projectNotFound();
		},
	});

	const projectUpdate = defineCommandWithSchema<typeof updateInput, ProjectV1>({
		name: 'project-update',
		title: 'Rename a project',
		description: "Change a project's name, icon or access; its slug, and so its URL, stay",
		category: 'project',
		mutation: true,
		undoable: true,
		executionTime: 'instant',
		input: updateInput,
		jsonSchema: {
			type: 'object',
			properties: { project: REF_JSON, name: STRING, icon: STRING, access: ACCESS_JSON },
			required: ['project'],
			additionalProperties: false,
		},
		async handler(input, context) {
			const agent = agentRefusal(context, input.access !== undefined);
			if (agent) return agent;
			const owner = ownerOf(context);
			// An owner may add themselves to any project, a restricted one they cannot see included (D96).
			const project =
				named(input.project, context) ??
				(exemptOwner(context) && input.access !== undefined
					? scope.project(input.project)
					: undefined);
			if (!project) return projectNotFound();
			let selfExempt = false;
			const repeated = duplicateRefusal(input.access);
			if (repeated) return repeated;
			if (input.access !== undefined && !owner) {
				if (listedSlug(project.slug))
					return kernelFailure('OWNER_REQUIRED', OWNER_LISTED, ASK_OWNER);
				// D110: the project's creator; any other member may only remove themselves.
				const person = personOf(context);
				const held = project.access.mode === 'restricted' ? project.access.members : [];
				const asked = input.access;
				// As sets: what was held, less the caller, is exactly what is asked (B1).
				const kept = new Set(held.filter((member) => member !== person));
				const wanted = new Set(asked.mode === 'restricted' ? asked.members : []);
				const leavesOnly =
					project.access.mode === 'restricted' &&
					asked.mode === 'restricted' &&
					held.includes(person) &&
					!wanted.has(person) &&
					wanted.size === kept.size &&
					[...wanted].every((member) => kept.has(member));
				if (project.createdBy !== person && !leavesOnly) {
					return kernelFailure('OWNER_REQUIRED', OWNER_MEMBERS, ASK_OWNER);
				}
				selfExempt = leavesOnly;
			}
			const refused = checkFields(input, context, selfExempt);
			if (refused) return refused;
			const { project: _ref, ...changes } = input;
			const next: ProjectV1 = {
				...project,
				...changes,
				...(changes.access !== undefined ? { memberEpoch: project.memberEpoch + 1 } : {}),
				updatedAt: now(context),
				updatedBy: writerOf(context),
			};
			await stores.putProject(next, () =>
				deps.recordOrder?.(context.traceId, 'record:project')?.wrote()
			);
			const undoArgs: Record<string, unknown> = { project: project.id };
			for (const key of Object.keys(changes) as Array<keyof typeof changes>) {
				undoArgs[key] = project[key];
			}
			return success(next, { undoCommand: 'project-update', undoArgs });
		},
	});

	const projectArchive = defineCommandWithSchema<
		typeof projectInput,
		{ project: ProjectV1; scope: ScopeV1 }
	>({
		name: 'project-archive',
		title: 'Archive a project',
		description: 'Archive a project: it leaves the switcher and refuses changes; reads stay',
		category: 'project',
		mutation: true,
		undoable: true,
		executionTime: 'instant',
		input: projectInput,
		jsonSchema: PROJECT_INPUT_JSON,
		async handler(input, context) {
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
		},
	});

	const projectRestore = defineCommandWithSchema<typeof projectInput, { project: ProjectV1 }>({
		name: 'project-restore',
		title: 'Restore a project',
		description: 'Restore an archived project, so it can change again',
		category: 'project',
		mutation: true,
		undoable: true,
		executionTime: 'instant',
		input: projectInput,
		jsonSchema: PROJECT_INPUT_JSON,
		async handler(input, context) {
			const project = named(input.project, context);
			if (!project) return projectNotFound();
			return success(
				{ project: await setStatus(project, 'active', context) },
				{ undoCommand: 'project-archive', undoArgs: { project: project.id } }
			);
		},
	});

	const scopeSet = defineCommandWithSchema<
		typeof scopeSetInput,
		{ scope: ScopeV1; previous: string | null; active: string | null; app: 'kept' | 'left' }
	>({
		name: 'scope-set',
		title: 'Switch project',
		description: 'Change the active project, or leave projects with null',
		category: 'scope',
		mutation: true,
		undoable: true,
		executionTime: 'instant',
		input: scopeSetInput,
		jsonSchema: {
			type: 'object',
			properties: {
				project: { anyOf: [REF_JSON, { type: 'null' }] } as JsonSchema,
				app: { anyOf: [REF_JSON, { type: 'null' }] } as JsonSchema,
			},
			required: ['project'],
			additionalProperties: false,
		},
		async handler(input, context) {
			let to: ScopeV1 = { workspace: workspaceId };
			if (input.project !== null) {
				const project = named(input.project, context);
				if (!project) return projectNotFound();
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
			if (cannot) return cannot;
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

	const sectionOpen = defineCommandWithSchema<
		typeof sectionInput,
		{ section: string; previous: string | null }
	>({
		name: 'section-open',
		title: 'Open a section',
		description:
			'Show the projects, documents, account, settings, inbox or builder section in main; the active app closes. For settings, target names a section or a key: loam.appearance.theme; for the inbox, path names a notice; for the builder, an artifact',
		category: 'section',
		mutation: true,
		executionTime: 'instant',
		input: sectionInput,
		jsonSchema: {
			type: 'object',
			properties: {
				section: {
					type: 'string',
					enum: ['projects', 'documents', 'account', 'settings', 'inbox', 'builder'],
				},
				path: STRING,
				target: { type: 'string', minLength: 1, maxLength: 256 },
			},
			required: ['section'],
			additionalProperties: false,
		},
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
				const hidden = await canOpenInboxTarget(
					{ store: deps.store, scope, apps: deps.apps },
					path,
					context,
					{ requireConfirmation: false }
				);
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

	const appRouteSet = defineCommandWithSchema<typeof routeInput, { path: string }>({
		name: 'app-route-set',
		title: "Set an app's route",
		description: "Set the active app's route, the rest of its URL",
		category: 'app',
		mutation: true,
		undoable: true,
		executionTime: 'instant',
		input: routeInput,
		jsonSchema: {
			type: 'object',
			properties: { instance: REF_JSON, path: STRING },
			required: ['instance', 'path'],
			additionalProperties: false,
		},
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

	const workspaceGet = defineCommandWithSchema<
		typeof emptyInput,
		WorkspaceV1 | Pick<WorkspaceV1, 'id' | 'name'>
	>({
		name: 'workspace-get',
		description: "Get the workspace: its id, its name and the deployment's generation",
		category: 'workspace',
		mutation: false,
		executionTime: 'instant',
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

	const workspaceAppList = defineCommandWithSchema<typeof emptyInput, { apps: WorkspaceAppV1[] }>({
		name: 'workspace-app-list',
		description: "List the workspace's app records: the deployer's keys, and what a person changed",
		category: 'workspace',
		mutation: false,
		executionTime: 'instant',
		input: emptyInput,
		jsonSchema: EMPTY_INPUT_JSON,
		async handler() {
			// Copies: what decides trust is never handed to a caller in this page (#5633).
			return success({
				apps: structuredClone(scope.workspaceApps.all()).sort((a, b) => (a.id < b.id ? -1 : 1)),
			});
		},
	});

	const workspaceAppSet = defineCommandWithSchema<typeof appSetInput, WorkspaceAppV1>({
		name: 'workspace-app-set',
		title: 'Change an app in the workspace',
		description:
			'Enable or disable an app, trust it with agents, or change its order or title; it takes effect at once',
		category: 'workspace',
		mutation: true,
		undoable: true,
		// Enabling a mounted instance waits for its discovery (4.1).
		executionTime: 'slow',
		input: appSetInput,
		jsonSchema: {
			type: 'object',
			properties: {
				instance: REF_JSON,
				enabled: OR_NULL('boolean'),
				trusted: OR_NULL('boolean'),
				order: OR_NULL('number'),
				title: OR_NULL('string'),
			},
			required: ['instance'],
			additionalProperties: false,
		},
		async handler(input, context) {
			// An owner command (7.4, D73's consequence), on the membership read again before it (7.6).
			if (!ownerOf(context)) {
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
			await stores.putWorkspaceApp(next);
			// Trusted or not from now on: its commands open or close to agents before this answers (#5633).
			deps.apps().followTrust?.();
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

	const deploymentApply = defineCommandWithSchema<
		typeof applyInput,
		{ added: number; changed: number; unlisted: number }
	>({
		name: 'workspace-deployment-apply',
		description: "Boot's own: keep a new deployment's entries in the workspace store",
		category: 'workspace',
		mutation: true,
		executionTime: 'instant',
		input: applyInput,
		jsonSchema: {
			type: 'object',
			properties: {
				generation: STRING,
				workspace: {
					type: 'object',
					properties: { id: STRING, name: STRING },
					required: ['id', 'name'],
					additionalProperties: false,
				},
				entries: { type: 'array', items: ENTRY_JSON },
				host: {
					type: 'object',
					properties: { kind: { type: 'string', enum: [...HOST_KINDS] } },
					required: ['kind'],
					additionalProperties: false,
				},
				hostedRoutingVersion: { type: 'integer', minimum: 1 },
			},
			required: ['generation', 'workspace', 'entries'],
			additionalProperties: false,
		},
		async handler(input, context) {
			if (input.workspace.id !== workspaceId) {
				return failure({
					code: 'SCOPE_WORKSPACE_UNKNOWN',
					message: `This shell serves the workspace '${workspaceId}' alone`,
					suggestion: 'Apply the deployment this page booted with',
				});
			}
			const at = now(context);
			const actor = personOf(context);
			const counts = { added: 0, changed: 0, unlisted: 0 };
			const listed = new Set<string>();
			for (const item of input.entries) {
				listed.add(item.instance);
				const held = scope.workspaceApps.get(item.instance);
				const kept = Object.fromEntries(
					KEPT.flatMap((key) => (item[key] === undefined ? [] : [[key, item[key]]]))
				);
				const record = {
					...kept,
					id: item.instance,
					workspace: workspaceId,
					// An owner's yes was for the server it named then, never for another under the same id (#5633).
					overrides:
						held &&
						!(['app', 'transport', 'route'] as const).every((key) => item[key] === held[key])
							? untrusted(held.overrides)
							: (held?.overrides ?? {}),
					listed: input.generation,
					updatedAt: at,
					updatedBy: actor,
				} as WorkspaceAppV1;
				// Changed when a deployer's key did, compared as JSON, so reordered keys count; and when a
				// record the projection had stopped listing is listed again.
				if (!held) counts.added++;
				else if (
					held.listed === null ||
					JSON.stringify(kept) !==
						JSON.stringify(
							Object.fromEntries(
								KEPT.flatMap((key) => (held[key] === undefined ? [] : [[key, held[key]]]))
							)
						)
				) {
					counts.changed++;
				}
				await stores.putWorkspaceApp(record);
			}
			for (const held of scope.workspaceApps.all()) {
				// Kept, so its table and its documents survive a deployment that drops and restores it (4.1).
				if (listed.has(held.id) || held.listed === null) continue;
				counts.unlisted++;
				await stores.putWorkspaceApp({
					...held,
					overrides: untrusted(held.overrides),
					listed: null,
					updatedAt: at,
					updatedBy: actor,
				});
			}
			const row = await stores.workspace();
			await stores.putWorkspace({
				id: workspaceId,
				name: input.workspace.name,
				generation: input.generation,
				trashDays: row?.trashDays ?? 30,
				organization: null,
				tenant: null,
				createdAt: row?.createdAt ?? at,
				updatedAt: at,
				updatedBy: actor,
			});
			return success(counts);
		},
	});

	/**
	 * Boot's own, after the apply (F3): a persisted active app that cannot open in the recorded scope, as a
	 * disabled one or an instance that no longer lists the project, is no app. Journaled, so a replay
	 * reproduces it; run only when there is one, so most boots journal nothing.
	 */
	const appSettle = defineCommandWithSchema<
		typeof emptyInput,
		{ left: string | null; code: string | null }
	>({
		name: 'app-settle',
		description: "Boot's own: an active app that cannot open in the recorded scope is none",
		category: 'app',
		mutation: true,
		executionTime: 'instant',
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
