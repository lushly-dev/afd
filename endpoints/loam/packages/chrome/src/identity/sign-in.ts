/**
 * @fileoverview `loam-sign-in-dialog`, the `sign-in` chunk (phase 3 specification, 5.2 and 14), loaded when "Sign in"
 * is pressed in a `provider` deployment: "Sign in with a passkey" first, where focus starts; the email field with
 * `autocomplete="username webauthn"`, whose autofill ceremony starts as the dialog opens when the browser can offer
 * it; then each other way in the deployment allows. Every way in is `auth-sign-in`, so each is journaled, with no
 * credential. A failed or cancelled ceremony is announced in the dialog's live region and focus stays; Escape closes
 * it and returns focus to the button that opened it. The browser's own passkey prompt is outside the page.
 */

import { css, FASTElement, html, observable, when } from '@lushly-dev/fast-element';
import type { LoamKernel } from '@lushly-dev/loam-kernel';
import { actionButton } from '../apps/action-styles.js';
import { deepActiveElement } from '../elements/events.js';
import { trapTab } from '../elements/focus.js';
import type { LoamShell } from '../elements/shell.js';

interface Answer {
	success: boolean;
	data?: { status?: string } | null;
	error?: { code?: string; message?: string; suggestion?: string };
}

/** Why a sign-in did not finish, and what to do. */
const said = (answer?: Answer): string =>
	[answer?.error?.message ?? 'Signing in did not finish.', answer?.error?.suggestion]
		.filter(Boolean)
		.join('. ');

const template = html<LoamSignInDialog>`
	<dialog
		aria-labelledby="sign-in-title"
		@cancel="${(x, c) => x.cancel(c.event)}"
		@close="${(x) => x.closed()}"
		@keydown="${(x, c) => x.keydown(c.event as KeyboardEvent)}"
	>
		<h2 id="sign-in-title">Sign in to ${(x) => x.organization}</h2>
		<button
			class="action primary passkey"
			type="button"
			aria-disabled="${(x) => (x.busy ? 'true' : null)}"
			@click="${(x) => x.passkey()}"
		>
			Sign in with a passkey
		</button>
		<form @submit="${(x, c) => x.password(c.event)}">
			<label for="email">Email</label>
			<input
				id="email"
				name="email"
				type="email"
				autocomplete="username webauthn"
				spellcheck="false"
			/>
			${when(
				(x) => x.methods.includes('password'),
				html<LoamSignInDialog>`
					<label for="password">Password</label>
					<input
						id="password"
						name="password"
						type="password"
						autocomplete="current-password"
					/>
					<button class="action" type="submit" aria-disabled="${(x) => (x.busy ? 'true' : null)}">
						Sign in with a password
					</button>
				`
			)}
		</form>
		<div class="oidc"></div>
		<div class="recover"></div>
		<p class="message" role="status" aria-live="polite">${(x) => x.message}</p>
		<div class="buttons">
			<button class="action cancel" type="button" @click="${(x) => x.dialog.close()}">Cancel</button>
		</div>
	</dialog>
`;

const styles = [
	actionButton,
	css`
		:host {
			display: contents;
		}
		dialog {
			box-sizing: border-box;
			inline-size: min(92vw, var(--violet-shell-size-main-min));
			max-block-size: 80dvh;
			padding: var(--violet-space-layout-page);
			border: 0;
			border-radius: var(--violet-radius-floating);
			background: var(--violet-color-surface-floating);
			box-shadow: var(--violet-shadow-floating);
			color: var(--violet-color-text-primary);
			font-family: var(--violet-font-family-body);
		}
		dialog[open] {
			display: grid;
			gap: var(--violet-space-stack-section);
		}
		dialog::backdrop {
			background: color-mix(in srgb, var(--violet-color-surface-page) 60%, transparent);
		}
		h2 {
			margin: 0;
			font-family: var(--violet-font-family-heading);
			font-size: var(--violet-type-heading-section-size);
			line-height: var(--violet-type-heading-section-line);
			font-weight: var(--violet-type-heading-section-weight);
		}
		form {
			display: grid;
			gap: var(--violet-space-stack-group);
		}
		label {
			font-size: var(--violet-type-label-size);
			line-height: var(--violet-type-label-line);
			font-weight: var(--violet-type-label-weight);
		}
		input {
			box-sizing: border-box;
			min-block-size: var(--violet-size-target-natural);
			padding-inline: var(--violet-space-inline-group);
			border: 1px solid var(--violet-color-border-subtle);
			border-radius: var(--violet-radius-control);
			background: var(--violet-color-field-background);
			color: var(--violet-color-field-text);
			box-shadow:
				inset 0 1px 0 var(--violet-color-field-border),
				var(--violet-shadow-well);
			font: inherit;
			font-size: var(--violet-type-body-size);
			transition:
				border-color var(--violet-duration-fast) var(--violet-easing-standard),
				box-shadow var(--violet-duration-base) var(--violet-easing-standard);
		}
		input:hover {
			box-shadow:
				inset 0 1px 0 var(--violet-color-field-border-hover),
				var(--violet-shadow-well);
		}
		input:focus-visible {
			border-color: var(--violet-color-field-border-focus);
			outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
			outline-offset: var(--violet-space-inline-hairline);
		}
		.oidc {
			display: grid;
			gap: var(--violet-space-stack-group);
		}
		.recover {
			display: grid;
			gap: var(--violet-space-stack-tight);
		}
		.recover form {
			display: grid;
			gap: var(--violet-space-stack-tight);
		}
		.recover form[hidden] {
			display: none;
		}
		.recover:empty,
		.oidc:empty {
			display: none;
		}
		.message {
			margin: 0;
			color: var(--violet-color-text-secondary);
			font-size: var(--violet-type-body-size);
			line-height: var(--violet-type-body-line);
		}
		.message:empty {
			display: none;
		}
		.buttons {
			display: flex;
			justify-content: flex-end;
		}
		@media (prefers-reduced-motion: reduce) {
			input {
				transition: none;
			}
		}
		@media (forced-colors: active) {
			dialog {
				border: 1px solid CanvasText;
			}
			input {
				border-color: ButtonText;
				background: Field;
				color: FieldText;
				box-shadow: none;
			}
			input:focus-visible {
				outline-color: Highlight;
			}
		}
	`,
];

export class LoamSignInDialog extends FASTElement {
	// Read from the shadow root, not by `ref`: a lazy chunk importing `ref` would part it from first paint (13).
	get dialog(): HTMLDialogElement {
		return this.shadowRoot?.querySelector('dialog') as HTMLDialogElement;
	}
	get email(): HTMLInputElement {
		return this.shadowRoot?.querySelector('#email') as HTMLInputElement;
	}
	get secret(): HTMLInputElement | null {
		return this.shadowRoot?.querySelector('#password') ?? null;
	}
	declare message: string;
	declare busy: boolean;
	organization = '';
	methods: readonly string[] = [];
	kernel: LoamKernel | null = null;
	/** Recovery's request and the single sign-on ceremony's start (5.7), the host's. */
	recover: ((email: string) => Promise<void>) | undefined;
	recoverWith: ((provider: string) => Promise<void>) | undefined;
	/** Where focus returns when the dialog closes: the button that opened it. */
	opener: HTMLElement | null = null;

	constructor() {
		super();
		this.message = '';
		this.busy = false;
	}

	/**
	 * Open as a modal, focus on "Sign in with a passkey", and start the autofill ceremony where the browser has it.
	 * Each single sign-on provider the deployment allows gets its button, built here: FAST's `repeat` would cost
	 * this chunk 11 KB for a short list that never changes while the dialog is open.
	 */
	open(): void {
		this.message = '';
		const list = this.shadowRoot?.querySelector('.oidc');
		for (const method of this.methods.filter((held) => held.startsWith('oidc:'))) {
			const button = this.ownerDocument.createElement('button');
			button.type = 'button';
			button.className = 'action';
			button.textContent = `Continue with ${method.slice(5)}`;
			button.addEventListener('click', () => void this.oidc(method.slice(5)));
			list?.append(button);
		}
		this.#recovery();
		this.dialog.showModal();
		this.shadowRoot?.querySelector<HTMLElement>('.passkey')?.focus();
		void this.#autofill();
	}

	/**
	 * "Can't sign in?" (5.7): the person's own recovery, by an emailed link to their verified address, answered the same
	 * whatever the email, or through the deployer's single sign-on. No one restores another person's access.
	 */
	#recovery(): void {
		const holder = this.shadowRoot?.querySelector('.recover');
		const recover = this.recover;
		if (!holder || !recover) return;
		const make = (tag: string, attributes: Record<string, string>, text = '') => {
			const made = this.ownerDocument.createElement(tag);
			for (const [name, value] of Object.entries(attributes)) made.setAttribute(name, value);
			made.textContent = text;
			return made;
		};
		const toggle = make(
			'button',
			{ type: 'button', class: 'action', 'aria-expanded': 'false' },
			"Can't sign in?"
		);
		const form = make('form', { hidden: '', 'aria-label': 'Restore your access' });
		const field = make('input', { id: 'recover-email', type: 'email', autocomplete: 'username' });
		form.append(
			make('label', { for: 'recover-email' }, 'The email of your account'),
			field,
			make('button', { type: 'submit', class: 'action' }, 'Email me a link')
		);
		toggle.addEventListener('click', () => {
			const showing = form.hidden;
			form.hidden = !showing;
			toggle.setAttribute('aria-expanded', String(showing));
			if (showing) (field as HTMLInputElement).focus();
		});
		form.addEventListener('submit', (event) => {
			event.preventDefault();
			const email = (field as HTMLInputElement).value.trim();
			if (!email) return;
			void recover(email).then(
				() => {
					this.message = `If ${email} has an account, a link to restore your access is on its way. It works for 15 minutes.`;
				},
				() => {
					this.message = 'The request did not reach the server. Try again in a moment.';
				}
			);
		});
		holder.append(toggle, form);
		for (const method of this.methods.filter((held) => held.startsWith('oidc:'))) {
			const provider = method.slice(5);
			const button = make(
				'button',
				{ type: 'button', class: 'action' },
				`Can't sign in? Use ${provider}`
			);
			button.addEventListener('click', () => void this.recoverWith?.(provider));
			holder.append(button);
		}
	}

	async #autofill(): Promise<void> {
		const conditional = (
			globalThis.PublicKeyCredential as unknown as
				| { isConditionalMediationAvailable?(): Promise<boolean> }
				| undefined
		)?.isConditionalMediationAvailable;
		if (!(await conditional?.().catch(() => false))) return;
		const answer = (await this.kernel?.call('auth-sign-in', {
			method: 'passkey',
			autoFill: true,
		})) as Answer | undefined;
		// A cancelled or superseded autofill says nothing: the person may still choose another way. Say why sign-in was refused,
		// since every way in refuses it (#5783).
		if (answer?.success && this.dialog.open) this.dialog.close();
		else if (
			answer?.error?.code === 'PERSON_ID_TOO_LONG' ||
			answer?.error?.code === 'PERSON_EMAIL_TOO_LONG'
		)
			this.message = said(answer);
	}

	/** Run one way in; on success close, otherwise say why, keeping focus where it is. */
	async #run(input: Record<string, unknown>): Promise<void> {
		if (this.busy) return;
		this.busy = true;
		this.message = '';
		const focused = deepActiveElement(this.ownerDocument) as HTMLElement | null;
		try {
			const answer = (await this.kernel?.call('auth-sign-in', input)) as Answer | undefined;
			if (answer?.success && answer.data?.status === 'authenticated') {
				this.dialog.close();
				return;
			}
			this.message =
				answer?.error?.code === 'PASSKEY_CANCELLED'
					? 'The passkey prompt was closed. Try again, or choose another way to sign in.'
					: said(answer);
		} finally {
			// `aria-disabled`, never `disabled`: a disabled button drops focus, which must stay (14); `busy` refuses a
			// second press while the first runs.
			this.busy = false;
			if (this.dialog.open && deepActiveElement(this.ownerDocument) !== focused) focused?.focus();
		}
	}

	passkey(): Promise<void> {
		return this.#run({ method: 'passkey' });
	}

	password(event: Event): void {
		event.preventDefault();
		void this.#run({
			method: 'credentials',
			email: this.email.value.trim(),
			password: this.secret?.value ?? '',
		}).then(() => {
			if (this.secret) this.secret.value = '';
		});
	}

	oidc(provider: string): Promise<void> {
		return this.#run({ method: 'oauth', provider, redirectTo: location.href });
	}

	/** Tab wraps inside the dialog; every other key goes on (FAST prevents the default of a handler not answering true). */
	keydown(event: KeyboardEvent): boolean {
		trapTab(event, this.dialog);
		return true;
	}

	/** Escape closes, but not while a ceremony runs, when it is the browser's prompt's. */
	cancel(_event: Event): boolean {
		return !this.busy;
	}

	closed(): void {
		if (this.secret) this.secret.value = '';
		this.opener?.focus();
		this.remove();
	}
}
observable(LoamSignInDialog.prototype, 'message');
observable(LoamSignInDialog.prototype, 'busy');

/** Open the sign-in dialog over the shell, once at a time. */
export async function openSignIn(shell: LoamShell): Promise<LoamSignInDialog> {
	if (!customElements.get('loam-sign-in-dialog')) {
		await LoamSignInDialog.define({ name: 'loam-sign-in-dialog', template, styles });
	}
	const root = shell.shadowRoot as ShadowRoot;
	const held = root.querySelector('loam-sign-in-dialog') as LoamSignInDialog | null;
	if (held?.dialog.open) return held;
	const dialog = shell.ownerDocument.createElement('loam-sign-in-dialog') as LoamSignInDialog;
	dialog.kernel = shell.kernel;
	dialog.organization = shell.identity?.organization ?? '';
	dialog.methods = shell.identity?.methods ?? ['passkey'];
	dialog.recover = shell.identity?.recover;
	dialog.recoverWith = shell.identity?.recoverWith;
	// The rail or tab bar's account button, which Escape returns focus to (14); main's "Sign in" too.
	dialog.opener =
		(deepActiveElement(shell.ownerDocument) as HTMLElement | null) ??
		(root
			.querySelector('loam-rail:not([hidden]),loam-tabbar:not([hidden])')
			?.shadowRoot?.querySelector('.account') as HTMLElement | null);
	root.append(dialog);
	dialog.open();
	return dialog;
}
