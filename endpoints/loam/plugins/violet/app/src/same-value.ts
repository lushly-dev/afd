/**
 * @fileoverview Whether two stored token values are the same (#5849). Keys may come in any order:
 * a caller can send back a value it rebuilt.
 */
export function sameValue(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
	if (Array.isArray(a) !== Array.isArray(b)) return false;
	const entries = Object.entries(a);
	return (
		entries.length === Object.keys(b).length &&
		entries.every(
			([key, value]) =>
				Object.hasOwn(b, key) && sameValue(value, (b as Record<string, unknown>)[key])
		)
	);
}
