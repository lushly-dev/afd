/**
 * @fileoverview The store functions of the workspace and project tables (phase 2 specification, 4):
 * every record carries its workspace, the actor that wrote it and its timestamps, and a write without
 * them is refused (architecture section 7). Each writes through to the first-paint cache.
 */

import { type DataAdapter, runBatch, type TypedBatchOperation } from '@lushly-dev/local-db';
import { LoamKernelError } from '../errors.js';
import { createRecordCache, type RecordCache } from './cache.js';
import {
	PROJECT_TABLE,
	type ProjectV1,
	WORKSPACE_APP_TABLE,
	WORKSPACE_TABLE,
	type WorkspaceAppV1,
	type WorkspaceV1,
} from './records.js';
import type { ScopeRuntime } from './runtime.js';

/** What every stored record of these tables carries. */
interface Stamped {
	id: string;
	workspace?: string;
	updatedAt: number;
	updatedBy: string;
}

/**
 * Refuse a record with no workspace, no actor or no time, before it reaches the adapter (E10).
 *
 * @throws LoamKernelError `VALIDATION_ERROR`
 */
export function checkStamped(table: string, record: Stamped): void {
	const missing = [
		...(table === WORKSPACE_TABLE || typeof record.workspace === 'string' ? [] : ['workspace']),
		...(typeof record.updatedBy === 'string' && record.updatedBy !== '' ? [] : ['updatedBy']),
		...(Number.isFinite(record.updatedAt) ? [] : ['updatedAt']),
	];
	if (missing.length > 0) {
		throw new LoamKernelError({
			code: 'VALIDATION_ERROR',
			message: `A ${table} record needs ${missing.join(', ')}`,
			suggestion: 'Write records through the shell commands, which fill these from the call',
			details: { table, missing },
		});
	}
}

export interface ShellStores {
	/** The workspace row, read once from the store: only late commands use it, so first paint holds none. */
	workspace(): Promise<WorkspaceV1 | undefined>;
	/** With `also`, those operations in the same batch, so both are written or neither (phase 4's A-P2-2). */
	putWorkspace(record: WorkspaceV1, also?: TypedBatchOperation[]): Promise<void>;
	/**
	 * `onPublish` runs synchronously right before the cache publishes the written record, after the store commits (#2117,
	 * #6164), with the record as it was (#5933).
	 */
	putWorkspaceApp(
		record: WorkspaceAppV1,
		onPublish?: (was?: WorkspaceAppV1) => void
	): Promise<void>;
	putProject(record: ProjectV1, onPublish?: (was?: ProjectV1) => void): Promise<void>;
}

export function createShellStores(store: DataAdapter, scope: ScopeRuntime): ShellStores {
	const workspaces = createRecordCache<WorkspaceV1>(WORKSPACE_TABLE);
	let loading: Promise<void> | undefined;
	async function put<T extends Stamped>(
		table: string,
		record: T,
		cache: RecordCache<T>,
		also: readonly TypedBatchOperation[] = [],
		onPublish?: (was?: T) => void
	): Promise<void> {
		checkStamped(table, record);
		// A batch's put upserts; `update` does so only in the adapter's named tables.
		const { summary } = await runBatch(store, [
			...also,
			{ op: 'put', table, id: record.id, data: record as unknown as Record<string, unknown> },
		]);
		if (summary.failed > 0) throw new Error(`The store could not write '${record.id}'`);
		onPublish?.(cache.get(record.id));
		cache.put(record);
	}
	return {
		async workspace() {
			loading ??= workspaces.load(store);
			await loading;
			return workspaces.get(scope.workspace.id);
		},
		putWorkspace: (record, also) => put(WORKSPACE_TABLE, record, workspaces, also),
		putWorkspaceApp: (record, onPublish) =>
			put(WORKSPACE_APP_TABLE, record, scope.workspaceApps, [], onPublish),
		putProject: (record, onPublish) => {
			const write = () => put(PROJECT_TABLE, record, scope.projects, [], onPublish);
			return scope.projectGate ? scope.projectGate.write(write) : write();
		},
	};
}
