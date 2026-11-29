/**
 * @fileoverview In-session call history and scoped `event-list` activity parsing for `loam-console`
 * (phase 5 specification, 9.7). Pure, text-only, zero kernel dependency.
 */

import type { CommandResult } from '@lushly-dev/afd-core';

export const MAX_HISTORY_ENTRIES = 50;
const SUMMARY_MAX_CHARS = 160;
const SENSITIVE_KEY =
	/token|secret|password|passwd|apikey|api_key|bearer|credential|authorization/i;

export interface HistoryEntry {
	readonly id: string;
	readonly command: string;
	readonly input: Readonly<Record<string, unknown>>;
	readonly inputSummary: string;
	readonly timestamp: string;
	readonly durationMs: number;
	readonly success: boolean;
	readonly errorCode?: string;
}

export interface ActivityEvent {
	readonly id: string;
	readonly kind: string;
	readonly command: string;
	readonly actor: string;
	readonly at: string;
	readonly scope: string;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

function sanitizePreview(value: unknown, depth = 0): string {
	if (value === null) return 'null';
	if (typeof value === 'string') {
		return value.length > 32 ? JSON.stringify(`${value.slice(0, 32)}…`) : JSON.stringify(value);
	}
	if (typeof value === 'number' || typeof value === 'boolean') return String(value);
	if (Array.isArray(value)) return `[${value.length} ${value.length === 1 ? 'item' : 'items'}]`;
	if (isRecord(value)) {
		if (depth >= 1) return '{…}';
		const keys = Object.keys(value);
		return keys.length === 0
			? '{}'
			: `{${keys.slice(0, 3).join(', ')}${keys.length > 3 ? ', …' : ''}}`;
	}
	return String(value);
}

/** Produce a bounded, secret-redacted single-line summary of a command input object. */
export function summarizeInput(input: unknown): string {
	if (!isRecord(input)) return '(no input)';
	const entries = Object.entries(input);
	if (entries.length === 0) return '(no input)';
	const parts = entries.map(([key, value]) =>
		SENSITIVE_KEY.test(key) ? `${key}: [redacted]` : `${key}: ${sanitizePreview(value)}`
	);
	const joined = parts.join(', ');
	return joined.length > SUMMARY_MAX_CHARS ? `${joined.slice(0, SUMMARY_MAX_CHARS - 1)}…` : joined;
}

export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return '0 ms';
	if (ms < 1_000) return `${Math.round(ms)} ms`;
	return `${(ms / 1_000).toFixed(2)} s`;
}

export function formatTimestamp(at: number): string {
	if (!Number.isFinite(at)) return '';
	const date = new Date(at);
	const hh = String(date.getHours()).padStart(2, '0');
	const mm = String(date.getMinutes()).padStart(2, '0');
	const ss = String(date.getSeconds()).padStart(2, '0');
	return `${hh}:${mm}:${ss}`;
}

export function createHistoryEntry(
	seq: number,
	command: string,
	input: Record<string, unknown>,
	startedAt: number,
	finishedAt: number,
	result: CommandResult
): HistoryEntry {
	const clonedInput = Object.fromEntries(Object.entries(structuredClone(input))) as Record<
		string,
		unknown
	>;
	const code =
		result.success !== true && typeof result.error?.code === 'string'
			? result.error.code
			: undefined;
	return {
		id: `call-${seq}`,
		command,
		input: clonedInput,
		inputSummary: summarizeInput(clonedInput),
		timestamp: formatTimestamp(finishedAt),
		durationMs: Math.max(0, finishedAt - startedAt),
		success: result.success === true,
		...(code !== undefined ? { errorCode: code } : {}),
	};
}

/**
 * Parse `event-list`'s `events` array into display-safe text records.
 * Never reads raw inputs or content; displays only kind, command, actor, timestamp, and scope ids.
 */
export function readActivityEvents(rows: unknown): ActivityEvent[] {
	if (!Array.isArray(rows)) return [];
	return rows.flatMap((row, index): ActivityEvent[] => {
		if (!isRecord(row)) return [];
		const kind = typeof row.kind === 'string' ? row.kind : '';
		const command = typeof row.command === 'string' ? row.command : '';
		if (kind === '' && command === '') return [];
		const actor = typeof row.actor === 'string' ? row.actor : 'unknown';
		const onBehalfOf = typeof row.onBehalfOf === 'string' ? row.onBehalfOf : '';
		const actorLabel = onBehalfOf ? `${actor} (for ${onBehalfOf})` : actor;
		const at = typeof row.at === 'number' ? formatTimestamp(row.at) : '';
		const scope = isRecord(row.scope)
			? [
					typeof row.scope.workspace === 'string' ? row.scope.workspace : '',
					typeof row.scope.project === 'string' ? row.scope.project : '',
				]
					.filter(Boolean)
					.join(' / ')
			: '';
		return [
			{
				id: typeof row.id === 'string' && row.id !== '' ? row.id : `ev-${index}`,
				kind,
				command,
				actor: actorLabel,
				at,
				scope,
			},
		];
	});
}
