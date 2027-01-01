/** Points: one element of a rendered entry, and moving or checking it later. */
import { z } from 'zod';
import { captureRequestSchema } from './capture-schema.js';
import { CONTEXT_FIELD_HELP, contextSchema, requestContextSchema } from './context-schema.js';

const dimensionPairString = z
	.string()
	.regex(/^[1-9]\d*x[1-9]\d*$/)
	.refine((value) => {
		const [width, height] = value.split('x').map(Number);
		return (
			width !== undefined &&
			height !== undefined &&
			width >= 1 &&
			width <= 8192 &&
			height >= 1 &&
			height <= 8192
		);
	}, 'Viewport dimensions must be between 1 and 8192.');
const containerDimensionString = z
	.string()
	.regex(/^[1-9]\d*(?:x[1-9]\d*)?$/)
	.refine((value) => {
		const [width, height] = value.split('x').map(Number);
		return (
			width !== undefined &&
			width >= 1 &&
			width <= 8192 &&
			(height === undefined || (height >= 1 && height <= 8192))
		);
	}, 'Container dimensions must be between 1 and 8192.');

export const targetSchema = z.union([
	z.strictObject({
		selector: z
			.string()
			.min(1)
			.describe('The element, by CSS selector. Looks inside open shadow roots.'),
	}),
	z.strictObject({
		role: z.string().min(1).describe('Or by its ARIA role.'),
		name: z.string().optional().describe('With role, its accessible name.'),
	}),
]);

export const pointContextInputSchema = z.strictObject({
	viewport: z
		.union([contextSchema.shape.viewport, dimensionPairString])
		.optional()
		.describe(CONTEXT_FIELD_HELP.viewport),
	container: z
		.union([contextSchema.shape.container.unwrap(), containerDimensionString])
		.optional()
		.describe(CONTEXT_FIELD_HELP.container),
	theme: requestContextSchema.shape.theme,
	locale: requestContextSchema.shape.locale,
	pointer: requestContextSchema.shape.pointer,
	reducedMotion: requestContextSchema.shape.reducedMotion,
	motion: requestContextSchema.shape.motion,
	themeMedia: contextSchema.shape.themeMedia.describe(CONTEXT_FIELD_HELP.themeMedia),
});

export const pointRequestSchema = z
	.strictObject({
		pointer: z
			.string()
			.optional()
			.describe(
				'A specimen: URI copied from the review page. It carries its own entry and context.'
			),
		id: z
			.string()
			.min(1)
			.optional()
			.describe("The entry's id, from specimen-list. Give it with target."),
		context: pointContextInputSchema
			.optional()
			.describe('The viewport, theme and other conditions to render in.'),
		checkpoint: z
			.string()
			.min(1)
			.optional()
			.describe(
				'Where in the scenario to look: mount, after-run (a story: after its play) or a named checkpoint. Default mount.'
			),
		target: targetSchema
			.optional()
			.describe('The element to point at: { role, name? } or { selector }.'),
		timeoutMs: captureRequestSchema.shape.timeoutMs,
	})
	.refine((value) => {
		const hasPointer = value.pointer !== undefined;
		const hasNamed =
			value.id !== undefined ||
			value.target !== undefined ||
			value.context !== undefined ||
			value.checkpoint !== undefined;
		return hasPointer ? !hasNamed : value.id !== undefined && value.target !== undefined;
	}, 'Provide either pointer, or id and target (with optional context and checkpoint), not both.');

export const pointMoveDirectionSchema = z.enum([
	'parent',
	'child',
	'next',
	'previous',
	'component',
]);

export const pointMoveRequestSchema = z
	.strictObject({
		id: z.string().min(1).describe('The point to move, as pt-<12 characters>.'),
		to: pointMoveDirectionSchema.describe(
			'Where to: the parent, a child, a sibling, or the custom element it is in.'
		),
		index: z
			.number()
			.int()
			.nonnegative()
			.optional()
			.describe('Which child, counted from 0. Only when moving to child.'),
		timeoutMs: captureRequestSchema.shape.timeoutMs,
	})
	.refine((value) => value.index === undefined || value.to === 'child', {
		message: 'index applies only when to is "child".',
	});

export const pointCheckRequestSchema = z.strictObject({
	id: z.string().min(1).describe('The point to check, as pt-<12 characters>.'),
	timeoutMs: captureRequestSchema.shape.timeoutMs,
});

const pointNodeSummarySchema = z.strictObject({
	tag: z.string().min(1),
	role: z.string().min(1).optional(),
	name: z.string().min(1).optional(),
});

export const pointSchema = z.strictObject({
	id: z.string().regex(/^pt-[0-9a-z]{12}$/),
	specimen: z.string().min(1),
	checkpoint: z.string().min(1).optional(),
	context: z.record(z.string(), z.string()),
	element: z.strictObject({
		ref: z.string().min(1),
		tag: z.string().min(1),
		text: z.string(),
		box: z.strictObject({
			x: z.number(),
			y: z.number(),
			width: z.number(),
			height: z.number(),
		}),
	}),
	accessible: z.strictObject({
		role: z.string().min(1).optional(),
		name: z.string().min(1).optional(),
		from: z.string().min(1).optional(),
	}),
	identity: z.strictObject({
		strongest: z.enum(['role-name', 'component-position', 'ref']),
		roleName: z.strictObject({ role: z.string().min(1), name: z.string().min(1) }).optional(),
		componentPosition: z
			.strictObject({ tag: z.string().min(1), index: z.number().int().positive() })
			.optional(),
		ref: z.string().min(1),
	}),
	component: z
		.strictObject({
			tag: z.string().min(1),
			module: z.string().min(1).optional(),
		})
		.optional(),
	source: z.strictObject({
		specimen: z.strictObject({ module: z.string().min(1), exportName: z.string().min(1) }),
		component: z.strictObject({ module: z.string().min(1) }).optional(),
		revision: z.string().min(1).optional(),
		digest: z.string().min(1).optional(),
		digests: z.record(z.string(), z.string()),
	}),
	ancestors: z.array(pointNodeSummarySchema),
	neighbourhood: z.strictObject({
		pageData: z.literal(true),
		parent: pointNodeSummarySchema.optional(),
		siblings: z.array(pointNodeSummarySchema).max(8),
		children: z.array(pointNodeSummarySchema).max(12),
		omitted: z.strictObject({
			siblings: z.number().int().nonnegative(),
			children: z.number().int().nonnegative(),
		}),
	}),
	pin: z.strictObject({
		x: z.number().min(0).max(1),
		y: z.number().min(0).max(1),
	}),
	check: z.strictObject({
		command: z.literal('specimen-point-check'),
		when: z.literal('before editing source for this point'),
	}),
});

export const pointResultSchema = z.strictObject({
	point: pointSchema,
});

export const pointCheckResultSchema = z.strictObject({
	status: z.enum(['current', 'stale']),
	changed: z.array(z.string()),
});
