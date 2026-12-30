/** @fileoverview The errors of a host that keeps keys (app keys amendment, 5.3), in words for a person or an agent. */

import type { ServerResponse } from 'node:http';

export type KeyErrorCode =
	| 'BODY_TOO_LARGE'
	| 'CALLER_REFUSED'
	| 'KEY_MISSING'
	| 'KEY_NOT_FOR_SERVICE'
	| 'KEY_OFF'
	| 'KEY_REFUSED'
	| 'KEY_UNREADABLE'
	| 'REQUEST_NOT_ALLOWED'
	| 'SERVICE_ERROR'
	| 'SERVICE_FAILED'
	| 'SERVICE_UNREACHED';

/** What each is answered with. `SERVICE_ERROR` keeps the service's own status. */
const STATUS: Readonly<Record<KeyErrorCode, number>> = {
	BODY_TOO_LARGE: 413,
	CALLER_REFUSED: 401,
	KEY_MISSING: 409,
	KEY_NOT_FOR_SERVICE: 403,
	KEY_OFF: 409,
	KEY_REFUSED: 502,
	KEY_UNREADABLE: 503,
	REQUEST_NOT_ALLOWED: 404,
	SERVICE_ERROR: 502,
	SERVICE_FAILED: 502,
	SERVICE_UNREACHED: 502,
};

/** One of these holds no key, no token, no header and no body: `message` and `suggestion` are Loam's own words. */
export class KeyError extends Error {
	readonly status: number;
	constructor(
		readonly code: KeyErrorCode,
		message: string,
		readonly suggestion: string,
		status?: number
	) {
		super(message);
		this.name = 'KeyError';
		this.status = status ?? STATUS[code];
	}
	/** As an answer has it. */
	get said() {
		return { code: this.code, message: this.message, suggestion: this.suggestion };
	}
}

export const IN_SETTINGS = 'Open Settings, then Keys, in Loam.';

/** What `error` is to a caller: itself, or a refusal that says nothing of what went wrong inside. */
export const asKeyError = (error: unknown): KeyError =>
	error instanceof KeyError
		? error
		: new KeyError('KEY_UNREADABLE', 'Loam could not do that.', 'Try again, or start Loam again.');

/** For when `store` did not do what was asked. It may be locked, or waiting for the person to unlock it. */
export const storeError = (store: { readonly title: string }, what: string): KeyError =>
	new KeyError(
		'KEY_UNREADABLE',
		`${store.title} did not ${what}.`,
		'Unlock it if it is locked, and try again.'
	);

/** The headers of an answer that is `text`, as JSON that nothing keeps. */
export const answerHeaders = (text: string) => ({
	'content-type': 'application/json',
	'content-length': Buffer.byteLength(text),
	'cache-control': 'no-store',
	'x-content-type-options': 'nosniff',
});

export function answer(res: ServerResponse, status: number, body: object, headers = {}): void {
	const text = JSON.stringify(body);
	res.writeHead(status, { ...answerHeaders(text), ...headers });
	res.end(text);
}
