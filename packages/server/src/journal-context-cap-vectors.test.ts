/**
 * Checks the journal's cap on a declared context field's value against
 * `spec/vectors/journal-context-cap.json`, the vectors every implementation loads
 * (`spec/journal.md`, "Declared context fields").
 *
 * The file is rebuilt by `journalContextCapVectors()` in
 * `spec/vectors/generate-journal-context-cap.mjs`, so a change to the cap or to how it measures
 * fails here.
 */
import type { CommandContext } from '@lushly-dev/afd-core';
import { describe, expect, it } from 'vitest';
import { loadGenerator, loadVectors } from '../../core/test-support/vectors.js';
import { journalContextFields, MAX_JOURNAL_CONTEXT_BYTES } from './journal.js';

interface CapCase {
	description: string;
	json: string;
	bytes: number;
	expected: 'kept' | 'omitted';
}

interface Vectors {
	maxBytes: number;
	field: string;
	cases: CapCase[];
}

const vectors: Vectors = loadVectors('journal-context-cap');
const generator = (await loadGenerator('journal-context-cap')) as {
	journalContextCapVectors(journal: typeof journalContextFields): Vectors;
};

describe('journal context cap vectors', () => {
	it('match what the generator builds from the current journal', () => {
		expect(generator.journalContextCapVectors(journalContextFields)).toEqual(vectors);
	});

	it('use the cap the journal applies', () => {
		expect(vectors.maxBytes).toBe(MAX_JOURNAL_CONTEXT_BYTES);
	});

	it('keeps a date as its ISO string and omits a value with no canonical JSON', () => {
		// Trusted code can set most of these; a caller's `1e400` reads as Infinity (#1745).
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		const sparse: unknown[] = new Array(2);
		sparse[1] = 1;
		const context = {
			at: new Date('2026-11-28T00:00:00.000Z'),
			big: 1n,
			cyclic,
			map: new Map([['a', 1]]),
			nan: [Number.NaN],
			sparse,
		} as unknown as CommandContext;
		const names = ['at', 'big', 'cyclic', 'map', 'nan', 'sparse'];
		expect(journalContextFields(context, names)).toEqual({
			context: { at: '2026-11-28T00:00:00.000Z', sparse: [null, 1] },
			contextOmitted: ['big', 'cyclic', 'map', 'nan'],
		});
	});

	it('omits a function or a toJSON giving undefined, which canonical JSON writes as null', () => {
		// `null` is no value (spec/context-fields.md), so the entry never keeps one (#1745).
		const context = {
			fn: () => 1,
			kept: 1,
			none: null,
			undefinedJson: { toJSON: () => undefined },
		} as unknown as CommandContext;
		expect(journalContextFields(context, ['fn', 'kept', 'none', 'undefinedJson'])).toEqual({
			context: { kept: 1 },
			contextOmitted: ['fn', 'undefinedJson'],
		});
	});

	describe.each(vectors.cases)('$description', (vector) => {
		const value: unknown = JSON.parse(vector.json);

		it('measures the canonical JSON as the vector does', () => {
			expect(new TextEncoder().encode(JSON.stringify(value)).length).toBe(vector.bytes);
		});

		it(`${vector.expected === 'kept' ? 'keeps' : 'omits'} the value`, () => {
			const context = { [vectors.field]: value } as CommandContext;
			const journaled = journalContextFields(context, [vectors.field]);
			if (vector.expected === 'kept') {
				// As JSON: the journal keeps -0 as 0.
				const kept: unknown = JSON.parse(JSON.stringify(value));
				expect(journaled).toEqual({ context: { [vectors.field]: kept } });
			} else {
				expect(journaled).toEqual({ contextOmitted: [vectors.field] });
			}
		});
	});
});
