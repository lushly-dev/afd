/**
 * @fileoverview `loamServerPlugin` (phase 3 specification, 1, 2.3, 4.2, 5.6, 5.7 and 7.5): Better Auth endpoints and
 * hooks of Loam's own: `whoami`, the binding and the hooks that keep the provider's own organization endpoints within
 * Loam's rules (step 1); sessions and `revoke-person` (step 3); the join and recovery links, the account and the
 * members (step 4); the connected agents and the consent page's approval (step 7).
 */

import type { AuthContext, BetterAuthPlugin } from 'better-auth';
import {
	APIError,
	createAuthEndpoint,
	createAuthMiddleware,
	getSessionFromCtx,
	sessionMiddleware,
} from 'better-auth/api';
import {
	type AccountDeletedV1,
	accountLifecycleEndpoints,
	CLEANUP_FIELDS,
	CLEANUP_MODEL,
	type ServerAccountExportSliceV1,
} from './account-lifecycle.js';
import {
	AVATAR_FIELDS,
	AVATAR_MODEL,
	type AvatarAdapter,
	type AvatarRuntimeState,
	applyUserAvatarUpdate,
	avatarEndpoints,
	createAvatarRuntime,
	importOidcAvatar,
	servedAvatarOrNull,
	takeOidcPicture,
	USER_AVATAR_OVERRIDE_FIELD,
} from './avatar-import.js';
import {
	BINDING_MODEL,
	type BindingAdapter,
	membershipOf,
	readBinding,
	statusOf,
} from './binding.js';
import {
	CONNECTED_AGENT_FIELDS,
	CONNECTED_AGENT_MODEL,
	type ConnectedAgentProjectsHookV1,
	connectedAgentEndpoints,
	consentHooks,
} from './connected-agents.js';
import { enrolmentEndpoints, JOIN_FIELDS, JOIN_MODEL } from './enrolment.js';
import { type MemberRemovedV1, memberRemoved, revokeRemoved } from './hooks.js';

/** The most removers `afterRemoveMember` may still read: the oldest beyond it is dropped. */
const REMOVERS_MAX = 64;

/** What `leave` asks of the provider's database adapter: one transaction, with a count of what it deleted. */
interface LeaveAdapter {
	transaction<R>(
		run: (trx: {
			findMany<T>(query: {
				model: string;
				where: { field: string; value: string }[];
			}): Promise<T[]>;
			deleteMany(query: {
				model: string;
				where: { field: string; value: string }[];
			}): Promise<number>;
		}) => Promise<R>
	): Promise<R>;
}

import { memberEndpoints } from './members.js';
import {
	createRecoveryAnnouncer,
	MARK_FIELDS,
	MARK_MODEL,
	NONCE_FIELDS,
	NONCE_MODEL,
	RECOVERY_FIELDS,
	RECOVERY_MODEL,
	recoveryEndpoints,
} from './recovery.js';
import { isOwnerRole, rolesOf } from './roles.js';
import {
	freshSessionHook,
	OIDC_CALLBACK,
	SESSION_METHOD_FIELD,
	SESSION_PROVIDER_FIELD,
	sessionEndpoints,
} from './sessions.js';

/** What the plugin and `createLoamAuthOptions`' organization hooks share. */
export interface LoamProviderState {
	/** The workspace's id, whose binding the plugin keeps. */
	workspace: string;
	/** `[identity] organization`: the bound organization's slug at first binding, then only checked. */
	organization: string;
	/** Better Auth's context, once the plugin's `init` has run. */
	context?: AuthContext;
	/** The shell's address, `<origin><base_path>`: the join and recovery links' root (5.6, 5.7). */
	shell: string;
	/** The deployment's mail sender: invitations, recovery links and announcements. */
	mail: { send(message: { to: string; subject: string; text: string }): Promise<void> };
	/** Whether the deployment allows passwords (D99). */
	password: boolean;
	/** The deployer's single sign-on providers, by id. */
	oidc: readonly string[];
	/** A recovery's announcement, held until its registration's transaction has committed (5.7). */
	announcer?: ReturnType<typeof createRecoveryAnnouncer>;
	/** The host's removal callback (phase 3's A4): run once per removal, by Better Auth's hook or Loam's `leave`. */
	onMemberRemoved?: (event: MemberRemovedV1) => Promise<void> | void;
	/** The host's account-deletion callback (D184, #2771): purges personal server records, strips restricted project access, and suspends sponsored installed agents. */
	onAccountDeleted?: (event: AccountDeletedV1) => Promise<void> | void;
	/** The host's account-export callback (D184, #2771): returns personal server records and own redacted server journal entries. */
	onAccountExport?: (userId: string) => Promise<ServerAccountExportSliceV1>;
	/** The host's read-only connected-agent project visibility hook (#3845): resolves enterable projects and SPONSOR_PROJECT_LOST for owners. */
	onConnectedAgentProjects?: ConnectedAgentProjectsHookV1;
	/**
	 * Who is removing whom (A8), from the role paths' `before` hook, which reads the request's session: by organization and
	 * the member's id or email, read and forgotten by `afterRemoveMember`, which Better Auth 1.7.18 gives no session.
	 */
	removers?: Map<string, string>;
	/** The organization hooks' last-owner rule (7.1), which `leave` applies as removal does: its refusal, or none. */
	lastOwner?: (member: { organizationId: string; role: string }) => Promise<APIError | undefined>;
	/** Server-side remote avatar import runtime (#2774): importer, rate limiter, per-person locks and pending OIDC pictures. */
	avatar?: AvatarRuntimeState;
}

/** No person's id may start with it (3.2): `whoami` answers such a session as none. */
const AGENT_PREFIX = 'agt_';

/** A refusal the provider answers, with Loam's code (section 15). */
export const refusal = (
	status: 'FORBIDDEN' | 'BAD_REQUEST',
	code: string,
	message: string
): APIError => APIError.from(status, { code, message });

export const ownerRequired = (): APIError =>
	refusal(
		'FORBIDDEN',
		'OWNER_REQUIRED',
		'Only an owner of the organization can grant, change or remove the owner role. Ask an owner'
	);

/** The adapter, once `init` has run: every hook runs after it. */
export function adapterOf(state: LoamProviderState): BindingAdapter {
	const adapter = state.context?.adapter;
	if (!adapter) throw new Error('loamServerPlugin has not been initialized');
	return adapter as unknown as BindingAdapter;
}

interface MemberRow {
	id: string;
	organizationId: string;
	userId: string;
	role: string;
}

/** A member row by id, or by its person's email, as `/organization/remove-member` names it. */
async function memberNamed(
	adapter: BindingAdapter,
	organizationId: string,
	ref: string
): Promise<MemberRow | null> {
	if (!ref.includes('@')) {
		const row = await adapter.findOne<MemberRow>({
			model: 'member',
			where: [{ field: 'id', value: ref }],
		});
		return row?.organizationId === organizationId ? row : null;
	}
	const user = await adapter.findOne<{ id: string }>({
		model: 'user',
		where: [{ field: 'email', value: ref.toLowerCase() }],
	});
	return user ? memberOf(adapter, organizationId, user.id) : null;
}

export const memberOf = (adapter: BindingAdapter, organizationId: string, userId: string) =>
	adapter.findOne<MemberRow>({
		model: 'member',
		where: [
			{ field: 'organizationId', value: organizationId },
			{ field: 'userId', value: userId },
		],
	});

/**
 * What main shows of the binding (2.3, 15): to anyone signed in, no organization bound yet
 * (`IDENTITY_ORGANIZATION_UNKNOWN`); to an owner, a deployment slug that no longer names the bound organization
 * (`IDENTITY_BINDING_MISMATCH`). Nothing for anyone else, who learns nothing of the binding.
 */
async function bindingWarning(
	adapter: BindingAdapter,
	state: LoamProviderState,
	membership: Awaited<ReturnType<typeof membershipOf>>
): Promise<{ warning?: 'IDENTITY_BINDING_MISMATCH' | 'IDENTITY_ORGANIZATION_UNKNOWN' }> {
	const binding = await readBinding(adapter, state.workspace);
	if (!binding) return { warning: 'IDENTITY_ORGANIZATION_UNKNOWN' };
	if (!membership || !isOwnerRole(membership.role)) return {};
	const status = await statusOf(adapter, binding, state.organization);
	return status.warning ? { warning: status.warning } : {};
}

/**
 * A disabled path with a parameter, as `/reset-password/:token`, as a pattern over the path under the base path:
 * Better Auth matches `disabledPaths` as exact strings, so it blocks only the literal `:token` (the re-check of step
 * 3's NEW-4). Each segment that starts `:` matches any one segment.
 */
export function disabledPattern(path: string): RegExp | undefined {
	if (!path.includes('/:')) return undefined;
	const source = path
		.split('/')
		.map((segment) =>
			segment.startsWith(':') ? '[^/]+' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
		)
		.join('/');
	return new RegExp(`^${source}/?$`, 'i');
}

const USER_IMAGE_RESPONSE_PATHS = new Set([
	'/get-session',
	'/sign-in/email',
	'/passkey/verify-authentication',
	'/organization/get-active-member',
]);

/**
 * Sanitize Better Auth responses that return a `user` record: strips `session.token` on `/get-session`
 * (the cookie is HttpOnly, 4.1) and sanitizes `user.image` to a served avatar path or `null` so pre-#2774
 * raw remote URLs never leak through `/get-session`, `/sign-in/email`, or `/organization/get-active-member`.
 */
async function sanitizeUserResponse(
	returned: unknown,
	avatarBasePath: string,
	stripSessionToken: boolean
): Promise<Record<string, unknown> | undefined> {
	const body =
		returned instanceof Response
			? returned.status === 200
				? ((await returned
						.clone()
						.json()
						.catch(() => undefined)) as unknown)
				: undefined
			: returned instanceof APIError
				? undefined
				: returned;
	if (!body || typeof body !== 'object') return undefined;
	const record = body as Record<string, unknown>;
	const session = record.session as Record<string, unknown> | undefined;
	const user = record.user as { id?: unknown; image?: unknown } | undefined;
	const stripToken = Boolean(stripSessionToken && session && 'token' in session);
	const userId =
		user && typeof user.id === 'string'
			? user.id
			: typeof record.userId === 'string'
				? record.userId
				: undefined;
	const sanitizedImage = userId
		? servedAvatarOrNull(avatarBasePath, userId, user?.image)
		: undefined;
	const rewriteImage = Boolean(user && userId && user.image !== sanitizedImage);
	if (!stripToken && !rewriteImage) return undefined;
	const next: Record<string, unknown> = { ...record };
	if (stripToken && session) {
		const { token: _token, ...kept } = session;
		next.session = kept;
	}
	if (rewriteImage && user) {
		next.user = { ...user, image: sanitizedImage };
	}
	return next;
}

/** The paths whose caller Loam checks before the organization plugin runs (7.5). */
const ROLE_PATHS = new Set(['/organization/update-member-role', '/organization/remove-member']);

/** Profile bounds matching `account-update` (`kernel/src/identity/member-commands.ts`, 5.4, #5217). */
const UPDATE_USER_NAME_MIN = 1;
const UPDATE_USER_NAME_MAX = 80;
const UPDATE_USER_IMAGE_MAX = 2048;

/** The bound organization's name, for the mail Loam sends; the deployment's slug before a binding exists. */
async function organizationName(state: LoamProviderState): Promise<string> {
	const adapter = adapterOf(state);
	const binding = await readBinding(adapter, state.workspace);
	const organization =
		binding &&
		(await adapter.findOne<{ name: string }>({
			model: 'organization',
			where: [{ field: 'id', value: binding.organizationId }],
		}));
	return organization?.name ?? state.organization;
}

export function loamServerPlugin(state: LoamProviderState) {
	const recovery = {
		shell: state.shell,
		password: state.password,
		oidc: state.oidc,
		send: (message: { to: string; subject: string; text: string }) => state.mail.send(message),
		organizationName: () => organizationName(state),
		context: () => state.context,
	};
	state.announcer ??= createRecoveryAnnouncer(recovery);
	// The consent page's approval: refused before a code for a non-member or an owner's removal, written after one (9.2).
	const consent = consentHooks({ workspace: state.workspace, context: () => state.context });
	const announcer = state.announcer;
	const avatarRuntime =
		state.avatar ??
		createAvatarRuntime({
			basePath: '/api/auth',
			workspace: state.workspace,
		});
	state.avatar = avatarRuntime;
	const plugin = {
		id: 'loam',
		schema: {
			// The join links (5.6), the recovery links, the single sign-on ceremony's nonces and its `recovery` marks (5.7).
			[JOIN_MODEL]: { modelName: 'loam_join', fields: { ...JOIN_FIELDS } },
			[RECOVERY_MODEL]: { modelName: 'loam_recovery', fields: { ...RECOVERY_FIELDS } },
			[NONCE_MODEL]: { modelName: 'loam_recovery_nonce', fields: { ...NONCE_FIELDS } },
			[MARK_MODEL]: { modelName: 'loam_recovery_mark', fields: { ...MARK_FIELDS } },
			[CLEANUP_MODEL]: { modelName: 'loam_account_cleanup', fields: { ...CLEANUP_FIELDS } },
			[AVATAR_MODEL]: { modelName: 'loam_avatar', fields: { ...AVATAR_FIELDS } },
			// When the person last recovered their access (5.7): `account-get` reports it.
			user: {
				fields: {
					recoveredAt: { type: 'date', required: false, input: false },
					[USER_AVATAR_OVERRIDE_FIELD]: {
						type: 'boolean',
						required: false,
						input: false,
						returned: false,
					},
				},
			},
			// A person's connected agents over MCP (9.2): authoritative here, in every phase.
			[CONNECTED_AGENT_MODEL]: {
				modelName: 'loam_connected_agent',
				fields: { ...CONNECTED_AGENT_FIELDS },
			},
			[BINDING_MODEL]: {
				modelName: 'loam_binding',
				fields: {
					workspace: { type: 'string', required: true, unique: true },
					organizationId: { type: 'string', required: true },
					boundAt: { type: 'date', required: true },
				},
			},
			// How each session was made (2.6, D99), which the freshness rule of 5.2 and 5.8 reads.
			session: {
				fields: {
					[SESSION_METHOD_FIELD]: {
						type: 'string',
						required: false,
						input: false,
						returned: false,
					},
					// The single sign-on provider an `oidc` session came from (5.7's ceremony).
					[SESSION_PROVIDER_FIELD]: {
						type: 'string',
						required: false,
						input: false,
						returned: false,
					},
				},
			},
		},
		init(context: AuthContext) {
			// The join and the recovery commit with their passkey and session, or not at all (5.8): an adapter that cannot
			// hold a transaction would leave half of one.
			const config = (
				context.adapter as { options?: { adapterConfig?: { transaction?: unknown } } }
			).options?.adapterConfig;
			if (config?.transaction === false) {
				throw new Error(
					"Loam's provider needs a database adapter with transactions: the join and recovery commit whole"
				);
			}
			state.context = context;
		},
		/** A disabled path's every value, not only its template (NEW-4): answered as Better Auth answers one, 404. */
		onRequest: (async (request: Request, context: AuthContext) => {
			const patterns = (context.options.disabledPaths ?? []).flatMap(
				(path) => disabledPattern(path) ?? []
			);
			if (patterns.length === 0) return;
			const base = new URL(context.baseURL).pathname.replace(/\/$/, '');
			const pathname = new URL(request.url).pathname;
			const under = pathname.startsWith(base) ? pathname.slice(base.length) : pathname;
			if (patterns.some((pattern) => pattern.test(under))) {
				return { response: new Response('Not Found', { status: 404 }) };
			}
		}) as BetterAuthPlugin['onRequest'],
		endpoints: {
			...sessionEndpoints(() => state.context),
			...enrolmentEndpoints({ password: state.password }),
			...recoveryEndpoints(recovery),
			...memberEndpoints({
				workspace: state.workspace,
				oidc: state.oidc,
				basePath: avatarRuntime.basePath,
			}),
			...connectedAgentEndpoints({
				workspace: state.workspace,
				...(state.onConnectedAgentProjects
					? { onConnectedAgentProjects: state.onConnectedAgentProjects }
					: {}),
			}),
			...accountLifecycleEndpoints(state, () => state.context),
			...avatarEndpoints({ workspace: state.workspace, adapter: () => adapterOf(state) }),
			/**
			 * `GET <path>/loam/whoami` (4.2): the session, read from the database since there is no cookie cache,
			 * and the person's membership of the bound organization by its id, or `null` signed out. A session
			 * whose user id starts `agt_` is none (3.2).
			 */
			loamWhoami: createAuthEndpoint('/loam/whoami', { method: 'GET' }, async (ctx) => {
				const found = await getSessionFromCtx(ctx);
				if (!found || found.user.id.startsWith(AGENT_PREFIX)) return ctx.json(null);
				const { session, user } = found;
				const adapter = adapterOf(state);
				const membership = await membershipOf(adapter, state.workspace, user.id);
				return ctx.json({
					session: { id: session.id, expiresAt: session.expiresAt },
					user: {
						id: user.id,
						email: user.email,
						name: user.name,
						image: servedAvatarOrNull(avatarRuntime.basePath, user.id, user.image),
					},
					membership,
					...(await bindingWarning(adapter, state, membership)),
				});
			}),
			/**
			 * `GET <path>/loam/binding` (2.3): the binding as it stands, for an owner of the bound organization,
			 * with `IDENTITY_BINDING_MISMATCH` when the deployment's slug no longer names it.
			 */
			/**
			 * `POST <path>/loam/leave` (phase 6's S4): the session's person leaves the bound organization on removal's path,
			 * since Better Auth's own `/organization/leave` skips the organization hooks and is not served. The last-owner
			 * rule first (7.1, `MEMBER_LAST_OWNER`), then the member row deleted, then the person's sessions, grants and
			 * connected agents, and the host's `onMemberRemoved` once; `afterRemoveMember` does not fire, so nothing runs
			 * twice.
			 */
			loamLeave: createAuthEndpoint(
				'/loam/leave',
				{ method: 'POST', use: [sessionMiddleware] },
				async (ctx) => {
					const adapter = adapterOf(state);
					const binding = await readBinding(adapter, state.workspace);
					const userId = ctx.context.session.user.id;
					const member = binding && (await memberOf(adapter, binding.organizationId, userId));
					if (!binding || !member) {
						throw refusal(
							'BAD_REQUEST',
							'MEMBER_NOT_FOUND',
							'You are not a member of this workspace'
						);
					}
					const refused = await state.lastOwner?.(member);
					if (refused) throw refused;
					// Their sessions, grants and connected agents first, so a failure leaves them a member to try again, never a
					// membership gone with its sessions still accepted. Keep the avatar until the last-owner transaction
					// succeeds so a refused concurrent owner leave does not lose their copy (#2774).
					await revokeRemoved(state, userId, { keepAvatar: true });
					// The last-owner rule read again and the row deleted in one transaction, so two owners leaving at once cannot
					// both pass it; only the request that deleted the row tells the host, so the settle runs once (A4).
					const deleted = await (adapter as unknown as LeaveAdapter).transaction(async (trx) => {
						const owners = (
							await trx.findMany<{ role: string }>({
								model: 'member',
								where: [{ field: 'organizationId', value: binding.organizationId }],
							})
						).filter((row) => rolesOf(row.role).includes('owner')).length;
						if (rolesOf(member.role).includes('owner') && owners <= 1) return 'last-owner';
						return trx.deleteMany({ model: 'member', where: [{ field: 'id', value: member.id }] });
					});
					if (deleted === 'last-owner') {
						throw refusal(
							'BAD_REQUEST',
							'MEMBER_LAST_OWNER',
							'The organization keeps at least one owner. Make another member an owner first'
						);
					}
					if (deleted > 0) {
						await memberRemoved(state, {
							organizationId: binding.organizationId,
							userId,
							removedBy: userId,
						});
					}
					return ctx.json({ left: true });
				}
			),
			loamBinding: createAuthEndpoint(
				'/loam/binding',
				{ method: 'GET', use: [sessionMiddleware] },
				async (ctx) => {
					const adapter = adapterOf(state);
					const binding = await readBinding(adapter, state.workspace);
					const member =
						binding &&
						(await memberOf(adapter, binding.organizationId, ctx.context.session.user.id));
					if (!binding || !member || !isOwnerRole(member.role)) throw ownerRequired();
					return ctx.json(await statusOf(adapter, binding, state.organization));
				}
			),
		},
		hooks: {
			after: [
				announcer.hook,
				consent.after,
				{
					/**
					 * `/get-session` answers the session without its token (NEW-3), and `/get-session`,
					 * `/sign-in/email`, and `/organization/get-active-member` sanitize any pre-#2774 raw `user.image`.
					 */
					matcher: (ctx: { path?: string }) => USER_IMAGE_RESPONSE_PATHS.has(ctx.path ?? ''),
					handler: createAuthMiddleware(async (ctx) => {
						const answer = await sanitizeUserResponse(
							ctx.context.returned,
							avatarRuntime.basePath,
							ctx.path === '/get-session'
						);
						if (answer) return ctx.json(answer);
					}),
				},
				{
					/**
					 * OIDC avatar import on sign-in (#2774, Q3): imports the provider's `picture` claim into
					 * `loam_avatar` when it changed and the person has not overridden it; failures leave the
					 * existing copy (or initials) intact and never fail sign-in.
					 */
					matcher: (ctx: { path?: string }) => ctx.path?.startsWith(OIDC_CALLBACK) === true,
					handler: createAuthMiddleware(async (ctx) => {
						const created = ctx.context.newSession;
						if (!created) return;
						const providerId =
							(ctx.params as { id?: string } | undefined)?.id ??
							ctx.path?.slice(OIDC_CALLBACK.length) ??
							'';
						if (!providerId || !state.oidc.includes(providerId)) return;
						const picture = takeOidcPicture(avatarRuntime, providerId, created.user.email);
						if (!picture) return;
						await importOidcAvatar({
							runtime: avatarRuntime,
							adapter: adapterOf(state) as unknown as AvatarAdapter,
							userId: created.user.id,
							picture,
							logger: state.context?.logger,
						});
					}),
				},
			],
			before: [
				freshSessionHook(() => state.context),
				consent.before,
				{
					/**
					 * Better Auth's `/update-user` validates its body as `z.record(z.string(), z.any())` (5.4,
					 * #5217). Apply `account-update`'s type, length and null bounds first, then import any
					 * remote avatar URL into `loam_avatar` so `user.image` holds only the served path or `null`
					 * (#2774, Q2/Q3).
					 */
					matcher: (ctx: { path?: string }) => ctx.path === '/update-user',
					handler: createAuthMiddleware(async (ctx) => {
						const session = await getSessionFromCtx(ctx);
						// No session: the route refuses it itself (401).
						if (!session) return;
						const body = ctx.body;
						if (typeof body !== 'object' || body === null || Array.isArray(body)) return;
						const { name, image } = body as {
							name?: unknown;
							image?: unknown;
						};
						for (const key of Object.keys(body as Record<string, unknown>)) {
							if (key !== 'name' && key !== 'image') {
								throw refusal(
									'BAD_REQUEST',
									'FIELD_NOT_ALLOWED',
									`Field ${key} cannot be updated here`
								);
							}
						}
						if (
							name !== undefined &&
							(typeof name !== 'string' ||
								name.length < UPDATE_USER_NAME_MIN ||
								name.length > UPDATE_USER_NAME_MAX)
						) {
							throw refusal(
								'BAD_REQUEST',
								'VALIDATION_ERROR',
								`Name must be a string of ${UPDATE_USER_NAME_MIN} to ${UPDATE_USER_NAME_MAX} characters`
							);
						}
						if (
							image !== undefined &&
							image !== null &&
							(typeof image !== 'string' || image.length > UPDATE_USER_IMAGE_MAX)
						) {
							throw refusal(
								'BAD_REQUEST',
								'VALIDATION_ERROR',
								`Image must be a string of at most ${UPDATE_USER_IMAGE_MAX} characters, or null`
							);
						}
						if (image === undefined) return;
						const adapter = adapterOf(state) as unknown as AvatarAdapter;
						const outcome = await applyUserAvatarUpdate({
							runtime: avatarRuntime,
							adapter,
							userId: session.user.id,
							rawImage: image as string | null,
							...(typeof name === 'string' ? { name } : {}),
							logger: state.context?.logger,
						});
						if (!outcome.ok) {
							throw new APIError(
								outcome.status,
								{
									code: outcome.code,
									message: outcome.message,
								},
								outcome.retryAfter !== undefined
									? { 'x-retry-after': String(outcome.retryAfter) }
									: undefined
							);
						}
						// Commit occurred atomically inside `serializePersonAvatar`; short-circuit Better Auth's
						// `/update-user` handler so no concurrent write outside the lock can overwrite `user.image`.
						return ctx.json({ status: true });
					}),
				},
				{
					/**
					 * The provider's own role endpoints, called directly around Loam's commands (7.1, 7.5): only an
					 * `owner` grants, changes or removes the `owner` role. Better Auth refuses it too; this answers
					 * with Loam's code, and holds whatever the plugin's own check becomes.
					 */
					matcher: (ctx: { path?: string }) => ROLE_PATHS.has(ctx.path ?? ''),
					handler: createAuthMiddleware(async (ctx) => {
						const body = (ctx.body ?? {}) as {
							organizationId?: string;
							memberId?: string;
							memberIdOrEmail?: string;
							role?: string | string[];
						};
						const session = await getSessionFromCtx(ctx);
						// No session: the plugin refuses it itself.
						if (!session) return;
						// The organization as Better Auth resolves it: the body's, else the session's active one,
						// which Better Auth sets on accepting an invitation. Loam never reads it but here, where the
						// caller is checked, and never sets it (2.3). A call naming neither is refused.
						const organizationId =
							body.organizationId ??
							(session.session as { activeOrganizationId?: string | null }).activeOrganizationId;
						if (typeof organizationId !== 'string') {
							throw refusal(
								'BAD_REQUEST',
								'NO_ACTIVE_ORGANIZATION',
								'Name the organization with organizationId'
							);
						}
						const adapter = adapterOf(state);
						const caller = await memberOf(adapter, organizationId, session.user.id);
						// The remover, for the server's settle journaled as them (A8), only when the caller is a member, read and
						// forgotten by `afterRemoveMember`; a refused attempt's entry is replaced by the next or dropped past the bound.
						const named = String(body.memberIdOrEmail ?? body.memberId ?? '').toLowerCase();
						if (caller && ctx.path === '/organization/remove-member' && named !== '') {
							state.removers ??= new Map();
							const key = `${organizationId}:${named}`;
							state.removers.delete(key);
							state.removers.set(key, session.user.id);
							for (const old of state.removers.keys()) {
								if (state.removers.size <= REMOVERS_MAX) break;
								state.removers.delete(old);
							}
						}
						if (!caller || rolesOf(caller.role).includes('owner')) return;
						const target = await memberNamed(
							adapter,
							organizationId,
							String(body.memberId ?? body.memberIdOrEmail ?? '')
						);
						const granting = [body.role ?? []]
							.flat()
							.some((role) => rolesOf(role).includes('owner'));
						if (granting || rolesOf(target?.role).includes('owner')) throw ownerRequired();
					}),
				},
			],
		},
	} satisfies BetterAuthPlugin;
	// What `bootstrapOrganization` reads from a provider's options (5.6).
	return Object.assign(plugin, { $state: state });
}
