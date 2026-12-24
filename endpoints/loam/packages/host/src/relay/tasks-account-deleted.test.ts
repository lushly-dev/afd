/** A deleted account's hosted task rows (#5678): the purge takes them, and work still running brings none back. */

import { purgePersonStore } from '@lushly-dev/loam-kernel/account-data';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { beforeEach, describe, expect, it } from 'vitest';
import { createRelayTasks, RELAY_TASK_TABLE, type RelayTaskRow } from './tasks.js';

const BEA = 'usr_bea';
const OLU = 'usr_olu';

let store: MemoryAdapter;
let users: Set<string>;

const accountExists = async (person: string) => users.has(person);
const make = (exists: (person: string) => Promise<boolean> = accountExists) =>
	createRelayTasks(store, () => 1_700_000_000_000, exists);
const created = (person: string, taskId: string, instance = 'work') => ({
	instance,
	taskId,
	person,
	command: 'work-rebuild',
	ttlMs: 300_000,
});
const holders = async () =>
	(await store.list<RelayTaskRow>(RELAY_TASK_TABLE)).data.map((row) => row.person).sort();
/** The provider's order: the user first, then that person's records. */
const deleteBea = async () => {
	users.delete(BEA);
	await purgePersonStore(store, BEA, { workspace: 'acme', stripProjectAccess: true });
};
/** Runs `during` once, just before the next batch that writes a task row. */
const beforeNextWrite = (during: () => Promise<void>) => {
	const write = store.batchTyped.bind(store);
	let ran = false;
	store.batchTyped = async (operations) => {
		if (!ran && operations.some((op) => op.op === 'put' || op.op === 'update')) {
			ran = true;
			await during();
		}
		return write(operations);
	};
};

beforeEach(() => {
	store = new MemoryAdapter();
	users = new Set([BEA, OLU]);
});

describe('a deleted account and its hosted task rows (#5678)', () => {
	it("deletes every row of the person, whatever its instance or state, and keeps another person's", async () => {
		const tasks = make();
		const done = await tasks.recordCreated(created(BEA, 'bea-1'));
		await tasks.updateAfterAnswer(done, {
			jsonrpc: '2.0',
			id: 1,
			result: { taskId: 'bea-1', status: 'completed' },
		});
		await tasks.recordCreated(created(BEA, 'bea-2'));
		await tasks.recordCreated(created(BEA, 'bea-3', 'jobs'));
		await tasks.recordCreated(created(OLU, 'olu-1'));
		await tasks.recordCreated(created(OLU, 'olu-2', 'jobs'));

		await deleteBea();

		expect(await holders()).toEqual([OLU, OLU]);
		expect(await tasks.lookup('work', 'olu-1', OLU)).toMatchObject({ state: 'running' });
	});

	it('writes nothing for an account already deleted, so nothing is left to remove', async () => {
		const tasks = make();
		const slot = await tasks.reserveSlot(BEA, 'work');
		await deleteBea();
		store.remove = async () => {
			throw new Error('disk full');
		};
		await slot?.commit({ taskId: 'bea-1', command: 'work-rebuild', ttlMs: 300_000 });
		expect(await holders()).toEqual([]);
	});

	it('leaves no row when the deletion ends just before a creating task is written', async () => {
		const tasks = make();
		await tasks.recordCreated(created(OLU, 'olu-1'));
		const slot = await tasks.reserveSlot(BEA, 'work');
		beforeNextWrite(deleteBea);

		await slot?.commit({ taskId: 'bea-1', command: 'work-rebuild', ttlMs: 300_000 });

		expect(users.has(BEA)).toBe(false);
		expect(await holders()).toEqual([OLU]);
	});

	it('leaves the row to a deletion that ends after the account was read again', async () => {
		const tasks = make(async (person) => {
			const exists = users.has(person);
			if ((await holders()).length > 0) await deleteBea();
			return exists;
		});
		const slot = await tasks.reserveSlot(BEA, 'work');
		await slot?.commit({ taskId: 'bea-1', command: 'work-rebuild', ttlMs: 300_000 });
		expect(users.has(BEA)).toBe(false);
		expect(await holders()).toEqual([]);
	});

	it('brings no row back when an answer lands during the deletion', async () => {
		const tasks = make();
		await tasks.recordCreated(created(OLU, 'olu-1'));
		const row = await tasks.recordCreated(created(BEA, 'bea-1'));
		beforeNextWrite(deleteBea);

		await tasks.updateAfterAnswer(row, {
			jsonrpc: '2.0',
			id: 1,
			result: { taskId: 'bea-1', status: 'completed', ttlMs: 60_000 },
		});

		expect(users.has(BEA)).toBe(false);
		expect(await holders()).toEqual([OLU]);
	});

	it('fails the creation and leaves no row when the account cannot be read again', async () => {
		const tasks = make(async () => {
			if ((await holders()).length > 0) throw new Error('The provider did not answer');
			return true;
		});
		const slot = await tasks.reserveSlot(BEA, 'work');
		await expect(
			slot?.commit({ taskId: 'bea-1', command: 'work-rebuild', ttlMs: 300_000 })
		).rejects.toThrow('The provider did not answer');
		expect(await holders()).toEqual([]);
	});
});
