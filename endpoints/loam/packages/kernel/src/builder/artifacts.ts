/**
 * @fileoverview Step 4's seven artifact commands (phase 7 specification, sections 5 and 6;
 * D193, D194, D212, D215, D219): `app-create`, `app-artifact-list`, `app-artifact-get`,
 * `app-draft-read`, `app-draft-write`, `app-artifact-delete`, and `app-kit-list`; and step 5's
 * `app-check` (section 9; D213), whose rules, linker and Acorn load in a chunk of their own.
 *
 * Loaded dynamically from `late/index.ts` in its own chunk so first paint and `late` carry none
 * of the builder's definitions, redaction SHA-256, or default kit allow-list. Step 10's `app-export` and imports are
 * in `export.ts`, in the same chunk.
 */

import type {
	CommandContext,
	CommandResult,
	JournalRecord,
	JournalSink,
} from '@lushly-dev/afd-core';
import type {
	AnyZodCommandDefinition,
	JsonSchema,
	ZodCommandDefinition,
} from '@lushly-dev/afd-server/define';
import { type DataAdapter, runBatch, type TypedBatchOperation } from '@lushly-dev/local-db';
import { regex as zRegex } from 'zod/mini';
import type { AppsRuntime } from '../apps-runtime.js';
import type { LoamKernelErrorCode } from '../errors.js';
import { type KernelLimits, LIMIT_DEFAULTS, measureJson, utf8Bytes } from '../limits.js';
import type { DocumentKit } from '../scope/command-kit.js';
import type { ScopeV1 } from '../scope/records.js';
import type { ScopeRuntime } from '../scope/runtime.js';
import type { AppSummary } from '../types.js';
import { createExportCommands } from './export.js';
import { createInstallCommands, type InstallCommands } from './install.js';
import {
	cloneKitElements,
	DEFAULT_KIT_ELEMENTS,
	type KitAllowListSource,
	type KitElementV1,
} from './kit-list.js';
import {
	createPreviewCommands,
	type PreviewCommands,
	type PreviewKernelDeps,
} from './preview-commands.js';
import {
	type AppArtifactMetadataV1,
	type AppArtifactSummaryV1,
	type AppArtifactV1,
	type AppCheckPortSource,
	type AppCheckReportV1,
	ARTIFACT_BASELINE_TABLE,
	ARTIFACT_ID_PATTERN,
	ARTIFACT_INSTALL_TABLE,
	ARTIFACT_LIMITS,
	ARTIFACT_STORE_TABLE,
	ARTIFACT_TABLE,
	ARTIFACT_VERSION_TABLE,
	type ArtifactStoreRecordV1,
	deriveInstanceId,
	generateArtifactId,
	NARROW_GRANTS,
	STARTER_SCOPE_LEVELS,
	type StoredAppArtifactV1,
	type StoredAppVersionV1,
	starterFiles,
	validateDraftPath,
	validateMetadataText,
} from './records.js';
import {
	artifactTaintSources,
	redactBuilderRecord,
	redactBuilderResultData,
	sha256TextDigest,
} from './redact.js';
import { createRevocation } from './revoke.js';
import { createTeamCommands, publicationOf, type TeamCommandDeps } from './team.js';
import { artifactAffordanceTools, createVersionCommands } from './versions.js';

/** `app-check`'s chunk, loaded on its first run: section 9's rules and 13.3's grading core. */
type CheckRules = typeof import('./check.js');

/** Per-store serialization queue so multiple kernels sharing a store never interleave artifact mutations. */
const storeQueues = new WeakMap<object, Promise<unknown>>();

interface WebLocksLike {
	request<T>(name: string, callback: () => Promise<T>): Promise<T>;
}

function webLocks(): WebLocksLike | undefined {
	const nav = (globalThis as { navigator?: { locks?: WebLocksLike } }).navigator;
	return nav && typeof nav.locks?.request === 'function' ? nav.locks : undefined;
}

export type ArtifactKit = Pick<
	DocumentKit,
	'define' | 'success' | 'kernelFailure' | 'z' | 'callNow' | 'personOf' | 'markOversized'
>;

/**
 * The copilot as `app-check` grades with it (13.3, Q13 (a)): the kernel's `copilot` option, read structurally, since the
 * builder imports nothing of the copilot's domain. Its default provider grades, through its runner's `pick`.
 */
export interface AffordanceCopilotV1 {
	providers: ReadonlyArray<{ id: string; kind: string; model: string }>;
	default?: string | undefined;
	runner?:
		| {
				pick?(request: {
					provider: { id: string; kind: string; model: string };
					system: string;
					prompt: string;
					tools: ReadonlyArray<{
						name: string;
						description: string;
						inputSchema: Record<string, unknown>;
					}>;
					signal?: AbortSignal;
				}): Promise<
					| { ok: true; picked: { name: string; input: Record<string, unknown> } | null }
					| { ok: false; code: string }
				>;
		  }
		| undefined;
}

export interface ArtifactCommandDeps {
	store: DataAdapter;
	scope: ScopeRuntime;
	apps(): AppsRuntime;
	summaries(): AppSummary[];
	limits?: KernelLimits | undefined;
	/** Whether `person` is a workspace owner on the hosted (`provider`) lane (section 6). */
	isHostedOwner(person: string | undefined, call: { actor?: unknown }): boolean;
	replaying?(): boolean;
	kitAllowList?: KitAllowListSource | undefined;
	/** The check the host injects (D213); without it `app-check` answers `APP_CHECK_UNAVAILABLE`. */
	appCheck?: AppCheckPortSource | undefined;
	/** The kernel's copilot option, whose default provider grades a draft's prompts (13.3); absent, none is graded. */
	copilot?: AffordanceCopilotV1 | undefined;
	kit: ArtifactKit;
	/** The kernel's dependencies step 6's preview reads (`preview-commands.ts`); without them `app-preview` refuses. */
	preview?: PreviewKernelDeps | undefined;
	/** The preview registry changed: `late/` builds it again from {@link BuilderParts.previewDefinitions}. */
	previewChanged?(): void;
	/** The kernel's journal, which `app-usage-get` reads (section 12). */
	journal?: Pick<JournalSink, 'read'> | undefined;
	/** The person the shell is for, whose installed versions the apps runtime loads (section 10). */
	person?(): string | undefined;
	/** Step 11's hosted wiring, once `late/` has built it (10.1): undefined off the hosted lane. */
	trust?: TeamCommandDeps['trust'] | undefined;
	/** The shell's own notice, which the team copy's settle pushes (10.5). */
	notice?: TeamCommandDeps['notice'] | undefined;
	/** A replay's recorded answers, which `app-publish-team` reads (10.3's replay). */
	internals?: TeamCommandDeps['internals'] | undefined;
}

export interface BuilderParts {
	commands: ZodCommandDefinition[];
	/**
	 * Step 11's part of `trust-record-settle` (10.5): the copy's batch operations and, once written, its notices; with
	 * step 13's revocation (10.5's second, 10.6): the revoked versions it adds and the stop it lifts, then the stops.
	 */
	teamSettle(
		rows: readonly unknown[],
		staleSince?: number
	): Promise<{ ops: TypedBatchOperation[]; done(context: CommandContext): Promise<void> }>;
	/** Step 13's stop of a refused snapshot (10.5). */
	teamStale: ReturnType<typeof createRevocation>['teamStale'];
	/** Step 13's write of `app-revoke`'s answer, which `route()` runs before it answers (10.3, 10.6). */
	afterAnswer: ReturnType<typeof createRevocation>['afterAnswer'];
	/** Step 12's lock, which `app-install`'s final write and the copy's settle share (10.7). */
	teamLock: InstallCommands['teamLock'];
	/** `app-install`'s grant review, as the confirmations gate asks it (10.7). */
	installAsk: InstallCommands['installAsk'];
	/** An installed copy's artifact by instance (7.2), which automations' taint and Q14 (b) read (13.2). */
	installedArtifactOf(instance: string): string | undefined;
	redactResultData(
		command: unknown,
		data: Record<string, unknown> | undefined
	): Record<string, unknown> | undefined;
	redactRecord(record: JournalRecord): JournalRecord;
	taintSources(command: string, input: unknown, result: CommandResult): string[];
	preflight(
		name: string,
		input: unknown,
		context: CommandContext
	): Promise<CommandResult<never> | undefined>;
	/** Whether an agent's `app-preview` asks (3.7): the ceiling's id, or undefined. */
	ceilingOf: PreviewCommands['ceilingOf'];
	/** The grants and commands `app-preview`'s confirmation shows (section 6). */
	confirmationFacts: PreviewCommands['confirmationFacts'];
	/** The open previews' commands, for the registry `copy: 'preview'` reaches. */
	previewDefinitions(): AnyZodCommandDefinition[];
	/** An open preview's command by name, for the copilot's mutation and destructive bounds (5.3, 6.1). */
	previewDefinitionOf(name: string): AnyZodCommandDefinition | undefined;
	/** A change of person ends every preview (7.2). */
	endPreviews(): void;
	/**
	 * Whether the caller of this call may be told of what was opened or raised at `scope`. An app shipped with Loam or
	 * connected to it hears of every scope, as it did. One made in the builder, a preview of one too, hears of its own
	 * call's scope alone (D266). A caller that is none of these, as a preview that ended meanwhile, hears of nothing.
	 */
	mayHear(context: CommandContext, scope: ScopeV1 | undefined): boolean;
	/** The stage's view of a preview, or why not. */
	previewView: PreviewCommands['previewView'];
	/** The person left the builder's stage: its preview of `artifact` ends (7.2). */
	endPreview: PreviewCommands['endPreview'];
	/** The artifact an installed instance runs (3.7), whose kit document writes keep `artifact:<id>` (13.1). */
	artifactOf(instance: string): string | undefined;
	/**
	 * `copilot-session-start`'s profile (section 8): a builder session names its artifact, an artifact of the caller's,
	 * and only a builder session names one. The refusal, or undefined.
	 */
	startRefusal(
		input: { profile?: 'builder' | undefined; artifact?: string | undefined },
		context: CommandContext
	): Promise<CommandResult<never> | undefined>;
	/**
	 * 3.7's exemption, its third condition: the draft's manifest, at the revision a loop command writes, checks or
	 * previews, grants nothing but `store`, `clock` and `random`. False whenever it cannot tell.
	 */
	narrowLoop(name: string, input: unknown, context: CommandContext): Promise<boolean>;
}

const shownArtifact = ({
	workspace: _w,
	bundles: _b,
	remote: _r,
	affordance: _a,
	...artifact
}: StoredAppArtifactV1): AppArtifactV1 => structuredClone(artifact);

const shownMetadata = ({
	workspace: _w,
	files: _f,
	bundles: _b,
	remote: _r,
	affordance: _a,
	...meta
}: StoredAppArtifactV1): AppArtifactMetadataV1 => structuredClone(meta);

const shownSummary = (row: StoredAppArtifactV1): AppArtifactSummaryV1 => ({
	id: row.id,
	title: row.title,
	draft: row.draft,
	publication: row.publication,
	owner: row.owner,
	versions: row.versions,
	updatedAt: row.updatedAt,
});

/**
 * Who reads a local record (10.1, step 11): its owner alone, on every lane, since two accounts may sign in to one
 * browser profile. Another person's team versions are read from the copy, which holds what the server lets them see.
 */
const canSeeRecord = (row: StoredAppArtifactV1, person: string): boolean => row.owner === person;

const READ_EXPOSE = Object.freeze({
	palette: true,
	agent: true,
	mcp: true,
	cli: true,
});

const WRITE_EXPOSE = Object.freeze({
	palette: true,
	agent: true,
	mcp: false,
	cli: false,
});

/** Build step 4's seven artifact commands plus D215 redaction and 3.7 taint helpers. */
export function createArtifactParts(deps: ArtifactCommandDeps): BuilderParts {
	const { store, scope, kit } = deps;
	const { z } = kit;
	const workspace = scope.workspace.id;

	const fail = (
		code: LoamKernelErrorCode,
		message: string,
		suggestion: string,
		details?: Record<string, unknown>
	): CommandResult<never> =>
		kit.kernelFailure(code, message, suggestion, details ? { details } : {});

	const notFound = (): CommandResult<never> =>
		fail(
			'APP_ARTIFACT_NOT_FOUND',
			'No app artifact with that id is visible to you',
			'List artifacts with app-artifact-list'
		);

	const notOwner = (): CommandResult<never> =>
		fail(
			'APP_NOT_OWNER',
			'Only the artifact owner may access or modify this draft',
			'Ask its owner, or create your own with app-create'
		);

	const missingArtifactId = (): CommandResult<never> =>
		fail(
			'VALIDATION_ERROR',
			'An artifact id is required outside a bound builder session',
			'Pass artifact, or list artifacts with app-artifact-list'
		);

	// Serialize mutations across kernels sharing a store and across browser tabs via Web Locks
	// (matching settings/settings.ts:274-287; skipped during replay so replay never blocks on live tabs).
	const lockName = `loam-artifacts:${workspace}`;
	const serial = <T>(work: () => Promise<T>): Promise<T> => {
		const prev = storeQueues.get(store) ?? Promise.resolve();
		const run = prev.then(() => {
			const locks = deps.replaying?.() ? undefined : webLocks();
			return locks ? locks.request(lockName, work) : work();
		});
		storeQueues.set(
			store,
			run.catch(() => undefined)
		);
		return run;
	};

	const listWorkspaceArtifacts = async (): Promise<StoredAppArtifactV1[]> =>
		(await store.list<StoredAppArtifactV1>(ARTIFACT_TABLE)).data.filter(
			(row) => row.workspace === workspace
		);

	const findArtifact = async (id: string): Promise<StoredAppArtifactV1 | undefined> => {
		if (!ARTIFACT_ID_PATTERN.test(id)) return undefined;
		const row = await store.get<StoredAppArtifactV1>(ARTIFACT_TABLE, id);
		return row && row.workspace === workspace ? row : undefined;
	};

	const maxInputBytes = (): number => deps.limits?.values().inputBytes ?? LIMIT_DEFAULTS.inputBytes;

	/** The artifact's row when the caller owns it, or the refusal (`APP_ARTIFACT_NOT_FOUND`, `APP_NOT_OWNER`). */
	async function owned(
		id: string | undefined,
		context: CommandContext
	): Promise<{ row: StoredAppArtifactV1; person: string } | { refusal: CommandResult<never> }> {
		if (id === undefined) return { refusal: missingArtifactId() };
		const person = kit.personOf(context);
		const row = await findArtifact(id);
		if (!row || !canSeeRecord(row, person)) return { refusal: notFound() };
		if (row.owner !== person) return { refusal: notOwner() };
		return { row, person };
	}

	// Step 6: `app-preview` and `app-draft-log-list`, over the same owner rule as `app-draft-read`.
	const previews = createPreviewCommands({
		store,
		workspace,
		kit,
		apps: deps.apps,
		limits: deps.limits,
		kernel: deps.preview,
		changed: () => deps.previewChanged?.(),
		serial,
		findArtifact,
		owned,
		// An installed copy of the same artifact runs beside its preview (7.2), so it holds no id against it.
		installedOf: (instance) => published.installedArtifactOf(instance),
	});

	// Step 8: versions, publish to self and usage (5.2, section 10, section 12).
	const published = createVersionCommands({
		store,
		workspace,
		kit,
		apps: deps.apps,
		limits: deps.limits,
		journal: deps.journal,
		person: () => deps.person?.(),
		serial,
		findArtifact,
		owned,
		async visible(id, context) {
			if (id === undefined) return { refusal: missingArtifactId() };
			const person = kit.personOf(context);
			const row = await findArtifact(id);
			if (!row || !canSeeRecord(row, person)) return { refusal: notFound() };
			return { row, person };
		},
		endPreview: (artifact) => previews.endPreview(artifact),
		teamCopy: (artifact) => team.copyOf(artifact),
		stopOf: (row, instance, local) => revocation.stopOf(row, instance, local),
	});

	// Step 11: team publication (10.1 to 10.5), and the `publication` every read shows, read from the versions and the copy.
	const team = createTeamCommands({
		store,
		workspace,
		kit,
		trust: () => deps.trust?.(),
		notice: deps.notice,
		person: () => deps.person?.(),
		isHostedOwner: deps.isHostedOwner,
		serial,
		owned,
		internals: deps.internals,
		offered: async () => {
			if (await revocation.isStale()) await revocation.reconcile();
		},
	});
	// Step 12: install and uninstall (10.7), and this builder's team installs whose entries its redaction keeps lossy.
	const teamInstalls = new Set<string>();
	const installs = createInstallCommands({
		store,
		workspace,
		kit,
		apps: deps.apps,
		appCheck: deps.appCheck,
		kitAllowList: deps.kitAllowList,
		hosted: team.hosted,
		teamRows: team.stored,
		listArtifacts: () => listWorkspaceArtifacts(),
		versions: published,
		person: () => deps.person?.(),
		replaying: () => deps.replaying?.() === true,
		recordedResult: (traceId) => deps.internals?.recordedResult?.(traceId),
		serial,
		markTeamInstall: (traceId) => teamInstalls.add(traceId),
		checkUnavailable: (cause) => checkUnavailable(cause),
		stale: () => revocation.isStale(),
	});
	// Step 13: revocation (10.5, 10.6): which installs stop, `app-revoke-self`, `app-revoke`'s answer and the settle's part.
	const revocation = createRevocation({
		store,
		workspace,
		kit,
		apps: deps.apps,
		person: () => deps.person?.(),
		teamRows: team.stored,
		ownCopy: () => deps.trust?.()?.ownCopy() === true,
		versions: published,
		serial,
		teamLock: installs.teamLock,
		owned,
		notice: deps.notice,
		internals: deps.internals,
	});
	/** Each row with its `publication` read (10.1), not the one stored. */
	const withPublication = async (rows: StoredAppArtifactV1[]): Promise<StoredAppArtifactV1[]> => {
		if (rows.length === 0) return rows;
		const [versions, copy] = await Promise.all([
			store.list<StoredAppVersionV1>(ARTIFACT_VERSION_TABLE),
			team.stored(),
		]);
		return rows.map((row) => ({
			...row,
			publication: publicationOf(
				versions.data.filter((v) => v.workspace === workspace && v.artifact === row.id),
				copy.filter((v) => v.artifact === row.id)
			),
		}));
	};

	/** Every instance and app id a new artifact may not take (5.3): another artifact's, and each loaded app's. */
	const takenInstances = async (): Promise<Set<string>> => {
		const taken = new Set<string>();
		for (const row of await listWorkspaceArtifacts()) taken.add(row.instance);
		for (const app of deps.summaries()) {
			taken.add(app.instance);
			taken.add(app.app);
		}
		for (const app of deps.apps().summaries()) {
			taken.add(app.instance);
			taken.add(app.app);
		}
		for (const app of scope.workspaceApps.all()) {
			if (app.listed !== null) {
				taken.add(app.id);
				taken.add(app.app);
			}
		}
		return taken;
	};

	// Step 10: `app-export`, `app-import`, `app-import-chunk` and `app-import-finish` (section 11, D215).
	const exported = createExportCommands({
		store,
		scope,
		workspace,
		kit,
		appCheck: deps.appCheck,
		maxInputBytes,
		serial,
		owned,
		takenInstances,
		shownMetadata,
		checkUnavailable: (cause) => checkUnavailable(cause),
	});
	// The versions installed for the shell's person, which the apps runtime loads with the deployment's (section 10).
	scope.installed = () => published.installedFor(() => deps.person?.());

	const idSchema = z.string().check(zRegex(ARTIFACT_ID_PATTERN));
	const ID_JSON: JsonSchema = { type: 'string', pattern: ARTIFACT_ID_PATTERN.source };
	const objectSchema = (properties: Record<string, JsonSchema>, required?: string[]): JsonSchema =>
		({
			type: 'object',
			properties,
			...(required && required.length > 0 ? { required } : {}),
			additionalProperties: false,
		}) as JsonSchema;

	// ─── 1. app-create ──────────────────────────────────────────────────────────

	const createInput = z.strictObject({
		title: z.string().check(z.minLength(1), z.maxLength(ARTIFACT_LIMITS.maxTitleLength)),
		description: z.optional(z.string().check(z.maxLength(ARTIFACT_LIMITS.maxDescriptionLength))),
		headless: z.optional(z.boolean()),
	});

	const validateCreateInput = (input: {
		title: string;
		description?: string | undefined;
		headless?: boolean | undefined;
	}): { refusal: CommandResult<never> } | { title: string } => {
		const bound = maxInputBytes();
		if (measureJson(input, bound).over) {
			return {
				refusal: fail(
					'APP_INPUT_TOO_LARGE',
					`Input exceeds the ${bound}-byte input limit`,
					'Shorten the title or description so the call fits within loam.limits.inputBytes',
					{ limit: 'inputBytes', max: bound }
				),
			};
		}
		const title = input.title.trim();
		if (title.length === 0) {
			return {
				refusal: fail(
					'VALIDATION_ERROR',
					'An app title must contain visible characters',
					'Provide a non-empty title between 1 and 80 characters'
				),
			};
		}
		const titleProblem = validateMetadataText(title, 'title');
		if (titleProblem) {
			return {
				refusal: fail(
					'VALIDATION_ERROR',
					titleProblem,
					'Remove control characters or unpaired surrogates from title'
				),
			};
		}
		if (input.description !== undefined) {
			const descProblem = validateMetadataText(input.description, 'description');
			if (descProblem) {
				return {
					refusal: fail(
						'VALIDATION_ERROR',
						descProblem,
						'Remove control characters or unpaired surrogates from description'
					),
				};
			}
		}
		return { title };
	};

	const appCreate = kit.define<typeof createInput, { artifact: AppArtifactV1 }>({
		name: 'app-create',
		title: 'Create app artifact',
		description: 'Create a new draft worker app artifact with starter files',
		category: 'builder',
		mutation: true,
		undoable: true,
		executionTime: 'instant',
		expose: WRITE_EXPOSE,
		input: createInput,
		jsonSchema: objectSchema(
			{
				title: { type: 'string', minLength: 1, maxLength: ARTIFACT_LIMITS.maxTitleLength },
				description: { type: 'string', maxLength: ARTIFACT_LIMITS.maxDescriptionLength },
				headless: { type: 'boolean' },
			},
			['title']
		),
		handler: (input, context) =>
			serial(async () => {
				const checked = validateCreateInput(input);
				if ('refusal' in checked) return checked.refusal;
				const { title } = checked;
				const owner = kit.personOf(context);
				const instance = deriveInstanceId(title, await takenInstances());
				const nextRandom = () => context.random?.next() ?? Math.random();
				let id = generateArtifactId(nextRandom);
				while (await store.get<StoredAppArtifactV1>(ARTIFACT_TABLE, id)) {
					id = generateArtifactId(nextRandom);
				}
				const now = new Date(kit.callNow(context)).toISOString();
				// A call recorded before D266 answered no levels: its replay makes the draft it made.
				const recorded = deps.replaying?.()
					? deps.internals?.recordedResult?.(context.traceId)
					: undefined;
				const workspaceOnly =
					recorded?.success === true &&
					(recorded.data as { scopeLevels?: unknown } | undefined)?.scopeLevels === undefined;
				const files = starterFiles({
					instance,
					title,
					description: input.description,
					headless: input.headless === true,
					workspaceOnly,
				});
				const stored: StoredAppArtifactV1 = {
					id,
					workspace,
					instance,
					title,
					owner,
					draft: 'editing',
					publication: 'none',
					revision: 1,
					files,
					check: null,
					versions: 0,
					createdAt: now,
					updatedAt: now,
				};
				await store.create(ARTIFACT_TABLE, stored as never);
				return kit.success(
					{
						artifact: shownArtifact(stored),
						...(workspaceOnly ? {} : { scopeLevels: [...STARTER_SCOPE_LEVELS] }),
					},
					{
						undoCommand: 'app-artifact-delete',
						undoArgs: { artifact: id, onlyUnversioned: true },
					}
				);
			}),
	});

	// ─── 2. app-artifact-list ───────────────────────────────────────────────────

	const listInput = z.strictObject({
		owner: z.optional(z.enum(['me', 'all'])),
		publication: z.optional(z.enum(['none', 'self', 'team', 'revoked'])),
	});

	const appArtifactList = kit.define<typeof listInput, { artifacts: AppArtifactSummaryV1[] }>({
		name: 'app-artifact-list',
		title: 'List app artifacts',
		description: 'List app artifacts visible to you, filtered by owner or publication state',
		category: 'builder',
		mutation: false,
		executionTime: 'instant',
		expose: READ_EXPOSE,
		input: listInput,
		jsonSchema: objectSchema({
			owner: { type: 'string', enum: ['me', 'all'] },
			publication: { type: 'string', enum: ['none', 'self', 'team', 'revoked'] },
		}),
		async handler(input, context) {
			const person = kit.personOf(context);
			const rows = (
				await withPublication(
					(await listWorkspaceArtifacts()).filter((row) => canSeeRecord(row, person))
				)
			)
				.filter((row) => (input.owner === 'me' ? row.owner === person : true))
				.filter((row) =>
					input.publication === undefined ? true : row.publication === input.publication
				)
				.sort((a, b) =>
					a.updatedAt > b.updatedAt
						? -1
						: a.updatedAt < b.updatedAt
							? 1
							: a.id < b.id
								? -1
								: a.id > b.id
									? 1
									: 0
				);
			return kit.success({ artifacts: rows.map(shownSummary) });
		},
	});

	// ─── 3. app-artifact-get ────────────────────────────────────────────────────

	const getInput = z.strictObject({
		artifact: z.optional(idSchema),
	});

	const appArtifactGet = kit.define<typeof getInput, { artifact: AppArtifactMetadataV1 }>({
		name: 'app-artifact-get',
		title: 'Get app artifact',
		description: 'Read one app artifact record without its draft files',
		category: 'builder',
		mutation: false,
		executionTime: 'instant',
		expose: READ_EXPOSE,
		input: getInput,
		jsonSchema: objectSchema({ artifact: ID_JSON }),
		async handler(input, context) {
			if (input.artifact === undefined) return missingArtifactId();
			const person = kit.personOf(context);
			const row = await findArtifact(input.artifact);
			if (!row || !canSeeRecord(row, person)) return notFound();
			const [read] = await withPublication([row]);
			return kit.success({ artifact: shownMetadata(read as StoredAppArtifactV1) });
		},
	});

	// ─── 4. app-draft-read ──────────────────────────────────────────────────────

	const readInput = z.strictObject({
		artifact: z.optional(idSchema),
		paths: z.optional(
			z
				.array(z.string().check(z.minLength(1), z.maxLength(ARTIFACT_LIMITS.maxPathLength)))
				.check(z.maxLength(ARTIFACT_LIMITS.maxFiles))
		),
	});

	const appDraftRead = kit.define<
		typeof readInput,
		{ revision: number; files: Record<string, string> }
	>({
		name: 'app-draft-read',
		title: 'Read app draft files',
		description: 'Read the files of an app draft owned by you',
		category: 'builder',
		mutation: false,
		executionTime: 'instant',
		expose: READ_EXPOSE,
		input: readInput,
		jsonSchema: objectSchema({
			artifact: ID_JSON,
			paths: {
				type: 'array',
				maxItems: ARTIFACT_LIMITS.maxFiles,
				items: { type: 'string', minLength: 1, maxLength: ARTIFACT_LIMITS.maxPathLength },
			},
		}),
		async handler(input, context) {
			if (input.artifact === undefined) return missingArtifactId();
			const person = kit.personOf(context);
			const row = await findArtifact(input.artifact);
			if (!row || !canSeeRecord(row, person)) return notFound();
			if (row.owner !== person) return notOwner();
			const files: Record<string, string> = {};
			if (input.paths === undefined) {
				for (const path of Object.keys(row.files).sort()) {
					files[path] = row.files[path] as string;
				}
			} else {
				for (const path of input.paths) {
					if (Object.hasOwn(row.files, path)) {
						files[path] = row.files[path] as string;
					}
				}
			}
			return kit.success({ revision: row.revision, files });
		},
	});

	// ─── 5. app-draft-write ─────────────────────────────────────────────────────

	const writeInput = z.strictObject({
		artifact: z.optional(idSchema),
		expectedRevision: z.number().check(z.int(), z.minimum(1)),
		files: z.record(z.string(), z.nullable(z.string())),
	});

	type WriteInput = {
		artifact?: string | undefined;
		expectedRevision: number;
		files: Record<string, string | null>;
	};
	type WritePlan =
		| { refusal: CommandResult<never> }
		| {
				row: StoredAppArtifactV1;
				nextFiles: Record<string, string>;
				inverseFiles: Record<string, string | null>;
				bound: number;
		  };

	const validateDraftWrite = async (
		input: WriteInput,
		context: CommandContext,
		markOversizedOnFail: boolean
	): Promise<WritePlan> => {
		const bound = maxInputBytes();
		const overInput = measureJson(input, bound).over;
		const refuse = (refusal: CommandResult<never>): WritePlan => {
			if (markOversizedOnFail && overInput) kit.markOversized(scope, context);
			return { refusal };
		};
		if (input.artifact === undefined) return refuse(missingArtifactId());
		const person = kit.personOf(context);
		const row = await findArtifact(input.artifact);
		if (!row || !canSeeRecord(row, person)) return refuse(notFound());
		if (row.owner !== person) return refuse(notOwner());
		if (row.revision !== input.expectedRevision) {
			return refuse(
				fail(
					'APP_REVISION_CONFLICT',
					`Expected revision ${input.expectedRevision}, but the draft is at revision ${row.revision}`,
					'Read the draft again with app-draft-read and reapply the change',
					{ expectedRevision: input.expectedRevision, currentRevision: row.revision }
				)
			);
		}
		const entries = Object.entries(input.files);
		for (const [path, value] of entries) {
			const problem = validateDraftPath(path);
			if (problem) {
				return refuse(
					fail(
						'VALIDATION_ERROR',
						problem,
						'Use normalized relative file paths outside dist/ (for example src/view.js)'
					)
				);
			}
			if (typeof value === 'string') {
				if (value.includes('\0')) {
					return refuse(
						fail(
							'VALIDATION_ERROR',
							`Draft file '${path}' contains a NUL byte; drafts hold UTF-8 text only`,
							'Remove binary data or NUL bytes from the file'
						)
					);
				}
				const bytes = utf8Bytes(value);
				if (bytes > ARTIFACT_LIMITS.maxFileBytes) {
					return refuse(
						fail(
							'APP_ARTIFACT_LIMIT',
							`File '${path}' is ${bytes} bytes, over the ${ARTIFACT_LIMITS.maxFileBytes}-byte (224 KiB) per-file limit`,
							'Shorten or split the file into smaller modules with app-draft-write',
							{
								limit: 'fileBytes',
								max: ARTIFACT_LIMITS.maxFileBytes,
								actual: bytes,
								path,
							}
						)
					);
				}
			}
		}
		if (overInput) {
			return refuse(
				fail(
					'APP_INPUT_TOO_LARGE',
					`Encoded write input exceeds the ${bound}-byte input limit`,
					'Split the change across smaller app-draft-write calls so each fits within loam.limits.inputBytes',
					{ limit: 'inputBytes', max: bound }
				)
			);
		}
		const nextFiles: Record<string, string> = { ...row.files };
		const inverseFiles: Record<string, string | null> = {};
		for (const [path, value] of entries) {
			inverseFiles[path] = Object.hasOwn(row.files, path) ? (row.files[path] as string) : null;
			if (value === null) {
				delete nextFiles[path];
			} else {
				nextFiles[path] = value;
			}
		}
		const fileCount = Object.keys(nextFiles).length;
		if (fileCount > ARTIFACT_LIMITS.maxFiles) {
			return {
				refusal: fail(
					'APP_ARTIFACT_LIMIT',
					`Draft would hold ${fileCount} files, over the ${ARTIFACT_LIMITS.maxFiles}-file limit`,
					'Remove unused files with app-draft-write by setting their paths to null',
					{ limit: 'files', max: ARTIFACT_LIMITS.maxFiles, actual: fileCount }
				),
			};
		}
		let totalBytes = 0;
		for (const text of Object.values(nextFiles)) totalBytes += utf8Bytes(text);
		if (totalBytes > ARTIFACT_LIMITS.maxDraftBytes) {
			return {
				refusal: fail(
					'APP_ARTIFACT_LIMIT',
					`Draft would total ${totalBytes} bytes, over the ${ARTIFACT_LIMITS.maxDraftBytes}-byte (2 MiB) draft limit`,
					'Remove or shorten files with app-draft-write to stay within 2 MiB',
					{ limit: 'draftBytes', max: ARTIFACT_LIMITS.maxDraftBytes, actual: totalBytes }
				),
			};
		}
		return { row, nextFiles, inverseFiles, bound };
	};

	const appDraftWrite = kit.define<typeof writeInput, { revision: number }>({
		name: 'app-draft-write',
		title: 'Write app draft files',
		description:
			'Apply file updates or deletions (null) to a draft at its current revision; returns the new revision',
		category: 'builder',
		mutation: true,
		undoable: true,
		executionTime: 'instant',
		expose: WRITE_EXPOSE,
		input: writeInput,
		jsonSchema: objectSchema(
			{
				artifact: ID_JSON,
				expectedRevision: {
					type: 'integer',
					minimum: 1,
					maximum: Number.MAX_SAFE_INTEGER,
				},
				files: {
					type: 'object',
					propertyNames: { type: 'string' },
					additionalProperties: { type: ['string', 'null'] },
				} as unknown as JsonSchema,
			},
			['expectedRevision', 'files']
		),
		handler: (input, context) =>
			serial(async () => {
				const checked = await validateDraftWrite(input, context, true);
				if ('refusal' in checked) return checked.refusal;
				const { row, nextFiles, inverseFiles, bound } = checked;
				const nextRevision = row.revision + 1;
				// A write ends the last check: its report and its bundles were of the previous revision.
				const { bundles: _checked, remote: _remote, ...unchecked } = row;
				const updated: StoredAppArtifactV1 = {
					...unchecked,
					draft: 'editing',
					revision: nextRevision,
					files: nextFiles,
					check: null,
					updatedAt: new Date(kit.callNow(context)).toISOString(),
				};
				const { summary } = await runBatch(store, [
					{ op: 'remove', table: ARTIFACT_TABLE, id: row.id },
					{
						op: 'put',
						table: ARTIFACT_TABLE,
						id: row.id,
						data: updated as unknown as Record<string, unknown>,
					},
				]);
				if (summary.failed > 0) {
					throw new Error(`The store could not update artifact '${row.id}'`);
				}
				// 3.7: a write ends the running preview; the next is of a newly checked revision.
				previews.endPreview(row.id);
				const undoArgs = {
					artifact: row.id,
					expectedRevision: nextRevision,
					files: inverseFiles,
				};
				return kit.success(
					{ revision: nextRevision },
					measureJson(undoArgs, bound).over
						? undefined
						: { undoCommand: 'app-draft-write', undoArgs }
				);
			}),
	});

	// ─── 6. app-artifact-delete ─────────────────────────────────────────────────

	const deleteInput = z.strictObject({
		artifact: z.optional(idSchema),
		onlyUnversioned: z.optional(z.boolean()),
	});

	type DeletePlan =
		| { refusal: CommandResult<never> }
		| { row: StoredAppArtifactV1; versions: StoredAppVersionV1[] };

	const validateArtifactDelete = async (
		input: { artifact?: string | undefined; onlyUnversioned?: boolean | undefined },
		context: CommandContext
	): Promise<DeletePlan> => {
		if (input.artifact === undefined) return { refusal: missingArtifactId() };
		const person = kit.personOf(context);
		const row = await findArtifact(input.artifact);
		if (!row || !canSeeRecord(row, person)) return { refusal: notFound() };
		if (row.owner !== person) return { refusal: notOwner() };
		const versions = (await store.list<StoredAppVersionV1>(ARTIFACT_VERSION_TABLE)).data.filter(
			(v) => v.workspace === workspace && v.artifact === row.id
		);
		if (input.onlyUnversioned === true && (row.versions > 0 || versions.length > 0)) {
			return {
				refusal: fail(
					'VALIDATION_ERROR',
					'Cannot undo app-create after a version has been published',
					'Call app-artifact-delete without onlyUnversioned to delete the artifact'
				),
			};
		}
		// The copy says whether a team version of it is live (10.1); the author's own version rows stay `self`.
		const hasLiveTeamVersion = (await team.copyOf(row.id)).some(
			(v) => v.approval.state === 'approved' && v.revoked === undefined
		);
		if (hasLiveTeamVersion) {
			return {
				refusal: fail(
					'APP_ARTIFACT_INSTALLED',
					'Cannot delete an artifact while an approved team version is live',
					'Ask an owner to revoke it with app-revoke'
				),
			};
		}
		return { row, versions };
	};

	const appArtifactDelete = kit.define<typeof deleteInput, Record<string, never>>({
		name: 'app-artifact-delete',
		title: 'Delete app artifact',
		description:
			"Delete an app artifact, its author's store namespaces and previews; refused while an approved team version is live",
		category: 'builder',
		mutation: true,
		destructive: true,
		undoable: false,
		executionTime: 'instant',
		expose: WRITE_EXPOSE,
		input: deleteInput,
		jsonSchema: objectSchema({
			artifact: ID_JSON,
			onlyUnversioned: { type: 'boolean' },
		}),
		handler: (input, context) =>
			serial(async () => {
				const checked = await validateArtifactDelete(input, context);
				if ('refusal' in checked) return checked.refusal;
				const { row, versions } = checked;
				const ops: TypedBatchOperation[] = [{ op: 'remove', table: ARTIFACT_TABLE, id: row.id }];
				for (const v of versions) {
					if (v.audience === 'self') {
						ops.push({ op: 'remove', table: ARTIFACT_VERSION_TABLE, id: v.id });
					}
				}
				// 3.7: delete author's store namespaces and previews; keep other people's installed copy namespaces.
				const storeRows = (
					await store.list<ArtifactStoreRecordV1>(ARTIFACT_STORE_TABLE)
				).data.filter(
					(r) =>
						r.workspace === workspace &&
						r.artifact === row.id &&
						(r.person === row.owner || r.copy === 'preview')
				);
				for (const r of storeRows) {
					ops.push({ op: 'remove', table: ARTIFACT_STORE_TABLE, id: r.id });
				}
				// The owner's installs of its self versions, which go with them (section 10); another person's stay.
				for (const r of (
					await store.list<{ id: string; workspace: string; artifact: string; person: string }>(
						ARTIFACT_INSTALL_TABLE
					)
				).data) {
					if (r.workspace === workspace && r.artifact === row.id && r.person === row.owner)
						ops.push({ op: 'remove', table: ARTIFACT_INSTALL_TABLE, id: r.id });
				}
				// And every person's preview baseline of it (3.7): a later artifact never inherits one.
				for (const b of (
					await store.list<{ id: string; workspace: string; artifact: string }>(
						ARTIFACT_BASELINE_TABLE
					)
				).data) {
					if (b.workspace === workspace && b.artifact === row.id)
						ops.push({ op: 'remove', table: ARTIFACT_BASELINE_TABLE, id: b.id });
				}
				const { summary } = await runBatch(store, ops);
				if (summary.failed > 0) {
					throw new Error(`The store could not delete artifact '${row.id}'`);
				}
				previews.endPreview(row.id);
				published.uninstall(row.id);
				return kit.success({});
			}),
	});

	// ─── 7. app-kit-list ────────────────────────────────────────────────────────

	const kitListInput = z.strictObject({});

	const appKitList = kit.define<typeof kitListInput, { elements: KitElementV1[] }>({
		name: 'app-kit-list',
		title: 'List worker view kit elements',
		description: 'List the tags, attributes, events and methods a worker view may use',
		category: 'builder',
		mutation: false,
		executionTime: 'instant',
		expose: READ_EXPOSE,
		input: kitListInput,
		jsonSchema: objectSchema({}),
		async handler() {
			const source = deps.kitAllowList ?? (() => DEFAULT_KIT_ELEMENTS);
			return kit.success({ elements: cloneKitElements(source()) });
		},
	});

	// ─── 8. app-check (step 5) ──────────────────────────────────────────────────

	const checkInput = z.strictObject({
		artifact: z.optional(idSchema),
	});

	const checkUnavailable = (cause?: unknown): CommandResult<never> =>
		kit.kernelFailure(
			'APP_CHECK_UNAVAILABLE',
			cause === undefined
				? 'This shell was built without app-check'
				: `This shell could not load app-check: ${cause instanceof Error ? cause.message : String(cause)}`,
			'Reload the shell and run app-check again; the browser and desktop shells load it when it first runs',
			{ retryable: cause !== undefined }
		);

	const appCheck = kit.define<typeof checkInput, { report: AppCheckReportV1 }>({
		name: 'app-check',
		title: 'Check app draft',
		description:
			'Check a draft and link its bundles: section 9 rules, then checkApp; a pass marks the draft checked',
		category: 'builder',
		mutation: true,
		undoable: false,
		// A draft with prompts asks a model once a prompt (13.3), which can take minutes.
		executionTime: 'slow',
		expose: WRITE_EXPOSE,
		input: checkInput,
		jsonSchema: objectSchema({ artifact: ID_JSON }),
		handler: (input, context) =>
			// The check, its grade and its record run in one turn of the artifact queue, so the journal's order (calls
			// in the order they end) is the store's: a read meanwhile sees the record before the check, live and in a
			// replay. The grade's time is bounded (13.3), so a slow model holds the queue for `gradeMs` at most.
			serial(async () => {
				if (input.artifact === undefined) return missingArtifactId();
				const person = kit.personOf(context);
				const row = await findArtifact(input.artifact);
				if (!row || !canSeeRecord(row, person)) return notFound();
				if (row.owner !== person) return notOwner();
				const allowed = allowedAt.get(context);
				if (allowed !== undefined && allowed !== row.revision)
					return fail(
						'APP_REVISION_CONFLICT',
						`This check was allowed at revision ${allowed}, but the draft is at revision ${row.revision}`,
						'Run app-check again on the current revision',
						{ currentRevision: row.revision }
					);
				if (!deps.appCheck) return checkUnavailable();
				let loaded: [Awaited<ReturnType<AppCheckPortSource>>, typeof import('./check.js')];
				try {
					loaded = await Promise.all([deps.appCheck(), import('./check.js')]);
				} catch (cause) {
					return checkUnavailable(cause);
				}
				const [port, rules] = loaded;
				const kitSource = deps.kitAllowList ?? (() => DEFAULT_KIT_ELEMENTS);
				const { report, bundles, remote, prompts } = rules.checkArtifact(row.files, port, {
					kit: kitSource(),
				});
				// Its maker reads what a change of levels means before the version is published (D266).
				const levels = report.ok
					? await published.levelNoteOf(row.id, person, report.manifest, true)
					: undefined;
				if (levels !== undefined) report.warnings.push(rules.levelWarning(levels, row.files));
				// A passing check grades the draft's prompts (13.3), or reuses the grade its digest still names.
				let kept = row.affordance;
				if (prompts) {
					const affordance = await gradeDraft(row, report, prompts, rules, context);
					report.affordance = affordance;
					if (!('state' in affordance)) kept = affordance;
					const warning = rules.affordanceWarning(affordance);
					if (warning) report.warnings.push(warning);
				}
				const { bundles: _previous, remote: _remote, affordance: _graded, ...rest } = row;
				const updated: StoredAppArtifactV1 = {
					...rest,
					draft: report.ok ? 'checked' : 'editing',
					check: report,
					...(report.ok ? { bundles, ...(remote !== undefined ? { remote } : {}) } : {}),
					...(kept ? { affordance: kept } : {}),
					updatedAt: new Date(kit.callNow(context)).toISOString(),
				};
				const { summary } = await runBatch(store, [
					{ op: 'remove', table: ARTIFACT_TABLE, id: row.id },
					{
						op: 'put',
						table: ARTIFACT_TABLE,
						id: row.id,
						data: updated as unknown as Record<string, unknown>,
					},
				]);
				if (summary.failed > 0) {
					throw new Error(`The store could not record the check of artifact '${row.id}'`);
				}
				return kit.success({ report: structuredClone(report) });
			}),
	});

	/**
	 * 13.3's grade of a passing draft's prompts: its commands as a copilot is shown an artifact's (3.7), graded by the
	 * workspace's copilot provider (Q13 (a)) unless the record's grade has the same digest; with no provider it is
	 * `ungraded` (`no-model`), and when a request fails or the whole grade outlasts `gradeMs`, `provider-failed`. A
	 * replay asks no model: it takes the grade the call's journal entry recorded, `ungraded` (`no-model`) if none.
	 */
	const gradeDraft = async (
		row: StoredAppArtifactV1,
		report: AppCheckReportV1,
		prompts: NonNullable<ReturnType<CheckRules['checkArtifact']>['prompts']>,
		rules: CheckRules,
		context: CommandContext
	): Promise<NonNullable<AppCheckReportV1['affordance']>> => {
		if (deps.replaying?.()) {
			const recorded = deps.internals?.recordedResult?.(context.traceId) as
				| CommandResult<{ report?: AppCheckReportV1 }>
				| undefined;
			const affordance = recorded?.success ? recorded.data?.report?.affordance : undefined;
			return affordance ?? { state: 'ungraded', reason: 'no-model' };
		}
		const copilot = deps.copilot;
		const configured = copilot?.providers ?? [];
		const provider = configured.find((each) => each.id === copilot?.default) ?? configured[0];
		const runner = copilot?.runner;
		if (!provider || !runner?.pick) return { state: 'ungraded', reason: 'no-model' };
		const tools = artifactAffordanceTools(report.manifest, row.instance);
		const { digest } = sha256TextDigest(
			JSON.stringify([
				tools,
				row.files[rules.AFFORDANCE_FILE],
				provider.id,
				provider.model,
				rules.AFFORDANCE_SYSTEM,
			])
		);
		if (row.affordance?.digest === digest) return structuredClone(row.affordance);
		// The whole grade's bound, and the caller's own stop: either stops the pick under way and fails the grade.
		const bound = new AbortController();
		const timer = setTimeout(() => bound.abort(), rules.AFFORDANCE_LIMITS.gradeMs);
		const stop = () => bound.abort();
		context.signal?.addEventListener('abort', stop, { once: true });
		if (context.signal?.aborted) bound.abort();
		// A runner that ignores the signal still lets the grade go at its bound: each pick races the bound's end.
		const stopped = new Promise<never>((_resolve, reject) => {
			bound.signal.addEventListener('abort', () => reject(new Error('COPILOT_STOPPED')), {
				once: true,
			});
		});
		stopped.catch(() => undefined);
		try {
			const score = await rules.gradeAffordanceCore({
				commands: tools,
				prompts,
				async pick(prompt, commands) {
					if (bound.signal.aborted) throw new Error('COPILOT_STOPPED');
					const answer = await Promise.race([
						runner.pick?.({
							provider,
							system: rules.AFFORDANCE_SYSTEM,
							prompt,
							tools: commands,
							signal: bound.signal,
						}),
						stopped,
					]);
					if (!answer?.ok) throw new Error(answer?.code ?? 'RUN_ERROR');
					return answer.picked;
				},
			});
			return { ...score, model: provider.model, digest };
		} catch {
			return { state: 'ungraded', reason: 'provider-failed' };
		} finally {
			clearTimeout(timer);
			context.signal?.removeEventListener('abort', stop);
		}
	};

	/** Read-only preflight before autonomy enforcement so invalid/unowned targets never prompt the user. */
	const preflight = async (
		name: string,
		input: unknown,
		context: CommandContext
	): Promise<CommandResult<never> | undefined> => {
		if (name === 'app-create') {
			const parsed = createInput.safeParse(input);
			if (!parsed.success) return undefined;
			const checked = validateCreateInput(parsed.data);
			return 'refusal' in checked ? checked.refusal : undefined;
		}
		if (name === 'app-artifact-delete') {
			const parsed = deleteInput.safeParse(input);
			if (!parsed.success) return undefined;
			const checked = await validateArtifactDelete(parsed.data, context);
			return 'refusal' in checked ? checked.refusal : undefined;
		}
		if (name === 'app-draft-write') {
			const parsed = writeInput.safeParse(input);
			if (!parsed.success) return undefined;
			const checked = await validateDraftWrite(parsed.data, context, true);
			return 'refusal' in checked ? checked.refusal : undefined;
		}
		return (
			(await previews.preflight(name, input, context)) ??
			(await published.preflight(name, input, context)) ??
			exported.preflight(name, input, context)
		);
	};

	/**
	 * The revision 3.7's exemption allowed a copilot's `app-check` on, by the call: `app-check` names no revision, so
	 * the check, under the artifact's lock, refuses another one rather than check it unasked (step 9's review).
	 */
	const allowedAt = new WeakMap<CommandContext, number>();
	/** 3.7's third condition, read from the manifest a write leaves, or the draft's: false when it cannot tell. */
	const narrowLoop = async (
		name: string,
		input: unknown,
		context: CommandContext
	): Promise<boolean> => {
		const named = input as { artifact?: unknown; files?: unknown } | null;
		if (typeof named?.artifact !== 'string') return false;
		const found = await owned(named.artifact, context);
		if ('refusal' in found) return false;
		const written = named.files as Record<string, string | null> | undefined;
		const source =
			name === 'app-draft-write' && written && Object.hasOwn(written, 'loam-app.toml')
				? written['loam-app.toml']
				: found.row.files['loam-app.toml'];
		// No manifest is no answer: the loop asks until a readable one grants nothing wider (step 9's review).
		if (source == null || !deps.appCheck) return false;
		try {
			const grants = (await deps.appCheck()).parseManifestToml(source).grants;
			const narrow =
				grants === undefined ||
				(Array.isArray(grants) &&
					grants.every((grant) =>
						NARROW_GRANTS.has((grant as { name?: unknown })?.name as string)
					));
			if (narrow && name === 'app-check') allowedAt.set(context, found.row.revision);
			return narrow;
		} catch {
			return false;
		}
	};

	return {
		commands: [
			appCreate,
			appArtifactList,
			appArtifactGet,
			appDraftRead,
			appDraftWrite,
			appArtifactDelete,
			appKitList,
			appCheck,
			...previews.commands,
			...published.commands,
			...exported.commands,
			...team.commands,
			...installs.commands,
			...revocation.commands,
		] as unknown as ZodCommandDefinition[],
		async teamSettle(rows, staleSince) {
			const copy = await team.settle(rows);
			const revoked = await revocation.settle(rows, staleSince);
			return {
				ops: [...copy.ops, ...revoked.ops],
				// The stops first: a notice that cannot be written never leaves a revoked install running.
				async done(context) {
					await revoked.done(context);
					await copy.done(context);
				},
			};
		},
		teamStale: revocation.teamStale,
		afterAnswer: revocation.afterAnswer,
		teamLock: installs.teamLock,
		installedArtifactOf: (instance) => published.installedArtifactOf(instance),
		installAsk: installs.installAsk,
		redactResultData: redactBuilderResultData,
		redactRecord: (record) => redactBuilderRecord(record, teamInstalls),
		taintSources: (command, input, result) => [
			...artifactTaintSources(command, input, result),
			...previews.taintOf(command),
			...published.taintOf(command, input, result),
		],
		preflight,
		ceilingOf: previews.ceilingOf,
		confirmationFacts: async (name, input, context) =>
			(await previews.confirmationFacts(name, input, context)) ??
			published.confirmationFacts(name, input, context),
		previewDefinitions: previews.definitions,
		previewDefinitionOf: previews.definitionOf,
		endPreviews: previews.endPreviews,
		mayHear(context, scope) {
			const { caller, scope: here } = context as { caller?: string; scope?: ScopeV1 };
			if (caller === undefined || deps.apps().deployed?.(caller)) return true;
			if (published.installedArtifactOf(caller) === undefined && !previews.holds(caller))
				return false;
			return scope?.workspace === here?.workspace && scope?.project === here?.project;
		},
		startRefusal: async ({ profile, artifact }, context) => {
			if (artifact === undefined || profile === undefined)
				return fail(
					'VALIDATION_ERROR',
					'A builder session names its artifact, and only a builder session names one',
					"Pass both profile: 'builder' and artifact, or neither"
				);
			const found = await owned(artifact, context);
			return 'refusal' in found ? found.refusal : undefined;
		},
		narrowLoop,
		previewView: previews.previewView,
		endPreview: previews.endPreview,
		artifactOf: (instance) => published.installedArtifactOf(instance),
	};
}

/** Convenience type alias for tests checking redacted journal entries. */
export type RedactedJournalRecord = JournalRecord;
