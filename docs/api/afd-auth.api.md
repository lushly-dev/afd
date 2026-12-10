# @lushly-dev/afd-auth API report

<!-- api-report-format: 2 -->

Generated from source by `node scripts/release/api-report.mjs --write`. Do not edit it: `pnpm check` fails on a stale
or hand-edited report, and on an API change that its own release fragments do not bump enough.

## `.`

```ts
export const AUTH_COMMAND_NAMES: readonly ['auth-sign-in', 'auth-sign-out', 'auth-session-get'];
export interface AuthAdapter {
	signIn(options: SignInOptions): Promise<SignInOutcome | void>;
	signOut(): Promise<void>;
	getSession(): AuthSessionState;
	onAuthStateChange(callback: (state: AuthSessionState) => void): { unsubscribe: () => void; };
	refresh?(): Promise<void>;
	sessions?: SessionManagement;
	passkeys?: PasskeyManagement;
	organization?: OrganizationAccess;
}
export class AuthAdapterError extends Error {
	constructor(error: { code: AuthErrorCode; message: string; suggestion: string; });
	readonly code: AuthErrorCode;
	readonly suggestion: string;
	readonly retryable: boolean;
	static invalidCredentials(): AuthAdapterError;
	static tokenExpired(): AuthAdapterError;
	static providerError(provider: string, details?: string): AuthAdapterError;
	static networkError(): AuthAdapterError;
	static refreshFailed(): AuthAdapterError;
}
export type AuthErrorCode = 'INVALID_CREDENTIALS' | 'TOKEN_EXPIRED' | 'PROVIDER_ERROR' | 'NETWORK_ERROR' | 'REFRESH_FAILED' | 'PASSKEY_CANCELLED' | 'PASSKEY_UNSUPPORTED';
export interface AuthMiddlewareOptions {
	exclude?: string[];
	isVerifiedCredentials?: (credentials: unknown, now: number) => boolean;
	clock?: Clock;
}
export type AuthSessionState = { status: 'unauthenticated'; session: null; user: null; } | { status: 'loading'; session: null; user: null; } | { status: 'authenticated'; session: Session; user: User; };
export type AuthenticatedSessionState = {
	status: 'authenticated';
	session: Session;
	user: User;
}
export class BetterAuthAdapter implements AuthAdapter {
	constructor(options: BetterAuthAdapterOptions);
	readonly sessions: SessionManagement;
	readonly passkeys: PasskeyManagement;
	readonly organization: OrganizationAccess;
	signIn(options: SignInOptions): Promise<SignInOutcome>;
	signOut(): Promise<void>;
	refresh(): Promise<void>;
	getSession(): AuthSessionState;
	onAuthStateChange(callback: (state: AuthSessionState) => void): { unsubscribe: () => void; };
	dispose(): void;
}
export interface BetterAuthAdapterOptions {
	client: BetterAuthClient;
	initial?: AuthSessionState;
	onListenerError?: ListenerErrorHandler;
}
export class BetterAuthSessionAdapter implements AuthAdapter {
	constructor(options: BetterAuthAdapterOptions);
	protected readonly client: BetterAuthClient;
	protected currentState: AuthSessionState;
	protected onSessionIdentityChanged(): void;
	signIn(options: SignInOptions): Promise<SignInOutcome>;
	signOut(): Promise<void>;
	refresh(): Promise<void>;
	getSession(): AuthSessionState;
	onAuthStateChange(callback: (state: AuthSessionState) => void): { unsubscribe: () => void; };
	dispose(): void;
}
export interface CredentialsSignInOptions {
	method: 'credentials';
	email: string;
	password?: string;
}
export const LOADING: AuthSessionState;
export type ListenerErrorHandler = (error: unknown) => void;
export class MockAuthAdapter implements AuthAdapter {
	constructor(options?: MockAuthAdapterOptions);
	readonly clock: Clock;
	readonly sessions?: SessionManagement;
	readonly passkeys?: PasskeyManagement;
	readonly organization?: OrganizationAccess;
	_passkeyUser?: () => User;
	signIn(options: SignInOptions): Promise<SignInOutcome>;
	refresh(): Promise<void>;
	signOut(): Promise<void>;
	getSession(): AuthSessionState;
	onAuthStateChange(callback: (state: AuthSessionState) => void): { unsubscribe: () => void; };
	_reset(): void;
	_setUser(user: User, session?: Partial<Session>): void;
	_setLoading(): void;
	_triggerError(code: Exclude<AuthErrorCode, 'PASSKEY_CANCELLED' | 'PASSKEY_UNSUPPORTED'>): AuthAdapterError;
	_getListenerCount(): number;
}
export interface MockAuthAdapterOptions {
	delay?: number;
	onListenerError?: ListenerErrorHandler;
	clock?: Clock;
}
export interface OAuthSignInOptions {
	method: 'oauth';
	provider: Provider;
	scopes?: string[];
	redirectTo?: string;
}
export interface OrganizationAccess {
	membership(organizationId: string): Promise<{ role: string; } | null>;
	listMembers(organizationId: string, options?: { limit?: number; offset?: number; }): Promise<OrganizationMember[]>;
	invite(organizationId: string, invitation: { email: string; role: string; }): Promise<OrganizationInvitation>;
	listInvitations(organizationId: string): Promise<OrganizationInvitation[]>;
	cancelInvitation(organizationId: string, invitationId: string): Promise<void>;
	removeMember(organizationId: string, memberId: string): Promise<void>;
	setRole(organizationId: string, memberId: string, role: string): Promise<void>;
	leave(organizationId: string): Promise<void>;
	listOwnInvitations(): Promise<OrganizationInvitation[]>;
	acceptInvitation(invitationId: string): Promise<void>;
	rejectInvitation(invitationId: string): Promise<void>;
}
export interface OrganizationInvitation {
	id: string;
	organizationId: string;
	email: string;
	role: string;
	status: 'pending' | 'accepted' | 'rejected' | 'canceled';
	expiresAt: Date;
}
export interface OrganizationMember {
	id: string;
	userId: string;
	role: string;
	createdAt: Date;
	user: { id: string; email: string; name?: string; image?: string; };
}
export interface PasskeyManagement {
	listPasskeys(): Promise<PasskeyRow[]>;
	addPasskey(options?: { name?: string; }): Promise<PasskeyRow>;
	renamePasskey(id: string, name: string): Promise<void>;
	removePasskey(id: string): Promise<void>;
}
export interface PasskeyRow {
	id: string;
	name?: string;
	createdAt: Date;
	deviceType?: 'singleDevice' | 'multiDevice';
	backedUp?: boolean;
}
export interface PasskeySignInOptions {
	method: 'passkey';
	autoFill?: boolean;
}
export type Provider = 'github' | 'google' | 'email' | (string & {});
export interface Session {
	id: string;
	expiresAt?: Date;
}
export interface SessionManagement {
	listSessions(): Promise<SessionRow[]>;
	revokeSession(target: string | 'others' | 'all'): Promise<void>;
}
export interface SessionRow {
	handle: string;
	current: boolean;
	createdAt: Date;
	updatedAt: Date;
	expiresAt?: Date;
	device?: string;
}
export class SessionSync {
	constructor(options?: SessionSyncOptions);
	notifySessionChanged(message: SessionSyncMessage): void;
	onSessionChanged(callback: (message: SessionSyncMessage) => void): { unsubscribe: () => void; };
	acquireRefreshLock(): boolean;
	acquireRefreshLockAsync(): Promise<boolean>;
	releaseRefreshLock(): void;
	dispose(): void;
}
export type SessionSyncMessage = { type: 'signed-in'; userId?: string; } | { type: 'signed-out'; } | { type: 'session-refreshed'; } | { type: 'profile-updated'; userId?: string; } | { type: 'visibility-refresh'; };
export type SessionSyncMessageType = 'signed-in' | 'signed-out' | 'session-refreshed' | 'profile-updated' | 'visibility-refresh';
export interface SessionSyncOptions {
	channelName?: string;
	storageKey?: string;
	lockKey?: string;
	lockTimeoutMs?: number;
	lockCheckDelayMs?: number;
	debounceMs?: number;
	visibilityRefreshMs?: number;
}
export type SignInOptions = CredentialsSignInOptions | OAuthSignInOptions | PasskeySignInOptions;
export type SignInOutcome = { kind: 'signed-in'; } | { kind: 'redirect'; url?: string; } | { kind: 'pending'; };
export const UNAUTHENTICATED: AuthSessionState;
export interface User {
	id: string;
	email: string;
	name?: string;
	image?: string;
}
export function createAuthMiddleware(adapter: AuthAdapter, options?: AuthMiddlewareOptions): CommandMiddleware;
export function passkeyCancelled(): AuthAdapterError;
export function passkeyUnsupported(): AuthAdapterError;
```

## `./commands`

```ts
export interface AuthCommandsOptions {
	signInTimeoutMs?: number;
}
export function createAuthCommands(adapter: AuthAdapter, options?: AuthCommandsOptions): ZodCommandDefinition[];
export function createAuthMutationCommands(adapter: AuthAdapter, options?: AuthCommandsOptions): ZodCommandDefinition[];
export function createAuthSessionGetCommand(adapter: AuthAdapter): ZodCommandDefinition;
```

## `./mock-capabilities`

```ts
export type MockAuthAdapterWithCapabilities = MockAuthAdapter & { readonly sessions: SessionManagement; readonly passkeys: PasskeyManagement; readonly organization: OrganizationAccess; _setPasskeyCeremony(outcome: MockPasskeyCeremony): void; };
export interface MockCapabilitiesOptions {
	roles?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}
export type MockPasskeyCeremony = 'complete' | 'cancel' | 'unsupported';
export type MockRoles = { readonly [x: string]: Readonly<Record<string, string>>; };
export function withMockCapabilities(mock: MockAuthAdapter, options?: MockCapabilitiesOptions): MockAuthAdapterWithCapabilities;
```

## `./react`

```ts
export interface AuthHooks {
	useAuth: () => AuthAdapter;
	useSession: () => AuthSessionState;
	useUser: () => User | null;
}
export interface ConvexAuthAdapterOptions {
	useAuthActions: () => ConvexAuthActions;
	signOut?: never;
	signInWithPassword?: never;
	oauth?: never;
	useConvexAuth: () => { isAuthenticated: boolean; isLoading: boolean; };
	meQuery: () => User | null | undefined;
	passwordProviderId?: string;
	onListenerError?: ListenerErrorHandler;
}
export interface ConvexAuthV2AdapterOptions extends ConvexV2SignIns {
	useAuthActions?: never;
	signOut: () => Promise<void>;
	signInWithPassword?: ConvexPasswordSignIn;
	oauth?: Readonly<Record<string, ConvexOauthSignIn>>;
	useConvexAuth: () => { isAuthenticated: boolean; isLoading: boolean; };
	meQuery: () => User | null | undefined;
	onListenerError?: ListenerErrorHandler;
}
export type ConvexOauthSignIn = (options?: { redirectTo?: string; }) => Promise<ConvexOauthStartResult>;
export type ConvexOauthStartResult = { status: 'redirect'; redirect: URL; } | { status: 'error'; userError: { error: string; cause?: unknown; }; };
export type ConvexPasswordSignIn = (credentials: { email: string; password: string; }) => Promise<ConvexPasswordSignInResult>;
export type ConvexPasswordSignInResult = { status: 'complete'; } | { status: 'error'; userError: { error: string; retryAfterMs?: number; cause?: unknown; }; };
export function createAuthHooks(adapter: AuthAdapter): AuthHooks;
export function useConvexAuthAdapter(options: ConvexAuthAdapterOptions | ConvexAuthV2AdapterOptions): AuthAdapter;
```

## `./testing`

```ts
export interface ListenTestHttpServerOptions {
	port: number;
	host?: string;
	handler: RequestListener;
	tls?: { cert: Buffer | string; key: Buffer | string; };
}
export interface ListeningTestServer {
	readonly server: HttpServer<typeof IncomingMessage, typeof ServerResponse> | HttpsServer<typeof IncomingMessage, typeof ServerResponse>;
	close(): Promise<void>;
}
export interface ManagedTestHost<TPayload extends object = Record<string, unknown>> {
	readonly port: number;
	readonly scratch: string;
	readonly databasePath: string;
	readonly ready: { ready: true; } & TPayload;
	restart(timeoutMs?: number): Promise<{ ready: true; } & TPayload>;
	close(): Promise<void>;
}
export interface ManagedTestHostContext {
	readonly port: number;
	readonly scratch: string;
	readonly databasePath: string;
}
export interface RunTestHostChildOptions<TConfig, TPayload extends object = Record<string, unknown>> {
	envVar: string;
	start(config: TConfig): Promise<{ payload: TPayload; close(): Promise<void> | void; }>;
	includeErrorMessage?: boolean;
	runtime?: TestHostChildRuntime;
}
export interface StartManagedTestHostOptions<TConfig> {
	scratchPrefix: string;
	databaseFilename?: string;
	host?: string;
	entryPath: string;
	envVar: string;
	timeoutMs: number;
	signal?: AbortSignal;
	cwd?: string;
	execArgv?: string[];
	env?: NodeJS.ProcessEnv;
	errorPrefix?: string;
	graceMs?: number;
	prepare(context: ManagedTestHostContext): Promise<TConfig> | TConfig;
	onClose?: () => Promise<void> | void;
}
export interface StartTestHostChildOptions {
	entryPath: string;
	envVar: string;
	config: unknown;
	timeoutMs: number;
	signal?: AbortSignal;
	cwd?: string;
	execArgv?: string[];
	env?: NodeJS.ProcessEnv;
	errorPrefix?: string;
	graceMs?: number;
}
export interface TestHostChildRuntime {
	env: NodeJS.ProcessEnv;
	send(message: TestHostReadyMessage): void;
	onSignal(signal: 'SIGTERM' | 'SIGINT', listener: () => void): void;
	exit(code: number): void;
	setExitCode(code: number): void;
}
export type TestHostReadyMessage<TPayload extends object = Record<string, unknown>> = ({ ready: true; } & TPayload) | { ready: false; message?: string; };
export function allocateLoopbackPort(host?: string): Promise<number>;
export function listenTestHttpServer(options: ListenTestHttpServerOptions): Promise<ListeningTestServer>;
export function openTestSqliteDatabase(databasePath: string): DatabaseSync;
export function runTestHostChild<TConfig, TPayload extends object = Record<string, unknown>>(options: RunTestHostChildOptions<TConfig, TPayload>): Promise<void>;
export function startManagedTestHost<TConfig, TPayload extends object = Record<string, unknown>>(options: StartManagedTestHostOptions<TConfig>): Promise<ManagedTestHost<TPayload>>;
export function startTestHostChild<TPayload extends object = Record<string, unknown>>(options: StartTestHostChildOptions): Promise<{ child: ChildProcess; ready: { ready: true; } & TPayload; }>;
export function stopTestHostChild(child: ChildProcess, graceMs?: number): Promise<void>;
```

## `(not exported)`

Declared by the package and reached from its exports without being exported.

```ts
declare type Answer<T = unknown> = Promise<BetterAuthMethodResponse<T>>;
declare interface BetterAuthClient {
	signIn: { social(input: { provider: string; callbackURL?: string; scopes?: string[]; }): Answer<unknown>; email(input: { email: string; password: string; }): Answer<unknown>; passkey?(input?: { autoFill?: boolean; }): Answer<unknown>; };
	signOut(): Answer<unknown>;
	useSession: BetterAuthSessionStore | (() => BetterAuthSessionStore);
	listSessions?(): Answer<BetterAuthSessionRow[]>;
	revokeSession?(input: { token: string; }): Answer<unknown>;
	revokeOtherSessions?(): Answer<unknown>;
	revokeSessions?(): Answer<unknown>;
	passkey?: BetterAuthPasskeyClient;
	organization?: BetterAuthOrganizationClient;
}
declare interface BetterAuthErrorResponse {
	message?: string;
	status?: number;
	statusText?: string;
	code?: string;
}
declare interface BetterAuthInvitation {
	id: string;
	organizationId: string;
	email: string;
	role: string;
	status: string;
	expiresAt: WireDate;
}
declare interface BetterAuthMember {
	id: string;
	userId: string;
	role: string;
	createdAt: WireDate;
	user: { id: string; email: string; name?: string | null; image?: string | null; };
}
declare type BetterAuthMethodResponse<T = unknown> = BetterAuthMethodResult<T> | undefined;
declare interface BetterAuthMethodResult<T = unknown> {
	data?: T | null;
	error?: BetterAuthErrorResponse | null;
}
declare interface BetterAuthOrganizationClient {
	getActiveMemberRole(input: { query: { organizationId: string; }; }): Answer<{ role: string; }>;
	listMembers(input: { query: { organizationId: string; limit?: number; offset?: number; }; }): Answer<{ members: BetterAuthMember[]; total?: number; }>;
	inviteMember(input: { organizationId: string; email: string; role: BetterAuthRole; }): Answer<BetterAuthInvitation>;
	listInvitations(input: { query: { organizationId: string; }; }): Answer<BetterAuthInvitation[]>;
	cancelInvitation(input: { invitationId: string; }): Answer<unknown>;
	removeMember(input: { organizationId: string; memberIdOrEmail: string; }): Answer<unknown>;
	updateMemberRole(input: { organizationId: string; memberId: string; role: BetterAuthRole; }): Answer<unknown>;
	leave(input: { organizationId: string; }): Answer<unknown>;
	listUserInvitations(): Answer<BetterAuthInvitation[]>;
	acceptInvitation(input: { invitationId: string; }): Answer<unknown>;
	rejectInvitation(input: { invitationId: string; }): Answer<unknown>;
}
declare interface BetterAuthPasskey {
	id: string;
	name?: string | null;
	createdAt: WireDate;
	deviceType?: string | null;
	backedUp?: boolean | null;
}
declare interface BetterAuthPasskeyClient {
	addPasskey(input?: { name?: string; }): Answer<BetterAuthPasskey>;
	listUserPasskeys(): Answer<BetterAuthPasskey[]>;
	updatePasskey(input: { id: string; name: string; }): Answer<unknown>;
	deletePasskey(input: { id: string; }): Answer<unknown>;
}
declare type BetterAuthRole = 'owner' | 'admin' | 'member';
declare interface BetterAuthSessionData {
	session: { id: string; expiresAt: WireDate; };
	user: { id: string; email: string; name?: string; image?: string | null; };
}
declare interface BetterAuthSessionRow {
	id: string;
	token: string;
	userAgent?: string | null;
	createdAt: WireDate;
	updatedAt: WireDate;
	expiresAt?: WireDate | null;
}
declare interface BetterAuthSessionStore {
	subscribe: (callback: (value: BetterAuthSessionValue) => void) => () => void;
	get: () => BetterAuthSessionValue;
}
declare interface BetterAuthSessionValue {
	data: BetterAuthSessionData | null;
	isPending: boolean;
	error?: unknown;
	isRefetching?: boolean;
	refetch?: () => Promise<unknown>;
}
declare interface ConvexAuthActions {
	signIn: (provider: string, params?: Record<string, string>) => Promise<unknown>;
	signOut: () => Promise<void>;
}
declare interface ConvexV2SignIns {
	signInWithPassword?: ConvexPasswordSignIn;
	oauth?: Readonly<Record<string, ConvexOauthSignIn>>;
}
declare type WireDate = string | Date;
```
