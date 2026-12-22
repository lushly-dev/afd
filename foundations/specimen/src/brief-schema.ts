/** Zod schemas for `specimen-brief`: what a component library's pack says, in one short answer. */

import { z } from 'zod';

/** Bytes of JSON a brief stays under by default: agent shells cut a command's output near 30,000. */
export const BRIEF_DEFAULT_BYTES = 28_000;

export const briefRequestSchema = z.strictObject({
	tags: z
		.array(z.string().min(1).max(100))
		.max(128)
		.optional()
		.describe(
			'Components to brief, all of a page at once: a tag (violet-button) or its short name (button). With no tags and no file, every component is listed with its summary.'
		),
	file: z
		.string()
		.min(1)
		.optional()
		.describe(
			'A source file in the project whose components are briefed too, relative to the project root.'
		),
	packs: z
		.array(z.string().min(1))
		.min(1)
		.max(16)
		.optional()
		.describe(
			"Component packs to read instead of the project's own and its dependencies': directories holding data/ and rules/, or packages that ship one. Outside the repository, only the command line reads them."
		),
	detail: z
		.enum(['brief', 'full'])
		.optional()
		.describe(
			'full adds CSS properties, every example, rules about single attributes, patterns and the long description. Default brief.'
		),
	excludeRules: z
		.array(z.string().min(1).max(200))
		.max(64)
		.optional()
		.describe('Shared rules to leave out, as <id> or <library>/<id>.'),
	maxBytes: z
		.number()
		.int()
		.min(2_000)
		.max(1_000_000)
		.optional()
		.describe(`Bytes of JSON to stay under. Default ${BRIEF_DEFAULT_BYTES}.`),
});

/** One component. Every fact is a line of text; `about` says what an unmarked one rests on. */
export const briefComponentSchema = z.strictObject({
	/** Named only when more than one library answered. */
	library: z.string().optional(),
	import: z.string().optional(),
	/** Absent when stable. */
	status: z.enum(['preview', 'deprecated']).optional(),
	replacedBy: z.string().optional(),
	summary: z.string().optional(),
	/** The document's form submits its value. */
	formAssociated: z.string().optional(),
	attributes: z.array(z.string()).optional(),
	slots: z.array(z.string()).optional(),
	events: z.array(z.string()).optional(),
	commands: z.array(z.string()).optional(),
	cssProperties: z.array(z.string()).optional(),
	role: z.array(z.string()).optional(),
	usage: z.array(z.string()).optional(),
	a11y: z.array(z.string()).optional(),
	example: z.string().optional(),
	examples: z.array(z.string()).optional(),
	themes: z.array(z.string()).optional(),
	patterns: z.array(z.string()).optional(),
	detail: z.string().optional(),
	/** What the library has not written or shown for it. */
	missing: z.array(z.string()).optional(),
});

export const briefResultSchema = z.strictObject({
	/** How to read the rest. */
	about: z.string(),
	libraries: z.array(
		z.strictObject({
			library: z.string(),
			title: z.string().optional(),
			package: z.string().optional(),
			version: z.string().optional(),
			/** The pack's directory, relative to the project root. */
			pack: z.string(),
		})
	),
	components: z.record(z.string(), briefComponentSchema).optional(),
	rules: z
		.array(
			z.strictObject({
				id: z.string(),
				text: z.string(),
				/** The briefed components it applies to; absent when it applies to them all. */
				for: z.array(z.string()).optional(),
			})
		)
		.optional(),
	/** Every component as `tag: summary`, when neither tags nor a file were given. */
	catalog: z.array(z.string()).optional(),
	unknown: z.array(
		z.strictObject({
			name: z.string(),
			/** The name fits every one of `nearest`, so none was chosen. */
			ambiguous: z.literal(true).optional(),
			nearest: z.array(z.string()),
		})
	),
	omitted: z.array(
		z.strictObject({
			what: z.string(),
			/** The call that returns it. */
			get: z.string(),
			tags: z.array(z.string()).optional(),
		})
	),
	/** Packs that were found and could not be used. */
	problems: z.array(z.strictObject({ pack: z.string(), code: z.string(), message: z.string() })),
});
