import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { startManagedTestHost } from '../../src/testing/index.js';
import type { RunConfig } from './contract.js';
import { startOAuthProvider } from './oauth-provider.js';
import type { FixtureConfig } from './provider.js';

export async function startLocal(
	directory: string,
	revision: string,
	deadlineMs: number,
	signal: AbortSignal,
	expectedEmail = 'oauth@example.test'
) {
	// 8 s per operation absorbs a loaded shared host. The 15 s session keeps the restart margin
	// (restart + operation + 1 s skew = 12 s) 3 s under the session lifetime, as before.
	const operationTimeoutMs = 8_000;
	let oauth: Awaited<ReturnType<typeof startOAuthProvider>> | undefined;
	let config: RunConfig | undefined;

	const host = await startManagedTestHost<FixtureConfig, { instanceId?: string }>({
		scratchPrefix: 'afd-better-auth-',
		entryPath: resolve(directory, 'server.mjs'),
		envVar: 'AFD_BA_INTERNAL_CONFIG',
		timeoutMs: operationTimeoutMs,
		signal,
		errorPrefix: 'Provider startup',
		async prepare({ port, scratch, databasePath }) {
			const certificatePath = resolve(scratch, 'certificate.pem');
			const privateKeyPath = resolve(scratch, 'private-key.pem');
			await promisify(execFile)(
				'openssl',
				[
					'req',
					'-x509',
					'-newkey',
					'rsa:2048',
					'-nodes',
					'-keyout',
					privateKeyPath,
					'-out',
					certificatePath,
					'-days',
					'1',
					'-subj',
					'/CN=localhost',
					'-addext',
					'subjectAltName=IP:127.0.0.1,DNS:localhost',
				],
				{ timeout: 15_000, signal }
			);
			const origin = `https://127.0.0.1:${port}`;
			oauth = await startOAuthProvider();
			signal.throwIfAborted();
			config = {
				mode: 'local',
				appURL: origin,
				providerId: 'afd-local-oauth',
				callbackURL: `${origin}/api/auth/callback/afd-local-oauth`,
				returnURL: `${origin}/`,
				expectedEmail,
				revision,
				controlKey: randomBytes(32).toString('hex'),
				restartCommand: [],
				deadlineMs,
				operationTimeoutMs,
				restartTimeoutMs: 3_000,
				sessionExpiresIn: 15,
				sessionUpdateAge: 1,
			};
			oauth.registerCallback(config.callbackURL);
			return {
				origin,
				host: '127.0.0.1',
				port,
				databasePath,
				secret: randomBytes(32).toString('hex'),
				controlKey: config.controlKey,
				providerId: config.providerId,
				expectedEmail: config.expectedEmail,
				revision,
				assetPath: resolve(directory, 'fixture.js'),
				clientId: 'afd-local-client',
				clientSecret: 'afd-local-secret',
				localOAuthOrigin: oauth.origin,
				certificatePath,
				privateKeyPath,
				expiresIn: config.sessionExpiresIn,
				updateAge: config.sessionUpdateAge,
			};
		},
		async onClose() {
			await oauth?.close();
		},
	});

	if (!config) {
		await host.close();
		throw new Error('Provider startup failed');
	}
	const runConfig = config;
	return {
		config: runConfig,
		async restart(timeoutMs = runConfig.operationTimeoutMs) {
			await host.restart(Math.min(timeoutMs, runConfig.operationTimeoutMs));
		},
		close: host.close,
	};
}
