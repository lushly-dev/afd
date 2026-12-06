/**
 * @fileoverview Connect command
 */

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
	getClient,
	headersOrExit,
	inferTransport,
	isUnauthorizedError,
	setClient,
	tryConnect,
} from '../connection.js';
import {
	HEADERS_ENV,
	redactUrl,
	stripOAuthUrlCredentials,
	urlHasCredentials,
} from '../credentials.js';
import {
	exitCodes,
	exitWithFailure,
	printClientStatus,
	printError,
	printInfo,
	printStatus,
	printSuccess,
	printWarning,
	progress,
	redactUrlsIn,
} from '../output.js';
import { headerOption, transportOption } from './options.js';

export { getClient, setClient } from '../connection.js';

interface ConnectOptions extends ConnectFlags {
	transport?: CliTransport;
	timeout: string;
	reconnect: boolean;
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
		.action(async (url: string, options: ConnectOptions) => {
			const headers = headersOrExit(options.header);
			const transport = options.transport ?? inferTransport(url);
			const timeout = Number.parseInt(options.timeout, 10);
			const spinner = progress('Connecting...', undefined);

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

				spinner.succeed('Connected');
				console.log();

				printStatus({
					connected: true,
					url,
					serverName: result.serverInfo.name,
					serverVersion: result.serverInfo.version,
				});

				// Save every option needed to reproduce this connection in another
				// process, except headers and OAuth URL credentials (never written to config.json).
				const sanitized = stripOAuthUrlCredentials(url);
				saveConnection({
					url: sanitized.url,
					transport,
					timeout,
					autoReconnect: options.reconnect !== false,
				});

				if (sanitized.stripped) {
					console.log();
					printWarning(
						'OAuth credentials in the URL were stripped and not saved to config.json. Use "afd auth login <url>" instead.'
					);
				}
				if (urlHasCredentials(sanitized.url)) {
					console.log();
					printWarning(
						`The URL contains credentials and is saved in ${getConfigPath()} (readable only by you). ` +
							`Prefer --header "Authorization: Bearer <token>" or ${HEADERS_ENV}.`
					);
				}
				if (Object.keys(headers).length > 0) {
					console.log();
					printInfo(
						`Request headers are not saved. Pass --header again or set ${HEADERS_ENV} for later commands.`
					);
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
						suggestion: unauthorized
							? `If the server uses OAuth 2.1, run "afd auth login ${redactUrl(url)}" first, or pass --header "Name: value"`
							: `Check that the server is running at ${redactUrl(url)} and that the transport is right (--transport)`,
						retryable: !unauthorized,
					},
					exitCodes().notConnected,
					undefined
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
		.action(async () => {
			const hadStoredConnection = Boolean(getConfig().serverUrl);
			const client = getClient();
			if (!client && !hadStoredConnection) {
				printError('Not connected to any server');
				return;
			}

			await client?.disconnect();
			setClient(null);
			deleteConfig('serverUrl');
			deleteConfig('transport');
			deleteConfig('autoReconnect');
			printSuccess('Disconnected');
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
		.action(async (options: ConnectFlags) => {
			const attempt = await tryConnect({ headers: headersOrExit(options.header) });
			printClientStatus(attempt.client);
			if (!attempt.client && attempt.url !== undefined) {
				printError(`Could not connect to ${redactUrl(attempt.url)}`, attempt.error);
			}
		});
}
