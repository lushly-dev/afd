/**
 * @fileoverview What the inspector shows for a value it cannot edit yet: its parts as stored, and
 * why there is no field for them (spec §7.5, #5849; DOM-free).
 */
import { formatTokenValue, toSwatch } from './format.js';

export interface ValuePart {
	label: string;
	/** The label says what the text is, and is no key of the value. */
	generic?: boolean;
	valueText: string;
	swatch: string;
}

export interface ValueGroup {
	/** `Layer 1 of 2`, or empty when the value has one group. */
	heading: string;
	parts: ValuePart[];
}

export interface ReadOnlyValue {
	groups: ValueGroup[];
	reason: string;
}

const PLATFORMS: Record<string, string> = { web: 'Web', ios: 'iOS', android: 'Android' };
const STORED_IN_PARTS: Record<string, string> = {
	shadow: 'This shadow',
	border: 'This border',
	typography: 'This text style',
	transition: 'This transition',
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** `offsetX` as `Offset X`; a key that is not a plain camel-case name stays as written. */
function partLabel(key: string): string {
	if (!/^[a-z][A-Za-z]*$/.test(key)) return key;
	const words = key.replace(/[A-Z]/g, (letter) => ` ${letter}`).split(' ');
	return words
		.map((word, index) => {
			if (index === 0) return word.charAt(0).toUpperCase() + word.slice(1);
			return word.length === 1 ? word : word.toLowerCase();
		})
		.join(' ');
}

/** A part as stored, with a `{ value, unit }` length on one line. */
function partText(value: unknown): string {
	if (
		isRecord(value) &&
		typeof value.value === 'number' &&
		typeof value.unit === 'string' &&
		Object.keys(value).length === 2
	) {
		return `${value.value}${value.unit}`;
	}
	return formatTokenValue(value);
}

const part = (label: string, value: unknown): ValuePart => ({
	label,
	valueText: partText(value),
	swatch: toSwatch(value),
});

function group(value: unknown, heading = '', label = 'Value'): ValueGroup {
	if (isRecord(value)) {
		const parts = Object.entries(value).map(([key, entry]) => part(partLabel(key), entry));
		return { heading, parts };
	}
	const isAlias = typeof value === 'string' && value.startsWith('{');
	return { heading, parts: [{ ...part(isAlias ? 'Alias' : label, value), generic: true }] };
}

/** A value on one line: its parts by name when it has them, else its text. */
export function valueSummary(value: unknown): string {
	const groups = readOnlyValue(value, undefined)?.groups;
	if (!groups) return formatTokenValue(value);
	return groups
		.map(({ parts }) =>
			parts
				.map(({ label, generic, valueText }) => (generic ? valueText : `${label} ${valueText}`))
				.join(', ')
		)
		.join(' + ');
}

/** The parts of a value the text field cannot hold, or null for text and numbers, which it can. */
export function readOnlyValue(value: unknown, type: string | undefined): ReadOnlyValue | null {
	if (typeof value !== 'object' || value === null) return null;
	const because = (what: string) =>
		`Read-only here. ${what}, which can't be edited in the inspector yet.`;

	if (Array.isArray(value)) {
		const unit = type === 'shadow' ? 'Layer' : type === 'gradient' ? 'Stop' : 'Item';
		const plain = unit === 'Item' && value.every((item) => typeof item !== 'object');
		return {
			groups: plain
				? [group(value.map(formatTokenValue).join(', '), '', 'Items')]
				: value.map((item, index) => group(item, `${unit} ${index + 1} of ${value.length}`)),
			reason: because(
				unit === 'Layer'
					? `This shadow has ${value.length} layer${value.length === 1 ? '' : 's'}`
					: unit === 'Stop'
						? 'This gradient is stored as color stops'
						: 'This value is stored as a list'
			),
		};
	}

	const keys = Object.keys(value);
	if ('ref' in value) {
		return {
			groups: [group(value)],
			reason: because('This token points to another token by reference'),
		};
	}
	if (keys.length > 0 && keys.every((key) => key in PLATFORMS)) {
		const parts = Object.entries(value).map(([key, entry]) => part(PLATFORMS[key] ?? key, entry));
		return {
			groups: [{ heading: '', parts }],
			reason: because('This token has a value for each platform'),
		};
	}
	return {
		groups: [group(value)],
		reason: because(`${STORED_IN_PARTS[type ?? ''] ?? 'This value'} is stored in parts`),
	};
}
