/**
 * @fileoverview A draft's preview copy (phase 7 specification, 3.7, 7.2 and section 6's `app-preview`; D190 to D192,
 * D199, D214, D221): the checked revision loaded as a worker app of source `artifact`, in this person's session only,
 * beside any installed copy. Its commands are held by a registry of their own, which only a call with `copy: 'preview'`
 * reaches (the stage's console); its handlers run in a handler worker the host opens; its store is the namespace
 * `(artifact, person, preview)`; and what its code may call is narrowed twice: D214's grants are refused outright, and
 * until the person confirms the preview it may call only 3.7's allow-list. Loaded only when a preview opens or runs.
 */

import type { Actor, CommandContext, CommandResult } from '@lushly-dev/afd-core';
import { failure } from '@lushly-dev/afd-core';
import type { ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { ManifestV5, ProjectionAppV1 } from '@lushly-dev/loam-manifest';
import type { AppStoreV1, LoamClientV1, ScopeV1 } from '@lushly-dev/loam-sdk';
import type { DataAdapter } from '@lushly-dev/local-db';
import { takeCall } from '../apps/call-rate.js';
import { defineAppCommand } from '../apps/definitions.js';
import { baseRecord } from '../apps/entry.js';
import { createFrameHost, type FrameHost, visibleToApp } from '../apps/handler-frame.js';
import type { AppRecord } from '../apps/operations.js';
import type { AppsHost } from '../apps/types.js';
import {
	createWorkerLog,
	createWorkerViewBroker,
	isWorkerManifest,
	SCOPED_TO_CALLER,
	type WorkerLog,
	type WorkerLogEntryV1,
	workerNames,
} from '../apps/worker.js';
import type { KernelCallFields } from '../context-fields.js';
import { LoamKernelError, type LoamKernelErrorCode } from '../errors.js';
import { jsonBytes, type KernelLimits, LIMIT_DEFAULTS, measureJson } from '../limits.js';
import { scopeKeyOf } from '../scope/store-id.js';
import type { FrameAdmit, HandlerFrame, KernelPorts, WorkerViewBroker } from '../types.js';
import {
	ARTIFACT_STORE_TABLE,
	ARTIFACT_TABLE,
	type ArtifactBaselineV1,
	type ArtifactStoreRecordV1,
	artifactStoreRecordId,
	type StoredAppArtifactV1,
} from './records.js';
import { sha256TextDigest } from './redact.js';

/** What an unconfirmed preview may call beyond its granted `store`, `clock` and `random` (3.7). */
export const PREVIEW_UNCONFIRMED_CALLS: ReadonlySet<string> = new Set([
	'scope-get',
	'appearance-get',
	'overlay-list',
	'overlay-dismiss',
]);

/**
 * What no preview may call (D214): every read and write through `documents`, `projects` and `events`, and every settings
 * write. Settings reads stay; an artifact declares no settings section (3.7's `ARTIFACT_MANIFEST_KEYS`).
 */
export const PREVIEW_GRANT_REFUSED: ReadonlySet<string> = new Set([
	'document-get',
	'document-list',
	'document-open',
	'document-link-add',
	'document-link-remove',
	'document-link-list',
	'editor-get',
	'project-list',
	'project-get',
	'event-list',
	'setting-set',
	'setting-reset',
]);

/** The grants whose preview runs unasked once its commands and grants match the baseline (3.7). */
export const NARROW_GRANTS: ReadonlySet<string> = new Set(['store', 'clock', 'random']);

/** A checked revision's facts the baseline compares and a confirmation shows (3.7, section 6). */
export interface PreviewFactsV1 {
	grants: Array<{ name: string; reason: string }>;
	commands: Array<{ name: string; title?: string }>;
	digest: string;
}

export function previewFactsOf(row: StoredAppArtifactV1): PreviewFactsV1 | undefined {
	const manifest = row.check?.manifest as ManifestV5 | undefined;
	if (!manifest || !row.bundles?.handlers) return undefined;
	return {
		grants: (manifest.grants ?? []).map((grant) => ({ name: grant.name, reason: grant.reason })),
		commands: (manifest.commands ?? []).map((command) => ({
			name: command.name,
			...(command.title !== undefined ? { title: command.title } : {}),
		})),
		digest: sha256TextDigest(`${row.bundles.view ?? ''}\u0000${row.bundles.handlers}`).digest,
	};
}

const sorted = (values: readonly string[]): string => [...values].sort().join('\u0000');

/**
 * Why `app-preview` from an agent asks (3.7, section 6): its grants or commands differ from the person's baseline, or,
 * in a tainted session, its code does under a grant beyond `store`, `clock` and `random`. Undefined: it may run.
 */
export function previewAsks(
	facts: PreviewFactsV1,
	baseline: ArtifactBaselineV1 | undefined,
	tainted: boolean
): 'baseline' | 'code' | undefined {
	if (
		!baseline ||
		sorted(facts.grants.map((grant) => grant.name)) !== sorted(baseline.grants) ||
		sorted(facts.commands.map((command) => command.name)) !== sorted(baseline.commands)
	)
		return 'baseline';
	if (
		tainted &&
		facts.digest !== baseline.digest &&
		facts.grants.some((grant) => !NARROW_GRANTS.has(grant.name))
	)
		return 'code';
	return undefined;
}

/** What the preview runtime is given by `late/`: the kernel's seams, never its registries. */
export interface PreviewHost {
	store: DataAdapter;
	workspace: string;
	limits?: KernelLimits | undefined;
	clock(): number;
	/** The host's ports and the deployment's sandbox origin, read once stage B has them. */
	host(): Promise<{ ports?: KernelPorts; sandboxOrigin: string | null } | undefined>;
	/** A shell command as the preview's code, nested in its handler's call (the kernel's `execute`, past the queue). */
	runNow(name: string, input: unknown, fields: KernelCallFields): Promise<CommandResult>;
	/** One of the preview's own commands, nested: on the preview registry, as `copy: 'preview'` reaches it. */
	runPreview(name: string, input: unknown, fields: KernelCallFields): Promise<CommandResult>;
	/** Whether a shell command is a mutation. */
	isMutation(name: string): boolean;
	/** What an app with these grants may call besides its own commands (`late/`'s `appCallable`). */
	callable(grants: ReadonlySet<string>): ReadonlySet<string>;
	/** The preview registry changed: the kernel builds it again from {@link PreviewRuntime.definitions}. */
	changed(): void;
}

/** One open preview copy. */
interface PreviewCopy {
	readonly artifact: string;
	readonly instance: string;
	readonly person: string;
	readonly revision: number;
	readonly manifest: ManifestV5;
	readonly confirmed: boolean;
	readonly granted: ReadonlySet<string>;
	readonly definitions: ZodCommandDefinition[];
	readonly log: WorkerLog;
	readonly frame: FrameHost;
	readonly view?: (scope: ScopeV1) => WorkerViewBroker;
	ended: boolean;
}

const refusal = (
	code: LoamKernelErrorCode,
	message: string,
	suggestion: string,
	details?: Record<string, unknown>
): CommandResult<never> =>
	failure({ code, message, suggestion, retryable: false, ...(details ? { details } : {}) });

/** Each namespace's writes, one after another, so two writes never both pass the quota on one reading (#876). */
const chains = new Map<string, Promise<unknown>>();
/**
 * A preview's `store` grant (3.7): the namespace `(artifact, person, preview)` in `app_artifact_store`, which no version
 * carries, held to `storeBytes` as an instance's store is. A key is the call's scope's, as everywhere (D77).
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
						message: `This preview's store would hold over ${limit} bytes`,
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
				const path = `/${ARTIFACT_STORE_TABLE}/${encodeURIComponent(id)}`;
				const { summary } = await adapter.batch([
					{ method: 'DELETE', path },
					{ method: 'PUT', path, body },
				]);
				if (summary.failed > 0)
					throw new Error(`The store could not write the preview's key '${key}'`);
			}),
		delete: (key: string): Promise<void> =>
			serial(async () => {
				await adapter.batch([
					{ method: 'DELETE', path: `/${ARTIFACT_STORE_TABLE}/${encodeURIComponent(idOf(key))}` },
				]);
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

export type PreviewRuntime = ReturnType<typeof createPreviewRuntime>;

export function createPreviewRuntime(host: PreviewHost) {
	/** Open previews, by artifact: one per artifact, the person's whose session opened it. */
	const open = new Map<string, PreviewCopy>();

	const end = (artifact: string): void => {
		const copy = open.get(artifact);
		if (!copy) return;
		copy.ended = true;
		copy.frame.dispose();
		open.delete(artifact);
		host.changed();
	};

	/**
	 * Why `copy` may no longer run, or undefined: it ended, or its artifact is gone or at another revision, written or
	 * deleted by another kernel on the store (another tab), which ends it here too (3.7).
	 */
	const stale = async (copy: PreviewCopy): Promise<CommandResult<never> | undefined> => {
		if (!copy.ended) {
			const live = await host.store.get<StoredAppArtifactV1>(ARTIFACT_TABLE, copy.artifact);
			if (live?.revision === copy.revision && !copy.ended) return undefined;
			// Only this copy: a preview opened while the read was out is another's to end.
			if (open.get(copy.artifact) === copy) end(copy.artifact);
		}
		return refusal(
			'APP_NOT_READY',
			`The preview of '${copy.instance}' has ended`,
			'Open it again with app-preview'
		);
	};

	/**
	 * The preview's code's calls (3.7, D214), in order: the instance's call rate and input size; a name the manifest
	 * declares is its own, run on the preview copy, never a mutation from inside a handler; then D214's refused grants;
	 * any other name not callable with its grants (no artifact holds `calls`); then, unconfirmed, only 3.7's allow-list;
	 * a shell mutation from inside a handler; and the rest runs as the instance, nested in its handler's call.
	 */
	function previewClient(
		copy: PreviewCopy,
		parent: string | undefined,
		scope: ScopeV1,
		actor: Actor | undefined
	): LoamClientV1 {
		const names = workerNames(copy.manifest);
		const callable = host.callable(copy.granted);
		return {
			async call<T>(name: string, input?: unknown, _options?: { level?: 'workspace' }) {
				const given = typeof name === 'string' ? name : String(name);
				// An ended preview's broker, which a view may still hold, reaches nothing (3.7).
				const ended = await stale(copy);
				if (ended) return ended as CommandResult<T>;
				const limits = host.limits;
				if (limits) {
					// The instance's own bucket, which its frame's gate charges too (section 11).
					const wait = takeCall(limits, copy.instance, host.clock());
					if (wait !== undefined)
						return refusal(
							'RATE_LIMITED',
							`This preview called more than ${limits.values().callsPerSecond} times a second`,
							'Wait, and call less often',
							{ retryAfterMs: wait }
						) as CommandResult<T>;
				}
				const bound = (limits?.values() ?? LIMIT_DEFAULTS).inputBytes;
				const measured = measureJson(input ?? {}, bound);
				if (measured.unserializable || measured.over)
					return refusal(
						'INPUT_TOO_LARGE',
						`A call's input is over ${bound} bytes of JSON, or has no JSON form`,
						'Send less, as JSON values'
					) as CommandResult<T>;
				const value = measured.json === undefined ? {} : JSON.parse(measured.json);
				const fields: KernelCallFields = {
					caller: copy.instance,
					...(parent !== undefined ? { parent } : {}),
					...(actor ? { actor } : {}),
					// An artifact holds no project level, so it learns and acts at the workspace alone (phase 2's 4.3).
					scope: { workspace: scope.workspace },
				};
				const own = names.own(given);
				if (own !== undefined) {
					const definition = copy.definitions.find((each) => each.name === own);
					// A view's hidden own command never gets here: the worker view's broker refuses it (`apps/worker.ts`).
					if (parent !== undefined && definition?.mutation === true)
						return refusal(
							'NESTED_MUTATION_REFUSED',
							`A handler cannot change data through '${given}' from inside another command`,
							'Return what the person should do, and let them run it'
						) as CommandResult<T>;
					return (await host.runPreview(own, value, fields)) as CommandResult<T>;
				}
				if (PREVIEW_GRANT_REFUSED.has(given))
					return refusal(
						'APP_PREVIEW_GRANT_REFUSED',
						`A preview cannot reach '${given}': a draft never reads or writes your documents, projects or events`,
						'Publish the draft to yourself with app-publish to run it on your data'
					) as CommandResult<T>;
				if (!callable.has(given))
					return refusal(
						'CALL_NOT_GRANTED',
						`'${given}' is neither one of this app's commands nor a shell command it may call`,
						"Name the app's own commands without their domain, or a shell command its grants allow"
					) as CommandResult<T>;
				// A command on the calling instance alone names only this preview, as an app's port holds it.
				if (
					SCOPED_TO_CALLER.has(given) &&
					(value as { instance?: unknown } | null)?.instance !== copy.instance
				)
					return refusal(
						'CALL_NOT_GRANTED',
						`'${given}' names another app: a preview acts on its own instance alone`,
						"Name this preview's own instance"
					) as CommandResult<T>;
				if (!copy.confirmed && !PREVIEW_UNCONFIRMED_CALLS.has(given))
					return refusal(
						'APP_PREVIEW_UNCONFIRMED',
						`This preview is not confirmed, so it cannot call '${given}'`,
						'Confirm the preview on the stage'
					) as CommandResult<T>;
				if (parent !== undefined && host.isMutation(given))
					return refusal(
						'NESTED_MUTATION_REFUSED',
						`A handler cannot change data through '${given}' from inside another command`,
						'Return what the person should do, and let them run it'
					) as CommandResult<T>;
				return (await host.runNow(given, value, fields)) as CommandResult<T>;
			},
		};
	}

	/** Load a checked revision as the person's preview copy, ending any earlier one of the same artifact. */
	async function start(options: {
		row: StoredAppArtifactV1;
		person: string;
		confirmed: boolean;
	}): Promise<CommandResult<{ instance: string }>> {
		const { row, person, confirmed } = options;
		const manifest = row.check?.manifest as ManifestV5 | undefined;
		const handlers = row.bundles?.handlers;
		// D221: only `kind = "view"` with `runtime = "worker"`, headless or not; nothing else ever loads.
		if (!manifest || !isWorkerManifest(manifest) || handlers === undefined)
			return refusal(
				'APP_RUNTIME_REFUSED',
				`The checked draft of '${row.instance}' is not a worker app`,
				'Set `runtime = "worker"` in `[view]`, with `kind = "view"`, and run app-check'
			);
		const loaded = await host.host();
		const ports = loaded?.ports;
		const sandboxOrigin = loaded?.sandboxOrigin ?? null;
		if (!ports?.openHandlerWorker || !sandboxOrigin)
			return refusal(
				'APP_WORKER_UNAVAILABLE',
				'This shell cannot start a worker app: it has no renderer frame on a sandbox origin',
				'Use another browser or the desktop'
			);
		end(row.id);
		const entry = { instance: row.instance, app: row.instance, package: '' } as ProjectionAppV1;
		const record: AppRecord = baseRecord(entry, manifest, undefined, 'artifact');
		const granted = new Set(
			(manifest.grants ?? []).map((grant) => grant.name).filter((name) => name !== 'http')
		);
		const names = workerNames(manifest);
		const log = createWorkerLog({ now: host.clock, keep: () => true });
		const commandNames = (manifest.commands ?? []).map((command) => command.name);
		const mutations = new Map<string, boolean>();
		let copy: PreviewCopy;
		const frameHost: FrameHost = createFrameHost({
			record,
			host: {
				store: host.store,
				limits: host.limits,
				clock: host.clock,
				isMutation: (name: string) => mutations.get(name) === true,
				runAs: (name: string, input: unknown, _options: unknown, fields: KernelCallFields) =>
					host.runNow(name, input, fields),
			} as unknown as AppsHost,
			ports,
			config: Object.freeze({}),
			granted,
			commands: commandNames,
			readHandlersHtml: () => Promise.resolve(''),
			visibleToApp: (name) => visibleToApp(manifest, name),
			nestedClient: (parent, scope, actor) => previewClient(copy, parent, scope, actor),
			open: (admit: FrameAdmit): Promise<HandlerFrame> =>
				(ports.openHandlerWorker as NonNullable<KernelPorts['openHandlerWorker']>)(
					row.instance,
					handlers,
					{
						admit,
						onLog: (line) => log.push(line),
					}
				),
			handlerName: names.short,
			ownName: names.own,
			workspaceOnly: true,
			storeFor: (context) =>
				createArtifactStore({
					adapter: host.store,
					workspace: host.workspace,
					artifact: row.id,
					person,
					copy: 'preview',
					scope: { workspace: (context as { scope?: ScopeV1 }).scope?.workspace ?? host.workspace },
					now: () => context.clock?.now() ?? host.clock(),
					limits: host.limits,
				}),
		});
		let definitions: ZodCommandDefinition[];
		try {
			definitions = (manifest.commands ?? []).map((command) =>
				defineAppCommand(command, manifest.plugin.version, async (input, context) => {
					const ended = await stale(copy);
					if (ended) return ended;
					return frameHost.invoke(command.name, input, context as CommandContext);
				})
			);
		} catch (cause) {
			frameHost.dispose();
			return refusal(
				'APP_RUNTIME_REFUSED',
				`A command's schema cannot be used: ${cause instanceof Error ? cause.message : String(cause)}`,
				'Run app-check on the draft again'
			);
		}
		for (const definition of definitions)
			mutations.set(definition.name, definition.mutation === true);
		const resource = manifest.ui?.resources?.[0];
		copy = {
			artifact: row.id,
			instance: row.instance,
			person,
			revision: row.revision,
			manifest,
			confirmed,
			granted,
			definitions,
			log,
			frame: frameHost,
			...(resource && row.bundles?.view
				? {
						view: (scope: ScopeV1) =>
							createWorkerViewBroker({
								sandboxOrigin,
								log,
								manifest,
								limits: host.limits,
								readResource: (uri) =>
									uri === resource.uri
										? Promise.resolve(row.bundles?.view as string)
										: Promise.reject(
												new LoamKernelError({
													code: 'VIEW_RESOURCE_UNAVAILABLE',
													message: `'${uri}' is not a resource of this app`,
													suggestion: 'Open the view its manifest declares',
												})
											),
								// The view's calls are a surface's, never nested in a handler's (3.3).
								call: (name, input, callOptions) =>
									previewClient(copy, undefined, scope, undefined).call(name, input, callOptions),
							}),
					}
				: {}),
			ended: false,
		};
		open.set(row.id, copy);
		host.changed();
		return { success: true, data: { instance: row.instance } };
	}

	return {
		start,
		end,
		/** End every preview: a change of person, or the shell's leaving the builder. */
		endAll(): void {
			for (const artifact of [...open.keys()]) end(artifact);
		},
		/**
		 * The instance of another artifact's open preview that holds one of `names` (an id or a domain), or undefined:
		 * two previews never share a name, which their one registry could not hold.
		 */
		holder(artifact: string, names: ReadonlySet<string>): string | undefined {
			for (const copy of open.values())
				if (
					copy.artifact !== artifact &&
					[copy.instance, ...(copy.manifest.plugin.domains ?? [])].some((name) => names.has(name))
				)
					return copy.instance;
			return undefined;
		},
		/** An open preview's command, for the copilot's mutation and destructive bounds (5.3, 6.1), or undefined. */
		definitionOf(name: string): ZodCommandDefinition | undefined {
			for (const copy of open.values()) {
				const found = copy.definitions.find((definition) => definition.name === name);
				if (found) return found;
			}
			return undefined;
		},
		/** The open previews' commands, for the preview registry. */
		definitions(): ZodCommandDefinition[] {
			return [...open.values()].flatMap((copy) => copy.definitions);
		},
		/** The artifact whose open preview has the command `name`, for its result's taint (3.7), or undefined. */
		artifactOf(name: string): string | undefined {
			for (const copy of open.values())
				if (copy.definitions.some((definition) => definition.name === name)) return copy.artifact;
			return undefined;
		},
		/** A preview's log, for `app-draft-log-list`: empty when none is open (3.3 keeps lines only during a preview). */
		log(artifact: string, since?: string): WorkerLogEntryV1[] {
			return open.get(artifact)?.log.list(since) ?? [];
		},
		/**
		 * A preview's view broker for the stage (7.2), or why not: none open, unconfirmed, whose tab stays closed (3.7),
		 * or no view.
		 */
		view(artifact: string, scope: ScopeV1): WorkerViewBroker | CommandResult<never> {
			const copy = open.get(artifact);
			if (!copy)
				return refusal(
					'APP_NOT_READY',
					'No preview of this artifact is open',
					'Open it with app-preview'
				);
			// Unconfirmed first, so the stage can tell a copy it did not confirm from one with no view (7.2).
			if (!copy.confirmed)
				return refusal(
					'APP_PREVIEW_UNCONFIRMED',
					'The view of an unconfirmed preview stays closed',
					'Confirm the preview on the stage'
				);
			if (!copy.view)
				return refusal(
					'VIEW_RESOURCE_UNAVAILABLE',
					'This draft has no view',
					'Run its commands on the console'
				);
			return copy.view(scope);
		},
		/** Whether a preview of `artifact` is open, confirmed or not, and its person and revision. */
		state(artifact: string): { person: string; revision: number; confirmed: boolean } | undefined {
			const copy = open.get(artifact);
			return copy && { person: copy.person, revision: copy.revision, confirmed: copy.confirmed };
		},
	};
}
