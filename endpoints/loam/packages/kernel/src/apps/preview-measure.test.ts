/**
 * Mail step F9a (BR7): the kernel's `mounted-approvals.ts` imports `measurePreview` from
 * `@lushly-dev/loam-sdk` and includes the measure in `details` on a ceiling refusal.
 * Pins exact edges: 200/201 values and 65,536/65,537 bytes.
 */

import { measurePreview, PREVIEW_LIMITS_V1 } from '@lushly-dev/loam-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { MAILFIX_SEND_PREVIEW } from '../../scenarios/mailfix-mount.js';
import { p5Base, type SeededKernel } from '../../scenarios/seeds.js';
import { canonicalJson } from '../trust-records.js';

const seeded: SeededKernel[] = [];
afterEach(async () => {
	for (const each of seeded.splice(0)) await each.dispose();
});

function replysetPreview(
	replies: number,
	{
		sent = 0,
		text = (index: number) => `Thanks, confirmed for item ${index}.`,
	}: { sent?: number; text?: (index: number) => string } = {}
) {
	return {
		replyset: {
			id: 1,
			revision: 2 * replies + 1,
			state: sent > 0 ? 'partial' : 'open',
			from: 'me@example.com',
			content: {
				trust: 'content',
				sharedText: 'Thanks, confirmed.',
				alreadySent: Array.from({ length: sent }, (_, index) => `sent${index + 1}@example.org`),
			},
			replies: Array.from({ length: replies }, (_, index) => ({
				differs: true,
				replyToDiffers: false,
				author: `tok_${index % 2}`,
				authorName: 'Copilot',
				content: {
					trust: 'content',
					to: `sender${index + 1}@example.org`,
					toName: `Sender ${index + 1}`,
					subject: `Re: Cohort item ${index + 1}`,
					text: text(index + 1),
				},
			})),
		},
	};
}

const bytesOf = (value: unknown): number => new TextEncoder().encode(canonicalJson(value)).length;

function previewOfBytes(bytes: number) {
	const bare = bytesOf(replysetPreview(10, { text: (index) => (index === 1 ? '' : 'Hi.') }));
	const made = replysetPreview(10, {
		text: (index) => (index === 1 ? 'x'.repeat(bytes - bare) : 'Hi.'),
	});
	expect(bytesOf(made)).toBe(bytes);
	return made;
}

describe('BR7: shared SDK measurePreview and kernel ceiling refusal details', () => {
	it('measures 200 vs 201 values and 65,536 vs 65,537 bytes identically to the kernel fixtures', () => {
		const at200 = measurePreview(replysetPreview(17, { sent: 2 }));
		expect(at200).toEqual({
			values: 200,
			bytes: bytesOf(replysetPreview(17, { sent: 2 })),
			maxValues: PREVIEW_LIMITS_V1.maxValues,
			maxBytes: PREVIEW_LIMITS_V1.maxBytes,
			fits: true,
		});

		const at201 = measurePreview(replysetPreview(17, { sent: 3 }));
		expect(at201.values).toBe(201);
		expect(at201.fits).toBe(false);

		const at64k = measurePreview(previewOfBytes(65_536));
		expect(at64k.bytes).toBe(65_536);
		expect(at64k.fits).toBe(true);

		const over64k = measurePreview(previewOfBytes(65_537));
		expect(over64k.bytes).toBe(65_537);
		expect(over64k.fits).toBe(false);
	});

	it('carries the measure in details when refusing a preview past 200 values or 65,536 bytes', async () => {
		const made = await p5Base({ provider: true });
		seeded.push(made);
		const { kernel } = made;
		const mailfix = made.mailfix;
		if (!mailfix) throw new Error('p5-base mounts mailfix');
		await mailfix.server.execute('mailfix-draft-create', { thread: 'thr_1', body: 'Hi.' });

		const through = mailfix.transport.callTool.bind(mailfix.transport);
		let currentPreview: unknown = null;
		mailfix.transport.callTool = async (tool, args, signal, meta) => {
			const named = tool === 'afd-call' ? String((args as { command?: string }).command) : tool;
			if (named !== MAILFIX_SEND_PREVIEW.command) return through(tool, args, signal, meta);
			const body = { success: true, data: currentPreview };
			return { content: [{ type: 'text', text: JSON.stringify(body) }], structuredContent: body };
		};

		// 201 values -> refused with measure in details
		currentPreview = replysetPreview(17, { sent: 3 });
		const refusedValues = await kernel.agent.call('mailfix-draft-send', {
			draft: 'drf_1',
			revision: 1,
		});
		expect(refusedValues.success).toBe(false);
		expect(refusedValues.error?.code).toBe('MOUNT_APPROVAL_UNAVAILABLE');
		expect(refusedValues.error?.details).toEqual({
			values: 201,
			bytes: bytesOf(currentPreview),
			maxValues: 200,
			maxBytes: 65_536,
		});

		// 65,537 bytes -> refused with measure in details
		currentPreview = previewOfBytes(65_537);
		const refusedBytes = await kernel.agent.call('mailfix-draft-send', {
			draft: 'drf_1',
			revision: 1,
		});
		expect(refusedBytes.success).toBe(false);
		expect(refusedBytes.error?.code).toBe('MOUNT_APPROVAL_UNAVAILABLE');
		expect(refusedBytes.error?.details).toEqual({
			values: measurePreview(currentPreview).values,
			bytes: 65_537,
			maxValues: 200,
			maxBytes: 65_536,
		});
	});
});
