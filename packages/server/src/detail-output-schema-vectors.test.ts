import { expect, it } from 'vitest';
import { z } from 'zod';
import { loadVectors } from '../../core/test-support/vectors.js';
import { executeDetail } from './lazy-tools.js';
import { detailArgsSchema, parseMetaArgs } from './meta-tools.js';
import { defineCommand } from './schema.js';

const vectors = loadVectors('detail-output-schema.json');
const fixtures = Object.entries<number | null>(vectors.schemas).map(([name, bytes]) => {
	const command = defineCommand({
		name,
		description: 'Test',
		input: z.object({}),
		handler: async () => ({ success: true as const, data: null }),
	});
	if (bytes)
		command.outputJsonSchema = { type: 'string', description: `é${'x'.repeat(bytes - 36)}` };
	return command;
});
for (const row of vectors.cases) {
	it(`afd-detail: ${row.name}`, () => {
		const parsed = parseMetaArgs(
			'afd-detail',
			detailArgsSchema,
			row.input,
			'Provide a command name.'
		);
		if (!parsed.success) {
			expect(parsed.result.error?.code).toBe(row.error);
			return;
		}
		const result = executeDetail(fixtures, new Set(fixtures.map((c) => c.name)), parsed.data);
		expect(result.data).toHaveLength(row.expected.length);
		result.data?.forEach((entry, i) => {
			if (!entry.found) {
				expect(row.expected[i]).toBe('absent');
				return;
			}
			const want = row.expected[i];
			expect(entry.outputSchema).toEqual(
				want === 'full' ? fixtures.find((c) => c.name === entry.name)?.outputJsonSchema : undefined
			);
			expect(entry.outputSchemaOmitted).toEqual(
				want === 'full' || want === 'absent'
					? undefined
					: {
							reason: want,
							bytes: vectors.schemas[entry.name],
							suggestion: `afd-detail {"command":"${entry.name}","includeOutputSchema":true}`,
						}
			);
		});
		if (row.underBytes)
			expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(row.underBytes);
	});
}
