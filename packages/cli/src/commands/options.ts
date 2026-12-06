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
