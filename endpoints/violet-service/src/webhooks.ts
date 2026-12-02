/**
 * Service-layer webhook delivery on token-tree writes (Phase C1b).
 *
 * Affected nodes are computed from the live token tree (descendants, plus
 * transitive include and copy dependents, matching `changes.impact`), never by
 * id-prefix matching. Each delivery attempt is recorded in `webhook_deliveries`
 * and protected by SSRF URL validation, no redirects, HMAC-SHA256 signing, a
 * per-request timeout and an overall dispatch deadline. Failures are recorded
 * and never fail the write itself.
 */

import {
	ALLOW_PRIVATE_ENV,
	DEV_LOOPBACK_HOSTS,
	SIGNATURE_HEADER,
	assertWebhookUrlSafe,
	sign,
} from '@lushly-dev/violet-afd';
import type {
	DeliveryUpdate,
	Node,
	Webhook,
	WebhookEvent,
	WebhookEventData,
	WebhookEventType,
} from '@lushly-dev/violet-core/types';
import type { Database } from '@lushly-dev/violet-core/worker';
import { isDevelopmentEnvironment } from './env.js';
import type { Bindings } from './types.js';

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_DISPATCH_DEADLINE_MS = 5_000;
const DEFAULT_CONCURRENCY = 5;

export interface AffectedGraph {
	affected: Set<string>;
	children: Map<string, Node[]>;
}

export interface DispatchChangeOptions {
	db: Database;
	eventType: WebhookEventType;
	nodeId: string;
	data: WebhookEventData;
	/**
	 * Pre-computed affected graph (used when a write removes nodes or edges,
	 * such as `node.delete`, so descendants/includers/copiers are captured
	 * while still live).
	 */
	affectedGraph?: AffectedGraph;
	env?: Bindings;
}

interface DeliveryAttemptResult {
	success: boolean;
	status: number | null;
	response?: string;
}

function collectSubtree(rootId: string, children: Map<string, Node[]>): Set<string> {
	const result = new Set<string>();
	const visit = (id: string) => {
		if (result.has(id)) return;
		result.add(id);
		for (const child of children.get(id) ?? []) {
			visit(child.id);
		}
	};
	visit(rootId);
	return result;
}

/**
 * Compute every live node that a change at `rootNodeId` can affect: the node
 * itself, its descendants, and (repeatedly) any live node that mixes in
 * (`includes`) or borrows (`copy`) from an affected node, along with its
 * descendants. Cycle-safe.
 */
export async function computeAffectedGraph(
	db: Database,
	rootNodeId: string,
): Promise<AffectedGraph> {
	const live = (await db.listNodes()).filter((node) => !node.deletedAt);

	const children = new Map<string, Node[]>();
	for (const node of live) {
		if (node.parentId) {
			const siblings = children.get(node.parentId);
			if (siblings) {
				siblings.push(node);
			} else {
				children.set(node.parentId, [node]);
			}
		}
	}

	const copySources = new Map<string, string[]>();
	for (const candidate of live) {
		const ops = await db.getOperations(candidate.id);
		const sources: string[] = [];
		for (const op of ops) {
			if (op.type === 'copy' && op.fromNode) {
				sources.push(op.fromNode);
			}
		}
		if (sources.length > 0) {
			copySources.set(candidate.id, sources);
		}
	}

	const affected = new Set<string>();
	const addTree = (id: string) => {
		if (affected.has(id)) return;
		affected.add(id);
		for (const child of children.get(id) ?? []) {
			addTree(child.id);
		}
	};

	addTree(rootNodeId);

	let grew = true;
	while (grew) {
		grew = false;
		for (const node of live) {
			if (affected.has(node.id)) continue;
			const reachesViaInclude = (node.includes ?? []).some((inc) => affected.has(inc));
			const reachesViaCopy = (copySources.get(node.id) ?? []).some((src) => affected.has(src));
			if (reachesViaInclude || reachesViaCopy) {
				addTree(node.id);
				grew = true;
			}
		}
	}

	return { affected, children };
}

/**
 * Fast check used before writes that need pre-write snapshots (`node.update`,
 * `node.delete`) so no extra reads run when no active webhook cares.
 */
export async function hasActiveWebhooksForEvent(
	db: Database,
	eventType: WebhookEventType,
): Promise<boolean> {
	const webhooks = await db.listWebhooks({ active: true });
	return webhooks.some((webhook) => webhook.events.includes(eventType));
}

function redactWebhookData(
	data: WebhookEvent['data'],
	visible: ReadonlySet<string>,
): WebhookEvent['data'] {
	if (!data || typeof data !== 'object') return data;
	const record = { ...(data as unknown as Record<string, unknown>) };

	// Redact cross-branch copy source references inside `data.value`
	if (record.value && typeof record.value === 'object' && !Array.isArray(record.value)) {
		const val = record.value as Record<string, unknown>;
		if (typeof val.fromNode === 'string' && !visible.has(val.fromNode)) {
			const { fromNode: _fn, fromTokenId: _ft, ...restVal } = val;
			record.value = { ...restVal, outsideScope: true };
		}
	}

	// Redact cross-branch `includes` and `replacedBy` inside `data.changes`
	if (record.changes && typeof record.changes === 'object' && !Array.isArray(record.changes)) {
		const changes = { ...(record.changes as Record<string, unknown>) };
		if (
			changes.includes &&
			typeof changes.includes === 'object' &&
			!Array.isArray(changes.includes)
		) {
			const inc = { ...(changes.includes as Record<string, unknown>) };
			if (Array.isArray(inc.old)) {
				inc.old = inc.old.filter((id) => typeof id === 'string' && visible.has(id));
			}
			if (Array.isArray(inc.new)) {
				inc.new = inc.new.filter((id) => typeof id === 'string' && visible.has(id));
			}
			changes.includes = inc;
		}
		if (
			changes.replacedBy &&
			typeof changes.replacedBy === 'object' &&
			!Array.isArray(changes.replacedBy)
		) {
			const rep = { ...(changes.replacedBy as Record<string, unknown>) };
			if (typeof rep.old === 'string' && !visible.has(rep.old)) {
				rep.old = null;
			}
			if (typeof rep.new === 'string' && !visible.has(rep.new)) {
				rep.new = null;
			}
			changes.replacedBy = rep;
		}
		record.changes = changes;
	}

	return record as unknown as WebhookEvent['data'];
}

async function scopedPayload(
	db: Database,
	webhook: Webhook,
	originNodeId: string,
	data: WebhookEvent['data'],
	affected: ReadonlySet<string>,
	children: Map<string, Node[]>,
): Promise<{ data: WebhookEvent['data']; affectedNodes: string[] }> {
	if (!webhook.nodeFilter) {
		return { data, affectedNodes: [...affected].sort() };
	}
	// Never expose sibling branch node IDs, token IDs, or payloads to a subtree-scoped webhook.
	const branch = collectSubtree(webhook.nodeFilter, children);
	const affectedNodes = [...affected].filter((id) => branch.has(id)).sort();
	const ancestors = await db.getAncestryChain(webhook.nodeFilter);
	const visible = new Set<string>([...branch, ...ancestors]);
	if (visible.has(originNodeId)) {
		return { data: redactWebhookData(data, visible), affectedNodes };
	}
	return {
		data: {
			nodeId: affectedNodes[0] ?? webhook.nodeFilter,
			sourceOutsideScope: true,
		} as unknown as WebhookEvent['data'],
		affectedNodes,
	};
}

/**
 * Dispatch an event to every active webhook whose subscribed events include
 * `eventType` and whose `nodeFilter` is unset or in the affected node set.
 */
export async function dispatchChangeWebhooks(options: DispatchChangeOptions): Promise<string[]> {
	const { db, eventType, nodeId, data, affectedGraph, env } = options;

	const subscribed = (await db.listWebhooks({ active: true })).filter((webhook) =>
		webhook.events.includes(eventType),
	);
	if (subscribed.length === 0) {
		return [];
	}

	const { affected, children } = affectedGraph ?? (await computeAffectedGraph(db, nodeId));
	const matching = subscribed.filter(
		(webhook) => !webhook.nodeFilter || affected.has(webhook.nodeFilter),
	);
	if (matching.length === 0) {
		return [];
	}

	const eventId = `evt_${crypto.randomUUID()}`;
	const timestamp = new Date().toISOString();
	const deadlineMs =
		typeof env?.WEBHOOK_DISPATCH_DEADLINE_MS === 'number' && env.WEBHOOK_DISPATCH_DEADLINE_MS > 0
			? env.WEBHOOK_DISPATCH_DEADLINE_MS
			: DEFAULT_DISPATCH_DEADLINE_MS;
	const deadlineAt = Date.now() + deadlineMs;

	return mapWithConcurrency(matching, DEFAULT_CONCURRENCY, async (webhook) => {
		const scoped = await scopedPayload(db, webhook, nodeId, data, affected, children);
		const event: WebhookEvent & { affectedNodes: string[] } = {
			id: eventId,
			type: eventType,
			timestamp,
			data: scoped.data,
			affectedNodes: scoped.affectedNodes,
		};
		return createAndDeliver(db, webhook, eventType, JSON.stringify(event), deadlineAt, env);
	});
}

/**
 * Best-effort wrapper for route handlers: webhook delivery failures are
 * recorded in `webhook_deliveries`, and unexpected errors are logged rather
 * than failing an already-committed API write.
 */
export async function safeDispatchChangeWebhooks(options: DispatchChangeOptions): Promise<void> {
	try {
		await dispatchChangeWebhooks(options);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.warn(`[violet-api] webhook dispatch failed for ${options.eventType}: ${message}`);
	}
}

async function createAndDeliver(
	db: Database,
	webhook: Webhook,
	eventType: WebhookEventType,
	payload: string,
	deadlineAt: number,
	env?: Bindings,
): Promise<string> {
	const deliveryId = `del_${crypto.randomUUID()}`;
	const createdAt = new Date().toISOString();

	await db.createDelivery({
		id: deliveryId,
		webhookId: webhook.id,
		eventType,
		payload,
		status: null,
		attempts: 0,
		createdAt,
	});

	const remainingMs = deadlineAt - Date.now();
	if (remainingMs <= 0) {
		await db.updateDelivery(deliveryId, {
			status: null,
			response: 'Dispatch deadline exceeded',
			attempts: 0,
			nextRetryAt: null,
		});
		return deliveryId;
	}

	const result = await sendWebhook(deliveryId, webhook, payload, eventType, remainingMs, env);
	// No scheduled retry sweep runs in violet-service yet, so failed rows leave
	// nextRetryAt null rather than promising an unscheduled retry.
	const update: DeliveryUpdate = {
		status: result.status,
		response: result.success ? null : (result.response ?? null),
		attempts: 1,
		nextRetryAt: null,
		...(result.success ? { deliveredAt: new Date().toISOString() } : {}),
	};

	await db.updateDelivery(deliveryId, update);
	return deliveryId;
}

function allowsPrivateTargets(env?: Bindings): boolean {
	return env?.WEBHOOK_ALLOW_PRIVATE ?? process.env[ALLOW_PRIVATE_ENV] === '1';
}

async function sendWebhook(
	deliveryId: string,
	webhook: Webhook,
	payload: string,
	eventType: WebhookEventType,
	remainingMs: number,
	env?: Bindings,
): Promise<DeliveryAttemptResult> {
	const configuredTimeout =
		typeof env?.WEBHOOK_TIMEOUT_MS === 'number' && env.WEBHOOK_TIMEOUT_MS > 0
			? env.WEBHOOK_TIMEOUT_MS
			: DEFAULT_TIMEOUT_MS;
	const timeoutMs = Math.max(1, Math.min(configuredTimeout, remainingMs));
	const fetchImpl = env?.WEBHOOK_FETCH ?? globalThis.fetch;

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	timer.unref?.();

	try {
		const policy = await assertWebhookUrlSafe(webhook.url, {
			allowPrivate: env?.WEBHOOK_ALLOW_PRIVATE,
			lookup: env?.WEBHOOK_LOOKUP,
		});
		if (!policy.ok) {
			return {
				success: false,
				status: null,
				response: `Blocked: ${policy.reason}`,
			};
		}

		// `assertWebhookUrlSafe` permits DEV_LOOPBACK_HOSTS (and http:// on them)
		// for local CLI/dev workflows. In hosted (non-development) environments,
		// refuse loopback hosts and plain HTTP unless private targets are opted in.
		const allowLoopback = allowsPrivateTargets(env) || isDevelopmentEnvironment(env);
		const hostname = policy.url.hostname.toLowerCase();
		if (
			!allowLoopback &&
			(policy.url.protocol !== 'https:' || DEV_LOOPBACK_HOSTS.includes(hostname))
		) {
			return {
				success: false,
				status: null,
				response: 'Blocked: Webhook URL must use HTTPS on a public host in hosted environments',
			};
		}

		const headers: Record<string, string> = {
			'Content-Type': 'application/json',
			[SIGNATURE_HEADER]: sign({ secret: webhook.secret, payload }),
			'X-Violet-Event': eventType,
			'X-Violet-Delivery': deliveryId,
		};

		const response = await fetchImpl(webhook.url, {
			method: 'POST',
			headers,
			body: payload,
			signal: controller.signal,
			redirect: 'manual',
		});

		try {
			await response.body?.cancel();
		} catch {
			// Discard target response body without reading or storing it
		}

		if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
			return {
				success: false,
				status: response.status || null,
				response: `Redirect not followed${response.status ? ` (HTTP ${response.status})` : ''}`,
			};
		}

		const success = response.status >= 200 && response.status < 300;
		return {
			success,
			status: response.status,
			response: success ? undefined : `HTTP ${response.status}`,
		};
	} catch (error) {
		return {
			success: false,
			status: null,
			response: describeFetchError(error),
		};
	} finally {
		clearTimeout(timer);
	}
}

async function mapWithConcurrency<T, R>(
	items: readonly T[],
	limit: number,
	fn: (item: T) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;

	const worker = async (): Promise<void> => {
		while (next < items.length) {
			const index = next++;
			results[index] = await fn(items[index] as T);
		}
	};

	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return results;
}

function describeFetchError(error: unknown): string {
	if (error instanceof Error) {
		if (error.name === 'AbortError' || error.name === 'TimeoutError') {
			return 'Request timed out';
		}
		const code = (error as { cause?: { code?: unknown } }).cause?.code;
		if (typeof code === 'string' && /^[A-Z0-9_]{3,40}$/.test(code)) {
			return `Network error (${code})`;
		}
	}
	return 'Network error';
}
