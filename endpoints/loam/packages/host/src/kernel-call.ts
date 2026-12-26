/**
 * @fileoverview The trust-record transport (phase 6 specification, 6.2; D103; step 5): `POST <base>api/kernel/call`,
 * which runs a browser's trust-record command on the server kernel as the session's person. Loaded with the server kernel
 * in a `provider` deployment only, so a `local` host's graph holds none of it.
 *
 * In 6.2's order, and nothing past a refusal runs (a `413`'s body is read and dropped, within `tooLarge`'s bounds, while
 * its client reads the answer): (1) the same-origin JSON rule, `403 REQUEST_NOT_SAME_ORIGIN`; (2)
 * the body, at most `request_body_bytes` (`413 REQUEST_TOO_LARGE`), exactly `{ command, input, scope }` (`400
 * REQUEST_INVALID`); (3) the session, from the provider with the cookie cache off, always the human (`401`, afd-auth's
 * `UNAUTHORIZED` or `AGENT_CANNOT_SIGN_IN`); (4) the command in `SERVER_COMMANDS` (`404 SERVER_COMMAND_NOT_SERVED`) and the
 * deployment's workspace (`400 REQUEST_INVALID`); (5) the call, through phase 3's principal chain, journaled with the
 * human actor; (6) `200 { result, generation }`, a refusal included, with that person's snapshot digest after it (or
 * empty `generation` for commands in `SKIP_SNAPSHOT_COMMANDS` that cannot change trust records). No CORS header is ever
 * sent.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CommandResult, JournalSink } from '@lushly-dev/afd-core';
import {
	type AccountDeletedV1,
	type ConnectedAgentProjectsHookV1,
	membershipOf,
	type ServerAccountExportSliceV1,
	type ServerKernel,
} from '@lushly-dev/loam-identity';
import type { ProjectV1, ServerCallAnswerV1 } from '@lushly-dev/loam-kernel';
import { collectPersonExport, purgePersonStore } from '@lushly-dev/loam-kernel/account-data';
import { decideAccess, type MembershipV1 } from '@lushly-dev/loam-kernel/mounted';
import { settleRemovedMember } from '@lushly-dev/loam-kernel/team-server';
import { isServerCommandCall, SERVER_NOTIFICATION_ID } from '@lushly-dev/loam-kernel/trust-records';
import { type DataAdapter, runBatch, type TypedBatchOperation } from '@lushly-dev/local-db';
import { readBody, single, tooLarge } from './body.js';
import { INERT_POLICY } from './headers.js';
import { recordRequestActor } from './log.js';
import type { HostProvider } from './provider.js';

export { single };

/** The person the shell made the call as (6.2, step 5's trust review): compared with the session's, never trusted alone. */
export const PERSON_HEADER = 'loam-person';

/** No person's id may start with it (phase 3's 3.2). */
const AGENT_PREFIX = 'agt_';

const SUGGESTIONS: Readonly<Record<string, string>> = {
	REQUEST_NOT_SAME_ORIGIN: 'Call it from the shell, at its own origin',
	REQUEST_TOO_LARGE: 'Send a smaller input; the server takes at most `request_body_bytes`',
	REQUEST_INVALID:
		'Send exactly { command, input, scope: { workspace, project? } } for this workspace',
	UNAUTHORIZED: 'Sign in again',
	AGENT_CANNOT_SIGN_IN: 'Sign in again as a person; an agent connects over MCP',
	SERVER_COMMAND_NOT_SERVED: 'None: the shell sends only SERVER_COMMANDS',
	SESSION_CHANGED: 'Run it again as the person now signed in',
	SERVER_UNAVAILABLE: 'Try again; the hosted server did not answer',
};

/** A refusal the transport writes itself: JSON `{ code, message, suggestion }`, with 3.5's headers and `no-store`. */
function refuse(outgoing: ServerResponse, status: number, code: string, message: string): void {
	answer(outgoing, status, { code, message, suggestion: SUGGESTIONS[code] ?? 'Try again' });
}

function answer(outgoing: ServerResponse, status: number, body: unknown): void {
	if (outgoing.headersSent) return void outgoing.destroy();
	const text = `${JSON.stringify(body)}\n`;
	outgoing.writeHead(status, {
		'content-type': 'application/json; charset=utf-8',
		'content-length': Buffer.byteLength(text),
		...(status === 413 ? tooLarge(outgoing) : {}),
		'cache-control': 'no-store',
		'content-security-policy': INERT_POLICY,
		'x-content-type-options': 'nosniff',
	});
	outgoing.end(text);
}

/** Row 1, the same-origin JSON rule (phase 3's 9.5 and 10.2 item 4): `POST`, JSON, `Origin` exact, same-site fetch. */
export function sameOriginJson(incoming: IncomingMessage, origin: string): boolean {
	if (incoming.method !== 'POST') return false;
	const type = single(incoming, 'content-type');
	if (typeof type !== 'string' || type.split(';')[0]?.trim().toLowerCase() !== 'application/json')
		return false;
	if (single(incoming, 'origin') !== origin) return false;
	const site = single(incoming, 'sec-fetch-site');
	return site === undefined || site === 'same-origin';
}

/** Row 2's shape: exactly `{ command, input, scope: { workspace, project? } }`, or undefined. */
export function requestOf(
	text: string
): { command: string; input: unknown; scope: { workspace: string; project?: string } } | undefined {
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
	const { command, input, scope, ...rest } = body as Record<string, unknown>;
	if (Object.keys(rest).length > 0 || !('input' in (body as object))) return undefined;
	if (typeof command !== 'string' || command === '' || command.length > 64) return undefined;
	if (typeof scope !== 'object' || scope === null || Array.isArray(scope)) return undefined;
	const { workspace, project, ...more } = scope as Record<string, unknown>;
	if (Object.keys(more).length > 0 || typeof workspace !== 'string') return undefined;
	if (project !== undefined && (typeof project !== 'string' || project === '')) return undefined;
	return {
		command,
		input,
		scope: project === undefined ? { workspace } : { workspace, project },
	};
}

/**
 * The session the request's cookie names, read from the provider's database with the cookie cache off (6.2 row 3, 8.1
 * step 3): its user, or `none`, `agent` for an agent's id (which never signs in), or `unavailable` when the read failed.
 */
export async function sessionOf(
	provider: HostProvider,
	incoming: IncomingMessage,
	options?: { disableRefresh?: boolean }
): Promise<
	| {
			user: { id: string; name?: string };
			session?: { id?: string; token?: string; expiresAt?: Date | string | number };
	  }
	| 'none'
	| 'agent'
	| 'unavailable'
> {
	const headers = new Headers();
	for (const [name, value] of Object.entries(incoming.headers))
		if (typeof value === 'string') headers.set(name, value);
	const api = provider.auth.api as unknown as {
		getSession(input: {
			headers: Headers;
			query: { disableCookieCache: boolean; disableRefresh?: boolean };
		}): Promise<{
			user: { id: string; name?: string };
			session?: { id?: string; token?: string; expiresAt?: Date | string | number };
		} | null>;
	};
	let found: {
		user: { id: string; name?: string };
		session?: { id?: string; token?: string; expiresAt?: Date | string | number };
	} | null;
	try {
		found = await api.getSession({
			headers,
			query: {
				disableCookieCache: true,
				...(options?.disableRefresh ? { disableRefresh: true } : {}),
			},
		});
	} catch {
		return 'unavailable';
	}
	if (!found) return 'none';
	return found.user.id.startsWith(AGENT_PREFIX) ? 'agent' : found;
}

/** Who a call runs as: the person, with their live standing in the workspace. */
export interface PersonStanding {
	person: string;
	label?: string;
	role: 'owner' | 'admin' | 'member' | null;
	digest: string;
}

/** Runs one command as a person through the kernel's principal chain (6.2 rows 5 and 6). */
export type PersonCall = (
	who: PersonStanding,
	command: string,
	input: unknown,
	scope: { workspace: string; project?: string }
) => Promise<ServerCallAnswerV1>;

/**
 * Commands served by `api/kernel/call` that cannot change any record in `trust-record-snapshot` and are not relied on
 * to observe cross-device trust changes (#5989). Listed explicitly by name so any newly added command keeps the safe
 * default of rebuilding the snapshot digest. `automation-list` stays off this list so hidden tabs' 30 s executor wakes
 * still detect cross-device revocations and autonomy tightening, and `app-version-files` stays off it so owners and
 * publishers still observe revocations before installing.
 */
export const SKIP_SNAPSHOT_COMMANDS: ReadonlySet<string> = new Set([
	'app-event-append',
	'automation-claim',
	'automation-create',
	'automation-delete',
	'automation-run-list',
	'automation-settle',
]);

/**
 * 6.2's rows 5 and 6 over the open server kernel: a fresh principal for the person, the call through the principal chain
 * on the palette's interface, journaled as the person, then that person's snapshot digest after it (skipped with empty
 * `generation` for commands in `SKIP_SNAPSHOT_COMMANDS`), and the principal retired whatever happened.
 * `api/kernel/call` and the `HostModule` seam's `callAs` share it.
 */
export function runAsPerson(kernel: ServerKernel): PersonCall {
	const { parts } = kernel;
	return async (who, command, input, scope) => {
		const admit = parts.admitPrincipal;
		const callAs = parts.callAs;
		if (!admit || !callAs) throw new Error('The server kernel has no principal gate');
		const principal = admit({
			actor: {
				kind: 'human',
				id: who.person,
				...(typeof who.label === 'string' && who.label !== '' ? { label: who.label } : {}),
			},
			person: who.person,
			role: who.role,
			digest: who.digest,
		});
		let result: CommandResult;
		let generation = '';
		try {
			// 5. The call, through the principal chain, journaled as the person.
			result = await callAs(principal, command, input, scope);
			// 6. That person's snapshot digest after it, unless the command cannot change trust records (an empty
			// generation tells the shell there is nothing to follow up). A digest that fails is none: the call's own
			// answer stands, so a committed write is never reported as one to try again.
			if (!SKIP_SNAPSHOT_COMMANDS.has(command)) {
				const snapshot =
					command === 'trust-record-snapshot'
						? result
						: await callAs(
								principal,
								'trust-record-snapshot',
								{},
								{ workspace: scope.workspace }
							).catch(() => undefined);
				generation = snapshot?.success
					? String((snapshot.data as { generation?: unknown }).generation ?? '')
					: '';
			}
		} finally {
			parts.retirePrincipal?.(principal);
		}
		return { result: withoutSeq(result), generation };
	};
}

/** What the hosted copilot's call carries beyond a person's (phase 5's 10.2.4): its session and the main frame's taint. */
export interface CopilotCallOptions {
	readonly copilotSession: string;
	readonly taint?: { readonly sources: readonly string[] };
}

/** Runs one command as the hosted copilot for a person (10.2.4). */
export type CopilotCall = (
	who: PersonStanding,
	command: string,
	input: unknown,
	scope: { workspace: string; project?: string },
	options: CopilotCallOptions
) => Promise<ServerCallAnswerV1>;

/**
 * 10.2.4's step 4 over the open server kernel: a fresh `{ kind: 'agent', id: 'copilot', onBehalfOf: person }` principal,
 * the call on `interface: 'agent'` under the server's enforcement with the copilot's session and taint, journaled so;
 * then the person's snapshot digest under a fresh human principal, so the shell settles what the call changed or raised.
 * Both principals are retired whatever happened.
 */
export function runAsCopilot(kernel: ServerKernel): CopilotCall {
	const { parts } = kernel;
	return async (who, command, input, scope, options) => {
		const admit = parts.admitPrincipal;
		const callAs = parts.callAs;
		if (!admit || !callAs) throw new Error('The server kernel has no principal gate');
		const copilot = admit({
			actor: { kind: 'agent', id: 'copilot', onBehalfOf: who.person },
			person: who.person,
			role: who.role,
			digest: who.digest,
			copilot: true,
		});
		let result: CommandResult;
		try {
			result = await callAs(copilot, command, input, scope, {
				copilotSession: options.copilotSession,
				...(options.taint ? { taint: { sources: [...options.taint.sources] } } : {}),
			});
		} finally {
			parts.retirePrincipal?.(copilot);
		}
		const person = admit({
			actor: {
				kind: 'human',
				id: who.person,
				...(typeof who.label === 'string' && who.label !== '' ? { label: who.label } : {}),
			},
			person: who.person,
			role: who.role,
			digest: who.digest,
		});
		let generation = '';
		try {
			const snapshot = await callAs(
				person,
				'trust-record-snapshot',
				{},
				{ workspace: scope.workspace }
			).catch(() => undefined);
			generation = snapshot?.success
				? String((snapshot.data as { generation?: unknown }).generation ?? '')
				: '';
		} finally {
			parts.retirePrincipal?.(person);
		}
		return { result: withoutSeq(result), generation };
	};
}

export interface KernelCallOptions {
	/** `origin` of `loam.server.toml`. */
	origin: string;
	/** `[limits] request_body_bytes`. */
	maxBodyBytes: number;
	kernel: ServerKernel;
	provider: HostProvider;
	/** Called after a successful trust-record command so active relay streams re-check scope/app standing. */
	onMutated?: (command: string) => Promise<void> | void;
}

/** `POST <base>api/kernel/call` (6.2), over the open server kernel and provider. */
export function createKernelCall(options: KernelCallOptions) {
	const { origin, maxBodyBytes, kernel, provider } = options;
	const run = runAsPerson(kernel);
	const workspace = provider.workspace;
	return async (incoming: IncomingMessage, outgoing: ServerResponse): Promise<void> => {
		// 1. The same-origin JSON rule, before anything is read.
		if (!sameOriginJson(incoming, origin))
			return refuse(outgoing, 403, 'REQUEST_NOT_SAME_ORIGIN', 'Only the shell calls this route');
		// 2. The body.
		const body = await readBody(incoming, maxBodyBytes);
		if (body === undefined)
			return refuse(outgoing, 413, 'REQUEST_TOO_LARGE', 'The request is over the body limit');
		const request = requestOf(body.toString('utf8'));
		if (!request) return refuse(outgoing, 400, 'REQUEST_INVALID', 'The request is not a call');
		// 3. The session, read from the database (no cookie cache), and the principal: always the human.
		const read = await sessionOf(provider, incoming);
		if (read === 'unavailable')
			// A read that failed is no answer about the session: retryable, never a sign-in prompt (step 5's review).
			return refuse(outgoing, 503, 'SERVER_UNAVAILABLE', 'The sign-in provider did not answer');
		if (read === 'none') return refuse(outgoing, 401, 'UNAUTHORIZED', 'Authentication required');
		if (read === 'agent')
			return refuse(outgoing, 401, 'AGENT_CANNOT_SIGN_IN', 'An agent never signs in as a person');
		const found = read;
		recordRequestActor(incoming, 'human');
		// The person the shell made the call as, beside the body: a session now another's runs nothing, so a tab never writes
		// as a person another tab signed in before it heard (step 5's trust review). The principal is the session's alone.
		const expected = single(incoming, PERSON_HEADER);
		if (typeof expected !== 'string' || expected === '')
			return refuse(outgoing, 400, 'REQUEST_INVALID', 'The call names no person it was made as');
		if (expected !== found.user.id)
			return refuse(
				outgoing,
				409,
				'SESSION_CHANGED',
				'The person signed in changed before this call ran'
			);
		// 4. The command (and input routing rule, phase 5 10.1.1) and the workspace.
		if (!isServerCommandCall(request.command, request.input))
			return refuse(outgoing, 404, 'SERVER_COMMAND_NOT_SERVED', 'This command is not served here');
		if (request.scope.workspace !== workspace)
			return refuse(
				outgoing,
				400,
				'REQUEST_INVALID',
				"The scope names another workspace than this server's"
			);
		const person = found.user.id;
		const adapter = (await provider.auth.$context).adapter as never;
		const membership = await membershipOf(adapter, workspace, person);
		// 5 and 6. The call as the person, and their snapshot digest after it.
		const answered = await run(
			{
				person,
				...(typeof found.user.name === 'string' ? { label: found.user.name } : {}),
				role: membership?.role ?? null,
				digest: membership?.digest ?? '',
			},
			request.command,
			request.input,
			request.scope
		);
		if (answered.result.success && options.onMutated) {
			void Promise.resolve(options.onMutated(request.command)).catch(() => {});
		}
		answer(outgoing, 200, { result: answered.result, generation: answered.generation ?? '' });
	};
}

/** The kernel's own `dev.loam/seq` is the server journal's, never the browser's: it is dropped from the answer. */
function withoutSeq(result: CommandResult): CommandResult {
	const metadata = result.metadata as Record<string, unknown> | undefined;
	if (!metadata || !('dev.loam/seq' in metadata)) return result;
	const { 'dev.loam/seq': _seq, ...kept } = metadata;
	return { ...result, metadata: kept as CommandResult['metadata'] };
}

/** `agent-member-settle`'s most agents in one input. */
const SETTLE_MAX = 1000;

/**
 * The provider's removal hook on the server kernel (phase 3's A4 and A8, phase 5 10.1.8):
 * 1. Retires every pending `sntf_*` confirmation belonging to the removed member so it can never be confirmed if they
 *    later rejoin before expiry.
 * 2. Suspends the installed agent members the removed person sponsors via `agent-member-settle` with
 *    `PROVIDER_HOOK_FIELDS`, journaled as the removing person when known.
 */
export function createRemovalHook(kernel: ServerKernel, store: DataAdapter, workspace?: string) {
	return async (event: { userId: string; removedBy?: string }): Promise<void> => {
		// Phase 7's member-removed settle (its 10.2): each pending offer of the removed person is withdrawn, in the
		// team versions' own queue, so an offer admitted before the removal lands before it or is refused after.
		if (workspace !== undefined)
			await settleRemovedMember(store, workspace, event.userId, Date.now());
		const notifications = (
			await store.list<{
				id: string;
				person?: string;
				kind?: string;
				confirmation?: { state?: string; answeredAt?: number; [key: string]: unknown };
				claim?: string;
				[key: string]: unknown;
			}>('notification')
		).data;
		const now = Date.now();
		const retireOps: TypedBatchOperation[] = [];
		for (const row of notifications) {
			if (
				typeof row.id === 'string' &&
				SERVER_NOTIFICATION_ID.test(row.id) &&
				row.person === event.userId &&
				row.kind === 'confirmation' &&
				row.confirmation?.state === 'pending'
			) {
				const { claim: _drop, ...rest } = row;
				retireOps.push(
					{ op: 'remove', table: 'notification', id: row.id },
					{
						op: 'put',
						table: 'notification',
						id: row.id,
						data: {
							...rest,
							confirmation: {
								...row.confirmation,
								state: 'declined',
								answeredAt: now,
							},
						},
					}
				);
			}
		}
		if (retireOps.length > 0) {
			const { summary } = await runBatch(store, retireOps);
			if (summary.failed > 0) {
				throw new Error(
					`Could not retire pending confirmations for removed member '${event.userId}'`
				);
			}
		}

		const rows = (
			await store.list<{ id: string; sponsor: string; status: string; kind?: string }>(
				'agent-member'
			)
		).data;
		const agents = rows
			.filter((row) => row.sponsor === event.userId && row.status !== 'suspended')
			.map((row) => ({ agent: row.id, suspended: 'sponsor-left' as const }));
		if (agents.length === 0) return;
		const run = kernel.parts.runProviderHook;
		if (!run) throw new Error('The server kernel has no provider hook');
		// At most the settle's 1,000 a call, so a sponsor of more is settled whole, one entry per thousand.
		for (let at = 0; at < agents.length; at += SETTLE_MAX) {
			const settled = await run(
				{ agents: agents.slice(at, at + SETTLE_MAX) },
				event.removedBy ? { kind: 'human', id: event.removedBy } : undefined
			);
			if (!settled.success)
				throw new Error(`agent-member-settle refused: ${settled.error?.code ?? 'unknown'}`);
		}
	};
}

/**
 * The provider's account-deletion hook on the server kernel (D184, #2771):
 * 1. Purges all personal records belonging to `event.userId` from `<data>/loam.sqlite` (personas, `~<userId>`
 *    settings/view-state, personal notifications including `sntf_*`, copilot records, unshared runs, hosted task
 *    rows) and strips `event.userId` from restricted `project.access.members` while retaining opaque `createdBy`/`updatedBy` IDs.
 * 2. Reloads the server kernel's cached projects so `project-list`/`project-get`/`trust-record-snapshot` reflect
 *    the stripped membership immediately.
 * 3. Suspends any installed `agent-member` rows sponsored by `event.userId` as `sponsor-left` via
 *    `agent-member-settle` (reusing `createRemovalHook`'s path). Never rewrites `<data>/journal.jsonl`.
 */
export function createAccountDeletedHook(
	kernel: ServerKernel,
	store: DataAdapter,
	workspace: string
) {
	return async (event: AccountDeletedV1): Promise<void> => {
		// Phase 7's member-removed settle (its 10.2), which an account's deletion does not otherwise run.
		await settleRemovedMember(store, workspace, event.userId, Date.now());
		await purgePersonStore(store, event.userId, {
			workspace,
			stripProjectAccess: true,
			afterStrip: async () => {
				await kernel.parts.reloadProjects?.();
			},
		});
		const rows = (await store.list<{ id: string; sponsor: string; status: string }>('agent-member'))
			.data;
		const agents = rows
			.filter((row) => row.sponsor === event.userId && row.status !== 'suspended')
			.map((row) => ({ agent: row.id, suspended: 'sponsor-left' as const }));
		if (agents.length === 0) return;
		const run = kernel.parts.runProviderHook;
		if (!run) throw new Error('The server kernel has no provider hook');
		for (let at = 0; at < agents.length; at += SETTLE_MAX) {
			const settled = await run(
				{ agents: agents.slice(at, at + SETTLE_MAX) },
				{ kind: 'human', id: event.userId }
			);
			if (!settled.success)
				throw new Error(`agent-member-settle refused: ${settled.error?.code ?? 'unknown'}`);
		}
	};
}

/**
 * The provider's account-export hook on the server kernel (D184, #2771): collects the caller's personal server
 * records from `<data>/loam.sqlite` (filtered to projects the caller may currently enter) and their own
 * secret-redacted entries from `<data>/journal.jsonl`.
 */
export function createAccountExportHook(
	store: DataAdapter,
	journal: JournalSink,
	workspace: string,
	isMember?: (userId: string) => Promise<boolean>
) {
	return async (userId: string): Promise<ServerAccountExportSliceV1> => {
		const member = isMember ? await isMember(userId) : true;
		const projects = member
			? new Map(
					(await store.list<ProjectV1>('project')).data
						.filter((project) => project.workspace === workspace)
						.map((project) => [project.id, project])
				)
			: undefined;
		const canEnterProject = (projectId: string): boolean => {
			if (!projects) return false;
			const project = projects.get(projectId);
			if (!project) return false;
			return project.access.mode !== 'restricted' || project.access.members.includes(userId);
		};
		return collectPersonExport(store, journal, userId, {
			workspace,
			localMode: false,
			canEnterProject,
		});
	};
}

/**
 * The provider's read-only connected-agent project visibility hook (#3845): evaluates each narrowed connected agent's
 * named projects against `<data>/loam.sqlite` using `decideAccess`, returning the project ids the owner caller may
 * enter and whether the sponsor (when still a member) lost access to any named project — matching the server kernel's
 * `agent-member-list`.
 */
export function createConnectedAgentProjectsHook(
	store: DataAdapter,
	workspace: string
): ConnectedAgentProjectsHookV1 {
	return async ({ caller, callerRole, agents }) => {
		if (agents.length === 0) return {};
		const projects = new Map(
			(await store.list<ProjectV1>('project')).data
				.filter((project) => project.workspace === workspace)
				.map((project) => [project.id, project])
		);
		const callerMembership: MembershipV1 = {
			mode: 'provider',
			members: new Map([[caller, callerRole]]),
			digest: '',
		};
		const mayEnter = (membership: MembershipV1, person: string, projectId: string): boolean =>
			decideAccess({
				actor: { kind: 'human', id: person },
				scope: { workspace, project: projectId },
				project: projects.get(projectId),
				membership,
				agent: undefined,
			}).allowed;
		const out: Record<string, { visible: string[]; sponsorProjectLost: boolean }> = {};
		for (const agent of agents) {
			const visible = agent.projects.filter((id) => mayEnter(callerMembership, caller, id));
			const sponsorMembership: MembershipV1 | undefined =
				agent.sponsorRole !== null
					? {
							mode: 'provider',
							members: new Map([[agent.sponsor, agent.sponsorRole]]),
							digest: '',
						}
					: undefined;
			const sponsorProjectLost =
				sponsorMembership !== undefined &&
				agent.projects.some((id) => !mayEnter(sponsorMembership, agent.sponsor, id));
			out[agent.id] = { visible, sponsorProjectLost };
		}
		return out;
	};
}
