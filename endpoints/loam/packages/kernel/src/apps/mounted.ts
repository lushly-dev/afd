/**
 * @fileoverview The mounted kind (phase 1 specification, section 7): discovery through `afd-help` and
 * `afd-detail`, naming, exposure, pinning, and the commands a discovery registers. A mounted server is
 * untrusted (D65), so what it says sets display and defaults only, every field is read for what it is, and
 * no text it sends reaches an error's message: a refusal's body can name what a page should not hold.
 */

import {
	type CommandContext,
	type CommandError,
	type CommandResult,
	failure,
	type JournalRecord,
	type JsonSchema,
	success,
} from '@lushly-dev/afd-core';
import type { AnyZodCommandDefinition } from '@lushly-dev/afd-server/define';
import { defineCommandWithSchema } from '@lushly-dev/afd-server/define';
import type { ManifestV5, ProjectionAppV1, ProjectionMountedV1 } from '@lushly-dev/loam-manifest';
import { mountCommandName } from '@lushly-dev/loam-manifest/validate';
import { z } from 'zod';
import type {
	CommandOwner,
	MountedSlotSubscriptionsV1,
	MountedTaskHostV1,
} from '../apps-runtime.js';
import type { KernelFieldContext } from '../context-fields.js';
import { kernelFailure, PAGE_DECIDED } from '../errors.js';
import type { TrustedCallV1 } from '../scope/phase4-records.js';
import type { ScopeV1, WorkspaceAppV1 } from '../scope/records.js';
import type { KernelPorts, McpToolCallResult, MountTransport } from '../types.js';
import {
	MOUNT_FAILURE_CODES,
	MOUNT_FAILURES,
	MOUNT_TIMEOUT_UNSETTLED,
	type MountFailureCode,
	mountError,
	SWITCHED_OFF,
	supersededAnswer,
} from './mounted-failures.js';
import { mountedCallMeta, workspaceGrant } from './workspace-grant.js';

export { MOUNT_FAILURE_CODES, type MountFailureCode };

import type { EngineIdentity } from './engine-account.js';
import { type CommandFlags, flagsOf, labelsOf } from './exposure.js';
import { createAssetReader } from './mounted-asset.js';
import { createViewCaller, withFiles } from './mounted-call.js';
import {
	APPROVAL_META_KEY,
	createInstanceHold,
	heldEnded,
	holdsApprovalKey,
	type MountReleaseV1,
	pastLabelWalk,
	previewInput,
	previewReady,
	previewRefused,
	previewSource,
	previewSpecOf,
	RELEASING,
	type ReleasingV1,
	releasableRead,
	releaseWarnings,
	takeToken,
	withoutTokens,
} from './mounted-release.js';
import { createMountedSlotSubscriptions } from './mounted-subscriptions.js';
import {
	createMountedTaskHost,
	hasDeclaredPreview,
	hasTaskMethods,
	MODERN_MCP_VERSION,
	type MountedTaskHostDeps,
	validTaskStateOf,
} from './mounted-tasks.js';
import * as viewTasks from './mounted-view-task.js';
import type { AppRecord } from './operations.js';
import {
	discoverMountedViews,
	discoverPlainMcp,
	type MountedViewEntry,
	PLAIN_MCP_DISCOVERY_LIMITS,
	parsePlainMcpResult,
} from './plain-mcp.js';
import {
	commandSends,
	mountOverrides,
	openToAgents,
	trustedApp,
	trustedCall,
} from './trusted-app.js';
import type { AppsHost } from './types.js';

export { PLAIN_MCP_DISCOVERY_LIMITS };

export const DISCOVERY_DEADLINE_MS = 10_000;
export const MOUNTED_CALL_DEADLINE_MS = 60_000;
/** At most one automatic discovery per instance in this time (7.3). */
export const AUTO_DISCOVERY_MS = 30_000;
/** A name, as a warning repeats it. The rest of a server's text stays where it was sent. */
const WARNING_NAME_MAX = 256;
const DETAIL_BATCH = 10;

/**
 * What one discovery keeps of what a server says (9.9), so a server cannot make a list, a form or a journal
 * entry as large as it likes, and a catalog always fits the journal's bound and so always replays.
 */
export const DISCOVERY_LIMITS = Object.freeze({
	commands: 1_000,
	titleChars: 200,
	descriptionChars: 4_000,
	schemaBytes: 64 * 1024,
	/** Past this a recursive read of a schema or a result, here or in a browser's JSON, can overflow. */
	depth: 64,
	warnings: 20,
	catalogBytes: 200 * 1024,
});
/** A result nests more than a schema may, and past this `JSON.stringify` can overflow, losing its entry. */
const RESULT_DEPTH_MAX = 256;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** Whether a JSON value nests past `limit`, by a walk with no recursion, since it may nest past the stack. */
function deeperThan(value: unknown, limit: number): boolean {
	const stack: Array<[unknown, number]> = [[value, 1]];
	while (stack.length > 0) {
		const [item, depth] = stack.pop() as [unknown, number];
		if (typeof item !== 'object' || item === null) continue;
		if (depth > limit) return true;
		for (const child of Object.values(item)) stack.push([child, depth + 1]);
	}
	return false;
}

const lengthOf = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;

/**
 * What a transport's rejection means. A port says so with `code`, and anything else cannot be told from a
 * network that failed. Its message is not read: an HTTP error's can hold the refusal's body.
 */
function failureOf(cause: unknown, signal: AbortSignal | undefined): MountFailureCode {
	if (signal?.aborted) return 'MOUNT_TIMEOUT';
	const code = (cause as { code?: unknown } | null | undefined)?.code;
	return typeof code === 'string' && MOUNT_FAILURE_CODES.has(code as MountFailureCode)
		? (code as MountFailureCode)
		: 'MOUNT_UNREACHABLE';
}

/** Settle with `signal` as well, so a port that ignores it cannot outlive a deadline. */
function raced<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise<T>((resolve, reject) => {
		const abort = () => reject(signal.reason);
		signal.addEventListener('abort', abort, { once: true });
		work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
	});
}

// ─── A result ───────────────────────────────────────────────────────────────────

function resultBody(result: McpToolCallResult): unknown {
	if (result.structuredContent !== undefined) return result.structuredContent;
	const text = Array.isArray(result.content)
		? result.content.find((part) => part?.type === 'text')?.text
		: undefined;
	if (typeof text !== 'string') return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** The server's metadata and error, without any mark only the kernel may set. */
function withoutLoamMarks(value: Readonly<Record<string, unknown>>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(value).filter(([key]) => !key.startsWith('dev.loam/')));
}

/** A server's error, each field read for what it is. A shape a reader's `String()` cannot print goes. */
function readError(error: Readonly<Record<string, unknown>>): Record<string, unknown> {
	const { suggestion, retryable, details, ...rest } = error;
	return {
		...rest,
		...(typeof suggestion === 'string' ? { suggestion } : {}),
		...(typeof retryable === 'boolean' ? { retryable } : {}),
		...(isRecord(details) ? { details: withoutLoamMarks(details) } : {}),
	};
}

/**
 * A tool's answer as a `CommandResult`, labeled untrusted (7.3), keeping whatever else the server sent. A
 * server is untrusted, so a `dev.loam/` key of its own never survives: a forged seq or trust label, or
 * `dev.loam/page-decided`, would say something the kernel did not.
 */
export function parseMountedResult(result: McpToolCallResult, instance: string): CommandResult {
	// Every approval token goes first, for every instance and caller (phase 5 specification, 7.2).
	const body = withoutTokens(resultBody(result));
	const invalid = () =>
		kernelFailure(
			'MOUNT_RESULT_INVALID',
			MOUNT_FAILURES.MOUNT_RESULT_INVALID.message,
			MOUNT_FAILURES.MOUNT_RESULT_INVALID.suggestion
		);
	if (!isRecord(body) || typeof body.success !== 'boolean') return invalid();
	// One a journal could not write would lose the entry of a call that ran.
	if (deeperThan(body, RESULT_DEPTH_MAX)) return invalid();
	const { error, metadata } = body;
	if (
		!body.success &&
		!(isRecord(error) && typeof error.code === 'string' && typeof error.message === 'string')
	) {
		return invalid();
	}
	return {
		...body,
		...(isRecord(error) ? { error: readError(error) } : {}),
		metadata: {
			...(isRecord(metadata) ? withoutLoamMarks(metadata) : {}),
			'dev.loam/trust': 'untrusted',
			'dev.loam/instance': instance,
			'dev.loam/replay': 'recorded',
			// Whether the server sent structured data: a result read from its text duplicate is content whole, whatever
			// its entry's `labels` (phase 5 specification, 5.1).
			'dev.loam/structured': result.structuredContent !== undefined,
		},
	} as unknown as CommandResult;
}

/** A journal is not a mounted server's archive (7.6). */
export const RECORDED_RESULT_MAX_BYTES = 256 * 1024;
const RECORDED_TEXT_MAX = 2_000;

/**
 * What the journal keeps of an input the kernel's 256 KiB bound refused: its document or artifact id
 * only when it is one, 1 to 128 characters; a refused value of any other size is left out too.
 */
export function oversizedInput(input: unknown): { document?: string; artifact?: string } {
	const { document, artifact } = (input ?? {}) as { document?: unknown; artifact?: unknown };
	const out: { document?: string; artifact?: string } = {};
	if (typeof document === 'string' && document.length > 0 && document.length <= 128)
		out.document = document;
	if (typeof artifact === 'string' && artifact.length > 0 && artifact.length <= 128)
		out.artifact = artifact;
	return out;
}

/** A recorded entry over the bound keeps what a replay and a reader need of it, and no `data`. */
export function boundRecorded(record: JournalRecord, oversized?: Set<string>): JournalRecord {
	// A call the kernel's own 256 KiB bound refused, by the mark it set at that check, is journaled with
	// only its document's id, so a refused save does not itself store what it refused (documents
	// specification, 4.4). The result is never read for it: an app's own refusal keeps its input.
	if (record.traceId !== undefined && oversized?.delete(record.traceId)) {
		return { ...record, input: oversizedInput(record.input) };
	}
	if (record.context?.replay !== 'recorded' && record.command !== 'task-start') return record;
	const bytes = lengthOf(record.result);
	if (bytes <= RECORDED_RESULT_MAX_BYTES) return record;
	const { success: ok, error, metadata } = record.result;
	return {
		...record,
		result: {
			success: ok,
			...(error
				? {
						error: {
							code: String(error.code).slice(0, WARNING_NAME_MAX),
							message: String(error.message).slice(0, RECORDED_TEXT_MAX),
							...(typeof error.suggestion === 'string'
								? { suggestion: error.suggestion.slice(0, RECORDED_TEXT_MAX) }
								: {}),
						},
					}
				: {}),
			// The kernel's own marks: the rest is the server's, and may be what made this too large.
			metadata: Object.fromEntries(
				Object.entries(metadata ?? {}).filter(([key]) => key.startsWith('dev.loam/'))
			),
			data: { truncated: true, bytes },
		},
	};
}

// ─── A mapped space ─────────────────────────────────────────────────────────────

export type PinnedInput =
	| { ok: true; input: unknown }
	| { ok: false; result: CommandResult<never> };

/**
 * A project's mapped space, set on the input (7.5). Loam's policy on its own calls, not a boundary inside
 * the server. Phase 1 has no project, so its call site passes `null` and phase 2 only supplies the scope.
 */
export function pinMountedInput(
	entry: Pick<ProjectionAppV1, 'space'>,
	scope: { project: string } | null,
	schema: unknown,
	input: unknown
): PinnedInput {
	if (scope === null || !entry.space || !Object.hasOwn(entry.space, scope.project)) {
		return { ok: true, input };
	}
	const space = entry.space[scope.project];
	const properties = isRecord(schema) ? schema.properties : undefined;
	if (!isRecord(properties) || !Object.hasOwn(properties, 'space')) return { ok: true, input };
	const given = isRecord(input) ? input : {};
	if ((given.space !== undefined && given.space !== space) || given.spaces !== undefined) {
		return {
			ok: false,
			result: kernelFailure(
				'MOUNT_SPACE_PINNED',
				`Project \`${scope.project}\` is pinned to the space \`${space}\``,
				'Switch project, or drop `spaces`.',
				{ details: { project: scope.project, space } }
			),
		};
	}
	return { ok: true, input: { ...given, space } };
}

/**
 * 3.4's line 7, first (phase 2 specification, 9.2): an instance whose entry lists `projects` serves those
 * projects alone, by slug, and nothing at workspace level. The kernel's `opensIn` reads the same list
 * against the same slug, so an app that cannot open in a project has every call refused there too. This is
 * the instance's own refusal, before any request: a call the kernel did not open, an agent's, still stops.
 * Its suggestion names only the listed projects `visible` lets the caller enter, so a non-member learns of
 * no restricted project, as `PROJECT_NOT_FOUND` keeps it (3.4).
 */
export function unlistedProject(
	entry: Pick<ProjectionAppV1, 'projects'>,
	slug: string | undefined,
	visible: (slug: string) => boolean
): CommandResult<never> | undefined {
	const listed = entry.projects;
	if (listed === undefined || (slug !== undefined && listed.includes(slug))) return undefined;
	const shown = listed.filter(visible);
	return kernelFailure(
		'MOUNT_PROJECT_NOT_LISTED',
		slug === undefined
			? 'This instance serves only its projects'
			: `This instance does not serve the project \`${slug}\``,
		`Switch to a project this instance serves${shown.length > 0 ? `: ${shown.join(', ')}` : ''}`
	);
}

// ─── Discovery ──────────────────────────────────────────────────────────────────

/** One command of a catalog: what discovery built, journaled so a replay rebuilds it (7.6). */
export interface CatalogCommandV1 extends CommandFlags {
	workspaceFolder?: string;
	/** What an agent's call of it does while its app is trusted, for one the manifest lists (#5633). */
	trust?: TrustedCallV1;
	/** Whether it sends something out, by its manifest or deployer (#5633, #6172). */
	sends?: true;
	name: string;
	/** The server's own name for it. */
	tool: string;
	firstClass: boolean;
	title?: string;
	description: string;
	inputSchema: unknown;
	/**
	 * Discovery replaced the server's schema, omitted or with a root not an object's, with `{ type: 'object' }`: whether
	 * `{}` meets the server's own is not known, so no chord runs it (step 7's R11; the sixth and seventh rounds' 1).
	 * Discovery always says, so a journaled command that does not predates the flag (#1673; {@link journaledReplaced}).
	 */
	replaced?: boolean;
	undoable?: boolean;
	approval?: 'required';
	task?: 'optional' | 'required';
}

export interface MountWarningV1 {
	code: string;
	message: string;
	suggestion: string;
}

export interface InstanceCatalogV1 {
	protocolVersion: string;
	/** The transport's word that its lane carries a person's approval (phase 5 specification, 7.2). */
	approvals?: true;
	/** Server advertised `capabilities.resources.subscribe === true` on a lane that supports subscriptions (#4861). */
	resourcesSubscribe?: true;
	toolStrategy?: string;
	/** Set when discovery fell back to plain MCP `tools/list` (phase 5 specification, 9.7, T43). */
	plainMcp?: true;
	/** Discovered `ui://` views when the deployer enabled `views = true` (phase 5 specification, 9.7). */
	views?: MountedViewEntry[];
	commands: CatalogCommandV1[];
	warnings: MountWarningV1[];
}

class MountFailure extends Error {
	constructor(readonly failure: MountFailureCode) {
		super(failure);
	}
}

/** A meta-tool's result. A tool error or anything else is `MOUNT_NOT_AFD`: 7.3's third step. */
async function metaTool(
	transport: MountTransport,
	name: string,
	args: unknown,
	signal: AbortSignal | undefined
): Promise<Readonly<Record<string, unknown>>> {
	let answer: McpToolCallResult;
	try {
		answer = await transport.callTool(name, args, signal);
	} catch (cause) {
		const code = failureOf(cause, signal);
		throw new MountFailure(code === 'MOUNT_RESULT_INVALID' ? 'MOUNT_NOT_AFD' : code);
	}
	// No approval token is kept from discovery either, so none reaches a catalog or its journal entry (7.2).
	const result = withoutTokens(resultBody(answer));
	if (!isRecord(result) || result.success !== true) throw new MountFailure('MOUNT_NOT_AFD');
	return result;
}

const shown = (name: string): string => name.slice(0, WARNING_NAME_MAX);

/**
 * What a registry advertises, which must say `type: 'object'`, since MCP tool arguments always are. A root
 * with no type keeps its keywords, and the console's form reads them. The server validates either way. A
 * schema too deep or too large is none at all, since the command could not be offered safely (9.9). One
 * omitted, or whose root is not an object's, becomes `{ type: 'object' }`, `replaced`: whether `{}` meets
 * the server's own is not known, so no chord runs it (step 7's R11; the sixth and seventh rounds' 1).
 */
function advertisedSchema(
	reported: unknown
): { schema: Readonly<Record<string, unknown>>; replaced: boolean } | undefined {
	if (!isRecord(reported) || (reported.type !== undefined && reported.type !== 'object')) {
		return { schema: { type: 'object' }, replaced: true };
	}
	if (deeperThan(reported, DISCOVERY_LIMITS.depth)) return undefined;
	if (lengthOf(reported) > DISCOVERY_LIMITS.schemaBytes) return undefined;
	return { schema: { ...reported, type: 'object' }, replaced: false };
}

/**
 * A journaled command as discovery would mark it now (#1673). One journaled before step 7 carries no `replaced`, and its
 * omitted schema, or a root not an object's, became `{ type: 'object' }` alone: such a schema is taken as replaced, since
 * whether `{}` meets the server's own cannot be decided from the journal, and no chord runs it until a refresh.
 */
function journaledReplaced(command: unknown): unknown {
	if (!isRecord(command) || typeof command.replaced === 'boolean') return command;
	const schema = command.inputSchema;
	const bare = isRecord(schema) && Object.keys(schema).length === 1 && schema.type === 'object';
	return bare ? { ...command, replaced: true } : command;
}

/** A tool's name for the filter: `AFD-call` and ` afd_help` are `afd-*` too. The hosted relay refuses by it (8.1). */
export const isMetaTool = (name: string): boolean => /^\s*afd[^a-z0-9]/i.test(name);

/**
 * Connect, read the commands, name them and apply what the deployer said (7.3, steps 1 to 7). It registers
 * nothing: conflicts and the registries are the caller's. It does not call `listTools`: the SDK compiles each
 * listed `outputSchema` and checks later results against it in the page, so a catastrophic `pattern` there
 * stalls the tab at every boot, and `afd-help` already says the strategy and the first-class tools (9.9).
 */
export async function discoverInstance(
	entry: Pick<ProjectionAppV1, 'instance' | 'prefix' | 'expose' | 'commands'> & {
		workspace_folder?: unknown;
		labels?: unknown;
		views?: unknown;
	},
	manifest: ManifestV5,
	transport: MountTransport,
	signal?: AbortSignal
): Promise<InstanceCatalogV1> {
	const { protocolVersion, approvals, resourcesSubscribe } = await transport.connect(signal);
	let help: Readonly<Record<string, unknown>>;
	try {
		help = await metaTool(transport, 'afd-help', { format: 'full' }, signal);
	} catch (cause) {
		if (cause instanceof MountFailure && cause.failure === 'MOUNT_NOT_AFD') {
			return discoverPlainMcp(
				entry,
				manifest,
				transport,
				protocolVersion,
				approvals,
				{
					isMetaTool,
					flagsOf,
					failureOf,
					mountFailure: (code) => new MountFailure(code),
				},
				signal,
				resourcesSubscribe
			);
		}
		throw cause;
	}
	const data = isRecord(help.data) ? help.data : {};
	const rows = Array.isArray(data.commands) ? data.commands : undefined;
	if (!rows) {
		return discoverPlainMcp(
			entry,
			manifest,
			transport,
			protocolVersion,
			approvals,
			{
				isMetaTool,
				flagsOf,
				failureOf,
				mountFailure: (code) => new MountFailure(code),
			},
			signal,
			resourcesSubscribe
		);
	}
	// A tool is first-class only on a `hybrid` server, the only strategy whose `afd-help` reports such tools and routes
	// them by name: the hosted relay forwards a bare name on the same rule, so the two agree (phase 6 specification, 8.2).
	const firstClass = new Set(
		data.toolStrategy === 'hybrid' && Array.isArray(data.firstClassTools)
			? data.firstClassTools.filter((name) => typeof name === 'string')
			: []
	);
	const { mount } = manifest;
	const only = mount?.only ? new Set(mount.only) : undefined;
	const names = [
		...new Set(
			rows.flatMap((row): string[] => {
				const name = isRecord(row) ? row.name : undefined;
				if (typeof name !== 'string' || name === '' || isMetaTool(name)) return [];
				return only && !only.has(name) ? [] : [name];
			})
		),
	];

	const warnings: MountWarningV1[] = [];
	if (names.length > DISCOVERY_LIMITS.commands) {
		warnings.push({
			code: 'MOUNT_CATALOG_TOO_LARGE',
			message: `This instance reports ${names.length} commands, and only the first ${DISCOVERY_LIMITS.commands} are read.`,
			suggestion: 'Name the ones you want under `mount.only`.',
		});
		names.length = DISCOVERY_LIMITS.commands;
	}
	const details = new Map<string, Readonly<Record<string, unknown>>>();
	for (let start = 0; start < names.length; start += DETAIL_BATCH) {
		const batch = names.slice(start, start + DETAIL_BATCH);
		const detail = await metaTool(transport, 'afd-detail', { command: batch }, signal);
		const answered = Array.isArray(detail.data) ? detail.data : [];
		for (const item of answered) {
			if (isRecord(item) && typeof item.name === 'string' && batch.includes(item.name)) {
				details.set(item.name, item);
			}
		}
	}

	const manifestPrefix = mount?.prefix ?? manifest.plugin.id;
	const prefix = entry.prefix ?? manifestPrefix;
	// By the name the rule gives, so a case variant of `wipe` is not a tool the deployer never named.
	const nameOf = (tool: string, override?: string) =>
		mountCommandName(manifestPrefix, prefix, tool, override);
	const { matchesOf, overrideOf } = mountOverrides(mount?.tools, nameOf);
	// Two tools that come to one name: the server may not choose which a deployer's words apply to.
	const taken = new Map<string, number>();
	for (const tool of names) {
		const named = nameOf(tool, overrideOf(tool)?.name);
		if (typeof named === 'string') taken.set(named, (taken.get(named) ?? 0) + 1);
	}
	const commands: CatalogCommandV1[] = [];
	let catalogBytes = 0;
	for (const tool of names) {
		const detail = details.get(tool);
		if (!detail || detail.found === false) {
			warnings.push({
				code: 'MOUNT_TOOL_UNNAMEABLE',
				message: `\`afd-help\` lists \`${shown(tool)}\`, and \`afd-detail\` does not find it.`,
				suggestion: "Report this to the server's owner.",
			});
			continue;
		}
		if (detail.callable === false) continue;
		const override = overrideOf(tool);
		const named = nameOf(tool, override?.name);
		if (typeof named !== 'string') {
			warnings.push({
				code: 'MOUNT_TOOL_UNNAMEABLE',
				message: `The tool \`${shown(tool)}\` has no valid command name.`,
				suggestion: 'Add an override with a `name` under `mount.tools`.',
			});
			continue;
		}
		if ((taken.get(named) ?? 0) > 1) {
			warnings.push({
				code: 'APP_COMMAND_CONFLICT',
				message: `More than one tool comes to the name \`${shown(named)}\`, so \`${shown(tool)}\` is not registered.`,
				suggestion:
					'Report this to the server, or name them apart with `name` under `mount.tools`.',
			});
			continue;
		}
		const advertised = advertisedSchema(detail.inputSchema);
		if (advertised === undefined) {
			warnings.push({
				code: 'MOUNT_SCHEMA_UNUSABLE',
				message: `The input schema of \`${shown(named)}\` is too deep or too large, so it is not registered.`,
				suggestion: "Report this to the server's owner.",
			});
			continue;
		}
		const listedOverride =
			entry.commands && Object.hasOwn(entry.commands, named) ? entry.commands[named] : undefined;
		const grant = workspaceGrant(entry, override?.effects, listedOverride?.effects, warnings);
		if (!grant) continue;
		const flags = flagsOf(
			{
				...(typeof detail.mutation === 'boolean' ? { mutation: detail.mutation } : {}),
				...(typeof detail.destructive === 'boolean' ? { destructive: detail.destructive } : {}),
			},
			override?.effects,
			entry,
			listedOverride
		);
		const approval = detail.approval === 'required' ? ('required' as const) : undefined;
		const matches = matchesOf(tool);
		const sends = commandSends(
			{ name: tool, listed: override, aliases: matches },
			listedOverride?.effects
		);
		const trust = trustedCall(
			manifest.mount,
			{ name: tool, listed: override, aliases: matches },
			{ ...flags, approval },
			listedOverride?.effects
		);
		const command: CatalogCommandV1 = {
			...flags,
			...grant,
			...(trust ? { trust } : {}),
			...(sends ? { sends: true as const } : {}),
			name: named,
			tool,
			firstClass: firstClass.has(tool),
			...(typeof detail.title === 'string' && detail.title !== ''
				? { title: detail.title.slice(0, DISCOVERY_LIMITS.titleChars) }
				: {}),
			description:
				typeof detail.description === 'string'
					? detail.description.slice(0, DISCOVERY_LIMITS.descriptionChars)
					: '',
			inputSchema: advertised.schema,
			replaced: advertised.replaced,
			...(detail.undoable === true ? { undoable: true } : {}),
			...(approval ? { approval } : {}),
			...(detail.task === 'optional' || detail.task === 'required' ? { task: detail.task } : {}),
		};
		// Counted as step 7 wrote it, so the explicit `replaced: false` takes no room from the cap (#1673).
		const { replaced: _replaced, ...counted } = command;
		catalogBytes += lengthOf(advertised.replaced ? command : counted);
		if (catalogBytes > DISCOVERY_LIMITS.catalogBytes) {
			warnings.push({
				code: 'MOUNT_CATALOG_TOO_LARGE',
				message:
					'This instance reports more than a catalog holds, so its later commands are not registered.',
				suggestion: 'Name the ones you want under `mount.only`.',
			});
			break;
		}
		commands.push(command);
	}
	for (const name of Object.keys(entry.commands ?? {})) {
		if (!commands.some((command) => command.name === name)) {
			warnings.push({
				code: 'INSTANCE_OVERRIDE_UNKNOWN',
				message: `\`commands."${name}"\` names no command this instance reported.`,
				suggestion: 'Add an override with the final name, or remove this one.',
			});
		}
	}
	const views = await discoverMountedViews(entry, transport, signal);
	return {
		protocolVersion,
		...(approvals === true ? { approvals: true as const } : {}),
		...(resourcesSubscribe === true ? { resourcesSubscribe: true as const } : {}),
		...(typeof data.toolStrategy === 'string' ? { toolStrategy: data.toolStrategy } : {}),
		...(views !== undefined ? { views } : {}),
		commands,
		warnings: warnings.slice(0, DISCOVERY_LIMITS.warnings),
	};
}

// ─── The commands of one instance ───────────────────────────────────────────────

/** What `app-instance-list` adds for an instance that has been discovered. */
export interface MountedReading {
	protocolVersion?: string;
	/** The transport's word that this lane carries a person's approval (7.2); never listed. */
	approvals?: true;
	/** Server advertised `capabilities.resources.subscribe === true` on a lane that supports subscriptions (#4861). */
	resourcesSubscribe?: true;
	toolStrategy?: string;
	plainMcp?: true;
	views?: readonly MountedViewEntry[];
	discoveredAt?: string;
	warnings: readonly MountWarningV1[];
}

export interface MountedHost {
	reading: MountedReading;
	/** `app-instance-refresh`: discover again, or keep the last good commands and say why not. */
	refresh(person?: string): Promise<CommandResult>;
	/** End the discovery that still runs, if any: its app was switched off, so it answers now and installs nothing (#5933). */
	stopRefresh(): void;
	/** Register what a journal recorded, with no network (7.6). */
	applyCatalog(catalog: unknown): void;
	/** Whether the app is trusted now (#5633), by its record here or by `held`. */
	trusted(held?: WorkspaceAppV1): boolean;
	/** The commands agents may call now, with the server's own name for each. */
	agentCommands(): readonly Pick<CatalogCommandV1, 'name' | 'tool'>[];
	/** Register the last catalog again where the app's trust is not the one it was registered with, with no network. */
	followTrust(): void;
	approvalOf(command: string): 'required' | undefined;
	/** A `ui://` view for `shell-open` (phase 5 specification, 9.3), read within its bounds; never a tool call. */
	view(uri: string): Promise<CommandResult>;
	/** An image of this instance for its open view, by a template it advertises (9.3's amendment for #4859); never a tool call. */
	asset(uri: string): Promise<CommandResult>;
	/** A `tools/call` from this instance's open view to the instance itself (9.3's amendment for #4860), as the person's. */
	viewCall(params: unknown, scope: ScopeV1): Promise<McpToolCallResult>;
	/** Slot-scoped resource subscription session for an open `mounted-ui` view (9.3's amendment for #4861). */
	subscriptions(
		scope: ScopeV1,
		options: { live(): boolean; onNotify(): void; person: string | undefined }
	): MountedSlotSubscriptionsV1;
	/** MCP Tasks bridge for `task-*` commands (Mail F8, spec §6.3–§6.5). */
	readonly tasks: MountedTaskHostV1;
	dispose(): Promise<void>;
}

/** `shell-open`'s bounds on a mounted view (9.3): its HTML at most 2 MiB, read within 10 seconds, as HTML alone. */
export const MOUNTED_VIEW_LIMITS = Object.freeze({
	bytes: 2 * 1024 * 1024,
	ms: 10_000,
	mime: Object.freeze(['text/html', 'text/html;profile=mcp-app']),
});

export interface MountedHostOptions {
	record: AppRecord;
	entry: ProjectionAppV1;
	manifest: ManifestV5;
	host: AppsHost;
	ports: KernelPorts;
	/** The runtime's live list and map, which the kernel's registries read from. */
	commands: AnyZodCommandDefinition[];
	owners: Map<string, CommandOwner>;
	/** True only when this mount reaches its instance through `loam-host`'s hosted relay (#3836). */
	relayed?: boolean;
	/** What a declaring engine is told about each call (#5639). Absent: nothing. */
	identity?: EngineIdentity;
}

/**
 * A mounted command's input, which its server validates; the kernel refuses only `dev.afd/approval` at any depth, since
 * approval evidence is never input (phase 5 specification, 7.2).
 */
const looseInput = z.looseObject({}).refine((input) => !holdsApprovalKey(input), {
	message:
		'Input may not hold the key "dev.afd/approval": approval evidence is never input. Remove it; Loam presents a person\'s approval itself, after they confirm in the shell.',
});

export function createMountedHost(options: MountedHostOptions): MountedHost {
	const { record, entry, manifest, host, ports, commands, owners, relayed = false } = options;
	const { instance, app } = record;
	const { identity } = options;
	let transport: MountTransport | undefined;
	let running:
		| {
				person: string | undefined;
				cancel: AbortController;
				promise: Promise<CommandResult>;
		  }
		| undefined;
	/** Set by `dispose`: a refresh that waited behind a hold opens nothing after it (#2137). */
	let disposed = false;
	let lastAutomatic = Number.NEGATIVE_INFINITY;
	const approvals = new Map<string, 'required'>();
	/** The instance's hold, and each command the shell may release with the read that previews it (7.2). */
	const held = createInstanceHold();
	const releases = new Map<string, MountReleaseV1>();
	let plainMcp = false;

	const reading: MountedReading = { warnings: [] };

	/** The kernel's own answer for a held command it cannot release (7.2), in words for the person and the deployer. */
	function unreleased(
		why: 'entry' | 'preview' | 'era' | 'approver' | 'refused' | 'unconfirmed'
	): CommandResult<never> {
		const because = {
			entry:
				'its entry does not say `approvals = "shell"` and give the command a preview, so Loam does not present it',
			preview:
				"its entry's preview names no read of this instance callable on its own, or reads by a key the command's input does not name",
			era: "this instance's lane carries no person's approval: only the desktop's `stdio` and `http` lanes and a hosted deployment's relay, on MCP 2026-07-28, do",
			approver: 'the server does not accept Loam as an approver, so it sent no approval to present',
			refused: 'the server refused the approval Loam presented',
			unconfirmed: 'no person confirmed this call in the shell, so Loam presents nothing',
		}[why];
		return kernelFailure(
			'MOUNT_APPROVAL_UNAVAILABLE',
			`This command needs a person's approval at its server, and ${because}`,
			why === 'entry' || why === 'preview'
				? 'Run the command at the server\'s own terminal, or give its instance entry `approvals = "shell"` and the command a `preview` naming a read of the same instance, for a server that accepts Loam as an approver.'
				: "Run the command at the server's own terminal, or ask the server's owner to accept Loam as an approver over MCP 2026-07-28.",
			{ retryable: false }
		);
	}

	/** The release of `command`, from the entry's preview (7.2): its read, its hold and whether it is ready. */
	function releaseOf(name: string): MountReleaseV1 | undefined {
		const preview = previewSpecOf(entry, name);
		if (!preview) return undefined;
		const target = () => catalogCommands.find((each) => each.name === preview.command);
		return {
			preview,
			blocked() {
				// Its read, and every key it reads by one the held command's own input names (the re-check's I2).
				if (!previewReady(entry, catalogCommands, name)) return 'preview';
				// The transport's own word, never the version the server answered (the trust review's B4).
				return reading.approvals === true ? undefined : 'era';
			},
			async read(input, context, holder, signal) {
				const read = target();
				if (!releasableRead(read) || !read) return { ok: false, code: 'preview' };
				const held = catalogCommands.find((each) => each.name === name);
				const source = previewSource(
					preview,
					read.inputSchema,
					input,
					(given) => (held ? pinnedFor(held, given, context) : { ok: true, input: given }),
					(given) => pinnedFor(read, given, context)
				);
				if (!source.ok) return source;
				const narrowed = previewInput(preview, source.input);
				if (!narrowed) return { ok: false, code: 'preview-input' };
				// A read for this confirmation alone: no release rides on it, and its hold lets it through.
				const own = { ...context, ...(signal ? { signal } : {}) } as unknown as Record<
					symbol,
					unknown
				>;
				delete own[RELEASING];
				delete own[viewTasks.VIEW_TASK];
				const result = await call(read, narrowed, own as unknown as CommandContext, holder);
				if (!result.success) return previewRefused(result as CommandResult<never>);
				// Labelled as 5.1 reads the answer: content whole unless the entry vouches, the data is structured, nothing at
				// its top is labelled content, and the walk reads it whole (the re-check's I1).
				const top = result as unknown as { trust?: unknown; data?: { trust?: unknown } };
				const structured =
					result.metadata?.['dev.loam/structured'] === true &&
					top.trust !== 'content' &&
					top.data?.trust !== 'content' &&
					!pastLabelWalk(result.data, result.error);
				return {
					ok: true,
					read: {
						command: read.name,
						input: narrowed,
						data: result.data,
						labels: !plainMcp && structured ? labelsOf(entry) : 'whole',
					},
				};
			},
			hold: (confirmation) => held.hold(confirmation),
		};
	}
	/** The commands discovery admitted, exposed as the app's trust opens them, for a preview's read and a task's state. */
	let catalogCommands: CatalogCommandV1[] = [];
	/** The catalog last registered, as discovery built it, and the trust it was registered with (#5633). */
	let installed: { catalog: InstanceCatalogV1; trusted: boolean } | undefined;
	const trusted = (held = host.scope.workspaceApps.get(instance)) => trustedApp(held, entry);

	function failed(error: CommandError): CommandResult<never> {
		record.state = 'failed';
		record.error = error;
		return failure(error);
	}

	/** The input `command` is sent with in this call's scope: its project's mapped space set on it (7.5). */
	function pinnedFor(
		command: CatalogCommandV1,
		input: unknown,
		context: CommandContext
	): PinnedInput {
		const { scope } = context as KernelFieldContext;
		const slug = scope?.project && host.scope.projects.get(scope.project)?.slug;
		return pinMountedInput(entry, slug ? { project: slug } : null, command.inputSchema, input);
	}

	/** Refuses an unlisted project, naming those `actor`, whole (3.3), may enter: through the runtime, so nothing of first paint's is imported. */
	const unlisted: MountedTaskHostDeps['unlistedProject'] = (slug, actor, workspace) =>
		unlistedProject(entry, slug, (listed) => {
			const project = host.scope.projects.all().find((candidate) => candidate.slug === listed);
			return project !== undefined && host.scope.allows(actor, { workspace, project: project.id });
		});

	async function call(
		command: CatalogCommandV1,
		input: unknown,
		context: CommandContext,
		/** A preview read for this confirmation, which its hold lets through (7.2). */
		holder?: string
	): Promise<CommandResult> {
		// The effective scope, after the middleware's lines 1 to 6: ids, never a name (9.2).
		const { scope, surface } = context as KernelFieldContext;
		const slug = scope?.project && host.scope.projects.get(scope.project)?.slug;
		const refused = unlisted(slug, context.actor, scope?.workspace ?? '');
		if (refused) return refused;
		const live = transport;
		if (record.state === 'failed' || !live) {
			const { message, suggestion, retryable } = MOUNT_FAILURES.MOUNT_UNREACHABLE;
			return kernelFailure('MOUNT_UNREACHABLE', message, suggestion, {
				retryable,
				details: {
					...(record.error !== undefined ? { cause: record.error.code } : {}),
					[PAGE_DECIDED]: true,
				},
			});
		}
		const pinned = pinnedFor(command, input, context);
		if (!pinned.ok) return pinned.result;
		// A view's files, which the input, the gates and the journal hold no bytes of (9.3's amendment for #4860).
		const sentInput = withFiles(pinned.input, context);
		const viewTask =
			viewTasks.isOwnViewCall(context, instance) && tasks.taskInfo(command.name).eligible;
		const deadline = AbortSignal.timeout(MOUNTED_CALL_DEADLINE_MS);
		// A confirmed run's hold ends every call of it at the hold's deadline (7.2).
		const releasing = (context as unknown as Record<symbol, unknown>)[RELEASING] as
			| ReleasingV1
			| undefined;
		const signal = AbortSignal.any([
			deadline,
			...(context.signal ? [context.signal] : []),
			...(releasing ? [releasing.signal] : []),
		]);
		let meta: Record<string, unknown> = mountedCallMeta(command, context, relayed, entry.transport);
		// Whether the transport was handed this call; a view's own task is, once it is past the hold (#4944).
		let dispatched = false;
		const send = (extra?: Record<string, unknown>): Promise<McpToolCallResult> => {
			dispatched = true;
			const sent = extra ? { ...meta, ...extra } : meta;
			return raced(
				command.firstClass
					? live.callTool(command.tool, sentInput, signal, sent)
					: live.callTool('afd-call', { command: command.tool, input: sentInput }, signal, sent),
				signal
			);
		};
		const failed = (cause: unknown): CommandResult<never> => {
			if (context.signal?.aborted) {
				return kernelFailure('CALL_ABORTED', 'The call was aborted', 'Run it again', {
					details: { [PAGE_DECIDED]: true },
				});
			}
			if (releasing?.signal.aborted) return heldEnded();
			const code = failureOf(cause, signal);
			if (code === 'MOUNT_TASK_REQUIRED') {
				return kernelFailure(
					'HOST_LOAM_TASK_REQUIRED',
					'This command runs only as a task',
					'Start it with task-start',
					{
						retryable: false,
						recovery: { kind: 'call', command: 'task-start' },
					}
				);
			}
			const { message, suggestion, retryable } =
				code === 'MOUNT_TIMEOUT' && dispatched && command.mutation
					? MOUNT_TIMEOUT_UNSETTLED
					: MOUNT_FAILURES[code];
			return kernelFailure(code, message, suggestion, { retryable });
		};
		let leave: () => void = () => {};
		let result: CommandResult;
		try {
			let answer: McpToolCallResult;
			try {
				// Held by another confirmation (7.2): waits for its outcome, within its deadline; a later hold waits for it.
				leave = await held.enter(context, signal, holder);
				if (identity) meta = { ...meta, ...(await raced(identity.call(context), signal)) };
				dispatched = viewTask;
				answer = viewTask
					? await viewTasks.awaitViewTask(
							() => (record.state === 'failed' || disposed ? undefined : transport),
							command,
							sentInput,
							meta,
							viewTasks.waitSignal(context.signal, releasing?.signal),
							raced,
							host.clock,
							() => leave()
						)
					: await send();
			} catch (cause) {
				return cause instanceof viewTasks.ViewTaskEnded ? cause.result : failed(cause);
			}
			// The token, from the answer alone: the result below has none, and nothing keeps the answer.
			const token = takeToken(resultBody(answer));
			const parseAnswer = (raw: McpToolCallResult) =>
				plainMcp
					? parsePlainMcpResult(raw, instance, parseMountedResult, surface === 'view')
					: parseMountedResult(raw, instance);
			result = parseAnswer(answer);
			if (result.error?.code === 'APPROVAL_REQUIRED') {
				const release = releases.get(command.name);
				const blocked = release ? release.blocked() : 'entry';
				if (blocked) return unreleased(blocked);
				// Never retried without a person's confirm: a released command is asked before it is sent (the late
				// gate's `askedFor`), so only its confirmed run holds a release.
				if (!releasing) return unreleased('unconfirmed');
				// No token: the server does not name Loam an approver.
				if (!token || !held.holds(releasing.confirmation)) return unreleased('approver');
				// The one retry a person's confirm covers (7.2's step 5): this confirmation's run, holding the instance.
				let retried: McpToolCallResult;
				try {
					retried = await send({ [APPROVAL_META_KEY]: token });
				} catch (cause) {
					return failed(cause);
				}
				const again = parseAnswer(retried);
				return again.error?.code === 'APPROVAL_REQUIRED' ? unreleased('refused') : again;
			}
		} finally {
			leave();
		}
		// Not from a confirmed run or a preview read for one: its own rediscovery would wait for the hold it holds (#2137).
		if (result.error?.code === 'COMMAND_NOT_FOUND' && !releasing && holder === undefined) {
			// Once, and then the call's failure as it was: the instance may have restarted with other plugins.
			const now = host.clock();
			if (now - lastAutomatic >= AUTO_DISCOVERY_MS) {
				lastAutomatic = now;
				// Unqueued: this runs inside a call that may itself be queued behind stage B. As the call's own
				// actor, copied, so an agent's call re-discovers as that agent (phase 3 specification, 3.1).
				await host.runAs(
					'app-instance-refresh',
					{ instance },
					undefined,
					context.actor ? { actor: context.actor } : {},
					true
				);
			}
		}
		return result;
	}

	/**
	 * A command the entry lets apps call (7.5) sets `expose.apps` (phase 5 specification, 9.1), so only AFD's
	 * `createAppCallRegistry` runs another app's call to it, after `call-grant.ts`'s rule: the person's palette and the
	 * agent keep the entry's own exposure.
	 */
	function define(command: CatalogCommandV1): AnyZodCommandDefinition {
		const jsonSchema = (command.inputSchema ?? {
			type: 'object',
			additionalProperties: true,
		}) as JsonSchema;
		return defineCommandWithSchema({
			name: command.name,
			description: command.description,
			mutation: command.mutation,
			input: looseInput,
			jsonSchema,
			advertisedInputSchema: command.inputSchema as never,
			...(command.title !== undefined ? { title: command.title } : {}),
			...(command.destructive ? { destructive: true } : {}),
			...(command.undoable ? { undoable: true } : {}),
			expose: {
				palette: command.expose.palette,
				agent: command.expose.agent,
				mcp: false,
				cli: false,
				...(command.expose.apps === true ? { apps: true } : {}),
			},
			handler: (input: unknown, context: CommandContext) => call(command, input, context),
		});
	}

	/** Conflicts, then the registries (7.3, step 8). What conflicts becomes a warning, and is unregistered. */
	function install(catalog: InstanceCatalogV1, liveTransport?: MountTransport): InstanceCatalogV1 {
		plainMcp = catalog.plainMcp === true;
		installed = { catalog, trusted: trusted() };
		for (const name of record.commands) owners.delete(name);
		const previous = new Set(record.commands);
		const kept = commands.filter((command) => !previous.has(command.name));
		commands.splice(0, commands.length, ...kept);
		const warnings = [...catalog.warnings];
		// As discovery built them, which the journal keeps, and as the app's trust opens them now.
		const admitted: CatalogCommandV1[] = [];
		const opened: CatalogCommandV1[] = [];
		const definitions: AnyZodCommandDefinition[] = [];
		const seen = new Set<string>();
		approvals.clear();
		releases.clear();
		for (const found of catalog.commands) {
			const { name } = found;
			const agent = openToAgents(entry, found, installed.trusted);
			const command =
				agent === found.expose.agent ? found : { ...found, expose: { ...found.expose, agent } };
			const conflict = host.taken.has(name) || owners.has(name) || seen.has(name);
			let definition: AnyZodCommandDefinition | undefined;
			try {
				definition = conflict ? undefined : define(command);
			} catch {
				warnings.push({
					code: 'MOUNT_TOOL_UNNAMEABLE',
					message: `The command \`${shown(name)}\` cannot be registered.`,
					suggestion: 'Add an override with a `name` under `mount.tools`.',
				});
				continue;
			}
			if (!definition) {
				warnings.push({
					code: 'APP_COMMAND_CONFLICT',
					message: `Another command already holds the name \`${shown(name)}\`, so this one is not registered.`,
					suggestion: 'Rename the command or the prefix.',
				});
				continue;
			}
			seen.add(name);
			definitions.push(definition);
			admitted.push(found);
			opened.push(command);
			if (command.approval) approvals.set(name, command.approval);
			const release = releaseOf(name);
			if (release) releases.set(name, release);
			owners.set(name, {
				app,
				instance,
				recorded: true,
				tool: command.tool,
				...(command.replaced ? { replaced: true as const } : {}),
				// Whose word decides its result's labels: plain-MCP instances stay forced `whole` (9.7, T43);
				// AFD instances use the entry's `labels` (`whole` by default, phase 5 specification, 5.1).
				labels: plainMcp ? 'whole' : labelsOf(entry),
				...(manifest.plugin.description ? { description: manifest.plugin.description } : {}),
				...(entry.commands && Object.hasOwn(entry.commands, name) ? { named: true as const } : {}),
				...(command.expose.apps === true ? { apps: true as const } : {}),
				...(command.approval ? { approval: command.approval } : {}),
				...(installed.trusted && command.trust ? { trust: command.trust } : {}),
				...(command.sends === true ? { sends: true as const } : {}),
				// A command the shell may release for a person, by the entry's preview (phase 5 specification, 7.2).
				...(release ? { release } : {}),
			});
		}
		catalogCommands = opened;
		const mountAllowsTasks =
			(entry as { tasks?: unknown }).tasks === true &&
			catalog.protocolVersion === MODERN_MCP_VERSION &&
			!plainMcp &&
			(liveTransport === undefined || hasTaskMethods(liveTransport));
		for (const command of opened) {
			const owner = owners.get(command.name);
			if (!owner) continue;
			const taskState = validTaskStateOf(entry, command, opened);
			if (
				mountAllowsTasks &&
				command.task !== undefined &&
				!hasDeclaredPreview(entry, command.name) &&
				command.approval !== 'required'
			) {
				owner.task = command.task;
			}
			if (taskState !== undefined) owner.taskState = taskState;
		}
		warnings.push(
			...releaseWarnings(
				entry,
				admitted,
				catalog.protocolVersion,
				catalog.approvals === true
			).slice(0, 5)
		);
		commands.push(...definitions);
		record.commands = admitted.map((command) => command.name);
		reading.warnings = warnings;
		if (plainMcp) reading.plainMcp = true;
		else delete reading.plainMcp;
		if (Array.isArray(catalog.views)) reading.views = catalog.views;
		else delete reading.views;
		host.setCommands(commands);
		return { ...catalog, commands: admitted, warnings };
	}

	/** A refresh's answer once the host is disposed: it opened and installed nothing. */
	const closedAnswer = (): CommandResult<never> =>
		kernelFailure(
			'MOUNT_UNREACHABLE',
			'The instance was closed while it waited to be discovered again',
			'Open the deployment again to mount it.',
			{ retryable: false }
		);

	async function discover(caller: string | undefined, cancel: AbortSignal): Promise<CommandResult> {
		const deadline = AbortSignal.timeout(DISCOVERY_DEADLINE_MS);
		const signal = AbortSignal.any([deadline, cancel]);
		const stale = () =>
			cancel.aborted ||
			(host.person !== undefined && caller !== undefined && host.person() !== caller);
		let next: MountTransport | undefined;
		/** Close what it opened. An app switched off is answered at once, whatever its server takes to close. */
		const shut = async () => {
			const closed = next?.close().catch(() => {});
			if (cancel.reason !== SWITCHED_OFF) await closed;
		};
		try {
			const route = entry.route;
			if (route === undefined) throw new MountFailure('MOUNT_UNREACHABLE');
			const url = new URL(route, ports.baseUrl).href;
			// A transport that resolves after the discovery deadline or cancellation has already rejected `raced` is
			// closed immediately so it never leaks a handle or child process (#3583, #3861).
			const opening = ports.mountTransport(entry as ProjectionMountedV1, url).then((made) => {
				if (signal.aborted) {
					void made.close().catch(() => {});
					throw signal.reason;
				}
				return made;
			});
			void opening.catch(() => {});
			next = await raced(opening, signal);
			// Disposed or superseded while the transport was made: close before it connects (#2137, #3861).
			if (disposed) {
				await shut();
				return closedAnswer();
			}
			if (stale()) {
				await shut();
				return supersededAnswer(instance, cancel);
			}
			const found = await raced(discoverInstance(entry, manifest, next, signal), signal);
			// Disposed or superseded while it discovered: nothing is installed, and the new connection is closed (#2137, #3861).
			if (disposed) {
				await shut();
				return closedAnswer();
			}
			if (stale()) {
				await shut();
				return supersededAnswer(instance, cancel);
			}
			const catalog = install(found, next);
			const before = transport;
			transport = next;
			await before?.close().catch(() => {});
			record.state = 'ready';
			delete record.error;
			reading.protocolVersion = catalog.protocolVersion;
			// Replaced whole: a lane that no longer carries an approval releases nothing.
			if (catalog.approvals === true) reading.approvals = true;
			else delete reading.approvals;
			if (catalog.resourcesSubscribe === true) reading.resourcesSubscribe = true;
			else delete reading.resourcesSubscribe;
			if (catalog.toolStrategy !== undefined) reading.toolStrategy = catalog.toolStrategy;
			reading.discoveredAt = new Date(host.clock()).toISOString();
			return success({
				instance,
				commands: catalog.commands.length,
				hidden: catalog.commands.length - host.commandRows(instance).length,
				catalog,
			});
		} catch (cause) {
			await shut();
			if (disposed) return closedAnswer();
			if (stale()) return supersededAnswer(instance, cancel);
			const before = transport;
			transport = undefined;
			await before?.close().catch(() => {});
			return failed(
				mountError(cause instanceof MountFailure ? cause.failure : failureOf(cause, deadline))
			);
		}
	}

	/** The deployer's opt-in and the sandbox origin, which a view and its assets both need (9.3). */
	function viewsRefused(): CommandResult<never> | undefined {
		if ((entry as { views?: unknown }).views !== true)
			return kernelFailure(
				'MOUNT_VIEWS_DISABLED',
				`'${instance}' does not let the shell render its views`,
				"Ask the deployer to set views = true on its entry in loam.deployment.toml, or, on a managed desktop, in the plugin's engine.mount"
			);
		if (!host.deployment.sandbox_origin)
			return kernelFailure(
				'VIEW_SANDBOX_ORIGIN_INVALID',
				'This deployment has no sandbox origin, so no view can render',
				'Set [sandbox] origin in loam.deployment.toml and run deployment write; a managed desktop writes its own'
			);
		return undefined;
	}

	const readAsset = createAssetReader({ instance, relayed });
	const viewCall = createViewCaller({
		instance,
		host,
		catalog: () => catalogCommands,
		refusal: viewsRefused,
		plain: () => plainMcp,
	});

	/** An image of this instance (9.3's amendment for #4859): a view's gates, then the asset read's template and bounds. */
	async function asset(uri: string): Promise<CommandResult> {
		const refused = viewsRefused();
		if (refused) return refused;
		if (record.state !== 'ready' || !transport)
			return kernelFailure(
				'VIEW_RESOURCE_UNAVAILABLE',
				`'${instance}' serves no such image: it is not connected`,
				'Wait until the instance is ready, then read it again'
			);
		return readAsset(transport, uri);
	}

	/** A view of this instance (9.3): the deployer's opt-in, the sandbox origin, a listed URI and the fetch's bounds. */
	async function view(uri: string): Promise<CommandResult> {
		// One refusal whatever failed (not listed, not HTML, too large, unreadable), so no caller probes a server's
		// resources by the words: `why` stays in this function.
		const unavailable = (_why: string) =>
			kernelFailure(
				'VIEW_RESOURCE_UNAVAILABLE',
				`'${instance}' serves no such view`,
				'Open a ui:// resource this instance lists'
			);
		const refused = viewsRefused();
		if (refused) return refused;
		if (record.state !== 'ready' || !transport?.listResources || !transport.readResource)
			return unavailable('it is not connected, or its lane reads no resources');
		const signal = AbortSignal.timeout(MOUNTED_VIEW_LIMITS.ms);
		try {
			const listed = await transport.listResources(signal);
			if (!listed.some((resource) => resource.uri === uri))
				return unavailable('it does not list it');
			const read = await transport.readResource(uri, signal);
			const content = read.contents.find((each) => each.uri === uri);
			const mime = content?.mimeType?.replace(/\s+/g, '').toLowerCase();
			if (content?.text === undefined || !MOUNTED_VIEW_LIMITS.mime.includes(mime ?? ''))
				return unavailable('it is not HTML');
			const bytes = new TextEncoder().encode(content.text).length;
			if (bytes > MOUNTED_VIEW_LIMITS.bytes) return unavailable('it is larger than 2 MiB');
			// `html` stays in memory: `shell-open` hands it to the slot alone, and never answers or journals it (9.3). `origin`
			// is the sandbox's, where the slot renders it.
			return success({
				instance,
				uri,
				bytes,
				html: content.text,
				origin: host.deployment.sandbox_origin,
			});
		} catch {
			return unavailable('it could not be read within 10 seconds');
		}
	}

	const tasks = createMountedTaskHost({
		instance,
		record,
		entry,
		host,
		reading,
		relayed,
		identity,
		getTransport: () => transport,
		getCatalogCommands: () => catalogCommands,
		isPlainMcp: () => plainMcp,
		pinnedFor,
		unlistedProject: unlisted,
		parseMountedResult,
		failureOf,
		mountFailure: (code) => failure(mountError(code)),
		raced,
		discoveryDeadlineMs: DISCOVERY_DEADLINE_MS,
		callDeadlineMs: MOUNTED_CALL_DEADLINE_MS,
	});

	const activeSubscriptions = new Set<MountedSlotSubscriptionsV1>();

	function subscriptions(
		scope: ScopeV1,
		subOptions: { live(): boolean; onNotify(): void; person: string | undefined }
	): MountedSlotSubscriptionsV1 {
		const session = createMountedSlotSubscriptions({
			instance,
			scope,
			relayed,
			...(identity ? { identity: () => identity.subscription(subOptions.person) } : {}),
			refusal: viewsRefused,
			isReady: () => record.state === 'ready' && !disposed,
			supportsSubscribe: () => reading.resourcesSubscribe === true,
			getTransport: () => transport,
			live: () => !disposed && subOptions.live(),
			onNotify: subOptions.onNotify,
			onDispose: () => activeSubscriptions.delete(session),
		});
		activeSubscriptions.add(session);
		return session;
	}

	return {
		reading,
		view,
		asset,
		viewCall,
		subscriptions,
		tasks,
		async refresh(caller?: string) {
			const key = host.person ? caller : undefined;
			const staleCaller = () =>
				host.person !== undefined && key !== undefined && host.person() !== key;
			// Same person (and not aborted): share the discovery already running, so two never race over the registries.
			// Another person (or an aborted run): abort the stale discovery, wait for it to unwind, then discover again (#3861).
			while (running && (running.person !== key || running.cancel.signal.aborted)) {
				if (disposed) return closedAnswer();
				if (staleCaller()) return supersededAnswer(instance);
				running.cancel.abort();
				await running.promise;
			}
			if (disposed) return closedAnswer();
			if (staleCaller()) return supersededAnswer(instance);
			if (running) return running.promise;
			const cancel = new AbortController();
			const holdSignal = AbortSignal.any([
				AbortSignal.timeout(DISCOVERY_DEADLINE_MS),
				cancel.signal,
			]);
			// Never while a confirmation holds the instance: its preview and its send go to one connection (7.2).
			// A discovery is a call of its own to the hold: one claimed while it runs waits for it (the re-check's B1).
			let current!: {
				person: string | undefined;
				cancel: AbortController;
				promise: Promise<CommandResult>;
			};
			const promise = held
				.enter(undefined, holdSignal)
				.then(
					async (leave) => {
						try {
							if (disposed) return closedAnswer();
							if (cancel.signal.aborted || staleCaller())
								return supersededAnswer(instance, cancel.signal);
							return await discover(key, cancel.signal);
						} finally {
							leave();
						}
					},
					() =>
						disposed
							? closedAnswer()
							: cancel.signal.aborted
								? supersededAnswer(instance, cancel.signal)
								: kernelFailure(
										'MOUNT_TIMEOUT',
										"The instance is held for a person's approval, so it is not discovered again now",
										'Refresh it again once the confirmation in the inbox has ended.',
										{ retryable: true }
									)
				)
				.finally(() => {
					if (running === current) running = undefined;
				});
			current = { person: key, cancel, promise };
			running = current;
			return promise;
		},
		stopRefresh: () => running?.cancel.abort(SWITCHED_OFF),
		applyCatalog(catalog) {
			if (isRecord(catalog) && Array.isArray(catalog.commands)) {
				install({
					...catalog,
					commands: catalog.commands.map(journaledReplaced),
				} as unknown as InstanceCatalogV1);
			}
		},
		trusted,
		agentCommands: () => catalogCommands.filter(({ expose }) => expose.agent),
		followTrust() {
			if (installed && !disposed && installed.trusted !== trusted())
				install(installed.catalog, transport);
		},
		approvalOf: (command) => approvals.get(command),
		async dispose() {
			disposed = true;
			for (const session of [...activeSubscriptions]) session.dispose();
			activeSubscriptions.clear();
			running?.cancel.abort();
			const before = transport;
			transport = undefined;
			await before?.close().catch(() => {});
		},
	};
}
