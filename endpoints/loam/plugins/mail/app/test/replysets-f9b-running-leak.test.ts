/**
 * Regression test for F9b pass-6 finding 21: `isActing` in `ReplySetsView.#batchHost()` must track
 * per-set `RunningActions` (`#running.has(a)`) rather than `a === this.#action && this.acting`, so
 * leaving set 1 while `actPart` is in flight (whether it settles or throws) never leaks the action
 * in `#running` or permanently locks set 1 upon reopen.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import type { MailClient } from '../src/reply.js';
import { ReplySetsView } from '../src/replysets.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, previewIds } from './replyset-kit.js';
import { ok, scripted, settle } from './scripted.js';

const set1 = replysetData(1, 4, written(2));
const set2 = replysetData(2, 4, written(2));

function heldSendClient() {
	let resolveSend!: (r: CommandResult<unknown>) => void;
	let rejectSend!: (e: Error) => void;
	const sendPromise = new Promise<CommandResult<unknown>>((resolve, reject) => {
		resolveSend = resolve;
		rejectSend = reject;
	});
	const base = scripted({
		'mail-replyset-show': [(input) => (input.replyset === 1 ? ok(set1) : ok(set2))],
		'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1)))],
	});
	const client: MailClient = {
		call<T>(name: string, input?: unknown) {
			if (name === 'mail-replyset-part-send') {
				return sendPromise as Promise<CommandResult<T>>;
			}
			return base.client.call<T>(name, input);
		},
	};
	return { client, resolveSend, rejectSend };
}

describe('V9: actPart cleanup across set switches (F9b finding 21)', () => {
	it('releases set 1 when actPart settles after switching to set 2', async () => {
		const { client, resolveSend } = heldSendClient();
		const view = new ReplySetsView(client);
		await view.openSet(1);
		await previewIds(view, [1]);

		const acting = actIds(view, [1]);
		await settle();
		expect(view.acting).toBe(true);

		await view.openSet(2);
		expect(view.acting).toBe(false);

		resolveSend(ok({ sent: 1, sentCopies: 1 }));
		await acting;
		await settle();

		await view.openSet(1);
		expect(view.acting).toBe(false);
		expect(view.working).toBeNull();
	});

	it('releases set 1 and clears working when actPart throws after switching to set 2', async () => {
		const { client, rejectSend } = heldSendClient();
		const view = new ReplySetsView(client);
		await view.openSet(1);
		await previewIds(view, [1]);

		const acting = actIds(view, [1]);
		await settle();
		expect(view.acting).toBe(true);

		await view.openSet(2);
		expect(view.acting).toBe(false);

		rejectSend(new Error('network drop'));
		await expect(acting).rejects.toThrow('network drop');
		await settle();

		await view.openSet(1);
		expect(view.acting).toBe(false);
		expect(view.working).toBeNull();
	});
});
