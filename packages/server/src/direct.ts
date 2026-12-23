/**
 * @fileoverview In-process entry point: `@lushly-dev/afd-server/direct`
 *
 * Exposes what a host that runs commands in its own process needs: the validating
 * `createDirectRegistry`, the approval middleware, the command journal with an in-memory sink and
 * its replay, and the middleware whose module graph loads no Node.js built-in, plus everything
 * `/define` exports. It
 * loads neither the MCP SDK nor a Node.js built-in, so the same code runs in a browser, a web
 * worker or a webview as in Node.js. The name says what the entry is for, not where it runs: a
 * Node.js host that does not want the MCP SDK can use it too.
 *
 * `createDirectToolSurface` adds the MCP tool surface to a registry: the tool list of every
 * strategy, the meta-tools, the context tools and, optionally, the bootstrap tools, from the same
 * code the MCP server runs. A registry built without it does not bundle the tool router.
 *
 * The root entry (`@lushly-dev/afd-server`) still exports everything below.
 *
 * Approvals run on WebCrypto. In a page, the approval secret is visible to every script on that
 * page: the gate stops a model from approving its own call through tool input, and the registry's
 * private approval exchange keeps tokens out of results the model reads, but the secret is not a
 * boundary against code running in the page. Keep approvals on a server when you need one.
 *
 * Module-graph rule: nothing reachable from this file may import the MCP SDK, a Node.js built-in
 * or the core subpaths that need Node.js (`/platform`, `/connectors`, `/journal-file`). Nothing
 * reachable from `createDirectRegistry`, `createJournalMiddleware` or `defineCommandWithSchema` may
 * import `zod` or `toJSONSchema` at run time, only `zod/v4/core`. `entry-points.test.ts` bundles this
 * entry with esbuild for the browser to enforce both, and holds AFD's own code to a size budget.
 *
 * @example
 * ```typescript
 * import { z } from 'zod';
 * import {
 *   createDirectRegistry,
 *   createJournalMiddleware,
 *   defineCommand,
 *   MemoryJournalSink,
 *   success,
 * } from '@lushly-dev/afd-server/direct';
 *
 * const panelOpen = defineCommand({
 *   name: 'panel-open',
 *   description: 'Open a panel',
 *   input: z.object({ id: z.string() }),
 *   async handler(input) {
 *     return success({ id: input.id, open: true });
 *   },
 * });
 *
 * const journal = new MemoryJournalSink();
 * const registry = createDirectRegistry([panelOpen], {
 *   middleware: [createJournalMiddleware(journal, { recordFailures: true })],
 * });
 * await registry.execute('panel-open', { id: 'settings' });
 * ```
 *
 * @packageDocumentation
 */

export type {
	CommandMiddleware,
	JournalEntry,
	JournalRecord,
	JournalSink,
	TelemetryEvent,
	TelemetrySink,
} from '@lushly-dev/afd-core';
export { MemoryJournalSink } from '@lushly-dev/afd-core';
export type { CallGrant } from '@lushly-dev/afd-core/internal/app-calls';
export { type AppCallRegistryOptions, createAppCallRegistry } from './app-call-registry.js';
export {
	type ApprovalCommand,
	type ApprovalMiddlewareOptions,
	type ApprovalNonceStore,
	type ApprovalRejection,
	type ApprovalRequest,
	type ApprovalSecret,
	type ApprovalSummary,
	createApprovalMiddleware,
} from './approval.js';
export * from './define.js';
export {
	createDirectRegistry,
	type DirectCommandRegistry,
	type DirectExecuteOptions,
	type DirectListToolsOptions,
	type DirectRegistryCommand,
	type DirectRegistryOptions,
	type DirectToolSurface,
	type ExposeInterface,
} from './direct-registry.js';
export { createDirectToolSurface, type DirectToolSurfaceOptions } from './direct-tool-surface.js';
export {
	createIdempotencyStep,
	DEFAULT_IDEMPOTENCY_LEASE_MS,
	DEFAULT_IDEMPOTENCY_TTL_MS,
	type IdempotencyOptions,
	type IdempotencyStep,
	type IdempotencyStepDeps,
} from './idempotency-step.js';
export {
	IDEMPOTENCY_STORE_FULL,
	type IdempotencyRecord,
	type IdempotencyReservationRequest,
	type IdempotencyReserveOutcome,
	type IdempotencySettlement,
	type IdempotencyStore,
	InMemoryIdempotencyStore,
	type InMemoryIdempotencyStoreOptions,
} from './idempotency-store.js';
export {
	createJournalMiddleware,
	JOURNAL_RESULT_UNSERIALIZABLE,
	type JournalMiddlewareOptions,
	type JournalRedactInfo,
} from './journal.js';
export {
	type JournalReplayTarget,
	type ReplayDifference,
	type ReplayEntryReport,
	type ReplayJournalOptions,
	type ReplayReport,
	type ReplayStatus,
	replayJournal,
} from './journal-replay.js';
export {
	ConsoleTelemetrySink,
	type ConsoleTelemetrySinkOptions,
	composeMiddleware,
	createAutoTraceIdMiddleware,
	createLoggingMiddleware,
	createRateLimitMiddleware,
	createRetryMiddleware,
	createTelemetryMiddleware,
	createTimingMiddleware,
	createTracingMiddleware,
	type DefaultMiddlewareOptions,
	defaultMiddleware,
	type LoggingOptions,
	type RateLimitOptions,
	type RetryOptions,
	type Span,
	type TelemetryOptions,
	type TimingOptions,
	type TraceIdOptions,
	type Tracer,
	type TracingOptions,
} from './middleware.js';
export type { ContextConfig, ToolStrategy } from './server-types.js';
