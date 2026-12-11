/**
 * @lushly-dev/local-db — Async data adapter with swappable backends.
 *
 * @example
 * ```ts
 * import { createMemoryAdapter, createHttpAdapter } from '@lushly-dev/local-db';
 *
 * // Tests — no server needed
 * const testDb = createMemoryAdapter();
 *
 * // Production — talks to REST server
 * const prodDb = createHttpAdapter('/api/v1');
 * ```
 *
 * @module @lushly-dev/local-db
 */

// Errors and batch helpers shared by every adapter
export { DataAdapterError, runBatch } from './adapter-support.js';
// HTTP adapter
export type { HttpAdapterOptions } from './http-adapter.js';
export { createHttpAdapter, HttpAdapter } from './http-adapter.js';
// Memory adapter
export type { MemoryAdapterOptions } from './memory-adapter.js';
export { createMemoryAdapter, MemoryAdapter } from './memory-adapter.js';
// Types
export type {
	AdapterOptions,
	BatchCreateOperation,
	BatchGetOperation,
	BatchInput,
	BatchListOperation,
	BatchOperation,
	BatchOperationResult,
	BatchPutOperation,
	BatchRemoveOperation,
	BatchResult,
	BatchUpdateOperation,
	DataAdapter,
	HealthStatus,
	IndexDefinition,
	ListResult,
	QueryParams,
	TypedBatchOperation,
} from './types.js';
