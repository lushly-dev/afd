/**
 * @fileoverview What the app commands do once a deployment is loaded (phase 1 specification, 9.1 and
 * section 8), and the two internal commands the port refuses through, in the lazy chunk.
 */

import { type CommandError, type CommandResult, failure, success } from '@lushly-dev/afd-core';
import { callNotGranted } from '@lushly-dev/afd-core/internal/app-calls';
import {
	type AnyZodCommandDefinition,
	defineCommandWithSchema,
} from '@lushly-dev/afd-server/define';
import {
	inRail,
	type ManifestRefusal,
	type ManifestV6,
	type ProjectionAppV1,
	typeHolders,
} from '@lushly-dev/loam-manifest';
import * as z from 'zod/mini';
import {
	type AppCommandRowV1,
	type AppSpecialistRuntimeV1,
	type AppsRuntime,
	unknownApp,
} from '../apps-runtime.js';
import { kernelFailure, LoamKernelError } from '../errors.js';
import { appLayoutId, firstLayoutOf } from '../layout.js';
import { shellModalOpen } from '../overlays/store.js';
import type {
	AppBaseState,
	AppDetail,
	AppInstance,
	AppKind,
	AppPort,
	AppSelection,
	AppSummary,
} from '../types.js';
import { type OfferingApps, offeredOf } from './connected-offer.js';
import { declaredPartsOf } from './entry.js';
import { boundRecorded, type MountedHost } from './mounted.js';
import { giveWay, shownSpecialist, specialistsOf } from './specialists.js';
import { type AppsHost, layoutNamesOf } from './types.js';

/** One entry of the deployment, whatever became of it. */
export interface AppRecord {
	readonly instance: string;
	readonly app: string;
	readonly kind: AppKind;
	/**
	 * Where its code comes from, set where it is loaded (phase 7 specification, 3.1; D190): a deployment's app list, the
	 * desktop's owner through the trusted host, or the workspace store. An `artifact` app always runs as a worker app.
	 */
	readonly source: 'deployment' | 'host' | 'artifact';
	readonly title: string;
	readonly icon: string;
	readonly order: number;
	/** The levels it serves (phase 2 specification, 2.2). */
	readonly scopeLevels: Array<'workspace' | 'project'>;
	readonly entry: ProjectionAppV1;
	/** Absent when the manifest was refused or could not be read. */
	readonly manifest?: ManifestV6;
	port?: AppPort;
	/** A mounted `http` instance's discovery and calls. */
	mounted?: MountedHost;
	state: AppBaseState;
	error?: CommandError;
	readonly warnings: ManifestRefusal[];
	readonly notices: Array<{ code: string; message: string }>;
	/** The fields of `app-get` that a manifest fixes. */
	readonly detail: Pick<
		AppDetail,
		| 'version'
		| 'trust'
		| 'trustLine'
		| 'surfaces'
		| 'compositions'
		| 'grants'
		| 'contexts'
		| 'skills'
	>;
	/** The specialists its manifest declares, with their instructions and compiled validators; {@link specialistsOf} says which are live (9.5). */
	readonly specialistDefs: readonly AppSpecialistRuntimeV1[];
	/** Its commands' full names, empty when refused. */
	commands: readonly string[];
	/** The status items the manifest declares. */
	readonly statusItemIds: ReadonlySet<string>;
	/**
	 * Not persisted: `app-selection-set` sets one per scope, keyed as {@link statusKey} keys a status value,
	 * so a late call of a surface made in Atlas cannot select under Beacon; leaving the app, or any change of
	 * scope, clears them (4.4; phase 2 specification, 7.4).
	 */
	readonly selections: Map<string, AppSelection>;
	/** Keyed by {@link statusKey}: a value is per instance and scope (7.6). */
	readonly statusValues: Map<string, string>;
}

const unselect = (record: AppRecord): void => record.selections.clear();

/**
 * The selection made in `project`'s scope. None reads at the level a selection there defaults to: the
 * project's for an app that takes one in a project, the workspace's for an app that takes it, else the
 * project's, so a first selection's undo names a level the app has (7.4).
 */
const selectionOf = (record: AppRecord, project: string | undefined): AppSelection =>
	record.selections.get(statusKey(record, project, '')) ?? {
		id: null,
		level:
			project !== undefined && record.scopeLevels.includes('project')
				? 'project'
				: record.scopeLevels.includes('workspace')
					? 'workspace'
					: 'project',
	};

/**
 * A status value's key: the project, for an app that takes one, then the item's id. An app that does not
 * take a project keeps one value, as its calls are narrowed to the workspace (3.4).
 */
const statusKey = (record: AppRecord, project: string | undefined, id: string): string =>
	`${record.scopeLevels.includes('project') ? (project ?? '') : ''}/${id}`;

/** The values set in `project`'s scope, by item id. */
function statusOf(record: AppRecord, project: string | undefined): Record<string, string> {
	const prefix = statusKey(record, project, '');
	return Object.fromEntries(
		[...record.statusValues]
			.filter(([key]) => key.startsWith(prefix))
			.map(([key, value]) => [key.slice(prefix.length), value])
	);
}

/** Its state, `gated` while its app's experiment holds a ready app out (phase 4 specification, 5.3). */
const stateOf = (record: AppRecord, host: Pick<AppsHost, 'gate'>): AppBaseState =>
	record.state === 'ready' && host.gate?.gated(record.instance) === true ? 'gated' : record.state;

/**
 * Each gate of the app and its surfaces, open or not for the person (5.3, A-P1-2); a settings section's gate is
 * `setting-schema-get`'s, which leaves a closed section out.
 */
function gatesOf(
	record: AppRecord,
	host: Pick<AppsHost, 'gate'>
): Record<string, { experiment: string; open: boolean }> {
	const gates: Record<string, { experiment: string; open: boolean }> = {};
	const named = (value: unknown): value is string => typeof value === 'string';
	const app = (record.manifest?.app as { requires_experiment?: unknown } | undefined)
		?.requires_experiment;
	if (named(app)) gates.app = { experiment: app, open: host.gate?.open(app) === true };
	const surfaces = (record.manifest?.ui?.surfaces ?? {}) as Record<
		string,
		{ requires_experiment?: unknown } | undefined
	>;
	for (const [surface, declared] of Object.entries(surfaces)) {
		const experiment = (declared as { requires_experiment?: unknown } | undefined)
			?.requires_experiment;
		if (named(experiment))
			gates[surface] = { experiment, open: host.gate?.open(experiment) === true };
	}
	return gates;
}

function summaryOf(
	record: AppRecord,
	host: Pick<AppsHost, 'gate'>,
	rail: boolean
): AppSummary & { state: AppBaseState } {
	return {
		instance: record.instance,
		app: record.app,
		title: record.title,
		kind: record.kind,
		icon: record.icon,
		order: record.order,
		state: stateOf(record, host),
		...(record.error !== undefined ? { error: record.error } : {}),
		scopeLevels: [...record.scopeLevels],
		rail,
		// The kernel reads it against the active scope (phase 2 specification, 7.1).
		available: true,
	};
}

/** A mounted record as `app-instance-list` reports it: never a location or a credential. */
function instanceOf(record: AppRecord, host: AppsHost): AppInstance {
	const { entry, mounted } = record;
	return {
		instance: record.instance,
		app: record.app,
		prefix: entry.prefix ?? record.manifest?.mount?.prefix ?? record.instance,
		audience: entry.audience ?? 'person',
		transport: entry.transport ?? record.manifest?.mount?.transport ?? 'http',
		state: record.state,
		...(mounted?.trusted() ? { trusted: true as const } : {}),
		commands: record.commands.length,
		hidden: record.commands.length - host.commandRows(record.instance).length,
		...(mounted?.reading.protocolVersion !== undefined
			? { protocolVersion: mounted.reading.protocolVersion }
			: {}),
		...(mounted?.reading.toolStrategy !== undefined
			? { toolStrategy: mounted.reading.toolStrategy }
			: {}),
		...(mounted?.reading.plainMcp === true ? { plainMcp: true as const } : {}),
		...(mounted?.reading.views && mounted.reading.views.length > 0
			? { views: mounted.reading.views.map((view) => ({ ...view })) }
			: {}),
		...(mounted?.reading.discoveredAt !== undefined
			? { discoveredAt: mounted.reading.discoveredAt }
			: {}),
		...(record.error !== undefined ? { error: record.error } : {}),
		warnings: [...record.warnings, ...(mounted?.reading.warnings ?? [])].map(
			({ code, message }) => ({ code, message })
		),
		notices: [...record.notices],
	};
}

type Operations = Omit<AppsRuntime, 'commands' | 'owners' | 'keybindings' | 'dispose'>;

/** A refused instance is not there to discover, and stays out of `startInstances`. */
const startable = (record: AppRecord): boolean =>
	record.kind === 'mounted' && record.state !== 'refused';

export function createOperations(
	records: ReadonlyMap<string, AppRecord>,
	host: AppsHost,
	/** Every app's commands, as they are now. */
	commands: AppsRuntime['commands']
): Operations {
	const { state, overlays } = host;
	const enabled = (record: AppRecord) =>
		host.scope.workspaceApps.get(record.instance)?.overrides.enabled !== false;
	/** Only a ready app that is turned on has any (phase 5 specification, 9.5). */
	const liveSpecialists = (record: AppRecord) =>
		stateOf(record, host) === 'ready' && enabled(record) ? specialistsOf(record) : [];

	const ordered = () =>
		[...records.values()].sort((a, b) => a.order - b.order || (a.instance < b.instance ? -1 : 1));
	const mountedManifest = (instance: string) => {
		const record = records.get(instance);
		return record?.kind === 'mounted' && record.state !== 'refused' ? record.manifest : undefined;
	};
	/**
	 * Which apps have a place in the rail (D272). One whose type another instance has, or whose commands Loam found that it
	 * does not run, has no line in New, so it keeps its icon. What Loam found stands while the app is away, so an icon does
	 * not come and go with a connection.
	 */
	const rails = (): ((record: AppRecord) => boolean) => {
		const holders = typeHolders(
			ordered().filter(
				(record) =>
					// As the registry of types reads the apps (`document-types.ts`).
					enabled(record) &&
					record.state !== 'refused' &&
					stateOf(record, host) !== 'gated' &&
					(record.state !== 'failed' || record.kind === 'mounted')
			)
		);
		const found = ordered().map(({ instance, title, state, mounted }) => ({
			instance,
			title,
			state: mounted?.reading.discoveredAt ? ('ready' as const) : state,
		}));
		const apps: OfferingApps = {
			commands,
			mountedManifest,
			owners: host.owners(),
			summaries: () => found,
		};
		return ({ instance, manifest, state }) =>
			inRail(
				manifest,
				state !== 'refused' &&
					((type) =>
						// One that is turned off, and whose type nobody else has, is as it will be once it is on.
						(holders.get(type.id) ?? instance) === instance &&
						offeredOf(apps, { instance, connected: type }).can.includes('create'))
			);
	};

	/**
	 * Leave the active app (section 8): atomically and before the next app's surfaces render, its
	 * overlays close and its selection clears. A shell-owned modal stays and refuses the switch.
	 */
	function leaveActive(): CommandResult<never> | undefined {
		if (shellModalOpen(overlays)) {
			return kernelFailure(
				'OVERLAY_MODAL_BUSY',
				"The shell's modal is open, so the app cannot change",
				'Close the modal first',
				{ retryable: true }
			);
		}
		const previous = state.activeApp();
		// Every popover closes on a switch, the first app opened from a shell section's included (6.1; the review's 7).
		overlays.closeForSwitch(previous);
		if (previous !== null) {
			const record = records.get(previous);
			if (record) unselect(record);
		}
		return undefined;
	}

	return {
		port(instance) {
			const record = records.get(instance);
			if (record?.port) return record.port;
			throw new LoamKernelError(
				record
					? {
							code: 'APP_NOT_READY',
							message: `The app '${instance}' has no port: it is ${record.state}, with no commands`,
							suggestion: record.error?.suggestion ?? 'Fix the app',
						}
					: {
							code: 'APP_NOT_FOUND',
							message: `No app instance '${instance}' is deployed`,
							suggestion: 'List the instances with app-list',
						}
			);
		},
		reconcileLayouts() {
			// Every record of each instance: its own, and each project's (phase 2 specification, 7.6).
			// A surface whose experiment gate is closed is undeclared, so `layout-set` refuses to open an empty part (#2112).
			for (const record of records.values()) {
				const gates = gatesOf(record, host);
				const parts = declaredPartsOf(record.manifest).filter(
					(part) => gates[part]?.open !== false
				);
				const { initial, declared } = firstLayoutOf(parts, record.manifest?.ui?.layout);
				for (const name of layoutNamesOf(host, record.instance)) {
					state.registerAppLayout(name, initial, declared);
					const id = appLayoutId(name);
					const layout = state.layoutOf(id);
					if (!layout) continue;
					const open = (['sidebar', 'inspector', 'panel'] as const).filter(
						(part) => !declared.has(part) && layout[part].open
					);
					const { drawer, sheet } = layout.compact;
					const closeDrawer = drawer !== null && drawer !== 'agents' && !declared.has(drawer);
					const closeSheet = sheet && !declared.has('panel');
					if (open.length === 0 && !closeDrawer && !closeSheet) continue;
					host.viewState.set(id, {
						...Object.fromEntries(open.map((part) => [part, { open: false }])),
						...(closeDrawer || closeSheet
							? {
									compact: {
										...(closeDrawer ? { drawer: null } : {}),
										...(closeSheet ? { sheet: false } : {}),
									},
								}
							: {}),
					});
				}
			}
		},
		scopeLevelsOf: (name) => records.get(host.owners().get(name)?.instance as string)?.scopeLevels,
		resourceKeyOf(name) {
			const instance = host.owners().get(name)?.instance;
			const keys =
				instance === undefined ? undefined : records.get(instance)?.manifest?.app?.resource_keys;
			const property = keys?.[name];
			return instance !== undefined && property !== undefined ? { instance, property } : undefined;
		},
		actsOn(name) {
			const owner = host.owners().get(name);
			const manifest = owner && records.get(owner.instance)?.manifest;
			return (
				manifest?.app?.resource_keys?.[name] ??
				manifest?.mount?.tools?.find(({ tool }) => tool === owner?.tool)?.acts_on
			);
		},
		clearSelections() {
			for (const record of records.values()) unselect(record);
		},
		// A disabled instance is not discovered until it is enabled (4.1).
		mountedInstances: () =>
			[...records.values()]
				.filter((record) => startable(record) && enabled(record))
				.map((record) => record.instance),
		mountedManifest,
		summaries() {
			const rail = rails();
			return ordered().map((record) => summaryOf(record, host, rail(record)));
		},
		specialists: () => ordered().flatMap(liveSpecialists),
		giveWay: (listed, specialists, max, first) =>
			giveWay(listed, specialists, max, first, (name) => host.owners().get(name)?.instance),
		detail(instance, project) {
			const record = records.get(instance);
			if (!record) return unknownApp(instance);
			const gates = gatesOf(record, host);
			const summary = summaryOf(record, host, rails()(record));
			return success({
				...summary,
				...record.detail,
				specialists: liveSpecialists(record).map(shownSpecialist),
				// A closed surface is not created (5.3): the chrome makes only what `surfaces` names.
				surfaces: record.detail.surfaces.filter((surface) => gates[surface]?.open !== false),
				gates,
				warnings: [...record.warnings],
				notices: [...record.notices],
				statusItems: statusOf(record, project),
			});
		},
		open(instance) {
			const record = records.get(instance);
			if (!record) return unknownApp(instance);
			const previous = state.activeApp();
			if (previous !== instance) {
				const refused = leaveActive();
				if (refused) return refused;
				unselect(record);
				state.setActiveApp(instance);
				// Its parked dialogs come back with it (phase 4 specification, 6.1, 6.2).
				overlays.restore(instance);
			}
			return success(
				{ active: instance, previous },
				previous === null
					? { undoCommand: 'app-close', undoArgs: {} }
					: { undoCommand: 'app-open', undoArgs: { instance: previous } }
			);
		},
		close() {
			const previous = state.activeApp();
			if (previous !== null) {
				const refused = leaveActive();
				if (refused) return refused;
				state.setActiveApp(null);
			}
			return success(
				{ active: null, previous },
				previous === null ? {} : { undoCommand: 'app-open', undoArgs: { instance: previous } }
			);
		},
		commandList(instance) {
			const record = records.get(instance);
			if (!record) return unknownApp(instance);
			const commands: AppCommandRowV1[] = host.commandRows(instance).map((row) => {
				if (!record.mounted) return row;
				const approval = record.mounted.approvalOf(row.name);
				return {
					...row,
					replay: 'recorded',
					...(approval ? { approval } : {}),
					...(host.owners().get(row.name)?.peopleOnly ? { peopleOnly: true } : {}),
				};
			});
			return success({ commands, hidden: record.commands.length - commands.length });
		},
		instances: () =>
			[...records.values()]
				.filter((record) => record.kind === 'mounted')
				.map((record) => instanceOf(record, host)),
		contextOf(name, input) {
			if (name === 'app-instance-refresh') {
				const asked = (input as { instance?: unknown } | null | undefined)?.instance;
				const record = typeof asked === 'string' ? records.get(asked) : undefined;
				return {
					replay: 'recorded',
					...(record?.kind === 'mounted' ? { app: record.app, instance: record.instance } : {}),
				};
			}
			const owner = host.owners().get(name);
			if (!owner) return {};
			return {
				app: owner.app,
				instance: owner.instance,
				...(owner.recorded ? { replay: 'recorded' } : {}),
			};
		},
		redact(record) {
			const { parent, surface } = record.context ?? {};
			const keep = host.scope.kept?.get(`${parent ?? surface} ${record.command}`);
			return boundRecorded(
				keep ? { ...record, result: keep(record.result) } : record,
				host.scope.oversized
			);
		},
		applyCatalog(instance, catalog) {
			records.get(instance)?.mounted?.applyCatalog(catalog);
		},
		trusted: (instance, held) => records.get(instance)?.mounted?.trusted(held) === true,
		followTrust() {
			for (const record of records.values()) record.mounted?.followTrust();
		},
		async refreshInstance(instance, person) {
			const record = records.get(instance);
			if (record?.kind !== 'mounted') {
				return kernelFailure(
					'APP_NOT_FOUND',
					`No mounted instance '${instance}' is deployed`,
					'List the mounted instances with app-instance-list'
				);
			}
			if (record.mounted) return record.mounted.refresh(person);
			return failure(
				record.error ?? {
					code: 'MOUNT_TRANSPORT_UNAVAILABLE',
					message: 'This instance cannot be refreshed',
					suggestion: 'Use `http`, or the desktop or hosted lane.',
					retryable: false,
				}
			);
		},
		stopRefresh: (instance) => records.get(instance)?.mounted?.stopRefresh(),
		// Nested in the call that enabled it, so a replay answers it from that call's entries (4.1).
		refreshEnabled: (instance, parent, actor) =>
			records.get(instance)?.mounted
				? host.runAs(
						'app-instance-refresh',
						{ instance },
						undefined,
						actor ? { parent, actor } : { parent }
					)
				: undefined,
		selection(instance, project) {
			const record = records.get(instance);
			return record ? success(selectionOf(record, project)) : unknownApp(instance);
		},
		resetSession() {
			for (const record of records.values()) {
				unselect(record);
				record.statusValues.clear();
			}
		},
		setSelection(instance, id, level, project) {
			const record = records.get(instance);
			if (!record) return unknownApp(instance);
			if (!record.scopeLevels.includes(level)) {
				return kernelFailure(
					'VALIDATION_ERROR',
					`The app '${instance}' has no ${level} level to select at`,
					`Select at ${record.scopeLevels.map((each) => `'${each}'`).join(' or ')}`
				);
			}
			if (level === 'project' && project === undefined) {
				return kernelFailure(
					'SCOPE_PROJECT_REQUIRED',
					'Open a project first',
					"Run scope-set, or select at 'workspace'"
				);
			}
			const previous = selectionOf(record, project);
			record.selections.set(statusKey(record, project, ''), { id, level });
			return success(
				{ id, level },
				{ undoCommand: 'app-selection-set', undoArgs: { instance, ...previous } }
			);
		},
		setStatusItem(caller, id, value, project) {
			const record = caller === undefined ? undefined : records.get(caller);
			if (!record?.statusItemIds.has(id)) {
				return kernelFailure(
					'STATUS_ITEM_UNKNOWN',
					caller === undefined
						? 'Only the app that declares a status item may set it'
						: `The app '${caller}' declares no status item '${id}'`,
					'Declare the item under `ui.surfaces.status.items`, and set it from that app'
				);
			}
			record.statusValues.set(statusKey(record, project, id), value);
			return success({ id, value });
		},
	};
}

const refuseInput = z.strictObject({ command: z.string().check(z.maxLength(256)) });
const refuseInputSchema = {
	type: 'object' as const,
	properties: { command: { type: 'string' as const, maxLength: 256 } },
	required: ['command'],
	additionalProperties: false,
};

/** The commands the port refuses through, so a refusal reaches the journal (5.3). */
export function createRefusalCommands(): AnyZodCommandDefinition[] {
	return [
		defineCommandWithSchema<typeof refuseInput, never>({
			name: 'app-call-refuse',
			description: 'Refuses a call an app may not make, so the refusal reaches the journal',
			category: 'app',
			mutation: false,
			executionTime: 'instant',
			input: refuseInput,
			jsonSchema: refuseInputSchema,
			// AFD's fixed refusal (phase 5 specification, 9.1's step 3): no command name and no details reach the caller; the
			// journal holds the name in this entry's input, and the calling app in its context.
			async handler() {
				return failure(callNotGranted());
			},
		}),
		defineCommandWithSchema<typeof refuseInput, never>({
			name: 'app-modal-refuse',
			description: "Refuses a view's modal during its cooldown",
			category: 'app',
			mutation: false,
			executionTime: 'instant',
			input: refuseInput,
			jsonSchema: refuseInputSchema,
			async handler() {
				return kernelFailure(
					'OVERLAY_COOLDOWN',
					'A person just closed a modal of this view, so it cannot open another yet',
					'Ask again in a few seconds, or show a toast',
					{ retryable: true }
				);
			},
		}),
		defineCommandWithSchema<typeof refuseInput, never>({
			name: 'app-nested-refuse',
			description: 'Refuses a mutation from inside a handler, so the refusal reaches the journal',
			category: 'app',
			mutation: false,
			executionTime: 'instant',
			input: refuseInput,
			jsonSchema: refuseInputSchema,
			async handler(input) {
				return kernelFailure(
					'NESTED_MUTATION_REFUSED',
					`A handler's nested call may only be a query, and '${input.command}' is a mutation (D68): its effect would run twice on replay`,
					"Do the mutation from the surface, or move it into this command's handler",
					{ details: { command: input.command } }
				);
			},
		}),
	];
}
