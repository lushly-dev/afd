/**
 * @fileoverview The `auth` chunk (phase 3 specification, 4.2 and 4.3), which stage B loads in `provider` mode only:
 * Better Auth's client with its passkey and organization plugins, `BetterAuthAdapter` started from the probe's state,
 * Loam's own session capability over `loamServerPlugin`'s endpoints, the passkey capability with the provider's codes
 * kept, and `SessionSync`, so a sign-out in one tab reaches every tab of the profile. The page reads the session again
 * when it becomes visible, comes online, and every 60 seconds while visible, so another device's revocation shows.
 */

import { passkeyClient } from '@better-auth/passkey/client';
import {
	type AuthAdapter,
	type AuthSessionState,
	type BetterAuthAdapterOptions,
	BetterAuthSessionAdapter,
	type OrganizationAccess,
	type OrganizationInvitation,
	type PasskeyRow,
	type SessionRow,
	SessionSync,
} from '@lushly-dev/afd-auth';
import type { LoamShell } from '@lushly-dev/loam-chrome';
import type { LoamAccountAccessV1 } from '@lushly-dev/loam-kernel';
import { personIdFits } from '@lushly-dev/loam-kernel/person';
import { returnedError } from '@lushly-dev/loam-kernel/person-refusal';
import { createAuthClient } from 'better-auth/client';
import type { ProviderIdentity } from './identity.js';
import { holdAccount, holdClient } from './person-read.js';

// Standalone account pages apply the saved appearance before mounting, after loading auth.
export { applyPageAppearance } from './page-appearance.js';

type BetterAuthClient = BetterAuthAdapterOptions['client'];

/** How often a visible page reads the session again (4.3). */
export const REFRESH_EVERY_MS = 60_000;

/** The codes the passkey client answers when the person dismissed the ceremony, or it timed out. */
const CANCELLED = new Set([
	'AUTH_CANCELLED',
	'REGISTRATION_CANCELLED',
	'ERROR_CEREMONY_ABORTED',
	'ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY',
]);

/** A refusal with the provider's code, which the kernel keeps where it is its own (15). */
const refusal = (code: string | undefined, message: string | undefined): Error =>
	Object.assign(new Error(message ?? 'The sign-in provider refused the request'), {
		code: code !== undefined && CANCELLED.has(code) ? 'PASSKEY_CANCELLED' : code,
	});

type Answer<T> = Promise<{ data?: T | null; error?: { code?: string; message?: string } | null }>;

async function answered<T>(run: () => Answer<T>): Promise<T | null | undefined> {
	const result = await run();
	if (result?.error)
		throw Object.assign(refusal(result.error.code, result.error.message), {
			status: (result.error as { status?: number }).status,
		});
	return result?.data;
}

interface PasskeyAnswer {
	id: string;
	name?: string | null;
	createdAt: string | Date;
	deviceType?: string;
	backedUp?: boolean;
}

const passkeyRow = (row: PasskeyAnswer): PasskeyRow => ({
	id: row.id,
	...(row.name ? { name: row.name } : {}),
	createdAt: new Date(row.createdAt),
	...(row.deviceType === 'singleDevice' || row.deviceType === 'multiDevice'
		? { deviceType: row.deviceType }
		: {}),
	...(typeof row.backedUp === 'boolean' ? { backedUp: row.backedUp } : {}),
});

/** A request to the provider, its code kept on a refusal (15). `path` is under `authBase`. */
const requester =
	(authBase: string) =>
	async (path: string, body?: unknown): Promise<Record<string, unknown>> => {
		const response = await fetch(`${authBase}${path}`, {
			method: body === undefined ? 'GET' : 'POST',
			credentials: 'same-origin',
			headers: body === undefined ? {} : { 'content-type': 'application/json' },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		const json = (await response.json().catch(() => null)) as Record<string, unknown> | null;
		// The status travels with the code: a refusal (4xx) is not retried as an outage is (the review of step 4's N1).
		if (!response.ok)
			throw Object.assign(refusal(json?.code as string | undefined, json?.message as string), {
				status: response.status,
				// Better Auth's rate limiter says when to come back, in seconds (the final check's IMPROVEMENT 2).
				...(response.headers.get('x-retry-after')
					? { retryAfter: Number(response.headers.get('x-retry-after')) }
					: {}),
			});
		return json ?? {};
	};

/** Loam's session capability (4.6): `loamServerPlugin`'s endpoints, handles and never tokens, no fresh session to list. */
function loamSessions(authBase: string): NonNullable<AuthAdapter['sessions']> {
	const loam = requester(authBase);
	const request = (path: string, body?: unknown) => loam(`/loam/${path}`, body);
	return {
		async listSessions() {
			const { sessions } = (await request('sessions')) as {
				sessions: Array<Record<string, string | boolean | null>>;
			};
			return sessions.map(
				(row): SessionRow => ({
					handle: row.handle as string,
					current: row.current === true,
					createdAt: new Date(row.createdAt as string),
					updatedAt: new Date(row.updatedAt as string),
					...(row.expiresAt ? { expiresAt: new Date(row.expiresAt as string) } : {}),
					...(row.device ? { device: row.device as string } : {}),
				})
			);
		},
		// Loam's provider answers how many it revoked, which `session-revoke` reports.
		revokeSession: (target) => request('revoke-person', { target }) as unknown as Promise<void>,
	};
}

/** Loam's account capability (5.1, 5.3, 5.4, 7.2): `loamServerPlugin`'s reads and Better Auth's `update-user`. */
function loamAccount(authBase: string, onUpdated?: () => Promise<void>): LoamAccountAccessV1 {
	const request = requester(authBase);
	const post = (p: string, b: unknown) => request(p, b).then(() => undefined);
	const bound = (expectedPerson?: string) => (expectedPerson ? { expectedPerson } : {});
	return {
		get: () => request('/loam/account') as never,
		update: async (changes) => {
			await post('/update-user', changes);
			await onUpdated?.();
		},
		members({ limit, offset }) {
			const query = new URLSearchParams();
			if (limit !== undefined) query.set('limit', String(limit));
			if (offset !== undefined) query.set('offset', String(offset));
			return request(`/loam/members?${query}`) as never;
		},
		invitations: async () =>
			((await request('/loam/invitations')) as { invitations: never[] }).invitations,
		// The workspace's connected agents, and the person's disconnect and narrowing and an owner's removal (5.3, 9.2;
		// step 7, #2784).
		agents: async () => ((await request('/loam/connected-agents')) as { agents: never[] }).agents,
		disconnectAgent: (agent) => post('/loam/connected-agents/disconnect', { agent }),
		updateAgent: (agent, access, previous) =>
			post('/loam/connected-agents/update', { agent, access, previous }),
		removeAgent: (agent, forget) => post('/loam/connected-agents/remove', { agent, forget }),
		deleteAccount: (expectedPerson) =>
			request('/loam/account/delete', bound(expectedPerson)) as never,
		exportAccount: (expectedPerson) =>
			request('/loam/account/export', bound(expectedPerson)) as never,
	};
}

/**
 * The organization capability over Better Auth's routes (7.2), each naming the bound organization by id, never the
 * session's active one (2.3), and keeping the provider's codes, which the kernel maps (15).
 */
function loamOrganization(authBase: string): OrganizationAccess {
	const request = requester(authBase);
	const post = (p: string, b: unknown) => request(p, b).then(() => undefined);
	const invitation = (row: Record<string, unknown>): OrganizationInvitation => ({
		id: row.id as string,
		organizationId: row.organizationId as string,
		email: row.email as string,
		role: row.role as string,
		status: row.status as OrganizationInvitation['status'],
		expiresAt: new Date(row.expiresAt as string),
	});
	const unsupported = async (): Promise<never> => {
		throw refusal('IDENTITY_PROVIDER_UNAVAILABLE', 'Loam reads its members through member-list');
	};
	return {
		membership: unsupported,
		listMembers: unsupported,
		// Loam's own leave (phase 6's S4): Better Auth's `/organization/leave` is not served.
		leave: (organizationId) => post('/loam/leave', { organizationId }),
		invite: async (organizationId, { email, role }) =>
			invitation(await request('/organization/invite-member', { organizationId, email, role })),
		listInvitations: async (organizationId) =>
			(
				(await request(
					`/organization/list-invitations?organizationId=${encodeURIComponent(organizationId)}`
				)) as unknown as Record<string, unknown>[]
			).map(invitation),
		cancelInvitation: (_organizationId, invitationId) =>
			post('/organization/cancel-invitation', { invitationId }),
		removeMember: (organizationId, memberId) =>
			post('/organization/remove-member', { organizationId, memberIdOrEmail: memberId }),
		setRole: (organizationId, memberId, role) =>
			post('/organization/update-member-role', { organizationId, memberId, role }),
		listOwnInvitations: unsupported,
		acceptInvitation: (invitationId) => post('/organization/accept-invitation', { invitationId }),
		rejectInvitation: (invitationId) => post('/organization/reject-invitation', { invitationId }),
	};
}

/** The passkey capability over the passkey client, keeping the provider's codes (5.2, 5.8). */
function loamPasskeys(client: BetterAuthClient): NonNullable<AuthAdapter['passkeys']> {
	const passkey = client.passkey as NonNullable<BetterAuthClient['passkey']>;
	return {
		listPasskeys: async () =>
			((await answered(() => passkey.listUserPasskeys() as Answer<PasskeyAnswer[]>)) ?? []).map(
				passkeyRow
			),
		async addPasskey(options) {
			if (typeof globalThis.PublicKeyCredential !== 'function') {
				throw refusal('PASSKEY_UNSUPPORTED', 'This browser cannot create a passkey');
			}
			const created = await answered(
				() =>
					passkey.addPasskey(
						options?.name ? { name: options.name } : undefined
					) as Answer<PasskeyAnswer>
			);
			if (!created) throw refusal(undefined, 'The provider returned no passkey');
			return passkeyRow(created);
		},
		async renamePasskey(id, name) {
			await answered(() => passkey.updatePasskey({ id, name }) as Answer<unknown>);
		},
		async removePasskey(id) {
			await answered(() => passkey.deletePasskey({ id }) as Answer<unknown>);
			// The authenticator learns the credential is gone, where the browser can say so (W32).
			const signal = (
				globalThis.PublicKeyCredential as unknown as {
					signalUnknownCredential?(options: { rpId: string; credentialId: string }): Promise<void>;
				}
			)?.signalUnknownCredential;
			await signal?.({ rpId: location.hostname, credentialId: id }).catch(() => undefined);
		},
	};
}

const makeClient = (authBase: string) =>
	createAuthClient({
		baseURL: authBase,
		fetchOptions: { credentials: 'same-origin' },
		plugins: [passkeyClient()],
	}) as unknown as BetterAuthClient;

/**
 * The real adapter for a `provider` deployment: `authBase` is `<origin><base_path><path>`. `initial` is the probe's
 * state, reported until the client's session store answers.
 */
export function createProviderAdapter(
	authBase: string,
	initial: AuthSessionState,
	identity: Pick<ProviderIdentity, 'membershipMayHaveChanged'>,
	view: Window = window
): AuthAdapter {
	const client = makeClient(authBase);
	const adapter = new BetterAuthSessionAdapter({ client: holdClient(client), initial });
	const real = Object.assign(adapter, {
		sessions: loamSessions(authBase),
		passkeys: loamPasskeys(client),
		organization: loamOrganization(authBase),
		account: holdAccount(
			loamAccount(authBase, () =>
				adapter.refresh().then(
					() => undefined,
					() => undefined
				)
			)
		),
	});
	// Created here, and only in `provider` mode: the Mock's sessions are per page (4.2).
	const sync = new SessionSync({ channelName: 'loam-session' });
	let person = initial.status === 'authenticated' ? initial.user.id : null;
	real.onAuthStateChange((state) => {
		const now = state.status === 'authenticated' ? state.user.id : null;
		if (state.status === 'loading' || now === person) return;
		person = now;
		sync.notifySessionChanged(
			now === null ? { type: 'signed-out' } : { type: 'signed-in', userId: now }
		);
	});
	/** Read the session again, and tell the kernel membership may have changed (4.3, 7.6). */
	const refresh = () => {
		void real.refresh().catch(() => undefined);
		identity.membershipMayHaveChanged();
	};
	sync.onSessionChanged(refresh);
	const visible = () => view.document.visibilityState === 'visible';
	view.document.addEventListener('visibilitychange', () => {
		if (visible()) refresh();
	});
	view.addEventListener('online', refresh);
	view.setInterval(() => {
		if (visible()) refresh();
	}, REFRESH_EVERY_MS);
	return real;
}

interface LinkAnswer {
	success: boolean;
	data?: never;
	error?: { code?: string; message?: string; suggestion?: string };
}

/** A provider request as a link page's answer: its data, or its code and message (15). */
async function answer(run: () => Promise<Record<string, unknown>>): Promise<LinkAnswer> {
	try {
		return { success: true, data: (await run()) as never };
	} catch (cause) {
		const { code, message, suggestion } = (cause ?? {}) as LinkAnswer['error'] & object;
		return {
			success: false,
			error: {
				...(code ? { code } : {}),
				...(message ? { message } : {}),
				...(suggestion ? { suggestion } : {}),
			},
		};
	}
}

/**
 * What the join and recovery pages ask of the provider (phase 3 specification, 5.6, 5.7): each page's check, a passkey
 * registered with its `join:`/`recover:` context and signed in, or for the session's person after single sign-on
 * recovery, and a password set instead where the deployment allows passwords.
 */
export function createLinkProvider(authBase: string) {
	const request = requester(authBase);
	const client = makeClient(authBase);
	const passkey = client.passkey as NonNullable<BetterAuthClient['passkey']>;
	const query = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
	return {
		checkJoin: (invitation: string, token: string) =>
			answer(() => request(`/loam/join/check?${query({ invitation, token })}`)),
		checkRecover: (token: string) =>
			answer(() => request(`/loam/recover/check?${query({ token })}`)),
		completeOidc: () => answer(() => request('/loam/recover/oidc/complete', {})),
		setName: (invitation: string, token: string, name: string) =>
			answer(() => request('/loam/join/name', { invitation, token, name })),
		registerPasskey: (context?: string) =>
			answer(async () => {
				if (typeof globalThis.PublicKeyCredential !== 'function') {
					throw refusal('PASSKEY_UNSUPPORTED', 'This browser cannot create a passkey');
				}
				const made = await answered(
					() =>
						(
							passkey.addPasskey as unknown as (options: {
								context?: string;
								createSession?: boolean;
							}) => Answer<Record<string, unknown>>
						)(context ? { context, createSession: true } : {}) as Answer<Record<string, unknown>>
				);
				return made ?? {};
			}),
		setPassword: (kind: 'join' | 'recover', fields: Record<string, string>) =>
			answer(() =>
				request(kind === 'join' ? '/loam/join/password' : '/loam/recover/password', fields)
			),
		signOut: async () => {
			await request('/sign-out', {}).catch(() => undefined);
		},
	};
}

/**
 * What the OAuth login and consent pages ask of the provider (phase 3 specification, 9.4): the client's public name,
 * the person and the bound organization, a sign-in by passkey or password, and the consent's answer. The login page
 * resumes at the provider's own `/oauth2/authorize`.
 */
export function createOAuthProvider(authBase: string) {
	const request = requester(authBase);
	const client = holdClient(makeClient(authBase));
	return {
		authorizeUrl: `${authBase}/oauth2/authorize`,
		client: (clientId: string) =>
			answer(() =>
				request(`/oauth2/public-client?${new URLSearchParams({ client_id: clientId })}`)
			),
		async whoami() {
			const read = (await request('/loam/whoami').catch(() => null)) as {
				user?: { id?: string };
				membership?: { organization?: { name?: string } } | null;
			} | null;
			return {
				signedIn:
					read !== null && Object.keys(read).length > 0 && personIdFits(read.user?.id ?? ''),
				organization: read?.membership?.organization?.name ?? null,
			};
		},
		signInWithPasskey: () =>
			answer(async () => {
				const signIn = (client as unknown as { signIn?: { passkey?: () => Answer<unknown> } })
					.signIn;
				if (!signIn?.passkey || typeof globalThis.PublicKeyCredential !== 'function') {
					throw refusal('PASSKEY_UNSUPPORTED', 'This browser cannot use a passkey');
				}
				await answered(() => (signIn.passkey as () => Answer<unknown>)());
				return {};
			}),
		signInWithPassword: (email: string, password: string) =>
			answer(async () => {
				await answered(() => client.signIn.email({ email, password }) as Answer<unknown>);
				return {};
			}),
		signInWithProvider: (provider: string, returnTo: string) =>
			answer(async () => {
				const social = (await request('/sign-in/social', {
					provider,
					callbackURL: returnTo,
					errorCallbackURL: returnTo,
				})) as { url?: string };
				// Only a web address the provider answered (as the page's own navigation is held to).
				if (!social.url || !/^https?:$/.test(new URL(social.url, location.href).protocol))
					throw refusal('SIGN_IN_METHOD_UNAVAILABLE', 'The sign-in could not start');
				location.assign(social.url);
				return {};
			}),
		consent: (accept: boolean, oauthQuery: string) =>
			answer(() => request('/oauth2/consent', { accept, oauth_query: oauthQuery })),
	};
}

/**
 * Say why single sign-on sent the person back signed out (#5783), in the sign-in dialog they left from. `search` is of
 * the address the page was opened at, which the shell may have moved since. The error leaves the address first, so no
 * reload or later sign-in says it again: as the shell's own write (`url-sync.ts`), which its router passes over.
 */
export async function sayReturned(
	shell: LoamShell,
	auth: AuthAdapter,
	search: string
): Promise<void> {
	const why = returnedError(new URLSearchParams(search));
	if (!why) return;
	const url = new URL(location.href);
	for (const said of ['error', 'error_description']) url.searchParams.delete(said);
	const { navigation } = window as unknown as {
		navigation?: { navigate(url: string, options: { history: 'replace'; info: string }): unknown };
	};
	if (navigation) navigation.navigate(url.href, { history: 'replace', info: 'loam-state' });
	else history.replaceState(null, '', url);
	if (auth.getSession().status === 'authenticated') return;
	const { openSignIn } = await import('@lushly-dev/loam-chrome/sign-in');
	(await openSignIn(shell)).message = why;
}

/** Recovery's request (5.7): the answer is the same whatever the provider found. */
export async function requestRecovery(authBase: string, email: string): Promise<void> {
	await requester(authBase)('/loam/recover/request', { email });
}

/**
 * The single sign-on recovery ceremony's start (5.7): any session in this browser signed out and the nonce set, then
 * the deployer's sign-in, which returns to the recovery page.
 */
export async function recoverWithProvider(authBase: string, provider: string): Promise<void> {
	const request = requester(authBase);
	const started = (await request('/loam/recover/oidc/start', { provider })) as {
		callbackURL: string;
	};
	const social = (await request('/sign-in/social', {
		provider,
		callbackURL: started.callbackURL,
		errorCallbackURL: started.callbackURL,
	})) as { url?: string };
	if (social.url) location.assign(social.url);
}
