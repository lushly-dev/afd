// @vitest-environment happy-dom
/**
 * F9b review regression (ID 12): `replySetTemplate` renders `replysetOutcome` in a status element
 * (`<p class="meta" role="status">`) in single-set mode so saving answers, saving a reply, and
 * cancelling a waiting send produce visible status feedback.
 */

import type { AppContextV1, CommandResult } from '@lushly-dev/loam-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { defineMailElements, type MailReply } from '../src/elements.js';
import { replysetData, written } from './replyset-fixtures.js';
import { type Answer, failed, ok, scripted, settle } from './scripted.js';

async function until<T>(read: () => T | null, label: string): Promise<T> {
	for (let i = 0; i < 40; i += 1) {
		const value = read();
		if (value !== null) return value;
		await settle();
	}
	throw new Error(`Timed out waiting for ${label}`);
}

const mounted: HTMLElement[] = [];

afterEach(() => {
	while (mounted.length > 0) mounted.pop()?.remove();
});

async function mountSet(answers: Record<string, Answer[]> = {}) {
	const three = replysetData(1, 4, written(3));
	const all: Record<string, Answer[]> = { 'mail-replyset-show': [ok(three)], ...answers };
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
	return { ...script, element };
}

describe('F9b ID 12: replySetTemplate renders replysetOutcome in single-set mode', () => {
	it('shows the saved outcome in a role="status" element after saving a reply', async () => {
		const initial = replysetData(1, 4, written(3));
		const saved = replysetData(1, 5, [{ reply: 1, text: 'Updated.' }, ...written(2, 2)]);
		const { element } = await mountSet({
			'mail-replyset-show': [ok(initial), ok(saved)],
			'mail-replyset-update': [ok(saved)],
		});

		await until(
			() =>
				element.shadowRoot?.querySelector('#replysets-title')?.textContent === 'Reply set 1'
					? true
					: null,
			'single-set view rendered'
		);

		element.typeReplysetReply(1, 'Updated.');
		element.saveReplysetReply(1);

		await until(() => {
			const status = element.shadowRoot?.querySelector('p.meta[role="status"]');
			return status?.textContent?.includes('Reply 1 saved') ? true : null;
		}, 'single-set status element to display Reply 1 saved');

		const status = element.shadowRoot?.querySelector('p.meta[role="status"]');
		expect(status?.textContent).toContain('Reply 1 saved');
	});
});
