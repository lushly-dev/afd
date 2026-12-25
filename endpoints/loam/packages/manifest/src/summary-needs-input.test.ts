import { describe, expect, it } from 'vitest';
import { readManifest } from './read-manifest.js';

/** A view app whose one reading command is named by `ui`; its input is two optional properties, changed by `input`. */
const app = (ui: Record<string, unknown>, input: Record<string, unknown>) => ({
	manifest_version: 2,
	protocol: 1,
	plugin: {
		id: 'tasks',
		title: 'Tasks',
		version: '0.1.0',
		description: 'A task list.',
		kind: 'view',
		domains: ['tasks'],
	},
	app: { scope_levels: ['workspace', 'project'] },
	view: { handlers: 'dist/handlers.html' },
	commands: [
		{
			name: 'tasks-summary',
			title: 'Summary',
			description: 'Summarize the tasks.',
			effects: ['inspect'],
			input_schema: {
				type: 'object',
				properties: { status: { type: 'string' }, owner: { type: 'string' } },
				additionalProperties: false,
				...input,
			},
		},
	],
	ui,
});

const codes = (manifest: unknown): string[] => {
	const read = readManifest(manifest);
	return read.ok ? [] : read.refusals.map((refusal) => refusal.code);
};

/** A typed branch that needs one property; the input-schema rule accepts `required` in a branch only with `type`. */
const requires = (name: string) => ({
	type: 'object',
	properties: { [name]: { type: 'string' } },
	required: [name],
});

/** The input-schema rule refuses a closed root beside branches, so a branched input leaves its root open. */
const branched = (branches: Record<string, unknown>) => ({
	additionalProperties: true,
	...branches,
});

const SUMMARY = { project_summary: { command: 'tasks-summary' } };

describe('a command the shell calls with {}', () => {
	it('is accepted as a project summary when it needs no input', () => {
		expect(codes(app(SUMMARY, {}))).toEqual([]);
	});

	it('is refused as a project summary when its input holds at least one property', () => {
		expect(codes(app(SUMMARY, { minProperties: 1 })), 'the refusals of the summary').toEqual([
			'MANIFEST_SUMMARY_INVALID',
		]);
	});

	it('is refused as a project summary when an `allOf` branch requires a property', () => {
		expect(codes(app(SUMMARY, branched({ allOf: [requires('status')] })))).toEqual([
			'MANIFEST_SUMMARY_INVALID',
		]);
	});

	it('is refused as a project summary when `{}` meets two `oneOf` branches', () => {
		expect(
			codes(app(SUMMARY, branched({ oneOf: [{ type: 'object' }, { type: 'object' }] })))
		).toEqual(['MANIFEST_SUMMARY_INVALID']);
	});

	it('is accepted as a project summary when `{}` meets an `anyOf` branch', () => {
		expect(
			codes(app(SUMMARY, branched({ anyOf: [requires('status'), { type: 'object' }] })))
		).toEqual([]);
	});
});
