# @lushly-dev/afd-server API report

<!-- api-report-format: 2 -->

Generated from source by `node scripts/release/api-report.mjs --write`. Do not edit it: `pnpm check` fails on a stale
or hand-edited report, and on an API change that its own release fragments do not bump enough.

## `.`

```ts
export const AFD_APPROVAL_META_KEY: 'dev.afd/approval';
export const AFD_OUTPUT_BUDGET_META_KEY: 'dev.afd/outputBudget';
export const AUTH_RULE_CODES: readonly AuthRuleCode[];
export type AnyZodCommandDefinition = ZodCommandDefinition<$ZodType<unknown, unknown, $ZodTypeInternals<unknown, unknown>>, unknown>;
export interface AppCallRegistryOptions extends Omit<DirectRegistryOptions, 'interface' | 'tools'> {
	callGrant: CallGrant;
}
export interface ApprovalCommand {
	name: string;
	approval?: ApprovalPolicy<never>;
	confirmPrompt?: string;
}
export type ApprovalDecision = 'not-required' | 'required';
export interface ApprovalMiddlewareOptions {
	secret: ApprovalSecret | readonly ApprovalSecret[];
	commands?: Iterable<ApprovalCommand>;
	ttlMs?: number;
	replay?: 'single-use' | 'within-ttl';
	nonceStore?: ApprovalNonceStore;
	summarize?: (command: string, input: unknown, context: CommandContext) => string | undefined;
	includeToken?: boolean;
	relay?: 'none' | 'mcp-elicitation';
	onApprovalRequired?: (request: ApprovalRequest) => void | Promise<void>;
	onApprovalAccepted?: (summary: ApprovalSummary, dispatchId: string | undefined) => void | Promise<void>;
	clock?: Clock;
}
export interface ApprovalNonceStore {
	consume(nonce: string, expiresAt: number): boolean | Promise<boolean>;
}
export type ApprovalPolicy<TInput = unknown> = ApprovalDecision | ((input: TInput, context: CommandContext) => ApprovalDecision | Promise<ApprovalDecision>);
export type ApprovalRejection = 'expired' | 'malformed' | 'invalid-signature' | 'command-mismatch' | 'input-mismatch' | 'actor-mismatch' | 'credentials-mismatch' | 'already-used';
export interface ApprovalRequest {
	command: string;
	input: unknown;
	actor?: Actor;
	approvalToken: string;
	approvalId: string;
	expiresAt: string;
	summary: string;
	rejected?: ApprovalRejection;
}
export type ApprovalSecret = string | Uint8Array<ArrayBufferLike>;
export interface ApprovalSummary {
	via: 'token' | 'elicitation' | 'relay' | 'direct';
	command: string;
	inputDigest: string;
	approvalId: string;
	issuedAt?: number;
	expiresAt?: number;
}
export type ApproverPredicate = (context: CommandContext) => boolean;
export interface AuthRefusal {
	rule: string;
	issuer?: string;
}
export type AuthRuleCode = 'no-token' | 'token-location' | 'token-malformed' | 'unknown-issuer' | 'typ' | 'alg' | 'kid' | 'crit' | 'key-reference' | 'key' | 'signature' | 'issuer' | 'audience' | 'claims' | 'expired' | 'not-yet-valid' | 'lifetime' | 'scope-malformed' | 'scopes-too-many' | 'dpop-unsupported' | 'binding' | 'inactive' | 'unavailable';
export type BearerResult = { token: string; } | { refused: AuthRuleCode; };
export type CallGrant = (command: string, context: CommandContext) => boolean;
export interface ClaimProfile {
	readonly tokenTypes: readonly TokenType[];
	readonly audience: string | undefined;
	readonly tokenIdClaim: TokenIdClaim;
	readonly clientIdClaim: ClientIdClaim;
	readonly scopeClaims: readonly ScopeClaim[];
}
export interface ClaimProfileOptions {
	tokenTypes?: readonly TokenType[];
	audience?: string;
	tokenIdClaim?: TokenIdClaim;
	clientIdClaim?: ClientIdClaim;
	scopeClaims?: readonly ScopeClaim[];
}
export type ClientIdClaim = 'client_id' | 'azp' | 'appid';
export type CommandConfirmationMode = 'host-verified';
export type CommandMiddleware = (commandName: string, input: unknown, context: CommandContext, next: () => Promise<CommandResult>) => Promise<CommandResult>;
export class ConsoleTelemetrySink implements TelemetrySink {
	constructor(options?: ConsoleTelemetrySinkOptions);
	record(event: TelemetryEvent): void;
	flush(): void;
}
export interface ConsoleTelemetrySinkOptions {
	log?: (message: string) => void;
	json?: boolean;
	prefix?: string;
}
export interface ContextConfig {
	name: string;
	description?: string;
	triggers?: string[];
	priority?: number;
}
export interface ContextState {
	stack: string[];
	maxDepth?: number;
	persistent?: boolean;
	sessionless?: boolean;
	getActive(): string | null;
	enter(name: string): void;
	exit(): string | null;
}
export interface CreateHandoffOptions {
	protocol: string;
	endpoint: string;
	credentials?: HandoffCredentials;
	metadata?: HandoffMetadata;
}
export interface Credentials {
	readonly issuer: string;
	readonly subject: string;
	readonly clientId: string;
	readonly scopes: readonly string[];
	readonly resource: string;
	readonly expiresAt: number;
	readonly issuedAt: number;
	readonly authTime?: number;
	readonly acr?: string;
	readonly cnf?: { readonly 'x5t#S256': string; };
}
export const DEFAULT_CLAIM_PROFILE: ClaimProfile;
export const DEFAULT_CLOCK_SKEW_S: 60;
export const DEFAULT_COMMAND_TIMEOUT_MS: 30000;
export const DEFAULT_IDEMPOTENCY_LEASE_MS: 60000;
export const DEFAULT_IDEMPOTENCY_TTL_MS: 86400000;
export const DEFAULT_MAX_PENDING_EVENTS: 64;
export const DEFAULT_MAX_RUNNING_TASKS: 64;
export const DEFAULT_MAX_STREAM_LIFETIME_MS: 900000;
export const DEFAULT_MAX_SUBSCRIPTIONS: 256;
export const DEFAULT_MAX_SUBSCRIPTIONS_PER_PRINCIPAL: 16;
export const DEFAULT_MAX_TASKS: 256;
export const DEFAULT_MAX_TASKS_PER_OWNER: 32;
export const DEFAULT_MAX_TASK_RESULT_BYTES: number;
export const DEFAULT_MAX_TOKEN_LIFETIME_S: 3600;
export const DEFAULT_MAX_URIS_PER_SUBSCRIPTION: 64;
export const DEFAULT_MAX_VALIDATION_ISSUES: 100;
export const DEFAULT_SCOPE_LIMIT: 64;
export const DEFAULT_TASK_CHECK_INTERVAL_MS: 1000;
export const DEFAULT_TASK_FORM_TIMEOUT_MS: number;
export const DEFAULT_TASK_MAX_RUN_MS: 3600000;
export const DEFAULT_TASK_POLL_INTERVAL_MS: 1000;
export const DEFAULT_TASK_TTL_MS: 3600000;
export type DateRange = {
	startDate: string;
	endDate: string;
}
export interface DefaultMiddlewareOptions {
	logging?: false | LoggingOptions;
	timing?: false | TimingOptions;
	traceId?: false | TraceIdOptions;
}
export interface DescribedCommand {
	name: string;
	title?: string;
	description: string;
	category?: string;
	tags?: string[];
	mutation?: boolean;
	idempotency?: IdempotencySupport;
	destructive?: boolean;
	confirmPrompt?: string;
	undoable?: boolean;
	approval?: ApprovalPolicy<never>;
	requires?: string[];
	examples?: CommandExample<unknown>[];
	outputBudget?: OutputBudget;
	expose?: ExposeOptions;
	parameters?: CommandParameter[];
	jsonSchema?: JsonSchema;
}
export interface DirectCommandRegistry {
	readonly interface: keyof ExposeOptions;
	readonly contextFields: readonly ContextField<unknown>[];
	execute<T>(name: string, input?: unknown, context?: CommandContext, options?: DirectExecuteOptions): Promise<CommandResult<T>>;
	listTools(options?: DirectListToolsOptions): McpToolDefinition[];
	listCommandNames(): string[];
	listCommands(): DirectRegistryCommand[];
	hasCommand(name: string): boolean;
}
export interface DirectExecuteOptions {
	activeContext?: string;
	allow?: (command: string) => boolean;
	outputBudget?: OutputBudgetAsk;
}
export interface DirectListToolsOptions {
	strategy?: ToolStrategy;
	activeContext?: string;
	allow?: (command: string) => boolean;
}
export interface DirectRegistryCommand {
	name: string;
	title?: string;
	description: string;
	category?: string;
	mutation?: boolean;
	destructive?: boolean;
	confirmPrompt?: string;
	undoable?: boolean;
	requires?: string[];
	tags?: string[];
	examples?: CommandExample<unknown>[];
	inputSchema: JsonSchema;
}
export interface DirectRegistryOptions {
	interface?: 'palette' | 'mcp' | 'agent' | 'cli';
	middleware?: CommandMiddleware[];
	devMode?: boolean;
	onCommand?: (command: string, input: unknown, result: CommandResult) => void;
	onError?: (error: Error) => void;
	clock?: Clock;
	idempotency?: IdempotencyStep;
	random?: RandomSource;
	actor?: Actor;
	contextFields?: readonly ContextField<unknown>[];
	contexts?: ContextConfig[];
	tools?: DirectToolSurface;
	maxBatchSize?: number;
	maxBatchParallelism?: number;
	maxValidationIssues?: number;
}
export interface DirectSkillCapabilities {
	resources: { subscribe: false; listChanged: false; };
	extensions: { "io.modelcontextprotocol/skills": { directoryRead?: true; }; };
}
export interface DirectSkillCatalog {
	readonly directoryRead: boolean;
	readonly size: number;
	readonly capabilities: DirectSkillCapabilities;
	entries(): SkillEntry[];
	entry(uri: string): SkillEntry | undefined;
	resources(): SkillResource[];
	file(uri: string): { bytes: Uint8Array; mimeType: string; } | undefined;
	read(uri: string): SkillResourceContent | undefined;
	directory(uri: string): Array<SkillResource | SkillDirectoryEntry> | undefined;
	handleRequest(method: string, params?: unknown, options?: DirectSkillRequestOptions): DirectSkillResponse;
}
export interface DirectSkillRequestOptions {
	modern?: boolean;
	ttlMs?: number;
}
export type DirectSkillResponse = { ok: true; result: Record<string, unknown>; } | { ok: false; code: number; message: string; data?: Record<string, unknown>; };
export interface DirectToolSurface {
	readonly strategy: ToolStrategy;
	attach(host: DirectToolHost): DirectToolBinding;
}
export interface DirectToolSurfaceOptions {
	strategy?: ToolStrategy;
	firstClassTools?: string[];
	bootstrap?: boolean;
}
export interface EnhancedValidationResult<T> {
	success: boolean;
	data: T | undefined;
	errors: ValidationError[];
	expectedFields?: string[];
	unexpectedFields?: string[];
	missingFields?: string[];
	truncated?: boolean;
	limit?: number;
	totalErrors?: number;
}
export type ExposeInterface = keyof ExposeOptions;
export interface ExposeOptions {
	palette?: boolean;
	mcp?: boolean;
	agent?: boolean;
	cli?: boolean;
	apps?: boolean;
}
export interface HandoffCredentials {
	token?: string;
	headers?: Record<string, string>;
	sessionId?: string;
}
export type HandoffCredentialsInput = {
	token?: string | undefined;
	headers?: Record<string, string> | undefined;
	sessionId?: string | undefined;
}
export type HandoffCredentialsOutput = {
	token?: string | undefined;
	headers?: Record<string, string> | undefined;
	sessionId?: string | undefined;
}
export const HandoffCredentialsSchema: ZodObject<{ token: ZodOptional<ZodString>; headers: ZodOptional<ZodRecord<ZodString, ZodString>>; sessionId: ZodOptional<ZodString>; }, $strip>;
export interface HandoffMetadata {
	expectedLatency?: number;
	capabilities?: string[];
	expiresAt?: string;
	reconnect?: ReconnectPolicy;
	description?: string;
}
export type HandoffMetadataInput = {
	expectedLatency?: number | undefined;
	capabilities?: string[] | undefined;
	expiresAt?: string | undefined;
	reconnect?: { allowed: boolean; maxAttempts?: number | undefined; backoffMs?: number | undefined; } | undefined;
	description?: string | undefined;
}
export type HandoffMetadataOutput = {
	expectedLatency?: number | undefined;
	capabilities?: string[] | undefined;
	expiresAt?: string | undefined;
	reconnect?: { allowed: boolean; maxAttempts?: number | undefined; backoffMs?: number | undefined; } | undefined;
	description?: string | undefined;
}
export const HandoffMetadataSchema: ZodObject<{ expectedLatency: ZodOptional<ZodNumber>; capabilities: ZodOptional<ZodArray<ZodString>>; expiresAt: ZodOptional<ZodString>; reconnect: ZodOptional<ZodObject<{ allowed: ZodBoolean; maxAttempts: ZodOptional<ZodNumber>; backoffMs: ZodOptional<ZodNumber>; }, $strip>>; description: ZodOptional<ZodString>; }, $strip>;
export type HandoffProtocol = string;
export interface HandoffResult {
	protocol: string;
	endpoint: string;
	credentials?: HandoffCredentials;
	metadata?: HandoffMetadata;
}
export type HandoffResultInput = {
	protocol: string;
	endpoint: string;
	credentials?: { token?: string | undefined; headers?: Record<string, string> | undefined; sessionId?: string | undefined; } | undefined;
	metadata?: { expectedLatency?: number | undefined; capabilities?: string[] | undefined; expiresAt?: string | undefined; reconnect?: { allowed: boolean; maxAttempts?: number | undefined; backoffMs?: number | undefined; } | undefined; description?: string | undefined; } | undefined;
}
export type HandoffResultOutput = {
	protocol: string;
	endpoint: string;
	credentials?: { token?: string | undefined; headers?: Record<string, string> | undefined; sessionId?: string | undefined; } | undefined;
	metadata?: { expectedLatency?: number | undefined; capabilities?: string[] | undefined; expiresAt?: string | undefined; reconnect?: { allowed: boolean; maxAttempts?: number | undefined; backoffMs?: number | undefined; } | undefined; description?: string | undefined; } | undefined;
}
export const HandoffResultSchema: ZodObject<{ protocol: ZodString; endpoint: ZodString; credentials: ZodOptional<ZodObject<{ token: ZodOptional<ZodString>; headers: ZodOptional<ZodRecord<ZodString, ZodString>>; sessionId: ZodOptional<ZodString>; }, $strip>>; metadata: ZodOptional<ZodObject<{ expectedLatency: ZodOptional<ZodNumber>; capabilities: ZodOptional<ZodArray<ZodString>>; expiresAt: ZodOptional<ZodString>; reconnect: ZodOptional<ZodObject<{ allowed: ZodBoolean; maxAttempts: ZodOptional<ZodNumber>; backoffMs: ZodOptional<ZodNumber>; }, $strip>>; description: ZodOptional<ZodString>; }, $strip>>; }, $strip>;
export interface HumanRelay {
	begin(call: RelayCall): Promise<RelayBeginResult> | RelayBeginResult;
	resume(state: string, call: RelayCall): Promise<RelayOutcome> | RelayOutcome;
	approvedContext?(decisionId: string, call: RelayCall): Promise<Record<string, unknown>> | Record<string, unknown>;
	pendingList?(call: RelayCall): Promise<PendingListOutcome | undefined> | PendingListOutcome | undefined;
}
export const IDEMPOTENCY_STORE_FULL: 'the idempotency store is full';
export interface IdempotencyOptions {
	store?: IdempotencyStore;
	ttlMs?: number;
	leaseMs?: number;
	callersIdentifiedByHook?: boolean;
}
export interface IdempotencyRecord {
	readonly reservation: string;
	readonly digest: string;
	readonly reservedAt: number;
	readonly expiresAt: number;
	readonly leaseEndsAt: number;
	readonly state: 'unknown' | 'reserved' | 'stored';
	readonly result?: CommandResult<unknown>;
}
export type IdempotencyReservationRequest = {
	readonly expiresAt: number;
	readonly digest: string;
	readonly reservedAt: number;
	readonly leaseEndsAt: number;
}
export type IdempotencyReserveOutcome = { readonly reserved: true; readonly reservation: string; } | { readonly reserved: false; readonly record: IdempotencyRecord; };
export type IdempotencySettlement = { readonly kind: 'result'; readonly result: CommandResult; } | { readonly kind: 'unknown'; };
export interface IdempotencyStep {
	readonly options: ResolvedIdempotency;
	readonly clock: Clock;
	principal(context: CommandContext): { kind: 'ok'; principal: string; } | { kind: 'refused'; error: CommandError; } | { kind: 'internal'; };
	scope(principal: string, command: string, key: string): string;
	digest(fields: Record<string, unknown>, input: unknown): Promise<string | undefined>;
	begin(call: ScopedIdempotencyCall): Promise<IdempotencyBegin>;
	settle(call: ScopedIdempotencyCall, reservation: string, outcome: { kind: 'result'; result: CommandResult; } | { kind: 'threw'; }): Promise<void>;
	release(call: ScopedIdempotencyCall, reservation: string): Promise<void>;
	prepare(args: { command: string; key: string; fields: readonly string[]; input: unknown; context: CommandContext; defaultTimeoutMs: number | null | undefined; }): Promise<{ kind: 'call'; call: IdempotencyCall; } | { kind: 'refused'; error: CommandError; }>;
	run(call: IdempotencyCall | undefined, args: { context: CommandContext; commandName: string; startedAt: number; handler: () => Promise<CommandResult>; onReserved: () => void; reportError: (error: unknown) => void; }): Promise<CommandResult>;
	internalError(): CommandError;
}
export interface IdempotencyStepDeps {
	clock?: Clock;
	defaultTimeoutMs?: number | null;
	credentialsOf?: CredentialsOf;
}
export interface IdempotencyStore {
	reserve(scope: string, request: IdempotencyReservationRequest, now: number): MaybePromise<IdempotencyReserveOutcome>;
	complete(scope: string, reservation: string, settlement: IdempotencySettlement): MaybePromise<void>;
	release(scope: string, reservation: string): MaybePromise<void>;
	get(scope: string, now: number): MaybePromise<IdempotencyRecord | undefined>;
}
export class InMemoryAnyTaskStore extends InMemoryTaskStore {
	constructor(options?: InMemoryTaskStoreOptions);
	readonly keepsInput: boolean;
	create(record: TaskRecord, _call?: TaskCallFor<AnyZodCommandDefinition>): Promise<void>;
}
export class InMemoryIdempotencyStore implements IdempotencyStore {
	constructor(options?: InMemoryIdempotencyStoreOptions);
	get size(): number;
	reserve(scope: string, request: IdempotencyReservationRequest, now: number): IdempotencyReserveOutcome;
	complete(scope: string, reservation: string, settlement: IdempotencySettlement): void;
	release(scope: string, reservation: string): void;
	get(scope: string, now: number): IdempotencyRecord | undefined;
}
export interface InMemoryIdempotencyStoreOptions {
	sweepAt?: number;
	maxEntries?: number;
}
export class InMemoryTaskStore implements TaskStore {
	constructor(options?: InMemoryTaskStoreOptions);
	readonly keepsInput: boolean;
	create(record: TaskRecord, _call?: TaskCall): Promise<void>;
	get(id: string, owner: string): Promise<TaskRecord | undefined>;
	update(id: string, owner: string, change: TaskChange): Promise<boolean>;
	expire(now: number): Promise<number>;
	get size(): number;
}
export interface InMemoryTaskStoreOptions {
	maxPerOwner?: number;
	maxTotal?: number;
}
export interface IntrospectionVerifierOptions {
	issuer: string;
	rules: TokenRules | TokenRulesOptions;
	introspect(token: string): Promise<unknown>;
	alias?: string;
	clock?: Clock;
	cacheSize?: number;
}
export const JOURNAL_RESULT_UNSERIALIZABLE: 'JOURNAL_RESULT_UNSERIALIZABLE';
export interface JournalMiddlewareOptions {
	extraFields?: (context: Readonly<CommandContext>, result: Readonly<CommandResult>) => readonly string[];
	recordFailures?: boolean;
	filter?: (commandName: string) => boolean;
	redact?: (record: JournalRecord, info: JournalRedactInfo) => JournalRecord | undefined;
	maxTapeReads?: number;
	onError?: (error: Error) => void;
}
export interface JournalRedactInfo {
	secret: boolean | undefined;
}
export interface JournalReplayTarget {
	execute(name: string, input: unknown, context?: CommandContext): Promise<CommandResult>;
	readonly contextFields?: readonly { name: string; }[];
}
export interface JwksKeySourceOptions {
	minRefetchIntervalMs?: number;
	maxAgeMs?: number;
	maxStaleMs?: number;
	clock?: Clock;
}
export interface JwtIssuer {
	issuer: string;
	algorithms: readonly SigningAlgorithm[];
	keys: KeySource;
	alias?: string;
	profile?: ClaimProfile | ClaimProfileOptions;
}
export class JwtVerifier implements TokenVerifier {
	constructor(options: JwtVerifierOptions);
	readonly rules: TokenRules;
	readonly issuers: readonly string[];
	verify(token: string, request?: TokenRequest): Promise<TokenVerification>;
}
export interface JwtVerifierOptions {
	rules: TokenRules | TokenRulesOptions;
	issuers: readonly JwtIssuer[];
	introspection?: TokenVerifier;
	clock?: Clock;
}
export type KeyLookup = { key: Readonly<Record<string, unknown>>; } | { error: 'unknown' | 'unavailable'; };
export interface KeySource {
	key(issuer: string, kid: string): Promise<KeyLookup>;
}
export interface LoggingOptions {
	log?: (message: string, data?: unknown) => void;
	logInput?: boolean;
	logResult?: boolean;
}
export const MAX_CLAIM_CHARS: 255;
export const MAX_CLOCK_SKEW_S: 300;
export const MAX_FIRST_CLASS_TOOLS: 8;
export const MAX_OUTPUT_BUDGET_BYTES: 9007199254740991;
export const MCP_APP_MIME_TYPE: 'text/html;profile=mcp-app';
export interface McpAuthOptions {
	resource: string;
	authorizationServers: readonly string[];
	verifier: TokenVerifier;
	scopesSupported?: readonly string[];
	scopeQualifier?: string;
	resourceName?: string;
	requireBoundTokens?: boolean;
	onRefusal?: (refusal: AuthRefusal) => void;
	requiredScopes?: readonly string[];
	resolver?: ScopeResolver;
	filterToolsByScope?: boolean;
}
export type McpHandler = {
	(req: IncomingMessage, res: ServerResponse, body?: Uint8Array | string): Promise<void>;
	dispose(): void;
	admit(req: IncomingMessage, credentials: Credentials): void;
	preDispatchCheck(options?: PreDispatchCheckOptions): PreDispatchCheck;
	notifyResourceUpdated?(uri: string, options?: ResourceUpdateOptions): void;
	revokeResourceSubscriptions?(selector: ResourceAudienceSelector): void;
}
export type McpHandlerOptions = {
	middleware?: CommandMiddleware[] | undefined;
	devMode?: boolean | undefined;
	onCommand?: ((command: string, input: unknown, result: CommandResult) => void) | undefined;
	onError?: ((error: Error) => void) | undefined;
	clock?: Clock | undefined;
	idempotency?: IdempotencyOptions | undefined;
	random?: RandomSource | undefined;
	actor?: Actor | undefined;
	contextFields?: readonly ContextField<unknown>[] | undefined;
	contexts?: ContextConfig[] | undefined;
	maxBatchSize?: number | undefined;
	maxBatchParallelism?: number | undefined;
	maxValidationIssues?: number | undefined;
	version: string;
	name: string;
	commands: ZodCommandDefinition<ZodType<unknown, unknown, $ZodTypeInternals<unknown, unknown>>, unknown>[];
	port?: number | undefined;
	host?: string | undefined;
	cors?: boolean | undefined;
	allowedHosts?: string[] | undefined;
	allowedOrigins?: string[] | undefined;
	maxBodyBytes?: number | undefined;
	serverCard?: ServerCardConfig | undefined;
	createContext?: CreateRequestContext | undefined;
	isCommandListed?: ((command: AnyZodCommandDefinition, context: CommandContext) => boolean) | undefined;
	auth?: McpAuthOptions | undefined;
	maxSseConnections?: number | undefined;
	maxSessions?: number | undefined;
	maxSessionsPerOwner?: number | undefined;
	sessionIdleTimeoutMs?: number | undefined;
	instructions?: string | undefined;
	toolsListTtlMs?: number | undefined;
	advertiseOutputSchema?: boolean | undefined;
	confirmations?: 'off' | 'enforce' | 'require-human' | undefined;
	confirmationKey?: string | Uint8Array<ArrayBufferLike> | undefined;
	instances?: 'single' | 'multiple' | undefined;
	humanRelay?: HumanRelay | undefined;
	approver?: ApproverPredicate | undefined;
	toolStrategy?: ToolStrategy | undefined;
	firstClassTools?: string[] | undefined;
	groupByFn?: ((command: ZodCommandDefinition) => string | undefined) | undefined;
	bootstrap?: boolean | undefined;
	resources?: ResourcesOption | undefined;
	skills?: SkillCatalog | undefined;
	authorize?: ResourceAuthorizer | undefined;
	resourceSubscriptions?: ResourceSubscriptionConfig | undefined;
	taskStore?: TaskStore | undefined;
	taskOptions?: TaskOptions | undefined;
	defaultTimeoutMs?: number | null | undefined;
}
export type McpHandlerOptionsFor<TCommand extends AnyZodCommandDefinition> = {
	middleware?: CommandMiddleware[] | undefined;
	devMode?: boolean | undefined;
	onCommand?: ((command: string, input: unknown, result: CommandResult) => void) | undefined;
	onError?: ((error: Error) => void) | undefined;
	clock?: Clock | undefined;
	idempotency?: IdempotencyOptions | undefined;
	random?: RandomSource | undefined;
	actor?: Actor | undefined;
	contextFields?: readonly ContextField<unknown>[] | undefined;
	contexts?: ContextConfig[] | undefined;
	maxBatchSize?: number | undefined;
	maxBatchParallelism?: number | undefined;
	maxValidationIssues?: number | undefined;
	version: string;
	name: string;
	commands: TCommand[];
	port?: number | undefined;
	host?: string | undefined;
	cors?: boolean | undefined;
	allowedHosts?: string[] | undefined;
	allowedOrigins?: string[] | undefined;
	maxBodyBytes?: number | undefined;
	serverCard?: ServerCardConfig | undefined;
	createContext?: CreateRequestContext | undefined;
	isCommandListed?: ((command: AnyZodCommandDefinition, context: CommandContext) => boolean) | undefined;
	auth?: McpAuthOptions | undefined;
	maxSseConnections?: number | undefined;
	maxSessions?: number | undefined;
	maxSessionsPerOwner?: number | undefined;
	sessionIdleTimeoutMs?: number | undefined;
	instructions?: string | undefined;
	toolsListTtlMs?: number | undefined;
	advertiseOutputSchema?: boolean | undefined;
	confirmations?: 'off' | 'enforce' | 'require-human' | undefined;
	confirmationKey?: string | Uint8Array<ArrayBufferLike> | undefined;
	instances?: 'single' | 'multiple' | undefined;
	humanRelay?: HumanRelay | undefined;
	approver?: ApproverPredicate | undefined;
	toolStrategy?: ToolStrategy | undefined;
	firstClassTools?: string[] | undefined;
	groupByFn?: ((command: ZodCommandDefinition<ZodType<unknown, unknown, $ZodTypeInternals<unknown, unknown>>, unknown> | TCommand) => string | undefined) | undefined;
	bootstrap?: boolean | undefined;
	resources?: ResourcesOption | undefined;
	skills?: SkillCatalog | undefined;
	authorize?: ResourceAuthorizer | undefined;
	resourceSubscriptions?: ResourceSubscriptionConfig | undefined;
	taskStore?: TaskStoreFor<ZodCommandDefinition<ZodType<unknown, unknown, $ZodTypeInternals<unknown, unknown>>, unknown> | TCommand> | undefined;
	taskOptions?: TaskOptions | undefined;
	defaultTimeoutMs?: number | null | undefined;
}
export interface McpServer {
	start(): Promise<void>;
	stop(): Promise<void>;
	getUrl(): string;
	getCommands(): ZodCommandDefinition[];
	readonly contextFields: readonly ContextField<unknown>[];
	getTransport(): 'stdio' | 'http';
	execute(name: string, input: unknown, context?: CommandContext): Promise<CommandResult>;
	executePipeline(request: PipelineRequest, context?: CommandContext): Promise<PipelineResult>;
	notifyResourceUpdated?(uri: string, options?: ResourceUpdateOptions): void;
	revokeResourceSubscriptions?(selector: ResourceAudienceSelector): void;
}
export interface McpServerFor<TCommand extends AnyZodCommandDefinition> extends Omit<McpServer, 'getCommands'> {
	getCommands(): TCommand[];
}
export interface McpServerOptions {
	name: string;
	version: string;
	commands: ZodCommandDefinition<ZodType<unknown, unknown, $ZodTypeInternals<unknown, unknown>>, unknown>[];
	port?: number;
	host?: string;
	devMode?: boolean;
	cors?: boolean;
	allowedHosts?: string[];
	allowedOrigins?: string[];
	maxBodyBytes?: number;
	serverCard?: ServerCardConfig;
	createContext?: CreateRequestContext;
	isCommandListed?: (command: AnyZodCommandDefinition, context: CommandContext) => boolean;
	auth?: McpAuthOptions;
	maxSseConnections?: number;
	maxSessions?: number;
	maxSessionsPerOwner?: number;
	sessionIdleTimeoutMs?: number;
	clock?: Clock;
	random?: RandomSource;
	contextFields?: readonly ContextField<unknown>[];
	actor?: Actor;
	instructions?: string;
	toolsListTtlMs?: number;
	advertiseOutputSchema?: boolean;
	confirmations?: 'off' | 'enforce' | 'require-human';
	confirmationKey?: string | Uint8Array<ArrayBufferLike>;
	instances?: 'single' | 'multiple';
	humanRelay?: HumanRelay;
	approver?: ApproverPredicate;
	transport?: McpTransport;
	middleware?: CommandMiddleware[];
	onCommand?: (command: string, input: unknown, result: CommandResult) => void;
	onError?: (error: Error) => void;
	toolStrategy?: ToolStrategy;
	firstClassTools?: string[];
	groupByFn?: (command: ZodCommandDefinition) => string | undefined;
	contexts?: ContextConfig[];
	bootstrap?: boolean;
	resources?: ResourcesOption;
	skills?: SkillCatalog;
	authorize?: ResourceAuthorizer;
	resourceSubscriptions?: ResourceSubscriptionConfig;
	taskStore?: TaskStore;
	taskOptions?: TaskOptions;
	idempotency?: IdempotencyOptions;
	defaultTimeoutMs?: number | null;
	maxBatchSize?: number;
	maxBatchParallelism?: number;
	maxValidationIssues?: number;
}
export interface McpServerOptionsFor<TCommand extends AnyZodCommandDefinition> extends Omit<McpServerOptions, 'commands' | 'groupByFn' | 'taskStore'> {
	commands: TCommand[];
	groupByFn?: (command: TCommand | ZodCommandDefinition) => string | undefined;
	taskStore?: TaskStoreFor<ZodCommandDefinition<ZodType<unknown, unknown, $ZodTypeInternals<unknown, unknown>>, unknown> | TCommand>;
}
export type McpTransport = 'stdio' | 'http' | 'auto';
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
export const PROTECTED_RESOURCE_WELL_KNOWN: '/.well-known/oauth-protected-resource';
export type Pagination = {
	limit: number;
	offset: number;
}
export type PaginationInput = {
	limit?: number | undefined;
	offset?: number | undefined;
}
export type PendingListOutcome = { kind: 'approved'; decisionId: string; } | { kind: 'declined'; } | ({ kind: 'pending'; } & RelayPending) | { kind: 'error'; error: CommandError; };
export type PreDispatch = { proceed: true; } | { proceed: false; status: number; headers: Readonly<Record<string, string>>; body: string; };
export interface PreDispatchCheck {
	readonly maxBodyBytes: number;
	decide(req: IncomingMessage, body: Uint8Array | string): PreDispatch;
}
export interface PreDispatchCheckOptions {
	challenge?: ScopeChallenge;
	scopeSource?: string;
}
export interface PrincipalCredentials {
	issuer: string;
	subject: string;
	clientId: string;
}
export interface ProtectedResource {
	readonly resource: string;
	readonly metadataUrls: readonly string[];
	readonly metadataPaths: readonly string[];
	readonly scopesSupported: readonly string[];
	readonly requireBoundTokens: boolean;
	readonly scopeQualifier?: string;
	document(): Record<string, unknown>;
	unauthorizedChallenge(tokenSent: boolean): string;
	unauthorizedBody(): { error: 'UNAUTHORIZED'; suggestion: string; };
	forbiddenChallenge(missing: readonly string[]): string;
	forbiddenBody(missing: readonly string[], scopeSource?: string): { error: 'INSUFFICIENT_SCOPE'; suggestion: string; };
}
export interface ProtectedResourceOptions {
	resource: string;
	authorizationServers: readonly string[];
	scopesSupported?: readonly string[];
	resourceName?: string;
	requireBoundTokens?: boolean;
	scopeQualifier?: string;
}
export const RELAY_INPUT_KEY: 'relay';
export interface RateLimitOptions {
	maxRequests: number;
	windowMs: number;
	maxKeys?: number;
	keyFn?: (context: CommandContext) => string;
}
export interface ReconnectPolicy {
	allowed: boolean;
	maxAttempts?: number;
	backoffMs?: number;
}
export type RelayBeginResult = { ok: true; prompt: RelayPrompt; } | { ok: false; error: CommandError; };
export interface RelayCall {
	readonly command: string;
	readonly inputDigest: string;
	readonly actor?: Actor;
	readonly credentials?: Credentials | PrincipalCredentials;
	readonly clientCapabilities?: Record<string, unknown>;
	readonly input: unknown;
	readonly context: CommandContext;
	principalBinding(): string;
	supportsUrlElicitation(): boolean;
}
export type RelayOutcome = { kind: 'approved'; decisionId: string; } | { kind: 'declined'; } | { kind: 'pending'; prompt: RelayPrompt; } | { kind: 'invalid'; };
export interface RelayPending {
	decision: string;
	url: string;
	list: string;
}
export interface RelayPrompt {
	url: string;
	message: string;
	state: string;
}
export interface ReplayDifference {
	path: string;
	kind: 'changed' | 'added' | 'removed';
	recorded?: unknown;
	replayed?: unknown;
}
export interface ReplayEntryReport {
	seq: number;
	command: string;
	status: ReplayStatus;
	recorded: CommandResult<unknown>;
	replayed?: CommandResult<unknown>;
	differences?: ReplayDifference[];
	error?: string;
	notes?: string[];
}
export interface ReplayJournalOptions {
	context?: CommandContext | ((entry: JournalEntry) => CommandContext);
	ignore?: readonly string[];
	seed?: string;
	stopOnDivergence?: boolean;
	maxDifferences?: number;
}
export interface ReplayReport {
	entries: ReplayEntryReport[];
	same: number;
	different: number;
	errors: number;
	diverged: boolean;
	skipped: number;
}
export type ReplayStatus = 'error' | 'same' | 'different';
export type RequestDecision = 'proceed' | { forbidden: readonly string[]; };
export interface ResourceAudiencePrincipal {
	readonly issuer: string;
	readonly subject?: string;
	readonly clientId?: string;
}
export type ResourceAudienceSelector = ResourceUpdateAudienceDescriptor | ((caller: ResourceSubscriptionCaller) => boolean);
export type ResourceAuthorization = { ok: true; } | { ok: false; code: string; message: string; };
export type ResourceAuthorizer = (credentials: Credentials) => ResourceAuthorization | Promise<ResourceAuthorization>;
export interface ResourceCaller {
	readonly credentials?: Credentials;
}
export interface ResourceContents {
	content: string | Uint8Array<ArrayBufferLike>;
	mimeType?: string;
	_meta?: Record<string, unknown>;
}
export interface ResourceEntry {
	uri: string;
	name: string;
	title?: string;
	description?: string;
	icons?: unknown[];
	annotations?: Record<string, unknown>;
	mimeType?: string;
	size?: number;
	_meta?: Record<string, unknown>;
	content?: string | Uint8Array<ArrayBufferLike>;
}
export interface ResourceProvider {
	list(caller?: ResourceCaller): readonly ResourceEntry[];
	readonly templates?: readonly ResourceTemplate[];
	read?(uri: string, caller?: ResourceCaller): ResourceContents | undefined | Promise<ResourceContents | undefined>;
	readonly subscriptions?: ResourceSubscriptionConfig;
}
export interface ResourceSubscriptionBus {
	publish(event: ResourceSubscriptionBusEvent): void;
	subscribe(listener: (event: ResourceSubscriptionBusEvent) => void): () => void;
	publishRevocation?(selector: ResourceUpdateAudienceDescriptor): void;
	subscribeRevocations?(listener: (selector: ResourceUpdateAudienceDescriptor) => void): () => void;
}
export interface ResourceSubscriptionBusEvent {
	readonly uri: string;
	readonly audience?: ResourceUpdateAudienceDescriptor;
}
export interface ResourceSubscriptionCaller extends ResourceCaller {
	readonly actor?: Actor;
	readonly contextFields?: Readonly<Record<string, unknown>>;
}
export interface ResourceSubscriptionConfig {
	readonly enabled: true;
	canSubscribe?(uri: string, caller: ResourceSubscriptionCaller): boolean | Promise<boolean>;
	readonly maxSubscriptions?: number;
	readonly maxSubscriptionsPerPrincipal?: number;
	readonly maxUrisPerSubscription?: number;
	readonly maxStreamLifetimeMs?: number;
	readonly maxPendingEvents?: number;
	readonly bus?: ResourceSubscriptionBus;
}
export interface ResourceTemplate {
	uriTemplate: string;
	name: string;
	title?: string;
	description?: string;
	icons?: unknown[];
	annotations?: Record<string, unknown>;
	mimeType?: string;
	_meta?: Record<string, unknown>;
}
export interface ResourceUpdateAudienceDescriptor {
	readonly principals?: readonly ResourceAudiencePrincipal[];
	readonly scopes?: readonly string[];
}
export interface ResourceUpdateOptions {
	readonly audience?: ResourceAudienceSelector;
}
export type ResourcesOption = ResourceProvider | readonly ResourceEntry[];
export interface RetryOptions {
	maxRetries?: number;
	retryDelay?: number;
	maxDelay?: number;
	jitter?: boolean;
	shouldRetry?: (errorCode: string) => boolean;
	retryMutations?: boolean;
}
export type RuleResult<T> = { ok: true; value: T; } | { ok: false; rule: AuthRuleCode; };
export const SERVER_CARD_CACHE_CONTROL: 'public, max-age=3600';
export const SERVER_CARD_MEDIA_TYPE: 'application/mcp-server-card+json';
export const SERVER_CARD_SCHEMA_URL: 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json';
export const SIGNING_ALGORITHMS: readonly SigningAlgorithm[];
export interface SchemaInfo {
	expectedFields: string[];
	unexpectedFields: string[];
	missingFields: string[];
}
export class ScopeChallenge {
	constructor(scheme: string, params?: Readonly<Record<string, string>>);
	headerValue(missing: readonly string[]): string;
}
export type ScopeClaim = 'scope' | 'scp' | 'roles';
export type ScopeDecision = 'allowed' | 'defer' | { missing: readonly string[]; };
export interface ScopeResolver {
	resolve(command: string, input: unknown, credentials: Credentials): ScopeDecision;
	visible(command: string, credentials: Credentials): boolean;
	known?(command: string, credentials: Credentials): boolean;
}
export type Search = {
	query: string;
	fields?: string[] | undefined;
}
export interface ServerCard extends Readonly<ServerCardConfig> {
	readonly path: string;
}
export interface ServerCardConfig {
	name: string;
	description: string;
	remoteUrl: string;
	version?: string;
	title?: string;
	websiteUrl?: string;
	repository?: ServerCardRepository;
	supportedProtocolVersions?: string[];
}
export interface ServerCardRepository {
	source: string;
	url: string;
	id?: string;
	subfolder?: string;
}
export type SigningAlgorithm = 'RS256' | 'RS384' | 'RS512' | 'PS256' | 'PS384' | 'PS512' | 'ES256' | 'ES384' | 'EdDSA';
export interface Skill {
	path: string;
	files: Record<string, string | Uint8Array<ArrayBufferLike>>;
}
export class SkillCatalog {
	constructor(skills: readonly Skill[], options?: SkillCatalogOptions);
	readonly directoryRead: boolean;
	get size(): number;
	entries(): Record<string, unknown>[];
	entry(uri: string): Record<string, unknown> | undefined;
	resources(): Record<string, unknown>[];
	file(uri: string): { bytes: Uint8Array; mimeType: string; } | undefined;
	directory(uri: string): Record<string, unknown>[] | undefined;
}
export interface SkillCatalogOptions {
	directoryRead?: boolean;
}
export interface SkillDirectoryEntry {
	uri: string;
	name: string;
	mimeType: 'inode/directory';
}
export interface SkillEntry {
	uri: string;
	frontmatter: Record<string, unknown>;
	resources: SkillManifestFile[];
}
export interface SkillManifestFile {
	uri: string;
	digest: string;
	size: number;
}
export interface SkillResource {
	uri: string;
	name: string;
	description?: string;
	mimeType: string;
	size: number;
	_meta: { "dev.afd/digest": string; };
}
export type SkillResourceContent = { uri: string; mimeType: string; text: string; } | { uri: string; mimeType: string; blob: string; };
export type Sorting = {
	sortBy: string;
	sortDirection: 'asc' | 'desc';
}
export type SortingInput = {
	sortBy: string;
	sortDirection?: 'asc' | 'desc' | undefined;
}
export interface Span {
	setAttribute(key: string, value: string | number | boolean): void;
	setStatus(status: { code: number; message?: string; }): void;
	end(): void;
}
export const TASKS_EXTENSION_ID: 'io.modelcontextprotocol/tasks';
export interface TaskAnsweredInput {
	key: string;
	response: TaskInputResponse;
	at: number;
}
export interface TaskCall {
	readonly command: ZodCommandDefinition<ZodType<unknown, unknown, $ZodTypeInternals<unknown, unknown>>, unknown>;
	readonly input: unknown;
	readonly context: CommandContext;
}
export interface TaskCallFor<TCommand extends AnyZodCommandDefinition> extends Omit<TaskCall, 'command'> {
	readonly command: TCommand;
}
export type TaskChange = { kind: 'progress'; message: string; at: number; } | { kind: 'input-requested'; key: string; request: TaskInputRequest; privateState?: Record<string, unknown>; expiresAt: number; statusMessage: string; at: number; } | { kind: 'input-answered'; key: string; response: TaskInputResponse; at: number; } | { kind: 'working'; at: number; } | { kind: 'handler-started'; at: number; } | { kind: 'cancel-requested'; } | { kind: 'completed'; result: ToolCallResult; at: number; ttlMs?: number; approvalRefusal?: boolean; } | { kind: 'failed'; error: TaskRpcError; at: number; ttlMs?: number; } | { kind: 'cancelled'; at: number; ttlMs?: number; };
export type TaskInputRequest = { method: 'elicitation/create'; params: { mode: 'form'; message: string; requestedSchema: Record<string, unknown>; }; } | { method: 'elicitation/create'; params: { mode: 'url'; message: string; url: string; elicitationId: string; }; };
export interface TaskInputResponse {
	action: 'accept' | 'decline' | 'cancel';
	content?: Record<string, unknown>;
}
export interface TaskOptions {
	ttlMs?: number;
	maxRunMs?: number;
	pollIntervalMs?: number;
	checkIntervalMs?: number;
	maxResultBytes?: number;
	maxRunning?: number;
	tokenExpiryGraceMs?: number;
	callersIdentifiedByHook?: boolean;
	allowInput?: boolean;
}
export interface TaskPendingInput {
	key: string;
	request: TaskInputRequest;
	privateState?: Record<string, unknown>;
	expiresAt: number;
	answered?: boolean;
}
export interface TaskRecord {
	id: string;
	owner: string;
	command: string;
	status: TaskStatus;
	statusMessage?: string;
	createdAt: number;
	lastUpdatedAt: number;
	ttlMs: number;
	pollIntervalMs: number;
	cancelRequested: boolean;
	handlerStarted?: boolean;
	inputSnapshot?: unknown;
	pendingInput?: TaskPendingInput;
	answeredInput?: TaskAnsweredInput;
	approvalRefusal?: boolean;
	result?: ToolCallResult;
	error?: TaskRpcError;
}
export interface TaskRpcError {
	code: number;
	message: string;
	data?: unknown;
}
export type TaskStatus = 'working' | 'completed' | 'failed' | 'cancelled' | 'input_required';
export interface TaskStore {
	readonly keepsInput?: boolean;
	create(record: TaskRecord, call: TaskCall): Promise<void>;
	get(id: string, owner: string): Promise<TaskRecord | undefined>;
	getFor?(id: string, owner: string, caller: CommandContext): Promise<TaskRecord | undefined>;
	update(id: string, owner: string, change: TaskChange): Promise<boolean> | Promise<void>;
	expire(now: number): Promise<number>;
	heartbeat?(id: string, owner: string, now: number): Promise<void>;
}
export class TaskStoreError extends Error {
	constructor(kind: TaskStoreErrorKind, message: string, error?: CommandError | undefined);
	readonly kind: TaskStoreErrorKind;
	readonly error?: CommandError;
}
export type TaskStoreErrorKind = 'unavailable' | 'owner-limit' | 'total-limit' | 'duplicate-id' | 'refused';
export interface TaskStoreFor<TCommand extends AnyZodCommandDefinition> extends Omit<TaskStore, 'create'> {
	create: (record: TaskRecord, call: TaskCallFor<TCommand>) => Promise<void>;
}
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
	actorKind?: 'agent' | 'human' | 'service' | 'script' | 'test';
}
export interface TelemetryOptions {
	sink: TelemetrySink;
	includeInput?: boolean;
	includeMetadata?: boolean;
	filter?: (commandName: string) => boolean;
}
export interface TelemetrySink {
	record(event: TelemetryEvent): void | Promise<void>;
	flush?(): void | Promise<void>;
}
export interface TimingOptions {
	slowThreshold?: number;
	onSlow?: (commandName: string, durationMs: number) => void;
}
export type TokenIdClaim = 'jti' | 'uti';
export interface TokenRequest {
	readonly certificate?: string;
}
export interface TokenRules {
	readonly resource: string;
	readonly clockSkewS: number;
	readonly maxTokenLifetimeS: number;
	readonly scopePrefix: string | undefined;
	readonly scopeLimit: number;
	readonly requireBoundTokens: boolean;
	readonly scopeQualifier?: string;
}
export interface TokenRulesOptions {
	resource: string;
	clockSkewS?: number;
	maxTokenLifetimeS?: number;
	scopePrefix?: string;
	scopeLimit?: number;
	requireBoundTokens?: boolean;
	scopeQualifier?: string;
}
export type TokenType = 'at+jwt' | 'JWT';
export type TokenVerification = { ok: true; credentials: Credentials; } | { ok: false; rule: AuthRuleCode | (string & {}); issuer?: string; };
export interface TokenVerifier {
	verify(token: string, request: TokenRequest): Promise<TokenVerification>;
	readonly rules?: TokenRules;
	readonly issuers?: readonly string[];
}
export type ToolStrategy = 'lazy' | 'individual' | 'grouped' | 'hybrid';
export interface TraceIdOptions {
	generate?: () => string;
}
export interface Tracer {
	startActiveSpan<T>(name: string, fn: (span: Span) => Promise<T>): Promise<T>;
}
export interface TracingOptions {
	tracer: Tracer;
	spanPrefix?: string;
}
export const VALIDATION_ISSUE_CODES: readonly ['invalid_type', 'invalid_value', 'too_small', 'too_big', 'unrecognized_keys', 'invalid_format', 'invalid_union', 'not_multiple_of', 'custom'];
export interface ValidationError {
	path: string;
	message: string;
	code: 'custom' | 'invalid_type' | (string & {}) | 'invalid_value' | 'too_small' | 'too_big' | 'unrecognized_keys' | 'invalid_format' | 'invalid_union' | 'not_multiple_of';
	expected?: string;
	received?: string;
}
export class ValidationException extends Error {
	constructor(errors: ValidationError[]);
	readonly errors: ValidationError[];
	readonly code: 'VALIDATION_ERROR';
	toCommandError(): { code: string; message: string; suggestion: string; recovery: Recovery; details: { errors: ValidationError[]; }; };
}
export type ValidationIssueCode = 'custom' | 'invalid_type' | 'invalid_value' | 'too_small' | 'too_big' | 'unrecognized_keys' | 'invalid_format' | 'invalid_union' | 'not_multiple_of';
export type ValidationResult<T> = { success: true; data: T; errors: never[]; } | { success: false; data: undefined; errors: ValidationError[]; truncated?: boolean; limit?: number; totalErrors?: number; };
export interface ZodCommandDefinition<TInput extends $ZodType<unknown, unknown, $ZodTypeInternals<unknown, unknown>> = ZodType<unknown, unknown, $ZodTypeInternals<unknown, unknown>>, TOutput = unknown> {
	name: string;
	description: string;
	inputSchema: TInput;
	jsonSchema: JsonSchema;
	handler: (input: output<TInput>, context: CommandContext) => Promise<CommandResult<TOutput>>;
	title?: string;
	category?: string;
	mutation?: boolean;
	version?: string;
	tags?: string[];
	requires?: string[];
	executionTime?: 'instant' | 'fast' | 'slow' | 'long-running';
	errors?: string[];
	handoff?: boolean;
	handoffProtocol?: string;
	secret?: boolean;
	destructive?: boolean;
	confirmPrompt?: string;
	elicitInput?: readonly string[];
	confirmationMode?: 'host-verified';
	undoable?: boolean;
	approval?: ApprovalPolicy<output<TInput>>;
	expose?: ExposeOptions;
	examples?: CommandExample<input<TInput>>[];
	outputSchema?: $ZodType<unknown, unknown, $ZodTypeInternals<unknown, unknown>>;
	outputJsonSchema?: JsonSchema;
	contexts?: string[];
	scopes?: string[];
	task?: TaskSupport;
	idempotency?: IdempotencySupport;
	outputBudget?: OutputBudget;
	toolMeta?: Record<string, unknown>;
	toCommandDefinition(): CommandDefinition<output<TInput>, TOutput>;
}
export interface ZodCommandOptions<TInput extends $ZodType<unknown, unknown, $ZodTypeInternals<unknown, unknown>>, TOutput> {
	name: string;
	description: string;
	input: TInput;
	output?: $ZodType<TOutput, unknown, $ZodTypeInternals<TOutput, unknown>>;
	handler: (input: output<TInput>, context: CommandContext) => Promise<CommandResult<TOutput>>;
	title?: string;
	category?: string;
	mutation?: boolean;
	version?: string;
	tags?: string[];
	requires?: string[];
	executionTime?: 'instant' | 'fast' | 'slow' | 'long-running';
	errors?: string[];
	handoff?: boolean;
	handoffProtocol?: string;
	secret?: boolean;
	destructive?: boolean;
	confirmPrompt?: string;
	elicitInput?: readonly string[];
	confirmationMode?: 'host-verified';
	undoable?: boolean;
	approval?: ApprovalPolicy<output<TInput>>;
	expose?: ExposeOptions;
	examples?: CommandExample<input<TInput>>[];
	contexts?: string[];
	scopes?: string[];
	task?: TaskSupport;
	idempotency?: IdempotencySupport;
	outputBudget?: OutputBudget;
	toolMeta?: Record<string, unknown>;
	advertisedInputSchema?: JsonSchema;
}
export interface ZodToJsonSchemaOptions {
	io?: 'output' | 'input';
}
export function allowsUrlElicitation(capabilities: unknown): boolean;
export function applyTaskChange(record: TaskRecord, change: TaskChange): boolean;
export function audienceAccepts(aud: unknown, resource: string): boolean;
export function checkClaims(claims: Record<string, unknown>, issuer: string, rules: TokenRules, now: number, certificate?: string, profile?: ClaimProfile | ClaimProfileOptions): RuleResult<Credentials>;
export function checkIntrospection(response: unknown, issuer: string, rules: TokenRules, now: number, certificate?: string): RuleResult<Credentials>;
export function checkJwsHeader(header: unknown, algorithms: readonly string[], profile?: ClaimProfile | ClaimProfileOptions): RuleResult<void>;
export function checkKeyFit(header: unknown, key: unknown): RuleResult<void>;
export function checkMetaEntry(key: string, value: unknown, allowUi: boolean): string | undefined;
export function composeMiddleware(...middlewares: CommandMiddleware[]): CommandMiddleware;
export function createAfdContextEnterCommand(getContexts: () => ContextConfig[], contextState: ContextState): CommandDefinition<output<ZodObject<{ context: ZodString; }, $strip>>, ContextEnterOutput>;
export function createAfdContextExitCommand(contextState: ContextState): CommandDefinition<output<ZodObject<{}, $strip>>, ContextExitOutput>;
export function createAfdContextListCommand(getContexts: () => ContextConfig[], contextState: ContextState): CommandDefinition<output<ZodObject<{}, $strip>>, ContextListOutput>;
export function createAfdDocsCommand(getCommands: GetDescribedCommands): ZodCommandDefinition<ZodObject<{ command: ZodOptional<ZodString>; }, $strip>, DocsOutput>;
export function createAfdHelpCommand(getCommands: GetDescribedCommands, toolSurface?: ToolSurface): ZodCommandDefinition<ZodObject<{ filter: ZodOptional<ZodString>; format: ZodDefault<ZodEnum<{ brief: 'brief'; full: 'full'; }>>; }, $strip>, HelpOutput>;
export function createAfdSchemaCommand(getCommands: GetDescribedCommands, getJsonSchema?: (cmd: DescribedCommand) => Record<string, unknown>): ZodCommandDefinition<ZodObject<{ format: ZodDefault<ZodEnum<{ json: 'json'; typescript: 'typescript'; }>>; }, $strip>, SchemaOutput>;
export function createAppCallRegistry(commands: AnyZodCommandDefinition[], options: AppCallRegistryOptions): DirectCommandRegistry;
export function createApprovalMiddleware(options: ApprovalMiddlewareOptions): CommandMiddleware;
export function createAutoTraceIdMiddleware(options?: TraceIdOptions): CommandMiddleware;
export function createClaimProfile(options?: ClaimProfileOptions): ClaimProfile;
export function createContextState(options?: { maxDepth?: number; persistent?: boolean; }): ContextState;
export function createDirectRegistry(commands: AnyZodCommandDefinition[], options?: DirectRegistryOptions): DirectCommandRegistry;
export function createDirectSkillCatalog(skills: readonly Skill[], options?: SkillCatalogOptions): Promise<DirectSkillCatalog>;
export function createDirectToolSurface(options?: DirectToolSurfaceOptions): DirectToolSurface;
export function createHandoff(options: CreateHandoffOptions): HandoffResult;
export function createIdempotencyStep(given?: IdempotencyOptions, deps?: IdempotencyStepDeps): IdempotencyStep;
export function createIntrospectionVerifier(options: IntrospectionVerifierOptions): TokenVerifier;
export function createJournalMiddleware(sink: JournalSink, options?: JournalMiddlewareOptions): CommandMiddleware;
export function createLoggingMiddleware(options?: LoggingOptions): CommandMiddleware;
export function createMcpHandler(options: McpHandlerOptions): McpHandler;
export function createMcpHandlerFor<TCommand extends AnyZodCommandDefinition>(options: McpHandlerOptionsFor<TCommand>): McpHandler;
export function createMcpServer(options: McpServerOptions): McpServer;
export function createMcpServerFor<TCommand extends AnyZodCommandDefinition>(options: McpServerOptionsFor<TCommand>): McpServerFor<TCommand>;
export function createProtectedResource(options: ProtectedResourceOptions): ProtectedResource;
export function createRateLimitMiddleware(options: RateLimitOptions): CommandMiddleware;
export function createRetryMiddleware(options?: RetryOptions): CommandMiddleware;
export function createServerCard(config: ServerCardConfig): ServerCard;
export function createTelemetryEvent(data: Pick<TelemetryEvent, 'commandName' | 'startedAt' | 'completedAt' | 'success'> & Partial<TelemetryEvent>): TelemetryEvent;
export function createTelemetryMiddleware(options: TelemetryOptions): CommandMiddleware;
export function createTimingMiddleware(options?: TimingOptions): CommandMiddleware;
export function createTokenRules(options: TokenRulesOptions): TokenRules;
export function createTracingMiddleware(options: TracingOptions): CommandMiddleware;
export function credentialsActor(credentials: Credentials): Actor;
export function credentialsBinding(credentials?: PrincipalCredentials | null): string;
export const defaultExpose: {
	readonly palette?: boolean | undefined;
	readonly mcp?: boolean | undefined;
	readonly agent?: boolean | undefined;
	readonly cli?: boolean | undefined;
	readonly apps?: boolean | undefined;
}
export function defaultMiddleware(options?: DefaultMiddlewareOptions): CommandMiddleware[];
export const defaultReconnectPolicy: {
	readonly allowed: boolean;
	readonly maxAttempts: number;
	readonly backoffMs: number;
}
export function defineCommand<TInput extends ZodType, TOutput>(options: ZodCommandOptions<TInput, TOutput>): ZodCommandDefinition<TInput, TOutput>;
export function defineCommandWithSchema<TInput extends $ZodType, TOutput>(options: ZodCommandOptions<TInput, TOutput> & { jsonSchema: JsonSchema; outputJsonSchema?: JsonSchema; }): ZodCommandDefinition<TInput, TOutput>;
export function effectiveStreamLifetimeMs(nowMs: number, maxStreamLifetimeMs: number, expiresAtSec: number | undefined | null): StreamLifetimeResult;
export function error<T = unknown>(code: string, message: string, options?: { suggestion?: string; retryable?: boolean; recovery?: Recovery; details?: Record<string, unknown>; }): CommandResult<T>;
export function etagMatches(ifNoneMatch: string | undefined, etag: string): boolean;
export function extractBearer(authorization: readonly string[], query?: string, formBody?: string): BearerResult;
export function failure<T = never>(error: CommandError, options?: Omit<CommandResult<T>, 'success' | 'data' | 'error'>): CommandResult<T>;
export function formatEnhancedValidationError(errors: ValidationError[], schemaInfo?: { expectedFields?: string[]; unexpectedFields?: string[]; missingFields?: string[]; truncated?: boolean; limit?: number; }): string;
export function formatValidationErrors(errors: ValidationError[]): string;
export function getBootstrapCommands(getCommands: GetDescribedCommands, options?: { getJsonSchema?: (cmd: DescribedCommand) => Record<string, unknown>; contexts?: ContextConfig[]; contextState?: ContextState; toolSurface?: ToolSurface; }): ZodCommandDefinition[];
export function getHandoffProtocol(command: HandoffCommandLike): HandoffProtocol | undefined;
export function getRequiredFields(schema: $ZodType): string[];
export function inputDigest(input: unknown): string;
export function isCompactJws(token: string): boolean;
export function isDecisionId(id: unknown): id is string;
export function isFailure<T>(result: CommandResult<T>): result is CommandResult<T> & { success: false; error: CommandError; };
export function isHandoff(value: unknown): value is HandoffResult;
export function isHandoffCommand(command: HandoffCommandLike): boolean;
export function isHandoffProtocol(handoff: HandoffResult, protocol: HandoffProtocol): boolean;
export function isObjectSchema(schema: ZodType): schema is ZodObject<ZodRawShape>;
export function isReconnectPolicy(value: unknown): value is ReconnectPolicy;
export function isRelayUrl(url: unknown): url is string;
export function isScopeToken(scope: unknown): scope is string;
export function isStdinPiped(): boolean;
export function isSuccess<T>(result: CommandResult<T>): result is CommandResult<T> & { success: true; data: T; };
export function isTaskExpired(record: Pick<TaskRecord, 'createdAt' | 'ttlMs'>, now: number): boolean;
export function isTelemetryEvent(value: unknown): value is TelemetryEvent;
export function isTerminalTaskStatus(status: TaskStatus): boolean;
export function isValid<T>(schema: $ZodType<T>, input: unknown): input is T;
export function isVerifiedCredentials(credentials: unknown, now?: number): boolean;
export function jwksKeySource(jwks: unknown, options?: JwksKeySourceOptions): KeySource;
export function mapZodIssueCode(zodCode: string): ValidationIssueCode;
export function matchesAudienceDescriptor(descriptor: ResourceUpdateAudienceDescriptor, credentials: Pick<Credentials, 'issuer' | 'subject' | 'clientId' | 'scopes'> | undefined | null): boolean;
export function optional<T extends ZodType>(schema: T): ZodOptional<T>;
export function parseScopeClaim(scope: unknown, prefix: string | undefined, limit: number, qualifier?: string): RuleResult<string[]>;
export const patterns: {
	uuid: ZodString;
	email: ZodString;
	url: ZodString;
	nonEmpty: ZodString;
	positiveInt: ZodNumber;
	nonNegativeInt: ZodNumber;
	isoDate: ZodString;
	pagination: ZodObject<{ limit: ZodDefault<ZodNumber>; offset: ZodDefault<ZodNumber>; }, $strip>;
	sorting: ZodObject<{ sortBy: ZodString; sortDirection: ZodDefault<ZodEnum<{ asc: 'asc'; desc: 'desc'; }>>; }, $strip>;
	search: ZodObject<{ query: ZodString; fields: ZodOptional<ZodArray<ZodString>>; }, $strip>;
	dateRange: ZodObject<{ startDate: ZodString; endDate: ZodString; }, $strip>;
}
export function principalBinding(actor: Actor | null | undefined, credentials?: PrincipalCredentials | null): string;
export function qualifyScopes(resource: Pick<ProtectedResource, 'scopeQualifier'>, scopes: readonly string[]): string[];
export function replayJournal(registry: JournalReplayTarget, entries: readonly JournalEntry[], options?: ReplayJournalOptions): Promise<ReplayReport>;
export function requestDecision(decisions: readonly ScopeDecision[], warn?: ScopeWarning): RequestDecision;
export function skillFromDirectory(path: string, dir: string): Promise<Skill>;
export function staticDecision(required: readonly string[], scopes: readonly string[], held: readonly string[]): ScopeDecision;
export function success<T>(data: T, options?: Omit<CommandResult<T>, 'success' | 'data' | 'error'>): CommandResult<T>;
export function taskFailureResult(error: CommandError): ToolCallResult;
export function taskOwnerMatches(a: string, b: string): boolean;
export function validateAudienceDescriptor(descriptor: unknown): ResourceUpdateAudienceDescriptor;
export function validateInput<T>(schema: $ZodType<T>, input: unknown, maxIssues?: number): ValidationResult<T>;
export function validateInputEnhanced<T>(schema: $ZodType<T>, input: unknown, maxIssues?: number): EnhancedValidationResult<T>;
export function validateNotificationUri(uri: unknown): NotificationUriCheck;
export function validateOrThrow<T>(schema: $ZodType<T>, input: unknown): T;
export function withDefault<T extends ZodType>(schema: T, defaultValue: output<T>): ZodDefault<T>;
export function zodToJsonSchema(schema: $ZodType, options?: ZodToJsonSchemaOptions): JsonSchema;
```

## `./credentials`

```ts
export interface Credentials {
	readonly issuer: string;
	readonly subject: string;
	readonly clientId: string;
	readonly scopes: readonly string[];
	readonly resource: string;
	readonly expiresAt: number;
	readonly issuedAt: number;
	readonly authTime?: number;
	readonly acr?: string;
	readonly cnf?: { readonly 'x5t#S256': string; };
}
export function isVerifiedCredentials(credentials: unknown, now?: number): boolean;
```

## `./define`

```ts
export const AFD_OUTPUT_BUDGET_META_KEY: 'dev.afd/outputBudget';
export type AnyZodCommandDefinition = ZodCommandDefinition<$ZodType<unknown, unknown, $ZodTypeInternals<unknown, unknown>>, unknown>;
export type ApprovalDecision = 'not-required' | 'required';
export type ApprovalPolicy<TInput = unknown> = ApprovalDecision | ((input: TInput, context: CommandContext) => ApprovalDecision | Promise<ApprovalDecision>);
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
export interface CommandError {
	code: string;
	message: string;
	suggestion?: string;
	retryable?: boolean;
	recovery?: Recovery;
	details?: Record<string, unknown>;
	cause?: Error | CommandError;
}
export interface CommandExample<TInput = unknown> {
	title: string;
	input: TInput;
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
export interface ExposeOptions {
	palette?: boolean;
	mcp?: boolean;
	agent?: boolean;
	cli?: boolean;
	apps?: boolean;
}
export interface JsonSchema {
	type: 'string' | 'number' | 'boolean' | 'object' | 'null' | 'array' | 'integer';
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
export interface ZodCommandDefinition<TInput extends $ZodType<unknown, unknown, $ZodTypeInternals<unknown, unknown>> = ZodType<unknown, unknown, $ZodTypeInternals<unknown, unknown>>, TOutput = unknown> {
	name: string;
	description: string;
	inputSchema: TInput;
	jsonSchema: JsonSchema;
	handler: (input: output<TInput>, context: CommandContext) => Promise<CommandResult<TOutput>>;
	title?: string;
	category?: string;
	mutation?: boolean;
	version?: string;
	tags?: string[];
	requires?: string[];
	executionTime?: 'instant' | 'fast' | 'slow' | 'long-running';
	errors?: string[];
	handoff?: boolean;
	handoffProtocol?: string;
	secret?: boolean;
	destructive?: boolean;
	confirmPrompt?: string;
	elicitInput?: readonly string[];
	confirmationMode?: 'host-verified';
	undoable?: boolean;
	approval?: ApprovalPolicy<output<TInput>>;
	expose?: ExposeOptions;
	examples?: CommandExample<input<TInput>>[];
	outputSchema?: $ZodType<unknown, unknown, $ZodTypeInternals<unknown, unknown>>;
	outputJsonSchema?: JsonSchema;
	contexts?: string[];
	scopes?: string[];
	task?: TaskSupport;
	idempotency?: IdempotencySupport;
	outputBudget?: OutputBudget;
	toolMeta?: Record<string, unknown>;
	toCommandDefinition(): CommandDefinition<output<TInput>, TOutput>;
}
export interface ZodCommandOptions<TInput extends $ZodType<unknown, unknown, $ZodTypeInternals<unknown, unknown>>, TOutput> {
	name: string;
	description: string;
	input: TInput;
	output?: $ZodType<TOutput, unknown, $ZodTypeInternals<TOutput, unknown>>;
	handler: (input: output<TInput>, context: CommandContext) => Promise<CommandResult<TOutput>>;
	title?: string;
	category?: string;
	mutation?: boolean;
	version?: string;
	tags?: string[];
	requires?: string[];
	executionTime?: 'instant' | 'fast' | 'slow' | 'long-running';
	errors?: string[];
	handoff?: boolean;
	handoffProtocol?: string;
	secret?: boolean;
	destructive?: boolean;
	confirmPrompt?: string;
	elicitInput?: readonly string[];
	confirmationMode?: 'host-verified';
	undoable?: boolean;
	approval?: ApprovalPolicy<output<TInput>>;
	expose?: ExposeOptions;
	examples?: CommandExample<input<TInput>>[];
	contexts?: string[];
	scopes?: string[];
	task?: TaskSupport;
	idempotency?: IdempotencySupport;
	outputBudget?: OutputBudget;
	toolMeta?: Record<string, unknown>;
	advertisedInputSchema?: JsonSchema;
}
export const defaultExpose: {
	readonly palette?: boolean | undefined;
	readonly mcp?: boolean | undefined;
	readonly agent?: boolean | undefined;
	readonly cli?: boolean | undefined;
	readonly apps?: boolean | undefined;
}
export function defineCommand<TInput extends ZodType, TOutput>(options: ZodCommandOptions<TInput, TOutput>): ZodCommandDefinition<TInput, TOutput>;
export function defineCommandWithSchema<TInput extends $ZodType, TOutput>(options: ZodCommandOptions<TInput, TOutput> & { jsonSchema: JsonSchema; outputJsonSchema?: JsonSchema; }): ZodCommandDefinition<TInput, TOutput>;
export function error<T = unknown>(code: string, message: string, options?: { suggestion?: string; retryable?: boolean; recovery?: Recovery; details?: Record<string, unknown>; }): CommandResult<T>;
export function failure<T = never>(error: CommandError, options?: Omit<CommandResult<T>, 'success' | 'data' | 'error'>): CommandResult<T>;
export function getRequiredFields(schema: $ZodType): string[];
export function isFailure<T>(result: CommandResult<T>): result is CommandResult<T> & { success: false; error: CommandError; };
export function isObjectSchema(schema: ZodType): schema is ZodObject<ZodRawShape>;
export function isSuccess<T>(result: CommandResult<T>): result is CommandResult<T> & { success: true; data: T; };
export function success<T>(data: T, options?: Omit<CommandResult<T>, 'success' | 'data' | 'error'>): CommandResult<T>;
export function zodToJsonSchema(schema: $ZodType, options?: ZodToJsonSchemaOptions): JsonSchema;
```

## `./direct`

```ts
export const AFD_OUTPUT_BUDGET_META_KEY: 'dev.afd/outputBudget';
export type AnyZodCommandDefinition = ZodCommandDefinition<$ZodType<unknown, unknown, $ZodTypeInternals<unknown, unknown>>, unknown>;
export interface AppCallRegistryOptions extends Omit<DirectRegistryOptions, 'interface' | 'tools'> {
	callGrant: CallGrant;
}
export interface ApprovalCommand {
	name: string;
	approval?: ApprovalPolicy<never>;
	confirmPrompt?: string;
}
export type ApprovalDecision = 'not-required' | 'required';
export interface ApprovalMiddlewareOptions {
	secret: ApprovalSecret | readonly ApprovalSecret[];
	commands?: Iterable<ApprovalCommand>;
	ttlMs?: number;
	replay?: 'single-use' | 'within-ttl';
	nonceStore?: ApprovalNonceStore;
	summarize?: (command: string, input: unknown, context: CommandContext) => string | undefined;
	includeToken?: boolean;
	relay?: 'none' | 'mcp-elicitation';
	onApprovalRequired?: (request: ApprovalRequest) => void | Promise<void>;
	onApprovalAccepted?: (summary: ApprovalSummary, dispatchId: string | undefined) => void | Promise<void>;
	clock?: Clock;
}
export interface ApprovalNonceStore {
	consume(nonce: string, expiresAt: number): boolean | Promise<boolean>;
}
export type ApprovalPolicy<TInput = unknown> = ApprovalDecision | ((input: TInput, context: CommandContext) => ApprovalDecision | Promise<ApprovalDecision>);
export type ApprovalRejection = 'expired' | 'malformed' | 'invalid-signature' | 'command-mismatch' | 'input-mismatch' | 'actor-mismatch' | 'credentials-mismatch' | 'already-used';
export interface ApprovalRequest {
	command: string;
	input: unknown;
	actor?: Actor;
	approvalToken: string;
	approvalId: string;
	expiresAt: string;
	summary: string;
	rejected?: ApprovalRejection;
}
export type ApprovalSecret = string | Uint8Array<ArrayBufferLike>;
export interface ApprovalSummary {
	via: 'token' | 'elicitation' | 'relay' | 'direct';
	command: string;
	inputDigest: string;
	approvalId: string;
	issuedAt?: number;
	expiresAt?: number;
}
export type CallGrant = (command: string, context: CommandContext) => boolean;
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
export interface CommandError {
	code: string;
	message: string;
	suggestion?: string;
	retryable?: boolean;
	recovery?: Recovery;
	details?: Record<string, unknown>;
	cause?: Error | CommandError;
}
export interface CommandExample<TInput = unknown> {
	title: string;
	input: TInput;
}
export type CommandMiddleware = (commandName: string, input: unknown, context: CommandContext, next: () => Promise<CommandResult>) => Promise<CommandResult>;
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
export class ConsoleTelemetrySink implements TelemetrySink {
	constructor(options?: ConsoleTelemetrySinkOptions);
	record(event: TelemetryEvent): void;
	flush(): void;
}
export interface ConsoleTelemetrySinkOptions {
	log?: (message: string) => void;
	json?: boolean;
	prefix?: string;
}
export interface ContextConfig {
	name: string;
	description?: string;
	triggers?: string[];
	priority?: number;
}
export const DEFAULT_IDEMPOTENCY_LEASE_MS: 60000;
export const DEFAULT_IDEMPOTENCY_TTL_MS: 86400000;
export interface DefaultMiddlewareOptions {
	logging?: false | LoggingOptions;
	timing?: false | TimingOptions;
	traceId?: false | TraceIdOptions;
}
export interface DirectCommandRegistry {
	readonly interface: keyof ExposeOptions;
	readonly contextFields: readonly ContextField<unknown>[];
	execute<T>(name: string, input?: unknown, context?: CommandContext, options?: DirectExecuteOptions): Promise<CommandResult<T>>;
	listTools(options?: DirectListToolsOptions): McpToolDefinition[];
	listCommandNames(): string[];
	listCommands(): DirectRegistryCommand[];
	hasCommand(name: string): boolean;
}
export interface DirectExecuteOptions {
	activeContext?: string;
	allow?: (command: string) => boolean;
	outputBudget?: OutputBudgetAsk;
}
export interface DirectListToolsOptions {
	strategy?: ToolStrategy;
	activeContext?: string;
	allow?: (command: string) => boolean;
}
export interface DirectRegistryCommand {
	name: string;
	title?: string;
	description: string;
	category?: string;
	mutation?: boolean;
	destructive?: boolean;
	confirmPrompt?: string;
	undoable?: boolean;
	requires?: string[];
	tags?: string[];
	examples?: CommandExample<unknown>[];
	inputSchema: JsonSchema;
}
export interface DirectRegistryOptions {
	interface?: 'palette' | 'mcp' | 'agent' | 'cli';
	middleware?: CommandMiddleware[];
	devMode?: boolean;
	onCommand?: (command: string, input: unknown, result: CommandResult) => void;
	onError?: (error: Error) => void;
	clock?: Clock;
	idempotency?: IdempotencyStep;
	random?: RandomSource;
	actor?: Actor;
	contextFields?: readonly ContextField<unknown>[];
	contexts?: ContextConfig[];
	tools?: DirectToolSurface;
	maxBatchSize?: number;
	maxBatchParallelism?: number;
	maxValidationIssues?: number;
}
export interface DirectToolSurface {
	readonly strategy: ToolStrategy;
	attach(host: DirectToolHost): DirectToolBinding;
}
export interface DirectToolSurfaceOptions {
	strategy?: ToolStrategy;
	firstClassTools?: string[];
	bootstrap?: boolean;
}
export type ExposeInterface = keyof ExposeOptions;
export interface ExposeOptions {
	palette?: boolean;
	mcp?: boolean;
	agent?: boolean;
	cli?: boolean;
	apps?: boolean;
}
export const IDEMPOTENCY_STORE_FULL: 'the idempotency store is full';
export interface IdempotencyOptions {
	store?: IdempotencyStore;
	ttlMs?: number;
	leaseMs?: number;
	callersIdentifiedByHook?: boolean;
}
export interface IdempotencyRecord {
	readonly reservation: string;
	readonly digest: string;
	readonly reservedAt: number;
	readonly expiresAt: number;
	readonly leaseEndsAt: number;
	readonly state: 'unknown' | 'reserved' | 'stored';
	readonly result?: CommandResult<unknown>;
}
export type IdempotencyReservationRequest = {
	readonly expiresAt: number;
	readonly digest: string;
	readonly reservedAt: number;
	readonly leaseEndsAt: number;
}
export type IdempotencyReserveOutcome = { readonly reserved: true; readonly reservation: string; } | { readonly reserved: false; readonly record: IdempotencyRecord; };
export type IdempotencySettlement = { readonly kind: 'result'; readonly result: CommandResult; } | { readonly kind: 'unknown'; };
export interface IdempotencyStep {
	readonly options: ResolvedIdempotency;
	readonly clock: Clock;
	principal(context: CommandContext): { kind: 'ok'; principal: string; } | { kind: 'refused'; error: CommandError; } | { kind: 'internal'; };
	scope(principal: string, command: string, key: string): string;
	digest(fields: Record<string, unknown>, input: unknown): Promise<string | undefined>;
	begin(call: ScopedIdempotencyCall): Promise<IdempotencyBegin>;
	settle(call: ScopedIdempotencyCall, reservation: string, outcome: { kind: 'result'; result: CommandResult; } | { kind: 'threw'; }): Promise<void>;
	release(call: ScopedIdempotencyCall, reservation: string): Promise<void>;
	prepare(args: { command: string; key: string; fields: readonly string[]; input: unknown; context: CommandContext; defaultTimeoutMs: number | null | undefined; }): Promise<{ kind: 'call'; call: IdempotencyCall; } | { kind: 'refused'; error: CommandError; }>;
	run(call: IdempotencyCall | undefined, args: { context: CommandContext; commandName: string; startedAt: number; handler: () => Promise<CommandResult>; onReserved: () => void; reportError: (error: unknown) => void; }): Promise<CommandResult>;
	internalError(): CommandError;
}
export interface IdempotencyStepDeps {
	clock?: Clock;
	defaultTimeoutMs?: number | null;
	credentialsOf?: CredentialsOf;
}
export interface IdempotencyStore {
	reserve(scope: string, request: IdempotencyReservationRequest, now: number): MaybePromise<IdempotencyReserveOutcome>;
	complete(scope: string, reservation: string, settlement: IdempotencySettlement): MaybePromise<void>;
	release(scope: string, reservation: string): MaybePromise<void>;
	get(scope: string, now: number): MaybePromise<IdempotencyRecord | undefined>;
}
export class InMemoryIdempotencyStore implements IdempotencyStore {
	constructor(options?: InMemoryIdempotencyStoreOptions);
	get size(): number;
	reserve(scope: string, request: IdempotencyReservationRequest, now: number): IdempotencyReserveOutcome;
	complete(scope: string, reservation: string, settlement: IdempotencySettlement): void;
	release(scope: string, reservation: string): void;
	get(scope: string, now: number): IdempotencyRecord | undefined;
}
export interface InMemoryIdempotencyStoreOptions {
	sweepAt?: number;
	maxEntries?: number;
}
export const JOURNAL_RESULT_UNSERIALIZABLE: 'JOURNAL_RESULT_UNSERIALIZABLE';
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
export interface JournalMiddlewareOptions {
	extraFields?: (context: Readonly<CommandContext>, result: Readonly<CommandResult>) => readonly string[];
	recordFailures?: boolean;
	filter?: (commandName: string) => boolean;
	redact?: (record: JournalRecord, info: JournalRedactInfo) => JournalRecord | undefined;
	maxTapeReads?: number;
	onError?: (error: Error) => void;
}
export type JournalRecord = {
	actor?: Actor | undefined;
	input: unknown;
	result: CommandResult<unknown>;
	command: string;
	context?: Record<string, unknown> | undefined;
	timestamp: string;
	traceId?: string | undefined;
	idempotencyKey?: string | undefined;
	contextDigest: JournalContextDigest;
	contextOmitted?: string[] | undefined;
	outputBudget?: number | undefined;
	durationMs: number;
	tape?: JournalTape | undefined;
}
export interface JournalRedactInfo {
	secret: boolean | undefined;
}
export interface JournalReplayTarget {
	execute(name: string, input: unknown, context?: CommandContext): Promise<CommandResult>;
	readonly contextFields?: readonly { name: string; }[];
}
export interface JournalSink {
	append(record: JournalRecord): Promise<JournalEntry>;
	read(range?: JournalRange): Promise<JournalEntry[]>;
}
export interface JsonSchema {
	type: 'string' | 'number' | 'boolean' | 'object' | 'null' | 'array' | 'integer';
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
export interface LoggingOptions {
	log?: (message: string, data?: unknown) => void;
	logInput?: boolean;
	logResult?: boolean;
}
export const MAX_OUTPUT_BUDGET_BYTES: 9007199254740991;
export class MemoryJournalSink implements JournalSink {
	constructor(initial?: readonly JournalEntry[]);
	append(record: JournalRecord): Promise<JournalEntry>;
	read(range?: JournalRange): Promise<JournalEntry[]>;
}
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
export interface RateLimitOptions {
	maxRequests: number;
	windowMs: number;
	maxKeys?: number;
	keyFn?: (context: CommandContext) => string;
}
export interface ReplayDifference {
	path: string;
	kind: 'changed' | 'added' | 'removed';
	recorded?: unknown;
	replayed?: unknown;
}
export interface ReplayEntryReport {
	seq: number;
	command: string;
	status: ReplayStatus;
	recorded: CommandResult<unknown>;
	replayed?: CommandResult<unknown>;
	differences?: ReplayDifference[];
	error?: string;
	notes?: string[];
}
export interface ReplayJournalOptions {
	context?: CommandContext | ((entry: JournalEntry) => CommandContext);
	ignore?: readonly string[];
	seed?: string;
	stopOnDivergence?: boolean;
	maxDifferences?: number;
}
export interface ReplayReport {
	entries: ReplayEntryReport[];
	same: number;
	different: number;
	errors: number;
	diverged: boolean;
	skipped: number;
}
export type ReplayStatus = 'error' | 'same' | 'different';
export interface RetryOptions {
	maxRetries?: number;
	retryDelay?: number;
	maxDelay?: number;
	jitter?: boolean;
	shouldRetry?: (errorCode: string) => boolean;
	retryMutations?: boolean;
}
export interface Span {
	setAttribute(key: string, value: string | number | boolean): void;
	setStatus(status: { code: number; message?: string; }): void;
	end(): void;
}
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
	actorKind?: 'agent' | 'human' | 'service' | 'script' | 'test';
}
export interface TelemetryOptions {
	sink: TelemetrySink;
	includeInput?: boolean;
	includeMetadata?: boolean;
	filter?: (commandName: string) => boolean;
}
export interface TelemetrySink {
	record(event: TelemetryEvent): void | Promise<void>;
	flush?(): void | Promise<void>;
}
export interface TimingOptions {
	slowThreshold?: number;
	onSlow?: (commandName: string, durationMs: number) => void;
}
export type ToolStrategy = 'lazy' | 'individual' | 'grouped' | 'hybrid';
export interface TraceIdOptions {
	generate?: () => string;
}
export interface Tracer {
	startActiveSpan<T>(name: string, fn: (span: Span) => Promise<T>): Promise<T>;
}
export interface TracingOptions {
	tracer: Tracer;
	spanPrefix?: string;
}
export interface ZodCommandDefinition<TInput extends $ZodType<unknown, unknown, $ZodTypeInternals<unknown, unknown>> = ZodType<unknown, unknown, $ZodTypeInternals<unknown, unknown>>, TOutput = unknown> {
	name: string;
	description: string;
	inputSchema: TInput;
	jsonSchema: JsonSchema;
	handler: (input: output<TInput>, context: CommandContext) => Promise<CommandResult<TOutput>>;
	title?: string;
	category?: string;
	mutation?: boolean;
	version?: string;
	tags?: string[];
	requires?: string[];
	executionTime?: 'instant' | 'fast' | 'slow' | 'long-running';
	errors?: string[];
	handoff?: boolean;
	handoffProtocol?: string;
	secret?: boolean;
	destructive?: boolean;
	confirmPrompt?: string;
	elicitInput?: readonly string[];
	confirmationMode?: 'host-verified';
	undoable?: boolean;
	approval?: ApprovalPolicy<output<TInput>>;
	expose?: ExposeOptions;
	examples?: CommandExample<input<TInput>>[];
	outputSchema?: $ZodType<unknown, unknown, $ZodTypeInternals<unknown, unknown>>;
	outputJsonSchema?: JsonSchema;
	contexts?: string[];
	scopes?: string[];
	task?: TaskSupport;
	idempotency?: IdempotencySupport;
	outputBudget?: OutputBudget;
	toolMeta?: Record<string, unknown>;
	toCommandDefinition(): CommandDefinition<output<TInput>, TOutput>;
}
export interface ZodCommandOptions<TInput extends $ZodType<unknown, unknown, $ZodTypeInternals<unknown, unknown>>, TOutput> {
	name: string;
	description: string;
	input: TInput;
	output?: $ZodType<TOutput, unknown, $ZodTypeInternals<TOutput, unknown>>;
	handler: (input: output<TInput>, context: CommandContext) => Promise<CommandResult<TOutput>>;
	title?: string;
	category?: string;
	mutation?: boolean;
	version?: string;
	tags?: string[];
	requires?: string[];
	executionTime?: 'instant' | 'fast' | 'slow' | 'long-running';
	errors?: string[];
	handoff?: boolean;
	handoffProtocol?: string;
	secret?: boolean;
	destructive?: boolean;
	confirmPrompt?: string;
	elicitInput?: readonly string[];
	confirmationMode?: 'host-verified';
	undoable?: boolean;
	approval?: ApprovalPolicy<output<TInput>>;
	expose?: ExposeOptions;
	examples?: CommandExample<input<TInput>>[];
	contexts?: string[];
	scopes?: string[];
	task?: TaskSupport;
	idempotency?: IdempotencySupport;
	outputBudget?: OutputBudget;
	toolMeta?: Record<string, unknown>;
	advertisedInputSchema?: JsonSchema;
}
export function composeMiddleware(...middlewares: CommandMiddleware[]): CommandMiddleware;
export function createAppCallRegistry(commands: AnyZodCommandDefinition[], options: AppCallRegistryOptions): DirectCommandRegistry;
export function createApprovalMiddleware(options: ApprovalMiddlewareOptions): CommandMiddleware;
export function createAutoTraceIdMiddleware(options?: TraceIdOptions): CommandMiddleware;
export function createDirectRegistry(commands: AnyZodCommandDefinition[], options?: DirectRegistryOptions): DirectCommandRegistry;
export function createDirectToolSurface(options?: DirectToolSurfaceOptions): DirectToolSurface;
export function createIdempotencyStep(given?: IdempotencyOptions, deps?: IdempotencyStepDeps): IdempotencyStep;
export function createJournalMiddleware(sink: JournalSink, options?: JournalMiddlewareOptions): CommandMiddleware;
export function createLoggingMiddleware(options?: LoggingOptions): CommandMiddleware;
export function createRateLimitMiddleware(options: RateLimitOptions): CommandMiddleware;
export function createRetryMiddleware(options?: RetryOptions): CommandMiddleware;
export function createTelemetryMiddleware(options: TelemetryOptions): CommandMiddleware;
export function createTimingMiddleware(options?: TimingOptions): CommandMiddleware;
export function createTracingMiddleware(options: TracingOptions): CommandMiddleware;
export const defaultExpose: {
	readonly palette?: boolean | undefined;
	readonly mcp?: boolean | undefined;
	readonly agent?: boolean | undefined;
	readonly cli?: boolean | undefined;
	readonly apps?: boolean | undefined;
}
export function defaultMiddleware(options?: DefaultMiddlewareOptions): CommandMiddleware[];
export function defineCommand<TInput extends ZodType, TOutput>(options: ZodCommandOptions<TInput, TOutput>): ZodCommandDefinition<TInput, TOutput>;
export function defineCommandWithSchema<TInput extends $ZodType, TOutput>(options: ZodCommandOptions<TInput, TOutput> & { jsonSchema: JsonSchema; outputJsonSchema?: JsonSchema; }): ZodCommandDefinition<TInput, TOutput>;
export function error<T = unknown>(code: string, message: string, options?: { suggestion?: string; retryable?: boolean; recovery?: Recovery; details?: Record<string, unknown>; }): CommandResult<T>;
export function failure<T = never>(error: CommandError, options?: Omit<CommandResult<T>, 'success' | 'data' | 'error'>): CommandResult<T>;
export function getRequiredFields(schema: $ZodType): string[];
export function isFailure<T>(result: CommandResult<T>): result is CommandResult<T> & { success: false; error: CommandError; };
export function isObjectSchema(schema: ZodType): schema is ZodObject<ZodRawShape>;
export function isSuccess<T>(result: CommandResult<T>): result is CommandResult<T> & { success: true; data: T; };
export function replayJournal(registry: JournalReplayTarget, entries: readonly JournalEntry[], options?: ReplayJournalOptions): Promise<ReplayReport>;
export function success<T>(data: T, options?: Omit<CommandResult<T>, 'success' | 'data' | 'error'>): CommandResult<T>;
export function zodToJsonSchema(schema: $ZodType, options?: ZodToJsonSchemaOptions): JsonSchema;
```

## `./direct-skills`

```ts
export const DIGEST_META_KEY: 'dev.afd/digest';
export const DIRECTORY_MIME_TYPE: 'inode/directory';
export interface DirectSkillCapabilities {
	resources: { subscribe: false; listChanged: false; };
	extensions: { "io.modelcontextprotocol/skills": { directoryRead?: true; }; };
}
export interface DirectSkillCatalog {
	readonly directoryRead: boolean;
	readonly size: number;
	readonly capabilities: DirectSkillCapabilities;
	entries(): SkillEntry[];
	entry(uri: string): SkillEntry | undefined;
	resources(): SkillResource[];
	file(uri: string): { bytes: Uint8Array; mimeType: string; } | undefined;
	read(uri: string): SkillResourceContent | undefined;
	directory(uri: string): Array<SkillResource | SkillDirectoryEntry> | undefined;
	handleRequest(method: string, params?: unknown, options?: DirectSkillRequestOptions): DirectSkillResponse;
}
export interface DirectSkillRequestOptions {
	modern?: boolean;
	ttlMs?: number;
}
export type DirectSkillResponse = { ok: true; result: Record<string, unknown>; } | { ok: false; code: number; message: string; data?: Record<string, unknown>; };
export const MAX_SKILL_BYTES: number;
export const MAX_SKILL_FILES: 512;
export const SKILLS_EXTENSION_ID: 'io.modelcontextprotocol/skills';
export interface Skill {
	path: string;
	files: Record<string, string | Uint8Array<ArrayBufferLike>>;
}
export interface SkillCatalogOptions {
	directoryRead?: boolean;
}
export interface SkillDirectoryEntry {
	uri: string;
	name: string;
	mimeType: 'inode/directory';
}
export interface SkillEntry {
	uri: string;
	frontmatter: Record<string, unknown>;
	resources: SkillManifestFile[];
}
export interface SkillManifestFile {
	uri: string;
	digest: string;
	size: number;
}
export interface SkillResource {
	uri: string;
	name: string;
	description?: string;
	mimeType: string;
	size: number;
	_meta: { "dev.afd/digest": string; };
}
export type SkillResourceContent = { uri: string; mimeType: string; text: string; } | { uri: string; mimeType: string; blob: string; };
export function createDirectSkillCatalog(skills: readonly Skill[], options?: SkillCatalogOptions): Promise<DirectSkillCatalog>;
export function parseFrontmatter(text: string): Record<string, unknown>;
export function sha256Digest(bytes: Uint8Array): Promise<string>;
export function skillMimeType(path: string): string;
```

## `(not exported)`

Declared by the package and reached from its exports without being exported.

```ts
declare interface CommandInfo {
	name: string;
	title?: string;
	description: string;
	category?: string;
	tags?: string[];
	mutation?: boolean;
	idempotency?: IdempotencySupport;
	destructive?: boolean;
	undoable?: boolean;
	requires?: string[];
	examples?: CommandExample<unknown>[];
	outputBudget?: OutputBudget;
	firstClass?: true;
}
declare interface ContextEnterOutput {
	entered: string;
	previous: string | null;
	persisted?: false;
}
declare interface ContextExitOutput {
	exited: string | null;
	current: string | null;
	persisted?: false;
}
declare interface ContextField<T = unknown> {
	name: string;
	meta: string;
	schema: $ZodType<T, unknown, $ZodTypeInternals<T, unknown>>;
	journal?: boolean;
	required?: boolean;
}
declare interface ContextInfo {
	name: string;
	description?: string;
	triggers?: string[];
	priority?: number;
}
declare interface ContextListOutput {
	contexts: ContextInfo[];
	activeContext: string | null;
}
declare type CreateRequestContext = (req: IncomingMessage, verified: { credentials?: Credentials; }) => Record<string, unknown> | Promise<Record<string, unknown>>;
declare type CredentialsOf = (context: CommandContext) => unknown;
declare interface DescribedContextField {
	name: string;
	meta: string;
	schema: JsonSchema;
	required: boolean;
	journal: boolean;
}
declare interface DirectToolBinding {
	readonly commands: readonly ZodCommandDefinition<ZodType<unknown, unknown, $ZodTypeInternals<unknown, unknown>>, unknown>[];
	routes(name: string): boolean;
	callTool(name: string, input: unknown, context: CommandContext): Promise<unknown>;
	liftMetaArgument(name: string, input: unknown, context: CommandContext, activeContext: string | undefined, outputBudget?: OutputBudgetAsk): { ok: true; input: unknown; context: CommandContext; activeContext: string | undefined; outputBudget?: OutputBudgetAsk; } | { ok: false; error: CommandError; };
	listTools(strategy: ToolStrategy | undefined, activeContext: string | null, allow?: (command: string) => boolean): McpToolDefinition[];
}
declare interface DirectToolHost {
	readonly interface: keyof ExposeOptions;
	readonly contexts: readonly ContextConfig[];
	readonly contextFields: readonly ContextField<unknown>[];
	readonly devMode: boolean;
	readonly commands: readonly ZodCommandDefinition<ZodType<unknown, unknown, $ZodTypeInternals<unknown, unknown>>, unknown>[];
	isExposed(command: Pick<ZodCommandDefinition, 'expose'>): boolean;
	executeCommand(name: string, input: unknown, context?: CommandContext): Promise<CommandResult>;
	executeBatch(request: BatchRequest, context?: CommandContext): Promise<BatchResult>;
	executePipeline(request: PipelineRequest, context?: CommandContext): Promise<PipelineResult>;
	readonly maxBatchSize?: number;
	readonly maxBatchParallelism?: number;
}
declare interface DocsOutput {
	markdown: string;
	commandCount: number;
}
declare type GetDescribedCommands = (context?: CommandContext) => readonly DescribedCommand[];
declare type GroupedToolAction = MetadataFields & { approval?: ApprovalDecision | 'conditional'; outputSchema?: { [Key in keyof JsonSchema]: JsonSchema[Key]; }; "dev.afd/outputBudget"?: OutputBudget; } & { action: string; command: string; description: string; inputSchema: ToolInputSchema; };
declare interface HelpOutput {
	contractVersion: string;
	toolStrategy?: ToolStrategy;
	firstClassTools?: string[];
	contextFields?: DescribedContextField[];
	commands: CommandInfo[];
	total: number;
	filtered: boolean;
	groupedByCategory: Record<string, CommandInfo[]>;
}
declare type IdempotencyBegin = { readonly kind: 'run'; readonly reservation: string; } | { readonly kind: 'answer'; readonly result: CommandResult; readonly storeFailure?: { readonly error: unknown; }; };
declare interface IdempotencyCall {
	readonly command: string;
	readonly key: string;
	readonly digest: string;
	readonly timeoutMs: number | undefined;
}
declare type MaybePromise<T> = T | Promise<T>;
declare type McpToolDefinition = {
	name: string;
	title?: string;
	description: string;
	inputSchema: ToolInputSchema;
	annotations?: CommandToolAnnotations;
	outputSchema?: Record<string, unknown>;
	_meta?: MetadataFields & { approval?: ApprovalDecision | 'conditional'; outputSchema?: { [Key in keyof JsonSchema]: JsonSchema[Key]; }; "dev.afd/outputBudget"?: OutputBudget; } & { actions?: GroupedToolAction[]; };
}
declare type NotificationUriCheck = { readonly ok: true; } | { readonly ok: false; readonly reason: 'invalid-uri' | 'skill-uri-forbidden'; };
declare interface ResolvedIdempotency {
	readonly store: IdempotencyStore;
	readonly ttlMs: number;
	readonly leaseMs: number;
	readonly callersIdentifiedByHook: boolean;
}
declare interface SchemaInfo {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}
declare interface SchemaOutput {
	schemas: SchemaInfo[];
	count: number;
	format: 'json' | 'typescript';
	typescript?: string;
}
declare type ScopeWarning = (message: string) => void;
declare interface ScopedIdempotencyCall {
	readonly scope: string;
	readonly digest: string;
	readonly startedAt: number;
	readonly deadline: number | undefined;
	readonly ttlMs?: number;
}
declare interface StreamLifetimeResult {
	readonly admit: boolean;
	readonly effectiveLifetimeMs: number;
}
declare interface ToolCallResult {
	content: { type: string; text: string; }[];
	structuredContent?: unknown;
	isError: boolean;
}
declare type ToolInputSchema = {
	type: 'object';
	[key: string]: unknown;
}
declare interface ToolSurface {
	listing?: (context: CommandContext) => { commands: DescribedCommand[]; firstClassTools?: string[]; };
	toolStrategy: ToolStrategy;
	firstClassTools?: readonly string[];
	contextFields?: readonly ContextField<unknown>[];
}
```
