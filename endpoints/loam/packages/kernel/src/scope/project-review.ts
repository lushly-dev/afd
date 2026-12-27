/**
 * @fileoverview `project-review-get` (#5769): where a project stands, part by part, with its latest documents. Only the
 * definition loads with the kernel: what it reads loads on its first call, from `project-review-rows.ts` (2.4). Exposed to
 * no app, since it names people and documents an app is told nothing of.
 *
 * For room, the definition is in the `late-identity` chunk, so it imports only types of `scope-commands.ts`.
 */

import type { CommandContext } from '@lushly-dev/afd-core';
import { defineCommandWithSchema, type ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import * as z from 'zod/mini';
import type { ProjectWorkDeps } from './project-work.js';

const reviewInput = z.strictObject({
	project: z.string().check(z.minLength(1), z.maxLength(128)),
});

export function createProjectReviewCommand(
	deps: ProjectWorkDeps,
	{ notLoaded }: Pick<typeof import('./scope-commands.js').LIST_KIT, 'notLoaded'>
): ZodCommandDefinition {
	return defineCommandWithSchema<typeof reviewInput, unknown>({
		name: 'project-review-get',
		description:
			'Get where a project stands: each part it is made of, whether it is ready, who last did what in it and when, then its latest documents and the part each is in',
		category: 'project',
		mutation: false,
		executionTime: 'fast',
		input: reviewInput,
		jsonSchema: {
			type: 'object',
			properties: { project: { type: 'string', minLength: 1, maxLength: 128 } },
			required: ['project'],
			additionalProperties: false,
		},
		async handler(input, context: CommandContext) {
			let rows: typeof import('./project-review-rows.js');
			try {
				rows = await import('./project-review-rows.js');
			} catch {
				return notLoaded(context, 'Where the project stands');
			}
			return rows.projectReview(deps, input, context);
		},
	}) as unknown as ZodCommandDefinition;
}
