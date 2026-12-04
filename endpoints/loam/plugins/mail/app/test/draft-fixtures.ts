/** Drafts shaped as the engine's `draft_json` gives them (`engine/src/drafts.rs`), for V8's and V1's tests (F7i). */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import type { Answer } from './scripted.js';

export interface DraftShape {
	state?: string;
	to?: string[];
	cc?: string[];
	bcc?: string[];
	bases?: string[];
	subject?: string;
	body?: string;
	answers?: number | null;
	account?: number;
	from?: string;
	goesAt?: number | null;
}

/** `mail-draft-show`'s whole result for draft `draft` at `revision`: its 42 values and 2 for each recipient. */
export function draftData(draft: number, revision: number, shape: DraftShape = {}) {
	const to = shape.to ?? ['ada@example.com'];
	const cc = shape.cc ?? [];
	const bcc = shape.bcc ?? [];
	const bases = shape.bases ?? [...to, ...cc, ...bcc].map(() => 'written-to');
	const person = { kind: 'human', token: null, name: null };
	const state = shape.state ?? 'open';
	return {
		draft,
		revision,
		state,
		account: shape.account ?? 1,
		from: shape.from ?? 'me@example.com',
		answers: shape.answers ?? null,
		recipients: to.length + cc.length + bcc.length,
		createdAt: 1_764_800_000_000,
		updatedAt: 1_764_800_000_000 + revision,
		discardedAt: state === 'discarded' ? 1_764_800_000_000 : null,
		goesAt: shape.goesAt ?? (state === 'discarded' ? 1_767_392_000_000 : null),
		creator: person,
		authors: { recipients: person, subject: person, body: person },
		content: {
			to,
			cc,
			bcc,
			subject: shape.subject ?? 'Hello',
			body: shape.body ?? 'A first note.',
			bodyComplete: true,
			trust: 'content',
		},
		recipientBasis: {
			to: bases.slice(0, to.length),
			cc: bases.slice(to.length, to.length + cc.length),
			bcc: bases.slice(to.length + cc.length),
		},
		replyToDiffers: false,
	};
}

/** An answer the test releases when it chooses. */
export function held() {
	let release: (result: CommandResult<unknown>) => void = () => {};
	const promise = new Promise<CommandResult<unknown>>((resolve) => {
		release = resolve;
	});
	return { answer: (() => promise) as unknown as Answer, release };
}

export const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
