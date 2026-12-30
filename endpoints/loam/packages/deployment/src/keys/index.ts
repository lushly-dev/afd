/**
 * @fileoverview `@lushly-dev/loam-deployment/keys`: how a host on a person's own computer keeps their model keys, and lets apps
 * use them without seeing them (app keys amendment, #6509). It needs only Node, so a companion can copy this folder from
 * `dist` as it copies `frame-policy.js`.
 */

import { createHash } from 'node:crypto';
import { once } from 'node:events';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { type KeyApp, KeyBook } from './book.js';
import { bodyOf, fromPage, sent } from './callers.js';
import { answer, asKeyError, KeyError } from './errors.js';
import { KeyPass, type Lease, type SendRequest } from './pass.js';
import type { PasswordStore } from './password-store.js';
import { modelService } from './services.js';
import { KeyWindow } from './window.js';

export type { KeyApp, KeysV1 } from './book.js';
export type { Lease, SendRequest } from './pass.js';
export {
	MACOS_SECURITY_LINE_MAX_BYTES,
	type PasswordStore,
	type RunTool,
	STORE_NAME,
	systemPasswordStore,
} from './password-store.js';
export { MODEL_SERVICES, type ModelService, type ModelServiceId } from './services.js';

/**
 * What the password store calls this host's keys: `loam-keys`, and for a host whose state is in `folder` rather than its usual
 * place, such as a trial, a name of its own. So a trial never touches the keys a person uses (`keychain.rs` does the same).
 */
export function keysName(folder?: string): string {
	if (folder === undefined) return 'loam-keys';
	const path = resolve(folder);
	const known = process.platform === 'win32' ? path.toLowerCase() : path;
	return `loam-keys-${createHash('sha256').update(known).digest('hex').slice(0, 8)}`;
}

export interface KeyHostOptions {
	readonly apps: readonly KeyApp[];
	readonly store: PasswordStore;
	/** From `keysName`. */
	readonly name: string;
	/** A file in the host's own state, for dates and choices. It holds no key. */
	readonly file: string;
	/** For a test: how a service is reached. */
	readonly send?: SendRequest;
	/** For a test: the time, in milliseconds. */
	readonly now?: () => number;
}

export interface KeyHost {
	/** Answers a request to the shell's own origin if it is for `<base>api/keys`, and says whether it was. */
	shell(req: IncomingMessage, res: ServerResponse, at: { origin: string; base: string }): boolean;
	/** For the environment of one start of an app's server. Call `end` when that server has ended. */
	lend(instance: string): Lease;
	/** Closes the key window's address and the pass-through. */
	close(): Promise<void>;
}

async function listening(server: Server): Promise<string> {
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function closed(server: Server): Promise<void> {
	if (!server.listening) return;
	const done = once(server, 'close');
	server.close();
	server.closeAllConnections();
	await done;
}

export async function createKeyHost(options: KeyHostOptions): Promise<KeyHost> {
	const book = new KeyBook(options);
	const sending = options.send ? { send: options.send } : {};
	const pass = new KeyPass({ book, ...sending });
	const window = new KeyWindow({ book, ...sending });
	pass.origin = await listening(pass.server);
	try {
		window.origin = await listening(window.server);
	} catch (error) {
		await closed(pass.server);
		throw error;
	}

	async function shell(req: IncomingMessage, res: ServerResponse, origin: string, path: string) {
		const none = () => {
			req.resume();
			res.writeHead(404, { 'cache-control': 'no-store' });
			res.end();
		};
		if (!fromPage(req, origin)) {
			req.resume();
			res.writeHead(403, { 'cache-control': 'no-store' });
			res.end();
			return;
		}
		if (req.method === 'GET' && path === '') return answer(res, 200, await book.list());
		const [, what, name = ''] = /^\/(?:(add|apps)\/)?([a-z][a-z0-9-]*)$/.exec(path) ?? [];
		const service = modelService(name);
		if (what === 'add') {
			// A window of its own, never a page's own request that would follow the redirect.
			const mode = sent(req, 'sec-fetch-mode');
			if (req.method !== 'GET' || !service || mode.length !== 1 || mode[0] !== 'navigate')
				return none();
			res.writeHead(303, {
				location: `${window.origin}/add/${service.id}`,
				'cache-control': 'no-store',
				'referrer-policy': 'no-referrer',
			});
			res.end();
			return;
		}
		if (what === 'apps' && req.method === 'PUT') {
			let uses: unknown;
			try {
				uses = JSON.parse((await bodyOf(req, 1024)) ?? '').uses;
			} catch {}
			const chosen = modelService(uses);
			if (uses !== null && !chosen)
				throw new KeyError(
					'REQUEST_NOT_ALLOWED',
					'That is not a service Loam knows.',
					'Choose one of the services the app names, or none.'
				);
			return answer(res, 200, await book.choose(name, chosen?.id ?? null));
		}
		if (what === undefined && req.method === 'DELETE' && service)
			return answer(res, 200, await book.remove(service.id));
		none();
	}

	return {
		shell(req, res, { origin, base }) {
			const at = `${base}api/keys`;
			const url = req.url ?? '';
			if (url !== at && !url.startsWith(`${at}/`)) return false;
			shell(req, res, origin, url.slice(at.length)).catch((error) => {
				const said = asKeyError(error);
				if (res.headersSent) res.destroy();
				else answer(res, said.status, { error: said.said });
			});
			return true;
		},
		lend: (instance) => pass.lend(instance),
		async close() {
			await Promise.all([closed(pass.server), closed(window.server)]);
		},
	};
}
