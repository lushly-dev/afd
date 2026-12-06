import type { BenchConfig } from './types.js';

/**
 * Validation for the configuration's `contract` key, which `parseConfig` reads, written out like
 * the rest so that creating a bench never loads Zod. `validate.test.ts` holds it to the schema.
 */
function fail(path: string, message: string): never {
	throw new TypeError(`Invalid ${path}: ${message}`);
}
function record(value: unknown, path: string, keys: readonly string[]): Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value))
		fail(path, 'expected an object');
	for (const key of Object.keys(value))
		if (!keys.includes(key)) fail(path, `unrecognized key "${key}"`);
	return value as Record<string, unknown>;
}

/** The story contract's options: `component-state@1`'s severity, by default and per tag. */
export function contractConfig(value: unknown): NonNullable<BenchConfig['contract']> {
	const fields = record(value, 'configuration.contract', ['state']);
	if (fields.state === undefined) return {};
	const path = 'configuration.contract.state';
	const state = record(fields.state, path, ['default', 'error']);
	const result: NonNullable<NonNullable<BenchConfig['contract']>['state']> = {};
	if (state.default !== undefined) {
		if (state.default !== 'warning' && state.default !== 'error')
			fail(`${path}.default`, 'expected "warning" or "error"');
		result.default = state.default;
	}
	if (state.error !== undefined) {
		if (!Array.isArray(state.error)) fail(`${path}.error`, 'expected an array of tags');
		const tags = state.error.map((tag, index) => {
			if (typeof tag !== 'string' || tag.length < 1)
				fail(`${path}.error[${index}]`, 'expected a non-empty string');
			return tag;
		});
		if (new Set(tags).size !== tags.length) fail(`${path}.error`, 'list each tag once');
		result.error = tags;
	}
	return { state: result };
}
