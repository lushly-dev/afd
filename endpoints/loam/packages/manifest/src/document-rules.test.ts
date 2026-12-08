/**
 * P7-C1 (phase 7 specification, 13.1 and 13.2): the flat schema a kit table's `row_schema` and a trigger's `schema` are
 * held to, read directly. The manifest's own cases (kit types, `ui.automations`, their refusals and their version) are
 * `profile-cases.json`'s `p7-c1-*`, which `profile.test.ts` runs.
 */

import { describe, expect, it } from 'vitest';
import { FLAT_SCHEMA_LIMITS, flatSchemaProblem, isKitDocumentType } from './document-rules.js';

const flat = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
	type: 'object',
	properties,
	additionalProperties: false,
	...extra,
});

describe('P7-C1: the flat schema (13.1)', () => {
	it('P7-C1: admits an object of scalar properties with their bounds, enums, titles and required names', () => {
		expect(
			flatSchemaProblem(
				flat(
					{
						name: { type: 'string', title: 'Name', maxLength: 200 },
						count: { type: 'integer', minimum: 0, maximum: 99 },
						price: { type: 'number', minimum: 0 },
						unit: { type: 'string', enum: ['kg', 'each'] },
						size: { type: 'integer', enum: [1, 2, 3] },
						done: { type: 'boolean' },
					},
					{ required: ['name'] }
				)
			)
		).toBeUndefined();
	});

	it.each([
		['not a table', [], ''],
		['an unknown root key', flat({ a: { type: 'string' } }, { $defs: {} }), '/$defs'],
		[
			'a root that is not an object',
			{ ...flat({ a: { type: 'string' } }), type: 'array' },
			'/type',
		],
		[
			'an open root',
			{ ...flat({ a: { type: 'string' } }), additionalProperties: true },
			'/additionalProperties',
		],
		['no properties', flat({}), '/properties'],
		[
			'too many properties',
			flat(
				Object.fromEntries(
					Array.from({ length: FLAT_SCHEMA_LIMITS.properties + 1 }, (_, i) => [
						`p${i}`,
						{ type: 'string' },
					])
				)
			),
			'/properties',
		],
		['a name with a space', flat({ 'an item': { type: 'string' } }), '/properties/an item'],
		['a nested object', flat({ a: { type: 'object' } }), '/properties/a/type'],
		['an array', flat({ a: { type: 'array' } }), '/properties/a/type'],
		['a pattern', flat({ a: { type: 'string', pattern: '^x$' } }), '/properties/a/pattern'],
		[
			'an enum of the wrong type',
			flat({ a: { type: 'integer', enum: ['x'] } }),
			'/properties/a/enum',
		],
		[
			'an enum value that is not an identifier',
			flat({ a: { type: 'string', enum: ['a b'] } }),
			'/properties/a/enum',
		],
		[
			'an enum value twice',
			flat({ a: { type: 'string', enum: ['x', 'x'] } }),
			'/properties/a/enum',
		],
		[
			'minimum over maximum',
			flat({ a: { type: 'number', minimum: 2, maximum: 1 } }),
			'/properties/a',
		],
		['a bound on a string', flat({ a: { type: 'string', minimum: 1 } }), '/properties/a/minimum'],
		[
			'maxLength on a number',
			flat({ a: { type: 'number', maxLength: 3 } }),
			'/properties/a/maxLength',
		],
		[
			'maxLength past 4,096',
			flat({ a: { type: 'string', maxLength: 4097 } }),
			'/properties/a/maxLength',
		],
		[
			'a title past 80',
			flat({ a: { type: 'string', title: 'x'.repeat(81) } }),
			'/properties/a/title',
		],
		['an unknown required name', flat({ a: { type: 'string' } }, { required: ['b'] }), '/required'],
		[
			'a required name twice',
			flat({ a: { type: 'string' } }, { required: ['a', 'a'] }),
			'/required',
		],
	])('P7-C1: refuses %s', (_name, schema, pointer) => {
		const problem = flatSchemaProblem(schema);
		expect(problem).toBeDefined();
		expect(problem?.[0].startsWith(pointer)).toBe(true);
	});

	it('P7-C1: counts a title in code points, as JSON Schema does', () => {
		expect(
			flatSchemaProblem(flat({ a: { type: 'string', title: '🍎'.repeat(80) } }))
		).toBeUndefined();
		expect(flatSchemaProblem(flat({ a: { type: 'string', title: '🍎'.repeat(81) } }))?.[0]).toBe(
			'/properties/a/title'
		);
	});

	it('P7-C1: tells a kit type from a native one by its editor', () => {
		expect(
			isKitDocumentType({ id: 'list', title: 'List', editor: { kit: 'table' } } as never)
		).toBe(true);
		expect(
			isKitDocumentType({ id: 'note', title: 'Note', editor: { element: 'x-note' } } as never)
		).toBe(false);
	});
});
