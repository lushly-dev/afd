import type { CommandDefinition } from '@lushly-dev/afd-core';
import { success } from '@lushly-dev/afd-core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineCommand } from '../schema.js';
import { createAfdDocsCommand } from './afd-docs.js';

/** What `afd-docs` writes for a command with one string parameter. */
async function docsFor(name: string, description: string): Promise<string> {
	const command = defineCommand({
		name: 'todo-list',
		description: 'List todos',
		input: z.object({ [name]: z.string().describe(description) }),
		expose: { mcp: true },
		handler: async () => success({}),
	});
	const docs = createAfdDocsCommand(() => [command as never]);
	const result = await (docs as unknown as CommandDefinition).handler({}, {});
	return (result.data as { markdown: string }).markdown;
}

/** The parameter's table row, split into cells at each `|` that Markdown reads as a separator. */
async function cellsFor(description: string): Promise<string[]> {
	const markdown = await docsFor('order', description);
	const row = markdown.split('\n').find((line) => line.startsWith('| order |')) ?? '';
	return row
		.split(/(?<!\\)\|/)
		.slice(1, -1)
		.map((cell) => cell.trim());
}

describe('the afd-docs parameter table', () => {
	it('control: gives a plain description one cell', async () => {
		expect(await cellsFor('Sort order')).toEqual(['order', 'string', 'Yes', 'Sort order']);
	});

	it('keeps a description that holds a pipe in one cell', async () => {
		const cells = await cellsFor('Sort order: asc | desc');
		expect(cells.length, 'the description was split across table cells').toBe(4);
	});

	// The C++, Rust and Python ports test the same cases, so their output stays equal.
	it.each([
		['order', 'Sort order', '| order | string | Yes | Sort order |'],
		[
			'order',
			'Sort order: asc | desc',
			String.raw`| order | string | Yes | Sort order: asc \| desc |`,
		],
		[
			'order',
			String.raw`Split on \| or \\| or \d`,
			String.raw`| order | string | Yes | Split on \\\| or \\\\\| or \d |`,
		],
		['order', 'One\nTwo\r\nThree\rFour', '| order | string | Yes | One Two Three Four |'],
		['a|b', 'Either', String.raw`| a\|b | string | Yes | Either |`],
	])('writes %j described as %j in one row', async (name, description, row) => {
		const [, rows] = (await docsFor(name, description)).split(
			'|------|------|----------|-------------|\n'
		);
		expect(rows).toBe(`${row}\n\n---\n`);
	});

	it.each([
		[['number', 'null'], String.raw`| count | number \| null | Yes | Maximum items |`],
		[['null', 'number'], String.raw`| count | null \| number | Yes | Maximum items |`],
	])('writes multi-type %j in schema order', async (types, row) => {
		const command = defineCommand({
			name: 'todo-list',
			description: 'List todos',
			input: z.object({}),
			advertisedInputSchema: {
				type: 'object',
				properties: {
					count: { type: types as never, description: 'Maximum items' },
				},
				required: ['count'],
			},
			expose: { mcp: true },
			handler: async () => success({}),
		});
		const docs = createAfdDocsCommand(() => [command as never]);
		const result = await (docs as unknown as CommandDefinition).handler({}, {});
		const markdown = (result.data as { markdown: string }).markdown;
		const [, rows] = markdown.split('|------|------|----------|-------------|\n');
		expect(rows).toBe(`${row}\n\n---\n`);
	});
});
