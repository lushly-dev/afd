/**
 * The kit table's rows and columns (phase 7 specification, 13.1), kept free of the DOM so they are unit-tested:
 * which schema draws the columns, each column's grid editor and parse, and a new row's first values.
 */

import type { DocumentTypeV1, KitContentV1, KitRowSchemaV1 } from '@lushly-dev/loam-sdk';
import type { VioletDataGridColumn } from '@lushly-dev/violet-elements/data-grid';

export type Cell = string | number | boolean | null;
export type Row = Record<string, Cell>;
type Property = KitRowSchemaV1['properties'][string];

/**
 * The schema a table draws: the installed type's while it is still a table type, so a reinstall's new columns
 * show (13.1); else the schema stored with the content, for a gone or changed type (14.15).
 */
export function tableSchemaOf(
	read: { kit: string; content?: KitContentV1; rowSchema?: KitRowSchemaV1 },
	type: Pick<DocumentTypeV1, 'kit' | 'rowSchema'> | undefined
): KitRowSchemaV1 | undefined {
	return (type?.kit === read.kit ? type.rowSchema : undefined) ?? read.rowSchema;
}

/** What a cell holds once the person's text is read against its property; throws why it does not fit. */
export function cellValue(
	property: Property,
	label: string,
	required: boolean,
	text: string
): Cell {
	const empty = text.trim() === '';
	if (empty && (property.type !== 'string' || property.enum)) {
		if (required) throw new Error(`${label} needs a value`);
		return null;
	}
	// An `enum` member is held to its type and bounds too, as the kernel holds it (13.1).
	if (property.enum && !property.enum.some((each) => String(each) === text))
		throw new Error(`Choose one of ${property.enum.join(', ')}`);
	if (property.type === 'string') {
		if (required && empty) throw new Error(`${label} needs a value`);
		const most = property.maxLength ?? 4096;
		if ([...text].length > most) throw new Error(`${label} holds at most ${most} characters`);
		return text;
	}
	if (property.type === 'boolean') return text === 'true';
	const value = Number(text);
	if (!Number.isFinite(value)) throw new Error(`${label} is a number`);
	if (property.type === 'integer' && !Number.isInteger(value))
		throw new Error(`${label} is a whole number`);
	if (property.minimum !== undefined && value < property.minimum)
		throw new Error(`${label} is at least ${property.minimum}`);
	if (property.maximum !== undefined && value > property.maximum)
		throw new Error(`${label} is at most ${property.maximum}`);
	return value;
}

/** The grid's columns for `schema`, in its order; none editable when `readOnly`. */
export function columnsOf(schema: KitRowSchemaV1, readOnly: boolean): VioletDataGridColumn<Row>[] {
	const required = new Set(schema.required ?? []);
	return Object.entries(schema.properties).map(([id, property]) => {
		const label = property.title ?? id;
		const numeric = property.type === 'number' || property.type === 'integer';
		return {
			id,
			label,
			editable: !readOnly,
			// The grid's own editors, sized for its row: a `violet-text-field` there failed axe's target size (14.15).
			editor: property.enum
				? ('select' as const)
				: property.type === 'boolean'
					? ('checkbox' as const)
					: numeric
						? ('number' as const)
						: ('text' as const),
			...(numeric && !property.enum ? { align: 'end' as const } : {}),
			...(property.enum
				? {
						editorOptions: property.enum.map((each) => ({
							label: String(each),
							value: String(each),
						})),
					}
				: {}),
			value: (row: Row) => row[id] ?? null,
			parse: (value: unknown) =>
				property.type === 'boolean' && !property.enum
					? value === true || value === 'true'
					: cellValue(property, label, required.has(id), String(value ?? '')),
		};
	});
}

/** A new row: each required property's first fitting value, so it saves until the person fills it in. */
export function blankRow(schema: KitRowSchemaV1): Row {
	const row: Row = {};
	for (const name of schema.required ?? []) {
		const property = schema.properties[name];
		if (!property) continue;
		row[name] = property.enum
			? (property.enum.find((each) => fits(property, each)) ?? property.enum[0] ?? null)
			: property.type === 'string'
				? ''
				: property.type === 'boolean'
					? false
					: firstNumber(property);
	}
	return row;
}

/** Whether `value` is one the column takes. */
function fits(property: Property, value: Cell): boolean {
	try {
		cellValue(property, 'value', true, String(value));
		return true;
	} catch {
		return false;
	}
}

/** The number nearest 0 within the column's bounds, whole for an `integer`. */
function firstNumber(property: { type?: string; minimum?: number; maximum?: number }): number {
	const high = property.maximum ?? Number.POSITIVE_INFINITY;
	const near = Math.min(Math.max(0, property.minimum ?? Number.NEGATIVE_INFINITY), high);
	if (property.type !== 'integer') return near;
	return Math.ceil(near) <= high ? Math.ceil(near) : Math.floor(near);
}
