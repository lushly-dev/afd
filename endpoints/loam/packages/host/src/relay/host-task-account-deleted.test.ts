/** An account deleted while its task is being created keeps no task row in the server's store (#5678), on the real host. */

import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteAdapter } from '@lushly-dev/local-db/sqlite';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { KERNEL_DATABASE } from '../mcp.js';
import { createHostSubHarness, type HostSubHarness } from './subscriptions-test-support.js';
import { RELAY_TASK_TABLE } from './tasks.js';

let host: HostSubHarness;

beforeAll(async () => {
	host = await createHostSubHarness('loam-task-deleted-', undefined, { tasks: true });
}, 120_000);

afterAll(async () => {
	vi.restoreAllMocks();
	await host?.close();
});

const startTask = async (cookie: string) => {
	const answer = await host.hostFetch(`${host.profile.origin}${host.base}mounts/notes/mcp`, {
		method: 'POST',
		headers: { origin: host.profile.origin, 'content-type': 'application/json', cookie },
		body: JSON.stringify({
			jsonrpc: '2.0',
			id: 1,
			method: 'tools/call',
			params: {
				name: 'afd-call',
				arguments: { command: 'notes-ping', input: {} },
				_meta: {
					'io.modelcontextprotocol/protocolVersion': '2026-07-28',
					'io.modelcontextprotocol/clientInfo': { name: 'loam', version: '1' },
					'io.modelcontextprotocol/clientCapabilities': {
						extensions: { 'io.modelcontextprotocol/tasks': {} },
					},
					'dev.loam/scope': { workspace: 'acme' },
				},
			},
		}),
	});
	return { status: answer.status, body: await answer.text() };
};

it("leaves no row of the deleted account, and keeps another person's", async () => {
	const olu = await startTask(host.ownerCookie);
	expect(olu.status, olu.body).toBe(200);
	const kept = await startTask(host.beaCookie1);
	expect(kept.status, kept.body).toBe(200);

	// The whole deletion lands between the engine's answer and the write of the row.
	const write = SqliteAdapter.prototype.batchTyped;
	let deleted: number | undefined;
	vi.spyOn(SqliteAdapter.prototype, 'batchTyped').mockImplementation(async function (
		this: SqliteAdapter,
		operations
	) {
		if (
			deleted === undefined &&
			operations.some((op) => op.op === 'put' && op.table === RELAY_TASK_TABLE)
		) {
			deleted = 0;
			const answer = await host.hostFetch(
				`${host.profile.origin}${host.base}api/auth/loam/account/delete`,
				{
					method: 'POST',
					headers: {
						origin: host.profile.origin,
						'content-type': 'application/json',
						cookie: host.beaCookie2,
					},
					body: '{}',
				}
			);
			deleted = answer.status;
		}
		return write.call(this, operations);
	});
	const late = await startTask(host.beaCookie1);

	expect(deleted).toBe(200);
	const db = new DatabaseSync(join(host.profile.data, KERNEL_DATABASE), { readOnly: true });
	const rows = db.prepare('SELECT value FROM records WHERE tbl = ?').all(RELAY_TASK_TABLE);
	db.close();
	expect(rows.map((row) => JSON.parse(String(row.value)).person)).toEqual([
		host.ids['olu@acme.example'],
	]);
	// The engine's task and its answer are as they were.
	expect(late.status, late.body).toBe(200);
	expect(JSON.parse(late.body).result.resultType).toBe('task');
});
