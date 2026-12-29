/**
 * @fileoverview The app port (phase 1 specification, 5.3) and a surface's own port (phase 2
 * specification, 3.6; D83): the checks an app's call passes before it reaches a registry, and what the
 * chrome renders from. For a view these checks are a boundary (D54), so they are in one place,
 * {@link createAppPort}'s `checkedCall`, which every path of an app's call goes through.
 */

import { type Actor, type CommandResult, failure } from '@lushly-dev/afd-core';
import type { ManifestV6 } from '@lushly-dev/loam-manifest';
import type {
	AppDefinitionV1,
	AppStoreV1,
	LoamClientV1,
	OverlayResultV1,
	ScopeV1,
} from '@lushly-dev/loam-sdk';
import { ADMISSION, type AdmissionV1 } from '../call-grant.js';
import type { KernelCallFields } from '../context-fields.js';
import { LoamKernelError } from '../errors.js';
import { measureJson } from '../limits.js';
import {
	APP_CALLABLE_SHELL_COMMANDS_BASE,
	type AppPort,
	type CallOptions,
	type KernelPorts,
	type SurfaceOptions,
	type SurfacePort,
	type ViewBroker,
	type WorkerViewBroker,
} from '../types.js';
import { takeCall } from './call-rate.js';
import type { AppRecord } from './operations.js';
import { createAppStore } from './store.js';
import type { AppsHost } from './types.js';
import { isWorkerManifest, SCOPED_TO_CALLER, workerNames } from './worker.js';

/** A call's options as an app may give them: a signal, and `level: 'workspace'`, the only widening. */
export type AppCallOptions = CallOptions & { level?: unknown; scope?: unknown };

export interface AppPortOptions {
	record: AppRecord;
	manifest: ManifestV6;
	config: Readonly<Record<string, unknown>>;
	packageUrl: string;
	sandboxOrigin?: string;
	host: AppsHost;
	ports: KernelPorts;
	granted: ReadonlySet<string>;
	/**
	 * Whether the `apps` registry's grant check would admit this app's call to `command` now (phase 5 specification,
	 * 9.1), asked before a nested or embedded mutation is refused, so its refusal never tells an ungranted command apart.
	 * Absent: never.
	 */
	admits?(command: string, scope: ScopeV1 | undefined, input?: unknown): boolean;
	load(): Promise<AppDefinitionV1>;
	/**
	 * Why an installed artifact's version may no longer be used (phase 7 specification, 5.5, 10.6): while it answers,
	 * every call through this port, every surface's and frame's included, answers it, and the port hears no event, so a
	 * port issued before it reaches nothing. Its store asks the same (`ArtifactInstallSpecV1.store`).
	 */
	stopped?(): Promise<CommandResult<never> | undefined>;
	/** A view's broker, closed over one caller's `call`: the port's, or a surface's (3.6). */
	/** `scope`, the surface's: a linked call's result reaches it only from a call in that scope. */
	view?(
		call: LoamClientV1['call'],
		readResource: (uri: string) => Promise<string>,
		scope?: ScopeV1,
		waitOverlay?: (overlayId: string) => Promise<OverlayResultV1>
	): ViewBroker;
	/** A worker app's view broker, closed over one caller's frame call (phase 7 specification, 3.3). */
	worker?(
		call: LoamClientV1['call'],
		readResource: (uri: string) => Promise<string>
	): WorkerViewBroker;
	/**
	 * An installed artifact's (phase 7 specification, section 10): its built files by path, read from the version, never
	 * fetched; and its `store` grant's namespace, the artifact's and the person's (3.7), for the chrome's port.
	 */
	artifact?: { file(path: string): string | undefined; store?: AppStoreV1 };
}

/**
 * How long a view may not open a modal after a person closes one (9.7). A view that reopens at once would
 * otherwise hold the whole shell inert, across a reload too, since its app is reopened (D66).
 */
export const VIEW_MODAL_COOLDOWN_MS = 5_000;

/**
 * A path of the package as an absolute URL, or undefined when it would leave the package. `%` and `\\`
 * are refused, since what a server makes of `..%2f` is its own affair, and no URL here can check that.
 */
export function packageFile(packageUrl: string, path: string): string | undefined {
	if (/[%\\]/.test(path)) return undefined;
	const url = new URL(path, packageUrl).href;
	return url.startsWith(packageUrl) ? url : undefined;
}

/** Where a call is bound, and what it may not do (3.6). */
interface Binding {
	/** A surface's scope, or a handler's effective scope. Absent: the active scope, for the chrome's port. */
	scope?: ScopeV1;
	/** An embed: every mutation is refused. */
	readOnly?: boolean;
	/** The outer call's trace ID, for a handler's nested call. */
	parent?: string;
	/** The outer call's actor, for a handler's nested call (phase 3 specification, 3.1). */
	actor?: Actor;
	/** A sandboxed view frame's call, through its broker: never another app's command (phase 5 specification, 9.1). */
	frame?: true;
}

export function createAppPort(options: AppPortOptions): {
	port: AppPort;
	nestedClient(parent: string, scope: ScopeV1, actor: Actor | undefined): LoamClientV1;
} {
	const { record, manifest, config, packageUrl, host, ports, granted } = options;
	const { instance } = record;
	// A worker app names its own commands without their domain, and any other name is a shell command (phase 7
	// specification, 4.7; the owner's decision of 2026-12-06): an own command spelled in full is not its own here.
	const worker = isWorkerManifest(manifest) ? workerNames(manifest) : undefined;
	// `late/`'s list, which loads before any app (phase 2 specification, 11.2); with none, nothing is callable.
	const hasCalls = granted.has('calls') && (manifest.calls?.length ?? 0) > 0;
	const callable =
		host.scope.callable?.(granted, APP_CALLABLE_SHELL_COMMANDS_BASE, hasCalls) ?? new Set<string>();
	let modalRefusedUntil = 0;
	/**
	 * Set while this view's `modal-open` is in flight or the modal it opened is open, and cleared when both
	 * are done. A view's modal waits for it (7).
	 */
	let modalHeld: Promise<void> | undefined;

	/**
	 * Every check an app's call passes, in order, for every path: the chrome's port, a surface's port and a
	 * handler's nested client (phase 1 specification, 5.3; phase 2 specification, 3.6). Each refusal but
	 * the second runs an internal command, so it is journaled.
	 *
	 * 1. A scope the app names: only `level: 'workspace'` widens, anything else is `SCOPE_NOT_GRANTED`. Nor does that
	 *    widen for an app made in the builder that runs in projects: what it kept outside them is not a project's (D266).
	 * 2. Neither its own nor a shell command callable with its grants (phase 5 specification, 9.1's three ways): every
	 *    other name, another app's command, a mounted one, an unknown one, an uncallable shell command or a boot-only one,
	 *    runs on the `apps` registry, AFD's `createAppCallRegistry`, which refuses it AFD's fixed `CALL_NOT_GRANTED`
	 *    before lookup unless `call-grant.ts`'s rule admits it; a denial alone is journaled, through `app-call-refuse`.
	 *    Its nested or embedded mutation is refused (4, 5) only once the grant admits it, so a refusal never says more.
	 *    A sandboxed view frame's call never takes that path (9.1's step 5): it reaches its own app's commands and the
	 *    callable shell commands alone, and any other name is `app-call-refuse` without the grant being asked; only a
	 *    view's handler frame, a nested client, may use `[[calls]]`.
	 * 3. A command that names an instance, naming another: `CALL_NOT_GRANTED`.
	 * 4. A handler's nested mutation: `NESTED_MUTATION_REFUSED`.
	 * 5. An embed's mutation: `EMBED_READ_ONLY`.
	 * 6. A view's modal within the cooldown, checked once its earlier modal has closed: `OVERLAY_COOLDOWN`.
	 *
	 * Before all of them, the limits the port enforces (phase 4 specification, section 11): the instance's call rate,
	 * `RATE_LIMITED`, every call taking its place whatever answers it; then its input, over `inputBytes` of JSON,
	 * `INPUT_TOO_LARGE`. Each through `app-limit-refuse`, so it is journaled and counted for `limit-usage-get`.
	 *
	 * It then runs bound to the surface's scope, the handler's, or the active scope; a workspace-only app's
	 * call always at the workspace. The scope middleware's own lines follow (3.4).
	 */
	function checkedCall<T>(
		name: unknown,
		given: unknown,
		callOptions: AppCallOptions | undefined,
		binding: Binding
	): Promise<CommandResult<T>> {
		const stopped = options.stopped;
		if (!stopped) return checkedNow<T>(name, given, callOptions, binding);
		return stopped().then((halted) =>
			halted ? (halted as CommandResult<T>) : checkedNow<T>(name, given, callOptions, binding)
		);
	}

	function checkedNow<T>(
		name: unknown,
		given: unknown,
		callOptions: AppCallOptions | undefined,
		binding: Binding
	): Promise<CommandResult<T>> {
		const named = typeof name === 'string' ? name : String(name);
		const mapped = worker?.own(named);
		const command = mapped ?? named;
		const { level, scope: _scope, ...rest } = callOptions ?? {};
		const bound = binding.scope ?? host.scope.active();
		// A workspace-only app runs at the workspace whatever is active, so it learns no project, even of
		// the shell's commands, as `scope-get` (phase 2 specification, 4.3).
		const stays = !record.scopeLevels.includes('project');
		const wide = level === 'workspace' || stays;
		const fields: KernelCallFields = {
			caller: instance,
			// A view's call, which `app-usage-get` counts under `view` (phase 7 specification, section 12).
			...(binding.frame ? { surface: 'view' as const } : {}),
			...(binding.parent !== undefined ? { parent: binding.parent } : {}),
			...(binding.actor !== undefined ? { actor: binding.actor } : {}),
			...(binding.scope !== undefined || wide
				? { scope: wide ? { workspace: bound.workspace } : bound }
				: {}),
		};
		const refuse = (internal: string): Promise<CommandResult<T>> =>
			host.runAs<T>(internal, { command: command.slice(0, 256) }, rest, fields);
		const limits = host.limits;
		const refuseLimit = (
			limit: 'inputBytes' | 'callsPerSecond',
			bound: number,
			extra: { retryAfterMs?: number; reason?: 'json' } = {}
		): Promise<CommandResult<T>> =>
			host.runAs<T>(
				'app-limit-refuse',
				{ command: command.slice(0, 256), limit, bound, ...extra },
				rest,
				fields
			);
		let input = given;
		if (limits) {
			const { callsPerSecond, inputBytes } = limits.values();
			// The check and its count in one step, with no await between them (section 11).
			const wait = takeCall(limits, instance, host.clock());
			if (wait !== undefined)
				return refuseLimit('callsPerSecond', callsPerSecond, { retryAfterMs: wait });
			// One detached JSON copy, measured and then dispatched, so what was measured is what runs; a value with no JSON
			// form is over every limit (the trust review's R2).
			const measured = measureJson(given, inputBytes);
			if (measured.unserializable) return refuseLimit('inputBytes', inputBytes, { reason: 'json' });
			if (measured.over) return refuseLimit('inputBytes', inputBytes);
			input = measured.json === undefined ? undefined : JSON.parse(measured.json);
		}
		if (
			(callOptions !== undefined && 'scope' in callOptions) ||
			(level !== undefined && level !== 'workspace')
		) {
			return refuse('app-scope-refuse');
		}
		if (level !== undefined && !stays && bound.project !== undefined && options.artifact)
			return host.runAs<T>(
				'app-scope-refuse',
				{ command: command.slice(0, 256), level: 'workspace' },
				rest,
				{ ...fields, scope: bound }
			);
		const own = worker ? mapped !== undefined : host.owners().get(command)?.instance === instance;
		// A worker app names no other app's command (4.7; the owner's decision of 2026-12-06): any other name is a shell
		// command under its grants, so one it may not call is refused as a view frame's is, with no `[[calls]]` asked.
		if (!own && !callable.has(command))
			return binding.frame || worker
				? refuse('app-call-refuse')
				: appsCall<T>(command, input, rest, fields, binding);
		if (
			SCOPED_TO_CALLER.has(command) &&
			(input as { instance?: unknown } | null | undefined)?.instance !== instance
		) {
			return refuse('app-call-refuse');
		}
		if (binding.parent !== undefined && host.isMutation(command))
			return refuse('app-nested-refuse');
		if (binding.readOnly && host.isMutation(command)) return refuse('app-embed-refuse');
		if (record.kind === 'view' && (command === 'modal-open' || command === 'prompt-open')) {
			// One at a time, and none while the view's modal is open, so the cooldown is checked once that
			// modal has closed. Checked only on arrival, a call sent while it was open could reach the kernel
			// just after a person closed it, and open the next before the cooldown began (#1054).
			return (async () => {
				// A change of person, or a reload, while it waits ends it: it never opens for the next person (the review's 3).
				const person = host.overlays.people();
				while (modalHeld) await modalHeld;
				if (host.overlays.people() !== person) {
					return failure({
						code: 'SESSION_CHANGED',
						message: 'The person changed while this question waited, so it was not opened',
						suggestion: 'Ask again if the new person should answer it',
						retryable: false,
					}) as CommandResult<T>;
				}
				if (host.clock() < modalRefusedUntil) return refuse('app-modal-refuse');
				const opened = host.runAs<T>(command, input, rest, fields);
				modalHeld = opened
					.then(
						async (result) => {
							// A refusal opened nothing, and no overlay has the id `undefined`.
							const closed = await host.overlays.whenClosed(
								(result.data as { overlayId: string } | undefined)?.overlayId as string
							)?.settled;
							// A person's close: the cooldown begins before any waiting call checks it. An agent's or the app's
							// own cancel is no person's, so it starts none (the re-check of phase 4's step 4).
							const id = (result.data as { overlayId: string } | undefined)?.overlayId as string;
							if (closed?.reason === 'user' && host.overlays.closedByPerson(id))
								modalRefusedUntil = host.clock() + VIEW_MODAL_COOLDOWN_MS;
						},
						() => {}
					)
					// A call that threw holds nothing either: it answered its own caller, and those waiting run theirs.
					.finally(() => {
						modalHeld = undefined;
					});
				return opened;
			})();
		}
		return host.runAs<T>(command, input, rest, fields);
	}

	/**
	 * Another app's command, or any name neither its own nor callable (9.1): on the `apps` registry, which admits it only
	 * under the grant. A denial ran no middleware, so the port journals it through `app-call-refuse`, which answers AFD's
	 * fixed `callNotGranted()`; an admitted call's own refusal its own entry journaled, so it is never journaled twice.
	 * A nested or embedded mutation is asked about first, without running anything, so it is refused only once admitted.
	 */
	async function appsCall<T>(
		command: string,
		input: unknown,
		rest: CallOptions,
		fields: KernelCallFields,
		binding: Binding
	): Promise<CommandResult<T>> {
		const refuse = (internal: string): Promise<CommandResult<T>> =>
			host.runAs<T>(internal, { command: command.slice(0, 256) }, rest, fields);
		// Only a person may run it (#6402). This port tells that to an app that was given it, and another that it was not.
		const error = host.owners().get(command)?.peopleOnly;
		if (error && options.admits?.(command, fields.scope ?? host.scope.active(), input))
			return { ...(await refuse('app-call-refuse')), error };
		const mutation = host.isMutation(command);
		if (mutation && (binding.parent !== undefined || binding.readOnly)) {
			if (options.admits?.(command, fields.scope ?? host.scope.active(), input) !== true)
				return refuse('app-call-refuse');
			return refuse(binding.parent !== undefined ? 'app-nested-refuse' : 'app-embed-refuse');
		}
		const admission: AdmissionV1 = { admitted: false };
		const result = await host.runApps<T>(command, input, rest, {
			...fields,
			[ADMISSION]: admission,
		} as KernelCallFields);
		return admission.admitted ? result : refuse('app-call-refuse');
	}

	async function readResource(uri: string): Promise<string> {
		const resource = manifest.ui?.resources?.find((candidate) => candidate.uri === uri);
		const path = resource?.path ?? (uri === manifest.view?.handlers ? uri : undefined);
		const artifact = options.artifact;
		const url = path === undefined || artifact ? undefined : packageFile(packageUrl, path);
		const unavailable = (message: string) =>
			new LoamKernelError({
				code: 'VIEW_RESOURCE_UNAVAILABLE',
				message,
				suggestion: 'Declare it under `ui.resources`, and run `loam app pack`',
			});
		// An installed artifact's built files are the version's, never fetched (phase 7 specification, section 10).
		const text = path === undefined ? undefined : artifact?.file(path);
		if (text !== undefined) return text;
		if (url === undefined) throw unavailable(`'${uri}' is not a resource of this app`);
		try {
			return await ports.fetchText(url);
		} catch {
			throw unavailable(`'${uri}' could not be read from the package`);
		}
	}

	const call: LoamClientV1['call'] = (name, input, callOptions) =>
		checkedCall(name, input, callOptions, {});

	/**
	 * `listener`'s events while `stopped` answers nothing. Each waits for the one before, so none passes another, and one
	 * still waiting when the listener is taken off is never heard: its surface may be another project's by then.
	 */
	function onBusEvent(...[listener, boundScope]: Parameters<AppPort['onBusEvent']>): () => void {
		const { stopped } = options;
		if (!stopped) return host.onBusEvent(instance, listener, boundScope);
		let on = true;
		let last = Promise.resolve();
		const off = host.onBusEvent(
			instance,
			(hint) => {
				last = last
					.then(async () => {
						if (!(await stopped()) && on) listener(hint);
					})
					.catch((cause: unknown) => {
						(globalThis as { reportError?(error: unknown): void }).reportError?.(cause);
					});
			},
			boundScope
		);
		return () => {
			on = false;
			off();
		};
	}

	const port: AppPort = {
		instance,
		manifest,
		config,
		packageUrl,
		...(options.sandboxOrigin ? { sandboxOrigin: options.sandboxOrigin } : {}),
		...(ports.saveFile ? { saveFile: ports.saveFile } : {}),
		load: options.load,
		readResource,
		reportActivationFailed(message) {
			record.state = 'failed';
			record.error = {
				code: 'APP_ACTIVATION_FAILED',
				message,
				suggestion: 'Read the error; fix the app',
				retryable: false,
			};
		},
		call,
		// The `events` grant's push (phase 5 specification, 9.2): without it, never called.
		onBusEvent: (listener, boundScope) =>
			granted.has('events') ? onBusEvent(listener, boundScope) : () => {},
		async waitOverlay(overlayId) {
			const held = host.overlays.whenClosed(overlayId);
			if (!held) {
				throw new LoamKernelError({
					code: 'OVERLAY_NOT_FOUND',
					message: `Overlay '${overlayId}' is not open`,
					suggestion: 'Wait on the overlayId that modal-open returned',
				});
			}
			if (held.owner.kind !== 'app' || held.owner.id !== instance) {
				throw new LoamKernelError({
					code: 'OVERLAY_NOT_OWNER',
					message: `Overlay '${overlayId}' belongs to another app`,
					suggestion: 'Wait only on overlays this app opened',
				});
			}
			return held.settled;
		},
		surface(surfaceOptions: SurfaceOptions): SurfacePort {
			// Copied, so a caller that keeps the object cannot move the surface afterwards.
			const scope: ScopeV1 = {
				workspace: surfaceOptions.scope.workspace,
				...(surfaceOptions.scope.project !== undefined
					? { project: surfaceOptions.scope.project }
					: {}),
			};
			const readOnly = surfaceOptions.readOnly === true;
			// A person's editor, in `provider` mode: none of its calls runs as another person, a save that waited inside
			// the editor until after a change of person among them (phase 3 specification, 4.5; #3157).
			// One made while no one is signed in is no one's: it calls as no person who signs in later.
			const owner =
				surfaceOptions.person === true && host.person ? (host.person() ?? null) : undefined;
			const away = (): Promise<CommandResult<never>> | undefined =>
				owner !== undefined && (host.person?.() ?? null) !== owner
					? Promise.resolve(
							failure({
								code: 'SESSION_CHANGED',
								message: 'The person signed in changed since this editor opened',
								suggestion: 'Its person signs in again in this page to save or read it',
								retryable: true,
							})
						)
					: undefined;
			const surfaceCall: SurfacePort['call'] = (name, input, callOptions) =>
				away() ?? checkedCall(name, input, callOptions, { scope, readOnly });
			// The view's frame, through its broker: the surface's binding, never another app's command (9.1's step 5).
			const frameCall: SurfacePort['call'] = (name, input, callOptions) =>
				away() ?? checkedCall(name, input, callOptions, { scope, readOnly, frame: true });
			return Object.freeze({
				scope,
				readOnly,
				call: surfaceCall,
				...(options.view
					? {
							view: options.view(frameCall, readResource, scope, (overlayId) =>
								port.waitOverlay(overlayId)
							),
						}
					: {}),
				...(options.worker ? { worker: options.worker(frameCall, readResource) } : {}),
			});
		},
		...(options.artifact
			? {
					artifact: true as const,
					...(options.stopped ? { stopped: options.stopped } : {}),
					...(options.artifact.store ? { store: options.artifact.store } : {}),
				}
			: granted.has('store')
				? {
						store: createAppStore({
							adapter: host.store,
							quota: host.storeQuota,
							app: record.app,
							instance,
							// The active scope at each operation; a workspace-only app's is the workspace, as its calls'.
							scope: () => {
								const active = host.scope.active();
								return record.scopeLevels.includes('project')
									? active
									: { workspace: active.workspace };
							},
							now: () => host.clock(),
						}),
					}
				: {}),
		// A worker app's, unbound, as the view's: the chrome uses a surface's.
		...(options.worker
			? {
					worker: options.worker(
						(name, input, callOptions) => checkedCall(name, input, callOptions, { frame: true }),
						readResource
					),
				}
			: {}),
		// The port's own broker, unbound: it hears no linked call, and only tests use it (T4).
		...(options.view
			? {
					view: options.view(
						(name, input, callOptions) => checkedCall(name, input, callOptions, { frame: true }),
						readResource
					),
				}
			: {}),
	};
	return {
		port,
		nestedClient: (parent, scope, actor) => ({
			call: (name, input, callOptions) =>
				checkedCall(name, input, callOptions, { parent, scope, ...(actor ? { actor } : {}) }),
		}),
	};
}
