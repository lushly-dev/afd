/**
 * V9 adopting `loam-batch-review` (Mail step F9b, spec sections 4.1–4.7, 7 and AC 10):
 * - `toBatchV1` maps shared content (From, questions+answers, shared text), replies (title, state,
 *   choosable, differs, fields, compareTo, writer, warning for `replyToDiffers`, facts for `inputs`)
 *   and Mail's ceiling (`{ head: 11, perItem: 12, perDone: 1, entries: '/replyset/replies' }`).
 * - `previewPart` runs Mail's `previewAgrees` (F7k findings 239 and 250) and delivers disagreement
 *   to the kit as `kind: 'changed'`; valid previews pass `raw` unchanged so the kit measures them.
 * - `actPart` delivers every `BatchOutcomeV1` kind (including `done`, `partial`, `unknown`, `declined`,
 *   `waiting`, `asking`, `busy`, `too-large`, `changed`, `lost`, `refused`), preserves copy rule
 *   (`details.createdAt`), and rereads Mail so the kit plans the next part.
 * - `batchBlocked` covers unsaved edits, earlier-copy writing, and an unknown set.
 */

import { measurePreview, PREVIEW_LIMITS_V1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { bytesOf, PREVIEW_MAX_BYTES, PREVIEW_VALUES_MAX, valuesIn } from '../src/ceiling.js';
import { LOAM_CODES } from '../src/replyset-codes.js';
import type { ReplyData } from '../src/replyset-data.js';
import { ReplySetsView } from '../src/replysets.js';
import { MADE, partPreview, replysetData, written } from './replyset-fixtures.js';
import { type Answer, failed, ok, scripted } from './scripted.js';

function viewOf(answers: Record<string, Answer[]> = {}, startMs = 1_765_000_000_000) {
	const clock = { now: startMs };
	const script = scripted(answers);
	const view = new ReplySetsView(
		script.client,
		() => {},
		() => clock.now,
		() => {}
	);
	return { ...script, view, clock };
}

describe('F9b: SDK measure and LOAM_CODES adoption', () => {
	it('ceiling.ts delegates limits and measurement to @lushly-dev/loam-sdk', () => {
		expect(PREVIEW_VALUES_MAX).toBe(PREVIEW_LIMITS_V1.maxValues);
		expect(PREVIEW_MAX_BYTES).toBe(PREVIEW_LIMITS_V1.maxBytes);
		const sample = partPreview(1, 4, written(15));
		expect(valuesIn(sample)).toBe(measurePreview(sample).values);
		expect(bytesOf(sample)).toBe(measurePreview(sample).bytes);
		expect(LOAM_CODES.has('MOUNT_APPROVAL_UNAVAILABLE')).toBe(true);
	});
});

describe('F9b: V9 maps ReplySetData to BatchV1 (AC 10)', () => {
	it('maps shared fields, items, replyToDiffers warning, inputs facts, and Mail ceiling', async () => {
		const data = replysetData(
			1,
			4,
			[
				{
					reply: 1,
					text: 'Custom text.',
					differs: true,
					author: { kind: 'agent', name: 'DraftBot', token: 't1' },
				},
				{ reply: 2, text: 'Shared text.', differs: false },
				{ reply: 3, text: '', differs: false },
				{ reply: 4, state: 'sent', text: 'Shared text.' },
				{ reply: 5, state: 'failed', text: 'Shared text.' },
				{ reply: 6, state: 'unknown', text: 'Shared text.' },
			],
			{
				state: 'partial',
				sharedText: 'Shared text.',
				questions: [
					{
						id: 1,
						revision: 2,
						question: 'Does Thursday work?',
						answer: 'Yes, Thursday works.',
						answeredBy: { kind: 'human' },
					},
				],
			}
		);
		const firstReply = data.replyset.replies[0] as ReplyData | undefined;
		if (firstReply) {
			firstReply.replyToDiffers = true;
			firstReply.inputs = {
				message: 7,
				answers: [{ question: 1, revision: 2 }],
			};
		}
		const { view } = viewOf({ 'mail-replyset-show': [ok(data)] });
		await view.openSet(1);

		const batch = view.batch;
		expect(batch).not.toBeNull();
		expect(batch?.batch).toBe('1');
		expect(batch?.copy).toBe(MADE);
		expect(batch?.revision).toBe(4);
		expect(batch?.irreversible).toBe(true);
		expect(batch?.verbs).toEqual({ act: 'Send', done: 'Sent', item: 'reply', items: 'replies' });
		expect(batch?.ceiling).toEqual({
			head: 11,
			perItem: 12,
			perDone: 1,
			entries: '/replyset/replies',
		});

		expect(batch?.shared.map((f) => f.key)).toEqual(['from', 'question-1', 'sharedText']);
		expect(batch?.shared[0]?.text).toBe('me@example.com');
		expect(batch?.shared[2]?.text).toBe('Shared text.');

		expect(batch?.items.map((it) => [it.id, it.state, it.choosable])).toEqual([
			[1, 'ready', true],
			[2, 'ready', true],
			[3, 'unwritten', false],
			[4, 'done', false],
			[5, 'failed', true],
			[6, 'unknown', false],
		]);
		expect(batch?.items[0]?.differs).toBe(true);
		expect(batch?.items[0]?.compareTo).toBe('sharedText');
		expect(batch?.items[0]?.writer).toBe('DraftBot (token t1)');
		expect(batch?.items[0]?.warning).toMatch(/asks for replies at an address other than/);
		expect(batch?.items[0]?.facts?.[0]?.text).toContain('message 7');
		expect(batch?.items[0]?.facts?.[0]?.text).toContain('the answer to question 1');
	});

	it('sets batchBlocked for unsaved edits, earlier-copy writing, and an unknown set', async () => {
		const three = replysetData(1, 4, written(3));
		const otherCopy = replysetData(1, 4, written(3));
		otherCopy.replyset.createdAt = MADE + 5_000;
		const { view } = viewOf({
			'mail-replyset-show': [ok(three), ok(otherCopy)],
		});
		await view.openSet(1);
		expect(view.batchBlocked).toBeNull();

		view.typeReply(1, 'Edited text.');
		expect(view.batchBlocked).toBe('Save or discard your changes first');

		// Reloading onto another copy leaves earlier-copy writing -> still blocked.
		await view.refresh();
		expect(view.earlier).toBe(true);
		expect(view.batchBlocked).toMatch(/new copy/i);

		view.discardUnsent();
		expect(view.batchBlocked).toBeNull();

		// Unknown set state -> blocked until settled.
		const unknownSet = replysetData(
			2,
			1,
			[{ reply: 1, state: 'unknown', text: 'Yes.' }, ...written(1, 2)],
			{ state: 'unknown' }
		);
		const unknownView = viewOf({ 'mail-replyset-show': [ok(unknownSet)] }).view;
		await unknownView.openSet(2);
		expect(unknownView.batchBlocked).toBe('Settle the reply whose outcome is unknown first');
	});
});

describe('F9b: previewPart keeps previewAgrees (findings 239 and 250) and passes raw to the kit', () => {
	it('delivers valid preview raw unchanged to batchPreviews', async () => {
		const three = replysetData(1, 4, written(3));
		const preview = partPreview(1, 4, written(2));
		const { view, named } = viewOf({
			'mail-replyset-show': [ok(three)],
			'mail-replyset-part-preview': [ok(preview)],
		});
		await view.openSet(1);

		await view.previewPart({ copy: MADE, revision: 4, part: 1, ids: [1, 2] });
		expect(named('mail-replyset-part-preview')[0]?.input).toEqual({
			replyset: 1,
			revision: 4,
			createdAt: MADE,
			replies: [1, 2],
		});
		expect(view.batchPreviews).toHaveLength(1);
		const delivered = view.batchPreviews[0];
		expect(delivered && 'raw' in delivered).toBe(true);
		if (delivered && 'raw' in delivered) {
			expect(delivered.raw).toEqual(preview);
			expect(delivered.ids).toEqual([1, 2]);
			expect(delivered.items).toHaveLength(2);
		}
	});

	it('finding 239: preview disagreeing on reply body reaches the kit as changed', async () => {
		const three = replysetData(1, 4, written(3));
		const tampered = partPreview(1, 4, [{ reply: 1, text: 'Tampered body.' }]);
		const { view } = viewOf({
			'mail-replyset-show': [ok(three), ok(three)],
			'mail-replyset-part-preview': [ok(tampered)],
		});
		await view.openSet(1);

		await view.previewPart({ copy: MADE, revision: 4, part: 1, ids: [1] });
		expect(view.batchPreviews).toHaveLength(1);
		const delivered = view.batchPreviews[0];
		expect(delivered && 'refused' in delivered && delivered.kind).toBe('changed');
	});

	it('finding 250: preview disagreeing on from or alreadySent reaches the kit as changed', async () => {
		const three = replysetData(1, 4, written(3));
		const badAlreadySent = partPreview(1, 4, written(1), ['stranger@example.com']);
		const { view } = viewOf({
			'mail-replyset-show': [ok(three), ok(three)],
			'mail-replyset-part-preview': [ok(badAlreadySent)],
		});
		await view.openSet(1);

		await view.previewPart({ copy: MADE, revision: 4, part: 1, ids: [1] });
		const delivered = view.batchPreviews[0];
		expect(delivered && 'refused' in delivered && delivered.kind).toBe('changed');
	});
});

describe('F9b: actPart maps all 4.5 outcomes and updates batch via reread', () => {
	it('delivers done and rereads Mail so batch advances revision', async () => {
		const three = replysetData(1, 4, written(3));
		const after = replysetData(
			1,
			5,
			[{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)],
			{
				state: 'partial',
			}
		);
		const { view, named } = viewOf({
			'mail-replyset-show': [ok(three), ok(after)],
			'mail-replyset-part-send': [ok({ replyset: 1, revision: 5, state: 'partial', sent: 1 })],
		});
		await view.openSet(1);
		await view.actPart({ copy: MADE, revision: 4, part: 1, ids: [1] });

		expect(named('mail-replyset-part-send')[0]?.input).toEqual({
			replyset: 1,
			revision: 4,
			createdAt: MADE,
			replies: [1],
		});
		expect(view.batchOutcomes[0]?.kind).toBe('done');
		expect(view.batch?.revision).toBe(5);
		expect(view.batch?.items[0]?.state).toBe('done');
	});

	it.each([
		[
			'too-large (kernel measure in details)',
			failed('MOUNT_APPROVAL_UNAVAILABLE', 'too large', {
				details: { values: 203, bytes: 4000, maxValues: 200, maxBytes: 65536 },
			}),
			'too-large',
		],
		[
			'changed (failed preview read without measure)',
			failed('MOUNT_APPROVAL_UNAVAILABLE', 'preview failed'),
			'changed',
		],
		[
			'partial (provider failure with sent and failedReply)',
			failed('PROVIDER_REFUSED', 'smtp refused', {
				details: { sent: 1, failedReply: 2, remaining: 1 },
			}),
			'partial',
		],
		['unknown (SEND_OUTCOME_UNKNOWN)', failed('SEND_OUTCOME_UNKNOWN', 'unknown'), 'unknown'],
		['declined (CONFIRMATION_DECLINED)', failed('CONFIRMATION_DECLINED', 'declined'), 'declined'],
		[
			'waiting (CONFIRMATION_PENDING with notification)',
			failed('CONFIRMATION_PENDING', 'pending', {
				details: { notification: 'ntf_1234567890abcdef', expiresAt: 1_765_000_600_000 },
			}),
			'waiting',
		],
		[
			'asking (CONFIRMATION_PENDING without notification)',
			failed('CONFIRMATION_PENDING', 'asking'),
			'asking',
		],
		['busy (OVERLAY_MODAL_BUSY)', failed('OVERLAY_MODAL_BUSY', 'busy'), 'busy'],
		['changed (PREVIEW_CHANGED)', failed('PREVIEW_CHANGED', 'changed'), 'changed'],
		['lost (MOUNT_UNREACHABLE)', failed('MOUNT_UNREACHABLE', 'lost'), 'lost'],
		['refused (INVALID_INPUT)', failed('INVALID_INPUT', 'bad input'), 'refused'],
	])('maps %s to BatchOutcomeV1 kind %s', async (_label, answer, expectedKind) => {
		const three = replysetData(1, 4, written(3));
		const { view } = viewOf({
			'mail-replyset-show': [ok(three), ok(three)],
			'mail-replyset-part-send': [answer],
		});
		await view.openSet(1);
		await view.actPart({ copy: MADE, revision: 4, part: 1, ids: [1, 2] });
		expect(view.batchOutcomes[0]?.kind).toBe(expectedKind);
	});
});
