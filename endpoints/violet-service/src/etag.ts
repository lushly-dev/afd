/**
 * Deterministic weak ETag computation and RFC 9110 If-None-Match evaluation
 * for node token responses (Phase C2).
 */

import { createHash } from 'node:crypto';

/** Cache-Control header for authenticated node-token responses. */
export const TOKENS_CACHE_CONTROL = 'private, no-cache';

function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalize(value: unknown): unknown {
	if (value === null || typeof value !== 'object') {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map(canonicalize);
	}
	const source = value as Record<string, unknown>;
	const sorted: Record<string, unknown> = {};
	for (const key of Object.keys(source).sort(compareCodeUnits)) {
		const child = source[key];
		if (child !== undefined) {
			sorted[key] = canonicalize(child);
		}
	}
	return sorted;
}

/**
 * Compute a deterministic RFC 9110 weak ETag (`W/"<sha256-hex>"`) from a
 * successful `violet-token-resolve` result. Uses a weak validator because
 * `meta.requestId` varies on every response while the resolved token payload,
 * warnings, and sources are semantically equivalent.
 */
export function computeTokensEtag(data: unknown, warnings?: unknown, sources?: unknown): string {
	let normalized = data;
	if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
		const record = data as Record<string, unknown>;
		if (Array.isArray(record.tokens)) {
			const sortedTokens = [...record.tokens].sort((a, b) => {
				const idA =
					a !== null && typeof a === 'object' && typeof (a as { id?: unknown }).id === 'string'
						? (a as { id: string }).id
						: '';
				const idB =
					b !== null && typeof b === 'object' && typeof (b as { id?: unknown }).id === 'string'
						? (b as { id: string }).id
						: '';
				return compareCodeUnits(idA, idB);
			});
			normalized = { ...record, tokens: sortedTokens };
		}
	}

	const serialized = JSON.stringify(
		canonicalize({
			data: normalized,
			warnings: warnings ?? null,
			sources: sources ?? null,
		}),
	);
	const digest = createHash('sha256').update(serialized, 'utf8').digest('hex');
	return `W/"${digest}"`;
}

function stripWeakPrefix(tag: string): string {
	return tag.startsWith('W/') ? tag.slice(2) : tag;
}

/**
 * Parse a comma-separated RFC 9110 `If-None-Match` header into entity-tags
 * (quoted strings, optionally prefixed with `W/`).
 */
function parseEntityTags(header: string): string[] {
	const tags: string[] = [];
	let i = 0;
	const len = header.length;

	while (i < len) {
		while (i < len && (header[i] === ' ' || header[i] === '\t' || header[i] === ',')) {
			i++;
		}
		if (i >= len) break;

		const start = i;
		if (header[i] === 'W' && header[i + 1] === '/' && header[i + 2] === '"') {
			i += 3;
		} else if (header[i] === '"') {
			i += 1;
		} else {
			// Unquoted token (e.g. `*` or malformed): scan until comma
			while (i < len && header[i] !== ',') {
				i++;
			}
			const token = header.slice(start, i).trim();
			if (token) tags.push(token);
			continue;
		}

		// Scan until closing quote
		while (i < len && header[i] !== '"') {
			i++;
		}
		if (i < len && header[i] === '"') {
			i += 1;
			tags.push(header.slice(start, i));
		}
	}

	return tags;
}

/**
 * RFC 9110 §13.1.2 `If-None-Match` evaluation using weak comparison.
 */
export function ifNoneMatchMatches(header: string | undefined, etag: string): boolean {
	if (!header) return false;
	const trimmed = header.trim();
	if (trimmed === '*') return true;

	const target = stripWeakPrefix(etag);
	for (const candidate of parseEntityTags(trimmed)) {
		if (candidate === '*' || stripWeakPrefix(candidate) === target) {
			return true;
		}
	}
	return false;
}
