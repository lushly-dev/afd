/**
 * @fileoverview Connect command
 */

import { success, type Warning } from '@lushly-dev/afd-core';
import type { Command } from 'commander';
import {
	type CliTransport,
	deleteConfig,
	getConfig,
	getConfigPath,
	saveConnection,
} from '../config.js';
import {
	type ConnectFlags,
	connectWithAuth,
	exitWithUrlUserinfoError,
	getActiveTransport,
	getClient,
	headersOrExit,
	inferTransport,
	isUnauthorizedError,
	setClient,
	tryConnect,
	UrlUserinfoError,
} from '../connection.js';
import {
	HEADERS_ENV,
	redactUrl,
	stripOAuthUrlCredentials,
	urlHasCredentials,
	urlHasUserinfo,
} from '../credentials.js';
import {
	exitCodes,
	exitWithFailure,
	type OutputFormat,
	printClientStatus,
	printError,
	printInfo,
	printResult,
	printStatus,
	printSuccess,
	printWarning,
	progress,
	redactUrlsIn,
} from '../output.js';
import { formatOption, headerOption, transportOption } from './options.js';

export { getClient, setClient } from '../connection.js';

interface ConnectOptions extends ConnectFlags {
	transport?: CliTransport;
	timeout: string;
	reconnect: boolean;
	format: OutputFormat;
}

interface DisconnectOptions {
	format: OutputFormat;
}

interface StatusOptions extends ConnectFlags {
	format: OutputFormat;
}

/**
 * How to recover when `url` could not be reached: `connect` puts it on its
 * failure, and `status` on `data.error` when the saved server is unreachable.
 */
function connectionSuggestion(url: string, unauthorized: boolean, saved = false): string {
	const shown = redactUrl(url);
	if (unauthorized) {
		return `If the server uses OAuth 2.1, run "afd auth login ${shown}" first, or pass --header "Name: value"`;
	}
	return saved
		? `Check that the server is running at ${shown}; if the transport is wrong, run "afd connect <url> --transport <type>" again`
		: `Check that the server is running at ${shown} and that the transport is right (--transport)`;
}

/**
 * Register the connect command.
 */
export function registerConnectCommand(program: Command): void {
	program
		.command('connect')
		.description('Connect to an MCP server and save the connection for later commands')
		.argument('<url>', 'Server URL (e.g., http://localhost:3100/mcp)')
		.addOption(
			transportOption(
				'Transport type (default: sse for a /sse URL, http for a /message URL, streamable-http otherwise)'
			)
		)
		.option('--timeout <ms>', 'Connection timeout in milliseconds', '30000')
		.option(
			'--no-reconnect',
			'Save the connection with auto-reconnect off: "afd shell" will not reconnect when it drops'
		)
		.addOption(headerOption())
		.addOption(formatOption())
		.action(async (url: string, options: ConnectOptions) => {
			if (urlHasUserinfo(url)) {
				return exitWithUrlUserinfoError(url, options.format);
			}
			const headers = headersOrExit(options.header, options.format);
			const transport = options.transport ?? inferTransport(url);
			const timeout = Number.parseInt(options.timeout, 10);
			const spinner = progress('Connecting...', options.format);

			try {
				// Disconnect existing client
				await getClient()?.disconnect();

				// `connect` is one-shot, so a dropped stream must not start a
				// reconnect loop that keeps the process alive. `--no-reconnect`
				// is saved for `afd shell`, the only long-lived client.
				const { client, initResult: result } = await connectWithAuth({
					url,
					transport,
					timeout,
					autoReconnect: false,
					headers,
				});
				setClient(client);

				// Save every option needed to reproduce this connection in another
				// process, except headers and OAuth URL credentials (never written to config.json).
				const sanitized = stripOAuthUrlCredentials(url);
				saveConnection({
					url: sanitized.url,
					transport,
					timeout,
					autoReconnect: options.reconnect !== false,
				});

				const warnings: Warning[] = [];
				if (sanitized.stripped) {
					warnings.push({
						code: 'OAUTH_CREDENTIALS_STRIPPED',
						message:
							'OAuth credentials in the URL were stripped and not saved to config.json. Use "afd auth login <url>" instead.',
					});
				}
				if (urlHasCredentials(sanitized.url)) {
					warnings.push({
						code: 'URL_CONTAINS_CREDENTIALS',
						message:
							`The URL contains credentials and is saved in ${getConfigPath()} (readable only by you). ` +
							`Prefer --header "Authorization: Bearer <token>" or ${HEADERS_ENV}.`,
					});
				}
				if (Object.keys(headers).length > 0) {
					warnings.push({
						code: 'HEADERS_NOT_SAVED',
						message: `Request headers are not saved. Pass --header again or set ${HEADERS_ENV} for later commands.`,
					});
				}

				if (options.format === 'json') {
					spinner.stop();
					printResult(
						success(
							{
								connected: true,
								url: redactUrl(sanitized.url),
								transport,
								serverInfo: {
									name: result.serverInfo.name,
									version: result.serverInfo.version,
								},
							},
							warnings.length > 0 ? { warnings } : undefined
						),
						{ format: 'json' }
					);
					return;
				}

				spinner.succeed('Connected');
				console.log();

				printStatus({
					connected: true,
					url,
					serverName: result.serverInfo.name,
					serverVersion: result.serverInfo.version,
				});

				for (const warning of warnings) {
					console.log();
					if (warning.code === 'HEADERS_NOT_SAVED') {
						printInfo(warning.message);
					} else {
						printWarning(warning.message);
					}
				}
			} catch (error) {
				await getClient()
					?.disconnect()
					.catch(() => undefined);
				setClient(null);
				spinner.fail('Connection failed');
				const unauthorized = isUnauthorizedError(error);
				const detail =
					error instanceof Error && error.message ? `: ${redactUrlsIn(error.message)}` : '';
				exitWithFailure(
					{
						code: unauthorized ? 'UNAUTHORIZED' : 'CONNECTION_ERROR',
						message: `Could not connect to ${redactUrl(url)}${detail}`,
						suggestion: connectionSuggestion(url, unauthorized),
						retryable: !unauthorized,
					},
					exitCodes().notConnected,
					options.format
				);
			}
		});
}

/**
 * Register the disconnect command.
 */
export function registerDisconnectCommand(program: Command): void {
	program
		.command('disconnect')
		.description('Disconnect from the MCP server')
		.addOption(formatOption())
		.action(async (options: DisconnectOptions) => {
			const storedUrl = getConfig().serverUrl;
			const hadStoredConnection = Boolean(storedUrl);
			const client = getClient();
			const previousUrl = client?.getStatus().url ?? storedUrl;
			if (!client && !hadStoredConnection) {
				if (options.format === 'json') {
					printResult(success({ disconnected: false }), { format: 'json' });
				} else {
					printError('Not connected to any server');
				}
				return;
			}

			await client?.disconnect();
			setClient(null);
			deleteConfig('serverUrl');
			deleteConfig('transport');
			deleteConfig('autoReconnect');
			if (options.format === 'json') {
				printResult(
					success({
						disconnected: true,
						...(previousUrl ? { url: redactUrl(previousUrl) } : {}),
					}),
					{ format: 'json' }
				);
			} else {
				printSuccess('Disconnected');
			}
		});
}

/**
 * Register the status command.
 */
export function registerStatusCommand(program: Command): void {
	program
		.command('status')
		.description('Show connection status')
		.addOption(headerOption())
		.addOption(formatOption())
		.action(async (options: StatusOptions) => {
			const attempt = await tryConnect({
				headers: headersOrExit(options.header, options.format),
			});
			if (options.format === 'json') {
				if (attempt.client) {
					const status = attempt.client.getStatus();
					const url = status.url ?? getConfig().serverUrl;
					const transport =
						getActiveTransport() ??
						getConfig().transport ??
						(url ? inferTransport(url) : undefined);
					printResult(
						success({
							connected: status.state === 'connected',
							...(url ? { url: redactUrl(url) } : {}),
							...(transport ? { transport } : {}),
							...(status.serverInfo
								? {
										serverInfo: {
											name: status.serverInfo.name,
											version: status.serverInfo.version,
										},
									}
								: {}),
						}),
						{ format: 'json' }
					);
					return;
				}
				if (attempt.url !== undefined) {
					const userinfoError =
						attempt.error instanceof UrlUserinfoError ? attempt.error : undefined;
					const unauthorized = !userinfoError && isUnauthorizedError(attempt.error);
					const detail = attempt.error?.message ? `: ${redactUrlsIn(attempt.error.message)}` : '';
					const transport = getConfig().transport ?? inferTransport(attempt.url);
					printResult(
						success({
							connected: false,
							url: redactUrl(attempt.url),
							transport,
							error: userinfoError
								? {
										code: userinfoError.code,
										message: userinfoError.message,
										suggestion: userinfoError.suggestion,
										retryable: false,
									}
								: {
										code: unauthorized ? 'UNAUTHORIZED' : 'CONNECTION_ERROR',
										message: `Could not connect to ${redactUrl(attempt.url)}${detail}`,
										suggestion: connectionSuggestion(attempt.url, unauthorized, true),
										retryable: !unauthorized,
									},
						}),
						{ format: 'json' }
					);
					return;
				}
				printResult(success({ connected: false }), { format: 'json' });
				return;
			}
			printClientStatus(attempt.client);
			if (!attempt.client && attempt.url !== undefined) {
				if (attempt.error instanceof UrlUserinfoError) {
					printError(attempt.error.message, attempt.error);
				} else {
					printError(`Could not connect to ${redactUrl(attempt.url)}`, attempt.error);
				}
			}
		});
}
