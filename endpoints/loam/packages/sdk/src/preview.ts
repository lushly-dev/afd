/**
 * @fileoverview Loam's confirmation preview ceiling and measure (D175; Mail step F9, BR7).
 * Shared by the kernel's `mounted-approvals.ts` and `loam-batch-review` so the kit and the
 * kernel never disagree on whether a preview fits what Loam shows whole.
 */

/** The largest preview the shell shows whole: 200 JSON values (containers counted) and 64 KiB of canonical JSON. */
export const PREVIEW_LIMITS_V1 = Object.freeze({
	maxValues: 200,
	maxBytes: 64 * 1024,
});

export interface PreviewLimitsV1 {
	readonly maxValues?: number;
	readonly maxBytes?: number;
}

export interface PreviewMeasureV1 {
	/** JSON values counted (containers included), capped at `maxValues + 1` when a finite limit is given. */
	readonly values: number;
	/** UTF-8 byte length of the preview's canonical JSON. */
	readonly bytes: number;
	readonly maxValues: number;
	readonly maxBytes: number;
	/** True when both `values <= maxValues` and `bytes <= maxBytes`. */
	readonly fits: boolean;
}

/**
 * Measure a preview value against Loam's confirmation ceiling (D175).
 *
 * Counts JSON values (containers included) without recursion, stopping once `values > maxValues`,
 * and measures the UTF-8 byte length of its JSON representation (key order does not change byte length).
 */
export function measurePreview(
	value: unknown,
	limits: PreviewLimitsV1 = PREVIEW_LIMITS_V1
): PreviewMeasureV1 {
	const maxValues = limits.maxValues ?? PREVIEW_LIMITS_V1.maxValues;
	const maxBytes = limits.maxBytes ?? PREVIEW_LIMITS_V1.maxBytes;
	const bytes = new TextEncoder().encode(JSON.stringify(value ?? null) ?? 'null').length;
	let values = 0;
	for (const stack: unknown[] = [value]; stack.length > 0 && values <= maxValues; ) {
		const item = stack.pop();
		values += 1;
		if (typeof item === 'object' && item !== null) {
			for (const child of Object.values(item)) stack.push(child);
		}
	}
	return { values, bytes, maxValues, maxBytes, fits: values <= maxValues && bytes <= maxBytes };
}
