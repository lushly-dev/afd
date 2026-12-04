/**
 * V1's sends of unknown outcome (the app's amendment, section 4; job 10; E7; A-T15's app half; step F7i): each row of
 * `mail-status`'s `outbound.unknownSends` named by its draft, or reply set and reply, and account, with what each answer
 * does said before the person presses it; "It went" and "It did not go" call `mail-outbound-settle { outbound, went }`
 * and nothing else; a settled row is never offered again; and a draft settled as not gone opens again, its next Send a
 * new confirmation by the new revision. (A-T15's desktop half needs a send made unknown in the engine's test world,
 * which `loam-mail test-world` cannot do; the engine's `f7h_*` tests cover the engine half.)
 */

import { describe, expect, it } from 'vitest';
import { Sends } from '../src/draft-send.js';
import { DraftsView } from '../src/drafts.js';
import type { Status } from '../src/lists.js';
import { settledInto, type UnknownSend, UnknownSends, unknownRowOf } from '../src/outbound.js';
import { Reply } from '../src/reply.js';
import { draftData, held } from './draft-fixtures.js';
import { failed, ok, scripted, settle } from './scripted.js';

const addresses = new Map([
	[1, 'me@example.com'],
	[2, 'work@example.org'],
]);

const send = (
	outbound: number,
	extra: Partial<UnknownSend> = {}
): UnknownSend & { outbound: number } => ({
	outbound,
	draft: 5,
	revision: 3,
	replyset: null,
	reply: null,
	account: 1,
	kind: 'draft',
	recipients: 2,
	startedAt: 1_764_800_000_000,
	finishedAt: null,
	...extra,
});

const statusResult = (sends: UnknownSend[], unknown = sends.length) =>
	ok({ accounts: [], outbound: { sending: 0, unknown, unknownSends: sends } });

const statusWith = (sends: UnknownSend[], unknown = sends.length) =>
	({ accounts: [], outbound: { sending: 0, unknown, unknownSends: sends } }) as unknown as Status;

describe('V1: sends of unknown outcome', () => {
	it('names each by its draft, or its reply set and reply, and its account, and says what each answer does', () => {
		const draft = unknownRowOf(send(7), addresses);
		expect(draft.title).toBe('Draft 5, send 7');
		expect(draft.about).toMatch(/^From me@example\.com · to 2 recipients · handed over /);
		expect(draft.draft).toBe(5);
		expect(draft.caution).toBe(
			'Check your sent mail first. "It went" cannot be undone: Mail marks it sent and never sends it again. "It did not go" opens the draft again at a new revision, and Send asks you again'
		);
		const reply = unknownRowOf(
			send(8, { kind: 'replyset', draft: null, replyset: 4, reply: 11, account: 2 }),
			addresses
		);
		expect(reply.title).toBe('Reply 11 of reply set 4, send 8');
		expect(reply.about).toMatch(/^From work@example\.org/);
		expect(reply.draft).toBeNull();
		const unsubscribe = unknownRowOf(
			send(9, { kind: 'unsubscribe', draft: null, account: 3 }),
			addresses
		);
		expect(unsubscribe.title).toBe('An unsubscribe, send 9');
		expect(unsubscribe.about).toMatch(/^From account 3 · handed over /);
		expect(unsubscribe.caution).toMatch(
			/^Watch whether the list still writes to you\. "It went" cannot be undone/
		);
	});

	it('says when mail-status lists fewer than there are', () => {
		const view = new UnknownSends(scripted({}).client);
		view.take(statusWith([send(7)], 3), addresses);
		expect(view.more).toBe(
			'The newest 1 of 3 sends whose outcome is not known; settle these, and the rest come next'
		);
	});

	it('"It went" calls mail-outbound-settle and nothing else, and the row is never offered again', async () => {
		const { client, calls } = scripted({
			'mail-outbound-settle': [
				ok({
					outbound: 7,
					kind: 'draft',
					state: 'sent',
					draft: { draft: 5, state: 'sent', revision: 4 },
				}),
			],
		});
		const view = new UnknownSends(client);
		const before = statusWith([send(7), send(8, { draft: 6 })]);
		view.take(before, addresses);
		const settled = await view.settle(7, true);
		expect(calls).toEqual([{ name: 'mail-outbound-settle', input: { outbound: 7, went: true } }]);
		expect(settled?.draft?.state).toBe('sent');
		expect(view.outcome).toBe('You said it went: Mail marked it sent and never sends it again');
		expect(view.rows.map((row) => row.outbound)).toEqual([8]);
		// A status read that began before the settle still lists it: it is not offered again.
		view.take(before, addresses);
		expect(view.rows.map((row) => row.outbound)).toEqual([8]);
		expect(view.acting).toBe(false);
	});

	it('"It did not go" says what it reopens, by kind', async () => {
		for (const [kind, words] of [
			[
				'draft',
				'You said it did not go: the draft is open again at a new revision, and Send asks you again',
			],
			[
				'replyset',
				"You said it did not go: the reply goes with its set's next send, which asks you again",
			],
			[
				'unsubscribe',
				'You said it did not go: nothing was reopened; unsubscribe again to ask again',
			],
		] as const) {
			const { client } = scripted({ 'mail-outbound-settle': [ok({ outbound: 7, kind })] });
			const view = new UnknownSends(client);
			view.take(statusWith([send(7, { kind })]), addresses);
			await view.settle(7, false);
			expect(view.outcome, kind).toBe(words);
		}
	});

	it('a send settled elsewhere (INVALID_INPUT) leaves the list; FORBIDDEN keeps it with why', async () => {
		const { client } = scripted({
			'mail-outbound-settle': [
				failed('INVALID_INPUT', 'not unknown'),
				failed('FORBIDDEN', 'approver only'),
			],
		});
		const view = new UnknownSends(client);
		view.take(statusWith([send(7), send(8)]), addresses);
		expect(await view.settle(7, true)).toBeNull();
		expect(view.outcome).toBe('This send was already settled');
		expect(view.rows.map((row) => row.outbound)).toEqual([8]);
		expect(await view.settle(8, true)).toBeNull();
		expect(view.rows[0]?.note).toBe(
			'Not settled: Only you can settle a send whose outcome is not known, and Mail did not take this as yours'
		);
		expect(view.rows[0]?.acting).toBe(false);
	});

	it('one settle at a time: a second press while one runs calls nothing', async () => {
		const answer = held();
		const { client, named } = scripted({ 'mail-outbound-settle': [answer.answer] });
		const view = new UnknownSends(client);
		view.take(statusWith([send(7), send(8)]), addresses);
		const first = view.settle(7, true);
		await settle();
		expect(view.rows.find((row) => row.outbound === 7)?.note).toBe('Settling');
		expect(await view.settle(8, false)).toBeNull();
		answer.release(ok({ outbound: 7, kind: 'draft' }));
		await first;
		expect(named('mail-outbound-settle')).toHaveLength(1);
		expect(view.acting).toBe(false);
	});

	it('A-T15: a draft settled as not gone opens again, and its next Send is a new confirmation by the new revision', async () => {
		const { client, named } = scripted({
			'mail-outbound-settle': [
				ok({
					outbound: 7,
					kind: 'draft',
					state: 'failed',
					draft: { draft: 5, state: 'open', revision: 4 },
				}),
			],
			'mail-draft-show': [ok(draftData(5, 3, { state: 'unknown' })), ok(draftData(5, 4))],
			'mail-draft-send': [failed('CONFIRMATION_DECLINED')],
		});
		const sends = new Sends(client);
		const drafts = new DraftsView(
			client,
			() => {},
			() => {},
			sends
		);
		await drafts.openDraft(5);
		expect(drafts.editable).toBe(false);
		const view = new UnknownSends(client);
		view.take(statusWith([send(7)]), addresses);
		const settled = await view.settle(7, false);
		if (settled) settledInto(settled, false, { sends, drafts });
		await settle();
		expect(drafts.draft?.revision).toBe(4);
		expect(drafts.editable).toBe(true);
		await drafts.send();
		expect(named('mail-draft-show').at(-1)?.input).toEqual({ draft: 5, revision: 4 });
		expect(named('mail-draft-send').map((call) => call.input)).toEqual([{ draft: 5, revision: 4 }]);
	});

	it('shows the attempt id in each row title so two alike are told apart', () => {
		const one = unknownRowOf(send(21, { kind: 'unsubscribe', draft: null }), addresses);
		const two = unknownRowOf(send(22, { kind: 'unsubscribe', draft: null }), addresses);
		expect(one.about).toBe(two.about);
		expect(one.title).not.toBe(two.title);
		expect(two.title).toContain('22');
	});

	it('a lost settle is unconfirmed until mail-status says whether it was taken', async () => {
		const { client, named } = scripted({
			'mail-outbound-settle': [failed('MOUNT_UNREACHABLE', 'gone')],
			'mail-status': [statusResult([send(7)])],
		});
		const view = new UnknownSends(client);
		view.take(statusWith([send(7)]), addresses);
		const answer = view.settle(7, true);
		await settle();
		await answer;
		// Checked before it is offered again: still listed, so Mail did not take it.
		expect(named('mail-status')).toHaveLength(1);
		expect(view.rows[0]?.unconfirmed).toBe(false);
		expect(view.rows[0]?.note).toBe(
			'Mail did not take your answer: it still holds this send as not known. Settle it again'
		);
		expect(view.outstanding).toBe(false);
	});

	it('a lost settle Mail took is dropped once mail-status no longer lists it, and offers nothing meanwhile', async () => {
		const { client, named } = scripted({
			'mail-outbound-settle': [failed('MOUNT_UNREACHABLE', 'gone')],
			'mail-status': [failed('MOUNT_UNREACHABLE', 'gone'), statusResult([])],
		});
		const view = new UnknownSends(client);
		view.take(statusWith([send(7)]), addresses);
		await view.settle(7, true);
		expect(view.rows[0]?.unconfirmed).toBe(true);
		expect(view.rows[0]?.note).toMatch(
			/^Not confirmed: whether Mail took your answer is not known/
		);
		expect(view.outstanding).toBe(true);
		// Offered nothing while unconfirmed, even after a status read from before the settle.
		view.take(statusWith([send(7)]), addresses);
		expect(await view.settle(7, false)).toBeNull();
		expect(named('mail-outbound-settle')).toHaveLength(1);
		await view.recheck();
		expect(view.rows).toEqual([]);
		expect(view.outcome).toBe('This send is settled: Mail no longer holds it as not known');
		expect(view.outstanding).toBe(false);
	});

	it('settledInto tells the shared record, V8 and the reply the settled revision', async () => {
		const { client } = scripted({
			'mail-draft-show': [ok(draftData(5, 3, { state: 'unknown' })), ok(draftData(5, 4))],
		});
		const sends = new Sends(client);
		const told: Array<[string, number, number]> = [];
		const reply = new Reply(client, () => {}, sends);
		settledInto(
			{ outbound: 7, kind: 'draft', draft: { draft: 5, state: 'open', revision: 4 } },
			false,
			{
				sends,
				drafts: { settled: (draft, revision) => told.push(['drafts', draft, revision]) },
				reply: { settled: (draft, revision) => told.push(['reply', draft, revision]) },
			}
		);
		expect(told).toEqual([
			['drafts', 5, 4],
			['reply', 5, 4],
		]);
		expect(sends.get(5)).toMatchObject({ revision: 4, kind: 'said' });
		// A settle with no draft (an unsubscribe) tells nobody.
		settledInto({ outbound: 8, kind: 'unsubscribe', draft: null }, true, {
			sends,
			reply: { settled: () => told.push(['reply', 0, 0]) },
		});
		expect(told).toHaveLength(2);
		expect(reply.phase).toBe('empty');
	});
});

describe('V1: a lost settle found settled (F7i second review)', () => {
	it('a lost settle found settled says only that it is settled, not which answer Mail took', async () => {
		const { client } = scripted({
			'mail-outbound-settle': [failed('MOUNT_UNREACHABLE', 'gone')],
			'mail-status': [statusResult([])],
		});
		const view = new UnknownSends(client);
		view.take(statusWith([send(7)]), addresses);
		await view.settle(7, true);
		expect(view.rows).toEqual([]);
		expect(view.outcome).toBe('This send is settled: Mail no longer holds it as not known');
		expect(view.outcome).not.toMatch(/took your answer/);
	});
});
