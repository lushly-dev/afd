/** Shared input shapes and output bounds for the late settings commands. */
import type { JsonSchema } from '@lushly-dev/afd-server/define';
import type { DocumentKit } from '../scope/command-kit.js';

export const boundedText = (z: DocumentKit['z'], max: number) =>
	z.string().check(z.minLength(1), z.maxLength(max));

export const textJson = (maxLength: number) =>
	({ type: 'string', minLength: 1, maxLength }) as const;

// Some fields accept arbitrary JSON ({}). Keep the caller's exact property shapes.
export function strictJson<P extends Record<string, JsonSchema | Record<string, unknown>>>(
	properties: P,
	required?: string[]
) {
	return {
		type: 'object' as const,
		properties,
		...(required === undefined ? {} : { required }),
		additionalProperties: false as const,
	};
}

export const settingRead = {
	category: 'setting',
	mutation: false,
	executionTime: 'instant',
} as const;
export const settingWrite = {
	category: 'setting',
	mutation: true,
	executionTime: 'instant',
} as const;
export const undoableSettingWrite = {
	category: 'setting',
	mutation: true,
	undoable: true,
	executionTime: 'instant',
} as const;

/** The UTF-8 bytes of a value's JSON, as an output budget counts them. */
export const bytesOf = (value: unknown): number =>
	new TextEncoder().encode(JSON.stringify(value)).length;

export const outputBudget = <N extends number>(bytes: N) =>
	({ defaultBytes: bytes, maxBytes: bytes }) as const;
