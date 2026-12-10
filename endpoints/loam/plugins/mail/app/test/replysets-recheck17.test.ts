// @vitest-environment happy-dom
/**
 * V9 under revision fencing, Astra's re-check 17 (step F7k, #4308): findings 113 to 117, each named `recheck N:` so one
 * `-t` pattern selects it. A send whose answer was lost awaits a read begun after it; a refusal for an earlier attempt
 * reads the set and its words retire once Mail shows that attempt settled; the Save warning and Cancel follow each
 * question V9 holds, let go by Loam's answer (F7k re-check 29), and name its replies; and an empty draft on a locked reply is a draft, with its Discard. 117 renders
 * the real `mail-reply` element in happy-dom, as the shell mounts it.
 */

import type { AppContextV1, CommandResult } from '@lushly-dev/loam-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { defineMailElements, type MailReply } from '../src/elements.js';
import { ReplySetsView, WAITING_TEXT } from '../src/replysets.js';
import { undated } from './replyset-dates.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, previewIds, refusedPreviewText } from './replyset-kit.js';
import { type Answer, failed, ok, scripted } from './scripted.js';

const three = replysetData(1, 4, written(3));
const inbox = failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } });
const mounted: HTMLElement[] = [];

afterEach(() => {
	for (const element of mounted.splice(0)) element.remove();
});

/** V9 showing set 1 at revision 4, each read of the set answering with `mail.now`. */
async function opened(answers: Record<string, Answer[]>) {
	const mail: { now: CommandResult<unknown> } = { now: ok(three) };
	const script = scripted({ 'mail-replyset-show': [() => mail.now], ...answers });
	const view = new ReplySetsView(script.client);
	await view.openSet(1);
	return { ...script, view, mail };
}

/** V9 showing set 1, `replies` chosen, checked against a preview and sent. */
async function sent(replies: number[], answers: Record<string, Answer[]>) {
	const shown = await opened({
		'mail-replyset-part-preview': [ok(partPreview(1, 4, written(replies.length)))],
		...answers,
	});
	await previewIds(shown.view, replies);
	await actIds(shown.view, replies);
	return shown;
}

describe('V9: a refusal for an earlier attempt reads the set (F7k re-check 17)', () => {
	it('recheck 114: a preview refused for attempt 9 reads the set, and its words retire once Mail shows it settled', async () => {
		const at = (revision: number, state: string) =>
			ok(
				replysetData(
					1,
					revision,
					[
						{ reply: 1, text: 'Yes.' },
						{ reply: 2, state, outbound: 9, text: 'Yes.' },
						{ reply: 3, text: 'Yes.' },
					],
					{ state: state === 'unknown' ? 'unknown' : 'partial' }
				)
			);
		const { view, mail, named } = await opened({
			'mail-replyset-part-preview': [
				failed('SEND_OUTCOME_UNKNOWN', 'an earlier send', { details: { outbound: 9 } }),
			],
		});
		mail.now = at(5, 'unknown');
		const reads = named('mail-replyset-show').length;
		await previewIds(view, [2]);
		expect(named('mail-replyset-show').length).toBe(reads + 1);
		expect(view.replies[1]?.locked).toBe(true);
		expect(refusedPreviewText(view)).toMatch(/attempt 9/);
		// Still unknown: the words stay. Settled as sent: they retire.
		await view.refresh();
		expect(refusedPreviewText(view)).toMatch(/attempt 9/);
		mail.now = at(6, 'sent');
		await view.refresh();
		expect(refusedPreviewText(view)).toBeNull();
		expect(undated(view.replies[1]?.facts[0])).toBe('Sent');
	});
});

describe('V9: the Save warning and Cancel follow each question (F7k re-check 17)', () => {
	it('recheck 115: a question confirmed in the inbox, its result lost, is not said to wait for the person', async () => {
		const { view } = await sent([1], { 'mail-replyset-part-send': [inbox] });
		expect(undated(view.outcome)).toContain(WAITING_TEXT);
		// Loam's answer event names it: a signal, and the question is let go (F7k re-check 29, the contract, 2 and 5).
		view.answered(['n1']);
		await view.refresh();
		view.typeReply(3, 'Changed.');
		expect(view.saveNote).not.toMatch(/waiting for your answer/);
		expect(view.saveNote).toBe('');
		expect(undated(view.outcome)).not.toContain(WAITING_TEXT);
		expect(view.canCancel).toBe(false);
	});

	it('recheck 116: with one question waiting, Cancel and the Save warning name its replies', async () => {
		const { view } = await sent([1], { 'mail-replyset-part-send': [inbox] });
		// Cancel is offered once a read begun after the send shows the revision open (F7k re-check 21, rule 4).
		await view.retry();
		expect(view.canCancel).toBe(true);
		expect(view.cancelText).toBe('Cancel the send waiting for reply 1');
		expect(view.saveNote).toBe(
			'Saving now cancels the send waiting for your answer in Loam, for reply 1'
		);
	});
});

describe('V9: an empty draft is a draft (F7k re-check 17)', () => {
	it('recheck 117: a reply cleared to nothing, then of unknown outcome, shows its kept draft and its Discard', async () => {
		const mail: { now: CommandResult<unknown> } = { now: ok(three) };
		const all: Record<string, Answer[]> = { 'mail-replyset-show': [() => mail.now] };
		const script = scripted(all);
		const client = {
			async call<T>(name: string, input?: unknown): Promise<CommandResult<T>> {
				if (!(name in all)) return failed('NOT_SCRIPTED') as CommandResult<T>;
				return script.client.call<T>(name, input);
			},
		};
		if (!customElements.get('mail-reply'))
			await defineMailElements({ registry: customElements } as unknown as AppContextV1);
		const element = document.createElement('mail-reply') as MailReply;
		element.context = { client, navigate: async () => undefined } as unknown as AppContextV1;
		element.route = 'replyset/1';
		document.body.append(element);
		mounted.push(element);
		const field = (selector: string) =>
			element.shadowRoot?.querySelector(selector) as (HTMLElement & { value?: string }) | null;
		const until = async <T>(read: () => T | null | undefined, what: string): Promise<T> => {
			for (let turn = 0; turn < 200; turn++) {
				const found = read();
				if (found !== null && found !== undefined) return found;
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
			throw new Error(`timed out waiting for ${what}`);
		};
		const reply2 = '.reply-text[label="Reply 2, as written"]';
		const box = await until(
			() => (field(reply2)?.value === 'Yes.' ? field(reply2) : null),
			'reply 2'
		);
		box.value = '';
		box.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
		mail.now = ok(
			replysetData(
				1,
				5,
				[
					{ reply: 1, text: 'Yes.' },
					{ reply: 2, state: 'unknown', outbound: 7, text: 'Yes.' },
					{ reply: 3, text: 'Yes.' },
				],
				{ state: 'unknown' }
			)
		);
		element.go('inbox');
		await until(() => (field(reply2) ? null : true), 'the set editor to close');
		element.go('replyset/1');
		await until(() => (field(reply2)?.hasAttribute('readonly') ? true : null), 'reply 2 locked');
		expect(field('.kept-draft')).not.toBeNull();
		const discard = field('.discard-kept[aria-label="Discard your text for reply 2"]');
		expect(discard).not.toBeNull();
		discard?.click();
		await until(() => (field('.kept-draft') ? null : true), 'the empty draft to go');
	});
});
