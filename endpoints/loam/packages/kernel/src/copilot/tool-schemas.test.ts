/**
 * `objectTopLevel` (4.5): a tool's input schema with a plain object at its top level. OpenAI's Chat Completions refuses
 * a whole request (`invalid_function_parameters`) when any one tool's schema has `oneOf`, `anyOf`, `allOf`, `enum`,
 * `const` or `not` at its top level, which `popover-open`'s union did. Phase 8's Trial B found it; `copilot.test.ts`
 * checks every listed tool of a real kernel.
 */

import { describe, expect, it } from 'vitest';
import { listTools, objectTopLevel } from './labels.js';

/** `popover-open`'s shape: a union of two closed objects told apart by `kind`. */
const POPOVER = {
	type: 'object',
	anyOf: [
		{
			type: 'object',
			properties: {
				anchor: { type: 'string' },
				kind: { type: 'string', const: 'info' },
				title: { type: 'string' },
				body: { type: 'string' },
			},
			required: ['anchor', 'kind', 'body'],
			additionalProperties: false,
		},
		{
			type: 'object',
			properties: {
				anchor: { type: 'string' },
				kind: { type: 'string', const: 'menu' },
				label: { type: 'string' },
				items: { type: 'array', minItems: 1 },
			},
			required: ['anchor', 'kind', 'items'],
			additionalProperties: false,
		},
	],
};

describe('objectTopLevel', () => {
	it('lists a union input as one closed object: properties merged, kind as an enum, shared fields required', () => {
		const [tool] = listTools(
			[{ name: 'popover-open', description: 'Open a popover', inputSchema: POPOVER }],
			() => false,
			() => undefined,
			10
		);
		expect(tool?.inputSchema).toEqual({
			type: 'object',
			properties: {
				anchor: { type: 'string' },
				kind: { type: 'string', enum: ['info', 'menu'] },
				title: { type: 'string' },
				body: { type: 'string' },
				label: { type: 'string' },
				items: { type: 'array', minItems: 1 },
			},
			required: ['anchor', 'kind'],
			additionalProperties: false,
		});
	});

	it('merges allOf parts whole, and leaves the object open when any variant is', () => {
		expect(
			objectTopLevel({
				allOf: [
					{ type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
					{ type: 'object', properties: { b: { type: 'number' } }, required: ['b'] },
				],
			})
		).toEqual({
			type: 'object',
			properties: { a: { type: 'string' }, b: { type: 'number' } },
			required: ['a', 'b'],
		});
		const merged = objectTopLevel({
			oneOf: [
				{ type: 'object', properties: { x: { type: 'string' } }, additionalProperties: false },
				{ type: 'object', properties: { x: { type: 'number' } } },
			],
		});
		expect(merged.properties).toEqual({ x: { anyOf: [{ type: 'string' }, { type: 'number' }] } });
		expect('additionalProperties' in merged).toBe(false);
		expect('required' in merged).toBe(false);
	});

	it("merges a property named as one of Object's own members as a property, never the prototype's", () => {
		const merged = objectTopLevel({
			oneOf: [
				{ type: 'object', properties: { constructor: { type: 'string' } } },
				{ type: 'object', properties: { toString: { type: 'number' } } },
			],
		});
		expect(merged.properties).toEqual({
			constructor: { type: 'string' },
			toString: { type: 'number' },
		});
	});

	it('keeps a property named __proto__ that only a variant gives, as its own key', () => {
		const merged = objectTopLevel({
			oneOf: [
				{ type: 'object', properties: { kind: { type: 'string' } } },
				// As a manifest's JSON gives it: `__proto__` its own key, which a literal here would not make.
				JSON.parse('{"type":"object","properties":{"__proto__":{"type":"boolean"}}}'),
			],
		});
		expect(Object.entries(merged.properties as object)).toEqual([
			['kind', { type: 'string' }],
			['__proto__', { type: 'boolean' }],
		]);
	});

	it('passes a plain object through as it is', () => {
		const plain = { type: 'object', properties: {} };
		expect(objectTopLevel(plain)).toBe(plain);
		expect(objectTopLevel({ properties: {} })).toEqual({ type: 'object', properties: {} });
	});
});
