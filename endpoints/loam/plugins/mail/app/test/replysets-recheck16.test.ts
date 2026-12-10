// @vitest-environment happy-dom
/**
 * V9 under revision fencing, Astra's re-check 16 (step F7k, #4308): findings 108, 110, 111 and 112, each named
 * `recheck N:` so one `-t` pattern selects it. 108 and 111 render the real `mail-reply` element in happy-dom, as the
 * shell mounts it. Writing kept on a reply is labelled without a claim of delivery and can be discarded alone; untouched
 * fields follow the newest read; and a failed reply is tried again only by choosing it. Finding 109 needs a store Loam
 * does not give a native surface (N5), so it is not built here.
 */

import type { AppContextV1, CommandResult } from '@lushly-dev/loam-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { defineMailElements, type MailReply } from '../src/elements.js';
import { ReplySetsView } from '../src/replysets.js';
import { undated } from './replyset-dates.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, previewIds } from './replyset-kit.js';
import { type Answer, failed, ok, scripted } from './scripted.js';

const three = replysetData(1, 4, written(3));
const lost = failed('MOUNT_UNREACHABLE');
/** Words that would say whether the writing kept went: none may be in its labels (finding 108). */
const DELIVERY_CLAIM = /not sent|unsent|unsaved|was sent|went|did not go/i;
const mounted: HTMLElement[] = [];

afterEach(() => {
	for (const element of mounted.splice(0)) element.remove();
});

/** Waits until `read` gives something, a few turns of the event loop at a time. */
async function until<T>(read: () => T | null | undefined, what: string): Promise<T> {
	for (let turn = 0; turn < 200; turn++) {
		const found = read();
		if (found !== null && found !== undefined) return found;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(`timed out waiting for ${what}`);
}

/** The element as the shell mounts it on set 1, each read of the set answering with `mail.now`. */
async function mount(answers: Record<string, Answer[]>) {
	const mail: { now: CommandResult<unknown> } = { now: ok(three) };
	const all: Record<string, Answer[]> = { 'mail-replyset-show': [() => mail.now], ...answers };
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
	return { ...script, element, field, mail };
}

/** Types `value` into `target` as the person's input event. */
function typeInto(target: HTMLElement & { value?: string }, value: string): void {
	target.value = value;
	target.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
}

/** What assistive technology reads for a group: its accessible name and its text. */
const spoken = (group: Element | null) =>
	`${group?.getAttribute('aria-label') ?? ''} ${group?.textContent ?? ''}`.replace(/\s+/g, ' ');

describe('V9: writing kept is labelled without a claim of delivery (F7k re-check 16)', () => {
	it('recheck 108: after a lost Save and an unknown read, no label says the writing kept was or was not sent', async () => {
		const { field, mail } = await mount({ 'mail-replyset-update': [lost] });
		const reply = (n: number) => `.reply-text[label="Reply ${n}, as written"]`;
		await until(() => (field(reply(1))?.value === 'Yes.' ? true : null), 'reply 1 shown');
		typeInto(field(reply(1)) as HTMLElement, 'Thursday works.');
		typeInto(field(reply(2)) as HTMLElement, 'Friday works.');
		// The Save's answer is lost; Mail then shows reply 1 of unknown outcome, its body the one typed, and reply 2 sent.
		mail.now = ok(
			replysetData(
				1,
				5,
				[
					{ reply: 1, state: 'unknown', outbound: 7, text: 'Thursday works.' },
					{ reply: 2, state: 'sent', text: 'Yes.' },
					{ reply: 3, text: 'Yes.' },
				],
				{ state: 'unknown' }
			)
		);
		(await until(() => field('.save-reply[aria-label="Save reply 1"]'), 'its Save')).click();
		const onRow = await until(() => field('.kept-draft'), 'the writing kept on reply 1');
		const apart = await until(() => field('.unsent-writing'), 'the writing kept apart');
		expect(onRow.textContent).toContain('Thursday works.');
		expect(spoken(onRow)).not.toMatch(DELIVERY_CLAIM);
		expect(spoken(apart)).toContain('Friday works.');
		expect(apart.getAttribute('aria-label')).not.toMatch(DELIVERY_CLAIM);
		expect(apart.querySelector('.label')?.textContent).not.toMatch(DELIVERY_CLAIM);
	});
});

describe('V9: untouched fields follow the newest read (F7k re-check 16)', () => {
	it('recheck 110: a draft in one reply leaves the others and the shared text showing the newest read', async () => {
		const newer = replysetData(
			1,
			5,
			[
				{ reply: 1, text: 'Yes.' },
				{ reply: 2, text: 'Changed two.' },
				{ reply: 3, text: 'Yes.' },
			],
			{ sharedText: 'New shared.' }
		);
		const script = scripted({
			'mail-replyset-show': [ok(three), ok(newer)],
			'mail-replyset-update': [failed('REPLYSET_CHANGED')],
		});
		const view = new ReplySetsView(script.client);
		await view.openSet(1);
		view.typeReply(1, 'Draft.');
		await view.refresh();
		expect(view.set?.revision).toBe(5);
		expect(view.shared).toBe('New shared.');
		expect(view.replies[1]?.text).toBe('Changed two.');
		// The draft keeps its text and the revision it was typed on.
		expect(view.replies[0]?.text).toBe('Draft.');
		await view.saveReply(1);
		expect(script.named('mail-replyset-update')[0]?.input).toMatchObject({ revision: 4, reply: 1 });
	});
});

describe('V9: a locked reply’s draft can be discarded alone (F7k re-check 16)', () => {
	it('recheck 111: Discard on a reply of unknown outcome removes only its draft and settles nothing', async () => {
		const { element, field, mail, named } = await mount({});
		const reply2 = '.reply-text[label="Reply 2, as written"]';
		await until(() => (field(reply2)?.value === 'Yes.' ? true : null), 'reply 2 shown');
		typeInto(field(reply2) as HTMLElement, 'Draft two.');
		typeInto(field('.reply-text[label="Reply 3, as written"]') as HTMLElement, 'Draft three.');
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
		// To the Inbox page and back: Mail now shows reply 2 of unknown outcome.
		element.go('inbox');
		await until(() => (field(reply2) ? null : true), 'the set editor to close');
		element.go('replyset/1');
		await until(() => field('.kept-draft'), 'the writing kept on reply 2');
		const discard = field('.discard-kept[aria-label="Discard your text for reply 2"]');
		expect(discard).not.toBeNull();
		discard?.click();
		await until(() => (field('.kept-draft') ? null : true), 'the writing kept to go');
		// Reply 2 is still locked, its outcome still to settle on the Inbox page; reply 3's draft stays.
		expect(field(reply2)?.hasAttribute('readonly')).toBe(true);
		expect(field('.reply-text[label="Reply 3, as written"]')?.value).toBe('Draft three.');
		expect(named('mail-outbound-settle')).toHaveLength(0);
	});
});

describe('V9: a failed reply is tried again by choosing it (F7k re-check 16)', () => {
	it('recheck 112: the row says to select the failed reply to try again, and nothing says a next send does', async () => {
		const halfSent = replysetData(
			1,
			5,
			[
				{ reply: 1, state: 'sent', text: 'Yes.' },
				{ reply: 2, state: 'failed', text: 'Yes.' },
				...written(1, 3),
			],
			{ state: 'partial' }
		);
		const script = scripted({
			'mail-replyset-show': [ok(three), ok(halfSent)],
			'mail-replyset-part-preview': [ok(partPreview(1, 4, written(2)))],
			'mail-replyset-part-send': [lost],
		});
		const view = new ReplySetsView(script.client);
		await view.openSet(1);
		await previewIds(view, [1, 2]);
		await actIds(view, [1, 2]);
		await view.refresh();
		// The set's words come from Mail's read alone (F7k re-check 29); the send itself is not summed up.
		expect(undated(view.outcome)).toBe('Partly sent: the rest can be sent later');
		expect(undated(view.replies[1]?.facts[0])).toBe(
			'Not sent: its last try failed. Select this reply to try again'
		);
		expect(`${undated(view.outcome)} ${view.replies[1]?.facts.join(' ')}`).not.toMatch(/next send/);
	});
});
