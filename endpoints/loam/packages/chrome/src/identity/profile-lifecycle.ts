/**
 * @fileoverview Profile tab export and self-deletion actions (phase 3 specification, 5.4, 11, 14; D184, #2771).
 * Loaded dynamically on button press so the `account` chunk pays only for the two buttons.
 */

import type { AccountExportV1, LoamKernel } from '@lushly-dev/loam-kernel';
import type { Answer } from './account-parts.js';

export interface ProfileLifecycleContext {
	kernel: LoamKernel;
	root: ShadowRoot;
	confirm: (root: ShadowRoot, title: string, body: string, action: string) => Promise<boolean>;
	fresh: (kernel: LoamKernel, name: string, input: unknown) => Promise<Answer>;
	say: (text: string) => void;
	failed: (answer: Answer) => string;
}

function downloadJson(filename: string, data: unknown): void {
	const url = URL.createObjectURL(
		new Blob([`${JSON.stringify(data, null, 2)}\n`], { type: 'application/json' })
	);
	const link = document.createElement('a');
	link.href = url;
	link.download = filename;
	try {
		link.click();
	} finally {
		setTimeout(() => URL.revokeObjectURL(url), 60_000);
	}
}

/** Run `account-export` with fresh-session reauth handling and download `loam-account-export.json`. */
export async function exportProfileData(ctx: ProfileLifecycleContext): Promise<void> {
	const answer = (await ctx.fresh(ctx.kernel, 'account-export', {})) as Answer<AccountExportV1>;
	if (!answer.success || !answer.data) {
		ctx.say(ctx.failed(answer));
		return;
	}
	downloadJson('loam-account-export.json', answer.data);
	ctx.say('Your account data has been exported.');
}

/** Confirm in a native modal with consequences in words, then run `account-delete` with fresh-session reauth. */
export async function deleteProfileAccount(ctx: ProfileLifecycleContext): Promise<void> {
	const sure = await ctx.confirm(
		ctx.root,
		'Delete your account?',
		'Your account, passkeys, sessions, connected agents, and personal settings and copilot history will be permanently deleted. Shared workspace records remain attributed to "Deleted user", and agent members you sponsor will be suspended. This cannot be undone.',
		'Delete account'
	);
	if (!sure) return;
	const answer = await ctx.fresh(ctx.kernel, 'account-delete', {});
	ctx.say(answer.success ? 'Your account has been deleted.' : ctx.failed(answer));
}
