/**
 * V6, Waiting for you (the app's amendment, section 4; jobs 1, 10 and 11; step F7e):
 * proposals with preview, Approve (5.3 outcomes) and Dismiss (E4); sender suggestions with Dismiss (E4);
 * proposed stories with Dismiss (job 11); V1 counts; partial read failures; concurrency and close guards.
 */

import { describe, expect, it } from 'vitest';
import { Changes } from '../src/changes.js';
import { Lists, summaryOf } from '../src/lists.js';
import { WaitingView } from '../src/waiting.js';
import { failed, ok, scripted, statusOf } from './scripted.js';

const DIGEST = 'A'.repeat(43);

function proposalData(id: number, overrides: Record<string, unknown> = {}) {
	return {
		operation: id,
		command: 'mail-trash',
		state: 'proposed',
		messages: 120,
		query: { trust: 'content', written: { account: 1, mailbox: 9 } },
		proposal: {
			proposer: { kind: 'agent', token: 'tok_1', name: 'copilot' },
			expiresAt: 1_900_000_000_000,
		},
		preview: {
			approvable: true,
			digest: DIGEST,
			byAccount: [{ account: 1, provider: 'icloud', places: 120 }],
			byMailbox: [
				{
					account: 1,
					mailbox: 9,
					role: 'none',
					name: { trust: 'content', text: 'Notifications' },
					places: 120,
				},
			],
			destinations: [
				{
					account: 1,
					mailbox: 3,
					role: 'trash',
					name: { trust: 'content', text: 'Deleted Messages' },
					places: 120,
				},
			],
			byClass: { bulk: 118, known: 2 },
			knownSenders: { messages: 2, senders: 1 },
			unreturned: 3,
		},
		...overrides,
	};
}

describe('V6: Waiting for you', () => {
	it('reads proposals with their preview, sender suggestions, and proposed stories', async () => {
		const { client } = scripted({
			'mail-operation-list': [
				ok({
					operations: [{ operation: 10, command: 'mail-trash', state: 'proposed', messages: 120 }],
					nextCursor: null,
				}),
			],
			'mail-operation-show': [ok(proposalData(10))],
			'mail-sender-list': [
				ok({
					senders: [{ sender: 5, content: { trust: 'content', address: 'news@example.com' } }],
					nextCursor: null,
				}),
			],
			'mail-sender-show': [
				ok({
					sender: 5,
					written: 0,
					classes: { unknown: 4, bulk: 2, known: 0, blocked: 0 },
					content: { trust: 'content', name: 'News Desk', address: 'news@example.com' },
					suggestions: [
						{
							suggestion: 21,
							sender: 5,
							decision: 'out',
							state: 'open',
							proposer: { kind: 'agent', name: 'triage-bot' },
						},
						{
							suggestion: 20,
							sender: 5,
							decision: 'in',
							state: 'dismissed',
							proposer: { kind: 'agent', name: 'old-bot' },
						},
					],
				}),
			],
			'mail-story-list': [
				ok({
					stories: [
						{
							story: 1,
							kind: 'stream',
							by: 'list',
							messages: 120,
							content: { trust: 'content', title: 'Alerts' },
						},
						{
							story: 2,
							kind: 'situation',
							by: 'proposed',
							proposed: true,
							proposer: { kind: 'agent', name: 'copilot' },
							messages: 3,
							content: { trust: 'content', title: 'Thursday plans' },
						},
					],
					nextCursor: null,
				}),
			],
		});

		const view = new WaitingView(client);
		await view.open();

		expect(view.loading).toBe(false);
		expect(view.notice).toBeNull();
		expect(view.proposals).toHaveLength(1);
		expect(view.proposals[0]).toMatchObject({
			operation: 10,
			title: 'Move to the trash 120 messages',
			query: 'account: 1, mailbox: 9',
			accounts: ['Account 1 (icloud): 120 places'],
			mailboxes: ['Notifications: 120 places'],
			destinations: ['Into Deleted Messages: 120 places'],
			classes: '118 bulk or list, 2 from senders you know',
			knownLine: 'Includes 2 messages from 1 sender you know',
			unreturnedLine: '3 messages listed by your provider but not returned',
			approvable: true,
			digest: DIGEST,
		});
		expect(view.proposals[0]?.proposer).toContain('Proposed by an agent (copilot)');

		// Only open suggestions are shown, never dismissed ones.
		expect(view.suggestions).toEqual([
			{
				suggestion: 21,
				sender: 5,
				senderLine: 'News Desk <news@example.com>',
				decision: 'Suggested: screen out (block their mail)',
				suggested: 'out',
				canAccept: true,
				proposer: 'Suggested by an agent (triage-bot)',
				facts: 'Never written to · 4 from people new to you, 2 bulk or list',
				acting: false,
				notification: null,
				preview: [],
				note: '',
			},
		]);

		// Only proposed stories are shown, never stream stories.
		expect(view.stories).toEqual([
			{
				story: 2,
				title: 'Thursday plans',
				about: 'Proposed situation story by an agent (copilot) · 3 messages',
				acting: false,
				note: '',
			},
		]);
	});

	it('approves a proposal with a fresh digest, settles Changes, and records Undo', async () => {
		const { client, named } = scripted({
			'mail-operation-list': [
				ok({
					operations: [{ operation: 10, command: 'mail-trash', state: 'proposed', messages: 120 }],
					nextCursor: null,
				}),
			],
			'mail-operation-show': [ok(proposalData(10))],
			'mail-sender-list': [ok({ senders: [], nextCursor: null })],
			'mail-story-list': [ok({ stories: [], nextCursor: null })],
			'mail-operation-approve': [
				ok({ operation: 10, command: 'mail-trash', state: 'done', messages: 120, changed: 120 }),
			],
		});

		const changes = new Changes(client);
		await changes.offer(10);
		expect(changes.waiting.map((w) => w.operation)).toEqual([10]);

		const view = new WaitingView(client, changes);
		await view.open();
		await view.approveProposal(10);

		expect(named('mail-operation-approve').map((c) => c.input)).toEqual([
			{ operation: 10, digest: DIGEST },
		]);
		expect(view.proposals).toEqual([]);
		expect(view.outcome).toBe('Approved: Moved to the trash 120 messages');
		expect(changes.waiting).toEqual([]);
		expect(changes.last).toEqual([10]);
	});

	it('handles Approve decline, inbox confirmation-get, overlay pending, and PREVIEW_CHANGED reread (5.3)', async () => {
		const digest2 = 'B'.repeat(43);
		const { client } = scripted({
			'mail-operation-list': [
				ok({
					operations: [{ operation: 10, command: 'mail-trash', state: 'proposed', messages: 120 }],
					nextCursor: null,
				}),
			],
			'mail-operation-show': [
				ok(proposalData(10)), // open
				ok(proposalData(10)), // decline approve
				ok(proposalData(10)), // overlay pending approve
				ok(proposalData(10)), // preview changed approve
				ok(proposalData(10, { preview: { approvable: true, digest: digest2 } })), // reread after PREVIEW_CHANGED
				ok(proposalData(10, { preview: { approvable: true, digest: digest2 } })), // inbox pending approve
				ok(proposalData(10, { preview: { approvable: true, digest: digest2 } })), // refresh after confirmed
			],
			'mail-sender-list': [ok({ senders: [], nextCursor: null })],
			'mail-story-list': [ok({ stories: [], nextCursor: null })],
			'mail-operation-approve': [
				failed('CONFIRMATION_DECLINED', 'declined'),
				failed('CONFIRMATION_PENDING', 'in shell', { details: { overlay: 'ov-1' } }),
				failed('PREVIEW_CHANGED', 'changed'),
				failed('CONFIRMATION_PENDING', 'waiting', { details: { notification: 'notif-1' } }),
			],
			'confirmation-get': [
				ok({
					state: 'confirmed',
					result: ok({
						operation: 10,
						command: 'mail-trash',
						state: 'done',
						messages: 120,
						changed: 120,
					}),
				}),
			],
		});

		const view = new WaitingView(client);
		await view.open();

		// Decline keeps proposal waiting.
		await view.approveProposal(10);
		expect(view.proposals[0]?.note).toBe('Not approved');

		// Overlay pending tells the person to answer in Loam and stores no inbox notification.
		await view.approveProposal(10);
		expect(view.proposals[0]?.note).toBe('Answer it in Loam');
		expect(view.proposals[0]?.notification).toBeNull();

		// PREVIEW_CHANGED rereads fresh digest.
		await view.approveProposal(10);
		expect(view.proposals[0]?.digest).toBe(digest2);
		expect(view.proposals[0]?.note).toBe('This changed since you looked');

		// Inbox pending stores notification and refresh resolves it via confirmation-get.
		await view.approveProposal(10);
		expect(view.proposals[0]?.notification).toBe('notif-1');
		expect(view.proposals[0]?.note).toBe('Waiting for your answer in the inbox');

		await view.refresh();
		expect(view.outcome).toBe('Approved: Moved to the trash 120 messages');
	});

	it('dismisses a proposal, a sender suggestion, and a proposed story, and handles FORBIDDEN / PROPOSAL_NOT_OPEN', async () => {
		const { client, named } = scripted({
			'mail-operation-list': [
				ok({
					operations: [{ operation: 10, command: 'mail-trash', state: 'proposed', messages: 120 }],
					nextCursor: null,
				}),
			],
			'mail-operation-show': [ok(proposalData(10))],
			'mail-sender-list': [
				ok({
					senders: [{ sender: 5, content: { trust: 'content', address: 'news@example.com' } }],
					nextCursor: null,
				}),
			],
			'mail-sender-show': [
				ok({
					sender: 5,
					written: 0,
					content: { trust: 'content', address: 'news@example.com' },
					suggestions: [
						{ suggestion: 21, sender: 5, decision: 'out', state: 'open' },
						{ suggestion: 22, sender: 5, decision: 'in', state: 'open' },
					],
				}),
			],
			'mail-story-list': [
				ok({
					stories: [
						{
							story: 2,
							kind: 'situation',
							by: 'proposed',
							proposed: true,
							messages: 1,
							content: { trust: 'content', title: 'Mine' },
						},
						{
							story: 3,
							kind: 'cohort',
							by: 'proposed',
							proposed: true,
							messages: 4,
							content: { trust: 'content', title: 'Another agent' },
						},
					],
					nextCursor: null,
				}),
			],
			'mail-operation-dismiss': [ok({ operation: 10, state: 'dismissed' })],
			'mail-sender-dismiss': [
				ok({ suggestion: 21, state: 'dismissed' }),
				failed('PROPOSAL_NOT_OPEN', 'already closed'),
			],
			'mail-story-dismiss': [
				ok({ story: 2, state: 'dismissed' }),
				failed('FORBIDDEN', 'not yours', { suggestion: 'Do it at the terminal' }),
			],
		});

		const changes = new Changes(client);
		await changes.offer(10);
		const view = new WaitingView(client, changes);
		await view.open();

		await view.dismissProposal(10);
		expect(named('mail-operation-dismiss').map((c) => c.input)).toEqual([{ operation: 10 }]);
		expect(view.proposals).toEqual([]);
		expect(changes.waiting).toEqual([]);
		expect(view.outcome).toBe('Dismissed: nothing was changed');

		await view.dismissSuggestion(21);
		expect(view.suggestions.map((s) => s.suggestion)).toEqual([22]);
		expect(view.outcome).toBe('Suggestion dismissed');

		// Already-closed suggestion is removed with section 8's words.
		await view.dismissSuggestion(22);
		expect(view.suggestions).toEqual([]);
		expect(view.outcome).toBe('This was already approved, dismissed or it expired');

		await view.dismissStory(2);
		expect(view.stories.map((s) => s.story)).toEqual([3]);
		expect(view.outcome).toBe('Proposed story dismissed');

		// Another agent's story stays shown with section 8's FORBIDDEN words (no engine suggestion).
		await view.dismissStory(3);
		expect(view.stories.map((s) => s.story)).toEqual([3]);
		expect(view.stories[0]?.note).toBe(
			'Only the agent that proposed this, or you at the terminal, can remove it'
		);
	});

	it('keeps working sections visible when one section fails (e.g. SCREENING_NOT_READY on stories)', async () => {
		const { client } = scripted({
			'mail-operation-list': [
				ok({
					operations: [{ operation: 10, command: 'mail-trash', state: 'proposed', messages: 120 }],
					nextCursor: null,
				}),
			],
			'mail-operation-show': [ok(proposalData(10))],
			'mail-sender-list': [ok({ senders: [], nextCursor: null })],
			'mail-story-list': [failed('SCREENING_NOT_READY', 'stale', { retryable: true })],
		});

		const view = new WaitingView(client);
		await view.open();
		expect(view.proposals).toHaveLength(1);
		expect(view.notice).toEqual({
			code: 'SCREENING_NOT_READY',
			text: 'Mail is still sorting new messages',
			offer: 'retry',
		});
	});

	it('prevents overlapping approve/dismiss calls and drops stale reads after close', async () => {
		const hold = Promise.withResolvers<ReturnType<typeof ok>>();
		let dismissCalls = 0;
		const { client: baseClient } = scripted({
			'mail-operation-list': [
				ok({
					operations: [{ operation: 10, command: 'mail-trash', state: 'proposed', messages: 120 }],
					nextCursor: null,
				}),
			],
			'mail-operation-show': [ok(proposalData(10))],
			'mail-sender-list': [ok({ senders: [], nextCursor: null })],
			'mail-story-list': [ok({ stories: [], nextCursor: null })],
		});
		const client = {
			call: <T = unknown>(command: string, input?: Record<string, unknown>) => {
				if (command === 'mail-operation-dismiss') {
					dismissCalls++;
					return hold.promise as ReturnType<typeof baseClient.call<T>>;
				}
				return baseClient.call<T>(command, input);
			},
		};

		const view = new WaitingView(client);
		await view.open();
		const first = view.dismissProposal(10);
		const second = view.dismissProposal(10);
		expect(dismissCalls).toBe(1);
		// Closing while in flight discards the result.
		view.close();
		hold.resolve(ok({ operation: 10, state: 'dismissed' }));
		await Promise.all([first, second]);
		expect(view.proposals).toEqual([]);
		expect(view.outcome).toBe('');
	});

	it('V1 summaryOf and Lists.waitingCount include both proposals and sender suggestions', async () => {
		const status = {
			...statusOf([1, 1]),
			operations: { proposed: 2, running: 0, stopped: 0 },
			screening: { ready: true, queue: { senders: 3, messages: 5 }, suggestionsWaiting: 4 },
		};
		expect(summaryOf(status, new Map([[1, 'me@example.com']]))).toContain(
			'4 sender suggestions wait for your decision'
		);
		expect(summaryOf(status, new Map([[1, 'me@example.com']]))).toContain(
			'2 changes wait for your approval'
		);

		const { client } = scripted({
			'mail-status': [ok(status)],
			'mail-account-list': [ok({ accounts: [{ account: 1, address: 'me@example.com' }] })],
			'mail-policy-show': [ok({ policy: {} })],
			'mail-thread-list': [ok({ mailbox: 1, threads: [], nextCursor: null })],
		});
		const lists = new Lists(client);
		await lists.open({ view: 'inbox' });
		expect(lists.waitingCount).toBe(6);
	});

	it('Changes.dismiss settles an inline waiting proposal and adds POLICY_LIMIT waiting offer', async () => {
		const { client, named } = scripted({
			'mail-operation-show': [ok(proposalData(10))],
			'mail-operation-dismiss': [ok({ operation: 10, state: 'dismissed' })],
			'mail-trash': [failed('POLICY_LIMIT', 'five waiting')],
		});
		const changes = new Changes(client);
		await changes.offer(10);
		await changes.dismiss(10);
		expect(named('mail-operation-dismiss').map((c) => c.input)).toEqual([{ operation: 10 }]);
		expect(changes.waiting).toEqual([]);
		expect(changes.outcomes.at(-1)?.text).toBe('Dismissed: nothing was changed');

		await changes.apply({ kind: 'trash' }, [{ account: 1, messages: [1] }]);
		expect(changes.outcomes.at(-1)).toEqual({
			operation: null,
			text: 'Not done: Five changes are already waiting for your approval',
			tone: 'danger',
			offer: 'waiting',
		});
	});
});
