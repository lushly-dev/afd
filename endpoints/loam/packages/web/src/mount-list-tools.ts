/**
 * @fileoverview Hardened raw JSON-RPC `tools/list` collector shared by `mount.ts` and `mount-desktop.ts`
 * (phase 5 specification, 9.7, T43). Strips `outputSchema` from every tool before it leaves the transport
 * and enforces `PLAIN_MCP_DISCOVERY_LIMITS` (`commands: 200`, `pages: 5`, `schemaBytes: 32_768`, `depth: 16`)
 * without ever calling `@modelcontextprotocol/sdk`'s `Client.listTools()`.
 *
 * Kept separate from `@lushly-dev/loam-kernel` so the `mount` chunk loads no kernel code; a unit test in
 * `mount.test.ts` holds `PLAIN_MCP_TRANSPORT_LIMITS` equal to `PLAIN_MCP_DISCOVERY_LIMITS`.
 */

import type { McpTool, McpToolList } from '@lushly-dev/loam-kernel';

export const PLAIN_MCP_TRANSPORT_LIMITS = Object.freeze({
	commands: 200,
	pages: 5,
	schemaBytes: 32_768,
	depth: 16,
});

const NAME_MAX = 256;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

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

const byteLengthOf = (value: unknown): number => {
	try {
		return new TextEncoder().encode(JSON.stringify(value)).length;
	} catch {
		return Number.POSITIVE_INFINITY;
	}
};

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) {
		const error = new Error('MOUNT_TIMEOUT');
		(error as { code?: string }).code = 'MOUNT_TIMEOUT';
		throw error;
	}
}

/**
 * Copy only safe allow-listed fields of one listed MCP tool, stripping `outputSchema` and `annotations`, but for its
 * `destructiveHint`, before leaving the transport. If `inputSchema` exceeds `PLAIN_MCP_TRANSPORT_LIMITS`, drop the schema
 * and return a bounded `{ name, schemaUnusable: true }` marker so kernel discovery can emit `MOUNT_SCHEMA_UNUSABLE`.
 */
export function sanitizeListedTool(raw: unknown): McpTool | undefined {
	if (!isRecord(raw) || typeof raw.name !== 'string' || raw.name === '') return undefined;
	const { name, title, description, inputSchema, _meta, annotations } = raw;
	const destructiveHint = isRecord(annotations) ? annotations.destructiveHint : undefined;
	if (inputSchema !== undefined) {
		if (
			deeperThan(inputSchema, PLAIN_MCP_TRANSPORT_LIMITS.depth) ||
			byteLengthOf(inputSchema) > PLAIN_MCP_TRANSPORT_LIMITS.schemaBytes
		) {
			return { name: name.slice(0, NAME_MAX), schemaUnusable: true };
		}
	}
	const safeMeta =
		isRecord(_meta) &&
		!deeperThan(_meta, PLAIN_MCP_TRANSPORT_LIMITS.depth) &&
		byteLengthOf(_meta) <= PLAIN_MCP_TRANSPORT_LIMITS.schemaBytes
			? ({ ..._meta } as Record<string, unknown>)
			: undefined;
	return {
		name,
		...(typeof title === 'string' && title !== '' ? { title } : {}),
		...(typeof description === 'string' ? { description } : {}),
		...(inputSchema !== undefined ? { inputSchema } : {}),
		...(safeMeta !== undefined ? { _meta: safeMeta } : {}),
		...(typeof destructiveHint === 'boolean' ? { destructiveHint } : {}),
	};
}

export async function collectListedTools(
	fetchPage: (
		cursor: string | undefined
	) => Promise<{ tools?: unknown; nextCursor?: unknown } | null>,
	signal?: AbortSignal
): Promise<McpToolList> {
	const tools: McpToolList = [];
	const seenCursors = new Set<string>();
	let cursor: string | undefined;
	let truncated = false;
	for (let page = 0; page < PLAIN_MCP_TRANSPORT_LIMITS.pages; page++) {
		throwIfAborted(signal);
		const listed = await fetchPage(cursor);
		throwIfAborted(signal);
		if (Array.isArray(listed?.tools)) {
			for (const raw of listed.tools) {
				const clean = sanitizeListedTool(raw);
				if (!clean) continue;
				if (tools.length >= PLAIN_MCP_TRANSPORT_LIMITS.commands) {
					truncated = true;
					break;
				}
				tools.push(clean);
			}
		}
		if (truncated) break;
		const next =
			typeof listed?.nextCursor === 'string' && listed.nextCursor !== ''
				? listed.nextCursor
				: undefined;
		if (next === undefined || seenCursors.has(next)) break;
		if (
			page + 1 >= PLAIN_MCP_TRANSPORT_LIMITS.pages ||
			tools.length >= PLAIN_MCP_TRANSPORT_LIMITS.commands
		) {
			truncated = true;
			break;
		}
		seenCursors.add(next);
		cursor = next;
	}
	if (truncated) {
		Object.defineProperty(tools, 'truncated', {
			value: true,
			enumerable: false,
			configurable: true,
		});
	}
	return tools;
}
