/**
 * @fileoverview `kernel/src/apps/`: reading a deployment's packages (phase 1 specification, sections 3,
 * 4, 5 and 10). Imported dynamically, and only when a deployment lists an app. One app's failure never
 * stops the shell or another app: each outcome is a record.
 */

import type { CommandContext, CommandError, CommandResult } from '@lushly-dev/afd-core';
import type { AnyZodCommandDefinition } from '@lushly-dev/afd-server/define';
import { createAppCallRegistry } from '@lushly-dev/afd-server/direct';
import {
	type ManifestRead,
	type ManifestV6,
	mountedKeyOf,
	NOTICES_V1,
	type ProjectionAppV1,
	SHELL_DOMAINS_V3,
} from '@lushly-dev/loam-manifest';
import { checkManifest, needsInput } from '@lushly-dev/loam-manifest/validate';
import type { AppDefinitionV1, ScopeV1 } from '@lushly-dev/loam-sdk';
import type {
	AppCommandRowV1,
	AppsRuntime,
	ArtifactInstallSpecV1,
	CommandOwner,
} from '../apps-runtime.js';
import { ADMISSION, type AdmissionV1, appCallGranted } from '../call-grant.js';
import { INTERNAL_COMMANDS } from '../commands.js';
import type { KernelFieldContext } from '../context-fields.js';
import { kernelFailure, LoamKernelError, type LoamKernelErrorCode } from '../errors.js';
import type { AppKeybinding } from '../keybindings.js';
import { createKernelLimits } from '../limits.js';
import type { AppPort, CommandSummary, FrameAdmit, HandlerFrame, KernelPorts } from '../types.js';
import { type AppEventRatesV1, appEventsLocal, lazyAppEvents } from './app-event-port.js';
import { defineAppCommand, type ManifestCommand } from './definitions.js';
import { createDocumentCallController } from './document-calls.js';
import { createEngineIdentity } from './engine-account.js';
import {
	baseRecord,
	DomainHolders,
	errorOf,
	firstLayout,
	kindRefusal,
	MOUNTED_KEYS,
	parseAppConfig,
	refusalError,
	transportOf,
} from './entry.js';
import { createFrameHost, type FrameHost, toolCallResult, visibleToApp } from './handler-frame.js';
import { createLimitGuard } from './limit-guard.js';
import { createMountedHost, type MountedHost } from './mounted.js';
import { createNativeHost, type NativeHost } from './native.js';
import { type AppRecord, createOperations, createRefusalCommands } from './operations.js';
import { peopleOnlyAsk, peopleOnlyGate } from './people-only.js';
import { createAppPort, packageFile } from './port.js';
import { loadRefusals } from './refusals-loader.js';
import { createStoreQuota } from './store.js';
import { pageDecided } from './support.js';
import { type AppsHost, type AppsHostInput, layoutNamesOf } from './types.js';
import { createViewBroker } from './view-broker.js';
import {
	createWorkerLog,
	createWorkerViewBroker,
	isWorkerManifest,
	workerNames,
} from './worker.js';

export {
	CALL_META_KEY,
	HANDLER_CALL_TIMEOUT_MS,
	HANDLER_READY_TIMEOUT_MS,
	toolCallResult,
} from './handler-frame.js';
export { NATIVE_HANDLER_TIMEOUT_MS } from './native.js';
export type { AppsHost, AppsHostInput } from './types.js';

const NO_PORTS: KernelPorts = {
	baseUrl: 'http://loam.invalid/',
	fetchJson: () => Promise.reject(new Error('The host gave the kernel no ports')),
	fetchText: () => Promise.reject(new Error('The host gave the kernel no ports')),
	importNative: () => Promise.reject(new Error('The host gave the kernel no ports')),
	openHandlerFrame: () => Promise.reject(new Error('The host gave the kernel no ports')),
	mountTransport: () => Promise.reject(new Error('The host gave the kernel no ports')),
};
/** Read every package, in parallel, then decide in deployment order, since the later holder loses. */
export async function loadApps(input: AppsHostInput): Promise<AppsRuntime> {
	const { palette, ...rest } = input;
	// Fail closed: with no limits given, the defaults (phase 4 specification, section 11).
	const limits = rest.limits ?? createKernelLimits();
	const host: AppsHost = {
		...rest,
		limits,
		// One quota for every store of an instance, so each instance's writes run one at a time (section 11).
		storeQuota: createStoreQuota(rest.store, limits),
		// The internal and boot-only names too, so no app's or discovered tool's command can take one (3.6), and the
		// desktop's inbound dispatcher's own (phase 6 specification, 10.8).
		taken: new Set([
			...rest.taken,
			...INTERNAL_COMMANDS,
			'connection-project-get',
			'connection-project-set',
		]),
		commandRows(instance) {
			const { commands, rows } = palette();
			const summaries = new Map(rows.map((row) => [row.name, row]));
			return commands
				.filter((command) => host.owners().get(command.name)?.instance === instance)
				.map(
					(command): AppCommandRowV1 => ({
						...(summaries.get(command.name) as CommandSummary),
						inputSchema: command.inputSchema,
						...(command.destructive !== undefined ? { destructive: command.destructive } : {}),
					})
				);
		},
	};
	const { deployment } = host;
	const ports = host.ports ?? NO_PORTS;
	// Whether this lane keeps the app event stream (phase 7 specification, 13.2), as `late/`'s bus decides it keeps its
	// own (`busLocal`): not a hosted lane, nor a `provider` page whose host is not the desktop or a static one, which is
	// the only page given a signed-in `person`.
	const hostKind = deployment.host?.kind;
	const eventsLocal = appEventsLocal(hostKind, host.person !== undefined);
	// Made with `app-events.ts` on the first publish, and shared by every instance of this runtime.
	const eventRates: { current?: AppEventRatesV1 } = {};
	const records = new Map<string, AppRecord>();
	const commands: AnyZodCommandDefinition[] = createRefusalCommands();
	const owners = new Map<string, CommandOwner>();
	const keybindings: AppKeybinding[] = [];
	const chords = new Map<string, string>();
	const domains = new DomainHolders(new Set(SHELL_DOMAINS_V3));
	const hosts: Array<{ dispose(): void | Promise<void> }> = [];
	const originOf = (url: string): string | undefined => {
		try {
			return new URL(url).origin;
		} catch {
			return undefined;
		}
	};
	const shellOrigin = originOf(ports.baseUrl);
	// Deployer-chosen, from the deployment's list or the desktop owner's through the trusted host (phase 7's 3.1).
	const source = deployment.host?.kind === 'desktop' ? 'host' : 'deployment';
	const workerUnavailable = () =>
		new LoamKernelError({
			code: 'APP_WORKER_UNAVAILABLE',
			message: 'This shell cannot start a worker app',
			suggestion: 'Use another browser or the desktop',
		});

	const packageUrlOf = (entry: ProjectionAppV1): string =>
		new URL(entry.package, ports.baseUrl).href;
	const raws = await Promise.all(
		deployment.apps.map(async (entry) => {
			try {
				const url = new URL('app-manifest.json', packageUrlOf(entry)).href;
				return { raw: await ports.fetchJson(url) };
			} catch (cause) {
				return { unavailable: cause instanceof Error ? cause.message : String(cause) };
			}
		})
	);

	/** Add a record with no commands: refused, or a mounted instance's `failed`. */
	function settle(record: AppRecord, state: 'refused' | 'failed', error: CommandError): void {
		record.state = state;
		record.error = error;
		records.set(record.instance, record);
	}

	function hostFor(
		record: AppRecord,
		manifest: ManifestV6,
		packageUrl: string,
		config: Readonly<Record<string, unknown>>,
		granted: ReadonlySet<string>,
		artifact?: ArtifactInstallSpecV1,
		stopped?: () => Promise<CommandResult<never> | undefined>
	): { port: AppPort; invoke: NativeHost['invoke']; dispose?(): void } {
		const names = (manifest.commands ?? []).map((command) => command.name);
		let native: NativeHost | undefined;
		// Its publishes (phase 7 specification, 13.2), with the `events` grant, written to the person's own stream.
		const events = granted.has('events')
			? lazyAppEvents({
					record,
					manifest,
					...(artifact
						? { artifact: { artifact: artifact.artifact, version: artifact.version } }
						: {}),
					local: eventsLocal || !!host.scope.appendEvents,
					rates: eventRates,
					store: host.store,
					append: host.scope.appendEvents,
				})
			: undefined;
		// A worker app (phase 7 specification, 3.1 to 3.4; D190 to D192): its view through the renderer, its handlers in a
		// handler worker, and its console's lines cut and counted, and kept by no one outside a preview (3.3).
		const worker = isWorkerManifest(manifest)
			? {
					names: workerNames(manifest),
					log: createWorkerLog({ now: () => host.clock(), keep: () => false }),
				}
			: undefined;
		const viewHost =
			record.kind === 'view' && !worker
				? createViewBroker({
						manifest,
						sandboxOrigin: deployment.sandbox_origin,
						guard: createLimitGuard(host, record.instance),
					})
				: undefined;
		const { port, nestedClient } = createAppPort({
			record,
			manifest,
			config,
			packageUrl,
			...(deployment.sandbox_origin ? { sandboxOrigin: deployment.sandbox_origin } : {}),
			host,
			ports,
			granted,
			...(stopped ? { stopped } : {}),
			admits: (command, scope, input) =>
				docCalls.isDocumentActionCommand(command)
					? docCalls.admitsCall(record.instance, command, scope, input)
					: callGrant(command, { caller: record.instance, scope } as unknown as CommandContext),
			load(): Promise<AppDefinitionV1> {
				if (native) return native.load();
				return Promise.reject(
					new LoamKernelError({
						code: 'APP_NOT_READY',
						message: `A ${record.kind} app has no module in the page`,
						suggestion: 'Only a native app is imported',
					})
				);
			},
			...(viewHost ? { view: viewHost.brokerFor } : {}),
			// Its view's broker (3.3): the renderer frame's calls through the port's routing, its console to the broker's log.
			...(worker
				? {
						worker: (call, readResource) =>
							createWorkerViewBroker({
								sandboxOrigin: deployment.sandbox_origin ?? null,
								call,
								readResource,
								log: worker.log,
								manifest,
								limits: host.limits,
							}),
					}
				: {}),
			// An installed artifact's (phase 7's section 10): its version's built files, and its store, the person's (3.7).
			...(artifact
				? {
						artifact: {
							file: (path: string) =>
								path === manifest.view?.handlers
									? artifact.bundles.handlers
									: manifest.ui?.resources?.some((resource) => resource.path === path)
										? artifact.bundles.view
										: undefined,
							...(granted.has('store')
								? {
										store: artifact.store(() => host.scope.active(), stopped),
									}
								: {}),
						},
					}
				: {}),
		});
		if (record.kind === 'native') {
			const entryPath = manifest.native?.entry;
			native = createNativeHost({
				record,
				host,
				ports,
				entryUrl: entryPath === undefined ? undefined : packageFile(packageUrl, entryPath),
				config,
				granted,
				commands: names,
				nestedClient,
				...(events ? { events } : {}),
			});
			return { port, invoke: native.invoke };
		}
		const frame: FrameHost = createFrameHost({
			record,
			host,
			ports,
			config,
			granted,
			commands: names,
			readHandlersHtml: () => port.readResource(manifest.view?.handlers ?? ''),
			visibleToApp: (name) => visibleToApp(manifest, name),
			nestedClient,
			...(events ? { events } : {}),
			// A worker app's handlers run in a handler worker, never D61's frame (3.4), serving short names (4.7).
			...(worker
				? {
						async open(admit: FrameAdmit): Promise<HandlerFrame> {
							const start = ports.openHandlerWorker;
							if (!start) throw workerUnavailable();
							const code = await port.readResource(manifest.view?.handlers ?? '');
							return start(record.instance, code, {
								admit,
								onLog: (line) => worker.log.push(line),
							});
						},
						handlerName: worker.names.short,
						ownName: worker.names.own,
					}
				: {}),
			...(artifact
				? {
						storeFor: (context: CommandContext) => artifact.storeFor(context),
						workspaceOnly: !record.scopeLevels.includes('project'),
						perScope: true,
					}
				: {}),
		});
		hosts.push(frame);
		return {
			port,
			dispose() {
				const at = hosts.indexOf(frame);
				if (at >= 0) hosts.splice(at, 1);
				void frame.dispose();
			},
			async invoke(name, input, context) {
				const result = await frame.invoke(name, input, context);
				viewHost?.notifyCall(
					name,
					input,
					result,
					context.signal,
					(context as KernelFieldContext).scope
				);
				return result;
			},
		};
	}

	/** Guard each call on the app's state, and set the state for a call into a failed app (10). */
	const gated =
		(record: AppRecord, name: string, invoke: NativeHost['invoke']) =>
		(input: unknown, context: CommandContext): Promise<CommandResult> => {
			if (record.state === 'failed' || record.state === 'loading') {
				return Promise.resolve(
					kernelFailure(
						'APP_NOT_READY',
						`The app '${record.instance}' is ${record.state}, so '${name}' cannot run`,
						record.state === 'loading'
							? 'Retry once app-instance-list says it is ready'
							: (record.error?.suggestion ?? 'Fix the app'),
						{
							retryable: record.state === 'loading',
							details: pageDecided(record.error !== undefined ? { cause: record.error.code } : {}),
						}
					)
				);
			}
			return invoke(name, input, context);
		};

	function admit(record: AppRecord, entry: ProjectionAppV1, manifest: ManifestV6) {
		const { kind } = record;
		const instanceRefusal =
			kind !== 'mounted' && entry.instance !== entry.app
				? errorOf(
						'DEPLOYMENT_INSTANCE_MISMATCH',
						`Instance \`${entry.instance}\` of a native or view app must be named \`${entry.app}\`.`,
						`Rename the table \`[apps.${entry.app}]\`. A mounted instance names itself, with \`audience\`.`
					)
				: undefined;
		if (instanceRefusal) return settle(record, 'refused', instanceRefusal);
		const parsedConfig = parseAppConfig(entry, manifest);
		if (!parsedConfig.ok) return settle(record, 'refused', parsedConfig.error);

		if (kind === 'mounted') {
			const transport = transportOf(entry, manifest);
			record.notices.push({
				code: 'MOUNT_ANNOTATIONS_UNTRUSTED',
				message: NOTICES_V1.MOUNT_ANNOTATIONS_UNTRUSTED,
			});
			if (entry.audience === 'team') {
				record.notices.push({
					code: 'TEAM_INSTANCE_SINGLE_PRINCIPAL',
					message: NOTICES_V1.TEAM_INSTANCE_SINGLE_PRINCIPAL,
				});
			}
			if (transport === 'stdio') {
				record.notices.push({ code: 'STDIO_TRUSTED_CODE', message: NOTICES_V1.STDIO_TRUSTED_CODE });
			}
			// The desktop's Rust host starts the process (phase 6 specification, 10.4); no other host can.
			if (transport === 'stdio' && deployment.host?.kind !== 'desktop') {
				return settle(
					record,
					'failed',
					errorOf(
						'MOUNT_TRANSPORT_UNAVAILABLE',
						'A browser host cannot start a process, so a `stdio` instance cannot run here.',
						'Use `http`, or the desktop or hosted lane.'
					)
				);
			}
			// Its commands arrive with `startInstances`, in the background after first paint (7.3).
			record.state = 'loading';
			record.mounted = createMountedHost({
				record,
				entry,
				manifest,
				host,
				ports,
				commands,
				owners,
				relayed: deployment.host?.kind === 'hosted',
				identity: createEngineIdentity({
					entry: entry as { caller_identity?: unknown; plugin?: unknown },
					record,
					store: host.store,
					workspace: deployment.workspace.id,
					source: deployment.identity?.mode === 'provider' ? 'provider' : 'local',
					relayed: deployment.host?.kind === 'hosted',
					appOf: (instance) => records.get(instance)?.app,
				}),
			});
			hosts.push(record.mounted);
			records.set(record.instance, record);
			return undefined;
		}

		const held = (manifest.commands ?? []).find((command) => host.taken.has(command.name));
		if (held) {
			return settle(
				record,
				'refused',
				errorOf(
					'APP_COMMAND_CONFLICT',
					`The shell already holds the command \`${held.name}\`.`,
					'Rename the command, or the app.',
					{ command: held.name }
				)
			);
		}

		const packageUrl = packageUrlOf(entry);
		// The parsed config, never the raw input, so an own `__proto__` key Zod dropped never reaches the app (#871).
		const { config } = parsedConfig;
		const granted = new Set(
			record.detail.grants.filter((grant) => grant.served).map((grant) => grant.name)
		);
		const { port, invoke } = hostFor(record, manifest, packageUrl, config, granted);
		let definitions: AnyZodCommandDefinition[];
		try {
			definitions = (manifest.commands ?? []).map((command: ManifestCommand) =>
				defineAppCommand(
					// The deployer's word over the manifest's (phase 5 specification, 9.1): `kindRefusal` let only `false` by.
					entry.commands && Object.hasOwn(entry.commands, command.name)
						? { ...command, expose: { ...command.expose, apps: false } }
						: command,
					manifest.plugin.version,
					gated(record, command.name, invoke)
				)
			);
		} catch (cause) {
			return settle(
				record,
				'refused',
				errorOf(
					'MANIFEST_INPUT_SCHEMA_INVALID',
					`A command's schema cannot be used: ${cause instanceof Error ? cause.message : String(cause)}`,
					'Use the JSON Schema keywords `loam app check` accepts.'
				)
			);
		}

		for (const definition of definitions) {
			commands.push(definition);
			owners.set(definition.name, {
				app: entry.app,
				instance: entry.instance,
				needsInput: needsInput(definition.jsonSchema),
				// A version 3 manifest's command another app may call under its grant (phase 5 specification, 9.1).
				...(definition.expose?.apps === true ? { apps: true as const } : {}),
			});
		}
		const needing = new Map(
			definitions.map((definition) => [definition.name, definition.jsonSchema])
		);
		for (const binding of manifest.ui?.surfaces?.keybindings ?? []) {
			const { chord, command } = binding;
			// Keys another app holds, the same or a sequence on the same first chord (phase 4 specification, 8.1).
			const collide = rest.keysCollide ?? ((a: string, b: string) => a === b);
			const held = [...chords.keys()].find((each) => collide(each, chord));
			const holder = held === undefined ? undefined : chords.get(held);
			if (holder !== undefined) {
				record.notices.push({
					code: 'KEYBINDING_CONFLICT',
					message: `The chord ${chord} is held by \`${holder}\`, so this app's binding is refused. Choose another chord.`,
				});
			} else if (needsInput(needing.get(command))) {
				// The shape and the validator's parse of `{}`, as `ui.new`'s rule decides it (documents specification, 2.1).
				record.notices.push({
					code: 'KEYBINDING_NEEDS_INPUT',
					message: `The chord ${chord} is not bound: \`${command}\` needs input, and a chord runs only a command that does not.`,
				});
			} else {
				chords.set(chord, entry.instance);
				const when = (binding as { when?: string }).when;
				keybindings.push({
					chord,
					command,
					instance: entry.instance,
					...(when !== undefined ? { when } : {}),
				});
			}
		}
		record.port = port;
		record.commands = definitions.map((definition) => definition.name);
		records.set(entry.instance, record);

		// A host that cannot start a worker offers no worker app (3.6): nothing falls back to a frame.
		if (isWorkerManifest(manifest) && !ports.openHandlerWorker) {
			record.state = 'failed';
			record.error = errorOf(
				'APP_WORKER_UNAVAILABLE',
				'This shell cannot start a worker app',
				'Use another browser or the desktop'
			);
		}
		if (kind === 'view') {
			const origin = deployment.sandbox_origin;
			const sandboxOrigin = origin ? originOf(origin) : undefined;
			if (sandboxOrigin === undefined || sandboxOrigin === shellOrigin) {
				record.state = 'failed';
				record.error = errorOf(
					'VIEW_SANDBOX_ORIGIN_INVALID',
					origin
						? "The sandbox's origin is the shell's own, and a view needs a second one."
						: 'A view app needs a sandbox on a second origin.',
					'Deploy `dist/sandbox/` on a second origin and set `[sandbox] origin`.'
				);
			}
		}
	}

	// Each package's check, which is pure, so it runs before the entries do. What a schema refused is mapped by the
	// manifest's `refusals`, which loads only when a manifest needs it (#3143). A check that threw, or a mapping that
	// did not load, refuses that app alone, through `loadEntry`'s catch (D66).
	const checks = raws.map((raw) => {
		if (raw.unavailable !== undefined) return undefined;
		try {
			return { check: checkManifest(raw.raw) };
		} catch (thrown) {
			return { thrown };
		}
	});
	const mapping = checks.some(
		(checked) => checked?.check !== undefined && 'schemaErrors' in checked.check
	)
		? await loadRefusals().then(
				(module) => ({ module }),
				(thrown: unknown) => ({ thrown })
			)
		: undefined;
	const readOf = (index: number): ManifestRead | undefined => {
		const checked = checks[index];
		if (checked === undefined) return undefined;
		const { check, thrown } = checked;
		if (check === undefined) throw thrown;
		if (!('schemaErrors' in check)) return check;
		if (mapping === undefined || 'thrown' in mapping) throw mapping?.thrown;
		return mapping.module.manifestRefused(check);
	};

	/** One entry, in deployment order. */
	const loadEntry = (entry: ProjectionAppV1, index: number) => {
		const raw = raws[index] as { raw?: unknown; unavailable?: string };
		const read = readOf(index);
		const manifest = read?.ok ? read.manifest : undefined;
		const { initial, declared } = firstLayout(manifest);
		// Its own record, and each project's that stage A cloned from its boot record: the manifest wins in
		// every one (phase 2 specification, 2.2).
		for (const name of layoutNamesOf(host, entry.instance)) {
			host.state.registerAppLayout(name, initial, declared);
		}
		// Every entry claims its domain, whatever else refuses it, as `deployment check` has it (D66).
		const mounted = manifest
			? manifest.plugin.kind === 'mounted'
			: mountedKeyOf(entry, MOUNTED_KEYS) !== undefined;
		const claim = mounted ? domains.claimPrefix(entry, manifest) : domains.claimApp(entry);

		if (read === undefined) {
			settle(
				baseRecord(entry, undefined, undefined, source),
				'refused',
				errorOf(
					'APP_PACKAGE_UNAVAILABLE',
					`The package of \`${entry.instance}\` cannot be read: ${raw.unavailable}`,
					'Run `loam deployment write`, which copies each package.'
				)
			);
			return;
		}
		if (!read.ok) {
			const rawKind = (raw.raw as { plugin?: { kind?: unknown } } | undefined)?.plugin?.kind;
			const record = baseRecord(entry, undefined, rawKind, source);
			record.warnings.push(...read.warnings);
			settle(record, 'refused', refusalError(read.refusals));
			return;
		}
		const admitted = read.manifest;
		const record = baseRecord(entry, admitted, undefined, source);
		record.warnings.push(...read.warnings);
		const refusal = kindRefusal(entry, admitted) ?? claim;
		if (refusal) {
			settle(record, 'refused', refusal);
			return;
		}
		admit(record, entry, admitted);
	};
	deployment.apps.forEach((entry, index) => {
		try {
			loadEntry(entry, index);
		} catch (cause) {
			// One app's failure never stops the shell or another app (D66).
			settle(
				baseRecord(entry, undefined, undefined, source),
				'refused',
				errorOf(
					'MANIFEST_INVALID',
					`The app could not be read: ${cause instanceof Error ? cause.message : String(cause)}`,
					'Run `loam app check` on it.'
				)
			);
		}
	});

	const docCalls = createDocumentCallController({ records, host });

	/**
	 * `createAppCallRegistry`'s grant check (phase 5 specification, 9.1's step 2; #882), read live: the caller a loaded app,
	 * enabled, holding the grant; the callee another loaded instance, enabled; `[[calls]]` naming the command by its
	 * app (or `[[calls]].documents` naming a live, opted-in document type for one of the six shell document mutations);
	 * the command's `expose.apps`, which AFD checks too. An admitted call marks its `ADMISSION` holder, so the port
	 * journals only a denial (step 3).
	 */
	function callGrant(command: string, context: CommandContext): boolean {
		const caller = (context as KernelFieldContext).caller;
		if (typeof caller !== 'string') return false;
		const project = (context as { scope?: { project?: unknown } }).scope?.project;
		const projectId = typeof project === 'string' ? project : undefined;
		const docAction = docCalls.actionOf(command);
		if (docAction !== undefined) {
			if (!docCalls.hasAnyGrant(caller, docAction, projectId, context)) return false;
			const holder = (context as unknown as Record<symbol, AdmissionV1 | undefined>)[ADMISSION];
			if (holder) holder.admitted = true;
			return true;
		}
		const from = records.get(caller);
		const callee = owners.get(command);
		if (from?.manifest === undefined || from.state !== 'ready' || callee === undefined)
			return false;
		const target = records.get(callee.instance);
		if (target?.state !== 'ready') return false;
		if (docCalls.isDisabled(caller, context) || docCalls.isDisabled(callee.instance, context))
			return false;
		// Enabled in the call's scope (9.1's step 2): the callee opens there, by its levels and its project list.
		if (!host.scope.opensIn(callee.instance, target.scopeLevels, projectId)) return false;
		const granted = new Set(
			from.detail.grants.filter((grant) => grant.served).map((grant) => grant.name)
		);
		// One only a person may run is open to no app (#6402): the port tells an app that was given it so, and refuses it.
		const asked = callee.peopleOnly ? { ...callee, apps: true as const } : callee;
		if (!appCallGranted(asked, command, caller, granted, from.manifest.calls)) return false;
		const holder = (context as unknown as Record<symbol, AdmissionV1 | undefined>)[ADMISSION];
		if (holder) holder.admitted = true;
		return true;
	}

	const packEntries =
		deployment.deployment_version === 5 && 'packs' in deployment && Array.isArray(deployment.packs)
			? deployment.packs
			: [];
	if (packEntries.length > 0 && ports && host.onPacks) {
		const { loadPackManifests } = await import('./packs-loader.js');
		host.onPacks(await loadPackManifests(packEntries, ports));
	}

	/** One installed version's life in this shell (phase 7's section 10). */
	interface InstalledLife {
		/** Its host's teardown. */
		end(): void;
		/** Its calls still running. */
		running: number;
		/** Why it may no longer be used, asked of the store again. */
		ask(): Promise<CommandResult<never> | undefined>;
		/**
		 * Set once this version may no longer be used: it was revoked (10.6), or another took its place or it was removed,
		 * here or in another window (D266). Its commands, its port's calls, its store and its events all read this one, and
		 * answer `refusal`; `now` answers its running calls too, which finish otherwise.
		 */
		over?: { refusal: CommandResult<never>; now: boolean };
	}
	const installed = new Map<string, InstalledLife>();
	/** The artifact each installed instance is of (phase 7's 10.7): only another version of it may take its place. */
	const artifactOf = new Map<string, string>();

	/**
	 * Unload an installed artifact: its commands, its owner rows, its handler worker and its record. A later version
	 * taking its place (`replaced`) keeps the app open.
	 */
	function uninstallArtifact(instance: string, rebuild = true, replaced = false): boolean {
		const record = records.get(instance);
		const life = installed.get(instance);
		if (record?.source !== 'artifact' || !life) return false;
		const names = new Set(record.commands);
		for (let index = commands.length - 1; index >= 0; index--)
			if (names.has((commands[index] as AnyZodCommandDefinition).name)) commands.splice(index, 1);
		for (const name of names) owners.delete(name);
		records.delete(instance);
		installed.delete(instance);
		artifactOf.delete(instance);
		// A draining stop's running calls finish first (D207), its host ending after the last.
		if (!life.over || life.over.now || life.running === 0) life.end();
		life.over ??= {
			refusal: kernelFailure(
				'APP_VERSION_NOT_FOUND',
				`This version of '${instance}' is no longer installed`,
				'Open the app again'
			),
			now: false,
		};
		// The shell no longer shows an app it does not hold.
		if (!replaced && host.state.activeApp() === instance) host.state.setActiveApp(null);
		if (rebuild) host.setCommands(commands);
		return true;
	}

	/**
	 * Load an artifact's version as a worker app of source `artifact` (phase 7 specification, section 10, 3.1, 3.7;
	 * D190, D221), in place of an earlier version of the same artifact. Its id, domains and commands may be no other
	 * app's: the artifact is the one refused (5.3).
	 */
	function checkArtifactInstall(
		spec: Pick<ArtifactInstallSpecV1, 'instance' | 'manifest' | 'bundles'> & { artifact?: string }
	): CommandResult<never> | undefined {
		const manifest = spec.manifest as ManifestV6;
		const refuse = (code: LoamKernelErrorCode, message: string, suggestion: string) =>
			kernelFailure(code, message, suggestion) as CommandResult<never>;
		if (!isWorkerManifest(manifest) || spec.bundles.handlers === undefined)
			return refuse(
				'APP_RUNTIME_REFUSED',
				`The version of '${spec.instance}' is not a worker app`,
				'Set `runtime = "worker"` in `[view]`, with `kind = "view"`, and publish again'
			);
		if (!ports.openHandlerWorker)
			return refuse(
				'APP_WORKER_UNAVAILABLE',
				'This shell cannot start a worker app',
				'Use another browser or the desktop'
			);
		const instance = spec.instance;
		// 5.3: the instance id is the plugin id, and `plugin.domains` is `[plugin.id]` (D59).
		if (
			manifest.plugin.id !== instance ||
			(manifest.plugin.domains ?? []).some((domain) => domain !== instance)
		)
			return refuse(
				'APP_INSTANCE_CONFLICT',
				`The manifest's plugin id and domains must be the artifact's id '${instance}'`,
				`Set plugin.id to '${instance}' and plugin.domains to ['${instance}'], then run app-check`
			);
		const names = new Set([instance, ...(manifest.plugin.domains ?? [])]);
		const held = [...records.values()].find(
			(record) =>
				record.instance !== instance &&
				[record.instance, record.app, ...(record.manifest?.plugin.domains ?? [])].some((name) =>
					names.has(name)
				)
		);
		const own = records.get(instance);
		// Step 12 (10.7): a loaded app of another artifact keeps its id; the same artifact's earlier version gives it up.
		const other = artifactOf.get(instance);
		if (
			held ||
			(own !== undefined && own.source !== 'artifact') ||
			(spec.artifact !== undefined && other !== undefined && other !== spec.artifact) ||
			[...names].some((name) => SHELL_DOMAINS_V3.includes(name))
		)
			return refuse(
				'APP_INSTANCE_CONFLICT',
				`The id '${instance}' is held by the loaded app '${held?.instance ?? instance}'`,
				'Rename the artifact in the builder'
			);
		const taken = (manifest.commands ?? []).find(
			(command) =>
				host.taken.has(command.name) ||
				(owners.get(command.name) !== undefined && owners.get(command.name)?.instance !== instance)
		);
		if (taken)
			return refuse(
				'APP_COMMAND_CONFLICT',
				`The command '${taken.name}' is held by the shell or another app`,
				'Rename the command, or the app'
			);
		return undefined;
	}

	function installArtifact(
		spec: ArtifactInstallSpecV1,
		rebuild = true
	): CommandResult<{ instance: string }> {
		const refused = checkArtifactInstall(spec);
		if (refused) return refused;
		const manifest = spec.manifest as ManifestV6;
		const instance = spec.instance;
		const own = records.get(instance);
		const entry = { instance, app: instance, package: '' } as ProjectionAppV1;
		const record = baseRecord(entry, manifest, undefined, 'artifact');
		const granted = new Set(
			record.detail.grants.filter((grant) => grant.served).map((grant) => grant.name)
		);
		// A stopped one (10.6) starts no worker: its commands stay registered and each answers its refusal.
		let dispose: (() => void) | undefined;
		const life: InstalledLife = {
			running: 0,
			ask: () => stopNow(),
			end() {
				const ending = dispose;
				dispose = undefined;
				ending?.();
			},
			...(spec.stopped ? { over: { refusal: spec.stopped, now: true } } : {}),
		};
		// Read afresh at each step: a stop may land while a call awaits.
		const over = () => life.over;
		/**
		 * What the store answered of this install: another window replaced or removed it, so it is over here too. Its first
		 * end stands, but for a revocation, which ends one replaced before it as well (10.6): its port, its commands and its
		 * place in main then say the same.
		 */
		const heard = (refusal: CommandResult<never> | undefined) => {
			const code = refusal?.error?.code;
			if (code === 'APP_VERSION_REVOKED') {
				if (installed.get(instance) !== life)
					life.over = { refusal: refusal as never, now: over()?.now === true };
				else if (over()?.refusal.error?.code !== code)
					stopArtifact(instance, spec.artifact, refusal as CommandResult<never>, false);
				return refusal;
			}
			if (code === 'APP_VERSION_NOT_FOUND' && !over())
				halt(record, life, refusal as CommandResult<never>, false);
			return over()?.refusal ?? refusal;
		};
		const stopNow = async () => {
			const ended = over()?.refusal;
			if (ended && ended.error?.code !== 'APP_VERSION_NOT_FOUND') return ended;
			return heard(await spec.stopNow?.());
		};
		const made = spec.stopped
			? undefined
			: hostFor(record, manifest, '', {}, granted, spec, stopNow);
		const { port, invoke } = made ?? {};
		dispose = made?.dispose;
		let definitions: AnyZodCommandDefinition[];
		try {
			// Only the person it is installed for runs it, and only while its install stands and is not stopped (section 10,
			// 10.6): a call running when it is stopped now answers the stop's refusal, and its host ends after the last.
			const admitted: NativeHost['invoke'] = async (name, input, context) => {
				if (over() || !invoke) return (await stopNow()) as CommandResult<never>;
				const refused = heard(await spec.admit?.(context));
				if (refused) return refused;
				life.running++;
				try {
					const result = await invoke(name, input, context);
					return over()?.now ? (over()?.refusal as CommandResult<never>) : result;
				} catch (cause) {
					const ended = over();
					if (ended?.now) return ended.refusal;
					throw cause;
				} finally {
					if (--life.running === 0 && over()) life.end();
				}
			};
			definitions = (manifest.commands ?? []).map((command) => {
				const definition = defineAppCommand(
					command,
					manifest.plugin.version,
					gated(record, command.name, admitted)
				);
				return spec.describe && command.input_schema !== undefined
					? {
							...definition,
							jsonSchema: spec.describe(command.input_schema) as typeof definition.jsonSchema,
						}
					: definition;
			});
		} catch (cause) {
			life.end();
			return kernelFailure(
				'APP_RUNTIME_REFUSED',
				`A command's schema cannot be used: ${cause instanceof Error ? cause.message : String(cause)}`,
				'Run app-check on the draft and publish again'
			);
		}
		if (own) uninstallArtifact(instance, false, true);
		const { initial, declared } = firstLayout(manifest);
		for (const name of layoutNamesOf(host, instance))
			host.state.registerAppLayout(name, initial, declared);
		for (const definition of definitions) {
			commands.push(definition);
			owners.set(definition.name, {
				app: instance,
				instance,
				needsInput: needsInput(definition.jsonSchema),
			});
		}
		if (port) record.port = port;
		if (spec.stopped) {
			record.state = 'refused';
			record.error = spec.stopped.error;
		}
		record.commands = definitions.map((definition) => definition.name);
		records.set(instance, record);
		installed.set(instance, life);
		artifactOf.set(instance, spec.artifact);
		if (rebuild) host.setCommands(commands);
		spec.loaded?.();
		return { success: true, data: { instance } };
	}

	/** End one version's use: its commands stay registered, refusing, and the page lets go of the port it was made with. */
	function halt(
		record: AppRecord,
		life: InstalledLife,
		refusal: CommandResult<never>,
		now: boolean
	): void {
		life.over = { refusal, now: now || life.over?.now === true };
		record.state = 'refused';
		record.error = refusal.error;
		record.port = undefined;
		if (life.over.now || life.running === 0) life.end();
		host.setCommands(commands);
	}

	/** Phase 7's 10.6: stop a loaded install, which stays registered, refusing, and leaves every list. */
	function stopArtifact(
		instance: string,
		artifact: string,
		refusal: CommandResult<never>,
		now: boolean
	): boolean {
		const record = records.get(instance);
		const life = installed.get(instance);
		// Another app may have its id since: a deleted one's name is free again.
		if (!record || !life || artifactOf.get(instance) !== artifact) return false;
		// Its open view closes (10.6). One another window replaced keeps its view: its person may be typing there (5.5).
		if (host.state.activeApp() === instance) host.state.setActiveApp(null);
		halt(record, life, refusal, now);
		return true;
	}

	// The artifact versions installed for the shell's person (phase 7's section 10), loaded with the deployment's apps,
	// so the boot's settle of autonomy rows sees them. One that cannot load is left out, never the shell (D66).
	// Awaited only when the builder gives them, so a deployment without it boots with the same turns as before.
	let installs: readonly ArtifactInstallSpecV1[] = [];
	if (host.scope.installed)
		try {
			installs = await host.scope.installed();
		} catch {}
	for (const spec of installs) installArtifact(spec, false);

	const ops = createOperations(records, host, commands);

	/** A connected mounted instance enabled where `scope` is (9.3), or the refusal that says why not. */
	function mountedIn(instance: string, scope: ScopeV1): MountedHost | CommandResult<never> {
		const record = records.get(instance);
		if (record?.kind !== 'mounted' || !record.mounted)
			return kernelFailure(
				'APP_NOT_FOUND',
				`There is no mounted instance '${instance}'`,
				'Open a mounted instance this deployment lists'
			);
		if (host.scope.workspaceApps.get(instance)?.overrides.enabled === false)
			return kernelFailure(
				'APP_DISABLED',
				`The app '${instance}' is disabled in this workspace`,
				`Enable it with workspace-app-set { instance: "${instance}", enabled: true }`
			);
		// Enabled where the target is (9.3): its levels and, for a mounted entry, its project list.
		if (!host.scope.opensIn(instance, record.scopeLevels, scope.project))
			return kernelFailure(
				'SCOPE_PROJECT_REQUIRED',
				scope.project === undefined
					? 'Open a project first'
					: `The app '${instance}' is not available in this project`,
				'Run scope-set'
			);
		return record.mounted;
	}

	const people = peopleOnlyGate(owners);

	return {
		...ops,
		installArtifact,
		checkArtifactInstall,
		uninstallArtifact: (instance) => uninstallArtifact(instance),
		stopArtifact,
		recheckArtifact: async (instance) => installed.get(instance)?.ask(),
		deployed: (instance) => (records.get(instance)?.source ?? 'artifact') !== 'artifact',
		storeQuota: host.storeQuota,
		commands,
		owners,
		keybindings,
		appCallRegistry: (given, options) =>
			createAppCallRegistry(docCalls.wrapCommands(given), { ...options, callGrant }),
		// First what only a person may run (#6402), so nobody is asked for a call that no answer could let through.
		documentAppsGate: (name, input, context, next) =>
			people.gate(name, input, context, () => docCalls.gate(name, input, context, next)),
		keptFrom: people.keptFrom,
		documentCallAllowed: docCalls.allowed,
		async documentAppAsk(name, context, isActive) {
			const { peopleOnly, instance } = owners.get(name) ?? {};
			const command = peopleOnly && commands.find((each) => each.name === name);
			return command
				? peopleOnlyAsk(command, context, instance as string)
				: docCalls.inactivePrompt(name, context, isActive);
		},
		callsGranted(caller, command) {
			const detail = ops.detail(caller);
			let calls: ReturnType<AppsRuntime['port']>['manifest']['calls'];
			try {
				calls = ops.port(caller).manifest.calls;
			} catch {
				return false;
			}
			const granted = new Set(
				detail.success
					? (detail.data?.grants ?? []).filter((each) => each.served).map((each) => each.name)
					: []
			);
			return appCallGranted(owners.get(command), command, caller, granted, calls);
		},
		// `shell-open`'s mounted view (phase 5 specification, 9.3): a connected instance enabled here, read by its host.
		taskHost(instance) {
			const record = records.get(instance);
			return record?.kind === 'mounted' ? record.mounted?.tasks : undefined;
		},
		download: ports.download,
		modelKeys: ports.modelKeys,
		async mountedView(instance, uri, scope) {
			const mounted = mountedIn(instance, scope);
			return 'success' in mounted ? mounted : mounted.view(uri);
		},
		async mountedAsset(instance, uri, scope) {
			const mounted = mountedIn(instance, scope);
			return 'success' in mounted ? mounted : mounted.asset(uri);
		},
		async mountedCall(instance, params, scope, own) {
			const mounted = mountedIn(instance, scope);
			return 'success' in mounted ? toolCallResult(mounted) : mounted.viewCall(params, scope, own);
		},
		mountedSubscriptions(instance, scope, options) {
			const mounted = mountedIn(instance, scope);
			if ('success' in mounted) return mounted;
			return mounted.subscriptions(scope, {
				...options,
				// Re-check workspace enablement and project availability on every admission, delivery,
				// and settled command so disabling an instance immediately revokes open watches (T32).
				live: () => options.live() && !('success' in mountedIn(instance, scope)),
			});
		},
		async dispose() {
			await Promise.allSettled(hosts.map((held) => held.dispose()));
		},
	};
}
