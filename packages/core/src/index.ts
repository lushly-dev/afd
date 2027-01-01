/**
 * @fileoverview @lushly-dev/afd-core - Core types and utilities for Agent-First Development
 *
 * This package provides the foundational types used across all AFD packages:
 *
 * - **CommandResult**: Standard result type with UX-enabling fields
 * - **CommandError**: Actionable error structure
 * - **CommandDefinition**: Full command schema with handler
 * - **BatchResult**: Batch execution with aggregated confidence
 * - **StreamChunk**: Streaming results with progress feedback
 * - **MCP types**: Model Context Protocol types for agent communication
 *
 * @packageDocumentation
 */

// Actor and context defaults
export type { Actor, ActorKind, ContextDefaults } from './actor.js';
export { ACTOR_KINDS, isActor, isActorKind, withContextDefaults } from './actor.js';
// Pre-execution approval policy
export type { ApprovalDecision, ApprovalPolicy } from './approval.js';
export { approvalMode } from './approval.js';
// What a person must be able to read before approving (the approval display rules)
export type { ApprovalDisplay, ApprovalDisplayRefusal } from './approval-display.js';
export {
	APPROVAL_DISPLAY_LIMITS,
	approvalDisplay,
	hidesCharacters,
	isHiddenCodePoint,
} from './approval-display.js';
// Batch types
export type {
	BatchCommand,
	BatchCommandResult,
	BatchOptions,
	BatchRequest,
	BatchResult,
	BatchSummary,
	BatchTiming,
	BatchWarning,
} from './batch.js';
export {
	calculateBatchConfidence,
	createBatchRequest,
	createBatchResult,
	createFailedBatchResult,
	isBatchCommand,
	isBatchRequest,
	isBatchResult,
} from './batch.js';
// Batch and stream executors (shared by the registry and hosts such as the MCP server)
export { executeBatch } from './batch-atomic.js';
// Names of the tools an AFD server provides itself
export {
	AFD_BOOTSTRAP_COMMAND_NAMES,
	AFD_BUILTIN_TOOL_NAMES,
	AFD_CONTEXT_COMMAND_NAMES,
	AFD_META_TOOL_NAMES,
	isAfdBuiltinName,
} from './builtin-tools.js';
// Clock and random sources for handlers
export type { Clock, ClockInstant, ManualClock, RandomSource } from './clock.js';
export { fixedClock, seededRandom, systemClock, systemRandom } from './clock.js';
export type {
	ExecutorOptions,
	StreamExecutorOptions,
} from './command-execution.js';
export { executeStream } from './command-execution.js';
export type { CommandToolAnnotations, CommandToolMeta } from './command-metadata.js';
export {
	commandResultOutputSchema,
	commandToolAnnotations,
	commandToolMeta,
} from './command-metadata.js';
// Command types
export type {
	CommandConfirmationMode,
	CommandContext,
	CommandDefinition,
	CommandExample,
	CommandHandler,
	CommandMiddleware,
	CommandParameter,
	CommandRegistry,
	CommandRegistryOptions,
	ExposeOptions,
	JsonSchema,
	TaskSupport,
} from './commands.js';
export {
	commandsToMcpTools,
	commandToMcpTool,
	createCommandRegistry,
	defaultExpose,
	isExposedTo,
	isMcpExposed,
	validateCommandName,
} from './commands.js';
// The AFD contract version this package implements (spec/VERSION) and contract advertisement (#1927)
export type { ServerContract, ServerContractProfile } from './contract.js';
export {
	AFD_CONTRACT_META_KEY,
	AFD_CONTRACT_VERSION,
	buildServerContract,
	parseServerContract,
	TS_SUPPORTED_PROFILES,
} from './contract.js';
// Error types
export type { ErrorCodeInfo } from './error-catalog.js';
export { ERROR_CODE_CATALOG, HOST_ERROR_CODE_PREFIX } from './error-catalog.js';
export type { CommandError, ErrorCode, Recovery } from './errors.js';
export {
	createError,
	ErrorCodes,
	internalError,
	isCommandError,
	isCommandRecovery,
	notFoundError,
	RECOVERY_KINDS,
	rateLimitError,
	timeoutError,
	validationError,
	withReadableRecovery,
	wrapError,
} from './errors.js';
export {
	checkBatchLimits,
	DEFAULT_MAX_BATCH_PARALLELISM,
	DEFAULT_MAX_BATCH_SIZE,
	executionFailure,
	failedBatchRequest,
} from './execution-errors.js';
// Handoff types
export type {
	CreateHandoffOptions,
	HandoffCredentials,
	HandoffMetadata,
	HandoffProtocol,
	HandoffResult,
	ReconnectPolicy,
} from './handoff.js';
export {
	createHandoff,
	defaultReconnectPolicy,
	getHandoffProtocol,
	isHandoff,
	isHandoffCommand,
	isHandoffProtocol,
	isReconnectPolicy,
} from './handoff.js';
// Idempotency keys (spec/idempotency.md)
export {
	AFD_IDEMPOTENCY_KEY_META_KEY,
	deriveIdempotencyKey,
	type IdempotencySupport,
	invalidIdempotencyKeyError,
	isIdempotencyKey,
	isIdempotencySupport,
} from './idempotency.js';
// Command journal (the file sink is in '@lushly-dev/afd-core/journal-file')
export type {
	JournalContextDigest,
	JournalEntry,
	JournalRange,
	JournalRecord,
	JournalSink,
	JournalTape,
} from './journal.js';
export {
	createContextDigest,
	isJournalEntry,
	journalActor,
	MemoryJournalSink,
	parseJournal,
	serializeJournal,
	serializeJournalEntry,
} from './journal.js';
// MCP types
export type {
	McpClientCapabilities,
	McpContent,
	McpError,
	McpErrorCode,
	McpId,
	McpImageContent,
	McpInitializeParams,
	McpInitializeResult,
	McpNotification,
	McpRequest,
	McpResourceContent,
	McpResponse,
	McpServerCapabilities,
	McpTextContent,
	McpTool,
	McpToolCallParams,
	McpToolCallResult,
	McpToolsListResult,
} from './mcp.js';
export {
	createMcpErrorResponse,
	createMcpRequest,
	createMcpResponse,
	isMcpNotification,
	isMcpRequest,
	isMcpResponse,
	McpErrorCodes,
	textContent,
} from './mcp.js';
// Metadata types
export type {
	Alternative,
	PlanStep,
	PlanStepStatus,
	Source,
	Warning,
	WarningSeverity,
} from './metadata.js';
export {
	createSource,
	createStep,
	createWarning,
	updateStepStatus,
} from './metadata.js';

// Output budgets (spec/output-budgets.md)
export type { OutputBudget } from './output-budget.js';
export { AFD_OUTPUT_BUDGET_META_KEY, MAX_OUTPUT_BUDGET_BYTES } from './output-budget.js';
// Pipeline types
export type {
	PipelineAlternative,
	PipelineCondition,
	PipelineConditionAnd,
	PipelineConditionEq,
	PipelineConditionExists,
	PipelineConditionGt,
	PipelineConditionGte,
	PipelineConditionLt,
	PipelineConditionLte,
	PipelineConditionNe,
	PipelineConditionNot,
	PipelineConditionOr,
	PipelineContext,
	PipelineMetadata,
	PipelineOptions,
	PipelineRequest,
	PipelineResult,
	PipelineSource,
	PipelineStep,
	PipelineWarning,
	StepConfidence,
	StepReasoning,
	StepResult,
	StepStatus,
} from './pipeline.js';
export {
	aggregatePipelineAlternatives,
	aggregatePipelineConfidence,
	aggregatePipelineReasoning,
	aggregatePipelineSources,
	aggregatePipelineWarnings,
	buildConfidenceBreakdown,
	createPipeline,
	evaluateCondition,
	getNestedValue,
	isAndCondition,
	isEqCondition,
	isExistsCondition,
	isGtCondition,
	isGteCondition,
	isLtCondition,
	isLteCondition,
	isNeCondition,
	isNotCondition,
	isOrCondition,
	isPipelineCondition,
	isPipelineRequest,
	isPipelineResult,
	isPipelineStep,
	resolveVariable,
	resolveVariables,
} from './pipeline.js';
// Pipeline executor (separate module for file-size compliance)
export type { CommandExecutor } from './pipeline-executor.js';
export { executePipeline } from './pipeline-executor.js';
// Platform utilities — available via '@lushly-dev/afd-core/platform' subpath.
// NOT re-exported from the barrel to avoid pulling Node.js builtins into browser bundles.
// import { exec, findUp, isWindows } from '@lushly-dev/afd-core/platform';

// Result types
export type { CommandResult, ResultMetadata } from './result.js';
export { error, failure, isFailure, isSuccess, success } from './result.js';
// Similarity utilities
export {
	calculateSimilarity,
	findSimilarTools,
	MAX_SIMILARITY_INPUT_LENGTH,
	truncateName,
} from './similarity.js';
// Streaming types
export type {
	CompleteChunk,
	DataChunk,
	ErrorChunk,
	ProgressChunk,
	StreamableCommand,
	StreamCallbacks,
	StreamChunk,
	StreamOptions,
	TimeoutController,
} from './streaming.js';
export {
	collectStreamData,
	consumeStream,
	createCompleteChunk,
	createDataChunk,
	createErrorChunk,
	createProgressChunk,
	createProgressChunkWithSteps,
	createTimeoutController,
	isCompleteChunk,
	isDataChunk,
	isErrorChunk,
	isProgressChunk,
	isStreamableCommand,
	isStreamChunk,
} from './streaming.js';
// Telemetry types
export type { TelemetryEvent, TelemetrySink } from './telemetry.js';
export { createTelemetryEvent, isTelemetryEvent } from './telemetry.js';
