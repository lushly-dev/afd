import type { OperationRecord } from '../types/operation.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole days from today (UTC) to a `YYYY-MM-DD` date; negative once it has passed */
export function daysUntil(date: string, now = Date.now()): number {
	const today = Date.parse(new Date(now).toISOString().slice(0, 10));
	return Math.round((Date.parse(date) - today) / DAY_MS);
}

/** The token an operation changes on its node (a copy may rename it). */
export function operationTarget(op: OperationRecord): string {
	return op.type === 'copy' && op.asTokenId ? op.asTokenId : op.tokenId;
}
