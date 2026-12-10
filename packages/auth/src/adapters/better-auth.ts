/**
 * @fileoverview BetterAuth adapter
 *
 * Bridges better-auth client to the AuthAdapter interface.
 * Types are defined locally to avoid hard dependency on better-auth.
 */

import type {
	AuthAdapter,
	AuthSessionState,
	OrganizationAccess,
	PasskeyManagement,
	SessionManagement,
	SignInOptions,
	SignInOutcome,
} from '../types.js';
import {
	betterAuthOrganization,
	betterAuthPasskeys,
	betterAuthSessions,
} from './better-auth-capabilities.js';
import { type BetterAuthAdapterOptions, BetterAuthSessionAdapter } from './better-auth-session.js';

export type { BetterAuthClient } from './better-auth-client.js';
export type { BetterAuthAdapterOptions } from './better-auth-session.js';
export { BetterAuthSessionAdapter } from './better-auth-session.js';

export class BetterAuthAdapter implements AuthAdapter {
	private readonly session: BetterAuthSessionAdapter;
	readonly sessions: SessionManagement;
	readonly passkeys: PasskeyManagement;
	readonly organization: OrganizationAccess;

	constructor(options: BetterAuthAdapterOptions) {
		let forgetSessions: (() => void) | undefined;
		class DelegatedSessionAdapter extends BetterAuthSessionAdapter {
			protected override onSessionIdentityChanged(): void {
				forgetSessions?.();
			}
		}
		this.session = new DelegatedSessionAdapter(options);
		const sessions = betterAuthSessions(options.client, () => {
			const state = this.session.getSession();
			return state.status === 'authenticated' ? state.session.id : undefined;
		});
		this.sessions = sessions.sessions;
		forgetSessions = sessions.forget;
		this.passkeys = betterAuthPasskeys(options.client);
		this.organization = betterAuthOrganization(options.client);
	}

	signIn(options: SignInOptions): Promise<SignInOutcome> {
		return this.session.signIn(options);
	}

	signOut(): Promise<void> {
		return this.session.signOut();
	}

	refresh(): Promise<void> {
		return this.session.refresh();
	}

	getSession(): AuthSessionState {
		return this.session.getSession();
	}

	onAuthStateChange(callback: (state: AuthSessionState) => void): { unsubscribe: () => void } {
		return this.session.onAuthStateChange(callback);
	}

	dispose(): void {
		this.session.dispose();
	}
}
