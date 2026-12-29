/**
 * @fileoverview What an agent outside Loam is shown of the connected apps, what it is kept from, and which project its
 * person may enter, on the desktop's endpoint (phase 6 specification, 10.8; #5633, #5682). Only the dispatcher asks, so
 * it is in the dispatcher's chunk, over the facts `late/` hands it.
 */

import type { CommandError, CommandResult } from '@lushly-dev/afd-core';
import type { AnyZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { CommandOwner } from '../apps-runtime.js';
import type { InboundFactsV1 } from '../commands.js';
import { SCOPE_FIELD } from '../scope/field.js';
import { projectNotFound, sessionActor } from '../scope/middleware.js';
import type { InboundLabelsV1 } from './index.js';

/** A project the person signed in may enter, and that person. */
export interface InboundEntryV1 {
	workspace: string;
	id: string;
	slug: string;
	/** For the person's own list alone: anyone in the project may have written it. */
	name: string;
	person: string | undefined;
}

/** What an agent outside Loam is shown of the connected apps, and what it is kept from (#5633). */
export interface InboundRulesV1 {
	/** `mounted` as Loam's own agent is shown them (phase 5's 4.5), less those it is not. */
	shown(mounted: readonly AnyZodCommandDefinition[]): readonly AnyZodCommandDefinition[];
	/**
	 * Which commands a list asked for by `params` names: not an app's that is disabled in the workspace, refused, or, where
	 * `params` name a scope, unable to open there.
	 */
	lists(params: unknown): (command: string) => boolean;
	/**
	 * The project `ref` names, by id or slug, for the person signed in now, by the decision a scope in `_meta` gets; or
	 * its refusal, the same for a project that does not exist and one they may not enter (#5682).
	 */
	enters(ref: string): CommandResult<InboundEntryV1>;
	/** Who is signed in, and the time, by the kernel's clock. */
	now(): { person: string | undefined; usedAt: number };
	/** The labels of what `tool` answered of the commands themselves, where it holds an app's own words. */
	claims(tool: string, answer: unknown): readonly InboundLabelsV1[];
	/** What an agent is answered for `command`, where only a person may run it (#6402). */
	keeps(command: unknown): CommandError | undefined;
	/** The error `command` answers in place of `data`, where `data` holds a unit (phase 5's 7.3). */
	withholds(command: string, data: unknown): CommandError | undefined;
}

/** The value under `key` of an object, or undefined. */
const under = (value: unknown, key: string): unknown =>
	typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;

/** Whether a mounted command's own description reaches a model, as its server's claim (phase 5's 4.5). */
const vouched = (owner: CommandOwner) => owner.trust !== undefined || owner.labels === 'per-part';

/** The rules over what `late/` knows. */
export const inboundRules = ({
	scope,
	auth,
	clock,
	apps,
	listed,
	refused,
}: InboundFactsV1): InboundRulesV1 => ({
	// Never a server's words as if they were Loam's (phase 5's T12): the deployer's for an app nobody vouches for, and
	// for any other its own, said to be. The app's server still checks the input against the whole of its schema.
	shown(mounted) {
		const own = new Map(mounted.map((command) => [command.name, command]));
		return listed(
			mounted.map(({ name, description, jsonSchema }) => ({
				name,
				description,
				inputSchema: jsonSchema,
			}))
		).map(({ name, description, inputSchema, claim }) => ({
			...(own.get(name) as AnyZodCommandDefinition),
			title: undefined,
			description: claim ? `The app ${claim.source} says: ${description}` : description,
			jsonSchema: { ...inputSchema, type: 'object' },
			parameters: [],
		}));
	},
	lists(params) {
		// In `_meta`, or in the `meta` argument of a client that cannot set it. By the scope the agent named, never what
		// the person has open (phase 2's 9.2), which `available` reads. Unchecked: a scope no call would take can only
		// shorten the list, and the call that names it is refused.
		const at =
			under(under(params, '_meta'), SCOPE_FIELD.meta) ??
			under(under(under(params, 'arguments'), 'meta'), SCOPE_FIELD.meta);
		const named = under(at, 'project') as string | undefined;
		// A project the person may not enter lists as one that does not exist.
		const project =
			named === undefined ||
			scope.allows(sessionActor(auth, clock), { workspace: scope.workspace.id, project: named })
				? named
				: '';
		const hidden = new Set(
			apps
				.summaries()
				.filter(
					(app) =>
						app.state === 'refused' ||
						scope.workspaceApps.get(app.instance)?.overrides.enabled === false ||
						(at !== undefined && !scope.opensIn(app.instance, app.scopeLevels, project))
				)
				.map((app) => app.instance)
		);
		return (command) => !hidden.has(apps.owners.get(command)?.instance ?? '');
	},
	enters(ref) {
		const actor = sessionActor(auth, clock);
		const project = scope.project(ref);
		const workspace = scope.workspace.id;
		return (
			refused(actor) ??
			(project && scope.allows(actor, { workspace, project: project.id })
				? {
						success: true,
						data: {
							workspace,
							id: project.id,
							slug: project.slug,
							name: project.name,
							person: actor?.id,
						},
					}
				: projectNotFound())
		);
	},
	now: () => ({
		person: sessionActor(auth, clock)?.id,
		usedAt: clock?.now() ?? Date.now(),
	}),
	claims(tool, answer) {
		if (tool !== 'afd-detail' && tool !== 'afd-discover') return [];
		const text = JSON.stringify(answer);
		const sources = [...apps.owners].flatMap(([name, owner]) =>
			owner.recorded && vouched(owner) && text.includes(`"name":${JSON.stringify(name)}`)
				? [owner.instance]
				: []
		);
		return sources.length > 0 ? [{ mode: 'per-part', sources }] : [];
	},
	keeps: (command) => apps.owners.get(command as string)?.peopleOnly,
	// A unit goes to a writer that sees nothing else (phase 5's 7.3), which no agent outside Loam is: its own, or that
	// of the task or confirmed call an answer reads back. Its marker is matched as a key, which text cannot spell once
	// it is JSON, and by value, since `copilot/units.ts` is another chunk's.
	withholds: (command, data) =>
		/[{,]"dev\.loam\/unit":/.test(JSON.stringify(data) ?? '')
			? {
					code: 'UNIT_INVALID',
					message: `'${command}' gives each reply only to a writer inside Loam`,
					suggestion: "Ask the person to have Loam's own agent write these replies",
				}
			: undefined,
});
