/** What a request for one capture takes, and what the capture records. */
import { z } from 'zod';
import { recordedContextSchema, requestContextSchema } from './context-schema.js';
import { stateRecordSchema } from './state-schema.js';

export const captureRequestSchema = z.strictObject({
	id: z.string().min(1).describe("The entry's id, from specimen-list."),
	checkpoint: z
		.string()
		.min(1)
		.optional()
		.describe(
			'Where in the scenario to look: mount, after-run (a story: after its play) or a named checkpoint. Default mount when rendering.'
		),
	set: z
		.string()
		.min(1)
		.optional()
		.describe(
			'Read a saved capture from a set id (set-<12 hex>) or a local label instead of rendering.'
		),
	context: requestContextSchema
		.optional()
		.describe('The viewport, theme and other conditions to render in.'),
	screenshot: z.string().min(1).optional().describe('Save a PNG screenshot to this file.'),
	timeoutMs: z
		.number()
		.int()
		.min(1)
		.max(60_000)
		.optional()
		.describe('Milliseconds each entry may take before it counts as failed.'),
});

const completeness = z
	.object({
		status: z.enum(['complete', 'partial', 'unsupported', 'not-requested']),
		scope: z.string(),
		reasons: z.array(z.string()),
	})
	.strict();
const elementAccessibilityStatesSchema = z
	.object({
		checked: z.union([z.boolean(), z.literal('mixed')]).optional(),
		pressed: z.union([z.boolean(), z.literal('mixed')]).optional(),
		selected: z.boolean().optional(),
		expanded: z.boolean().optional(),
		disabled: z.boolean().optional(),
		invalid: z.union([z.boolean(), z.literal('grammar'), z.literal('spelling')]).optional(),
		readonly: z.boolean().optional(),
		required: z.boolean().optional(),
		level: z.number().int().min(1).optional(),
	})
	.strict();
const element = z
	.object({
		ref: z.string(),
		tag: z.string(),
		attributes: z.record(z.string(), z.string()),
		box: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).strict(),
		scroll: z
			.object({
				width: z.number(),
				height: z.number(),
				clientWidth: z.number(),
				clientHeight: z.number(),
			})
			.strict(),
		styles: z.record(z.string(), z.string()),
		state: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
		accessibility: z
			.object({
				role: z.string(),
				name: z.string(),
				states: elementAccessibilityStatesSchema.optional(),
			})
			.strict()
			.optional(),
	})
	.strict();
const axeFindingSchema = z.strictObject({
	id: z.string(),
	impact: z.string().nullable(),
	help: z.string(),
	targets: z.array(z.string()),
	details: z.array(z.string()),
});
export const axeOutcomeShape = {
	status: z.enum(['passed', 'warning', 'failed', 'not-run']),
	policy: z.enum(['error', 'todo', 'off', 'disabled', 'manual']),
	reason: z.string().optional(),
	violations: z.array(axeFindingSchema),
	incomplete: z.number().int().nonnegative(),
	incompleteChecks: z.array(axeFindingSchema),
	exceptions: z.array(
		z.strictObject({
			rule: z.string(),
			target: z.string(),
			reason: z.string(),
			matched: z.array(z.string()),
		})
	),
	engine: z.string().optional(),
};
export const axeOutcomeSchema = z.strictObject(axeOutcomeShape);
const eventsChannelSchema = z.strictObject({
	declared: z.array(z.strictObject({ type: z.string(), target: z.string().optional() })),
	history: z.array(
		z.strictObject({
			type: z.string(),
			target: z.string().nullable(),
			step: z.string().nullable(),
			composed: z.boolean(),
			bubbles: z.boolean(),
			trusted: z.boolean(),
			detail: z.unknown(),
		})
	),
});
const pluginVersionsSchema = z.array(
	z.object({ id: z.string().min(1), version: z.string().min(1).nullable() }).strict()
);
export const observationSchema = z
	.object({
		manifest: z
			.object({
				captureVersion: z.string().min(1),
				normalizationVersion: z.string().min(1),
				specimenId: z.string().min(1),
				capturedUtc: z.string().min(1),
				bench: z
					.object({
						name: z.string().min(1),
						version: z.string().min(1),
						plugins: pluginVersionsSchema,
					})
					.strict(),
				driver: z.object({ name: z.literal('host'), emulates: z.array(z.string()) }).strict(),
				checkpoint: z
					.object({
						name: z.string().min(1),
						actionMode: z.enum(['none', 'real-input', 'play']),
						ready: z
							.object({
								steps: z.array(z.string()),
								outcome: z.enum(['ready', 'elements-undefined']),
								deadlineMs: z.number().positive(),
							})
							.strict(),
						baseline: z
							.object({
								clock: z.union([z.literal('real'), z.strictObject({ pinned: z.string().min(1) })]),
								random: z.object({ source: z.literal('seeded'), seed: z.number() }).strict(),
								storage: z.literal('empty'),
							})
							.strict(),
					})
					.strict(),
				source: z
					.object({
						revision: z.string().nullable(),
						digest: z.string().min(1),
						dirty: z.boolean().nullable(),
					})
					.strict(),
				dependencies: z.string().min(1),
				browser: z
					.object({
						name: z.string().min(1),
						version: z.string().min(1),
						platform: z.string().min(1),
						build: z.string().min(1).nullable(),
					})
					.strict(),
				job: z
					.strictObject({
						name: z.string().min(1),
						step: z.number().int().positive(),
						description: z.string(),
					})
					.optional(),
				set: z
					.string()
					.regex(/^set-[0-9a-f]{12}$/)
					.optional(),
				context: recordedContextSchema.extend({
					pixelRatio: z.number().positive(),
					observed: z
						.object({
							width: z.number(),
							height: z.number(),
							media: z.boolean(),
							colorScheme: z.enum(['light', 'dark']),
							contrast: z.enum(['more', 'less', 'custom', 'no-preference']),
							reducedMotion: z.enum(['reduce', 'no-preference']),
							language: z.string(),
							devicePixelRatio: z.number(),
						})
						.strict(),
					resources: z
						.object({
							fonts: z.array(
								z
									.object({
										family: z.string(),
										weight: z.string(),
										style: z.string(),
										status: z.string(),
									})
									.strict()
							),
							remote: z.array(z.object({ url: z.string(), status: z.number() }).strict()),
						})
						.strict(),
				}),
			})
			.strict(),
		channels: z
			.object({
				dom: z.object({ raw: z.string(), normalized: z.string() }).strict(),
				a11y: z
					.object({ snapshot: z.string(), axe: z.union([z.literal('not-run'), axeOutcomeSchema]) })
					.strict(),
				events: eventsChannelSchema,
				evidence: z
					.object({
						expectations: z.array(
							z
								.object({
									id: z.string(),
									kind: z.enum([
										'event',
										'state',
										'form',
										'validity',
										'a11y',
										'focus',
										'layout',
										'play',
									]),
									target: z.string().nullable(),
									event: z.string().optional(),
									absent: z.boolean().optional(),
									detail: z.unknown().optional(),
								})
								.strict()
						),
						claims: z.array(
							z
								.object({
									target: z.string(),
									ref: z.string().nullable(),
									obligation: z.string(),
									checkpoint: z.string(),
									expectations: z.array(z.string()),
									source: z.enum(['declared', 'play']),
									checked: z.boolean().optional(),
								})
								.strict()
						),
						commands: z.array(z.string()),
						formData: z.array(z.string()),
						validity: z.array(z.string()),
						attributesSet: z.array(z.string()),
						state: z.array(stateRecordSchema).optional(),
					})
					.strict(),
				elements: z.array(element),
				console: z.object({ errors: z.array(z.string()), warnings: z.array(z.string()) }).strict(),
				visual: z.object({ path: z.string().nullable() }).strict(),
			})
			.strict(),
		completeness: z
			.object({
				dom: completeness,
				a11y: completeness,
				layout: completeness,
				styles: completeness,
				tokens: completeness,
				events: completeness,
				visual: completeness,
			})
			.strict(),
	})
	.strict();
