/**
 * @fileoverview Commander options shared by several commands.
 */

import { InvalidArgumentError, Option } from 'commander';
import type { CliTransport } from '../config.js';
import { HEADERS_ENV } from '../credentials.js';
import { defaultFormat, exitCodesOptedIn, FORMAT_ENV } from '../output.js';

export const TRANSPORTS: readonly CliTransport[] = ['streamable-http', 'sse', 'http'];

/**
 * Commander helper: collect repeatable option values into an array.
 */
export function collectValues(value: string, previous: string[]): string[] {
	return [...previous, value];
}

/** `-t, --transport <type>` limited to the supported transports. */
export function transportOption(
	description: string,
	defaultValue?: CliTransport,
	flags = '-t, --transport <type>'
): Option {
	const option = new Option(flags, description).choices(TRANSPORTS);
	return defaultValue ? option.default(defaultValue) : option;
}

/**
 * `-H, --header <header>`: a request header, repeatable. Headers are sent with
 * every request and never saved; `AFD_HEADERS` supplies the same headers from the
 * environment. They are checked by `resolveHeaders` (through `headersOrExit`), not
 * here: Commander's InvalidArgumentError message repeats the rejected argument,
 * which may hold a credential.
 */
export function headerOption(): Option {
	return new Option(
		'-H, --header <header>',
		`Request header "Name: value", repeatable (never saved; also read from ${HEADERS_ENV})`
	).argParser((value: string, previous: string[] = []) => collectValues(value, previous));
}

/**
 * `-f, --format <format>`: `json` or `text`, by default `text` or `AFD_FORMAT`. With `AFD_FORMAT`
 * set, any other value is a usage error; without it, any value but `json` means `text`, as it
 * did before the option was checked (the 4.0.0 release refuses them always, #4265).
 */
export function formatOption(): Option {
	return new Option(
		'-f, --format <format>',
		`Output format: json or text (default: text, or ${FORMAT_ENV})`
	)
		.argParser((value: string) => {
			if (value === 'json' || value === 'text') return value;
			if (exitCodesOptedIn()) throw new InvalidArgumentError(`Allowed choices are json, text.`);
			return 'text';
		})
		.default(defaultFormat());
}

/** `--meta <key=value>`, repeatable: a `_meta` value for the request. */
export function metaOption(): Option {
	return new Option(
		'--meta <key=value>',
		'A _meta value for the request, repeatable (such as a declared context field); the value is parsed as JSON when it can be'
	).argParser((value: string, previous: string[] = []) => collectValues(value, previous));
}

/** `--context <name>`: the active context for this request (`_meta["dev.afd/context"]`). */
export function contextOption(): Option {
	return new Option(
		'--context <name>',
		'Run in this context (sent as _meta["dev.afd/context"]; the server must declare the context)'
	);
}

export interface NumericOptionRules {
	/** Require a whole number (rejects decimals such as `1.5`). Default: `true`. */
	integer?: boolean;
	/** Minimum allowed value (inclusive). Default: `0` (negative numbers are always refused). */
	min?: number;
	/** Maximum allowed value (inclusive). */
	max?: number;
}

const INTEGER_PATTERN = /^\d+$/;
const NUMBER_PATTERN = /^(?:\d+(?:\.\d+)?|\.\d+)$/;

function describeExpected(integer: boolean, min: number, max: number | undefined): string {
	if (integer && min === 1 && max === undefined) return 'a positive integer';
	const noun = integer ? 'an integer' : 'a number';
	return max !== undefined ? `${noun} between ${min} and ${max}` : `${noun} >= ${min}`;
}

/**
 * Parse a numeric CLI option value strictly. Refuses empty text, trailing letters, negative
 * numbers, non-decimal notations and, when `integer` is true, fractions. Throws Commander's
 * `InvalidArgumentError` so every command rejects bad numbers as a usage error.
 */
export function parseNumberOption(raw: string, rules: NumericOptionRules = {}): number {
	const integer = rules.integer ?? true;
	const min = rules.min ?? 0;
	const max = rules.max;
	const trimmed = raw.trim();
	const pattern = integer ? INTEGER_PATTERN : NUMBER_PATTERN;
	const value = pattern.test(trimmed) ? Number(trimmed) : Number.NaN;
	const inType = integer ? Number.isSafeInteger(value) : Number.isFinite(value);
	if (!inType || value < min || (max !== undefined && value > max)) {
		throw new InvalidArgumentError(`Expected ${describeExpected(integer, min, max)}.`);
	}
	return value;
}

/** Maximum delay Node timers accept without overflowing to 1 ms (`2^31 - 1` ms). */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/** Commander argParser for positive integers (`>= 1`). */
export function positiveInteger(value: string): number {
	return parseNumberOption(value, { integer: true, min: 1 });
}

/** Commander argParser for integers in `[min, max]`. */
export function integerInRange(min: number, max: number): (value: string) => number {
	return (value: string) => parseNumberOption(value, { integer: true, min, max });
}

/** Commander argParser for positive millisecond timeouts within Node's 32-bit timer cap. */
export const timeoutMs = integerInRange(1, MAX_TIMEOUT_MS);

/** Commander argParser for stream millisecond timeouts (`0` disables the deadline). */
export const streamTimeoutMs = integerInRange(0, MAX_TIMEOUT_MS);

/** Commander argParser for decimal or whole numbers in `[min, max]`. */
export function numberInRange(min: number, max: number): (value: string) => number {
	return (value: string) => parseNumberOption(value, { integer: false, min, max });
}
