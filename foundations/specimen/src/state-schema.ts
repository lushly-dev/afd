import { z } from 'zod';

/** One record of a play's declared state, as `channels.evidence.state` holds it (`component-state@1`). */
export const stateRecordSchema = z.discriminatedUnion('kind', [
	z.strictObject({
		kind: z.enum(['person', 'script']),
		tag: z.string(),
		element: z.number().int().nonnegative(),
		property: z.string(),
		before: z.unknown(),
		after: z.unknown(),
		assigned: z.unknown().optional(),
		siblings: z
			.record(z.string(), z.strictObject({ before: z.unknown(), after: z.unknown() }))
			.optional(),
		events: z.array(z.strictObject({ type: z.string(), detail: z.unknown() })),
		form: z.strictObject({ before: z.array(z.unknown()), after: z.array(z.unknown()) }).optional(),
	}),
	z.strictObject({
		kind: z.literal('claim'),
		tag: z.string(),
		element: z.number().int().nonnegative(),
		property: z.string(),
		checked: z.boolean(),
	}),
]);
