/**
 * A-T3, no token (the app's amendment, section 9's A1): the kernel strips every approval token before the app sees a
 * result, and the app's part is to hold nothing it could leak. Its source writes to no browser store, cookie or log,
 * and a held refusal that did carry a token (a kernel defect) leaves no trace of it in any view's state. The page, its
 * storage and the engine's log after each held call on the desktop are P5-A9's sixth test (`loam-desktop.yml`).
 */

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Changes } from '../src/changes.js';
import { DraftsView } from '../src/drafts.js';
import { Lists } from '../src/lists.js';
import { OperationView } from '../src/operation.js';
import { UnknownSends } from '../src/outbound.js';
import { Reading } from '../src/reading.js';
import { Reply } from '../src/reply.js';
import { ScreeningView } from '../src/screening.js';
import { Search } from '../src/search.js';
import { Snoozing } from '../src/snooze.js';
import { StoriesView } from '../src/stories.js';
import { WaitingView } from '../src/waiting.js';
import { draftData } from './draft-fixtures.js';
import { failed, listed, ok, scripted, statusOf } from './scripted.js';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const TOKEN = 'lmail_approver_SECRET0123456789';

describe('A-T3: no token in the app', () => {
	it("writes to no browser storage, cookie or log, but the stories' cursor in cursor.ts (A-T10)", () => {
		for (const name of readdirSync(SRC).filter((file) => file.endsWith('.ts'))) {
			const text = readFileSync(`${SRC}${name}`, 'utf8');
			expect(text, name).not.toMatch(
				/sessionStorage|indexedDB|document\.cookie|console\.|approvalToken|Authorization|bearer/i
			);
			// The one value kept across sessions, M46's stories' cursor, is written by `cursor.ts` alone.
			if (name !== 'cursor.ts') expect(text, name).not.toMatch(/localStorage|setItem|getItem/);
		}
		const cursor = readFileSync(`${SRC}cursor.ts`, 'utf8');
		// One key, written in one place.
		expect(cursor.match(/\.setItem\(/g)).toHaveLength(1);
		expect(cursor).toMatch(/setItem\(STORIES_CURSOR_KEY, cursor\)/);
		expect(cursor).not.toMatch(/removeItem|clear\(/);
	});

	it('keeps no trace of a token a held refusal carried, in any view', async () => {
		const leaked = (code = 'APPROVAL_REQUIRED') =>
			failed(code, 'Only the person can release it', {
				suggestion: `Pass ${TOKEN}`,
				details: { approvalToken: TOKEN, summary: 'Send a reply' },
			});
		const draft = ok({
			draft: 3,
			revision: 1,
			state: 'open',
			from: 'me@example.com',
			content: {
				trust: 'content',
				to: ['ada@example.com'],
				cc: [],
				bcc: [],
				subject: 'Re: x',
				body: 'Yes',
			},
		});
		const { client } = scripted({
			'mail-thread-open': [
				ok({
					thread: 7,
					messages: [
						{
							message: 7,
							date: 1,
							content: {
								trust: 'content',
								sender: { name: 'Ada', address: 'ada@example.com' },
								subject: 'x',
								snippet: '',
							},
						},
					],
					nextCursor: null,
				}),
			],
			'mail-draft-create': [draft],
			'mail-draft-show': [draft],
			'mail-draft-send': [leaked()],
			'mail-status': [ok(statusOf([1, 1]))],
			'mail-account-list': [ok({ accounts: [] })],
			'mail-policy-show': [leaked('CALL_NOT_GRANTED')],
			'mail-thread-list': [ok({ mailbox: 1, threads: [listed(1, 1)], nextCursor: null })],
			'mail-record-list': [leaked('FORBIDDEN')],
			'mail-message-open': [leaked('INVALID_INPUT')],
			'mail-search': [leaked('INVALID_INPUT')],
			'mail-operation-show': [
				ok({
					operation: 50,
					command: 'mail-trash',
					state: 'proposed',
					messages: 120,
					preview: { digest: 'd1', approvable: true },
				}),
			],
			'mail-operation-approve': [leaked()],
			'mail-operation-list': [
				ok({
					operations: [{ operation: 50, command: 'mail-trash', state: 'proposed', messages: 120 }],
					nextCursor: null,
				}),
			],
			'mail-sender-list': [leaked('FORBIDDEN')],
			'mail-story-list': [leaked('FORBIDDEN')],
			'mail-operation-dismiss': [leaked('FORBIDDEN')],
		});
		const reply = new Reply(client);
		await reply.open(7);
		reply.edit('body', 'Yes');
		await reply.send();
		const reading = new Reading(client);
		await reading.open(7, reply.messages);
		const lists = new Lists(client);
		await lists.open({ view: 'inbox' });
		const search = new Search(client);
		await search.run('x');
		// F7c's held approval, offered in place and in V7.
		const changes = new Changes(client);
		await changes.offer(50);
		await changes.approve(50);
		const operation = new OperationView(client, changes);
		await operation.open(50);
		await operation.act();
		// F7e's V6 view: approve and dismiss keep no token from a held refusal.
		const waiting = new WaitingView(client, changes);
		await waiting.open();
		await waiting.approveProposal(50);
		await waiting.dismissProposal(50);
		expect(changes.waiting.map((each) => each.note)).toEqual([
			"Mail couldn't do that: Only the person can release it",
		]);
		for (const state of [reply, reading, lists, search, changes, operation, waiting])
			expect(JSON.stringify(state)).not.toContain(TOKEN);
		expect(
			JSON.stringify([
				reply.notice,
				reading.messages,
				reading.recordsFailed,
				lists.notice,
				search.notice,
				changes.outcomes,
				changes.waiting,
				operation.note,
				operation.notice,
				waiting.proposals,
				waiting.suggestions,
				waiting.stories,
				waiting.notice,
				waiting.outcome,
			])
		).not.toContain(TOKEN);
	});

	it("keeps no trace of a token a held refusal carried in V4's batch, V6's Accept or V5's unsubscribe (F7g)", async () => {
		const leaked = failed('APPROVAL_REQUIRED', 'Only the person can release it', {
			suggestion: `Pass ${TOKEN}`,
			details: { approvalToken: TOKEN },
		});
		const sender = { trust: 'content', address: 'a@example.com', name: 'A' };
		const { client } = scripted({
			'mail-sender-list': [ok({ senders: [{ sender: 5 }], nextCursor: null })],
			'mail-sender-show': [
				ok({
					sender: 5,
					content: sender,
					suggestions: [{ suggestion: 9, sender: 5, decision: 'in', state: 'open' }],
				}),
			],
			'mail-status': [ok(statusOf([1, 1]))],
			'mail-message-list': [ok({ class: 'unknown', messages: [], nextCursor: null })],
			'mail-sender-screen-batch-show': [
				ok({
					decisions: [{ sender: 5, decision: 'in', current: 'undecided', content: sender }],
					digest: 'd'.repeat(43),
				}),
			],
			'mail-sender-screen-batch': [leaked],
			'mail-operation-list': [ok({ operations: [], nextCursor: null })],
			'mail-story-list': [ok({ stories: [], nextCursor: null })],
			'mail-story-changes': [ok({ changes: [], reset: false, more: false, nextCursor: '1.2' })],
			'mail-story-open': [
				ok({
					story: { story: 3, kind: 'stream', by: 'list', messages: 1, content: { title: 'L' } },
					messages: [{ message: 41, thread: 41, account: 1, class: 'bulk', content: {} }],
					nextCursor: null,
				}),
			],
			'mail-unsubscribe-show': [
				ok({
					unsubscribe: { message: 41, method: 'one-click', digest: 'u'.repeat(43), content: {} },
				}),
			],
			'mail-unsubscribe': [leaked],
		});
		const screening = new ScreeningView(client);
		await screening.open();
		screening.choose(5, 'in');
		await screening.decide();
		const waiting = new WaitingView(client);
		await waiting.open();
		await waiting.acceptSuggestion(9);
		const written: string[] = [];
		const stories = new StoriesView(client, {
			read: () => null,
			write: (cursor) => written.push(cursor),
		});
		await stories.openStory(3);
		await stories.unsubscribe(41);
		for (const state of [screening, waiting, stories])
			expect(JSON.stringify(state)).not.toContain(TOKEN);
		expect(
			JSON.stringify([
				screening.notice,
				screening.outcome,
				screening.preview,
				waiting.suggestions,
				waiting.outcome,
				stories.members,
				stories.notice,
				written,
			])
		).not.toContain(TOKEN);
	});

	it("keeps no trace of a token a held refusal carried in V8's Send, V1's settle or V2's snooze (F7i)", async () => {
		const leaked = (code: string) =>
			failed(code, 'Only the person can release it', {
				suggestion: `Pass ${TOKEN}`,
				details: { approvalToken: TOKEN },
			});
		const { client } = scripted({
			'mail-draft-show': [ok(draftData(5, 2))],
			'mail-draft-send': [leaked('APPROVAL_REQUIRED')],
			'mail-outbound-settle': [leaked('APPROVAL_REQUIRED')],
			'mail-thread-snooze': [leaked('APPROVAL_REQUIRED')],
		});
		const drafts = new DraftsView(client);
		await drafts.openDraft(5);
		await drafts.send();
		const unknown = new UnknownSends(client);
		unknown.take(
			{
				outbound: {
					unknown: 1,
					unknownSends: [{ outbound: 7, draft: 5, account: 1, kind: 'draft' }],
				},
			} as never,
			new Map()
		);
		await unknown.settle(7, true);
		const snoozing = new Snoozing(client);
		snoozing.show(3);
		await snoozing.end();
		expect(unknown.rows[0]?.note).toMatch(/^Not settled: /);
		for (const state of [drafts, unknown, snoozing])
			expect(JSON.stringify(state)).not.toContain(TOKEN);
		expect(
			JSON.stringify([
				drafts.notice,
				drafts.outcome,
				drafts.draft,
				unknown.rows,
				unknown.outcome,
				snoozing.notice,
			])
		).not.toContain(TOKEN);
	});
});
