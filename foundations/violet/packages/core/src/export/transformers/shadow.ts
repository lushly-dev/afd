import { safeCssColor, safeCssLength } from '../../css/safe-css.js';

function length(part: unknown): string | null {
	if (part && typeof part === 'object' && 'value' in part && 'unit' in part) {
		if (typeof part.value !== 'number' || typeof part.unit !== 'string') return null;
		part = `${part.value}${part.unit}`;
	}
	const result = safeCssLength(part);
	// Percentages are lengths elsewhere in Violet, but invalid in box-shadow.
	return result?.endsWith('%') ? null : result;
}

function layer(value: unknown): string | null {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	const {
		inset = false,
		offsetX,
		offsetY,
		blur = 0,
		spread = 0,
		color = 'currentColor',
	} = value as Record<string, unknown>;
	if (typeof inset !== 'boolean' || typeof color !== 'string') return null;
	// A colour must be one part, even if the whole string would parse as several layers.
	const ink = color.trim();
	if (!safeCssColor(ink) && !/^(transparent|currentcolor)$/i.test(ink)) return null;
	const lengths = [offsetX, offsetY, blur, spread].map(length);
	if (lengths.includes(null) || lengths[2]?.startsWith('-')) return null;
	return `${inset ? 'inset ' : ''}${lengths.join(' ')} ${ink}`;
}

/** Format the resolver's dereferenced parts before the export checks the full CSS value. */
export function formatShadow(value: unknown): string | null {
	const layers = Array.isArray(value) ? value.map(layer) : [layer(value)];
	return layers.length && !layers.includes(null) ? layers.join(', ') : null;
}
