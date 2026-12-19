/**
 * @fileoverview The desktop's inbound MCP dispatcher (phase 6 specification, 10.8; D137 to D139), at
 * `@lushly-dev/loam-kernel/inbound`. It loads in stage B on the desktop, never in first paint.
 *
 * The Rust host passes each JSON-RPC message the loopback endpoint accepted to the page; this answers it. It speaks
 * `initialize`, `ping`, `tools/list` and `tools/call`, and answers anything else, `server/discover` included, with
 * JSON-RPC's method-not-found, so AFD's client falls back to `initialize`. **The tools are proxies:** a direct registry
 * built with `interface: 'mcp'` and `createDirectToolSurface()`, whose entries carry the kernel's names, schemas and
 * metadata, and whose handlers call the kernel's agent interface as the agent `loam-inbound`, or as
 * `loam-inbound-<client>` for a client whose session names it (#3574), with the scope from `_meta` (phase 2's 9.2). The tools, the meta-tools and their descriptions are what an AFD MCP server lists, and every
 * call takes the kernel's own path: its queue, phase 3's rules, the autonomy gate and confirmations (phase 5's 6.1,
 * phase 4's 7.2), and the journal.
 *
 * **What it serves** (D138): a shell command in {@link DESKTOP_MCP_COMMANDS}, and an app's own command, native or
 * view, whose definition sets `expose.mcp: true`, each registered and exposed to the agent interface, as 10.8's "app
 * commands" reads. Never a mounted instance's command, page state, or a human, owner, session or internal command.
 * `SHELL_EXPOSE` does not change.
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
import { SCOPE_FIELD } from '../scope/field.js';
import type { CallOptions, LoamKernel, ScopeV1 } from '../types.js';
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
] as const);

/**
 * The protocol revision `initialize` answers: the one AFD's own handler answers on its 2025 lane
 * (`packages/server/src/http-handler.ts`), which every client AFD's SDK supports.
 */
export const INBOUND_PROTOCOL_VERSION = '2024-11-05';

/** The kernel's commands behind its agent interface, as `KernelParts.inboundCommands()` gives them. */
export interface InboundCommandsV1 {
	/** The shell's, exposed to the agent interface. */
	shell: readonly AnyZodCommandDefinition[];
	/** Each app's own commands, native or view, exposed to the agent interface; never a mounted instance's. */
	apps: readonly AnyZodCommandDefinition[];
}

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
	 * from the request's session, never from the message.
	 */
	handle(message: unknown, client?: unknown): Promise<InboundResponseV1 | undefined>;
	/** The served commands' names, in the registry's order, for tests and the record. */
	served(): string[];
}

const shellServed: ReadonlySet<string> = new Set(DESKTOP_MCP_COMMANDS);

/** The served definitions (D138): the shell's in the list, then the apps' own MCP-exposed ones. */
export function servedCommands(commands: InboundCommandsV1): AnyZodCommandDefinition[] {
	return [
		...commands.shell.filter((command) => shellServed.has(command.name)),
		...commands.apps.filter((command) => command.expose?.mcp === true),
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

function failedData(cause: unknown) {
	return {
		code: 'COMMAND_FAILED',
		message: cause instanceof Error ? cause.message : String(cause),
		suggestion: 'Retry the call; if it persists, reload Loam',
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
	/** Each command's labels, in the order the commands started (#4181). */
	inboundLabels?: InboundLabelsV1[];
};

/** A proxy of `command`: its name, schema and metadata, served over MCP, its handler the kernel's agent interface. */
function proxy(command: AnyZodCommandDefinition, source: InboundSourceV1): AnyZodCommandDefinition {
	return {
		...command,
		expose: { ...command.expose, mcp: true },
		handler: async (input: unknown, context: ProxyContext) => {
			// Desktop loopback clients run as `loam-inbound` or `loam-inbound-<client>` acting `onBehalfOf` the signed-in desktop person
			// (never a scoped `agt_*` agent member); `HUMAN_COMMANDS` (`run-share`, `run-stop`) stay unreachable.
			const options: CallOptions = {
				agent: context.inboundAgent ?? INBOUND_AGENT,
				// No scope in `_meta` is the workspace, as on the hosted server, never what the person has open.
				scope: context.scope ?? 'workspace',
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
			if (told && kept) told[at] = kept;
			// What its labels cover alone, before a meta-tool's executor copies any other key into its answer.
			return { success: result.success, data: result.data, error: result.error } as CommandResult;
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
					served.map((command) => proxy(command, source)),
					{ interface: 'mcp', contextFields: [SCOPE_FIELD], tools: createDirectToolSurface() }
				),
				names: served.map((command) => command.name),
			};
		}
		return built;
	}

	async function callTool(
		id: JsonRpcId,
		params: unknown,
		agent: string
	): Promise<InboundResponseV1> {
		if (!isRecord(params) || typeof params.name !== 'string') {
			return errorResponse(id, -32602, 'tools/call needs params.name, a string');
		}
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
				...(scope === undefined ? {} : { scope }),
			};
			result = await registry().registry.execute(params.name, args, context);
		} catch (cause) {
			result = failure(failedData(cause));
		}
		// As AFD's router decides it: a pipeline by its steps, everything else by `success`.
		const steps = isRecord(result) ? (result as { steps?: unknown }).steps : undefined;
		const isError = Array.isArray(steps)
			? steps.some((step) => isRecord(step) && step.status === 'failure')
			: isRecord(result) && result.success === false;
		// Its labels beside it, last, so no key the result holds stands in for them (5.1, #4181).
		// A command's answer is what its labels cover alone (5.2's `success`, `data` and `error`), never its other keys; a
		// meta-tool's is its executor's, labelled whole when it holds content. The labels are set last.
		const metaTool = params.name.startsWith('afd-');
		const { success, data, error } = result;
		return {
			jsonrpc: '2.0',
			id,
			result: toolResult(
				{
					...(metaTool ? result : { success, data, error }),
					[INBOUND_LABELS_KEY]: inboundLabels(told, metaTool),
				},
				isError
			),
		};
	}

	return {
		served: () => [...registry().names],
		async handle(message, client) {
			if (!isRecord(message) || typeof message.method !== 'string') {
				const id = isRecord(message) ? message.id : undefined;
				return id === undefined
					? undefined
					: errorResponse(
							typeof id === 'string' || typeof id === 'number' ? id : null,
							-32600,
							'Send one JSON-RPC request'
						);
			}
			// A notification has no answer (`notifications/initialized`, `notifications/cancelled`).
			if (!('id' in message)) return undefined;
			const id = message.id;
			if (typeof id !== 'string' && typeof id !== 'number') {
				return errorResponse(null, -32600, 'A request id is a string or a number');
			}
			const agent = inboundAgent(client);
			if (agent === undefined)
				return errorResponse(id, -32600, 'Not a session Loam issued; send initialize again');
			try {
				return await answer(id, message.method, message.params, agent);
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
		agent: string
	): Promise<InboundResponseV1> {
		switch (method) {
			case 'initialize':
				return {
					jsonrpc: '2.0',
					id,
					result: {
						protocolVersion: INBOUND_PROTOCOL_VERSION,
						capabilities: skillsEnabled
							? {
									tools: {},
									resources: {},
									experimental: { 'io.modelcontextprotocol/skills': {} },
								}
							: { tools: {} },
						serverInfo,
					},
				};
			case 'ping':
				return { jsonrpc: '2.0', id, result: {} };
			case 'tools/list':
				return { jsonrpc: '2.0', id, result: { tools: registry().registry.listTools() } };
			case 'tools/call':
				return callTool(id, params, agent);
			default:
				if (skillsEnabled && /^(?:skills|resources)\//.test(method)) {
					return (await loadSkills())(id, method, params);
				}
				return errorResponse(id, -32601, `Method not found: ${method.slice(0, 64)}`);
		}
	}
}
