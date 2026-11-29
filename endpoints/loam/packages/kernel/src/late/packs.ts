/**
 * @fileoverview Stage-B agent pack loading, read-only `pack-list`/`pack-get` commands,
 * active-scope skill context, palette prompt commands (`pack:<packId>/<cmdId>`), and
 * pack specialist runtime descriptors (phase 5 specification, 9.6, T42, P5-B7).
 *
 * Lives in the `late` chunk and NEVER statically imports classic Zod or `@lushly-dev/loam-manifest/validate`.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import {
	defineCommandWithSchema,
	success,
	type ZodCommandDefinition,
} from '@lushly-dev/afd-server/define';
import type { PackCommandV1, PackDetailV1, ProjectionPackV5 } from '@lushly-dev/loam-manifest';
import type { PromptFieldV1, PromptSchemaV1 } from '@lushly-dev/loam-sdk';
import * as z from 'zod/mini';
import type { LoadedPackData } from '../apps/packs-loader.js';
import type { AppSpecialistRuntimeV1 } from '../apps-runtime.js';
import { callScope } from '../boot-commands.js';
import type { CopilotOptionsV1, PackSkillContextV1 } from '../copilot/types.js';
import { kernelFailure } from '../errors.js';
import { createPaletteIndex, type PaletteItem } from '../palette-index.js';
import type { AccessActorV1 } from '../scope/access.js';
import type { ScopeV1 } from '../scope/records.js';
import type { ScopeRuntime } from '../scope/runtime.js';

const MAX_SKILLS_TOTAL_BYTES = 65_536;
const MAX_SKILL_CATALOG_ENTRIES = 64;
const MAX_SKILL_CATALOG_BYTES = 16_384;
const PACK_RENDERED_PROMPT_MAX_CHARS = 32_768;
const ENCODER = new TextEncoder();

export interface PackCommandEntry {
	packId: string;
	packTitle: string;
	qualifiedId: string;
	command: PackCommandV1;
}

export interface PackCommandRows {
	search(query: string, context: CommandContext, limit: number): PaletteItem[];
}

export interface PacksRuntime {
	setLoaded(items: readonly LoadedPackData[]): void;
	readonly commands: ZodCommandDefinition[];
	specialists(): AppSpecialistRuntimeV1[];
	skillsFor(scope: ScopeV1, text?: string): PackSkillContextV1[];
	readonly paletteRows: PackCommandRows;
	commandFor(qualifiedId: string, scope: ScopeV1): PackCommandEntry | undefined;
}

type LoadedPack = LoadedPackData;

export interface PacksDeps {
	scope: ScopeRuntime;
}

function packVisibleInScope(
	entry: ProjectionPackV5,
	scope: ScopeV1,
	projectSlugOf: (projectId: string) => string | undefined
): boolean {
	if (scope.project !== undefined) {
		if (!entry.scopeLevels.includes('project')) return false;
		if (entry.projects !== undefined) {
			const slug = projectSlugOf(scope.project);
			return (
				entry.projects.includes(scope.project) ||
				(slug !== undefined && entry.projects.includes(slug))
			);
		}
		return true;
	}
	return entry.scopeLevels.includes('workspace');
}

/** Validate parameters and render `{{param}}` placeholders for a pack palette command (9.6). */
export function renderPackCommandPrompt(
	command: PackCommandV1,
	rawInput: unknown
): { ok: true; text: string } | { ok: false; message: string } {
	const params = command.parameters ?? [];
	const inputObj =
		rawInput === undefined || rawInput === null
			? {}
			: typeof rawInput === 'object' && !Array.isArray(rawInput)
				? (rawInput as Record<string, unknown>)
				: undefined;
	if (!inputObj) return { ok: false, message: 'Input must be an object' };

	const known = new Map(params.map((p) => [p.name, p]));
	for (const key of Object.keys(inputObj)) {
		if (!known.has(key)) return { ok: false, message: `Unknown parameter '${key}'` };
	}

	const values = new Map<string, string>();
	for (const param of params) {
		const expectedType = param.type ?? 'string';
		const given = inputObj[param.name];
		const value = given !== undefined ? given : param.default;
		if (value === undefined) {
			if (param.required) {
				return { ok: false, message: `Missing required parameter '${param.name}'` };
			}
			values.set(param.name, '');
			continue;
		}
		if (typeof value !== expectedType) {
			return { ok: false, message: `Parameter '${param.name}' must be a ${expectedType}` };
		}
		values.set(param.name, String(value));
	}

	const rendered = command.template.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_-]*)\s*\}\}/g, (m, k) =>
		values.has(k) ? (values.get(k) as string) : m
	);
	if (rendered.trim().length === 0) {
		return { ok: false, message: 'Rendered prompt must not be empty' };
	}
	if (rendered.length > PACK_RENDERED_PROMPT_MAX_CHARS) {
		return {
			ok: false,
			message: `Rendered prompt exceeds ${PACK_RENDERED_PROMPT_MAX_CHARS} characters`,
		};
	}
	return { ok: true, text: rendered };
}

/** Build a `PromptInputV1['schema']` for a pack palette command's parameters. */
export function packCommandPromptSchema(command: PackCommandV1): PromptSchemaV1 {
	const properties: Record<string, PromptFieldV1> = {};
	const required: string[] = [];
	for (const param of command.parameters ?? []) {
		properties[param.name] = {
			type: param.type ?? 'string',
			...(param.title !== undefined ? { title: param.title } : {}),
			...(param.description !== undefined ? { description: param.description } : {}),
			...(param.default !== undefined ? { default: param.default } : {}),
		};
		if (param.required) required.push(param.name);
	}
	return {
		type: 'object',
		properties,
		...(required.length > 0 ? { required } : {}),
	};
}

/** Build `runNow`, `packCommand`, `checkPackPromptProvider`, `recordedResult`, and `runPackPrompt` callbacks for `createConfirmations` / `palette-run` (9.6). */
export function packPromptBindings(
	packs: PacksRuntime,
	deps: {
		runNow?: (
			iface: 'palette' | 'agent' | 'apps',
			name: string,
			input: unknown,
			fields: Record<string | symbol, unknown>
		) => Promise<CommandResult>;
		copilot?: CopilotOptionsV1;
		internals?: { recordedResult?: (traceId: string | undefined) => CommandResult | undefined };
	}
) {
	const { runNow, copilot, internals } = deps;
	const execNow = (
		iface: 'palette' | 'agent' | 'apps',
		name: string,
		input: unknown,
		fields: Record<string | symbol, unknown>
	) =>
		runNow?.(iface, name, input, fields) ??
		Promise.resolve(
			kernelFailure(
				'HUMAN_REQUIRED',
				'This kernel cannot run a confirmed call',
				'None: only a kernel runs one'
			)
		);
	return {
		runNow: execNow,
		...(internals?.recordedResult ? { recordedResult: internals.recordedResult } : {}),
		checkPackPromptProvider(): CommandResult<never> | undefined {
			const configured = copilot?.providers ?? [];
			if (configured.length === 0 || !copilot?.runner) {
				return kernelFailure(
					'COPILOT_PROVIDER_MISSING',
					'No model is configured for the copilot',
					'Add a [[copilot.providers]] table to loam.deployment.toml and re-run loam deployment write'
				);
			}
			return undefined;
		},
		packCommand(qualifiedId: string, scope: ScopeV1) {
			const found = packs.commandFor(qualifiedId, scope);
			if (!found) return undefined;
			return {
				title: `${found.packTitle}: ${found.command.title}`,
				description: found.command.description,
				template: found.command.template,
				hasParameters: (found.command.parameters?.length ?? 0) > 0,
				schema: packCommandPromptSchema(found.command),
				render: (rawInput: unknown) => renderPackCommandPrompt(found.command, rawInput),
			};
		},
		async runPackPrompt(
			text: string,
			scope: ScopeV1,
			fields: Record<string | symbol, unknown>
		): Promise<CommandResult> {
			const started = await execNow('palette', 'copilot-session-start', {}, { ...fields, scope });
			if (!started.success) return started;
			const sessionId = (started.data as { session?: { id?: string } } | undefined)?.session?.id;
			if (!sessionId) {
				return kernelFailure(
					'COPILOT_SESSION_NOT_FOUND',
					'Could not start a copilot session for the pack command',
					'Check your copilot provider configuration'
				);
			}
			return execNow(
				'palette',
				'copilot-message-send',
				{ session: sessionId, text },
				{ ...fields, scope }
			);
		},
	};
}

export function createPacksRuntime(deps: PacksDeps): PacksRuntime {
	const loaded = new Map<string, LoadedPack>();

	const projectSlugOf = (projectId: string): string | undefined =>
		deps.scope.projects.get(projectId)?.slug;

	/** Filter a pack's `projects` list strictly through `deps.scope.allows` so inaccessible project slugs never leak. */
	const visibleProjects = (
		projects: readonly string[] | undefined,
		actor: AccessActorV1
	): string[] | undefined => {
		if (projects === undefined) return undefined;
		const allowed: string[] = [];
		for (const ref of projects) {
			const project = deps.scope.project(ref);
			if (
				project !== undefined &&
				deps.scope.allows(actor, { workspace: deps.scope.workspace.id, project: project.id })
			) {
				allowed.push(ref);
			}
		}
		return allowed.length > 0 ? allowed : undefined;
	};

	const resolveQueryScope = (
		projectRef: string | undefined,
		context: CommandContext
	): ScopeV1 | undefined => {
		const actor = context.actor as AccessActorV1;
		if (projectRef !== undefined) {
			const project = deps.scope.project(projectRef);
			if (!project) return undefined;
			const target: ScopeV1 = { workspace: deps.scope.workspace.id, project: project.id };
			return deps.scope.allows(actor, target) ? target : undefined;
		}
		return callScope(context);
	};

	const projectNotFound = () =>
		kernelFailure(
			'PROJECT_NOT_FOUND',
			'No project with that name or id is available to you',
			'List projects you can access with project-list'
		);

	const packNotFound = (pack: string) =>
		kernelFailure(
			'PACK_NOT_FOUND',
			`No agent pack '${pack}' is available in this scope`,
			'List installed agent packs with pack-list'
		);

	function setLoaded(items: readonly LoadedPackData[]): void {
		loaded.clear();
		for (const item of items) loaded.set(item.manifest.id, item);
	}

	const packListInput = z.strictObject({
		project: z.optional(z.string().check(z.minLength(1), z.maxLength(64))),
	});
	const packList = defineCommandWithSchema<typeof packListInput, { packs: unknown[] }>({
		name: 'pack-list',
		title: 'List agent packs',
		description: 'List deployer-installed agent packs visible in the current scope',
		category: 'pack',
		mutation: false,
		executionTime: 'instant',
		input: packListInput,
		jsonSchema: {
			type: 'object',
			properties: {
				project: { type: 'string', minLength: 1, maxLength: 64 },
			},
			additionalProperties: false,
		},
		async handler(input, context) {
			const effective = resolveQueryScope(input.project, context);
			if (!effective) return projectNotFound();
			const actor = context.actor as AccessActorV1;
			const rows = [...loaded.values()]
				.filter((item) => packVisibleInScope(item.entry, effective, projectSlugOf))
				.sort((a, b) => (a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0))
				.map(({ entry, manifest }) => {
					const scopedProjects = visibleProjects(entry.projects, actor);
					return {
						id: entry.id,
						title: entry.title,
						version: entry.version,
						description: manifest.description,
						bundleSha256: entry.bundleSha256,
						enabled: entry.enabled,
						scopeLevels: [...entry.scopeLevels],
						...(scopedProjects !== undefined ? { projects: scopedProjects } : {}),
						skills: manifest.skills.length,
						commands: manifest.commands.length,
						specialists: manifest.specialists.length,
						candidateConnectors: manifest.candidateConnectors.length,
					};
				});
			return success({ packs: rows });
		},
	});

	const packGetInput = z.strictObject({
		pack: z.string().check(z.minLength(1), z.maxLength(64)),
		project: z.optional(z.string().check(z.minLength(1), z.maxLength(64))),
	});
	const packGet = defineCommandWithSchema<typeof packGetInput, { pack: PackDetailV1 }>({
		name: 'pack-get',
		title: 'Get an agent pack',
		description:
			'Inspect one deployer-installed agent pack: its skills, palette commands, specialists, and candidate .mcp.json connectors',
		category: 'pack',
		mutation: false,
		executionTime: 'instant',
		input: packGetInput,
		jsonSchema: {
			type: 'object',
			properties: {
				pack: { type: 'string', minLength: 1, maxLength: 64 },
				project: { type: 'string', minLength: 1, maxLength: 64 },
			},
			required: ['pack'],
			additionalProperties: false,
		},
		async handler(input, context) {
			const effective = resolveQueryScope(input.project, context);
			if (!effective) return projectNotFound();
			const found = loaded.get(input.pack);
			if (!found || !packVisibleInScope(found.entry, effective, projectSlugOf)) {
				return packNotFound(input.pack);
			}
			const { entry, manifest } = found;
			const actor = context.actor as AccessActorV1;
			const scopedProjects = visibleProjects(entry.projects, actor);
			// Explicit typed PackDetailV1 construction: NEVER spread raw manifest entries (no raw skill body,
			// prompt template, specialist instructions, raw input_schema, or raw pin objects; spec 9.6).
			const detail: PackDetailV1 = {
				id: entry.id,
				title: entry.title,
				version: entry.version,
				description: manifest.description,
				bundleSha256: entry.bundleSha256,
				enabled: entry.enabled,
				scopeLevels: [...entry.scopeLevels],
				...(scopedProjects !== undefined ? { projects: scopedProjects } : {}),
				skills: manifest.skills.map((s) => ({
					id: s.id,
					title: s.title,
					description: s.description,
				})),
				commands: manifest.commands.map((c) => ({
					id: c.id,
					qualifiedId: `pack:${entry.id}/${c.id}`,
					title: c.title,
					description: c.description,
					...(c.parameters !== undefined
						? { parameters: c.parameters.map((p) => ({ ...p })) }
						: {}),
				})),
				specialists: found.specialists.map((s) => ({
					id: s.id,
					qualifiedId: s.qualifiedId,
					title: s.title,
					description: s.description,
					tools: [...s.tools],
					budget: { ...s.budget },
					hasInputSchema: s.inputSchema !== undefined,
				})),
				candidateConnectors: manifest.candidateConnectors.map((c) => ({
					id: c.id,
					transport: c.transport,
					status: c.status,
					...(c.mountedInstance !== undefined ? { mountedInstance: c.mountedInstance } : {}),
				})),
			};
			return success({ pack: detail });
		},
	});

	const paletteRows: PackCommandRows = {
		search(query, context, limit) {
			const effective = callScope(context);
			const entries: Array<{
				name: string;
				title: string;
				description: string;
				packTitle: string;
			}> = [];
			for (const item of loaded.values()) {
				if (!item.entry.enabled) continue;
				if (!packVisibleInScope(item.entry, effective, projectSlugOf)) continue;
				for (const cmd of item.manifest.commands) {
					entries.push({
						name: `pack:${item.entry.id}/${cmd.id}`,
						title: cmd.title,
						description: cmd.description,
						packTitle: item.entry.title,
					});
				}
			}
			if (entries.length === 0) return [];
			const titleByName = new Map(entries.map((e) => [e.name, e.packTitle]));
			const idx = createPaletteIndex(entries);
			return idx.search(query, limit).map(
				(row): PaletteItem => ({
					...row,
					kind: 'pack-command',
					app: titleByName.get(row.name) ?? 'Agent pack',
				})
			);
		},
	};

	return {
		setLoaded,
		commands: [packList, packGet] as unknown as ZodCommandDefinition[],
		specialists() {
			const out: AppSpecialistRuntimeV1[] = [];
			for (const item of loaded.values()) {
				if (!item.entry.enabled) continue;
				out.push(...item.specialists);
			}
			return out;
		},
		skillsFor(scope, text = '') {
			const lower = text.toLowerCase();
			const active: Array<{
				pack: string;
				id: string;
				title: string;
				description: string;
				body: string;
				matched: boolean;
			}> = [];
			for (const item of loaded.values()) {
				if (!item.entry.enabled) continue;
				if (!packVisibleInScope(item.entry, scope, projectSlugOf)) continue;
				for (const skill of item.manifest.skills) {
					const matched =
						lower.length > 0 &&
						(lower.includes(skill.id.toLowerCase()) ||
							lower.includes(item.entry.id.toLowerCase()) ||
							lower.includes(skill.title.toLowerCase()));
					active.push({
						pack: item.entry.id,
						id: skill.id,
						title: skill.title,
						description: skill.description,
						body: skill.body,
						matched,
					});
				}
			}
			// Prioritize explicitly referenced skills, then deterministic pack/id order.
			// Only matched skills attach their bodies (bounded to 64 KiB); catalog is bounded by entry count and bytes.
			active.sort(
				(a, b) =>
					Number(b.matched) - Number(a.matched) ||
					(a.pack < b.pack ? -1 : a.pack > b.pack ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
			);
			let usedCatalogBytes = 0;
			let usedBodyBytes = 0;
			const out: PackSkillContextV1[] = [];
			for (const s of active) {
				if (out.length >= MAX_SKILL_CATALOG_ENTRIES) break;
				const catalogBytes = ENCODER.encode(
					`${s.pack}/${s.id} (${s.title}): ${s.description}`
				).length;
				if (usedCatalogBytes + catalogBytes > MAX_SKILL_CATALOG_BYTES) break;
				usedCatalogBytes += catalogBytes;
				const bodyBytes = ENCODER.encode(s.body).length;
				const attach =
					s.matched && bodyBytes > 0 && usedBodyBytes + bodyBytes <= MAX_SKILLS_TOTAL_BYTES;
				if (attach) usedBodyBytes += bodyBytes;
				out.push({
					pack: s.pack,
					id: s.id,
					title: s.title,
					description: s.description,
					...(attach ? { body: s.body } : {}),
				});
			}
			return out;
		},
		paletteRows,
		commandFor(qualifiedId, scope) {
			if (!qualifiedId.startsWith('pack:')) return undefined;
			const slash = qualifiedId.indexOf('/');
			if (slash < 6) return undefined;
			const packId = qualifiedId.slice(5, slash);
			const cmdId = qualifiedId.slice(slash + 1);
			const found = loaded.get(packId);
			if (!found?.entry.enabled) return undefined;
			if (!packVisibleInScope(found.entry, scope, projectSlugOf)) return undefined;
			const command = found.manifest.commands.find((c) => c.id === cmdId);
			if (!command) return undefined;
			return { packId, packTitle: found.entry.title, qualifiedId, command };
		},
	};
}
