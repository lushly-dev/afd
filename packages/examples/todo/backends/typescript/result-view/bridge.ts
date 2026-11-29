/**
 * @fileoverview Pure mapping between MCP Apps `tool-result` payloads (AFD `CommandResult`) and
 * plain presentational data for `<violet-tool-result-card>`.
 */

export const MCP_APPS_PROTOCOL_VERSION = '2026-01-26';

export interface ToolResultContentItem {
	type?: string;
	text?: string;
}

export interface ToolResultParams {
	content?: readonly ToolResultContentItem[];
	structuredContent?: unknown;
	isError?: boolean;
	_meta?: Record<string, unknown>;
}

export interface CommandErrorLike {
	code?: string;
	message?: string;
	suggestion?: string;
	retryable?: boolean;
}

export interface CommandResultLike {
	success: boolean;
	data?: unknown;
	error?: CommandErrorLike;
	reasoning?: string;
	confidence?: number;
}

export interface TodoItemLike {
	id?: string;
	title?: string;
	completed?: boolean;
	priority?: string;
}

export interface TodoListData {
	todos: readonly TodoItemLike[];
	total?: number;
	hasMore?: boolean;
}

export interface ResultCardModel {
	state: 'output-available' | 'output-error';
	summary: string;
	todos?: readonly TodoItemLike[];
	emptyMessage?: string;
	bodyText?: string;
	suggestion?: string;
	footer?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCommandResult(value: unknown): value is CommandResultLike {
	return isRecord(value) && typeof value.success === 'boolean';
}

function isTodoListData(value: unknown): value is TodoListData {
	return isRecord(value) && Array.isArray(value.todos);
}

function firstTextContent(
	content: readonly ToolResultContentItem[] | undefined
): string | undefined {
	if (!Array.isArray(content)) return undefined;
	for (const item of content) {
		if (typeof item?.text === 'string' && (item.type === undefined || item.type === 'text')) {
			return item.text;
		}
	}
	return undefined;
}

/**
 * Extracts an AFD `CommandResult` from an MCP Apps `ui/notifications/tool-result` payload.
 * Prefers `structuredContent`, falling back to JSON-parsed text content.
 */
export function extractCommandResult(params: unknown): CommandResultLike {
	if (isCommandResult(params)) {
		return params;
	}
	const payload = isRecord(params) ? (params as ToolResultParams) : {};
	if (isCommandResult(payload.structuredContent)) {
		return payload.structuredContent;
	}
	const text = firstTextContent(payload.content);
	if (text !== undefined) {
		try {
			const parsed: unknown = JSON.parse(text);
			if (isCommandResult(parsed)) {
				return parsed;
			}
		} catch {
			// Fall through to plain-text handling below.
		}
	}
	if (payload.isError === true) {
		return {
			success: false,
			error: {
				code: 'TOOL_ERROR',
				message: text?.trim() || 'Tool execution failed',
			},
		};
	}
	return {
		success: true,
		data: payload.structuredContent ?? text ?? null,
	};
}

/** Formats active filter arguments from `ui/notifications/tool-input` into a compact status line. */
export function formatToolInputSummary(args: unknown): string {
	if (!isRecord(args)) return 'Loading todos…';
	const parts: string[] = [];
	if (args.deleted === true) parts.push('deleted');
	if (typeof args.completed === 'boolean') parts.push(args.completed ? 'completed' : 'pending');
	if (typeof args.priority === 'string' && args.priority.length > 0) {
		parts.push(`${args.priority} priority`);
	}
	if (typeof args.search === 'string' && args.search.trim().length > 0) {
		parts.push(`matching "${args.search.trim()}"`);
	}
	return parts.length > 0 ? `Loading todos (${parts.join(', ')})…` : 'Loading todos…';
}

/** Maps a `CommandResult` into plain presentational properties for `<violet-tool-result-card>`. */
export function mapCommandResultToCardModel(result: CommandResultLike): ResultCardModel {
	if (result.success) {
		const reasoning = typeof result.reasoning === 'string' ? result.reasoning.trim() : '';
		if (isTodoListData(result.data)) {
			const total =
				typeof result.data.total === 'number' ? result.data.total : result.data.todos.length;
			const shown = result.data.todos.length;
			const summary =
				shown < total
					? `Showing ${shown} of ${total} todos`
					: `${total} todo${total === 1 ? '' : 's'}`;
			return {
				state: 'output-available',
				summary,
				...(shown === 0 ? { emptyMessage: 'No todos found.' } : { todos: result.data.todos }),
				...(reasoning && reasoning !== summary ? { footer: reasoning } : {}),
			};
		}
		const summary = reasoning || 'Command completed';
		const bodyText =
			result.data === undefined
				? 'No output data.'
				: typeof result.data === 'string'
					? result.data
					: JSON.stringify(result.data, null, 2);
		return {
			state: 'output-available',
			summary,
			bodyText,
		};
	}

	const code = typeof result.error?.code === 'string' ? result.error.code.trim() : '';
	const message = typeof result.error?.message === 'string' ? result.error.message.trim() : '';
	const suggestion =
		typeof result.error?.suggestion === 'string' ? result.error.suggestion.trim() : '';
	const summary = code && message ? `${code}: ${message}` : message || code || 'Command failed';
	return {
		state: 'output-error',
		summary,
		...(suggestion ? { suggestion } : { bodyText: message || 'The command returned an error.' }),
		...(result.error?.retryable === true ? { footer: 'This operation can be retried.' } : {}),
	};
}
