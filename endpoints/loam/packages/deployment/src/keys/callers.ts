/** @fileoverview Who may call a listener of a host that keeps keys: what a browser says of itself, and what it can't change. */

import type { IncomingMessage } from 'node:http';

/** The values of `name` as they were sent. Node keeps the first of two `Host` headers and says nothing of the second. */
export function sent(req: IncomingMessage, name: string): string[] {
	return req.rawHeaders.filter(
		(_value, at) => at % 2 === 1 && req.rawHeaders[at - 1]?.toLowerCase() === name
	);
}

const only = (req: IncomingMessage, name: string, value: string) => {
	const all = sent(req, name);
	return all.length === 1 && all[0] === value;
};

/** Whether `origin` itself is asked, by one name. A page that had its own name lead here would send that name. */
export const addressed = (req: IncomingMessage, origin: string) =>
	only(req, 'host', new URL(origin).host);

/** Whether a page of `origin` sent this. Another port of this computer is `same-site`, and an app's view is `cross-site`. */
export const fromPage = (req: IncomingMessage, origin: string) =>
	addressed(req, origin) &&
	only(req, 'sec-fetch-site', 'same-origin') &&
	(req.method === 'GET' || only(req, 'origin', origin));

/** Whether a browser sent this, whatever page it was for. */
export const fromBrowser = (req: IncomingMessage) =>
	['origin', 'sec-fetch-site', 'cookie'].some((name) => sent(req, name).length > 0);

/** A small body as text, or none when it is longer than `most` bytes. */
export async function bodyOf(req: IncomingMessage, most: number): Promise<string | undefined> {
	const parts: Buffer[] = [];
	let size = 0;
	for await (const part of req) {
		size += (part as Buffer).length;
		if (size <= most) parts.push(part as Buffer);
	}
	return size <= most ? Buffer.concat(parts).toString('utf8') : undefined;
}
