/**
 * @fileoverview Timer delay clamping for Node.js and browser `setTimeout`.
 *
 * Node.js and browsers store `setTimeout` delays as signed 32-bit integers:
 * values above `2^31 - 1` ms (~24.8 days) overflow and fire after 1 ms.
 *
 * Internal: published as `@lushly-dev/afd-core/internal/timer` for AFD's own packages.
 */

/**
 * Largest delay accepted by `setTimeout` in Node.js and browsers (`2^31 - 1` ms, ~24.8 days).
 * Longer delays overflow and fire after 1 ms.
 */
export const MAX_TIMER_MS = 2_147_483_647;

/**
 * Clamp a `setTimeout` delay in milliseconds to `[0, MAX_TIMER_MS]`.
 *
 * Delays above `MAX_TIMER_MS` count as `MAX_TIMER_MS` instead of overflowing to 1 ms.
 * Negative and `NaN` delays clamp to `0`.
 */
export function clampTimerDelay(ms: number): number {
	if (!Number.isFinite(ms)) return ms === Number.POSITIVE_INFINITY ? MAX_TIMER_MS : 0;
	if (ms <= 0) return 0;
	return Math.min(ms, MAX_TIMER_MS);
}
