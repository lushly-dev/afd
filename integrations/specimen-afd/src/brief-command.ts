/** AFD command definition for `specimen-brief`. */

import type { CommandResult } from '@lushly-dev/afd-core';
import { defineCommand } from '@lushly-dev/afd-server/define';
import { briefRequestSchema, briefResultSchema } from '@lushly-dev/specimen/schema';
import type { BriefRequest, BriefResult } from '@lushly-dev/specimen/types';
import type { z } from 'zod';

export interface BriefBench {
	brief?(request: BriefRequest): Promise<BriefResult>;
}

type ResultRunner = <T>(
	operation: () => T | Promise<T>,
	output: z.ZodType<T>,
	code: string,
	suggestion: string
) => Promise<CommandResult<T>>;

export function createBriefCommand(bench: BriefBench, runResult: ResultRunner) {
	return defineCommand({
		category: 'specimen',
		expose: { mcp: true, cli: true },
		version: '0.1.0',
		name: 'specimen-brief',
		description:
			"Before writing or changing markup with a component library, brief on every component the page uses, in one call: attributes and their values, slots, events, usage and accessibility guidance, an example, and the rules they share, each saying what it rests on. Reads the library's component pack (the project's own, or one a dependency ships) and needs no browser. Pass tags (short names such as button work), a file, or neither to list every component.",
		mutation: false,
		errors: [
			'PACK_NOT_FOUND',
			'PACK_INVALID',
			'FORMAT_UNSUPPORTED',
			'NOT_FOUND',
			'OUTPUT_BUDGET_EXCEEDED',
		],
		input: briefRequestSchema,
		output: briefResultSchema,
		handler: async (input) =>
			runResult(
				() => {
					if (!bench.brief)
						throw Object.assign(new Error('Bench does not implement specimen-brief.'), {
							code: 'SPECIMEN_UNSUPPORTED',
							suggestion:
								'Use createSpecimenBench from @lushly-dev/specimen or implement brief on the bench adapter.',
						});
					return bench.brief(input);
				},
				briefResultSchema,
				'SPECIMEN_BRIEF_FAILED',
				'Name the pack of the library with packs, or read the stories and source of the components instead.'
			),
	});
}
