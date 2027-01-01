/**
 * V8's Send (the app's amendment, 5.3; job 2; step F7i): the held `mail-draft-send` by the revision saved, its preview
 * `mail-draft-show { draft, revision }`, and each of 5.3's outcomes said once: sent, with a sent copy that failed;
 * declined; waiting in the inbox or the shell; changed since the person looked; not known, never sent again; and the
 * ceiling, refused in words before any call for a draft past what Loam shows whole.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import {
	bytesOf,
	MOST_CONFIRMED_RECIPIENTS,
	PREVIEW_MAX_BYTES,
	PREVIEW_VALUES_MAX,
	pastCeiling,
	valuesIn,
} from '../src/ceiling.js';
import { Sends, SHELL_TEXT, UNKNOWN_TEXT } from '../src/draft-send.js';
import { DraftsView } from '../src/drafts.js';
import { draftData } from './draft-fixtures.js';
import { type Answer, failed, ok, scripted } from './scripted.js';

const UNKNOWN =
	'Whether it went is not known. Check your sent mail, then settle it on the Inbox page; Mail never sends it again by itself';

const addresses = (n: number) => Array.from({ length: n }, (_, i) => `person${i}@example.com`);

/** V8 showing draft 5 at revision 2, open, with the engine answering each command from its queue. */
async function shown(answers: Record<string, Answer[]>) {
	const script = scripted(answers);
	const drafts = new DraftsView(script.client);
	await drafts.openDraft(5);
	return { ...script, drafts };
}

const open = draftData(5, 2);

describe('Send: 5.3, outcome by outcome', () => {
	it('sent: the preview is read by the revision saved and the held send carries the same revision', async () => {
		const { drafts, named } = await shown({
			'mail-draft-show': [ok(open), ok(open), ok(draftData(5, 3, { state: 'sent' }))],
			'mail-draft-send': [ok({ draft: 5, outbound: 1 })],
		});
		await drafts.send();
		expect(named('mail-draft-show').map((call) => call.input)).toEqual([
			{ draft: 5 },
			{ draft: 5, revision: 2 },
			{ draft: 5 },
		]);
		expect(named('mail-draft-send').map((call) => call.input)).toEqual([{ draft: 5, revision: 2 }]);
		expect(drafts.outcome).toBe('Sent');
		expect(drafts.editable).toBe(false);
		expect(drafts.outstanding).toBe(false);
		expect(drafts.acting).toBe(false);
	});

	it('sent with a SENT_COPY_FAILED warning says the copy is missing from sent mail', async () => {
		const sent: CommandResult<unknown> = {
			success: true,
			data: { draft: 5 },
			warnings: [{ code: 'SENT_COPY_FAILED', message: 'append failed' }],
		};
		const { drafts } = await shown({
			'mail-draft-show': [ok(open), ok(open), ok(draftData(5, 3, { state: 'sent' }))],
			'mail-draft-send': [sent],
		});
		await drafts.send();
		expect(drafts.outcome).toBe('Sent. Its copy could not be saved in your sent mail');
	});

	it('what is typed is saved first, and the send carries the revision that save made', async () => {
		const { drafts, named } = await shown({
			'mail-draft-show': [
				ok(open),
				ok(draftData(5, 3, { body: 'Changed' })),
				ok(draftData(5, 4, { state: 'sent' })),
			],
			'mail-draft-update': [ok(draftData(5, 3, { body: 'Changed' }))],
			'mail-draft-send': [ok({ draft: 5 })],
		});
		drafts.edit('body', 'Changed');
		await drafts.send();
		expect(named('mail-draft-update')[0]?.input.revision).toBe(2);
		expect(named('mail-draft-show')[1]?.input).toEqual({ draft: 5, revision: 3 });
		expect(named('mail-draft-send')[0]?.input).toEqual({ draft: 5, revision: 3 });
	});

	it('declined: not sent, and the draft stays open to change or send again', async () => {
		const { drafts } = await shown({
			'mail-draft-show': [ok(open)],
			'mail-draft-send': [failed('CONFIRMATION_DECLINED', 'declined')],
		});
		await drafts.send();
		expect(drafts.outcome).toBe('Not sent');
		expect(drafts.editable).toBe(true);
		expect(drafts.outstanding).toBe(false);
	});

	it('waiting in the inbox: no second send is asked, and confirmation-get reads the answer', async () => {
		const { drafts, named } = await shown({
			'mail-draft-show': [ok(open), ok(open), ok(draftData(5, 3, { state: 'sent' }))],
			'mail-draft-send': [
				failed('CONFIRMATION_PENDING', 'pending', { details: { notification: 'n-1' } }),
			],
			'confirmation-get': [
				ok({ state: 'pending' }),
				ok({ state: 'confirmed', result: ok({ draft: 5 }) }),
			],
		});
		await drafts.send();
		expect(drafts.outcome).toBe('Waiting for your answer in the inbox');
		expect(drafts.outstanding).toBe(true);
		expect(drafts.editable).toBe(false);
		await drafts.send();
		expect(drafts.notice?.text).toBe('A send of this draft waits for your answer in Loam');
		expect(named('mail-draft-send')).toHaveLength(1);
		await drafts.refresh();
		expect(named('confirmation-get')[0]?.input).toEqual({ notification: 'n-1' });
		expect(drafts.outstanding).toBe(true);
		await drafts.refresh();
		expect(drafts.outcome).toBe('Sent');
		expect(drafts.outstanding).toBe(false);
		expect(named('mail-draft-send')).toHaveLength(1);
	});

	it('an inbox answer declined or expired says so, and Send asks again', async () => {
		for (const [state, words] of [
			['declined', 'Not sent'],
			['expired', 'The question expired before you answered: Send asks again'],
		] as const) {
			const { drafts } = await shown({
				'mail-draft-show': [ok(open)],
				'mail-draft-send': [
					failed('CONFIRMATION_PENDING', 'pending', { details: { notification: 'n-2' } }),
				],
				'confirmation-get': [ok({ state })],
			});
			await drafts.send();
			await drafts.refresh();
			expect(drafts.outcome, state).toBe(words);
			expect(drafts.editable, state).toBe(true);
		}
	});

	it('a send asked in the shell is never said declined while the draft shows nothing of it', async () => {
		const { drafts, named } = await shown({
			// The view's read, the preview, the record's read and the view's read again; then the engine shows it sent.
			'mail-draft-show': [
				ok(open),
				ok(open),
				ok(open),
				ok(open),
				ok(draftData(5, 3, { state: 'sent' })),
			],
			'mail-draft-send': [
				failed('CONFIRMATION_PENDING', 'pending', { details: { overlay: 'o-1' } }),
			],
		});
		await drafts.send();
		expect(drafts.outcome).toBe('Loam is already asking you about this send: answer it there');
		expect(drafts.outstanding).toBe(true);
		await drafts.refresh();
		expect(named('confirmation-get')).toEqual([]);
		expect(drafts.outcome).toBe(SHELL_TEXT);
		expect(drafts.outcome).not.toMatch(/^Not sent/);
		expect(drafts.outstanding).toBe(false);
		// Once the engine shows it sent, the engine's state is said.
		await drafts.refresh();
		expect(drafts.outcome).toBe('This draft was sent');
		expect(named('mail-draft-send')).toHaveLength(1);
	});

	it('changed since the person looked: read again and shown, for each code 5.3 names', async () => {
		for (const code of [
			'PREVIEW_CHANGED',
			'MOUNT_PREVIEW_CHANGED',
			'DRAFT_CHANGED',
			'MOUNT_APPROVAL_UNAVAILABLE',
		]) {
			const { drafts, named } = await shown({
				'mail-draft-show': [ok(open), ok(open), ok(draftData(5, 6, { subject: 'Theirs' }))],
				'mail-draft-send': [failed(code, 'changed')],
			});
			await drafts.send();
			expect(drafts.outcome, code).toBe('This changed since you looked: check it and send again');
			expect(drafts.draft?.revision, code).toBe(6);
			expect(drafts.subject, code).toBe('Theirs');
			expect(drafts.editable, code).toBe(true);
			expect(named('mail-draft-send'), code).toHaveLength(1);
		}
	});

	it('a preview the shell could not show, read again past the ceiling, is said as the ceiling', async () => {
		const { drafts } = await shown({
			'mail-draft-show': [ok(open), ok(open), ok(draftData(5, 6, { to: addresses(80) }))],
			'mail-draft-send': [failed('MOUNT_APPROVAL_UNAVAILABLE', 'too large')],
		});
		await drafts.send();
		expect(drafts.notice?.code).toBe('PAST_CEILING');
		expect(drafts.ceiling?.text).toMatch(/has 80\. Remove 1 recipient,/);
	});

	it('MOUNT_UNREACHABLE: not known, never sent again, and let go only when Mail holds no send of it', async () => {
		const { drafts, named } = await shown({
			'mail-draft-show': [ok(open)],
			'mail-draft-send': [failed('MOUNT_UNREACHABLE', 'gone')],
			'mail-status': [ok({ outbound: { sending: 1 } }), ok({ outbound: { sending: 0 } })],
		});
		await drafts.send();
		expect(drafts.outcome).toBe(UNKNOWN);
		expect(drafts.outstanding).toBe(true);
		expect(drafts.editable).toBe(false);
		await drafts.refresh();
		expect(drafts.outstanding).toBe(true);
		await drafts.refresh();
		expect(drafts.outcome).toBe('Mail holds no send of it: it did not go. Send asks you again');
		expect(drafts.outstanding).toBe(false);
		expect(named('mail-draft-send')).toHaveLength(1);
	});

	it('MOUNT_UNREACHABLE, then the engine holds it as unknown: said so, and settled in V1', async () => {
		const { drafts, named } = await shown({
			'mail-draft-show': [ok(open), ok(open), ok(draftData(5, 3, { state: 'unknown' }))],
			'mail-draft-send': [failed('MOUNT_UNREACHABLE', 'gone')],
		});
		await drafts.send();
		await drafts.refresh();
		expect(drafts.outcome).toBe(UNKNOWN);
		expect(drafts.outstanding).toBe(false);
		expect(named('mail-draft-send')).toHaveLength(1);
	});

	it("SEND_OUTCOME_UNKNOWN: the engine's unknown, said with where to settle it, and the draft read-only", async () => {
		const { drafts, named } = await shown({
			'mail-draft-show': [ok(open), ok(open), ok(draftData(5, 3, { state: 'unknown' }))],
			'mail-draft-send': [failed('SEND_OUTCOME_UNKNOWN', 'dropped')],
		});
		await drafts.send();
		expect(drafts.outcome).toBe(UNKNOWN);
		expect(drafts.draft?.state).toBe('unknown');
		expect(drafts.editable).toBe(false);
		await drafts.send();
		expect(named('mail-draft-send')).toHaveLength(1);
	});

	it('a preview that finds the draft no longer open says how it stands and asks nothing', async () => {
		const { drafts, named } = await shown({
			'mail-draft-show': [ok(open), ok(draftData(5, 2, { state: 'sent' }))],
		});
		await drafts.send();
		expect(drafts.outcome).toBe('This draft was sent');
		expect(named('mail-draft-send')).toEqual([]);
	});
});

describe('Send: the ceiling (5.3, pinned by engine/tests/f7i_draft_fits_the_shell.rs)', () => {
	it("measures the fixture as the engine's draft: 42 values and 2 for each recipient", () => {
		expect(valuesIn(draftData(1, 1, { to: [] }), 10_000)).toBe(42);
		expect(valuesIn(draftData(1, 1, { to: addresses(79) }), 10_000)).toBe(PREVIEW_VALUES_MAX);
		expect(valuesIn(draftData(1, 1, { to: addresses(80) }), 10_000)).toBe(202);
		expect(MOST_CONFIRMED_RECIPIENTS).toBe(79);
		expect(pastCeiling(draftData(1, 1, { to: addresses(79) }))).toBeNull();
	});

	it('79 recipients are sent; 80 are refused in words, shown before Send and with no send called', async () => {
		const fits = await shown({
			'mail-draft-show': [ok(draftData(5, 2, { to: addresses(79) }))],
			'mail-draft-send': [failed('CONFIRMATION_DECLINED')],
		});
		expect(fits.drafts.ceiling).toBeNull();
		await fits.drafts.send();
		expect(fits.named('mail-draft-send')).toHaveLength(1);

		const past = await shown({
			'mail-draft-show': [
				ok(draftData(5, 2, { to: addresses(40), cc: addresses(30), bcc: addresses(10) })),
			],
		});
		const words =
			'Loam can show a send to at most 79 recipients to confirm it, and this draft has 80. Remove 1 recipient, or send it at the terminal';
		expect(past.drafts.ceiling?.text).toBe(words);
		await past.drafts.send();
		expect(past.named('mail-draft-send')).toEqual([]);
		expect(past.drafts.notice?.text).toBe(words);
		expect(past.drafts.outcome).toBe('');
		expect(past.drafts.acting).toBe(false);
	});

	it('a body past 64 KB is refused in words with no send called, however few its recipients', async () => {
		const body = 'x'.repeat(PREVIEW_MAX_BYTES);
		const long = draftData(5, 2, { body });
		expect(bytesOf(long)).toBeGreaterThan(PREVIEW_MAX_BYTES);
		const { drafts, named } = await shown({ 'mail-draft-show': [ok(long)] });
		await drafts.send();
		expect(named('mail-draft-send')).toEqual([]);
		expect(drafts.notice?.text).toMatch(
			/^This draft is too long for Loam to show whole to confirm it \(\d+ KB, of at most 64 KB\)\. Shorten its text, or send it at the terminal$/
		);
	});

	it('removing recipients clears the refusal once saved under the ceiling', async () => {
		const { drafts, named } = await shown({
			'mail-draft-show': [
				ok(draftData(5, 2, { to: addresses(81) })),
				ok(draftData(5, 3, { to: addresses(79) })),
			],
			'mail-draft-update': [ok(draftData(5, 3, { to: addresses(79) }))],
			'mail-draft-send': [failed('CONFIRMATION_DECLINED')],
		});
		expect(drafts.ceiling?.text).toMatch(/Remove 2 recipients,/);
		drafts.edit('to', addresses(79).join(', '));
		expect(drafts.ceiling).toBeNull();
		await drafts.send();
		expect(named('mail-draft-send')[0]?.input).toEqual({ draft: 5, revision: 3 });
	});
});

describe('Send: the shared record against the engine (F7i review)', () => {
	it('a send that went holds the draft even when the read after it fails', async () => {
		const { drafts, named } = await shown({
			'mail-draft-show': [ok(open), ok(open), failed('MOUNT_UNREACHABLE', 'gone')],
			'mail-draft-send': [ok({ draft: 5 })],
		});
		await drafts.send();
		expect(drafts.draft?.state).toBe('open');
		expect(drafts.outcome).toBe('Sent');
		expect(drafts.editable).toBe(false);
		await drafts.send();
		expect(named('mail-draft-send')).toHaveLength(1);
	});

	it('SEND_OUTCOME_UNKNOWN holds the draft even when the read after it fails', async () => {
		const { drafts, named } = await shown({
			'mail-draft-show': [ok(open), ok(open), failed('MOUNT_UNREACHABLE', 'gone')],
			'mail-draft-send': [failed('SEND_OUTCOME_UNKNOWN', 'dropped')],
		});
		await drafts.send();
		expect(drafts.outcome).toBe(UNKNOWN_TEXT);
		expect(drafts.editable).toBe(false);
		drafts.edit('body', 'Changed');
		expect(drafts.body).toBe('A first note.');
		await drafts.send();
		expect(named('mail-draft-send')).toHaveLength(1);
	});

	it('a pruned inbox question is reconciled from the draft and the outbound', async () => {
		const { drafts } = await shown({
			'mail-draft-show': [ok(open)],
			'mail-draft-send': [
				failed('CONFIRMATION_PENDING', 'pending', { details: { notification: 'n-9' } }),
			],
			'confirmation-get': [failed('NOTIFICATION_NOT_FOUND', 'pruned')],
			'mail-status': [ok({ outbound: { sending: 0, unknown: 0, unknownSends: [] } })],
		});
		await drafts.send();
		expect(drafts.editable).toBe(false);
		await drafts.refresh();
		expect(drafts.outcome).toBe('Mail holds no send of it: it did not go. Send asks you again');
		expect(drafts.outstanding).toBe(false);
		expect(drafts.editable).toBe(true);
	});

	it('a confirmation-get that fails for a while keeps the inbox question waiting', async () => {
		const { drafts } = await shown({
			'mail-draft-show': [ok(open)],
			'mail-draft-send': [
				failed('CONFIRMATION_PENDING', 'pending', { details: { notification: 'n-9' } }),
			],
			'confirmation-get': [failed('MOUNT_UNREACHABLE', 'busy')],
		});
		await drafts.send();
		await drafts.refresh();
		expect(drafts.outstanding).toBe(true);
		expect(drafts.outcome).toBe('Waiting for your answer in the inbox');
	});

	it("an old outcome yields to the engine's newer state", async () => {
		const { drafts } = await shown({
			'mail-draft-show': [ok(open), ok(open), ok(draftData(5, 3, { state: 'sent' }))],
			'mail-draft-send': [failed('CONFIRMATION_DECLINED', 'declined')],
		});
		await drafts.send();
		expect(drafts.outcome).toBe('Not sent');
		// Sent by another caller since: the declined outcome describes revision 2 only.
		await drafts.openDraft(5);
		expect(drafts.draft?.state).toBe('sent');
		expect(drafts.outcome).toBe('This draft was sent');
	});

	it("MOUNT_APPROVAL_UNAVAILABLE on an unchanged revision is said as Loam's refusal, not a change", async () => {
		const { drafts } = await shown({
			'mail-draft-show': [ok(open)],
			'mail-draft-send': [failed('MOUNT_APPROVAL_UNAVAILABLE', 'cannot show')],
		});
		await drafts.send();
		expect(drafts.notice?.text).toBe("Loam can't show all of this to confirm it");
		expect(drafts.outcome).not.toBe('This changed since you looked: check it and send again');
		expect(drafts.draft?.revision).toBe(2);
	});

	it('Send on a draft already known past the ceiling makes no call at all', async () => {
		const { drafts, calls } = await shown({
			'mail-draft-show': [ok(draftData(5, 2, { to: addresses(80) }))],
		});
		expect(drafts.ceiling).not.toBeNull();
		const before = calls.length;
		await drafts.send();
		expect(calls.length).toBe(before);
		expect(drafts.notice?.code).toBe('PAST_CEILING');
	});

	it('an inbox-confirmed send whose stored result says sentCopy false says the copy is missing', async () => {
		const { drafts } = await shown({
			'mail-draft-show': [ok(open), ok(open), ok(draftData(5, 3, { state: 'sent' }))],
			'mail-draft-send': [
				failed('CONFIRMATION_PENDING', 'pending', { details: { notification: 'n-5' } }),
			],
			'confirmation-get': [
				ok({ state: 'confirmed', result: ok({ draft: 5, state: 'sent', sentCopy: false }) }),
			],
		});
		await drafts.send();
		await drafts.refresh();
		expect(drafts.outcome).toBe('Sent. Its copy could not be saved in your sent mail');
	});

	it('the shared record is the one a view given it reads', async () => {
		const { client, named } = scripted({
			'mail-draft-show': [ok(open)],
			'confirmation-get': [ok({ state: 'pending' }), ok({ state: 'pending' })],
		});
		const sends = new Sends(client);
		// A send of revision 2 asked elsewhere (F6's reply) waits in the inbox.
		expect(sends.begin(5, 2)).not.toBeNull();
		sends.took(
			5,
			2,
			failed('CONFIRMATION_PENDING', 'pending', { details: { notification: 'n-1' } })
		);
		const drafts = new DraftsView(
			client,
			() => {},
			() => {},
			sends
		);
		await drafts.openDraft(5);
		expect(drafts.waiting).toBe(true);
		expect(drafts.outcome).toBe('Waiting for your answer in the inbox');
		await drafts.send();
		expect(named('mail-draft-send')).toHaveLength(0);
		// A later revision is not held by it.
		expect(sends.holding(5, 3)).toBeNull();
	});
});

describe('Send: the shared record, second review (F7i)', () => {
	it('a send result that comes after a newer send was asked leaves the newer record as it is', () => {
		const sends = new Sends(scripted({}).client);
		const first = sends.begin(5, 2);
		expect(first).not.toBeNull();
		// Settled in V1, then asked again at the revision the settle left.
		sends.settled(5, 4, false);
		const second = sends.begin(5, 4);
		expect(second).not.toBeNull();
		sends.took(
			5,
			4,
			failed('CONFIRMATION_PENDING', 'pending', { details: { notification: 'n-9' } }),
			second ?? undefined
		);
		// The first call's result comes late.
		sends.took(5, 2, failed('SEND_OUTCOME_UNKNOWN', 'dropped'), first ?? undefined);
		expect(sends.get(5)?.kind).toBe('inbox');
		expect(sends.get(5)?.revision).toBe(4);
		expect(sends.holding(5, 4)?.kind).toBe('inbox');
	});

	it("an action's note yields to a newer state the engine reports", async () => {
		const { drafts } = await shown({
			'mail-draft-show': [ok(open), ok(draftData(5, 4, { state: 'unknown' }))],
			'mail-draft-update': [ok(draftData(5, 3))],
		});
		drafts.edit('body', 'Changed');
		expect(await drafts.save()).toBe(true);
		expect(drafts.outcome).toBe('Draft saved');
		await drafts.refresh();
		expect(drafts.draft?.state).toBe('unknown');
		expect(drafts.outcome).toBe(UNKNOWN);
	});

	it("a declined send's words yield to a send under way at the same revision", async () => {
		const { drafts } = await shown({
			'mail-draft-show': [ok(open), ok(open), ok(draftData(5, 2, { state: 'sending' }))],
			'mail-draft-send': [failed('CONFIRMATION_DECLINED', 'No')],
		});
		await drafts.send();
		expect(drafts.outcome).toBe('Not sent');
		await drafts.refresh();
		expect(drafts.draft?.state).toBe('sending');
		expect(drafts.outcome).toBe('This draft is being sent');
	});
});

describe('draft attachments', () => {
	const file = {
		name: 'notes.bin',
		size: 200000,
		type: 'application/octet-stream',
		typeDiffers: false,
		sha256: 'a'.repeat(64),
	};
	it('checks room before reading bytes, uploads in order and removes by the completed revision', async () => {
		const attached = draftData(5, 3);
		const { drafts, named } = await shown({
			'mail-draft-show': [ok(open)],
			'mail-draft-file-add': [
				ok({ complete: false }),
				ok({ complete: false }),
				ok({ ...attached, content: { ...attached.content, files: [file] } }),
			],
			'mail-draft-file-remove': [ok(draftData(5, 4))],
		});
		const bytes = new Uint8Array(file.size).fill(7);
		await drafts.changeFile(new File([bytes], file.name));
		const windows = named('mail-draft-file-add').map((c) => c.input);
		expect(windows[0]).toMatchObject({ size: file.size, from: 0, bytes: '' });
		expect(windows.slice(1).map((w) => w.from)).toEqual([0, 180 * 1024]);
		expect(
			Buffer.concat(windows.slice(1).map((w) => Buffer.from(String(w.bytes), 'base64'))).equals(
				bytes
			)
		).toBe(true);
		expect(drafts.draft?.content.files).toEqual([file]);
		await drafts.changeFile(file.sha256);
		expect(named('mail-draft-file-remove')[0]?.input).toEqual({
			draft: 5,
			revision: 3,
			file: file.sha256,
		});
		expect(drafts.draft?.revision).toBe(4);
	});
	it.each([false, true])(
		'warns before saving over another edit after a refused file removal (retry removal: %s)',
		async (retry) => {
			const revision = retry ? 4 : 3;
			const attached = (revision: number, subject: string, body = 'Original') => ({
				...open,
				revision,
				content: { ...open.content, subject, body, files: [file] },
			});
			const { drafts, named } = await shown({
				'mail-draft-show': [ok(attached(2, 'old')), ok(attached(3, 'other'))],
				'mail-draft-file-remove': [
					failed('DRAFT_CHANGED', 'Changed'),
					ok(draftData(5, 4, { subject: 'other' })),
				],
				'mail-draft-update': [
					ok(
						retry ? draftData(5, 5, { subject: 'old', body: 'Mine' }) : attached(4, 'old', 'Mine')
					),
				],
			});
			drafts.edit('body', 'Mine');
			await drafts.changeFile(file.sha256);
			expect(drafts).toMatchObject({ body: 'Mine', subject: 'old', saved: false });
			expect(named('mail-draft-update')).toHaveLength(0);
			const warning = drafts.replacementWarning;
			if (retry) {
				await drafts.changeFile(file.sha256);
				expect(drafts.replacementWarning).toBe(warning);
			}
			expect(await drafts.save()).toBe(true);
			expect(named('mail-draft-update')[0]?.input).toMatchObject({
				revision,
				subject: 'old',
				body: 'Mine',
			});
			expect(warning).toMatch(/sav.*replace/i);
			expect(drafts.replacementWarning).toBe('');
		}
	);

	it('removes a file without first saving edits that may put the draft over its limit', async () => {
		const { drafts, named } = await shown({
			'mail-draft-show': [ok({ ...open, content: { ...open.content, files: [file] } })],
			'mail-draft-file-remove': [ok(draftData(5, 3))],
		});
		drafts.edit('body', 'Still typing');
		await drafts.changeFile(file.sha256);
		expect(drafts.body).toBe('Still typing');
		expect(drafts.saved).toBe(false);
		expect(named('mail-draft-update')).toEqual([]);
		expect(drafts.draft?.revision).toBe(3);
	});
	it('checks a resumed prefix before sending the next window', async () => {
		const resume = {
			from: 1,
			sha256: 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb',
		};
		const { drafts, named } = await shown({
			'mail-draft-show': [ok(open)],
			'mail-draft-file-add': [ok({ resume }), ok({ resume }), ok(draftData(5, 3))],
		});
		await drafts.changeFile(new File(['xy'], 'memo'));
		expect(named('mail-draft-file-add')).toHaveLength(1);
		await drafts.changeFile(new File(['ab'], 'memo'));
		expect(named('mail-draft-file-add')[2]?.input).toMatchObject({ from: 1, bytes: 'Yg==' });
	});
	it('shows the remaining space and reads no bytes after a refusal', async () => {
		const { drafts } = await shown({
			'mail-draft-show': [ok(open)],
			'mail-draft-file-add': [failed('DRAFT_TOO_LARGE', 'Only 123 bytes left')],
		});
		const selected = new File(['hello'], file.name);
		selected.slice = () => {
			throw new Error('read before checking room');
		};
		await drafts.changeFile(selected);
		expect(drafts.notice?.text).toContain('123');
		expect(drafts.draft?.revision).toBe(2);
	});
	it('counts the file list and each attachment alongside the recipients', () => {
		const many = draftData(5, 2, { to: addresses(49) });
		const withFiles = { ...many, content: { ...many.content, files: Array(10).fill(file) } };
		expect(pastCeiling(withFiles)?.text).toContain('48 recipients');
	});
});
