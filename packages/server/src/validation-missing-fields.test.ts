import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { validateInputEnhanced } from './validation.js';

/** `title` is always absent, so the input is invalid; `field` is absent too, and never required. */
function missingWith(field: z.ZodType): string[] | undefined {
	const schema = z.object({ title: z.string(), field });
	expect(schema.safeParse({ title: 'Report' }).success).toBe(true);
	return validateInputEnhanced(schema, {}).missingFields;
}

describe('missingFields', () => {
	it.each([
		['optional', z.number().optional()],
		['default', z.number().default(5)],
	])('leaves out an absent %s field', (_name, field) => {
		expect(missingWith(field)).toEqual(['title']);
	});

	it.each([
		['default().nullable()', z.number().default(5).nullable()],
		['optional().nullable()', z.number().optional().nullable()],
		['default().readonly()', z.array(z.string()).default([]).readonly()],
		['prefault()', z.number().prefault(5)],
	])('leaves out an absent field declared %s', (_name, field) => {
		expect(missingWith(field), 'a field the caller may omit was reported missing').toEqual([
			'title',
		]);
	});

	// Pins agreement with `required` in Zod's input JSON Schema. A plain `catch()` stays listed as
	// before; whether it should be is undecided (#5701).
	it.each([
		['transform()', z.string().transform((value) => value.trim()), ['title', 'field']],
		['catch()', z.number().catch(5), ['title', 'field']],
		['default().catch()', z.number().default(5).catch(6), ['title']],
		['preprocess()', z.preprocess((value) => value ?? 5, z.number()), ['title', 'field']],
		['preprocess() to a default', z.preprocess((value) => value, z.number().default(5)), ['title']],
	])('agrees with the JSON Schema on an absent field declared %s', (_name, field, expected) => {
		const schema = z.object({ title: z.string(), field });
		expect(z.toJSONSchema(schema, { io: 'input' }).required).toEqual(expected);
		expect(validateInputEnhanced(schema, {}).missingFields).toEqual(expected);
	});
});
