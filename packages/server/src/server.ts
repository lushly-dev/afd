/**
 * @fileoverview MCP Server factory for AFD commands.
 *
 * This module provides the `createMcpServer` factory that wires together
 * execution, tool routing, and transport layers into a single MCP server.
 */

import { createServer, type Server as HttpServer, type IncomingMessage } from 'node:http';
import type { CommandContext, CommandError } from '@lushly-dev/afd-core';
import {
	type CommandMiddleware,
	executePipeline as executeCorePipeline,
	failure,
	isMcpExposed,
} from '@lushly-dev/afd-core';
import { validateOutputBudget } from '@lushly-dev/afd-core/commands';
import { callNotGranted } from '@lushly-dev/afd-core/internal/app-calls';
import { needsAdmission } from './approval-admission.js';
import { canonicalOrUndefined } from './approval-crypto.js';
import { approvalProcessState } from './approval-process-state.js';
import { upFrontApproval } from './approval-relay.js';
import {
	swapAtomicBatchTool,
	wrapEngineForAtomic,
	wrapRouterForAtomic,
} from './atomic-batch-node.js';
import { assertAuthMiddlewareRecognisesTokens } from './auth-middleware-check.js';
import { createContextCommands, getBootstrapCommands } from './bootstrap/registry.js';
import { assertValidCommandNames, assertValidFirstClassTools } from './command-names.js';
import { filterByContext, type GroupByFn } from './command-routing.js';
import {
	markIdempotencyStepActed,
	resolveDefaultTimeoutMs,
	withCommandDeadlines,
} from './command-timeout.js';
import { createConfirmationGate } from './confirmation-gate.js';
import { checkContextFields } from './context-fields.js';
import { createContextState, resolveContextState } from './context-scope.js';
import { createExecutionEngine, type ServerExecutionDeps } from './execution.js';
import { hostState, patchHostStateInPlace } from './host-state.js';
import { checkHttpHandlerOptions, createHttpHandler } from './http-handler.js';
import {
	createSessionStore,
	DEFAULT_MAX_SESSIONS,
	type SessionStoreOptions,
	sessionLimits,
	sessionStoreLimits,
} from './http-sessions.js';
import { createHumanRelayGate } from './human-relay.js';
import { createIdempotencyStep } from './idempotency-step.js';
import { InMemoryIdempotencyStore } from './idempotency-store.js';
import { checkInstanceState, warnInstancesOnce } from './instance-state.js';
import { isJournalMiddleware } from './journal.js';
import {
	checkAuthOptions,
	createAuthLayer,
	type PreDispatchCheck,
	type PreDispatchCheckOptions,
} from './mcp-auth.js';
import type { Credentials } from './mcp-auth-rules.js';
import {
	checkModernBodyLimit,
	createModernHttpLane,
	DEFAULT_TOOLS_LIST_TTL_MS,
	defaultInstructions,
	type ModernMcpDeps,
	resolveToolsListTtlMs,
	serveModernStdio,
	serverContractFor,
} from './mcp-modern.js';
import { assertToolMeta } from './meta-keys.js';
import {
	clearRelayEvidence,
	takeRelayDispatchAdmission,
	takeRelayValidatedInput,
	transferRelayState,
} from './relay-evidence.js';
import { ResourceSubscriptionHub } from './resource-subscriptions.js';
import {
	assertValidNotificationUri,
	normalizeSubscriptionConfig,
	type ResourceAudienceSelector,
	type ResourceUpdateOptions,
	validateAudienceDescriptor,
} from './resource-subscriptions-types.js';
import { createResourceService } from './resources.js';
import type { AnyZodCommandDefinition, ZodCommandDefinition } from './schema.js';
import { listedCommands, scopeViewOf } from './scope-view.js';
import { prepareServerCard } from './server-card.js';
import type {
	McpHandler,
	McpHandlerOptions,
	McpHandlerOptionsFor,
	McpServer,
	McpServerFor,
	McpServerOptions,
	McpServerOptionsFor,
} from './server-types.js';
import { isStdinPiped } from './server-types.js';
import { checkTaskInput } from './task-input.js';
import { assertValidTaskCommands, taskInputAllowed } from './tasks.js';
import { TaskRuntime } from './tasks-runtime.js';
import { createToolRouter } from './tool-router.js';
import { createToolsList } from './tools.js';
import { checkApprovedAtRun } from './up-front-steps.js';
import { resolveMaxValidationIssues, validateInputEnhanced } from './validation.js';

export type {
	CommandMiddleware,
	ContextConfig,
	CreateRequestContext,
	McpHandler,
	McpHandlerOptions,
	McpHandlerOptionsFor,
	McpServer,
	McpServerFor,
	McpServerOptions,
	McpServerOptionsFor,
	McpTransport,
	ToolStrategy,
} from './server-types.js';
// Re-export public types so existing imports from './server.js' still work
export { isStdinPiped, MAX_FIRST_CLASS_TOOLS } from './server-types.js';

// ═══════════════════════════════════════════════════════════════════════════════
// SERVER FACTORY
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * M6, "At execution": with a resolver, every command a call with credentials runs is decided again
 * on its validated input (defaults applied, pipeline references resolved), after the required
 * scopes. First in the remote engine's chain, so a missing scope reaches no other middleware.
 */
const executionScopes: CommandMiddleware = async (commandName, input, context, next) => {
	const view = scopeViewOf(context);
	const decision = view?.decideExecution(commandName, input);
	return view && decision && decision !== 'proceed'
		? failure(view.insufficientScope(decision.forbidden))
		: next();
};

/**
 * The wiring every lane of one server shares, stdio's included: engines, routers, the tools list
 * and the MCP lanes' dependencies. It builds nothing HTTP-only (#1746): that is
 * {@link createHttpRuntime}'s, which also calls `httpRouting` for the HTTP routes' engine and
 * router. Every option either one reads is checked here, so a server that would fail over HTTP
 * fails to build over stdio too.
 */
function createServerCore<TCommand extends AnyZodCommandDefinition>(
	options: McpHandlerOptionsFor<TCommand>
) {
	const {
		name,
		version,
		commands,
		port = 3100,
		host = 'localhost',
		devMode = false,
		middleware = [],
		onCommand,
		onError,
		toolStrategy = 'individual',
		contexts,
		bootstrap = false,
	} = options;
	// Checked first: a server that would serve every token's call as the local session's user does
	// not start (afd-auth's middleware without `isVerifiedCredentials` beside `auth`), nor one that
	// would depend on one process when told it has several (`instances`).
	assertAuthMiddlewareRecognisesTokens(options.auth !== undefined, options.middleware);
	const instanceState = checkInstanceState({
		name,
		instances: options.instances,
		confirmationKey: options.confirmationKey,
		confirmations: options.confirmations,
		hasHumanRelay: Boolean(options.humanRelay),
		middleware,
		// The default store, or one given explicitly, keeps keys in this process only (S13).
		perProcessIdempotency:
			options.idempotency !== undefined &&
			(options.idempotency.store === undefined ||
				options.idempotency.store instanceof InMemoryIdempotencyStore),
	});
	// A copy: the set must not change while the server runs.
	const firstClassTools = options.firstClassTools ? [...options.firstClassTools] : undefined;

	assertValidCommandNames(commands, { bootstrap, contexts: Boolean(contexts?.length) });
	// A command built by hand skips `defineCommand`'s check; registration refuses a bad key or budget
	// and snapshots the validated budget so later mutation of the input object cannot alter it.
	const validatedCommands = commands.map((command) => {
		assertToolMeta(command.name, command.toolMeta);
		if (
			command.idempotency !== undefined &&
			command.idempotency !== 'natural' &&
			command.idempotency !== 'keyed'
		) {
			throw new Error(
				`command "${command.name}": idempotency must be 'natural' or 'keyed' (spec/idempotency.md, D1)`
			);
		}
		return command.outputBudget !== undefined
			? { ...command, outputBudget: validateOutputBudget(command.outputBudget, command.name) }
			: command;
	});
	// Read once: registration and the task runtime must agree on whether this server asks a person
	// in a task, even when a host's store answers `keepsInput` through a getter.
	const allowTaskInput = taskInputAllowed(options.taskOptions, options.taskStore);
	assertValidTaskCommands(validatedCommands, { allowInput: allowTaskInput });
	// Resource entries and the skill catalog are checked now, so a bad one stops the server from
	// being built. Their results do not vary by context, so contexts leave the TTL alone.
	const resourcesTtlMs = options.toolsListTtlMs ?? DEFAULT_TOOLS_LIST_TTL_MS;
	const resources = createResourceService(options.resources, options.skills, resourcesTtlMs);
	if (
		options.resourceSubscriptions !== undefined &&
		resources?.provider?.subscriptions !== undefined
	) {
		throw new Error(
			'Specify resourceSubscriptions on server options or resources.subscriptions, not both'
		);
	}
	const subscriptionConfig = normalizeSubscriptionConfig(
		options.resourceSubscriptions ?? resources?.provider?.subscriptions,
		Boolean(resources?.hasProvider)
	);

	// stdio serves one client, so it uses this single state. HTTP callers each get a session
	// state (or none), bound to their command context by the HTTP handler.
	const contextState = contexts?.length ? createContextState() : undefined;
	const { clock } = options;
	if (options.authorize !== undefined) {
		if (typeof options.authorize !== 'function') {
			throw new TypeError('authorize must be a function');
		}
		if (!options.auth) {
			throw new Error(
				'authorize needs auth: without it HTTP requests carry no verified credentials'
			);
		}
	}
	if (options.maxSessionsPerOwner !== undefined) {
		if (!options.auth) {
			throw new Error(
				'maxSessionsPerOwner needs auth: without it every HTTP caller is one owner, whose quota is maxSessions'
			);
		}
		// Checked even without `contexts`, where no session is issued and the quota has no effect.
		sessionLimits(options.maxSessions, options.maxSessionsPerOwner);
	}
	// Only HTTP builds the session store, but its options are checked here, so stdio refuses them
	// too. Each of HTTP's own checks below runs where HTTP built what it checks, in the same order.
	if (contextState) sessionStoreLimits(sessionStoreOptions(options));

	const registeredCommands: (TCommand | ZodCommandDefinition)[] = [...validatedCommands];
	if (contextState && contexts) {
		for (const command of createContextCommands(contexts, contextState)) {
			if (registeredCommands.some((existing) => existing.name === command.name)) {
				throw new Error(`Reserved context command name: ${command.name}`);
			}
			registeredCommands.push(command);
		}
	}
	const { isCommandListed } = options;
	if (isCommandListed !== undefined && typeof isCommandListed !== 'function') {
		throw new Error('isCommandListed must be a function');
	}
	const defaultActor = options.actor ?? { kind: 'agent' as const };
	// Meta-tools run before the execution engine supplies the server's default actor.
	const listCommands = (items: AnyZodCommandDefinition[], context?: CommandContext) =>
		listedCommands(
			items,
			isCommandListed && !context?.actor ? { ...context, actor: defaultActor } : context,
			isCommandListed
		);
	const contextFields = checkContextFields(options.contextFields);
	if (bootstrap) {
		// afd-help/afd-docs/afd-schema describe what a remote agent can see and call:
		// MCP-exposed commands in the active context (built-ins included).
		// The caller's context state: the HTTP session's, or the single stdio state.
		// With MCP authorization's filtered listings, only what the caller is shown (M6).
		const listing = (context?: CommandContext) => {
			const listed = listCommands(remoteCommands, context);
			return {
				commands: filterByContext(listed, resolveContextState(context, contextState)?.getActive()),
				firstClassTools: firstClassTools?.filter((name) => listed.some((cmd) => cmd.name === name)),
			};
		};
		const describe = (context?: CommandContext) => listing(context).commands;
		registeredCommands.push(
			...getBootstrapCommands(describe, {
				toolSurface: { toolStrategy, firstClassTools, contextFields, listing },
			})
		);
	}
	assertValidFirstClassTools({ toolStrategy, firstClassTools, commands: registeredCommands });
	const commandMap = new Map<string, TCommand | ZodCommandDefinition>();
	for (const cmd of registeredCommands) {
		commandMap.set(cmd.name, cmd);
	}

	// Routing and listing name a command; the host's function is given the one registered as that.
	const { groupByFn: hostGroupByFn } = options;
	const groupByFn: GroupByFn | undefined =
		hostGroupByFn &&
		(({ name }) => {
			const registered = commandMap.get(name);
			return registered && hostGroupByFn(registered);
		});

	const defaultTimeoutMs = resolveDefaultTimeoutMs(options.defaultTimeoutMs);
	const maxValidationIssues = resolveMaxValidationIssues(options.maxValidationIssues);
	if (
		options.maxBatchSize !== undefined &&
		(!Number.isSafeInteger(options.maxBatchSize) || options.maxBatchSize <= 0)
	) {
		throw new RangeError('maxBatchSize must be a positive integer');
	}
	if (
		options.maxBatchParallelism !== undefined &&
		(!Number.isSafeInteger(options.maxBatchParallelism) || options.maxBatchParallelism <= 0)
	) {
		throw new RangeError('maxBatchParallelism must be a positive integer');
	}
	const { maxBatchSize, maxBatchParallelism } = options;

	const contextDefaults = { clock: options.clock, random: options.random };
	// The idempotency step, one for every engine of this server, so a key reserved on one lane is
	// held on all of them (spec/idempotency.md, S1 to S13). S8 is checked against the default
	// deadline, so a server that would let a key become new while its first call runs is refused.
	const idempotency =
		options.idempotency === undefined
			? undefined
			: createIdempotencyStep(options.idempotency, {
					clock: options.clock,
					defaultTimeoutMs,
					// Verified credentials under MCP authorization, else `createContext`'s.
					credentialsOf: (context) => scopeViewOf(context)?.credentials ?? context.credentials,
				});
	/**
	 * Whether the server tells apart the HTTP caller with `credentials` (S3), as for MCP Tasks:
	 * it verifies tokens and the request carries one, or the host declared that `createContext`
	 * identifies every caller.
	 */
	const identifiesHttpCaller = (credentials: unknown): boolean =>
		(Boolean(options.auth) && credentials !== undefined && credentials !== null) ||
		(Boolean(options.createContext) &&
			(idempotency?.options.callersIdentifiedByHook === true ||
				options.taskOptions?.callersIdentifiedByHook === true));
	const stepDeps = idempotency
		? { idempotency, defaultTimeoutMs, onReserved: markIdempotencyStepActed }
		: {};
	const admission = middleware.length > 0;
	const commandMiddleware = withCommandDeadlines(middleware, defaultTimeoutMs);
	// Whether the caller is shown a command under MCP authorization (M6): a refusal names it only
	// then. Read here, from the request's scope view, so the engine never loads `scope-view`.
	const isShown = (name: string, context: CommandContext | undefined) =>
		scopeViewOf(context)?.shown(name) ?? true;
	const relayHooks = {
		transfer: transferRelayState,
		async takeDispatch(context: CommandContext, commandName: string, data: unknown) {
			const relayAdmission = takeRelayDispatchAdmission(context, commandName, data);
			const relayMismatchError = (): CommandError => ({
				code: 'CONFIRMATION_REQUIRED',
				message: `'${commandName}' needs a person's confirmation through the host`,
				suggestion:
					'Do not retry: this call is not the one the person confirmed. Move middleware that retries or changes input before confirmation.',
				retryable: false,
				details: { commands: [commandName], reason: 'admission-mismatch' },
				// The operator fixes the middleware order (`spec/recovery.md`, "Engine errors").
				recovery: { kind: 'external' as const },
			});
			if (relayAdmission === 'mismatch') {
				return relayMismatchError();
			}
			// Atomic `handler-started` barrier for MCP tasks (`spec/tasks.md`): cleared in place so
			// nested in-process calls never trigger it again.
			const hs = hostState(context);
			const beforeTaskHandler = hs.beforeTaskHandler;
			if (beforeTaskHandler) {
				const hadApprovalAdmission = needsAdmission(context);
				const snap = hs.taskInputSnapshot;
				const beforeCanonical =
					relayAdmission === 'admitted' || hadApprovalAdmission || snap !== undefined
						? canonicalOrUndefined(data)
						: undefined;
				patchHostStateInPlace(context, {
					beforeTaskHandler: undefined,
					taskInputSnapshot: undefined,
				});
				if (!(await beforeTaskHandler())) {
					return {
						code: 'COMMAND_CANCELLED',
						message: `${commandName} was cancelled before it started`,
						suggestion: 'Start the task again if the work is still needed.',
						retryable: false,
					};
				}
				// Final synchronous verification after the store await so input mutated while
				// `handler-started` was in flight can never reach the handler.
				if (beforeCanonical !== undefined && canonicalOrUndefined(data) !== beforeCanonical) {
					if (relayAdmission === 'admitted') return relayMismatchError();
					if (hadApprovalAdmission) {
						return {
							code: 'APPROVAL_UNAVAILABLE',
							message: `${commandName} needs a person's approval, and this server cannot ask for it`,
							suggestion:
								'Do not retry: this call is not the one approved. The operator moves middleware that retries or changes input before the approval middleware.',
							retryable: false,
							recovery: { kind: 'external' as const },
							details: { reason: 'admission-mismatch' },
						};
					}
					return relayMismatchError();
				}
			}
			return undefined;
		},
		clear: clearRelayEvidence,
	};
	const engineDeps: ServerExecutionDeps = {
		commandMap,
		middleware: commandMiddleware,
		admission,
		metaTools: false,
		isShown,
		devMode,
		onCommand,
		onError,
		contextDefaults,
		contextFields,
		maxBatchSize,
		maxBatchParallelism,
		maxValidationIssues,
		relay: relayHooks,
		...stepDeps,
	};
	// The in-process lane (`server.execute`): it reaches commands without the router, so its
	// refusals never name a meta-tool (`spec/recovery.md`, "Engine errors").
	const engine = wrapEngineForAtomic(createExecutionEngine(engineDeps), { deps: engineDeps });

	const remoteCommands = registeredCommands.filter((command) => isMcpExposed(command));
	// Checked here, so a bad `auth` option fails a stdio server too; the layer is built for HTTP.
	// Tool metadata names each command's scopes with the configured qualifier (M6).
	const scopeQualifier = options.auth
		? checkAuthOptions(options.auth, remoteCommands).resource.scopeQualifier
		: undefined;
	const remoteCommandMap = new Map(remoteCommands.map((command) => [command.name, command]));
	const serverValidated: NonNullable<ServerExecutionDeps['validated']> = async (
		commandName,
		input,
		context
	) => {
		// A host-verified call already validated its input before calling `HumanRelay`, so
		// it runs on that exact validated object even when a schema default is non-deterministic.
		const prevalidated = takeRelayValidatedInput(context, commandName);
		if (prevalidated) return { success: true, data: prevalidated.data, errors: [] };
		const command = remoteCommandMap.get(commandName);
		const approved = command && (await upFrontApproval(context)?.validated(commandName, input));
		if (!approved) return undefined;
		const checked = validateInputEnhanced(command.inputSchema, input, maxValidationIssues);
		if (!checked.success) return checked;
		const ran = checkApprovedAtRun(command, approved.input, maxValidationIssues);
		return ran.success ? { ...checked, data: approved.input } : ran;
	};
	const checkExecutionScope = options.auth
		? (commandName: string, input: unknown, context: CommandContext) => {
				const view = scopeViewOf(context);
				const decision = view?.decideCommands([{ command: commandName, input }]);
				return view && decision && decision !== 'proceed'
					? view.insufficientScope(decision.forbidden)
					: undefined;
			}
		: undefined;
	const remoteDeps: ServerExecutionDeps = {
		commandMap: remoteCommandMap,
		// MCP authorization (spec/authorization.md, M6): a resolver decides every command again at
		// execution, on its validated input, before any other middleware or the handler; and a
		// command hidden from the caller is looked up as a name that does not exist.
		middleware: options.auth ? [executionScopes, ...commandMiddleware] : commandMiddleware,
		admission,
		isShown,
		...(options.auth && {
			hidden: (commandName: string, context: CommandContext) =>
				!(scopeViewOf(context)?.known(commandName) ?? true),
		}),
		...((options.auth || isCommandListed) && {
			shown: listCommands,
		}),
		// A step of an afd-batch or afd-pipe approved up front runs on the input validated then
		// (#1414): what the human was shown, not what a second validation gives (a default that
		// is random or reads the clock differs). The step is still validated when it runs, as sent
		// and on the approved value itself (#1511), since a schema may check state an earlier
		// step changed; only the value is kept.
		validated: serverValidated,
		devMode,
		onCommand,
		onError,
		contextState,
		contextDefaults: { ...contextDefaults, actor: options.actor ?? { kind: 'agent' } },
		contextFields,
		maxBatchSize,
		maxBatchParallelism,
		maxValidationIssues,
		relay: relayHooks,
		...stepDeps,
	};
	// The MCP lanes: the router serves the meta-tools there, so a refusal may name them.
	const remoteEngine = wrapEngineForAtomic(createExecutionEngine(remoteDeps), {
		deps: remoteDeps,
		checkExecutionScope,
	});
	const exposedCommandNames = new Set(remoteCommands.map((c) => c.name));
	const confirmations = createConfirmationGate(options.confirmations ?? 'off', remoteCommands);
	const humanRelay = createHumanRelayGate({
		relay: options.humanRelay,
		commands: remoteCommands,
		actor: defaultActor,
		devMode,
		contextFields,
		clock,
		maxValidationIssues,
		onError,
	});
	const routeToolCall = wrapRouterForAtomic(
		createToolRouter({
			executeCommand: remoteEngine.executeCommand,
			executeBatch: remoteEngine.executeBatch,
			executePipeline: remoteEngine.executePipeline,
			commands: remoteCommands,
			toolStrategy,
			groupByFn,
			devMode,
			allCommands: remoteCommands,
			listCommands,
			exposedCommandNames,
			contextState,
			confirmations,
			humanRelay,
			idempotency,
			maxBatchSize,
			maxBatchParallelism,
			...(scopeQualifier !== undefined && { scopeQualifier }),
		}),
		{ commands: remoteCommands, confirmations, humanRelay, contextState }
	);
	/**
	 * What only the HTTP `/rpc`, `/batch` and `/stream` routes use, built when HTTP is served: an
	 * engine whose refusals name no meta-tool, since those routes serve none, and only `afd-help`
	 * when it is registered and callable (`spec/recovery.md`, "Engine errors"); the same router
	 * stages on it; and the mutations GET streaming refuses.
	 */
	const httpRouting = () => {
		const httpDeps: ServerExecutionDeps = { ...remoteDeps, metaTools: false };
		const httpEngine = wrapEngineForAtomic(createExecutionEngine(httpDeps), {
			deps: httpDeps,
			checkExecutionScope,
		});
		const restRouter = wrapRouterForAtomic(
			createToolRouter({
				executeCommand: httpEngine.executeCommand,
				executeBatch: httpEngine.executeBatch,
				executePipeline: httpEngine.executePipeline,
				commands: remoteCommands,
				toolStrategy,
				groupByFn,
				devMode,
				allCommands: remoteCommands,
				listCommands,
				exposedCommandNames,
				contextState,
				confirmations,
				humanRelay,
				idempotency,
				maxBatchSize,
				maxBatchParallelism,
				metaTools: false,
			}),
			{ commands: remoteCommands, confirmations, humanRelay, contextState }
		);
		const mutationNames = new Set(
			remoteCommands.filter((command) => command.mutation === true).map((command) => command.name)
		);
		return { httpEngine, restRouter, mutationNames };
	};

	// Built once per command and group, and whole for each context when no scope view narrows it.
	const toolsList = createToolsList({
		commands: remoteCommands,
		toolStrategy,
		groupByFn,
		options: {
			outputSchema: options.advertiseOutputSchema,
			confirmations: confirmations.mode,
			firstClassTools,
			...(scopeQualifier !== undefined && { scopeQualifier }),
		},
		contexts: contexts?.map((context) => context.name),
	});
	const boundGetToolsList = (context: CommandContext = {}) =>
		swapAtomicBatchTool(
			toolsList(
				listCommands(remoteCommands, context),
				resolveContextState(context, contextState)?.getActive()
			)
		);

	const listedApprovalCommands = new Set<string>();
	for (const mw of middleware) {
		for (const cmdName of approvalProcessState(mw)?.listedGatedCommands ?? []) {
			listedApprovalCommands.add(cmdName);
		}
	}
	assertValidTaskCommands(validatedCommands, {
		allowInput: allowTaskInput,
		listedApprovalCommands,
	});
	const taskRuntime = new TaskRuntime({
		commands: remoteCommands,
		executeCommand: remoteEngine.executeCommand,
		// A task's input, judged as its call's is before the task is recorded (`spec/tasks.md`).
		validateCommand: (name, command, input, context) =>
			checkTaskInput(
				{ validated: serverValidated, maxValidationIssues, devMode, onError },
				name,
				command,
				input,
				context
			),
		store: options.taskStore,
		options: { ...options.taskOptions, allowInput: allowTaskInput },
		clock,
		hasAuth: Boolean(options.auth),
		hasContextHook: Boolean(options.createContext),
		actor: options.actor ?? { kind: 'agent' },
		confirmations: confirmations.mode,
		humanRelay: options.humanRelay,
		humanRelayGate: humanRelay,
		approver: options.approver,
		contextFields,
		listedApprovalCommands,
		devMode,
		onError,
	});
	// SC2: an invalid card fails construction, on every transport, before anything is served or
	// the subscription hub below starts listening on a shared bus.
	const serverCard = options.serverCard
		? prepareServerCard(options.serverCard, version)
		: undefined;
	const resourceSubscriptions =
		subscriptionConfig && resources?.provider
			? new ResourceSubscriptionHub({
					serverInfo: { name, version },
					config: subscriptionConfig,
					provider: resources.provider,
					contextFields,
					authConfigured: Boolean(options.auth),
					authorize: options.authorize,
					actor: options.actor ?? { kind: 'agent' },
					clock,
					devMode,
					onError,
				})
			: undefined;
	const notifyResourceUpdated = (uri: string, updateOptions?: ResourceUpdateOptions): void => {
		if (resourceSubscriptions) {
			resourceSubscriptions.notifyResourceUpdated(uri, updateOptions);
			return;
		}
		assertValidNotificationUri(uri);
		if (updateOptions?.audience !== undefined && typeof updateOptions.audience !== 'function') {
			validateAudienceDescriptor(updateOptions.audience);
		}
	};
	const revokeResourceSubscriptions = (selector: ResourceAudienceSelector): void => {
		if (resourceSubscriptions) {
			resourceSubscriptions.revokeResourceSubscriptions(selector);
			return;
		}
		if (typeof selector !== 'function') {
			validateAudienceDescriptor(selector);
		}
	};
	const modernDeps: ModernMcpDeps = {
		name,
		version,
		instructions:
			options.instructions ?? defaultInstructions({ name, toolStrategy, contexts, bootstrap }),
		getToolsList: boundGetToolsList,
		hostFiltersTools: Boolean(isCommandListed),
		routeToolCall,
		contexts,
		contextFields,
		toolsListTtlMs: options.toolsListTtlMs,
		toolStrategy,
		confirmationKey: instanceState.confirmationKey,
		actor: options.actor ?? { kind: 'agent' },
		approver: options.approver,
		identifiesHttpCaller,
		resources,
		resourcesTtlMs,
		authorize: options.authorize,
		resourceSubscriptions,
		tasks: taskRuntime,
		authConfigured: Boolean(options.auth),
		hasApprovals: middleware.some((mw) => approvalProcessState(mw) !== undefined),
		hasConfirmations: confirmations.mode !== 'off' || Boolean(options.humanRelay),
		hasIdempotency: idempotency !== undefined,
		hasJournal: middleware.some((mw) => isJournalMiddleware(mw)),
		hasServerCard: serverCard !== undefined,
		devMode,
		onError,
	};
	// The `/mcp` lane's options, then the handler's (its SSE hub's among them), as HTTP builds
	// them: a stdio server builds neither, yet refuses what an HTTP one would. Stdio reads the TTL.
	resolveToolsListTtlMs(modernDeps);
	checkModernBodyLimit(options.maxBodyBytes ?? 1024 * 1024);
	checkHttpHandlerOptions({
		allowedOrigins: options.allowedOrigins,
		maxBodyBytes: options.maxBodyBytes,
		maxSseConnections: options.maxSseConnections,
	});

	return {
		engine,
		identifiesHttpCaller,
		contextFields,
		routeToolCall,
		httpRouting,
		taskRuntime,
		resourceSubscriptions,
		notifyResourceUpdated,
		revokeResourceSubscriptions,
		getToolsList: boundGetToolsList,
		modernDeps,
		contextState,
		remoteCommands,
		serverCard,
		groupByFn,
		httpWarning: instanceState.httpWarning,
		url: `http://${host}:${port}`,
	};
}

/** The options the HTTP runtime reads: what depends on the commands' type comes from the core. */
type HttpRuntimeOptions = Omit<McpHandlerOptions, 'commands' | 'groupByFn' | 'taskStore'>;

type ServerCore = ReturnType<typeof createServerCore>;

/** The HTTP session store's options: sessions exist only with `contexts`. */
function sessionStoreOptions(options: HttpRuntimeOptions): SessionStoreOptions {
	const { clock } = options;
	return {
		maxSessions: options.maxSessions,
		// Without `auth` every caller is one owner, so its quota is the whole store.
		maxSessionsPerOwner: options.auth
			? options.maxSessionsPerOwner
			: (options.maxSessions ?? DEFAULT_MAX_SESSIONS),
		idleTimeoutMs: options.sessionIdleTimeoutMs,
		...(clock ? { now: () => clock.now() } : {}),
	};
}

/**
 * What only HTTP serves, on a server's {@link createServerCore}: the session store, the
 * authorization layer, the `/mcp` lane, and the handler with its SSE hub.
 */
function createHttpRuntime(core: ServerCore, options: HttpRuntimeOptions) {
	const {
		name,
		version,
		port = 3100,
		host = 'localhost',
		devMode = false,
		cors = false,
		onError,
		toolStrategy = 'individual',
		maxBatchSize,
		maxBatchParallelism,
		clock,
	} = options;
	const sessions = core.contextState ? createSessionStore(sessionStoreOptions(options)) : undefined;
	const maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;
	const auth = options.auth
		? createAuthLayer(options.auth, {
				maxBodyBytes,
				clock,
				commands: core.remoteCommands,
				toolStrategy,
				groupByFn: core.groupByFn,
			})
		: undefined;
	const modern = createModernHttpLane({
		...core.modernDeps,
		createContext: options.createContext,
		maxBodyBytes,
		auth,
	});

	const { httpEngine, restRouter, mutationNames } = core.httpRouting();
	const { handler, dispose } = createHttpHandler({
		name,
		version,
		host,
		port,
		cors,
		devMode,
		serverCard: core.serverCard,
		allowedHosts: options.allowedHosts,
		allowedOrigins: options.allowedOrigins,
		maxBodyBytes: options.maxBodyBytes,
		maxSseConnections: options.maxSseConnections,
		getToolsList: core.getToolsList,
		hostFiltersTools: core.modernDeps.hostFiltersTools,
		routeToolCall: core.routeToolCall,
		approver: options.approver,
		identifiesHttpCaller: core.identifiesHttpCaller,
		actor: options.actor ?? { kind: 'agent' },
		restRouter,
		executeStream: httpEngine.executeStream,
		isMutation: (commandName) => mutationNames.has(commandName),
		sessions,
		contextNames: core.modernDeps.contexts?.map((context) => context.name),
		createContext: options.createContext,
		contextFields: core.contextFields,
		onError,
		modern,
		auth,
		tasks: core.taskRuntime,
		contract: serverContractFor(core.modernDeps, true, undefined, 'legacy'),
		maxBatchSize,
		maxBatchParallelism,
	});
	return { handler, dispose, auth };
}

/**
 * The wiring every lane of one server shares, with its HTTP runtime built: engines, routers,
 * admission, the HTTP handler and the stdio lane's dependencies. Exported for tests that drive
 * several lanes of one server; not part of the package's entry points.
 */
export function createSharedHttpRuntime<TCommand extends AnyZodCommandDefinition>(
	options: McpHandlerOptionsFor<TCommand>
) {
	const core = createServerCore(options);
	const http = createHttpRuntime(core, options);
	return {
		engine: core.engine,
		contextFields: core.contextFields,
		routeToolCall: core.routeToolCall,
		getToolsList: core.getToolsList,
		handler: http.handler,
		dispose: () => {
			core.resourceSubscriptions?.dispose();
			core.taskRuntime.dispose();
			http.dispose();
		},
		notifyResourceUpdated: core.notifyResourceUpdated,
		revokeResourceSubscriptions: core.revokeResourceSubscriptions,
		modernDeps: core.modernDeps,
		contextState: core.contextState,
		auth: http.auth,
		httpWarning: core.httpWarning,
		url: core.url,
	};
}

/**
 * Create an embeddable Node HTTP handler for MCP endpoints.
 *
 * Unlike `createMcpServer()`, this does not create or start an HTTP server.
 * The caller owns the server lifecycle and can attach the returned handler to
 * any Node HTTP host that accepts `(req, res) => Promise<void>`.
 */
export function createMcpHandler(options: McpHandlerOptions): McpHandler {
	return createMcpHandlerFor(options);
}

/**
 * {@link createMcpHandler} for Zod Mini commands, alone or beside classic ones. It has its own name
 * because an overload would leave an unannotated `(options) => …` typed `typeof createMcpHandler`
 * without a parameter type.
 */
export function createMcpHandlerFor<TCommand extends AnyZodCommandDefinition>(
	options: McpHandlerOptionsFor<TCommand>
): McpHandler {
	const runtime = createSharedHttpRuntime(options);
	const { auth } = runtime;
	warnInstancesOnce(runtime.httpWarning);
	const needsAuth = (what: string) =>
		new Error(`[AFD] handler.${what} needs the auth option: this handler has no authorization`);
	return Object.assign(runtime.handler, {
		dispose: runtime.dispose,
		admit(req: IncomingMessage, credentials: Credentials): void {
			if (!auth) throw needsAuth('admit');
			auth.hostAdmit(req, credentials);
		},
		preDispatchCheck(checkOptions?: PreDispatchCheckOptions): PreDispatchCheck {
			if (!auth) throw needsAuth('preDispatchCheck');
			return auth.preDispatchCheck(checkOptions);
		},
		notifyResourceUpdated: runtime.notifyResourceUpdated,
		revokeResourceSubscriptions: runtime.revokeResourceSubscriptions,
	});
}

/**
 * Create an MCP server from Zod-defined commands.
 *
 * @example
 * ```typescript
 * import { createMcpServer, defineCommand } from '@lushly-dev/afd-server';
 *
 * const server = createMcpServer({
 *   name: 'my-app',
 *   version: '1.0.0',
 *   commands: [createTodo, listTodos, deleteTodo],
 * });
 *
 * await server.start();
 * console.log(`Server running at ${server.getUrl()}`);
 * ```
 */
export function createMcpServer(options: McpServerOptions): McpServer {
	return createMcpServerFor(options);
}

/**
 * {@link createMcpServer} for Zod Mini commands, alone or beside classic ones: it infers the
 * commands given. A separate name for the reason {@link createMcpHandlerFor} has one.
 */
export function createMcpServerFor<TCommand extends AnyZodCommandDefinition>(
	options: McpServerOptionsFor<TCommand>
): McpServerFor<TCommand> {
	const {
		name,
		version,
		commands,
		port = 3100,
		host = 'localhost',
		devMode = false,
		cors = false,
		transport = 'auto',
		middleware = [],
		onCommand,
		onError,
		toolStrategy = 'individual',
		groupByFn,
		contexts,
	} = options;

	// ── Transport resolution ────────────────────────────────────────────────

	// Removed in 2.0. Fail loudly: silently ignoring it would switch `stdio: false` servers to
	// auto-detection, which picks stdio whenever stdin is piped.
	if ('stdio' in options) {
		throw new Error(
			'createMcpServer: the stdio option was removed in 2.0. Use transport: "stdio", "http" or "auto" instead.'
		);
	}

	function resolveTransport(): 'stdio' | 'http' {
		if (transport === 'auto') {
			return isStdinPiped() ? 'stdio' : 'http';
		}
		return transport as 'stdio' | 'http';
	}

	const resolvedTransport = resolveTransport();
	const useStdio = resolvedTransport === 'stdio';
	const useHttp = resolvedTransport === 'http';
	const autoDetected = transport === 'auto';

	// ── Shared execution/runtime wiring ─────────────────────────────────────

	const runtimeOptions: McpHandlerOptionsFor<TCommand> = {
		...options,
		name,
		version,
		commands,
		port,
		host,
		devMode,
		cors,
		middleware,
		onCommand,
		onError,
		toolStrategy,
		groupByFn,
		contexts,
	};
	const core = createServerCore(runtimeOptions);
	// Only HTTP builds the HTTP runtime: stdio serves no session, SSE stream or token (#1746).
	const http = useHttp ? createHttpRuntime(core, runtimeOptions) : undefined;
	const dispose = () => {
		core.resourceSubscriptions?.dispose();
		core.taskRuntime.dispose();
		http?.dispose();
	};

	// ── Server state ────────────────────────────────────────────────────────

	let httpServer: HttpServer | null = null;
	let stdioHandle: { close(): Promise<void> } | null = null;
	let isRunning = false;

	// ── Public API ──────────────────────────────────────────────────────────

	return {
		async start() {
			if (isRunning) return;

			// Stdio via the MCP SDK v2: dual-era (2026-07-28 per-request _meta, or initialize).
			if (useStdio) {
				stdioHandle = serveModernStdio(core.modernDeps, core.contextState);
				isRunning = true;
				// stdout carries MCP frames, so the notice goes to stderr.
				console.error(
					autoDetected
						? `[${name}] MCP transport: stdio (auto-detected because stdin is not a TTY; set transport: 'http' to serve HTTP)`
						: `[${name}] MCP transport: stdio`
				);

				if (!useHttp) return;
			}

			// HTTP transport
			if (http) {
				httpServer = createServer(http.handler);

				await new Promise<void>((resolve, reject) => {
					httpServer?.on('error', reject);
					httpServer?.listen(port, host, () => {
						isRunning = true;
						resolve();
					});
				});
				console.error(
					`[${name}] MCP transport: http at ${core.url}${autoDetected ? ' (auto-detected because stdin is a TTY)' : ''}`
				);
				warnInstancesOnce(core.httpWarning);
			}
		},

		async stop() {
			if (!isRunning) return;

			if (stdioHandle) {
				dispose();
				await stdioHandle.close();
				stdioHandle = null;
			}

			if (httpServer) {
				dispose();
				httpServer.closeAllConnections();
				await new Promise<void>((resolve, reject) => {
					httpServer?.close((err) => {
						if (err) reject(err);
						else resolve();
					});
				});
				httpServer = null;
			}

			isRunning = false;
		},

		getUrl() {
			return useHttp ? core.url : 'stdio://';
		},

		contextFields: core.contextFields,

		getCommands() {
			return commands;
		},

		getTransport(): 'stdio' | 'http' {
			return resolvedTransport;
		},

		// An app's call needs a grant check this server does not have (`createAppCallRegistry`).
		execute: (name, input, context) =>
			context?.interface === 'apps'
				? Promise.resolve(failure(callNotGranted()))
				: core.engine.executeCommand(name, input, context),
		executePipeline: (request, context) =>
			context?.interface === 'apps'
				? executeCorePipeline(request, async () => failure(callNotGranted()))
				: core.engine.executePipeline(request, context),
		notifyResourceUpdated: core.notifyResourceUpdated,
		revokeResourceSubscriptions: core.revokeResourceSubscriptions,
	};
}
