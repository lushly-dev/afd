/**
 * @fileoverview The hosted server's half of the trust-record transport (phase 6 specification, 6.1; A6; step 5;
 * phase 5 specification, 10.1.2, 10.1.3, 10.1.5): `trust-record-snapshot`, `trust-record-migrate`, and `persona-list`
 * answering `default` alone, since the server holds no personas. Loaded only by a principal-gated kernel, so no
 * browser's graph holds it.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { AnyZodCommandDefinition, ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { NotificationV1 } from '@lushly-dev/loam-sdk';
import { type DataAdapter, runBatch } from '@lushly-dev/local-db';
import type { AccessActorV1 } from '../scope/access.js';
import type { DocumentKit } from '../scope/command-kit.js';
import {
	AUTONOMY_MODES,
	AUTONOMY_SECTION,
	AUTONOMY_TABLE,
	type AutonomyRowV1,
	CAP_KEY,
	EXPERIMENT_ID,
	EXPERIMENT_TABLE,
	EXPERIMENTS_SECTION,
	KERNEL_ONLY_FIELDS,
	NOTIFICATION_TABLE,
	type PersonSettingsV1,
	SETTING_TABLE,
	type SettingRowV1,
	type StoredConfirmation,
	type StoredSettingV1,
	stateNow,
} from '../scope/phase4-records.js';
import { type ClosedScope, closedTo } from '../scope/project-closed.js';
import type { ProjectV1, WorkspaceAppV1 } from '../scope/records.js';
import {
	canonicalJson,
	SERVER_NOTIFICATION_ID,
	type TeamVersionV1,
	type TrustRecordAgentV1,
	type TrustRecordMigrateResultV1,
	type TrustRecordSnapshotV1,
	type TrustRecordUnchangedV1,
	type WorkspaceExperimentRecordV1,
} from '../trust-records.js';

/** Settled or expired server confirmations older than 24h are pruned from `loam.sqlite` (phase 5, 10.1.5). */
export const SERVER_CONFIRMATION_PRUNE_MS = 24 * 60 * 60 * 1000;

/** The backing table holding each person's `loam.settings~<person>` record. */
const SETTINGS_TABLE = 'settings';
/** Browser-local key inside `<workspace>/loam.experiments` that never leaves the browser (phase 5, 10.1.2). */
const TOLD_KEY = '~told';
/** Most experiment entries one `trust-record-migrate` call accepts. */
const MIGRATE_EXPERIMENTS_MAX = 200;

const KERNEL_ONLY_SET: ReadonlySet<string> = new Set(KERNEL_ONLY_FIELDS);

export interface ServerTrustDeps {
	/** A registered command's definition, read when the snapshot runs, so it is the one the registry holds. */
	definitionOf(name: string): AnyZodCommandDefinition | undefined;
	workspace: string;
	store?: DataAdapter;
	/** Who may enter what, on the call's principal. */
	scope?: ClosedScope;
	personKey?: (actor: AccessActorV1) => string | undefined;
	recordId?: (person: string | undefined) => string;
	/** Serialize a `loam.settings~<person>` read-modify-write with `settings`'s own write lock. */
	serializeSettings?: <T>(work: () => Promise<T>) => Promise<T>;
	/** Current `changes` digest of a declared, non-removed experiment, or undefined. */
	declaredDigest?: (fullId: string) => Promise<string | undefined>;
	digest(text: string): Promise<string>;
	/** Phase 7's team versions this call's person may see (its 10.5); absent off a hosted `provider` deployment. */
	teamVersions?: ((context: CommandContext) => Promise<TeamVersionV1[]>) | undefined;
	kit: Pick<DocumentKit, 'define' | 'success' | 'kernelFailure' | 'z' | 'callNow'>;
}

const byId = (a: { id: string }, b: { id: string }): number =>
	a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

function storedOf(entry: unknown): StoredSettingV1 | undefined {
	if (typeof entry !== 'object' || entry === null || !('value' in entry)) return undefined;
	const { value, updatedAt, updatedBy } = entry as Record<string, unknown>;
	return typeof updatedAt === 'number' && typeof updatedBy === 'string'
		? { value, updatedAt, updatedBy }
		: undefined;
}

async function readPersonRecord(store: DataAdapter, id: string): Promise<PersonSettingsV1> {
	const row = await store.get<{ value?: unknown }>(SETTINGS_TABLE, id);
	const value = row?.value;
	const record: PersonSettingsV1 = {};
	if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
		for (const [section, keys] of Object.entries(value)) {
			if (typeof keys !== 'object' || keys === null) continue;
			const kept: Record<string, StoredSettingV1> = {};
			for (const [key, entry] of Object.entries(keys)) {
				const stored = storedOf(entry);
				if (stored) kept[key] = stored;
			}
			record[section] = kept;
		}
	}
	return record;
}

function stripKernelOnly(row: StoredConfirmation): NotificationV1 {
	const clean: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(row)) {
		if (!KERNEL_ONLY_SET.has(key)) clean[key] = structuredClone(value);
	}
	return clean as unknown as NotificationV1;
}

/**
 * `trust-record-snapshot` (6.1, 10.1.2): `{ closed?, known? }` to {@link TrustRecordSnapshotV1}, exactly what `project-list`,
 * `workspace-app-list`, `agent-member-list`, and the server-authoritative phase 4 tables (`setting`,
 * `experiment-enablement`, `autonomy`, person cap, person experiments excluding `'~told'`, and `sntf_*` confirmations)
 * answer the call's person, and the SHA-256 of the whole as canonical JSON. Prunes settled/expired `sntf_*` older than
 * 24h from the server store.
 *
 * A page that names the generation it holds as `known` is answered {@link TrustRecordUnchangedV1} when this one is the
 * same (#5992). Only the answer is shorter: every read, access check, expiry and prune runs before the two are compared.
 */
export function createTrustSnapshot(deps: ServerTrustDeps): ZodCommandDefinition {
	const { kit } = deps;
	const input = kit.z.strictObject({
		closed: kit.z.optional(kit.z.boolean()),
		known: kit.z.optional(kit.z.string()),
	});
	return kit.define<typeof input, TrustRecordSnapshotV1 | TrustRecordUnchangedV1>({
		name: 'trust-record-snapshot',
		description:
			"What the hosted server's trust records show you: your projects, the workspace's apps, agents, settings, autonomy, experiments and server confirmations",
		category: 'project',
		mutation: false,
		executionTime: 'fast',
		input,
		jsonSchema: {
			type: 'object',
			properties: {
				closed: { type: 'boolean', description: 'Whether to name the projects closed to you' },
				known: {
					type: 'string',
					description:
						'The generation you hold: the answer is `unchanged` alone when it is still the one',
				},
			},
			additionalProperties: false,
		},
		async handler({ closed, known }, context: CommandContext) {
			// Each read's own handler, on this call's context, so its answer is exactly what that command answers this person,
			// with no nested entry: the snapshot is unjournaled, as the transport reads it after every call (step 5's review).
			const nested = async <T>(name: string, input: unknown): Promise<CommandResult<T>> => {
				const command = deps.definitionOf(name);
				if (!command) throw new Error(`The server kernel has no '${name}'`);
				return (await command.handler(input as never, {
					...context,
					scope: { workspace: deps.workspace },
				})) as CommandResult<T>;
			};
			const listing = nested<{ projects: ProjectV1[] }>('project-list', { status: 'all' });
			// In the step the list was read in, before any wait: a project opened or closed to the person since is in one of
			// the two, and in no more than one.
			const hidden = deps.scope && closedTo(deps.scope, context.actor as AccessActorV1);
			const projects = await listing;
			if (!projects.success) return projects as CommandResult<never>;
			const apps = await nested<{ apps: WorkspaceAppV1[] }>('workspace-app-list', {});
			if (!apps.success) return apps as CommandResult<never>;
			const agents = await nested<{ agents: TrustRecordAgentV1[] }>('agent-member-list', {
				status: 'all',
			});
			if (!agents.success) return agents as CommandResult<never>;

			const base = {
				projects: projects.data?.projects ?? [],
				workspaceApps: apps.data?.apps ?? [],
				agents: agents.data?.agents ?? [],
				...(deps.teamVersions ? { teamVersions: await deps.teamVersions(context) } : {}),
			};
			// Always in the digest, which each call's answer carries too, and given to a page that asks: one from before #5769
			// refuses a snapshot with a field it does not know.
			hidden?.names.sort();
			const told = hidden ? { closedProjects: hidden } : {};
			const answer = async (seen: Omit<TrustRecordSnapshotV1, 'generation'>) => {
				const generation = await deps.digest(canonicalJson({ ...seen, ...told }));
				return kit.success(
					known === generation
						? { generation, unchanged: true as const }
						: { generation, ...seen, ...(closed ? told : {}) }
				);
			};
			if (!deps.store || !deps.scope || !deps.personKey || !deps.recordId) {
				return answer(base);
			}

			const actor = context.actor as AccessActorV1;
			const person = deps.personKey(actor);
			const workspace = deps.workspace;
			const prefix = `${workspace}/`;
			const now = kit.callNow(context);
			const scope = deps.scope;

			const [settingRows, expRows, autonomyRows, notificationRows, personRecord] =
				await Promise.all([
					deps.store.list<SettingRowV1>(SETTING_TABLE),
					deps.store.list<WorkspaceExperimentRecordV1>(EXPERIMENT_TABLE),
					deps.store.list<AutonomyRowV1 & { workspace?: string; rowId?: string }>(AUTONOMY_TABLE),
					deps.store.list<StoredConfirmation>(NOTIFICATION_TABLE),
					person !== undefined
						? readPersonRecord(deps.store, deps.recordId(person))
						: Promise.resolve({} as PersonSettingsV1),
				]);

			const settings = settingRows.data
				.filter(
					(row) =>
						row.workspace === workspace &&
						(row.level === 'workspace' ||
							(row.level === 'project' &&
								typeof row.project === 'string' &&
								scope.allows(actor, { workspace, project: row.project })))
				)
				.map((row) => structuredClone(row))
				.sort(byId);

			const workspaceExperiments = expRows.data
				.filter(
					(row) =>
						row.workspace === workspace && typeof row.id === 'string' && row.id.startsWith(prefix)
				)
				.map((row) => structuredClone(row))
				.sort(byId);

			const autonomy: AutonomyRowV1[] = autonomyRows.data
				.filter(
					(row) =>
						row.workspace === workspace &&
						typeof row.rowId === 'string' &&
						row.id === `${prefix}${row.rowId}` &&
						(row.level === 'workspace' ||
							(row.level === 'project' &&
								typeof row.project === 'string' &&
								scope.allows(actor, { workspace, project: row.project })))
				)
				.map(({ workspace: _w, rowId, ...rest }) =>
					structuredClone({ ...rest, id: rowId as string })
				)
				.sort(byId);

			const personCap = storedOf(personRecord[AUTONOMY_SECTION]?.[CAP_KEY]) ?? null;

			const personExperiments: Record<string, StoredSettingV1> = {};
			const expSection = personRecord[`${workspace}/${EXPERIMENTS_SECTION}`] ?? {};
			for (const key of Object.keys(expSection).sort()) {
				if (key === TOLD_KEY) continue;
				const stored = storedOf(expSection[key]);
				if (stored) personExperiments[key] = structuredClone(stored);
			}

			// Prune settled or expired `sntf_*` confirmations older than 24 hours from `loam.sqlite` (10.1.5).
			const toPrune: string[] = [];
			const confirmations: NotificationV1[] = [];
			for (const row of notificationRows.data) {
				if (row.workspace !== workspace || typeof row.id !== 'string') continue;
				if (!SERVER_NOTIFICATION_ID.test(row.id)) continue;
				let effectiveState: string | undefined;
				if (row.kind === 'confirmation' && row.confirmation) {
					effectiveState = stateNow(row.confirmation, now);
					const endedAt = row.confirmation.answeredAt ?? row.confirmation.expiresAt;
					if (effectiveState !== 'pending' && endedAt + SERVER_CONFIRMATION_PRUNE_MS <= now) {
						toPrune.push(row.id);
						continue;
					}
				}
				if (person === undefined || row.person !== person) continue;
				if (!row.scope || !scope.allows(actor, row.scope)) continue;
				const clean = stripKernelOnly(row);
				if (
					clean.kind === 'confirmation' &&
					clean.confirmation &&
					effectiveState === 'expired' &&
					clean.confirmation.state === 'pending'
				) {
					clean.confirmation = { ...clean.confirmation, state: 'expired' };
				}
				confirmations.push(clean);
			}
			confirmations.sort(byId);

			if (toPrune.length > 0) {
				await runBatch(
					deps.store,
					toPrune.map((id) => ({
						op: 'remove' as const,
						table: NOTIFICATION_TABLE,
						id,
					}))
				).catch(() => undefined);
			}

			return answer({
				...base,
				settings,
				workspaceExperiments,
				autonomy,
				personCap,
				personExperiments,
				confirmations,
			});
		},
	}) as unknown as ZodCommandDefinition;
}

/**
 * `trust-record-migrate` (phase 5, 10.1.3): one-time atomic per-person `INSERT IF ABSENT` of browser-local
 * `loam.autonomy.cap` and `<workspace>/loam.experiments` entries onto the hosted server. Never overwrites an existing
 * server entry; preserves `on: false` opt-outs verbatim; validates `on: true` entries against current workspace
 * declarations and digests.
 */
export function createTrustMigrate(
	deps: Required<
		Pick<
			ServerTrustDeps,
			'store' | 'personKey' | 'recordId' | 'serializeSettings' | 'declaredDigest'
		>
	> &
		ServerTrustDeps
): ZodCommandDefinition {
	const { kit } = deps;
	const { z } = kit;
	const capEntry = z.strictObject({
		value: z.enum(AUTONOMY_MODES),
		updatedAt: z.number().check(z.minimum(0)),
		updatedBy: z.string().check(z.minLength(1), z.maxLength(256)),
	});
	const expEntry = z.strictObject({
		value: z.strictObject({
			on: z.boolean(),
			digest: z.string().check(z.minLength(1), z.maxLength(256)),
			told: z.optional(z.string().check(z.minLength(1), z.maxLength(256))),
			at: z.optional(z.number().check(z.minimum(0))),
		}),
		updatedAt: z.number().check(z.minimum(0)),
		updatedBy: z.string().check(z.minLength(1), z.maxLength(256)),
	});
	const migrateInput = z.strictObject({
		cap: z.optional(capEntry),
		experiments: z.optional(z.record(z.string(), expEntry)),
	});

	return kit.define<typeof migrateInput, TrustRecordMigrateResultV1>({
		name: 'trust-record-migrate',
		description:
			"Transport-only: copy a person's pre-existing browser-local autonomy cap and experiment choices to the server once, without overwriting server records",
		category: 'project',
		mutation: true,
		executionTime: 'fast',
		input: migrateInput,
		jsonSchema: {
			type: 'object',
			properties: {
				cap: {
					type: 'object',
					properties: {
						value: { type: 'string', enum: [...AUTONOMY_MODES] },
						updatedAt: { type: 'number', minimum: 0 },
						updatedBy: { type: 'string', minLength: 1, maxLength: 256 },
					},
					required: ['value', 'updatedAt', 'updatedBy'],
					additionalProperties: false,
				},
				experiments: {
					type: 'object',
					additionalProperties: {
						type: 'object',
						properties: {
							value: {
								type: 'object',
								properties: {
									on: { type: 'boolean' },
									digest: { type: 'string', minLength: 1, maxLength: 256 },
									told: { type: 'string', minLength: 1, maxLength: 256 },
									at: { type: 'number', minimum: 0 },
								},
								required: ['on', 'digest'],
								additionalProperties: false,
							},
							updatedAt: { type: 'number', minimum: 0 },
							updatedBy: { type: 'string', minLength: 1, maxLength: 256 },
						},
						required: ['value', 'updatedAt', 'updatedBy'],
						additionalProperties: false,
					},
				},
			},
			additionalProperties: false,
		},
		async handler(input, context: CommandContext) {
			const actor = context.actor as AccessActorV1;
			if (actor?.kind === 'agent') {
				return kit.kernelFailure(
					'HUMAN_REQUIRED',
					"Only a person's browser session can migrate their local trust records",
					'Sign in as a person in the shell'
				);
			}
			const person = deps.personKey(actor);
			if (person === undefined) {
				return kit.kernelFailure(
					'UNAUTHORIZED',
					'Sign in before migrating local trust records',
					'Sign in to the workspace'
				);
			}
			if (input.cap !== undefined && !Number.isFinite(input.cap.updatedAt)) {
				return kit.kernelFailure(
					'VALIDATION_ERROR',
					'cap.updatedAt must be a finite timestamp',
					'Provide a valid timestamp'
				);
			}
			const expKeys = input.experiments ? Object.keys(input.experiments).sort() : [];
			if (expKeys.length > MIGRATE_EXPERIMENTS_MAX) {
				return kit.kernelFailure(
					'VALIDATION_ERROR',
					`At most ${MIGRATE_EXPERIMENTS_MAX} experiment entries can be migrated at once`,
					'Provide only valid experiment entries'
				);
			}
			for (const fullId of expKeys) {
				if (fullId === TOLD_KEY || !EXPERIMENT_ID.test(fullId)) {
					return kit.kernelFailure(
						'VALIDATION_ERROR',
						`'${fullId}' is not a valid experiment id for migration`,
						'Exclude browser-local keys such as ~told and pass only <plugin>.<id> keys'
					);
				}
				const entry = input.experiments?.[fullId];
				if (entry && !Number.isFinite(entry.updatedAt)) {
					return kit.kernelFailure(
						'VALIDATION_ERROR',
						`experiments['${fullId}'].updatedAt must be a finite timestamp`,
						'Provide a valid timestamp'
					);
				}
				if (entry?.value.at !== undefined && !Number.isFinite(entry.value.at)) {
					return kit.kernelFailure(
						'VALIDATION_ERROR',
						`experiments['${fullId}'].value.at must be a finite timestamp`,
						'Provide a valid timestamp'
					);
				}
			}

			return deps.serializeSettings(async () => {
				const id = deps.recordId(person);
				const existed = (await deps.store.get(SETTINGS_TABLE, id)) !== null;
				const record = await readPersonRecord(deps.store, id);
				let changed = false;
				let migratedCap = false;
				const migratedExperiments: string[] = [];
				const skippedExperiments: string[] = [];

				if (input.cap !== undefined) {
					const autonomySection = record[AUTONOMY_SECTION] ?? {};
					if (!Object.hasOwn(autonomySection, CAP_KEY)) {
						autonomySection[CAP_KEY] = {
							value: input.cap.value,
							updatedAt: input.cap.updatedAt,
							updatedBy: person,
						};
						record[AUTONOMY_SECTION] = autonomySection;
						migratedCap = true;
						changed = true;
					}
				}

				if (input.experiments !== undefined && expKeys.length > 0) {
					const slot = `${deps.workspace}/${EXPERIMENTS_SECTION}`;
					const held = record[slot] ?? {};
					for (const fullId of expKeys) {
						const entry = input.experiments[fullId];
						if (!entry) continue;
						if (Object.hasOwn(held, fullId)) {
							skippedExperiments.push(fullId);
							continue;
						}
						if (entry.value.on === false) {
							// Preserve opt-outs verbatim even when the experiment is not currently declared (10.1.3).
							held[fullId] = {
								value: {
									on: false,
									digest: entry.value.digest,
									...(entry.value.told !== undefined ? { told: entry.value.told } : {}),
									...(entry.value.at !== undefined ? { at: entry.value.at } : {}),
								},
								updatedAt: entry.updatedAt,
								updatedBy: person,
							};
							migratedExperiments.push(fullId);
							changed = true;
							continue;
						}
						// `on: true` entries migrate only when currently declared with matching digest (10.1.3).
						const currentDigest = await deps.declaredDigest(fullId);
						if (currentDigest !== undefined && currentDigest === entry.value.digest) {
							held[fullId] = {
								value: {
									on: true,
									digest: entry.value.digest,
									...(entry.value.told !== undefined ? { told: entry.value.told } : {}),
									...(entry.value.at !== undefined ? { at: entry.value.at } : {}),
								},
								updatedAt: entry.updatedAt,
								updatedBy: person,
							};
							migratedExperiments.push(fullId);
							changed = true;
						} else {
							skippedExperiments.push(fullId);
						}
					}
					if (migratedExperiments.length > 0) record[slot] = held;
				}

				if (changed) {
					const row = {
						category: 'settings',
						value: record,
						updatedAt: new Date(kit.callNow(context)).toISOString(),
					};
					if (existed) await deps.store.update(SETTINGS_TABLE, id, row);
					else await deps.store.create(SETTINGS_TABLE, { id, ...row });
				}

				return kit.success({ migratedCap, migratedExperiments, skippedExperiments });
			});
		},
	}) as unknown as ZodCommandDefinition;
}

/** `persona-list` on the server (A6): only `default`, since the server holds no person's personas. */
export function defaultPersonaOnly(command: AnyZodCommandDefinition): AnyZodCommandDefinition {
	return {
		...command,
		async handler(input: unknown, context: CommandContext) {
			const result = (await command.handler(input, context)) as CommandResult<{
				personas: Array<{ id: string }>;
				active: string;
			}>;
			if (!result.success || !result.data) return result;
			return {
				...result,
				data: {
					personas: result.data.personas.filter((persona) => persona.id === 'default'),
					active: 'default',
				},
			};
		},
	} as AnyZodCommandDefinition;
}
