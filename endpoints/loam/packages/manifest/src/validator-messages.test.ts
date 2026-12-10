/**
 * `messageOf` against Ajv's own messages (#3141): the page's validator is compiled without them, and a
 * refusal quotes `messageOf`'s instead, so the two must stay the same string for every keyword.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { AJV_OPTIONS, compileValidators, readSchema, schemaAjv } from '../scripts/compile.mjs';
import type { ValidatorError } from './validator-errors.js';
import { messageOf } from './validator-messages.js';

const require = createRequire(import.meta.url);
const Ajv2020 = require('ajv/dist/2020').default;

type Validate = ((data: unknown) => boolean) & { errors?: ValidatorError[] | null };

/** A schema and an instance it refuses, for each keyword a generated validator reports. */
const KEYWORDS: Readonly<Record<string, readonly [Record<string, unknown>, unknown]>> = {
	additionalProperties: [{ type: 'object', additionalProperties: false }, { a: 1 }],
	unevaluatedProperties: [{ type: 'object', unevaluatedProperties: false }, { a: 1 }],
	const: [{ const: 'a' }, 'b'],
	enum: [{ enum: ['a', 'b'] }, 'c'],
	'false schema': [{ type: 'object', properties: { a: false } }, { a: 1 }],
	not: [{ not: { const: 'a' } }, 'a'],
	anyOf: [{ anyOf: [{ type: 'string' }, { type: 'number' }] }, true],
	oneOf: [{ oneOf: [{ type: 'string' }, { const: 'a' }] }, 'a'],
	propertyNames: [{ type: 'object', propertyNames: { pattern: '^a' } }, { b: 1 }],
	maxItems: [{ type: 'array', maxItems: 1 }, [1, 2]],
	minItems: [{ type: 'array', minItems: 2 }, [1]],
	maxLength: [{ type: 'string', maxLength: 1 }, 'ab'],
	minLength: [{ type: 'string', minLength: 3 }, 'ab'],
	maxProperties: [
		{ type: 'object', maxProperties: 1 },
		{ a: 1, b: 2 },
	],
	minProperties: [{ type: 'object', minProperties: 2 }, { a: 1 }],
	maximum: [{ type: 'number', maximum: 1 }, 2],
	minimum: [{ type: 'number', minimum: 1 }, 0],
	exclusiveMaximum: [{ type: 'number', exclusiveMaximum: 1 }, 1],
	exclusiveMinimum: [{ type: 'number', exclusiveMinimum: 1 }, 1],
	type: [{ type: ['object', 'null'] }, 1],
	required: [{ type: 'object', properties: { a: {} }, required: ['a'] }, {}],
	pattern: [{ type: 'string', pattern: '^\\.[a-z]+\\\\$' }, 'x'],
	uniqueItems: [{ type: 'array', uniqueItems: true }, [1, 2, 1]],
	// Parsed, as a `then` key in a literal reads as a thenable to the linter.
	if: [JSON.parse('{ "if": { "const": 1 }, "then": { "const": 2 } }'), 1],
};

const withoutMessage = ({ message: _message, ...error }: ValidatorError): ValidatorError => error;

function expectAjvMessages(errors: readonly ValidatorError[]): void {
	for (const error of errors) {
		expect(error.message, error.keyword).toBeTypeOf('string');
		expect(messageOf(withoutMessage(error)), JSON.stringify(error)).toBe(error.message);
	}
}

describe('messageOf', () => {
	it('knows every keyword a generated validator reports', () => {
		const used = new Set<string>();
		for (const code of Object.values(compileValidators())) {
			for (const [, keyword] of code.matchAll(/keyword:"([^"]+)"/g)) used.add(keyword as string);
			for (const [, keyword] of code.matchAll(/__e[l]?\(vErrors,[^,]+,"([^"]+)"/g))
				used.add(keyword as string);
			for (const [, keyword] of code.matchAll(/__f\(validate\d+,[^,]+,"([^"]+)"/g))
				used.add(keyword as string);
			if (code.includes('__eq(')) used.add('required');
			if (code.includes('__et(')) used.add('type');
			if (code.includes('__ep(')) used.add('pattern');
		}
		expect(used.size).toBeGreaterThan(15);
		expect([...used].filter((keyword) => !Object.hasOwn(KEYWORDS, keyword)).sort()).toEqual([]);
	}, 30_000);

	it.each(Object.entries(KEYWORDS))("gives Ajv's message for %s", (keyword, [schema, instance]) => {
		const validate: Validate = new Ajv2020(AJV_OPTIONS).compile(schema);
		expect(validate(instance)).toBe(false);
		const errors = (validate.errors ?? []).filter((error) => error.keyword === keyword);
		expect(errors.length).toBeGreaterThan(0);
		expectAjvMessages(validate.errors ?? []);
	});

	it('is undefined for a keyword it does not know', () => {
		expect(messageOf({ keyword: 'multipleOf', instancePath: '', params: {} })).toBeUndefined();
	});

	it("gives Ajv's message for every error the profile's refused cases raise", () => {
		const { bases, cases } = JSON.parse(
			readFileSync(new URL('./profile-cases.json', import.meta.url), 'utf8')
		) as {
			bases: Record<string, unknown>;
			cases: {
				base: string;
				set?: Record<string, unknown>;
				remove?: string[];
				accepted: boolean;
			}[];
		};
		const validate = schemaAjv().getSchema(readSchema('app-manifest', 4).$id) as Validate;
		let seen = 0;
		for (const item of cases.filter((each) => !each.accepted)) {
			const document = structuredClone(bases[item.base]) as Record<string, unknown>;
			for (const pointer of item.remove ?? []) setAt(document, pointer, undefined);
			for (const [pointer, value] of Object.entries(item.set ?? {}))
				setAt(document, pointer, value);
			if (validate(document)) continue;
			seen += validate.errors?.length ?? 0;
			expectAjvMessages(validate.errors ?? []);
		}
		expect(seen).toBeGreaterThan(50);
	});
});

/** Sets, or with `undefined` removes, the value at a JSON pointer, making objects and arrays on the way. */
function setAt(document: Record<string, unknown>, pointer: string, value: unknown): void {
	const parts = pointer.split('/').slice(1);
	const last = parts.pop() as string;
	let at = document;
	for (const [index, part] of parts.entries()) {
		at[part] ??= /^\d+$/.test(parts[index + 1] ?? last) ? [] : {};
		at = at[part] as Record<string, unknown>;
	}
	if (value === undefined) delete at[last];
	else at[last] = value;
}
