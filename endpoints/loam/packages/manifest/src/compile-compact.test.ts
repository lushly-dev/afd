import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { stripAnnotations, toModule } from '../scripts/compile.mjs';
import { readProjection } from './read-projection.js';

const require = createRequire(import.meta.url);
const Ajv2020 = require('ajv/dist/2020').default;
const standalone = require('ajv/dist/standalone').default;

function evalModule(esmSource: string): Record<string, (data: unknown) => boolean> {
	const cjs = esmSource
		.replace(/^import (\w+) from "([^"]+)";?$/gm, 'const $1 = req("$2").default;')
		.replace(/^export const (\w+)\s*=/gm, 'exports.$1 =')
		.replace(/^export function (\w+)/gm, 'exports.$1 = function $1');
	const exportsObj: Record<string, (data: unknown) => boolean> = {};
	const fn = new Function('exports', 'req', cjs);
	fn(exportsObj, require);
	return exportsObj;
}

describe('compile.mjs compaction safeguards', () => {
	it('does not deduplicate $ref validators that differ only in identifier-shaped string literals', () => {
		const ajv = new Ajv2020({
			strict: true,
			allErrors: true,
			inlineRefs: false,
			messages: false,
			code: { source: true, esm: true, lines: false },
		});
		ajv.addSchema({
			$id: 'https://test.local/pair',
			type: 'object',
			additionalProperties: false,
			required: ['a', 'b'],
			properties: {
				a: { $ref: '#/$defs/first' },
				b: { $ref: '#/$defs/second' },
			},
			$defs: {
				first: { const: 'data1' },
				second: { const: 'data2' },
			},
		});
		const compacted = toModule(standalone(ajv, { validatePair: 'https://test.local/pair' }), {
			compact: true,
		});
		const { validatePair } = evalModule(compacted);
		if (!validatePair) throw new Error('missing validatePair');
		expect(validatePair({ a: 'data1', b: 'data2' })).toBe(true);
		expect(validatePair({ a: 'data1', b: 'data1' })).toBe(false);
		expect(validatePair({ a: 'data2', b: 'data2' })).toBe(false);
	});

	it('does not rewrite string literals that match generated validateN function names', () => {
		const ajv = new Ajv2020({
			strict: true,
			allErrors: true,
			inlineRefs: false,
			messages: false,
			code: { source: true, esm: true, lines: false },
		});
		// Probe first to learn the exact generated sub-validator function names (`validateN`).
		const probe = standalone(
			(() => {
				const a = new Ajv2020({
					strict: true,
					allErrors: true,
					inlineRefs: false,
					messages: false,
					code: { source: true, esm: true, lines: false },
				});
				a.addSchema({
					$id: 'https://test.local/self-names',
					type: 'object',
					additionalProperties: false,
					required: ['a', 'b'],
					properties: { a: { $ref: '#/$defs/first' }, b: { $ref: '#/$defs/second' } },
					$defs: { first: { const: 'x' }, second: { const: 'y' } },
				});
				return a;
			})(),
			{ validateSelf: 'https://test.local/self-names' }
		);
		const fnNames = [...probe.matchAll(/function (validate\d+)\(/g)].map((m) => m[1] as string);
		const [firstFn, secondFn] = fnNames.slice(1, 3);
		expect(firstFn).toBeDefined();
		expect(secondFn).toBeDefined();
		ajv.addSchema({
			$id: 'https://test.local/self-names',
			type: 'object',
			additionalProperties: false,
			required: ['a', 'b'],
			properties: { a: { $ref: '#/$defs/first' }, b: { $ref: '#/$defs/second' } },
			$defs: { first: { const: firstFn }, second: { const: secondFn } },
		});
		const compacted = toModule(standalone(ajv, { validateSelf: 'https://test.local/self-names' }), {
			compact: true,
		});
		const { validateSelf } = evalModule(compacted);
		if (!validateSelf) throw new Error('missing validateSelf');
		expect(validateSelf({ a: firstFn, b: secondFn })).toBe(true);
		expect(validateSelf({ a: firstFn, b: firstFn })).toBe(false);
		expect(validateSelf({ a: secondFn, b: secondFn })).toBe(false);
	});

	it('does not inline schemaN property paths that appear inside string literals', () => {
		const probe = standalone(
			(() => {
				const a = new Ajv2020({
					strict: true,
					allErrors: true,
					inlineRefs: false,
					messages: false,
					code: { source: true, esm: true, lines: false },
				});
				a.addSchema({
					$id: 'https://test.local/str-schema',
					type: 'string',
					maxLength: 100,
					const: 'placeholder',
				});
				return a;
			})(),
			{ validateStr: 'https://test.local/str-schema' }
		);
		const schemaName = probe.match(/const (schema\d+) = /)?.[1];
		expect(schemaName).toBeDefined();
		const literal = `${schemaName}.maxLength`;
		const ajv = new Ajv2020({
			strict: true,
			allErrors: true,
			inlineRefs: false,
			messages: false,
			code: { source: true, esm: true, lines: false },
		});
		const schema = {
			$id: 'https://test.local/str-schema',
			type: 'string',
			maxLength: 100,
			const: literal,
		};
		ajv.addSchema(schema);
		const ajvValidate = ajv.getSchema('https://test.local/str-schema');
		if (!ajvValidate) throw new Error('missing ajvValidate');
		const compacted = toModule(standalone(ajv, { validateStr: 'https://test.local/str-schema' }), {
			compact: true,
		});
		const { validateStr } = evalModule(compacted);
		if (!validateStr) throw new Error('missing validateStr');
		expect(validateStr(literal)).toBe(ajvValidate(literal));
		expect(validateStr(literal)).toBe(true);
		expect(validateStr('100')).toBe(ajvValidate('100'));
		expect(validateStr('100')).toBe(false);
	});

	it('preserves dependentRequired and property keys named title/description in stripAnnotations', () => {
		const stripped = stripAnnotations({
			title: 'Top title',
			description: 'Top desc',
			$comment: 'ignored',
			type: 'object',
			properties: {
				title: { type: 'string', description: 'Title field' },
				a: { type: 'string' },
			},
			dependentRequired: {
				title: ['a'],
			},
			const: { title: 'keep me' },
		});
		expect(stripped).toEqual({
			type: 'object',
			properties: {
				title: { type: 'string' },
				a: { type: 'string' },
			},
			dependentRequired: {
				title: ['a'],
			},
			const: { title: 'keep me' },
		});
	});

	it('preserves unescaped forward slashes in pattern refusal messages', () => {
		const ajv = new Ajv2020({
			strict: true,
			allErrors: true,
			inlineRefs: false,
			messages: false,
			code: { source: true, esm: true, lines: false },
		});
		const pattern = '^apps/[a-z][a-z0-9]{0,31}/$';
		ajv.addSchema({
			$id: 'https://test.local/pat',
			type: 'string',
			pattern,
		});
		const compacted = toModule(standalone(ajv, { validatePat: 'https://test.local/pat' }), {
			compact: true,
		});
		const { validatePat } = evalModule(compacted);
		const fn = validatePat as ((data: unknown) => boolean) & {
			errors?: Array<{ params?: { pattern?: string } }>;
		};
		expect(fn('bad')).toBe(false);
		expect(fn.errors?.[0]?.params?.pattern).toBe(pattern);
		// Also verify real projection refusal text keeps unescaped slashes.
		const projection = readProjection({
			deployment_version: 2,
			sandbox: { origin: 'https://sandbox.example.com' },
			apps: [{ instance: 'hello', app: 'hello', package: 'bad', order: 10 }],
		});
		expect(projection.ok).toBe(false);
		if (!projection.ok) {
			const text = JSON.stringify(projection.refusals);
			expect(text).toContain('^apps/[a-z][a-z0-9]{0,31}/$');
			expect(text).not.toContain('^apps\\/');
		}
	});
});
