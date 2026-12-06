# @lushly-dev/afd-cli API report

<!-- api-report-format: 2 -->

Generated from source by `node scripts/release/api-report.mjs --write`. Do not edit it: `pnpm check` fails on a stale
or hand-edited report, and on an API change that its own release fragments do not bump enough.

## `.`

```ts
export const CLI_VERSION: string;
export interface CreateCliOptions {
	throwOnUsageError?: boolean;
}
export const EXIT_CODES: {
	readonly success: 0;
	readonly failure: 1;
	readonly usage: 2;
	readonly notConnected: 3;
	readonly outcomeUnknown: 4;
}
export const OAUTH_CLIENT_ID_ENV: 'AFD_OAUTH_CLIENT_ID';
export const OAUTH_CLIENT_SECRET_ENV: 'AFD_OAUTH_CLIENT_SECRET';
export const OAUTH_ISSUER_ENV: 'AFD_OAUTH_ISSUER';
export class OAuthFlowError extends Error {
	constructor(code: string, message: string, suggestion: string, oauthErrorCode?: string | undefined);
	readonly code: string;
	readonly suggestion: string;
	readonly oauthErrorCode?: string;
}
export type OutputFormat = 'json' | 'text' | 'table';
export interface OutputOptions {
	format?: OutputFormat;
	verbose?: boolean;
	color?: boolean;
}
export interface StoredConfig {
	serverUrl?: string;
	transport?: CliTransport;
	autoReconnect?: boolean;
	timeout?: number;
	format?: 'json' | 'text' | 'table';
	debug?: boolean;
}
export interface StoredOAuthToken {
	resource: string;
	issuer: string;
	tokenEndpoint: string;
	clientId: string;
	clientAuthMethod: TokenAuthMethod;
	accessToken: string;
	refreshToken?: string;
	expiresAt?: number;
	scope?: string;
	updatedAt: string;
}
export interface StoredOAuthTokenSummary {
	resource: string;
	issuer: string;
	clientId: string;
	clientAuthMethod: TokenAuthMethod;
	scope?: string;
	expiresAt?: number;
	hasRefreshToken: boolean;
	updatedAt: string;
}
export class TokenStoreError extends Error {
	constructor(message: string, suggestion: string);
	readonly suggestion: string;
}
export function assertWindowsPrivateAcl(path: string, label?: string): void;
export function clearConfig(): void;
export function clearStoredTokens(storePath?: string): number;
export function createCli(args?: readonly string[], options?: CreateCliOptions): Command;
export function defaultFormat(): 'json' | 'text';
export function deleteConfig(key: keyof StoredConfig): void;
export function deleteStoredToken(serverUrl: string, storePath?: string): boolean;
export function discoverOAuthMetadata(serverUrl: string, options?: OAuthDiscoveryOptions): Promise<DiscoveredOAuthMetadata>;
export function getConfig(): StoredConfig;
export function getConfigPath(): string;
export function getStoredToken(serverUrl: string, storePath?: string): StoredOAuthToken | undefined;
export function getTokenStorePath(configPath?: string): string;
export function hasAuthorizationHeader(headers: Readonly<Record<string, string>>): boolean;
export function listStoredTokens(storePath?: string): StoredOAuthTokenSummary[];
export function loginWithOAuth(options: OAuthLoginOptions): Promise<OAuthLoginResult>;
export function printError(message: string, error?: Error): void;
export function printResult<T>(result: CommandResult<T>, options?: OutputOptions): void;
export function printStatus(status: { connected: boolean; url?: string | null; serverName?: string; serverVersion?: string; }): void;
export function printSuccess(message: string): void;
export function printTools(tools: McpTool[], options?: OutputOptions): void;
export function redactHeaderValue(name: string, value: string): string;
export function redactHeaders(headers: Readonly<Record<string, string>>): Record<string, string>;
export function redactSecrets(text: string, secrets: readonly (string | undefined)[]): string;
export function redactUrl(url: string): string;
export function requestedFormat(args: readonly string[]): OutputFormat;
export function resolveOAuthBearerToken(serverUrl: string, options?: ResolveTokenOptions): Promise<ResolvedOAuthToken | undefined>;
export function restrictWindowsAcl(path: string): void;
export function runCli(args?: readonly string[]): Promise<void>;
export function sanitizeOAuthErrorCode(raw: unknown, secrets?: readonly (string | undefined)[]): string;
export function saveStoredToken(entry: StoredOAuthToken, storePath?: string): void;
export function setConfig<K extends keyof StoredConfig>(key: K, value: Exclude<StoredConfig[K], undefined>): void;
export function stripOAuthUrlCredentials(url: string): { url: string; stripped: boolean; };
export function urlHasCredentials(url: string): boolean;
```

## `(not exported)`

Declared by the package and reached from its exports without being exported.

```ts
declare interface AuthorizationServerMetadata {
	issuer: string;
	authorizationEndpoint: string;
	tokenEndpoint: string;
	codeChallengeMethodsSupported: readonly string[];
	tokenEndpointAuthMethodsSupported?: readonly string[];
	scopesSupported?: readonly string[];
	clientIdMetadataDocumentSupported?: boolean;
	authorizationResponseIssParameterSupported?: boolean;
}
declare interface BearerChallenge {
	scheme: 'Bearer';
	resourceMetadata?: string;
	scope?: string;
	error?: string;
	errorDescription?: string;
}
declare interface DiscoveredOAuthMetadata {
	resource: string;
	allowLoopbackHttp: boolean;
	resourceMetadata: ProtectedResourceMetadata;
	asMetadata: AuthorizationServerMetadata;
	challenge?: BearerChallenge;
}
declare interface OAuthDiscoveryOptions {
	issuer?: string;
	challenge?: BearerChallenge;
	fetchFn?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
	timeoutMs?: number;
}
declare interface OAuthLoginOptions extends OAuthDiscoveryOptions, OAuthRegistrationOptions {
	serverUrl: string;
	scope?: string;
	offline?: boolean;
	redirectPort?: number;
	noBrowser?: boolean;
	loginTimeoutMs?: number;
	storePath?: string;
	now?: () => number;
	signal?: AbortSignal;
	onAuthorizationUrl?: (url: string) => void | Promise<void>;
	openUrl?: (url: string) => Promise<boolean>;
}
declare interface OAuthLoginResult {
	summary: StoredOAuthTokenSummary;
	registrationMode: 'cimd' | 'pre-registered';
	browserOpened: boolean;
}
declare interface OAuthRegistrationOptions {
	clientId?: string;
	clientSecret?: string;
	clientSecretFile?: string;
	issuer?: string;
	env?: NodeJS.ProcessEnv;
}
declare interface ProtectedResourceMetadata {
	resource: string;
	authorizationServers: readonly string[];
	scopesSupported?: readonly string[];
	resourceName?: string;
}
declare interface ResolveTokenOptions {
	storePath?: string;
	fetchFn?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
	timeoutMs?: number;
	forceRefresh?: boolean;
	clientSecret?: string;
	clientSecretFile?: string;
	issuer?: string;
	env?: NodeJS.ProcessEnv;
	now?: () => number;
	skewSeconds?: number;
}
declare interface ResolvedOAuthToken {
	token: string;
	entry: StoredOAuthToken;
	refreshed: boolean;
}
declare type TokenAuthMethod = 'none' | 'client_secret_basic' | 'client_secret_post';
```
