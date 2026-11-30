import type { OverlayRefV1, OverlayResultV1, OverlayV1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { createSteppingClock, createTestKernel } from '../testing.js';
import { appOwner, createOverlayStore, SHELL, TOAST_CAP } from './store.js';

const toast = { message: 'Saved' };
const modal = { title: 'Delete?', body: 'This cannot be undone.' };

async function boot() {
	return createTestKernel({ clock: createSteppingClock() });
}

describe('P4-E7: toast-show and modal-open', () => {
	it("gives each overlay a counted id and the shell as a person's owner, and refuses an agent's modal", async () => {
		const { kernel } = await boot();
		const first = await kernel.call<OverlayRefV1>('toast-show', toast);
		// An agent opens toasts only (phase 4 specification, 6.1): its modal opens nothing, and takes no id.
		expect((await kernel.agent.call('modal-open', modal)).error?.code).toBe('HUMAN_REQUIRED');
		const second = await kernel.call<OverlayRefV1>('modal-open', modal);
		expect(first.data).toEqual({
			overlayId: 'ovl-1',
			owner: 'shell',
			kind: 'toast',
			lifetime: 'transient',
		});
		expect(second.data).toEqual({
			overlayId: 'ovl-2',
			owner: 'shell',
			kind: 'modal',
			lifetime: 'session',
		});
		const { data } = await kernel.call<{ overlays: OverlayV1[] }>('overlay-list');
		expect(data?.overlays.map((overlay) => overlay.overlayId)).toEqual(['ovl-1', 'ovl-2']);
		expect(data?.overlays[0]?.input).toEqual({ message: 'Saved', durationMs: 5000 });
	});

	it('refuses out-of-range input before it reaches the journal', async () => {
		const { kernel, journal } = await boot();
		expect((await kernel.call('toast-show', { message: '' })).error?.code).toBe('VALIDATION_ERROR');
		expect((await kernel.call('toast-show', { message: 'x'.repeat(201) })).success).toBe(false);
		expect((await kernel.call('toast-show', { message: 'x', durationMs: 999 })).success).toBe(
			false
		);
		expect((await kernel.call('modal-open', { title: 'x'.repeat(81), body: 'y' })).success).toBe(
			false
		);
		expect(await journal.read()).toHaveLength(0);
	});

	it('dismisses the oldest toast when a sixth arrives, with reason cap', async () => {
		const store = createOverlayStore();
		const refs = Array.from({ length: TOAST_CAP + 1 }, () => store.open(SHELL, 'toast', toast));
		const first = refs[0] as OverlayRefV1;
		await expect(store.whenClosed(first.overlayId)?.settled).resolves.toEqual({
			overlayId: first.overlayId,
			result: 'dismissed',
			reason: 'cap',
		});
		expect(store.list()).toHaveLength(TOAST_CAP);
	});

	it('refuses a second modal, journaled, and refuses the palette while one is open', async () => {
		const { kernel, journal } = await boot();
		await kernel.call('modal-open', modal);
		expect((await kernel.call('modal-open', modal)).error?.code).toBe('OVERLAY_MODAL_BUSY');
		expect((await kernel.call('palette-open')).error?.code).toBe('OVERLAY_MODAL_BUSY');
		const entries = await journal.read();
		expect(entries.map((entry) => entry.result.error?.code)).toEqual([
			undefined,
			'OVERLAY_MODAL_BUSY',
			'OVERLAY_MODAL_BUSY',
		]);
		const overlay = (await kernel.call<{ overlays: OverlayV1[] }>('overlay-list')).data
			?.overlays[0];
		await kernel.call('overlay-dismiss', { overlayId: overlay?.overlayId });
		expect((await kernel.call('palette-open')).success).toBe(true);
	});
});

describe('P4-E7: overlay-dismiss', () => {
	it('defaults a toast to dismissed and a modal to cancel, and takes a result and reason', async () => {
		const { kernel } = await boot();
		await kernel.call('toast-show', toast);
		await kernel.call('modal-open', modal);
		const dismissed = await kernel.call<OverlayResultV1>('overlay-dismiss', {
			overlayId: 'ovl-1',
			reason: 'timeout',
		});
		expect(dismissed.data).toEqual({ overlayId: 'ovl-1', result: 'dismissed', reason: 'timeout' });
		const closed = await kernel.call<OverlayResultV1>('overlay-dismiss', { overlayId: 'ovl-2' });
		expect(closed.data).toEqual({ overlayId: 'ovl-2', result: 'cancel', reason: 'user' });
		await kernel.call('modal-open', modal);
		const confirmed = await kernel.call<OverlayResultV1>('overlay-dismiss', {
			overlayId: 'ovl-3',
			result: 'confirm',
		});
		expect(confirmed.data?.result).toBe('confirm');
	});

	it('answers OVERLAY_NOT_FOUND for what is not open', async () => {
		const { kernel } = await boot();
		const missing = await kernel.call('overlay-dismiss', { overlayId: 'ovl-9' });
		expect(missing.error?.code).toBe('OVERLAY_NOT_FOUND');
		expect(missing.error?.suggestion).toContain('overlay-list');
	});
});

describe('the overlay store', () => {
	it('answers a wait after the overlay has closed, and names the owner', async () => {
		const store = createOverlayStore();
		const { overlayId } = store.open(appOwner('sums'), 'modal', { title: 'T', body: 'B' });
		const waiting = store.whenClosed(overlayId);
		expect(waiting?.owner).toEqual({ kind: 'app', id: 'sums' });
		store.close(overlayId, 'confirm', 'user');
		await expect(waiting?.settled).resolves.toMatchObject({ result: 'confirm' });
		await expect(store.whenClosed(overlayId)?.settled).resolves.toMatchObject({
			result: 'confirm',
		});
		expect(store.whenClosed('ovl-99')).toBeUndefined();
	});

	it('forgets old closed overlays', () => {
		const store = createOverlayStore();
		const { overlayId } = store.open(SHELL, 'toast', toast);
		store.close(overlayId, 'dismissed', 'user');
		for (let i = 0; i < 80; i++) {
			const next = store.open(SHELL, 'toast', toast);
			store.close(next.overlayId, 'dismissed', 'user');
		}
		expect(store.whenClosed(overlayId)).toBeUndefined();
	});

	it('evicts an older hidden toast with reason cap when TOAST_CAP shown toasts follow (#2104)', async () => {
		const store = createOverlayStore();
		store.hideNext(true);
		const hidden = store.open(appOwner('muted'), 'toast', { message: 'Quiet' });
		const shown = Array.from({ length: TOAST_CAP }, (_, index) =>
			store.open(SHELL, 'toast', { message: `shown ${index}` })
		);
		await expect(store.whenClosed(hidden.overlayId)?.settled).resolves.toEqual({
			overlayId: hidden.overlayId,
			result: 'dismissed',
			reason: 'cap',
		});
		expect(store.list().map((overlay) => overlay.overlayId)).toEqual(
			shown.map((ref) => ref.overlayId)
		);
	});

	it('evicts an interleaved hidden toast on the exact same call as an unmuted one, without pushing shown toasts off (#2104)', async () => {
		const store = createOverlayStore();
		for (let index = 0; index < TOAST_CAP; index++) {
			store.open(SHELL, 'toast', { message: `first ${index}` });
		}
		store.hideNext(true);
		const hidden = store.open(appOwner('muted'), 'toast', { message: 'Quiet' });
		// Opening a hidden toast leaves all TOAST_CAP shown toasts on screen.
		expect(store.list().filter((overlay) => !overlay.hidden)).toHaveLength(TOAST_CAP);
		// The next TOAST_CAP - 1 shown toasts push out older shown toasts but leave the hidden one open.
		for (let index = 0; index < TOAST_CAP - 1; index++) {
			store.open(SHELL, 'toast', { message: `after ${index}` });
			expect(store.get(hidden.overlayId)).toBeDefined();
		}
		// The TOAST_CAP-th shown toast after `hidden` evicts it virtually with reason `cap`.
		store.open(SHELL, 'toast', { message: 'evictor' });
		await expect(store.whenClosed(hidden.overlayId)?.settled).resolves.toEqual({
			overlayId: hidden.overlayId,
			result: 'dismissed',
			reason: 'cap',
		});
		expect(store.list().filter((overlay) => !overlay.hidden)).toHaveLength(TOAST_CAP);
	});

	it('virtually caps hidden toasts on agent toasts while protecting hidden danger toasts (#2104)', async () => {
		// Case 1: evictable hidden info toast is evicted when an agent toast fills the shared virtual window.
		const store1 = createOverlayStore();
		store1.open(SHELL, 'toast', { message: 'd0', tone: 'danger' });
		store1.hideNext(true);
		const hiddenInfo = store1.open(appOwner('muted'), 'toast', { message: 'Quiet info' });
		for (let index = 1; index < TOAST_CAP - 1; index++) {
			store1.open(SHELL, 'toast', { message: `d${index}`, tone: 'danger' });
		}
		const agent1 = store1.openAgentToast({ kind: 'agent', id: 'agent:a' }, { message: 'Agent' });
		expect(agent1).toBeDefined();
		await expect(store1.whenClosed(hiddenInfo.overlayId)?.settled).resolves.toEqual({
			overlayId: hiddenInfo.overlayId,
			result: 'dismissed',
			reason: 'cap',
		});

		// Case 2: hidden danger toast is NOT evicted by an agent toast, then IS evicted by the next normal toast.
		const store2 = createOverlayStore();
		store2.hideNext(true);
		const hiddenDanger = store2.open(appOwner('muted'), 'toast', {
			message: 'Quiet danger',
			tone: 'danger',
		});
		for (let index = 0; index < TOAST_CAP - 1; index++) {
			store2.open(SHELL, 'toast', { message: `d${index}`, tone: 'danger' });
		}
		const agent2 = store2.openAgentToast({ kind: 'agent', id: 'agent:a' }, { message: 'Agent' });
		expect(agent2).toBeDefined();
		expect(store2.get(hiddenDanger.overlayId)).toBeDefined();
		store2.open(SHELL, 'toast', { message: 'normal' });
		await expect(store2.whenClosed(hiddenDanger.overlayId)?.settled).resolves.toEqual({
			overlayId: hiddenDanger.overlayId,
			result: 'dismissed',
			reason: 'cap',
		});

		// Case 3: an older evictable shown toast ahead of a hidden toast absorbs the agent's virtual eviction.
		const store3 = createOverlayStore();
		const olderShown = store3.open(appOwner('other'), 'toast', { message: 'Other info' });
		store3.hideNext(true);
		const newerHidden = store3.open(appOwner('muted'), 'toast', { message: 'Muted info' });
		for (let index = 0; index < TOAST_CAP - 2; index++) {
			store3.open(SHELL, 'toast', { message: `d${index}`, tone: 'danger' });
		}
		expect(
			store3.openAgentToast({ kind: 'agent', id: 'agent:a' }, { message: 'Agent' })
		).toBeDefined();
		expect(store3.get(olderShown.overlayId)).toBeDefined();
		expect(store3.get(newerHidden.overlayId)).toBeDefined();
	});

	it('closeForNotice closes both shown and hidden matching toasts as a user dismissal (#2104)', async () => {
		const store = createOverlayStore();
		const shown = store.open(appOwner('other'), 'toast', { message: 'Shown', sticky: true });
		store.land(shown.overlayId, 'ntf_same');
		store.hideNext(true);
		const hidden = store.open(appOwner('muted'), 'toast', { message: 'Hidden', sticky: true });
		store.land(hidden.overlayId, 'ntf_same');
		const unrelated = store.open(appOwner('other'), 'toast', { message: 'Other', sticky: true });
		store.land(unrelated.overlayId, 'ntf_other');

		expect(store.closeForNotice('ntf_same')).toBe(true);
		expect(store.closeForNotice('ntf_missing')).toBe(false);
		expect(store.get(shown.overlayId)).toBeUndefined();
		expect(store.get(hidden.overlayId)).toBeUndefined();
		expect(store.get(unrelated.overlayId)).toBeDefined();
		expect(store.closedByPerson(shown.overlayId)).toBe(true);
		expect(store.closedByPerson(hidden.overlayId)).toBe(true);
		await expect(store.whenClosed(shown.overlayId)?.settled).resolves.toEqual({
			overlayId: shown.overlayId,
			result: 'dismissed',
			reason: 'user',
		});
		await expect(store.whenClosed(hidden.overlayId)?.settled).resolves.toEqual({
			overlayId: hidden.overlayId,
			result: 'dismissed',
			reason: 'user',
		});
	});

	it('evicts a hidden info toast on an agent toast even when five protected toasts fill the screen (#2104)', async () => {
		const store = createOverlayStore();
		const shellRefs = Array.from({ length: TOAST_CAP }, (_, index) =>
			store.open(SHELL, 'toast', { message: `shell ${index}` })
		);
		store.hideNext(true);
		const hidden = store.open(appOwner('muted'), 'toast', { message: 'Muted info' });
		// Physical screen is full of shell toasts, so agent toast is refused, yet hidden info is virtually evicted.
		expect(
			store.openAgentToast({ kind: 'agent', id: 'agent:a' }, { message: 'Agent' })
		).toBeUndefined();
		expect(store.list().map((overlay) => overlay.overlayId)).toEqual(
			shellRefs.map((ref) => ref.overlayId)
		);
		await expect(store.whenClosed(hidden.overlayId)?.settled).resolves.toEqual({
			overlayId: hidden.overlayId,
			result: 'dismissed',
			reason: 'cap',
		});
	});

	it('keeps physical cap eviction victims in the virtual window so later hidden evictions match unmuted timing (#2104)', async () => {
		// Counterexample 1 (openAgentToast): 4 shell, 2 hidden info, 1 other app info, then agent toast -> 2nd hidden closes on 3rd later shell toast.
		const runAgentSequence = async (muted: boolean) => {
			const store = createOverlayStore();
			for (let index = 0; index < 4; index++)
				store.open(SHELL, 'toast', { message: `shell ${index}` });
			if (muted) store.hideNext(true);
			const h0 = store.open(appOwner('probe'), 'toast', { message: 'h0' });
			if (muted) store.hideNext(true);
			const h1 = store.open(appOwner('probe'), 'toast', { message: 'h1' });
			store.open(appOwner('other'), 'toast', { message: 'other' });
			expect(
				store.openAgentToast({ kind: 'agent', id: 'agent:a' }, { message: 'agent' })
			).toBeDefined();
			expect(store.get(h0.overlayId)).toBeUndefined();
			let closedAt = -1;
			for (let step = 1; step <= 4; step++) {
				store.open(SHELL, 'toast', { message: `after ${step}` });
				if (closedAt < 0 && store.get(h1.overlayId) === undefined) closedAt = step;
			}
			return closedAt;
		};
		expect(await runAgentSequence(true)).toBe(3);
		expect(await runAgentSequence(true)).toBe(await runAgentSequence(false));

		// Counterexample 2 (open): 2 hidden danger, 1 shell, 2 info, 2 agent -> S4 evicts h0, S5 evicts h1.
		const runOpenSequence = async (muted: boolean) => {
			const store = createOverlayStore();
			if (muted) store.hideNext(true);
			const h0 = store.open(appOwner('probe'), 'toast', { message: 'h0', tone: 'danger' });
			if (muted) store.hideNext(true);
			const h1 = store.open(appOwner('probe'), 'toast', { message: 'h1', tone: 'danger' });
			store.open(SHELL, 'toast', { message: 's1' });
			store.open(appOwner('other'), 'toast', { message: 's2' });
			store.open(appOwner('other'), 'toast', { message: 's3' });
			expect(
				store.openAgentToast({ kind: 'agent', id: 'agent:a' }, { message: 'a1' })
			).toBeDefined();
			expect(
				store.openAgentToast({ kind: 'agent', id: 'agent:a' }, { message: 'a2' })
			).toBeDefined();
			store.open(SHELL, 'toast', { message: 's4' });
			const h0AfterS4 = store.get(h0.overlayId) === undefined;
			const h1AfterS4 = store.get(h1.overlayId) === undefined;
			store.open(SHELL, 'toast', { message: 's5' });
			const h1AfterS5 = store.get(h1.overlayId) === undefined;
			return { h0AfterS4, h1AfterS4, h1AfterS5 };
		};
		expect(await runOpenSequence(true)).toEqual({
			h0AfterS4: true,
			h1AfterS4: false,
			h1AfterS5: true,
		});
		expect(await runOpenSequence(true)).toEqual(await runOpenSequence(false));
	});

	it('closeAll clears ghost and cap-evicted virtual slots across a change of person (#2104)', () => {
		// (a) Ghost danger agent entries surviving `open.values()` iteration.
		const ghostStore = createOverlayStore();
		for (let index = 0; index < TOAST_CAP; index++) {
			ghostStore.open(SHELL, 'toast', { message: `shell ${index}` });
		}
		for (let index = 0; index < TOAST_CAP - 1; index++) {
			ghostStore.hideNext(true);
			ghostStore.open(appOwner('muted'), 'toast', { message: `hidden ${index}` });
			expect(
				ghostStore.openAgentToast(
					{ kind: 'agent', id: 'agent:a' },
					{ message: `ghost ${index}`, tone: 'danger' }
				)
			).toBeUndefined();
		}
		ghostStore.closeAll('person');
		ghostStore.hideNext(true);
		const nextGhost = ghostStore.open(appOwner('muted'), 'toast', {
			message: 'next person hidden',
		});
		expect(
			ghostStore.openAgentToast({ kind: 'agent', id: 'agent:a' }, { message: 'next agent' })
		).toBeDefined();
		expect(ghostStore.get(nextGhost.overlayId)).toBeDefined();

		// (b) Physically cap-evicted non-evictable shown entry still held in `virtual`.
		const capStore = createOverlayStore();
		capStore.hideNext(true);
		capStore.open(appOwner('muted'), 'toast', { message: 'h0', tone: 'danger' });
		capStore.hideNext(true);
		capStore.open(appOwner('muted'), 'toast', { message: 'h1', tone: 'danger' });
		capStore.open(SHELL, 'toast', { message: 's1' });
		capStore.open(appOwner('other'), 'toast', { message: 's2' });
		capStore.open(appOwner('other'), 'toast', { message: 's3' });
		expect(
			capStore.openAgentToast({ kind: 'agent', id: 'agent:a' }, { message: 'a1' })
		).toBeDefined();
		expect(
			capStore.openAgentToast({ kind: 'agent', id: 'agent:a' }, { message: 'a2' })
		).toBeDefined();
		// Physically cap-evicts `s1` while `s1` stays in `virtual` as a non-evictable slot.
		capStore.open(SHELL, 'toast', { message: 's4' });
		capStore.closeAll('person');
		capStore.hideNext(true);
		const nextCap = capStore.open(appOwner('muted'), 'toast', { message: 'next hidden' });
		for (let index = 0; index < TOAST_CAP - 2; index++) {
			capStore.open(SHELL, 'toast', { message: `next shell ${index}` });
		}
		expect(
			capStore.openAgentToast({ kind: 'agent', id: 'agent:a' }, { message: 'next agent' })
		).toBeDefined();
		expect(capStore.get(nextCap.overlayId)).toBeDefined();
	});
});
