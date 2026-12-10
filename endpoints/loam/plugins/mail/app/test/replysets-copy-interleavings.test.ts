// @vitest-environment happy-dom
/**
 * V9's copy rule (#4453; the app's amendment, 5): what belongs to one copy of a set (notes, notices, a command's own
 * result, questions, the preview and its refusal, lost Saves, conflicts and drafts) is let go in one
 * place, `#toCopy`, when another copy is shown or reopened, and a command's own refusal that names the copy now shown
 * stays, said once. This walks the main orders in which a read, a list's read, a refusal naming another copy and a
 * command's answer can land, and the orders the fourth review of #4453 found (findings 34 to 44).
 */

import { describe, expect, it } from 'vitest';
import { anew, DAY, row, viewOf } from './replyset-copies.js';
import { MADE, replysetData, written } from './replyset-fixtures.js';
import { holdingNext } from './replyset-holding.js';
import { actIds, lastOutcome, outcomeNoticeText, previewIds } from './replyset-kit.js';
import { failed, ok, settle } from './scripted.js';

const pending = () => failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } });
const replaced = (code: string) =>
	failed(code, 'not this set', { details: { createdAt: MADE + DAY } });

describe('V9: one copy’s state across the orders reads and answers land in (#4453)', () => {
	it('a send refused for another copy, not read again, then a read of the earlier copy begun before it, then the other', async () => {
		const held = holdingNext();
		const { view, mail } = viewOf(
			{ 'mail-replyset-part-send': [replaced('PREVIEW_CHANGED')] },
			{ wrap: held.wrap }
		);
		await view.openSet(1);
		await previewIds(view, [1]);
		held.hold('mail-replyset-show');
		const early = view.refresh(); // Begun before the send.
		mail.now = failed('STORE_FAILED', 'busy');
		await actIds(view, [1]);
		const said = lastOutcome(view);
		expect(said?.notice?.text).toMatch(/This send did not run/);
		// The earlier copy's read, begun before Mail named another, is older: it settles nothing.
		await held.answer('mail-replyset-show', ok(replysetData(1, 4, written(3))));
		await early;
		expect(lastOutcome(view)).toBe(said);
		mail.now = ok(anew(1, 4, written(3)));
		await view.recheck();
		expect(view.set?.createdAt).toBe(MADE + DAY);
		expect(outcomeNoticeText(view)).toMatch(/This send did not run/);
		expect(view.batch?.copy).toBe(MADE + DAY);
		expect(view.batchPreviews).toEqual([]);
	});

	it('a preview refused for another copy and read again: its refusal is said on that copy', async () => {
		const { view, mail } = viewOf({
			'mail-replyset-part-preview': [replaced('PREVIEW_CHANGED')],
		});
		await view.openSet(1);
		mail.now = ok(anew(1, 4, written(3)));
		await previewIds(view, [1]);
		expect(view.set?.createdAt).toBe(MADE + DAY);
		expect(lastOutcome(view)?.kind).toBe('refused');
		expect(lastOutcome(view)?.copy).toBe(MADE + DAY);
		expect(view.batchPreviews).toEqual([]);
	});

	it('a Save that succeeds on the earlier copy, read again showing another: nothing of it is said there', async () => {
		const held = holdingNext();
		const { view, mail } = viewOf(
			{ 'mail-replyset-update': [ok(replysetData(1, 5, written(3), { sharedText: 'Ours.' }))] },
			{ wrap: held.wrap }
		);
		await view.openSet(1);
		view.typeShared('Ours.');
		held.hold('mail-replyset-update');
		const saving = view.saveSet();
		mail.now = ok(anew(1, 4, written(3)));
		await held.answer(
			'mail-replyset-update',
			ok(replysetData(1, 5, written(3), { sharedText: 'Ours.' }))
		);
		await saving;
		expect(view.set?.createdAt).toBe(MADE + DAY);
		expect(view.outcome).not.toMatch(/Saved/);
		expect(view.notice).toBeNull();
	});

	it('reads out of order: a later read of another copy wins over an earlier read of the first landing after it', async () => {
		const held = holdingNext();
		const { view, mail } = viewOf({}, { wrap: held.wrap });
		await view.openSet(1);
		held.hold('mail-replyset-show');
		const early = view.refresh();
		mail.now = ok(anew(1, 4, written(3)));
		await view.refresh();
		await held.answer('mail-replyset-show', ok(replysetData(1, 6, written(3))));
		await early;
		expect(view.set?.createdAt).toBe(MADE + DAY);
		expect(view.set?.revision).toBe(4);
	});

	it('a question waiting on the earlier copy, then the list shows another: reopened, nothing of it waits', async () => {
		const { view, mail, named } = viewOf({ 'mail-replyset-part-send': [pending()] });
		await view.openSet(1);
		await previewIds(view, [1]);
		await actIds(view, [1]);
		expect(view.waiting).toBe(true);
		mail.list = ok({ replysets: [row(MADE + DAY)], nextCursor: null });
		await view.openList();
		expect(view.rows[0]?.note ?? '').toBe('');
		mail.now = ok(anew(1, 4, written(3)));
		await view.openSet(1);
		expect(view.waiting).toBe(false);
		expect(view.canCancel).toBe(false);
		await view.cancelSend();
		expect(named('mail-replyset-update')).toHaveLength(0);
	});

	it('a read of another copy lands, then the send’s refusal naming that copy: said on it', async () => {
		const held = holdingNext();
		const { view, mail } = viewOf(
			{ 'mail-replyset-part-send': [replaced('PREVIEW_CHANGED')] },
			{ wrap: held.wrap }
		);
		await view.openSet(1);
		await previewIds(view, [1]);
		held.hold('mail-replyset-show');
		const early = view.refresh();
		held.hold('mail-replyset-part-send');
		const sending = actIds(view, [1]);
		await held.answer('mail-replyset-show', ok(anew(1, 4, written(3))));
		await early;
		mail.now = ok(anew(1, 4, written(3)));
		await held.answer('mail-replyset-part-send', replaced('PREVIEW_CHANGED'));
		await sending;
		expect(outcomeNoticeText(view)).toMatch(/another set now has this one's place.*did not run/);
	});

	it('a send refused for another copy, an older read failing, then the read again: nothing stale is said', async () => {
		const held = holdingNext();
		const { view } = viewOf(
			{ 'mail-replyset-part-send': [replaced('PREVIEW_CHANGED')] },
			{ wrap: held.wrap }
		);
		await view.openSet(1);
		await previewIds(view, [1]);
		held.hold('mail-replyset-show');
		const early = view.refresh();
		held.hold('mail-replyset-show');
		const sending = actIds(view, [1]);
		await settle();
		const said = lastOutcome(view);
		await held.answer('mail-replyset-show', failed('STORE_FAILED', 'busy'));
		await early;
		expect(view.outcome).not.toMatch(/Couldn’t refresh/);
		// The other copy shows reply 1 sent: another reply, which settles nothing of this send.
		const sent = [{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)];
		await held.answer('mail-replyset-show', ok(anew(1, 4, sent)));
		await sending;
		expect(view.set?.createdAt).toBe(MADE + DAY);
		expect(lastOutcome(view)).toBe(said);
	});

	it('a read moves the copy shown, then a Save refused for another copy, not read again: said', async () => {
		const held = holdingNext();
		const { view, mail } = viewOf(
			{ 'mail-replyset-update': [replaced('REPLYSET_CHANGED')] },
			{ wrap: held.wrap }
		);
		await view.openSet(1);
		view.typeShared('Friday instead.');
		held.hold('mail-replyset-show');
		const early = view.refresh();
		held.hold('mail-replyset-update');
		const saving = view.saveSet();
		await held.answer('mail-replyset-show', ok(replysetData(1, 5, written(3))));
		await early;
		mail.now = failed('STORE_FAILED', 'busy');
		await held.answer('mail-replyset-update', replaced('REPLYSET_CHANGED'));
		await saving;
		expect(view.notice?.text).toMatch(/another set now has this one's place/);
	});

	it('a preview refused for its revision, its read again showing another copy: no note of the first', async () => {
		const { view, mail } = viewOf({
			'mail-replyset-part-preview': [failed('PREVIEW_CHANGED', 'moved')],
		});
		await view.openSet(1);
		mail.now = ok(anew(1, 6, written(3)));
		await previewIds(view, [1]);
		expect(view.set?.createdAt).toBe(MADE + DAY);
		expect(view.outcome).not.toMatch(/check it and send again/);
		expect(view.batchPreviews).toEqual([]);
	});

	it('writing kept apart as sent with a lost Save, then another copy: neither said sent nor its Save', async () => {
		const { view, mail } = viewOf({ 'mail-replyset-update': [failed('MOUNT_TIMEOUT', 'late')] });
		await view.openSet(1);
		view.typeReply(1, 'Mine.');
		await view.saveReply(1);
		mail.now = ok(
			replysetData(1, 5, [{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)])
		);
		await view.recheck();
		expect(view.unsent[0]?.label).toMatch(/Mail sent its saved version/);
		mail.now = ok(anew(1, 4, written(3)));
		await view.recheck();
		expect(view.unsent[0]?.label).toMatch(/typed on an earlier copy/);
		expect(view.notice?.text ?? '').not.toMatch(/Whether this was saved is not known/);
	});
});
