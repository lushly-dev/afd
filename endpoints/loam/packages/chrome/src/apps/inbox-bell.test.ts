/**
 * The bell's unread read (10.3) against a real kernel, with a confirmation whose mounted preview is 64 KiB
 * (`PREVIEW_MAX_BYTES`, #2801): the kernel lists it bounded, so the bell counts and announces it. Before the bound, a
 * person's list kept the preview whole and refused the page (`OUTPUT_BUDGET_EXCEEDED`), and the bell read 0.
 */

import { createScopedWorkspace, NOTIFICATION_TABLE } from '@lushly-dev/loam-kernel/testing';
import type { NotificationV1 } from '@lushly-dev/loam-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { INBOX_KEYBOARD_PATH, watchInbox } from './inbox-bell.js';

// The browser's `reportError`, which Node lacks: a read that throws fails the test.
vi.stubGlobal('reportError', (error: unknown) => {
	throw error;
});

const disposals: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const dispose of disposals.splice(0)) await dispose();
});

/** Until `check` holds, or a second has passed. */
async function until(check: () => boolean): Promise<void> {
	const deadline = Date.now() + 1_000;
	while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
}

describe('the bell with a 64 KiB preview waiting (#2801)', () => {
	it('counts the confirmation that waits, read with { limit: 1, unread: true }', async () => {
		const { kernel, store } = await createScopedWorkspace({ empty: true });
		disposals.push(() => kernel.dispose());
		// Every read the bell makes, and its answer.
		const reads: Array<Promise<{ success: boolean }>> = [];
		const call = kernel.call.bind(kernel);
		vi.spyOn(kernel, 'call').mockImplementation(((name: string, input?: unknown) => {
			const answer = call(name, input);
			if (name === 'notification-list') {
				expect(input).toEqual({ limit: 1, unread: true });
				reads.push(answer as never);
			}
			return answer;
		}) as typeof kernel.call);
		// A notice of the shell's own, to learn whose inbox and which scope the session's are.
		const pushed = await call<{ notification: NotificationV1 }>('notification-push', {
			title: 'Hello',
		});
		expect(pushed.success, JSON.stringify(pushed.error)).toBe(true);
		const own = pushed.data?.notification as NotificationV1;
		const shell = { kernel, unread: 0, announcement: '' };
		watchInbox(shell, kernel);
		await until(() => reads.length === 1);
		await reads[0];
		expect(shell.unread).toBe(1);
		// The confirmation, written to the store as the kernel's gate raises one, its preview whole and newest.
		const confirmation = {
			...own,
			id: 'ntf_zzzzzzzzzzzzzzzz',
			kind: 'confirmation',
			source: 'shell',
			title: 'Send the reply set',
			createdAt: own.createdAt + 1,
			confirmation: {
				command: 'mail-replyset-send',
				caller: 'agent:copilot',
				input: {},
				header: 'Requested by the copilot for you',
				prompt: 'Send these replies?',
				title: 'Send',
				expiresAt: own.createdAt + 600_000,
				state: 'pending',
				preview: {
					command: 'mail-replyset-preview',
					digest: 'd'.repeat(43),
					labels: 'per-part',
					data: { text: 'x'.repeat(64 * 1024 - 11) },
				},
			},
		};
		await store.create(NOTIFICATION_TABLE, confirmation as never);
		// The person reads their notice: a mutation of the inbox, so the bell reads again.
		const marked = await kernel.call('notification-read', { notification: own.id });
		expect(marked.success, JSON.stringify(marked.error)).toBe(true);
		await until(() => reads.length === 2);
		const answer = await reads[1];
		expect(answer?.success, JSON.stringify(answer)).toBe(true);
		// The confirmation is the one unread notice: counted, never a refusal read as 0.
		expect(shell.unread).toBe(1);
	});
});

describe('what the bell says of a new notice (#6490)', () => {
	const NOTICE = { id: 'ntf_a', kind: 'notice', source: 'shell', title: 'Old' };
	const PUSHED = { success: true, mutation: true, command: 'notification-push' };
	/** The bell over a kernel whose list holds `top`, once it has begun. */
	async function bell() {
		const { kernel } = await createScopedWorkspace({ empty: true });
		disposals.push(() => kernel.dispose());
		const list: { top: object } = { top: NOTICE };
		vi.spyOn(kernel, 'call').mockImplementation((async () => ({
			success: true,
			data: { notifications: [list.top], unread: 1 },
		})) as unknown as typeof kernel.call);
		let tell: (event: object) => void = () => {};
		vi.spyOn(kernel, 'subscribe').mockImplementation(((listener: typeof tell) => {
			tell = listener;
			return () => {};
		}) as unknown as typeof kernel.subscribe);
		const said: string[] = [];
		const shell = {
			kernel,
			unread: 0,
			get announcement() {
				return said.at(-1) ?? '';
			},
			set announcement(words: string) {
				said.push(words);
			},
		};
		watchInbox(shell, kernel);
		await until(() => shell.unread === 1);
		return { list, said, tell: (event: object) => tell(event) };
	}
	/** Long enough for what should not be said. */
	const settled = () => new Promise((resolve) => setTimeout(resolve, 50));

	it('says what hides in a title and in who left it, as the shell shows them', async () => {
		const { list, said, tell } = await bell();
		const from = { kind: 'app', title: 'Mail\u200B' };
		list.top = { ...NOTICE, id: 'ntf_b', title: 'Done\u202E', from };
		tell(PUSHED);
		await until(() => said.length === 1);
		list.top = { ...NOTICE, id: 'ntf_c', kind: 'confirmation', title: 'Send\u202E', from };
		tell({ ...PUSHED, command: 'note-clear', inbox: true });
		await until(() => said.length === 2);
		expect(said).toEqual([
			`New notice from Mail\\u{200B}: Done\\u{202E}. ${INBOX_KEYBOARD_PATH}`,
			`From Mail\\u{200B}: confirm Send\\u{202E}? ${INBOX_KEYBOARD_PATH}`,
		]);
	});

	const QUESTION = { ...NOTICE, id: 'ntf_q', kind: 'confirmation', title: 'Send' };
	const RAISED = { success: false, mutation: true, command: 'note-send', inbox: true };
	const READ = { success: true, mutation: true, command: 'notification-read' };
	const SAID = `confirm Send? ${INBOX_KEYBOARD_PATH}`;

	it('says a question once, whatever else changes the inbox meanwhile', async () => {
		for (const ticks of [0, 1, 4, 8]) {
			const { list, said, tell } = await bell();
			list.top = QUESTION;
			tell(RAISED);
			for (let tick = 0; tick < ticks; tick++) await Promise.resolve();
			tell(READ);
			await until(() => said.length > 0);
			await settled();
			expect(said, `${ticks} ticks`).toEqual([SAID]);
		}
	});

	it('says a question whose event comes after a read that found it', async () => {
		const { list, said, tell } = await bell();
		list.top = QUESTION;
		tell(READ);
		tell(RAISED);
		await until(() => said.length > 0);
		await settled();
		expect(said).toEqual([SAID]);
	});

	it('says a question whose words did not load, once the next read loads them', async () => {
		const errors: unknown[] = [];
		vi.stubGlobal('reportError', (error: unknown) => errors.push(error));
		vi.doMock('../preview-words.js', () => {
			throw new Error('Failed to fetch');
		});
		const { list, said, tell } = await bell();
		list.top = QUESTION;
		tell(RAISED);
		await until(() => errors.length > 0);
		expect(said).toEqual([]);
		vi.doUnmock('../preview-words.js');
		vi.resetModules();
		tell(READ);
		await until(() => said.length > 0);
		expect(said).toEqual([SAID]);
	});
});
