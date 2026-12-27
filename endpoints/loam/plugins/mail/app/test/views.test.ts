/** F7a's views against a scripted client: the routes, V1's lists, V2's reading and V3's search (the app's amendment, 4). */

import { describe, expect, it } from 'vitest';
import { Lists, merge, policyOf, summaryOf } from '../src/lists.js';
import { isFramed, type MessageView, Reading } from '../src/reading.js';
import { Reply } from '../src/reply.js';
import { pathOf, routeOf } from '../src/routes.js';
import { MOST_HITS, Search } from '../src/search.js';
import { failed, listed, ok, scripted, statusOf } from './scripted.js';

const base = {
	'mail-account-list': [
		ok({
			accounts: [
				{ account: 1, address: 'me@example.com' },
				{ account: 2, address: 'work@example.org' },
			],
		}),
	],
	'mail-policy-show': [
		ok({ policy: { askAbove: 200, changePerCall: 500, trashPerCall: 50, trashPerDay: 200 } }),
	],
};

describe('routes', () => {
	it('names each of its views, and reads anything else as the inbox', () => {
		for (const path of [
			'inbox',
			'mailbox/9',
			'mailbox/9/snoozed',
			'thread/12',
			'search',
			'operation/4',
			'waiting',
			'screening',
			'stories',
			'story/3',
		])
			expect(pathOf(routeOf(path))).toBe(path);
		expect(routeOf('mailbox/9/snoozed')).toEqual({ view: 'mailbox', mailbox: 9, snoozed: true });
		expect(routeOf('thread/12')).toEqual({ view: 'thread', thread: 12 });
		expect(routeOf('operation/4')).toEqual({ view: 'operation', operation: 4 });
		expect(routeOf('waiting')).toEqual({ view: 'waiting' });
		// F7g's V4 and V5 (A-T10: a reload reopens the route's view from the engine).
		expect(routeOf('screening')).toEqual({ view: 'screening' });
		expect(routeOf('stories')).toEqual({ view: 'stories' });
		expect(routeOf('story/3')).toEqual({ view: 'story', story: 3 });
		for (const other of [
			undefined,
			'',
			'thread/x',
			'mailbox/',
			'story/',
			'story/x',
			'thread/1234567890123456',
			'operation/',
		])
			expect(routeOf(other)).toEqual({ view: 'inbox' });
	});
});

describe('V1: the inbox merged across accounts', () => {
	it("reads each account's mailbox of role inbox from mail-status, and merges them newest first", async () => {
		const { client, named } = scripted({
			...base,
			'mail-status': [ok(statusOf([1, 1, 5], [2, 20, 21]))],
			'mail-thread-list': [
				(input) =>
					input.mailbox === 1
						? ok({ mailbox: 1, threads: [listed(11, 900), listed(12, 500)], nextCursor: null })
						: ok({ mailbox: 20, threads: [listed(21, 700), listed(22, 100)], nextCursor: null }),
			],
		});
		const lists = new Lists(client);
		await lists.open({ view: 'inbox' });
		expect(named('mail-thread-list').map((call) => call.input)).toEqual([
			{ mailbox: 1, limit: 50 },
			{ mailbox: 20, limit: 50 },
		]);
		expect(lists.rows.map((row) => [row.thread, row.account])).toEqual([
			[11, 1],
			[21, 2],
			[12, 1],
			[22, 2],
		]);
		expect(lists.more).toBe(false);
		expect(lists.title).toBe('Inbox');
		// `mail-message-list { class: "known" }` is not an inbox: it keeps archived and snoozed mail (2).
		expect(named('mail-message-list')).toEqual([]);
	});

	it("holds back what another account's next page could still come before, and reads that page on More", async () => {
		const { client, named } = scripted({
			...base,
			'mail-status': [ok(statusOf([1, 1], [2, 20]))],
			'mail-thread-list': [
				(input) => {
					if (input.mailbox === 1)
						return ok({
							mailbox: 1,
							threads: [listed(1, 900), listed(2, 800), listed(3, 100)],
							nextCursor: null,
						});
					return input.cursor === 'b2'
						? ok({ mailbox: 20, threads: [listed(23, 300)], nextCursor: null })
						: ok({ mailbox: 20, threads: [listed(21, 850), listed(22, 400)], nextCursor: 'b2' });
				},
			],
		});
		const lists = new Lists(client);
		await lists.open({ view: 'inbox' });
		// Account 2 has more past 400, so account 1's thread at 100 waits.
		expect(lists.rows.map((row) => row.thread)).toEqual([1, 21, 2, 22]);
		expect(lists.more).toBe(true);
		await lists.next();
		expect(named('mail-thread-list').at(-1)?.input).toEqual({
			mailbox: 20,
			limit: 50,
			cursor: 'b2',
		});
		expect(lists.rows.map((row) => row.thread)).toEqual([1, 21, 2, 22, 23, 3]);
		expect(lists.more).toBe(false);
	});

	it('merges with an exact frontier', () => {
		const source = (account: number, dates: number[], cursor: string | null) => ({
			account,
			mailbox: account,
			threads: dates.map((date, index) => listed(account * 10 + index, date)),
			cursor,
			read: true,
		});
		expect(merge([source(1, [5, 3], null), source(2, [4], 'c')]).held).toBe(1);
		expect(merge([source(1, [5, 3], null), source(2, [4], null)]).held).toBe(0);
	});

	it('reads one mailbox, and its snoozed threads at mailbox/<id>/snoozed', async () => {
		const { client, named } = scripted({
			...base,
			'mail-status': [ok(statusOf([1, 1, 5]))],
			'mail-thread-list': [
				(input) =>
					ok({
						mailbox: 5,
						threads: [listed(7, 10, input.snoozed ? { snoozedUntil: 1_900_000_000_000 } : {})],
						nextCursor: null,
					}),
			],
		});
		const lists = new Lists(client);
		await lists.open({ view: 'mailbox', mailbox: 5, snoozed: false });
		expect(named('mail-thread-list').at(-1)?.input).toEqual({ mailbox: 5, limit: 50 });
		expect(lists.title).toBe('Box 5');
		expect(lists.rows[0]?.snoozed).toBe('');
		await lists.open({ view: 'mailbox', mailbox: 5, snoozed: true });
		expect(named('mail-thread-list').at(-1)?.input).toEqual({
			mailbox: 5,
			limit: 50,
			snoozed: true,
		});
		expect(lists.title).toBe('Box 5: snoozed');
		expect(lists.rows[0]?.snoozed).toMatch(/^Snoozed until /);
	});

	it('says what needs the person and what an agent may change alone (job 10)', () => {
		const status = {
			...statusOf([1, 1]),
			screening: { queue: { senders: 40, messages: 40 } },
			operations: { proposed: 2, running: 1, stopped: 1 },
			outbound: { sending: 0, unknown: 1 },
		};
		expect(summaryOf(status, new Map([[1, 'me@example.com']]))).toEqual([
			'me@example.com: up to date',
			'40 senders wait to be screened',
			'2 changes wait for your approval',
			'1 change is running',
			'1 change stopped part-way',
			'1 send whose outcome is not known: check your sent mail',
		]);
		expect(
			policyOf({
				policy: { askAbove: 200, changePerCall: 500, trashPerCall: 50, trashPerDay: 200 },
				accounts: [{ account: 2, policy: { changePerCall: 0, trashPerCall: 0 } }],
			})
		).toEqual([
			'An agent, Loam included, may change up to 500 messages and trash up to 50 at once, and 200 a day; more than that waits for your approval',
			'Account 2: every change waits for your approval',
		]);
		// `askAbove` is the command line's question before the person's own change, not an agent's limit.
		expect(policyOf({ policy: { askAbove: 7 } })[0]).not.toContain('7');
	});

	it('a status that failed offers Retry, and reading again shows the list', async () => {
		let up = false;
		const { client } = scripted({
			...base,
			'mail-status': [() => (up ? ok(statusOf([1, 1])) : failed('MOUNT_UNREACHABLE'))],
			'mail-thread-list': [ok({ mailbox: 1, threads: [listed(1, 1)], nextCursor: null })],
		});
		const lists = new Lists(client);
		await lists.open({ view: 'inbox' });
		expect(lists.notice).toMatchObject({ text: "Mail's engine isn't answering", offer: 'retry' });
		up = true;
		// The view's Retry (`MailReply.retry`) opens the route again.
		await lists.open({ view: 'inbox' });
		expect(lists.notice).toBeNull();
		expect(lists.rows.map((row) => row.thread)).toEqual([1]);
	});

	it('refreshes in place: the pages loaded stay, and a thread archived elsewhere leaves', async () => {
		const threads = Array.from({ length: 60 }, (_, index) => listed(index + 1, 1000 - index));
		const { client, named } = scripted({
			...base,
			'mail-status': [ok(statusOf([1, 1]))],
			'mail-thread-list': [
				(input) => {
					const from = input.cursor ? Number(input.cursor) : 0;
					const page = threads.slice(from, from + Number(input.limit));
					const next = from + page.length;
					return ok({
						mailbox: 1,
						threads: page,
						nextCursor: next < threads.length ? String(next) : null,
					});
				},
			],
		});
		const lists = new Lists(client);
		await lists.open({ view: 'inbox' });
		await lists.next();
		expect(lists.rows).toHaveLength(60);
		threads.splice(4, 1); // thread 5 archived through Loam
		await lists.refresh();
		expect(named('mail-thread-list').at(-1)?.input).toEqual({ mailbox: 1, limit: 60 });
		expect(lists.rows).toHaveLength(59);
		expect(lists.rows.map((row) => row.thread)).not.toContain(5);
		expect(lists.more).toBe(false);
	});

	it("says a refused status in the person's words, and shows no list", async () => {
		const { client, named } = scripted({
			...base,
			'mail-status': [
				failed('CALL_NOT_GRANTED', 'not granted', { suggestion: 'Ask the deployer' }),
			],
		});
		const lists = new Lists(client);
		await lists.open({ view: 'inbox' });
		expect(lists.notice?.text).toBe("This Loam doesn't let Mail do that");
		expect(named('mail-thread-list')).toEqual([]);
	});
});

describe('V2: reading a thread', () => {
	const thread = [
		{
			message: 7,
			date: 1,
			class: 'known',
			content: {
				trust: 'content',
				sender: { name: 'Ada', address: 'ada@example.com' },
				subject: 'Thursday',
				snippet: 'Does…',
			},
		},
		{
			message: 8,
			date: 2,
			class: 'unknown',
			content: {
				trust: 'content',
				sender: { name: 'Bea', address: 'bea@example.com' },
				subject: 'Invoice',
				snippet: 'Can…',
			},
		},
	];
	const record = {
		record: 3,
		message: 8,
		type: 'request',
		proposer: { kind: 'agent', token: 'tok', name: 'test-agent' },
		content: {
			trust: 'content',
			fields: { summary: 'Send the invoice' },
			passages: ['Can you send the invoice?'],
		},
	};

	it("reads the thread's records once and shows each beside its message, then the newest message's text", async () => {
		const { client, named } = scripted({
			'mail-record-list': [ok({ records: [record], nextCursor: null })],
			'mail-message-open': [
				ok({
					message: 8,
					thread: 8,
					nextFrom: 25,
					content: {
						trust: 'content',
						text: 'Can you send the invoice?',
						to: [],
						cc: [],
						replyTo: [],
						files: [],
						links: [],
					},
				}),
				ok({
					message: 8,
					thread: 8,
					nextFrom: null,
					content: {
						trust: 'content',
						text: ' Thanks.',
						to: [],
						cc: [],
						replyTo: [],
						files: [],
						links: [],
					},
				}),
			],
		});
		const reading = new Reading(client);
		await reading.open(8, thread);
		expect(named('mail-record-list').map((call) => call.input)).toEqual([
			{ thread: 8, limit: 200 },
		]);
		expect(named('mail-message-open').map((call) => call.input)).toEqual([{ message: 8 }]);
		expect(reading.messages[0]?.records).toEqual([]);
		expect(reading.messages[0]?.opened).toBeNull();
		expect(reading.messages[1]?.records[0]?.about).toBe(
			'Recorded by an agent (test-agent): a request'
		);
		expect(reading.messages[1]?.from).toBe('Bea <bea@example.com>');
		expect(reading.messages[1]?.opened?.more).toBe(true);
		// The next window follows on from where the last ended.
		await reading.read(8, true);
		expect(named('mail-message-open').at(-1)?.input).toEqual({ message: 8, from: 25 });
		expect(reading.messages[1]?.opened?.text).toBe('Can you send the invoice? Thanks.');
		expect(reading.messages[1]?.opened?.more).toBe(false);
	});

	it('reads nothing in the background for a thread the view has left, or another thread', async () => {
		const { client, calls } = scripted({
			'mail-record-list': [ok({ records: [], nextCursor: null })],
			'mail-message-open': [
				ok({
					message: 8,
					thread: 8,
					nextFrom: null,
					content: {
						trust: 'content',
						text: 'x',
						to: [],
						cc: [],
						replyTo: [],
						files: [],
						links: [],
					},
				}),
			],
		});
		const reading = new Reading(client);
		await reading.open(8, thread);
		const before = calls.length;
		// An update for another thread than the one shown.
		await reading.update(9, thread);
		expect(calls).toHaveLength(before);
		// The person left the thread while its update was read.
		reading.close();
		await reading.update(8, thread);
		expect(calls).toHaveLength(before);
		expect(reading.messages).toEqual([]);
	});

	it('takes the thread read again in place: text already read stays, and a new newest message is read', async () => {
		const third = {
			message: 9,
			date: 3,
			class: 'own',
			content: {
				trust: 'content',
				sender: { name: 'Me', address: 'me@example.com' },
				subject: 'Re: Invoice',
				snippet: 'Sent.',
			},
		};
		const opened = (message: number, text: string) =>
			ok({
				message,
				thread: 8,
				nextFrom: null,
				content: { trust: 'content', text, to: [], cc: [], replyTo: [], files: [], links: [] },
			});
		const { client, named } = scripted({
			'mail-record-list': [
				ok({ records: [], nextCursor: null }),
				ok({ records: [record], nextCursor: null }),
			],
			'mail-message-open': [(input) => opened(Number(input.message), `Text of ${input.message}`)],
		});
		const reading = new Reading(client);
		await reading.open(8, thread);
		await reading.read(7);
		expect(reading.messages.map((view) => view.opened?.text)).toEqual(['Text of 7', 'Text of 8']);
		await reading.update(8, [...thread, third]);
		expect(reading.messages.map((view) => view.opened?.text)).toEqual([
			'Text of 7',
			'Text of 8',
			'Text of 9',
		]);
		expect(reading.messages[2]?.facts).toContain('From you, one of your addresses');
		expect(reading.messages[1]?.records[0]?.about).toBe(
			'Recorded by an agent (test-agent): a request'
		);
		expect(named('mail-message-open').map((call) => call.input.message)).toEqual([8, 7, 9]);
	});

	it("the reply's read of the thread again leaves what the person typed", async () => {
		let messages = thread.slice(0, 1);
		const { client } = scripted({
			'mail-thread-open': [() => ok({ thread: 8, messages, nextCursor: null })],
		});
		const reply = new Reply(client);
		await reply.open(8);
		reply.edit('body', 'Half a reply');
		messages = thread;
		expect(await reply.refreshMessages()).toBe(true);
		expect(reply.messages).toHaveLength(2);
		expect(reply.body).toBe('Half a reply');
		expect(reply.to).toBe('ada@example.com');
		expect(reply.answers).toBe(7);
	});

	/** A message's text, and its HTML as `mail-message-render` gives it. */
	const text = (words: string, nextFrom: number | null = null) =>
		ok({
			message: 8,
			thread: 8,
			nextFrom,
			content: { trust: 'content', text: words, to: [], cc: [], replyTo: [], files: [], links: [] },
		});
	const laidOut = (html: string | null, more: Record<string, unknown> = {}, cut = false) =>
		ok({ message: 8, cut, leftOut: [], content: { trust: 'content', html, remote: [], ...more } });

	it("shows a message's HTML with its text, once both are read, and the text when the person asks", async () => {
		const { client, named } = scripted({
			'mail-record-list': [ok({ records: [], nextCursor: null })],
			'mail-message-open': [text('Your parcel', 11), text(' is on its way.')],
			'mail-message-render': [
				laidOut('<p>Your parcel</p>', { imagesLeftOut: ['a@shop.example'] }, true),
			],
		});
		const states: Array<string | undefined> = [];
		const reading: Reading = new Reading(
			client,
			() => states.push(reading.messages[1]?.opened?.html),
			() => true
		);
		await reading.open(8, thread);
		expect(named('mail-message-render').map((call) => call.input)).toEqual([{ message: 8 }]);
		const shown = () => reading.messages[1] as MessageView;
		expect(shown().opened?.html).toBe('<p>Your parcel</p>');
		expect(shown().opened?.htmlNotes).toEqual([
			'1 of its own pictures could not be shown',
			'It is too long to show whole, so its end is left out',
		]);
		// Its text was never on screen alone first.
		expect(states).not.toContain('');
		expect(isFramed(shown())).toBe(true);
		reading.showAsText(8, true);
		expect(isFramed(shown())).toBe(false);
		// Reading on in the text reads the HTML no second time, and keeps the person's choice.
		await reading.read(8, true);
		expect(shown().opened?.text).toBe('Your parcel is on its way.');
		expect(isFramed(shown())).toBe(false);
		expect(named('mail-message-render')).toHaveLength(1);
		reading.showAsText(8, false);
		expect(isFramed(shown())).toBe(true);
		// Loam could not show it: the text is, and no way back is offered.
		reading.unframed(8);
		expect(isFramed(shown())).toBe(false);
		expect(shown().opened).toMatchObject({ html: '', htmlNotes: [] });
	});

	it("counts the internet pictures of a message's HTML that its text says nothing of", async () => {
		const { client } = scripted({
			'mail-record-list': [ok({ records: [], nextCursor: null })],
			'mail-message-open': [text('Your parcel')],
			'mail-message-render': [
				ok({
					message: 8,
					cut: false,
					remoteReferences: 3,
					content: { html: '<p>Your parcel</p>' },
				}),
			],
		});
		const reading = new Reading(
			client,
			() => {},
			() => true
		);
		await reading.open(8, thread);
		expect(reading.messages[1]?.facts).toContain('3 remote images or files were not loaded');
	});

	it('shows the text when there is no HTML, it is refused, or this Loam has no frame for it', async () => {
		for (const [frames, answer, asked] of [
			[true, laidOut(null), 1],
			[true, failed('CALL_NOT_GRANTED'), 1],
			[false, laidOut('<p>Your parcel</p>'), 0],
		] as const) {
			const { client, named } = scripted({
				'mail-record-list': [ok({ records: [], nextCursor: null })],
				'mail-message-open': [text('Your parcel')],
				'mail-message-render': [answer],
			});
			const reading = new Reading(
				client,
				() => {},
				() => frames
			);
			await reading.open(8, thread);
			expect(named('mail-message-render')).toHaveLength(asked);
			const view = reading.messages[1] as MessageView;
			expect(view.opened).toMatchObject({ text: 'Your parcel', html: '' });
			expect(view.failed).toBeNull();
			expect(isFramed(view)).toBe(false);
		}
	});

	it("keeps the thread shown when its records or a message's text cannot be read", async () => {
		const { client } = scripted({
			'mail-record-list': [failed('CALL_NOT_GRANTED')],
			'mail-message-open': [failed('NOT_HELD', 'not held', { suggestion: 'Run mail-sync' })],
		});
		const reading = new Reading(client);
		await reading.open(8, thread);
		expect(reading.messages).toHaveLength(2);
		expect(reading.recordsFailed?.text).toBe("This Loam doesn't let Mail do that");
		expect(reading.messages[1]?.failed).toMatchObject({
			text: 'The message is still being fetched',
			offer: 'retry',
		});
	});
});

describe('V3: search', () => {
	it('searches every account by cursor, best matches first, up to the first 1 000 hits', async () => {
		let served = 0;
		const { client, named } = scripted({
			'mail-search': [
				(input) => {
					const limit = Number(input.limit);
					const hits = Array.from({ length: limit }, (_, index) => ({
						message: served + index,
						thread: served + index,
						content: { trust: 'content', subject: 's', snippet: '', sender: 'x' },
					}));
					served += limit;
					return ok({ hits, nextCursor: `c${served}` });
				},
			],
		});
		const search = new Search(client);
		await search.run('  invoice ');
		expect(named('mail-search')[0]?.input).toEqual({ query: 'invoice', limit: 50 });
		while (search.more) await search.next();
		expect(search.hits).toHaveLength(MOST_HITS);
		expect(named('mail-search').at(-1)?.input).toMatchObject({ cursor: 'c950', limit: 50 });
	});

	it('says when nothing holds the words, and refuses an empty search without a call', async () => {
		const { client, named } = scripted({ 'mail-search': [ok({ hits: [], nextCursor: null })] });
		const search = new Search(client);
		await search.run('   ');
		expect(named('mail-search')).toEqual([]);
		await search.run('zeppelin');
		expect(search.notice?.text).toBe('No message holds that');
		// A note, not a refusal: the view shows it in the info tone, without "Not done".
		expect(search.notice?.tone).toBe('info');
	});
});
