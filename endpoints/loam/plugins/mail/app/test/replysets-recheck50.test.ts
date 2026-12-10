/**
 * V9's late answers against the set they were for, and the lost Saves' notice after typing (F7k re-check 50, step F7k,
 * #4308): findings 315 to 317, each named `recheck N:` so one `-t` pattern selects it. A lost Save's outcome is its own
 * set's, never said on another set at the same revision and copy; the editor's notice says the outcomes again once a
 * field is typed back to what was submitted; and a Cancel's conflict says nothing beside a set a read already moved on.
 * Finding 318 is `recheck 304:` in `replysets-recheck47.test.ts`.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import type { MailClient } from '../src/reply.js';
import { clockOf } from '../src/replyset-words.js';
import { ReplySetsView } from '../src/replysets.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, previewIds } from './replyset-kit.js';
import { type Answer, failed, ok, scripted } from './scripted.js';

const AT = new Date(2026, 11, 6, 10, 0).getTime();
const NONE = `Loam didn’t get a usable answer from Mail at ${clockOf(AT, AT)}.`;
const SAVE = 'Whether this was saved is not known. Saving again reports a conflict if it was';
const inbox = failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } });

/** Let every answer already given run on. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * V9 on a scripted client and the test's clock. Sets 1 and 2 are both at revision 4, of the same `createdAt`; each read
 * answers `shown[id]`, and each command held waits until released.
 */
function viewOf(answers: Record<string, Answer[]> = {}) {
	const shown: Record<number, CommandResult<unknown>> = {
		1: ok(replysetData(1, 4, written(3))),
		2: ok(replysetData(2, 4, written(3))),
	};
	const script = scripted({
		'mail-replyset-show': [(input) => shown[input.replyset as number] ?? failed('NOT_FOUND')],
		'mail-replyset-list': [ok({ replysets: [], nextCursor: null })],
		'mail-replyset-part-preview': [ok(partPreview(1, 4, written(2)))],
		...answers,
	});
	const held: Array<{ name: string; answer: (result: CommandResult<unknown>) => void }> = [];
	const hold = new Set<string>();
	const client: MailClient = {
		call<T>(name: string, input?: unknown) {
			if (hold.has(name))
				return new Promise<CommandResult<T>>((resolve) => {
					held.push({ name, answer: (result) => resolve(result as CommandResult<T>) });
				});
			return script.client.call<T>(name, input);
		},
	};
	/** Answers the first call still held of `name`. */
	const release = (name: string, result: CommandResult<unknown>) => {
		const index = held.findIndex((each) => each.name === name);
		const [call] = held.splice(index, 1);
		call?.answer(result);
	};
	const view = new ReplySetsView(
		client,
		() => {},
		() => AT,
		() => {}
	);
	return { ...script, view, shown, hold, release };
}

describe('V9: a late Save answer for another set (F7k re-check 50)', () => {
	it('recheck 315: is said only on the set it was submitted to, never on one at the same revision and copy', async () => {
		const savedTwo = replysetData(2, 5, [
			{ reply: 1, text: 'Yes.' },
			{ reply: 2, text: 'Two.' },
			...written(1, 3),
		]);
		const { view, shown, hold, release } = viewOf({ 'mail-replyset-update': [ok(savedTwo)] });
		// Reply 1 of set 1 is saved; its answer is late, and arrives once the person is on set 2.
		await view.openSet(1);
		view.typeReply(1, 'One.');
		hold.add('mail-replyset-update');
		const saving = view.saveReply(1);
		hold.clear();
		await view.openSet(2);
		release('mail-replyset-update', failed('MOUNT_TIMEOUT'));
		await saving;
		expect(view.notice).toBeNull();
		// On set 2, the same reply typed with the same text, and another reply saved: set 1's outcome is not said here.
		view.typeReply(1, 'One.');
		expect(view.notice).toBeNull();
		view.typeReply(2, 'Two.');
		shown[2] = ok(savedTwo);
		expect(await view.saveReply(2)).toBe(true);
		expect(view.notice?.text ?? '').not.toMatch(/saved is not known/);
	});
});

describe('V9: a field typed back to what its lost Save submitted (F7k re-check 50)', () => {
	it('recheck 316: says its outcome again in an empty notice slot, as after a Save', async () => {
		const { view } = viewOf({ 'mail-replyset-update': [failed('MOUNT_TIMEOUT')] });
		await view.openSet(1);
		view.typeReply(1, 'One.');
		expect(await view.saveReply(1)).toBe(false);
		expect(view.notice?.text).toBe(`Reply 1: ${NONE} ${SAVE}`);
		view.typeReply(1, 'Yes.');
		expect(view.notice).toBeNull();
		view.typeReply(1, 'One.');
		expect(view.notice?.text).toBe(`Reply 1: ${NONE} ${SAVE}`);
	});
});

describe('V9: a Cancel that met a change (F7k re-check 50)', () => {
	it('recheck 317: says nothing beside a set a read already showed at another revision', async () => {
		const { view, hold, release } = viewOf({
			'mail-replyset-part-send': [inbox],
			'mail-replyset-update': [failed('REPLYSET_CHANGED', 'changed')],
		});
		await view.openSet(1);
		await previewIds(view, [1, 2]);
		await actIds(view, [1, 2]);
		expect(view.canCancel).toBe(true);
		// A refresh is in flight as the person cancels: it returns revision 5 first.
		hold.add('mail-replyset-show');
		const refreshing = view.refresh();
		hold.add('mail-replyset-update');
		const cancelling = view.cancelSend();
		release('mail-replyset-show', ok(replysetData(1, 5, written(3))));
		await settle();
		expect(view.set?.revision).toBe(5);
		// Then the Cancel meets the change, and its read again times out.
		release('mail-replyset-update', failed('REPLYSET_CHANGED', 'changed'));
		await settle();
		release('mail-replyset-show', failed('MOUNT_TIMEOUT'));
		await Promise.all([refreshing, cancelling]);
		expect(view.set?.revision).toBe(5);
		expect(view.notice?.text ?? '').not.toMatch(/Check again to see the set/);
	});
});
