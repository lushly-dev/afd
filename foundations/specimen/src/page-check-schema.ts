/** Zod schemas for `specimen-page-check`: one draft page, opened once. */

import { z } from 'zod';
import { requestContextSchema } from './context-schema.js';

export const pageCheckRequestSchema = z.strictObject({
	file: z
		.string()
		.min(1)
		.describe(
			'The page to open: a story file inside the project, relative to its root. It need not be in the Specimen configuration. Every story it exports is checked.'
		),
	context: requestContextSchema
		.optional()
		.describe(
			"The viewport, theme or locale to open it in. The project's preview applies the theme."
		),
	timeoutMs: z
		.number()
		.int()
		.min(1)
		.max(60_000)
		.optional()
		.describe("Milliseconds each page may take. The project's story deadline when absent."),
});

const pageCheckErrorSchema = z.strictObject({
	kind: z.enum(['file', 'render', 'play', 'page', 'console', 'accessibility']),
	message: z.string(),
	suggestion: z.string().optional(),
});

const pageCheckRuleSchema = z.strictObject({
	rule: z.string(),
	impact: z.string().nullable(),
	help: z.string(),
	targets: z.array(z.string()),
	more: z.number().int().min(1).optional(),
	detail: z.string().optional(),
});

export const pageCheckResultSchema = z.strictObject({
	file: z.string(),
	valid: z.boolean(),
	errors: z.array(pageCheckErrorSchema),
	stories: z.array(
		z.strictObject({
			story: z.string(),
			id: z.string(),
			valid: z.boolean(),
			errors: z.array(pageCheckErrorSchema),
			moreErrors: z.number().int().min(1).optional(),
			undefinedElements: z.array(z.string()),
			notChecked: z.array(z.string()),
			accessibility: z.strictObject({
				checked: z.boolean(),
				reason: z.string().optional(),
				violations: z.array(pageCheckRuleSchema),
				undecided: z.array(pageCheckRuleSchema),
			}),
			screenshot: z.string().nullable(),
		})
	),
});
