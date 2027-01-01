# @lushly-dev/afd-testing API report

<!-- api-report-format: 2 -->

Generated from source by `node scripts/release/api-report.mjs --write`. Do not edit it: `pnpm check` fails on a stale
or hand-edited report, and on an API change that its own release fragments do not bump enough.

## `.`

```ts
export interface Actor {
	kind: 'human' | 'agent' | 'service' | 'script' | 'test';
	id?: string;
	label?: string;
	onBehalfOf?: string;
}
export interface AdapterAppliedCommand {
	command: string;
	input?: Record<string, unknown>;
	result?: CommandResult<unknown>;
}
export interface AdapterApplyFixtureResult {
	appliedCommands: AppliedCommand[];
	warnings?: string[];
}
export interface AdapterCliConfig {
	command: string;
	defaultArgs?: string[];
	inputFormat: 'json-arg' | 'json-stdin' | 'flags';
	outputFormat: 'json' | 'text';
	env?: Record<string, string>;
}
export type AdapterCommandHandler = (command: string, input: Record<string, unknown>) => Promise<CommandResult<unknown>>;
export interface AdapterContext {
	cli: string;
	handler?: CommandHandler;
	cwd?: string;
	env?: Record<string, string>;
	onPluginRecords?: (pluginKey: string, records: Record<string, unknown>[], kind?: string) => Promise<CommandResult<unknown> | AppliedCommand[] | undefined>;
	onCollections?: (collectionName: string, collection: Record<string, unknown>) => Promise<CommandResult<unknown> | AppliedCommand[] | undefined>;
	pluginRecordsCommand?: string;
	collectionsCommand?: string;
}
export interface AdapterFixtureConfig {
	schema?: object;
	apply: FixtureApplicator;
	reset: FixtureResetter;
	validate?: FixtureValidator;
}
export interface AdapterRegistry {
	register(adapter: AppAdapter): void;
	get(name: string): AppAdapter | undefined;
	list(): AppAdapter[];
	detect(fixture: unknown): AppAdapter | undefined;
	has(name: string): boolean;
}
export interface AdapterRegistryOptions {
	adapters?: AppAdapter[];
	defaultAdapter?: string;
}
export interface AgentEnhancedResult<T> extends CommandResult<T> {
	_agentHints: AgentHints;
}
export interface AgentHints {
	shouldRetry: boolean;
	relatedCommands: string[];
	nextSteps: string[];
	interpretationConfidence: number;
	lowConfidenceSteps?: number[];
	untestedCommands?: string[];
	errorCodes?: string[];
}
export interface AppAdapter {
	name: string;
	version: string;
	cli: CliConfig;
	fixture: FixtureConfig;
	commands: CommandsConfig;
	errors: ErrorsConfig;
	jobs: JobsConfig;
}
export interface AppliedCommand {
	command: string;
	input?: Record<string, unknown>;
}
export interface ApplyFixtureOptions {
	adapter?: AppAdapter;
	cwd?: string;
	env?: Record<string, string>;
	signal?: AbortSignal;
	clock?: Clock;
	onPluginRecords?: PluginRecordSeedingHook;
	onCollections?: CollectionSeedingHook;
	pluginRecordsCommand?: string;
	collectionsCommand?: string;
}
export interface ApplyFixtureResult {
	success: boolean;
	error?: string;
	appliedCommands: AppliedCommand[];
	warnings?: string[];
}
export interface AssertionMatcher {
	equals?: unknown;
	contains?: string;
	matches?: string;
	exists?: boolean;
	notExists?: boolean;
	length?: number;
	minLength?: number;
	maxLength?: number;
	includes?: unknown;
	containsMatch?: unknown;
	containsAll?: unknown[];
	notContainsMatch?: unknown;
	every?: unknown;
	gte?: number;
	lte?: number;
	between?: [number, number];
}
export interface AssertionResult {
	path: string;
	matcher: string;
	passed: boolean;
	expected: unknown;
	actual: unknown;
	description?: string;
}
export type AssertionValue = string | number | boolean | AssertionMatcher | null;
export const CLAUDE_CODE_SKILL_LIMITS: {
	readonly skillsPerServer: 100;
	readonly textFileBytes: 100000;
	readonly skillBytes: 400000;
}
export const CLAUDE_CODE_SOURCE: 'Claude Code';
export interface CliConfig {
	cliPath?: string;
	cwd?: string;
	env?: Record<string, string>;
	timeout?: number;
	serverUrl?: string;
	transport?: 'sse' | 'http';
	verbose?: boolean;
}
export class CliWrapper {
	constructor(config?: CliConfig);
	execute(command: string, input?: Record<string, unknown>, options?: ExecuteOptions): Promise<ExecuteResult>;
	configure(config: Partial<CliConfig>): void;
}
export interface Clock {
	now(): number;
}
export interface CollectionEntrySeed {
	path?: string;
	content?: unknown;
	metadata?: Record<string, unknown>;
	[key: string]: unknown;
}
export type CollectionExpectation = unknown[] | AssertionMatcher;
export interface CollectionFixture {
	own?: boolean;
	entries?: CollectionEntrySeed[];
	[key: string]: unknown;
}
export type CollectionSeedingHook = (collectionName: string, collection: CollectionFixture, context: { handler: FixtureCommandHandler; signal?: AbortSignal; clock?: Clock; }) => Promise<void> | Promise<CommandResult<unknown> | AppliedCommand[]>;
export interface CommandCoverage {
	command: string;
	scenarioCount: number;
	stepCount: number;
	usedIn: string[];
	hasErrorTests: boolean;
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
export type CommandHandler = (command: string, input?: Record<string, unknown>, context?: CommandContext, meta?: Record<string, unknown>) => Promise<CommandResult<unknown>>;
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
export interface CommandTestResult<T> {
	result: CommandResult<T>;
	validation: ValidationResult;
	executionTimeMs: number;
	isValid: boolean;
	isSuccess: boolean;
	isFailure: boolean;
}
export interface CommandsConfig {
	list: () => Promise<string[]> | string[];
	getSchema?: (command: string) => Promise<object> | object;
	getDescription?: (command: string) => string;
	mapFileToCommands?: (filePath: string) => string[];
}
export interface ComplexityBreakdown {
	fields: number;
	depth: number;
	unions: number;
	intersections: number;
	enums: number;
	patterns: number;
	bounds: number;
	optionalRatio: number;
}
export interface ComplexityResult {
	score: number;
	tier: 'low' | 'medium' | 'high' | 'critical';
	breakdown: ComplexityBreakdown;
}
export interface CoverageSummary {
	totalScenarios: number;
	totalSteps: number;
	commands: { tested: number; known?: number; coverage?: number; untested?: string[]; };
	errors: { tested: number; known?: number; coverage?: number; untested?: string[]; };
	jobs: { count: number; names: string[]; };
}
export const DESCRIPTION_VERBS: Set<string>;
export interface DescriptionQualityOptions {
	minLength?: number;
	additionalVerbs?: string[];
}
export interface DirectTestRegistryOptions extends Omit<DirectRegistryOptions, 'interface' | 'tools'> {
	interface?: 'agent' | 'palette' | 'mcp' | 'cli' | undefined;
}
export interface EnvironmentInfo {
	nodeVersion: string;
	platform: string;
	afdVersion?: string;
	targetApp?: string;
	cwd: string;
}
export interface ErrorCoverage {
	errorCode: string;
	scenarioCount: number;
	testedIn: string[];
}
export interface ErrorsConfig {
	list: () => Promise<string[]> | string[];
	getDescription?: (code: string) => string;
	isRetryable?: (code: string) => boolean;
}
export interface EvaluationResult {
	passed: boolean;
	assertions: AssertionResult[];
	error?: StepError;
}
export interface ExecuteError {
	success: false;
	error: StepError;
	durationMs: number;
	stdout: string;
	stderr: string;
	exitCode?: number;
}
export interface ExecuteOptions {
	timeout?: number;
	env?: Record<string, string>;
	signal?: AbortSignal;
}
export type ExecuteResult = ExecuteSuccess | ExecuteError;
export interface ExecuteScenarioOptions {
	signal?: AbortSignal;
}
export interface ExecuteSuccess {
	success: true;
	result: CommandResult<unknown>;
	durationMs: number;
	stdout: string;
	stderr: string;
}
export type ExecutedStepOutcome = 'pass' | 'fail' | 'error';
export type ExecutedStepResult = Omit<StepResult, 'outcome'> & { outcome: ExecutedStepOutcome; };
export interface ExecutorConfig extends CliConfig, ScenarioHooks {
	stopOnFailure?: boolean;
	basePath?: string;
}
export interface Expectation {
	success: boolean;
	data?: Record<string, unknown>;
	metadata?: Record<string, unknown>;
	error?: { code?: string; message?: string; suggestion?: string | AssertionMatcher; recovery?: Record<string, unknown>; details?: Record<string, unknown> | AssertionMatcher; };
	reasoning?: string;
	confidence?: number;
	alternatives?: CollectionExpectation;
	warnings?: CollectionExpectation;
	sources?: CollectionExpectation;
}
export interface FindExpectationProblemsOptions {
	allowStepReferences?: boolean;
}
export type FixtureApplicator = (fixture: unknown, context: AdapterContext) => Promise<ApplyFixtureResult>;
export type FixtureCommandHandler = (command: string, input?: Record<string, unknown>, context?: { signal?: AbortSignal; clock?: Clock; }) => Promise<CommandResult<unknown>>;
export interface FixtureConfig {
	file: string;
	base?: string;
	overrides?: Record<string, unknown>;
}
export interface FixtureData {
	$schema?: string;
	app?: string;
	version?: string;
	description?: string;
	setup?: { command: string; input?: Record<string, unknown>; }[];
	pluginRecords?: PluginRecordsFixture;
	collections?: WorkspaceCollectionsFixture;
	[key: string]: unknown;
}
export type FixtureResetter = (context: AdapterContext) => Promise<void>;
export interface FixtureValidationResult {
	valid: boolean;
	errors?: string[];
}
export type FixtureValidator = (fixture: unknown) => Promise<FixtureValidationResult>;
export interface FollowExpectation {
	input?: Record<string, unknown>;
	expect?: Expectation;
	retry?: Expectation;
}
export interface GenericAdapterOptions {
	version?: string;
	cliCommand?: string;
	defaultArgs?: string[];
	inputFormat?: 'json-arg' | 'json-stdin' | 'flags';
	outputFormat?: 'json' | 'text';
	commands?: string[];
	errors?: string[];
	jobs?: string[];
}
export const INJECTION_PATTERNS: InjectionPattern[];
export class InProcessExecutor {
	constructor(config: InProcessExecutorConfig);
	execute(scenario: Scenario, options?: ExecuteScenarioOptions): Promise<ScenarioResult>;
}
export interface InProcessExecutorConfig extends ScenarioHooks {
	handler: CommandHandler;
	stopOnFailure?: boolean;
	context?: CommandContext;
	basePath?: string;
	fixtureRoot?: string;
	dryRun?: boolean;
	onFixtureLoaded?: (fixture: FixtureData, appliedCommands: Array<{ command: string; input?: unknown; }>, warnings: string[]) => void;
	onPluginRecords?: PluginRecordSeedingHook;
	onCollections?: CollectionSeedingHook;
	pluginRecordsCommand?: string;
	collectionsCommand?: string;
	supportsActorAndClock?: boolean;
}
export interface InjectionMatch {
	patternId: string;
	matchedText: string;
	description: string;
}
export interface InjectionPattern {
	id: string;
	pattern: RegExp;
	description: string;
	example: string;
}
export class InvalidExpectationError extends Error {
	constructor(problems: string[]);
	readonly problems: string[];
}
export interface JobCoverage {
	job: string;
	scenarioCount: number;
	tags: string[];
	avgSteps: number;
}
export interface JobsConfig {
	list: () => Promise<string[]> | string[];
	getDescription?: (job: string) => string;
	getRelatedCommands?: (job: string) => string[];
}
export interface JsonRpcError {
	code: number;
	message: string;
	data?: unknown;
}
export interface JsonRpcRequest {
	jsonrpc: '2.0';
	id?: string | number;
	method: string;
	params?: unknown;
}
export interface JsonRpcResponse {
	jsonrpc: '2.0';
	id?: string | number | null;
	result?: unknown;
	error?: JsonRpcError;
}
export interface LoadFixtureOptions {
	basePath?: string;
	validate?: boolean;
	rootDir?: string;
}
export type LoadFixtureResult = { success: true; data: FixtureData; path: string; } | { success: false; error: string; path?: string; };
export interface ManualClock extends Clock {
	set(at: ClockInstant): void;
	advance(ms: number): void;
}
export interface McpTestingServer {
	handleRequest(request: JsonRpcRequest & { id: string | number; }): Promise<JsonRpcResponse>;
	handleRequest(request: JsonRpcRequest): Promise<JsonRpcResponse | undefined>;
	getTools(): McpTool[];
	executeTool<T>(name: string, input: unknown): Promise<AgentEnhancedResult<T>>;
	name: string;
	version: string;
}
export interface McpTestingServerOptions {
	name?: string;
	version?: string;
	commandHandler?: (name: string, input: unknown) => Promise<CommandResult<unknown>>;
	cwd?: string;
	verbose?: boolean;
}
export interface McpTool {
	name: string;
	description: string;
	inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[]; additionalProperties?: boolean; };
}
export class MockMcpServer {
	constructor(commands?: (CommandDefinition<unknown, unknown> | AnyZodCommandDefinition)[], options?: MockServerOptions);
	register(command: AnyZodCommandDefinition): void;
	register<TInput = unknown, TOutput = unknown>(command: CommandDefinition<TInput, TOutput>): void;
	handleRequest(request: McpRequest): Promise<McpResponse>;
	getRequestLog(): Array<{ request: McpRequest; response: McpResponse; }>;
	clearRequestLog(): void;
	getTools(activeContext?: string): McpTool[];
	reset(): void;
}
export interface MockServerOptions extends Omit<DirectRegistryOptions, 'interface' | 'tools'> {}
export interface ParseError {
	success: false;
	error: string;
	path?: string;
	line?: number;
}
export type ParseResult = ParseSuccess | ParseError;
export interface ParseSuccess {
	success: true;
	scenario: Scenario;
}
export type PluginRecordSeed = { [x: string]: unknown; };
export type PluginRecordSeedingHook = (pluginKey: string, records: PluginRecordSeed[], context: { kind?: string; handler: FixtureCommandHandler; signal?: AbortSignal; clock?: Clock; }) => Promise<void> | Promise<CommandResult<unknown> | AppliedCommand[]>;
export type PluginRecordsFixture = { [x: string]: PluginRecordSeed[] | Record<string, PluginRecordSeed[]>; };
export interface RandomSource {
	next(): number;
	readonly seed?: string;
}
export interface RegisteredTool<TInput = unknown, TOutput = unknown> {
	tool: McpTool;
	handler: ToolHandler<TInput, TOutput>;
}
export interface ReporterConfig {
	format?: 'human' | 'json';
	verbose?: boolean;
	colors?: boolean;
	output?: NodeJS.WritableStream;
}
export interface ResultValidationOptions {
	requireData?: boolean;
	requireConfidence?: boolean;
	requireReasoning?: boolean;
	requireSources?: boolean;
}
export interface RunConfig extends ScenarioHooks {
	stopOnFailure: boolean;
	dryRun?: boolean;
	signal?: AbortSignal;
	clock?: Clock;
	actor?: Actor;
	scope?: unknown;
	supportsActorAndClock?: boolean;
	supportsMeta?: boolean;
	setup?: (signal: AbortSignal, context?: StepExecutionContext) => Promise<SetupOutcome>;
	runStep: (step: Step, stepId: string, signal: AbortSignal, context?: StepExecutionContext) => Promise<ExecutedStepResult>;
}
export interface Scenario {
	name: string;
	description: string;
	job: string;
	tags: string[];
	version?: string;
	fixture?: FixtureConfig;
	isolation?: 'fresh' | 'chained';
	dependsOn?: string[];
	timeout?: number;
	clock?: string | number;
	steps: Step[];
	verify?: Verification;
	sourcePath?: string;
}
export interface ScenarioCommandReference {
	command: string;
	stepCount: number;
	scenarioCount: number;
	scenarios: string[];
	hasErrorTests: boolean;
}
export interface ScenarioCoverageCheckResult {
	covered: string[];
	uncovered: string[];
	unknown: string[];
	coveragePercent: number;
	totalExpected: number;
	totalScenarios: number;
	totalSteps: number;
	stepCounts: Record<string, number>;
	commands: ScenarioCommandReference[];
}
export interface ScenarioCoverageInput {
	directory?: string;
	scenarios?: string[];
	job?: string;
	tags?: string[];
	knownCommands?: string[];
	knownErrors?: string[];
	format?: 'json' | 'terminal' | 'markdown';
	output?: string;
}
export interface ScenarioCoverageOutput {
	summary: CoverageSummary;
	commandCoverage: CommandCoverage[];
	errorCoverage: ErrorCoverage[];
	jobCoverage: JobCoverage[];
	formattedOutput?: string;
}
export interface ScenarioCreateInput {
	name: string;
	job: string;
	description?: string;
	directory?: string;
	filename?: string;
	tags?: string[];
	fixture?: string;
	steps?: ScenarioStepInput[];
	commands?: string[];
	overwrite?: boolean;
	template?: 'blank' | 'crud' | 'error-handling' | 'workflow';
}
export interface ScenarioCreateOutput {
	path: string;
	scenario: Scenario;
	overwritten: boolean;
}
export interface ScenarioError {
	type: 'parse_error' | 'fixture_failed' | 'timeout' | 'aborted' | 'unsupported';
	message: string;
}
export interface ScenarioEvaluateInput {
	handler: CommandHandler;
	directory?: string;
	scenarios?: string[];
	job?: string;
	tags?: string[];
	failFast?: boolean;
	concurrency?: number;
	format?: 'json' | 'terminal' | 'markdown' | 'junit';
	output?: string;
	basePath?: string;
	fixtureRoot?: string;
	timeout?: number;
	title?: string;
}
export interface ScenarioEvaluateOutput {
	report: TestReport;
	exitCode: number;
	formattedOutput?: string;
}
export class ScenarioExecutor {
	constructor(config?: ExecutorConfig);
	execute(scenario: Scenario, options?: ExecuteScenarioOptions): Promise<ScenarioResult>;
	executeAll(scenarios: Scenario[]): Promise<ScenarioResult[]>;
	configure(config: Partial<ExecutorConfig>): void;
}
export interface ScenarioHooks {
	beforeStep?: (step: Step, stepId: string, signal: AbortSignal) => Promise<void> | void;
	afterStep?: (step: Step, result: StepResult, signal: AbortSignal) => Promise<void> | void;
	onStepComplete?: (step: Step, result: StepResult) => void;
	onScenarioStart?: (scenario: Scenario) => void;
	onScenarioComplete?: (result: ScenarioResult) => void;
}
export interface ScenarioListInput {
	directory?: string;
	job?: string;
	tags?: string[];
	status?: 'passed' | 'failed' | 'unknown';
	recursive?: boolean;
	search?: string;
	sortBy?: 'name' | 'job' | 'stepCount' | 'lastRun';
	sortOrder?: 'asc' | 'desc';
	format?: 'json' | 'table' | 'names';
	pattern?: string;
}
export interface ScenarioListOutput {
	total: number;
	filtered: number;
	scenarios: ScenarioSummary[];
	filters: { job?: string; tags?: string[]; status?: string; search?: string; };
	parseErrors: ScenarioParseFailure[];
	formattedOutput?: string;
}
export type ScenarioOutcome = 'pass' | 'fail' | 'skip' | 'error' | 'partial';
export interface ScenarioParseFailure {
	path: string;
	error: string;
}
export interface ScenarioResult {
	scenarioPath: string;
	jobName: string;
	jobDescription?: string;
	outcome: ScenarioOutcome;
	durationMs: number;
	stepResults: StepResult[];
	passedSteps: number;
	failedSteps: number;
	skippedSteps: number;
	fixture?: string;
	verification?: VerificationResult;
	error?: ScenarioError;
	warnings?: string[];
	startedAt: Date;
	completedAt: Date;
}
export interface ScenarioStepInput {
	description: string;
	command: string;
	input?: Record<string, unknown>;
	expectSuccess?: boolean;
	expectData?: Record<string, unknown>;
	expectError?: string;
}
export interface ScenarioSuggestInput {
	context: SuggestionContext;
	files?: string[];
	command?: string;
	query?: string;
	directory?: string;
	knownCommands?: string[];
	limit?: number;
	includeSkeleton?: boolean;
}
export interface ScenarioSuggestOutput {
	suggestions: ScenarioSuggestion[];
	totalFound: number;
	reasoning: string;
	context: SuggestionContext;
}
export interface ScenarioSuggestion {
	name: string;
	job: string;
	reason: string;
	confidence: number;
	priority: 'low' | 'medium' | 'high';
	tags?: string[];
	commands?: string[];
	skeleton?: Partial<Scenario>;
}
export interface ScenarioSummary {
	name: string;
	job: string;
	description?: string;
	path: string;
	tags: string[];
	stepCount: number;
	hasFixture: boolean;
	lastRunStatus?: 'passed' | 'failed' | 'unknown';
	lastRunAt?: Date;
}
export interface ScenarioValidationResult {
	valid: boolean;
	errors: string[];
	warnings: string[];
	metadata: { name: string; job: string; stepCount: number; hasFixture: boolean; tags: string[]; };
}
export interface SchemaOverlapResult {
	commandA: string;
	commandB: string;
	sharedFields: string[];
	uniqueToA: string[];
	uniqueToB: string[];
	overlapRatio: number;
	typesCompatible: boolean;
}
export interface SetupOutcome {
	error?: string;
	warnings?: string[];
}
export interface SimilarityMatrix {
	pairs: SimilarityPair[];
	get(commandA: string, commandB: string): number;
}
export interface SimilarityOptions {
	removeStopWords?: boolean;
	caseInsensitive?: boolean;
	additionalStopWords?: string[];
	threshold?: number;
}
export interface SimilarityPair {
	commandA: string;
	commandB: string;
	score: number;
}
export interface SkillLimitFinding {
	rule: SkillLimitRule;
	severity: 'warning';
	skill: string;
	file?: string;
	source: 'Claude Code';
	message: string;
	suggestion: string;
	evidence: Record<string, unknown>;
}
export type SkillLimitRule = 'claude-code-skill-count' | 'claude-code-file-size' | 'claude-code-skill-size' | 'claude-code-unsupported-file';
export interface SkillManifestEntry {
	uri: string;
	frontmatter?: Record<string, unknown>;
	resources?: unknown;
}
export interface SkillManifestResource {
	uri: string;
	size?: number;
	digest?: string;
}
export interface Step {
	command: string;
	input?: Record<string, unknown>;
	meta?: Record<string, unknown>;
	description?: string;
	actor?: StepActor;
	scope?: StepScope;
	expect: Expectation;
	continueOnFailure?: boolean;
	advanceClockMs?: number;
	follow?: FollowExpectation;
}
export type StepActor = 'human' | 'agent' | 'service' | 'script' | 'test' | Actor;
export interface StepError {
	type: 'parse_error' | 'timeout' | 'unknown' | 'command_failed' | 'expectation_mismatch' | 'reference_error';
	message: string;
	expected?: unknown;
	actual?: unknown;
	path?: string;
	cause?: Error;
}
export interface StepExecutionContext {
	actor?: Actor;
	scope?: unknown;
	clock?: Clock;
}
export type StepOutcome = 'pass' | 'fail' | 'skip' | 'error';
export class StepReferenceError extends Error {
	constructor(message: string);
}
export interface StepResult {
	stepId: string;
	command: string;
	outcome: StepOutcome;
	durationMs: number;
	commandResult?: CommandResult<unknown>;
	error?: StepError;
	assertions: AssertionResult[];
	skippedReason?: string;
	follow?: StepResult[];
}
export type StepScope = string | Record<string, unknown>;
export type SuggestionContext = 'natural' | 'command' | 'failed' | 'changed-files' | 'uncovered';
export interface SurfaceCommand {
	name: string;
	description: string;
	category?: string;
	jsonSchema?: JsonSchema;
	requires?: string[];
	examples?: CommandExample<unknown>[];
	outputJsonSchema?: JsonSchema;
	hasOutputSchema?: boolean;
	contexts?: string[];
	mutation?: boolean;
	idempotency?: string;
}
export interface SurfaceFinding {
	rule: SurfaceRule;
	severity: 'error' | 'warning' | 'info';
	message: string;
	commands: string[];
	suggestion: string;
	evidence?: Record<string, unknown>;
	suppressed?: boolean;
}
export type SurfaceRule = 'similar-descriptions' | 'schema-overlap' | 'naming-convention' | 'naming-collision' | 'missing-category' | 'missing-context' | 'description-injection' | 'description-quality' | 'orphaned-category' | 'schema-complexity' | 'unresolved-prerequisite' | 'circular-prerequisite' | 'missing-output-schema' | 'missing-idempotency';
export interface SurfaceValidationOptions {
	similarityThreshold?: number;
	schemaOverlapThreshold?: number;
	detectInjection?: boolean;
	checkDescriptionQuality?: boolean;
	minDescriptionLength?: number;
	enforceNaming?: boolean;
	namingPattern?: RegExp;
	skipCategories?: string[];
	strict?: boolean;
	suppressions?: string[];
	additionalInjectionPatterns?: InjectionPattern[];
	checkSchemaComplexity?: boolean;
	schemaComplexityThreshold?: number;
	configuredContexts?: string[];
}
export interface SurfaceValidationResult {
	valid: boolean;
	findings: SurfaceFinding[];
	summary: SurfaceValidationSummary;
}
export interface SurfaceValidationSummary {
	commandCount: number;
	errorCount: number;
	warningCount: number;
	infoCount: number;
	suppressedCount: number;
	rulesEvaluated: string[];
	durationMs: number;
}
export class TerminalReporter {
	constructor(config?: ReporterConfig);
	reportScenario(result: ScenarioResult): void;
	reportAll(results: ScenarioResult[]): void;
	reportTestReport(report: TestReport): void;
	reportStepProgress(step: Step, result: StepResult, stepIndex: number, totalSteps: number): void;
	reportScenarioStart(jobName: string, description?: string): void;
}
export interface TestContext extends CommandContext {
	now?: Date;
	userId?: string;
	testData?: Record<string, unknown>;
}
export interface TestReport {
	title: string;
	durationMs: number;
	scenarios: ScenarioResult[];
	summary: TestSummary;
	generatedAt: Date;
	environment?: EnvironmentInfo;
}
export interface TestSummary {
	totalScenarios: number;
	passedScenarios: number;
	failedScenarios: number;
	errorScenarios: number;
	skippedScenarios: number;
	totalSteps: number;
	passedSteps: number;
	failedSteps: number;
	skippedSteps: number;
	passRate: number;
}
export interface TodoFixture {
	app: 'todo';
	version?: string;
	description?: string;
	clearFirst?: boolean;
	todos?: TodoSeed[];
}
export interface TodoSeed {
	title: string;
	description?: string;
	priority?: 'low' | 'medium' | 'high';
	completed?: boolean;
}
export interface ToolExecutionContext {
	commandHandler?: (name: string, input: unknown) => Promise<CommandResult<unknown>>;
	cwd?: string;
}
export type ToolHandler<TInput, TOutput> = (input: TInput) => Promise<AgentEnhancedResult<TOutput>>;
export const UNSUPPORTED_SCENARIO_FIELDS: Readonly<Record<string, string>>;
export interface ValidationError {
	path: string;
	message: string;
	code: string;
}
export interface ValidationResult {
	valid: boolean;
	errors: ValidationError[];
	warnings: ValidationWarning[];
}
export interface ValidationWarning {
	path: string;
	message: string;
	code: string;
}
export interface Verification {
	snapshot?: string;
	assertions?: string[];
	custom?: string;
}
export interface VerificationQueryResult {
	command: string;
	passed: boolean;
	expected: unknown;
	actual: unknown;
	error?: string;
}
export interface VerificationResult {
	passed: boolean;
	queryResults: VerificationQueryResult[];
}
export type WorkspaceCollectionsFixture = { [x: string]: CollectionEntrySeed[] | CollectionFixture; };
export function applyFixture(data: FixtureData, handler: FixtureCommandHandler, options?: ApplyFixtureOptions): Promise<ApplyFixtureResult>;
export function assertAiResult<T>(result: CommandResult<T>, options?: { minConfidence?: number; requireSources?: boolean; requireAlternatives?: boolean; }): void;
export function assertConfidence<T>(result: CommandResult<T>, minConfidence: number, message?: string): void;
export function assertErrorCode<T>(result: CommandResult<T>, expectedCode: string, message?: string): void;
export function assertFailure<T>(result: CommandResult<T>, message?: string): asserts result is CommandResult<T> & { success: false; error: CommandError; };
export function assertHasPlan<T>(result: CommandResult<T>, message?: string): void;
export function assertHasReasoning<T>(result: CommandResult<T>, message?: string): void;
export function assertHasSources<T>(result: CommandResult<T>, minSources?: number, message?: string): void;
export function assertHasSuggestion<T>(result: CommandResult<T>, message?: string): void;
export function assertRetryable<T>(result: CommandResult<T>, expectedRetryable?: boolean, message?: string): void;
export function assertStepStatus<T>(result: CommandResult<T>, stepId: string, expectedStatus: 'pending' | 'in_progress' | 'complete' | 'failed' | 'skipped', message?: string): void;
export function assertSuccess<T>(result: CommandResult<T>, message?: string): asserts result is CommandResult<T> & { success: true; data: T; };
export function buildSimilarityMatrix(commands: Array<{ name: string; description: string; }>, options?: SimilarityOptions): SimilarityMatrix;
export function calculateSummary(scenarios: ScenarioResult[]): TestSummary;
export function checkClaudeCodeSkillLimits(entries: readonly SkillManifestEntry[]): SkillLimitFinding[];
export function checkDescriptionInjection(commands: SurfaceCommand[], additionalPatterns?: InjectionPattern[]): SurfaceFinding[];
export function checkDescriptionQuality(commands: SurfaceCommand[], options?: { minLength?: number; additionalVerbs?: string[]; }): SurfaceFinding[];
export function checkInjection(description: string, patterns?: InjectionPattern[]): InjectionMatch[];
export function checkMissingCategory(commands: SurfaceCommand[]): SurfaceFinding[];
export function checkMissingContext(commands: SurfaceCommand[], configuredContexts: string[]): SurfaceFinding[];
export function checkMissingIdempotency(commands: SurfaceCommand[]): SurfaceFinding[];
export function checkMissingOutputSchema(commands: SurfaceCommand[]): SurfaceFinding[];
export function checkNamingCollision(commands: SurfaceCommand[]): SurfaceFinding[];
export function checkNamingConvention(commands: SurfaceCommand[], pattern?: RegExp): SurfaceFinding[];
export function checkOrphanedCategory(commands: SurfaceCommand[]): SurfaceFinding[];
export function checkScenarioCoverage(scenarios: ReadonlyArray<Scenario>, commands: ReadonlyArray<string>): ScenarioCoverageCheckResult;
export function checkSchemaComplexity(commands: SurfaceCommand[], threshold: number): SurfaceFinding[];
export function checkSchemaOverlap(commands: SurfaceCommand[], threshold: number): SurfaceFinding[];
export function checkSimilarDescriptions(commands: SurfaceCommand[], threshold: number): SurfaceFinding[];
export function commandParametersToJsonSchema(params: CommandParameter[]): JsonSchema;
export function compareSchemas(schemaA: JsonSchema, schemaB: JsonSchema): Omit<SchemaOverlapResult, 'commandA' | 'commandB'>;
export function computeComplexity(schema: Record<string, unknown>): ComplexityResult;
export function cosineSimilarity(a: string, b: string, options?: SimilarityOptions): number;
export function createAdapterRegistry(options?: AdapterRegistryOptions): AdapterRegistry;
export function createCliWrapper(config?: CliConfig): CliWrapper;
export function createDirectTestRegistry(commands: Array<CommandDefinition | AnyZodCommandDefinition>, options?: DirectTestRegistryOptions): DirectCommandRegistry;
export function createEmptySummary(): TestSummary;
export function createExecutor(config?: ExecutorConfig): ScenarioExecutor;
export function createFailureCommand(name: string, error: { code: string; message: string; }): CommandDefinition<unknown, never>;
export function createGenericAdapter(name: string, options?: GenericAdapterOptions): AppAdapter;
export function createInProcessExecutor(config: InProcessExecutorConfig): InProcessExecutor;
export function createJsonReporter(output?: NodeJS.WritableStream): TerminalReporter;
export function createMcpTestingServer(options?: McpTestingServerOptions): McpTestingServer;
export function createMockCommand<TInput = unknown, TOutput = unknown>(name: string, mockHandler: (input: TInput) => TOutput | Promise<TOutput>): CommandDefinition<TInput, TOutput>;
export function createMockServer(commands?: Array<CommandDefinition | AnyZodCommandDefinition>, options?: MockServerOptions): MockMcpServer;
export function createReporter(config?: ReporterConfig): TerminalReporter;
export function createStepError(type: StepError['type'], message: string, details?: Partial<StepError>): StepError;
export function createSuccessCommand<T>(name: string, data: T): CommandDefinition<unknown, T>;
export function createTestContext(overrides?: Partial<TestContext>): TestContext;
export function createTestRegistry(commands: CommandDefinition[]): ReturnType<typeof createCommandRegistry>;
export function createTimeoutReason(timeoutMs: number): Error;
export function createTodoAdapter(options?: Partial<typeof todoAdapter>): AppAdapter;
export function createToolRegistry(context?: ToolExecutionContext): Map<string, RegisteredTool>;
export function createVerboseReporter(output?: NodeJS.WritableStream): TerminalReporter;
export function detectAdapter(fixture: unknown): AppAdapter | undefined;
export function determineOutcome(passed: number, failed: number, skipped: number): ScenarioOutcome;
export function enhanceWithAgentHints<T>(commandName: string, result: CommandResult<T>): AgentEnhancedResult<T>;
export function evaluateResult(actual: CommandResult<unknown>, expected: Expectation): EvaluationResult;
export function evaluateStep(step: Step, stepId: string, commandResult: CommandResult<unknown>, durationMs: number, withDetails?: boolean): ExecutedStepResult;
export function executeTool<T>(registry: Map<string, RegisteredTool>, name: string, input: unknown): Promise<AgentEnhancedResult<T>>;
export function failure<T = never>(error: CommandError, options?: Omit<CommandResult<T>, 'success' | 'data' | 'error'>): CommandResult<T>;
export function findExpectationProblems(expectation: Pick<Expectation, 'success' | 'data' | 'error' | 'reasoning' | 'confidence' | 'alternatives' | 'warnings' | 'sources' | 'metadata'>, options?: FindExpectationProblemsOptions): string[];
export function fixedClock(at?: ClockInstant): ManualClock;
export function formatCoverageMarkdown(output: ScenarioCoverageOutput): string;
export function formatCoverageTerminal(output: ScenarioCoverageOutput): string;
export function formatJunit(report: TestReport): string;
export function formatMarkdown(report: TestReport): string;
export function formatScenarioTable(scenarios: ScenarioSummary[]): string;
export function formatTerminal(report: TestReport): string;
export function generateAgentHints<T>(commandName: string, result: CommandResult<T>): AgentHints;
export function generateCoverageHints(_testedCommands: string[], untestedCommands: string[], coveragePercent: number): AgentHints;
export function generateTestReportHints(report: TestReport): AgentHints;
export function generateTools(): McpTool[];
export const genericAdapter: AppAdapter;
export function getAdapter(name: string): AppAdapter | undefined;
export function getGlobalRegistry(): AdapterRegistry;
export function getTool(name: string): McpTool | undefined;
export function getValueAtPath(obj: unknown, path: string): unknown;
export function isAssertionMatcher(value: unknown, path?: string): value is AssertionMatcher;
export function isFailure<T>(result: CommandResult<T>): result is CommandResult<T> & { success: false; error: CommandError; };
export function isScenario(value: unknown): value is Scenario;
export function isScenarioResult(value: unknown): value is ScenarioResult;
export function isStepResult(value: unknown): value is StepResult;
export function isSuccess<T>(result: CommandResult<T>): result is CommandResult<T> & { success: true; data: T; };
export function listAdapters(): AppAdapter[];
export function listTemplates(): Array<{ name: string; description: string; }>;
export function loadFixture(config: FixtureConfig, options?: LoadFixtureOptions): Promise<LoadFixtureResult>;
export function normalizeStepActor(actor: StepActor): Actor;
export function parseScenarioFile(filePath: string): Promise<ParseResult>;
export function parseScenarioFiles(filePaths: string[]): Promise<ParseResult[]>;
export function parseScenarioString(yaml: string, filePath?: string): ParseResult;
export function registerAdapter(adapter: AppAdapter): void;
export function resetGlobalRegistry(): void;
export function resolveExpectationReferences(expectation: Expectation, stepOutputs: ReadonlyArray<CommandResult<unknown>>): Expectation;
export function resolveStepReferences(input: Record<string, unknown> | undefined, stepOutputs: ReadonlyArray<CommandResult<unknown>>): Record<string, unknown> | undefined;
export function resolveStepReferencesInValue(value: unknown, stepOutputs: ReadonlyArray<CommandResult<unknown>>): unknown;
export function runScenario(scenario: Scenario, config: RunConfig): Promise<ScenarioResult>;
export function runStdioServer(options?: McpTestingServerOptions): Promise<void>;
export function scenarioCoverage(input: ScenarioCoverageInput): Promise<CommandResult<ScenarioCoverageOutput>>;
export function scenarioCreate(input: ScenarioCreateInput): Promise<CommandResult<ScenarioCreateOutput>>;
export function scenarioEvaluate(input: ScenarioEvaluateInput): Promise<CommandResult<ScenarioEvaluateOutput>>;
export function scenarioList(input?: ScenarioListInput): Promise<CommandResult<ScenarioListOutput>>;
export function scenarioSuggest(input: ScenarioSuggestInput): Promise<CommandResult<ScenarioSuggestOutput>>;
export function seededRandom(seed: string): RandomSource;
export function setGlobalRegistry(registry: AdapterRegistry): void;
export function success<T>(data: T, options?: Omit<CommandResult<T>, 'success' | 'data' | 'error'>): CommandResult<T>;
export function testCommand<TInput, TOutput>(handler: CommandHandler<TInput, TOutput>, input: TInput, options?: { context?: TestContext; validation?: ResultValidationOptions; }): Promise<CommandTestResult<TOutput>>;
export function testCommandDefinition<TInput, TOutput>(command: CommandDefinition<TInput, TOutput>, input: TInput, options?: { context?: TestContext; resultValidation?: ResultValidationOptions; }): Promise<{ definitionValidation: ValidationResult; resultValidation: ValidationResult; result: CommandResult<TOutput>; executionTimeMs: number; }>;
export function testCommandMultiple<TInput, TOutput>(handler: CommandHandler<TInput, TOutput>, testCases: Array<{ input: TInput; expectSuccess?: boolean; expectError?: string; description?: string; }>, options?: { context?: TestContext; validation?: ResultValidationOptions; }): Promise<Array<CommandTestResult<TOutput> & { input: TInput; passed: boolean; description?: string; }>>;
export const todoAdapter: AppAdapter;
export function validateCommandDefinition(command: CommandDefinition): ValidationResult;
export function validateCommandSurface(commands: unknown[], options?: SurfaceValidationOptions): SurfaceValidationResult;
export function validateError(error: unknown): ValidationResult;
export function validateResult<T>(result: CommandResult<T>, options?: ResultValidationOptions): ValidationResult;
export function validateScenario(scenario: Scenario, options?: { basePath?: string; checkFixtures?: boolean; }): Promise<ScenarioValidationResult>;
```

## `./browser`

```ts
export interface AdapterAppliedCommand {
	command: string;
	input?: Record<string, unknown>;
	result?: CommandResult<unknown>;
}
export interface AdapterApplyFixtureResult {
	appliedCommands: AppliedCommand[];
	warnings?: string[];
}
export interface AdapterCliConfig {
	command: string;
	defaultArgs?: string[];
	inputFormat: 'json-arg' | 'json-stdin' | 'flags';
	outputFormat: 'json' | 'text';
	env?: Record<string, string>;
}
export type AdapterCommandHandler = (command: string, input: Record<string, unknown>) => Promise<CommandResult<unknown>>;
export interface AdapterContext {
	cli: string;
	handler?: CommandHandler;
	cwd?: string;
	env?: Record<string, string>;
	onPluginRecords?: (pluginKey: string, records: Record<string, unknown>[], kind?: string) => Promise<CommandResult<unknown> | AppliedCommand[] | undefined>;
	onCollections?: (collectionName: string, collection: Record<string, unknown>) => Promise<CommandResult<unknown> | AppliedCommand[] | undefined>;
	pluginRecordsCommand?: string;
	collectionsCommand?: string;
}
export interface AdapterFixtureConfig {
	schema?: object;
	apply: FixtureApplicator;
	reset: FixtureResetter;
	validate?: FixtureValidator;
}
export interface AdapterRegistry {
	register(adapter: AppAdapter): void;
	get(name: string): AppAdapter | undefined;
	list(): AppAdapter[];
	detect(fixture: unknown): AppAdapter | undefined;
	has(name: string): boolean;
}
export interface AdapterRegistryOptions {
	adapters?: AppAdapter[];
	defaultAdapter?: string;
}
export interface AppAdapter {
	name: string;
	version: string;
	cli: CliConfig;
	fixture: FixtureConfig;
	commands: CommandsConfig;
	errors: ErrorsConfig;
	jobs: JobsConfig;
}
export interface AppliedCommand {
	command: string;
	input?: Record<string, unknown>;
}
export interface ApplyFixtureOptions {
	adapter?: AppAdapter;
	cwd?: string;
	env?: Record<string, string>;
	signal?: AbortSignal;
	clock?: Clock;
	onPluginRecords?: PluginRecordSeedingHook;
	onCollections?: CollectionSeedingHook;
	pluginRecordsCommand?: string;
	collectionsCommand?: string;
}
export interface ApplyFixtureResult {
	success: boolean;
	error?: string;
	appliedCommands: AppliedCommand[];
	warnings?: string[];
}
export interface AssertionMatcher {
	equals?: unknown;
	contains?: string;
	matches?: string;
	exists?: boolean;
	notExists?: boolean;
	length?: number;
	minLength?: number;
	maxLength?: number;
	includes?: unknown;
	containsMatch?: unknown;
	containsAll?: unknown[];
	notContainsMatch?: unknown;
	every?: unknown;
	gte?: number;
	lte?: number;
	between?: [number, number];
}
export interface AssertionResult {
	path: string;
	matcher: string;
	passed: boolean;
	expected: unknown;
	actual: unknown;
	description?: string;
}
export type AssertionValue = string | number | boolean | AssertionMatcher | null;
export interface CollectionEntrySeed {
	path?: string;
	content?: unknown;
	metadata?: Record<string, unknown>;
	[key: string]: unknown;
}
export type CollectionExpectation = unknown[] | AssertionMatcher;
export interface CollectionFixture {
	own?: boolean;
	entries?: CollectionEntrySeed[];
	[key: string]: unknown;
}
export type CollectionSeedingHook = (collectionName: string, collection: CollectionFixture, context: { handler: FixtureCommandHandler; signal?: AbortSignal; clock?: Clock; }) => Promise<void> | Promise<CommandResult<unknown> | AppliedCommand[]>;
export interface CommandError {
	code: string;
	message: string;
	suggestion?: string;
	retryable?: boolean;
	recovery?: Recovery;
	details?: Record<string, unknown>;
	cause?: CommandError | Error;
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
export interface CommandsConfig {
	list: () => Promise<string[]> | string[];
	getSchema?: (command: string) => Promise<object> | object;
	getDescription?: (command: string) => string;
	mapFileToCommands?: (filePath: string) => string[];
}
export interface EnvironmentInfo {
	nodeVersion: string;
	platform: string;
	afdVersion?: string;
	targetApp?: string;
	cwd: string;
}
export interface ErrorsConfig {
	list: () => Promise<string[]> | string[];
	getDescription?: (code: string) => string;
	isRetryable?: (code: string) => boolean;
}
export interface EvaluationResult {
	passed: boolean;
	assertions: AssertionResult[];
	error?: StepError;
}
export interface ExecuteScenarioOptions {
	signal?: AbortSignal;
}
export type ExecutedStepOutcome = 'pass' | 'fail' | 'error';
export type ExecutedStepResult = Omit<StepResult, 'outcome'> & { outcome: ExecutedStepOutcome; };
export interface Expectation {
	success: boolean;
	data?: Record<string, unknown>;
	metadata?: Record<string, unknown>;
	error?: { code?: string; message?: string; suggestion?: string | AssertionMatcher; recovery?: Record<string, unknown>; details?: Record<string, unknown> | AssertionMatcher; };
	reasoning?: string;
	confidence?: number;
	alternatives?: CollectionExpectation;
	warnings?: CollectionExpectation;
	sources?: CollectionExpectation;
}
export interface FindExpectationProblemsOptions {
	allowStepReferences?: boolean;
}
export type FixtureApplicator = (fixture: unknown, context: AdapterContext) => Promise<ApplyFixtureResult>;
export type FixtureCommandHandler = (command: string, input?: Record<string, unknown>, context?: { signal?: AbortSignal; clock?: Clock; }) => Promise<CommandResult<unknown>>;
export interface FixtureConfig {
	file: string;
	base?: string;
	overrides?: Record<string, unknown>;
}
export interface FixtureData {
	$schema?: string;
	app?: string;
	version?: string;
	description?: string;
	setup?: { command: string; input?: Record<string, unknown>; }[];
	pluginRecords?: PluginRecordsFixture;
	collections?: WorkspaceCollectionsFixture;
	[key: string]: unknown;
}
export type FixtureResetter = (context: AdapterContext) => Promise<void>;
export interface FixtureValidationResult {
	valid: boolean;
	errors?: string[];
}
export type FixtureValidator = (fixture: unknown) => Promise<FixtureValidationResult>;
export interface FollowExpectation {
	input?: Record<string, unknown>;
	expect?: Expectation;
	retry?: Expectation;
}
export interface GenericAdapterOptions {
	version?: string;
	cliCommand?: string;
	defaultArgs?: string[];
	inputFormat?: 'json-arg' | 'json-stdin' | 'flags';
	outputFormat?: 'json' | 'text';
	commands?: string[];
	errors?: string[];
	jobs?: string[];
}
export class InvalidExpectationError extends Error {
	constructor(problems: string[]);
	readonly problems: string[];
}
export interface JobsConfig {
	list: () => Promise<string[]> | string[];
	getDescription?: (job: string) => string;
	getRelatedCommands?: (job: string) => string[];
}
export type PluginRecordSeed = { [x: string]: unknown; };
export type PluginRecordSeedingHook = (pluginKey: string, records: PluginRecordSeed[], context: { kind?: string; handler: FixtureCommandHandler; signal?: AbortSignal; clock?: Clock; }) => Promise<void> | Promise<CommandResult<unknown> | AppliedCommand[]>;
export type PluginRecordsFixture = { [x: string]: PluginRecordSeed[] | Record<string, PluginRecordSeed[]>; };
export interface RunConfig extends ScenarioHooks {
	stopOnFailure: boolean;
	dryRun?: boolean;
	signal?: AbortSignal;
	clock?: Clock;
	actor?: Actor;
	scope?: unknown;
	supportsActorAndClock?: boolean;
	supportsMeta?: boolean;
	setup?: (signal: AbortSignal, context?: StepExecutionContext) => Promise<SetupOutcome>;
	runStep: (step: Step, stepId: string, signal: AbortSignal, context?: StepExecutionContext) => Promise<ExecutedStepResult>;
}
export interface Scenario {
	name: string;
	description: string;
	job: string;
	tags: string[];
	version?: string;
	fixture?: FixtureConfig;
	isolation?: 'fresh' | 'chained';
	dependsOn?: string[];
	timeout?: number;
	clock?: string | number;
	steps: Step[];
	verify?: Verification;
	sourcePath?: string;
}
export interface ScenarioCommandReference {
	command: string;
	stepCount: number;
	scenarioCount: number;
	scenarios: string[];
	hasErrorTests: boolean;
}
export interface ScenarioCoverageCheckResult {
	covered: string[];
	uncovered: string[];
	unknown: string[];
	coveragePercent: number;
	totalExpected: number;
	totalScenarios: number;
	totalSteps: number;
	stepCounts: Record<string, number>;
	commands: ScenarioCommandReference[];
}
export interface ScenarioError {
	type: 'parse_error' | 'fixture_failed' | 'timeout' | 'aborted' | 'unsupported';
	message: string;
}
export interface ScenarioHooks {
	beforeStep?: (step: Step, stepId: string, signal: AbortSignal) => Promise<void> | void;
	afterStep?: (step: Step, result: StepResult, signal: AbortSignal) => Promise<void> | void;
	onStepComplete?: (step: Step, result: StepResult) => void;
	onScenarioStart?: (scenario: Scenario) => void;
	onScenarioComplete?: (result: ScenarioResult) => void;
}
export type ScenarioOutcome = 'pass' | 'fail' | 'skip' | 'error' | 'partial';
export interface ScenarioResult {
	scenarioPath: string;
	jobName: string;
	jobDescription?: string;
	outcome: ScenarioOutcome;
	durationMs: number;
	stepResults: StepResult[];
	passedSteps: number;
	failedSteps: number;
	skippedSteps: number;
	fixture?: string;
	verification?: VerificationResult;
	error?: ScenarioError;
	warnings?: string[];
	startedAt: Date;
	completedAt: Date;
}
export interface SetupOutcome {
	error?: string;
	warnings?: string[];
}
export interface Step {
	command: string;
	input?: Record<string, unknown>;
	meta?: Record<string, unknown>;
	description?: string;
	actor?: StepActor;
	scope?: StepScope;
	expect: Expectation;
	continueOnFailure?: boolean;
	advanceClockMs?: number;
	follow?: FollowExpectation;
}
export type StepActor = 'human' | 'agent' | 'service' | 'script' | 'test' | Actor;
export interface StepError {
	type: 'parse_error' | 'timeout' | 'unknown' | 'command_failed' | 'expectation_mismatch' | 'reference_error';
	message: string;
	expected?: unknown;
	actual?: unknown;
	path?: string;
	cause?: Error;
}
export interface StepExecutionContext {
	actor?: Actor;
	scope?: unknown;
	clock?: Clock;
}
export type StepOutcome = 'pass' | 'fail' | 'skip' | 'error';
export class StepReferenceError extends Error {
	constructor(message: string);
}
export interface StepResult {
	stepId: string;
	command: string;
	outcome: StepOutcome;
	durationMs: number;
	commandResult?: CommandResult<unknown>;
	error?: StepError;
	assertions: AssertionResult[];
	skippedReason?: string;
	follow?: StepResult[];
}
export interface SurfaceCommand {
	name: string;
	description: string;
	category?: string;
	jsonSchema?: JsonSchema;
	requires?: string[];
	examples?: CommandExample<unknown>[];
	outputJsonSchema?: JsonSchema;
	hasOutputSchema?: boolean;
	contexts?: string[];
	mutation?: boolean;
	idempotency?: string;
}
export interface SurfaceFinding {
	rule: SurfaceRule;
	severity: 'error' | 'warning' | 'info';
	message: string;
	commands: string[];
	suggestion: string;
	evidence?: Record<string, unknown>;
	suppressed?: boolean;
}
export type SurfaceRule = 'similar-descriptions' | 'schema-overlap' | 'naming-convention' | 'naming-collision' | 'missing-category' | 'missing-context' | 'description-injection' | 'description-quality' | 'orphaned-category' | 'schema-complexity' | 'unresolved-prerequisite' | 'circular-prerequisite' | 'missing-output-schema' | 'missing-idempotency';
export interface SurfaceValidationOptions {
	similarityThreshold?: number;
	schemaOverlapThreshold?: number;
	detectInjection?: boolean;
	checkDescriptionQuality?: boolean;
	minDescriptionLength?: number;
	enforceNaming?: boolean;
	namingPattern?: RegExp;
	skipCategories?: string[];
	strict?: boolean;
	suppressions?: string[];
	additionalInjectionPatterns?: InjectionPattern[];
	checkSchemaComplexity?: boolean;
	schemaComplexityThreshold?: number;
	configuredContexts?: string[];
}
export interface SurfaceValidationResult {
	valid: boolean;
	findings: SurfaceFinding[];
	summary: SurfaceValidationSummary;
}
export interface SurfaceValidationSummary {
	commandCount: number;
	errorCount: number;
	warningCount: number;
	infoCount: number;
	suppressedCount: number;
	rulesEvaluated: string[];
	durationMs: number;
}
export interface TestReport {
	title: string;
	durationMs: number;
	scenarios: ScenarioResult[];
	summary: TestSummary;
	generatedAt: Date;
	environment?: EnvironmentInfo;
}
export interface TestSummary {
	totalScenarios: number;
	passedScenarios: number;
	failedScenarios: number;
	errorScenarios: number;
	skippedScenarios: number;
	totalSteps: number;
	passedSteps: number;
	failedSteps: number;
	skippedSteps: number;
	passRate: number;
}
export interface TodoFixture {
	app: 'todo';
	version?: string;
	description?: string;
	clearFirst?: boolean;
	todos?: TodoSeed[];
}
export interface TodoSeed {
	title: string;
	description?: string;
	priority?: 'low' | 'medium' | 'high';
	completed?: boolean;
}
export const UNSUPPORTED_SCENARIO_FIELDS: Readonly<Record<string, string>>;
export interface Verification {
	snapshot?: string;
	assertions?: string[];
	custom?: string;
}
export interface VerificationQueryResult {
	command: string;
	passed: boolean;
	expected: unknown;
	actual: unknown;
	error?: string;
}
export interface VerificationResult {
	passed: boolean;
	queryResults: VerificationQueryResult[];
}
export type WorkspaceCollectionsFixture = { [x: string]: CollectionEntrySeed[] | CollectionFixture; };
export function applyFixture(data: FixtureData, handler: FixtureCommandHandler, options?: ApplyFixtureOptions): Promise<ApplyFixtureResult>;
export function calculateSummary(scenarios: ScenarioResult[]): TestSummary;
export function checkScenarioCoverage(scenarios: ReadonlyArray<Scenario>, commands: ReadonlyArray<string>): ScenarioCoverageCheckResult;
export function createAdapterRegistry(options?: AdapterRegistryOptions): AdapterRegistry;
export function createEmptySummary(): TestSummary;
export function createGenericAdapter(name: string, options?: GenericAdapterOptions): AppAdapter;
export function createStepError(type: StepError['type'], message: string, details?: Partial<StepError>): StepError;
export function createTimeoutReason(timeoutMs: number): Error;
export function createTodoAdapter(options?: Partial<typeof todoAdapter>): AppAdapter;
export function detectAdapter(fixture: unknown): AppAdapter | undefined;
export function determineOutcome(passed: number, failed: number, skipped: number): ScenarioOutcome;
export function evaluateResult(actual: CommandResult<unknown>, expected: Expectation): EvaluationResult;
export function evaluateStep(step: Step, stepId: string, commandResult: CommandResult<unknown>, durationMs: number, withDetails?: boolean): ExecutedStepResult;
export function failure<T = never>(error: CommandError, options?: Omit<CommandResult<T>, 'success' | 'data' | 'error'>): CommandResult<T>;
export function findExpectationProblems(expectation: Pick<Expectation, 'success' | 'data' | 'error' | 'reasoning' | 'confidence' | 'alternatives' | 'warnings' | 'sources' | 'metadata'>, options?: FindExpectationProblemsOptions): string[];
export const genericAdapter: AppAdapter;
export function getAdapter(name: string): AppAdapter | undefined;
export function getGlobalRegistry(): AdapterRegistry;
export function getValueAtPath(obj: unknown, path: string): unknown;
export function isAssertionMatcher(value: unknown, path?: string): value is AssertionMatcher;
export function isFailure<T>(result: CommandResult<T>): result is CommandResult<T> & { success: false; error: CommandError; };
export function isScenario(value: unknown): value is Scenario;
export function isScenarioResult(value: unknown): value is ScenarioResult;
export function isStepResult(value: unknown): value is StepResult;
export function isSuccess<T>(result: CommandResult<T>): result is CommandResult<T> & { success: true; data: T; };
export function listAdapters(): AppAdapter[];
export function normalizeStepActor(actor: StepActor): Actor;
export function registerAdapter(adapter: AppAdapter): void;
export function resetGlobalRegistry(): void;
export function resolveExpectationReferences(expectation: Expectation, stepOutputs: ReadonlyArray<CommandResult<unknown>>): Expectation;
export function resolveStepReferences(input: Record<string, unknown> | undefined, stepOutputs: ReadonlyArray<CommandResult<unknown>>): Record<string, unknown> | undefined;
export function resolveStepReferencesInValue(value: unknown, stepOutputs: ReadonlyArray<CommandResult<unknown>>): unknown;
export function runScenario(scenario: Scenario, config: RunConfig): Promise<ScenarioResult>;
export function setGlobalRegistry(registry: AdapterRegistry): void;
export function success<T>(data: T, options?: Omit<CommandResult<T>, 'success' | 'data' | 'error'>): CommandResult<T>;
export const todoAdapter: AppAdapter;
export function validateCommandSurface(commands: unknown[], options?: SurfaceValidationOptions): SurfaceValidationResult;
```
