/**
 * F7c's changes against a scripted client (the app's amendment, 4.1, 5.3, 8 and V7): A-T4, one call per account; A-T5,
 * a change or an undo over a limit approved in place (the app's side; the desktop suite's run against the real engine
 * moves to F7e, the amendment's 13); A-T6, Undo, Cancel and Resume.
 */

import { describe, expect, it } from 'vitest';
import {
	accountOf,
	Changes,
	type OperationData,
	partsOf,
	scopesOf,
	targetsOf,
} from '../src/changes.js';
import { mailboxesOf } from '../src/lists.js';
import { actionOf, linesOf, OperationView } from '../src/operation.js';
import { failed, ok, scripted, statusOf } from './scripted.js';

const CHANGES = ['mail-archive', 'mail-label', 'mail-mark', 'mail-trash'];

/** An operation's result, as a change or `mail-operation-show` gives it. */
const op = (
	operation: number,
	state: string,
	extra: Partial<OperationData> = {}
): OperationData => ({
	operation,
	command: 'mail-archive',
	state,
	asked: {},
	messages: 2,
	changed: state === 'done' ? 2 : 0,
	unchanged: 0,
	missing: 0,
	waiting: state === 'done' ? 0 : 2,
	undoOf: null,
	undoneBy: null,
	...extra,
});

/** A proposal's `mail-operation-show`, with its preview's digest. */
const proposal = (operation: number, digest: string, extra: Partial<OperationData> = {}) =>
	ok({
		...op(operation, 'proposed', extra),
		proposal: { proposer: { kind: 'agent', name: 'Loam' } },
		preview: { digest, approvable: true },
	});

const noProposals = ok({ operations: [], nextCursor: null });

/** Every call of a change command: none may name ids of two accounts, or ids without their account. */
function assertNoneSpans(calls: Array<{ name: string; input: Record<string, unknown> }>) {
	for (const call of calls.filter((each) => CHANGES.includes(each.name))) {
		if ('selection' in call.input) {
			expect(call.input.account, call.name).toBeUndefined();
			expect(typeof call.input.expectedCount, call.name).toBe('number');
		} else expect(typeof call.input.account, call.name).toBe('number');
	}
}

describe('A-T4: one call per account', () => {
	it('sends a choice of messages spanning two accounts as one call per account, each naming its account', async () => {
		const { client, calls, named } = scripted({
			'mail-archive': [(input) => ok(op(input.account === 1 ? 31 : 32, 'done'))],
		});
		const changes = new Changes(client);
		const found = await changes.partsOfPicks([
			{ account: 1, message: 7 },
			{ account: 2, message: 8 },
			{ account: 1, message: 3 },
			{ account: null, message: 9 },
		]);
		if (!('parts' in found)) throw new Error('no parts');
		expect(found.leftOut).toBe(1);
		await changes.apply({ kind: 'archive' }, found.parts, found.leftOut);
		expect(named('mail-archive').map((call) => call.input)).toEqual([
			{ messages: [3, 7], account: 1 },
			{ messages: [8], account: 2 },
		]);
		expect(changes.last).toEqual([31, 32]);
		expect(changes.outcomes.map((each) => each.text)).toEqual([
			'Archived 2 messages',
			'Archived 2 messages',
			'1 message no mailbox shows now was left out',
		]);
		assertNoneSpans(calls);
	});

	it("sends threads chosen in the merged inbox as their messages, under each list's account", async () => {
		const { client, calls, named } = scripted({
			'mail-thread-open': [
				(input) =>
					input.thread === 10
						? ok({ thread: 10, messages: [{ message: 10 }, { message: 11 }], nextCursor: null })
						: ok({ thread: 20, messages: [{ message: 20 }], nextCursor: null }),
			],
			'mail-mark': [
				(input) => ok(op(input.account === 1 ? 41 : 42, 'done', { command: 'mail-mark' })),
			],
		});
		const changes = new Changes(client);
		const found = await changes.partsOfPicks([
			{ account: 1, thread: 10 },
			{ account: 2, thread: 20 },
		]);
		if (!('parts' in found)) throw new Error('no parts');
		await changes.apply({ kind: 'read' }, found.parts);
		expect(named('mail-mark').map((call) => call.input)).toEqual([
			{ messages: [10, 11], account: 1, read: true },
			{ messages: [20], account: 2, read: true },
		]);
		assertNoneSpans(calls);
	});

	it('makes "all of these" one selection per account, each change stating its own count', async () => {
		let next = 100;
		const { client, calls, named } = scripted({
			'mail-selection-create': [
				(input) => ok({ selection: next++, count: input.account === 1 ? 120 : 3 }),
			],
			'mail-trash': [
				(input) => ok(op(Number(input.selection) + 100, 'done', { command: 'mail-trash' })),
			],
		});
		const changes = new Changes(client);
		expect(
			await changes.selectAll([
				{ account: 1, query: { mailbox: 1 } },
				{ account: 2, query: { mailbox: 20 } },
			])
		).toBeNull();
		expect(named('mail-selection-create').map((call) => call.input)).toEqual([
			{ mailbox: 1, account: 1 },
			{ mailbox: 20, account: 2 },
		]);
		expect(changes.selectedCount).toBe(123);
		await changes.apply({ kind: 'trash' }, changes.selected);
		expect(named('mail-trash').map((call) => call.input)).toEqual([
			{ selection: 100, expectedCount: 120 },
			{ selection: 101, expectedCount: 3 },
		]);
		// A selection is acted on once.
		expect(changes.selected).toEqual([]);
		assertNoneSpans(calls);
	});

	it('takes "all of these" from the view\'s own query, one per account, and offers Move only within one account', () => {
		const status = statusOf([1, 1, 5], [2, 20, 21]);
		// A list leaves out the threads a snooze holds, and so does its "all of these" (E9).
		expect(scopesOf({ view: 'inbox' }, status, '')).toEqual([
			{ account: 1, query: { mailbox: 1, snoozed: false } },
			{ account: 2, query: { mailbox: 20, snoozed: false } },
		]);
		expect(scopesOf({ view: 'mailbox', mailbox: 21, snoozed: false }, status, '')).toEqual([
			{ account: 2, query: { mailbox: 21, snoozed: false } },
		]);
		expect(scopesOf({ view: 'mailbox', mailbox: 21, snoozed: true }, status, '')).toEqual([]);
		expect(scopesOf({ view: 'search' }, status, 'Thursday')).toEqual([
			{ account: 1, query: { text: 'Thursday' } },
			{ account: 2, query: { text: 'Thursday' } },
		]);
		expect(scopesOf({ view: 'thread', thread: 3 }, status, '')).toEqual([]);
		expect(accountOf([2, 2])).toBe(2);
		expect(accountOf([1, 2])).toBeNull();
		expect(accountOf([null])).toBeNull();
		expect(accountOf([])).toBeNull();
		const withSent = {
			...status,
			accounts: status.accounts.map((account) =>
				account.account === 2
					? { ...account, mailboxes: [...account.mailboxes, { mailbox: 22, role: 'sent' }] }
					: account
			),
		};
		expect(targetsOf(mailboxesOf(withSent), 2).map((each) => each.mailbox)).toEqual([20, 21]);
		expect(targetsOf(mailboxesOf(withSent), null)).toEqual([]);
	});

	it('splits one account past 200 ids into calls of 200, never joining two accounts', () => {
		const many = Array.from({ length: 450 }, (_, index) => index + 1);
		const { parts } = partsOf([
			{ account: 2, messages: many },
			{ account: 1, messages: [5, 5] },
		]);
		expect(
			parts.map((part) => [part.account, 'messages' in part ? part.messages.length : 0])
		).toEqual([
			[1, 1],
			[2, 200],
			[2, 200],
			[2, 50],
		]);
	});

	it("says a selection that changed in the engine's words and offers a new one", async () => {
		const { client } = scripted({
			'mail-archive': [
				failed('SELECTION_MISMATCH', 'the selection holds 119 messages, not the 120 stated'),
			],
		});
		const changes = new Changes(client);
		await changes.apply({ kind: 'archive' }, [{ account: 1, selection: 5, count: 120 }]);
		expect(changes.outcomes).toEqual([
			{
				operation: null,
				text: 'Not done: These messages changed: the selection holds 119 messages, not the 120 stated',
				tone: 'danger',
			},
		]);
		expect(changes.last).toEqual([]);
	});

	it('shows SELECTION_SPANS_ACCOUNTS, which the app never causes, as a defect in the engine words', async () => {
		const { client } = scripted({
			'mail-archive': [
				failed('SELECTION_SPANS_ACCOUNTS', 'an agent cannot change mail in more than one account'),
			],
		});
		const changes = new Changes(client);
		await changes.apply({ kind: 'archive' }, [{ account: 1, messages: [7] }]);
		expect(changes.outcomes[0]?.text).toBe(
			"Not done: Mail couldn't do that: an agent cannot change mail in more than one account"
		);
	});
});

describe('A-T5: a change over a limit, approved in place', () => {
	it('offers a proposed change with its preview, and approves it once with its digest', async () => {
		const { client, named } = scripted({
			'mail-trash': [ok(op(50, 'proposed', { command: 'mail-trash', messages: 120 }))],
			'mail-operation-show': [
				proposal(50, 'd1', { command: 'mail-trash', messages: 120 }),
				proposal(50, 'd1', { command: 'mail-trash', messages: 120 }),
			],
			'mail-operation-approve': [ok(op(50, 'running', { command: 'mail-trash', messages: 120 }))],
		});
		const changes = new Changes(client);
		await changes.apply({ kind: 'trash' }, [{ account: 1, selection: 4, count: 120 }]);
		expect(changes.last).toEqual([]);
		expect(changes.waiting).toEqual([
			{
				operation: 50,
				text: 'Move to the trash 120 messages, over what an agent may change alone; proposed by an agent (Loam)',
				digest: 'd1',
				asking: false,
				notification: null,
				note: 'Waiting for your approval',
			},
		]);
		await changes.approve(50);
		expect(named('mail-operation-approve').map((call) => call.input)).toEqual([
			{ operation: 50, digest: 'd1' },
		]);
		expect(changes.waiting).toEqual([]);
		expect(changes.outcomes.at(-1)?.text).toBe(
			'Approved: Move to the trash 120 messages: running, see its progress'
		);
		// The approved change is the last action's, for Undo.
		expect(changes.last).toEqual([50]);
	});

	it('leaves a declined approval waiting, and asks nothing again', async () => {
		const { client, named } = scripted({
			'mail-operation-show': [proposal(50, 'd1')],
			'mail-operation-approve': [failed('CONFIRMATION_DECLINED', 'The person declined')],
		});
		const changes = new Changes(client);
		await changes.offer(50);
		await changes.approve(50);
		expect(named('mail-operation-approve')).toHaveLength(1);
		expect(changes.waiting.map((each) => [each.operation, each.note, each.asking])).toEqual([
			[50, 'Not approved', false],
		]);
	});

	it('reads an answer given in the inbox by confirmation-get, and one asked in the shell by the operation', async () => {
		const { client, named } = scripted({
			'mail-operation-show': [
				proposal(50, 'd1'),
				proposal(51, 'd2'),
				proposal(50, 'd1'),
				proposal(51, 'd2'),
				ok(op(51, 'done')),
			],
			'mail-operation-approve': [
				failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n_1' } }),
				failed('CONFIRMATION_PENDING', 'waits in the shell', { details: { overlay: 'o_1' } }),
			],
			'confirmation-get': [ok({ state: 'confirmed', result: ok(op(50, 'done')) })],
		});
		const changes = new Changes(client);
		await changes.offer(50);
		await changes.offer(51);
		await changes.approve(50);
		expect(changes.waiting.find((each) => each.operation === 50)?.note).toBe(
			'Waiting for your answer in the inbox'
		);
		await changes.approve(51);
		expect(changes.waiting.find((each) => each.operation === 51)?.note).toBe('Answer it in Loam');
		await changes.refresh();
		expect(named('confirmation-get').map((call) => call.input)).toEqual([{ notification: 'n_1' }]);
		expect(changes.waiting).toEqual([]);
		expect(changes.outcomes.map((each) => each.text)).toEqual([
			'Approved: Archived 2 messages',
			'Approved: Archived 2 messages',
		]);
	});

	it('reads a proposal that changed since the person looked again, with its new digest', async () => {
		const { client } = scripted({
			'mail-operation-show': [proposal(50, 'd1'), proposal(50, 'd1'), proposal(50, 'd2')],
			'mail-operation-approve': [failed('MOUNT_PREVIEW_CHANGED', 'changed')],
		});
		const changes = new Changes(client);
		await changes.offer(50);
		await changes.approve(50);
		expect(changes.waiting.map((each) => [each.digest, each.note, each.asking])).toEqual([
			['d2', 'This changed since you looked', false],
		]);
	});

	it('offers an undo over a limit the same way', async () => {
		const { client, named } = scripted({
			'mail-archive': [ok(op(60, 'done', { messages: 120 }))],
			'mail-operation-undo': [
				ok(op(61, 'proposed', { command: 'mail-operation-undo', undoOf: 60, messages: 120 })),
			],
			'mail-operation-show': [
				proposal(61, 'u1', { command: 'mail-operation-undo', undoOf: 60, messages: 120 }),
			],
			'mail-operation-approve': [
				ok(op(61, 'done', { command: 'mail-operation-undo', undoOf: 60 })),
			],
		});
		const changes = new Changes(client);
		await changes.apply({ kind: 'archive' }, [{ account: 1, selection: 4, count: 120 }]);
		await changes.undo();
		expect(changes.waiting.map((each) => each.text)).toEqual([
			'Undo change 60, putting back 120 messages, over what an agent may change alone; proposed by an agent (Loam)',
		]);
		await changes.approve(61);
		expect(named('mail-operation-approve').map((call) => call.input)).toEqual([
			{ operation: 61, digest: 'u1' },
		]);
		// An approved undo is not itself undone by the next Undo.
		expect(changes.last).toEqual([]);
	});
});

describe('A-T6: Undo, cancel and resume', () => {
	it('undoes every operation the last action made, and then has nothing left to undo', async () => {
		const { client, named } = scripted({
			'mail-label': [
				(input) => ok(op(input.account === 1 ? 70 : 71, 'done', { command: 'mail-label' })),
			],
			'mail-operation-undo': [
				(input) =>
					ok(
						op(Number(input.operation) + 10, 'done', {
							command: 'mail-operation-undo',
							undoOf: Number(input.operation),
						})
					),
			],
		});
		const changes = new Changes(client);
		await changes.apply({ kind: 'move', mailbox: 5 }, [
			{ account: 1, messages: [1] },
			{ account: 2, messages: [2] },
		]);
		expect(named('mail-label').map((call) => call.input.mailbox)).toEqual([5, 5]);
		await changes.undo();
		expect(named('mail-operation-undo').map((call) => call.input)).toEqual([
			{ operation: 70 },
			{ operation: 71 },
		]);
		expect(changes.outcomes.map((each) => each.text)).toEqual([
			'Undone, put back 2 messages',
			'Undone, put back 2 messages',
		]);
		expect(changes.last).toEqual([]);
	});

	it("words a second undo's refusal from what the operation and the proposals say", async () => {
		const refusal = failed('INVALID_INPUT', 'operation 70 was undone already, by operation 80');
		const cases: Array<[unknown, unknown, string]> = [
			[ok(op(70, 'done', { undoneBy: 80 })), noProposals, 'Not undone: Already undone'],
			[ok(op(70, 'stopped')), noProposals, 'Not undone: Finish this first: it stopped part-way'],
			[
				ok(op(70, 'done')),
				ok({ operations: [op(81, 'proposed', { undoOf: 70 })], nextCursor: null }),
				'Not undone: An undo of this is waiting for your approval',
			],
		];
		for (const [shown, proposals, words] of cases) {
			const { client } = scripted({
				'mail-operation-undo': [refusal],
				'mail-operation-show': [shown as never],
				'mail-operation-list': [proposals as never],
			});
			const changes = new Changes(client);
			const said = await changes.undoOne(70);
			expect(changes.outcomes.at(-1)?.text).toBe(words);
			expect(said?.code).toBe('INVALID_INPUT');
		}
	});

	it('offers one action from the operation and the proposals list (V7)', () => {
		expect(actionOf(op(1, 'stopped'), false)).toBe('resume');
		expect(actionOf(op(1, 'done'), false)).toBe('undo');
		expect(actionOf(op(1, 'done'), true)).toBe('none');
		expect(actionOf(op(1, 'done', { undoneBy: 2 }), false)).toBe('none');
		expect(actionOf(op(1, 'running'), false)).toBe('cancel');
		expect(actionOf(op(1, 'proposed'), false)).toBe('approve');
		expect(actionOf(op(1, 'dismissed'), false)).toBe('none');
		expect(linesOf(op(1, 'done'), true)).toEqual([
			'Archive 2 messages',
			'Done',
			'Places: 2 changed',
			'An undo of this is waiting for your approval',
		]);
	});

	it('shows a change that outlasts its call, cancels it after the batch in hand and resumes it to its end', async () => {
		const big = { messages: 1200, changed: 0, waiting: 1200 };
		const { client, named } = scripted({
			'mail-archive': [ok(op(90, 'running', big))],
			'mail-operation-show': [
				ok(op(90, 'running', { ...big, changed: 400, waiting: 800 })),
				ok(op(90, 'stopped', { ...big, changed: 500, waiting: 700 })),
				ok(op(90, 'running', { ...big, changed: 600, waiting: 600 })),
				ok(op(90, 'done', { ...big, changed: 1200, waiting: 0 })),
			],
			'mail-operation-list': [noProposals],
			'mail-operation-cancel': [ok({ ...op(90, 'running', big), stopping: true })],
			'mail-operation-resume': [ok(op(90, 'running', { ...big, changed: 500, waiting: 700 }))],
		});
		const changes = new Changes(client);
		await changes.apply({ kind: 'archive' }, [{ account: 1, selection: 3, count: 1200 }]);
		expect(changes.outcomes[0]?.text).toBe('Archive 1200 messages: running, see its progress');
		const view = new OperationView(client, changes);
		await view.open(90);
		expect(view.running).toBe(true);
		expect(view.lines).toEqual([
			'Archive 1200 messages',
			'Running',
			'Places: 400 changed, 800 still to do',
		]);
		expect(view.action).toBe('cancel');
		await view.act();
		expect(named('mail-operation-cancel').map((call) => call.input)).toEqual([{ operation: 90 }]);
		expect(view.note).toBe('It stops after the batch in hand');
		expect(view.action).toBe('resume');
		await view.act();
		expect(named('mail-operation-resume').map((call) => call.input)).toEqual([{ operation: 90 }]);
		expect(view.action).toBe('cancel');
		await view.refresh();
		expect(view.lines[1]).toBe('Done');
		expect(view.action).toBe('undo');
	});

	it('offers a proposed operation in V7 for approval in place', async () => {
		const { client } = scripted({
			'mail-operation-show': [proposal(95, 'd9')],
			'mail-operation-list': [noProposals],
		});
		const changes = new Changes(client);
		const view = new OperationView(client, changes);
		await view.open(95);
		expect(view.action).toBe('approve');
		expect(changes.waiting.map((each) => [each.operation, each.digest])).toEqual([[95, 'd9']]);
	});
});
