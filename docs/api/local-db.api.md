# @lushly-dev/local-db API report

<!-- api-report-format: 2 -->

Generated from source by `node scripts/release/api-report.mjs --write`. Do not edit it: `pnpm check` fails on a stale
or hand-edited report, and on an API change that its own release fragments do not bump enough.

## `.`

```ts
export interface BatchOperation {
	method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
	path: string;
	body?: unknown;
	createOnly?: boolean;
}
export interface BatchOperationResult {
	status: number;
	data?: unknown;
	error?: string;
}
export interface BatchResult {
	results: BatchOperationResult[];
	summary: { total: number; success: number; failed: number; };
}
export interface DataAdapter {
	readonly orderedWrites?: boolean;
	get<T>(table: string, id: string): Promise<T | null>;
	list<T>(table: string, params?: QueryParams): Promise<ListResult<T>>;
	create<T>(table: string, data: Partial<T>): Promise<T>;
	update<T>(table: string, id: string, patch: Partial<T>): Promise<T>;
	remove(table: string, id: string): Promise<void>;
	batch(operations: BatchOperation[]): Promise<BatchResult>;
	health(): Promise<HealthStatus>;
}
export class DataAdapterError extends Error {
	constructor(status: number, message: string, code?: string);
	readonly status: number;
	readonly code: string;
}
export interface HealthStatus {
	status: string;
	version: number;
	tables: number;
	uptime: number;
}
export class HttpAdapter implements DataAdapter {
	constructor(baseUrl?: string, options?: HttpAdapterOptions | undefined);
	get<T>(table: string, id: string): Promise<T | null>;
	list<T>(table: string, params?: QueryParams): Promise<ListResult<T>>;
	create<T>(table: string, data: Partial<T>): Promise<T>;
	update<T>(table: string, id: string, patch: Partial<T>): Promise<T>;
	remove(table: string, id: string): Promise<void>;
	batch(operations: BatchOperation[]): Promise<BatchResult>;
	health(): Promise<HealthStatus>;
}
export interface HttpAdapterOptions {
	pathMap?: Record<string, string>;
	fetch?: { (input: RequestInfo | URL, init?: RequestInit): Promise<Response>; (input: string | URL | Request, init?: RequestInit): Promise<Response>; };
}
export interface ListResult<T> {
	data: T[];
	total: number;
}
export class MemoryAdapter implements DataAdapter {
	constructor(initialData?: Record<string, Record<string, unknown>[]> | undefined);
	get<T>(table: string, id: string): Promise<T | null>;
	list<T>(table: string, params?: QueryParams): Promise<ListResult<T>>;
	create<T>(table: string, data: Partial<T>): Promise<T>;
	update<T>(table: string, id: string, patch: Partial<T>): Promise<T>;
	remove(table: string, id: string): Promise<void>;
	batch(operations: BatchOperation[]): Promise<BatchResult>;
	health(): Promise<HealthStatus>;
	clear(): void;
	count(table: string): number;
}
export interface QueryParams {
	limit?: number;
	offset?: number;
	sort?: string;
	order?: 'asc' | 'desc';
	[key: string]: string | number | boolean | undefined;
}
export function createHttpAdapter(baseUrl?: string, options?: HttpAdapterOptions): HttpAdapter;
export function createMemoryAdapter(initialData?: Record<string, Record<string, unknown>[]>): MemoryAdapter;
```

## `./indexeddb`

```ts
export class IndexedDbAdapter implements DataAdapter {
	constructor(options: IndexedDbAdapterOptions);
	readonly orderedWrites: true;
	readonly name: string;
	get<T>(table: string, id: string): Promise<T | null>;
	list<T>(table: string, params?: QueryParams): Promise<ListResult<T>>;
	create<T>(table: string, data: Partial<T>): Promise<T>;
	update<T>(table: string, id: string, patch: Partial<T>): Promise<T>;
	remove(table: string, id: string): Promise<void>;
	batch(operations: BatchOperation[]): Promise<BatchResult>;
	snapshot(): Promise<StoredRecord[]>;
	health(): Promise<HealthStatus>;
	close(): Promise<void>;
	destroy(): Promise<void>;
}
export interface IndexedDbAdapterOptions {
	name: string;
	indexedDB?: IDBFactory;
}
export function createIndexedDbAdapter(options: IndexedDbAdapterOptions): IndexedDbAdapter;
```

## `./sqlite`

```ts
export class SqliteAdapter implements DataAdapter {
	constructor(options: SqliteAdapterOptions);
	readonly orderedWrites: true;
	readonly path: string;
	readonly readOnly: boolean;
	get<T>(table: string, id: string): Promise<T | null>;
	list<T>(table: string, params?: QueryParams): Promise<ListResult<T>>;
	create<T>(table: string, data: Partial<T>): Promise<T>;
	update<T>(table: string, id: string, patch: Partial<T>): Promise<T>;
	remove(table: string, id: string): Promise<void>;
	batch(operations: BatchOperation[]): Promise<BatchResult>;
	health(): Promise<HealthStatus>;
	close(): void;
}
export interface SqliteAdapterOptions {
	path: string;
	busyTimeoutMs?: number;
	readOnly?: boolean;
}
export function createSqliteAdapter(options: SqliteAdapterOptions): SqliteAdapter;
```

## `./support`

```ts
export type Row = { [x: string]: unknown; };
export const UPSERT_TABLES: ReadonlySet<string>;
export function asRow(value: unknown): Row;
export function assertValidName(kind: 'table' | 'record id', value: unknown): asserts value is string;
export function isCreateOnly(operation: BatchOperation): boolean;
export function jsonCopy<T>(value: T): T;
export function parseBatchPath(path: unknown): { table: string; id: string | undefined; };
export function queryRows(rows: Row[], params?: QueryParams): { rows: Row[]; total: number; };
export function recordExists(table: string, id: string): DataAdapterError;
export function recordId(record: Row): string;
export function requireId(method: string, id: string | undefined): string;
export function rolledBack(failedIndex: number): { status: number; error: string; };
```

## `./testing`

```ts
export type DataAdapterContractFactory = () => DataAdapter | DataAdapterContractSubject | Promise<DataAdapter | DataAdapterContractSubject>;
export interface DataAdapterContractSubject {
	adapter: DataAdapter;
	dispose?: () => void | Promise<void>;
}
export function runDataAdapterContract(name: string, create: DataAdapterContractFactory): void;
```

## `(not exported)`

Declared by the package and reached from its exports without being exported.

```ts
declare interface StoredRecord {
	table: string;
	id: string;
	row: Row;
}
```
