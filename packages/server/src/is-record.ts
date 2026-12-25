/**
 * @fileoverview The object check that the tool surface's modules share.
 */

/** Whether `value` is an object other than `null` or an array. */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}
