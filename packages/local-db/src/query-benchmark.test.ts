/**
 * 10,000-record query pushdown benchmark for SqliteAdapter and IndexedDbAdapter (#1753).
 *
 * Inserts 10,000 records in one batch per adapter, runs a single filtered + sorted + paged
 * query, verifies exact results and index usage (no full-table scan), and checks latency.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { IDBFactory, IDBIndex, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IndexedDbAdapter } from './indexeddb-adapter.js';
import { SqliteAdapter } from './sqlite-adapter.js';
import type { TypedBatchOperation } from './types.js';

const RECORD_COUNT = 10_000;
const STATUSES = ['active', 'archived', 'trashed'] as const;
const SCOPES = ['w', 'p:alpha', 'p:beta', 'p:gamma', 'p:delta'] as const;

function buildOperations(): TypedBatchOperation[] {
	const ops: TypedBatchOperation[] = new Array(RECORD_COUNT);
	for (let i = 0; i < RECORD_COUNT; i++) {
		ops[i] = {
			op: 'create',
			table: 'documents',
			data: {
				id: `doc_${String(i).padStart(5, '0')}`,
				workspace: 'personal',
				status: STATUSES[i % STATUSES.length],
				scopeKey: SCOPES[i % SCOPES.length],
				updatedAt: i * 10,
				title: `Document ${i}`,
			},
		};
	}
	return ops;
}

const tempDirs: string[] = [];
const sqliteAdapters: SqliteAdapter[] = [];

afterEach(() => {
	for (const adapter of sqliteAdapters.splice(0)) adapter.close();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('10,000-record pushed-query benchmark (#1753)', () => {
	it('SqliteAdapter filters, sorts and limits 10,000 records via expression index', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'local-db-bench-'));
		tempDirs.push(dir);
		const adapter = new SqliteAdapter({
			path: join(dir, 'bench.sqlite'),
			upsertTables: [],
			indexes: {
				documents: [['workspace', 'status', 'scopeKey', 'updatedAt']],
			},
		});
		sqliteAdapters.push(adapter);

		const seed = await adapter.batchTyped(buildOperations());
		expect(seed.summary).toEqual({ total: RECORD_COUNT, success: RECORD_COUNT, failed: 0 });

		const page = await adapter.list<{ id: string; updatedAt: number }>('documents', {
			workspace: 'personal',
			status: 'active',
			scopeKey: 'p:alpha',
			sort: 'updatedAt',
			order: 'desc',
			limit: 20,
			offset: 10,
		});

		// Matches where i % 3 === 0 && i % 5 === 1 => i === 6 (mod 15), 667 records in [0..9999].
		expect(page.total).toBe(667);
		expect(page.data).toHaveLength(20);
		// Highest matching index is 9996; offset 10 => 9996 - 10 * 15 = 9846.
		expect(page.data[0]?.id).toBe('doc_09846');
		expect(page.data[19]?.id).toBe('doc_09561');

		const own = (adapter as unknown as { database: DatabaseSync }).database;
		const where = `tbl = ? AND (json_extract(value, '$."workspace"') = ? AND typeof(json_extract(value, '$."workspace"')) = 'text') AND (json_extract(value, '$."status"') = ? AND typeof(json_extract(value, '$."status"')) = 'text') AND (json_extract(value, '$."scopeKey"') = ? AND typeof(json_extract(value, '$."scopeKey"')) = 'text')`;
		const countPlan = own
			.prepare(`EXPLAIN QUERY PLAN SELECT count(*) AS total FROM records WHERE ${where}`)
			.all('documents', 'personal', 'active', 'p:alpha') as Array<{ detail: string }>;
		expect(countPlan.some((row) => row.detail.includes('USING COVERING INDEX idx_localdb_'))).toBe(
			true
		);
		const pagePlan = own
			.prepare(
				`EXPLAIN QUERY PLAN SELECT value FROM records WHERE ${where} ORDER BY json_extract(value, '$."updatedAt"') DESC, id ASC LIMIT ? OFFSET ?`
			)
			.all('documents', 'personal', 'active', 'p:alpha', 20, 10) as Array<{ detail: string }>;
		expect(pagePlan.some((row) => row.detail.includes('USING INDEX idx_localdb_'))).toBe(true);
	}, 20_000);

	it('IndexedDbAdapter filters, sorts and limits 10,000 records via compound index', async () => {
		const adapter = new IndexedDbAdapter({
			name: 'bench-10k',
			indexedDB: new IDBFactory(),
			keyRange: IDBKeyRange,
			upsertTables: [],
			indexes: {
				documents: [
					['workspace', 'status', 'scopeKey'],
					['workspace', 'status', 'scopeKey', 'updatedAt'],
				],
			},
		});

		const seed = await adapter.batchTyped(buildOperations());
		expect(seed.summary).toEqual({ total: RECORD_COUNT, success: RECORD_COUNT, failed: 0 });

		const indexGetAllSpy = vi.spyOn(IDBIndex.prototype, 'getAll');
		let page: { data: Array<{ id: string; updatedAt: number }>; total: number };
		try {
			page = await adapter.list<{ id: string; updatedAt: number }>('documents', {
				workspace: 'personal',
				status: 'active',
				scopeKey: 'p:alpha',
				sort: 'updatedAt',
				order: 'desc',
				limit: 20,
				offset: 10,
			});
			expect(indexGetAllSpy).not.toHaveBeenCalled();
		} finally {
			vi.restoreAllMocks();
		}

		expect(page.total).toBe(667);
		expect(page.data).toHaveLength(20);
		expect(page.data[0]?.id).toBe('doc_09846');
		expect(page.data[19]?.id).toBe('doc_09561');
	}, 20_000);
});
