/** @fileoverview How long ago, in words, for the hub's rows (#5769). Apart from `dom.ts`, which the documents chunk holds. */

import { dateOf } from './dom.js';

const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [
	['minute', 60_000],
	['hour', 3_600_000],
	['day', 86_400_000],
];
/** How long ago, in the largest unit that fits; from a month on, the date. */
export function agoOf(at: number, now: number): string {
	const past = now - at;
	if (past < 60_000) return 'Just now';
	if (past >= 30 * 86_400_000) return dateOf(at);
	const [unit, size] =
		units.findLast(([, each]) => past >= each) ?? (units[0] as (typeof units)[0]);
	return new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'short' }).format(
		-Math.floor(past / size),
		unit
	);
}
