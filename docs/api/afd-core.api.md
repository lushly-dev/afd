# @lushly-dev/afd-core API report

<!-- api-report-format: 2 -->

Generated from source by `node scripts/release/api-report.mjs --write`. Do not edit it: `pnpm check` fails on a stale
or hand-edited report, and on an API change that its own release fragments do not bump enough.

## `.`

```ts
export const ACTOR_KINDS: readonly ['human', 'agent', 'service', 'script', 'test'];
export const AFD_BOOTSTRAP_COMMAND_NAMES: readonly string[];
export const AFD_BUILTIN_TOOL_NAMES: readonly string[];
export const AFD_CONTEXT_COMMAND_NAMES: readonly string[];
export const AFD_CONTRACT_META_KEY: 'dev.afd/contract';
export const AFD_CONTRACT_VERSION: string;
export const AFD_IDEMPOTENCY_KEY_META_KEY: 'dev.afd/idempotencyKey';
export const AFD_META_TOOL_NAMES: readonly string[];
export const AFD_OUTPUT_BUDGET_META_KEY: 'dev.afd/outputBudget';
export const APPROVAL_DISPLAY_LIMITS: {
	readonly maxSerializedLength: 8000;
	readonly maxStringLength: 2000;
	readonly maxKeyLength: 200;
	readonly maxDepth: 6;
	readonly maxValues: 400;
}
export interface Actor {
	kind: 'human' | 'agent' | 'service' | 'script' | 'test';
	id?: string;
	label?: string;
	onBehalfOf?: string;
}
export type ActorKind = 'human' | 'agent' | 'service' | 'script' | 'test';
export interface Alternative<T> {
	data: T;
	reason: string;
	confidence?: number;
	label?: string;
}
export type ApprovalDecision = 'not-required' | 'required';
export type ApprovalDisplay = { ok: true; value: unknown; } | { ok: false; refusal: ApprovalDisplayRefusal; };
export type ApprovalDisplayRefusal = 'not-json' | 'too-long' | 'too-many-values' | 'too-deep' | 'string-too-long' | 'key-too-long' | 'hidden-characters';
export type ApprovalPolicy<TInput = unknown> = ApprovalDecision | ((input: TInput, context: CommandContext) => ApprovalDecision | Promise<ApprovalDecision>);
export interface BatchCommand {
	id?: string;
	command: string;
	input: unknown;
}
export interface BatchCommandResult<T = unknown> {
	id: string;
	index: number;
	command: string;
	result: CommandResult<T>;
	durationMs: number;
}
export interface BatchOptions {
	stopOnError?: boolean;
	timeout?: number;
	parallelism?: number;
	atomic?: boolean;
}
export interface BatchRequest {
	commands: BatchCommand[];
	options?: BatchOptions;
}
export interface BatchResult<T = unknown> {
	success: boolean;
	results: BatchCommandResult<T>[];
	summary: BatchSummary;
	timing: BatchTiming;
	confidence: number;
	reasoning: string;
	warnings?: BatchWarning[];
	error?: CommandError;
	metadata?: ResultMetadata;
}
export interface BatchSummary {
	total: number;
	successCount: number;
	failureCount: number;
	skippedCount: number;
	atomic?: boolean;
	rolledBack?: number;
	notRolledBack?: string[];
}
export interface BatchTiming {
	totalMs: number;
	averageMs: number;
	startedAt: string;
	completedAt: string;
}
export interface BatchWarning {
	commandId: string;
	code: string;
	message: string;
}
export interface Clock {
	now(): number;
}
export type ClockInstant = string | number | Date;
export type CommandConfirmationMode = 'host-verified';
export interface CommandContext {
	traceId?: string;
	readonly dispatchId?: string;
	timeout?: number;
	signal?: AbortSignal;
	interface?: keyof ExposeOptions;
	actor?: Actor;
	approval?: string;
	clock?: Clock;
	random?: RandomSource;
	reportProgress?: (message: string) => void;
	outputBudget?: number;
	idempotencyKey?: string;
	[key: string]: unknown;
}
export interface CommandDefinition<TInput = unknown, TOutput = unknown> {
	name: string;
	description: string;
	title?: string;
	category?: string;
	parameters: CommandParameter[];
	returns?: JsonSchema;
	errors?: string[];
	handler: CommandHandler<TInput, TOutput>;
	version?: string;
	tags?: string[];
	requires?: string[];
	mutation?: boolean;
	idempotency?: IdempotencySupport;
	executionTime?: 'instant' | 'fast' | 'slow' | 'long-running';
	handoff?: boolean;
	handoffProtocol?: string;
	secret?: boolean;
	destructive?: boolean;
	confirmPrompt?: string;
	confirmationMode?: 'host-verified';
	undoable?: boolean;
	approval?: ApprovalPolicy<TInput>;
	expose?: ExposeOptions;
	examples?: CommandExample<TInput>[];
	contexts?: string[];
	scopes?: string[];
	toolMeta?: Record<string, unknown>;
	task?: TaskSupport;
	outputBudget?: OutputBudget;
}
export interface CommandError {
	code: string;
	message: string;
	suggestion?: string;
	retryable?: boolean;
	recovery?: Recovery;
	details?: Record<string, unknown>;
	cause?: CommandError | Error;
}
export interface CommandExample<TInput = unknown> {
	title: string;
	input: TInput;
}
export type CommandExecutor = (commandName: string, input: unknown, context: Record<string, unknown>) => Promise<CommandResult>;
export type CommandHandler<TInput = unknown, TOutput = unknown> = (input: TInput, context?: CommandContext) => Promise<CommandResult<TOutput>>;
export type CommandMiddleware = (commandName: string, input: unknown, context: CommandContext, next: () => Promise<CommandResult>) => Promise<CommandResult>;
export interface CommandParameter {
	name: string;
	type: 'string' | 'number' | 'boolean' | 'object' | 'integer' | 'array' | 'null';
	description: string;
	required?: boolean;
	default?: unknown;
	enum?: unknown[];
	schema?: JsonSchema;
}
export interface CommandRegistry {
	register<TInput = unknown, TOutput = unknown>(command: CommandDefinition<TInput, TOutput>): void;
	get(name: string): CommandDefinition | undefined;
	has(name: string): boolean;
	list(): CommandDefinition[];
	listByCategory(category: string): CommandDefinition[];
	listByTags(tags: string[], mode: 'all' | 'any'): CommandDefinition[];
	listByExposure(interfaceType: keyof ExposeOptions): CommandDefinition[];
	execute<TOutput = unknown>(name: string, input: unknown, context?: CommandContext): Promise<CommandResult<TOutput>>;
	executeBatch<TOutput = unknown>(request: BatchRequest, context?: CommandContext): Promise<BatchResult<TOutput>>;
	executeStream<TOutput = unknown>(name: string, input: unknown, options?: StreamOptions, context?: CommandContext): AsyncGenerator<StreamChunk<TOutput>, void, unknown>;
}
export interface CommandRegistryOptions {
	devMode?: boolean;
	callGrant?: CallGrant;
	maxBatchSize?: number;
	maxBatchParallelism?: number;
}
export interface CommandResult<T = unknown> {
	success: boolean;
	data?: T;
	error?: CommandError;
	confidence?: number;
	reasoning?: string;
	sources?: Source[];
	plan?: PlanStep[];
	alternatives?: Alternative<T>[];
	warnings?: Warning[];
	suggestions?: string[];
	metadata?: ResultMetadata;
	undoCommand?: string;
	undoArgs?: Record<string, unknown>;
}
export interface CommandToolAnnotations {
	readOnlyHint?: boolean;
	destructiveHint?: boolean;
	idempotentHint?: boolean;
}
export type CommandToolMeta = MetadataFields & { approval?: ApprovalDecision | 'conditional'; outputSchema?: { [Key in keyof JsonSchema]: JsonSchema[Key]; }; "dev.afd/outputBudget"?: OutputBudget; };
export interface CompleteChunk<T = unknown> {
	type: 'complete';
	data?: T;
	totalChunks: number;
	totalDurationMs: number;
	confidence?: number;
	reasoning?: string;
	metadata?: ResultMetadata;
}
export interface ContextDefaults {
	clock?: Clock;
	random?: RandomSource;
	actor?: Actor;
}
export interface CreateHandoffOptions {
	protocol: string;
	endpoint: string;
	credentials?: HandoffCredentials;
	metadata?: HandoffMetadata;
}
export const DEFAULT_MAX_BATCH_PARALLELISM: 16;
export const DEFAULT_MAX_BATCH_SIZE: 500;
export interface DataChunk<T = unknown> {
	type: 'data';
	data: T;
	index: number;
	isLast: boolean;
	chunkId?: string;
}
export const ERROR_CODE_CATALOG: readonly ErrorCodeInfo[];
export interface ErrorChunk {
	type: 'error';
	error: CommandError;
	chunksBeforeError: number;
	recoverable: boolean;
	resumeFrom?: number;
}
export type ErrorCode = 'VALIDATION_ERROR' | 'INVALID_INPUT' | 'MISSING_REQUIRED_FIELD' | 'INVALID_FORMAT' | 'NOT_FOUND' | 'ALREADY_EXISTS' | 'CONFLICT' | 'UNAUTHORIZED' | 'FORBIDDEN' | 'TOKEN_EXPIRED' | 'RATE_LIMITED' | 'QUOTA_EXCEEDED' | 'SERVICE_UNAVAILABLE' | 'TIMEOUT' | 'CONNECTION_ERROR' | 'INTERNAL_ERROR' | 'NOT_IMPLEMENTED' | 'UNKNOWN_ERROR' | 'COMMAND_NOT_FOUND' | 'INVALID_COMMAND_ARGS' | 'COMMAND_CANCELLED' | 'COMMAND_EXECUTION_ERROR' | 'COMMAND_NOT_EXPOSED' | 'COMMAND_NOT_IN_CONTEXT' | 'COMMAND_NOT_ALLOWED' | 'UNKNOWN_TOOL' | 'AMBIGUOUS_ACTION' | 'INVALID_GROUPED_CALL' | 'SESSION_REQUIRED' | 'CONTEXT_NOT_FOUND' | 'CONTEXT_DEPTH_EXCEEDED' | 'INVALID_BATCH_REQUEST' | 'BATCH_TIMEOUT' | 'COMMAND_SKIPPED' | 'INVALID_PIPELINE_REQUEST' | 'PIPELINE_TIMEOUT' | 'UNSUPPORTED_OPTION' | 'STREAM_ABORTED' | 'STREAM_TIMEOUT' | 'STREAM_ERROR' | 'STREAM_ENDED_UNEXPECTEDLY' | 'COMMAND_FAILED' | 'CONFIRMATION_REQUIRED' | 'CONFIRMATION_DECLINED' | 'APPROVAL_REQUIRED' | 'APPROVAL_UNAVAILABLE' | 'OUTPUT_BUDGET_EXCEEDED' | 'INSUFFICIENT_SCOPE' | 'TASK_TOKEN_EXPIRED' | 'CALL_NOT_GRANTED' | 'IDEMPOTENCY_KEY_REUSED' | 'IDEMPOTENCY_IN_PROGRESS' | 'OUTCOME_UNKNOWN';
export interface ErrorCodeInfo {
	readonly code: ErrorCode;
	readonly retryable: boolean | 'varies';
	readonly profile: string;
}
export const ErrorCodes: {
	readonly VALIDATION_ERROR: 'VALIDATION_ERROR';
	readonly INVALID_INPUT: 'INVALID_INPUT';
	readonly MISSING_REQUIRED_FIELD: 'MISSING_REQUIRED_FIELD';
	readonly INVALID_FORMAT: 'INVALID_FORMAT';
	readonly NOT_FOUND: 'NOT_FOUND';
	readonly ALREADY_EXISTS: 'ALREADY_EXISTS';
	readonly CONFLICT: 'CONFLICT';
	readonly UNAUTHORIZED: 'UNAUTHORIZED';
	readonly FORBIDDEN: 'FORBIDDEN';
	readonly TOKEN_EXPIRED: 'TOKEN_EXPIRED';
	readonly RATE_LIMITED: 'RATE_LIMITED';
	readonly QUOTA_EXCEEDED: 'QUOTA_EXCEEDED';
	readonly SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE';
	readonly TIMEOUT: 'TIMEOUT';
	readonly CONNECTION_ERROR: 'CONNECTION_ERROR';
	readonly INTERNAL_ERROR: 'INTERNAL_ERROR';
	readonly NOT_IMPLEMENTED: 'NOT_IMPLEMENTED';
	readonly UNKNOWN_ERROR: 'UNKNOWN_ERROR';
	readonly COMMAND_NOT_FOUND: 'COMMAND_NOT_FOUND';
	readonly INVALID_COMMAND_ARGS: 'INVALID_COMMAND_ARGS';
	readonly COMMAND_CANCELLED: 'COMMAND_CANCELLED';
	readonly COMMAND_EXECUTION_ERROR: 'COMMAND_EXECUTION_ERROR';
	readonly COMMAND_NOT_EXPOSED: 'COMMAND_NOT_EXPOSED';
	readonly COMMAND_NOT_IN_CONTEXT: 'COMMAND_NOT_IN_CONTEXT';
	readonly COMMAND_NOT_ALLOWED: 'COMMAND_NOT_ALLOWED';
	readonly UNKNOWN_TOOL: 'UNKNOWN_TOOL';
	readonly AMBIGUOUS_ACTION: 'AMBIGUOUS_ACTION';
	readonly INVALID_GROUPED_CALL: 'INVALID_GROUPED_CALL';
	readonly SESSION_REQUIRED: 'SESSION_REQUIRED';
	readonly CONTEXT_NOT_FOUND: 'CONTEXT_NOT_FOUND';
	readonly CONTEXT_DEPTH_EXCEEDED: 'CONTEXT_DEPTH_EXCEEDED';
	readonly INVALID_BATCH_REQUEST: 'INVALID_BATCH_REQUEST';
	readonly BATCH_TIMEOUT: 'BATCH_TIMEOUT';
	readonly COMMAND_SKIPPED: 'COMMAND_SKIPPED';
	readonly INVALID_PIPELINE_REQUEST: 'INVALID_PIPELINE_REQUEST';
	readonly PIPELINE_TIMEOUT: 'PIPELINE_TIMEOUT';
	readonly UNSUPPORTED_OPTION: 'UNSUPPORTED_OPTION';
	readonly STREAM_ABORTED: 'STREAM_ABORTED';
	readonly STREAM_TIMEOUT: 'STREAM_TIMEOUT';
	readonly STREAM_ERROR: 'STREAM_ERROR';
	readonly STREAM_ENDED_UNEXPECTEDLY: 'STREAM_ENDED_UNEXPECTEDLY';
	readonly COMMAND_FAILED: 'COMMAND_FAILED';
	readonly CONFIRMATION_REQUIRED: 'CONFIRMATION_REQUIRED';
	readonly CONFIRMATION_DECLINED: 'CONFIRMATION_DECLINED';
	readonly APPROVAL_REQUIRED: 'APPROVAL_REQUIRED';
	readonly APPROVAL_UNAVAILABLE: 'APPROVAL_UNAVAILABLE';
	readonly OUTPUT_BUDGET_EXCEEDED: 'OUTPUT_BUDGET_EXCEEDED';
	readonly INSUFFICIENT_SCOPE: 'INSUFFICIENT_SCOPE';
	readonly TASK_TOKEN_EXPIRED: 'TASK_TOKEN_EXPIRED';
	readonly CALL_NOT_GRANTED: 'CALL_NOT_GRANTED';
	readonly IDEMPOTENCY_KEY_REUSED: 'IDEMPOTENCY_KEY_REUSED';
	readonly IDEMPOTENCY_IN_PROGRESS: 'IDEMPOTENCY_IN_PROGRESS';
	readonly OUTCOME_UNKNOWN: 'OUTCOME_UNKNOWN';
}
export interface ExecutorOptions {
	devMode?: boolean;
	maxBatchSize?: number;
	maxBatchParallelism?: number;
	validateCommand?: (name: string, input: unknown, context: CommandContext) => Promise<CommandError | undefined> | CommandError | undefined;
	reserveBatch?: (context: CommandContext, timeoutMs: number | undefined) => Promise<AtomicBatchReservation | undefined>;
	isReadOnly?: (name: string) => boolean;
	idempotencyOf?: (name: string) => IdempotencySupport | undefined;
	prepareUndoContext?: (context: CommandContext) => CommandContext;
	checkUndo?: (name: string, input: unknown, context: CommandContext) => Promise<CommandError | undefined> | CommandError | undefined;
}
export interface ExposeOptions {
	palette?: boolean;
	mcp?: boolean;
	agent?: boolean;
	cli?: boolean;
	apps?: boolean;
}
export const HOST_ERROR_CODE_PREFIX: 'HOST_';
export interface HandoffCredentials {
	token?: string;
	headers?: Record<string, string>;
	sessionId?: string;
}
export interface HandoffMetadata {
	expectedLatency?: number;
	capabilities?: string[];
	expiresAt?: string;
	reconnect?: ReconnectPolicy;
	description?: string;
}
export type HandoffProtocol = string;
export interface HandoffResult {
	protocol: string;
	endpoint: string;
	credentials?: HandoffCredentials;
	metadata?: HandoffMetadata;
}
export type IdempotencySupport = 'natural' | 'keyed';
export interface JournalContextDigest {
	hash: string;
	interface?: string;
}
export interface JournalEntry {
	seq: number;
	timestamp: string;
	traceId?: string;
	idempotencyKey?: string;
	command: string;
	input: unknown;
	actor?: Actor;
	contextDigest: JournalContextDigest;
	context?: Record<string, unknown>;
	contextOmitted?: string[];
	outputBudget?: number;
	result: CommandResult<unknown>;
	durationMs: number;
	tape?: JournalTape;
}
export interface JournalRange {
	from?: number;
	to?: number;
	last?: number;
}
export type JournalRecord = {
	timestamp: string;
	traceId?: string | undefined;
	idempotencyKey?: string | undefined;
	command: string;
	input: unknown;
	actor?: Actor | undefined;
	contextDigest: JournalContextDigest;
	context?: Record<string, unknown> | undefined;
	contextOmitted?: string[] | undefined;
	outputBudget?: number | undefined;
	result: CommandResult<unknown>;
	durationMs: number;
	tape?: JournalTape | undefined;
}
export interface JournalSink {
	append(record: JournalRecord): Promise<JournalEntry>;
	read(range?: JournalRange): Promise<JournalEntry[]>;
}
export interface JournalTape {
	clock: number[];
	random: number[];
	truncated?: boolean;
}
export interface JsonSchema {
	type: 'string' | 'number' | 'boolean' | 'object' | 'integer' | 'array' | 'null';
	description?: string;
	required?: boolean | string[];
	default?: unknown;
	enum?: unknown[];
	items?: JsonSchema;
	properties?: Record<string, JsonSchema>;
	additionalProperties?: boolean | JsonSchema;
	minimum?: number;
	maximum?: number;
	exclusiveMinimum?: number;
	exclusiveMaximum?: number;
	minLength?: number;
	maxLength?: number;
	minItems?: number;
	maxItems?: number;
	pattern?: string;
	format?: string;
	oneOf?: JsonSchema[];
	anyOf?: JsonSchema[];
	allOf?: JsonSchema[];
	not?: JsonSchema;
	const?: unknown;
}
export const MAX_OUTPUT_BUDGET_BYTES: 9007199254740991;
export const MAX_SIMILARITY_INPUT_LENGTH: 128;
export interface ManualClock extends Clock {
	set(at: ClockInstant): void;
	advance(ms: number): void;
}
export interface McpClientCapabilities {
	roots?: { listChanged?: boolean; };
	sampling?: Record<string, unknown>;
	experimental?: Record<string, unknown>;
}
export type McpContent = McpTextContent | McpImageContent | McpResourceContent;
export interface McpError {
	code: number;
	message: string;
	data?: unknown;
}
export type McpErrorCode = -32700 | -32600 | -32601 | -32602 | -32603 | -32020 | -32021 | -32022 | -32002 | -32800 | -32801;
export const McpErrorCodes: {
	readonly PARSE_ERROR: -32700;
	readonly INVALID_REQUEST: -32600;
	readonly METHOD_NOT_FOUND: -32601;
	readonly INVALID_PARAMS: -32602;
	readonly INTERNAL_ERROR: -32603;
	readonly HEADER_MISMATCH: -32020;
	readonly MISSING_REQUIRED_CLIENT_CAPABILITY: -32021;
	readonly UNSUPPORTED_PROTOCOL_VERSION: -32022;
	readonly SERVER_NOT_INITIALIZED: -32002;
	readonly REQUEST_CANCELLED: -32800;
	readonly CONTENT_MODIFIED: -32801;
}
export type McpId = string | number;
export interface McpImageContent {
	type: 'image';
	data: string;
	mimeType: string;
}
export interface McpInitializeParams {
	protocolVersion: string;
	capabilities: McpClientCapabilities;
	clientInfo: { name: string; version: string; };
}
export interface McpInitializeResult {
	protocolVersion: string;
	capabilities: McpServerCapabilities;
	serverInfo: { name: string; version: string; };
	_meta?: Record<string, unknown>;
}
export interface McpNotification {
	jsonrpc: '2.0';
	method: string;
	params?: Record<string, unknown>;
}
export interface McpRequest {
	jsonrpc: '2.0';
	id: McpId;
	method: string;
	params?: Record<string, unknown>;
}
export interface McpResourceContent {
	type: 'resource';
	resource: { uri: string; mimeType?: string; text?: string; blob?: string; };
}
export interface McpResponse {
	jsonrpc: '2.0';
	id: McpId;
	result?: unknown;
	error?: McpError;
}
export interface McpServerCapabilities {
	tools?: { listChanged?: boolean; };
	resources?: { subscribe?: boolean; listChanged?: boolean; };
	prompts?: { listChanged?: boolean; };
	logging?: Record<string, unknown>;
	experimental?: Record<string, unknown>;
}
export interface McpTextContent {
	type: 'text';
	text: string;
}
export interface McpTool {
	name: string;
	title?: string;
	description?: string;
	inputSchema: { type: 'object'; properties?: Record<string, unknown>; required?: string[]; };
	annotations?: { title?: string; readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean; };
	outputSchema?: Record<string, unknown>;
	_meta?: McpToolCommandMeta & { actions?: McpToolAction[]; };
}
export interface McpToolCallParams {
	name: string;
	arguments?: Record<string, unknown>;
}
export interface McpToolCallResult {
	content: McpContent[];
	structuredContent?: unknown;
	isError?: boolean;
}
export interface McpToolsListResult {
	tools: McpTool[];
	nextCursor?: string;
}
export class MemoryJournalSink implements JournalSink {
	constructor(initial?: readonly JournalEntry[]);
	append(record: JournalRecord): Promise<JournalEntry>;
	read(range?: JournalRange): Promise<JournalEntry[]>;
}
export interface OutputBudget {
	defaultBytes: number;
	maxBytes: number;
}
export interface PipelineAlternative extends Alternative<unknown> {
	stepIndex: number;
}
export type PipelineCondition = PipelineConditionExists | PipelineConditionEq | PipelineConditionNe | PipelineConditionGt | PipelineConditionGte | PipelineConditionLt | PipelineConditionLte | PipelineConditionAnd | PipelineConditionOr | PipelineConditionNot;
export interface PipelineConditionAnd {
	$and: PipelineCondition[];
}
export interface PipelineConditionEq {
	$eq: [string, unknown];
}
export interface PipelineConditionExists {
	$exists: string;
}
export interface PipelineConditionGt {
	$gt: [string, number];
}
export interface PipelineConditionGte {
	$gte: [string, number];
}
export interface PipelineConditionLt {
	$lt: [string, number];
}
export interface PipelineConditionLte {
	$lte: [string, number];
}
export interface PipelineConditionNe {
	$ne: [string, unknown];
}
export interface PipelineConditionNot {
	$not: PipelineCondition;
}
export interface PipelineConditionOr {
	$or: PipelineCondition[];
}
export interface PipelineContext {
	pipelineInput?: unknown;
	previousResult?: StepResult;
	steps: StepResult[];
}
export interface PipelineMetadata extends ResultMetadata {
	confidence: number;
	confidenceBreakdown: StepConfidence[];
	reasoning: StepReasoning[];
	warnings: PipelineWarning[];
	sources: PipelineSource[];
	alternatives: PipelineAlternative[];
	executionTimeMs: number;
	completedSteps: number;
	totalSteps: number;
}
export interface PipelineOptions {
	continueOnFailure?: boolean;
	timeoutMs?: number;
	parallel?: boolean;
	onProgress?: (chunk: StreamChunk, stepIndex: number) => void;
}
export interface PipelineRequest {
	id?: string;
	steps: PipelineStep[];
	options?: PipelineOptions;
	input?: unknown;
}
export interface PipelineResult<T = unknown> {
	data: T;
	metadata: PipelineMetadata;
	steps: StepResult[];
}
export interface PipelineSource extends Source {
	stepIndex: number;
}
export interface PipelineStep {
	command: string;
	input?: Record<string, unknown>;
	as?: string;
	when?: PipelineCondition;
	stream?: boolean;
}
export interface PipelineWarning extends Warning {
	stepIndex: number;
	stepAlias?: string;
}
export interface PlanStep {
	id: string;
	action: string;
	status: PlanStepStatus;
	description?: string;
	dependsOn?: string[];
	result?: unknown;
	error?: { code: string; message: string; };
	progress?: number;
	estimatedTimeRemainingMs?: number;
}
export type PlanStepStatus = 'complete' | 'pending' | 'in_progress' | 'failed' | 'skipped';
export interface ProgressChunk {
	type: 'progress';
	progress: number;
	message?: string;
	currentStep?: number;
	totalSteps?: number;
	itemsProcessed?: number;
	itemsTotal?: number;
	estimatedTimeRemainingMs?: number;
	phase?: string;
}
export const RECOVERY_KINDS: readonly ['call', 'fix-input', 'retry', 'external', 'stop'];
export interface RandomSource {
	next(): number;
	readonly seed?: string;
}
export interface ReconnectPolicy {
	allowed: boolean;
	maxAttempts?: number;
	backoffMs?: number;
}
export type Recovery = { kind: 'call'; command: string; input?: Record<string, unknown>; needs?: string[]; thenRetry?: boolean; } | { kind: 'fix-input'; input?: Record<string, unknown>; needs?: string[]; } | { kind: 'retry'; afterMs?: number; } | { kind: 'external'; } | { kind: 'stop'; };
export interface ResultMetadata {
	executionTimeMs?: number;
	commandVersion?: string;
	traceId?: string;
	timestamp?: string;
	actorKind?: 'human' | 'agent' | 'service' | 'script' | 'test';
	idempotentReplay?: true;
	'dev.afd/outputBudget'?: OutputBudgetReport;
	[key: string]: unknown;
}
export interface ServerContract {
	readonly version: string;
	readonly profiles: Readonly<Record<string, ServerContractProfile>>;
}
export interface ServerContractProfile {
	readonly version: string;
}
export interface Source {
	type: string;
	id?: string;
	title?: string;
	url?: string;
	location?: string;
	accessedAt?: string;
	relevance?: number;
}
export interface StepConfidence {
	step: number;
	alias?: string;
	command: string;
	confidence: number;
	reasoning?: string;
}
export interface StepReasoning {
	stepIndex: number;
	command: string;
	reasoning: string;
}
export interface StepResult {
	index: number;
	alias?: string;
	command: string;
	status: StepStatus;
	data?: unknown;
	error?: CommandError;
	executionTimeMs: number;
	metadata?: ResultMetadata;
}
export type StepStatus = 'skipped' | 'success' | 'failure';
export interface StreamCallbacks<T = unknown> {
	onProgress?: (chunk: ProgressChunk) => void;
	onData?: (chunk: DataChunk<T>) => void;
	onComplete?: (chunk: CompleteChunk<T>) => void;
	onError?: (chunk: ErrorChunk) => void;
}
export type StreamChunk<T = unknown> = ProgressChunk | DataChunk<T> | CompleteChunk<T> | ErrorChunk;
export interface StreamExecutorOptions extends ExecutorOptions {
	timeout?: number;
}
export interface StreamOptions {
	signal?: AbortSignal;
	timeout?: number;
	progressThrottleMs?: number;
	bufferSize?: number;
}
export interface StreamableCommand {
	streamable: true;
	streamDataType?: string;
	emitsProgress?: boolean;
	estimatedThroughput?: number;
}
export const TS_SUPPORTED_PROFILES: Readonly<Record<string, string>>;
export type TaskSupport = 'required' | 'never' | 'optional';
export interface TelemetryEvent {
	commandName: string;
	startedAt: string;
	completedAt: string;
	durationMs: number;
	success: boolean;
	error?: CommandError;
	traceId?: string;
	confidence?: number;
	metadata?: Record<string, unknown>;
	input?: unknown;
	commandVersion?: string;
	actorKind?: 'human' | 'agent' | 'service' | 'script' | 'test';
}
export interface TelemetrySink {
	record(event: TelemetryEvent): void | Promise<void>;
	flush?(): void | Promise<void>;
}
export interface TimeoutController extends AbortController {
	dispose(): void;
}
export interface Warning {
	code: string;
	message: string;
	severity?: WarningSeverity;
	details?: Record<string, unknown>;
}
export type WarningSeverity = 'info' | 'warning' | 'caution';
export function aggregatePipelineAlternatives(steps: StepResult[]): PipelineAlternative[];
export function aggregatePipelineConfidence(steps: StepResult[]): number;
export function aggregatePipelineReasoning(steps: StepResult[]): StepReasoning[];
export function aggregatePipelineSources(steps: StepResult[]): PipelineSource[];
export function aggregatePipelineWarnings(steps: StepResult[]): PipelineWarning[];
export function approvalDisplay(input: unknown): ApprovalDisplay;
export function approvalMode(policy: ApprovalPolicy<never> | undefined): ApprovalDecision | 'conditional' | undefined;
export function buildConfidenceBreakdown(steps: StepResult[], stepDefs?: PipelineStep[]): StepConfidence[];
export function buildServerContract(profiles: Readonly<Record<string, string>>, version?: string): ServerContract;
export function calculateBatchConfidence(results: BatchCommandResult[]): number;
export function calculateSimilarity(a: string, b: string): number;
export function checkBatchLimits(request: BatchRequest, limits?: Pick<ExecutorOptions, 'maxBatchSize' | 'maxBatchParallelism'>): CommandError | undefined;
export function collectStreamData<T>(stream: AsyncGenerator<StreamChunk<T>, void, unknown>): Promise<T[]>;
export function commandResultOutputSchema(dataSchema: JsonSchema): JsonSchema;
export function commandToMcpTool<TInput, TOutput>(command: CommandDefinition<TInput, TOutput>): { _meta?: CommandToolMeta; name: string; description: string; inputSchema: { type: 'object'; properties: Record<string, JsonSchema>; required: string[]; }; };
export function commandToolAnnotations(command: Pick<CommandDefinition, 'mutation' | 'destructive' | 'idempotency'>): CommandToolAnnotations | undefined;
export function commandToolMeta(command: MetadataFields & { approval?: ApprovalPolicy<never>; outputBudget?: OutputBudget; }, outputSchema?: JsonSchema, scopeQualifier?: string): CommandToolMeta | undefined;
export function commandsToMcpTools(commands: CommandDefinition[]): ReturnType<typeof commandToMcpTool>[];
export function consumeStream<T>(stream: AsyncGenerator<StreamChunk<T>, void, unknown>, callbacks: StreamCallbacks<T>): Promise<CompleteChunk<T> | ErrorChunk>;
export function createBatchRequest(commands: Array<Omit<BatchCommand, 'id'> & { id?: string; }>, options?: BatchOptions): BatchRequest;
export function createBatchResult<T = unknown>(results: BatchCommandResult<T>[], timing: BatchTiming, metadata?: ResultMetadata): BatchResult<T>;
export function createCommandRegistry(options?: CommandRegistryOptions): CommandRegistry;
export function createCompleteChunk<T>(totalChunks: number, totalDurationMs: number, options?: Omit<CompleteChunk<T>, 'type' | 'totalChunks' | 'totalDurationMs'>): CompleteChunk<T>;
export function createContextDigest(context: CommandContext, journaled?: JournalContextFields): Promise<JournalContextDigest>;
export function createDataChunk<T>(data: T, index: number, isLast: boolean, chunkId?: string): DataChunk<T>;
export function createError(code: string, message: string, options?: Omit<CommandError, 'code' | 'message'>): CommandError;
export function createErrorChunk(error: CommandError, chunksBeforeError: number, recoverable?: boolean, resumeFrom?: number): ErrorChunk;
export function createFailedBatchResult(error: CommandError, timing: Partial<BatchTiming>): BatchResult;
export function createHandoff(options: CreateHandoffOptions): HandoffResult;
export function createMcpErrorResponse(id: McpId, code: number, message: string, data?: unknown): McpResponse;
export function createMcpRequest(method: string, params?: Record<string, unknown>): McpRequest;
export function createMcpResponse(id: McpId, result: unknown): McpResponse;
export function createPipeline(steps: PipelineStep[], options?: PipelineOptions): PipelineRequest;
export function createProgressChunk(progress: number, options?: Omit<ProgressChunk, 'type' | 'progress'>): ProgressChunk;
export function createProgressChunkWithSteps(progress: number, currentStep: number, totalSteps: number, options?: Omit<ProgressChunk, 'type' | 'progress' | 'currentStep' | 'totalSteps'>): ProgressChunk;
export function createSource(type: string, options?: Omit<Source, 'type'>): Source;
export function createStep(id: string, action: string, description?: string): PlanStep;
export function createTelemetryEvent(data: Pick<TelemetryEvent, 'commandName' | 'startedAt' | 'completedAt' | 'success'> & Partial<TelemetryEvent>): TelemetryEvent;
export function createTimeoutController(timeoutMs: number): TimeoutController;
export function createWarning(code: string, message: string, severity?: WarningSeverity): Warning;
export const defaultExpose: {
	readonly palette?: boolean | undefined;
	readonly mcp?: boolean | undefined;
	readonly agent?: boolean | undefined;
	readonly cli?: boolean | undefined;
	readonly apps?: boolean | undefined;
}
export const defaultReconnectPolicy: {
	readonly allowed: boolean;
	readonly maxAttempts: number;
	readonly backoffMs: number;
}
export function deriveIdempotencyKey(base: string, kind: 'batch' | 'pipeline', index: number): string;
export function error<T = unknown>(code: string, message: string, options?: { suggestion?: string; retryable?: boolean; recovery?: Recovery; details?: Record<string, unknown>; }): CommandResult<T>;
export function evaluateCondition(condition: PipelineCondition, context: PipelineContext): boolean;
export function executeBatch(request: BatchRequest, execute: CommandExecutor, context?: CommandContext, options?: ExecutorOptions, start?: { startedAt: string; startTime: number; }): Promise<BatchResult>;
export function executePipeline(request: PipelineRequest, execute: CommandExecutor, context?: Record<string, unknown>, startTime?: number): Promise<PipelineResult>;
export function executeStream<TOutput = unknown>(commandName: string, input: unknown, execute: CommandExecutor, context?: CommandContext, options?: StreamExecutorOptions): AsyncGenerator<StreamChunk<TOutput>, void, unknown>;
export function executionFailure(error: unknown, devMode?: boolean): CommandResult<never>;
export function failedBatchRequest(timing?: Parameters<typeof createFailedBatchResult>[1], details?: CommandError['details'], suggestion?: string): BatchResult;
export function failure<T = never>(error: CommandError, options?: Omit<CommandResult<T>, 'success' | 'data' | 'error'>): CommandResult<T>;
export function findSimilarTools(requestedTool: string, availableTools: string[], maxSuggestions?: number): string[];
export function fixedClock(at?: ClockInstant): ManualClock;
export function getHandoffProtocol(command: HandoffCommandLike): HandoffProtocol | undefined;
export function getNestedValue(obj: unknown, path: string): unknown;
export function hidesCharacters(text: string): boolean;
export function internalError(message: string, cause?: Error): CommandError;
export function invalidIdempotencyKeyError(): CommandError;
export function isActor(value: unknown): value is Actor;
export function isActorKind(value: unknown): value is ActorKind;
export function isAfdBuiltinName(name: string): boolean;
export function isAndCondition(condition: PipelineCondition): condition is PipelineConditionAnd;
export function isBatchCommand(value: unknown): value is BatchCommand;
export function isBatchRequest(value: unknown): value is BatchRequest;
export function isBatchResult(value: unknown): value is BatchResult;
export function isCommandError(value: unknown): value is CommandError;
export function isCommandRecovery(value: unknown): value is Recovery;
export function isCompleteChunk<T>(chunk: StreamChunk<T>): chunk is CompleteChunk<T>;
export function isDataChunk<T>(chunk: StreamChunk<T>): chunk is DataChunk<T>;
export function isEqCondition(condition: PipelineCondition): condition is PipelineConditionEq;
export function isErrorChunk(chunk: StreamChunk): chunk is ErrorChunk;
export function isExistsCondition(condition: PipelineCondition): condition is PipelineConditionExists;
export function isExposedTo(command: { expose?: ExposeOptions; }, interfaceType: keyof ExposeOptions): boolean;
export function isFailure<T>(result: CommandResult<T>): result is CommandResult<T> & { success: false; error: CommandError; };
export function isGtCondition(condition: PipelineCondition): condition is PipelineConditionGt;
export function isGteCondition(condition: PipelineCondition): condition is PipelineConditionGte;
export function isHandoff(value: unknown): value is HandoffResult;
export function isHandoffCommand(command: HandoffCommandLike): boolean;
export function isHandoffProtocol(handoff: HandoffResult, protocol: HandoffProtocol): boolean;
export function isHiddenCodePoint(code: number): boolean;
export function isIdempotencyKey(value: unknown): value is string;
export function isIdempotencySupport(value: unknown): value is IdempotencySupport;
export function isJournalEntry(value: unknown): value is JournalEntry;
export function isLtCondition(condition: PipelineCondition): condition is PipelineConditionLt;
export function isLteCondition(condition: PipelineCondition): condition is PipelineConditionLte;
export function isMcpExposed(command: Pick<CommandDefinition, 'expose'>): boolean;
export function isMcpNotification(value: unknown): value is McpNotification;
export function isMcpRequest(value: unknown): value is McpRequest;
export function isMcpResponse(value: unknown): value is McpResponse;
export function isNeCondition(condition: PipelineCondition): condition is PipelineConditionNe;
export function isNotCondition(condition: PipelineCondition): condition is PipelineConditionNot;
export function isOrCondition(condition: PipelineCondition): condition is PipelineConditionOr;
export function isPipelineCondition(value: unknown): value is PipelineCondition;
export function isPipelineRequest(value: unknown): value is PipelineRequest;
export function isPipelineResult(value: unknown): value is PipelineResult;
export function isPipelineStep(value: unknown): value is PipelineStep;
export function isProgressChunk(chunk: StreamChunk): chunk is ProgressChunk;
export function isReconnectPolicy(value: unknown): value is ReconnectPolicy;
export function isStreamChunk(value: unknown): value is StreamChunk;
export function isStreamableCommand(command: unknown): command is StreamableCommand;
export function isSuccess<T>(result: CommandResult<T>): result is CommandResult<T> & { success: true; data: T; };
export function isTelemetryEvent(value: unknown): value is TelemetryEvent;
export function journalActor(actor: unknown): Actor | undefined;
export function notFoundError(resourceType: string, resourceId: string): CommandError;
export function parseJournal(text: string): JournalEntry[];
export function parseServerContract(meta: unknown): ServerContract | undefined;
export function rateLimitError(retryAfterSeconds?: number): CommandError;
export function resolveVariable(ref: string, context: PipelineContext): unknown;
export function resolveVariables(input: unknown, context: PipelineContext): unknown;
export function seededRandom(seed: string): RandomSource;
export function serializeJournal(entries: readonly JournalEntry[]): string;
export function serializeJournalEntry(entry: JournalEntry): string;
export function success<T>(data: T, options?: Omit<CommandResult<T>, 'success' | 'data' | 'error'>): CommandResult<T>;
export const systemClock: Clock;
export const systemRandom: RandomSource;
export function textContent(text: string): McpTextContent;
export function timeoutError(operationName: string, timeoutMs: number): CommandError;
export function truncateName(name: string, maxLength?: number): string;
export function updateStepStatus(step: PlanStep, status: PlanStepStatus, result?: unknown): PlanStep;
export function validateCommandName(name: string): { valid: boolean; reason?: string; };
export function validationError(message: string, details?: Record<string, unknown>): CommandError;
export function withContextDefaults(context?: CommandContext, defaults?: ContextDefaults): CommandContext & { clock: Clock; random: RandomSource; };
export function withReadableRecovery(error: CommandError): CommandError;
export function wrapError(error: unknown): CommandError;
```

## `./commands`

```ts
export const AFD_OUTPUT_BUDGET_META_KEY: 'dev.afd/outputBudget';
export type CommandConfirmationMode = 'host-verified';
export interface CommandContext {
	traceId?: string;
	readonly dispatchId?: string;
	timeout?: number;
	signal?: AbortSignal;
	interface?: keyof ExposeOptions;
	actor?: Actor;
	approval?: string;
	clock?: Clock;
	random?: RandomSource;
	reportProgress?: (message: string) => void;
	outputBudget?: number;
	idempotencyKey?: string;
	[key: string]: unknown;
}
export interface CommandDefinition<TInput = unknown, TOutput = unknown> {
	name: string;
	description: string;
	title?: string;
	category?: string;
	parameters: CommandParameter[];
	returns?: JsonSchema;
	errors?: string[];
	handler: CommandHandler<TInput, TOutput>;
	version?: string;
	tags?: string[];
	requires?: string[];
	mutation?: boolean;
	idempotency?: IdempotencySupport;
	executionTime?: 'instant' | 'fast' | 'slow' | 'long-running';
	handoff?: boolean;
	handoffProtocol?: string;
	secret?: boolean;
	destructive?: boolean;
	confirmPrompt?: string;
	confirmationMode?: 'host-verified';
	undoable?: boolean;
	approval?: ApprovalPolicy<TInput>;
	expose?: ExposeOptions;
	examples?: CommandExample<TInput>[];
	contexts?: string[];
	scopes?: string[];
	toolMeta?: Record<string, unknown>;
	task?: TaskSupport;
	outputBudget?: OutputBudget;
}
export interface CommandExample<TInput = unknown> {
	title: string;
	input: TInput;
}
export type CommandHandler<TInput = unknown, TOutput = unknown> = (input: TInput, context?: CommandContext) => Promise<CommandResult<TOutput>>;
export type CommandMiddleware = (commandName: string, input: unknown, context: CommandContext, next: () => Promise<CommandResult>) => Promise<CommandResult>;
export interface CommandParameter {
	name: string;
	type: 'string' | 'number' | 'boolean' | 'object' | 'integer' | 'array' | 'null';
	description: string;
	required?: boolean;
	default?: unknown;
	enum?: unknown[];
	schema?: JsonSchema;
}
export interface CommandRegistry {
	register<TInput = unknown, TOutput = unknown>(command: CommandDefinition<TInput, TOutput>): void;
	get(name: string): CommandDefinition | undefined;
	has(name: string): boolean;
	list(): CommandDefinition[];
	listByCategory(category: string): CommandDefinition[];
	listByTags(tags: string[], mode: 'all' | 'any'): CommandDefinition[];
	listByExposure(interfaceType: keyof ExposeOptions): CommandDefinition[];
	execute<TOutput = unknown>(name: string, input: unknown, context?: CommandContext): Promise<CommandResult<TOutput>>;
	executeBatch<TOutput = unknown>(request: BatchRequest, context?: CommandContext): Promise<BatchResult<TOutput>>;
	executeStream<TOutput = unknown>(name: string, input: unknown, options?: StreamOptions, context?: CommandContext): AsyncGenerator<StreamChunk<TOutput>, void, unknown>;
}
export interface CommandRegistryOptions {
	devMode?: boolean;
	callGrant?: CallGrant;
	maxBatchSize?: number;
	maxBatchParallelism?: number;
}
export interface ExposeOptions {
	palette?: boolean;
	mcp?: boolean;
	agent?: boolean;
	cli?: boolean;
	apps?: boolean;
}
export interface JsonSchema {
	type: 'string' | 'number' | 'boolean' | 'object' | 'integer' | 'array' | 'null';
	description?: string;
	required?: boolean | string[];
	default?: unknown;
	enum?: unknown[];
	items?: JsonSchema;
	properties?: Record<string, JsonSchema>;
	additionalProperties?: boolean | JsonSchema;
	minimum?: number;
	maximum?: number;
	exclusiveMinimum?: number;
	exclusiveMaximum?: number;
	minLength?: number;
	maxLength?: number;
	minItems?: number;
	maxItems?: number;
	pattern?: string;
	format?: string;
	oneOf?: JsonSchema[];
	anyOf?: JsonSchema[];
	allOf?: JsonSchema[];
	not?: JsonSchema;
	const?: unknown;
}
export const MAX_OUTPUT_BUDGET_BYTES: 9007199254740991;
export interface OutputBudget {
	defaultBytes: number;
	maxBytes: number;
}
export interface OutputBudgetAsk {
	maxBytes: number;
}
export interface OutputBudgetReport {
	limitBytes: number;
	usedBytes: number;
}
export type TaskSupport = 'required' | 'never' | 'optional';
export function commandToMcpTool<TInput, TOutput>(command: CommandDefinition<TInput, TOutput>): { _meta?: CommandToolMeta; name: string; description: string; inputSchema: { type: 'object'; properties: Record<string, JsonSchema>; required: string[]; }; };
export function commandsToMcpTools(commands: CommandDefinition[]): ReturnType<typeof commandToMcpTool>[];
export function createCommandRegistry(options?: CommandRegistryOptions): CommandRegistry;
export const defaultExpose: {
	readonly palette?: boolean | undefined;
	readonly mcp?: boolean | undefined;
	readonly agent?: boolean | undefined;
	readonly cli?: boolean | undefined;
	readonly apps?: boolean | undefined;
}
export function isExposedTo(command: { expose?: ExposeOptions; }, interfaceType: keyof ExposeOptions): boolean;
export function isMcpExposed(command: Pick<CommandDefinition, 'expose'>): boolean;
export function validateCommandName(name: string): { valid: boolean; reason?: string; };
export function validateOutputBudget(value: unknown, commandName?: string): OutputBudget;
```

## `./connectors`

```ts
export class GitHubConnector {
	constructor(options?: GitHubConnectorOptions | undefined);
	issueCreate(opts: IssueCreateOptions): Promise<number>;
	issueList(repo: string, filters?: IssueFilters): Promise<Issue[]>;
	prCreate(opts: PrCreateOptions): Promise<number>;
	prList(repo: string, filters?: IssueFilters): Promise<PullRequest[]>;
}
export interface GitHubConnectorOptions {
	debug?: boolean;
}
export interface Issue {
	number: number;
	title: string;
	state: 'open' | 'closed';
	url: string;
}
export interface IssueCreateOptions {
	title: string;
	body: string;
	repo?: string;
	labels?: string[];
	project?: string;
}
export interface IssueFilters {
	state?: 'all' | 'open' | 'closed';
	label?: string;
	assignee?: string;
	limit?: number;
}
export type PackageManager = 'npm' | 'pnpm';
export class PackageManagerConnector {
	constructor(pm?: PackageManager, options?: PackageManagerConnectorOptions | undefined);
	install(pkg?: string, dev?: boolean): Promise<ExecResult>;
	run(script: string): Promise<ExecResult>;
	add(pkg: string, dev?: boolean): Promise<ExecResult>;
	remove(pkg: string): Promise<ExecResult>;
	isSuccess(result: ExecResult): boolean;
}
export interface PackageManagerConnectorOptions {
	debug?: boolean;
	cwd?: string;
}
export interface PrCreateOptions {
	title: string;
	body: string;
	head: string;
	base?: string;
	draft?: boolean;
}
export interface PullRequest {
	number: number;
	title: string;
	state: 'open' | 'closed' | 'merged';
	url: string;
}
```

## `./errors`

```ts
export interface CommandError {
	code: string;
	message: string;
	suggestion?: string;
	retryable?: boolean;
	recovery?: Recovery;
	details?: Record<string, unknown>;
	cause?: CommandError | Error;
}
export type ErrorCode = 'VALIDATION_ERROR' | 'INVALID_INPUT' | 'MISSING_REQUIRED_FIELD' | 'INVALID_FORMAT' | 'NOT_FOUND' | 'ALREADY_EXISTS' | 'CONFLICT' | 'UNAUTHORIZED' | 'FORBIDDEN' | 'TOKEN_EXPIRED' | 'RATE_LIMITED' | 'QUOTA_EXCEEDED' | 'SERVICE_UNAVAILABLE' | 'TIMEOUT' | 'CONNECTION_ERROR' | 'INTERNAL_ERROR' | 'NOT_IMPLEMENTED' | 'UNKNOWN_ERROR' | 'COMMAND_NOT_FOUND' | 'INVALID_COMMAND_ARGS' | 'COMMAND_CANCELLED' | 'COMMAND_EXECUTION_ERROR' | 'COMMAND_NOT_EXPOSED' | 'COMMAND_NOT_IN_CONTEXT' | 'COMMAND_NOT_ALLOWED' | 'UNKNOWN_TOOL' | 'AMBIGUOUS_ACTION' | 'INVALID_GROUPED_CALL' | 'SESSION_REQUIRED' | 'CONTEXT_NOT_FOUND' | 'CONTEXT_DEPTH_EXCEEDED' | 'INVALID_BATCH_REQUEST' | 'BATCH_TIMEOUT' | 'COMMAND_SKIPPED' | 'INVALID_PIPELINE_REQUEST' | 'PIPELINE_TIMEOUT' | 'UNSUPPORTED_OPTION' | 'STREAM_ABORTED' | 'STREAM_TIMEOUT' | 'STREAM_ERROR' | 'STREAM_ENDED_UNEXPECTEDLY' | 'COMMAND_FAILED' | 'CONFIRMATION_REQUIRED' | 'CONFIRMATION_DECLINED' | 'APPROVAL_REQUIRED' | 'APPROVAL_UNAVAILABLE' | 'OUTPUT_BUDGET_EXCEEDED' | 'INSUFFICIENT_SCOPE' | 'TASK_TOKEN_EXPIRED' | 'CALL_NOT_GRANTED' | 'IDEMPOTENCY_KEY_REUSED' | 'IDEMPOTENCY_IN_PROGRESS' | 'OUTCOME_UNKNOWN';
export const ErrorCodes: {
	readonly VALIDATION_ERROR: 'VALIDATION_ERROR';
	readonly INVALID_INPUT: 'INVALID_INPUT';
	readonly MISSING_REQUIRED_FIELD: 'MISSING_REQUIRED_FIELD';
	readonly INVALID_FORMAT: 'INVALID_FORMAT';
	readonly NOT_FOUND: 'NOT_FOUND';
	readonly ALREADY_EXISTS: 'ALREADY_EXISTS';
	readonly CONFLICT: 'CONFLICT';
	readonly UNAUTHORIZED: 'UNAUTHORIZED';
	readonly FORBIDDEN: 'FORBIDDEN';
	readonly TOKEN_EXPIRED: 'TOKEN_EXPIRED';
	readonly RATE_LIMITED: 'RATE_LIMITED';
	readonly QUOTA_EXCEEDED: 'QUOTA_EXCEEDED';
	readonly SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE';
	readonly TIMEOUT: 'TIMEOUT';
	readonly CONNECTION_ERROR: 'CONNECTION_ERROR';
	readonly INTERNAL_ERROR: 'INTERNAL_ERROR';
	readonly NOT_IMPLEMENTED: 'NOT_IMPLEMENTED';
	readonly UNKNOWN_ERROR: 'UNKNOWN_ERROR';
	readonly COMMAND_NOT_FOUND: 'COMMAND_NOT_FOUND';
	readonly INVALID_COMMAND_ARGS: 'INVALID_COMMAND_ARGS';
	readonly COMMAND_CANCELLED: 'COMMAND_CANCELLED';
	readonly COMMAND_EXECUTION_ERROR: 'COMMAND_EXECUTION_ERROR';
	readonly COMMAND_NOT_EXPOSED: 'COMMAND_NOT_EXPOSED';
	readonly COMMAND_NOT_IN_CONTEXT: 'COMMAND_NOT_IN_CONTEXT';
	readonly COMMAND_NOT_ALLOWED: 'COMMAND_NOT_ALLOWED';
	readonly UNKNOWN_TOOL: 'UNKNOWN_TOOL';
	readonly AMBIGUOUS_ACTION: 'AMBIGUOUS_ACTION';
	readonly INVALID_GROUPED_CALL: 'INVALID_GROUPED_CALL';
	readonly SESSION_REQUIRED: 'SESSION_REQUIRED';
	readonly CONTEXT_NOT_FOUND: 'CONTEXT_NOT_FOUND';
	readonly CONTEXT_DEPTH_EXCEEDED: 'CONTEXT_DEPTH_EXCEEDED';
	readonly INVALID_BATCH_REQUEST: 'INVALID_BATCH_REQUEST';
	readonly BATCH_TIMEOUT: 'BATCH_TIMEOUT';
	readonly COMMAND_SKIPPED: 'COMMAND_SKIPPED';
	readonly INVALID_PIPELINE_REQUEST: 'INVALID_PIPELINE_REQUEST';
	readonly PIPELINE_TIMEOUT: 'PIPELINE_TIMEOUT';
	readonly UNSUPPORTED_OPTION: 'UNSUPPORTED_OPTION';
	readonly STREAM_ABORTED: 'STREAM_ABORTED';
	readonly STREAM_TIMEOUT: 'STREAM_TIMEOUT';
	readonly STREAM_ERROR: 'STREAM_ERROR';
	readonly STREAM_ENDED_UNEXPECTEDLY: 'STREAM_ENDED_UNEXPECTEDLY';
	readonly COMMAND_FAILED: 'COMMAND_FAILED';
	readonly CONFIRMATION_REQUIRED: 'CONFIRMATION_REQUIRED';
	readonly CONFIRMATION_DECLINED: 'CONFIRMATION_DECLINED';
	readonly APPROVAL_REQUIRED: 'APPROVAL_REQUIRED';
	readonly APPROVAL_UNAVAILABLE: 'APPROVAL_UNAVAILABLE';
	readonly OUTPUT_BUDGET_EXCEEDED: 'OUTPUT_BUDGET_EXCEEDED';
	readonly INSUFFICIENT_SCOPE: 'INSUFFICIENT_SCOPE';
	readonly TASK_TOKEN_EXPIRED: 'TASK_TOKEN_EXPIRED';
	readonly CALL_NOT_GRANTED: 'CALL_NOT_GRANTED';
	readonly IDEMPOTENCY_KEY_REUSED: 'IDEMPOTENCY_KEY_REUSED';
	readonly IDEMPOTENCY_IN_PROGRESS: 'IDEMPOTENCY_IN_PROGRESS';
	readonly OUTCOME_UNKNOWN: 'OUTCOME_UNKNOWN';
}
export const RECOVERY_KINDS: readonly ['call', 'fix-input', 'retry', 'external', 'stop'];
export type Recovery = { kind: 'call'; command: string; input?: Record<string, unknown>; needs?: string[]; thenRetry?: boolean; } | { kind: 'fix-input'; input?: Record<string, unknown>; needs?: string[]; } | { kind: 'retry'; afterMs?: number; } | { kind: 'external'; } | { kind: 'stop'; };
export function createError(code: string, message: string, options?: Omit<CommandError, 'code' | 'message'>): CommandError;
export function internalError(message: string, cause?: Error): CommandError;
export function isCommandError(value: unknown): value is CommandError;
export function isCommandRecovery(value: unknown): value is Recovery;
export function notFoundError(resourceType: string, resourceId: string): CommandError;
export function rateLimitError(retryAfterSeconds?: number): CommandError;
export function timeoutError(operationName: string, timeoutMs: number): CommandError;
export function validationError(message: string, details?: Record<string, unknown>): CommandError;
export function withReadableRecovery(error: CommandError): CommandError;
export function wrapError(error: unknown): CommandError;
```

## `./internal/app-calls`

```ts
export type CallGrant = (command: string, context: CommandContext) => boolean;
export function appCallGranted(command: { expose?: ExposeOptions; } | undefined, name: string, context: CommandContext, grant: CallGrant | undefined): boolean;
export function callNotGranted(): CommandError;
```

## `./internal/bare-batch`

```ts
export interface AtomicBatchReservation {
	readonly context: CommandContext;
	refusal(): CommandError | undefined;
	settle(spent: boolean): Promise<void>;
	held?(): boolean;
}
export const DEFAULT_MAX_BATCH_PARALLELISM: 16;
export const DEFAULT_MAX_BATCH_SIZE: 500;
export interface ExecutorOptions {
	devMode?: boolean;
	maxBatchSize?: number;
	maxBatchParallelism?: number;
	validateCommand?: (name: string, input: unknown, context: CommandContext) => Promise<CommandError | undefined> | CommandError | undefined;
	reserveBatch?: (context: CommandContext, timeoutMs: number | undefined) => Promise<AtomicBatchReservation | undefined>;
	isReadOnly?: (name: string) => boolean;
	idempotencyOf?: (name: string) => IdempotencySupport | undefined;
	prepareUndoContext?: (context: CommandContext) => CommandContext;
	checkUndo?: (name: string, input: unknown, context: CommandContext) => Promise<CommandError | undefined> | CommandError | undefined;
}
export interface StreamExecutorOptions extends ExecutorOptions {
	timeout?: number;
}
export function checkBatchLimits(request: BatchRequest, limits?: Pick<ExecutorOptions, 'maxBatchSize' | 'maxBatchParallelism'>): CommandError | undefined;
export function executeBatch(request: BatchRequest, execute: CommandExecutor, context?: CommandContext, options?: ExecutorOptions, start?: { startedAt: string; startTime: number; }): Promise<BatchResult>;
export function executeOrdinaryBatch(request: BatchRequest, execute: CommandExecutor, context?: CommandContext, options?: ExecutorOptions, start?: { startedAt: string; startTime: number; }): Promise<BatchResult>;
export function executeStream<TOutput = unknown>(commandName: string, input: unknown, execute: CommandExecutor, context?: CommandContext, options?: StreamExecutorOptions): AsyncGenerator<StreamChunk<TOutput>, void, unknown>;
export function executionFailure(error: unknown, devMode?: boolean): CommandResult<never>;
export function failedBatchRequest(timing?: Parameters<typeof createFailedBatchResult>[1], details?: CommandError['details'], suggestion?: string): BatchResult;
export function roundBatchMs(ms: number): number;
```

## `./internal/canonical-json`

```ts
export function canonicalJson(value: unknown): string;
```

## `./internal/direct-allow`

```ts
export type DirectAllow = (name: string) => boolean;
export function commandNotAllowed(name: string): CommandError;
export function directAllows(allow: DirectAllow, name: string): boolean;
```

## `./internal/direct-approval`

```ts
export interface DirectApprovalExchange {
	bind(context: CommandContext): CommandContext;
	pending(): Omit<DirectApprovalHold, 'approvalToken'> | undefined;
	approve(): void;
	dispose(): void;
}
export interface DirectApprovalHold {
	approvalToken: string;
	approvalId?: string;
	expiresAt: string;
	summary: string;
	reason?: string;
}
export function createDirectApprovalExchange(): DirectApprovalExchange;
export function directApprovalExchange(context: CommandContext): DirectApprovalExchange | undefined;
export function holdDirectApproval(context: CommandContext, hold: DirectApprovalHold): void;
export function publicDirectContext(context: CommandContext): CommandContext;
export function takeDirectApproval(context: CommandContext): string | undefined;
```

## `./internal/dispatch-id`

```ts
export const DISPATCH_ID_KEY: 'dispatchId';
export function createDispatchId(): string;
export function createTraceId(): string;
export function presetDispatchId(context: CommandContext, id: string): void;
export function setDispatchId(context: CommandContext, id: string): void;
export function takeDispatchId(context: CommandContext): string;
export function traceIdEntropyError(): CommandError;
export function tryCreateTraceId(): string | undefined;
```

## `./internal/idempotency`

```ts
export type CallIdempotencyKey = { readonly kind: 'none'; } | { readonly kind: 'key'; readonly key: string; readonly setByEngine: boolean; } | { readonly kind: 'invalid'; };
export const IDEMPOTENCY_KEY_DELIVERED: typeof IDEMPOTENCY_KEY_DELIVERED;
export const IDEMPOTENCY_KEY_SET_BY_ENGINE: typeof IDEMPOTENCY_KEY_SET_BY_ENGINE;
export function deliverIdempotencyKey(context: CommandContext, key: CallIdempotencyKey): void;
export function requestIdempotencyContext(context: CommandContext): CommandContext;
export function resolveIdempotencyKey(context: CommandContext | undefined): CallIdempotencyKey;
export function withDerivedIdempotencyKey(context: CommandContext, kind: 'batch' | 'pipeline', index: number): CommandContext;
export function withEngineIdempotencyKey(context: CommandContext, key: string | undefined): CommandContext;
export function withUndoIdempotencyKey(context: CommandContext, index: number): CommandContext;
```

## `./internal/process-tree`

```ts
export function killProcessTree(child: ChildProcess): void;
```

## `./internal/timer`

```ts
export const MAX_TIMER_MS: 2147483647;
export function clampTimerDelay(ms: number): number;
```

## `./journal-file`

```ts
export class FileJournalSink implements JournalSink {
	constructor(path: string);
	readonly path: string;
	append(record: JournalRecord): Promise<JournalEntry>;
	read(range?: JournalRange): Promise<JournalEntry[]>;
}
```

## `./journal-indexeddb`

```ts
export class IndexedDbJournalError extends Error {
	constructor(code: IndexedDbJournalErrorCode, message: string, suggestion: string, retryable?: boolean);
	readonly code: IndexedDbJournalErrorCode;
	readonly suggestion: string;
	readonly retryable: boolean;
}
export type IndexedDbJournalErrorCode = 'JOURNAL_LOCKED' | 'JOURNAL_LOCK_UNAVAILABLE' | 'JOURNAL_CLOSED' | 'JOURNAL_STORAGE_UNAVAILABLE' | 'JOURNAL_STORAGE_ERROR';
export class IndexedDbJournalSink implements JournalSink {
	constructor(options: IndexedDbJournalSinkOptions);
	readonly name: string;
	readonly lockName: string;
	lock(): Promise<void>;
	append(record: JournalRecord): Promise<JournalEntry>;
	read(range?: JournalRange): Promise<JournalEntry[]>;
	close(): Promise<void>;
}
export interface IndexedDbJournalSinkOptions {
	name: string;
	indexedDB?: IDBFactory;
	locks?: LockManager;
}
```

## `./platform`

```ts
export const DEFAULT_MAX_OUTPUT_BYTES: number;
export enum ExecErrorCode {
	TIMEOUT = "TIMEOUT",
	SIGNAL = "SIGNAL",
	EXIT_CODE = "EXIT_CODE",
	SPAWN_FAILED = "SPAWN_FAILED",
	OUTPUT_LIMIT_EXCEEDED = "OUTPUT_LIMIT_EXCEEDED",
}
export interface ExecOptions {
	cwd?: string;
	timeout?: number;
	debug?: boolean;
	env?: Record<string, string>;
	maxOutputBytes?: number;
}
export interface ExecResult {
	stdout: string;
	stderr: string;
	exitCode: number;
	errorCode?: ExecErrorCode;
	durationMs: number;
}
export interface PrepareSpawnOptions {
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	cwd?: string;
	isFile?: (path: string) => boolean;
}
export interface PreparedSpawn {
	command: string;
	args: string[];
	windowsVerbatimArguments: boolean;
}
export function createExecResult(stdout: string, stderr: string, exitCode: number, durationMs: number, errorCode?: ExecErrorCode): ExecResult;
export function exec(cmd: string[], options?: ExecOptions): Promise<ExecResult>;
export function findUp(filename: string, cwd?: string): string | null;
export function getTempDir(): string;
export function isExecError(result: ExecResult): boolean;
export const isLinux: boolean;
export const isMac: boolean;
export const isWindows: boolean;
export function normalizePath(path: string): string;
export function prepareSpawn(command: string, args: readonly string[], options?: PrepareSpawnOptions): PreparedSpawn;
```

## `./result`

```ts
export interface CommandResult<T = unknown> {
	success: boolean;
	data?: T;
	error?: CommandError;
	confidence?: number;
	reasoning?: string;
	sources?: Source[];
	plan?: PlanStep[];
	alternatives?: Alternative<T>[];
	warnings?: Warning[];
	suggestions?: string[];
	metadata?: ResultMetadata;
	undoCommand?: string;
	undoArgs?: Record<string, unknown>;
}
export interface ResultMetadata {
	executionTimeMs?: number;
	commandVersion?: string;
	traceId?: string;
	timestamp?: string;
	actorKind?: 'human' | 'agent' | 'service' | 'script' | 'test';
	idempotentReplay?: true;
	'dev.afd/outputBudget'?: OutputBudgetReport;
	[key: string]: unknown;
}
export function error<T = unknown>(code: string, message: string, options?: { suggestion?: string; retryable?: boolean; recovery?: Recovery; details?: Record<string, unknown>; }): CommandResult<T>;
export function failure<T = never>(error: CommandError, options?: Omit<CommandResult<T>, 'success' | 'data' | 'error'>): CommandResult<T>;
export function isFailure<T>(result: CommandResult<T>): result is CommandResult<T> & { success: false; error: CommandError; };
export function isSuccess<T>(result: CommandResult<T>): result is CommandResult<T> & { success: true; data: T; };
export function success<T>(data: T, options?: Omit<CommandResult<T>, 'success' | 'data' | 'error'>): CommandResult<T>;
```

## `(not exported)`

Declared by the package and reached from its exports without being exported.

```ts
declare interface HandoffCommandLike {
	handoff?: boolean;
	handoffProtocol?: string;
	tags?: string[];
}
declare interface JournalContextFields {
	context?: Record<string, unknown>;
	contextOmitted?: string[];
}
declare interface McpToolAction extends McpToolCommandMeta {
	action: string;
	command: string;
	description: string;
	inputSchema: { type: 'object'; properties?: Record<string, unknown>; required?: string[]; };
}
declare interface McpToolCommandMeta {
	category?: string;
	requires?: string[];
	mutation?: boolean;
	destructive?: boolean;
	undoable?: boolean;
	approval?: 'not-required' | 'required' | 'conditional';
	examples?: { title: string; input: unknown; }[];
	outputSchema?: Record<string, unknown>;
	contexts?: string[];
	[AFD_OUTPUT_BUDGET_META_KEY]?: OutputBudget;
}
declare type MetadataFields = {
	category?: string | undefined;
	requires?: string[] | undefined;
	mutation?: boolean | undefined;
	idempotency?: IdempotencySupport | undefined;
	destructive?: boolean | undefined;
	undoable?: boolean | undefined;
	examples?: CommandExample<unknown>[] | undefined;
	contexts?: string[] | undefined;
	scopes?: string[] | undefined;
	confirmationMode?: 'host-verified' | undefined;
	toolMeta?: Record<string, unknown> | undefined;
	task?: TaskSupport | undefined;
}
```
