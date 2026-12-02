/**
 * Sending a command to a hosted Violet service instead of a local database (#3715).
 *
 * `violet --service <service> <command>` posts `{ command, input }` to the service's
 * `POST /api/v1/command` with the API key in the `X-API-Key` header, and passes the service's
 * CommandResult on as it came, `suggestion` and all. The CLI holds no database credential: the
 * service checks the key's scopes and runs the command, so a hosted tree is changed only through
 * a key.
 *
 * The key comes from VIOLET_API_KEY or from a file (`--api-key-file`, `-` for stdin), never from a
 * flag's value, which other users of the machine can read in the process list and which shell
 * history keeps. It is never printed: not in output, `--json` or an error, and a result that
 * somehow contains it has it replaced before it is shown.
 */

import fs from 'node:fs';
import type { CommandResult } from '@lushly-dev/violet-afd';

/** The environment variable the CLI reads the hosted API key from. */
export const HOSTED_API_KEY_ENV = 'VIOLET_API_KEY';

/** The service's command route, relative to the URL given with `--service`. */
export const HOSTED_COMMAND_PATH = 'api/v1/command';

/** How long to wait for the service's answer: an import of a large tree takes a while. */
export const HOSTED_TIMEOUT_MS = 120_000;

/** Put in place of the key anywhere it would be shown. */
const REDACTED = '[redacted]';

export interface HostedOptions {
	service?: string;
	apiKeyFile?: string;
}

export interface HostedTarget {
	/** The command route's absolute URL. */
	endpoint: URL;
	apiKey: string;
}

type Failure = CommandResult<never> & { success: false };

function failure(
	code: string,
	message: string,
	suggestion: string,
	extra: { retryable?: boolean } = {},
): Failure {
	return { success: false, error: { code, message, suggestion, ...extra } } as Failure;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function isLoopback(hostname: string): boolean {
	return LOOPBACK.has(hostname.toLowerCase()) || /^127(\.\d{1,3}){3}$/.test(hostname);
}

/**
 * The service's command route from `--service`. Refuses an address that would carry credentials in the
 * URL, or send the key in clear text to another machine.
 */
export function parseHostedUrl(raw: string): URL | Failure {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return failure(
			'INVALID_INPUT',
			// Not repeated: an address that does not parse may still hold a credential
			'--service is not an absolute URL',
			'Pass the service address, such as --service https://violet.example.com',
		);
	}
	if (url.protocol !== 'https:' && url.protocol !== 'http:') {
		return failure(
			'INVALID_INPUT',
			`--service must be an http or https address, not ${url.protocol}`,
			'Pass the service address, such as --service https://violet.example.com',
		);
	}
	if (url.username || url.password) {
		// Do not repeat the URL: it holds a credential
		return failure(
			'INVALID_INPUT',
			'--service must not contain a user name or password',
			`Remove them from the address and put the API key in ${HOSTED_API_KEY_ENV} or a file given with --api-key-file`,
		);
	}
	if (url.protocol === 'http:' && !isLoopback(url.hostname)) {
		return failure(
			'INVALID_INPUT',
			`--service uses http to ${url.hostname}, which would send the API key unencrypted`,
			'Use the https address of the service; plain http is accepted only for a service on this machine (localhost or 127.0.0.1)',
		);
	}
	url.search = '';
	url.hash = '';
	if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`;
	return new URL(HOSTED_COMMAND_PATH, url);
}

/** The API key from `--api-key-file` (`-` reads stdin) or VIOLET_API_KEY. */
export function readHostedApiKey(
	options: HostedOptions,
	env: NodeJS.ProcessEnv = process.env,
	readFile: (path: string | number) => string = (path) => fs.readFileSync(path, 'utf-8'),
): string | Failure {
	let key: string | undefined;
	if (options.apiKeyFile !== undefined) {
		try {
			key = readFile(options.apiKeyFile === '-' ? 0 : options.apiKeyFile);
		} catch (error) {
			const reason = (error as NodeJS.ErrnoException).code ?? 'unreadable';
			return failure(
				'INVALID_INPUT',
				`Cannot read the API key file given with --api-key-file (${reason})`,
				`Check the path, or put the key in ${HOSTED_API_KEY_ENV} instead`,
			);
		}
	} else {
		key = env[HOSTED_API_KEY_ENV];
	}
	key = key?.trim();
	if (!key) {
		return failure(
			'UNAUTHORIZED',
			options.apiKeyFile !== undefined
				? 'The API key file given with --api-key-file is empty'
				: `--service needs an API key: set ${HOSTED_API_KEY_ENV} or pass --api-key-file <path>`,
			`Put a key for the service in ${HOSTED_API_KEY_ENV}, or in a file passed with --api-key-file; ask whoever holds the deployment's root key for one with the scopes the command needs`,
		);
	}
	if (/[\r\n]/.test(key)) {
		return failure(
			'INVALID_INPUT',
			'The API key holds more than one line',
			'Put only the key in the file or variable, on one line',
		);
	}
	return key;
}

/** The command route and key `--service` names, or the failure that stops the command. */
export function resolveHostedTarget(
	options: HostedOptions,
	env: NodeJS.ProcessEnv = process.env,
): HostedTarget | Failure {
	const endpoint = parseHostedUrl(options.service ?? '');
	if (!(endpoint instanceof URL)) return endpoint;
	const apiKey = readHostedApiKey(options, env);
	if (typeof apiKey !== 'string') return apiKey;
	return { endpoint, apiKey };
}

/**
 * Replace the key wherever it appears in a result, in any string or object key, so no answer can
 * show it. It works on the decoded values, not on JSON text: a key holding a quote or a backslash is
 * escaped in JSON and would not be found there.
 */
export function redact<T>(value: T, apiKey: string): T {
	if (!apiKey) return value;
	if (typeof value === 'string') return value.split(apiKey).join(REDACTED) as T;
	if (Array.isArray(value)) return value.map((item) => redact(item, apiKey)) as T;
	if (value && typeof value === 'object') {
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [redact(key, apiKey), redact(item, apiKey)]),
		) as T;
	}
	return value;
}

function isCommandResult(value: unknown): value is CommandResult<unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const { success, error } = value as { success?: unknown; error?: unknown };
	if (success === true) return true;
	return (
		success === false &&
		!!error &&
		typeof error === 'object' &&
		typeof (error as { code?: unknown }).code === 'string'
	);
}

export interface CallHostedOptions {
	/** Whether the command writes: an answer that never arrives then leaves its outcome unknown. */
	mutation: boolean;
	fetch?: typeof fetch;
	timeoutMs?: number;
}

/**
 * Run `command` on the service and return its CommandResult. A failure the service sends (a refused
 * scope, an unknown node, a rate limit) comes back unchanged; the CLI adds a failure of its own only
 * when no command result arrived.
 */
export async function callHosted(
	target: HostedTarget,
	command: string,
	input: Record<string, unknown>,
	options: CallHostedOptions,
): Promise<CommandResult<unknown>> {
	const doFetch = options.fetch ?? fetch;
	const where = target.endpoint.origin;
	let response: Response;
	try {
		response = await doFetch(target.endpoint, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Accept: 'application/json',
				'X-API-Key': target.apiKey,
			},
			body: JSON.stringify({ command, input }),
			redirect: 'error',
			signal: AbortSignal.timeout(options.timeoutMs ?? HOSTED_TIMEOUT_MS),
		});
	} catch (error) {
		return redact(unreachable(error, where, command, options.mutation), target.apiKey);
	}

	const text = await response.text().catch(() => '');
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		body = undefined;
	}
	if (isCommandResult(body)) return redact(body, target.apiKey);

	return options.mutation
		? failure(
				'OUTCOME_UNKNOWN',
				`${where} answered ${command} with HTTP ${response.status} and no command result, so whether it applied is not known`,
				`Read the state back (for example with node get or tokens resolve against --service) before running ${command} again; check that --service is the service's address`,
			)
		: failure(
				'SERVICE_UNAVAILABLE',
				`${where} answered ${command} with HTTP ${response.status} and no command result`,
				"Check that --service is the Violet service's address (its /api/v1/health answers), then run the command again",
				{ retryable: true },
			);
}

function unreachable(error: unknown, where: string, command: string, mutation: boolean): Failure {
	const err = error as { name?: string; cause?: { code?: string; message?: string } };
	if (err.name === 'TimeoutError' || err.name === 'AbortError') {
		return mutation
			? failure(
					'OUTCOME_UNKNOWN',
					`${where} did not answer ${command} within ${HOSTED_TIMEOUT_MS / 1000} seconds, so whether it applied is not known`,
					`Read the state back before running ${command} again`,
				)
			: failure(
					'TIMEOUT',
					`${where} did not answer ${command} within ${HOSTED_TIMEOUT_MS / 1000} seconds`,
					'Run the command again; if it keeps timing out, check the service health',
					{ retryable: true },
				);
	}
	// Name the reason (ECONNREFUSED, ENOTFOUND, a certificate error), never the request
	const reason = err.cause?.code ?? err.cause?.message ?? (error as Error)?.message ?? 'unknown';
	if (mutation && !NEVER_CONNECTED.test(reason)) {
		return failure(
			'OUTCOME_UNKNOWN',
			`The connection to ${where} failed while running ${command} (${reason}), so whether it applied is not known`,
			`Read the state back before running ${command} again`,
		);
	}
	return failure(
		'CONNECTION_ERROR',
		`Could not reach ${where} to run ${command}: ${reason}`,
		'Check --service and that the service is running (its /api/v1/health answers), then run the command again',
		{ retryable: true },
	);
}

/** Failures that happen before a request is sent: the command cannot have run. */
const NEVER_CONNECTED =
	/^(bad port|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|CERT_|ERR_TLS_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_)/;
