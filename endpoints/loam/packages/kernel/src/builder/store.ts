/**
 * @fileoverview A worker app's `store` grant from the workspace store (phase 7 specification, 3.7): the namespace
 * `(artifact, person, copy)` in `app_artifact_store`, a preview's or an installed copy's, never shared and never an
 * instance's. In the builder's chunk, which a preview's runtime and an installed version both read.
 */

import type { AppStoreV1, ScopeV1 } from '@lushly-dev/loam-sdk';
import { type DataAdapter, runBatch } from '@lushly-dev/local-db';
import { LoamKernelError } from '../errors.js';
import { jsonBytes, type KernelLimits, LIMIT_DEFAULTS } from '../limits.js';
import { scopeKeyOf } from '../scope/store-id.js';
import {
	ARTIFACT_STORE_TABLE,
	type ArtifactStoreRecordV1,
	artifactStoreRecordId,
} from './records.js';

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
	scope: ScopeV1;
	now(): number;
	limits?: KernelLimits | undefined;
}): AppStoreV1 {
	const { adapter, workspace, artifact, person, copy } = options;
	const scopeKey = scopeKeyOf(options.scope);
	const idOf = (key: string) =>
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
	return {
		async get<T>(key: string): Promise<T | undefined> {
			const row = await adapter.get<ArtifactStoreRecordV1>(ARTIFACT_STORE_TABLE, idOf(key));
			return row && mine(row) ? (structuredClone(row.value) as T) : undefined;
		},
		put: (key: string, value: unknown): Promise<void> =>
			serial(async () => {
				const id = idOf(key);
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
			}),
		delete: (key: string): Promise<void> =>
			serial(async () => {
				await runBatch(adapter, [{ op: 'remove', table: ARTIFACT_STORE_TABLE, id: idOf(key) }]);
			}),
		async list(prefix?: string) {
			return (await rows())
				.filter(
					(row) => row.scopeKey === scopeKey && (prefix === undefined || row.key.startsWith(prefix))
				)
				.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
				.map((row) => ({ key: row.key, value: structuredClone(row.value) }));
		},
	};
}
