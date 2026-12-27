/**
 * #6126: a journal in which another person signs in (or out) while a confirmed call is still running replays with
 * no difference, for a native app and for a connected one. The change-of-person entry records the already-claimed
 * confirmation ids in `skippedClaims`, leaving live behavior and journals written before this unchanged.
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { type JournalEntry, MemoryJournalSink } from '@lushly-dev/afd-core';
import type { IdentityV1 } from '@lushly-dev/loam-manifest';
import { afterEach, describe, expect, it } from 'vitest';
import { data, disposeAll, setup, trust } from '../copilot/fixtures/trusted-app.js';
import { createInboundDispatcher } from '../inbound/index.js';
import { type ReplayKernelOptions, replayKernel } from '../testing.js';
import type { LoamKernel } from '../types.js';

afterEach(disposeAll);

type Answer = {
	error?: { code: string; details?: { notification?: string } };
	data?: unknown;
};

function gate() {
	let open = () => {};
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { opened, open: () => open() };
}

class WatchedJournal extends MemoryJournalSink {
	#watch:
		| {
				match: (entry: Parameters<MemoryJournalSink['append']>[0]) => boolean;
				run: () => void;
		  }
		| undefined;
	at<T>(
		match: (entry: Parameters<MemoryJournalSink['append']>[0]) => boolean,
		work: () => Promise<T>
	): Promise<T> {
		return new Promise((resolve, reject) => {
			this.#watch = { match, run: () => void work().then(resolve, reject) };
		});
	}
	override append(entry: Parameters<MemoryJournalSink['append']>[0]) {
		const watch = this.#watch;
		if (watch?.match(entry)) {
			this.#watch = undefined;
			watch.run();
		}
		return super.append(entry);
	}
}

const ALICE = 'mock-user-alice@example.com';
const BOB = 'mock-user-bob@example.com';

async function workspace(extra: { provider?: boolean; clock?: () => number } = {}) {
	const [began, finished] = [gate(), gate()];
	let runs = 0;
	const running = async () => {
		runs += 1;
		began.open();
		await finished.opened;
	};
	const journal = new WatchedJournal();
	const auth = new MockAuthAdapter();
	const membership = extra.provider
		? {
				mode: 'provider' as const,
				members: new Map<string, 'owner' | 'admin' | 'member'>([
					[ALICE, 'owner'],
					[BOB, 'owner'],
				]),
				digest: 'd1',
			}
		: undefined;
	const identity: IdentityV1 | undefined = extra.provider
		? { mode: 'provider', organization: 'acme', path: 'api/auth', methods: ['password'] }
		: undefined;
	const made = await setup({
		desk: true,
		destructive: ['picture-list'],
		opening: running,
		answers: {
			'picture-list': async () => {
				await running();
				return { pictures: 1 };
			},
		},
		kernel: {
			journal,
			auth,
			...(extra.clock ? { clock: extra.clock } : {}),
			...(identity ? { identity } : {}),
			...(membership ? { membership } : {}),
		},
	});
	const { kernel } = made;
	const inbound = createInboundDispatcher({
		agent: kernel.agent,
		commands: () => made.parts.inboundCommands(),
	});
	const outside = async (name: string, args: Record<string, unknown> = {}): Promise<Answer> => {
		const params = { name, arguments: args };
		const answer = await inbound.handle(
			{ jsonrpc: '2.0', id: 1, method: 'tools/call', params },
			'sketcher'
		);
		return (answer as { result: { structuredContent: Answer } }).result.structuredContent;
	};
	const replay = (entries: readonly JournalEntry[], more: Partial<ReplayKernelOptions> = {}) =>
		replayKernel(entries, {
			deployment: made.deployment,
			ports: made.ports,
			...(identity ? { identity } : {}),
			...(membership ? { membership } : {}),
			...more,
		});
	return {
		...made,
		auth,
		journal,
		outside,
		replay,
		began: began.opened,
		finish: finished.open,
		runs: () => runs,
	};
}

const pendingId = (answer: Answer): string => {
	expect(answer.error?.code, JSON.stringify(answer)).toBe('CONFIRMATION_PENDING');
	return answer.error?.details?.notification as string;
};

const signIn = (kernel: LoamKernel, email: string) =>
	kernel.call('auth-sign-in', { method: 'credentials', email, password: 'secret' });

async function inboxStates(kernel: LoamKernel): Promise<Record<string, string>> {
	const listed = data<{ notifications: Array<{ id: string; confirmation?: { state: string } }> }>(
		await kernel.call('notification-list', { kind: 'confirmation', body: true })
	);
	return Object.fromEntries(
		listed.notifications.map((row) => [row.id, row.confirmation?.state ?? ''])
	);
}

describe('#6126: another person signs in while a confirmed call is still running', () => {
	it('replays cleanly for a native app when another person signs in during the confirmed call', async () => {
		const made = await workspace();
		const { kernel, journal, replay } = made;
		data(await signIn(kernel, 'alice@example.com'));
		const id = pendingId((await kernel.agent.call('desk-drawer', {})) as Answer);

		const confirming = kernel.call('notification-act', { notification: id, answer: 'confirm' });
		await made.began;
		data(await signIn(kernel, 'bob@example.com'));
		made.finish();

		expect(data(await confirming)).toEqual({ state: 'confirmed' });
		expect(made.runs()).toBe(1);

		const entries = await journal.read();
		const bobSignIn = entries.findLast((entry) => entry.command === 'auth-sign-in');
		expect(bobSignIn?.context?.skippedClaims).toEqual([id]);

		const { report, kernel: kept } = await replay(entries, { keep: true });
		try {
			expect(report.diverged).toBe(false);
			expect(made.runs()).toBe(2);
			// Alice's confirmation is confirmed in both live and replayed stores.
			data(await signIn(kernel, 'alice@example.com'));
			data(await signIn(kept as LoamKernel, 'alice@example.com'));
			expect(await inboxStates(kept as LoamKernel)).toEqual(await inboxStates(kernel));
		} finally {
			await kept?.dispose();
		}
	});

	it('replays cleanly for a connected app when another person signs in during the confirmed call', async () => {
		const made = await workspace();
		const { kernel, journal, outside, replay } = made;
		data(await signIn(kernel, 'alice@example.com'));
		data(await trust(kernel, true));
		const id = pendingId(await outside('pictures-picture-list'));

		const confirming = kernel.call('notification-act', { notification: id, answer: 'confirm' });
		await made.began;
		data(await signIn(kernel, 'bob@example.com'));
		made.finish();

		expect(data(await confirming)).toEqual({ state: 'confirmed' });
		expect(made.runs()).toBe(1);

		const entries = await journal.read();
		const bobSignIn = entries.findLast((entry) => entry.command === 'auth-sign-in');
		expect(bobSignIn?.context?.skippedClaims).toEqual([id]);

		const { report, kernel: kept } = await replay(entries, { keep: true });
		try {
			expect(report.diverged).toBe(false);
			// Connected app is answered from the record in replay, never called again.
			expect(made.runs()).toBe(1);
			data(await signIn(kernel, 'alice@example.com'));
			data(await signIn(kept as LoamKernel, 'alice@example.com'));
			expect(await inboxStates(kept as LoamKernel)).toEqual(await inboxStates(kernel));
		} finally {
			await kept?.dispose();
		}
	});

	it('replays cleanly for an app-raised call to a native app and to a connected app', async () => {
		for (const command of ['desk-peek', 'desk-look'] as const) {
			const made = await workspace();
			const { kernel, journal, outside, replay } = made;
			data(await signIn(kernel, 'alice@example.com'));
			if (command === 'desk-look') data(await trust(kernel, true));
			const id = pendingId(
				command === 'desk-peek'
					? ((await kernel.call(command, {})) as Answer)
					: await outside(command)
			);

			const confirming = kernel.call('notification-act', { notification: id, answer: 'confirm' });
			await made.began;
			data(await signIn(kernel, 'bob@example.com'));
			made.finish();

			expect(data(await confirming)).toEqual({ state: 'confirmed' });
			const entries = await journal.read();
			expect((await replay(entries)).report.diverged).toBe(false);
			expect(made.runs()).toBe(command === 'desk-peek' ? 2 : 1);
		}
	});

	it('leaves the claimed confirmation confirmed and withdraws unclaimed ones in both live and replay', async () => {
		const made = await workspace();
		const { kernel, journal, outside, replay } = made;
		data(await signIn(kernel, 'alice@example.com'));
		data(await trust(kernel, true));
		const claimedId = pendingId((await kernel.agent.call('desk-drawer', {})) as Answer);
		const unclaimedId = pendingId(await outside('pictures-picture-list'));

		const confirming = kernel.call('notification-act', {
			notification: claimedId,
			answer: 'confirm',
		});
		await made.began;
		data(await signIn(kernel, 'bob@example.com'));
		made.finish();

		expect(data(await confirming)).toEqual({ state: 'confirmed' });
		const entries = await journal.read();
		const bobSignIn = entries.findLast((entry) => entry.command === 'auth-sign-in');
		expect(bobSignIn?.context?.skippedClaims).toEqual([claimedId]);

		const { report, kernel: kept } = await replay(entries, { keep: true });
		try {
			expect(report.diverged).toBe(false);
			data(await signIn(kernel, 'alice@example.com'));
			data(await signIn(kept as LoamKernel, 'alice@example.com'));
			expect(await inboxStates(kernel)).toEqual({
				[claimedId]: 'confirmed',
				[unclaimedId]: 'withdrawn',
			});
			expect(await inboxStates(kept as LoamKernel)).toEqual(await inboxStates(kernel));
		} finally {
			await kept?.dispose();
		}
	});

	it('replays a prefix journal cut off after sign-in before the confirmed call ends', async () => {
		const made = await workspace();
		const { kernel, journal, replay } = made;
		data(await signIn(kernel, 'alice@example.com'));
		const id = pendingId((await kernel.agent.call('desk-drawer', {})) as Answer);

		const confirming = kernel.call('notification-act', { notification: id, answer: 'confirm' });
		await made.began;
		data(await signIn(kernel, 'bob@example.com'));
		const prefix = await journal.read();
		made.finish();
		expect(data(await confirming)).toEqual({ state: 'confirmed' });

		const { report, kernel: kept } = await replay(prefix, { keep: true });
		try {
			expect(report.diverged).toBe(false);
			data(await signIn(kept as LoamKernel, 'alice@example.com'));
			expect(await inboxStates(kept as LoamKernel)).toEqual({ [id]: 'pending' });
		} finally {
			await kept?.dispose();
		}
	});

	it('replays when signing in from signed-out local mode and when signing out during a confirmed call', async () => {
		// Signed out ('local') confirms, then Alice signs in while it runs.
		const first = await workspace();
		const localId = pendingId((await first.kernel.agent.call('desk-drawer', {})) as Answer);
		const localConfirm = first.kernel.call('notification-act', {
			notification: localId,
			answer: 'confirm',
		});
		await first.began;
		data(await signIn(first.kernel, 'alice@example.com'));
		first.finish();
		expect(data(await localConfirm)).toEqual({ state: 'confirmed' });
		expect((await first.replay(await first.journal.read())).report.diverged).toBe(false);

		// Signed in as Alice, then Alice signs out while it runs.
		const second = await workspace();
		data(await signIn(second.kernel, 'alice@example.com'));
		const aliceId = pendingId((await second.kernel.agent.call('desk-drawer', {})) as Answer);
		const aliceConfirm = second.kernel.call('notification-act', {
			notification: aliceId,
			answer: 'confirm',
		});
		await second.began;
		data(await second.kernel.call('auth-sign-out', {}));
		second.finish();
		expect(data(await aliceConfirm)).toEqual({ state: 'confirmed' });
		expect((await second.replay(await second.journal.read())).report.diverged).toBe(false);
	});

	it('replays cleanly in provider mode on sign-in, sign-out and private project switch', async () => {
		for (const kind of ['native', 'connected'] as const) {
			for (const change of ['sign-in', 'sign-out'] as const) {
				const made = await workspace({ provider: true });
				const { kernel, journal, outside, replay } = made;
				data(await signIn(kernel, 'alice@example.com'));
				if (kind === 'connected') data(await trust(kernel, true));
				const id = pendingId(
					kind === 'native'
						? ((await kernel.agent.call('desk-drawer', {})) as Answer)
						: await outside('pictures-picture-list')
				);

				const confirming = kernel.call('notification-act', {
					notification: id,
					answer: 'confirm',
				});
				await made.began;
				if (change === 'sign-in') data(await signIn(kernel, 'bob@example.com'));
				else data(await kernel.call('auth-sign-out', {}));
				made.finish();

				expect(data(await confirming)).toEqual({ state: 'confirmed' });
				const entries = await journal.read();
				expect((await replay(entries)).report.diverged).toBe(false);
			}
		}

		// Bob signs in and enters a project restricted to Bob while Alice's native confirmed call runs;
		// replaying Alice's finished call and act must not kick Bob out of his project.
		const scoped = await workspace({ provider: true });
		const { kernel, journal, replay } = scoped;
		data(await signIn(kernel, 'bob@example.com'));
		const created = data<{ id: string }>(
			await kernel.call('project-create', {
				name: 'Bob Private',
				slug: 'bob-private',
				access: { mode: 'restricted', members: [BOB] },
			})
		);
		data(await signIn(kernel, 'alice@example.com'));
		const id = pendingId((await kernel.agent.call('desk-drawer', {})) as Answer);
		const confirming = kernel.call('notification-act', { notification: id, answer: 'confirm' });
		await scoped.began;
		data(await signIn(kernel, 'bob@example.com'));
		data(await kernel.call('scope-set', { project: created.id }));
		scoped.finish();
		expect(data(await confirming)).toEqual({ state: 'confirmed' });
		const afterScope = data<{ scope: { project?: string } }>(await kernel.call('scope-get', {}));
		expect(afterScope.scope.project).toBe(created.id);

		const entries = await journal.read();
		const { report, kernel: kept } = await replay(entries, { keep: true });
		try {
			expect(report.diverged).toBe(false);
			const replayedScope = data<{ scope: { project?: string } }>(
				await (kept as LoamKernel).call('scope-get', {})
			);
			expect(replayedScope.scope.project).toBe(created.id);
		} finally {
			await kept?.dispose();
		}

		// Cross-tab change of person (`session-settle`, no `auth-sign-in`) during a confirmed native call.
		const tab = await workspace({ provider: true });
		data(await signIn(tab.kernel, 'alice@example.com'));
		const tabId = pendingId((await tab.kernel.agent.call('desk-drawer', {})) as Answer);
		const tabConfirm = tab.kernel.call('notification-act', {
			notification: tabId,
			answer: 'confirm',
		});
		await tab.began;
		tab.auth._setUser({ id: BOB, email: 'bob@example.com', name: 'bob' });
		await expect
			.poll(async () =>
				(await tab.journal.read()).some(
					(entry) =>
						entry.command === 'session-settle' &&
						(entry.input as { person?: unknown })?.person === BOB
				)
			)
			.toBe(true);
		tab.finish();
		expect(data(await tabConfirm)).toEqual({ state: 'confirmed' });
		const tabEntries = await tab.journal.read();
		const tabSettle = tabEntries.findLast((entry) => entry.command === 'session-settle');
		expect(tabSettle?.context?.skippedClaims).toEqual([tabId]);
		expect((await tab.replay(tabEntries)).report.diverged).toBe(false);
	});

	it('replays a slot-confirmed native call when another person signs in while it runs', async () => {
		const made = await workspace();
		const { kernel, journal, replay } = made;
		data(await signIn(kernel, 'alice@example.com'));

		const calling = kernel.call('desk-drawer', {});
		let promptId: string | undefined;
		await expect
			.poll(async () => {
				const listed = data<{ overlays: Array<{ overlayId: string; kind: string }> }>(
					await kernel.call('overlay-list', {})
				);
				promptId = listed.overlays.find((overlay) => overlay.kind === 'prompt')?.overlayId;
				return promptId;
			})
			.toBeDefined();
		data(
			await kernel.call('overlay-dismiss', {
				overlayId: promptId,
				result: 'confirm',
				reason: 'user',
			})
		);
		await made.began;
		data(await signIn(kernel, 'bob@example.com'));
		made.finish();

		expect(data(await calling)).toEqual({ holds: 'a pencil' });
		const entries = await journal.read();
		expect((await replay(entries)).report.diverged).toBe(false);
		expect(made.runs()).toBe(2);
	});

	it('keeps prior replay behavior for journals written before skippedClaims was recorded on sign-in', async () => {
		// 1. A normal journal with sign-in before or after a confirm writes no skippedClaims and replays cleanly.
		const normal = await workspace();
		data(await signIn(normal.kernel, 'alice@example.com'));
		const normalId = pendingId((await normal.kernel.agent.call('desk-drawer', {})) as Answer);
		normal.finish();
		expect(
			data(
				await normal.kernel.call('notification-act', { notification: normalId, answer: 'confirm' })
			)
		).toEqual({ state: 'confirmed' });
		data(await signIn(normal.kernel, 'bob@example.com'));
		const normalEntries = await normal.journal.read();
		expect(normalEntries.every((entry) => entry.context?.skippedClaims === undefined)).toBe(true);
		expect((await normal.replay(normalEntries)).report.diverged).toBe(false);

		// 2. A pre-fix journal (without skippedClaims on the overlapping sign-in) keeps its prior divergence.
		for (const kind of ['native', 'connected'] as const) {
			const made = await workspace();
			data(await signIn(made.kernel, 'alice@example.com'));
			if (kind === 'connected') data(await trust(made.kernel, true));
			const id = pendingId(
				kind === 'native'
					? ((await made.kernel.agent.call('desk-drawer', {})) as Answer)
					: await made.outside('pictures-picture-list')
			);
			const confirming = made.kernel.call('notification-act', {
				notification: id,
				answer: 'confirm',
			});
			await made.began;
			data(await signIn(made.kernel, 'bob@example.com'));
			made.finish();
			expect(data(await confirming)).toEqual({ state: 'confirmed' });

			const legacy = (await made.journal.read()).map((entry) => {
				if (entry.command !== 'auth-sign-in' || !entry.context?.skippedClaims) return entry;
				const { skippedClaims: _dropped, ...rest } = entry.context;
				return { ...entry, context: rest };
			});
			await expect(made.replay(legacy)).rejects.toMatchObject({
				code: 'REPLAY_DIVERGED',
				details: {
					firstDifference: { command: kind === 'native' ? 'desk-drawer' : 'prompt-settle' },
				},
			});
		}
	});

	it('ignores caller-supplied skippedClaims on a live sign-in so unclaimed confirmations are still withdrawn', async () => {
		const made = await workspace();
		const { kernel, journal } = made;
		data(await signIn(kernel, 'alice@example.com'));
		const unclaimedId = pendingId((await kernel.agent.call('desk-drawer', {})) as Answer);

		// Caller tries to forge skippedClaims through registry context directly on a live sign-in.
		const signed = await made.parts.registries.palette.execute(
			'auth-sign-in',
			{ method: 'credentials', email: 'bob@example.com', password: 'secret' },
			{ skippedClaims: [unclaimedId] } as never
		);
		expect(signed.success).toBe(true);
		const bobSignIn = (await journal.read()).findLast((entry) => entry.command === 'auth-sign-in');
		expect(bobSignIn?.context?.skippedClaims).toBeUndefined();

		data(await signIn(kernel, 'alice@example.com'));
		expect(await inboxStates(kernel)).toEqual({ [unclaimedId]: 'withdrawn' });
	});

	it('replays in provider mode when sign-out lands between the confirmed run and notification-act', async () => {
		for (const kind of ['native', 'connected'] as const) {
			const made = await workspace({ provider: true });
			const { kernel, journal, outside, replay } = made;
			data(await signIn(kernel, 'alice@example.com'));
			if (kind === 'connected') data(await trust(kernel, true));
			const id = pendingId(
				kind === 'native'
					? ((await kernel.agent.call('desk-drawer', {})) as Answer)
					: await outside('pictures-picture-list')
			);

			const confirming = kernel.call('notification-act', { notification: id, answer: 'confirm' });
			await made.began;
			const signingOut = journal.at(
				(entry) => entry.context?.confirmation === id,
				() => kernel.call('auth-sign-out', {})
			);
			made.finish();

			data(await signingOut);
			expect(data(await confirming)).toEqual({ state: 'confirmed' });

			const entries = await journal.read();
			const runSeq = entries.find((entry) => entry.context?.confirmation === id)?.seq ?? 0;
			const signOut = entries.findLast((entry) => entry.command === 'auth-sign-out');
			const actSeq = entries.findLast((entry) => entry.command === 'notification-act')?.seq ?? 0;
			expect(signOut?.seq).toBeGreaterThan(runSeq);
			expect(signOut?.seq).toBeLessThan(actSeq);
			expect(signOut?.context?.skippedClaims).toEqual([id]);
			expect((await replay(entries)).report.diverged).toBe(false);
		}
	});

	it('keeps a signed-out local connected-app legacy journal replaying cleanly without skippedClaims', async () => {
		const made = await workspace();
		const { kernel, journal, outside, replay } = made;
		data(await trust(kernel, true));
		const id = pendingId(await outside('pictures-picture-list'));

		const confirming = kernel.call('notification-act', { notification: id, answer: 'confirm' });
		await made.began;
		data(await signIn(kernel, 'alice@example.com'));
		made.finish();
		expect(data(await confirming)).toEqual({ state: 'confirmed' });

		// Simulate a journal written before this fix (no skippedClaims on auth-sign-in).
		const legacy = (await journal.read()).map((entry) => {
			if (entry.command !== 'auth-sign-in' || !entry.context?.skippedClaims) return entry;
			const { skippedClaims: _dropped, ...rest } = entry.context;
			return { ...entry, context: rest };
		});
		expect((await replay(legacy)).report.diverged).toBe(false);
	});

	it('replays when a claimed confirmation crosses its 10-minute expiry before another person signs in', async () => {
		for (const provider of [false, true]) {
			for (const kind of ['native', 'connected'] as const) {
				let now = 1_700_000_000_000;
				const made = await workspace({ provider, clock: () => now });
				const { kernel, journal, outside, replay } = made;
				data(await signIn(kernel, 'alice@example.com'));
				if (kind === 'connected') data(await trust(kernel, true));
				const id = pendingId(
					kind === 'native'
						? ((await kernel.agent.call('desk-drawer', {})) as Answer)
						: await outside('pictures-picture-list')
				);

				// Confirm 10 seconds before the 10-minute expiry, then cross expiresAt before Bob signs in.
				now += 590_000;
				const confirming = kernel.call('notification-act', {
					notification: id,
					answer: 'confirm',
				});
				await made.began;
				now += 15_000;
				data(await signIn(kernel, 'bob@example.com'));
				made.finish();

				expect(data(await confirming)).toEqual({ state: 'confirmed' });
				const entries = await journal.read();
				const bobSignIn = entries.findLast((entry) => entry.command === 'auth-sign-in');
				expect(bobSignIn?.context?.skippedClaims).toEqual([id]);
				expect((await replay(entries)).report.diverged).toBe(false);
			}
		}
	});
});
