import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import { type PersistedViewState, ViewStateRegistry } from '@lushly-dev/afd-view-state';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createKernel } from '../kernel.js';
import type { LayoutStateV0 } from '../layout.js';
import type { MemberRoleV1, MembershipV1 } from '../scope/access.js';
import { createFixedEnvironment } from '../testing.js';
import type { KernelOptions } from '../types.js';
import { leadViewStateWrites } from './view-state-lead.js';

function kernelOptions(overrides: Partial<KernelOptions> = {}): KernelOptions {
	return {
		store: new MemoryAdapter(),
		storeKind: 'memory',
		journal: new MemoryJournalSink(),
		auth: new MockAuthAdapter(),
		environment: createFixedEnvironment(),
		host: 'test',
		...overrides,
	};
}

function registerSimple(registry: ViewStateRegistry, id: string, initial: Record<string, unknown>) {
	let state = { ...initial };
	registry.register(id, {
		get: () => ({ ...state }),
		set: (patch) => {
			state = { ...state, ...patch };
		},
		replace: (next) => {
			state = { ...next };
		},
	});
}

afterEach(() => {
	vi.useRealTimers();
});

describe('leadViewStateWrites (#6193)', () => {
	it('flushes the first change at once and coalesces repeated changes within 300 ms onto the trailing timer', async () => {
		vi.useFakeTimers();
		const store = new MemoryAdapter();
		const batchSpy = vi.spyOn(store, 'batch');
		const viewState = new ViewStateRegistry({ adapter: store, debounceMs: 300 });
		registerSimple(viewState, 'loam.layout', { width: 260 });
		leadViewStateWrites(viewState);

		viewState.set('loam.layout', { width: 300 });
		await vi.advanceTimersByTimeAsync(0);
		expect(batchSpy).toHaveBeenCalledTimes(1);
		expect((await store.get<PersistedViewState>('settings', 'loam.layout'))?.value).toEqual({
			width: 300,
		});

		// Repeated commits to the same record inside 300 ms (such as keyboard arrow resizes) stay
		// debounced instead of writing every step.
		await vi.advanceTimersByTimeAsync(50);
		viewState.set('loam.layout', { width: 320 });
		await vi.advanceTimersByTimeAsync(50);
		viewState.set('loam.layout', { width: 350 });
		await vi.advanceTimersByTimeAsync(200);
		expect(batchSpy).toHaveBeenCalledTimes(1);
		expect((await store.get<PersistedViewState>('settings', 'loam.layout'))?.value).toEqual({
			width: 300,
		});

		// Once 300 ms pass after the last step, one trailing batch persists the final width.
		await vi.advanceTimersByTimeAsync(100);
		expect(batchSpy).toHaveBeenCalledTimes(2);
		expect((await store.get<PersistedViewState>('settings', 'loam.layout'))?.value).toEqual({
			width: 350,
		});

		// After the 300 ms cooldown expires, the next single change flushes immediately again.
		await vi.advanceTimersByTimeAsync(300);
		viewState.set('loam.layout', { width: 400 });
		await vi.advanceTimersByTimeAsync(0);
		expect(batchSpy).toHaveBeenCalledTimes(3);
		expect((await store.get<PersistedViewState>('settings', 'loam.layout'))?.value).toEqual({
			width: 400,
		});
		await viewState.destroy();
	});

	it('tracks cooldown per record so a choice on another record still flushes immediately', async () => {
		vi.useFakeTimers();
		const store = new MemoryAdapter();
		const viewState = new ViewStateRegistry({ adapter: store, debounceMs: 300 });
		registerSimple(viewState, 'loam.layout.~documents', { width: 260 });
		registerSimple(viewState, 'loam.documents~local', { sort: 'title', open: [] });
		leadViewStateWrites(viewState);

		viewState.set('loam.layout.~documents', { width: 333 });
		await vi.advanceTimersByTimeAsync(50);
		viewState.set('loam.documents~local', { sort: 'type' });
		await vi.advanceTimersByTimeAsync(0);

		expect(
			(await store.get<PersistedViewState>('settings', 'loam.layout.~documents'))?.value
		).toEqual({ width: 333 });
		expect(
			(await store.get<PersistedViewState>('settings', 'loam.documents~local'))?.value
		).toEqual({ sort: 'type', open: [] });
		await viewState.destroy();
	});

	it('persists agents and another layout part together in one leading write on an ordered store', async () => {
		const store = Object.assign(new MemoryAdapter(), { orderedWrites: true as const });
		const k = await createKernel(kernelOptions({ store }));
		vi.useFakeTimers();
		try {
			const res = await k.call('layout-set', {
				agents: { width: 420 },
				sidebar: { width: 345 },
			});
			expect(res.success).toBe(true);
			await vi.advanceTimersByTimeAsync(0);
			const saved = await store.get<PersistedViewState>('settings', 'loam.layout');
			expect(saved?.value).toMatchObject({
				agents: { width: 420 },
				sidebar: { width: 345 },
			});
		} finally {
			vi.useRealTimers();
			await k.dispose();
		}
	});

	it('recovers if wall clock steps backward instead of stalling in cooldown', async () => {
		let clockMs = 10_000;
		const store = new MemoryAdapter();
		const batchSpy = vi.spyOn(store, 'batch');
		const viewState = new ViewStateRegistry({ adapter: store, debounceMs: 300 });
		registerSimple(viewState, 'loam.layout', { width: 260 });
		leadViewStateWrites(viewState, { clock: () => clockMs });

		viewState.set('loam.layout', { width: 300 });
		await vi.waitFor(() => expect(batchSpy).toHaveBeenCalledTimes(1));

		clockMs = 5_000;
		viewState.set('loam.layout', { width: 360 });
		await vi.waitFor(() => expect(batchSpy).toHaveBeenCalledTimes(2));
		expect((await store.get<PersistedViewState>('settings', 'loam.layout'))?.value).toEqual({
			width: 360,
		});
		await viewState.destroy();
	});

	it('skips leading flushes during quiet resets, clears cooldown on person switch, and respects disabled', async () => {
		let quiet = false;
		let person: string | undefined = 'alice';
		let clockMs = 1_000;
		const store = new MemoryAdapter();
		const batchSpy = vi.spyOn(store, 'batch');
		const viewState = new ViewStateRegistry({ adapter: store, debounceMs: 300 });
		registerSimple(viewState, 'loam.layout', { width: 260 });
		leadViewStateWrites(viewState, {
			isQuiet: () => quiet,
			person: () => person,
			clock: () => clockMs,
		});

		// Quiet reset must not flush or delay the next real write.
		quiet = true;
		viewState.set('loam.layout', { width: 260 });
		quiet = false;
		expect(batchSpy).toHaveBeenCalledTimes(0);

		// Alice's first real write flushes immediately.
		clockMs = 1_050;
		viewState.set('loam.layout', { width: 310 });
		await vi.waitFor(() => expect(batchSpy).toHaveBeenCalledTimes(1));

		// Switching to Bob inside 300 ms clears cooldown so Bob's first write flushes immediately too.
		person = 'bob';
		clockMs = 1_100;
		viewState.set('loam.layout', { width: 380 });
		await vi.waitFor(() => expect(batchSpy).toHaveBeenCalledTimes(2));

		// Disabled mode leaves DebouncedPersistence's trailing debounce untouched.
		const disabledStore = new MemoryAdapter();
		const disabledSpy = vi.spyOn(disabledStore, 'batch');
		const disabledView = new ViewStateRegistry({ adapter: disabledStore, debounceMs: 300 });
		registerSimple(disabledView, 'loam.layout', { width: 260 });
		leadViewStateWrites(disabledView, { disabled: true });
		disabledView.set('loam.layout', { width: 320 });
		await Promise.resolve();
		expect(disabledSpy).toHaveBeenCalledTimes(0);
		await viewState.destroy();
		await disabledView.destroy();
	});

	it('keeps each person isolated in provider mode when choices flush immediately', async () => {
		const store = new MemoryAdapter();
		const auth = new MockAuthAdapter();
		const aliceEmail = 'alice@example.com';
		const bobEmail = 'bob@example.com';
		const aliceId = `mock-user-${aliceEmail}`;
		const bobId = `mock-user-${bobEmail}`;
		const membership: MembershipV1 = {
			mode: 'provider',
			digest: 'd1',
			members: new Map<string, MemberRoleV1>([
				[aliceId, 'owner'],
				[bobId, 'member'],
			]),
		};
		const identity = {
			mode: 'provider' as const,
			organization: 'acme',
			path: 'api/auth',
			methods: ['passkey' as const, 'password' as const],
		};

		const k1 = await createKernel(
			kernelOptions({
				store,
				auth,
				identity,
				membership,
			})
		);
		expect(
			(await k1.call('auth-sign-in', { method: 'credentials', email: aliceEmail, password: 'x' }))
				.success
		).toBe(true);
		expect((await k1.call('layout-set', { sidebar: { width: 333 } })).success).toBe(true);
		expect(
			(await k1.call('view-state-set', { id: 'loam.documents', state: { sort: 'type' } })).success
		).toBe(true);
		// Leading-edge writes persist Alice's choices under her own keys before auth-sign-out or flush().
		await vi.waitFor(
			async () => {
				expect(
					(await store.get<PersistedViewState>('settings', `loam.layout~${aliceId}`))?.value
				).toMatchObject({ sidebar: { width: 333 } });
				expect(
					(
						await store.get<PersistedViewState>(
							'settings',
							`loam.documents~${encodeURIComponent(aliceId)}`
						)
					)?.value
				).toMatchObject({ sort: 'type' });
			},
			{ timeout: 100, interval: 5 }
		);
		expect((await k1.call('auth-sign-out')).success).toBe(true);
		expect(
			(await k1.call('auth-sign-in', { method: 'credentials', email: bobEmail, password: 'x' }))
				.success
		).toBe(true);
		// Bob's immediate choices inside 300 ms must not see Alice's values and must persist under Bob.
		const bobLayoutBefore = await k1.call<LayoutStateV0>('layout-get');
		expect(bobLayoutBefore.data?.sidebar.width).toBe(260);
		const bobDocsBefore = await k1.call<{ state: { sort: string } }>('view-state-get', {
			id: 'loam.documents',
		});
		expect(bobDocsBefore.data?.state.sort).toBe('title');

		expect((await k1.call('layout-set', { sidebar: { width: 412 } })).success).toBe(true);
		expect(
			(await k1.call('view-state-set', { id: 'loam.documents', state: { sort: 'recent' } })).success
		).toBe(true);
		// Bob's first choices inside 300 ms of Alice's also flush immediately under Bob's own keys.
		await vi.waitFor(
			async () => {
				expect(
					(await store.get<PersistedViewState>('settings', `loam.layout~${bobId}`))?.value
				).toMatchObject({ sidebar: { width: 412 } });
				expect(
					(
						await store.get<PersistedViewState>(
							'settings',
							`loam.documents~${encodeURIComponent(bobId)}`
						)
					)?.value
				).toMatchObject({ sort: 'recent' });
			},
			{ timeout: 100, interval: 5 }
		);
		await k1.dispose();

		// Fresh kernel: Alice and Bob each see only their own saved layout and sort order.
		const k2 = await createKernel(
			kernelOptions({
				store,
				auth: new MockAuthAdapter(),
				identity,
				membership,
			})
		);
		expect(
			(await k2.call('auth-sign-in', { method: 'credentials', email: aliceEmail, password: 'x' }))
				.success
		).toBe(true);
		expect((await k2.call<LayoutStateV0>('layout-get')).data?.sidebar.width).toBe(333);
		expect(
			(await k2.call<{ state: { sort: string } }>('view-state-get', { id: 'loam.documents' })).data
				?.state.sort
		).toBe('type');

		expect((await k2.call('auth-sign-out')).success).toBe(true);
		expect(
			(await k2.call('auth-sign-in', { method: 'credentials', email: bobEmail, password: 'x' }))
				.success
		).toBe(true);
		expect((await k2.call<LayoutStateV0>('layout-get')).data?.sidebar.width).toBe(412);
		expect(
			(await k2.call<{ state: { sort: string } }>('view-state-get', { id: 'loam.documents' })).data
				?.state.sort
		).toBe('recent');
		await k2.dispose();
	});
});
