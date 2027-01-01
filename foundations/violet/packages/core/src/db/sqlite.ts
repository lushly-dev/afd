import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';
import type Database from 'better-sqlite3';
import type { Database as IDatabase, TransactionOptions } from '../storage.js';
import type { Constraint } from '../types/constraint.js';
import type { Node } from '../types/node.js';
import type {
	AuditDayCount,
	AuditEvent,
	AuditEventFilter,
	AuditEventPage,
	AuditEventQuery,
	NewOperationRecord,
	OperationRecord,
} from '../types/operation.js';
import type {
	Proposal,
	ProposalListPage,
	ProposalListQuery,
	ProposalUpdate,
} from '../types/proposal.js';
import type { CheckSnapshot, CheckSnapshotQuery } from '../types/snapshot.js';
import type { SpecimenMapRecord } from '../types/specimen.js';
import type {
	DeliveryFilter,
	DeliveryUpdate,
	Webhook,
	WebhookDelivery,
	WebhookFilter,
	WebhookUpdate,
} from '../types/webhook.js';
import {
	createSqliteProposal,
	getSqliteProposal,
	listSqliteProposals,
	updateSqliteProposal,
} from './sqlite-proposals.js';

/**
 * Load better-sqlite3 on first use, so in-memory and file-driven workflows
 * (e.g. `violet --from ./tokens export ...` in CI) never need the native module.
 */
function loadBetterSqlite3(): typeof Database {
	try {
		return createRequire(import.meta.url)('better-sqlite3');
	} catch (err) {
		throw new Error(
			`SQLite storage needs the optional 'better-sqlite3' package, which failed to load (${
				err instanceof Error ? err.message : String(err)
			}). Install it, or use --memory / --from for a database-free run.`,
		);
	}
}

interface TxFrame {
	active: boolean;
	root: TxFrame;
	childQueue: Promise<void>;
	childPending: number;
}

const GUARDED_DB_METHODS: ReadonlyArray<Exclude<keyof IDatabase, 'transaction'>> = [
	'getNode',
	'createNode',
	'updateNode',
	'deleteNode',
	'listNodes',
	'getAncestryChain',
	'getDescendants',
	'getOperations',
	'addOperation',
	'appendOperation',
	'removeOperation',
	'addAuditEvent',
	'getAuditEvents',
	'queryAuditEvents',
	'addCheckSnapshot',
	'listCheckSnapshots',
	'getSpecimenMap',
	'setSpecimenMap',
	'getConstraints',
	'setConstraints',
	'addConstraint',
	'removeConstraint',
	'createWebhook',
	'getWebhook',
	'updateWebhook',
	'deleteWebhook',
	'listWebhooks',
	'createDelivery',
	'getDelivery',
	'updateDelivery',
	'listDeliveries',
	'getPendingDeliveries',
	'createProposal',
	'getProposal',
	'updateProposal',
	'listProposals',
];

/**
 * SQLite database implementation
 *
 * Production-ready storage using better-sqlite3.
 */
export class SQLiteDatabase implements IDatabase {
	private db: Database.Database;
	private readonly txContext = new AsyncLocalStorage<TxFrame>();
	private txQueue: Promise<void> = Promise.resolve();
	private txPending = 0;
	private activeTopTx: TxFrame | null = null;
	private activeFrame: TxFrame | null = null;
	private savepointSeq = 0;

	constructor(filename = ':memory:') {
		this.db = new (loadBetterSqlite3())(filename);
		this.db.pragma('journal_mode = WAL');
		this.initSchema();
		this.guardConnectionMethods();
	}

	/**
	 * Ensure ordinary database methods wait for connection ownership when a
	 * transaction is active in another async context, preventing unrelated writes
	 * from being folded into (or rolled back with) another caller's transaction.
	 */
	private guardConnectionMethods(): void {
		const self = this as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
		for (const name of GUARDED_DB_METHODS) {
			const original = self[name].bind(this);
			self[name] = (...args: unknown[]) => this.withConnection(() => original(...args));
		}
	}

	private async withConnection<T>(op: () => Promise<T>): Promise<T> {
		const frame = this.txContext.getStore();
		if (frame?.active && frame === this.activeFrame) {
			return op();
		}
		if (frame?.active && frame.root === this.activeTopTx) {
			const prior = frame.childQueue;
			let release!: () => void;
			frame.childPending++;
			frame.childQueue = new Promise<void>((resolve) => {
				release = resolve;
			});
			await prior;
			try {
				if (!frame.active || frame.root !== this.activeTopTx || !this.db.inTransaction) {
					throw new Error('Transaction has already ended');
				}
				return await op();
			} finally {
				frame.childPending--;
				release();
			}
		}
		if (this.activeTopTx === null && this.txPending === 0) {
			return op();
		}
		const prior = this.txQueue;
		let release!: () => void;
		this.txPending++;
		this.txQueue = new Promise<void>((resolve) => {
			release = resolve;
		});
		await prior;
		try {
			return await op();
		} finally {
			this.txPending--;
			release();
		}
	}

	private initSchema(): void {
		this.db.exec(`
			-- Nodes table
			CREATE TABLE IF NOT EXISTS nodes (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				parent_id TEXT,
				type TEXT NOT NULL DEFAULT 'custom',
				description TEXT,
				owner TEXT,
				status TEXT NOT NULL DEFAULT 'active',
				-- Deprecation plan (#117)
				sunset_at TEXT,
				replaced_by TEXT,
				includes TEXT NOT NULL DEFAULT '[]',
				include_policy TEXT NOT NULL DEFAULT 'merge',
				tags TEXT NOT NULL DEFAULT '[]',
				protected INTEGER NOT NULL DEFAULT 0,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				deleted_at TEXT,
				FOREIGN KEY (parent_id) REFERENCES nodes(id)
			);

			-- Operations table (append-only)
			CREATE TABLE IF NOT EXISTS operations (
				id TEXT PRIMARY KEY,
				node_id TEXT NOT NULL,
				sequence INTEGER NOT NULL,
				type TEXT NOT NULL,
				token_id TEXT NOT NULL,
				value TEXT,
				metadata TEXT,
				from_node TEXT,
				as_token_id TEXT,
				to_ancestor TEXT,
				reason TEXT,
				author TEXT,
				created_at TEXT NOT NULL,
				FOREIGN KEY (node_id) REFERENCES nodes(id)
			);

			-- Audit events table (immutable)
			CREATE TABLE IF NOT EXISTS audit_events (
				id TEXT PRIMARY KEY,
				timestamp TEXT NOT NULL,
				event_type TEXT NOT NULL,
				actor TEXT NOT NULL,
				target_node TEXT NOT NULL,
				target_token TEXT,
				old_value TEXT,
				new_value TEXT,
				metadata TEXT,
				-- Write order, which breaks timestamp ties (#89)
				seq INTEGER
			);

			-- Constraints table
			CREATE TABLE IF NOT EXISTS constraints (
				id TEXT NOT NULL,
				node_id TEXT NOT NULL,
				name TEXT NOT NULL,
				description TEXT,
				constraint_type TEXT NOT NULL,
				config TEXT NOT NULL,
				severity TEXT NOT NULL DEFAULT 'error',
				apply_to TEXT NOT NULL,
				enabled INTEGER NOT NULL DEFAULT 1,
				disabled_reason TEXT,
				PRIMARY KEY (node_id, id),
				FOREIGN KEY (node_id) REFERENCES nodes(id)
			);

			-- Indexes for common queries
			CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parent_id);
			CREATE INDEX IF NOT EXISTS idx_nodes_type ON nodes(type);
			CREATE INDEX IF NOT EXISTS idx_operations_node ON operations(node_id);
			CREATE INDEX IF NOT EXISTS idx_operations_token ON operations(token_id);
			CREATE INDEX IF NOT EXISTS idx_audit_node ON audit_events(target_node);
			CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_events(timestamp);
			CREATE INDEX IF NOT EXISTS idx_constraints_node ON constraints(node_id);

			-- Webhooks table
			CREATE TABLE IF NOT EXISTS webhooks (
				id TEXT PRIMARY KEY,
				url TEXT NOT NULL,
				secret TEXT NOT NULL,
				events TEXT NOT NULL,
				node_filter TEXT,
				description TEXT,
				active INTEGER NOT NULL DEFAULT 1,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				created_by TEXT
			);

			-- Webhook deliveries table
			CREATE TABLE IF NOT EXISTS webhook_deliveries (
				id TEXT PRIMARY KEY,
				webhook_id TEXT NOT NULL,
				event_type TEXT NOT NULL,
				payload TEXT NOT NULL,
				status INTEGER,
				response TEXT,
				attempts INTEGER NOT NULL DEFAULT 0,
				next_retry_at TEXT,
				delivered_at TEXT,
				created_at TEXT NOT NULL,
				FOREIGN KEY (webhook_id) REFERENCES webhooks(id) ON DELETE CASCADE
			);

			CREATE INDEX IF NOT EXISTS idx_deliveries_webhook ON webhook_deliveries(webhook_id);
			CREATE INDEX IF NOT EXISTS idx_deliveries_status ON webhook_deliveries(status);
			CREATE INDEX IF NOT EXISTS idx_deliveries_retry ON webhook_deliveries(next_retry_at);

			-- Rule check results over time (#117)
			CREATE TABLE IF NOT EXISTS check_snapshots (
				id TEXT PRIMARY KEY,
				root_id TEXT,
				taken_at TEXT NOT NULL,
				nodes INTEGER NOT NULL,
				counts TEXT NOT NULL,
				issues TEXT NOT NULL,
				actor TEXT
			);
			CREATE INDEX IF NOT EXISTS idx_check_snapshots_taken ON check_snapshots(taken_at);

			-- Specimen role maps, one per tree root (#118)
			CREATE TABLE IF NOT EXISTS specimen_maps (
				root_id TEXT PRIMARY KEY,
				map TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				updated_by TEXT
			);

			CREATE TABLE IF NOT EXISTS proposals (
				id TEXT PRIMARY KEY,
				node_id TEXT NOT NULL REFERENCES nodes(id),
				changes TEXT NOT NULL,
				reason TEXT,
				status TEXT NOT NULL DEFAULT 'open',
				proposed_by TEXT NOT NULL,
				proposed_at TEXT NOT NULL,
				approved_by TEXT,
				approved_at TEXT,
				declined_by TEXT,
				declined_at TEXT,
				decline_reason TEXT,
				stale_at TEXT,
				revert_of TEXT,
				impact TEXT NOT NULL
			);

			CREATE INDEX IF NOT EXISTS idx_proposals_status ON proposals(status);
			CREATE INDEX IF NOT EXISTS idx_proposals_node ON proposals(node_id);
			CREATE INDEX IF NOT EXISTS idx_proposals_proposed_by ON proposals(proposed_by);
			CREATE INDEX IF NOT EXISTS idx_proposals_proposed_at ON proposals(proposed_at DESC);
		`);
		this.upgradeAuditSequence();
		this.upgradeNodeMetadata();
		this.upgradeConstraintReason();
		this.upgradeProtectedNodes();
	}

	/**
	 * Give a nodes table made before Hosted Violet phase E2 (#3633) its `protected` column.
	 */
	private upgradeProtectedNodes(): void {
		const columns = this.db.prepare('PRAGMA table_info(nodes)').all() as Array<{ name: string }>;
		if (!columns.some((column) => column.name === 'protected')) {
			this.db.exec('ALTER TABLE nodes ADD COLUMN protected INTEGER NOT NULL DEFAULT 0');
		}
	}

	/**
	 * Give a constraints table made before #1327 the column that says why a rule
	 * is disabled. It is nullable, so existing rules simply have no reason.
	 */
	private upgradeConstraintReason(): void {
		const columns = this.db.prepare('PRAGMA table_info(constraints)').all() as Array<{
			name: string;
		}>;
		if (!columns.some((column) => column.name === 'disabled_reason')) {
			this.db.exec('ALTER TABLE constraints ADD COLUMN disabled_reason TEXT');
		}
	}

	/**
	 * Add nullable metadata columns without changing existing rows.
	 */
	private upgradeNodeMetadata(): void {
		const columns = this.db.prepare('PRAGMA table_info(nodes)').all() as Array<{ name: string }>;
		const names = new Set(columns.map((column) => column.name));
		this.db.transaction(() => {
			if (!names.has('description')) this.db.exec('ALTER TABLE nodes ADD COLUMN description TEXT');
			if (!names.has('sunset_at')) this.db.exec('ALTER TABLE nodes ADD COLUMN sunset_at TEXT');
			if (!names.has('replaced_by')) this.db.exec('ALTER TABLE nodes ADD COLUMN replaced_by TEXT');
		})();
	}

	/**
	 * Give an audit_events table made before #89 its write-order column. Rows
	 * already there are numbered by rowid, the order they were inserted in.
	 */
	private upgradeAuditSequence(): void {
		const columns = this.db.prepare('PRAGMA table_info(audit_events)').all() as Array<{
			name: string;
		}>;
		if (!columns.some((column) => column.name === 'seq')) {
			this.db.transaction(() => {
				this.db.exec('ALTER TABLE audit_events ADD COLUMN seq INTEGER');
				this.db.exec('UPDATE audit_events SET seq = rowid');
			})();
		}
		this.db.exec(`
			CREATE INDEX IF NOT EXISTS idx_audit_seq ON audit_events(seq);
			CREATE INDEX IF NOT EXISTS idx_audit_timestamp_seq ON audit_events(timestamp, seq);
		`);
	}

	async getNode(id: string): Promise<Node | null> {
		const row = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(id) as NodeRow | undefined;

		if (!row) return null;

		return rowToNode(row);
	}

	async createNode(node: Node): Promise<void> {
		this.db
			.prepare(
				`INSERT INTO nodes (id, name, parent_id, type, owner, status, sunset_at, replaced_by, includes, include_policy, tags, protected, created_at, updated_at, deleted_at, description)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				node.id,
				node.name,
				node.parentId,
				node.type,
				node.owner || null,
				node.status,
				node.sunsetAt ?? null,
				node.replacedBy ?? null,
				JSON.stringify(node.includes),
				node.includePolicy,
				JSON.stringify(node.tags),
				node.protected ? 1 : 0,
				node.createdAt,
				node.updatedAt,
				node.deletedAt,
				node.description ?? null,
			);
	}

	async updateNode(id: string, updates: Partial<Node>): Promise<void> {
		const setClauses: string[] = [];
		const values: unknown[] = [];

		if (updates.name !== undefined) {
			setClauses.push('name = ?');
			values.push(updates.name);
		}
		if (updates.type !== undefined) {
			setClauses.push('type = ?');
			values.push(updates.type);
		}
		if (updates.description !== undefined) {
			setClauses.push('description = ?');
			values.push(updates.description);
		}
		if (updates.owner !== undefined) {
			setClauses.push('owner = ?');
			values.push(updates.owner);
		}
		if (updates.status !== undefined) {
			setClauses.push('status = ?');
			values.push(updates.status);
		}
		if (updates.sunsetAt !== undefined) {
			setClauses.push('sunset_at = ?');
			values.push(updates.sunsetAt);
		}
		if (updates.replacedBy !== undefined) {
			setClauses.push('replaced_by = ?');
			values.push(updates.replacedBy);
		}
		if (updates.includes !== undefined) {
			setClauses.push('includes = ?');
			values.push(JSON.stringify(updates.includes));
		}
		if (updates.includePolicy !== undefined) {
			setClauses.push('include_policy = ?');
			values.push(updates.includePolicy);
		}
		if (updates.tags !== undefined) {
			setClauses.push('tags = ?');
			values.push(JSON.stringify(updates.tags));
		}
		if (updates.protected !== undefined) {
			setClauses.push('protected = ?');
			values.push(updates.protected ? 1 : 0);
		}
		if (updates.updatedAt !== undefined) {
			setClauses.push('updated_at = ?');
			values.push(updates.updatedAt);
		}
		if (updates.deletedAt !== undefined) {
			setClauses.push('deleted_at = ?');
			values.push(updates.deletedAt);
		}

		if (setClauses.length === 0) return;

		values.push(id);
		this.db.prepare(`UPDATE nodes SET ${setClauses.join(', ')} WHERE id = ?`).run(...values);
	}

	async deleteNode(id: string): Promise<void> {
		this.db.prepare('DELETE FROM nodes WHERE id = ?').run(id);
	}

	async listNodes(parentId?: string | null): Promise<Node[]> {
		let rows: NodeRow[];

		if (parentId === undefined) {
			rows = this.db.prepare('SELECT * FROM nodes').all() as NodeRow[];
		} else if (parentId === null) {
			rows = this.db.prepare('SELECT * FROM nodes WHERE parent_id IS NULL').all() as NodeRow[];
		} else {
			rows = this.db.prepare('SELECT * FROM nodes WHERE parent_id = ?').all(parentId) as NodeRow[];
		}

		return rows.map(rowToNode);
	}

	async getAncestryChain(nodeId: string): Promise<string[]> {
		const chain: string[] = [];
		let currentId: string | null = nodeId;

		while (currentId) {
			const row = this.db.prepare('SELECT parent_id FROM nodes WHERE id = ?').get(currentId) as
				| { parent_id: string | null }
				| undefined;

			if (!row?.parent_id) break;

			chain.unshift(row.parent_id);
			currentId = row.parent_id;
		}

		return chain;
	}

	async getDescendants(nodeId: string): Promise<Node[]> {
		// SQLite recursive CTE for descendants
		const rows = this.db
			.prepare(
				`WITH RECURSIVE descendants AS (
					SELECT * FROM nodes WHERE parent_id = ?
					UNION ALL
					SELECT n.* FROM nodes n
					JOIN descendants d ON n.parent_id = d.id
				)
				SELECT * FROM descendants`,
			)
			.all(nodeId) as NodeRow[];

		return rows.map(rowToNode);
	}

	async getOperations(nodeId: string): Promise<OperationRecord[]> {
		const rows = this.db
			.prepare('SELECT * FROM operations WHERE node_id = ? ORDER BY sequence')
			.all(nodeId) as OperationRow[];

		return rows.map(rowToOperation);
	}

	async addOperation(record: OperationRecord): Promise<void> {
		this.db
			.prepare(
				`INSERT INTO operations (id, node_id, sequence, type, token_id, value, metadata, from_node, as_token_id, to_ancestor, reason, author, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				record.id,
				record.nodeId,
				record.sequence,
				record.type,
				record.tokenId,
				record.value,
				record.metadata,
				record.fromNode,
				record.asTokenId,
				record.toAncestor,
				record.reason,
				record.author,
				record.createdAt,
			);
	}

	async appendOperation(record: NewOperationRecord): Promise<OperationRecord> {
		const row = this.db
			.prepare(
				`INSERT INTO operations (id, node_id, sequence, type, token_id, value, metadata, from_node, as_token_id, to_ancestor, reason, author, created_at)
				 VALUES (?, ?, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM operations WHERE node_id = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 RETURNING sequence`,
			)
			.get(
				record.id,
				record.nodeId,
				record.nodeId,
				record.type,
				record.tokenId,
				record.value,
				record.metadata,
				record.fromNode,
				record.asTokenId,
				record.toAncestor,
				record.reason,
				record.author,
				record.createdAt,
			) as { sequence: number };
		return { ...record, sequence: row.sequence };
	}

	async removeOperation(id: string): Promise<void> {
		this.db.prepare('DELETE FROM operations WHERE id = ?').run(id);
	}

	async addAuditEvent(event: AuditEvent): Promise<void> {
		this.db
			.prepare(
				`INSERT INTO audit_events (id, timestamp, event_type, actor, target_node, target_token, old_value, new_value, metadata, seq)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM audit_events))`,
			)
			.run(
				event.id,
				event.timestamp,
				event.eventType,
				event.actor,
				event.targetNode,
				event.targetToken,
				event.oldValue,
				event.newValue,
				event.metadata,
			);
	}

	async getAuditEvents(filter: AuditEventFilter): Promise<AuditEvent[]> {
		const whereClauses: string[] = [];
		const values: unknown[] = [];

		if (filter.targetNode !== undefined) {
			whereClauses.push('target_node = ?');
			values.push(filter.targetNode);
		}
		if (filter.targetToken !== undefined) {
			whereClauses.push('target_token = ?');
			values.push(filter.targetToken);
		}
		if (filter.eventType !== undefined) {
			whereClauses.push('event_type = ?');
			values.push(filter.eventType);
		}
		if (filter.actor !== undefined) {
			whereClauses.push('actor = ?');
			values.push(filter.actor);
		}

		const where = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
		const rows = this.db
			.prepare(`SELECT * FROM audit_events ${where} ORDER BY timestamp DESC, seq DESC`)
			.all(...values) as AuditRow[];

		return rows.map(rowToAudit);
	}

	async queryAuditEvents(query: AuditEventQuery): Promise<AuditEventPage> {
		const whereClauses: string[] = [];
		const values: unknown[] = [];
		const anyOf = (column: string, list: readonly string[]) => {
			// An empty list matches nothing, like Array.includes
			whereClauses.push(list.length > 0 ? `${column} IN (${list.map(() => '?').join(', ')})` : '0');
			values.push(...list);
		};

		if (query.nodeIds) anyOf('target_node', query.nodeIds);
		if (query.tokenId) {
			whereClauses.push('target_token = ?');
			values.push(query.tokenId);
		}
		if (query.eventTypes) anyOf('event_type', query.eventTypes);
		if (query.actor) {
			whereClauses.push('actor = ?');
			values.push(query.actor);
		}
		// Timestamps are stored as ISO strings, which sort chronologically
		if (query.since) {
			whereClauses.push('timestamp >= ?');
			values.push(new Date(query.since).toISOString());
		}
		if (query.until) {
			whereClauses.push('timestamp < ?');
			values.push(new Date(query.until).toISOString());
		}

		const where = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
		const rows = this.db
			.prepare(
				`SELECT * FROM audit_events ${where} ORDER BY timestamp DESC, seq DESC LIMIT ? OFFSET ?`,
			)
			.all(...values, query.limit, query.offset) as AuditRow[];
		const total = this.db
			.prepare(`SELECT COUNT(*) AS count FROM audit_events ${where}`)
			.get(...values) as { count: number };
		const days = this.db
			.prepare(
				`SELECT substr(timestamp, 1, 10) AS date, event_type, COUNT(*) AS count
				 FROM audit_events ${where}
				 GROUP BY date, event_type`,
			)
			.all(...values) as Array<{ date: string; event_type: string; count: number }>;

		return {
			events: rows.map(rowToAudit),
			total: total.count,
			days: days.map(
				(day): AuditDayCount => ({
					date: day.date,
					eventType: day.event_type as AuditDayCount['eventType'],
					count: day.count,
				}),
			),
		};
	}

	async transaction<T>(fn: () => Promise<T>, _options?: TransactionOptions): Promise<T> {
		const parent = this.txContext.getStore();
		if (parent?.active && parent.root === this.activeTopTx && this.db.inTransaction) {
			const prior = parent.childQueue;
			let release!: () => void;
			parent.childPending++;
			parent.childQueue = new Promise<void>((resolve) => {
				release = resolve;
			});
			await prior;
			if (!parent.active || parent.root !== this.activeTopTx || !this.db.inTransaction) {
				parent.childPending--;
				release();
				throw new Error('Parent transaction has already ended');
			}
			const childFrame: TxFrame = {
				active: true,
				root: parent.root,
				childQueue: Promise.resolve(),
				childPending: 0,
			};
			const previousFrame = this.activeFrame;
			this.activeFrame = childFrame;
			const sp = `violet_sp_${++this.savepointSeq}`;
			try {
				this.db.exec(`SAVEPOINT ${sp}`);
				try {
					const result = await this.txContext.run(childFrame, fn);
					childFrame.active = false;
					await childFrame.childQueue;
					this.db.exec(`RELEASE SAVEPOINT ${sp}`);
					return result;
				} catch (err) {
					childFrame.active = false;
					await childFrame.childQueue;
					try {
						if (this.db.inTransaction) {
							this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
							this.db.exec(`RELEASE SAVEPOINT ${sp}`);
						}
					} catch {
						// Preserve the original callback error if rollback fails (e.g. closed DB).
					}
					throw err;
				}
			} finally {
				childFrame.active = false;
				this.activeFrame = previousFrame;
				parent.childPending--;
				release();
			}
		}

		const prior = this.txQueue;
		let release!: () => void;
		this.txPending++;
		this.txQueue = new Promise<void>((resolve) => {
			release = resolve;
		});

		await prior;
		const topFrame = {
			active: true,
			childQueue: Promise.resolve(),
			childPending: 0,
		} as TxFrame;
		topFrame.root = topFrame;
		this.activeTopTx = topFrame;
		this.activeFrame = topFrame;
		try {
			this.db.exec('BEGIN IMMEDIATE');
			try {
				const result = await this.txContext.run(topFrame, fn);
				topFrame.active = false;
				await topFrame.childQueue;
				this.db.exec('COMMIT');
				return result;
			} catch (err) {
				topFrame.active = false;
				await topFrame.childQueue;
				try {
					if (this.db.inTransaction) {
						this.db.exec('ROLLBACK');
					}
				} catch {
					// Preserve the original callback error if rollback fails (e.g. closed DB).
				}
				throw err;
			}
		} finally {
			topFrame.active = false;
			this.activeTopTx = null;
			this.activeFrame = null;
			this.txPending--;
			release();
		}
	}

	// =============================================================================
	// Rule Check History and Specimen Maps
	// =============================================================================

	async addCheckSnapshot(snapshot: CheckSnapshot): Promise<void> {
		this.db
			.prepare(
				`INSERT INTO check_snapshots (id, root_id, taken_at, nodes, counts, issues, actor)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				snapshot.id,
				snapshot.rootId,
				snapshot.takenAt,
				snapshot.nodes,
				JSON.stringify(snapshot.counts),
				JSON.stringify(snapshot.issues),
				snapshot.actor,
			);
	}

	async listCheckSnapshots(query: CheckSnapshotQuery = {}): Promise<CheckSnapshot[]> {
		const where: string[] = [];
		const values: unknown[] = [];
		if (query.rootIds) {
			const ids = query.rootIds.filter((id): id is string => id !== null);
			const matches = [
				...(ids.length > 0 ? [`root_id IN (${ids.map(() => '?').join(', ')})`] : []),
				...(query.rootIds.includes(null) ? ['root_id IS NULL'] : []),
			];
			where.push(matches.length > 0 ? `(${matches.join(' OR ')})` : '0');
			values.push(...ids);
		}
		if (query.since) {
			where.push('taken_at >= ?');
			values.push(query.since);
		}
		if (query.until) {
			where.push('taken_at < ?');
			values.push(query.until);
		}
		const filter = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
		const limit = query.limit === undefined ? '' : 'LIMIT ?';
		if (query.limit !== undefined) values.push(query.limit);
		// Newest first so a limit keeps the latest, then back to oldest first
		const rows = this.db
			.prepare(
				`SELECT * FROM check_snapshots ${filter} ORDER BY taken_at DESC, rowid DESC ${limit}`,
			)
			.all(...values) as CheckSnapshotRow[];
		return rows.reverse().map(rowToCheckSnapshot);
	}

	async getSpecimenMap(rootId: string): Promise<SpecimenMapRecord | null> {
		const row = this.db.prepare('SELECT * FROM specimen_maps WHERE root_id = ?').get(rootId) as
			| SpecimenMapRow
			| undefined;
		return row ? rowToSpecimenMap(row) : null;
	}

	async setSpecimenMap(rootId: string, record: SpecimenMapRecord | null): Promise<void> {
		if (!record) {
			this.db.prepare('DELETE FROM specimen_maps WHERE root_id = ?').run(rootId);
			return;
		}
		this.db
			.prepare(
				`INSERT INTO specimen_maps (root_id, map, updated_at, updated_by) VALUES (?, ?, ?, ?)
				 ON CONFLICT(root_id) DO UPDATE SET
				   map = excluded.map, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
			)
			.run(rootId, JSON.stringify(record.map), record.updatedAt, record.updatedBy);
	}

	// =============================================================================
	// Constraint Methods
	// =============================================================================

	async getConstraints(nodeId: string): Promise<Constraint[]> {
		const rows = this.db
			.prepare('SELECT * FROM constraints WHERE node_id = ?')
			.all(nodeId) as ConstraintRow[];

		return rows.map(rowToConstraint);
	}

	async setConstraints(nodeId: string, constraints: Constraint[]): Promise<void> {
		// Delete existing constraints for this node
		this.db.prepare('DELETE FROM constraints WHERE node_id = ?').run(nodeId);

		// Insert new constraints
		const insert = this.db.prepare(
			`INSERT INTO constraints (id, node_id, name, description, constraint_type, config, severity, apply_to, enabled, disabled_reason)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		);

		for (const constraint of constraints) {
			insert.run(
				constraint.id,
				nodeId,
				constraint.name,
				constraint.description || null,
				constraint.config.type,
				JSON.stringify(constraint.config),
				constraint.severity,
				constraint.applyTo,
				constraint.enabled ? 1 : 0,
				constraint.disabledReason ?? null,
			);
		}
	}

	async addConstraint(nodeId: string, constraint: Constraint): Promise<void> {
		this.db
			.prepare(
				`INSERT INTO constraints (id, node_id, name, description, constraint_type, config, severity, apply_to, enabled, disabled_reason)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				constraint.id,
				nodeId,
				constraint.name,
				constraint.description || null,
				constraint.config.type,
				JSON.stringify(constraint.config),
				constraint.severity,
				constraint.applyTo,
				constraint.enabled ? 1 : 0,
				constraint.disabledReason ?? null,
			);
	}

	async removeConstraint(nodeId: string, constraintId: string): Promise<void> {
		this.db
			.prepare('DELETE FROM constraints WHERE node_id = ? AND id = ?')
			.run(nodeId, constraintId);
	}

	// =============================================================================
	// Webhook Methods
	// =============================================================================

	async createWebhook(webhook: Webhook): Promise<void> {
		this.db
			.prepare(
				`INSERT INTO webhooks (id, url, secret, events, node_filter, description, active, created_at, updated_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				webhook.id,
				webhook.url,
				webhook.secret,
				JSON.stringify(webhook.events),
				webhook.nodeFilter || null,
				webhook.description || null,
				webhook.active ? 1 : 0,
				webhook.createdAt,
				webhook.updatedAt,
				webhook.createdBy || null,
			);
	}

	async getWebhook(id: string): Promise<Webhook | null> {
		const row = this.db.prepare('SELECT * FROM webhooks WHERE id = ?').get(id) as
			| WebhookRow
			| undefined;

		if (!row) return null;
		return rowToWebhook(row);
	}

	async updateWebhook(id: string, updates: WebhookUpdate): Promise<void> {
		// undefined = leave unchanged; null (or '') = clear nodeFilter/description
		const setClauses: string[] = [];
		const values: unknown[] = [];

		if (updates.url !== undefined) {
			setClauses.push('url = ?');
			values.push(updates.url);
		}
		if (updates.secret !== undefined) {
			setClauses.push('secret = ?');
			values.push(updates.secret);
		}
		if (updates.events !== undefined) {
			setClauses.push('events = ?');
			values.push(JSON.stringify(updates.events));
		}
		if (updates.nodeFilter !== undefined) {
			setClauses.push('node_filter = ?');
			values.push(updates.nodeFilter || null);
		}
		if (updates.description !== undefined) {
			setClauses.push('description = ?');
			values.push(updates.description || null);
		}
		if (updates.active !== undefined) {
			setClauses.push('active = ?');
			values.push(updates.active ? 1 : 0);
		}

		// Nothing to change (also keeps updated_at untouched for no-op updates)
		if (setClauses.length === 0) return;

		setClauses.push('updated_at = ?');
		// The caller's clock when it gives one, so a replayed update stamps the same time
		values.push(updates.updatedAt ?? new Date().toISOString());
		values.push(id);

		this.db.prepare(`UPDATE webhooks SET ${setClauses.join(', ')} WHERE id = ?`).run(...values);
	}

	async deleteWebhook(id: string): Promise<void> {
		// Deliveries are cascade deleted via foreign key
		this.db.prepare('DELETE FROM webhooks WHERE id = ?').run(id);
	}

	async listWebhooks(filter?: WebhookFilter): Promise<Webhook[]> {
		const whereClauses: string[] = [];
		const values: unknown[] = [];

		if (filter?.active !== undefined) {
			whereClauses.push('active = ?');
			values.push(filter.active ? 1 : 0);
		}

		if (filter?.events && filter.events.length > 0) {
			// Match webhooks that have any of the specified events
			const eventConditions = filter.events.map(() => 'events LIKE ?');
			whereClauses.push(`(${eventConditions.join(' OR ')})`);
			for (const event of filter.events) {
				values.push(`%"${event}"%`);
			}
		}

		if (filter?.nodeFilter) {
			whereClauses.push("(node_filter IS NULL OR node_filter = ? OR ? LIKE node_filter || '%')");
			values.push(filter.nodeFilter, filter.nodeFilter);
		}

		const where = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
		const rows = this.db
			.prepare(`SELECT * FROM webhooks ${where} ORDER BY created_at DESC`)
			.all(...values) as WebhookRow[];

		return rows.map(rowToWebhook);
	}

	// =============================================================================
	// Webhook Delivery Methods
	// =============================================================================

	async createDelivery(delivery: WebhookDelivery): Promise<void> {
		this.db
			.prepare(
				`INSERT INTO webhook_deliveries (id, webhook_id, event_type, payload, status, response, attempts, next_retry_at, delivered_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				delivery.id,
				delivery.webhookId,
				delivery.eventType,
				delivery.payload,
				delivery.status,
				delivery.response || null,
				delivery.attempts,
				delivery.nextRetryAt || null,
				delivery.deliveredAt || null,
				delivery.createdAt,
			);
	}

	async getDelivery(id: string): Promise<WebhookDelivery | null> {
		const row = this.db.prepare('SELECT * FROM webhook_deliveries WHERE id = ?').get(id) as
			| DeliveryRow
			| undefined;

		if (!row) return null;
		return rowToDelivery(row);
	}

	async updateDelivery(id: string, updates: DeliveryUpdate): Promise<void> {
		// undefined = leave unchanged; null clears response/nextRetryAt/deliveredAt
		const setClauses: string[] = [];
		const values: unknown[] = [];

		if (updates.status !== undefined) {
			setClauses.push('status = ?');
			values.push(updates.status);
		}
		if (updates.response !== undefined) {
			setClauses.push('response = ?');
			values.push(updates.response || null);
		}
		if (updates.attempts !== undefined) {
			setClauses.push('attempts = ?');
			values.push(updates.attempts);
		}
		if (updates.nextRetryAt !== undefined) {
			setClauses.push('next_retry_at = ?');
			values.push(updates.nextRetryAt || null);
		}
		if (updates.deliveredAt !== undefined) {
			setClauses.push('delivered_at = ?');
			values.push(updates.deliveredAt || null);
		}

		values.push(id);

		if (setClauses.length > 0) {
			this.db
				.prepare(`UPDATE webhook_deliveries SET ${setClauses.join(', ')} WHERE id = ?`)
				.run(...values);
		}
	}

	async listDeliveries(filter?: DeliveryFilter): Promise<WebhookDelivery[]> {
		const whereClauses: string[] = [];
		const values: unknown[] = [];

		if (filter?.webhookId) {
			whereClauses.push('webhook_id = ?');
			values.push(filter.webhookId);
		}

		if (filter?.status) {
			switch (filter.status) {
				case 'success':
					whereClauses.push('status >= 200 AND status < 300');
					break;
				case 'failed':
					// Includes network failures (status NULL) once at least one attempt was made
					whereClauses.push(
						'((status IS NULL AND attempts > 0) OR status < 200 OR status >= 300) AND next_retry_at IS NULL',
					);
					break;
				case 'pending':
					whereClauses.push('delivered_at IS NULL AND (next_retry_at IS NOT NULL OR attempts = 0)');
					break;
			}
		}

		const where = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
		const limit =
			Number.isInteger(filter?.limit) && (filter?.limit as number) > 0
				? (filter?.limit as number)
				: 100;
		values.push(limit);
		const rows = this.db
			.prepare(`SELECT * FROM webhook_deliveries ${where} ORDER BY created_at DESC LIMIT ?`)
			.all(...values) as DeliveryRow[];

		return rows.map(rowToDelivery);
	}

	async getPendingDeliveries(): Promise<WebhookDelivery[]> {
		const now = new Date().toISOString();
		const rows = this.db
			.prepare(
				`SELECT * FROM webhook_deliveries
         WHERE delivered_at IS NULL
         AND next_retry_at IS NOT NULL
         AND next_retry_at <= ?
         ORDER BY next_retry_at ASC
         LIMIT 100`,
			)
			.all(now) as DeliveryRow[];

		return rows.map(rowToDelivery);
	}

	async createProposal(proposal: Proposal): Promise<void> {
		createSqliteProposal(this.db, proposal);
	}

	async getProposal(id: string): Promise<Proposal | null> {
		return getSqliteProposal(this.db, id);
	}

	async updateProposal(id: string, updates: ProposalUpdate): Promise<void> {
		updateSqliteProposal(this.db, id, updates);
	}

	async listProposals(query?: ProposalListQuery): Promise<ProposalListPage> {
		return listSqliteProposals(this.db, query);
	}

	/**
	 * Close the database connection
	 */
	close(): void {
		this.db.close();
	}
}

// Row types for SQLite
interface NodeRow {
	id: string;
	name: string;
	parent_id: string | null;
	type: string;
	description: string | null;
	owner: string | null;
	status: string;
	sunset_at: string | null;
	replaced_by: string | null;
	includes: string;
	include_policy: string;
	tags: string;
	protected?: number | null;
	created_at: string;
	updated_at: string;
	deleted_at: string | null;
}

interface OperationRow {
	id: string;
	node_id: string;
	sequence: number;
	type: string;
	token_id: string;
	value: string | null;
	metadata: string | null;
	from_node: string | null;
	as_token_id: string | null;
	to_ancestor: string | null;
	reason: string | null;
	author: string | null;
	created_at: string;
}

interface AuditRow {
	id: string;
	timestamp: string;
	event_type: string;
	actor: string;
	target_node: string;
	target_token: string | null;
	old_value: string | null;
	new_value: string | null;
	metadata: string | null;
}

interface ConstraintRow {
	id: string;
	node_id: string;
	name: string;
	description: string | null;
	constraint_type: string;
	config: string;
	severity: string;
	apply_to: string;
	enabled: number;
	disabled_reason: string | null;
}

function rowToNode(row: NodeRow): Node {
	return {
		id: row.id,
		name: row.name,
		parentId: row.parent_id,
		type: row.type as Node['type'],
		...(row.description != null ? { description: row.description } : {}),
		owner: row.owner || undefined,
		status: row.status as Node['status'],
		...(row.sunset_at ? { sunsetAt: row.sunset_at } : {}),
		...(row.replaced_by ? { replacedBy: row.replaced_by } : {}),
		includes: JSON.parse(row.includes),
		includePolicy: row.include_policy as Node['includePolicy'],
		tags: JSON.parse(row.tags),
		...(row.protected ? { protected: true } : {}),
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		deletedAt: row.deleted_at,
	};
}

function rowToOperation(row: OperationRow): OperationRecord {
	return {
		id: row.id,
		nodeId: row.node_id,
		sequence: row.sequence,
		type: row.type as OperationRecord['type'],
		tokenId: row.token_id,
		value: row.value,
		metadata: row.metadata,
		fromNode: row.from_node,
		asTokenId: row.as_token_id,
		toAncestor: row.to_ancestor,
		reason: row.reason,
		author: row.author,
		createdAt: row.created_at,
	};
}

function rowToAudit(row: AuditRow): AuditEvent {
	return {
		id: row.id,
		timestamp: row.timestamp,
		eventType: row.event_type as AuditEvent['eventType'],
		actor: row.actor,
		targetNode: row.target_node,
		targetToken: row.target_token,
		oldValue: row.old_value,
		newValue: row.new_value,
		metadata: row.metadata,
	};
}

function rowToConstraint(row: ConstraintRow): Constraint {
	return {
		id: row.id,
		name: row.name,
		description: row.description || undefined,
		config: JSON.parse(row.config),
		severity: row.severity as Constraint['severity'],
		applyTo: row.apply_to,
		enabled: row.enabled === 1,
		...(row.disabled_reason ? { disabledReason: row.disabled_reason } : {}),
	};
}

interface CheckSnapshotRow {
	id: string;
	root_id: string | null;
	taken_at: string;
	nodes: number;
	counts: string;
	issues: string;
	actor: string | null;
}

function rowToCheckSnapshot(row: CheckSnapshotRow): CheckSnapshot {
	return {
		id: row.id,
		rootId: row.root_id,
		takenAt: row.taken_at,
		nodes: row.nodes,
		counts: JSON.parse(row.counts),
		issues: JSON.parse(row.issues),
		actor: row.actor,
	};
}

interface SpecimenMapRow {
	root_id: string;
	map: string;
	updated_at: string;
	updated_by: string | null;
}

function rowToSpecimenMap(row: SpecimenMapRow): SpecimenMapRecord {
	return {
		rootId: row.root_id,
		map: JSON.parse(row.map),
		updatedAt: row.updated_at,
		updatedBy: row.updated_by,
	};
}

interface WebhookRow {
	id: string;
	url: string;
	secret: string;
	events: string;
	node_filter: string | null;
	description: string | null;
	active: number;
	created_at: string;
	updated_at: string;
	created_by: string | null;
}

interface DeliveryRow {
	id: string;
	webhook_id: string;
	event_type: string;
	payload: string;
	status: number | null;
	response: string | null;
	attempts: number;
	next_retry_at: string | null;
	delivered_at: string | null;
	created_at: string;
}

function rowToWebhook(row: WebhookRow): Webhook {
	return {
		id: row.id,
		url: row.url,
		secret: row.secret,
		events: JSON.parse(row.events),
		nodeFilter: row.node_filter || undefined,
		description: row.description || undefined,
		active: row.active === 1,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		createdBy: row.created_by || undefined,
	};
}

function rowToDelivery(row: DeliveryRow): WebhookDelivery {
	return {
		id: row.id,
		webhookId: row.webhook_id,
		eventType: row.event_type as WebhookDelivery['eventType'],
		payload: row.payload,
		status: row.status,
		response: row.response || undefined,
		attempts: row.attempts,
		nextRetryAt: row.next_retry_at || undefined,
		deliveredAt: row.delivered_at || undefined,
		createdAt: row.created_at,
	};
}

/**
 * Create a new SQLite database instance
 */
export function createSQLiteDatabase(filename?: string): SQLiteDatabase {
	return new SQLiteDatabase(filename);
}
