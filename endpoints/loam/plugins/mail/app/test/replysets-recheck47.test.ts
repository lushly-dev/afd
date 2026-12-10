/**
 * V9 under the dated reads (F7k re-check 47, step F7k, #4308): findings 303 to 305, each named `recheck N:` so one `-t`
 * pattern selects it. A change Loam got no usable answer to is said in one wording that claims neither that Mail did not
 * answer nor that its answer was unreadable; a lost Save's notice on screen follows the drafts still kept; and a Save
 * lets an earlier lost Save's notice go only once it has an outcome of its own. Finding 306 is the dated matchers of
 * `replyset-dates.ts`.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { CommandResult } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { clockOf } from '../src/replyset-words.js';
import { ReplySetsView } from '../src/replysets.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import {
	actIds,
	lastPreview,
	outcomeNoticeText,
	previewIds,
	refusedPreviewText,
} from './replyset-kit.js';
import { type Answer, failed, ok, scripted } from './scripted.js';

const three = replysetData(1, 4, written(3));
const AT = new Date(2026, 11, 6, 10, 0).getTime();
const WHEN = clockOf(AT, AT);
const inbox = failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } });
const NONE = `Loam didn’t get a usable answer from Mail at ${WHEN}.`;
const MADE = 'The reply set may have been made. Check Reply sets before trying again';
const SAVE = 'Whether this was saved is not known. Saving again reports a conflict if it was';
const AGAIN = 'Check again to see the set';

/** V9 on a scripted client and the test's clock; each read of set 1 answers `shown.now`. */
function viewOf(answers: Record<string, Answer[]> = {}) {
	const shown: { now: CommandResult<unknown> } = { now: ok(three) };
	const script = scripted({
		'mail-replyset-show': [() => shown.now],
		'mail-replyset-list': [ok({ replysets: [], nextCursor: null })],
		'mail-replyset-part-preview': [ok(partPreview(1, 4, written(2)))],
		...answers,
	});
	const view = new ReplySetsView(
		script.client,
		() => {},
		() => AT,
		() => {}
	);
	return { ...script, view, shown };
}

/** A create answered `made`: its failure's text, tone and offer. */
async function created(made: CommandResult<unknown>) {
	const { view } = viewOf({ 'mail-replyset-create': [made] });
	const result = await view.create({ story: 7 });
	const failure = result && 'failure' in result ? result.failure : null;
	return [failure?.text, failure?.tone, failure?.offer];
}

/** A Save of reply 1 answered `answer`: its notice's text and tone. */
async function saved(answer: CommandResult<unknown>) {
	const { view } = viewOf({ 'mail-replyset-update': [answer] });
	await view.openSet(1);
	view.typeReply(1, 'Mine.');
	await view.saveReply(1);
	return [view.notice?.text, view.notice?.tone];
}

/** A Cancel answered `answer`, read while the read after it fails: its notice's text and tone. */
async function cancelled(answer: CommandResult<unknown>) {
	const { view, shown } = viewOf({
		'mail-replyset-part-send': [inbox],
		'mail-replyset-update': [answer],
	});
	await view.openSet(1);
	await previewIds(view, [1, 2]);
	await actIds(view, [1, 2]);
	expect(view.canCancel).toBe(true);
	shown.now = failed('MOUNT_UNREACHABLE');
	await view.cancelSend();
	return [view.notice?.text, view.notice?.tone];
}

/** A send answered `answer`, read while the read after it fails: its notice's text. */
async function sent(answer: CommandResult<unknown>) {
	const { view, shown } = viewOf({ 'mail-replyset-part-send': [answer] });
	await view.openSet(1);
	await previewIds(view, [1, 2]);
	const got = lastPreview(view);
	expect(got && 'raw' in got).toBe(true);
	shown.now = failed('MOUNT_UNREACHABLE');
	await actIds(view, [1, 2]);
	return outcomeNoticeText(view);
}

/** V9's sources, their comments left out: what it can say. */
function sayable(): string {
	const dir = fileURLToPath(new URL('../src/', import.meta.url));
	return readdirSync(dir)
		.filter((name) => /^(replyset|replysets|views-replysets)/.test(name))
		.map((name) => readFileSync(`${dir}${name}`, 'utf8'))
		.join('\n')
		.split('\n')
		.filter((line) => !/^\s*(\*|\/\/|\/\*\*)/.test(line))
		.map((line) => line.replace(/\/\/.*$/, ''))
		.join('\n');
}

describe('V9: a change Loam got no usable answer to (F7k re-check 47)', () => {
	it('recheck 303: is said in one wording, never that Mail did not answer nor that its answer was unreadable', async () => {
		const codes = [
			'MOUNT_UNREACHABLE',
			'MOUNT_TIMEOUT',
			'CALL_ABORTED',
			'MOUNT_RESULT_INVALID',
			'MOUNT_NOT_AFD',
		];
		for (const code of codes) {
			expect(await created(failed(code)), code).toEqual([`${NONE} ${MADE}`, 'info', 'replysets']);
			expect(await saved(failed(code)), code).toEqual([`Reply 1: ${NONE} ${SAVE}`, 'info']);
			expect(await cancelled(failed(code)), code).toEqual([`${NONE} ${AGAIN}`, 'info']);
			expect(await sent(failed(code)), code).toBe(`${NONE} ${AGAIN}`);
		}
		// A success without the set, alike.
		expect(await created(ok({}))).toEqual([`${NONE} ${MADE}`, 'info', 'replysets']);
		expect(await saved(ok({}))).toEqual([`Reply 1: ${NONE} ${SAVE}`, 'info']);
		expect(await cancelled(ok({}))).toEqual([`${NONE} ${AGAIN}`, 'info']);
		// The preview, and a read of the set, alike.
		const previewed = viewOf({ 'mail-replyset-part-preview': [failed('MOUNT_UNREACHABLE')] });
		await previewed.view.openSet(1);
		await previewIds(previewed.view, [1, 2]);
		expect(refusedPreviewText(previewed.view)).toBe(`${NONE} Try checking again`);
		const read = viewOf();
		read.shown.now = failed('MOUNT_RESULT_INVALID');
		await read.view.openSet(1);
		expect(read.view.notice?.text).toBe(`${NONE} Try again`);
		// Nothing V9 can say claims which of the two happened.
		expect(sayable()).not.toMatch(
			/didn[’']t answer|could not be read|isn[’']t answering|reach Mail/
		);
	});
});

describe('V9: a lost Save’s notice on screen (F7k re-check 47)', () => {
	// Since re-check 49 (finding 311) each field still as submitted is named, newest first, never one Save for the editor.
	it('recheck 304: follows the drafts still kept, naming each, or none', async () => {
		const { view } = viewOf({
			'mail-replyset-update': [failed('STORE_FAILED', 'disk full'), failed('MOUNT_TIMEOUT')],
		});
		await view.openSet(1);
		view.typeReply(1, 'One.');
		await view.saveReply(1);
		view.typeReply(2, 'Two.');
		await view.saveReply(2);
		// Each said whole, its unknown outcome included (F7k re-check 50, finding 318).
		const stored = `Reply 1: Mail said at ${WHEN}: disk full (STORE_FAILED). ${SAVE}`;
		expect(view.notice?.text).toBe(`Reply 2: ${NONE} ${SAVE}. ${stored}`);
		// Reply 2's draft reverted: only reply 1's lost Save is said.
		view.typeReply(2, 'Yes.');
		expect(view.notice?.text).toBe(stored);
		// Reply 1's too: none is left to say.
		view.typeReply(1, 'Yes.');
		expect(view.notice).toBeNull();
	});
});

describe('V9: a Save tried again (F7k re-check 47)', () => {
	it('recheck 305: keeps the earlier lost Save’s notice until it has an outcome of its own', async () => {
		const { view } = viewOf({
			'mail-replyset-update': [failed('MOUNT_TIMEOUT'), failed('RATE_LIMITED', 'Too many')],
		});
		await view.openSet(1);
		view.typeReply(1, 'One.');
		await view.saveReply(1);
		// Tried again, refused by Loam before it ran: whether the first was saved is still not known.
		expect(await view.saveReply(1)).toBe(false);
		expect(view.notice?.text).toMatch(/RATE_LIMITED/);
		await view.openList();
		await view.openSet(1);
		expect(view.replies[0]?.text).toBe('One.');
		expect(view.notice?.text).toMatch(/whether this was saved/i);
	});
});
