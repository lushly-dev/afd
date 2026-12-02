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
import { Lists } from '../src/lists.js';
import { OperationView } from '../src/operation.js';
import { Reading } from '../src/reading.js';
import { Reply } from '../src/reply.js';
import { Search } from '../src/search.js';
import { WaitingView } from '../src/waiting.js';
import { failed, listed, ok, scripted, statusOf } from './scripted.js';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const TOKEN = 'lmail_approver_SECRET0123456789';

describe('A-T3: no token in the app', () => {
	it('writes to no browser storage, cookie or log', () => {
		for (const name of readdirSync(SRC).filter((file) => file.endsWith('.ts'))) {
			const text = readFileSync(`${SRC}${name}`, 'utf8');
			expect(text, name).not.toMatch(
				/localStorage|sessionStorage|indexedDB|document\.cookie|console\.|approvalToken|Authorization|bearer/i
			);
		}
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
});
