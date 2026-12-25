/**
 * Specimen MCP endpoint built on `@lushly-dev/afd-server` (`createMcpServer` / `createMcpHandler`).
 *
 * Uses the `hybrid` tool strategy by default (5 meta-tools + up to 8 first-class Specimen tools),
 * enforces `confirmations: 'require-human'`, and wires `HumanRelay` host-verified confirmation
 * (`spec/confirmations.md`) for `decision-record`, `design-release`, and `panel-calibrate`.
 */
import type { CommandError } from '@lushly-dev/afd-core';
import {
	createMcpHandler,
	createMcpServer,
	type HumanRelay,
	inputDigest,
	MAX_FIRST_CLASS_TOOLS,
	type McpHandler,
	type McpHandlerOptions,
	type McpServer,
	type McpServerOptions,
	type RelayCall,
	type ToolStrategy,
	type ZodCommandDefinition,
} from '@lushly-dev/afd-server';
import {
	computeCardDigest,
	createSpecimenBench,
	readCardRecord,
	type SpecimenBench,
} from '@lushly-dev/specimen';
import type { BenchOptions, DesignCardRecord } from '@lushly-dev/specimen/types';
import {
	createSpecimenCommands,
	markSpecimenRelayConfirmed,
	SPECIMEN_RELAY_CONTEXT_KEY,
} from '@lushly-dev/specimen-afd';

/**
 * Preferred first-class tools under the `hybrid` strategy (`docs/features/complete/agent-first-design/spec.md` §5.1).
 * Filtered against the registered MCP-exposed commands and capped at `MAX_FIRST_CLASS_TOOLS` (8).
 */
export const PREFERRED_SPECIMEN_FIRST_CLASS_TOOLS = [
	'specimen-brief',
	'specimen-page-check',
	'design-states',
	'design-card-list',
	'decision-record',
	'specimen-review',
	'specimen-validate',
	'panel-review',
	'panel-walk',
	'design-release',
	'specimen-list',
	'specimen-capture',
	'decision-list',
] as const;

const SPECIMEN_MCP_INSTRUCTIONS =
	'Specimen observes and tests native components, retained stories, and job specimens, reviews unsettled changes, orchestrates multi-persona panel reviews, lists design decision cards, observes post-release command journals (design-observe), and records design decisions and releases under specimens/. Before writing or changing markup with a component library, call specimen-brief once with every component the page uses; after writing it as a story file, call specimen-page-check to open it and learn what is wrong. Start other work with specimen-list, specimen-validate, and design-card-list; call decision-check before editing files, specimens, or tokens covered by a decision; use specimen-review to inspect unsettled changes (open items and decision cards belong to the person). Host-verified commands (decision-record, design-release, panel-calibrate) require a person to confirm through the configured HumanRelay; agents must not fabricate human confirmation. Any Specimen command not listed as a tool is still there: find it with afd-discover, read its options with afd-detail and run it with afd-call. Use this server with trusted local projects.';

/** Options for creating the Specimen MCP server or embeddable HTTP handler. */
export interface SpecimenMcpServerOptions extends BenchOptions {
	/**
	 * Confirmation enforcement (`spec/confirmations.md`).
	 * Always `'require-human'`: commands declaring `confirmPrompt` require accepted human
	 * confirmation, and host-verified commands (`decision-record`, `design-release`, `panel-calibrate`)
	 * require a configured `humanRelay` with MCP 2026-07-28 URL-mode elicitation.
	 */
	confirmations?: 'require-human';
	/**
	 * Host-verified confirmation relay for `decision-record`, `design-release`, and `panel-calibrate`.
	 * Without one, MCP and HTTP calls to host-verified commands fail closed with `CONFIRMATION_REQUIRED`.
	 *
	 * For a decision on design cards the relay's `call.input` also holds `decidedCards`, the cards as
	 * they read when the call was made, and `call.inputDigest` covers them. Show the person those
	 * records rather than reading the files again: they are what the answer is recorded for. The
	 * server's approval summary digests the input without those cards, so join the two by its
	 * `approvalId`, derived from the relay's `decisionId` (`spec/approvals.md`), not by digest.
	 */
	humanRelay?: HumanRelay;
	/**
	 * Tool strategy for MCP `tools/list` (`spec/tool-strategies.md`).
	 * Defaults to `'hybrid'` (meta-tools + up to 8 first-class Specimen tools).
	 */
	toolStrategy?: ToolStrategy;
	/** Custom first-class tools when `toolStrategy` is `'hybrid'` (at most 8). */
	firstClassTools?: string[];
	/** Transport mode for `createSpecimenMcpServer`. Defaults to `'stdio'`. */
	transport?: McpServerOptions['transport'];
	/** HTTP bind port when `transport` is `'http'`. */
	port?: number;
	/** HTTP bind host when `transport` is `'http'`. */
	host?: string;
	/** Additional `@lushly-dev/afd-server` options (`clock`, `devMode`, `confirmationKey`, `instances`, `taskStore`, etc.). */
	serverOptions?: Omit<
		McpHandlerOptions,
		| 'name'
		| 'version'
		| 'commands'
		| 'confirmations'
		| 'humanRelay'
		| 'toolStrategy'
		| 'firstClassTools'
		| 'port'
		| 'host'
	>;
}

export type SpecimenMcpHandlerOptions = Omit<SpecimenMcpServerOptions, 'transport'>;

export interface SpecimenMcpServer extends McpServer {
	/** Stop the MCP transport and dispose the underlying Specimen bench. */
	close(): Promise<void>;
}

export type SpecimenMcpHandler = McpHandler & {
	/** Dispose HTTP streams/tasks and close the underlying Specimen bench. */
	close(): Promise<void>;
};

/** The cards a `decision-record` call decides, or `undefined` when the call decides no card. */
function decidedCardIds(command: string, input: unknown): string[] | undefined {
	if (command !== 'decision-record' || typeof input !== 'object' || input === null) {
		return undefined;
	}
	const { card, cards } = input as { card?: unknown; cards?: unknown };
	const ids = cards ?? (card === undefined ? undefined : [card]);
	return Array.isArray(ids) ? ids.map(String) : undefined;
}

/** Why a person cannot be asked about a card that does not read, as the command would report it. */
function unreadableCardError(error: unknown): CommandError {
	const { code, message, suggestion, details } = error as Partial<CommandError>;
	if (typeof code === 'string' && typeof message === 'string' && typeof suggestion === 'string') {
		return { code, message, suggestion, ...(details ? { details } : {}) };
	}
	return {
		code: 'SPECIMEN_DECISION_RECORD_FAILED',
		message: 'A decision card could not be read, so no person was asked to decide it.',
		suggestion: 'Run design-card-list to find the card that does not read, then try again.',
	};
}

/** `call` with the cards it decides in its input, and their digests; `digests` only for cards. */
interface BoundCall {
	call: RelayCall;
	digests?: Record<string, string>;
}

/**
 * Put the cards a call decides, as they read now, into the input the relay binds. The relay refuses
 * a state whose `inputDigest` differs (`HumanRelay`), so an approval holds only for the cards as
 * they were when the person was asked, after a restart too, and the person's page can show them.
 */
async function bindDecidedCards(call: RelayCall, root: string): Promise<BoundCall> {
	const ids = decidedCardIds(call.command, call.input);
	if (!ids) return { call };
	const digests: Record<string, string> = {};
	const decidedCards: DesignCardRecord[] = [];
	for (const id of ids) {
		const card = await readCardRecord(root, id);
		digests[card.card] = computeCardDigest(card);
		decidedCards.push(card);
	}
	const input = { ...(call.input as Record<string, unknown>), decidedCards };
	return { call: { ...call, input, inputDigest: inputDigest(input) }, digests };
}

/**
 * Record a card decision only for the text the person was asked about. A card that changes while
 * the person decides is a new question; one that changes after the answer is `STALE_CARD`.
 */
function wrapSpecimenHumanRelay(relay: HumanRelay, root: string): HumanRelay {
	const resumed = new WeakMap<RelayCall, BoundCall>();
	return {
		begin: async (call) => {
			let bound: BoundCall;
			try {
				bound = await bindDecidedCards(call, root);
			} catch (error) {
				return { ok: false, error: unreadableCardError(error) };
			}
			return relay.begin(bound.call);
		},
		resume: async (state, call) => {
			let bound: BoundCall;
			try {
				bound = await bindDecidedCards(call, root);
			} catch {
				// The server begins again, and `begin` says which card does not read.
				return { kind: 'invalid' };
			}
			const outcome = await relay.resume(state, bound.call);
			if (outcome.kind === 'approved') resumed.set(call, bound);
			return outcome;
		},
		approvedContext: async (decisionId, call) => {
			const bound = resumed.get(call);
			const extra = relay.approvedContext
				? await relay.approvedContext(decisionId, bound?.call ?? call)
				: {};
			// A card decision with no digests gets an empty map, which matches no card.
			const cardDigests =
				bound?.digests ?? (decidedCardIds(call.command, call.input) ? {} : undefined);
			const confirmedByRaw =
				typeof extra['dev.afd.specimen/confirmedBy'] === 'string'
					? extra['dev.afd.specimen/confirmedBy']
					: typeof extra.confirmedBy === 'string'
						? extra.confirmedBy
						: undefined;
			return {
				...extra,
				[SPECIMEN_RELAY_CONTEXT_KEY]: markSpecimenRelayConfirmed({
					decisionId,
					command: call.command,
					inputDigest: call.inputDigest,
					...(cardDigests ? { cardDigests } : {}),
					...(confirmedByRaw ? { confirmedBy: confirmedByRaw } : {}),
					channel: 'mcp-relay',
				}),
			};
		},
	};
}

/** Resolve default hybrid first-class tools from the registered MCP-exposed commands (capped at 8). */
export function resolveDefaultSpecimenFirstClassTools(
	commands: readonly ZodCommandDefinition[]
): string[] {
	const exposed = new Set(
		commands.filter((command) => command.expose?.mcp === true).map((command) => command.name)
	);
	return PREFERRED_SPECIMEN_FIRST_CLASS_TOOLS.filter((name) => exposed.has(name)).slice(
		0,
		MAX_FIRST_CLASS_TOOLS
	);
}

async function prepareRuntime(options: SpecimenMcpServerOptions): Promise<{
	bench: SpecimenBench;
	handlerOptions: McpHandlerOptions;
	transport: McpServerOptions['transport'];
}> {
	const {
		confirmations = 'require-human',
		humanRelay,
		toolStrategy = 'hybrid',
		firstClassTools,
		transport = 'stdio',
		port,
		host,
		serverOptions,
		...benchOptions
	} = options;
	if (confirmations !== 'require-human') {
		throw new Error("createSpecimenMcpServer: confirmations must be 'require-human'");
	}
	const bench = await createSpecimenBench(benchOptions);
	try {
		const commands = [...createSpecimenCommands(bench)].filter(
			(command) => command.expose?.mcp === true
		);
		const resolvedFirstClass =
			toolStrategy === 'hybrid'
				? (firstClassTools ?? resolveDefaultSpecimenFirstClassTools(commands))
				: firstClassTools;
		const handlerOptions: McpHandlerOptions = {
			...serverOptions,
			name: 'specimen',
			version: '0.1.0',
			instructions: serverOptions?.instructions ?? SPECIMEN_MCP_INSTRUCTIONS,
			commands,
			confirmations: 'require-human',
			toolStrategy,
			...(resolvedFirstClass !== undefined ? { firstClassTools: resolvedFirstClass } : {}),
			...(humanRelay
				? { humanRelay: wrapSpecimenHumanRelay(humanRelay, benchOptions.root ?? process.cwd()) }
				: {}),
			...(port !== undefined ? { port } : {}),
			...(host !== undefined ? { host } : {}),
		};
		return { bench, handlerOptions, transport };
	} catch (error) {
		await bench.close().catch(() => {});
		throw error;
	}
}

/** Create the Specimen MCP server on `@lushly-dev/afd-server` (default: `stdio` + `hybrid` strategy). */
export async function createSpecimenMcpServer(
	options: SpecimenMcpServerOptions
): Promise<SpecimenMcpServer> {
	const { bench, handlerOptions, transport } = await prepareRuntime(options);
	let server: McpServer;
	try {
		server = createMcpServer({ ...handlerOptions, transport });
	} catch (error) {
		await bench.close().catch(() => {});
		throw error;
	}
	let closed: Promise<void> | undefined;
	const close = (): Promise<void> => {
		closed ??= (async () => {
			try {
				await server.stop();
			} finally {
				await bench.close();
			}
		})();
		return closed;
	};
	return {
		start: () => server.start(),
		stop: close,
		close,
		getUrl: () => server.getUrl(),
		getCommands: () => server.getCommands(),
		contextFields: server.contextFields,
		getTransport: () => server.getTransport(),
		execute: (name, input, context) => server.execute(name, input, context),
		executePipeline: (request, context) => server.executePipeline(request, context),
	};
}

/** Create an embeddable Node HTTP MCP handler for Specimen (supports MCP 2026-07-28 + `HumanRelay`). */
export async function createSpecimenMcpHandler(
	options: SpecimenMcpHandlerOptions
): Promise<SpecimenMcpHandler> {
	const { bench, handlerOptions } = await prepareRuntime(options);
	let handler: McpHandler;
	try {
		handler = createMcpHandler(handlerOptions);
	} catch (error) {
		await bench.close().catch(() => {});
		throw error;
	}
	let closed: Promise<void> | undefined;
	const close = (): Promise<void> => {
		closed ??= (async () => {
			handler.dispose();
			await bench.close();
		})();
		return closed;
	};
	const wrapped = Object.assign(
		(
			req: Parameters<McpHandler>[0],
			res: Parameters<McpHandler>[1],
			body?: Parameters<McpHandler>[2]
		) => handler(req, res, body),
		{
			dispose() {
				void close().catch((error: unknown) =>
					console.error('[specimen-mcp] Close failed:', error)
				);
			},
			close,
			admit: handler.admit.bind(handler),
			preDispatchCheck: handler.preDispatchCheck.bind(handler),
		}
	);
	return wrapped;
}
