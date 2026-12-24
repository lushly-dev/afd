/**
 * @fileoverview Deciding what one deployment entry becomes (phase 1 specification, sections 3 and 10):
 * its record, what refuses it as `loam deployment check` would, and its first layout.
 */

import type { CommandError } from '@lushly-dev/afd-core';
import {
	type ManifestRefusal,
	type ManifestRefusalCode,
	type ManifestV5,
	mountedKeyOf,
	nativeEntryProblem,
	type ProjectionAppV1,
	SERVED_GRANTS_V2,
	SPECIALIST_BUDGET_DEFAULTS_V1,
	TRUST_LINES_V1,
} from '@lushly-dev/loam-manifest';
import { fromJsonSchema, stripOwnProto } from '@lushly-dev/loam-manifest/validate';
import type { ZodType } from 'zod';
import type { LoamKernelErrorCode } from '../errors.js';
import { firstLayoutOf, type LayoutPart, type LayoutStateV0 } from '../layout.js';
import type { AppKind } from '../types.js';
import type { AppRecord } from './operations.js';

const SERVED_GRANTS: ReadonlySet<string> = new Set(SERVED_GRANTS_V2);
const PARTS: readonly LayoutPart[] = ['sidebar', 'inspector', 'panel'];
const TRUST: Readonly<Record<AppKind, AppRecord['detail']['trust']>> = {
	native: 'trusted',
	view: 'sandboxed',
	mounted: 'external',
};
/** Keys of a projection entry only a mounted instance has, `commands` unless it only closes commands to apps (9.1). */
export const MOUNTED_KEYS = [
	'trusted',
	'prefix',
	'audience',
	'transport',
	'route',
	'projects',
	'space',
	'tasks',
	'caller_identity',
	'plugin',
	'workspace_folder',
	'expose',
	'commands',
] as const;
const DEFAULT_ICON = 'system/folder';
const DEFAULT_ORDER = 100;

export const errorOf = (
	code: LoamKernelErrorCode | ManifestRefusalCode,
	message: string,
	suggestion: string,
	details?: Record<string, unknown>
): CommandError => ({
	code,
	message,
	suggestion,
	retryable: false,
	...(details !== undefined ? { details } : {}),
});

/** What fixes a record's shape: the manifest, when one was read, else only the entry. */
export function baseRecord(
	entry: ProjectionAppV1,
	manifest: ManifestV5 | undefined,
	rawKind: unknown,
	source: AppRecord['source'] = 'deployment'
): AppRecord {
	const rail = manifest?.ui?.surfaces?.rail;
	const hasMountedKey = mountedKeyOf(entry, MOUNTED_KEYS) !== undefined;
	const kind: AppKind =
		manifest?.plugin.kind ??
		(rawKind === 'native' || rawKind === 'view' || rawKind === 'mounted'
			? rawKind
			: hasMountedKey
				? 'mounted'
				: 'native');
	return {
		instance: entry.instance,
		app: entry.app,
		kind,
		source,
		scopeLevels: scopeLevelsOf(entry, manifest, kind === 'mounted'),
		rail: railOf(manifest),
		title: entry.title ?? rail?.label ?? manifest?.plugin.title ?? entry.instance,
		icon: rail?.icon ?? DEFAULT_ICON,
		order: entry.order ?? rail?.order ?? DEFAULT_ORDER,
		entry,
		state: 'ready',
		warnings: [],
		notices: [],
		detail: {
			version: manifest?.plugin.version ?? '',
			trust: TRUST[kind],
			// A worker app's line is D212's, as `checkApp` reports it.
			trustLine: (manifest?.view?.runtime === 'worker'
				? TRUST_LINES_V1.worker
				: TRUST_LINES_V1[kind]
			).line,
			surfaces: Object.keys(manifest?.ui?.surfaces ?? {}),
			compositions: [...(manifest?.ui?.compositions ?? [])],
			grants: (manifest?.grants ?? []).map((grant) => ({
				name: grant.name,
				required: grant.required ?? true,
				served: SERVED_GRANTS.has(grant.name),
				reason: grant.reason,
			})),
			contexts: (manifest?.contexts ?? []).map((context) => context.name),
			skills: (manifest?.skills ?? []).map((skill) => skill.name),
			specialists: (manifest?.agents ?? []).map((agent) => ({
				id: agent.id,
				qualifiedId: `${entry.instance}/${agent.id}`,
				title: agent.title,
				description: agent.description,
				tools: [...agent.tools],
				budget: {
					...SPECIALIST_BUDGET_DEFAULTS_V1,
					...(agent.budget ?? {}),
				},
				hasInputSchema: agent.input_schema !== undefined,
			})),
		},
		specialistDefs: (manifest?.agents ?? []).map((agent) => {
			let compiled: ZodType | undefined;
			if (agent.input_schema !== undefined) {
				try {
					compiled = fromJsonSchema(agent.input_schema);
				} catch {
					compiled = undefined;
				}
			}
			return {
				id: agent.id,
				qualifiedId: `${entry.instance}/${agent.id}`,
				instance: entry.instance,
				title: agent.title,
				description: agent.description,
				instructions: agent.instructions,
				tools: [...agent.tools],
				budget: {
					...SPECIALIST_BUDGET_DEFAULTS_V1,
					...(agent.budget ?? {}),
				},
				...(agent.input_schema !== undefined
					? {
							inputSchema: structuredClone(agent.input_schema) as Record<string, unknown>,
							validateInput(input: unknown) {
								if (!compiled) {
									return { ok: false as const, message: 'Specialist input schema is unusable' };
								}
								if (input === null || typeof input !== 'object' || Array.isArray(input)) {
									return { ok: false as const, message: 'Specialist input must be an object' };
								}
								const parsed = compiled.safeParse(stripOwnProto(input));
								if (!parsed.success) {
									return {
										ok: false as const,
										message: parsed.error.issues[0]?.message ?? 'Specialist input is invalid',
									};
								}
								return { ok: true as const, value: parsed.data as Record<string, unknown> };
							},
						}
					: {}),
			};
		}),
		commands: [],
		statusItemIds: new Set(manifest?.ui?.surfaces?.status?.items?.map((item) => item.id) ?? []),
		selections: new Map(),
		statusValues: new Map(),
		...(manifest !== undefined ? { manifest } : {}),
	};
}

export function refusalError(refusals: readonly ManifestRefusal[]): CommandError {
	const first = refusals[0] as ManifestRefusal;
	return errorOf(first.code, first.message, first.suggestion, {
		key: first.key,
		refusals,
	});
}

/** Each kind's own refusal of an entry, as `loam deployment check` names them. */
export function kindRefusal(
	entry: ProjectionAppV1,
	manifest: ManifestV5
): CommandError | undefined {
	if (manifest.plugin.id !== entry.app) {
		return errorOf(
			'DEPLOYMENT_APP_MISMATCH',
			`\`app\` says \`${entry.app}\`, and the package is \`${manifest.plugin.id}\`.`,
			'Name the app the package holds, or point `package` at the right one.'
		);
	}
	// A worker app is `kind = "view"` with `runtime = "worker"` (phase 7 specification, D221): any other kind that sets
	// it is never loaded, as a worker or otherwise.
	if (manifest.view?.runtime === 'worker' && manifest.plugin.kind !== 'view') {
		return errorOf(
			'APP_RUNTIME_REFUSED',
			`\`${entry.instance}\` sets \`runtime = "worker"\` on a ${manifest.plugin.kind} app.`,
			'Set `kind = "view"` for a worker app, or remove `runtime`.'
		);
	}
	const { kind } = manifest.plugin;
	if (kind === 'mounted') {
		if (entry.audience === undefined) {
			return errorOf(
				'DEPLOYMENT_AUDIENCE_REQUIRED',
				'A mounted instance says who it serves.',
				'Set `audience` to `team` or `person`.'
			);
		}
		if (entry.audience === 'team' && transportOf(entry, manifest) === 'stdio') {
			return errorOf(
				'DEPLOYMENT_TEAM_NEEDS_HTTP',
				'A team instance is reached over `http`.',
				'Set `transport = "http"` with a `url`, or `audience = "person"`.'
			);
		}
		return undefined;
	}
	const problem = nativeEntryProblem(entry, MOUNTED_KEYS, manifest);
	return problem && errorOf('DEPLOYMENT_INSTANCE_MISMATCH', problem.message, problem.suggestion);
}

export const transportOf = (entry: ProjectionAppV1, manifest: ManifestV5): 'http' | 'stdio' =>
	entry.transport ?? manifest.mount?.transport ?? 'http';

export function parseAppConfig(
	entry: ProjectionAppV1,
	manifest: ManifestV5
): { ok: true; config: Readonly<Record<string, unknown>> } | { ok: false; error: CommandError } {
	const suggestion = "Match the manifest's `config.schema`.";
	const schema = manifest.config?.schema;
	if (schema === undefined) {
		return entry.config === undefined
			? { ok: true, config: Object.freeze({}) }
			: {
					ok: false,
					error: errorOf('APP_CONFIG_INVALID', 'This app declares no `config.schema`.', suggestion),
				};
	}
	let parsed: ReturnType<ZodType['safeParse']>;
	try {
		parsed = fromJsonSchema(schema).safeParse(entry.config ?? {});
	} catch {
		return {
			ok: false,
			error: errorOf(
				'APP_CONFIG_INVALID',
				"The manifest's `config.schema` cannot be read.",
				suggestion
			),
		};
	}
	if (parsed.success) {
		const data =
			typeof parsed.data === 'object' && parsed.data !== null && !Array.isArray(parsed.data)
				? stripOwnProto(parsed.data as Record<string, unknown>)
				: {};
		return { ok: true, config: Object.freeze(data) };
	}
	// The paths and rules, never the values: a config may hold what a log should not.
	const issues = parsed.error.issues.map(
		(issue) => `${issue.path.join('.') || '(root)'}: ${issue.code}`
	);
	return {
		ok: false,
		error: errorOf(
			'APP_CONFIG_INVALID',
			`The config does not match its schema: ${issues.join(', ')}.`,
			suggestion
		),
	};
}

export function configRefusal(
	entry: ProjectionAppV1,
	manifest: ManifestV5
): CommandError | undefined {
	const result = parseAppConfig(entry, manifest);
	return result.ok ? undefined : result.error;
}

/** The parts a manifest's surfaces declare, which a boot record's `parts` says too. */
export function declaredPartsOf(manifest: ManifestV5 | undefined): LayoutPart[] {
	const surfaces = manifest?.ui?.surfaces ?? {};
	return PARTS.filter((part) => surfaces[part] !== undefined);
}

/** An instance's first layout: the defaults, undeclared parts closed, with the preset over them (4.5). */
export function firstLayout(manifest: ManifestV5 | undefined): {
	initial: LayoutStateV0;
	declared: Set<LayoutPart>;
} {
	return firstLayoutOf(declaredPartsOf(manifest), manifest?.ui?.layout);
}

/**
 * The levels an entry serves (phase 2 specification, 2.2): `app.scope_levels`, or `["workspace"]`, and
 * `["project"]` for a mounted entry that names `projects` (9.1).
 */
export function scopeLevelsOf(
	entry: ProjectionAppV1,
	manifest: ManifestV5 | undefined,
	mounted: boolean
): Array<'workspace' | 'project'> {
	if (mounted && entry.projects !== undefined) return ['project'];
	return [...(manifest?.app?.scope_levels ?? ['workspace'])];
}

/** `false` for a rail-less plugin: `ui.documents` with no rail, sidebar or main (8.3). */
export function railOf(manifest: ManifestV5 | undefined): boolean {
	const surfaces = manifest?.ui?.surfaces ?? {};
	const documents = (manifest?.ui as { documents?: unknown } | undefined)?.documents !== undefined;
	return !(documents && !surfaces.rail && !surfaces.sidebar && !surfaces.main);
}

/** The shell's own domains and every domain a deployment entry has taken so far (D66). */
export class DomainHolders {
	private readonly held = new Map<string, string>();
	private readonly appsSeen = new Set<string>();

	constructor(private readonly shell: ReadonlySet<string>) {}

	/** Claim an app's id as its domain. */
	claimApp(entry: ProjectionAppV1): CommandError | undefined {
		const id = entry.app;
		const holder = this.held.get(id);
		if (holder !== undefined) {
			return errorOf(
				'APP_DOMAIN_CONFLICT',
				`The domain \`${id}\` is already used by instance \`${holder}\`.`,
				'Rename the app, or set another prefix on that instance.'
			);
		}
		this.held.set(id, entry.instance);
		return undefined;
	}

	/** Claim a mounted instance's prefix, as `deployment check` does (3.1). */
	claimPrefix(entry: ProjectionAppV1, manifest: ManifestV5 | undefined): CommandError | undefined {
		const { instance, app } = entry;
		const named = entry.prefix !== undefined;
		const first = !this.appsSeen.has(app);
		this.appsSeen.add(app);
		if (!named && !first) {
			return errorOf(
				'INSTANCE_PREFIX_REQUIRED',
				`A further instance of \`${app}\` must name its own prefix.`,
				`Set \`prefix\` on \`${instance}\`.`
			);
		}
		const prefix = entry.prefix ?? manifest?.mount?.prefix;
		if (prefix === undefined) return undefined;
		const holder = this.held.get(prefix);
		if (holder !== undefined || this.shell.has(prefix)) {
			return errorOf(
				'INSTANCE_PREFIX_CONFLICT',
				holder !== undefined
					? `Command prefix \`${prefix}\` is already used by instance \`${holder}\`; choose another prefix for \`${instance}\`.`
					: `Command prefix \`${prefix}\` is a shell domain; choose another prefix for \`${instance}\`.`,
				'Choose another prefix.'
			);
		}
		this.held.set(prefix, instance);
		return undefined;
	}
}
