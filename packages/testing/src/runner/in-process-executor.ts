/**
 * @lushly-dev/afd-testing - In-process scenario executor
 *
 * Runs scenario steps by calling a command handler directly (no CLI
 * subprocess). Supports fixtures, step references, dry runs, timeouts and
 * cancellation through the shared scenario run loop.
 */

import { dirname } from 'node:path';
import {
	AFD_IDEMPOTENCY_KEY_META_KEY,
	type CommandContext,
	type CommandResult,
} from '@lushly-dev/afd-core';
import type { ScenarioResult } from '../types/report.js';
import { createStepError } from '../types/report.js';
import type { Scenario, Step } from '../types/scenario.js';
import {
	applyFixture,
	type CollectionSeedingHook,
	type FixtureData,
	loadFixture,
	type PluginRecordSeedingHook,
} from './fixture-loader.js';
import {
	type ExecutedStepResult,
	type ExecuteScenarioOptions,
	evaluateStep,
	runScenario,
	type ScenarioHooks,
	type SetupOutcome,
	type StepExecutionContext,
} from './scenario-runner.js';

/**
 * Command handler function signature for in-process execution.
 *
 * The optional third argument carries the run's `AbortSignal`, so a handler
 * can stop work when a scenario times out or is cancelled. For scenario steps it
 * also carries `actor` (`{ kind: 'test' }` unless configured) and any `context`
 * from the executor config, such as a fixed `clock` or a seeded `random`.
 *
 * The optional fourth argument is a step's `meta`: the `_meta` values its call carries, keyed by
 * `_meta` key, a fresh copy per call. A handler that forwards calls over MCP sends them as the
 * request's `_meta`. For a direct caller the executor also sets `context.idempotencyKey` from
 * `dev.afd/idempotencyKey`, as an in-process caller delivers a key (`spec/idempotency.md`, K1).
 */
export type CommandHandler = (
	command: string,
	input?: Record<string, unknown>,
	context?: CommandContext,
	meta?: Record<string, unknown>
) => Promise<CommandResult<unknown>>;

/**
 * Executor config for in-process mode.
 */
export interface InProcessExecutorConfig extends ScenarioHooks {
	/** Command handler function */
	handler: CommandHandler;

	/** Stop on first failure */
	stopOnFailure?: boolean;

	/**
	 * Context passed to the handler for every scenario step, e.g.
	 * `{ clock: fixedClock('2026-01-01'), random: seededRandom('abc') }`. Its `actor`
	 * defaults to `{ kind: 'test' }`; the run's `signal` always wins.
	 */
	context?: CommandContext;

	/**
	 * Base path for resolving relative fixture paths of scenarios that were not
	 * parsed from a file. Scenarios from `parseScenarioFile` resolve fixtures
	 * against their own directory.
	 */
	basePath?: string;

	/**
	 * Reject fixture files that resolve outside this directory (used to
	 * sandbox evaluations started through the MCP tools).
	 */
	fixtureRoot?: string;

	/**
	 * Dry run mode - validate scenario structure without executing commands.
	 * Useful for CI validation and pre-flight checks.
	 */
	dryRun?: boolean;

	/** Fixture loaded callback with the applied commands and any adapter warnings */
	onFixtureLoaded?: (
		fixture: FixtureData,
		appliedCommands: Array<{ command: string; input?: unknown }>,
		warnings: string[]
	) => void;

	/** Optional hook for seeding `fixture.pluginRecords` directly */
	onPluginRecords?: PluginRecordSeedingHook;

	/** Optional hook for seeding `fixture.collections` directly */
	onCollections?: CollectionSeedingHook;

	/** Fallback command name for `fixture.pluginRecords` */
	pluginRecordsCommand?: string;

	/** Fallback command name for `fixture.collections` */
	collectionsCommand?: string;

	/**
	 * Whether the handler honours per-step `actor` and `clock` (default: `true`).
	 * Remote MCP adapters set this to `false` so scenarios declaring them fail closed.
	 */
	supportsActorAndClock?: boolean;
}

/**
 * Executor that runs commands in-process (no CLI subprocess).
 * Useful for faster unit testing of scenarios.
 *
 * Supports:
 * - Fixture loading and application (a failed fixture command fails the scenario)
 * - Step references (${{ steps[0].data.id }}); unresolved references are errors
 * - Per-step `actor`, deterministic scenario `clock`, and `advanceClockMs`
 * - Scenario `timeout` and cancellation through `execute(scenario, { signal })`
 * - Dry run mode for validation without execution
 */
export class InProcessExecutor {
	private handler: CommandHandler;
	private config: Omit<InProcessExecutorConfig, 'handler'>;

	constructor(config: InProcessExecutorConfig) {
		this.handler = config.handler;
		this.config = {
			stopOnFailure: config.stopOnFailure ?? true,
			basePath: config.basePath,
			fixtureRoot: config.fixtureRoot,
			context: config.context,
			dryRun: config.dryRun ?? false,
			beforeStep: config.beforeStep,
			afterStep: config.afterStep,
			onStepComplete: config.onStepComplete,
			onScenarioStart: config.onScenarioStart,
			onScenarioComplete: config.onScenarioComplete,
			onFixtureLoaded: config.onFixtureLoaded,
			onPluginRecords: config.onPluginRecords,
			onCollections: config.onCollections,
			pluginRecordsCommand: config.pluginRecordsCommand,
			collectionsCommand: config.collectionsCommand,
			supportsActorAndClock: config.supportsActorAndClock,
		};
	}

	/**
	 * Execute a scenario in-process.
	 * If dryRun is true, validates scenario structure without executing commands.
	 */
	async execute(scenario: Scenario, options: ExecuteScenarioOptions = {}): Promise<ScenarioResult> {
		const { fixture } = scenario;
		return runScenario(scenario, {
			stopOnFailure: this.config.stopOnFailure ?? true,
			dryRun: this.config.dryRun,
			signal: options.signal,
			clock: this.config.context?.clock,
			actor: this.config.context?.actor ?? { kind: 'test' },
			scope: this.config.context?.scope,
			supportsActorAndClock: this.config.supportsActorAndClock,
			beforeStep: this.config.beforeStep,
			afterStep: this.config.afterStep,
			onStepComplete: this.config.onStepComplete,
			onScenarioStart: this.config.onScenarioStart,
			onScenarioComplete: this.config.onScenarioComplete,
			setup: fixture
				? (signal, setupContext) => this.setupFixture(scenario, signal, setupContext)
				: undefined,
			runStep: (step, stepId, signal, stepContext) =>
				this.runStep(step, stepId, signal, stepContext),
		});
	}

	private async runStep(
		step: Step,
		stepId: string,
		signal: AbortSignal,
		stepContext?: StepExecutionContext
	): Promise<ExecutedStepResult> {
		const startTime = Date.now();
		let commandResult: CommandResult<unknown>;
		const baseActor = this.config.context?.actor;
		const stepActor =
			stepContext?.actor !== undefined
				? { ...stepContext.actor }
				: typeof step.actor === 'string'
					? { kind: step.actor }
					: step.actor !== undefined
						? { ...step.actor }
						: baseActor !== undefined
							? { ...baseActor }
							: { kind: 'test' as const };
		const rawScope =
			stepContext?.scope !== undefined
				? stepContext.scope
				: step.scope !== undefined
					? step.scope
					: this.config.context?.scope;
		const stepScope =
			rawScope !== undefined && typeof rawScope === 'object' && rawScope !== null
				? structuredClone(rawScope)
				: rawScope;
		const meta = step.meta !== undefined ? structuredClone(step.meta) : undefined;
		const key = meta?.[AFD_IDEMPOTENCY_KEY_META_KEY];
		const context: CommandContext = {
			...this.config.context,
			actor: stepActor,
			...(stepScope !== undefined ? { scope: stepScope } : {}),
			...(stepContext?.clock !== undefined ? { clock: stepContext.clock } : {}),
			// As sent: the engine checks the key's form (K2)
			...(key !== undefined && key !== null ? { idempotencyKey: key as string } : {}),
			signal,
		};
		try {
			// A step without meta calls the handler as it always has
			commandResult =
				meta !== undefined
					? await this.handler(step.command, step.input, context, meta)
					: await this.handler(step.command, step.input, context);
		} catch (err) {
			return {
				stepId,
				command: step.command,
				outcome: 'error',
				durationMs: Date.now() - startTime,
				error: createStepError('command_failed', err instanceof Error ? err.message : String(err)),
				assertions: [],
			};
		}
		return evaluateStep(step, stepId, commandResult, Date.now() - startTime);
	}

	/**
	 * Load the scenario's fixture and, unless this is a dry run, apply it.
	 */
	private async setupFixture(
		scenario: Scenario,
		signal: AbortSignal,
		setupContext?: StepExecutionContext
	): Promise<SetupOutcome> {
		if (!scenario.fixture) {
			return {};
		}
		const loadResult = await loadFixture(scenario.fixture, {
			basePath: scenario.sourcePath ? dirname(scenario.sourcePath) : this.config.basePath,
			rootDir: this.config.fixtureRoot,
		});
		if (!loadResult.success) {
			const prefix = this.config.dryRun ? 'Fixture validation failed' : 'Fixture failed to load';
			return { error: `${prefix}: ${loadResult.error}` };
		}
		if (this.config.dryRun) {
			return {};
		}

		const applyResult = await applyFixture(loadResult.data, this.handler, {
			signal,
			...(setupContext?.clock !== undefined ? { clock: setupContext.clock } : {}),
			...(this.config.onPluginRecords ? { onPluginRecords: this.config.onPluginRecords } : {}),
			...(this.config.onCollections ? { onCollections: this.config.onCollections } : {}),
			...(this.config.pluginRecordsCommand
				? { pluginRecordsCommand: this.config.pluginRecordsCommand }
				: {}),
			...(this.config.collectionsCommand
				? { collectionsCommand: this.config.collectionsCommand }
				: {}),
		});
		const warnings = applyResult.warnings ?? [];
		if (!applyResult.success) {
			return { error: applyResult.error ?? 'Fixture failed to apply', warnings };
		}

		this.config.onFixtureLoaded?.(loadResult.data, applyResult.appliedCommands, warnings);
		return { warnings };
	}
}

/**
 * Create an in-process scenario executor.
 */
export function createInProcessExecutor(config: InProcessExecutorConfig): InProcessExecutor {
	return new InProcessExecutor(config);
}
