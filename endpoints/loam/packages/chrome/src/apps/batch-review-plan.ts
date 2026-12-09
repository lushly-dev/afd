/**
 * @fileoverview Pure planning, sizing, canonical digest and word-diff helpers for `loam-batch-review`
 * (Mail step F9, sections 4.3, 4.4 and 5). Kept free of DOM and FAST imports so unit tests can
 * exercise every edge directly and Vite bundles it cleanly into the `batch-review` lazy chunk.
 */

import {
	type BatchCeilingV1,
	type BatchFieldV1,
	type BatchItemV1,
	type BatchV1,
	measurePreview,
	PREVIEW_LIMITS_V1,
	type PreviewLimitsV1,
} from '@lushly-dev/loam-sdk';

/** Past 48 KiB (49,152 bytes), the detail pane shows the whole text unmarked (spec section 5). */
export const DIFF_MAX_BYTES = 48 * 1024;

/** Maximum preview attempts to size a single part before stopping (spec section 4.3, 2). */
export const MAX_PREVIEW_ATTEMPTS = 3;

/** Slot decline window in milliseconds (60 seconds from answer, spec section 4.5). */
export const SLOT_DECLINE_WINDOW_MS = 60_000;

/** Canonical JSON with sorted object keys at every level, matching the kernel's `canonicalJson`. */
export function canonicalJson(value: unknown): string {
	const sort = (item: unknown): unknown =>
		Array.isArray(item)
			? item.map(sort)
			: item && typeof item === 'object'
				? Object.fromEntries(
						Object.keys(item)
							.sort()
							.map((key) => [key, sort((item as Record<string, unknown>)[key])])
					)
				: item;
	return JSON.stringify(sort(value ?? null)) ?? 'null';
}

const encoder = new TextEncoder();

/** SHA-256 hex digest of a string, using Web Crypto. */
export async function sha256Hex(text: string): Promise<string> {
	const buf = await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(text));
	const bytes = new Uint8Array(buf);
	let out = '';
	for (let i = 0; i < bytes.length; i += 1) {
		out += (bytes[i] as number).toString(16).padStart(2, '0');
	}
	return out;
}

export interface ApprovalDigestV1 {
	readonly copy: string | number;
	readonly shared: string;
	readonly items: ReadonlyMap<number | string, string>;
}

/** Canonical payload of one item for the approval digest (spec section 4.4, 1). */
export function itemDigestPayload(item: BatchItemV1): Record<string, unknown> {
	return {
		id: item.id,
		order: item.order,
		title: item.title,
		fields: item.fields,
		before: item.before ?? null,
		writer: item.writer ?? null,
	};
}

/** Compute the approval digest over `shared` and the chosen items (spec section 4.4, 1). */
export async function computeApprovalDigest(
	batch: BatchV1,
	chosenIds: ReadonlySet<number | string>
): Promise<ApprovalDigestV1> {
	const shared = await sha256Hex(canonicalJson(batch.shared));
	const items = new Map<number | string, string>();
	for (const item of batch.items) {
		if (!chosenIds.has(item.id)) continue;
		items.set(item.id, await sha256Hex(canonicalJson(itemDigestPayload(item))));
	}
	return { copy: batch.copy, shared, items };
}

/**
 * Check whether `batch` still matches `digest` for `shared` and every chosen item not yet fired
 * (spec section 4.4, 3). Items already fired are not compared.
 */
export async function approvalDigestMatches(
	batch: BatchV1,
	digest: ApprovalDigestV1,
	firedIds: ReadonlySet<number | string>,
	remainingIds?: readonly (number | string)[]
): Promise<boolean> {
	if (batch.copy !== digest.copy) return false;
	const shared = await sha256Hex(canonicalJson(batch.shared));
	if (shared !== digest.shared) return false;
	const byId = new Map<number | string, BatchItemV1>();
	for (const item of batch.items) byId.set(item.id, item);
	if (remainingIds) {
		for (const id of remainingIds) {
			if (!digest.items.has(id)) return false;
		}
	}
	for (const [id, expected] of digest.items) {
		if (firedIds.has(id)) continue;
		const current = byId.get(id);
		if (!current) return false;
		const actual = await sha256Hex(canonicalJson(itemDigestPayload(current)));
		if (actual !== expected) return false;
	}
	return true;
}

/**
 * How many items fit in the next part from the app's ceiling hint, given `doneCount` items already
 * done and `remainingCount` chosen items left (spec section 4.3, 1).
 * Clamped to at least 1 (when `remainingCount > 0`) and at most `remainingCount`.
 */
export function planPartSize(
	ceiling: BatchCeilingV1 | null,
	doneCount: number,
	remainingCount: number,
	maxValues = PREVIEW_LIMITS_V1.maxValues
): number {
	if (remainingCount <= 0) return 0;
	if (ceiling === null) return remainingCount;
	const budget = maxValues - ceiling.head - ceiling.perDone * doneCount;
	const byHint = ceiling.perItem > 0 ? Math.floor(budget / ceiling.perItem) : remainingCount;
	return Math.min(remainingCount, Math.max(1, byHint));
}

/**
 * Estimate how many parts `remainingCount` items will take starting from `doneCount` done,
 * accounting for `doneCount` growing after each part (spec section 4.3, 1).
 */
export function estimatePartCount(
	ceiling: BatchCeilingV1 | null,
	doneCount: number,
	remainingCount: number,
	maxValues = PREVIEW_LIMITS_V1.maxValues
): number {
	if (remainingCount <= 0) return 0;
	if (ceiling === null) return 1;
	let parts = 0;
	let left = remainingCount;
	let done = doneCount;
	while (left > 0) {
		const take = planPartSize(ceiling, done, left, maxValues);
		parts += 1;
		left -= take;
		done += take;
	}
	return parts;
}

/** Parse a RFC 6901 JSON Pointer (e.g. `"/replyset/replies"`) into unescaped path segments. */
export function parseJsonPointer(pointer: string): string[] {
	if (pointer === '') return [];
	if (!pointer.startsWith('/')) return [];
	return pointer
		.slice(1)
		.split('/')
		.map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'));
}

/**
 * Extract the entries array at `pointer` and return a shallow-cloned copy of `raw` with `[]` at
 * that location so `measurePreview` can measure the rest of the preview exactly.
 */
function splitPreviewAtPointer(
	raw: unknown,
	pointer: string
): { entries: unknown[]; rest: unknown } | null {
	const segments = parseJsonPointer(pointer);
	if (segments.length === 0) {
		return Array.isArray(raw) ? { entries: raw, rest: [] } : null;
	}
	if (typeof raw !== 'object' || raw === null) return null;
	const cloneNode = (
		node: unknown,
		depth: number
	): { entries: unknown[]; cloned: unknown } | null => {
		if (typeof node !== 'object' || node === null) return null;
		const key = segments[depth] as string;
		const record = node as Record<string, unknown>;
		if (!(key in record)) return null;
		if (depth === segments.length - 1) {
			const target = record[key];
			if (!Array.isArray(target)) return null;
			return {
				entries: target,
				cloned: Array.isArray(node)
					? node.map((v, i) => (String(i) === key ? [] : v))
					: { ...record, [key]: [] },
			};
		}
		const child = cloneNode(record[key], depth + 1);
		if (!child) return null;
		return {
			entries: child.entries,
			cloned: Array.isArray(node)
				? node.map((v, i) => (String(i) === key ? child.cloned : v))
				: { ...record, [key]: child.cloned },
		};
	};
	const split = cloneNode(raw, 0);
	return split ? { entries: split.entries, rest: split.cloned } : null;
}

export type SizePartResult =
	| { readonly kind: 'fits' }
	| { readonly kind: 'shrink'; readonly count: number }
	| { readonly kind: 'single-too-large'; readonly bytes: number; readonly values: number };

/**
 * Measure `raw` against Loam's ceiling; if it does not fit, measure the rest of the preview and
 * each entry at `ceiling.entries` to find the longest prefix of items that fits both limits
 * (spec section 4.3, 2).
 */
export function sizePartFromPreview(
	raw: unknown,
	ceiling: BatchCeilingV1,
	limits: PreviewLimitsV1 = PREVIEW_LIMITS_V1
): SizePartResult {
	const maxValues = limits.maxValues ?? PREVIEW_LIMITS_V1.maxValues;
	const maxBytes = limits.maxBytes ?? PREVIEW_LIMITS_V1.maxBytes;
	const whole = measurePreview(raw, { maxValues, maxBytes });
	if (whole.fits) return { kind: 'fits' };

	const split = splitPreviewAtPointer(raw, ceiling.entries);
	if (!split || split.entries.length <= 1) {
		return { kind: 'single-too-large', bytes: whole.bytes, values: whole.values };
	}

	const unbounded = { maxValues: Number.POSITIVE_INFINITY, maxBytes };
	const restMeasure = measurePreview(split.rest, unbounded);
	let totalValues = restMeasure.values;
	let totalBytes = restMeasure.bytes;
	let count = 0;

	for (let i = 0; i < split.entries.length; i += 1) {
		const entryMeasure = measurePreview(split.entries[i], unbounded);
		const nextValues = totalValues + entryMeasure.values;
		// Replacing `[]` with `[e0,e1,...]` adds entry bytes plus 1 comma byte for each entry after the first.
		const nextBytes = totalBytes + entryMeasure.bytes + (count > 0 ? 1 : 0);
		if (nextValues <= maxValues && nextBytes <= maxBytes) {
			totalValues = nextValues;
			totalBytes = nextBytes;
			count += 1;
		} else {
			break;
		}
	}

	if (count === 0) {
		const firstMeasure = measurePreview(split.entries[0], unbounded);
		return {
			kind: 'single-too-large',
			bytes: restMeasure.bytes + firstMeasure.bytes,
			values: restMeasure.values + firstMeasure.values,
		};
	}
	return { kind: 'shrink', count };
}

/** Whether `incoming` is newer than `current` within the same copy (spec section 4.7). */
export function isNewerRead(
	current: { readonly copy: string | number; readonly revision: number; readonly readAt: number },
	incoming: { readonly copy: string | number; readonly revision: number; readonly readAt: number }
): boolean {
	if (incoming.copy !== current.copy) return true;
	if (incoming.revision > current.revision) return true;
	if (incoming.revision === current.revision && incoming.readAt > current.readAt) return true;
	return false;
}

/** Format epoch ms as local HH:MM for "as of" timestamps. */
export function formatTime(ms: number): string {
	const d = new Date(ms);
	const h = String(d.getHours()).padStart(2, '0');
	const m = String(d.getMinutes()).padStart(2, '0');
	return `${h}:${m}`;
}

export interface DiffSpan {
	readonly kind: 'same' | 'add' | 'del';
	readonly text: string;
}

export type WordDiffResult =
	| { readonly marked: true; readonly spans: readonly DiffSpan[] }
	| { readonly marked: false; readonly reason: 'too-large' | 'too-complex' | 'mostly-different' };

/** Tokenize text into alternating words and whitespace so inline diffing preserves formatting. */
function tokenizeWords(text: string): string[] {
	return text.match(/\S+|\s+/g) ?? [];
}

/**
 * Compute a word-level inline diff between `base` (shared text) and `target` (item text).
 * Returns unmarked when either text exceeds 48 KiB or when most of the text differs (spec section 5).
 */
export function computeWordDiff(base: string, target: string): WordDiffResult {
	if (
		encoder.encode(base).length > DIFF_MAX_BYTES ||
		encoder.encode(target).length > DIFF_MAX_BYTES
	) {
		return { marked: false, reason: 'too-large' };
	}
	if (base === target) {
		return { marked: true, spans: [{ kind: 'same', text: target }] };
	}
	const a = tokenizeWords(base);
	const b = tokenizeWords(target);

	let prefixLen = 0;
	const minLen = Math.min(a.length, b.length);
	while (prefixLen < minLen && a[prefixLen] === b[prefixLen]) {
		prefixLen += 1;
	}
	let suffixLen = 0;
	while (
		suffixLen < minLen - prefixLen &&
		a[a.length - 1 - suffixLen] === b[b.length - 1 - suffixLen]
	) {
		suffixLen += 1;
	}

	const midA = a.slice(prefixLen, a.length - suffixLen);
	const midB = b.slice(prefixLen, b.length - suffixLen);
	const m = midA.length;
	const n = midB.length;
	// Guard against quadratic DP explosion on very large differing token runs while still within 48 KiB.
	if (m * n > 400_000) {
		return { marked: false, reason: 'too-complex' };
	}

	const cols = n + 1;
	const dp = new Uint32Array((m + 1) * cols);
	for (let i = m - 1; i >= 0; i -= 1) {
		for (let j = n - 1; j >= 0; j -= 1) {
			if (midA[i] === midB[j]) {
				dp[i * cols + j] = (dp[(i + 1) * cols + (j + 1)] as number) + 1;
			} else {
				const down = dp[(i + 1) * cols + j] as number;
				const right = dp[i * cols + (j + 1)] as number;
				dp[i * cols + j] = Math.max(down, right);
			}
		}
	}

	const lcsLen = prefixLen + suffixLen + (dp[0] as number);
	const maxLen = Math.max(a.length, b.length);
	// If less than 30% of tokens are shared, the difference is most of the text -> show unmarked.
	if (maxLen > 0 && lcsLen / maxLen < 0.3) {
		return { marked: false, reason: 'mostly-different' };
	}

	const rawSpans: DiffSpan[] = [];
	const push = (kind: DiffSpan['kind'], text: string) => {
		if (text.length === 0) return;
		const prev = rawSpans.at(-1);
		if (prev && prev.kind === kind) {
			rawSpans[rawSpans.length - 1] = { kind, text: prev.text + text };
		} else {
			rawSpans.push({ kind, text });
		}
	};

	if (prefixLen > 0) {
		push('same', a.slice(0, prefixLen).join(''));
	}

	let i = 0;
	let j = 0;
	while (i < m && j < n) {
		if (midA[i] === midB[j]) {
			push('same', midA[i] as string);
			i += 1;
			j += 1;
		} else if ((dp[(i + 1) * cols + j] as number) >= (dp[i * cols + (j + 1)] as number)) {
			push('del', midA[i] as string);
			i += 1;
		} else {
			push('add', midB[j] as string);
			j += 1;
		}
	}
	while (i < m) {
		push('del', midA[i] as string);
		i += 1;
	}
	while (j < n) {
		push('add', midB[j] as string);
		j += 1;
	}
	if (suffixLen > 0) {
		push('same', a.slice(a.length - suffixLen).join(''));
	}
	return { marked: true, spans: rawSpans };
}

/** Find the shared field named by `compareTo`, if present. */
export function findCompareField(
	shared: readonly BatchFieldV1[],
	compareTo: string | undefined
): BatchFieldV1 | undefined {
	if (!compareTo) return undefined;
	return shared.find((field) => field.key === compareTo);
}

/** True when `a` and `b` contain the exact same ids in the exact same order. */
export function sameIds(a: readonly (number | string)[], b: readonly (number | string)[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i += 1) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}
