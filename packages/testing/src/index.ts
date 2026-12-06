/**
 * @fileoverview @lushly-dev/afd-testing - Testing utilities for Agent-First Development
 *
 * This package provides utilities for testing AFD commands:
 *
 * - **Validators**: Validate command results and definitions
 * - **Test Helpers**: Easy command testing with validation
 * - **Assertions**: Custom assertions for command results
 * - **Mock Server**: In-memory MCP server for testing
 * - **Scenarios**: JTBD scenario-based workflow testing
 *
 * @packageDocumentation
 */

// Assertions
export {
	assertAiResult,
	assertConfidence,
	assertErrorCode,
	assertFailure,
	assertHasPlan,
	assertHasReasoning,
	assertHasSources,
	assertHasSuggestion,
	assertRetryable,
	assertStepStatus,
	assertSuccess,
} from './assertions.js';
// Mock server
export { createMockServer, MockMcpServer, type MockServerOptions } from './mock-server.js';
// Test helpers
export {
	type CommandTestResult,
	createDirectTestRegistry,
	createFailureCommand,
	createMockCommand,
	createSuccessCommand,
	createTestContext,
	createTestRegistry,
	type DirectTestRegistryOptions,
	type TestContext,
	testCommand,
	testCommandDefinition,
	testCommandMultiple,
} from './test-helpers.js';
// Validators
export {
	type ResultValidationOptions,
	type ValidationError,
	type ValidationResult,
	type ValidationWarning,
	validateCommandDefinition,
	validateError,
	validateResult,
} from './validators.js';

// ============================================================================
// Scenario Testing (JTBD)
// ============================================================================

// YAML parser
export type { ParseError, ParseResult, ParseSuccess } from './parsers/yaml.js';
export {
	parseScenarioFile,
	parseScenarioFiles,
	parseScenarioString,
} from './parsers/yaml.js';
// CLI wrapper
export type {
	CliConfig,
	ExecuteError,
	ExecuteOptions,
	ExecuteResult,
	ExecuteSuccess,
} from './runner/cli-wrapper.js';
export { CliWrapper, createCliWrapper } from './runner/cli-wrapper.js';
// Evaluator
export type { EvaluationResult } from './runner/evaluator.js';
export { evaluateResult } from './runner/evaluator.js';
// Executor
export type {
	CommandHandler,
	ExecuteScenarioOptions,
	ExecutorConfig,
	InProcessExecutorConfig,
	ScenarioValidationResult,
} from './runner/executor.js';
export {
	createExecutor,
	createInProcessExecutor,
	InProcessExecutor,
	ScenarioExecutor,
	validateScenario,
} from './runner/executor.js';
// Fixture loader
export type {
	AppliedCommand,
	ApplyFixtureOptions,
	ApplyFixtureResult,
	CollectionEntrySeed,
	CollectionFixture,
	CollectionSeedingHook,
	FixtureCommandHandler,
	FixtureData,
	LoadFixtureOptions,
	LoadFixtureResult,
	PluginRecordSeed,
	PluginRecordSeedingHook,
	PluginRecordsFixture,
	WorkspaceCollectionsFixture,
} from './runner/fixture-loader.js';
export { applyFixture, loadFixture } from './runner/fixture-loader.js';
// Reporter
export type { ReporterConfig } from './runner/reporter.js';
export {
	createJsonReporter,
	createReporter,
	createVerboseReporter,
	TerminalReporter,
} from './runner/reporter.js';
// Scenario run loop
export type {
	ExecutedStepOutcome,
	ExecutedStepResult,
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
export {
	type FindExpectationProblemsOptions,
	findExpectationProblems,
	InvalidExpectationError,
	isAssertionMatcher,
} from './types/matchers.js';
// Report types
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
	StepScope,
	Verification,
} from './types/scenario.js';
export { isScenario, UNSUPPORTED_SCENARIO_FIELDS } from './types/scenario.js';

// ============================================================================
// App Adapters (Phase 4)
// ============================================================================

// Adapter types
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
// Registry
// Generic adapter
// Todo adapter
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

// ============================================================================
// Scenario Commands (Phase 2)
// ============================================================================

// scenario-coverage
export type {
	CommandCoverage,
	CoverageSummary,
	ErrorCoverage,
	JobCoverage,
	ScenarioCoverageInput,
	ScenarioCoverageOutput,
} from './commands/coverage.js';
export { scenarioCoverage } from './commands/coverage.js';
export type {
	ScenarioCommandReference,
	ScenarioCoverageCheckResult,
} from './commands/coverage-check.js';
export { checkScenarioCoverage } from './commands/coverage-check.js';
export { formatCoverageMarkdown, formatCoverageTerminal } from './commands/coverage-format.js';
// scenario-create
export type {
	ScenarioCreateInput,
	ScenarioCreateOutput,
	ScenarioStepInput,
} from './commands/create.js';
export { scenarioCreate } from './commands/create.js';
export { listTemplates } from './commands/create-templates.js';
// scenario-evaluate
export type {
	ScenarioEvaluateInput,
	ScenarioEvaluateOutput,
} from './commands/evaluate.js';
export { scenarioEvaluate } from './commands/evaluate.js';
export { formatJunit, formatMarkdown, formatTerminal } from './commands/evaluate-format.js';
// scenario-list
export type {
	ScenarioListInput,
	ScenarioListOutput,
	ScenarioParseFailure,
	ScenarioSummary,
} from './commands/list.js';
export { formatScenarioTable, scenarioList } from './commands/list.js';

// scenario-suggest (Phase 3)
export type {
	ScenarioSuggestInput,
	ScenarioSuggestion,
	ScenarioSuggestOutput,
	SuggestionContext,
} from './commands/suggest.js';
export { scenarioSuggest } from './commands/suggest.js';

// ============================================================================
// MCP Integration (Phase 3)
// ============================================================================

// Agent Hints
export {
	type AgentEnhancedResult,
	type AgentHints,
	enhanceWithAgentHints,
	generateAgentHints,
	generateCoverageHints,
	generateTestReportHints,
} from './mcp/hints.js';
// MCP Server
export {
	createMcpTestingServer,
	type JsonRpcError,
	type JsonRpcRequest,
	type JsonRpcResponse,
	type McpTestingServer,
	type McpTestingServerOptions,
	runStdioServer,
} from './mcp/server.js';
// MCP Tools
export { generateTools, getTool, type McpTool } from './mcp/tool-schemas.js';
export {
	createToolRegistry,
	executeTool,
	type RegisteredTool,
	type ToolExecutionContext,
	type ToolHandler,
} from './mcp/tools.js';

// ============================================================================
// Surface Validation (Semantic Quality)
// ============================================================================

export type {
	ComplexityBreakdown,
	ComplexityResult,
	DescriptionQualityOptions,
	InjectionMatch,
	InjectionPattern,
	SchemaOverlapResult,
	SimilarityMatrix,
	SimilarityOptions,
	SimilarityPair,
	SkillLimitFinding,
	SkillLimitRule,
	SkillManifestEntry,
	SkillManifestResource,
	SurfaceCommand,
	SurfaceFinding,
	SurfaceRule,
	SurfaceValidationOptions,
	SurfaceValidationResult,
	SurfaceValidationSummary,
} from './surface/index.js';
export {
	buildSimilarityMatrix,
	CLAUDE_CODE_SKILL_LIMITS,
	CLAUDE_CODE_SOURCE,
	checkClaudeCodeSkillLimits,
	checkDescriptionInjection,
	checkDescriptionQuality,
	checkInjection,
	checkMissingCategory,
	checkMissingContext,
	checkMissingIdempotency,
	checkMissingOutputSchema,
	checkNamingCollision,
	checkNamingConvention,
	checkOrphanedCategory,
	checkSchemaComplexity,
	checkSchemaOverlap,
	checkSimilarDescriptions,
	commandParametersToJsonSchema,
	compareSchemas,
	computeComplexity,
	cosineSimilarity,
	DESCRIPTION_VERBS,
	INJECTION_PATTERNS,
	validateCommandSurface,
} from './surface/index.js';

// ============================================================================
// Re-export core types commonly used in testing
// ============================================================================

export {
	type Actor,
	type Clock,
	type CommandDefinition,
	type CommandError,
	type CommandResult,
	failure,
	fixedClock,
	isFailure,
	isSuccess,
	type ManualClock,
	type RandomSource,
	seededRandom,
	success,
} from '@lushly-dev/afd-core';
