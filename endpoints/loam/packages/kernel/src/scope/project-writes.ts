/**
 * @fileoverview What `project-create` and `project-update` check and write (phase 2 specification, 4.3; phase 3's 7.3).
 * A chunk of its own, loaded by the first of them.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import { success } from '@lushly-dev/afd-server/define';
import { ICONS_V1 } from '@lushly-dev/loam-manifest';
import type { KernelFieldContext } from '../context-fields.js';
import { kernelFailure } from '../errors.js';
import { noteRefused } from '../record-order.js';
import { personOf } from './access.js';
import { archivedRefusal } from './main-state.js';
import { projectNotFound } from './middleware.js';
import { teamListed } from './owners.js';
import { changedParts, type ProjectPartChangeV1 } from './project-parts.js';
import { PROJECT_TABLE, type ProjectAccessV1, type ProjectV1 } from './records.js';
import {
	ASK_OWNER,
	now,
	PROJECT_SLUG,
	type ScopeCommandDeps,
	slugOf,
	UNAPPLIED,
} from './scope-commands.js';

/**
 * #852's rules (phase 3 specification, 7.3; D87, D110): who may create a project a team instance serves, and who may
 * change a project's members. In a browser they are right answers for honest people, and they bind a team from step
 * 10, when the hosted server's kernel holds `ProjectV1.access` (2.5).
 */
const OWNER_LISTED =
	'Only an owner can create or change the members of a project a team instance serves';
const OWNER_MEMBERS = "Only an owner or the project's creator can change who is in it";
/** Agent ids, and the agent interface's names, that a project's members never hold: persons only (7.3). */
const NOT_A_PERSON = /^(agt_|shell-agent$|signed-out$)/;

/** `prj_` or `prt_`, and ten base-36 characters from the command's random, so a replay reproduces it (4). */
const newId = (kind: 'prj' | 'prt', context: CommandContext): string =>
	`${kind}_${`${(context.random?.next() ?? Math.random()).toString(36).slice(2)}0000000000`.slice(0, 10)}`;

/** The fields a person writes; `null` clears one that may be absent. */
interface ProjectFields {
	name?: string;
	icon?: string;
	access?: ProjectAccessV1;
	customer?: string | null;
	purpose?: string | null;
}

/** The texts a project may go without, and the most characters of each (#5769). */
const TEXTS = { customer: 80, purpose: 280 } as const;
const spaced = (text: string): string => text.trim().replace(/\s+/g, ' ');

/** The texts `fields` names as a record keeps them: `null` for none, since the store merges a row and would keep a field left out. */
function texts(fields: ProjectFields): Pick<ProjectV1, 'customer' | 'purpose'> {
	const kept: Pick<ProjectV1, 'customer' | 'purpose'> = {};
	for (const key of ['customer', 'purpose'] as const) {
		const text = fields[key];
		if (text !== undefined) kept[key] = text === null ? null : spaced(text);
	}
	return kept;
}

/** What the commands share with the scope's others. */
export interface ProjectWritesKit {
	deps: ScopeCommandDeps;
	named(ref: string, context: CommandContext): ProjectV1 | undefined;
	ownerOf(context: CommandContext): boolean;
	writerOf(context: CommandContext): string;
	/** For `putProject`: tells the journal's order of the change, and keeps the project as it was, or that it is `made` (#5933). */
	published(context: CommandContext, made?: string): (was?: ProjectV1) => void;
}

export function projectWrites({ deps, named, ownerOf, writerOf, published }: ProjectWritesKit) {
	const { scope, stores } = deps;
	const workspaceId = scope.workspace.id;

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
		fields: ProjectFields,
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
		for (const key of ['customer', 'purpose'] as const) {
			const text = fields[key];
			if (typeof text !== 'string') continue;
			const { length } = spaced(text);
			if (length > 0 && length <= TEXTS[key]) continue;
			return kernelFailure(
				key === 'customer' ? 'PROJECT_CUSTOMER_INVALID' : 'PROJECT_PURPOSE_INVALID',
				`A project's ${key} is 1 to ${TEXTS[key]} characters`,
				`Give a shorter, nonempty ${key}, or null for none`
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

	return {
		async create(
			input: ProjectFields & { name: string; slug?: string },
			context: CommandContext
		): Promise<CommandResult<ProjectV1>> {
			const slug = input.slug ?? slugOf(input.name);
			const listed = listedSlug(slug);
			const agent = agentRefusal(context, listed || input.access !== undefined);
			if (agent) return agent;
			if (listed && !ownerOf(context)) {
				noteRefused(deps, context, 'membership');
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
			const holds = (project: ProjectV1): boolean => project.slug === slug;
			const held = slug === 'all' || scope.projects.all().some(holds);
			if (held || (await deps.store?.list<ProjectV1>(PROJECT_TABLE))?.data.some(holds)) {
				// Taken in another window since this page read them, which a replay of this one's calls cannot know.
				if (!held) (context as KernelFieldContext).replay = 'recorded';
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
				id: newId('prj', context),
				workspace: workspaceId,
				slug,
				name: input.name,
				icon: input.icon ?? 'system/folder',
				...texts(input),
				status: 'active',
				access: input.access ?? { mode: 'workspace' },
				memberEpoch: 0,
				createdAt: at,
				updatedAt: at,
				createdBy: actor,
				updatedBy: actor,
			};
			await stores.putProject(project, published(context, project.id));
			return success(project, {
				undoCommand: 'project-archive',
				undoArgs: { project: project.id },
			});
		},

		async update(
			input: ProjectFields & { project: string; parts?: ProjectPartChangeV1[] },
			context: CommandContext
		): Promise<CommandResult<ProjectV1>> {
			const agent = agentRefusal(context, input.access !== undefined);
			if (agent) return agent;
			const owner = ownerOf(context);
			// An owner may add themselves to any project, a restricted one they cannot see included (D96).
			const exempt = input.access !== undefined && exemptOwner(context);
			const cached =
				named(input.project, context) ?? (exempt ? scope.project(input.project) : undefined);
			if (!cached) return projectNotFound();
			// inTurn holds the write gate. A gated read here would wait on this very write.
			const project = deps.store
				? await deps.store.get<ProjectV1>(PROJECT_TABLE, cached.id)
				: cached;
			if (
				!project ||
				project.workspace !== workspaceId ||
				(!exempt &&
					!scope.allows(context.actor, { workspace: workspaceId, project: cached.id }, project))
			) {
				(context as KernelFieldContext).replay = 'recorded';
				return projectNotFound();
			}
			// An archive in another window is absent from this journal. Deliberate edits to the
			// name or members of a known archive retain their existing rules.
			if (project.status === 'archived' && cached.status !== 'archived') {
				(context as KernelFieldContext).replay = 'recorded';
				return archivedRefusal(project);
			}
			let selfExempt = false;
			const repeated = duplicateRefusal(input.access);
			if (repeated) return repeated;
			if (input.access !== undefined && !owner) {
				if (listedSlug(project.slug)) {
					noteRefused(deps, context, 'membership');
					return kernelFailure('OWNER_REQUIRED', OWNER_LISTED, ASK_OWNER);
				}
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
					noteRefused(deps, context, 'membership');
					return kernelFailure('OWNER_REQUIRED', OWNER_MEMBERS, ASK_OWNER);
				}
				selfExempt = leavesOnly;
			}
			const refused = checkFields(input, context, selfExempt);
			if (refused) return refused;
			const { project: _ref, parts: asked, ...given } = input;
			// Its parts are its work, which an archived project keeps as it is; its name and its people are not.
			if (asked && project.status === 'archived') return archivedRefusal(project);
			const made = asked
				? changedParts(project.parts ?? [], { ...input, parts: asked }, () => newId('prt', context))
				: undefined;
			if (made && 'success' in made) return made;
			const changes = { ...given, ...texts(input), ...(made ? { parts: made.parts } : {}) };
			// A field given as undefined is one not given, as in the store.
			for (const key of Object.keys(changes) as Array<keyof typeof changes>)
				if (changes[key] === undefined) delete changes[key];
			const next: ProjectV1 = {
				...project,
				...changes,
				...(changes.access !== undefined ? { memberEpoch: project.memberEpoch + 1 } : {}),
				updatedAt: now(context),
				updatedBy: writerOf(context),
			};
			await stores.putProject(next, published(context));
			const some = (count = 0) => (count === 1 ? 'A part' : `${count} parts`);
			const missing = [
				...(made?.gone
					? [
							`${some(made.gone)} had been taken out meanwhile, so nothing of ${made.gone === 1 ? 'it' : 'them'} changed`,
						]
					: []),
				...(made?.unplaced
					? [
							`${some(made.unplaced)} could not go after one that is not there: one the project had stays where it was, and a new one is last`,
						]
					: []),
			].map((message) => ({
				code: 'PROJECT_PART_NOT_FOUND',
				message,
				severity: 'info' as const,
			}));
			const undoArgs: Record<string, unknown> = { project: project.id };
			for (const key of Object.keys(changes) as Array<keyof typeof changes>) {
				undoArgs[key] = key === 'parts' ? made?.undo : (project[key] ?? null);
			}
			return success(next, {
				undoCommand: 'project-update',
				undoArgs,
				...(missing.length > 0 ? { warnings: missing } : {}),
			});
		},
	};
}
