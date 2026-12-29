/**
 * @fileoverview The desktop's inbound MCP dispatcher (phase 6 specification, 10.8; D137 to D139), at
 * `@lushly-dev/loam-kernel/inbound`. It loads in stage B on the desktop, never in first paint.
 *
 * The Rust host passes each JSON-RPC message the loopback endpoint accepted to the page; this answers it. It speaks
 * `initialize`, `ping`, `tools/list` and `tools/call`, and answers anything else, `server/discover` included, with
 * JSON-RPC's method-not-found, so AFD's client falls back to `initialize`. **The tools are proxies:** a direct registry
 * built with `interface: 'mcp'` and `createDirectToolSurface()`, whose entries carry the kernel's names, schemas and
 * metadata, and whose handlers call the kernel's agent interface as the agent `loam-inbound`, or as
 * `loam-inbound-<client>` for a client whose session names it (#3574), with the scope from `_meta` (phase 2's 9.2), or
 * else its connection's project (`connection.ts`, #5682). The tools, the meta-tools and their descriptions are what an
 * AFD MCP server lists, and every call takes the kernel's own path: its queue, phase 3's rules, the autonomy gate and
 * confirmations (phase 5's 6.1, phase 4's 7.2), and the journal.
 *
 * **What it serves** (D138, D252, D254): its own `connection-project-get` and `connection-project-set`; a shell command in {@link DESKTOP_MCP_COMMANDS}; an app's own command, native or
 * view, whose definition sets `expose.mcp: true`; and every mounted instance's command that is open to agents, the set
 * Loam's own agent reaches (#5633). Each is registered and exposed to the agent interface. Never page state, or a human,
 * owner, session or internal command. An app that is disabled, refused or unable to open in the scope the list was asked
 * for is left out of it, and its commands' calls are the kernel's to refuse. `SHELL_EXPOSE` does not change.
 *
 * **What it withholds:** a unit (phase 5's 7.3), which an app hands to a writer that sees nothing else. An outside
 * agent's context is its own, so it is told where the answer went instead.
 *
 * **What it labels** (phase 5's 5.1, #4181): every `tools/call` result carries `dev.loam/labels` beside its `data`, as
 * the copilot's gate reads them, so an outside agent can tell content written by someone else from Loam's own claims.
 * Taint itself stays a copilot session's: this agent's model is not Loam's to mark.
 */

import { type CommandResult, failure } from '@lushly-dev/afd-core';
import type { AnyZodCommandDefinition } from '@lushly-dev/afd-server/define';
import {
	createDirectRegistry,
	createDirectToolSurface,
	type DirectCommandRegistry,
} from '@lushly-dev/afd-server/direct';
import type { InboundFactsV1 } from '../commands.js';
import { SCOPE_FIELD } from '../scope/field.js';
import type { CallOptions, LoamKernel, ScopeV1 } from '../types.js';
import {
	CONNECTION_ID,
	choosesProject,
	createConnections,
	type InboundConnectionV1,
	refusedInside,
	reworded,
} from './connection.js';
import { type InboundRulesV1, inboundRules } from './rules.js';
import type { InboundSkillAppV1, InboundSkillsSourceV1, InboundSkillWarningV1 } from './skills.js';

export type { InboundSkillAppV1, InboundSkillsSourceV1, InboundSkillWarningV1 };

/** 5.1's labels, as the kernel tells them (`CallOptions.onLabels`). */
type ResultLabelsV1 = Parameters<NonNullable<CallOptions['onLabels']>>[0];

/** The actor an inbound client with no session runs as (10.8), and the start of every named client's. */
export const INBOUND_AGENT = 'loam-inbound';

/** A client's name as the Rust host issues it in `Mcp-Session-Id` (10.8), short enough for an agent's 64 characters. */
const INBOUND_CLIENT = /^(?=.{1,48}$)[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * The actor for `client`, the name the host took from its session: `loam-inbound-<client>`, so its confirmations and
 * decline windows are its own; with none, the shared `loam-inbound`. Undefined for a name the host never issues, which
 * is refused rather than read as the shared actor.
 */
export function inboundAgent(client: unknown): string | undefined {
	if (client === undefined) return INBOUND_AGENT;
	return typeof client === 'string' && INBOUND_CLIENT.test(client)
		? `${INBOUND_AGENT}-${client}`
		: undefined;
}

/**
 * The shell commands the desktop serves inbound (D138): section 7's `HOSTED_MCP_COMMANDS`, the documents commands but
 * `document-open`, since the records are in this webview, and, from phase 5's step 3, `confirmation-get` and
 * `confirmation-withdraw` for the confirmations the calling client raised. `loam-host`'s unit holds that it contains the
 * hosted list.
 */
export const DESKTOP_MCP_COMMANDS = Object.freeze([
	// Section 7's hosted list (widened by phase 5 step 16, 10.1.5).
	'shell-info-get',
	'workspace-get',
	'workspace-app-list',
	'app-list',
	'app-get',
	'project-list',
	'project-get',
	'project-create',
	'project-update',
	'project-archive',
	'project-restore',
	'account-get',
	'persona-list',
	'member-list',
	'agent-member-list',
	'agent-member-get',
	'setting-schema-get',
	'setting-list',
	'setting-get',
	'autonomy-get',
	'autonomy-list',
	'experiment-list',
	'confirmation-get',
	'confirmation-withdraw',
	// The documents, in this webview.
	'document-list',
	'document-get',
	'document-sync',
	'document-create',
	'document-update',
	'document-rename',
	'document-move',
	'document-trash',
	'document-restore',
	'document-import',
	'document-export',
	'document-link-add',
	'document-link-list',
	'document-link-remove',
	'document-type-list',
	'new-list',
	'project-summary-get',
	'project-work-list',
	'project-review-get',
	// Phase 5's step 10 (D170): what changed since a cursor, as `loam-inbound` may read it.
	'event-list',
	// And `shell-open`, governed by the agent's autonomy, default `act` (D170).
	'shell-open',
	// Phase 5's step 12 (9.6): read-only inspection of deployer-installed agent packs.
	'pack-list',
	'pack-get',
	// Phase 5's step 14 (9.8, D42): read-only run inspection on behalf of the signed-in desktop user.
	// `loam-inbound` is the desktop local-loopback agent (not a scoped `agt_*` agent member), so it reads
	// the signed-in person's runs and shared-project runs under `decideAccess`; `run-share` and `run-stop`
	// stay strictly excluded from `DESKTOP_MCP_COMMANDS` and gated by `HUMAN_COMMANDS` (`HUMAN_REQUIRED`).
	'run-list',
	'run-get',
	// Mail step F8's tasks (#5633): how a mounted command that outlasts the endpoint's 60 s is run. `task-start` is
	// decided as the command it names, and a caller reads only the tasks it started.
	'task-start',
	'task-get',
	'task-list',
	'task-cancel',
] as const);

/**
 * The protocol revision `initialize` answers: the one AFD's own handler answers on its 2025 lane
 * (`packages/server/src/http-handler.ts`), which every client AFD's SDK supports.
 */
export const INBOUND_PROTOCOL_VERSION = '2024-11-05';

/** `initialize`'s `instructions`: what an agent that has not read `use-loam` must know before its first change. */
const INSTRUCTIONS =
	'Calls run in the workspace until you choose a project with connection-project-set, once for this connection.';

/** The kernel's commands behind its agent interface, as `KernelParts.inboundCommands()` gives them. */
export interface InboundCommandsV1 {
	/** The shell's, exposed to the agent interface. */
	shell: readonly AnyZodCommandDefinition[];
	/** Each app's own commands, native or view, exposed to the agent interface. */
	apps: readonly AnyZodCommandDefinition[];
	/** Each mounted instance's commands that are open to agents (D65, D251). */
	mounted: readonly AnyZodCommandDefinition[];
	/** What the rules for an outside agent read, once stage B has loaded. With none, no connected app is served. */
	facts?: InboundFactsV1 | undefined;
}

/** The rules `commands` are served under (`rules.ts`). */
const rulesOf = ({ facts }: InboundCommandsV1): InboundRulesV1 | undefined =>
	facts && inboundRules(facts);

export interface InboundSourceV1 {
	/** The kernel's agent interface, which every proxy calls. */
	agent: Pick<LoamKernel['agent'], 'call'>;
	/** The same object until the kernel's command set changes. */
	commands(): InboundCommandsV1;
}

export interface InboundDispatcherOptions {
	/** `initialize`'s `serverInfo`. */
	serverInfo?: { name: string; version: string };
	/**
	 * Shell and deployed-app skill emission (phase 8 specification, 2.2; D241).
	 * Omit to emit `use-loam` alone; pass `{ enabled: false, ... }` to disable skill emission.
	 */
	skills?: InboundSkillsSourceV1;
}

/** A JSON-RPC response the dispatcher sends back. */
export type InboundResponseV1 =
	| { jsonrpc: '2.0'; id: string | number | null; result: unknown }
	| {
			jsonrpc: '2.0';
			id: string | number | null;
			error: { code: number; message: string; data?: unknown };
	  };

export interface InboundDispatcherV1 {
	/**
	 * The answer to one message, or `undefined` for a notification, which has none. `client` is the name the host took
	 * from the request's session, never from the message, and `connection` the id it minted for that session: with
	 * none, a client that began before Loam minted them, or sends no session, which can hold no project (#5682).
	 */
	handle(
		message: unknown,
		client?: unknown,
		connection?: unknown
	): Promise<InboundResponseV1 | undefined>;
	/** The served commands' names, in the registry's order, for tests and the record. */
	served(): string[];
}

const shellServed: ReadonlySet<string> = new Set(DESKTOP_MCP_COMMANDS);

/**
 * The served definitions (D138, D252): the shell's in the list, the apps' own MCP-exposed ones, then the mounted, as
 * the rules show them. With no rules, no mounted one: its description is its server's own words.
 */
export function servedCommands(commands: InboundCommandsV1): AnyZodCommandDefinition[] {
	return [
		...commands.shell.filter((command) => shellServed.has(command.name)),
		...commands.apps.filter((command) => command.expose?.mcp),
		...(rulesOf(commands)?.shown(commands.mounted) ?? []),
	];
}

/**
 * A result's labels as an outside agent reads them (phase 5's 5.1, #4181): `mode` `whole` says all of it is content
 * from `sources`; otherwise only the parts labelled `"trust": "content"` are, and the rest is Loam's own (`trusted`) or a
 * vouched server's claims (`per-part`).
 */
export interface InboundLabelsV1 {
	mode: ResultLabelsV1['mode'];
	/** The instances whose content the result holds; empty when it holds none. */
	sources: string[];
}

/** The key the labels go under, beside the result's `data`: the one the copilot's model reads. */
export const INBOUND_LABELS_KEY = 'dev.loam/labels';

/** The modes, widest first. */
const MODES: readonly InboundLabelsV1['mode'][] = ['whole', 'per-part', 'trusted'];

/** A command the kernel told nothing of: it could not say what the result holds, so it is content whole. */
const UNTOLD: InboundLabelsV1 = Object.freeze({
	mode: 'whole',
	sources: ['unlabelled'],
}) as InboundLabelsV1;

/**
 * The labels of one tool call, from those of each command it ran: the widest mode and every source. A meta-tool's
 * (`afd-batch`, `afd-pipe`, `afd-call`) answer that holds any content is content whole, since a pipe can carry a
 * labelled part's text into a later step's answer, and the executor's answer holds each step's result whole. A refusal
 * before any command ran is Loam's own words.
 */
export function inboundLabels(told: readonly InboundLabelsV1[], meta = false): InboundLabelsV1 {
	const sources = [...new Set(told.flatMap((each) => each.sources))];
	return {
		mode:
			meta && sources.length > 0
				? 'whole'
				: (MODES.find((mode) => told.some((each) => each.mode === mode)) ?? 'trusted'),
		sources,
	};
}

/** As AFD's server wraps a result as tool content: compact JSON text, and the object as structured content. */
function toolResult(data: unknown, isError: boolean) {
	return {
		content: [{ type: 'text', text: JSON.stringify(data) }],
		...(data !== null && typeof data === 'object' ? { structuredContent: data } : {}),
		isError,
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type JsonRpcId = string | number | null;

const isId = (id: unknown): id is string | number =>
	typeof id === 'string' || typeof id === 'number';

/** The keys of a command's result that its labels cover (5.2). */
const labelled = ({ success, data, error }: CommandResult): CommandResult =>
	({ success, data, error }) as CommandResult;

const resultResponse = (id: JsonRpcId, result: unknown): InboundResponseV1 => ({
	jsonrpc: '2.0',
	id,
	result,
});

function failedData(cause: unknown) {
	return {
		code: 'COMMAND_FAILED',
		message: cause instanceof Error ? cause.message : String(cause),
		suggestion: 'Retry; if it persists, reload Loam',
	};
}

function errorResponse(
	id: JsonRpcId,
	code: number,
	message: string,
	data?: unknown
): InboundResponseV1 {
	return { jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

/**
 * What one call carries to its proxy: its scope, and its actor, which no declared field holds, so no `_meta` sets it.
 */
type ProxyContext = {
	scope?: ScopeV1;
	inboundAgent?: string;
	/** The connection the call came over, whose project it runs in when it names no scope (#5682). */
	inboundConnection?: InboundConnectionV1 | undefined;
	/** Each command's labels, in the order the commands started (#4181). */
	inboundLabels?: InboundLabelsV1[];
};

/** A proxy of `command`: its name, schema and metadata, served over MCP, its handler the kernel's agent interface. */
function proxy(
	command: AnyZodCommandDefinition,
	source: InboundSourceV1,
	connections: ReturnType<typeof createConnections>
): AnyZodCommandDefinition {
	return {
		...command,
		expose: { ...command.expose, mcp: true },
		handler: async (input: unknown, context: ProxyContext) => {
			// The call's own scope, else its connection's project, else the workspace, as on the hosted server: never what
			// the person has open, and never the workspace in place of a project nobody can name (#5682).
			const scope = context.scope ?? connections.scopeOf(command.name, context.inboundConnection);
			if (typeof scope === 'object' && 'success' in scope) return scope;
			// Resolve the page-local handle synchronously beside `activity/feed.ts`'s `person()` so a concurrent sign-in can
			// never pair one person's handle with another person's feed (#6152).
			const inboundConnection = context.inboundConnection;
			// Desktop loopback clients run as `loam-inbound` or `loam-inbound-<client>` acting `onBehalfOf` the signed-in desktop person
			// (never a scoped `agt_*` agent member); `HUMAN_COMMANDS` (`run-share`, `run-stop`) stay unreachable.
			const options: CallOptions = {
				agent: context.inboundAgent ?? INBOUND_AGENT,
				scope,
				...(inboundConnection !== undefined
					? { connection: (who) => connections.handleOf(inboundConnection, who) }
					: {}),
				onLabels: (labels: ResultLabelsV1) => {
					kept = { mode: labels.mode, sources: labels.sources };
				},
			};
			// Each command's labels, content whole from its start until the call has returned with labels told, so a call
			// that throws, even after its labels were told, or is told nothing, stays content whole (#4181).
			let kept: InboundLabelsV1 | undefined;
			const told = context.inboundLabels;
			const at = (told?.push(UNTOLD) ?? 0) - 1;
			const result = await source.agent.call(command.name, input, options);
			const withheld = rulesOf(source.commands())?.withholds(command.name, result.data);
			if (withheld) {
				// Loam's own words, as a call that ran nothing answers.
				if (told) told[at] = inboundLabels([]);
				return failure(withheld);
			}
			if (told && kept) told[at] = kept;
			// What its labels cover alone, before a meta-tool's executor copies any other key into its answer.
			return labelled(
				(kept?.mode ?? 'trusted') === 'trusted'
					? reworded(command.name, result, !context.scope && !!context.inboundConnection)
					: result
			);
		},
	} as AnyZodCommandDefinition;
}

/**
 * The dispatcher over `source`. Its registry is built again whenever the kernel's command set changes, so an app's
 * commands come and go with it.
 */
export function createInboundDispatcher(
	source: InboundSourceV1,
	options: InboundDispatcherOptions = {}
): InboundDispatcherV1 {
	const serverInfo = options.serverInfo ?? { name: 'loam-desktop', version: '0.1.0' };
	const connections = createConnections(() => rulesOf(source.commands()));
	/** For the person's `connection-list`. The kernel makes its facts again with its command set, over one holder. */
	const tellPerson = () => {
		const holder = source.commands().facts?.connections;
		if (holder) holder.list = connections.list;
	};
	const skillsEnabled = options.skills?.enabled !== false;
	let skillHandler:
		| Promise<(id: string | number, method: string, params: unknown) => InboundResponseV1>
		| undefined;
	let built:
		| { from: InboundCommandsV1; registry: DirectCommandRegistry; names: string[] }
		| undefined;

	const loadSkills = () =>
		(skillHandler ??= import('./skills.js')
			.then((mod) => mod.createInboundSkillHandler(options.skills))
			.catch((cause) => {
				skillHandler = undefined;
				throw cause;
			}));

	function registry(): { registry: DirectCommandRegistry; names: string[] } {
		const from = source.commands();
		if (built?.from !== from) {
			const served = servedCommands(from);
			built = {
				from,
				registry: createDirectRegistry(
					[
						...connections.commands,
						...served.map((command) => proxy(command, source, connections)),
					],
					{ interface: 'mcp', contextFields: [SCOPE_FIELD], tools: createDirectToolSurface() }
				),
				names: [...connections.commands, ...served].map((command) => command.name),
			};
		}
		return built;
	}

	/** What a list `params` ask for may name: not a command of an app the source leaves out of it. */
	const listedIn = (params: unknown) => ({ allow: rulesOf(source.commands())?.lists(params) });

	async function callTool(
		id: JsonRpcId,
		params: unknown,
		agent: string,
		connection: string | undefined
	): Promise<InboundResponseV1> {
		if (!isRecord(params) || typeof params.name !== 'string') {
			return errorResponse(id, -32602, 'tools/call needs params.name, a string');
		}
		const choosing = connection !== undefined && choosesProject(params.name, params.arguments);
		if (choosing) connections.forget(connection);
		const args = params.arguments ?? {};
		if (!isRecord(args)) {
			return errorResponse(id, -32602, 'tools/call params.arguments must be an object');
		}
		const meta = params._meta;
		if (meta !== undefined && !isRecord(meta)) {
			return errorResponse(id, -32602, 'tools/call params._meta must be an object');
		}
		// The declared field alone (`dev.loam/scope`); the registry checks it against its schema.
		const scope = meta?.[SCOPE_FIELD.meta];
		let result: CommandResult;
		const told: InboundLabelsV1[] = [];
		try {
			const context = {
				inboundAgent: agent,
				inboundLabels: told,
				inboundConnection: connection === undefined ? undefined : connections.arrive(connection),
				// `null` names none (`spec/context-fields.md`), so one in the `meta` argument stands.
				...(scope === undefined || scope === null ? {} : { scope }),
			};
			result =
				(refusedInside(params.name, args, rulesOf(source.commands())?.keeps) as
					| CommandResult
					| undefined) ??
				(await registry().registry.execute(
					params.name,
					args,
					context,
					// A search is a list. Any other call of a left-out app's command is the kernel's to refuse, with why.
					params.name === 'afd-discover' ? listedIn(params) : {}
				));
			// A search, or a command's detail, runs no command and gives back what an app says of its own.
			told.push(...(rulesOf(source.commands())?.claims(params.name, result) ?? []));
		} catch (cause) {
			result = failure(failedData(cause));
		}
		if (choosing && !result.success) result = connections.unchosen(connection, result);
		// As AFD's router decides it: a pipeline by its steps, everything else by `success`.
		const { steps } = result as { steps?: unknown };
		const isError = Array.isArray(steps)
			? steps.some((step) => isRecord(step) && step.status === 'failure')
			: result.success === false;
		// Its labels beside it, last, so no key the result holds stands in for them (5.1, #4181).
		// A command's answer is what its labels cover alone (5.2's `success`, `data` and `error`), never its other keys; a
		// meta-tool's is its executor's, labelled whole when it holds content. The labels are set last.
		const metaTool = params.name.startsWith('afd-');
		return resultResponse(
			id,
			toolResult(
				{
					...(metaTool ? result : labelled(result)),
					[INBOUND_LABELS_KEY]: inboundLabels(told, metaTool),
				},
				isError
			)
		);
	}

	return {
		served: () => [...registry().names],
		async handle(message, client, connection) {
			if (!isRecord(message) || typeof message.method !== 'string') {
				const id = isRecord(message) ? message.id : undefined;
				return id === undefined
					? undefined
					: errorResponse(isId(id) ? id : null, -32600, 'Send one JSON-RPC request');
			}
			// A notification has no answer (`notifications/initialized`, `notifications/cancelled`).
			if (!('id' in message)) return undefined;
			const id = message.id;
			if (!isId(id)) {
				return errorResponse(null, -32600, 'A request id is a string or a number');
			}
			const agent = inboundAgent(client);
			const issued =
				connection === undefined ||
				(typeof connection === 'string' && CONNECTION_ID.test(connection));
			if (agent === undefined || !issued)
				return errorResponse(id, -32600, 'Not a session Loam issued; send initialize again');
			try {
				// By both parts of the session, so an id sent with another client's name is another connection.
				const key = connection === undefined ? undefined : `${connection}.${client ?? ''}`;
				return await answer(id, message.method, message.params, agent, key);
			} catch (cause) {
				// Never a request left unanswered: the client would wait out the host's 60 s.
				return errorResponse(id, -32603, 'Loam could not answer', failedData(cause));
			}
		},
	};

	async function answer(
		id: string | number,
		method: string,
		params: unknown,
		agent: string,
		connection: string | undefined
	): Promise<InboundResponseV1> {
		tellPerson();
		switch (method) {
			case 'initialize':
				if (connection !== undefined) connections.begin(connection);
				return resultResponse(id, {
					protocolVersion: INBOUND_PROTOCOL_VERSION,
					capabilities: {
						tools: {},
						...(skillsEnabled
							? { resources: {}, experimental: { 'io.modelcontextprotocol/skills': {} } }
							: {}),
					},
					serverInfo,
					instructions: INSTRUCTIONS,
				});
			case 'ping':
				return resultResponse(id, {});
			case 'tools/list':
				return resultResponse(id, { tools: registry().registry.listTools(listedIn(params)) });
			case 'tools/call':
				return callTool(id, params, agent, connection);
			default:
				if (skillsEnabled && /^(?:skills|resources)\//.test(method)) {
					return (await loadSkills())(id, method, params);
				}
				return errorResponse(id, -32601, `Method not found: ${method.slice(0, 64)}`);
		}
	}
}
