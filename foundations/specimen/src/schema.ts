import { z } from 'zod';
import { isValidIsoClock } from './browser/clock-parse.js';

import {
	axeOutcomeSchema,
	axeOutcomeShape,
	captureRequestSchema,
	observationSchema,
} from './capture-schema.js';
import { contextSchema, recordedContextSchema } from './context-schema.js';
import { copyOriginSchema } from './pattern-save-schema.js';
import { DEFAULT_BASELINE_RUNS, DEFAULT_PROFILE_RUNS } from './profile.js';
import { DEFAULT_THEME_THRESHOLD } from './themes.js';

export { captureRequestSchema, contextSchema, observationSchema };
export const buildOutputSchema = z
	.object({
		directory: z.string(),
		shellBytes: z.number().int().nonnegative(),
		budget: z.number().int().positive(),
		files: z.array(z.string()),
	})
	.strict();
/** A retained story's or synthesized gate's run request: a capture request without checkpoint or set. */
export const runRequestSchema = captureRequestSchema.omit({ checkpoint: true, set: true }).extend({
	capture: z
		.enum(['all', 'failed', 'none'])
		.optional()
		.describe('Whether to keep the full capture.'),
});
export const suiteRequestSchema = z.strictObject({
	filter: z
		.strictObject({
			ids: z.array(z.string().min(1)).optional().describe('Only these entry ids.'),
			file: z
				.string()
				.min(1)
				.optional()
				.describe('Only the stories of this file, relative to the project root.'),
			tags: z.array(z.string().min(1)).optional().describe('Only entries with any of these tags.'),
			match: z
				.string()
				.min(1)
				.optional()
				.describe('Only entries with this text in their id, title or name, in any case.'),
			kind: z
				.array(z.enum(['story', 'native', 'gate']))
				.min(1)
				.optional()
				.describe('Only these kinds of case.'),
			pattern: z
				.string()
				.min(1)
				.optional()
				.describe("Only a pattern's gate and setup cases: <pattern> or <library>/<pattern>."),
		})
		.optional()
		.describe('Which entries; every condition given must hold.'),
	context: captureRequestSchema.shape.context,
	timeoutMs: captureRequestSchema.shape.timeoutMs,
	workers: z
		.number()
		.int()
		.min(1)
		.max(32)
		.optional()
		.describe('How many run at once. Default: test.workers in the configuration, else 2.'),
	retry: z
		.boolean()
		.optional()
		.describe(
			'Run failures again once, one at a time, if no more than flakeCap failed. Default false.'
		),
	flakeCap: z
		.number()
		.int()
		.min(0)
		.max(1000)
		.optional()
		.describe('The most failures that may be retried. Default 2.'),
	capture: z
		.enum(['all', 'failed', 'none'])
		.optional()
		.describe('Which runs keep their full capture. Default failed for a suite.'),
});
export const gateFailureSchema = z.strictObject({
	stepId: z.string().min(1),
	kind: z.enum([
		'target',
		'action',
		'event',
		'form',
		'validity',
		'a11y',
		'focus',
		'layout',
		'render',
	]),
	code: z.enum(['TARGET_NOT_FOUND', 'TARGET_AMBIGUOUS']).optional(),
	message: z.string(),
});
export const gateOutcomeSchema = z.strictObject({
	status: z.enum(['passed', 'failed', 'out-of-context']),
	reason: z.string().min(1).optional(),
	failures: z.array(gateFailureSchema),
});
export const gateRunSchema = z.strictObject({
	id: z.string(),
	outcome: gateOutcomeSchema,
	observation: observationSchema.nullable(),
});
const storyOutcomeSchema = z.strictObject({
	status: z.enum(['passed', 'failed', 'skipped', 'excluded']),
	play: z.enum(['ran', 'none']),
	failures: z.array(
		z.strictObject({
			category: z.enum(['render', 'play', 'a11y', 'settled-a11y', 'error']),
			message: z.string(),
		})
	),
	a11y: axeOutcomeSchema,
	settled: axeOutcomeSchema.optional(),
});
export const storyRunSchema = z.strictObject({
	id: z.string(),
	outcome: storyOutcomeSchema,
	observation: observationSchema.nullable(),
});
const schemaValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const propertySchema = z.strictObject({
	name: z.string(),
	type: z.string().optional(),
	attribute: z.string().optional(),
	values: z.array(schemaValue).optional(),
	default: z.string().optional(),
	description: z.string().optional(),
});
export const suiteRunSchema = z.strictObject({
	outcome: z.enum(['passed', 'passed-with-flake', 'failed', 'failed-after-retry']),
	counts: z.strictObject({
		total: z.number().int().nonnegative(),
		passed: z.number().int().nonnegative(),
		failed: z.number().int().nonnegative(),
		flaky: z.number().int().nonnegative(),
		skipped: z.number().int().nonnegative(),
		excluded: z.number().int().nonnegative(),
		outOfContext: z.number().int().nonnegative(),
	}),
	retry: z.strictObject({ ran: z.boolean(), reason: z.string().optional() }),
	stories: z.array(
		z.strictObject({
			id: z.string(),
			file: z.string(),
			title: z.string(),
			name: z.string(),
			flakeId: z.string(),
			status: z.enum(['passed', 'failed', 'flaky', 'skipped', 'excluded', 'out-of-context']),
			attempts: z.array(z.union([storyOutcomeSchema, gateOutcomeSchema])),
			observation: observationSchema.nullable(),
		})
	),
	workers: z.number().int().positive(),
	elapsedMs: z.number().nonnegative(),
	sourcesChanged: z.boolean(),
});

export const a11yRequestSchema = z
	.strictObject({
		id: z.string().min(1).optional().describe("One entry's id, from specimen-list."),
		filter: suiteRequestSchema.shape.filter,
		set: z
			.string()
			.min(1)
			.optional()
			.describe(
				'Read recorded results from a set id (set-<12 hex>) or a local label instead of launching a browser.'
			),
		checkpoint: z
			.string()
			.min(1)
			.optional()
			.describe(
				'Where in the scenario to look: mount, after-run (a story: after its play) or a named checkpoint. Default after-run.'
			),
		context: captureRequestSchema.shape.context,
		timeoutMs: captureRequestSchema.shape.timeoutMs,
		workers: suiteRequestSchema.shape.workers,
	})
	.refine(
		(value) => !(value.id !== undefined && value.filter !== undefined),
		'Give an id for one entry, or a filter, not both.'
	);
export const a11yRunSchema = z.strictObject({
	reports: z.array(
		z.strictObject({
			...axeOutcomeShape,
			id: z.string(),
			checkpoint: z.string(),
			job: z
				.strictObject({
					name: z.string().min(1),
					step: z.number().int().positive(),
					description: z.string().optional(),
				})
				.optional(),
			failures: z.array(
				z.strictObject({ category: z.enum(['render', 'play']), message: z.string() })
			),
		})
	),
	counts: z.strictObject({
		total: z.number().int().nonnegative(),
		passed: z.number().int().nonnegative(),
		warning: z.number().int().nonnegative(),
		failed: z.number().int().nonnegative(),
		notRun: z.number().int().nonnegative(),
	}),
	workers: z.number().int().positive(),
	elapsedMs: z.number().nonnegative(),
});

const metricSummarySchema = z
	.strictObject({ min: z.number(), median: z.number(), max: z.number() })
	.nullable();
const profileRequestShape = {
	id: z.string().min(1).optional().describe("One entry's id, from specimen-list."),
	filter: suiteRequestSchema.shape.filter,
	runs: z
		.number()
		.int()
		.min(1)
		.max(7)
		.optional()
		.describe(
			`Fresh runs per entry. Default ${DEFAULT_PROFILE_RUNS}, or ${DEFAULT_BASELINE_RUNS} for a baseline.`
		),
	checkpoint: z
		.string()
		.min(1)
		.optional()
		.describe(
			'Where in the scenario to look: mount, after-run (a story: after its play) or a named checkpoint. Default mount.'
		),
	context: captureRequestSchema.shape.context,
	timeoutMs: captureRequestSchema.shape.timeoutMs,
};
export const profileRequestSchema = z.strictObject(profileRequestShape);
export const baselineRequestSchema = z.strictObject({
	...profileRequestShape,
	notes: z.array(z.string().min(1)).optional().describe('Notes to record with the baseline.'),
});
const profileFindingSchema = z.strictObject({
	code: z.string(),
	metric: z.string(),
	current: z.number(),
	allowed: z.number(),
	message: z.string(),
});
export const profileRunSchema = z.strictObject({
	reports: z.array(
		z.strictObject({
			id: z.string(),
			checkpoint: z.string(),
			runs: z.number().int().positive(),
			viewport: z.string().nullable(),
			browser: z.string().nullable(),
			samples: z.array(
				z.strictObject({
					firstContentfulPaintMs: z.number().nullable(),
					domContentLoadedMs: z.number(),
					loadMs: z.number(),
					readyMs: z.number(),
					captureMs: z.number(),
					totalElements: z.number(),
					customElements: z.number(),
					shadowHosts: z.number(),
					requestCount: z.number(),
					transferSizeBytes: z.number(),
					usedJSHeapSizeBytes: z.number(),
					consoleErrors: z.number(),
					consoleWarnings: z.number(),
				})
			),
			summary: z
				.strictObject({
					paints: z.strictObject({ firstContentfulPaintMs: metricSummarySchema }),
					timings: z.strictObject({
						domContentLoadedMs: metricSummarySchema,
						loadMs: metricSummarySchema,
						readyMs: metricSummarySchema,
						captureMs: metricSummarySchema,
					}),
					dom: z.strictObject({
						totalElements: metricSummarySchema,
						customElements: metricSummarySchema,
						shadowHosts: metricSummarySchema,
					}),
					resources: z.strictObject({
						requestCount: metricSummarySchema,
						transferSizeBytes: metricSummarySchema,
					}),
					memory: z.strictObject({ usedJSHeapSizeBytes: metricSummarySchema }),
					console: z.strictObject({
						errorCount: z.number().int().nonnegative(),
						warningCount: z.number().int().nonnegative(),
					}),
				})
				.nullable(),
			flags: z.array(
				z.strictObject({
					code: z.string(),
					severity: z.enum(['warning', 'high']),
					message: z.string(),
				})
			),
			comparison: z
				.strictObject({
					status: z.enum(['passed', 'warnings', 'failed', 'not-comparable']),
					reason: z.string().optional(),
					baseline: z.strictObject({
						capturedAt: z.string(),
						runs: z.number(),
						runner: z.string().nullable(),
					}),
					errors: z.array(profileFindingSchema),
					warnings: z.array(profileFindingSchema),
				})
				.nullable(),
			provenance: z.strictObject({
				runner: z.string(),
				capturedAt: z.string(),
				source: z
					.strictObject({ revision: z.string().nullable(), dirty: z.boolean().nullable() })
					.nullable(),
			}),
			error: z.string().optional(),
		})
	),
	counts: z.strictObject({
		total: z.number().int().nonnegative(),
		passed: z.number().int().nonnegative(),
		warnings: z.number().int().nonnegative(),
		failed: z.number().int().nonnegative(),
		notComparable: z.number().int().nonnegative(),
		noBaseline: z.number().int().nonnegative(),
		errored: z.number().int().nonnegative(),
	}),
	orphanedBaselines: z.array(z.string()),
	elapsedMs: z.number().nonnegative(),
});

export const suggestRequestSchema = z
	.strictObject({
		component: z.string().min(1).optional().describe('The component to propose for, by tag.'),
		pattern: z
			.string()
			.min(1)
			.optional()
			.describe('Propose setup cases for this pattern: <pattern> or <library>/<pattern>.'),
		gaps: z
			.array(z.string().min(1))
			.optional()
			.describe('Obligation ids to propose for. Default: what a coverage run leaves unverified.'),
		timeoutMs: suiteRequestSchema.shape.timeoutMs,
		workers: suiteRequestSchema.shape.workers,
	})
	.refine(
		(value) =>
			value.component !== undefined ||
			(value.pattern !== undefined && value.gaps !== undefined && value.gaps.length > 0),
		'Give a component tag, or give pattern and non-empty gaps.'
	);
export const suggestRunSchema = z.strictObject({
	component: z.string().optional(),
	status: z.literal('unverified'),
	file: z.string(),
	source: z.string(),
	entries: z.array(
		z.strictObject({
			id: z.string(),
			title: z.string(),
			module: z.string(),
			exportName: z.string(),
			component: z.string().optional(),
			patternSetup: z
				.strictObject({
					library: z.string().min(1).optional(),
					pattern: z.string().min(1),
					setup: z.string().min(1),
				})
				.optional(),
		})
	),
	suggestions: z.array(
		z.strictObject({
			obligation: z.string(),
			exportName: z.string(),
			note: z.string().optional(),
			placeholder: z.boolean().optional(),
		})
	),
	skipped: z.array(z.strictObject({ obligation: z.string(), reason: z.string() })),
	elapsedMs: z.number(),
});
export const contractRequestSchema = z.strictObject({
	component: z
		.string()
		.min(1)
		.optional()
		.describe('Only this component, by tag: its own story file.'),
	filter: suiteRequestSchema.shape.filter,
	timeoutMs: suiteRequestSchema.shape.timeoutMs,
	workers: suiteRequestSchema.shape.workers,
	keepPackPass: z
		.boolean()
		.optional()
		.describe(
			'Keep a first pack pass in this bench, for specimen-pack or specimen-pack-check with reusePass. Of no use to separate command-line calls.'
		),
});
export const contractRunSchema = z.strictObject({
	rules: z.array(z.string().min(1)).min(1),
	valid: z.boolean(),
	findings: z.array(
		z.strictObject({
			code: z.string().min(1),
			severity: z.enum(['error', 'warning']),
			message: z.string(),
			suggestion: z.string(),
			component: z.string().optional(),
			file: z.string().optional(),
			attribute: z.string().optional(),
			property: z.string().optional(),
			story: z.string().optional(),
		})
	),
	counts: z.strictObject({ errors: z.number(), warnings: z.number() }),
	stats: z.strictObject({ components: z.number(), storyFiles: z.number(), scoped: z.boolean() }),
	cases: z.strictObject({
		total: z.number(),
		passed: z.number(),
		failed: z.array(z.strictObject({ id: z.string(), message: z.string() })),
	}),
	workers: z.number(),
	packPass: z
		.strictObject({
			kept: z.boolean(),
			reason: z.string(),
			cases: z.number().int().nonnegative(),
		})
		.optional(),
	elapsedMs: z.number(),
});
export const coverageRequestSchema = z
	.strictObject({
		component: z
			.string()
			.min(1)
			.optional()
			.describe('Only this component, by tag. Default: every component the schemas describe.'),
		pattern: z
			.string()
			.min(1)
			.optional()
			.describe("Only this pattern's coverage: <pattern> or <library>/<pattern>."),
		filter: suiteRequestSchema.shape.filter,
		obligations: z
			.enum(['schema-partitions@1', 'jobs@1'])
			.optional()
			.describe(
				'What to require: the parts of each component (the default), or what recorded jobs reach, which needs captures.'
			),
		captures: z
			.string()
			.min(1)
			.optional()
			.describe('With jobs@1, the job captures to read: a set id (set-<12 hex>) or a local label.'),
		timeoutMs: suiteRequestSchema.shape.timeoutMs,
		workers: suiteRequestSchema.shape.workers,
	})
	.refine(
		(value) => value.obligations !== 'jobs@1' || value.captures !== undefined,
		'Give captures (a set id or label) when obligations is jobs@1.'
	)
	.refine(
		(value) => value.captures === undefined || value.obligations === 'jobs@1',
		'captures applies only when obligations is jobs@1.'
	);
export { coverageRunSchema, patternCoverageSchema } from './schema-coverage.js';
export const matrixRequestSchema = z.strictObject({
	id: z.string().min(1).describe("The entry's id, from specimen-list."),
	// Each axis's values are what the same context field accepts.
	axes: z
		.strictObject({
			theme: z.array(contextSchema.shape.theme).min(1).optional().describe('Themes to capture.'),
			viewport: z
				.array(contextSchema.shape.viewport)
				.min(1)
				.optional()
				.describe('Browser sizes to capture.'),
			container: z
				.array(contextSchema.shape.container.unwrap())
				.min(1)
				.optional()
				.describe('Sizes to give the element the entry is mounted in.'),
			locale: z
				.array(contextSchema.shape.locale)
				.min(1)
				.optional()
				.describe('Locales to capture, as BCP 47 tags such as fr-FR.'),
			reducedMotion: z
				.array(contextSchema.shape.reducedMotion)
				.min(1)
				.optional()
				.describe('Reduced-motion preferences to capture.'),
			motion: z
				.array(contextSchema.shape.motion)
				.min(1)
				.optional()
				.describe('Whether animations run (natural) or are paused (settled).'),
		})
		.refine((axes) => Object.keys(axes).length > 0, 'Give at least one axis.')
		.describe('The values to combine; each combination is one capture. Give at least one axis.'),
	checkpoint: z
		.string()
		.min(1)
		.optional()
		.describe(
			'Where in the scenario to look: mount, after-run (a story: after its play) or a named checkpoint. Default mount for a story, else after-run.'
		),
	context: captureRequestSchema.shape.context.describe(
		'What every capture shares. An axis takes precedence over it.'
	),
	timeoutMs: captureRequestSchema.shape.timeoutMs,
	workers: suiteRequestSchema.shape.workers,
	observations: z
		.boolean()
		.optional()
		.describe("Return each capture's full observation, which is large. Default false."),
});
export const matrixRunSchema = z.strictObject({
	id: z.string(),
	checkpoint: z.string(),
	axes: z.array(z.string()),
	cells: z.array(
		z.strictObject({
			context: z.record(z.string(), z.unknown()),
			status: z.enum(['captured', 'unavailable']),
			reason: z.string().optional(),
			diff: z
				.strictObject({
					status: z.enum(['changed', 'no-change-observed', 'insufficient-evidence']),
					channels: z.array(z.string()),
					differences: z.number().int().nonnegative(),
					limitations: z.array(z.string()),
				})
				.nullable(),
			observation: observationSchema.optional(),
		})
	),
	counts: z.strictObject({
		total: z.number().int().nonnegative(),
		captured: z.number().int().nonnegative(),
		unavailable: z.number().int().nonnegative(),
		changed: z.number().int().nonnegative(),
		unchanged: z.number().int().nonnegative(),
		insufficient: z.number().int().nonnegative(),
	}),
	elapsedMs: z.number().nonnegative(),
});

const themeEnum = contextSchema.shape.theme;
/** What an entry declares of its themes: `SpecimenEntry.themes`. */
export const themeSupportSchema = z.strictObject({
	supported: z.array(themeEnum).min(1),
	basis: z.literal('declared'),
	reason: z.string().min(1).optional(),
});
export const themesRequestSchema = z.strictObject({
	id: z.string().min(1).optional().describe("One entry's id, from specimen-list."),
	filter: suiteRequestSchema.shape.filter,
	themes: z
		.array(themeEnum)
		.min(2)
		.refine((themes) => new Set(themes).size === themes.length, 'Name each theme once.')
		.optional()
		.describe('Two or more themes to compare. Default: all three.'),
	checkpoint: z
		.string()
		.min(1)
		.optional()
		.describe(
			'Where in the scenario to look: mount, after-run (a story: after its play) or a named checkpoint. Default mount.'
		),
	context: captureRequestSchema.shape.context,
	threshold: z
		.number()
		.min(0)
		.max(1)
		.optional()
		.describe(
			`The share of pixels, 0 to 1, that may differ in two pictures counted as the same. Default ${DEFAULT_THEME_THRESHOLD}.`
		),
	timeoutMs: captureRequestSchema.shape.timeoutMs,
	workers: suiteRequestSchema.shape.workers,
});
const themeStatus = z.enum([
	'follows',
	'declared',
	'pinned',
	'undeclared',
	'contradicted',
	'unavailable',
]);
export const themesRunSchema = z.strictObject({
	themes: z.array(themeEnum),
	checkpoint: z.string(),
	threshold: z.number().min(0).max(1),
	valid: z.boolean(),
	reports: z.array(
		z.strictObject({
			id: z.string(),
			title: z.string(),
			component: z.string().optional(),
			status: themeStatus,
			declared: themeSupportSchema.nullable(),
			frames: z.array(
				z.strictObject({
					theme: themeEnum,
					rendered: themeEnum.nullable(),
					changed: z.number().min(0).max(1).nullable(),
					reason: z.string().optional(),
				})
			),
			reason: z.string().optional(),
		})
	),
	counts: z.strictObject({
		total: z.number().int().nonnegative(),
		follows: z.number().int().nonnegative(),
		declared: z.number().int().nonnegative(),
		pinned: z.number().int().nonnegative(),
		undeclared: z.number().int().nonnegative(),
		contradicted: z.number().int().nonnegative(),
		unavailable: z.number().int().nonnegative(),
	}),
	workers: z.number().int().positive(),
	elapsedMs: z.number().nonnegative(),
});

/** A component's schema from the manifest, enriched by plugins' schema sources. */
export const componentSchemaSchema = z.strictObject({
	tag: z.string(),
	sources: z.array(z.string()),
	module: z.string().optional(),
	properties: z.array(propertySchema),
	attributes: z.array(propertySchema),
	slots: z.array(z.strictObject({ name: z.string(), description: z.string().optional() })),
	events: z.array(
		z.strictObject({
			name: z.string(),
			type: z.string().optional(),
			description: z.string().optional(),
		})
	),
	cssProperties: z.array(
		z.strictObject({
			name: z.string(),
			default: z.string().optional(),
			description: z.string().optional(),
		})
	),
	commands: z.array(
		z.strictObject({
			id: z.string(),
			label: z.string().optional(),
			description: z.string().optional(),
		})
	),
	unknown: z.array(z.string()),
});
export const inspectRequestSchema = captureRequestSchema.pick({
	id: true,
	context: true,
	timeoutMs: true,
});
export const inspectResultSchema = z.strictObject({
	id: z.string(),
	component: z.string().nullable(),
	schema: componentSchemaSchema.nullable(),
	args: z.record(z.string(), z.unknown()),
	context: recordedContextSchema,
	story: z
		.strictObject({
			name: z.string(),
			tags: z.array(z.string()),
			globals: z.record(z.string(), z.unknown()),
			parameters: z.record(z.string(), z.unknown()),
			play: z.boolean(),
			decorators: z.number().int().nonnegative(),
			render: z.enum(['story', 'meta', 'project', 'default']),
			unsupported: z.array(z.string()),
			projectPolicy: z.string().nullable(),
		})
		.optional(),
	limitations: z.array(z.string()),
	plugins: z.array(
		z.strictObject({
			id: z.string(),
			runners: z.array(z.string()),
			themes: z.array(z.string()),
			tokens: z.string().nullable(),
		})
	),
});
export const migrateRequestSchema = z.strictObject({
	files: z
		.array(z.string().min(1))
		.min(1)
		.optional()
		.describe(
			'Story files to read, each as its import path, such as ./src/button.stories.ts. Not globs. Default: every one found.'
		),
	apply: z
		.boolean()
		.optional()
		.describe('Write the edits. Default false: a preview that writes nothing.'),
	helpers: z
		.boolean()
		.optional()
		.describe(
			"Switch helper and type imports to Specimen's own instead of naming components. Default false."
		),
});
export const migrationReportSchema = z.strictObject({
	mode: z.enum(['preview', 'apply']),
	files: z.array(
		z.strictObject({
			importPath: z.string(),
			component: z.strictObject({
				status: z.enum(['present', 'proposed', 'manual']),
				tag: z.string().optional(),
				reason: z.string(),
				candidates: z.array(z.string()),
			}),
			retained: z.array(z.string()),
			imports: z.array(
				z.strictObject({
					source: z.string(),
					names: z.array(z.string()),
					typeOnly: z.boolean(),
					native: z.string().optional(),
					reason: z.string(),
				})
			),
			manual: z.array(z.string()),
			diff: z.string().optional(),
			applied: z.boolean(),
		})
	),
	problems: z.array(z.string()),
	summary: z.strictObject({
		files: z.number().int().nonnegative(),
		present: z.number().int().nonnegative(),
		proposed: z.number().int().nonnegative(),
		manual: z.number().int().nonnegative(),
		applied: z.number().int().nonnegative(),
	}),
});

/** Build the configured library's pack and write it, or check it against the committed one. */
export const packRequestSchema = z.strictObject({
	component: z
		.string()
		.min(1)
		.optional()
		.describe(
			'Rebuild only this component, by tag. Its own cases run if no source changed since the last full build, else every case.'
		),
	timeoutMs: suiteRequestSchema.shape.timeoutMs,
	workers: suiteRequestSchema.shape.workers,
	allowFailed: z
		.array(z.string().min(1))
		.optional()
		.describe('Ids of cases that may fail without stopping the build.'),
	reusePass: z
		.boolean()
		.optional()
		.describe(
			'Use the first pass kept by specimen-contract with keepPackPass, in the same bench. Of no use to separate command-line calls.'
		),
});
/**
 * `specimen-pack-check`'s request: `fingerprintsOnly` runs the browserless staleness check of
 * committed copy records and takes no other field (`spec.md` §5.4). `specimen-pack` refuses it.
 */
export const packCheckRequestSchema = packRequestSchema
	.extend({
		fingerprintsOnly: z
			.boolean()
			.optional()
			.describe(
				'Only check, with no browser, whether saved copies are out of date. Takes no other option.'
			),
	})
	.refine(
		(value) =>
			value.fingerprintsOnly !== true ||
			Object.entries(value).every(
				([key, item]) => key === 'fingerprintsOnly' || item === undefined
			),
		'fingerprintsOnly takes no other field: it builds nothing, so component, allowFailed, timeoutMs, workers and reusePass do not apply.'
	);
const invalidClaimSchema = z.strictObject({
	specimen: z.string(),
	target: z.string(),
	obligation: z.string(),
	reason: z.string(),
});
const packReportShape = {
	library: z.string().min(1),
	directory: z.string().min(1),
	problems: z.array(
		z.strictObject({
			code: z.string(),
			path: z.string(),
			at: z.string().optional(),
			message: z.string(),
		})
	),
	components: z.array(
		z.strictObject({
			tag: z.string().min(1),
			gaps: z.array(
				z.strictObject({
					kind: z.string(),
					section: z.string().optional(),
					name: z.string().optional(),
				})
			),
		})
	),
	omitted: z.array(z.strictObject({ tag: z.string(), field: z.string(), reason: z.string() })),
	guides: z.strictObject({
		verified: z.number().int().nonnegative(),
		authored: z.number().int().nonnegative(),
		invalidClaims: z.array(invalidClaimSchema),
		claimed: z.number().int().nonnegative(),
	}),
	examples: z.strictObject({
		kept: z.number().int().nonnegative(),
		leftOut: z.array(z.strictObject({ tag: z.string(), from: z.string(), reason: z.string() })),
	}),
	selection: z.strictObject({
		component: z.string().nullable(),
		complete: z.boolean(),
		reason: z.string(),
	}),
	firstPass: z
		.strictObject({
			reused: z.boolean(),
			reason: z.string(),
		})
		.optional(),
	cases: z.strictObject({
		total: z.number().int().nonnegative(),
		passed: z.number().int().nonnegative(),
		failed: z.array(z.strictObject({ id: z.string(), message: z.string() })),
		retried: z.array(z.string()),
		unstable: z.array(z.string()),
		skipped: z.number().int().nonnegative(),
	}),
	elapsedMs: z.number(),
};
export const packRunSchema = z.strictObject({
	...packReportShape,
	written: z.array(z.string()),
	removed: z.array(z.string()),
});
export const packCheckRunSchema = z.strictObject({
	...packReportShape,
	valid: z.boolean(),
	changed: z.array(z.string()),
	added: z.array(z.string()),
	removed: z.array(z.string()),
});
/** What `specimen-pack-check { fingerprintsOnly: true }` reports (`spec.md` §5.4). */
export const packFingerprintCheckRunSchema = z.strictObject({
	valid: z.boolean(),
	stale: z.array(
		z.strictObject({
			file: z.string().min(1),
			pattern: z.string().min(1),
			name: z.string().min(1),
			reason: z.literal('fingerprint'),
			tags: z.array(z.string().min(1)),
			origin: copyOriginSchema,
		})
	),
	changedTags: z.array(z.string().min(1)),
	elapsedMs: z.number(),
});
export const packExportRequestSchema = z.strictObject({
	directory: z
		.string()
		.min(1)
		.describe('The directory to write to. Other libraries in it are kept.'),
	revision: z
		.string()
		.regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/)
		.optional()
		.describe('The full Git commit hash to record in the catalog.'),
});
export const packExportRunSchema = z.strictObject({
	library: z.string().min(1),
	directory: z.string().min(1),
	digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
	files: z.array(z.string()),
	keptPackToml: z.boolean(),
});

export {
	noteAddRequestSchema,
	noteCheckRequestSchema,
	noteCheckResultSchema,
	noteEvidenceSchema,
	noteHistoryEntrySchema,
	noteListRequestSchema,
	noteListResultSchema,
	noteListStateSchema,
	noteMoveRequestSchema,
	noteOutcomeSchema,
	noteReopenRequestSchema,
	noteResolutionSchema,
	noteResolveRequestSchema,
	noteResolveResultSchema,
	noteResultSchema,
	noteSchema,
	noteStateSchema,
	noteSubjectSchema,
} from './note-schema.js';

const captureEntryKindSchema = z.enum(['component', 'story', 'job', 'gate']);
const captureLabelSchema = z
	.string()
	.regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/, 'Label must be a safe identifier')
	.refine(
		(value) => !/^set-[0-9a-f]{12}$/.test(value),
		'Label must not match a capture set id (set-<12 hex>)'
	)
	.refine(
		(value) =>
			!value.split('/').some((segment) => segment === '' || segment === '.' || segment === '..'),
		'Label must not contain empty or traversal path segments'
	);
export const captureFilterSchema = z.strictObject({
	ids: z.array(z.string().min(1)).optional().describe('Only these entry ids.'),
	file: z
		.string()
		.min(1)
		.optional()
		.describe('Only the stories of this file, relative to the project root.'),
	tags: z.array(z.string().min(1)).optional().describe('Only entries with any of these tags.'),
	match: z
		.string()
		.min(1)
		.optional()
		.describe('Only entries with this text in their id, title or name, in any case.'),
	kind: z
		.array(captureEntryKindSchema)
		.min(1)
		.optional()
		.describe('Only these kinds of entry. Pattern gates are skipped unless named here or by id.'),
});
export const captureSetRequestSchema = z
	.strictObject({
		ids: z
			.array(z.string().min(1))
			.min(1)
			.optional()
			.describe(
				'Entry ids to capture. Default: every entry but pattern gates, and jobs when no runner is configured.'
			),
		filter: captureFilterSchema
			.optional()
			.describe('Which entries to capture; every condition given must hold.'),
		context: captureRequestSchema.shape.context,
		checkpoint: z
			.string()
			.min(1)
			.optional()
			.describe(
				'Where in the scenario to look: mount, after-run (a story: after its play) or a named checkpoint. Default mount.'
			),
		label: captureLabelSchema
			.optional()
			.describe('A local name for the new set, such as main, to use where a set is asked for.'),
		axe: z
			.boolean()
			.optional()
			.describe('Run the accessibility check on each capture. Default true.'),
		timeoutMs: captureRequestSchema.shape.timeoutMs,
		workers: suiteRequestSchema.shape.workers,
	})
	.refine((value) => !(value.ids !== undefined && value.filter !== undefined), {
		message: 'Give ids or filter, not both.',
	});
export const captureRefSchema = z.strictObject({
	set: z.string().min(1),
	id: z.string().min(1),
});
export const captureSetRunSchema = z.strictObject({
	set: z.string().regex(/^set-[0-9a-f]{12}$/),
	label: z.string().nullable(),
	revision: z.string().nullable(),
	dirty: z.boolean().nullable(),
	counts: z.strictObject({
		captured: z.number().int().nonnegative(),
		unavailable: z.number().int().nonnegative(),
		axe: z.strictObject({
			passed: z.number().int().nonnegative(),
			failed: z.number().int().nonnegative(),
			incomplete: z.number().int().nonnegative(),
		}),
	}),
	unavailable: z.array(z.strictObject({ id: z.string(), reason: z.string() })),
	skipped: z.strictObject({
		jobs: z.number().int().nonnegative(),
		gates: z.number().int().nonnegative(),
		next: z.literal('specimen-job-run').optional(),
		gatesNext: z.literal('specimen-run').optional(),
		reason: z.string().min(1).optional(),
	}),
});
const compareDiffChannelSchema = z.enum(['dom', 'a11y', 'layout', 'styles', 'state', 'events']);
export const compareRequestSchema = z.strictObject({
	ids: z
		.array(z.string().min(1))
		.min(2, 'Provide 2 to 8 specimen ids to compare')
		.max(8, 'Provide 2 to 8 specimen ids to compare')
		.refine((ids) => new Set(ids).size === ids.length, 'Variant ids must be unique')
		.describe('The 2 to 8 entries to compare. Each is compared with the first.'),
	context: captureRequestSchema.shape.context,
	checkpoint: z
		.string()
		.min(1)
		.optional()
		.describe(
			'Where in the scenario to look: mount, after-run (a story: after its play) or a named checkpoint. Default mount.'
		),
	timeoutMs: captureRequestSchema.shape.timeoutMs,
	workers: suiteRequestSchema.shape.workers,
});
export const compareRunSchema = z.strictObject({
	set: z.string().regex(/^set-[0-9a-f]{12}$/),
	context: contextSchema,
	checkpoint: z.string().min(1),
	captures: z.array(
		z.strictObject({
			id: z.string().min(1),
			status: z.enum(['captured', 'unavailable']),
			axe: z.enum(['passed', 'warning', 'failed', 'not-run']),
			violations: z.array(z.string()),
			screenshot: z.string().min(1).nullable(),
			reason: z.string().min(1).optional(),
		})
	),
	differences: z.array(
		z.strictObject({
			id: z.string().min(1),
			against: z.string().min(1),
			status: z.enum(['changed', 'no-change-observed', 'insufficient-evidence']),
			channels: z.array(compareDiffChannelSchema),
		})
	),
	page: z.string().regex(/^compare\.html\?set=set-[0-9a-f]{12}$/),
});

const isoClockSchema = z
	.string()
	.refine(isValidIsoClock, 'Clock pin must be a calendar-valid ISO-8601 timestamp with timezone');

const specimenActionSchema = z.union([
	z.strictObject({ click: z.string().min(1) }),
	z.strictObject({ focus: z.string().min(1) }),
	z.strictObject({ hover: z.string().min(1) }),
	z.strictObject({ fill: z.string().min(1), value: z.string() }),
	z.strictObject({ press: z.string().min(1), target: z.string().min(1).optional() }),
]);

export const jobPinSchema = z.strictObject({
	clock: isoClockSchema
		.optional()
		.describe(
			"The page's time, as an ISO 8601 timestamp with a timezone such as 2026-03-02T09:00:00Z."
		),
});

export const jobCapturePointSchema = z.strictObject({
	after: z.string().min(1),
	name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
	before: z
		.array(z.strictObject({ action: specimenActionSchema }))
		.min(1)
		.optional(),
});

export const jobConfigSchema = z
	.strictObject({
		scenario: z.string().min(1),
		target: z.string().min(1),
		runner: z.string().min(1).optional(),
		pin: jobPinSchema.optional(),
		captures: z.array(jobCapturePointSchema).min(1),
	})
	.refine(
		(value) => new Set(value.captures.map((c) => c.name)).size === value.captures.length,
		'Job capture names must be unique'
	)
	.refine(
		(value) => new Set(value.captures.map((c) => c.after)).size === value.captures.length,
		'Job capture step descriptions must be unique'
	);

const pinnedBaselineSchema = z.strictObject({
	clock: z.string().min(1),
	random: z.literal('seeded'),
});

const jobCaptureStatusSchema = z.enum(['captured', 'unchanged', 'not-taken']);

const jobCaptureSummarySchema = z.strictObject({
	key: z.string().min(1),
	name: z.string().min(1),
	step: z.number().int().nonnegative(),
	status: jobCaptureStatusSchema,
	screenshot: z.string().min(1).nullable(),
	reason: z.string().min(1).optional(),
});

export const checkpointsRequestSchema = z.strictObject({
	id: z.string().min(1),
	checkpoints: z
		.array(z.string().min(1))
		.min(1)
		.refine((names) => new Set(names).size === names.length, 'Checkpoint names must be unique')
		.optional(),
	context: captureRequestSchema.shape.context,
	label: captureLabelSchema.optional(),
	axe: z.boolean().optional(),
	timeoutMs: captureRequestSchema.shape.timeoutMs,
	pin: jobPinSchema.optional(),
});

export const checkpointsRunSchema = z.strictObject({
	set: z.string().regex(/^set-[0-9a-f]{12}$/),
	label: z.string().nullable(),
	id: z.string().min(1),
	revision: z.string().nullable(),
	dirty: z.boolean().nullable(),
	pinned: pinnedBaselineSchema,
	captures: z.array(jobCaptureSummarySchema),
	counts: captureSetRunSchema.shape.counts,
});

const jobScenarioStepSchema = z.strictObject({
	step: z.number().int().positive(),
	command: z.string().min(1),
	description: z.string().optional(),
	input: z.record(z.string(), z.unknown()).optional(),
	expect: z.unknown().optional(),
	continueOnFailure: z.boolean().optional(),
});

const jobScenarioSchema = z
	.strictObject({
		job: z.string().min(1),
		name: z.string().optional(),
		description: z.string().optional(),
		fixture: z.unknown().optional(),
		steps: z.array(jobScenarioStepSchema).min(1),
	})
	.refine(
		(value) => value.steps.every((step, index) => step.step === index + 1),
		'Job scenario steps must be numbered sequentially starting at 1'
	);

export const jobCaptureSelectionSchema = z.union([
	z.number().int().positive(),
	z.strictObject({
		step: z.number().int().positive(),
		name: z
			.string()
			.regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/)
			.optional(),
		before: z
			.array(z.strictObject({ action: specimenActionSchema }))
			.min(1)
			.optional(),
	}),
]);

export const jobCreateRequestSchema = z.strictObject({
	id: z
		.string()
		.regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/)
		.describe('The id to give the job specimen.'),
	title: z
		.string()
		.min(1)
		.optional()
		.describe("Its title. Default: the one it has, else the scenario's name, else the id."),
	scenario: z
		.string()
		.min(1)
		.describe("The job's scenario file, relative to specimen.config.json."),
	module: z
		.string()
		.min(1)
		.describe('The module that mounts the app, relative to specimen.config.json.'),
	exportName: z.string().min(1).describe('The export of that module to mount.'),
	target: z
		.string()
		.min(1)
		.describe("The mounted specimen's named target that receives the app's commands."),
	runner: z.string().min(1).optional().describe('The registered runner to use. Default afd.'),
	pin: jobPinSchema.optional().describe('What to hold still in every run.'),
	captures: z
		.array(jobCaptureSelectionSchema)
		.min(1)
		.describe(
			'The scenario steps to capture, by number from 1, or with a name and what to do before.'
		),
});

const jobCreateEntryPatternSetupSchema = z
	.strictObject({
		library: z.string().min(1).optional(),
		pattern: z.string().min(1),
		setup: z.string().min(1),
	})
	.optional();

const jobCreateEntryContextsSchema = z
	.strictObject({
		viewport: z
			.strictObject({
				minWidth: z.number().int().min(1).max(8192).optional(),
				maxWidth: z.number().int().min(1).max(8192).optional(),
				minHeight: z.number().int().min(1).max(8192).optional(),
				maxHeight: z.number().int().min(1).max(8192).optional(),
			})
			.optional(),
		themes: z
			.array(z.enum(['dark', 'high-contrast', 'light']))
			.min(1)
			.max(3)
			.optional(),
		reason: z.string().min(1),
	})
	.optional();

export const jobCreateResultSchema = z.strictObject({
	written: z.string().min(1),
	entry: z.strictObject({
		id: z.string().min(1),
		title: z.string().min(1),
		module: z.string().min(1),
		exportName: z.string().min(1),
		kind: z.literal('job'),
		component: z.string().optional(),
		themes: themeSupportSchema.optional(),
		patternSetup: jobCreateEntryPatternSetupSchema,
		contexts: jobCreateEntryContextsSchema,
		job: jobConfigSchema,
	}),
});

export const jobRunRequestSchema = z.strictObject({
	id: z.string().min(1).describe("The job specimen's id, from specimen-list."),
	context: captureRequestSchema.shape.context,
	label: captureLabelSchema
		.optional()
		.describe('A local name for the new capture set, such as main.'),
	axe: z
		.boolean()
		.optional()
		.describe('Run the accessibility check at each captured step. Default true.'),
	timeoutMs: captureRequestSchema.shape.timeoutMs,
	pin: jobPinSchema
		.optional()
		.describe("What to hold still in this run, in place of the job's own pin."),
	scenario: jobScenarioSchema
		.optional()
		.describe('The scenario itself, when no jobSources module reads the file.'),
});

export const jobRunSchema = z.strictObject({
	set: z.string().regex(/^set-[0-9a-f]{12}$/),
	label: z.string().nullable(),
	id: z.string().min(1),
	job: z.string().min(1),
	scenario: z.string().min(1),
	status: z.enum(['passed', 'failed']),
	pinned: pinnedBaselineSchema,
	steps: z.array(
		z.strictObject({
			step: z.number().int().positive(),
			description: z.string().optional(),
			command: z.string().optional(),
			status: z.enum(['passed', 'failed', 'skipped']),
			error: z.string().optional(),
			capture: z
				.strictObject({
					key: z.string().min(1),
					name: z.string().min(1),
					status: jobCaptureStatusSchema,
					reason: z.string().min(1).optional(),
					actions: z.number().int().nonnegative().optional(),
				})
				.optional(),
		})
	),
	captures: z.array(jobCaptureSummarySchema),
	counts: captureSetRunSchema.shape.counts,
});

export * from './brief-schema.js';
export * from './card-schema.js';
export * from './decision-schema.js';
export * from './design-schema.js';
export * from './observe-schema.js';
export * from './page-check-schema.js';
export * from './panel-review-schema.js';
export * from './panel-schema.js';
export * from './pattern-fork-schema.js';
export * from './pattern-save-schema.js';
export * from './point-schema.js';
export * from './review-schema.js';
