/**
 * @fileoverview A worker app's `store` grant from the workspace store (phase 7 specification, 3.7): the namespace
 * `(artifact, person, copy)` in `app_artifact_store`, a preview's or an installed copy's, never shared and never an
 * instance's. In the builder's chunk, which a preview's runtime and an installed version both read.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import type { AppStoreV1, ScopeV1 } from '@lushly-dev/loam-sdk';
import { type DataAdapter, runBatch } from '@lushly-dev/local-db';
import { LoamKernelError, type LoamKernelErrorCode } from '../errors.js';
import { jsonBytes, type KernelLimits, LIMIT_DEFAULTS } from '../limits.js';
import { scopeKeyOf } from '../scope/store-id.js';
import {
	ARTIFACT_STORE_TABLE,
	type ArtifactStoreRecordV1,
	artifactStoreRecordId,
	runsInProjects,
} from './records.js';

/** The scope whose keys an artifact's call reads: its own, or the workspace's for one that runs in no project (D266). */
export const artifactScope = (manifest: unknown, scope: ScopeV1): ScopeV1 =>
	runsInProjects(manifest) ? scope : { workspace: scope.workspace };

/** Each namespace's writes, one after another, so two writes never both pass the quota on one reading (#876). */
const chains = new Map<string, Promise<unknown>>();
/**
 * A worker app's `store` grant (3.7): the namespace `(artifact, person, copy)` in `app_artifact_store`, a preview's
 * (which no version carries) or an installed copy's, held to `storeBytes` as an instance's store is. A key is the call's
 * scope's, as everywhere (D77).
 */
export function createArtifactStore(options: {
	adapter: DataAdapter;
	workspace: string;
	artifact: string;
	person: string;
	copy: 'installed' | 'preview';
	/** The call's scope; or, for the chrome's port, what reads the active one at each operation. */
	scope: ScopeV1 | (() => ScopeV1);
	now(): number;
	limits?: KernelLimits | undefined;
	/** The chrome's port's: why its version may no longer be used, asked at each operation, which is refused with it. */
	stopped?: (() => Promise<CommandResult<never> | undefined>) | undefined;
}): AppStoreV1 {
	const { adapter, workspace, artifact, person, copy } = options;
	const scopeKeyNow = () =>
		scopeKeyOf(typeof options.scope === 'function' ? options.scope() : options.scope);
	const idOf = (key: string, scopeKey = scopeKeyNow()) =>
		artifactStoreRecordId({ workspace, artifact, person, copy, scopeKey, key });
	const mine = (row: ArtifactStoreRecordV1) =>
		row.workspace === workspace &&
		row.artifact === artifact &&
		row.person === person &&
		row.copy === copy;
	const rows = async () =>
		(await adapter.list<ArtifactStoreRecordV1>(ARTIFACT_STORE_TABLE)).data.filter(mine);
	const namespace = JSON.stringify([workspace, artifact, person, copy]);
	const serial = <T>(work: () => Promise<T>): Promise<T> => {
		const run = (chains.get(namespace) ?? Promise.resolve()).then(work, work);
		const settled = run.catch(() => {});
		chains.set(namespace, settled);
		void settled.then(() => {
			if (chains.get(namespace) === settled) chains.delete(namespace);
		});
		return run;
	};
	const usable = async () => {
		const error = (await options.stopped?.())?.error;
		if (error)
			throw new LoamKernelError({
				code: error.code as LoamKernelErrorCode,
				message: error.message,
				suggestion: error.suggestion ?? 'Open the app again',
				...(error.details !== undefined ? { details: error.details } : {}),
			});
	};
	// Each reads its scope first: where it was asked, whatever is active once it is let through.
	return {
		async get<T>(key: string): Promise<T | undefined> {
			const id = idOf(key);
			await usable();
			const row = await adapter.get<ArtifactStoreRecordV1>(ARTIFACT_STORE_TABLE, id);
			return row && mine(row) ? (structuredClone(row.value) as T) : undefined;
		},
		async put(key: string, value: unknown): Promise<void> {
			const scopeKey = scopeKeyNow();
			return serial(async () => {
				await usable();
				const id = idOf(key, scopeKey);
				const limit = (options.limits?.values() ?? LIMIT_DEFAULTS).storeBytes;
				const held = await rows();
				const used = held
					.filter((row) => row.id !== id)
					.reduce((sum, row) => sum + jsonBytes({ key: row.key, value: row.value }), 0);
				const bytes = jsonBytes({ key, value });
				if (used + bytes > limit)
					throw new LoamKernelError({
						code: 'QUOTA_EXCEEDED',
						message: `This app's store would hold over ${limit} bytes`,
						suggestion: 'Store less, or delete what the preview no longer needs',
						details: { kind: 'store', limit, used, rpcCode: -32603 },
					});
				const body: ArtifactStoreRecordV1 = {
					id,
					workspace,
					artifact,
					person,
					copy,
					scopeKey,
					key,
					value: structuredClone(value),
					updatedAt: options.now(),
				};
				const { summary } = await runBatch(adapter, [
					{ op: 'remove', table: ARTIFACT_STORE_TABLE, id },
					{
						op: 'put',
						table: ARTIFACT_STORE_TABLE,
						id,
						data: body as unknown as Record<string, unknown>,
					},
				]);
				if (summary.failed > 0) throw new Error(`The store could not write the key '${key}'`);
			});
		},
		async delete(key: string): Promise<void> {
			const id = idOf(key);
			return serial(async () => {
				await usable();
				await runBatch(adapter, [{ op: 'remove', table: ARTIFACT_STORE_TABLE, id }]);
			});
		},
		async list(prefix?: string) {
			const scopeKey = scopeKeyNow();
			await usable();
			return (await rows())
				.filter(
					(row) => row.scopeKey === scopeKey && (prefix === undefined || row.key.startsWith(prefix))
				)
				.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
				.map((row) => ({ key: row.key, value: structuredClone(row.value) }));
		},
	};
}
