/**
 * @fileoverview Session-only BetterAuth adapter
 *
 * Bridges a better-auth client's session store, sign-in, sign-out and refresh lifecycle to
 * `AuthAdapter` without constructing default `sessions`, `passkeys`, or `organization`
 * capabilities. Callers that supply their own capabilities can extend or compose this class
 * without pulling `better-auth-capabilities.js` into their bundle.
 */

import { AuthAdapterError, passkeyUnsupported } from '../errors.js';
import { type ListenerErrorHandler, ListenerSet } from '../listeners.js';
import { areSessionStatesEqual } from '../session-state.js';
import type { AuthAdapter, AuthSessionState, SignInOptions, SignInOutcome } from '../types.js';
import { LOADING, UNAUTHENTICATED } from '../types.js';
import {
	type BetterAuthClient,
	type BetterAuthMethodResponse,
	type BetterAuthSessionStore,
	type BetterAuthSessionValue,
	describeError,
	mapThrownError,
	passkeyCeremonyError,
} from './better-auth-client.js';
import { isKnownNetworkFailure } from './provider-errors.js';
import { hasConditionalMediation, hasWebAuthn } from './session-rows.js';

export type { BetterAuthClient } from './better-auth-client.js';

export interface BetterAuthAdapterOptions {
	/**
	 * better-auth client instance. `passkeys` and passkey sign-in need `@better-auth/passkey`'s
	 * `passkeyClient()`, and `organization` needs `organizationClient()`, on the client and their
	 * plugins on the server; without them the provider answers `PROVIDER_ERROR`. `sessions` uses
	 * Better Auth's own session routes.
	 */
	client: BetterAuthClient;
	/**
	 * The state to report until the client's session store has answered, such as a session the
	 * page read from its server before the client loaded. Default: `loading`.
	 */
	initial?: AuthSessionState;
	/**
	 * Receives errors thrown by `onAuthStateChange` subscribers. Without it,
	 * they are rethrown in a microtask. Either way the other subscribers still
	 * run.
	 */
	onListenerError?: ListenerErrorHandler;
}

export class BetterAuthSessionAdapter implements AuthAdapter {
	protected readonly client: BetterAuthClient;
	private readonly listeners: ListenerSet<AuthSessionState>;
	protected currentState: AuthSessionState = LOADING;
	private unsubscribeStore: (() => void) | null = null;
	private store: BetterAuthSessionStore | null = null;
	private readonly pendingRefreshes = new Set<() => void>();
	/** `initial` until the store first answers; then `undefined`. */
	private initial: AuthSessionState | undefined;

	constructor(options: BetterAuthAdapterOptions) {
		this.client = options.client;
		this.initial = options.initial;
		this.listeners = new ListenerSet(options.onListenerError);
		this.setupSubscription();
	}

	/** Invoked when a session transitions to signed-out or a different user. */
	protected onSessionIdentityChanged(): void {}

	async signIn(options: SignInOptions): Promise<SignInOutcome> {
		try {
			let result: BetterAuthMethodResponse;
			if (options.method === 'passkey') {
				const { signIn } = this.client;
				if (!signIn.passkey || !hasWebAuthn()) throw passkeyUnsupported();
				// Autofill that cannot be offered would wait for nothing, then read as cancelled.
				if (options.autoFill === true && !(await hasConditionalMediation())) {
					throw passkeyUnsupported();
				}
				result = await signIn.passkey(
					options.autoFill === undefined ? undefined : { autoFill: options.autoFill }
				);
			} else if (options.method === 'credentials') {
				result = await this.client.signIn.email({
					email: options.email,
					password: options.password ?? '',
				});
			} else {
				result = await this.client.signIn.social({
					provider: options.provider,
					callbackURL: options.redirectTo,
					scopes: options.scopes,
				});
			}

			const providerError = result?.error ?? null;
			if (providerError) {
				if (options.method === 'credentials' && providerError.status === 401) {
					throw AuthAdapterError.invalidCredentials();
				}
				if (options.method === 'passkey') {
					const cancelled = passkeyCeremonyError(providerError);
					if (cancelled) throw cancelled;
				}
				throw AuthAdapterError.providerError('better-auth', describeError(providerError));
			}
			return toSignInOutcome(result);
		} catch (error) {
			throw mapThrownError(error);
		}
	}

	async signOut(): Promise<void> {
		try {
			const result = await this.client.signOut();
			const providerError = result?.error ?? null;
			if (providerError) {
				throw AuthAdapterError.providerError('better-auth', describeError(providerError));
			}
		} catch (error) {
			throw mapThrownError(error);
		}
	}

	/**
	 * Fetch the session from the provider now, through the session store's `refetch`. Resolves
	 * once the store holds the provider's answer, which reaches `getSession()` and the listeners:
	 * the session, or none after a 401. Rejects when the provider did not answer, since Better
	 * Auth's `refetch` resolves anyway and keeps the stale session: `NETWORK_ERROR` for a transport
	 * failure, `REFRESH_FAILED` for any other (a 5xx), so a caller never reads "unreachable" as
	 * "the session was kept".
	 *
	 * Better Auth cancels a session request when a newer one starts (after a sign-in or sign-out,
	 * on window focus, from another tab, on its poll), and the cancelled `refetch` resolves with
	 * the newer request still in flight and no error stored. The answer is then that request's, so
	 * this waits for the store to settle before reading it. If `dispose()` runs while a refresh is
	 * in flight, the call resolves without updating state.
	 */
	async refresh(): Promise<void> {
		const store = this.store;
		const refetch = store?.get().refetch;
		if (!store || !refetch) return;
		let cancel!: () => void;
		const disposed = new Promise<void>((resolve) => {
			cancel = resolve;
		});
		this.pendingRefreshes.add(cancel);
		try {
			const refetchPromise = Promise.resolve(refetch());
			// Suppress unhandled rejection if refetch() fails after dispose() settles the wait.
			refetchPromise.catch(() => {});
			await Promise.race([refetchPromise, disposed]);
		} catch (error) {
			throw mapThrownError(error);
		} finally {
			this.pendingRefreshes.delete(cancel);
		}
		if (this.store !== store) return;
		const settled = await settledValue(store, this.pendingRefreshes);
		if (!settled || this.store !== store) return;
		this.updateState(store.get());
		const { error } = settled;
		if (error === undefined || error === null || statusOf(error) === 401) return;
		const message = error instanceof Error ? error.message : describeStoreError(error);
		throw isKnownNetworkFailure(error, message)
			? AuthAdapterError.networkError()
			: AuthAdapterError.refreshFailed();
	}

	getSession(): AuthSessionState {
		return this.currentState;
	}

	onAuthStateChange(callback: (state: AuthSessionState) => void): { unsubscribe: () => void } {
		return this.listeners.add(callback);
	}

	/**
	 * Clean up the nanostore subscription and settle any in-flight `refresh()` calls.
	 */
	dispose(): void {
		this.store = null;
		if (this.unsubscribeStore) {
			this.unsubscribeStore();
			this.unsubscribeStore = null;
		}
		for (const cancel of this.pendingRefreshes) cancel();
		this.listeners.clear();
	}

	private setupSubscription(): void {
		const storeAccessor = this.client.useSession;
		const store =
			typeof storeAccessor === 'function' ? storeAccessor.call(this.client) : storeAccessor;

		this.store = store;
		// Read before subscribing so stores that invoke the callback immediately do
		// not replace an equivalent initial snapshot with a new object.
		this.currentState = this.mapToState(store.get());
		this.unsubscribeStore = store.subscribe((value) => {
			this.updateState(value);
		});
		// A store can change while subscribe() is being attached without calling
		// the callback. Reconcile once more so the adapter never exposes a stale
		// initial snapshot.
		this.updateState(store.get());
	}

	private updateState(value: BetterAuthSessionValue): void {
		const newState = this.mapToState(value);
		if (areSessionStatesEqual(newState, this.currentState)) return;
		const before = this.currentState;
		if (
			newState.status !== 'authenticated' ||
			before.status !== 'authenticated' ||
			before.user.id !== newState.user.id
		) {
			this.onSessionIdentityChanged();
		}

		this.currentState = newState;
		this.listeners.emit(newState);
	}

	private mapToState(value: BetterAuthSessionValue): AuthSessionState {
		if (value.isPending) {
			return this.initial ?? LOADING;
		}
		this.initial = undefined;

		if (!value.data) {
			return UNAUTHENTICATED;
		}

		return {
			status: 'authenticated',
			session: {
				id: value.data.session.id,
				expiresAt:
					value.data.session.expiresAt instanceof Date
						? value.data.session.expiresAt
						: new Date(value.data.session.expiresAt),
			},
			user: {
				id: value.data.user.id,
				email: value.data.user.email,
				name: value.data.user.name,
				image: value.data.user.image ?? undefined,
			},
		};
	}
}

/**
 * Better Auth answers a social sign-in with `{ url, redirect: true }` and
 * navigates the browser there; the session exists only after the callback.
 */
function toSignInOutcome(result: BetterAuthMethodResponse): SignInOutcome {
	const data = result?.data;
	if (typeof data === 'object' && data !== null && 'redirect' in data && data.redirect === true) {
		const url = 'url' in data && typeof data.url === 'string' ? data.url : undefined;
		return url === undefined ? { kind: 'redirect' } : { kind: 'redirect', url };
	}
	return { kind: 'signed-in' };
}

/**
 * The store's value once no session request is in flight: the current one, or the first one a
 * request in flight settles to. The value is the one the store held as it settled, so a request
 * that starts afterwards and clears `error` cannot hide the answer.
 */
function settledValue(
	store: BetterAuthSessionStore,
	pending: Set<() => void>
): BetterAuthSessionValue | Promise<BetterAuthSessionValue | undefined> {
	const current = store.get();
	if (current.isRefetching !== true) return current;
	return new Promise((resolve) => {
		let settled = false;
		// A store may call back before `subscribe` returns, so the handle can still be unset here.
		let unsubscribe: (() => void) | undefined;
		const finish = (value: BetterAuthSessionValue | undefined) => {
			settled = true;
			pending.delete(cancel);
			unsubscribe?.();
			resolve(value);
		};
		const cancel = () => finish(undefined);
		pending.add(cancel);
		unsubscribe = store.subscribe((value) => {
			if (settled || value.isRefetching === true) return;
			finish(value);
		});
		if (settled) unsubscribe();
	});
}

/** The HTTP status of a stored session error, when it has one. */
function statusOf(error: unknown): number | undefined {
	return typeof error === 'object' && error !== null && 'status' in error
		? Number((error as { status: unknown }).status)
		: undefined;
}

/** A stored session error's text, for network-failure matching. */
function describeStoreError(error: unknown): string {
	if (typeof error === 'object' && error !== null) {
		const { message, statusText } = error as { message?: unknown; statusText?: unknown };
		if (typeof message === 'string') return message;
		if (typeof statusText === 'string') return statusText;
	}
	return String(error);
}
