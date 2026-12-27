/**
 * @fileoverview Browser-safe entry point: `@lushly-dev/afd-testing/browser`
 *
 * Exposes the scenario run loop (`runScenario`), expectation evaluation
 * (`evaluateResult`, `evaluateStep`), fixture application (`applyFixture`),
 * step reference resolution (`resolveStepReferences`), surface validation
 * (`validateCommandSurface`), and scenario/report/adapter types without loading any Node.js built-in (`node:fs`, `node:path`,
 * `node:child_process`) or YAML/file-system loader.
 *
 * Import from here when driving scenarios inside a browser page, web worker,
 * or webview (for example Specimen's `afd` runner). Node.js code parses scenario
 * files and loads fixture JSON on disk, then hands the parsed objects to this
 * entry in the browser.
 *
 * The root entry (`@lushly-dev/afd-testing`) re-exports everything below plus
 * the Node.js file loaders, CLI executor, commands and MCP testing server.
 *
 * Module-graph rule: nothing reachable from this file may import a Node.js
 * built-in, the root `@lushly-dev/afd-core` entry (only `@lushly-dev/afd-core/result`,
 * `@lushly-dev/afd-core/errors`, and `@lushly-dev/afd-core/internal/timer` at runtime),
 * `@lushly-dev/afd-server`, `yaml` or `zod`. `browser.test.ts` bundles this entry with
 * esbuild for the browser to enforce this.
 *
 * @packageDocumentation
 */

// Type-only exports are erased from emitted JavaScript and add nothing to the runtime graph.
export type { CommandError, CommandResult } from '@lushly-dev/afd-core';
export { failure, isFailure, isSuccess, success } from '@lushly-dev/afd-core/result';

// App adapters (browser-safe registry and built-in adapters used by applyFixture)
export type {
	AdapterContext,
	AdapterRegistry,
	AdapterRegistryOptions,
	AppAdapter,
	AppliedCommand as AdapterAppliedCommand,
	ApplyFixtureResult as AdapterApplyFixtureResult,
	CliConfig as AdapterCliConfig,
	CommandHandler as AdapterCommandHandler,
	CommandsConfig,
	ErrorsConfig,
	FixtureApplicator,
	FixtureConfig as AdapterFixtureConfig,
	FixtureResetter,
	FixtureValidationResult,
	FixtureValidator,
	JobsConfig,
} from './adapters/index.js';
export {
	createAdapterRegistry,
	createGenericAdapter,
	createTodoAdapter,
	detectAdapter,
	type GenericAdapterOptions,
	genericAdapter,
	getAdapter,
	getGlobalRegistry,
	listAdapters,
	registerAdapter,
	resetGlobalRegistry,
	setGlobalRegistry,
	type TodoFixture,
	type TodoSeed,
	todoAdapter,
} from './adapters/index.js';

// Command coverage helper (browser-safe)
export type {
	ScenarioCommandReference,
	ScenarioCoverageCheckResult,
} from './commands/coverage-check.js';
export { checkScenarioCoverage } from './commands/coverage-check.js';

// Evaluator
export type { EvaluationResult } from './runner/evaluator.js';
export { evaluateResult } from './runner/evaluator.js';

// Fixture applier (without Node file-system loader)
export type {
	AppliedCommand,
	ApplyFixtureOptions,
	ApplyFixtureResult,
	CollectionEntrySeed,
	CollectionFixture,
	CollectionSeedingHook,
	FixtureCommandHandler,
	FixtureData,
	PluginRecordSeed,
	PluginRecordSeedingHook,
	PluginRecordsFixture,
	WorkspaceCollectionsFixture,
} from './runner/fixture-applier.js';
export { applyFixture } from './runner/fixture-applier.js';

// Scenario run loop
export type {
	ExecutedStepOutcome,
	ExecutedStepResult,
	ExecuteScenarioOptions,
	RunConfig,
	ScenarioHooks,
	SetupOutcome,
	StepExecutionContext,
} from './runner/scenario-runner.js';
export {
	createTimeoutReason,
	determineOutcome,
	evaluateStep,
	normalizeStepActor,
	runScenario,
} from './runner/scenario-runner.js';

// Step references
export {
	getValueAtPath,
	resolveExpectationReferences,
	resolveStepReferences,
	resolveStepReferencesInValue,
	StepReferenceError,
} from './runner/step-references.js';

// Surface validation (browser-safe): the cross-command checks a shell runs on an app it builds without a
// process, as Loam's `app-check` does for a draft (Loam's phase 7 specification, section 9).
export type {
	SurfaceCommand,
	SurfaceFinding,
	SurfaceRule,
	SurfaceValidationOptions,
	SurfaceValidationResult,
	SurfaceValidationSummary,
} from './surface/types.js';
export { validateCommandSurface } from './surface/validate.js';

// Matchers
export {
	type FindExpectationProblemsOptions,
	findExpectationProblems,
	InvalidExpectationError,
	isAssertionMatcher,
} from './types/matchers.js';

// Report types and helpers
export type {
	AssertionResult,
	EnvironmentInfo,
	ScenarioError,
	ScenarioOutcome,
	ScenarioResult,
	StepError,
	StepOutcome,
	StepResult,
	TestReport,
	TestSummary,
	VerificationQueryResult,
	VerificationResult,
} from './types/report.js';
export {
	calculateSummary,
	createEmptySummary,
	createStepError,
	isScenarioResult,
	isStepResult,
} from './types/report.js';

// Scenario types
export type {
	AssertionMatcher,
	AssertionValue,
	CollectionExpectation,
	Expectation,
	FixtureConfig,
	FollowExpectation,
	Scenario,
	Step,
	StepActor,
	Verification,
} from './types/scenario.js';
export { isScenario, UNSUPPORTED_SCENARIO_FIELDS } from './types/scenario.js';
