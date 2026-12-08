/** The kit table's rows and columns (phase 7 specification, 13.1, 14.15). */

import type { KitRowSchemaV1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { blankRow, cellValue, columnsOf, tableSchemaOf } from './kit-rows.js';

const OLD: KitRowSchemaV1 = {
	type: 'object',
	properties: { name: { type: 'string', maxLength: 40 } },
	required: ['name'],
	additionalProperties: false,
};
const NEW: KitRowSchemaV1 = {
	...OLD,
	properties: { ...OLD.properties, aisle: { type: 'integer', minimum: 1, maximum: 30 } },
	required: ['name', 'aisle'],
};

describe('kit rows (13.1)', () => {
	it("draws a reinstalled table type's current columns, and the stored ones for a gone or changed type", () => {
		const read = { kit: 'table', rowSchema: OLD };
		expect(tableSchemaOf(read, { kit: 'table', rowSchema: NEW })).toBe(NEW);
		expect(tableSchemaOf(read, undefined)).toBe(OLD);
		expect(tableSchemaOf(read, { kit: 'text' })).toBe(OLD);
	});

	it("starts a new row's required numbers inside their bounds, whole for an integer", () => {
		const row = (property: KitRowSchemaV1['properties'][string]) =>
			blankRow({
				type: 'object',
				properties: { n: property },
				required: ['n'],
				additionalProperties: false,
			}).n;
		expect(row({ type: 'integer', minimum: 1, maximum: 12 })).toBe(1);
		expect(row({ type: 'number' })).toBe(0);
		expect(row({ type: 'number', maximum: -3 })).toBe(-3);
		expect(row({ type: 'integer', maximum: -2.5 })).toBe(-3);
		expect(row({ type: 'integer', minimum: 0.5, maximum: 9 })).toBe(1);
		expect(row({ type: 'string', enum: ['inside', 'outside'] })).toBe('inside');
		expect(row({ type: 'integer', minimum: 1, enum: [0, 1] })).toBe(1);
		expect(row({ type: 'boolean' })).toBe(false);
		expect(blankRow(NEW)).toEqual({ name: '', aisle: 1 });
	});

	it('refuses a cell its column does not admit, naming the column', () => {
		const aisle = NEW.properties.aisle;
		if (!aisle) throw new Error('no aisle');
		expect(cellValue(aisle, 'Aisle', true, '4')).toBe(4);
		expect(() => cellValue(aisle, 'Aisle', true, '40')).toThrow('Aisle is at most 30');
		expect(() => cellValue(aisle, 'Aisle', true, '2.5')).toThrow('Aisle is a whole number');
		expect(() => cellValue(aisle, 'Aisle', true, '')).toThrow('Aisle needs a value');
		expect(() =>
			cellValue({ type: 'integer', minimum: 1, enum: [0, 1] }, 'Floor', true, '0')
		).toThrow('Floor is at least 1');
		expect(columnsOf(NEW, true).every((column) => column.editable === false)).toBe(true);
		expect(columnsOf(NEW, false).map((column) => column.editor)).toEqual(['text', 'number']);
	});
});
