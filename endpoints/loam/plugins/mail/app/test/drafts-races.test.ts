/**
 * V8's races (step F7i, with F7g's classes): a view the person left raises no confirmation and drops its reads; an
 * older read never overwrites a newer one; busy belongs to the action that began it; a send asked before the person
 * left keeps its outcome for its draft, said when it is shown again, and is never asked twice; and a settle in V1 lets
 * the draft's wait go.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Sends, WAITING_TEXT } from '../src/draft-send.js';
import { DraftsView } from '../src/drafts.js';
import { draftData, held } from './draft-fixtures.js';
import { deferred, failed, ok, scripted, settle } from './scripted.js';

const WRITING = readFileSync(
	fileURLToPath(new URL('../src/views-writing.ts', import.meta.url)),
	'utf8'
);
const open = draftData(5, 2);
const list = (subject: string, nextCursor: string | null) => (input: Record<string, unknown>) =>
	ok({
		drafts: input.discarded ? [] : [draftData(9, 1, { subject })],
		nextCursor: input.discarded ? null : nextCursor,
	});

describe('V8: races', () => {
	it('leaving while the preview is read asks nothing: no send is called and nothing is kept', async () => {
		const { client, calls, waiting } = deferred();
		const drafts = new DraftsView(client);
		const opening = drafts.openDraft(5);
		await settle();
		waiting('mail-draft-show')[0]?.answer(ok(open));
		await opening;
		const sending = drafts.send();
		await settle();
		const preview = waiting('mail-draft-show')[0];
		expect(preview?.input).toEqual({ draft: 5, revision: 2 });
		drafts.close();
		preview?.answer(ok(open));
		await sending;
		expect(calls.filter((call) => call.name === 'mail-draft-send')).toEqual([]);
		expect(drafts.outstanding).toBe(false);
		expect(drafts.acting).toBe(false);
	});

	it('a send asked before the person left keeps its outcome for the draft, said in the list and on return', async () => {
		const send = held();
		const { client, named } = scripted({
			'mail-draft-show': [ok(open)],
			'mail-draft-send': [send.answer],
			'mail-draft-list': [ok({ drafts: [open], nextCursor: null })],
			'confirmation-get': [ok({ state: 'pending' })],
		});
		const drafts = new DraftsView(client);
		await drafts.openDraft(5);
		const sending = drafts.send();
		await settle();
		expect(named('mail-draft-send')).toHaveLength(1);
		await drafts.openList();
		expect(drafts.acting).toBe(true);
		send.release(failed('CONFIRMATION_PENDING', 'pending', { details: { notification: 'n-3' } }));
		await sending;
		expect(drafts.acting).toBe(false);
		expect(drafts.outstanding).toBe(true);
		await drafts.openList();
		expect(drafts.drafts[0]?.note).toBe(WAITING_TEXT);
		await drafts.openDraft(5);
		expect(drafts.outcome).toBe('Waiting for your answer in the inbox');
		expect(drafts.editable).toBe(false);
		expect(named('confirmation-get').every((call) => call.input.notification === 'n-3')).toBe(true);
		expect(named('mail-draft-send')).toHaveLength(1);
	});

	it('busy belongs to the action: navigating does not release it, and no second action starts meanwhile', async () => {
		const save = held();
		const { client, named } = scripted({
			'mail-draft-show': [ok(open)],
			'mail-draft-update': [save.answer],
			'mail-draft-list': [ok({ drafts: [open], nextCursor: null })],
		});
		const drafts = new DraftsView(client);
		await drafts.openDraft(5);
		drafts.edit('subject', 'Mine');
		const saving = drafts.save();
		await settle();
		await drafts.openList();
		expect(drafts.acting).toBe(true);
		await drafts.discard(5);
		expect(named('mail-draft-discard')).toEqual([]);
		save.release(ok(draftData(5, 3, { subject: 'Mine' })));
		expect(await saving).toBe(false);
		expect(drafts.acting).toBe(false);
		expect(drafts.mode).toBe('list');
	});

	it('an older draft read never overwrites a newer one', async () => {
		const { client, waiting } = deferred();
		const drafts = new DraftsView(client);
		const first = drafts.openDraft(5);
		await settle();
		const second = drafts.openDraft(6);
		await settle();
		const [older, newer] = waiting('mail-draft-show');
		newer?.answer(ok(draftData(6, 1, { subject: 'Six' })));
		await second;
		older?.answer(ok(draftData(5, 2, { subject: 'Five' })));
		await first;
		expect(drafts.draft?.draft).toBe(6);
		expect(drafts.subject).toBe('Six');
		expect(drafts.loading).toBe(false);
	});

	it('an older list read never overwrites a newer one, its rows nor its next page', async () => {
		const { client, waiting } = deferred();
		const drafts = new DraftsView(client);
		const opening = drafts.openList();
		await settle();
		const older = waiting('mail-draft-list');
		const again = drafts.refresh();
		await settle();
		const newer = waiting('mail-draft-list').filter((call) => !older.includes(call));
		for (const call of newer) call.answer(list('Newer', null)(call.input));
		await again;
		for (const call of older) call.answer(list('Older', '1.1')(call.input));
		await opening;
		expect(drafts.drafts.map((row) => row.subject)).toEqual(['Newer']);
		expect(drafts.draftsMore).toBe(false);
		expect(drafts.loading).toBe(false);
	});

	it('a settle in V1 lets the wait go and reads the draft again where it is shown', async () => {
		const { client } = scripted({
			'mail-draft-show': [ok(open), ok(open), ok(draftData(5, 4))],
			'mail-draft-send': [failed('MOUNT_UNREACHABLE', 'gone')],
		});
		const sends = new Sends(client);
		const drafts = new DraftsView(
			client,
			() => {},
			() => {},
			sends
		);
		await drafts.openDraft(5);
		await drafts.send();
		expect(drafts.outstanding).toBe(true);
		sends.settled(5, 4, false);
		drafts.settled(5, 4);
		// Let go at once, before any read: M45's tick has nothing left to wait on.
		expect(drafts.outstanding).toBe(false);
		await settle();
		expect(drafts.draft?.revision).toBe(4);
		expect(drafts.editable).toBe(true);
		expect(drafts.outcome).toBe(
			'You said it did not go: it is open again at a new revision, and Send asks you again'
		);
	});

	it('a draft read begun before Save never overwrites what Save wrote', async () => {
		const { client, waiting } = deferred();
		const drafts = new DraftsView(client);
		const opening = drafts.openDraft(5);
		await settle();
		waiting('mail-draft-show')[0]?.answer(ok(open));
		await opening;
		const refreshing = drafts.refresh();
		await settle();
		const stale = waiting('mail-draft-show')[0];
		expect(stale?.input).toEqual({ draft: 5 });
		drafts.edit('body', 'Mine');
		const saving = drafts.save();
		await settle();
		waiting('mail-draft-update')[0]?.answer(ok(draftData(5, 3, { body: 'Mine' })));
		expect(await saving).toBe(true);
		stale?.answer(ok(open));
		await refreshing;
		expect(drafts.draft?.revision).toBe(3);
		expect(drafts.body).toBe('Mine');
		expect(drafts.saved).toBe(true);
	});

	it('a late settle leaves unsaved typing on the reopened draft as it is', async () => {
		const { client, named } = scripted({ 'mail-draft-show': [ok(draftData(5, 4))] });
		const sends = new Sends(client);
		const drafts = new DraftsView(
			client,
			() => {},
			() => {},
			sends
		);
		await drafts.openDraft(5);
		drafts.edit('body', 'Typed after it reopened');
		sends.settled(5, 4, false);
		drafts.settled(5, 4);
		await settle();
		expect(drafts.body).toBe('Typed after it reopened');
		expect(drafts.saved).toBe(false);
		expect(named('mail-draft-show')).toHaveLength(1);
		// Typed at the revision the send was asked at, before the settle reopened it: kept too, and nothing read.
		const earlier = scripted({ 'mail-draft-show': [ok(draftData(5, 3))] });
		const shownEarlier = new DraftsView(
			earlier.client,
			() => {},
			() => {},
			new Sends(earlier.client)
		);
		await shownEarlier.openDraft(5);
		shownEarlier.edit('body', 'Typed before the settle');
		shownEarlier.settled(5, 4);
		await settle();
		expect(shownEarlier.body).toBe('Typed before the settle');
		expect(shownEarlier.saved).toBe(false);
		expect(earlier.named('mail-draft-show')).toHaveLength(1);
	});

	it('a late settle keeps a newer send asked at the reopened revision', async () => {
		const { client } = scripted({
			'mail-draft-show': [ok(draftData(5, 4))],
			'mail-draft-send': [
				failed('CONFIRMATION_PENDING', 'pending', { details: { notification: 'n-7' } }),
			],
		});
		const sends = new Sends(client);
		const drafts = new DraftsView(
			client,
			() => {},
			() => {},
			sends
		);
		await drafts.openDraft(5);
		await drafts.send();
		expect(sends.get(5)?.kind).toBe('inbox');
		sends.settled(5, 4, false);
		drafts.settled(5, 4);
		expect(sends.get(5)?.kind).toBe('inbox');
		expect(drafts.waiting).toBe(true);
		expect(drafts.outcome).toBe('Waiting for your answer in the inbox');
	});

	it('a draft whose send waits has Discard disabled in the list', async () => {
		const { client, named } = scripted({
			'mail-draft-show': [ok(open)],
			'mail-draft-send': [
				failed('CONFIRMATION_PENDING', 'pending', { details: { notification: 'n-8' } }),
			],
			'mail-draft-list': [ok({ drafts: [open], nextCursor: null })],
			'confirmation-get': [ok({ state: 'pending' })],
		});
		const drafts = new DraftsView(client);
		await drafts.openDraft(5);
		await drafts.send();
		await drafts.openList();
		expect(drafts.drafts[0]?.waiting).toBe(true);
		await drafts.discard(5);
		expect(named('mail-draft-discard')).toEqual([]);
		expect(WRITING).toContain('?disabled="${(d, c) => d.waiting || c.parent.draftsBusy}"');
	});
});
