import { type ExposeOptions, isExposedTo } from '@lushly-dev/afd-core';
import {
	type ZodCommandDefinition,
	type ZodCommandOptions,
	defineCommand,
} from '@lushly-dev/afd-server/define';
import type { Database, ResolutionCache } from '@lushly-dev/violet-core';
import { InheritanceResolutionError } from '@lushly-dev/violet-core/engine';
import type { z } from 'zod';
import type { CommandResult } from '../types/command-result.js';
import type { KeyStore } from './apikeys/store.js';
import {
	type CallScope,
	type CommandAccess,
	checkCommandAccess,
	parseCallScope,
} from './call-scope.js';
import { deriveContext } from './context-sources.js';
import { type JsonSchema, toJsonSchema } from './json-schema.js';
import {
	LEGACY_COMMAND_NAMES,
	LEGACY_NAMES_REMOVAL,
	canonicalCommandName,
} from './legacy-names.js';
import {
	type CommandNodeScope,
	type ResolvedBoundScope,
	denyBoundCommand,
	nodeNotFoundForScope,
	resolveBoundScope,
	sanitizeResolutionError,
} from './node-scope.js';

/**
 * Command definition with typed input/output schemas
 *
 * TSchema: The Zod schema type
 * TOutput: The output type returned by the handler
 *
 * This uses Zod's built-in type inference to properly handle input vs output types:
 * - z.input<TSchema>: What callers provide (with optional fields)
 * - z.output<TSchema>: What handlers receive (after defaults applied)
 */
/** What a deprecated command points to and when it goes away. */
export interface CommandDeprecation {
	/** The command that replaces it (e.g., 'violet-token-compare') */
	replacement: string;
	/** The release that removes it, as a sentence fragment (e.g., '@lushly-dev/violet-afd 0.5.0') */
	removal: string;
}

/**
 * What a Violet command is written as: {@link defineVioletCommand} turns it into a
 * {@link CommandDefinition} through afd-server's `defineCommand` (#1781).
 */
export interface CommandOptions<TSchema extends z.ZodType, TOutput> {
	/** Unique command name, `violet-<domain>-<action>` (e.g., 'violet-node-create') */
	name: string;

	/** Human-readable description */
	description: string;

	/** Category for grouping commands */
	category:
		| 'node'
		| 'token'
		| 'export'
		| 'import'
		| 'analyze'
		| 'constraint'
		| 'system'
		| 'webhook'
		| 'audit'
		| 'specimen';

	/**
	 * Marks the command as superseded. Surfaces that list or run it (the docs, the
	 * HTTP API's `Deprecation` header) read it; the command's own result carries the note.
	 */
	deprecated?: CommandDeprecation;

	/**
	 * Whether the command mutates persisted state (`true`) or is read-only (`false`).
	 * Surfaces backed by a disposable store (such as `violet --from <dir>`) refuse
	 * commands that are not explicitly declared read-only.
	 */
	mutation?: boolean;

	/**
	 * The surfaces that offer it (afd-core's `ExposeOptions`). Every Violet command declares it;
	 * `VIOLET_EXPOSE` is what the CLI, the MCP server and the in-app agent all offer.
	 */
	expose: ExposeOptions;

	/**
	 * Who may call it. `'root'`: only the root key (unbound, with the `*` scope). The registry
	 * checks it against `CommandContext.scope` before validating the input (see call-scope.ts).
	 */
	access?: CommandAccess;

	/**
	 * Node-bound scope policy for keys bound to a subtree (`CommandContext.scope.node`).
	 * Required on every non-root command: the registry fails closed for bound callers when absent.
	 */
	nodeScope?: CommandNodeScope;

	/** Zod schema for input validation */
	inputSchema: TSchema;

	/** Zod schema for output type (for documentation) */
	outputSchema: z.ZodType<TOutput, unknown>;

	/**
	 * The command handler
	 * - Accepts z.input<TSchema> (what callers provide - optional fields allowed)
	 * - Internally parses to z.output<TSchema> (with defaults applied)
	 */
	handler: (input: z.input<TSchema>, context: CommandContext) => Promise<CommandResult<TOutput>>;

	/** Examples for documentation - uses input type (optional fields allowed) */
	examples?: Array<{
		description: string;
		input: z.input<TSchema>;
	}>;
}

/**
 * A Violet command: afd-server's `ZodCommandDefinition`, made by its `defineCommand`, with
 * Violet's own fields beside it. The handler takes Violet's {@link CommandContext}, which
 * {@link CommandRegistry.execute} supplies; `jsonSchema` is the schema every surface shows.
 * It has no `toCommandDefinition`: an AFD registry would run the handler without Violet's
 * context and without the registry's scope checks, so only {@link CommandRegistry} runs it.
 */
export type CommandDefinition<TSchema extends z.ZodType, TOutput> = Omit<
	ZodCommandDefinition<TSchema, TOutput>,
	'handler' | 'category' | 'expose' | 'outputSchema' | 'toCommandDefinition'
> &
	Pick<
		CommandOptions<TSchema, TOutput>,
		| 'category'
		| 'deprecated'
		| 'expose'
		| 'access'
		| 'nodeScope'
		| 'inputSchema'
		| 'outputSchema'
		| 'handler'
	>;

/**
 * Define a Violet command with afd-server's `defineCommand` (#1781). The advertised input
 * schema is Violet's own conversion (json-schema.ts), so MCP, the CLI and the docs describe
 * every command as they did; examples take AFD's `{ title, input }` form.
 */
export function defineVioletCommand<TSchema extends z.ZodType, TOutput>(
	options: CommandOptions<TSchema, TOutput>,
): CommandDefinition<TSchema, TOutput> {
	const { inputSchema, outputSchema, handler, examples, deprecated, access, nodeScope } = options;
	const { toCommandDefinition: _afdOnly, ...defined } = defineCommand<TSchema, TOutput>({
		name: options.name,
		description: options.description,
		category: options.category,
		...(options.mutation !== undefined ? { mutation: options.mutation } : {}),
		expose: { ...options.expose },
		input: inputSchema,
		output: outputSchema,
		advertisedInputSchema: toJsonSchema(inputSchema) as unknown as ZodCommandOptions<
			TSchema,
			TOutput
		>['advertisedInputSchema'],
		...(examples
			? {
					examples: examples.map((example) => ({
						title: example.description,
						input: example.input,
					})),
				}
			: {}),
		// Violet's registry runs the handler with Violet's context, never afd-server's
		handler: handler as unknown as ZodCommandOptions<TSchema, TOutput>['handler'],
	});
	return {
		...defined,
		category: options.category,
		expose: options.expose,
		inputSchema,
		outputSchema,
		handler,
		...(deprecated ? { deprecated } : {}),
		...(access ? { access } : {}),
		...(nodeScope ? { nodeScope } : {}),
	};
}

/**
 * Options passed straight to {@link CommandRegistry.register} keep the checks they always had:
 * they skip `defineCommand`, so an input that is not one object, an output JSON Schema cannot
 * represent or an example the schema refuses still registers. Only the advertised schema and the
 * examples' `title` are added.
 */
function fromOptions<TSchema extends z.ZodType, TOutput>(
	options: CommandOptions<TSchema, TOutput>,
): CommandDefinition<TSchema, TOutput> {
	const { examples, ...rest } = options;
	return {
		...rest,
		jsonSchema: toJsonSchema(options.inputSchema),
		...(examples
			? {
					examples: examples.map((example) => ({
						title: example.description,
						input: example.input,
					})),
				}
			: {}),
	} as unknown as CommandDefinition<TSchema, TOutput>;
}

/**
 * Context passed to command handlers
 */
export interface CommandContext {
	/** Database instance */
	db: Database;

	/** Current actor (user/system) */
	actor?: string;

	/** Trace ID for logging */
	traceId?: string;

	/**
	 * Who is calling: the hosted service sets it from the caller's API key, and an in-process host
	 * that holds the database itself (the Violet CLI) sets `LOCAL_ROOT_SCOPE`. The registry checks
	 * it before any handler runs, and refuses a root-only command when it is absent (call-scope.ts).
	 */
	scope?: CallScope;

	/**
	 * Where API keys are kept, for the key commands (`violet-key-create`, `violet-key-list`,
	 * `violet-key-revoke`). Set by a host that has a key store, such as the hosted service.
	 */
	keys?: KeyStore;

	/**
	 * The clock a write stamps its records with, in epoch milliseconds. A host that
	 * journals calls (Loam's `clock` grant) injects it so a replay writes the same
	 * timestamps; without it writes read the wall clock.
	 */
	now?(): number;

	/**
	 * A random source in [0, 1) that new record ids are drawn from. A host that
	 * journals calls (Loam's `random` grant) injects it so a replay writes the same
	 * ids; without it ids come from `nanoid`.
	 */
	random?(): number;

	/**
	 * Store reads and resolved chains shared by the resolutions of one read-only
	 * command execution. Set by withResolutionCache on a context made for that
	 * execution; never set it on a context that outlives it or sees writes.
	 */
	resolutionCache?: ResolutionCache;

	/**
	 * Pre-resolved bound subtree for the current execution when `scope.node` is set.
	 * Populated by `registry.execute`; handlers should read it via `resolveBoundScope(context)`.
	 */
	boundScope?: ResolvedBoundScope;
}

/** Offered on every surface: the CLI, MCP, the command palette and the in-app agent. */
export const VIOLET_EXPOSE: Readonly<ExposeOptions> = Object.freeze({
	palette: true,
	agent: true,
	mcp: true,
	cli: true,
});

/**
 * Where a host-only command is offered: the CLI and palette, never MCP or an agent, since it runs
 * or inspects the host. violet-server serves over MCP and HTTP only what `expose.mcp` offers.
 */
export const VIOLET_HOST_EXPOSE: Readonly<ExposeOptions> = Object.freeze({
	palette: true,
	agent: false,
	mcp: false,
	cli: true,
});

/**
 * Database interface (implemented by storage layer). Native: @lushly-dev/violet-core.
 */
export type { Database } from '@lushly-dev/violet-core';

/**
 * Command Registry
 *
 * Central registry for all Violet commands. Supports:
 * - Auto-discovery of commands
 * - Schema-based validation
 * - Help/documentation generation
 */
export class CommandRegistry {
	private commands = new Map<string, CommandDefinition<z.ZodType, unknown>>();

	/**
	 * Register a command: a `defineVioletCommand` definition, or its options, which are defined here
	 */
	register<TSchema extends z.ZodType, TOutput>(
		definition: CommandDefinition<TSchema, TOutput> | CommandOptions<TSchema, TOutput>,
	): void {
		const command = 'jsonSchema' in definition ? definition : fromOptions(definition);
		if (this.commands.has(command.name)) {
			throw new Error(`Command '${command.name}' is already registered`);
		}
		if (Object.hasOwn(LEGACY_COMMAND_NAMES, command.name)) {
			throw new Error(
				`Command '${command.name}' uses an old name; register it as '${LEGACY_COMMAND_NAMES[command.name]}'`,
			);
		}
		this.commands.set(command.name, command as unknown as CommandDefinition<z.ZodType, unknown>);
	}

	/**
	 * Get a command by name. An old name (legacy-names.ts) finds the command it was renamed to.
	 */
	get<TSchema extends z.ZodType, TOutput>(
		name: string,
	): CommandDefinition<TSchema, TOutput> | undefined {
		return this.commands.get(canonicalCommandName(name)) as
			| CommandDefinition<TSchema, TOutput>
			| undefined;
	}

	/**
	 * List all registered commands
	 */
	list(): Array<{
		name: string;
		description: string;
		category: string;
		mutation?: boolean;
		expose: ExposeOptions;
	}> {
		return Array.from(this.commands.values()).map((cmd) => ({
			name: cmd.name,
			description: cmd.description,
			category: cmd.category,
			...(cmd.mutation !== undefined ? { mutation: cmd.mutation } : {}),
			expose: { ...cmd.expose },
		}));
	}

	/**
	 * Whether the command a name runs (an old name included) is offered on a surface, read from its
	 * `expose` with afd-core's defaults for a flag it leaves out. An unknown name is offered nowhere.
	 */
	isExposed(name: string, surface: keyof ExposeOptions): boolean {
		const command = this.get(name);
		return command !== undefined && isExposedTo(command, surface);
	}

	/**
	 * List commands by category
	 */
	listByCategory(category: string): Array<{ name: string; description: string }> {
		return Array.from(this.commands.values())
			.filter((cmd) => cmd.category === category)
			.map((cmd) => ({
				name: cmd.name,
				description: cmd.description,
			}));
	}

	/**
	 * Get input schema for a command (for documentation/validation)
	 */
	getInputSchema(name: string): z.ZodType | undefined {
		return this.get(name)?.inputSchema;
	}

	/**
	 * Get a command's input schema as JSON Schema (the form MCP, the CLI and
	 * the generated docs show), or undefined for an unknown command
	 */
	getInputJsonSchema(name: string): JsonSchema | undefined {
		const schema = this.get(name)?.jsonSchema as JsonSchema | undefined;
		// A copy, so a caller that annotates it cannot change what the next reader is shown
		return schema ? structuredClone(schema) : undefined;
	}

	/**
	 * Execute a command with validation
	 */
	async execute<TInput, TOutput>(
		requestedName: string,
		input: TInput,
		context: CommandContext,
	): Promise<CommandResult<TOutput>> {
		const name = canonicalCommandName(requestedName);
		if (name !== requestedName && this.commands.has(name)) {
			const result = await this.execute<TInput, TOutput>(name, input, context);
			return {
				...result,
				warnings: [
					...(result.warnings ?? []),
					{
						code: 'COMMAND_RENAMED',
						message: `'${requestedName}' is now '${name}'; the old name stops working in ${LEGACY_NAMES_REMOVAL}`,
						severity: 'info',
					},
				],
			};
		}
		const command = this.commands.get(name);

		if (!command) {
			return {
				success: false,
				error: {
					code: 'COMMAND_NOT_FOUND',
					message: `Command '${name}' not found`,
					suggestion: `Use 'violet --help' to see available commands`,
				},
			};
		}

		// Who may call it is decided before the input is read, so a refusal says nothing about it
		const refusal = checkCommandAccess(command, context.scope, input);
		if (refusal) {
			return refusal as CommandResult<TOutput>;
		}

		// Node-bound keys fail closed when a command declares no nodeScope or forbids bound callers
		const parsedScope = context.scope === undefined ? undefined : parseCallScope(context.scope);
		const boundRoot = parsedScope?.node ?? null;
		if (boundRoot) {
			if (!command.nodeScope) {
				return {
					success: false,
					error: {
						code: 'OPERATION_NOT_ALLOWED',
						message: `Command '${name}' does not support node-bound keys`,
						suggestion: 'Use an unbound key or run the command locally with the Violet CLI',
						retryable: false,
					},
				} as CommandResult<TOutput>;
			}
			if (command.nodeScope.mode === 'deny-bound') {
				return denyBoundCommand(name, boundRoot) as CommandResult<TOutput>;
			}
		}

		// Validate input
		const validation = command.inputSchema.safeParse(input);
		if (!validation.success) {
			return {
				success: false,
				error: {
					code: 'VALIDATION_ERROR',
					message: `Invalid input: ${validation.error.message}`,
					suggestion: `Check the command schema with 'violet call ${name} --schema'`,
				},
			};
		}

		// Execute handler
		const startTime = Date.now();
		try {
			let execContext = context;
			let resolvedBoundScope: ResolvedBoundScope | null = null;
			if (boundRoot && command.nodeScope) {
				const boundScope = await resolveBoundScope(context);
				if (boundScope) {
					resolvedBoundScope = boundScope;
					execContext = deriveContext(context, { boundScope });
					if (command.nodeScope.refs) {
						const validated = validation.data as Record<string, unknown>;
						const allowDeleted = command.nodeScope.allowDeletedRefs?.(validated) ?? false;
						const allowed = allowDeleted ? boundScope.allIds : boundScope.liveIds;
						for (const refId of command.nodeScope.refs(validated)) {
							if (!allowed.has(refId)) {
								return {
									...nodeNotFoundForScope(refId, context.scope),
									metadata: {
										executionTimeMs: Date.now() - startTime,
										traceId: context.traceId,
									},
								} as CommandResult<TOutput>;
							}
						}
					}
				}
			}

			try {
				const result = await command.handler(validation.data, execContext);
				return {
					...result,
					metadata: {
						...result.metadata,
						executionTimeMs: Date.now() - startTime,
						traceId: context.traceId,
					},
				} as CommandResult<TOutput>;
			} catch (error) {
				if (resolvedBoundScope && error instanceof InheritanceResolutionError) {
					return {
						success: false,
						error: {
							code: 'CIRCULAR_REFERENCE',
							message: sanitizeResolutionError(error, resolvedBoundScope),
							suggestion: 'Remove the copy or include that creates the loop, then try again',
							retryable: false,
						},
						metadata: {
							executionTimeMs: Date.now() - startTime,
							traceId: context.traceId,
						},
					};
				}
				throw error;
			}
		} catch (error) {
			return {
				success: false,
				error: {
					code: 'INTERNAL_ERROR',
					message: error instanceof Error ? error.message : 'Unknown error',
					suggestion: `Report '${name}' with its trace id; run it again only if the cause was passing, such as a dropped connection`,
					retryable: false,
				},
				metadata: {
					executionTimeMs: Date.now() - startTime,
					traceId: context.traceId,
				},
			};
		}
	}

	/**
	 * Generate documentation for all commands
	 */
	generateDocs(): string {
		const categories = new Map<string, Array<{ name: string; description: string }>>();

		for (const cmd of this.commands.values()) {
			const category = categories.get(cmd.category) || [];
			category.push({ name: cmd.name, description: cmd.description });
			categories.set(cmd.category, category);
		}

		let docs = '# Violet Design Commands\n\n';

		for (const [category, commands] of categories) {
			docs += `## ${category}\n\n`;
			for (const cmd of commands) {
				docs += `### \`${cmd.name}\`\n\n${cmd.description}\n\n`;
			}
		}

		return docs;
	}
}

/**
 * Global command registry instance
 */
export const registry = new CommandRegistry();
