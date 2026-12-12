/**
 * Service-layer webhook delivery on token-tree writes (Phase C1b, #3816).
 *
 * One hook serves every write path. `journalTreeChanges` wraps the request's store and keeps each
 * audit record a write commits: every command that changes the tree records one, whether a REST
 * route, the command route or another command's handler (`violet-import-tree` calls `violet-node-create` and
 * `violet-import-json` directly) ran it. After the route answers, `deliverTreeChanges` turns those records
 * into events (`changeFromAuditEvent`) and delivers them, in the request, before the response is
 * sent (`middleware/webhook-delivery.ts`).
 *
 * Affected nodes are computed from the live token tree (descendants, plus transitive include and
 * copy dependents, matching `violet-change-impact`), never by id-prefix matching. Each delivery attempt
 * is recorded in `webhook_deliveries` and protected by SSRF URL validation, no redirects,
 * HMAC-SHA256 signing, a per-request timeout and an overall dispatch deadline. Failures are
 * recorded and never fail the write itself.
 */

import { UNRESOLVED_REFERENCE, withholdsRecordedOldValue } from '@lushly-dev/violet-core/analysis';
import type {
	AuditEvent,
	DeliveryUpdate,
	Node,
	Webhook,
	WebhookEvent,
	WebhookEventData,
	WebhookEventType,
} from '@lushly-dev/violet-core/types';
import {
	ALLOW_PRIVATE_ENV,
	DEV_LOOPBACK_HOSTS,
	SIGNATURE_HEADER,
	assertWebhookUrlSafe,
	describeWebhookError,
	postPinnedWebhook,
	sign,
} from '@lushly-dev/violet-core/webhooks';
import { type Database, resolveTokens } from '@lushly-dev/violet-core/worker';
import { isDevelopmentEnvironment } from './env.js';
import type { Bindings } from './types.js';

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_DISPATCH_DEADLINE_MS = 5_000;
const DEFAULT_CONCURRENCY = 5;

interface DeliveryAttemptResult {
	success: boolean;
	status: number | null;
	response?: string;
}

/** The live tree, read once per request and shared by every change the request made. */
export interface TreeIndex {
	live: Node[];
	children: Map<string, Node[]>;
	/** Node id to the tokens it copies from other nodes */
	copySources: Map<string, CopyEdge[]>;
}

/** One `copy` operation: `tokenId` on `fromNode` lands on the copying node as `asTokenId`. */
export interface CopyEdge {
	fromNode: string;
	tokenId: string;
	asTokenId: string;
}

/** One change a write applied, in the shape a webhook receives it. */
export interface TreeChange {
	eventType: WebhookEventType;
	/** The node the change was made on: the root of what it affects */
	nodeId: string;
	/** The token a token event changed; a copy edge carries the change on for this token alone */
	tokenId?: string;
	data: WebhookEventData;
	/**
	 * `violet-token-remove` took away this operation of the node's own. Once the write has applied, the
	 * change is a `token.removed` when the node no longer has the token, and otherwise a
	 * `token.updated`: the token is back to what the node has without the operation.
	 */
	removedOperation?: { type: string; oldValue: unknown };
	/**
	 * A `token.updated` record's metadata: where its `oldValue` was written, so a webhook scoped to a
	 * subtree is not sent a reference another branch wrote (#3929; `withholdsRecordedOldValue`)
	 */
	oldValueRecord?: unknown;
}

/** A webhook event as the service sends it. */
export type DeliveredEvent = WebhookEvent & {
	/** The nodes the change reaches, limited to the webhook's own subtree when it has a filter */
	affectedNodes: string[];
	/** Every change of this type one write made that reaches the webhook, when there is more than one */
	changes?: WebhookEventData[];
};

/** Read the live tree: its parent edges and each node's copy sources. */
export async function indexTree(db: Database): Promise<TreeIndex> {
	const live = (await db.listNodes()).filter((node) => !node.deletedAt);

	const children = new Map<string, Node[]>();
	for (const node of live) {
		if (!node.parentId) continue;
		const siblings = children.get(node.parentId);
		if (siblings) siblings.push(node);
		else children.set(node.parentId, [node]);
	}

	const copySources = new Map<string, CopyEdge[]>();
	for (const candidate of live) {
		const sources = (await db.getOperations(candidate.id)).flatMap((op) =>
			op.type === 'copy' && op.fromNode
				? [{ fromNode: op.fromNode, tokenId: op.tokenId, asTokenId: op.asTokenId ?? op.tokenId }]
				: [],
		);
		if (sources.length > 0) copySources.set(candidate.id, sources);
	}

	return { live, children, copySources };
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

/** How far a change travels: which token it changed, and whether `copy` edges carry it. */
export interface Reach {
	/** A token event's token. Set, a copy edge carries the change only when it copies that token */
	tokenId?: string;
	/** Whether a node-level change follows copy edges (a removal does: the copier loses its source) */
	followCopies?: boolean;
}

/**
 * Every live node that a change at `rootNodeId` can affect: the node itself, its descendants, and
 * (repeatedly) any live node that mixes in (`includes`) an affected node, along with its
 * descendants. A token change also reaches a node that copies that token from an affected node
 * (under the id it copies it as), and never one that copies only other tokens, so a webhook is not
 * told another branch's token values because its node borrows one of them. Cycle-safe.
 */
export function affectedFrom(index: TreeIndex, rootNodeId: string, reach: Reach = {}): Set<string> {
	if (reach.tokenId === undefined) return nodeReach(index, rootNodeId, reach.followCopies ?? false);

	// Node id to the tokens the change reaches there
	const reached = new Map<string, Set<string>>();
	const add = (nodeId: string, tokenId: string): boolean => {
		let tokens = reached.get(nodeId);
		if (!tokens) {
			tokens = new Set();
			reached.set(nodeId, tokens);
		}
		if (tokens.has(tokenId)) return false;
		tokens.add(tokenId);
		for (const child of index.children.get(nodeId) ?? []) add(child.id, tokenId);
		return true;
	};

	// The tokens `node` takes from affected nodes: all an included node has, and each copied one
	const takes = (node: Node): string[] => [
		...(node.includes ?? []).flatMap((included) => [...(reached.get(included) ?? [])]),
		...(index.copySources.get(node.id) ?? []).flatMap((edge) =>
			reached.get(edge.fromNode)?.has(edge.tokenId) ? [edge.asTokenId] : [],
		),
	];

	add(rootNodeId, reach.tokenId);
	let grew = true;
	while (grew) {
		grew = false;
		for (const node of index.live) {
			for (const tokenId of takes(node)) {
				if (add(node.id, tokenId)) grew = true;
			}
		}
	}
	return new Set(reached.keys());
}

function nodeReach(index: TreeIndex, rootNodeId: string, followCopies: boolean): Set<string> {
	const affected = new Set<string>();
	const addTree = (id: string) => {
		if (affected.has(id)) return;
		affected.add(id);
		for (const child of index.children.get(id) ?? []) addTree(child.id);
	};

	addTree(rootNodeId);
	let grew = true;
	while (grew) {
		grew = false;
		for (const node of index.live) {
			if (affected.has(node.id)) continue;
			const viaInclude = (node.includes ?? []).some((inc) => affected.has(inc));
			const viaCopy =
				followCopies &&
				(index.copySources.get(node.id) ?? []).some((edge) => affected.has(edge.fromNode));
			if (viaInclude || viaCopy) {
				addTree(node.id);
				grew = true;
			}
		}
	}
	return affected;
}

function parseJson(value: string | null): unknown {
	if (value === null) return undefined;
	try {
		return JSON.parse(value);
	} catch {
		return value;
	}
}

function asRecord(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/** The change `violet-token-remove` made, as a removal of the token or as a return to its other value. */
function removedOperationChange(
	nodeId: string,
	tokenId: string,
	removedOperation: NonNullable<TreeChange['removedOperation']>,
	stillHasToken: boolean,
): TreeChange {
	if (!stillHasToken) {
		return {
			eventType: 'token.removed',
			nodeId,
			tokenId,
			removedOperation,
			data: { nodeId, tokenId },
		};
	}
	return {
		eventType: 'token.updated',
		nodeId,
		tokenId,
		removedOperation,
		data: {
			nodeId,
			tokenId,
			oldValue: removedOperation.oldValue,
			newValue: { removed: removedOperation.type },
		},
	};
}

/**
 * The webhook event an audit record stands for, or undefined for a record that does not change the
 * token tree. The switch is exhaustive over `AuditEventType`, so a new record type fails the type
 * check until it is mapped here or named as not a tree change.
 */
export function changeFromAuditEvent(event: AuditEvent): TreeChange | undefined {
	const nodeId = event.targetNode;
	const tokenId = event.targetToken ?? '';
	switch (event.eventType) {
		case 'node_created': {
			const node = asRecord(parseJson(event.newValue));
			return {
				eventType: 'node.created',
				nodeId,
				data: {
					node: {
						id: nodeId,
						name: String(node.name ?? nodeId),
						...(typeof node.parentId === 'string' ? { parentId: node.parentId } : {}),
						type: String(node.type ?? ''),
					},
				},
			};
		}
		case 'node_updated': {
			const before = asRecord(parseJson(event.oldValue));
			const after = asRecord(parseJson(event.newValue));
			const changedFields = asRecord(parseJson(event.metadata)).changedFields;
			const fields = Array.isArray(changedFields) ? changedFields.map(String) : [];
			const changes: Record<string, { old: unknown; new: unknown }> = {};
			for (const field of fields) {
				changes[field] = { old: before[field], new: after[field] };
			}
			return { eventType: 'node.updated', nodeId, data: { nodeId, changes } };
		}
		case 'node_deleted':
			return { eventType: 'node.deleted', nodeId, data: { nodeId } };
		case 'token_created': {
			// token.add and import.json record `{ value, metadata }`; token.copy records the copy itself
			const recorded = asRecord(parseJson(event.newValue));
			const value = recorded.copy === true ? recorded : recorded.value;
			return { eventType: 'token.added', nodeId, tokenId, data: { nodeId, tokenId, value } };
		}
		case 'token_updated':
			// token.override and import.json record the new value; token.reset records `{ reset, toAncestor }`
			return {
				eventType: 'token.updated',
				nodeId,
				tokenId,
				data: {
					nodeId,
					tokenId,
					oldValue: parseJson(event.oldValue),
					newValue: parseJson(event.newValue),
				},
				oldValueRecord: parseJson(event.metadata) ?? {},
			};
		case 'token_deleted':
			return { eventType: 'token.removed', nodeId, tokenId, data: { nodeId, tokenId } };
		case 'operation_removed': {
			// token.remove: whether the node still has the token is settled once the write has applied
			// (`settleRemovedOperations`); until then an add reads as taking the token away and any
			// other operation as returning it to what the node has without it
			const type = String(asRecord(parseJson(event.metadata)).operationType ?? 'operation');
			return removedOperationChange(
				nodeId,
				tokenId,
				{ type, oldValue: parseJson(event.oldValue) },
				type !== 'add',
			);
		}
		// Not a change to the token tree: rules, webhooks, specimen role maps and API keys have no webhook event type.
		// No command records `operation_added` (token.add records `token_created`).
		case 'operation_added':
		case 'constraint_set':
		case 'constraint_removed':
		case 'webhook_registered':
		case 'webhook_updated':
		case 'webhook_deleted':
		case 'specimen_map_updated':
		case 'api_key_created':
		case 'api_key_revoked':
		case 'proposal_created':
		case 'proposal_applied':
		case 'proposal_declined':
		case 'proposal_stale':
			return undefined;
		default: {
			const unmapped: never = event.eventType;
			return unmapped;
		}
	}
}

/** What one request's writes recorded, for `deliverTreeChanges`. */
export interface ChangeJournal {
	/** The store to run the request's commands on: the request's store, recording what commits */
	db: Database;
	/** The changes the request's writes applied, in order */
	changes(): TreeChange[];
	/** The tree as it stood before the request's first node removal, when a webhook wanted one */
	beforeRemoval(): Promise<TreeIndex | undefined>;
}

async function hasSubscriber(db: Database, eventType: WebhookEventType): Promise<boolean> {
	const webhooks = await db.listWebhooks({ active: true });
	return webhooks.some((webhook) => webhook.events.includes(eventType));
}

/**
 * Wrap `db` so every audit record a write commits is kept as a change. A record written inside a
 * transaction is kept only once the transaction commits, so a write that rolls back delivers
 * nothing. Before the first node removal (a soft delete sets `deletedAt`), the live tree is read
 * once, so `node.deleted` reaches the webhooks under the removed nodes while they are still live.
 *
 * Open transactions are kept as one stack per request, so the transactions of one request must not
 * overlap: every command runs its writes one after another today. A command that ran two at once
 * (`Promise.all`) would need the stack held per async context instead.
 */
export function journalTreeChanges(db: Database): ChangeJournal {
	const committed: TreeChange[] = [];
	const open: TreeChange[][] = [];
	let removalSnapshot: Promise<TreeIndex | undefined> | undefined;

	const snapshotBeforeRemoval = (): Promise<TreeIndex | undefined> => {
		removalSnapshot ??= (async () =>
			(await hasSubscriber(db, 'node.deleted')) ? indexTree(db) : undefined)().catch(
			() => undefined,
		);
		return removalSnapshot;
	};

	const keep = (change: TreeChange) => {
		(open.at(-1) ?? committed).push(change);
	};

	const journaled = new Proxy(db, {
		get(target, prop) {
			switch (prop) {
				case 'addAuditEvent':
					return async (event: AuditEvent) => {
						await target.addAuditEvent(event);
						const change = changeFromAuditEvent(event);
						if (change) keep(change);
					};
				case 'transaction':
					return async <T>(fn: () => Promise<T>, options?: { lockTree?: boolean }): Promise<T> => {
						open.push([]);
						let kept: TreeChange[] | undefined;
						try {
							const result = await target.transaction(fn, options);
							kept = open.pop();
							return result;
						} finally {
							if (kept) {
								(open.at(-1) ?? committed).push(...kept);
							} else {
								// Rolled back: what it recorded never applied
								open.pop();
							}
						}
					};
				case 'updateNode':
					return async (id: string, updates: Partial<Node>) => {
						if (updates.deletedAt) await snapshotBeforeRemoval();
						return target.updateNode(id, updates);
					};
				case 'deleteNode':
					return async (id: string) => {
						await snapshotBeforeRemoval();
						return target.deleteNode(id);
					};
				default: {
					const value = Reflect.get(target, prop, target);
					return typeof value === 'function' ? value.bind(target) : value;
				}
			}
		},
	});

	return {
		db: journaled,
		changes: () => [...committed],
		beforeRemoval: () => removalSnapshot ?? Promise.resolve(undefined),
	};
}

export interface DeliverChangesOptions {
	/** The request's own store, not the journal: delivery rows are not tree changes */
	db: Database;
	changes: readonly TreeChange[];
	/** The tree before the first removal (`ChangeJournal.beforeRemoval`) */
	beforeRemoval?: TreeIndex;
	env?: Bindings;
}

/**
 * Deliver what one request's writes changed. Each active webhook that subscribes to a change's
 * event type and whose `nodeFilter` is unset or among the nodes the change affects receives one
 * event per event type: a write that changes many nodes or tokens at once (`violet-import-tree`,
 * `violet-import-json`) sends a webhook one event, not one per token. That event's `data` is the first
 * such change that reaches the webhook, `changes` lists all of them when there is more than one,
 * and `affectedNodes` is every node they reach, limited to the webhook's own subtree. Each event
 * has its own id, since what one webhook is sent differs from what another is.
 *
 * A webhook with a `nodeFilter` sees its node's subtree and ancestors, as a key bound to that node
 * does (Phase B2). A change made on a node it cannot see, which reaches it through an include or a
 * copy, is sent as `{ nodeId, sourceOutsideScope: true }` with `nodeId` one of its own nodes; a
 * change it can see has the ids of nodes outside that view taken out (`redactWebhookData`).
 *
 * `WEBHOOK_DISPATCH_DEADLINE_MS` runs from the start, so reading the tree counts against it too.
 */
export async function deliverTreeChanges(options: DeliverChangesOptions): Promise<string[]> {
	const { db, beforeRemoval, env } = options;
	const deadlineMs =
		typeof env?.WEBHOOK_DISPATCH_DEADLINE_MS === 'number' && env.WEBHOOK_DISPATCH_DEADLINE_MS > 0
			? env.WEBHOOK_DISPATCH_DEADLINE_MS
			: DEFAULT_DISPATCH_DEADLINE_MS;
	const deadlineAt = Date.now() + deadlineMs;
	if (options.changes.length === 0) return [];

	const subscribed = await db.listWebhooks({ active: true });
	const wanted = (type: WebhookEventType) =>
		subscribed.some((webhook) => webhook.events.includes(type));
	const settles = wanted('token.removed') || wanted('token.updated');
	if (
		!options.changes.some(
			(change) => wanted(change.eventType) || (settles && change.removedOperation),
		)
	) {
		return [];
	}

	const changes = settles
		? await settleRemovedOperations(db, options.changes)
		: [...options.changes];
	const types = [...new Set(changes.map((change) => change.eventType))].filter(wanted);
	if (types.length === 0) return [];

	const reach = await reachOfChanges(db, changes, beforeRemoval);
	const timestamp = new Date().toISOString();
	const deliveries = subscribed.flatMap((webhook) =>
		// Event types in the order the write first applied them
		types.flatMap((type) => {
			const event = eventFor(webhook, type, changes, reach);
			if (!event) return [];
			const payload: DeliveredEvent = {
				id: `evt_${crypto.randomUUID()}`,
				type,
				timestamp,
				...event,
			};
			return [{ webhook, type, payload: JSON.stringify(payload) }];
		}),
	);
	if (deliveries.length === 0) return [];

	return mapWithConcurrency(deliveries, DEFAULT_CONCURRENCY, ({ webhook, type, payload }) =>
		createAndDeliver(db, webhook, type, payload, deadlineAt, env),
	);
}

/**
 * A `violet-token-remove` is a `token.removed` when the node no longer has the token (an add, or a copy
 * under a new id, that nothing else stands in for) and a `token.updated` when it still has it (an
 * override, or an add that an ancestor or an included node also supplies).
 */
async function settleRemovedOperations(
	db: Database,
	changes: readonly TreeChange[],
): Promise<TreeChange[]> {
	const resolved = new Map<string, Promise<Set<string> | undefined>>();
	const tokensAt = (nodeId: string) => {
		let tokens = resolved.get(nodeId);
		if (!tokens) {
			tokens = resolveTokens(db, nodeId).then(
				(resolution) => new Set(resolution.tokens.map((token) => token.id)),
				// A node that no longer resolves is left as recorded
				() => undefined,
			);
			resolved.set(nodeId, tokens);
		}
		return tokens;
	};

	const settled: TreeChange[] = [];
	for (const change of changes) {
		const { tokenId, removedOperation } = change;
		const tokens =
			removedOperation && tokenId !== undefined ? await tokensAt(change.nodeId) : undefined;
		settled.push(
			removedOperation && tokenId !== undefined && tokens
				? removedOperationChange(change.nodeId, tokenId, removedOperation, tokens.has(tokenId))
				: change,
		);
	}
	return settled;
}

type ReachMap = Map<TreeChange, { affected: Set<string>; index: TreeIndex }>;

/** How far a change of this type travels (see `affectedFrom`). */
function reachOf(change: TreeChange): Reach {
	if (change.tokenId !== undefined) return { tokenId: change.tokenId };
	// A removed node is gone for whoever copied from it, and a node that changes what it inherits or
	// includes changes the values its copiers read; a node's other fields change no token
	if (change.eventType === 'node.deleted') return { followCopies: true };
	if (change.eventType !== 'node.updated') return { followCopies: false };
	const changed = Object.keys(asRecord(asRecord(change.data).changes));
	return { followCopies: changed.some((field) => TREE_FIELDS.has(field)) };
}

/** The node fields that change which tokens a node resolves */
const TREE_FIELDS = new Set(['parentId', 'includes', 'includePolicy']);

/**
 * What each change reaches. The live tree is read once for the whole request, and each walk runs
 * once per node and token however many changes share them; a removal is read against the tree as
 * it stood before the first removal, when the journal kept one.
 */
async function reachOfChanges(
	db: Database,
	changes: readonly TreeChange[],
	beforeRemoval: TreeIndex | undefined,
): Promise<ReachMap> {
	let after: TreeIndex | undefined;
	const walks = new Map<TreeIndex, Map<string, Set<string>>>();
	const reach: ReachMap = new Map();
	for (const change of changes) {
		let index = change.eventType === 'node.deleted' ? beforeRemoval : undefined;
		if (!index) {
			after = after ?? (await indexTree(db));
			index = after;
		}
		const how = reachOf(change);
		const key = JSON.stringify([change.nodeId, how.tokenId ?? null, how.followCopies ?? false]);
		let byKey = walks.get(index);
		if (!byKey) {
			byKey = new Map();
			walks.set(index, byKey);
		}
		let affected = byKey.get(key);
		if (!affected) {
			affected = affectedFrom(index, change.nodeId, how);
			byKey.set(key, affected);
		}
		reach.set(change, { affected, index });
	}
	return reach;
}

/** The event of one type a webhook receives for these changes, or undefined when none reach it. */
function eventFor(
	webhook: Webhook,
	type: WebhookEventType,
	changes: readonly TreeChange[],
	reach: ReachMap,
): Pick<DeliveredEvent, 'data' | 'affectedNodes' | 'changes'> | undefined {
	if (!webhook.events.includes(type)) return undefined;
	const filter = webhook.nodeFilter;
	const matched = changes.filter(
		(change) =>
			change.eventType === type && (!filter || (reach.get(change)?.affected.has(filter) ?? false)),
	);
	const first = matched[0];
	if (!first) return undefined;

	// What the webhook may see, read once per tree index: its node's subtree and, as a key bound to
	// that node does, its ancestors
	const views = new Map<TreeIndex, { branch: Set<string>; visible: Set<string> }>();
	const viewOf = (index: TreeIndex) => {
		let view = views.get(index);
		if (!view && filter) {
			const branch = collectSubtree(filter, index.children);
			view = { branch, visible: new Set([...branch, ...ancestorsOf(filter, index)]) };
			views.set(index, view);
		}
		return view;
	};

	const affectedNodes = new Set<string>();
	for (const change of matched) {
		const reached = reach.get(change);
		if (!reached) continue;
		const branch = viewOf(reached.index)?.branch;
		for (const id of reached.affected) {
			// Never expose sibling branch node IDs to a webhook scoped to a subtree
			if (!branch || branch.has(id)) affectedNodes.add(id);
		}
	}
	const sorted = [...affectedNodes].sort();

	// A change made where the webhook cannot see says only that something it reads from changed
	const dataFor = (change: TreeChange): WebhookEventData => {
		const reached = reach.get(change);
		const visible = reached ? viewOf(reached.index)?.visible : undefined;
		if (!filter || !visible) return change.data;
		if (visible.has(change.nodeId)) {
			const data = redactWebhookData(change.data, visible);
			const oldValue = (data as { oldValue?: unknown }).oldValue;
			if (
				change.oldValueRecord !== undefined &&
				withholdsRecordedOldValue(change.oldValueRecord, oldValue, (id) => visible.has(id))
			) {
				return { ...data, oldValue: UNRESOLVED_REFERENCE } as WebhookEventData;
			}
			return data;
		}
		// One of the webhook's own nodes. A change matches only when it reaches the webhook's node, and
		// reach takes in a node's whole subtree, so every matched change reaches all of `sorted`
		return {
			nodeId: sorted[0] ?? filter,
			sourceOutsideScope: true,
		} as unknown as WebhookEventData;
	};

	return {
		data: dataFor(first),
		affectedNodes: sorted,
		...(matched.length > 1 ? { changes: matched.map(dataFor) } : {}),
	};
}

/** The ids above `nodeId` in the tree, nearest first. */
function ancestorsOf(nodeId: string, index: TreeIndex): string[] {
	const parents = new Map(index.live.map((node) => [node.id, node.parentId ?? null]));
	const ancestors: string[] = [];
	const seen = new Set<string>([nodeId]);
	for (let at = parents.get(nodeId); at && !seen.has(at); at = parents.get(at)) {
		seen.add(at);
		ancestors.push(at);
	}
	return ancestors;
}

/** `data` with the ids of nodes outside `visible` taken out: a copy's source, `includes` and `replacedBy` (Phase B2). */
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

		const { status, redirected } = await postPinnedWebhook({
			url: policy.url,
			addresses: policy.addresses,
			allowPrivate: allowsPrivateTargets(env),
			headers,
			body: payload,
			signal: controller.signal,
			transport: env?.WEBHOOK_TRANSPORT,
		});

		if (redirected) {
			return {
				success: false,
				status: status || null,
				response: `Redirect not followed${status ? ` (HTTP ${status})` : ''}`,
			};
		}

		const success = status >= 200 && status < 300;
		return {
			success,
			status,
			response: success ? undefined : `HTTP ${status}`,
		};
	} catch (error) {
		return {
			success: false,
			status: null,
			response: describeWebhookError(error),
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
