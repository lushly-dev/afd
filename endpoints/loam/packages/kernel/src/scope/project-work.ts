/**
 * @fileoverview `project-work-list` (#5769): the projects a person or an agent may open, found by any word, customer or
 * person, with who last worked on each, on what and when. Only the definition loads with the kernel: the rows load on its
 * first call, from `project-work-rows.ts` (2.4). Exposed to no app, since it names documents across projects.
 *
 * Loaded in its own chunk during stage B (`late/index.ts`), which hands it what it shares with `project-list`; so it
 * imports only types of `scope-commands.ts` and stays out of `late-settings`.
 */

import type { CommandContext } from '@lushly-dev/afd-core';
import { defineCommandWithSchema, type ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { DataAdapter } from '@lushly-dev/local-db';
import * as z from 'zod/mini';
import type { ProjectSummaryDeps } from './project-summary.js';
import type { ScopeCommandDeps } from './scope-commands.js';

export interface ProjectWorkDeps extends Pick<ProjectSummaryDeps, 'scope' | 'run' | 'apps'> {
	store: DataAdapter;
	recordOrder?: ScopeCommandDeps['recordOrder'];
}

type ListKit = typeof import('./scope-commands.js').LIST_KIT;

const PERSON = 'The id of a person who made or last changed something in it';
const QUERY = "Words that are each in the name, slug, customer, purpose or a person's name";
const SORTS = ['latest', 'name', 'customer'] as const;
const inputOf = (fields: ListKit['LIST_FIELDS']) =>
	z.strictObject({
		...fields,
		query: z.optional(z.string().check(z.maxLength(200))).check(z.describe(QUERY)),
		person: z.optional(z.string().check(z.maxLength(256))).check(z.describe(PERSON)),
		sort: z.optional(z.enum(SORTS)),
	});
type Input = ReturnType<typeof inputOf>;
export type ProjectWorkInput = z.infer<Input>;

export function createProjectWorkCommand(
	deps: ProjectWorkDeps,
	{ LIST_FIELDS, LIST_JSON, notLoaded }: ListKit
): ZodCommandDefinition {
	return defineCommandWithSchema<Input, unknown>({
		name: 'project-work-list',
		description:
			"List or search projects, by a person's name too, with who last changed what in each, the latest first. A call answers 200 at most, fewer when they are long: go on from as many as you hold. The first also names those closed to you",
		category: 'project',
		mutation: false,
		executionTime: 'fast',
		input: inputOf(LIST_FIELDS),
		jsonSchema: {
			type: 'object',
			properties: {
				...LIST_JSON,
				query: { type: 'string', maxLength: 200, description: QUERY },
				person: { type: 'string', maxLength: 256, description: PERSON },
				sort: { type: 'string', enum: [...SORTS] },
			},
			additionalProperties: false,
		},
		async handler(input, context: CommandContext) {
			let rows: typeof import('./project-work-rows.js');
			try {
				rows = await import('./project-work-rows.js');
			} catch {
				return notLoaded(context, 'The work in each project');
			}
			return rows.workList(deps, input, context);
		},
	}) as unknown as ZodCommandDefinition;
}
