/**
 * @fileoverview Automations (phase 7 specification, 13.2 and 13.4; D217, D231; step 16): the four `automation-*`
 * commands, the publish that writes a succeeded call's events and wakes the executor, the runs `run-list` and `run-get`
 * read, and the server's half on the hosted lane: `app-event-append`, `automation-claim`, `automation-settle` and the
 * records' writes and reads, which `late/trust-wiring.ts` puts in place of the browser's names on the server's kernel.
 *
 * Its own chunk, loaded with `late/`, so first paint pays for none of it; the executor is `automation-executor.ts`,
 * loaded when the person holds an automation.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { JsonSchema, ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { NotificationV1, RunV1, ScopeV1 } from '@lushly-dev/loam-sdk';
import type { DataAdapter } from '@lushly-dev/local-db';
import type { AppsRuntime } from '../apps-runtime.js';
import { type LoamKernelErrorCode, PAGE_DECIDED } from '../errors.js';
import type { AccessActorV1 } from '../scope/access.js';
import type { DocumentKit } from '../scope/command-kit.js';
import {
	AUTOMATION_LIMITS,
	type AutomationClaimInputV1,
	type AutomationMappingV1,
	type AutomationSettleInputV1,
	type AutomationV1,
	type AutomationWriteV1,
	automationTaint,
	projectAutomationRun,
} from './records.js';
import { type AutomationClaimRoundV1, AutomationRefusal, createAutomationStore } from './store.js';

/** The hosted wiring, as the builder's team commands read it (phase 6's `HostedParts`). */
export interface AutomationTransportV1 {
	servesPhase4(): boolean;
	send(name: string, input: unknown, context: CommandContext): Promise<CommandResult>;
}

/** What an append carries (`app-events.ts`' `AppEventAppendV1`), written here so this chunk imports none of that one. */
export interface AutomationAppendV1 {
	traceId: string;
	workspace: string;
	person: string;
	scope: ScopeV1;
	instance: string;
	app: string;
	source: 'deployment' | 'host' | 'artifact';
	artifact?: string;
	version?: number;
	cause?: string;
	events: ReadonlyArray<{
		eventId: string;
		event: string;
		payload: Record<string, unknown>;
		at: number;
	}>;
}

export interface AutomationDeps {
	store: DataAdapter;
	workspace: string;
	kit: DocumentKit;
	apps(): AppsRuntime;
	/** The installed copy's artifact by instance (the builder's), so an artifact's trigger and action are known. */
	artifactOf(instance: string): string | undefined;
	/** The hosted wiring, once `late/` has built it; undefined off the hosted lane. */
	trust(): AutomationTransportV1 | undefined;
	/** A person's or an owner's command, never an action (13.2). */
	humanOnly(name: string): boolean;
	/** Whether the call's actor may enter `scope` (`decideAccess`). */
	allows(actor: AccessActorV1, scope: ScopeV1): boolean;
	/** The person the shell is for, whose automations its executor runs; undefined on the server and signed out. */
	person(): string | undefined;
	now(): number;
	replaying(): boolean;
	recordedResult?(traceId: string | undefined): CommandResult | undefined;
	/** The executor's call of an action, on the agent interface, as `automation:<id>` for the owner (13.2's 2). */
	run(
		name: string,
		input: unknown,
		actor: { kind: 'agent'; id: string; onBehalfOf: string },
		scope: ScopeV1
	): Promise<CommandResult>;
	/** A run's code as phase 5's runs keep a call's, so an app's own words never reach a run record. */
	sanitizeCode(command: string, code: string | undefined): string | undefined;
	/** The shell's notice to the owner (phase 4's 10.1): an automation turned off after failing. */
	notice?(
		person: string,
		fields: Pick<NotificationV1, 'title' | 'tone' | 'action'>
	): Promise<unknown>;
	/** Whether the kernel was disposed: its executor stops at its next wake. */
	disposed?(): boolean;
}

const EXPOSE = Object.freeze({ palette: true, agent: true, mcp: false, cli: false });
/** The server's internal operations: the transport's palette call alone, refused to agents, apps and MCP (13.2). */
const INTERNAL = Object.freeze({ palette: true, agent: false, mcp: false, cli: false });
/** As Zod Mini writes `mappingInput`; its 32-key limit is `AUTOMATION_MAPPING_INVALID`'s, checked by the handler. */
const MAPPING_JSON = {
	type: 'object',
	propertyNames: { type: 'string', minLength: 1, maxLength: 256 },
	additionalProperties: {
		anyOf: [
			{
				type: 'object',
				properties: { event: { type: 'string', maxLength: 256 } },
				required: ['event'],
				additionalProperties: false,
			},
			{
				type: 'object',
				properties: { value: {} },
				required: ['value'],
				additionalProperties: false,
			},
		],
	},
} as unknown as JsonSchema;
const EMPTY_JSON = { type: 'object', properties: {}, additionalProperties: false } as JsonSchema;
/** A trigger a ready app declares, as `automation-option-list` answers it. */
export interface AutomationTriggerOptionV1 {
	instance: string;
	event: string;
	title: string;
	description?: string;
	schema: Record<string, unknown>;
}

/** An action a ready app offers, as `automation-option-list` answers it. */
export interface AutomationActionOptionV1 {
	instance: string;
	command: string;
	title: string;
	inputSchema: unknown;
}

const utf8 = (text: string) => new TextEncoder().encode(text).length;

/** A JSON Pointer's tokens (RFC 6901), or undefined when it is not one. */
export function pointerTokens(pointer: string): string[] | undefined {
	if (pointer === '') return [];
	if (!pointer.startsWith('/')) return undefined;
	const tokens = pointer.slice(1).split('/');
	if (tokens.some((token) => /~[^01]|~$/.test(token))) return undefined;
	return tokens.map((token) => token.replaceAll('~1', '/').replaceAll('~0', '~'));
}

/** The action's input from a claimed event's payload and the record's mapping (13.2's 2). */
export function assembleInput(
	mapping: Record<string, AutomationMappingV1>,
	payload: Record<string, unknown>
): Record<string, unknown> {
	const input: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(mapping)) {
		if ('value' in entry) {
			input[key] = structuredClone(entry.value);
			continue;
		}
		let at: unknown = payload;
		for (const token of pointerTokens(entry.event) ?? []) {
			at =
				at !== null && typeof at === 'object' && Object.hasOwn(at, token)
					? (at as Record<string, unknown>)[token]
					: undefined;
		}
		if (at !== undefined) input[key] = structuredClone(at);
	}
	return input;
}

const REFUSED_PREFIX = /^(automation|app|event)-/;

/** Each running executor's wait, so a scenario runner can wait for every one before a step (13.2's runs). */
const executors = new Set<() => Promise<void>>();
/** Each wake not yet handed to its executor: a create's or a publish's `begin()`, still listing or loading. */
const beginning = new Set<Promise<void>>();

/** Resolves once every executor in this realm has nothing claimed or running: a test's wait, never the shell's. */
export async function whenAutomationsIdle(): Promise<void> {
	while (beginning.size > 0) await Promise.all([...beginning]);
	await Promise.all([...executors].map((idle) => idle()));
}

/** The automations' commands, their publish and their reads, for one kernel. */
export function createAutomationParts(deps: AutomationDeps) {
	const { kit } = deps;
	const { z } = kit;
	const store = createAutomationStore(deps.store, deps.workspace);
	const fail = (
		code: LoamKernelErrorCode,
		message: string,
		suggestion: string,
		details?: Record<string, unknown>
	): CommandResult<never> =>
		kit.kernelFailure(code, message, suggestion, details ? { details } : {});
	const hosted = (): AutomationTransportV1 | undefined => {
		const trust = deps.trust();
		return trust?.servesPhase4() ? trust : undefined;
	};
	const refusalOf = (cause: unknown): CommandResult<never> => {
		if (!(cause instanceof AutomationRefusal)) throw cause;
		const suggestion: Record<AutomationRefusal['code'], string> = {
			AUTOMATION_NOT_FOUND: 'List them with automation-list',
			AUTOMATION_LIMIT: 'Delete one with automation-delete',
			AUTOMATION_CLAIM_LOST: 'None: the executor logs it, and the run stays interrupted',
			VALIDATION_ERROR: 'Delete it with automation-delete instead',
		};
		return fail(cause.code, cause.message, cause.suggestion ?? suggestion[cause.code]);
	};
	/** One serial queue per person here, so a create's count and a delete never interleave (13.2). */
	const queues = new Map<string, Promise<unknown>>();
	const serial = <T>(person: string, work: () => Promise<T>): Promise<T> => {
		const mine = (queues.get(person) ?? Promise.resolve()).then(work, work);
		const settled = mine.catch(() => {});
		queues.set(person, settled);
		void settled.then(() => {
			if (queues.get(person) === settled) queues.delete(person);
		});
		return mine;
	};
	/** A call on the hosted lane, or a replay's recorded answer for it (10.3's replay). */
	const routed = async <T>(
		trust: AutomationTransportV1,
		name: string,
		input: unknown,
		context: CommandContext
	): Promise<CommandResult<T>> => {
		if (deps.replaying())
			return (
				(deps.recordedResult?.(context.traceId) as CommandResult<T> | undefined) ??
				fail(
					'REPLAY_NOT_RECORDED',
					`The journal does not record '${name}' under this call, so the replay does not run it`,
					'Replay the whole journal the session recorded'
				)
			);
		return (await trust.send(name, input, {
			...context,
			scope: { workspace: deps.workspace },
		})) as CommandResult<T>;
	};

	// ─── what the person's apps offer ───────────────────────────────────────────

	const ready = () => {
		const apps = deps.apps();
		return apps.summaries().flatMap((summary) => {
			if (summary.state !== 'ready') return [];
			try {
				return [{ instance: summary.instance, manifest: apps.port(summary.instance).manifest }];
			} catch {
				return [];
			}
		});
	};
	const triggers = (): AutomationTriggerOptionV1[] =>
		ready().flatMap(({ instance, manifest }) =>
			(manifest.ui?.automations?.triggers ?? []).map((trigger) => ({
				instance,
				event: `${manifest.plugin.id}.${trigger.event}`,
				title: trigger.title,
				...(trigger.description !== undefined ? { description: trigger.description } : {}),
				schema: structuredClone(trigger.schema),
			}))
		);
	/** Why `command` is no action of `instance` (13.2), or undefined when it is one. */
	const actionRefusal = (instance: string, command: string): string | undefined => {
		const apps = deps.apps();
		const owner = apps.owners.get(command);
		if (!owner || owner.instance !== instance || owner.recorded) return 'no app offers it';
		const definition = apps.commands.find((each) => each.name === command) as
			| { destructive?: boolean; expose?: { agent?: boolean } }
			| undefined;
		if (!definition) return 'no app offers it';
		if (definition.destructive === true) return 'it is destructive';
		if (definition.expose?.agent === false) return 'it is not offered to agents';
		if (deps.humanOnly(command)) return 'only a person runs it';
		if (REFUSED_PREFIX.test(command)) return 'it is a shell command';
		return undefined;
	};
	const actions = (): AutomationActionOptionV1[] =>
		ready().flatMap(({ instance, manifest }) =>
			(manifest.ui?.automations?.actions ?? []).flatMap((command) => {
				if (actionRefusal(instance, command) !== undefined) return [];
				const declared = (manifest.commands ?? []).find((each) => each.name === command);
				// The definition's JSON schema, as the registry advertises it (the manifest's may name a file).
				const schema = (
					deps.apps().commands.find((each) => each.name === command) as
						| { jsonSchema?: unknown }
						| undefined
				)?.jsonSchema;
				return [
					{
						instance,
						command,
						title: declared?.title ?? command,
						inputSchema: schema === undefined ? {} : JSON.parse(JSON.stringify(schema)),
					},
				];
			})
		);

	// ─── automation-option-list ─────────────────────────────────────────────────

	const emptyInput = z.strictObject({});
	const optionList = kit.define<
		typeof emptyInput,
		{ triggers: AutomationTriggerOptionV1[]; actions: AutomationActionOptionV1[] }
	>({
		name: 'automation-option-list',
		title: 'List what an automation can be made of',
		description:
			'The events your apps publish, which can trigger an automation, and the commands they offer as its action; content from each artifact it names',
		category: 'automations',
		mutation: false,
		executionTime: 'instant',
		expose: EXPOSE,
		input: emptyInput,
		jsonSchema: EMPTY_JSON,
		handler: async () => kit.success({ triggers: triggers(), actions: actions() }),
	});

	// ─── automation-create ──────────────────────────────────────────────────────

	const mappingInput = z.record(
		z.string().check(z.minLength(1), z.maxLength(256)),
		z.union([
			z.strictObject({ event: z.string().check(z.maxLength(256)) }),
			z.strictObject({ value: z.unknown() }),
		])
	);
	const createInput = z.strictObject({
		title: z.optional(z.string().check(z.minLength(1), z.maxLength(AUTOMATION_LIMITS.titleChars))),
		trigger: z.strictObject({ event: z.string().check(z.minLength(1), z.maxLength(256)) }),
		action: z.strictObject({
			command: z.string().check(z.minLength(1), z.maxLength(256)),
			inputMapping: z.optional(mappingInput),
		}),
		restore: z.optional(z.string().check(z.minLength(1), z.maxLength(64))),
	});
	type CreateInput = {
		title?: string;
		trigger: { event: string };
		action: { command: string; inputMapping?: Record<string, AutomationMappingV1> };
		restore?: string;
	};

	/** What `automation-create` checks of its trigger, action and mapping in the browser, which alone has the apps. */
	const checked = (
		input: CreateInput,
		context: CommandContext
	): AutomationWriteV1 | CommandResult<never> => {
		const trigger = triggers().find((each) => each.event === input.trigger.event);
		if (!trigger)
			return fail(
				'AUTOMATION_TRIGGER_UNKNOWN',
				`No app you can use publishes '${input.trigger.event.slice(0, 96)}'`,
				'List what can be composed with automation-option-list'
			);
		const command = input.action.command;
		const owner = deps.apps().owners.get(command);
		const offered = actions().find((each) => each.command === command);
		if (!owner || !offered) {
			const why = owner ? actionRefusal(owner.instance, command) : undefined;
			return fail(
				'AUTOMATION_ACTION_REFUSED',
				`'${command.slice(0, 96)}' cannot be an automation's action: ${why ?? 'no app offers it as one'}`,
				'List what can be composed with automation-option-list'
			);
		}
		const mapping = input.action.inputMapping ?? {};
		const keys = Object.keys(mapping);
		const invalid = (key: string, why: string) =>
			fail(
				'AUTOMATION_MAPPING_INVALID',
				`The mapping of '${key.slice(0, 64)}' is refused: ${why}`,
				"Map only the action's properties, to a property the trigger declares or a constant",
				{ key }
			);
		if (keys.length > AUTOMATION_LIMITS.mappingKeys)
			return invalid(keys[AUTOMATION_LIMITS.mappingKeys] as string, 'at most 32 keys are mapped');
		const actionProperties =
			(offered.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties ??
			{};
		const triggerProperties =
			(trigger.schema as { properties?: Record<string, unknown> }).properties ?? {};
		const triggerArtifact = deps.artifactOf(trigger.instance);
		for (const key of keys) {
			const entry = mapping[key] as AutomationMappingV1;
			if (!Object.hasOwn(actionProperties, key))
				return invalid(key, "the action's input has no such property");
			if ('event' in entry) {
				// Q14 (b): an artifact's event decides only when the call runs; its payload maps to nothing.
				if (triggerArtifact !== undefined)
					return invalid(key, "an artifact's event maps constants only");
				const tokens = pointerTokens(entry.event);
				if (
					tokens === undefined ||
					tokens.length > 1 ||
					(tokens.length === 1 && !Object.hasOwn(triggerProperties, tokens[0] as string))
				)
					return invalid(key, "the pointer is not a property the trigger's schema declares");
				continue;
			}
			let json: string | undefined;
			try {
				json = JSON.stringify(entry.value);
			} catch {}
			if (json === undefined || utf8(json) > AUTOMATION_LIMITS.constantBytes)
				return invalid(key, 'a constant is JSON of at most 1,024 bytes');
		}
		const artifact = deps.artifactOf(owner.instance);
		const manifestApp = trigger.event.slice(0, trigger.event.lastIndexOf('.'));
		const agent = (context.actor as AccessActorV1)?.kind === 'agent';
		return {
			...(input.title !== undefined ? { title: input.title } : {}),
			trigger: { app: manifestApp, event: trigger.event },
			action: {
				instance: owner.instance,
				command,
				...(artifact !== undefined ? { artifact } : {}),
			},
			inputMapping: JSON.parse(JSON.stringify(mapping)) as Record<string, AutomationMappingV1>,
			// An agent's record keeps its session's taint: its title may hold what that session read (13.2). A delete's
			// undo names the deleted record, whose taint the store kept, never a taint of its own.
			taintSources: agent ? [...new Set((context as { taint?: string[] }).taint ?? [])] : [],
			...(input.restore !== undefined ? { restore: input.restore } : {}),
			...(triggerArtifact !== undefined ? { triggerArtifact } : {}),
		};
	};

	const createJson = {
		type: 'object',
		properties: {
			title: { type: 'string', minLength: 1, maxLength: AUTOMATION_LIMITS.titleChars },
			trigger: {
				type: 'object',
				properties: { event: { type: 'string', minLength: 1, maxLength: 256 } },
				required: ['event'],
				additionalProperties: false,
			},
			action: {
				type: 'object',
				properties: {
					command: { type: 'string', minLength: 1, maxLength: 256 },
					inputMapping: MAPPING_JSON,
				},
				required: ['command'],
				additionalProperties: false,
			},
			// A deleted automation of the caller's, whose kept taint this create takes back (its delete's undo).
			restore: { type: 'string', minLength: 1, maxLength: 64 },
		},
		required: ['trigger', 'action'],
		additionalProperties: false,
	} as JsonSchema;

	const withCreateUndo = (
		answer: CommandResult<{ automation: AutomationV1 }>
	): CommandResult<{ automation: AutomationV1 }> =>
		answer.success && answer.data
			? kit.success(answer.data, {
					undoCommand: 'automation-delete',
					undoArgs: { automation: answer.data.automation.id, ifNoRun: true },
				})
			: answer;

	const create = kit.define<typeof createInput, { automation: AutomationV1 }>({
		name: 'automation-create',
		title: 'Create an automation',
		description:
			"Run one app's command each time another app's event is published, with its input mapped from the event; it keeps running after this session, so an agent's create is always asked",
		category: 'automations',
		mutation: true,
		undoable: true,
		executionTime: 'fast',
		expose: EXPOSE,
		input: createInput,
		jsonSchema: createJson,
		async handler(input, context) {
			const write = checked(input as CreateInput, context);
			if ('success' in write) return write;
			const trust = hosted();
			if (trust) {
				if (deps.replaying()) return routed(trust, 'automation-create', write, context);
				const answer = await routed<{ automation: AutomationV1 }>(
					trust,
					'automation-create',
					write,
					context
				);
				if (answer.success) void begin();
				return withCreateUndo(answer);
			}
			const person = kit.personOf(context);
			try {
				const automation = await serial(person, () =>
					store.create(person, write, kit.callNow(context), randomOf(context))
				);
				void begin();
				return withCreateUndo(kit.success({ automation }));
			} catch (cause) {
				return refusalOf(cause);
			}
		},
	});

	// ─── automation-list ────────────────────────────────────────────────────────

	const list = kit.define<typeof emptyInput, { automations: AutomationV1[] }>({
		name: 'automation-list',
		title: 'List your automations',
		description:
			'Your automations, newest first, with their trigger, action, mapping and whether they are on; titles an agent wrote are marked as its session was',
		category: 'automations',
		mutation: false,
		executionTime: 'instant',
		expose: EXPOSE,
		input: emptyInput,
		jsonSchema: EMPTY_JSON,
		async handler(_input, context) {
			const trust = hosted();
			if (trust) return routed(trust, 'automation-list', {}, context);
			return kit.success({ automations: await store.list(kit.personOf(context)) });
		},
	});

	// ─── automation-delete ──────────────────────────────────────────────────────

	const deleteInput = z.strictObject({
		automation: z.string().check(z.minLength(1), z.maxLength(64)),
		/** `automation-create`'s undo: refused once it has run (13.4). */
		ifNoRun: z.optional(z.boolean()),
	});
	const remove = kit.define<typeof deleteInput, Record<string, never>>({
		name: 'automation-delete',
		title: 'Delete an automation',
		description: 'Delete one of your automations; its runs stay as history',
		category: 'automations',
		mutation: true,
		undoable: true,
		executionTime: 'fast',
		expose: EXPOSE,
		input: deleteInput,
		jsonSchema: {
			type: 'object',
			properties: {
				automation: { type: 'string', minLength: 1, maxLength: 64 },
				ifNoRun: { type: 'boolean' },
			},
			required: ['automation'],
			additionalProperties: false,
		} as JsonSchema,
		async handler(input, context) {
			const trust = hosted();
			let deleted: AutomationV1;
			// A replay answers with the call's own entry, its undo included.
			if (trust && deps.replaying()) return routed(trust, 'automation-delete', input, context);
			if (trust) {
				const answer = await routed<{ automation: AutomationV1 }>(
					trust,
					'automation-delete',
					input,
					context
				);
				if (!answer.success || !answer.data) return answer as CommandResult<never>;
				deleted = answer.data.automation;
			} else {
				const person = kit.personOf(context);
				try {
					deleted = await serial(person, () =>
						store.remove(person, input.automation, input.ifNoRun, kit.callNow(context))
					);
				} catch (cause) {
					return refusalOf(cause);
				}
			}
			// Its undo makes it again, with a new id and its cursor at the head: nothing published while it was gone runs.
			return kit.success(
				{},
				{
					undoCommand: 'automation-create',
					undoArgs: {
						...(deleted.title !== undefined ? { title: deleted.title } : {}),
						trigger: { event: deleted.trigger.event },
						action: { command: deleted.action.command, inputMapping: deleted.inputMapping },
						...(deleted.taintSources.length > 0 ? { restore: deleted.id } : {}),
					},
				}
			);
		},
	});

	// ─── the server's half (13.2's hosted lane) ─────────────────────────────────

	/** Whom a server call is for: the session's person, never an input's (13.2). */
	const callerOf = (
		context: CommandContext,
		personKey: (actor: AccessActorV1) => string | undefined
	) => personKey(context.actor as AccessActorV1);
	const notSignedIn = () => fail('UNAUTHORIZED', 'This call has no person', 'Sign in again');

	/** The server's definitions, which replace the browser's names and add the internal operations. */
	function serverCommands(
		personKey: (actor: AccessActorV1) => string | undefined
	): ZodCommandDefinition[] {
		// Each the transport's palette call alone: no agent, app or MCP reaches the server's half (13.2).
		const serve = <I>(
			name: string,
			expose: typeof INTERNAL,
			mutation: boolean,
			work: (person: string, input: I, context: CommandContext) => Promise<CommandResult>
		) =>
			kit.define({
				name,
				title: name,
				description: `${name}, on the hosted server, for the session's person (phase 7's 13.2)`,
				category: 'automations',
				mutation,
				...(mutation ? { undoable: false } : {}),
				executionTime: 'fast',
				expose,
				input: z.unknown() as never,
				jsonSchema: { type: 'object' } as JsonSchema,
				async handler(input: unknown, context: CommandContext) {
					const person = callerOf(context, personKey);
					if (person === undefined) return notSignedIn();
					if (input === null || typeof input !== 'object' || Array.isArray(input))
						return fail('VALIDATION_ERROR', 'The input is not an object', 'Send the shell’s call');
					try {
						return await serial(person, () => work(person, input as I, context));
					} catch (cause) {
						return refusalOf(cause);
					}
				},
			}) as unknown as ZodCommandDefinition;
		const now = (context: CommandContext) => kit.callNow(context);
		return [
			serve<AutomationAppendV1>('app-event-append', INTERNAL, true, async (person, input) => {
				const problem = appendProblem(input);
				if (problem) return fail('VALIDATION_ERROR', problem, 'Send the shell’s call');
				const { appendAppEvents } = await import('../apps/app-events.js');
				await appendAppEvents(deps.store, {
					...input,
					workspace: deps.workspace,
					person,
					scope: { ...input.scope, workspace: deps.workspace },
				} as never);
				return kit.success({});
			}),
			serve<AutomationClaimInputV1>(
				'automation-claim',
				INTERNAL,
				true,
				async (person, input, context) => {
					const problem = claimProblem(input);
					if (problem) return fail('VALIDATION_ERROR', problem, 'Send the shell’s call');
					return kit.success(await store.claimRound(person, input, now(context)));
				}
			),
			serve<AutomationSettleInputV1>(
				'automation-settle',
				INTERNAL,
				true,
				async (person, input, context) => {
					const problem = settleProblem(input);
					if (problem) return fail('VALIDATION_ERROR', problem, 'Send the shell’s call');
					return kit.success(await store.settle(person, input, now(context)));
				}
			),
			serve('automation-run-list', INTERNAL, false, async (person) =>
				kit.success({ runs: (await store.runs(person)).map(projectAutomationRun) })
			),
			serve<AutomationWriteV1>(
				'automation-create',
				INTERNAL,
				true,
				async (person, input, context) => {
					const problem = writeProblem(input);
					if (problem) return fail('VALIDATION_ERROR', problem, 'Create it from the shell');
					return kit.success({
						automation: await store.create(person, input, now(context), randomOf(context)),
					});
				}
			),
			serve('automation-list', INTERNAL, false, async (person) =>
				kit.success({ automations: await store.list(person) })
			),
			serve<{ automation?: unknown; ifNoRun?: unknown }>(
				'automation-delete',
				INTERNAL,
				true,
				async (person, input, context) => {
					if (typeof input.automation !== 'string')
						return fail(
							'VALIDATION_ERROR',
							'Name the automation',
							'List them with automation-list'
						);
					return kit.success({
						automation: await store.remove(
							person,
							input.automation,
							input.ifNoRun === true,
							now(context)
						),
					});
				}
			),
		];
	}

	// ─── the publish, the executor's wake and the runs ──────────────────────────

	let woken: (() => void) | undefined;

	/**
	 * A succeeded call's events (13.2): written to the kernel's own store on the local and desktop lanes, sent to the
	 * server's `app-event-append` on the hosted lane, then the executor woken here and in the profile's other tabs.
	 */
	async function append(given: AutomationAppendV1, context?: CommandContext): Promise<void> {
		const trust = hosted();
		if (trust) {
			if (deps.replaying()) return;
			const { workspace: _w, person: _p, ...input } = given;
			const answer = await trust.send(
				'app-event-append',
				input,
				context ?? ({ scope: { workspace: deps.workspace } } as CommandContext)
			);
			if (!answer.success) throw new Error(answer.error?.message ?? 'The events were not written');
		} else {
			const { appendAppEvents } = await import('../apps/app-events.js');
			await appendAppEvents(deps.store, given as never);
		}
		void begin();
		announce?.();
	}
	let announce: (() => void) | undefined;

	/**
	 * Wake the executor, loading it first when the shell's person holds an automation (13.2): at a create, after a
	 * publish and once the page has started (`startInstances`). Never in a replay or on the server.
	 */
	function begin(): Promise<void> {
		const begun = beginOnce();
		beginning.add(begun);
		void begun.finally(() => beginning.delete(begun));
		return begun;
	}
	async function beginOnce(): Promise<void> {
		try {
			if (woken) return woken();
			const person = deps.person();
			if (person === undefined || deps.replaying()) return;
			const trust = hosted();
			// A hosted list that fails starts the executor too: its poll reads again (13.2).
			const answer = trust
				? ((await trust
						.send('automation-list', {}, {
							scope: { workspace: deps.workspace },
						} as CommandContext)
						.catch(() => undefined)) as CommandResult<{ automations: AutomationV1[] }> | undefined)
				: undefined;
			const holds = trust
				? !answer?.success || (answer.data?.automations ?? []).length > 0
				: (await store.list(person)).length > 0;
			if (holds) (await start())?.wake();
		} catch (cause) {
			(globalThis as { reportError?: (error: unknown) => void }).reportError?.(cause);
		}
	}

	/** The owner's runs, as `RunV1`, from the server on the hosted lane (13.2's run record). */
	async function runs(person: string): Promise<RunV1[]> {
		const trust = hosted();
		if (trust) {
			if (deps.replaying()) return [];
			const answer = (await trust.send('automation-run-list', {}, {
				scope: { workspace: deps.workspace },
			} as CommandContext)) as CommandResult<{ runs: RunV1[] }>;
			return answer.success ? (answer.data?.runs ?? []) : [];
		}
		return (await store.runs(person)).map(projectAutomationRun);
	}

	/** The taint of a read or a create (13.2, 3.7): the records' `taintSources`, the options' artifacts. */
	function taintSources(name: string, result: CommandResult): string[] {
		if (!result.success || !result.data) return [];
		const data = result.data as {
			automation?: AutomationV1;
			automations?: AutomationV1[];
			triggers?: AutomationTriggerOptionV1[];
			actions?: AutomationActionOptionV1[];
		};
		if (name === 'automation-create' && data.automation) return automationTaint([data.automation]);
		if (name === 'automation-list' && data.automations) return automationTaint(data.automations);
		if (name === 'automation-option-list') {
			const named = new Set([
				...(data.triggers ?? []).map((each) => each.instance),
				...(data.actions ?? []).map((each) => each.instance),
			]);
			return [...named].flatMap((instance) => {
				const artifact = deps.artifactOf(instance);
				return artifact !== undefined ? [`artifact:${artifact}`] : [];
			});
		}
		return [];
	}

	const pageDecided = (): Record<string, unknown> => ({ [PAGE_DECIDED]: true });

	/** The executor, loaded once the person holds an automation (13.2's runs): started at most once. */
	type Running = ReturnType<typeof import('./automation-executor.js').createAutomationExecutor>;
	let executor: Promise<Running | undefined> | undefined;
	let ended = false;
	const inFlight = new Map<string, { person: string; deadline: number; started?: true }>();
	function start(): Promise<Running | undefined> {
		executor ??= import('./automation-executor.js').then((module) => {
			if (ended || deps.replaying()) return undefined;
			const running = module.createAutomationExecutor({
				deps,
				list: async (person) => {
					const trust = hosted();
					if (!trust) return store.list(person);
					const answer = (await trust
						.send('automation-list', {}, {
							scope: { workspace: deps.workspace },
						} as CommandContext)
						.catch(() => undefined)) as CommandResult<{ automations: AutomationV1[] }> | undefined;
					return answer?.success ? (answer.data?.automations ?? []) : undefined;
				},
				claim: async (person, input) => {
					const trust = hosted();
					if (!trust) return store.claimRound(person, input, deps.now());
					const answer = (await trust.send('automation-claim', input, {
						scope: { workspace: deps.workspace },
					} as CommandContext)) as CommandResult<Partial<AutomationClaimRoundV1>>;
					if (!answer.success) return { claims: [], failing: [] };
					const { claims = [], failing = [], more, retryAt } = answer.data ?? {};
					return {
						claims,
						failing,
						...(more === true ? { more } : {}),
						...(typeof retryAt === 'number' ? { retryAt } : {}),
					};
				},
				settle: async (person, input) => {
					const trust = hosted();
					if (!trust) {
						try {
							return await store.settle(person, input, deps.now());
						} catch (cause) {
							if (cause instanceof AutomationRefusal) return undefined;
							throw cause;
						}
					}
					const answer = (await trust.send('automation-settle', input, {
						scope: { workspace: deps.workspace },
					} as CommandContext)) as CommandResult<Awaited<ReturnType<typeof store.settle>>>;
					return answer.success ? answer.data : undefined;
				},
				hosted: () => hosted() !== undefined,
				expect: (actor, person, deadline) => inFlight.set(actor, { person, deadline }),
				release: (actor) => {
					const started = inFlight.get(actor)?.started === true;
					inFlight.delete(actor);
					return started;
				},
				assemble: assembleInput,
				actionRefusal,
			});
			woken = running.wake;
			announce = running.announce;
			executors.add(running.idle);
			running.stopped.then(() => executors.delete(running.idle));
			return running;
		});
		return executor;
	}

	/**
	 * The executor's calls in flight, by actor: whose and until when (13.2). The gate admits an `automation:<id>` call
	 * only for that person and before that time, after the session is settled, so no other person's call and no call
	 * past its lease reaches the handler; an `automation:` actor the executor never sent is refused.
	 */
	function admit(
		actor: string,
		onBehalfOf: string | undefined,
		final?: boolean
	): CommandResult<never> | undefined {
		const expected = inFlight.get(actor);
		// The page decided these, not a command, so a replay answers them from the record.
		if (expected === undefined || expected.person !== onBehalfOf)
			return fail(
				'SESSION_CHANGED',
				'Who is signed in changed since this automation’s run was claimed',
				'Sign in as its owner; their next event runs it',
				pageDecided()
			);
		if (deps.now() > expected.deadline)
			return fail(
				'AUTOMATION_INTERRUPTED',
				'This automation’s run is too near the end of its lease to start',
				'Its next event runs it',
				pageDecided()
			);
		// The gate's last check, just before the handler: from here the call is the run's, whatever it answers.
		if (final) expected.started = true;
		return undefined;
	}

	return {
		commands: [optionList, create, list, remove] as unknown as ZodCommandDefinition[],
		admit,
		serverCommands,
		append,
		runs,
		taintSources,
		start,
		begin,
		/** The kernel's dispose: the executor stops and gives up its lock, so the profile's next kernel leads (13.2). */
		stop(): void {
			ended = true;
			void executor?.then((running) => running?.stop());
		},
		/** Wait until the executor has nothing to claim or run (the scenario runner's wait, 13.2). */
		async idle(): Promise<void> {
			await (await executor)?.idle();
		},
	};
}

export type AutomationParts = ReturnType<typeof createAutomationParts>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === 'object' && !Array.isArray(value);
/** A call's own random source, so its replay makes the same ids (as `app-create`'s). */
const randomOf = (context: CommandContext) => () =>
	(context as { random?: { next(): number } }).random?.next() ?? Math.random();

const short = (value: unknown, max = 256) =>
	typeof value === 'string' && value.length > 0 && value.length <= max;

/** What the server refuses of an `app-event-append` (13.2): the shape only; the person is the session's. */
function appendProblem(input: AutomationAppendV1): string | undefined {
	if (!short(input.traceId) || !short(input.instance) || !short(input.app))
		return 'An append names its call, instance and app';
	if (!['deployment', 'host', 'artifact'].includes(input.source))
		return 'An append names its source';
	if (!isRecord(input.scope)) return 'An append names its scope';
	if (input.artifact !== undefined && !short(input.artifact, 64))
		return 'The artifact is not an id';
	if (input.version !== undefined && !Number.isSafeInteger(input.version))
		return 'The version is not a number';
	if (input.cause !== undefined && !short(input.cause, 64)) return 'The cause is not a run';
	if (!Array.isArray(input.events) || input.events.length === 0 || input.events.length > 100)
		return 'An append carries 1 to 100 events';
	for (const event of input.events) {
		if (!isRecord(event) || !short(event.eventId, 64) || !short(event.event))
			return 'Each event names its id and full name';
		if (!isRecord(event.payload) || utf8(JSON.stringify(event.payload)) > 4096)
			return 'Each event carries a payload of at most 4,096 bytes';
		if (typeof event.at !== 'number' || !Number.isFinite(event.at)) return 'Each event has a time';
	}
	return undefined;
}

function claimProblem(input: AutomationClaimInputV1): string | undefined {
	if (!short(input.executor, 64)) return 'A claim names its executor';
	if (!Array.isArray(input.automations) || input.automations.length > AUTOMATION_LIMITS.perPerson)
		return 'A claim names at most 50 automations';
	if (input.automations.some((each) => !short(each, 64))) return 'An automation is not an id';
	if (
		input.disable !== undefined &&
		(!Array.isArray(input.disable) || input.disable.some((each) => !short(each, 64)))
	)
		return 'An automation to turn off is not an id';
	if (
		input.revoked !== undefined &&
		(!Array.isArray(input.revoked) ||
			input.revoked.length > 10_000 ||
			input.revoked.some(
				(each) =>
					!isRecord(each) || !short(each.artifact, 64) || !Number.isSafeInteger(each.version)
			))
	)
		return 'A revoked version names its artifact and version';
	return undefined;
}

/** A settle's own checks on the server, before it writes a run's one end (13.2's settle). */
function settleProblem(input: AutomationSettleInputV1): string | undefined {
	if (!isRecord(input)) return 'A settle is an object';
	if (!short(input.executor, 64) || !short(input.run, 64))
		return 'A settle names its executor and run';
	if (input.state !== 'done' && input.state !== 'failed') return 'A run ends done or failed';
	const failed = input.state === 'failed';
	if (failed ? !short(input.errorCode, 64) : input.errorCode !== undefined)
		return 'A failed run names its code, and only a failed run';
	const call = input.call as unknown;
	if (call === null) return failed ? undefined : 'A done run names its call';
	if (
		!isRecord(call) ||
		!short(call.command) ||
		!['act', 'ask', 'suggest', undefined].includes(call.mode as string | undefined) ||
		call.outcome !== (failed ? 'error' : 'ok') ||
		(failed ? !short(call.code, 64) : call.code !== undefined) ||
		Object.keys(call).some((key) => !['command', 'mode', 'outcome', 'code'].includes(key))
	)
		return 'A run’s call is { command, mode, outcome, code? }: ok for a done run, an error with its code for a failed one';
	return undefined;
}

function writeProblem(input: AutomationWriteV1): string | undefined {
	if (input.title !== undefined && !short(input.title, AUTOMATION_LIMITS.titleChars))
		return 'The title is 1 to 80 characters';
	if (input.restore !== undefined && !short(input.restore, 64))
		return 'A restore names an automation';
	if (!isRecord(input.trigger) || !short(input.trigger.app) || !short(input.trigger.event))
		return 'Name the trigger';
	if (!isRecord(input.action) || !short(input.action.instance) || !short(input.action.command))
		return 'Name the action';
	if (input.action.artifact !== undefined && !short(input.action.artifact, 64))
		return 'The artifact is not an id';
	if (!isRecord(input.inputMapping)) return 'The mapping is an object';
	const keys = Object.keys(input.inputMapping);
	if (keys.length > AUTOMATION_LIMITS.mappingKeys) return 'At most 32 keys are mapped';
	for (const key of keys) {
		const entry = input.inputMapping[key];
		if (!isRecord(entry)) return 'Each mapping is a pointer or a constant';
		if ('event' in entry) {
			if (typeof entry.event !== 'string' || Object.keys(entry).length !== 1)
				return 'A pointer mapping is { event }';
			if (input.triggerArtifact !== undefined) return "An artifact's event maps constants only";
		} else if (!('value' in entry) || Object.keys(entry).length !== 1)
			return 'A constant mapping is { value }';
		else if (
			new TextEncoder().encode(JSON.stringify(entry.value) ?? '').length >
			AUTOMATION_LIMITS.constantBytes
		)
			return 'A constant is JSON of at most 1,024 bytes';
	}
	if (!Array.isArray(input.taintSources) || input.taintSources.some((each) => !short(each)))
		return 'The taint is a list of sources';
	if (input.triggerArtifact !== undefined && !short(input.triggerArtifact, 64))
		return 'The artifact is not an id';
	return undefined;
}
