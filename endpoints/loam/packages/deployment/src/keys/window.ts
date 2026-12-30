/** @fileoverview The key window's own address (app keys amendment, 5.2): where a person types a key, and where it is checked. */

import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { KeyBook } from './book.js';
import { addressed, bodyOf, fromPage } from './callers.js';
import { answer, asKeyError } from './errors.js';
import { reaching, type SendRequest } from './pass.js';
import { badKey, KEY, KEY_MAX, type ModelService, modelService } from './services.js';
import { WINDOW_CSS, WINDOW_JS, WINDOW_POLICY, windowPage } from './window-page.js';

const HEADERS = {
	'cache-control': 'no-store',
	'content-security-policy': WINDOW_POLICY,
	'cross-origin-opener-policy': 'same-origin',
	'cross-origin-resource-policy': 'same-origin',
	'referrer-policy': 'no-referrer',
	'x-content-type-options': 'nosniff',
};
const CHECK_MS = 15_000;

/** Whether `service` takes `key`. No part of its answer is kept or shown. */
export function checkKey(
	service: ModelService,
	key: string,
	send: SendRequest = httpsRequest
): Promise<'good' | 'bad' | 'unsure'> {
	return new Promise((resolve) => {
		const { path, headers } = service.check;
		const up = send(reaching(service, path, 'GET', key, { ...headers }));
		const late = setTimeout(() => up.destroy(new Error('late')), CHECK_MS);
		const say = (what: 'good' | 'bad' | 'unsure') => {
			clearTimeout(late);
			resolve(what);
		};
		up.on('error', () => say('unsure'));
		up.on('response', (from) => {
			const status = from.statusCode ?? 0;
			const parts: Buffer[] = [];
			let size = 0;
			const judge = () =>
				say(
					status === 200
						? 'good'
						: badKey(service.id, status, Buffer.concat(parts).toString('utf8'))
							? 'bad'
							: 'unsure'
				);
			if (status === 200) {
				from.destroy();
				return judge();
			}
			from.on('data', (part: Buffer) => {
				size += part.length;
				if (size <= 65_536) parts.push(part);
				else from.destroy();
			});
			from.on('close', judge);
		});
		up.end();
	});
}

export class KeyWindow {
	readonly server: Server;
	/** Of this run alone. */
	readonly #mark = randomBytes(16).toString('hex');
	readonly #book: KeyBook;
	readonly #send: SendRequest | undefined;
	#origin = '';

	constructor({ book, send }: { book: KeyBook; send?: SendRequest }) {
		this.#book = book;
		this.#send = send;
		this.server = createServer((req, res) => {
			this.#answer(req, res).catch(() => {
				if (res.headersSent) res.destroy();
				else this.#no(res, 500, 'KEY_NOT_SAVED', 'Loam did not save the key.', 'Try again.');
			});
		});
	}

	get origin() {
		return this.#origin;
	}
	set origin(origin: string) {
		this.#origin = origin;
	}

	#no(res: ServerResponse, status: number, code: string, message: string, suggestion: string) {
		answer(res, status, { error: { code, message, suggestion } }, HEADERS);
	}

	async #answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const file = (type: string, text: string) => {
			res.writeHead(200, {
				...HEADERS,
				'content-type': `${type}; charset=utf-8`,
				'content-length': Buffer.byteLength(text),
			});
			res.end(text);
		};
		const none = () => {
			req.resume();
			res.writeHead(404, HEADERS);
			res.end();
		};
		if (!addressed(req, this.#origin)) return none();
		const { method, url = '' } = req;
		if (method === 'GET') {
			const service = modelService(/^\/add\/([a-z]+)$/.exec(url)?.[1]);
			if (service) return file('text/html', windowPage(service, this.#mark));
			if (url === '/window.css') return file('text/css', WINDOW_CSS);
			if (url === '/window.js') return file('text/javascript', WINDOW_JS);
			if (url === '/mark' && fromPage(req, this.#origin)) return file('text/plain', this.#mark);
			return none();
		}
		const [, id, unchecked] = /^\/key\/([a-z]+)(\?unchecked=1)?$/.exec(url) ?? [];
		const service = modelService(id);
		if (method !== 'PUT' || !service || !fromPage(req, this.#origin)) return none();
		const key = (await bodyOf(req, 16_384))?.trim();
		if (key === undefined || key.length > KEY_MAX)
			return this.#no(
				res,
				400,
				'KEY_INVALID',
				'That is too long for a key.',
				'Copy the key alone.'
			);
		if (!KEY.test(key))
			return this.#no(
				res,
				400,
				'KEY_INVALID',
				'That is not a whole key, or it has a space or a quote in it.',
				'Copy the key again.'
			);
		if (!unchecked) {
			const said = await checkKey(service, key, this.#send);
			if (said === 'bad')
				return this.#no(
					res,
					400,
					'KEY_REFUSED',
					`${service.company} did not accept this key.`,
					'A new key can take a minute to work. Look at it again, or wait and press Save key.'
				);
			if (said === 'unsure')
				return this.#no(
					res,
					409,
					'KEY_NOT_CHECKED',
					`Loam could not find out from ${service.company} whether this key works.`,
					'Try again, or save it without checking.'
				);
		}
		try {
			await this.#book.save(service.id, key, !unchecked);
		} catch (error) {
			const { message, suggestion } = asKeyError(error);
			return this.#no(res, 503, 'KEY_NOT_SAVED', message, suggestion);
		}
		answer(res, 200, { saved: true }, HEADERS);
	}
}
