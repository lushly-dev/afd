/** AFD command definition for `specimen-page-check`. */

import { type CommandResult, success } from '@lushly-dev/afd-core';
import { defineCommand } from '@lushly-dev/afd-server/define';
import { pageCheckRequestSchema, pageCheckResultSchema } from '@lushly-dev/specimen/schema';
import type { PageCheckRequest, PageCheckResult } from '@lushly-dev/specimen/types';
import type { z } from 'zod';

export interface PageCheckBench {
	pageCheck?(request: PageCheckRequest): Promise<PageCheckResult>;
}

type ResultRunner = <T>(
	operation: () => T | Promise<T>,
	output: z.ZodType<T>,
	code: string,
	suggestion: string
) => Promise<CommandResult<T>>;

/** What a caller who reads one sentence should know. */
function reasoningOf({ valid, errors, stories }: PageCheckResult): string {
	const [error] = errors;
	if (error) return `No page to open: ${error.message}`;
	if (!valid) {
		const wrong = stories.filter((story) => !story.valid).length;
		return `${wrong} of ${stories.length} ${wrong === 1 ? 'needs' : 'need'} a fix`;
	}
	if (gaps(stories).length) return 'Nothing wrong was found, but not everything was checked';
	return stories.some(({ accessibility }) => accessibility.undecided.length)
		? 'Nothing wrong was found; look at the accessibility rules left undecided'
		: 'Nothing wrong was found';
}

/** What nothing looked at in pages that would otherwise read as clean. */
const gaps = (stories: PageCheckResult['stories']): string[] =>
	stories
		.filter(({ valid }) => valid)
		.flatMap(({ story, accessibility, notChecked }) =>
			[
				...(accessibility.checked
					? []
					: [`Accessibility was not checked: ${accessibility.reason}`]),
				...notChecked,
			].map((gap) => `${story}: ${gap}`)
		);

export function createPageCheckCommand(bench: PageCheckBench, runResult: ResultRunner) {
	return defineCommand({
		category: 'specimen',
		expose: { mcp: true, cli: true },
		version: '0.1.0',
		name: 'specimen-page-check',
		description:
			'After writing or changing a page, open it once in a browser and get back what is wrong with it: errors, custom elements nothing defines (a misspelt tag or a missing import), the accessibility rules it breaks, what could not be checked, and the path of a screenshot to look at. The page is looked at once, when it settles: wait in a play for what it adds later. Takes one story file inside the project, which need not be in the Specimen configuration; every story it exports is checked. A page with faults succeeds with valid: false. Fix what it names and call it again.',
		mutation: false,
		errors: ['NOT_FOUND', 'BROWSER_UNAVAILABLE', 'HOST_OUTDATED'],
		input: pageCheckRequestSchema,
		output: pageCheckResultSchema,
		handler: async (input) => {
			const run = await runResult(
				() => {
					if (!bench.pageCheck)
						throw Object.assign(new Error('Bench does not implement specimen-page-check.'), {
							code: 'SPECIMEN_UNSUPPORTED',
							suggestion:
								'Use createSpecimenBench from @lushly-dev/specimen or implement pageCheck on the bench adapter.',
						});
					return bench.pageCheck(input);
				},
				pageCheckResultSchema,
				'SPECIMEN_PAGE_CHECK_FAILED',
				'The check itself could not run, so it says nothing about the page. Fix what the message names, then run it again.'
			);
			if (!run.success || !run.data) return run;
			const warnings = gaps(run.data.stories).map((message) => ({
				code: 'NOT_CHECKED',
				message,
				severity: 'caution' as const,
			}));
			return success(run.data, {
				reasoning: reasoningOf(run.data),
				...(warnings.length ? { warnings } : {}),
			});
		},
	});
}
