import { z } from 'zod';
import {
	PACK_TEXT_LIMITS,
	packAppliesToSchema,
	packIdentifier,
	packText,
	TEXT_INVALID,
	TEXT_TOO_LONG,
} from './pack-schema.js';
import { guidePatternClaimSchema, implementationContextsSchema } from './pattern-schema.js';

/**
 * Authored guidance, as a library's guide files state it. These are separate from the pack's
 * records: a guide carries no basis, since a statement's basis is decided when the pack is built.
 * This module loads Zod, so only a project with a `guides` key imports it.
 */
const statement = z.strictObject({
	id: packIdentifier('id'),
	text: packText(PACK_TEXT_LIMITS.statement),
	/** The attributes, properties, slots, events, CSS properties or commands the statement names. */
	members: z.array(z.string().min(1).max(100).regex(/^\S+$/)).min(1).max(32).optional(),
});

/** How a text check marks its issue, for the loader, which does not import Zod itself. */
export const guideMarkers = { TEXT_TOO_LONG, TEXT_INVALID };

/** A property, event or method name as the manifest gives it. */
const memberName = z.string().min(1).max(100).regex(/^\S+$/);
/** The other event of the native pair, which a declaration may list beside its own. */
const nativePair = z.enum(['input', 'change']);
/** What every declared property says: how it is read, announced and set by a person. */
const stateFields = {
	/** The public property that holds the state. */
	property: memberName,
	/** The event a person's change of it emits from the host. */
	event: memberName,
	/** `input` or `change`, emitted beside `event` for the same action, as a native field does. */
	also: z.array(nativePair).min(1).max(2).meta({ uniqueItems: true }).optional(),
	/** Public methods that act as a person for the property and may announce; any other is a script's write. */
	personMethods: z.array(memberName).min(1).max(16).meta({ uniqueItems: true }).optional(),
};
const unique = (items: readonly string[] | undefined) =>
	items === undefined || new Set(items).size === items.length;

/**
 * A value a form holds, bound by `bindControl`: Controls' `ControlContract` as JSON, without
 * `secret`, which an application marks.
 */
const controlStateSchema = z
	.strictObject({
		binds: z.literal('control'),
		...stateFields,
		kind: z.enum(['text', 'number', 'boolean', 'choice', 'choices']),
		label: z
			.union([
				z.literal('slot'),
				z.strictObject({ property: memberName }),
				z.strictObject({ attribute: memberName }),
			])
			.optional(),
		choices: z
			.union([
				z.strictObject({
					property: memberName,
					valueKey: memberName.optional(),
					labelKey: memberName.optional(),
				}),
				z.strictObject({
					selector: z.string().min(1).max(200),
					valueProperty: memberName.optional(),
					valueAttribute: memberName.optional(),
					labelProperty: memberName.optional(),
					labelAttribute: memberName.optional(),
				}),
			])
			.optional(),
		descriptionProperty: memberName.optional(),
		errorProperty: memberName.optional(),
		disabledProperty: memberName.optional(),
		readOnlyProperty: memberName.optional(),
		requiredProperty: memberName.optional(),
		minProperty: memberName.optional(),
		maxProperty: memberName.optional(),
		maxLengthProperty: memberName.optional(),
		format: z.enum(['email', 'date', 'time', 'color']).optional(),
	})
	.refine((value) => !['choice', 'choices'].includes(value.kind) || value.choices !== undefined, {
		message: 'A choice or choices control names where its choices are read',
		path: ['choices'],
	})
	.meta({
		if: { properties: { kind: { enum: ['choice', 'choices'] } }, required: ['kind'] },
		// biome-ignore lint/suspicious/noThenProperty: JSON Schema's `if`/`then` keywords, never awaited
		then: { required: ['choices'] },
	});

/**
 * A disclosure, position or part of a value, bound by `bindViewState`. An overlay's `open` is
 * `lifecycle`: a script's write echoes, and every other change carries one of its `reasons`.
 */
const viewStateSchema = z
	.strictObject({
		binds: z.literal('view'),
		...stateFields,
		lifecycle: z.literal(true).optional(),
		/** The `reason` values a change other than a script's write can carry. */
		reasons: z.array(memberName).min(1).max(16).meta({ uniqueItems: true }).optional(),
	})
	.refine((value) => (value.lifecycle === undefined) === (value.reasons === undefined), {
		message: 'A lifecycle entry lists its reasons, and only a lifecycle entry has them',
		path: ['reasons'],
	})
	.refine((value) => unique(value.reasons), { message: 'List each reason once', path: ['reasons'] })
	.meta({ dependentRequired: { lifecycle: ['reasons'], reasons: ['lifecycle'] } });

const stateEntrySchema = z
	.discriminatedUnion('binds', [controlStateSchema, viewStateSchema])
	.refine((value) => !value.also?.includes(value.event as 'input' | 'change'), {
		message: 'List under also only the other event of the pair, not the entry’s own event',
		path: ['also'],
	})
	.refine((value) => unique(value.also) && unique(value.personMethods), {
		message: 'List each event and method at most once',
	});

/** The properties a component declares as state, one entry each. */
const stateSchema = z
	.array(stateEntrySchema)
	.min(1)
	.max(16)
	.refine((items) => unique(items.map((item) => item.property)), 'Declare each property once')
	.refine(
		(items) => items.filter((item) => item.binds === 'control').length <= 1,
		'Declare at most one control entry: one element is one control'
	);

/** One component's guidance. */
export const guideComponentSchema = z
	.strictObject({
		tag: packIdentifier('tag'),
		summary: packText(PACK_TEXT_LIMITS.summary).optional(),
		status: z.enum(['stable', 'preview', 'deprecated']).optional(),
		replacedBy: packIdentifier('tag').optional(),
		usage: z.array(statement).max(64).optional(),
		a11y: z.array(statement).max(64).optional(),
		/**
		 * Its roles in states a capture does not show, such as an open popup's. A role a capture
		 * observes in the default state takes the place of the one written here.
		 */
		roles: z
			.array(
				z.strictObject({
					state: packIdentifier('state'),
					role: packIdentifier('role'),
					/** How it gets its accessible name, such as `from the label attribute`. */
					name: packText(PACK_TEXT_LIMITS.summary).optional(),
				})
			)
			.max(16)
			.optional(),
		detail: packText(PACK_TEXT_LIMITS.detail, 'multi').optional(),
		implements: z
			.array(guidePatternClaimSchema)
			.max(16)
			.refine((items) => {
				const keys = items.map((item) =>
					typeof item === 'string' ? `\0${item}` : `${item.library}\0${item.pattern}`
				);
				return new Set(keys).size === keys.length;
			}, 'List each implemented pattern at most once')
			.meta({ uniqueItems: true })
			.optional(),
		contexts: implementationContextsSchema.optional(),
		/** The state it holds, which a script sets and a person's change announces. */
		state: stateSchema.optional(),
		/** Why it declares no state, in place of `state`. */
		stateless: packText(PACK_TEXT_LIMITS.statement).optional(),
	})
	.refine(
		(value) => value.replacedBy === undefined || value.status === 'deprecated',
		'Only a deprecated component names its replacement'
	)
	.refine((value) => value.state === undefined || value.stateless === undefined, {
		message: 'Give state or stateless, not both',
		path: ['stateless'],
	})
	.refine(
		(value) => new Set(value.roles?.map((item) => item.state)).size === (value.roles?.length ?? 0),
		{ message: 'Give one role per state; a record keeps one', path: ['roles'] }
	)
	.meta({
		anyOf: [
			{ not: { required: ['replacedBy'] } },
			{ properties: { status: { const: 'deprecated' } }, required: ['status'] },
		],
		not: { required: ['state', 'stateless'] },
	});

/** Rules stated once, each saying what it applies to: tags, or any component with an attribute. */
export const guideRulesSchema = z.strictObject({
	rules: z
		.array(
			z.strictObject({
				id: packIdentifier('id'),
				text: packText(PACK_TEXT_LIMITS.statement),
				appliesTo: packAppliesToSchema,
			})
		)
		.max(512),
});

export type GuideComponent = z.infer<typeof guideComponentSchema>;
/** One declared property of a component's `state`. */
export type GuideStateEntry = NonNullable<GuideComponent['state']>[number];
export type GuideRules = z.infer<typeof guideRulesSchema>;

/** JSON Schema (draft 2020-12) for each guide file kind, as committed under `schema/guide/`. */
export function guideJsonSchemas(): Record<'component' | 'rules', unknown> {
	const draft = (schema: z.ZodType, title: string) => ({
		title,
		...(z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>),
	});
	return {
		component: draft(guideComponentSchema, 'Specimen guide: one component'),
		rules: draft(guideRulesSchema, 'Specimen guide: shared rules'),
	};
}
