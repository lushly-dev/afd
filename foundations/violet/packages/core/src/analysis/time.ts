/** Time bounds as people write them: an ISO date or time, or a span back from now. */

const SPAN_UNITS: Record<string, number> = {
	h: 60 * 60 * 1000,
	d: 24 * 60 * 60 * 1000,
	w: 7 * 24 * 60 * 60 * 1000,
};

/**
 * Read a time bound: a span back from `now` (`30d`, `12h`, `2w`) or anything
 * `Date.parse` accepts (`2026-10-01`, `2026-10-01T12:00:00Z`). Null when it is
 * neither.
 */
export function parseAuditTime(value: string, now: number = Date.now()): string | null {
	const span = /^(\d+)\s*([hdw])$/i.exec(value.trim());
	if (span) {
		return new Date(now - Number(span[1]) * SPAN_UNITS[span[2].toLowerCase()]).toISOString();
	}
	const time = Date.parse(value);
	return Number.isNaN(time) ? null : new Date(time).toISOString();
}
