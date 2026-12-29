/**
 * @fileoverview The project each outside connection works in (phase 6 specification, 10.8; #5682): one record for each
 * session the Rust host issued, in this page's memory alone, the two commands that read and set it, and the scope a
 * call that names none runs in.
 *
 * **Never a guess.** A connection with no record is `unset`, since the page reloaded or the record was dropped past
 * {@link CONNECTIONS_MAX}, and so is one whose record holds none, since its last choice was refused here or its person
 * may no longer enter the project. A call that would use its project is then refused, and never runs in the workspace
 * instead.
 *
 * The person reads the same records with `connection-list` (`late/mcp-options.ts`), which never holds a connection's id.
 */

import {
	type CommandResult,
	createFailedBatchResult,
	failure,
	type JsonSchema,
} from '@lushly-dev/afd-core';
import {
	type AnyZodCommandDefinition,
	defineCommandWithSchema,
	success,
} from '@lushly-dev/afd-server/define';
import * as z from 'zod/mini';
import type { InboundConnectionRowV1 } from '../commands.js';
import { agentName } from '../owner-title.js';
import type { ScopeV1 } from '../types.js';
import type { InboundEntryV1, InboundRulesV1 } from './rules.js';

/**
 * The connections kept: past it, the least used that has to choose goes first, then the least used that holds no project,
 * then the least used.
 */
export const CONNECTIONS_MAX = 256;

/** The id the Rust host mints at `initialize`: 16 random bytes in base64url. */
export const CONNECTION_ID = /^[\w-]{22}$/;

/** The project a connection holds, and the person it was set for. */
type HeldV1 = InboundEntryV1;

/** What one call knows of its connection, read once when it arrives, so a whole batch runs in one project. */
export interface InboundConnectionV1 {
	readonly key: string;
	/** `null` is the workspace; undefined is `unset`, which a check that fails makes it for the rest of the call. */
	project: HeldV1 | null | undefined;
}

/** What the page remembers of one connection. */
interface RecordV1 {
	/** As its session has it: '' for a client that gives none. */
	client: string;
	/** Page-local, per-person random handle for `connection-list` and `ActivityV1` (#6152). */
	handle: string;
	/** Which of its person's connections whose names read alike it is. */
	number: number;
	/** How many connections came before it. */
	place: number;
	/** Whose it is: who chose its project, else who was signed in when it was last used. */
	person: string | undefined;
	/** When it was last used. */
	usedAt: number;
	/** As {@link InboundConnectionV1}'s. */
	project: HeldV1 | null | undefined;
}

/** What answers while a connection's project is `unset`: enough to choose one, and to end what it began. */
const STILL_ANSWERED: ReadonlySet<string> = new Set([
	'workspace-get',
	'project-list',
	'project-get',
	'confirmation-get',
	'confirmation-withdraw',
	'task-get',
	'task-list',
	'task-cancel',
]);

const SET = 'connection-project-set';

/** The refusals about a call's scope, whose next step differs for an agent that has no active scope to switch. */
const OF_SCOPE = /^(SCOPE_PROJECT_REQUIRED|SCOPE_MISMATCH|MOUNT_PROJECT_NOT_LISTED)$/;

/** A refusal of `command` over a call's scope, with a next step an outside agent can take. */
export function reworded(
	command: string,
	result: CommandResult,
	/** The call ran where its connection works, so moving the connection moves the call. */
	follows: boolean
): CommandResult {
	const { error } = result;
	if (!error || !OF_SCOPE.test(error.code)) return result;
	const said: unknown = error.suggestion ?? '';
	// A native app may answer one of these codes itself, with anything.
	if (typeof said !== 'string') return result;
	// `shell-open` goes where its target says, wherever the call runs.
	const targeted = command === 'shell-open';
	const next = targeted
		? "Name a project the app opens in as target.scope's project"
		: follows
			? 'Set a project from project-list with connection-project-set, or null for the workspace, then run this again'
			: 'Name the scope in "dev.loam/scope", in _meta or in the meta argument of afd-call';
	// `scope-set` moves the person's own screen, and is not served here.
	const suggestion =
		!said || said.includes('scope-set')
			? next
			: targeted
				? said
				: `${said.replace(/\.$/, '')}. ${next}`;
	return { ...result, error: { ...error, suggestion } };
}

/** Whether a call of `tool` chooses its connection's project: the command itself, or through `afd-call` or its group. */
export function choosesProject(tool: string, args: unknown): boolean {
	const { command, action } = (args ?? {}) as Record<string, unknown>;
	return (
		tool === SET ||
		(tool === 'afd-call' && command === SET) ||
		(tool === 'connection' && action === 'project-set')
	);
}

/**
 * The refusal of a call that names a command only a person may run, by `keeps` (#6402), and of a batch or a pipe that
 * holds one, or a set, whose other steps would run where the connection was; undefined for any other call. It has the
 * shape of the tool's own result, which AFD's client reads.
 */
export function refusedInside(
	tool: string,
	{ command, commands, steps }: Record<string, unknown>,
	keeps: InboundRulesV1['keeps'] = () => undefined
): object | undefined {
	const list = tool === 'afd-batch' ? commands : tool === 'afd-pipe' ? steps : undefined;
	if (!Array.isArray(list)) {
		const kept = keeps(tool === 'afd-call' ? command : tool);
		return kept && failure(kept);
	}
	const kept = list.map((step) => keeps(step?.command)).find((each) => each !== undefined);
	if (!kept && !list.some((step) => step?.command === SET)) return undefined;
	const error = kept
		? {
				...kept,
				message: `Nothing ran. ${kept.message}`,
				suggestion: `${kept.suggestion}, and send the rest without it`,
			}
		: {
				code: 'VALIDATION_ERROR',
				message: `Nothing ran, and this connection works where it did: ${SET} cannot be in a batch or a pipe`,
				suggestion: `Call ${SET} by itself, then send the rest without it`,
			};
	return tool === 'afd-batch'
		? createFailedBatchResult(error, {})
		: {
				success: false,
				data: null,
				metadata: { executionTimeMs: 0, completedSteps: 0, totalSteps: 0 },
				steps: [{ index: -1, command: '', status: 'failure', executionTimeMs: 0, error }],
				error,
			};
}

const projectInput = z.strictObject({
	project: z.nullable(z.string().check(z.minLength(1), z.maxLength(128))),
});
const noInput = z.strictObject({});

/** Where a connection works: `project` holds its id and slug, never its name, which anyone in it may have written. */
const where = (project: HeldV1 | null | undefined) =>
	success(
		project
			? { state: 'project', project: { id: project.id, slug: project.slug } }
			: { state: project === null ? 'workspace' : 'unset', project: null }
	);

const makeHandle = (): string =>
	`con_${Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('')}`;

export function createConnections(rules: () => InboundRulesV1 | undefined) {
	/** Each connection by its id and its client's name together, the least used first. */
	const held = new Map<string, RecordV1>();
	let places = 0;

	/** The number after the highest of `person`'s whose names read as `client`'s does. */
	function nextNumber(client: string, person: string | undefined): number {
		const name = agentName(client);
		const alike = [...held.values()].filter(
			(each) => each.person === person && agentName(each.client) === name
		);
		return Math.max(0, ...alike.map(({ number }) => number)) + 1;
	}

	/** Note that `key` is used, now working in `project`. One with none to keep never drops another that works. */
	function put(key: string, project: HeldV1 | null | undefined): void {
		const known = held.get(key);
		const client = key.slice(key.indexOf('.') + 1);
		held.delete(key);
		if (held.size >= CONNECTIONS_MAX) {
			const least = (at: null | undefined) =>
				[...held.keys()].find((each) => held.get(each)?.project === at);
			const [used] = held.keys();
			const idle = least(undefined) ?? (project === undefined ? undefined : (least(null) ?? used));
			if (idle === undefined) return;
			held.delete(idle);
		}
		const now = rules()?.now();
		const person = project ? project.person : now?.person;
		const same = known && known.person === person;
		held.set(key, {
			client,
			handle: same ? known.handle : makeHandle(),
			// Another person's from now on is counted among theirs.
			number: same ? known.number : nextNumber(client, person),
			place: known?.place ?? ++places,
			person,
			usedAt: now?.usedAt ?? 0,
			project,
		});
	}

	/** `key` has no project until it chooses one. */
	function unset(key: string): void {
		if (held.has(key)) put(key, undefined);
	}

	/** `project` as it is now, or undefined once its person may not enter it or is another. */
	function open(project: HeldV1): HeldV1 | undefined {
		const now = rules()?.enters(project.id).data;
		return now && now.person === project.person ? now : undefined;
	}

	/** Where a call works: its project as it is now, or `unset` once its person may not enter it or is another. */
	function checked(connection: InboundConnectionV1): HeldV1 | null | undefined {
		const { key, project } = connection;
		if (!project) return project;
		const now = open(project);
		if (now) return now;
		// Unless the connection has moved since the call that found out arrived.
		if (held.get(key)?.project === project) unset(key);
		connection.project = undefined;
		return undefined;
	}

	const define = (command: unknown) => command as AnyZodCommandDefinition;
	type Call = { inboundConnection?: InboundConnectionV1 };

	return {
		/** A new connection, which starts in the workspace. */
		begin: (key: string) => put(key, null),

		/**
		 * A choice begins with none, so one that is refused leaves none: an agent that missed the refusal would go on where it
		 * was.
		 */
		forget: unset,

		/** What a refused choice answers, which is true though another was made while it was decided. */
		unchosen(key: string, { error, ...rest }: CommandResult): CommandResult {
			unset(key);
			const next = `Until ${SET} succeeds, this connection has no project and its calls are refused`;
			const said = error?.suggestion?.replace(/\.$/, '');
			return {
				...rest,
				error: error && { ...error, suggestion: said ? `${said}. ${next}` : next },
			};
		},

		/** What a call that arrived on `key` knows of it. One the page lost is listed again, with no project. */
		arrive(key: string): InboundConnectionV1 {
			const project = held.get(key)?.project;
			put(key, project);
			return { key, project };
		},

		/**
		 * The connections of the person signed in, the newest first, for `connection-list`.
		 */
		list(): InboundConnectionRowV1[] {
			const now = rules()?.now();
			return [...held.values()]
				.filter(({ person }) => now && person === now.person)
				.sort((a, b) => b.place - a.place)
				.map(({ client, handle, number, usedAt, project }) => {
					const at = project && open(project);
					return {
						connection: handle,
						client: client || null,
						number,
						state: at ? 'project' : project === null ? 'workspace' : 'unset',
						project: at ? { id: at.id, slug: at.slug, name: at.name } : null,
						usedAt,
					};
				});
		},

		/** The page-local handle of `connection`, only when it belongs to `person` and the person signed in now (#6152). */
		handleOf(
			connection: InboundConnectionV1 | undefined,
			person: string | undefined
		): string | undefined {
			const now = rules()?.now();
			const record = connection && held.get(connection.key);
			return now && record && record.person === now.person && record.person === person
				? record.handle
				: undefined;
		},

		/** The scope `command` runs in where its call names none, or the refusal when nobody can say. */
		scopeOf(
			command: string,
			connection: InboundConnectionV1 | undefined
		): ScopeV1 | 'workspace' | CommandResult<never> {
			const project = connection ? checked(connection) : null;
			if (project) return { workspace: project.workspace, project: project.id };
			if (project === null || STILL_ANSWERED.has(command)) return 'workspace';
			return failure({
				code: 'HOST_LOAM_CONNECTION_PROJECT_UNSET',
				message: `${command} did not run: Loam does not know which project this connection works in`,
				suggestion:
					'Choose with connection-project-set: a project from project-list, or null for the workspace. Then run this again',
				recovery: {
					kind: 'call',
					command: SET,
					needs: ['project'],
					thenRetry: true,
				},
			});
		},

		/** The dispatcher's own commands, which the kernel never sees. */
		commands: [
			define(
				defineCommandWithSchema<typeof noInput, unknown>({
					name: 'connection-project-get',
					description:
						"Read the project this connection's calls run in: state is workspace, project, or unset when it must be chosen again",
					category: 'connection',
					expose: { mcp: true },
					mutation: false,
					executionTime: 'instant',
					input: noInput,
					jsonSchema: { type: 'object', properties: {}, additionalProperties: false },
					async handler(_input, context) {
						const connection = (context as Call).inboundConnection;
						return where(connection ? checked(connection) : null);
					},
				})
			),
			define(
				defineCommandWithSchema<typeof projectInput, unknown>({
					name: SET,
					description:
						"Choose the project this connection's later calls run in, by id or slug, or null for the workspace. Call it by itself, and wait for the answer before calling anything else",
					category: 'connection',
					expose: { mcp: true },
					mutation: true,
					executionTime: 'instant',
					input: projectInput,
					jsonSchema: {
						type: 'object',
						properties: {
							project: {
								anyOf: [{ type: 'string', minLength: 1, maxLength: 128 }, { type: 'null' }],
								description: "A project's id or slug from project-list, or null for the workspace",
							} as unknown as JsonSchema,
						},
						required: ['project'],
						additionalProperties: false,
					},
					// Nothing here waits, so no other call runs between the check and the change.
					async handler({ project }, context) {
						const connection = (context as Call).inboundConnection;
						if (!connection)
							return failure({
								code: 'SESSION_REQUIRED',
								message: 'This client sent no session Loam can hold a project for',
								suggestion:
									'Name the project in "dev.loam/scope" in the meta argument of afd-call, or send initialize again and repeat its Mcp-Session-Id header',
							});
						const { key } = connection;
						if (project === null) {
							put(key, null);
							return where(null);
						}
						const entered = rules()?.enters(project);
						if (entered?.data) {
							put(key, entered.data);
							return where(entered.data);
						}
						return (
							entered ??
							failure({
								code: 'LATE_COMMANDS_UNAVAILABLE',
								message: 'Loam is still loading',
								suggestion: 'Try again in a moment',
								retryable: true,
							})
						);
					},
				})
			),
		],
	};
}
