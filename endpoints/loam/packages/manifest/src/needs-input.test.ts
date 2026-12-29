/**
 * One "needs input" for the palette, a chord and New (documents specification, 2.1; step 11's re-check): the
 * shape alone, which the kernel reads in first paint, and the manifest's rule, which adds the validator's
 * parse of `{}`. Where the shape decides, both agree; a `oneOf` that `{}` meets twice only the parse sees. A
 * branch's `required` counts only with the branch's `type`, the one form the input-schema rule accepts.
 */

import { describe, expect, it } from 'vitest';
import { inputSchemaProblem, needsInput, needsInputBeyondDocument } from './core-rules.js';
import { needsInputBeyondDocumentShape, needsInputShape } from './needs-input.js';

const object = (extra: object) => ({
	type: 'object',
	properties: { a: { type: 'string' }, b: { type: 'string' } },
	...extra,
});
const requires = (name: string) => ({
	type: 'object',
	properties: { [name]: { type: 'string' } },
	required: [name],
});

describe('needsInputShape and needsInput', () => {
	const table: Array<[string, unknown, boolean]> = [
		['an empty object', object({}), false],
		['a required property', object({ required: ['a'] }), true],
		['minProperties 1', object({ minProperties: 1 }), true],
		['minProperties 0', object({ minProperties: 0 }), false],
		['required in every anyOf branch', object({ anyOf: [requires('a'), requires('b')] }), true],
		['required in every oneOf branch', object({ oneOf: [requires('a'), requires('b')] }), true],
		['an anyOf branch {} meets', object({ anyOf: [requires('a'), { type: 'object' }] }), false],
		['required in an allOf branch', object({ allOf: [requires('a')] }), true],
		[
			'minProperties in an allOf branch',
			object({ allOf: [{ type: 'object', minProperties: 1 }] }),
			true,
		],
		['required two levels down', object({ allOf: [{ anyOf: [requires('a')] }] }), true],
		[
			'required through repeated references',
			object({
				$defs: { input: requires('a') },
				anyOf: [{ $ref: '#/$defs/input' }, { $ref: '#/$defs/input' }],
			}),
			true,
		],
		['a path, read later', 'schemas/x.json', false],
	];
	it.each(table)('%s', (_name, schema, needs) => {
		expect(inputSchemaProblem(schema)).toBeUndefined();
		expect(needsInputShape(schema)).toBe(needs);
		expect(needsInput(schema)).toBe(needs);
	});

	it('stops at a cycle and checks the other branches', () => {
		expect(needsInputShape({ $ref: '#' })).toBe(false);
		expect(needsInputShape({ allOf: [{ $ref: '#' }, requires('a')] })).toBe(true);
	});

	it('revisits a mutual reference when another branch requires input', () => {
		const a = { $ref: '#/$defs/a' };
		const b = { $ref: '#/$defs/b' };
		expect(
			needsInputShape({ $defs: { a: { allOf: [b, requires('a')] }, b: a }, anyOf: [a, b] })
		).toBe(true);
	});

	it('adds the parse for what the shape cannot see: a `oneOf` that `{}` meets twice', () => {
		const schema = object({ oneOf: [{ type: 'object' }, { type: 'object' }] });
		expect(inputSchemaProblem(schema)).toBeUndefined();
		expect(needsInputShape(schema)).toBe(false);
		expect(needsInput(schema)).toBe(true);
	});
});

describe('needsInputBeyondDocumentShape and needsInputBeyondDocument', () => {
	const doc = (docSchema: Record<string, unknown> = { type: 'string' }, extra: object = {}) => ({
		type: 'object',
		properties: { document: docSchema },
		required: ['document'],
		additionalProperties: false,
		...extra,
	});

	it.each<[string, unknown, boolean]>([
		[
			'checklist-document shape (minLength 1, maxLength 128, description)',
			doc({ type: 'string', minLength: 1, maxLength: 128, description: 'Document id' }),
			false,
		],
		[
			'document string with title and examples',
			doc({ type: 'string', title: 'Doc', examples: ['doc_1'] }),
			false,
		],
		[
			'document with optional extra property',
			{ ...doc(), properties: { document: { type: 'string' }, note: { type: 'string' } } },
			false,
		],
		[
			'document not in required',
			{ type: 'object', properties: { document: { type: 'string' } }, additionalProperties: false },
			false,
		],
		[
			'extra required property',
			{
				...doc(),
				properties: { document: { type: 'string' }, item: { type: 'string' } },
				required: ['document', 'item'],
			},
			true,
		],
		[
			'missing properties.document',
			{ type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false },
			true,
		],
		['document minLength > 1', doc({ type: 'string', minLength: 2 }), true],
		['document maxLength < 128', doc({ type: 'string', maxLength: 64 }), true],
		['document with pattern (fails closed)', doc({ type: 'string', pattern: '^doc_' }), true],
		['document with format (fails closed)', doc({ type: 'string', format: 'uuid' }), true],
		['document with enum (fails closed)', doc({ type: 'string', enum: ['a'] }), true],
		['document with const (fails closed)', doc({ type: 'string', const: 'a' }), true],
		[
			'required extra in allOf',
			doc(
				{ type: 'string' },
				{
					allOf: [{ type: 'object', properties: { item: { type: 'string' } }, required: ['item'] }],
				}
			),
			true,
		],
		[
			'only document required in allOf',
			doc({ type: 'string' }, { allOf: [{ type: 'object', required: ['document'] }] }),
			false,
		],
		['a path string, read later', 'schemas/checklist-document.input.json', false],
		[
			'allOf branch imposing pattern on properties.document fails closed',
			doc(
				{ type: 'string' },
				{
					allOf: [
						{
							type: 'object',
							properties: { document: { type: 'string', pattern: '^d+$' } },
						},
					],
				}
			),
			true,
		],
	])('%s', (_name, schema, needs) => {
		expect(needsInputBeyondDocumentShape(schema)).toBe(needs);
		expect(needsInputBeyondDocument(schema)).toBe(needs);
	});

	it('catches root validator rules the shape cannot see (oneOf met twice)', () => {
		const schema = doc({ type: 'string' }, { oneOf: [{ type: 'object' }, { type: 'object' }] });
		expect(needsInputBeyondDocumentShape(schema)).toBe(false);
		expect(needsInputBeyondDocument(schema)).toBe(true);
	});

	it('fails closed on anyOf/oneOf branch document constraints and $ref composition branches', () => {
		const anyOfSplit = doc(
			{ type: 'string', minLength: 1, maxLength: 128 },
			{
				anyOf: [
					{
						type: 'object',
						properties: { document: { type: 'string', pattern: '^(d+|doc_[a-f0-9]+)$' } },
					},
					{ type: 'object', properties: { other: { type: 'string' } }, required: ['other'] },
				],
			}
		);
		expect(needsInputBeyondDocumentShape(anyOfSplit)).toBe(true);
		expect(needsInputBeyondDocument(anyOfSplit)).toBe(true);

		const oneOfOverlap = doc(
			{ type: 'string' },
			{
				oneOf: [
					{ type: 'object' },
					{ type: 'object', properties: { document: { type: 'string', pattern: '^doc_z' } } },
				],
			}
		);
		expect(needsInputBeyondDocumentShape(oneOfOverlap)).toBe(true);
		expect(needsInputBeyondDocument(oneOfOverlap)).toBe(true);

		const refBranch = {
			...doc({ type: 'string' }, { allOf: [{ $ref: '#/$defs/docPattern' }] }),
			$defs: {
				docPattern: {
					type: 'object',
					properties: { document: { type: 'string', pattern: '^(d+|doc_[a-f0-9]+)$' } },
				},
			},
		};
		expect(needsInputBeyondDocumentShape(refBranch)).toBe(true);
		expect(needsInputBeyondDocument(refBranch)).toBe(true);
	});
});
