/**
 * V7's reads and actions are the latest reader's and the operation on screen's (the F7c reviews' N5): an earlier read
 * neither writes nor releases loading, an action for an operation left writes nothing, and nothing polls while acting.
 */

import { describe, expect, it } from 'vitest';
import { Changes } from '../src/changes.js';
import { OperationView } from '../src/operation.js';
import { answer, op } from './operations.js';
import { deferred, ok, settle } from './scripted.js';

describe('V7 when reads and actions overlap', () => {
	it('keeps the latest read, and lets an earlier one neither write nor release loading', async () => {
		const held = deferred();
		const changes = new Changes(held.client);
		const view = new OperationView(held.client, changes);
		const opened = view.open(90);
		await settle();
		const again = view.refresh();
		await settle();
		const [older, newer] = held.waiting('mail-operation-show');
		for (const list of held.waiting('mail-operation-list'))
			list.answer(ok({ operations: [], nextCursor: null }));
		newer?.answer(ok(op(90, 'running', { changed: 1, waiting: 1 })));
		await again;
		expect(view.lines[1]).toBe('Running');
		older?.answer(ok(op(90, 'stopped')));
		await opened;
		expect(view.lines[1]).toBe('Running');
		expect(view.loading).toBe(false);
		expect(view.shouldPoll).toBe(true);
	});

	it('writes nothing for an operation the view has left while acting on it, and never polls while acting', async () => {
		const held = deferred();
		const changes = new Changes(held.client);
		const view = new OperationView(held.client, changes);
		const opened = view.open(90);
		await settle();
		answer(held, 'mail-operation-list', ok({ operations: [], nextCursor: null }));
		answer(held, 'mail-operation-show', ok(op(90, 'running')));
		await opened;
		const acting = view.act();
		await settle();
		expect(view.acting).toBe(true);
		expect(view.shouldPoll).toBe(false);
		view.close();
		const other = view.open(91);
		await settle();
		answer(held, 'mail-operation-list', ok({ operations: [], nextCursor: null }));
		answer(held, 'mail-operation-show', ok(op(91, 'done')));
		await other;
		answer(held, 'mail-operation-cancel', ok({ ...op(90, 'running'), stopping: true }));
		await acting;
		expect(view.operation).toBe(91);
		expect(view.note).toBe('');
		expect(view.action).toBe('undo');
		// The left operation is not read again.
		expect(
			held.calls
				.filter((call) => call.name === 'mail-operation-show')
				.map((call) => call.input.operation)
		).toEqual([90, 91]);
	});
});
