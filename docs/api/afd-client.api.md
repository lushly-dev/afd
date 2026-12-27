# @lushly-dev/afd-client API report

<!-- api-report-format: 2 -->

Generated from source by `node scripts/release/api-report.mjs --write`. Do not edit it: `pnpm check` fails on a stale
or hand-edited report, and on an API change that its own release fragments do not bump enough.

## `.`

```ts
export interface BrowserCallOptions {
	timeout?: number;
	signal?: AbortSignal;
	idempotencyKey?: string;
	meta?: Record<string, unknown>;
}
export class BrowserMcpClient {
	constructor(url: string, options?: BrowserMcpClientOptions);
	readonly url: string;
	connect(signal?: AbortSignal): Promise<void>;
	disconnect(): void;
	isConnected(): boolean;
	getTools(): McpTool[];
	getServerContract(): ServerContract | undefined;
	call<T = unknown>(name: string, args?: Record<string, unknown>, options?: BrowserCallOptions): Promise<CommandResult<T>>;
	batch<T = unknown>(commands: BatchCommand[], options?: BatchOptions): Promise<BatchResult<T>>;
	pipe<T = unknown>(stepsOrRequest: PipelineStep[] | PipelineRequest, options?: PipelineOptions): Promise<PipelineResult<T>>;
}
export interface BrowserMcpClientOptions extends Omit<StreamableHttpTransportOptions, 'clientName' | 'clientVersion' | 'tasks'> {
	clientName?: string;
	clientVersion?: string;
	timeout?: number;
}
export interface ClientStatus {
	state: ConnectionState;
	url: string | null;
	serverInfo: { name: string; version: string; } | null;
	capabilities: McpServerCapabilities | null;
	connectedAt: Date | null;
	reconnectAttempts: number;
	pendingRequests: number;
}
export interface ClientStreamOptions extends StreamOptions {
	meta?: Record<string, unknown>;
	confirm?: readonly string[];
}
export interface CommandDefinition {
	name: string;
	description: string;
	parameters: CommandParameter[];
}
export type CommandMiddleware = (commandName: string, input: unknown, context: CommandContext, next: () => Promise<CommandResult>) => Promise<CommandResult>;
export interface CommandParameter {
	name: string;
	type: 'string' | 'number' | 'boolean' | 'object' | 'integer' | 'array' | 'null';
	description: string;
	required?: boolean;
	default?: unknown;
	enum?: unknown[];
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
export type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'error';
export interface DetailedTask extends TaskInfo {
	result?: McpToolCallResult;
	error?: { code: number; message: string; data?: unknown; };
	inputRequests?: Record<string, TaskInputRequest>;
}
export type DirectApprovalHook = (request: DirectApprovalRequest) => boolean | Promise<boolean>;
export interface DirectApprovalRequest {
	command: string;
	input: Record<string, unknown>;
	summary: string;
	expiresAt: string;
	approvalId?: string;
	actor?: Actor;
	reason?: string;
	signal?: AbortSignal;
}
export interface DirectCallContext {
	traceId?: string;
	timeout?: number;
	signal?: AbortSignal;
	actor?: Actor;
	clock?: Clock;
	random?: RandomSource;
	activeContext?: string;
	outputBudget?: OutputBudgetAsk;
	idempotencyKey?: string;
	[key: string]: unknown;
}
export class DirectClient {
	constructor(registry: DirectRegistry, options?: DirectClientOptions);
	call<T = unknown>(name: string, args?: Record<string, unknown>, context?: DirectCallContext | CommandContext): Promise<CommandResult<T> | UnknownToolFailureResult>;
	listCommands(): DirectCommandSummary[];
	listTools(options?: DirectListToolsOptions): McpTool[];
	listCommandNames(): string[];
	hasCommand(name: string): boolean;
	getSource(): string | undefined;
	connectHandoff(handoff: HandoffResult, options?: HandoffConnectionOptions): Promise<HandoffConnection>;
	createReconnectingHandoff(handoff: HandoffResult, options?: ReconnectionOptions): Promise<ReconnectingHandoffConnection>;
	pipe<T = unknown>(request: PipelineRequest | PipelineStep[], context?: DirectCallContext | CommandContext): Promise<PipelineResult<T>>;
}
export interface DirectClientOptions {
	source?: string;
	debug?: boolean;
	validateInputs?: boolean;
	middleware?: CommandMiddleware[];
	allow?: (commandName: string) => boolean;
	actor?: Actor;
	clock?: Clock;
	random?: RandomSource;
	onApprovalNeeded?: DirectApprovalHook;
}
export type DirectCommandSummary = McpToolCommandMeta & { actions?: McpToolAction[]; } & { name: string; title?: string; description: string; confirmPrompt?: string; tags?: string[]; inputSchema?: JsonSchema; };
export interface DirectExecuteOptions {
	activeContext?: string;
	allow?: (command: string) => boolean;
	outputBudget?: OutputBudgetAsk;
}
export interface DirectListToolsOptions {
	strategy?: 'individual' | 'grouped' | 'lazy' | 'hybrid';
	activeContext?: string;
}
export interface DirectRegistry {
	execute<T>(name: string, input?: unknown, context?: CommandContext, options?: DirectExecuteOptions): Promise<CommandResult<T>>;
	listCommandNames(): string[];
	listCommands(): DirectCommandSummary[];
	hasCommand(name: string): boolean;
	listTools?(options?: DirectListToolsOptions & Pick<DirectExecuteOptions, 'allow'>): McpTool[];
	getCommand?(name: string): CommandDefinition | undefined;
}
export class DirectTransport implements Transport {
	constructor(registry: DirectRegistry);
	connect(signal?: AbortSignal): Promise<void>;
	disconnect(): void;
	send(request: McpRequest, callerSignal?: AbortSignal): Promise<McpResponse>;
	isConnected(): boolean;
	onMessage(handler: (response: McpResponse) => void): void;
	onError(handler: (error: Error) => void): void;
	onClose(handler: () => void): void;
}
export type ElicitationHandler = (request: ElicitationRequest) => Promise<ElicitationResponse>;
export interface ElicitationRequest {
	message: string;
	requestedSchema: Record<string, unknown>;
}
export interface ElicitationResponse {
	action: 'accept' | 'decline' | 'cancel';
	content?: Record<string, string | number | boolean | string[]>;
}
export interface EmptyResultState<T = unknown> extends ResultEnvelopeFields<T> {
	readonly status: 'empty';
	readonly data: T | undefined;
	readonly result: CommandResult<T>;
}
export interface ErrorResultState<T = unknown> extends ResultEnvelopeFields<T> {
	readonly status: 'error';
	readonly code: string;
	readonly message: string;
	readonly suggestion?: string;
	readonly retryable: boolean;
	readonly details?: Record<string, unknown>;
	readonly cause?: CommandError | Error | undefined;
	readonly error?: CommandError;
	readonly data?: unknown;
	readonly result: UnknownToolFailureResult | CommandResult<T>;
}
export interface HandoffCommandClient {
	call(name: string, args?: Record<string, unknown>): Promise<CommandResult<unknown>>;
}
export interface HandoffConnection {
	send(data: unknown): void;
	close(): void;
	readonly state: HandoffConnectionState;
	readonly protocol: string;
	readonly endpoint: string;
}
export interface HandoffConnectionOptions {
	onConnect?: (connection: unknown) => void;
	onMessage?: (message: unknown) => void;
	onDisconnect?: (code?: number, reason?: string) => void;
	onError?: (error: Error) => void;
	onStateChange?: (state: HandoffConnectionState) => void;
}
export type HandoffConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'failed';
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
export class HttpStatusError extends Error {
	constructor(status: number, statusText: string, options?: ErrorOptions | undefined);
	readonly status: number;
	readonly statusText: string;
}
export class HttpTransport implements Transport {
	constructor(url: string, headers?: Record<string, string> | undefined);
	readonly url: string;
	connect(signal?: AbortSignal): Promise<void>;
	disconnect(): void;
	send(request: McpRequest, signal?: AbortSignal): Promise<McpResponse>;
	get sessionId(): string | undefined;
	get sessionGeneration(): number;
	get sessionRevision(): number;
	renewSession(signal?: AbortSignal, rejectedRevision?: number): Promise<boolean>;
	isConnected(): boolean;
	onMessage(handler: (response: McpResponse) => void): void;
	onError(_handler: (error: Error) => void): void;
	onClose(handler: () => void): void;
}
export class JsonRpcResponseError extends Error {
	constructor(error: McpError);
	readonly code: number;
	readonly data: unknown;
}
export interface LoadingResultState<T = unknown> {
	readonly status: 'loading';
	readonly previous?: SettledResultState<T>;
}
export const MODERN_PROTOCOL_VERSION: '2026-07-28';
export interface McpAuthProvider {
	token(): Promise<string | undefined>;
	onUnauthorized?(context: McpUnauthorizedContext): Promise<void>;
}
export class McpClient extends McpClientEventEmitter {
	constructor(config: McpClientConfig);
	connect(): Promise<McpInitializeResult>;
	disconnect(): Promise<void>;
	getServerContract(): ServerContract | undefined;
	getStatus(): ClientStatus;
	isConnected(): boolean;
	listTools(): Promise<McpTool[]>;
	getTools(): McpTool[];
	refreshTools(): Promise<McpTool[]>;
	getTask(taskId: string, options?: RequestOptions): Promise<DetailedTask>;
	updateTask(taskId: string, inputResponses: Record<string, unknown>, options?: RequestOptions): Promise<void>;
	cancelTask(taskId: string, options?: RequestOptions): Promise<void>;
	callTool(name: string, args?: Record<string, unknown>, options?: RequestOptions): Promise<McpToolCallResult>;
	call<T = unknown>(name: string, args?: Record<string, unknown>, options?: RequestOptions): Promise<CommandResult<T>>;
	callWithUndo<T = unknown>(name: string, args: Record<string, unknown>, expectedUndo: string): Promise<{ result: CommandResult<T>; undo?: CommandResult; }>;
	batch<T = unknown>(commands: BatchCommand[], options?: BatchOptions): Promise<BatchResult<T>>;
	pipe<T = unknown>(stepsOrRequest: PipelineStep[] | PipelineRequest, options?: PipelineOptions): Promise<PipelineResult<T>>;
	stream<T = unknown>(name: string, args?: Record<string, unknown>, options?: StreamOptions): AsyncGenerator<StreamChunk<T>, void, unknown>;
	stream<T = unknown>(name: string, args?: Record<string, unknown>, options?: ClientStreamOptions): AsyncGenerator<StreamChunk<T>, void, unknown>;
	streamWithCallbacks<T = unknown>(name: string, args: Record<string, unknown> | undefined, callbacks: StreamCallbacks<T>, options?: StreamOptions): Promise<void>;
	streamWithCallbacks<T = unknown>(name: string, args: Record<string, unknown> | undefined, callbacks: StreamCallbacks<T>, options?: ClientStreamOptions): Promise<void>;
	request<T = unknown>(method: string, params?: Record<string, unknown>, options?: RequestOptions): Promise<T>;
}
export interface McpClientConfig {
	url?: string;
	endpoint?: string;
	transport?: McpTransportType;
	protocolMode?: ProtocolMode;
	onElicitation?: ElicitationHandler;
	tasks?: boolean;
	registry?: DirectRegistry;
	clientName?: string;
	clientVersion?: string;
	timeout?: number;
	autoReconnect?: boolean;
	refreshToolsOnConnect?: boolean;
	maxReconnectAttempts?: number;
	reconnectDelay?: number;
	maxReconnectDelay?: number;
	maxStreamEventSize?: number;
	headers?: Record<string, string>;
	authProvider?: McpAuthProvider;
	fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
	debug?: boolean;
}
export interface McpClientEvents {
	stateChange: (state: ConnectionState) => void;
	connected: (result: McpInitializeResult) => void;
	disconnected: (reason?: string) => void;
	reconnecting: (attempt: number, maxAttempts: number) => void;
	error: (error: Error) => void;
	message: (response: McpResponse) => void;
	toolsChanged: (tools: McpTool[]) => void;
}
export interface McpRequest {
	jsonrpc: '2.0';
	id: McpId;
	method: string;
	params?: Record<string, unknown>;
}
export interface McpResponse {
	jsonrpc: '2.0';
	id: McpId;
	result?: unknown;
	error?: McpError;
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
export type McpTransportType = 'sse' | 'streamable-http' | 'http' | 'direct';
export interface McpUnauthorizedContext {
	response: Response;
	serverUrl: URL;
	fetchFn: (url: string | URL, init?: RequestInit) => Promise<Response>;
}
export interface NormalizeResultOptions<T = unknown> {
	isEmpty?: (data: T | undefined, result: CommandResult<T>) => boolean;
	previous?: SettledResultState<T | undefined>;
}
export type NormalizedResultState<T = unknown> = LoadingResultState<T> | SettledResultState<T>;
export class NotConnectedError extends Error {
	constructor();
}
export interface OutputBudgetAsk {
	maxBytes: number;
}
export interface PendingRequest {
	controller: AbortController;
	timeout: NodeJS.Timeout;
	method: string;
}
export type ProtocolHandler = (handoff: HandoffResult, options: HandoffConnectionOptions) => Promise<HandoffConnection>;
export type ProtocolMode = 'auto' | 'legacy' | 'modern';
export interface ReadyResultState<T = unknown> extends ResultEnvelopeFields<T> {
	readonly status: 'ready';
	readonly data: T;
	readonly result: CommandResult<T>;
}
export interface ReconnectingHandoffConnection extends HandoffConnection {
	readonly reconnectAttempt: number;
	readonly isReconnecting: boolean;
	reconnect(): Promise<void>;
}
export interface ReconnectionOptions extends HandoffConnectionOptions {
	reconnectCommand?: string;
	reconnectArgs?: Record<string, unknown>;
	sessionId?: string;
	maxAttempts?: number;
	backoffMs?: number;
	maxBackoffMs?: number;
	onReconnect?: (attempt: number) => void;
	onReconnectFailed?: () => void;
}
export interface RequestOptions {
	timeout?: number;
	signal?: AbortSignal;
	onTaskProgress?: (task: TaskInfo) => void;
	idempotencyKey?: string;
	meta?: Record<string, unknown>;
}
export class RequestTimeoutError extends Error {
	constructor(method: string, timeoutMs: number);
	readonly method: string;
	readonly timeoutMs: number;
}
export type ResultEnvelopeFields<T = unknown> = {
	confidence?: number | undefined;
	reasoning?: string | undefined;
	sources?: Source[] | undefined;
	plan?: PlanStep[] | undefined;
	alternatives?: Alternative<T>[] | undefined;
	warnings?: Warning[] | undefined;
	suggestions?: string[] | undefined;
	metadata?: ResultMetadata | undefined;
	undoCommand?: string | undefined;
	undoArgs?: Record<string, unknown> | undefined;
}
export type ResultStateStatus = 'error' | 'empty' | 'loading' | 'ready';
export const SERVER_DEADLINE_MARGIN_MS: 5000;
export const SESSION_LIMIT_REACHED: 'SESSION_LIMIT_REACHED';
export interface ServerContract {
	readonly version: string;
	readonly profiles: Readonly<Record<string, ServerContractProfile>>;
}
export interface ServerContractProfile {
	readonly version: string;
}
export class SessionLimitError extends Error {
	constructor(message: string, suggestion: string, retryAfterSeconds: number | undefined);
	readonly suggestion: string;
	readonly retryAfterSeconds: number | undefined;
	readonly code: 'SESSION_LIMIT_REACHED';
	readonly retryable: true;
}
export type SettledResultState<T = unknown> = ReadyResultState<T> | EmptyResultState<T> | ErrorResultState<T>;
export class SseTransport implements Transport {
	constructor(sseUrl: string, headers?: Record<string, string> | undefined);
	connect(signal?: AbortSignal): Promise<void>;
	disconnect(): void;
	send(request: McpRequest, signal?: AbortSignal): Promise<McpResponse>;
	get sessionId(): string | undefined;
	get sessionGeneration(): number;
	get sessionRevision(): number;
	renewSession(signal?: AbortSignal, rejectedRevision?: number): Promise<boolean>;
	isConnected(): boolean;
	onMessage(handler: (response: McpResponse) => void): void;
	onError(handler: (error: Error) => void): void;
	onClose(handler: () => void): void;
}
export class StreamableHttpTransport implements Transport {
	constructor(url: string, options: StreamableHttpTransportOptions);
	readonly url: string;
	connect(signal?: AbortSignal): Promise<void>;
	disconnect(): void;
	getServerContract(): ServerContract | undefined;
	get protocolVersion(): string | undefined;
	get protocolEra(): 'modern' | 'legacy' | undefined;
	send(request: McpRequest, signal?: AbortSignal): Promise<McpResponse>;
	isConnected(): boolean;
	onMessage(handler: (response: McpResponse) => void): void;
	onError(handler: (error: Error) => void): void;
	onClose(handler: () => void): void;
}
export interface StreamableHttpTransportOptions {
	headers?: Record<string, string>;
	clientName: string;
	clientVersion: string;
	mode?: StreamableHttpMode;
	onElicitation?: ElicitationHandler;
	tasks?: boolean;
	rawToolsList?: boolean;
	fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
	authProvider?: McpAuthProvider;
}
export interface TaskInfo {
	taskId: string;
	status: TaskStatus;
	statusMessage?: string;
	createdAt: string;
	lastUpdatedAt: string;
	ttlMs: number;
	pollIntervalMs?: number;
}
export interface TaskInputRequest {
	method: string;
	params?: Record<string, unknown>;
}
export type TaskStatus = 'failed' | 'working' | 'input_required' | 'completed' | 'cancelled';
export interface Transport {
	connect(signal?: AbortSignal): Promise<void>;
	disconnect(): void;
	send(request: McpRequest, signal?: AbortSignal): Promise<McpResponse>;
	isConnected(): boolean;
	onMessage(handler: (response: McpResponse) => void): void;
	onError(handler: (error: Error) => void): void;
	onClose(handler: () => void): void;
	readonly sessionId?: string;
	renewSession?(signal?: AbortSignal, rejectedRevision?: number): Promise<boolean>;
	readonly sessionGeneration?: number;
	readonly sessionRevision?: number;
}
export type TransportType = 'websocket' | 'sse' | 'streamable-http' | 'http' | 'direct' | 'stdio';
export interface UnknownToolError {
	error: 'UNKNOWN_TOOL';
	message: string;
	requested_tool: string;
	available_tools: string[];
	suggestions: string[];
	hint: string | null;
}
export interface UnknownToolFailureResult extends CommandResult<UnknownToolError> {
	success: false;
	data: UnknownToolError;
	error: CommandError;
}
export function buildAuthenticatedEndpoint(endpoint: string, credentials?: HandoffCredentials): string;
export const builtinHandlers: ReadonlyMap<string, ProtocolHandler>;
export function clearProtocolHandlers(): void;
export function connectHandoff(handoff: HandoffResult, options?: HandoffConnectionOptions): Promise<HandoffConnection>;
export function createClient(config: McpClientConfig): McpClient;
export function createDirectClient(registry: DirectRegistry, options?: DirectClientOptions): DirectClient;
export function createReconnectingHandoff(client: HandoffCommandClient, handoff: HandoffResult, options?: ReconnectionOptions): Promise<ReconnectingHandoffConnection>;
export function createTransport(type: 'streamable-http' | 'sse' | 'http' | 'websocket', url: string, headers?: Record<string, string>): Transport;
export function getHandoffTTL(handoff: HandoffResult): number | null;
export function getProtocolHandler(protocol: string): ProtocolHandler | undefined;
export function hasProtocolHandler(protocol: string): boolean;
export function isHandoff(value: unknown): value is HandoffResult;
export function isHandoffExpired(handoff: HandoffResult): boolean;
export function isHandoffProtocol(handoff: HandoffResult, protocol: HandoffProtocol): boolean;
export function isUnknownToolError<T>(result: CommandResult<T> | CommandResult<UnknownToolError>): result is UnknownToolFailureResult;
export function listProtocolHandlers(): string[];
export function loadingResultState<T = unknown>(previous?: SettledResultState<T>): LoadingResultState<T>;
export function normalizeResultState<T>(result: CommandResult<T> | UnknownToolFailureResult, options?: { previous?: SettledResultState<T>; isEmpty?: undefined; }): SettledResultState<T>;
export function normalizeResultState<T>(result: CommandResult<T> | UnknownToolFailureResult, options: NormalizeResultOptions<T>): SettledResultState<T | undefined>;
export function normalizeResultState<T>(result: CommandResult<T> | UnknownToolFailureResult | null | undefined, options?: { previous?: SettledResultState<T>; isEmpty?: undefined; }): NormalizedResultState<T>;
export function normalizeResultState<T>(result: CommandResult<T> | UnknownToolFailureResult | null | undefined, options: NormalizeResultOptions<T>): NormalizedResultState<T | undefined>;
export function parseHandoffEndpoint(endpoint: string): { protocol: string; host: string; port: number | null; path: string; secure: boolean; };
export function registerProtocolHandler(protocol: string, handler: ProtocolHandler): void;
export const sseHandler: ProtocolHandler;
export function unregisterProtocolHandler(protocol: string): boolean;
export const websocketHandler: ProtocolHandler;
```

## `./browser`

```ts
export interface BatchCommand {
	id?: string;
	command: string;
	input: unknown;
}
export interface BatchOptions {
	stopOnError?: boolean;
	timeout?: number;
	parallelism?: number;
	atomic?: boolean;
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
export interface BrowserCallOptions {
	timeout?: number;
	signal?: AbortSignal;
	idempotencyKey?: string;
	meta?: Record<string, unknown>;
}
export class BrowserMcpClient {
	constructor(url: string, options?: BrowserMcpClientOptions);
	readonly url: string;
	connect(signal?: AbortSignal): Promise<void>;
	disconnect(): void;
	isConnected(): boolean;
	getTools(): McpTool[];
	getServerContract(): ServerContract | undefined;
	call<T = unknown>(name: string, args?: Record<string, unknown>, options?: BrowserCallOptions): Promise<CommandResult<T>>;
	batch<T = unknown>(commands: BatchCommand[], options?: BatchOptions): Promise<BatchResult<T>>;
	pipe<T = unknown>(stepsOrRequest: PipelineStep[] | PipelineRequest, options?: PipelineOptions): Promise<PipelineResult<T>>;
}
export interface BrowserMcpClientOptions extends Omit<StreamableHttpTransportOptions, 'clientName' | 'clientVersion' | 'tasks'> {
	clientName?: string;
	clientVersion?: string;
	timeout?: number;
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
export type ElicitationHandler = (request: ElicitationRequest) => Promise<ElicitationResponse>;
export interface ElicitationRequest {
	message: string;
	requestedSchema: Record<string, unknown>;
}
export interface ElicitationResponse {
	action: 'accept' | 'decline' | 'cancel';
	content?: Record<string, string | number | boolean | string[]>;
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
export interface PipelineStep {
	command: string;
	input?: Record<string, unknown>;
	as?: string;
	when?: PipelineCondition;
	stream?: boolean;
}
export interface ServerContract {
	readonly version: string;
	readonly profiles: Readonly<Record<string, ServerContractProfile>>;
}
```

## `./direct`

```ts
export interface CommandDefinition {
	name: string;
	description: string;
	parameters: CommandParameter[];
}
export interface CommandParameter {
	name: string;
	type: 'string' | 'number' | 'boolean' | 'object' | 'integer' | 'array' | 'null';
	description: string;
	required?: boolean;
	default?: unknown;
	enum?: unknown[];
}
export type DirectApprovalHook = (request: DirectApprovalRequest) => boolean | Promise<boolean>;
export interface DirectApprovalRequest {
	command: string;
	input: Record<string, unknown>;
	summary: string;
	expiresAt: string;
	approvalId?: string;
	actor?: Actor;
	reason?: string;
	signal?: AbortSignal;
}
export interface DirectCallContext {
	traceId?: string;
	timeout?: number;
	signal?: AbortSignal;
	actor?: Actor;
	clock?: Clock;
	random?: RandomSource;
	activeContext?: string;
	outputBudget?: OutputBudgetAsk;
	idempotencyKey?: string;
	[key: string]: unknown;
}
export class DirectClient {
	constructor(registry: DirectRegistry, options?: DirectClientOptions);
	call<T = unknown>(name: string, args?: Record<string, unknown>, context?: DirectCallContext | CommandContext): Promise<CommandResult<T> | UnknownToolFailureResult>;
	listCommands(): DirectCommandSummary[];
	listTools(options?: DirectListToolsOptions): McpTool[];
	listCommandNames(): string[];
	hasCommand(name: string): boolean;
	getSource(): string | undefined;
	connectHandoff(handoff: HandoffResult, options?: HandoffConnectionOptions): Promise<HandoffConnection>;
	createReconnectingHandoff(handoff: HandoffResult, options?: ReconnectionOptions): Promise<ReconnectingHandoffConnection>;
	pipe<T = unknown>(request: PipelineRequest | PipelineStep[], context?: DirectCallContext | CommandContext): Promise<PipelineResult<T>>;
}
export interface DirectClientOptions {
	source?: string;
	debug?: boolean;
	validateInputs?: boolean;
	middleware?: CommandMiddleware[];
	allow?: (commandName: string) => boolean;
	actor?: Actor;
	clock?: Clock;
	random?: RandomSource;
	onApprovalNeeded?: DirectApprovalHook;
}
export type DirectCommandSummary = McpToolCommandMeta & { actions?: McpToolAction[]; } & { name: string; title?: string; description: string; confirmPrompt?: string; tags?: string[]; inputSchema?: JsonSchema; };
export interface DirectExecuteOptions {
	activeContext?: string;
	allow?: (command: string) => boolean;
	outputBudget?: OutputBudgetAsk;
}
export interface DirectListToolsOptions {
	strategy?: 'individual' | 'grouped' | 'lazy' | 'hybrid';
	activeContext?: string;
}
export interface DirectRegistry {
	execute<T>(name: string, input?: unknown, context?: CommandContext, options?: DirectExecuteOptions): Promise<CommandResult<T>>;
	listCommandNames(): string[];
	listCommands(): DirectCommandSummary[];
	hasCommand(name: string): boolean;
	listTools?(options?: DirectListToolsOptions & Pick<DirectExecuteOptions, 'allow'>): McpTool[];
	getCommand?(name: string): CommandDefinition | undefined;
}
export class DirectTransport implements Transport {
	constructor(registry: DirectRegistry);
	connect(signal?: AbortSignal): Promise<void>;
	disconnect(): void;
	send(request: McpRequest, callerSignal?: AbortSignal): Promise<McpResponse>;
	isConnected(): boolean;
	onMessage(handler: (response: McpResponse) => void): void;
	onError(handler: (error: Error) => void): void;
	onClose(handler: () => void): void;
}
export interface EmptyResultState<T = unknown> extends ResultEnvelopeFields<T> {
	readonly status: 'empty';
	readonly data: T | undefined;
	readonly result: CommandResult<T>;
}
export interface ErrorResultState<T = unknown> extends ResultEnvelopeFields<T> {
	readonly status: 'error';
	readonly code: string;
	readonly message: string;
	readonly suggestion?: string;
	readonly retryable: boolean;
	readonly details?: Record<string, unknown>;
	readonly cause?: CommandError | Error | undefined;
	readonly error?: CommandError;
	readonly data?: unknown;
	readonly result: UnknownToolFailureResult | CommandResult<T>;
}
export interface LoadingResultState<T = unknown> {
	readonly status: 'loading';
	readonly previous?: SettledResultState<T>;
}
export interface NormalizeResultOptions<T = unknown> {
	isEmpty?: (data: T | undefined, result: CommandResult<T>) => boolean;
	previous?: SettledResultState<T | undefined>;
}
export type NormalizedResultState<T = unknown> = LoadingResultState<T> | SettledResultState<T>;
export interface OutputBudgetAsk {
	maxBytes: number;
}
export interface ReadyResultState<T = unknown> extends ResultEnvelopeFields<T> {
	readonly status: 'ready';
	readonly data: T;
	readonly result: CommandResult<T>;
}
export type ResultEnvelopeFields<T = unknown> = {
	confidence?: number | undefined;
	reasoning?: string | undefined;
	sources?: Source[] | undefined;
	plan?: PlanStep[] | undefined;
	alternatives?: Alternative<T>[] | undefined;
	warnings?: Warning[] | undefined;
	suggestions?: string[] | undefined;
	metadata?: ResultMetadata | undefined;
	undoCommand?: string | undefined;
	undoArgs?: Record<string, unknown> | undefined;
}
export type ResultStateStatus = 'error' | 'empty' | 'loading' | 'ready';
export type SettledResultState<T = unknown> = ReadyResultState<T> | EmptyResultState<T> | ErrorResultState<T>;
export interface UnknownToolError {
	error: 'UNKNOWN_TOOL';
	message: string;
	requested_tool: string;
	available_tools: string[];
	suggestions: string[];
	hint: string | null;
}
export interface UnknownToolFailureResult extends CommandResult<UnknownToolError> {
	success: false;
	data: UnknownToolError;
	error: CommandError;
}
export function createDirectClient(registry: DirectRegistry, options?: DirectClientOptions): DirectClient;
export function isUnknownToolError<T>(result: CommandResult<T> | CommandResult<UnknownToolError>): result is UnknownToolFailureResult;
export function loadingResultState<T = unknown>(previous?: SettledResultState<T>): LoadingResultState<T>;
export function normalizeResultState<T>(result: CommandResult<T> | UnknownToolFailureResult, options?: { previous?: SettledResultState<T>; isEmpty?: undefined; }): SettledResultState<T>;
export function normalizeResultState<T>(result: CommandResult<T> | UnknownToolFailureResult, options: NormalizeResultOptions<T>): SettledResultState<T | undefined>;
export function normalizeResultState<T>(result: CommandResult<T> | UnknownToolFailureResult | null | undefined, options?: { previous?: SettledResultState<T>; isEmpty?: undefined; }): NormalizedResultState<T>;
export function normalizeResultState<T>(result: CommandResult<T> | UnknownToolFailureResult | null | undefined, options: NormalizeResultOptions<T>): NormalizedResultState<T | undefined>;
```

## `./internal/call-result`

```ts
export function callResult<T>(result: McpToolCallResult): CommandResult<T>;
```

## `./streamable-http`

```ts
export type ElicitationHandler = (request: ElicitationRequest) => Promise<ElicitationResponse>;
export interface ElicitationRequest {
	message: string;
	requestedSchema: Record<string, unknown>;
}
export interface ElicitationResponse {
	action: 'accept' | 'decline' | 'cancel';
	content?: Record<string, string | number | boolean | string[]>;
}
export const MODERN_PROTOCOL_VERSION: '2026-07-28';
export interface McpAuthProvider {
	token(): Promise<string | undefined>;
	onUnauthorized?(context: McpUnauthorizedContext): Promise<void>;
}
export interface McpInitializeResult {
	protocolVersion: string;
	capabilities: McpServerCapabilities;
	serverInfo: { name: string; version: string; };
	_meta?: Record<string, unknown>;
}
export interface McpRequest {
	jsonrpc: '2.0';
	id: McpId;
	method: string;
	params?: Record<string, unknown>;
}
export interface McpResponse {
	jsonrpc: '2.0';
	id: McpId;
	result?: unknown;
	error?: McpError;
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
export interface McpUnauthorizedContext {
	response: Response;
	serverUrl: URL;
	fetchFn: (url: string | URL, init?: RequestInit) => Promise<Response>;
}
export interface ServerContract {
	readonly version: string;
	readonly profiles: Readonly<Record<string, ServerContractProfile>>;
}
export interface ServerContractProfile {
	readonly version: string;
}
export type StreamableHttpMode = 'auto' | 'legacy' | 'modern';
export class StreamableHttpTransport implements Transport {
	constructor(url: string, options: StreamableHttpTransportOptions);
	readonly url: string;
	connect(signal?: AbortSignal): Promise<void>;
	disconnect(): void;
	getServerContract(): ServerContract | undefined;
	get protocolVersion(): string | undefined;
	get protocolEra(): 'modern' | 'legacy' | undefined;
	send(request: McpRequest, signal?: AbortSignal): Promise<McpResponse>;
	isConnected(): boolean;
	onMessage(handler: (response: McpResponse) => void): void;
	onError(handler: (error: Error) => void): void;
	onClose(handler: () => void): void;
}
export interface StreamableHttpTransportOptions {
	headers?: Record<string, string>;
	clientName: string;
	clientVersion: string;
	mode?: StreamableHttpMode;
	onElicitation?: ElicitationHandler;
	tasks?: boolean;
	rawToolsList?: boolean;
	fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
	authProvider?: McpAuthProvider;
}
export interface Transport {
	connect(signal?: AbortSignal): Promise<void>;
	disconnect(): void;
	send(request: McpRequest, signal?: AbortSignal): Promise<McpResponse>;
	isConnected(): boolean;
	onMessage(handler: (response: McpResponse) => void): void;
	onError(handler: (error: Error) => void): void;
	onClose(handler: () => void): void;
	readonly sessionId?: string;
	renewSession?(signal?: AbortSignal, rejectedRevision?: number): Promise<boolean>;
	readonly sessionGeneration?: number;
	readonly sessionRevision?: number;
}
```

## `(not exported)`

Declared by the package and reached from its exports without being exported.

```ts
declare class McpClientEventEmitter {
	constructor();
	on<K extends keyof McpClientEvents>(event: K, handler: McpClientEvents[K]): () => void;
	protected emit<K extends keyof McpClientEvents>(event: K, ...args: Parameters<McpClientEvents[K]>): void;
}
```
