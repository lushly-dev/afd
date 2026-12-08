/**
 * The field readers the bench's request and configuration parsers share (`validate.ts`): each
 * returns the value it checked, or throws a `TypeError` naming the field and what it expected.
 */
export type Fields = Record<string, unknown>;

export function fail(path: string, message: string): never {
	throw new TypeError(`Invalid ${path}: ${message}`);
}
export function record(value: unknown, path: string, keys: readonly string[]): Fields {
	if (typeof value !== 'object' || value === null || Array.isArray(value))
		fail(path, 'expected an object');
	for (const key of Object.keys(value))
		if (!keys.includes(key)) fail(path, `unrecognized key "${key}"`);
	return value as Fields;
}
export function text(value: unknown, path: string, pattern?: RegExp): string {
	if (typeof value !== 'string' || value.length < 1) fail(path, 'expected a non-empty string');
	if (pattern && !pattern.test(value)) fail(path, `must match ${pattern}`);
	return value;
}
export function integer(value: unknown, path: string, min: number, max: number): number {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
		fail(path, `expected an integer from ${min} to ${max}`);
	return value;
}
export function choice<T extends string>(value: unknown, path: string, values: readonly T[]): T {
	if (!values.includes(value as T)) fail(path, `expected ${values.join(' or ')}`);
	return value as T;
}
export function flag(value: unknown, path: string): boolean {
	if (typeof value !== 'boolean') fail(path, 'expected a boolean');
	return value;
}
