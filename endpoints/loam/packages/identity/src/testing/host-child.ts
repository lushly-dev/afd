/**
 * @fileoverview The test-only auth host's child process (phase 3 specification, 2.4): Better Auth
 * from `createLoamAuthOptions`, on `node:sqlite` in the host's scratch directory, with a mail sink, the
 * organization and its people seeded, and the binding pinned. Bootstrapped via `@lushly-dev/afd-auth/testing` (#2776).
 */

import { appendFile } from 'node:fs/promises';
import {
	listenTestHttpServer,
	openTestSqliteDatabase,
	runTestHostChild,
} from '@lushly-dev/afd-auth/testing';
import { toNodeHandler } from 'better-auth/node';
import { avatarBytesCheck, avatarUrlCheck } from '../avatar.js';
import { type AvatarImporter, avatarContentHash } from '../avatar-import.js';
import type { HostChildConfig, HostReadyPayload, TestAvatarFixtureV1 } from './index.js';
import { createTestProvider } from './provider.js';

/** Build an offline avatar importer over `fixtures` so browser suites never make external requests (#2774). */
function fixtureAvatarImporter(
	fixtures: Readonly<Record<string, TestAvatarFixtureV1>>
): AvatarImporter {
	return async (rawUrl) => {
		const checkedUrl = avatarUrlCheck(rawUrl);
		if (!checkedUrl.ok) return checkedUrl;
		if (!Object.hasOwn(fixtures, rawUrl)) {
			return { ok: false, reason: 'no offline avatar fixture is registered for this URL' };
		}
		const entry = fixtures[rawUrl] as TestAvatarFixtureV1;
		const bytes = Buffer.from(entry.bodyBase64, 'base64');
		const checkedBytes = avatarBytesCheck(bytes, entry.contentType);
		if (!checkedBytes.ok) return { ...checkedBytes, kind: 'image' };
		return {
			ok: true,
			sourceUrl: rawUrl,
			contentType: checkedBytes.value,
			bytes,
			hash: avatarContentHash(bytes),
		};
	};
}

/** The deployer's pre-registration (9.4): an owner's session, through the server API, as `loam-host` will do it. */
async function registerClients(
	auth: Awaited<ReturnType<typeof createTestProvider>>['auth'],
	config: HostChildConfig
): Promise<Record<string, string>> {
	const clients: Record<string, string> = {};
	if (!config.clients?.length) return clients;
	const owner = config.people.find((person) => person.role === 'owner' && person.password);
	if (!owner) throw new Error('Pre-registering a client needs a seeded owner with a password');
	const api = auth.api as unknown as Record<string, (input: unknown) => Promise<unknown>>;
	const signedIn = (await api.signInEmail?.({
		body: { email: owner.email, password: owner.password },
		asResponse: true,
	})) as Response;
	const cookie = signedIn.headers
		.getSetCookie()
		.map((line) => line.split(';')[0])
		.join('; ');
	for (const client of config.clients) {
		const made = (await api.adminCreateOAuthClient?.({
			headers: new Headers({ cookie }),
			body: {
				client_name: client.name,
				redirect_uris: [client.redirect],
				token_endpoint_auth_method: 'none',
				application_type: 'native',
				grant_types: ['authorization_code', 'refresh_token'],
				response_types: ['code'],
			},
		})) as { client_id: string };
		clients[client.name] = made.client_id;
	}
	return clients;
}

void runTestHostChild<HostChildConfig, HostReadyPayload>({
	envVar: 'LOAM_AUTH_HOST',
	includeErrorMessage: true,
	async start(config) {
		const database = openTestSqliteDatabase(config.databasePath);
		try {
			const { auth, organizationId, people } = await createTestProvider({
				...config,
				database,
				...(config.avatarFixtures
					? { avatar: { importer: fixtureAvatarImporter(config.avatarFixtures) } }
					: {}),
				async send(message) {
					await appendFile(config.mailPath, `${JSON.stringify(message)}\n`);
				},
			});
			const clients = await registerClients(auth, config);
			const server = await listenTestHttpServer({
				port: config.port,
				handler: toNodeHandler(auth),
			});
			return {
				payload: { organizationId, people, clients },
				async close() {
					await server.close();
					database.close();
				},
			};
		} catch (error) {
			database.close();
			throw error;
		}
	},
});
