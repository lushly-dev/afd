/**
 * @fileoverview What the relay changes in an instance's answer before it passes back (phase 6 specification, 8.1 step
 * 15, as #3571 amended it): no approval token in any of them, and a resource's answer rebuilt from the fields a view
 * needs. `answer.ts` calls it on each response it has read, before it serializes it.
 */

import {
	assetTemplateOf,
	MOUNTED_ASSET_LIMITS,
	MOUNTED_VIEW_LIMITS,
	MOUNTED_VIEWS_MAX,
	takeToken,
	UI_VIEW_URI,
	withoutTokens,
} from '@lushly-dev/loam-kernel/mounted';
import type { RpcResponse } from './answer.js';
import { isRecord } from './message.js';

/** A response to pass back, or none when the answer is outside what the relay passes. */
export type Rewrite = (response: RpcResponse) => RpcResponse | undefined;

/** The most of a resource's name or media type passed back. */
const NAME_MAX = 256;

/** A text's JSON value, or none. */
function parsed(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** A result's text parts with every token taken out of the JSON one holds: AFD writes its `CommandResult` there too. */
function textWithoutTokens(content: unknown): unknown {
	if (!Array.isArray(content)) return content;
	return content.map((part) => {
		if (!isRecord(part) || typeof part.text !== 'string') return part;
		const value = parsed(part.text);
		if (typeof value !== 'object' || value === null) return part;
		const clean = withoutTokens(value);
		return clean === value ? part : { ...part, text: JSON.stringify(clean) };
	});
}

/** The `CommandResult` a tool's result holds, where the kernel reads it: `structuredContent`, or the first text part. */
function bodyOf(result: Readonly<Record<string, unknown>>): {
	body: unknown;
	put(body: unknown): Record<string, unknown>;
} {
	if (result.structuredContent !== undefined)
		return {
			body: result.structuredContent,
			put: (body) => ({ ...result, structuredContent: body }),
		};
	const content = Array.isArray(result.content) ? result.content : [];
	const at = content.findIndex((part) => isRecord(part) && part.type === 'text');
	const part = content[at] as { text?: unknown } | undefined;
	return {
		body: typeof part?.text === 'string' ? parsed(part.text) : undefined,
		put: (body) => ({
			...result,
			content: content.map((each, index) =>
				index === at ? { ...each, text: JSON.stringify(body) } : each
			),
		}),
	};
}

/** The shortest string taken for a token when it is looked for elsewhere: a shorter one could be any text. */
const TOKEN_MIN = 16;

/** The most tokens one answer is searched for: a held answer says one, in a place or two. */
const TOKENS_MAX = 4;

/** Extracts approval tokens from a `CallToolResult` (`structuredContent` or JSON text parts). */
function callResultTokens(callResult: Readonly<Record<string, unknown>>): string[] {
	const first = takeToken(bodyOf(callResult).body);
	if (callResult.isError !== true && first === undefined) return [];
	const parts = Array.isArray(callResult.content) ? callResult.content : [];
	return [
		first,
		...parts.map((part) =>
			isRecord(part) && typeof part.text === 'string' ? takeToken(parsed(part.text)) : undefined
		),
	].filter((token) => token !== undefined);
}

/**
 * The tokens a held answer says, read only where one is: the `CommandResult` of a failed result, in `structuredContent` or a
 * text part's JSON, or an error's `data` — including a completed or failed `tasks/get` answer's nested `result` or `error`
 * (Mail F8 §7.3 step 6, R-T7). Never from what a command returned, which may be anyone's text.
 */
function tokensOf({ error, result }: RpcResponse): string[] {
	if (error) {
		const direct = isRecord(error.data) ? error.data.approvalToken : undefined;
		return [direct, takeToken(error.data)].filter((token) => typeof token === 'string');
	}
	if (!isRecord(result)) return [];
	const found = callResultTokens(result);
	if (isRecord(result.result)) {
		found.push(...callResultTokens(result.result));
	}
	if (isRecord(result.error) && isRecord(result.error.data)) {
		const direct = result.error.data.approvalToken;
		if (typeof direct === 'string') found.push(direct);
		const nested = takeToken(result.error.data);
		if (nested !== undefined) found.push(nested);
	}
	return found;
}

/** Whether any string or key of `value` holds one of `tokens`, read decoded, in its JSON text parts too. */
function holdsAny(value: unknown, tokens: readonly string[]): boolean {
	if (tokens.length === 0) return false;
	const stack: unknown[] = [value];
	while (stack.length > 0) {
		const item = stack.pop();
		if (typeof item === 'string') {
			if (tokens.some((token) => item.includes(token))) return true;
			if (/^\s*[[{]/.test(item)) stack.push(parsed(item));
			continue;
		}
		if (typeof item !== 'object' || item === null) continue;
		if (!Array.isArray(item)) for (const key of Object.keys(item)) stack.push(key);
		for (const child of Object.values(item)) stack.push(child);
	}
	return false;
}

/** What {@link withoutApprovals} does beside removing every token. */
export interface ApprovalsPassed {
	/** Keeps the token of a held answer and returns its handle, for a command the shell may release. */
	hold?: (token: string) => string;
	/** The token this request carried to the instance, which its answer must not give the page. */
	carried?: string | undefined;
}

/**
 * Every answer but a resource's. Each `approvalToken` goes, at any depth, from the result, from the JSON in its text parts
 * and from an error's data; **an answer that still says a held answer's token, or the one the request carried, passes back
 * nothing**.
 * With `hold`, the token of a held answer is kept by the relay and its handle put where the kernel reads the token.
 */
export function withoutApprovals({ hold, carried }: ApprovalsPassed = {}): Rewrite {
	return (response) => {
		const said = new Set([...tokensOf(response), ...(carried !== undefined ? [carried] : [])]);
		const tokens = [...said].filter((token) => token.length >= TOKEN_MIN);
		if (tokens.length > TOKENS_MAX) return undefined;
		if (response.error) {
			const { data, ...rest } = response.error;
			const error = { ...rest, ...(data !== undefined ? { data: withoutTokens(data) } : {}) };
			return holdsAny(error, tokens) ? undefined : { ...response, error };
		}
		const { result } = response;
		let clean = withoutTokens(result);
		if (isRecord(clean)) {
			let record: Readonly<Record<string, unknown>> = clean;
			if (record.content !== undefined) {
				record = { ...record, content: textWithoutTokens(record.content) };
			}
			// A completed `tasks/get` nests its `CallToolResult` at `result.result`: scrub JSON text parts there too (R-T7).
			if (isRecord(record.result) && record.result.content !== undefined) {
				record = {
					...record,
					result: { ...record.result, content: textWithoutTokens(record.result.content) },
				};
			}
			clean = record;
		}
		if (holdsAny(clean, tokens)) return undefined;
		const token = isRecord(result) ? takeToken(bodyOf(result).body) : undefined;
		if (token === undefined || !hold || !isRecord(clean)) return { ...response, result: clean };
		const held = bodyOf(clean);
		const body = held.body as {
			error: { details: Record<string, unknown> } & Record<string, unknown>;
		} & Record<string, unknown>;
		const details = { ...body.error.details, approvalToken: hold(token) };
		return { ...response, result: held.put({ ...body, error: { ...body.error, details } }) };
	};
}

/** What a modern-era result of a resource must carry (MCP 2026-07-28): nothing a cache may keep or share. */
const uncached = (modern: boolean) =>
	modern ? { resultType: 'complete', ttlMs: 0, cacheScope: 'private' } : {};

/** `resources/list`: the instance's `ui://` views, each with the three fields a view is chosen by, and no cursor. */
export function viewList(modern: boolean): Rewrite {
	return (response) => {
		if (response.error) return withoutApprovals()(response);
		if (!isRecord(response.result) || !Array.isArray(response.result.resources)) return undefined;
		const seen = new Set<string>();
		const resources: Array<{ uri: string; name: string; mimeType?: string }> = [];
		for (const item of response.result.resources) {
			if (resources.length >= MOUNTED_VIEWS_MAX) break;
			if (!isRecord(item) || typeof item.uri !== 'string' || !UI_VIEW_URI.test(item.uri)) continue;
			if (seen.has(item.uri)) continue;
			seen.add(item.uri);
			resources.push({
				uri: item.uri,
				name: typeof item.name === 'string' ? item.name.slice(0, NAME_MAX) : item.uri,
				...(typeof item.mimeType === 'string'
					? { mimeType: item.mimeType.slice(0, NAME_MAX) }
					: {}),
			});
		}
		return { jsonrpc: '2.0', id: response.id, result: { ...uncached(modern), resources } };
	};
}

/**
 * `resources/templates/list`: the templates a view reads its instance's images by (phase 5's 9.3 amendment for #4859),
 * only those the kernel counts and no more than it keeps, each with the three fields a template is read by, and no
 * cursor.
 */
export function templateList(modern: boolean): Rewrite {
	return (response) => {
		if (response.error) return withoutApprovals()(response);
		if (!isRecord(response.result) || !Array.isArray(response.result.resourceTemplates))
			return undefined;
		const seen = new Set<string>();
		const resourceTemplates: Array<{ uriTemplate: string; name: string; mimeType?: string }> = [];
		for (const item of response.result.resourceTemplates) {
			if (resourceTemplates.length >= MOUNTED_ASSET_LIMITS.templates) break;
			if (!isRecord(item) || !assetTemplateOf(item.uriTemplate)) continue;
			const uriTemplate = item.uriTemplate as string;
			if (seen.has(uriTemplate)) continue;
			seen.add(uriTemplate);
			resourceTemplates.push({
				uriTemplate,
				name: typeof item.name === 'string' ? item.name.slice(0, NAME_MAX) : uriTemplate,
				...(typeof item.mimeType === 'string'
					? { mimeType: item.mimeType.slice(0, NAME_MAX) }
					: {}),
			});
		}
		return {
			jsonrpc: '2.0',
			id: response.id,
			result: { ...uncached(modern), resourceTemplates },
		};
	};
}

/** `resources/read`: the one content that is the view asked for, as HTML text within the kernel's own bounds. */
export function viewRead(uri: string, modern: boolean): Rewrite {
	return (response) => {
		if (response.error) return withoutApprovals()(response);
		const contents = isRecord(response.result) ? response.result.contents : undefined;
		if (!Array.isArray(contents)) return undefined;
		const content: unknown = contents.find((each) => isRecord(each) && each.uri === uri);
		if (!isRecord(content) || typeof content.text !== 'string') return undefined;
		const { text, mimeType } = content;
		// The media type as the kernel reads it, and passed back in the kernel's own spelling.
		const type =
			typeof mimeType === 'string' ? mimeType.replace(/\s+/g, '').toLowerCase() : undefined;
		if (type === undefined || !MOUNTED_VIEW_LIMITS.mime.includes(type)) return undefined;
		if (Buffer.byteLength(text) > MOUNTED_VIEW_LIMITS.bytes) return undefined;
		return {
			jsonrpc: '2.0',
			id: response.id,
			result: { ...uncached(modern), contents: [{ uri, mimeType: type, text }] },
		};
	};
}
