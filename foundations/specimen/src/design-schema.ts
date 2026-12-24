import { z } from 'zod';

export const approvalStatusSchema = z.enum(['proposed', 'approved', 'deprecated']);

export const unmeasuredEntrySchema = z.strictObject({
	area: z.string().min(1),
	reason: z.string().min(1),
	addToMeasure: z.string().min(1),
});

export const designStatesRequestSchema = z.strictObject({
	commands: z.array(z.string().min(1)).optional().describe('The commands a screen uses.'),
	scenario: z.string().min(1).optional().describe('Or a job scenario file whose commands to read.'),
	consumer: z
		.string()
		.min(1)
		.optional()
		.describe(
			'The Umbel consumer to name in the next steps. Default: the one the commandManifest file names.'
		),
	includeProposed: z
		.boolean()
		.optional()
		.describe('Also match patterns not yet approved. Default false.'),
	limit: z.number().int().min(1).max(500).optional().describe('States per page. Default: all.'),
	after: z.string().min(1).optional().describe("Start after this cursor: a previous page's next."),
});

export const designStateEntrySchema = z.strictObject({
	id: z.string().min(1),
	command: z.string().min(1),
	trigger: z.string().min(1),
	pattern: z.string().min(1),
	source: z.enum(['default', 'copied', 'replaced', 'product']),
	approvalStatus: approvalStatusSchema,
	setup: z.string().min(1),
});

export const designStatesResultSchema = z.strictObject({
	defaultsVersion: z.string().min(1),
	states: z.array(designStateEntrySchema),
	next: z.string().min(1).optional(),
	nextSteps: z.array(z.string().min(1)),
	unmeasured: z.array(unmeasuredEntrySchema),
});
