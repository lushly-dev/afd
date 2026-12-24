/** Zod schemas for `specimen-pattern-save` and the committed copy source record (`spec.md` §5). */

import { z } from 'zod';
import { contextSchema, requestContextSchema } from './context-schema.js';
import { PACK_TEXT_LIMITS, packIdentifier, packText, patternTargetSchema } from './pack-atoms.js';
import { implementationContextsSchema } from './pattern-schema.js';

const lifecycleSchema = z.enum(['stable', 'preview', 'deprecated']);
const strippedKindSchema = z.enum(['script', 'handler', 'bound-data', 'unmanifested-element']);
const digestSchema = packIdentifier('digest');
const gapSchema = z.enum(['summary', 'useWhen', 'avoidWhen', 'keep', 'customize']);

export const strippedItemSchema = z.strictObject({
	kind: strippedKindSchema,
	count: z.number().int().min(1),
	detail: z.string().min(1).optional(),
});

export const copyOriginSchema = z.strictObject({
	id: z.string().min(1),
	checkpoint: z.string().min(1).optional(),
	context: contextSchema.partial().optional(),
	target: patternTargetSchema.optional(),
});

const isSortedUnique = (values: readonly string[]) =>
	values.every((value, index) => index === 0 || (values[index - 1] as string) < value);

/** The committed `specimens/patterns/<pattern>/copies/<name>.json` (`spec.md` §5.2). */
export const copySourceRecordSchema = z
	.strictObject({
		pattern: packIdentifier('pattern'),
		name: packIdentifier('copyName'),
		status: z.enum(['complete', 'draft']),
		lifecycle: lifecycleSchema.optional(),
		replacedBy: packIdentifier('copyName').optional(),
		editedInPlace: z.boolean(),
		origin: copyOriginSchema,
		dependencies: z
			.array(packIdentifier('tag'))
			.max(64)
			.refine(isSortedUnique, 'Dependencies must be sorted and unique'),
		tokens: z
			.array(packIdentifier('cssProperty'))
			.max(256)
			.refine(isSortedUnique, 'Tokens must be sorted and unique'),
		themeStylesheet: z.string().min(1).max(256).optional(),
		stripped: z.array(strippedItemSchema),
		setup: packIdentifier('setup').optional(),
		contexts: implementationContextsSchema.optional(),
		revision: digestSchema,
		fingerprint: digestSchema,
		changeNote: packText(PACK_TEXT_LIMITS.statement).optional(),
	})
	.refine(
		(record) => record.replacedBy === undefined || record.lifecycle === 'deprecated',
		'replacedBy is allowed only when lifecycle is deprecated'
	);

/** `patternTargetSchema` with its fields described; that one is also the published pattern format's. */
const patternSaveTargetSchema = patternTargetSchema
	.safeExtend({
		role: patternTargetSchema.shape.role.describe("The region's ARIA role, or several to accept."),
		name: patternTargetSchema.shape.name.describe('Its exact accessible name.'),
		nameStartsWith: patternTargetSchema.shape.nameStartsWith.describe(
			'Or how its accessible name starts.'
		),
		nameContains: patternTargetSchema.shape.nameContains.describe(
			'Or text its accessible name contains.'
		),
	})
	.meta(patternTargetSchema.meta() ?? {});

export const patternSaveRequestSchema = z
	.strictObject({
		pattern: packIdentifier('pattern')
			.optional()
			.describe('The pattern the copy belongs to. With refreshStale, only its copies.'),
		name: packIdentifier('copyName').optional().describe("The copy's name."),
		id: z
			.string()
			.min(1)
			.optional()
			.describe('The entry to save from, by id. Give it with target.'),
		target: patternSaveTargetSchema
			.optional()
			.describe(
				'The region to save: { role } and at most one of name, nameStartsWith or nameContains.'
			),
		point: z
			.string()
			.regex(/^pt-[0-9a-hjkmnp-tv-z]{12}$/)
			.optional()
			.describe('Or a point to save, as pt-<12 characters> from specimen-point.'),
		checkpoint: z
			.string()
			.min(1)
			.optional()
			.describe(
				'Where in the scenario to look: mount, after-run (a story: after its play) or a named checkpoint.'
			),
		context: requestContextSchema
			.optional()
			.describe('The viewport, theme and other conditions to render in.'),
		setup: packIdentifier('setup')
			.optional()
			.describe('The pattern setup this copy shows, so that its gates run.'),
		createPattern: z
			.boolean()
			.optional()
			.describe('Start the pattern when it does not exist. Default false.'),
		replace: z
			.boolean()
			.optional()
			.describe(
				'Overwrite the copy; with no entry or point, verify the copy as edited on disk. Default false.'
			),
		allowDowngrade: z
			.boolean()
			.optional()
			.describe('Let a complete copy become a draft. Default false.'),
		changeNote: packText(PACK_TEXT_LIMITS.statement)
			.optional()
			.describe('One line on why the copy changed.'),
		lifecycle: lifecycleSchema.optional().describe("The copy's status."),
		replacedBy: packIdentifier('copyName')
			.optional()
			.describe('The copy to use instead. Only when deprecated.'),
		refreshStale: z
			.boolean()
			.optional()
			.describe(
				'Capture again every copy whose components changed. Takes only pattern, allowDowngrade and dryRun with it.'
			),
		dryRun: z
			.boolean()
			.optional()
			.describe('With refreshStale, list those copies and write nothing.'),
	})
	.superRefine((request, context) => {
		for (const problem of patternSaveModeProblems(request))
			context.addIssue({ code: 'custom', message: problem });
	});

/**
 * Why a request mixes `specimen-pattern-save`'s three modes, one message per problem; empty when
 * it names exactly one. Shared by the Zod schema and the Zod-free request parser.
 */
export function patternSaveModeProblems(request: {
	pattern?: unknown;
	name?: unknown;
	id?: unknown;
	target?: unknown;
	point?: unknown;
	checkpoint?: unknown;
	context?: unknown;
	setup?: unknown;
	createPattern?: unknown;
	replace?: unknown;
	lifecycle?: unknown;
	replacedBy?: unknown;
	changeNote?: unknown;
	refreshStale?: unknown;
	dryRun?: unknown;
}): string[] {
	const problems: string[] = [];
	const has = (value: unknown) => value !== undefined;
	if (request.dryRun !== undefined && request.refreshStale !== true)
		problems.push('dryRun is valid only with refreshStale: true');
	if (request.refreshStale === true) {
		for (const key of [
			'name',
			'id',
			'target',
			'point',
			'checkpoint',
			'context',
			'setup',
			'createPattern',
			'replace',
			'lifecycle',
			'replacedBy',
			'changeNote',
		] as const)
			if (has(request[key])) problems.push(`refreshStale: true cannot be combined with ${key}`);
		return problems;
	}
	if (!has(request.pattern)) problems.push('pattern is required unless refreshStale is true');
	if (!has(request.name)) problems.push('name is required unless refreshStale is true');
	if (has(request.target) && has(request.point))
		problems.push('target and point are mutually exclusive');
	if (has(request.point) && has(request.id)) problems.push('point names its own specimen; omit id');
	if (has(request.point) && (has(request.checkpoint) || has(request.context)))
		problems.push('point records its own checkpoint and context; omit checkpoint and context');
	const capture = has(request.id) || has(request.target) || has(request.point);
	if (capture) {
		if (!has(request.point) && !has(request.id)) problems.push('target needs the specimen id');
		if (has(request.id) && !has(request.target) && !has(request.point))
			problems.push('id needs a target (or pass a Pointing point instead)');
	} else if (request.replace !== true) {
		problems.push(
			'Pass id and target (or point) to capture a region, or replace: true to re-verify the copy on disk in place'
		);
	} else {
		if (has(request.checkpoint) || has(request.context))
			problems.push('checkpoint and context apply only when capturing (id + target or point)');
		if (has(request.createPattern))
			problems.push('createPattern applies only when capturing (id + target or point)');
	}
	if (
		has(request.replacedBy) &&
		request.lifecycle !== undefined &&
		request.lifecycle !== 'deprecated'
	)
		problems.push('replacedBy is allowed only with lifecycle: deprecated');
	return problems;
}

const remountSchema = z.strictObject({
	same: z.boolean(),
	errors: z.array(z.string()),
	differences: z.array(z.string()).optional(),
});

export const patternSaveResultSchema = z.strictObject({
	pattern: packIdentifier('pattern'),
	implementation: packIdentifier('copyName'),
	status: z.enum(['complete', 'draft']),
	lifecycle: lifecycleSchema,
	replacedBy: packIdentifier('copyName').optional(),
	revision: digestSchema,
	fingerprint: digestSchema,
	tokens: z.array(packIdentifier('cssProperty')),
	themeStylesheet: z.string().min(1).optional(),
	written: z.array(z.string().min(1)),
	created: z.strictObject({ pattern: z.boolean(), copy: z.boolean() }),
	stripped: z.array(strippedItemSchema),
	remount: remountSchema,
	screenshot: z.string().min(1),
	gaps: z.array(gapSchema),
});

export const patternBatchRefreshResultSchema = z.strictObject({
	dryRun: z.boolean(),
	preview: z
		.array(
			z.strictObject({
				pattern: packIdentifier('pattern'),
				name: packIdentifier('copyName'),
				file: z.string().min(1),
				tags: z.array(packIdentifier('tag')),
				origin: copyOriginSchema,
				canAutoRefresh: z.boolean(),
				reason: z.string().min(1).optional(),
			})
		)
		.optional(),
	refreshed: z.array(patternSaveResultSchema),
	downgraded: z.array(
		z.strictObject({
			pattern: packIdentifier('pattern'),
			name: packIdentifier('copyName'),
			code: z.literal('COPY_DOWNGRADE_REFUSED'),
			stripped: z.array(strippedItemSchema),
			errors: z.array(z.string()),
			differences: z.array(z.string()).optional(),
			suggestion: z.string().min(1).optional(),
		})
	),
	failed: z.array(
		z.strictObject({
			pattern: packIdentifier('pattern'),
			name: packIdentifier('copyName'),
			code: z.string().min(1),
			message: z.string().min(1),
			suggestion: z.string().min(1).optional(),
		})
	),
});

export const patternSaveOutputSchema = z.union([
	patternSaveResultSchema,
	patternBatchRefreshResultSchema,
]);
