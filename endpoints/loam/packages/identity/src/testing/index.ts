/**
 * @fileoverview `@lushly-dev/loam-identity/testing`: the test-only auth host (phase 3 specification, 2.4).
 * A real Better Auth server in a child process, from `createLoamAuthOptions`, standing in for phase 6's
 * hosted lane as D64's relay did for mounts, and named so wherever its result is recorded. It proves
 * nothing of the hosted lane, its database or its server kernel. Built on the shared test-host lifecycle
 * in `@lushly-dev/afd-auth/testing` (#2776).
 */

import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { startManagedTestHost } from '@lushly-dev/afd-auth/testing';
import type { IdentityMethodV1 } from '@lushly-dev/loam-manifest';
import type { LoamMailV1, LoamOidcProviderV1 } from '../options.js';

export { startTestOidcProvider, type TestOidcPersonV1, type TestOidcProvider } from './oidc.js';
export { seedTestPeople, TEST_RATE_LIMIT } from './provider.js';
export { type Answer, linkIn, TestBrowser } from './requests.js';
export { SoftAuthenticator, type SoftCredentialV1 } from './webauthn.js';

/** A person the host seeds: an account, and a member row when `role` is set. */
export interface TestPersonV1 {
	/** The id the provider gives them. Default one it makes. */
	id?: string;
	email: string;
	name?: string;
	/** Their role in the organization; `null` seeds an account that is no member. */
	role: 'owner' | 'admin' | 'member' | null;
	/** A password account, for `methods` holding `password`. */
	password?: string;
	/** Default true. */
	emailVerified?: boolean;
}

/** An offline avatar fixture served to the test auth host's importer without any external request (#2774). */
export interface TestAvatarFixtureV1 {
	contentType: string;
	bodyBase64: string;
}

export interface TestAuthHostOptions {
	organization: { slug: string; name: string };
	people: readonly TestPersonV1[];
	/** Default `['passkey', 'password']`, so a seeded person can sign in with a password. */
	methods?: readonly IdentityMethodV1[];
	/** The workspace the binding names. Default `personal`. */
	workspace?: string;
	/**
	 * The origin the provider is served at, when something in front of it proxies `<path>` to it, as the
	 * harness's HTTPS server does from step 3. Default the host's own `http://127.0.0.1:<port>`.
	 */
	origin?: string;
	/** The provider's path under the origin. Default `/api/auth`. */
	path?: string;
	/** The deployer's single sign-on providers, each named in `methods` as `oidc:<id>` (2.6). */
	oidc?: readonly LoamOidcProviderV1[];
	/** Whom `bootstrapOrganization` invites as the first owner; its join link is in the mail (5.6). */
	bootstrapOwner?: string;
	/**
	 * OAuth clients the deployer pre-registers (9.4), each a public native client with one redirect URI, registered at
	 * start through the server API by the first seeded owner with a password. Their ids are in `clients`, by name.
	 */
	clients?: readonly { name: string; redirect: string }[];
	/** Offline avatar fixtures keyed by HTTPS URL (#2774): checked by `avatarUrlCheck` and `avatarBytesCheck`, no network. */
	avatarFixtures?: Readonly<Record<string, TestAvatarFixtureV1>>;
}

export interface TestAuthHost {
	/** Where the host listens: `http://127.0.0.1:<port>`. */
	readonly listening: string;
	/** The origin and path the provider answers as, `<origin><path>`. */
	readonly baseURL: string;
	readonly origin: string;
	/** The organization the binding pins. */
	readonly organizationId: string;
	/** Each seeded person's user id, by email. */
	readonly people: Readonly<Record<string, string>>;
	/** Each pre-registered OAuth client's id, by name. */
	readonly clients: Readonly<Record<string, string>>;
	/** Every message the provider has sent, in order. */
	mail(): Promise<LoamMailV1[]>;
	/** The provider's database, read-only unless asked: a test's direct change stands for a provider-side one. */
	db(options?: { writable?: boolean }): DatabaseSync;
	/** Stop the host and remove its scratch directory; idempotent. */
	close(): Promise<void>;
}

/** What the parent gives its child, through the environment. */
export interface HostChildConfig {
	port: number;
	baseURL: string;
	secret: string;
	databasePath: string;
	mailPath: string;
	workspace: string;
	organization: { slug: string; name: string };
	people: readonly TestPersonV1[];
	methods: readonly IdentityMethodV1[];
	shell: string;
	oidc?: readonly LoamOidcProviderV1[];
	bootstrapOwner?: string;
	clients?: readonly { name: string; redirect: string }[];
	avatarFixtures?: Readonly<Record<string, TestAvatarFixtureV1>>;
}

export interface HostReadyPayload {
	organizationId: string;
	people: Record<string, string>;
	clients: Record<string, string>;
}

export type HostReady = ({ ready: true } & HostReadyPayload) | { ready: false; message: string };

const STARTUP_MS = 30_000;

/**
 * The child's entry: the built module beside this one, or, when this runs from source under a test
 * runner, the source itself through `tsx`, resolved from this package.
 */
function childEntry(): { path: string; execArgv: string[]; cwd: string } {
	const source = import.meta.url.endsWith('.ts');
	const here = new URL(source ? './host-child.ts' : './host-child.js', import.meta.url);
	return {
		path: fileURLToPath(here),
		execArgv: source ? ['--import', 'tsx'] : [],
		cwd: fileURLToPath(new URL('../../', import.meta.url)),
	};
}

/**
 * Start a real Better Auth server in a child process, seeded with `organization` and `people` and the
 * binding pinned, and wait until it listens. Everything it writes is in a scratch directory that `close`
 * removes, on success and on failure.
 */
export async function startTestAuthHost(options: TestAuthHostOptions): Promise<TestAuthHost> {
	const opened: DatabaseSync[] = [];
	const entry = childEntry();
	let listening = '';
	let origin = '';
	let baseURL = '';
	let mailPath = '';

	const host = await startManagedTestHost<HostChildConfig, HostReadyPayload>({
		scratchPrefix: 'loam-auth-host-',
		entryPath: entry.path,
		cwd: entry.cwd,
		execArgv: entry.execArgv,
		envVar: 'LOAM_AUTH_HOST',
		timeoutMs: STARTUP_MS,
		errorPrefix: 'Auth host startup',
		prepare({ port, scratch, databasePath }) {
			listening = `http://127.0.0.1:${port}`;
			origin = options.origin ?? listening;
			const path = options.path ?? '/api/auth';
			baseURL = `${origin}${path}`;
			mailPath = join(scratch, 'mail.jsonl');
			return {
				port,
				baseURL,
				secret: randomBytes(32).toString('hex'),
				databasePath,
				mailPath,
				workspace: options.workspace ?? 'personal',
				organization: options.organization,
				people: options.people,
				methods: options.methods ?? ['passkey', 'password'],
				// The shell is served at the path the provider's `api/auth` hangs from.
				shell: `${origin}${path.replace(/api\/auth\/?$/, '')}`.replace(/([^/])$/, '$1/'),
				...(options.oidc ? { oidc: options.oidc } : {}),
				...(options.bootstrapOwner ? { bootstrapOwner: options.bootstrapOwner } : {}),
				...(options.clients ? { clients: options.clients } : {}),
				...(options.avatarFixtures ? { avatarFixtures: options.avatarFixtures } : {}),
			};
		},
		onClose() {
			for (const database of opened.splice(0)) {
				try {
					database.close();
				} catch {
					// Already closed by the test.
				}
			}
		},
	});

	return {
		listening,
		baseURL,
		origin,
		organizationId: host.ready.organizationId,
		people: host.ready.people,
		clients: host.ready.clients,
		async mail() {
			const text = await readFile(mailPath, 'utf8').catch(() => '');
			return text
				.split('\n')
				.filter(Boolean)
				.map((line) => JSON.parse(line) as LoamMailV1);
		},
		db({ writable = false } = {}) {
			const database = new DatabaseSync(host.databasePath, { readOnly: !writable });
			opened.push(database);
			return database;
		},
		close: host.close,
	};
}
