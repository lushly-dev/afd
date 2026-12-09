import {
	type ResolvedBoundScope,
	UNRESOLVED_REFERENCE,
	isVisibleSource,
	parseAuditTime,
	withholdsRecordedOldValue,
} from '@lushly-dev/violet-core/analysis';
import {
	type AuditDayCount,
	type AuditEvent,
	type AuditEventType,
	AuditEventTypeSchema,
} from '@lushly-dev/violet-core/types';
import { z } from 'zod';
import { ErrorCodes, failure, success } from '../../types/command-result.js';
import { contextMillis } from '../context-sources.js';
import { collectRefs, resolveBoundScope } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';

/** Largest page `violet-audit-list` returns; page through longer histories with `offset` */
export const MAX_AUDIT_PAGE = 500;

/**
 * Credential lifecycle events are not node events; exclude them from node-filtered queries before
 * pagination and day counting so even a node literally named `key:<id>` never mixes key events
 * into node or subtree audit history (#3819).
 */
const KEY_AUDIT_EVENT_TYPES = new Set<AuditEventType>(['api_key_created', 'api_key_revoked']);
const NON_KEY_AUDIT_EVENT_TYPES: AuditEventType[] = AuditEventTypeSchema.options.filter(
	(type) => !KEY_AUDIT_EVENT_TYPES.has(type),
);

/**
 * Input schema for violet-audit-list command
 */
const InputSchema = z.object({
	nodeId: z.string().min(1).optional(), // Events on this node (deleted nodes keep their history)
	subtree: z.boolean().optional().default(false), // Also events on the node's descendants
	tokenId: z.string().min(1).optional(), // Events on this exact token id
	eventTypes: z.array(AuditEventTypeSchema).min(1).optional(), // Any of these event types
	actor: z.string().min(1).optional(), // Who made the change
	since: z.string().min(1).optional(), // ISO time or date, or a span back from now: 30d, 12h, 2w
	until: z.string().min(1).optional(), // Same forms; events before this time
	limit: z.number().int().min(1).max(MAX_AUDIT_PAGE).optional().default(50),
	offset: z.number().int().min(0).optional().default(0),
});

const AuditEntrySchema = z.object({
	id: z.string(),
	timestamp: z.string(),
	eventType: AuditEventTypeSchema,
	actor: z.string(),
	targetNode: z.string(),
	targetToken: z.string().optional(),
	oldValue: z.any().optional(),
	newValue: z.any().optional(),
	metadata: z.any().optional(),
});

/**
 * Output schema for violet-audit-list command
 */
const OutputSchema = z.object({
	events: z.array(AuditEntrySchema),
	/** Matching events per UTC day, oldest first, across every page */
	days: z.array(
		z.object({
			date: z.string(),
			count: z.number(),
			byType: z.record(z.string(), z.number()),
		}),
	),
	summary: z.object({
		total: z.number(),
		byType: z.record(z.string(), z.number()),
		/** Time range applied, as ISO timestamps */
		since: z.string().optional(),
		until: z.string().optional(),
		/** Nodes whose events were included, when filtering by node */
		nodes: z.array(z.string()).optional(),
	}),
	page: z.object({
		offset: z.number(),
		limit: z.number(),
		returned: z.number(),
		/** Offset of the next page, or null on the last one */
		nextOffset: z.number().nullable(),
	}),
});

type Output = z.infer<typeof OutputSchema>;
export type AuditEntry = Output['events'][number];

function parseJson(raw: string | null): unknown {
	if (raw === null) return undefined;
	try {
		return JSON.parse(raw);
	} catch {
		return raw;
	}
}

const WEBHOOK_AUDIT_TYPES: readonly AuditEventType[] = [
	'webhook_registered',
	'webhook_updated',
	'webhook_deleted',
];
const WEBHOOK_AUDIT_TYPE_SET = new Set<AuditEventType>(WEBHOOK_AUDIT_TYPES);
const NON_WEBHOOK_AUDIT_TYPES: readonly AuditEventType[] = AuditEventTypeSchema.options.filter(
	(t) => !WEBHOOK_AUDIT_TYPE_SET.has(t),
);

function redactAuditPayload(value: unknown, bound: ResolvedBoundScope | null): unknown {
	if (!bound || !value || typeof value !== 'object' || Array.isArray(value)) return value;
	const record = value as Record<string, unknown>;
	let copy: Record<string, unknown> | null = null;
	const ensureCopy = () => {
		if (!copy) copy = { ...record };
		return copy;
	};
	if (typeof record.fromNode === 'string' && !isVisibleSource(bound, record.fromNode)) {
		const next = ensureCopy();
		delete next.fromNode;
		delete next.fromTokenId;
		next.outsideScope = true;
	}
	if (typeof record.oldValueFrom === 'string' && !isVisibleSource(bound, record.oldValueFrom)) {
		const next = ensureCopy();
		delete next.oldValueFrom;
		next.outsideScope = true;
	}
	if (
		typeof record.oldValueWrittenAt === 'string' &&
		!isVisibleSource(bound, record.oldValueWrittenAt)
	) {
		const next = ensureCopy();
		delete next.oldValueWrittenAt;
		next.outsideScope = true;
	}
	if (typeof record.nodeFilter === 'string' && !bound.allIds.has(record.nodeFilter)) {
		const next = ensureCopy();
		delete next.nodeFilter;
		next.outsideScope = true;
	}
	if (
		typeof record.previousNodeFilter === 'string' &&
		!bound.allIds.has(record.previousNodeFilter)
	) {
		const next = ensureCopy();
		delete next.previousNodeFilter;
		next.outsideScope = true;
	}
	if (Array.isArray(record.includes)) {
		const filtered = record.includes.filter(
			(id) => typeof id === 'string' && isVisibleSource(bound, id),
		);
		if (filtered.length !== record.includes.length) {
			ensureCopy().includes = filtered;
		}
	}
	if (typeof record.replacedBy === 'string' && !isVisibleSource(bound, record.replacedBy)) {
		delete ensureCopy().replacedBy;
	}
	return copy ?? value;
}

/** Extract the nodeFilter recorded on a webhook audit event (if any), for bound-scope filtering. */
function webhookEventNodeFilter(event: AuditEvent): string | null {
	for (const raw of [event.metadata, event.newValue, event.oldValue]) {
		const parsed = parseJson(raw);
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
			const filter = (parsed as Record<string, unknown>).nodeFilter;
			if (typeof filter === 'string' && filter.length > 0) return filter;
		}
	}
	return null;
}

/** Records whose `oldValue` is a token's resolved value before the change (a copy's is `token_created`) */
const TOKEN_VALUE_EVENTS = new Set<AuditEventType>([
	'token_created',
	'token_updated',
	'token_deleted',
]);

function toEntry(event: AuditEvent, bound: ResolvedBoundScope | null): AuditEntry {
	const entry: AuditEntry = {
		id: event.id,
		timestamp: event.timestamp,
		eventType: event.eventType,
		actor: event.actor,
		targetNode: event.targetNode,
	};
	if (event.targetToken) entry.targetToken = event.targetToken;
	const rawOldValue = parseJson(event.oldValue);
	// A token's old value that held a reference written in another branch can name a token there (#3929)
	const withheldOldValue =
		bound &&
		TOKEN_VALUE_EVENTS.has(event.eventType) &&
		withholdsRecordedOldValue(parseJson(event.metadata), rawOldValue, (id) =>
			isVisibleSource(bound, id),
		);
	const oldValue = withheldOldValue ? UNRESOLVED_REFERENCE : redactAuditPayload(rawOldValue, bound);
	if (oldValue !== undefined) entry.oldValue = oldValue;
	const newValue = redactAuditPayload(parseJson(event.newValue), bound);
	if (newValue !== undefined) entry.newValue = newValue;
	const metadata = redactAuditPayload(parseJson(event.metadata), bound);
	if (metadata !== undefined) entry.metadata = metadata;
	return entry;
}

/** Both time bounds as ISO timestamps, or which one could not be read */
function resolveRange(
	input: {
		since?: string;
		until?: string;
	},
	now: number,
): { since?: string; until?: string } | { invalid: 'since' | 'until' } {
	const range: { since?: string; until?: string } = {};
	for (const bound of ['since', 'until'] as const) {
		const raw = input[bound];
		if (raw === undefined) continue;
		const parsed = parseAuditTime(raw, now);
		if (!parsed) return { invalid: bound };
		range[bound] = parsed;
	}
	return range;
}

/** Per-day totals (oldest first) and per-type totals from the store's day × type counts */
function groupDays(counts: AuditDayCount[]): {
	days: Output['days'];
	byType: Record<string, number>;
} {
	const byDate = new Map<string, Output['days'][number]>();
	const byType: Record<string, number> = {};
	for (const day of counts) {
		const entry = byDate.get(day.date) ?? { date: day.date, count: 0, byType: {} };
		entry.count += day.count;
		entry.byType[day.eventType] = (entry.byType[day.eventType] ?? 0) + day.count;
		byDate.set(day.date, entry);
		byType[day.eventType] = (byType[day.eventType] ?? 0) + day.count;
	}
	return { days: [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)), byType };
}

/**
 * violet-audit-list command
 *
 * Query the audit log every write command already records: filter by node
 * (optionally with its subtree), token, event type, actor and time range, page
 * through the matches newest first, and count them per day. The day counts
 * cover every match, not only the page, so they can drive a trend line.
 */
export const auditListCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-audit-list',
	description:
		'Query the audit log by node, token, event type, actor and time range, with counts per day',
	category: 'audit',
	mutation: false,
	expose: VIOLET_EXPOSE,
	nodeScope: {
		mode: 'custom',
		refs: (input) => collectRefs(input.nodeId as string | undefined),
		allowDeletedRefs: () => true,
	},
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		const { db } = context;

		// Parse input to apply defaults
		const input = InputSchema.parse(rawInput);
		const bound = await resolveBoundScope(context);

		// Spans count back from the host's clock, the one audit events are stamped with (#4228)
		const range = resolveRange(input, contextMillis(context));
		if ('invalid' in range) {
			return failure({
				code: ErrorCodes.VALIDATION_ERROR,
				message: `Invalid ${range.invalid} '${input[range.invalid]}'`,
				suggestion: 'Use an ISO date or time (2026-10-01) or a span back from now (30d, 12h, 2w)',
			});
		}

		let nodeIds: string[] | undefined;
		if (input.nodeId) {
			nodeIds = [input.nodeId];
			if (input.subtree) {
				const node = await db.getNode(input.nodeId);
				if (!node) {
					return failure({
						code: ErrorCodes.NODE_NOT_FOUND,
						message: `Node '${input.nodeId}' not found`,
						suggestion: `Use 'violet-node-list' to see available nodes, or drop 'subtree' to read a removed node's history`,
					});
				}
				nodeIds.push(...(await db.getDescendants(input.nodeId)).map((child) => child.id));
			}
		} else if (bound) {
			nodeIds = [...bound.allIds];
			if (nodeIds.length === 0) {
				return success(
					{
						events: [],
						days: [],
						summary: { total: 0, byType: {}, ...range, nodes: [] },
						page: { offset: input.offset, limit: input.limit, returned: 0, nextOffset: null },
					},
					{ reasoning: '0 event(s) over 0 day(s); showing none' },
				);
			}
		}

		let eventTypes = input.eventTypes;
		if (nodeIds) {
			eventTypes = eventTypes
				? eventTypes.filter((type) => !KEY_AUDIT_EVENT_TYPES.has(type))
				: NON_KEY_AUDIT_EVENT_TYPES;
			if (eventTypes.length === 0) {
				const scope = input.nodeId
					? ` on ${input.nodeId}${input.subtree ? ` and ${(nodeIds?.length ?? 1) - 1} descendant(s)` : ''}`
					: '';
				return success(
					{
						events: [],
						days: [],
						summary: {
							total: 0,
							byType: {},
							...range,
							nodes: nodeIds,
						},
						page: {
							offset: input.offset,
							limit: input.limit,
							returned: 0,
							nextOffset: null,
						},
					},
					{
						reasoning: `0 event(s)${scope} over 0 day(s); showing none`,
					},
				);
			}
		}

		let events: AuditEvent[];
		let total: number;
		let dayCounts: AuditDayCount[];

		if (!bound) {
			const page = await db.queryAuditEvents({
				nodeIds,
				tokenId: input.tokenId,
				eventTypes,
				actor: input.actor,
				...range,
				limit: input.limit,
				offset: input.offset,
			});
			events = page.events;
			total = page.total;
			dayCounts = page.days;
		} else {
			// Webhook audit rows store webhookId in targetNode (a separate namespace from node IDs).
			// Query node-scoped non-webhook rows by nodeIds, and separately include webhook rows
			// whose recorded nodeFilter lies in the requested in-branch node set.
			const allowedSet = new Set(nodeIds ?? []);
			const requestedTypes = eventTypes;
			const nonWebhookTypes = requestedTypes
				? requestedTypes.filter((t) => !WEBHOOK_AUDIT_TYPE_SET.has(t))
				: NON_WEBHOOK_AUDIT_TYPES.filter((t) => !KEY_AUDIT_EVENT_TYPES.has(t));
			const webhookTypes = requestedTypes
				? requestedTypes.filter((t) => WEBHOOK_AUDIT_TYPE_SET.has(t))
				: [...WEBHOOK_AUDIT_TYPES];

			// Collect matching in-branch webhook audit rows (when tokenId filter is absent, since webhooks have no targetToken)
			const scopedWebhookEvents: AuditEvent[] = [];
			if (webhookTypes.length > 0 && !input.tokenId) {
				let whOffset = 0;
				const whBatch = 500;
				while (true) {
					const whPage = await db.queryAuditEvents({
						eventTypes: webhookTypes,
						actor: input.actor,
						...range,
						limit: whBatch,
						offset: whOffset,
					});
					for (const ev of whPage.events) {
						const filter = webhookEventNodeFilter(ev);
						if (filter && allowedSet.has(filter)) {
							scopedWebhookEvents.push(ev);
						}
					}
					if (whOffset + whPage.events.length >= whPage.total || whPage.events.length === 0) {
						break;
					}
					whOffset += whPage.events.length;
				}
			}

			if (scopedWebhookEvents.length === 0) {
				if (nonWebhookTypes.length === 0) {
					events = [];
					total = 0;
					dayCounts = [];
				} else {
					const page = await db.queryAuditEvents({
						nodeIds,
						tokenId: input.tokenId,
						eventTypes: nonWebhookTypes,
						actor: input.actor,
						...range,
						limit: input.limit,
						offset: input.offset,
					});
					events = page.events;
					total = page.total;
					dayCounts = page.days;
				}
			} else {
				// Merge non-webhook events with in-branch webhook events in newest-first order
				const combined: AuditEvent[] = [...scopedWebhookEvents];
				const dayMap = new Map<string, AuditDayCount>();
				const bumpDay = (date: string, eventType: AuditEventType, count: number) => {
					const key = `${date}|${eventType}`;
					const existing = dayMap.get(key);
					if (existing) existing.count += count;
					else dayMap.set(key, { date, eventType, count });
				};
				for (const ev of scopedWebhookEvents) {
					bumpDay(ev.timestamp.slice(0, 10), ev.eventType, 1);
				}

				let nodeTotal = 0;
				if (nonWebhookTypes.length > 0) {
					// Fetch enough newest node events to cover offset + limit cleanly
					const needed = input.offset + input.limit;
					const nodePage = await db.queryAuditEvents({
						nodeIds,
						tokenId: input.tokenId,
						eventTypes: nonWebhookTypes,
						actor: input.actor,
						...range,
						limit: Math.max(needed, 1),
						offset: 0,
					});
					nodeTotal = nodePage.total;
					combined.push(...nodePage.events);
					for (const d of nodePage.days) {
						bumpDay(d.date, d.eventType, d.count);
					}
				}
				combined.sort((a, b) => b.timestamp.localeCompare(a.timestamp) || b.id.localeCompare(a.id));
				events = combined.slice(input.offset, input.offset + input.limit);
				total = nodeTotal + scopedWebhookEvents.length;
				dayCounts = [...dayMap.values()];
			}
		}

		const { days, byType } = groupDays(dayCounts);

		const end = input.offset + events.length;
		const scope = input.nodeId
			? ` on ${input.nodeId}${input.subtree ? ` and ${(nodeIds?.length ?? 1) - 1} descendant(s)` : ''}`
			: '';

		return success(
			{
				events: events.map((event) => toEntry(event, bound)),
				days,
				summary: {
					total,
					byType,
					...range,
					...(nodeIds ? { nodes: nodeIds } : {}),
				},
				page: {
					offset: input.offset,
					limit: input.limit,
					returned: events.length,
					nextOffset: end < total ? end : null,
				},
			},
			{
				reasoning: `${total} event(s)${scope} over ${days.length} day(s); showing ${events.length > 0 ? `${input.offset + 1}–${end}` : 'none'}`,
			},
		);
	},

	examples: [
		{
			description: 'The latest changes anywhere',
			input: {},
		},
		{
			description: 'Changes to the xbox subtree in the last 30 days',
			input: { nodeId: 'xbox', subtree: true, since: '30d' },
		},
		{
			description: 'Token changes and removals by one actor, second page',
			input: {
				eventTypes: ['token_updated', 'token_deleted'],
				actor: 'cli',
				limit: 50,
				offset: 50,
			},
		},
	],
});
