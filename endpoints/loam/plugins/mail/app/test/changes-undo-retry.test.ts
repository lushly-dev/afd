/** An undo that never reached the provider can be asked for again. */

import { describe, expect, it } from 'vitest';
import { Changes } from '../src/changes.js';
import { answer, op } from './operations.js';
import { deferred, failed, ok, scripted } from './scripted.js';

const undone = ok(op(80, 'done', { command: 'mail-operation-undo', undoOf: 70 }));

async function archived(answers: Parameters<typeof scripted>[0]['x']) {
	const { client, named } = scripted({
		'mail-archive': [ok(op(70, 'done'))],
		'mail-operation-undo': answers,
	});
	const changes = new Changes(client);
	await changes.apply({ kind: 'archive' }, [{ account: 1, messages: [1] }]);
	return { changes, undos: () => named('mail-operation-undo').length };
}

describe('Undo after a failure that may pass', () => {
	it('leaves nothing to undo once the undo ran', async () => {
		const { changes, undos } = await archived([undone]);
		await changes.undo();
		await changes.undo();
		expect(undos()).toBe(1);
	});

	it('undoes the change on a second press when the first could not reach the provider', async () => {
		const { changes, undos } = await archived([
			failed('PROVIDER_UNAVAILABLE', 'offline', { retryable: true }),
			undone,
		]);
		await changes.undo();
		expect(changes.outcomes[0]?.text).toBe("Not undone: Your mail provider can't be reached");
		await changes.undo();
		expect(undos()).toBe(2);
	});

	it('keeps only the operation whose undo failed for the next press', async () => {
		let offline = true;
		const { client, named } = scripted({
			'mail-archive': [(input) => ok(op(input.account === 1 ? 70 : 71, 'done'))],
			'mail-operation-undo': [
				({ operation }) =>
					operation === 70 && offline
						? failed('PROVIDER_UNAVAILABLE', 'offline', { retryable: true })
						: ok(op(80, 'done', { command: 'mail-operation-undo', undoOf: Number(operation) })),
			],
		});
		const changes = new Changes(client);
		await changes.apply({ kind: 'archive' }, [
			{ account: 1, messages: [1] },
			{ account: 2, messages: [2] },
		]);
		await changes.undo();
		expect(changes.last).toEqual([70]);
		offline = false;
		await changes.undo();
		expect(named('mail-operation-undo').map((call) => call.input.operation)).toEqual([70, 71, 70]);
		expect(changes.last).toEqual([]);
	});

	it('leaves nothing to undo after a refusal that cannot pass', async () => {
		const { client, named } = scripted({
			'mail-archive': [ok(op(70, 'done'))],
			'mail-operation-undo': [failed('INVALID_INPUT', 'operation 70 was undone already')],
			'mail-operation-list': [ok({ operations: [], nextCursor: null })],
			'mail-operation-show': [ok(op(70, 'done', { undoneBy: 80 }))],
		});
		const changes = new Changes(client);
		await changes.apply({ kind: 'archive' }, [{ account: 1, messages: [1] }]);
		await changes.undo();
		expect(changes.outcomes[0]?.text).toBe('Not undone: Already undone');
		await changes.undo();
		expect(named('mail-operation-undo')).toHaveLength(1);
	});

	it('undoes the change on a second press when the first found five changes waiting for approval', async () => {
		const { changes, undos } = await archived([failed('POLICY_LIMIT', 'five waiting'), undone]);
		await changes.undo();
		expect(changes.outcomes).toEqual([
			{
				operation: 70,
				text: 'Not undone: Five changes are already waiting for your approval',
				tone: 'danger',
				offer: 'waiting',
			},
		]);
		await changes.undo();
		expect(undos()).toBe(2);
		expect(changes.last).toEqual([]);
	});

	it('leaves nothing to undo when an undo of the change already waits for approval', async () => {
		const { client, named } = scripted({
			'mail-archive': [ok(op(70, 'done'))],
			'mail-operation-undo': [failed('INVALID_INPUT', 'an undo of operation 70 already waits')],
			'mail-operation-list': [
				ok({
					operations: [op(80, 'proposed', { command: 'mail-operation-undo', undoOf: 70 })],
					nextCursor: null,
				}),
			],
		});
		const changes = new Changes(client);
		await changes.apply({ kind: 'archive' }, [{ account: 1, messages: [1] }]);
		await changes.undo();
		expect(changes.outcomes[0]).toMatchObject({
			text: 'Not undone: An undo of this is waiting for your approval',
			offer: 'waiting',
		});
		await changes.undo();
		expect(named('mail-operation-undo')).toHaveLength(1);
	});

	it('does not put a failed undo in the set an approval started meanwhile', async () => {
		const held = deferred();
		const changes = new Changes(held.client);
		const applying = changes.apply({ kind: 'archive' }, [{ account: 1, messages: [1] }]);
		answer(held, 'mail-archive', ok(op(70, 'done')));
		await applying;
		const undoing = changes.undo();
		changes.settle(99, op(99, 'done'));
		answer(held, 'mail-operation-undo', failed('PROVIDER_UNAVAILABLE', 'offline'));
		await undoing;
		expect(changes.last).toEqual([99]);
	});
});
