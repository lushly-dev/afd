/**
 * @fileoverview Account deletion and data export at the provider (phase 3 specification, 5.4, 11; D184, #2771):
 *
 * - `POST <path>/loam/account/export`: requires a fresh passkey session (5.8, D99), returns provider metadata
 *   (account, passkey metadata, session metadata, connected-agent metadata — never secrets, password hashes,
 *   session tokens, OAuth tokens, passkey keys, or client secrets) plus the hosted server's personal store and
 *   redacted journal slice when `onAccountExport` is wired.
 * - `POST <path>/loam/account/delete`: requires a fresh passkey session (5.8, D99), refuses a sole workspace owner
 *   with `MEMBER_LAST_OWNER` (checked again inside the delete transaction), deletes all provider rows belonging to
 *   the person (`user`, `session`, `passkey`, `account`, `member`, OAuth consents/tokens/clients, `loamConnectedAgent`,
 *   `loamJoin`, `loamRecovery`, `loamRecoveryMark`, `invitation`, `verification`), clears the session cookie, and runs
 *   the host's `onAccountDeleted` hook (or `onMemberRemoved` fallback) to purge personal store records, strip the
 *   person from restricted `project.access.members`, and suspend sponsored installed `agent-member` rows as
 *   `sponsor-left`. The command journal is never rewritten in place.
 */

import type { AuthContext } from 'better-auth';
import { APIError, createAuthEndpoint, sessionMiddleware } from 'better-auth/api';
import { deleteSessionCookie } from 'better-auth/cookies';
import {
	type AccountExportAvatarV1,
	AVATAR_MODEL,
	exportAvatarOf,
	readStoredAvatar,
	serializePersonAvatar,
} from './avatar-import.js';
import { readBinding } from './binding.js';
import {
	CONNECTED_AGENT_MODEL,
	type ConnectedAgentRow,
	type ConnectedAgentV1,
	connectedAgentOf,
} from './connected-agents.js';
import { JOIN_MODEL } from './enrolment.js';
import { type Reads, type RecoveryV1, readAccount } from './members.js';
import { adapterOf, type LoamProviderState, refusal } from './plugin.js';
import { MARK_MODEL, RECOVERY_MODEL } from './recovery.js';
import { rolesOf } from './roles.js';
import { deviceLabel, requireFreshPasskeySession, sessionHandle } from './sessions.js';

/** No person's id may start with it (3.2). */
const AGENT_PREFIX = 'agt_';

/** Page size for adapter reads: Better Auth defaults `findMany` to 100 rows unless specified. */
const PAGE = 100;

/**
 * Durable pending-cleanup table (`loam_account_cleanup`, D184, #2771): written inside the account-deletion
 * transaction whenever a host cleanup hook is wired, and deleted only after the hook succeeds. If cleanup
 * fails or the host crashes mid-delete, startup calls {@link drainPendingAccountCleanups} to retry.
 */
export const CLEANUP_MODEL = 'loamAccountCleanup';

export const CLEANUP_FIELDS = {
	userId: { type: 'string', required: true, unique: true },
	organizationId: { type: 'string', required: false },
	wasMember: { type: 'boolean', required: true },
	createdAt: { type: 'date', required: true },
} as const;

interface CleanupRow {
	id: string;
	userId: string;
	organizationId?: string | null;
	wasMember: boolean;
	createdAt: Date | string;
}

interface WhereClause {
	field: string;
	value: unknown;
	operator?: 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte';
}

interface PageReader {
	findMany<T>(query: {
		model: string;
		where?: WhereClause[];
		limit?: number;
		offset?: number;
		sortBy?: { field: string; direction: 'asc' | 'desc' };
	}): Promise<T[]>;
}

/** Every matching row in stable `id` order across pages, so nothing past Better Auth's 100-row default is missed. */
async function allRows<T>(reader: PageReader, model: string, where?: WhereClause[]): Promise<T[]> {
	const rows: T[] = [];
	for (let offset = 0; ; offset += PAGE) {
		const page = await reader.findMany<T>({
			model,
			...(where ? { where } : {}),
			limit: PAGE,
			offset,
			sortBy: { field: 'id', direction: 'asc' },
		});
		rows.push(...page);
		if (page.length < PAGE) return rows;
	}
}

/** Per-organization lock serializing owner-deletion transactions on adapters that allow concurrent transactions. */
const ORG_LOCKS = new Map<string, Promise<void>>();

async function serializeOrg<R>(orgId: string, work: () => Promise<R>): Promise<R> {
	const prev = ORG_LOCKS.get(orgId) ?? Promise.resolve();
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const tail = prev.then(() => gate);
	ORG_LOCKS.set(orgId, tail);
	await prev;
	try {
		return await work();
	} finally {
		release();
		if (ORG_LOCKS.get(orgId) === tail) ORG_LOCKS.delete(orgId);
	}
}

class LastOwnerRollback extends Error {}

/** Whether a `verification` row belongs to `userId` / `emailLower` across email, passkey, and OAuth formats. */
function verificationBelongsTo(
	row: { identifier?: string | null; value?: string | null },
	userId: string,
	emailLower: string
): boolean {
	if (typeof row.identifier === 'string' && row.identifier.toLowerCase() === emailLower)
		return true;
	if (typeof row.value !== 'string' || row.value === '') return false;
	try {
		const parsed = JSON.parse(row.value) as {
			userId?: unknown;
			userData?: { id?: unknown };
			user?: { id?: unknown };
		} | null;
		if (!parsed || typeof parsed !== 'object') return false;
		return parsed.userId === userId || parsed.userData?.id === userId || parsed.user?.id === userId;
	} catch {
		return false;
	}
}

const sessionChangedError = (): APIError =>
	APIError.from('CONFLICT', {
		code: 'SESSION_CHANGED',
		message: 'The person signed in changed before this call ran',
	});

const checkExpectedPerson = (body: unknown, userId: string): void => {
	const expected = (body as { expectedPerson?: unknown } | null | undefined)?.expectedPerson;
	if (typeof expected === 'string' && expected !== '' && expected !== userId) {
		throw sessionChangedError();
	}
};

/** What the host hears after a person's account is deleted at the provider (D184, #2771). */
export interface AccountDeletedV1 {
	organizationId?: string;
	userId: string;
	wasMember: boolean;
}

/** Provider metadata in `account-export` (D184): no secrets, tokens, password hashes or public keys. */
export interface AccountExportProviderV1 {
	account: {
		id: string;
		email: string;
		name: string;
		image: string | null;
		emailVerified: boolean;
		createdAt: string | null;
		updatedAt: string | null;
		recoveredAt: string | null;
		methods: string[];
		recovery: RecoveryV1;
		organizations: { id: string; slug: string; name: string; role: string; bound: boolean }[];
		avatar?: AccountExportAvatarV1 | null;
	};
	passkeys: Array<{
		id: string;
		name: string | null;
		createdAt: string;
		deviceType: string | null;
		backedUp: boolean | null;
	}>;
	sessions: Array<{
		handle: string;
		current: boolean;
		device: string | null;
		createdAt: string;
		updatedAt: string;
		expiresAt: string | null;
	}>;
	connectedAgents: Array<{
		agent: string;
		name: string;
		clientHost: string;
		scopes: string[];
		connectedAt: string;
		access: ConnectedAgentV1['access'];
		status: 'active' | 'suspended';
		suspended?: ConnectedAgentV1['suspended'];
	}>;
}

/** What the hosted server's `onAccountExport` hook supplies beside provider metadata (D184). */
export interface ServerAccountExportSliceV1 {
	personal: {
		personas: unknown[];
		settings: Array<{ id: string; value: unknown }>;
		notifications: unknown[];
		copilot: {
			sessions: unknown[];
			turns: unknown[];
			delegations: unknown[];
			suggestions: unknown[];
		};
	};
	journal: unknown[];
}

/** JSON response of `POST <path>/loam/account/export`. */
export interface AccountExportProviderResponseV1 {
	provider: AccountExportProviderV1;
	server?: ServerAccountExportSliceV1;
}

interface DeleteTx extends PageReader {
	findOne<T>(query: { model: string; where: WhereClause[] }): Promise<T | null>;
	create<T>(query: { model: string; data: Record<string, unknown> }): Promise<T>;
	deleteMany(query: { model: string; where: WhereClause[] }): Promise<number>;
}

interface DeleteAdapter extends PageReader {
	transaction<R>(run: (trx: DeleteTx) => Promise<R>): Promise<R>;
	deleteMany(query: { model: string; where: WhereClause[] }): Promise<number>;
}

/** Run the host's account-deletion cleanup hook for one pending or immediate deletion. */
async function runCleanupHook(
	hooks: Pick<LoamProviderState, 'onAccountDeleted' | 'onMemberRemoved'>,
	event: AccountDeletedV1
): Promise<void> {
	if (hooks.onAccountDeleted) {
		await hooks.onAccountDeleted(event);
	} else if (event.wasMember && event.organizationId && hooks.onMemberRemoved) {
		await hooks.onMemberRemoved({
			organizationId: event.organizationId,
			userId: event.userId,
			removedBy: event.userId,
		});
	}
}

/**
 * Drain any pending `loam_account_cleanup` rows left by a failed cleanup hook or process crash (D184, #2771).
 * Safe to call on host startup and idempotent across retries: each row is removed only after its hook succeeds.
 */
export async function drainPendingAccountCleanups(
	adapter: PageReader & {
		deleteMany(query: { model: string; where: WhereClause[] }): Promise<number>;
	},
	hooks: Pick<LoamProviderState, 'onAccountDeleted' | 'onMemberRemoved'>,
	logger?: { error?(message: string): void }
): Promise<{ drained: number; failed: number }> {
	if (!hooks.onAccountDeleted && !hooks.onMemberRemoved) return { drained: 0, failed: 0 };
	const rows = await allRows<CleanupRow>(adapter, CLEANUP_MODEL);
	let drained = 0;
	let failed = 0;
	for (const row of rows) {
		try {
			await runCleanupHook(hooks, {
				...(row.organizationId ? { organizationId: row.organizationId } : {}),
				userId: row.userId,
				wasMember: row.wasMember === true,
			});
			await adapter.deleteMany({
				model: CLEANUP_MODEL,
				where: [{ field: 'id', value: row.id }],
			});
			drained++;
		} catch (cause) {
			failed++;
			logger?.error?.(
				`Loam's pending account-deletion cleanup failed for ${row.userId}: ${(cause as Error)?.message ?? String(cause)}`
			);
		}
	}
	return { drained, failed };
}

interface UserDatesRow {
	id: string;
	email: string;
	emailVerified?: boolean | null;
	createdAt?: Date | string | null;
	updatedAt?: Date | string | null;
}

interface PasskeyRowRaw {
	id: string;
	name?: string | null;
	createdAt?: Date | string | null;
	deviceType?: string | null;
	backedUp?: boolean | null;
}

interface SessionRowRaw {
	id: string;
	token: string;
	userId: string;
	createdAt: Date | string;
	updatedAt: Date | string;
	expiresAt: Date | string;
	userAgent?: string | null;
}

const isoOrNull = (value: Date | string | number | null | undefined): string | null =>
	value === null || value === undefined ? null : new Date(value).toISOString();

const agentCannotSignIn = (): APIError =>
	APIError.from('UNAUTHORIZED', {
		code: 'AGENT_CANNOT_SIGN_IN',
		message: 'An agent never signs in as a person',
	});

/**
 * Provider endpoints for account export and self-deletion (D184, #2771):
 * - `POST /loam/account/export`
 * - `POST /loam/account/delete`
 */
export function accountLifecycleEndpoints(
	state: LoamProviderState,
	context: () => AuthContext | undefined
) {
	return {
		loamAccountExport: createAuthEndpoint(
			'/loam/account/export',
			{ method: 'POST', use: [sessionMiddleware] },
			async (ctx) => {
				const found = ctx.context.session;
				const userId = found.user.id;
				if (userId.startsWith(AGENT_PREFIX)) throw agentCannotSignIn();
				checkExpectedPerson(ctx.body, userId);
				await requireFreshPasskeySession(context() ?? ctx.context, found);
				const adapter = adapterOf(state) as unknown as Reads & PageReader;
				const account = await readAccount(
					adapter,
					{
						workspace: state.workspace,
						oidc: state.oidc,
						...(state.avatar?.basePath ? { basePath: state.avatar.basePath } : {}),
					},
					userId
				);
				const userRow = await adapter.findOne<UserDatesRow>({
					model: 'user',
					where: [{ field: 'id', value: userId }],
				});
				const passkeyRows = await allRows<PasskeyRowRaw>(adapter, 'passkey', [
					{ field: 'userId', value: userId },
				]);
				const now = Date.now();
				const liveSessions = (
					await allRows<SessionRowRaw>(adapter, 'session', [
						{ field: 'userId', value: userId },
						{ field: 'expiresAt', value: new Date(now), operator: 'gt' },
					])
				).filter((row) => new Date(row.expiresAt).getTime() > now);
				const agentRows = await allRows<ConnectedAgentRow>(adapter, CONNECTED_AGENT_MODEL, [
					{ field: 'workspace', value: state.workspace },
					{ field: 'sponsor', value: userId },
				]);
				const avatarRow = await readStoredAvatar(adapter, userId);
				const avatarExport = exportAvatarOf(avatarRow, account.image);
				const provider: AccountExportProviderV1 = {
					account: {
						id: account.id,
						email: account.email,
						name: account.name,
						image: account.image,
						emailVerified: userRow?.emailVerified === true,
						createdAt: isoOrNull(userRow?.createdAt),
						updatedAt: isoOrNull(userRow?.updatedAt),
						recoveredAt: isoOrNull(account.recoveredAt),
						methods: account.methods,
						recovery: account.recovery,
						organizations: account.organizations,
						...(avatarExport ? { avatar: avatarExport } : {}),
					},
					passkeys: passkeyRows.map((row) => ({
						id: row.id,
						name: row.name ?? null,
						createdAt: isoOrNull(row.createdAt) ?? new Date(0).toISOString(),
						deviceType: row.deviceType ?? null,
						backedUp: typeof row.backedUp === 'boolean' ? row.backedUp : null,
					})),
					sessions: liveSessions.map((row) => ({
						handle: sessionHandle(row.token),
						current: row.token === found.session.token,
						device: deviceLabel(row.userAgent),
						createdAt: new Date(row.createdAt).toISOString(),
						updatedAt: new Date(row.updatedAt).toISOString(),
						expiresAt: isoOrNull(row.expiresAt),
					})),
					connectedAgents: agentRows.map((row) => {
						const agent = connectedAgentOf(row);
						return {
							agent: agent.id,
							name: agent.name,
							clientHost: agent.client.host,
							scopes: agent.scopes,
							connectedAt: new Date(agent.createdAt).toISOString(),
							access: agent.access,
							status: agent.status,
							...(agent.suspended ? { suspended: agent.suspended } : {}),
						};
					}),
				};
				const server = state.onAccountExport ? await state.onAccountExport(userId) : undefined;
				const answer: AccountExportProviderResponseV1 = {
					provider,
					...(server ? { server } : {}),
				};
				return ctx.json(answer);
			}
		),

		loamAccountDelete: createAuthEndpoint(
			'/loam/account/delete',
			{ method: 'POST', use: [sessionMiddleware] },
			async (ctx) => {
				const found = ctx.context.session;
				const userId = found.user.id;
				if (userId.startsWith(AGENT_PREFIX)) throw agentCannotSignIn();
				checkExpectedPerson(ctx.body, userId);
				await requireFreshPasskeySession(context() ?? ctx.context, found);
				const adapter = adapterOf(state);
				const binding = await readBinding(adapter, state.workspace);
				const emailLower = found.user.email.toLowerCase();
				const deleteAdapter = adapter as unknown as DeleteAdapter;
				const runDeleteTx = async () => {
					try {
						return await deleteAdapter.transaction(async (trx) => {
							let wasMember = false;
							let wasOwner = false;
							if (binding) {
								const selfRow = await trx.findOne<{ id: string; userId: string; role: string }>({
									model: 'member',
									where: [
										{ field: 'organizationId', value: binding.organizationId },
										{ field: 'userId', value: userId },
									],
								});
								if (selfRow) {
									wasMember = true;
									wasOwner = rolesOf(selfRow.role).includes('owner');
									if (wasOwner) {
										const members = await allRows<{ role: string }>(trx, 'member', [
											{ field: 'organizationId', value: binding.organizationId },
										]);
										const owners = members.filter((row) =>
											rolesOf(row.role).includes('owner')
										).length;
										if (owners <= 1) return 'last-owner' as const;
									}
								}
							}
							// Find every invitation this user sent across pages so their `loam_join` rows go too.
							const sentInvitations = await allRows<{ id: string }>(trx, 'invitation', [
								{ field: 'inviterId', value: userId },
							]);
							for (const inv of sentInvitations) {
								await trx.deleteMany({
									model: JOIN_MODEL,
									where: [{ field: 'invitation', value: inv.id }],
								});
							}
							await trx.deleteMany({
								model: JOIN_MODEL,
								where: [{ field: 'pendingUserId', value: userId }],
							});
							await trx.deleteMany({
								model: JOIN_MODEL,
								where: [{ field: 'email', value: emailLower }],
							});
							await trx.deleteMany({
								model: 'invitation',
								where: [{ field: 'email', value: emailLower }],
							});
							await trx.deleteMany({
								model: 'invitation',
								where: [{ field: 'inviterId', value: userId }],
							});
							await trx.deleteMany({
								model: 'verification',
								where: [{ field: 'identifier', value: emailLower }],
							});
							// Passkey registration challenges (`userData.id`) and OAuth authorization codes (`userId`)
							// key `verification.identifier` on random tokens/hashes rather than email.
							const verifications = await allRows<{
								id: string;
								identifier?: string | null;
								value?: string | null;
							}>(trx, 'verification');
							for (const row of verifications) {
								if (verificationBelongsTo(row, userId, emailLower)) {
									await trx.deleteMany({
										model: 'verification',
										where: [{ field: 'id', value: row.id }],
									});
								}
							}
							await trx.deleteMany({
								model: RECOVERY_MODEL,
								where: [{ field: 'userId', value: userId }],
							});
							await trx.deleteMany({
								model: MARK_MODEL,
								where: [{ field: 'userId', value: userId }],
							});
							await trx.deleteMany({
								model: CONNECTED_AGENT_MODEL,
								where: [{ field: 'sponsor', value: userId }],
							});
							await trx.deleteMany({
								model: 'oauthAccessToken',
								where: [{ field: 'userId', value: userId }],
							});
							await trx.deleteMany({
								model: 'oauthRefreshToken',
								where: [{ field: 'userId', value: userId }],
							});
							await trx.deleteMany({
								model: 'oauthConsent',
								where: [{ field: 'userId', value: userId }],
							});
							await trx.deleteMany({
								model: 'oauthClient',
								where: [{ field: 'userId', value: userId }],
							});
							await trx.deleteMany({
								model: 'passkey',
								where: [{ field: 'userId', value: userId }],
							});
							await trx.deleteMany({
								model: 'session',
								where: [{ field: 'userId', value: userId }],
							});
							await trx.deleteMany({
								model: 'account',
								where: [{ field: 'userId', value: userId }],
							});
							await trx.deleteMany({
								model: AVATAR_MODEL,
								where: [{ field: 'userId', value: userId }],
							});
							await trx.deleteMany({
								model: 'member',
								where: [{ field: 'userId', value: userId }],
							});
							// Post-delete owner invariant: on serializable adapters, roll back if a concurrent
							// owner deletion in another process left zero owners.
							if (binding && wasOwner) {
								const remaining = await allRows<{ role: string }>(trx, 'member', [
									{ field: 'organizationId', value: binding.organizationId },
								]);
								if (!remaining.some((row) => rolesOf(row.role).includes('owner'))) {
									throw new LastOwnerRollback();
								}
							}
							await trx.deleteMany({
								model: 'user',
								where: [{ field: 'id', value: userId }],
							});
							const needsCleanup =
								Boolean(state.onAccountDeleted) ||
								(wasMember && Boolean(binding?.organizationId) && Boolean(state.onMemberRemoved));
							if (needsCleanup) {
								await trx.deleteMany({
									model: CLEANUP_MODEL,
									where: [{ field: 'userId', value: userId }],
								});
								await trx.create({
									model: CLEANUP_MODEL,
									data: {
										userId,
										organizationId: binding?.organizationId ?? null,
										wasMember,
										createdAt: new Date(),
									},
								});
							}
							return {
								wasMember,
								organizationId: binding?.organizationId,
								needsCleanup,
							} as const;
						});
					} catch (cause) {
						if (cause instanceof LastOwnerRollback) return 'last-owner' as const;
						throw cause;
					}
				};
				const runSerialized = () =>
					binding ? serializeOrg(binding.organizationId, runDeleteTx) : runDeleteTx();
				const outcome = state.avatar
					? await serializePersonAvatar(state.avatar, userId, runSerialized)
					: await runSerialized();
				if (outcome === 'last-owner') {
					throw refusal(
						'BAD_REQUEST',
						'MEMBER_LAST_OWNER',
						'The organization keeps at least one owner. Make another member an owner first'
					);
				}
				deleteSessionCookie(ctx);
				if (outcome.needsCleanup) {
					try {
						await runCleanupHook(state, {
							...(outcome.organizationId ? { organizationId: outcome.organizationId } : {}),
							userId,
							wasMember: outcome.wasMember,
						});
						await deleteAdapter.deleteMany({
							model: CLEANUP_MODEL,
							where: [{ field: 'userId', value: userId }],
						});
					} catch (cause) {
						state.context?.logger?.error?.(
							`Loam's account-deletion hook failed: ${(cause as Error)?.message ?? String(cause)}`
						);
						throw APIError.from('SERVICE_UNAVAILABLE', {
							code: 'ACCOUNT_CLEANUP_PENDING',
							message:
								'Your account was deleted at the provider, but workspace cleanup is pending and will retry automatically',
						});
					}
				}
				return ctx.json({ deleted: true, userId });
			}
		),
	};
}
