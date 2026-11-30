/**
 * @fileoverview Synchronous blind-write staging for dirty editors on `pagehide`, replayed through the
 * real command pipeline on the next boot (#3399).
 *
 * A document save command awaits multiple IndexedDB reads and a journal append,
 * which an unloading page never receives. Staging the save command as a blind `POST` into
 * {@link PAGEHIDE_SAVE_TABLE} lets `IndexedDbAdapter.batch()` open the transaction, request all writes,
 * and commit synchronously inside `pagehide`. On the next boot (after stage B loads apps and identity),
 * `drain()` validates each entry as an instance mutation of its owning app and executes it through
 * `runNow`, preserving auth, scope, document checks, quota accounting, `document.updatedAt`, and
 * journal/replay parity.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import type { DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import type { BatchOperation, DataAdapter } from '@lushly-dev/local-db';
import type { AppsRuntime } from '../apps-runtime.js';
import { DOCUMENT_TABLE, type DocumentCheck } from '../documents/document-types.js';
import type { ScopeV1 } from '../scope/records.js';
import type { PagehideSaveStoreV1, StageEditorSaveInputV1 } from '../types.js';

/** The blind-write staging table in the kernel's `DataAdapter` (#3399). */
export const PAGEHIDE_SAVE_TABLE = 'editor-pagehide-save';

/** One staged editor save stored in {@link PAGEHIDE_SAVE_TABLE}. */
export interface StagedEditorSaveV1 {
	readonly id: string;
	readonly workspace: string;
	readonly scope: ScopeV1;
	/** In `provider` mode, the signed-in person who owned the draft (#3157); absent in `local` mode. */
	readonly person?: string;
	readonly document: string;
	readonly instance: string;
	readonly command: string;
	readonly input: Record<string, unknown>;
	readonly stagedAt: number;
}

/** Deterministic record ID per `(workspace, person, document)` so re-staging overwrites the older draft. */
export function stagedSaveId(
	workspace: string,
	person: string | undefined,
	document: string
): string {
	return `${encodeURIComponent(workspace)}~${encodeURIComponent(person ?? '')}~${encodeURIComponent(document)}`;
}

export interface PagehideSaveDeps {
	store: DataAdapter;
	workspace: () => string;
	/** Whether this deployment is in `provider` mode (per-person isolation). */
	provider: boolean;
	/** The currently signed-in person in `provider` mode, or `undefined` when signed out. */
	person: () => string | undefined;
	/** Skip draining in replays and on server kernels. */
	disabled: boolean;
	/** True once the kernel has been disposed; halts draining without dropping staged drafts. */
	disposed?: () => boolean;
	documents: DocumentCheck;
	apps: () => AppsRuntime;
	runNow(
		iface: 'palette',
		name: string,
		input: unknown,
		fields: { caller: string; scope: ScopeV1 }
	): Promise<CommandResult>;
	now: () => number;
	reportError: (cause: unknown) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidScope(scope: unknown, workspace: string): scope is ScopeV1 {
	if (!isRecord(scope) || scope.workspace !== workspace) return false;
	return scope.project === undefined || typeof scope.project === 'string';
}

export function createPagehideSaves(deps: PagehideSaveDeps): PagehideSaveStoreV1 {
	let drainChain: Promise<void> = Promise.resolve();

	const stage = (entries: readonly StageEditorSaveInputV1[]): Promise<void> => {
		if (deps.disabled || entries.length === 0) return Promise.resolve();
		const workspace = deps.workspace();
		const activePerson = deps.provider ? deps.person() : undefined;
		if (deps.provider && activePerson === undefined) return Promise.resolve();
		const stagedAt = deps.now();
		const path = `/${PAGEHIDE_SAVE_TABLE}`;
		const ops: BatchOperation[] = [];
		for (const entry of entries) {
			if (!entry.document || !entry.instance || !entry.command || !isRecord(entry.input)) continue;
			if (!isValidScope(entry.scope, workspace)) continue;
			const person = deps.provider ? entry.person : undefined;
			if (deps.provider && (person === undefined || person !== activePerson)) continue;
			let clonedInput: Record<string, unknown>;
			try {
				clonedInput = JSON.parse(JSON.stringify(entry.input)) as Record<string, unknown>;
			} catch {
				continue;
			}
			const record: StagedEditorSaveV1 = {
				id: stagedSaveId(workspace, person, entry.document),
				workspace,
				scope: entry.scope.project ? { workspace, project: entry.scope.project } : { workspace },
				...(person !== undefined ? { person } : {}),
				document: entry.document,
				instance: entry.instance,
				command: entry.command,
				input: clonedInput,
				stagedAt,
			};
			ops.push({ method: 'POST', path, body: record });
		}
		if (ops.length === 0) return Promise.resolve();
		// Called synchronously before any `await`, so `IndexedDbAdapter.batch` requests and commits
		// inside the `pagehide` handler before unload.
		return deps.store
			.batch(ops)
			.then(() => undefined)
			.catch(deps.reportError);
	};

	const clear = (documents: readonly string[], person?: string): Promise<void> => {
		if (deps.disabled || documents.length === 0) return Promise.resolve();
		const workspace = deps.workspace();
		const activePerson = deps.provider ? deps.person() : undefined;
		const owner = deps.provider ? person : undefined;
		if (deps.provider && (owner === undefined || owner !== activePerson)) return Promise.resolve();
		const ops: BatchOperation[] = [];
		for (const document of documents) {
			if (!document) continue;
			const id = stagedSaveId(workspace, owner, document);
			ops.push({
				method: 'DELETE',
				path: `/${PAGEHIDE_SAVE_TABLE}/${encodeURIComponent(id)}`,
			});
		}
		if (ops.length === 0) return Promise.resolve();
		return deps.store
			.batch(ops)
			.then(() => undefined)
			.catch(deps.reportError);
	};

	const removeOne = async (id: string): Promise<void> => {
		try {
			await deps.store.remove(PAGEHIDE_SAVE_TABLE, id);
		} catch (cause) {
			if (!deps.disposed?.()) deps.reportError(cause);
		}
	};

	const runDrain = async (): Promise<void> => {
		if (deps.disabled || deps.disposed?.()) return;
		const workspace = deps.workspace();
		const currentPerson = deps.provider ? deps.person() : undefined;
		if (deps.provider && currentPerson === undefined) return;
		let rows: StagedEditorSaveV1[];
		try {
			rows = (await deps.store.list<StagedEditorSaveV1>(PAGEHIDE_SAVE_TABLE)).data;
		} catch (cause) {
			if (!deps.disposed?.()) deps.reportError(cause);
			return;
		}
		if (deps.disposed?.() || rows.length === 0) return;
		const matching = rows
			.filter(
				(row) =>
					row.workspace === workspace &&
					(deps.provider ? row.person === currentPerson : row.person === undefined)
			)
			.sort((a, b) => (a.stagedAt ?? 0) - (b.stagedAt ?? 0));
		for (const row of matching) {
			if (deps.disposed?.() || (deps.provider && deps.person() !== currentPerson)) return;
			if (
				typeof row.id !== 'string' ||
				typeof row.document !== 'string' ||
				row.document === '' ||
				typeof row.instance !== 'string' ||
				row.instance === '' ||
				typeof row.command !== 'string' ||
				row.command === '' ||
				typeof row.stagedAt !== 'number' ||
				!Number.isFinite(row.stagedAt) ||
				!isRecord(row.input) ||
				!isValidScope(row.scope, workspace)
			) {
				if (typeof row.id === 'string' && row.id !== '') await removeOne(row.id);
				continue;
			}
			const apps = deps.apps();
			const summary = apps.summaries().find((app) => app.instance === row.instance);
			if (summary?.state === 'failed') {
				// The app could not load on this boot (e.g. offline): keep the staged draft for a later boot.
				continue;
			}
			const owner = apps.owners.get(row.command)?.instance;
			const chainedDoc = deps.documents.chained(row.command, row.input);
			if (owner !== row.instance || chainedDoc !== row.document) {
				// Refuse any tampered or non-document command and drop the invalid row.
				await removeOne(row.id);
				continue;
			}
			let current: DocumentRecordV1 | null;
			try {
				current = await deps.store.get<DocumentRecordV1>(DOCUMENT_TABLE, row.document);
			} catch (cause) {
				if (deps.disposed?.()) return;
				deps.reportError(cause);
				continue;
			}
			if (deps.disposed?.() || (deps.provider && deps.person() !== currentPerson)) return;
			// Drop stale drafts so an older pagehide snapshot never overwrites a newer save or trashed doc.
			if (!current || current.status === 'trashed' || current.updatedAt > row.stagedAt) {
				await removeOne(row.id);
				continue;
			}
			try {
				const result = await deps.runNow('palette', row.command, row.input, {
					caller: row.instance,
					scope: row.scope,
				});
				if (result.success) {
					await removeOne(row.id);
					if (deps.disposed?.() || (deps.provider && deps.person() !== currentPerson)) return;
					continue;
				}
				const code = result.error?.code;
				if (deps.disposed?.() || code === 'KERNEL_DISPOSED') return;
				if (
					(deps.provider && deps.person() !== currentPerson) ||
					code === 'APP_NOT_READY' ||
					code === 'SESSION_CHANGED' ||
					code === 'UNAUTHORIZED' ||
					result.error?.retryable === true
				) {
					if (deps.provider && deps.person() !== currentPerson) return;
					continue;
				}
				deps.reportError(
					new Error(
						`Staged pagehide save for ${row.document} failed (${code ?? 'UNKNOWN'}): ${result.error?.message ?? 'unknown error'}`
					)
				);
			} catch (cause) {
				if (deps.disposed?.()) return;
				deps.reportError(cause);
			}
			await removeOne(row.id);
		}
	};

	const drain = (): Promise<void> => {
		drainChain = drainChain.then(runDrain, runDrain);
		return drainChain;
	};

	return { stage, clear, drain };
}

/** Build the kernel's `pagehideSaves` store and a disposed-guarded microtask drain helper for `late/index.ts`. */
export function wirePagehideSaves(
	deps: {
		store: DataAdapter;
		scope: { workspace: { id: string } };
		identity?: { mode?: string };
		internals?: { replaying?: boolean };
		gated?: boolean;
		apps: () => AppsRuntime;
		runNow?: PagehideSaveDeps['runNow'];
		clock?: { now(): number };
		disposed?: () => boolean;
	},
	documents: DocumentCheck,
	person: () => string | undefined,
	reportError: (cause: unknown) => void
): { store: PagehideSaveStoreV1; scheduleDrain: () => Promise<void> } {
	const store = createPagehideSaves({
		store: deps.store,
		workspace: () => deps.scope.workspace.id,
		provider: deps.identity?.mode === 'provider',
		person,
		disabled: deps.internals?.replaying === true || deps.gated === true || !deps.runNow,
		...(deps.disposed ? { disposed: deps.disposed } : {}),
		documents,
		apps: deps.apps,
		runNow: (iface, name, input, fields) =>
			(deps.runNow as NonNullable<PagehideSaveDeps['runNow']>)(iface, name, input, fields),
		now: () => deps.clock?.now() ?? Date.now(),
		reportError,
	});
	const scheduleDrain = (): Promise<void> => {
		queueMicrotask(() => {
			if (!deps.disposed?.()) void store.drain();
		});
		return Promise.resolve();
	};
	return { store, scheduleDrain };
}
