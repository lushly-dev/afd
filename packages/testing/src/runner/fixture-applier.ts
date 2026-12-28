/**
 * @lushly-dev/afd-testing - Browser-safe fixture applier
 *
 * Applies already-loaded fixture data to an application through its adapter
 * and a command handler. Contains no Node.js built-in imports so it can run
 * directly inside a browser page or worker as well as in Node.js.
 */

import type { Clock } from '@lushly-dev/afd-core';
import { type CommandResult, failure } from '@lushly-dev/afd-core/result';
import { genericAdapter } from '../adapters/generic.js';
import { detectAdapter } from '../adapters/registry.js';
import { todoAdapter } from '../adapters/todo.js';
import type { AdapterContext, AppAdapter } from '../adapters/types.js';

// ============================================================================
// Types
// ============================================================================

/** A single record to seed into a plugin's record store. */
export type PluginRecordSeed = Record<string, unknown>;

/**
 * Plugin records keyed by plugin or plugin/kind identifier:
 * either `{ "ideas/idea": [...] }` or `{ ideas: { idea: [...] } }`.
 */
export type PluginRecordsFixture = Record<
	string,
	PluginRecordSeed[] | Record<string, PluginRecordSeed[]>
>;

/** A document or entry to seed into a workspace collection. */
export interface CollectionEntrySeed {
	/** Relative path or identifier within the collection */
	path?: string;
	/** Document or record content */
	content?: unknown;
	/** Optional entry metadata */
	metadata?: Record<string, unknown>;
	/** Additional collection-specific fields */
	[key: string]: unknown;
}

/** Workspace collection definition in a fixture. */
export interface CollectionFixture {
	/** Whether the collection is marked as the person's own */
	own?: boolean;
	/** Entries to seed into the collection */
	entries?: CollectionEntrySeed[];
	/** Additional collection properties */
	[key: string]: unknown;
}

/** Workspace collections keyed by collection name. */
export type WorkspaceCollectionsFixture = Record<string, CollectionEntrySeed[] | CollectionFixture>;

/**
 * Generic fixture data structure.
 * App-specific fixtures extend this with their own fields.
 */
export interface FixtureData {
	/** Schema identifier */
	$schema?: string;

	/** Target application */
	app?: string;

	/** Fixture format version */
	version?: string;

	/** Human-readable description */
	description?: string;

	/** Explicit setup commands to run */
	setup?: Array<{ command: string; input?: Record<string, unknown> }>;

	/** Plugin records to seed, keyed by plugin or plugin/kind */
	pluginRecords?: PluginRecordsFixture;

	/** Workspace collections to seed, keyed by collection name */
	collections?: WorkspaceCollectionsFixture;

	/** App-specific data */
	[key: string]: unknown;
}

/**
 * Applied command with its input data.
 */
export interface AppliedCommand {
	/** Command name */
	command: string;

	/** Input data passed to command (if any) */
	input?: Record<string, unknown>;
}

/**
 * Result from applying a fixture.
 */
export interface ApplyFixtureResult {
	/** Whether every fixture command succeeded */
	success: boolean;

	/** Error message if failed, naming the failing command and its error code */
	error?: string;

	/** Commands that were applied with their inputs */
	appliedCommands: AppliedCommand[];

	/** Warnings reported by the fixture adapter */
	warnings?: string[];
}

/**
 * Executes one fixture command. Must return the command's real
 * `CommandResult`: a failed result fails the fixture.
 */
export type FixtureCommandHandler = (
	command: string,
	input?: Record<string, unknown>,
	context?: { signal?: AbortSignal; clock?: Clock }
) => Promise<CommandResult<unknown>>;

/** Optional hook for seeding `fixture.pluginRecords` directly into a host/store. */
export type PluginRecordSeedingHook = (
	pluginKey: string,
	records: PluginRecordSeed[],
	context: {
		kind?: string;
		handler: FixtureCommandHandler;
		signal?: AbortSignal;
		clock?: Clock;
	}
) => Promise<void> | Promise<CommandResult<unknown> | AppliedCommand[]>;

/** Optional hook for seeding `fixture.collections` directly into a workspace. */
export type CollectionSeedingHook = (
	collectionName: string,
	collection: CollectionFixture,
	context: {
		handler: FixtureCommandHandler;
		signal?: AbortSignal;
		clock?: Clock;
	}
) => Promise<void> | Promise<CommandResult<unknown> | AppliedCommand[]>;

/**
 * Options for applying a fixture.
 */
export interface ApplyFixtureOptions {
	/** Specific adapter to use (overrides detection) */
	adapter?: AppAdapter;
	/** Working directory */
	cwd?: string;
	/** Environment variables */
	env?: Record<string, string>;
	/** Stops applying fixture commands once aborted */
	signal?: AbortSignal;
	/** Optional scenario clock passed to fixture commands and seeding hooks */
	clock?: Clock;
	/** Optional hook for seeding `fixture.pluginRecords` directly */
	onPluginRecords?: PluginRecordSeedingHook;
	/** Optional hook for seeding `fixture.collections` directly */
	onCollections?: CollectionSeedingHook;
	/** Fallback command name for `fixture.pluginRecords` (default: `'fixture-seed-records'`) */
	pluginRecordsCommand?: string;
	/** Fallback command name for `fixture.collections` (default: `'fixture-seed-collection'`) */
	collectionsCommand?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ============================================================================
// Adapter Selection & Validation
// ============================================================================

/**
 * Pick the adapter for a fixture: a registered adapter for its `app`, the
 * built-in todo adapter for `app: "todo"`, or the generic adapter for a
 * fixture with `setup`, `data`, `pluginRecords` or `collections`.
 */
function resolveFixtureAdapter(data: FixtureData): AppAdapter | undefined {
	const registered = detectAdapter(data);
	if (registered) return registered;
	if (data.app === todoAdapter.name) return todoAdapter;
	if (
		Array.isArray(data.setup) ||
		Array.isArray(data.data) ||
		isPlainRecord(data.pluginRecords) ||
		isPlainRecord(data.collections)
	) {
		return genericAdapter;
	}
	return undefined;
}

function noAdapterError(data: FixtureData): string {
	return typeof data.app === 'string'
		? `No fixture adapter for app '${data.app}'. Register one with registerAdapter(), or list the commands to run in a 'setup' array.`
		: "Fixture has nothing to apply: set 'app' to an app with a registered adapter, or list the commands to run in a 'setup' array.";
}

/**
 * Validate merged fixture data using its resolved adapter.
 */
export async function validateWithAdapter(data: FixtureData): Promise<string | undefined> {
	const adapter = resolveFixtureAdapter(data);
	if (!adapter) {
		return noAdapterError(data);
	}
	const validation = await adapter.fixture.validate?.(data);
	if (validation && !validation.valid) {
		return `Invalid fixture: ${(validation.errors ?? ['failed validation']).join('; ')}`;
	}
	return undefined;
}

// ============================================================================
// Fixture Application
// ============================================================================

function isCommandResult(value: unknown): value is CommandResult<unknown> {
	return (
		typeof value === 'object' &&
		value !== null &&
		typeof (value as { success?: unknown }).success === 'boolean'
	);
}

function describeFailure(command: string, result: CommandResult<unknown>): string {
	const error = result.error;
	const detail = error ? `${error.code}: ${error.message}` : 'the command reported success: false';
	return `Fixture command '${command}' failed with ${detail}`;
}

/**
 * Apply fixture data to a system via commands.
 *
 * Data that isn't an object is an error, and nothing is applied.
 * The adapter is chosen by `resolveFixtureAdapter` (or `options.adapter`).
 * Each command's real `CommandResult` is passed to the adapter; the first
 * failed command fails the whole application, and adapter warnings are
 * returned in `warnings`.
 *
 * @param data - Loaded fixture data
 * @param handler - Command execution function returning a `CommandResult`
 * @param options - Application options
 * @returns Result of fixture application
 */
export async function applyFixture(
	data: FixtureData,
	handler: FixtureCommandHandler,
	options: ApplyFixtureOptions = {}
): Promise<ApplyFixtureResult> {
	if (!isPlainRecord(data)) {
		return { success: false, error: 'Fixture must be an object', appliedCommands: [] };
	}

	const adapter = options.adapter ?? resolveFixtureAdapter(data);
	if (!adapter) {
		return { success: false, error: noAdapterError(data), appliedCommands: [] };
	}

	const executed: AppliedCommand[] = [];
	const executedWithResults: Array<{
		command: string;
		input?: Record<string, unknown>;
		result: CommandResult<unknown>;
	}> = [];
	let firstFailure: string | undefined;

	const handlerContext =
		options.clock !== undefined
			? { signal: options.signal, clock: options.clock }
			: { signal: options.signal };

	const wrappedHandler: FixtureCommandHandler = async (command, input, _ctx) => {
		options.signal?.throwIfAborted();
		const returned: unknown = await handler(command, input, handlerContext);
		executed.push({ command, input });
		const result = isCommandResult(returned)
			? returned
			: failure({
					code: 'INVALID_COMMAND_RESULT',
					message: 'the handler did not return a CommandResult',
					suggestion: 'Return success(...) or failure(...) from the fixture command handler',
				});
		executedWithResults.push({ command, input, result });
		if (!result.success && firstFailure === undefined) {
			firstFailure = describeFailure(command, result);
		}
		return result;
	};

	const context: AdapterContext = {
		cli: adapter.cli.command,
		handler: async (command, input) => wrappedHandler(command, input, handlerContext),
		cwd: options.cwd,
		env: options.env,
		pluginRecordsCommand: options.pluginRecordsCommand,
		collectionsCommand: options.collectionsCommand,
		...(options.onPluginRecords
			? {
					onPluginRecords: async (pluginKey, records, kind) => {
						options.signal?.throwIfAborted();
						const before = executedWithResults.length;
						const hookResult = await options.onPluginRecords?.(pluginKey, records, {
							kind,
							handler: wrappedHandler,
							signal: options.signal,
							...(options.clock !== undefined ? { clock: options.clock } : {}),
						});
						if (isCommandResult(hookResult) && !hookResult.success && firstFailure === undefined) {
							firstFailure = describeFailure(
								options.pluginRecordsCommand ?? `pluginRecords:${pluginKey}`,
								hookResult
							);
						}
						if (hookResult !== undefined) {
							return hookResult;
						}
						const recorded = executedWithResults.slice(before);
						return recorded.length > 0 ? recorded : undefined;
					},
				}
			: {}),
		...(options.onCollections
			? {
					onCollections: async (collectionName, collection) => {
						options.signal?.throwIfAborted();
						const before = executedWithResults.length;
						const hookResult = await options.onCollections?.(
							collectionName,
							collection as CollectionFixture,
							{
								handler: wrappedHandler,
								signal: options.signal,
								...(options.clock !== undefined ? { clock: options.clock } : {}),
							}
						);
						if (isCommandResult(hookResult) && !hookResult.success && firstFailure === undefined) {
							firstFailure = describeFailure(
								options.collectionsCommand ?? `collections:${collectionName}`,
								hookResult
							);
						}
						if (hookResult !== undefined) {
							return hookResult;
						}
						const recorded = executedWithResults.slice(before);
						return recorded.length > 0 ? recorded : undefined;
					},
				}
			: {}),
	};

	try {
		const adapterResult = await adapter.fixture.apply(data, context);
		const warnings =
			adapterResult.warnings && adapterResult.warnings.length > 0
				? adapterResult.warnings
				: undefined;
		const appliedCommands = adapterResult.appliedCommands.map((cmd) => ({
			command: cmd.command,
			input: cmd.input,
		}));
		if (firstFailure === undefined) {
			const failedCmd = adapterResult.appliedCommands.find(
				(cmd) => cmd.result && !cmd.result.success
			);
			if (failedCmd?.result) {
				firstFailure = describeFailure(failedCmd.command, failedCmd.result);
			}
		}
		return {
			success: firstFailure === undefined,
			...(firstFailure !== undefined ? { error: firstFailure } : {}),
			appliedCommands,
			...(warnings ? { warnings } : {}),
		};
	} catch (err) {
		return {
			success: false,
			error: firstFailure ?? (err instanceof Error ? err.message : String(err)),
			appliedCommands: executed,
		};
	}
}
