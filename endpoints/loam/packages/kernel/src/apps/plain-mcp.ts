/**
 * @fileoverview Plain-MCP discovery fallback, T43 bounds, `ui://` view listing, and result normalization
 * (phase 5 specification, 9.7, P5-B8, T43). Kept beside `mounted.ts` so `mounted.ts` stays concise.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import type { ManifestV6, ProjectionAppV1 } from '@lushly-dev/loam-manifest';
import { mountCommandName } from '@lushly-dev/loam-manifest/validate';
import { kernelFailure } from '../errors.js';
import type { McpTool, McpToolCallResult, MountTransport } from '../types.js';
import type { CommandFlags } from './exposure.js';
import type { MountFailureCode } from './mounted.js';
import type { CatalogCommandV1, InstanceCatalogV1, MountWarningV1 } from './mounted-catalog.js';
import { withoutTokens } from './mounted-release.js';
import { peopleOnlyOf, strayPeopleOnly } from './people-only.js';
import { commandSends, mountOverrides, trustedCall } from './trusted-app.js';
import { workspaceGrant } from './workspace-grant.js';

/**
 * Stricter bounds for untrusted plain-MCP `tools/list` discovery (phase 5 specification, 9.7, T43),
 * intentionally tighter than AFD's `DISCOVERY_LIMITS` (`1_000` commands, `64 KiB`, depth `64`).
 */
export const PLAIN_MCP_DISCOVERY_LIMITS = Object.freeze({
	commands: 200,
	pages: 5,
	schemaBytes: 32_768,
	depth: 16,
	titleChars: 200,
	descriptionChars: 4_000,
	warnings: 20,
	catalogBytes: 200 * 1024,
});

/** A `ui://` URI matching `mounted-slot.ts`: 1 to 256 printable ASCII chars with the `ui://` scheme. */
export const UI_VIEW_URI = /^ui:\/\/[!-~]{1,251}$/;
export const MOUNTED_VIEWS_MAX = 50;
const WARNING_NAME_MAX = 256;
const PLAIN_ERROR_TEXT_MAX = 2_000;
const RESULT_DEPTH_MAX = 256;

export interface MountedViewEntry {
	uri: string;
	mimeType?: string;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** The page a server names for a tool in its `_meta`, `ui.resourceUri` (MCP Apps, D270), or nothing where it is no view. */
export function pageOf(meta: unknown): { page?: string } {
	const ui = isRecord(meta) ? meta.ui : undefined;
	const page = isRecord(ui) ? ui.resourceUri : undefined;
	return typeof page === 'string' && UI_VIEW_URI.test(page) ? { page } : {};
}

const shown = (name: string): string => name.slice(0, WARNING_NAME_MAX);

const lengthOf = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;

/** Non-recursive depth check so an untrusted schema or result cannot overflow the stack. */
export function jsonDeeperThan(value: unknown, limit: number): boolean {
	const stack: Array<[unknown, number]> = [[value, 1]];
	while (stack.length > 0) {
		const [item, depth] = stack.pop() as [unknown, number];
		if (typeof item !== 'object' || item === null) continue;
		if (depth > limit) return true;
		for (const child of Object.values(item)) stack.push([child, depth + 1]);
	}
	return false;
}

/**
 * Discover `ui://` view resources when the deployer opted into `views = true` (phase 5, 9.7).
 * Failures are swallowed so a server without `resources/list` still mounts its commands.
 */
export async function discoverMountedViews(
	entry: { views?: unknown },
	transport: MountTransport,
	signal?: AbortSignal
): Promise<MountedViewEntry[] | undefined> {
	if (entry.views !== true || typeof transport.listResources !== 'function') return undefined;
	let listed: Array<{ uri: string; mimeType?: string }>;
	try {
		listed = await transport.listResources(signal);
	} catch {
		return [];
	}
	if (!Array.isArray(listed)) return [];
	const seen = new Set<string>();
	const views: MountedViewEntry[] = [];
	for (const item of listed) {
		if (!isRecord(item) || typeof item.uri !== 'string' || !UI_VIEW_URI.test(item.uri)) continue;
		if (seen.has(item.uri)) continue;
		seen.add(item.uri);
		views.push({
			uri: item.uri,
			...(typeof item.mimeType === 'string' && item.mimeType !== ''
				? { mimeType: item.mimeType.slice(0, WARNING_NAME_MAX) }
				: {}),
		});
		if (views.length >= MOUNTED_VIEWS_MAX) break;
	}
	return views;
}

export interface PlainMcpDiscoveryDeps {
	isMetaTool: (name: string) => boolean;
	flagsOf: (
		reported: { mutation?: boolean; destructive?: boolean },
		manifestEffects: readonly string[] | undefined,
		entry: Pick<ProjectionAppV1, 'expose'>,
		named: NonNullable<ProjectionAppV1['commands']>[string] | undefined
	) => CommandFlags;
	failureOf: (cause: unknown, signal: AbortSignal | undefined) => MountFailureCode;
	mountFailure: (code: MountFailureCode) => Error;
}

function boundedPlainSchema(
	reported: unknown
): { schema: Readonly<Record<string, unknown>>; replaced: boolean } | undefined {
	if (!isRecord(reported) || (reported.type !== undefined && reported.type !== 'object')) {
		return { schema: { type: 'object' }, replaced: true };
	}
	if (jsonDeeperThan(reported, PLAIN_MCP_DISCOVERY_LIMITS.depth)) return undefined;
	if (lengthOf(reported) > PLAIN_MCP_DISCOVERY_LIMITS.schemaBytes) return undefined;
	return { schema: { ...reported, type: 'object' }, replaced: false };
}

/**
 * Plain-MCP `tools/list` discovery fallback (phase 5 specification, 9.7, D65, D156, T43):
 * - Enforces `PLAIN_MCP_DISCOVERY_LIMITS` (`commands: 200`, `schemaBytes: 32_768`, `depth: 16`).
 * - Ignores untrusted `annotations.readOnlyHint` (defaults `mutation: true` unless overridden in `mount.tools`).
 * - Marks every command `firstClass: true` so calls dispatch `tools/call` directly.
 * - Forces `labels = "whole"` (emitting `MOUNT_PLAIN_MCP_WHOLE_ONLY` if `labels = "per-part"` was configured)
 *   and records `plainMcp: true` on `InstanceCatalogV1`.
 */
export async function discoverPlainMcp(
	entry: Pick<ProjectionAppV1, 'instance' | 'prefix' | 'expose' | 'commands'> & {
		workspace_folder?: unknown;
		labels?: unknown;
		views?: unknown;
	},
	manifest: ManifestV6,
	transport: MountTransport,
	protocolVersion: string,
	approvals: true | undefined,
	deps: PlainMcpDiscoveryDeps,
	signal?: AbortSignal,
	resourcesSubscribe?: true
): Promise<InstanceCatalogV1> {
	let listed: McpTool[];
	try {
		listed = await transport.listTools(signal);
	} catch (cause) {
		if (signal?.aborted) throw deps.mountFailure('MOUNT_TIMEOUT');
		const rawCode = (cause as { code?: unknown } | null | undefined)?.code;
		const code = typeof rawCode === 'string' ? deps.failureOf(cause, signal) : undefined;
		// Preserve explicit transport/relay refusals (auth, method refused, timeout); otherwise keep MOUNT_NOT_AFD
		// when a server supports neither `afd-help` nor `tools/list`.
		if (code !== undefined && code !== 'MOUNT_RESULT_INVALID' && code !== 'MOUNT_UNREACHABLE') {
			throw deps.mountFailure(code);
		}
		throw deps.mountFailure('MOUNT_NOT_AFD');
	}
	if (!Array.isArray(listed)) throw deps.mountFailure('MOUNT_NOT_AFD');

	const { mount } = manifest;
	const only = mount?.only ? new Set(mount.only) : undefined;
	const toolsByName = new Map<string, McpTool>();
	const names: string[] = [];
	for (const tool of listed) {
		if (!isRecord(tool) || typeof tool.name !== 'string' || tool.name === '') continue;
		if (deps.isMetaTool(tool.name)) continue;
		if (only && !only.has(tool.name)) continue;
		if (toolsByName.has(tool.name)) continue;
		toolsByName.set(tool.name, tool as unknown as McpTool);
		names.push(tool.name);
	}

	const warnings: MountWarningV1[] = [];
	if (entry.labels === 'per-part') {
		warnings.push({
			code: 'MOUNT_PLAIN_MCP_WHOLE_ONLY',
			message:
				'Plain MCP instances do not support `labels = "per-part"`; results stay whole-tainted.',
			suggestion: 'Set `labels = "whole"` or omit `labels` on this instance entry.',
		});
	}
	const transportTruncated = (listed as { truncated?: boolean }).truncated === true;
	if (names.length > PLAIN_MCP_DISCOVERY_LIMITS.commands) {
		warnings.push({
			code: 'MOUNT_CATALOG_TOO_LARGE',
			message: `This instance reports ${names.length} tools, and only the first ${PLAIN_MCP_DISCOVERY_LIMITS.commands} are read.`,
			suggestion: 'Name the ones you want under `mount.only`.',
		});
		names.length = PLAIN_MCP_DISCOVERY_LIMITS.commands;
	} else if (transportTruncated) {
		warnings.push({
			code: 'MOUNT_CATALOG_TOO_LARGE',
			message: `This instance reports more than ${PLAIN_MCP_DISCOVERY_LIMITS.commands} tools or ${PLAIN_MCP_DISCOVERY_LIMITS.pages} pages, so its later tools are not read.`,
			suggestion: 'Name the ones you want under `mount.only`.',
		});
	}

	const manifestPrefix = mount?.prefix ?? manifest.plugin.id;
	const prefix = entry.prefix ?? manifestPrefix;
	const nameOf = (tool: string, override?: string) =>
		mountCommandName(manifestPrefix, prefix, tool, override);
	const { matchesOf, overrideOf } = mountOverrides(mount?.tools, nameOf);

	const taken = new Map<string, number>();
	for (const tool of names) {
		const named = nameOf(tool, overrideOf(tool)?.name);
		if (typeof named === 'string') taken.set(named, (taken.get(named) ?? 0) + 1);
	}

	const commands: CatalogCommandV1[] = [];
	let catalogBytes = 0;
	for (const toolName of names) {
		const tool = toolsByName.get(toolName);
		if (!tool) continue;
		const override = overrideOf(toolName);
		const named = nameOf(toolName, override?.name);
		if (typeof named !== 'string') {
			warnings.push({
				code: 'MOUNT_TOOL_UNNAMEABLE',
				message: `The tool \`${shown(toolName)}\` has no valid command name.`,
				suggestion: 'Add an override with a `name` under `mount.tools`.',
			});
			continue;
		}
		if ((taken.get(named) ?? 0) > 1) {
			warnings.push({
				code: 'APP_COMMAND_CONFLICT',
				message: `More than one tool comes to the name \`${shown(named)}\`, so \`${shown(toolName)}\` is not registered.`,
				suggestion:
					'Report this to the server, or name them apart with `name` under `mount.tools`.',
			});
			continue;
		}
		if (tool.schemaUnusable === true) {
			warnings.push({
				code: 'MOUNT_SCHEMA_UNUSABLE',
				message: `The input schema of \`${shown(named)}\` is too deep or too large, so it is not registered.`,
				suggestion: "Report this to the server's owner.",
			});
			continue;
		}
		const advertised = boundedPlainSchema(tool.inputSchema);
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
		// T43 / D65 / D156: never trust untrusted MCP `annotations.readOnlyHint`, so `mutation` defaults to `true` unless
		// the deployer explicitly overrides `effects` in `mount.tools`. A server's word that it deletes only tightens.
		const grant = workspaceGrant(entry, override?.effects, listedOverride?.effects, warnings);
		if (!grant) continue;
		const hint = tool.destructiveHint;
		const flags = deps.flagsOf(
			{ destructive: hint === true },
			override?.effects,
			entry,
			listedOverride
		);
		const matches = matchesOf(toolName);
		const sends = commandSends(
			{ name: toolName, listed: override, aliases: matches },
			listedOverride?.effects
		);
		const trust = trustedCall(
			manifest.mount,
			{ name: toolName, listed: override, aliases: matches },
			// MCP takes a tool that gives no hint to be destructive, so with no word from the server or the entry it asks.
			{ ...flags, destructive: flags.destructive || (listedOverride?.destructive ?? hint) },
			listedOverride?.effects
		);
		const people = peopleOnlyOf(mount?.tools, { tool: toolName, name: named }, nameOf, flags);
		const command: CatalogCommandV1 = {
			...flags,
			...grant,
			...(people ?? (trust ? { trust } : {})),
			...(sends ? { sends: true as const } : {}),
			name: named,
			tool: toolName,
			firstClass: true,
			...(typeof tool.title === 'string' && tool.title !== ''
				? { title: tool.title.slice(0, PLAIN_MCP_DISCOVERY_LIMITS.titleChars) }
				: {}),
			description:
				typeof tool.description === 'string'
					? tool.description.slice(0, PLAIN_MCP_DISCOVERY_LIMITS.descriptionChars)
					: '',
			inputSchema: advertised.schema,
			replaced: advertised.replaced,
			...pageOf(tool._meta),
		};
		const { replaced: _replaced, ...counted } = command;
		catalogBytes += lengthOf(advertised.replaced ? command : counted);
		if (catalogBytes > PLAIN_MCP_DISCOVERY_LIMITS.catalogBytes) {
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
		plainMcp: true as const,
		...(views !== undefined ? { views } : {}),
		commands,
		warnings: [...strayPeopleOnly(mount?.tools, names, nameOf), ...warnings].slice(
			0,
			PLAIN_MCP_DISCOVERY_LIMITS.warnings
		),
	};
}

/**
 * Normalize a plain-MCP `tools/call` answer into an untrusted, whole-tainted `CommandResult` (9.7):
 * - If JSON in `content[0].text` (or `structuredContent`) matches `{ success: boolean, ... }`, parse it as
 *   a `CommandResult` (stripping any `approvalToken` and forcing `'dev.loam/structured': false`).
 * - Otherwise wrap `content[]` blocks into `success({ content })`, or `failure({ code: 'MOUNT_TOOL_ERROR', ... })`
 *   when `isError === true`, still whole-tainted.
 *
 * `structured` keeps the tool's own `structuredContent` beside `content`, for a mounted view's call alone: its page reads
 * it (9.3's amendment for #4860), and every other caller has the same facts in `content`.
 */
export function parsePlainMcpResult(
	result: McpToolCallResult,
	instance: string,
	parseAfdResult: (result: McpToolCallResult, instance: string) => CommandResult,
	structured = false
): CommandResult {
	const candidate = parseAfdResult(result, instance);
	const parsedServerResult = candidate.metadata?.['dev.loam/trust'] === 'untrusted';
	if (parsedServerResult && !(result.isError === true && candidate.success === true)) {
		return {
			...candidate,
			metadata: {
				...(candidate.metadata ?? {}),
				'dev.loam/trust': 'untrusted',
				'dev.loam/instance': instance,
				'dev.loam/replay': 'recorded',
				'dev.loam/structured': false,
			},
		};
	}

	const rawContent = Array.isArray(result.content) ? result.content : [];
	const content = withoutTokens(rawContent);
	const kept =
		structured && result.structuredContent !== undefined
			? { structuredContent: withoutTokens(result.structuredContent) }
			: {};
	if (jsonDeeperThan([content, kept], RESULT_DEPTH_MAX + 1)) {
		return kernelFailure(
			'MOUNT_RESULT_INVALID',
			'The server returned a result that nests too deeply',
			"Report this to the server's owner."
		);
	}

	const metadata = {
		'dev.loam/trust': 'untrusted',
		'dev.loam/instance': instance,
		'dev.loam/replay': 'recorded',
		'dev.loam/structured': false,
	};

	if (result.isError === true) {
		const text = (Array.isArray(content) ? content : [])
			.flatMap((part) =>
				isRecord(part) && part.type === 'text' && typeof part.text === 'string' ? [part.text] : []
			)
			.join('\n')
			.trim()
			.slice(0, PLAIN_ERROR_TEXT_MAX);
		return {
			success: false,
			error: {
				code: 'MOUNT_TOOL_ERROR',
				message: text || 'The mounted tool returned an error',
				suggestion: 'Check the tool input and try again.',
				retryable: false,
			},
			metadata,
		};
	}

	return {
		success: true,
		data: { content, ...kept },
		metadata,
	};
}
