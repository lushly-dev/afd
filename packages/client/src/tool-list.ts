import type { McpTool, McpToolsListResult, ServerContract } from '@lushly-dev/afd-core';
import { NotConnectedError } from './client-errors.js';
import { supportsAtomicBatch } from './tool-outcomes.js';

const MAX_PAGES = 1_000;

export class ToolPaginationError extends Error {
	override readonly name = 'ToolPaginationError';
	readonly suggestion =
		'Check that the server returns a new cursor for each page and omits it on the last page.';
}

/** The SDK normally returns an aggregate. Only follow cursors still present on the wire. */
export async function listToolPages(
	request: (
		method: string,
		params: Record<string, unknown> | undefined,
		options: { signal?: AbortSignal }
	) => Promise<McpToolsListResult>,
	currentTransport: () => unknown,
	signal?: AbortSignal,
	rawToolsList = false
): Promise<McpTool[]> {
	const transport = currentTransport();
	const tools: McpTool[] = [];
	const seen = new Set<string>();
	let cursor: string | undefined;
	for (let page = 0; page < MAX_PAGES; page++) {
		signal?.throwIfAborted();
		const result = await request(
			'tools/list',
			cursor === undefined ? undefined : { cursor },
			signal ? { signal } : {}
		);
		signal?.throwIfAborted();
		if (transport !== currentTransport()) throw new NotConnectedError();
		if (!Array.isArray(result?.tools)) {
			if (page === 0 && result?.nextCursor === undefined) return [];
			throw new ToolPaginationError('Missing tools array in tools/list page');
		}
		for (const tool of result.tools) tools.push(tool);
		cursor = result.nextCursor;
		if (rawToolsList || cursor === undefined) return tools;
		if (typeof cursor !== 'string' || seen.has(cursor)) {
			throw new ToolPaginationError('Invalid or repeated tools/list cursor');
		}
		seen.add(cursor);
	}
	throw new ToolPaginationError('tools/list exceeded 1000 pages');
}

/** Probe only an empty cache. A failed probe precedes dispatch, so the outcome is known. */
export async function checkAtomicBatchSupport(
	contract: ServerContract | undefined,
	tools: McpTool[],
	refresh: () => Promise<McpTool[]>
): Promise<boolean> {
	if (supportsAtomicBatch(contract, tools)) return true;
	if (tools.length > 0) return false;
	try {
		return supportsAtomicBatch(contract, await refresh());
	} catch {
		return false;
	}
}
