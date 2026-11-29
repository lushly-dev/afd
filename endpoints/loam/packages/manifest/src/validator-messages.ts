/**
 * @fileoverview Ajv's English messages, rebuilt from an error's keyword and params. The page's validator
 * (`validate.generated.js`) is compiled with `messages: false`, which saves about 35,000 of its 290,000
 * bytes minified (#3141), so a refusal that quotes the validator's message gets it from here.
 * `validator-messages.test.ts` holds each one to Ajv's own, for every keyword a generated validator reports.
 */

import type { ValidatorError } from './validator-errors.js';

const FIXED: Readonly<Record<string, string>> = {
	additionalProperties: 'must NOT have additional properties',
	unevaluatedProperties: 'must NOT have unevaluated properties',
	const: 'must be equal to constant',
	enum: 'must be equal to one of the allowed values',
	'false schema': 'boolean schema is false',
	not: 'must NOT be valid',
	anyOf: 'must match a schema in anyOf',
	oneOf: 'must match exactly one schema in oneOf',
	propertyNames: 'property name must be valid',
};

const COUNTED: Readonly<Record<string, string>> = {
	Items: 'items',
	Length: 'characters',
	Properties: 'properties',
};

/** Ajv's message for an error; undefined for a keyword this does not know. */
export function messageOf({ keyword, params: p }: ValidatorError): string | undefined {
	if (Object.hasOwn(FIXED, keyword)) return FIXED[keyword];
	const bound = /^(max|min)(Items|Length|Properties)$/.exec(keyword);
	if (bound)
		return `must NOT have ${bound[1] === 'max' ? 'more' : 'fewer'} than ${p.limit} ${COUNTED[bound[2] as string]}`;
	switch (keyword) {
		case 'maximum':
		case 'minimum':
		case 'exclusiveMaximum':
		case 'exclusiveMinimum':
			return `must be ${p.comparison} ${p.limit}`;
		case 'type':
			return `must be ${p.type}`;
		case 'required':
			return `must have required property '${p.missingProperty}'`;
		case 'pattern':
			return `must match pattern "${p.pattern}"`;
		case 'uniqueItems':
			return `must NOT have duplicate items (items ## ${p.j} and ${p.i} are identical)`;
		case 'if':
			return `must match "${p.failingKeyword}" schema`;
	}
	return undefined;
}

/** Each error with its message: the validator's own, or {@link messageOf}'s when it was compiled without. */
export const withMessages = (errors: readonly ValidatorError[]): ValidatorError[] =>
	errors.map((error) =>
		error.message === undefined ? { ...error, message: messageOf(error) } : error
	);
