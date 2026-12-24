/**
 * @fileoverview What Loam tells a declaring engine about a call (#5639): the signed-in account, by an ID of Loam's own
 * making, and which app is asking. The entry's `caller_identity` names each, from the plugin's `engine.mount` the
 * person agreed to at install, or from the deployer's file. An entry without it is told neither, so its request is the
 * one it always got, and no ID is made.
 *
 * The ID is random and kept for one person and one engine, so two engines cannot match people by it, and it stays the
 * same after a sign-out and a sign-in. Loam shows it in no command, view, log or journal, and the workspace export
 * leaves it out. It is a row of a table no other code reads, so a Loam from before it starts on the same store.
 *
 * Both values come from the call the kernel is running, never from its input or a view's `_meta`; on a hosted deployment
 * the relay sends the account alone, from its own read of the session. A `local` account is a label, not a verified
 * identity, and the calling app is not proof of anything either: an engine decides no permission by them.
 */

import type { CommandContext } from '@lushly-dev/afd-core';
import { callerIdentityOf } from '@lushly-dev/loam-manifest/validate';
import { type DataAdapter, runBatch } from '@lushly-dev/local-db';
import type { KernelFieldContext } from '../context-fields.js';
import { personKey } from '../scope/access.js';
import { refuseRequest } from './support.js';

/** The IDs' table. The workspace export (`late/local-workspace-commands.ts`) leaves it out by this name. */
export const ENGINE_ACCOUNT_TABLE = 'engine-account';
/** How long the ID's read and first write may take. */
const READ_MS = 10_000;
const ACCOUNT_ID = /^acct_[0-9a-f]{32}$/;

type AccountV1 =
	| { state: 'signed-in'; id: string; source: 'local' | 'provider' }
	| { state: 'signed-out' };
type CallingAppV1 = { kind: 'shell' } | { kind: 'app'; app: string; instance: string };

/** The `_meta` keys a declaring engine is sent. A key left out means unknown, never signed out. */
export interface EngineIdentityMeta extends Record<string, unknown> {
	'dev.loam/account'?: AccountV1;
	'dev.loam/callingApp'?: CallingAppV1;
}

/**
 * Whether a view's request names a key above in its `_meta`. Only the kernel sets them, so such a request is
 * refused, with {@link refuseIdentityClaim}.
 */
export function claimsIdentity(params: unknown): boolean {
	const meta = (params as { _meta?: unknown } | null | undefined)?._meta;
	return (
		typeof meta === 'object' &&
		meta !== null &&
		(Object.hasOwn(meta, 'dev.loam/account') || Object.hasOwn(meta, 'dev.loam/callingApp'))
	);
}

export const refuseIdentityClaim = () =>
	refuseRequest({
		code: 'VIEW_CALL_REFUSED',
		rpcCode: -32602,
		message: 'Loam alone says which account and app a call is from',
		suggestion: 'Leave dev.loam/account and dev.loam/callingApp out of `_meta`',
	});

export interface EngineIdentity {
	/** For a tool call or a task start. Rejects `MOUNT_ACCOUNT_UNAVAILABLE` when the ID cannot be read or kept. */
	call(context: CommandContext): Promise<EngineIdentityMeta>;
	/** The account alone, for a view's subscription by `person` and for each call the hosted relay forwards. */
	subscription(person: string | undefined): Promise<EngineIdentityMeta>;
}

export interface EngineIdentityOptions {
	/** `plugin` is the installed plugin the engine came in, which the desktop alone writes. */
	entry: { caller_identity?: unknown; plugin?: unknown };
	record: { instance: string; app: string };
	store: DataAdapter;
	workspace: string;
	source: 'local' | 'provider';
	/** Set in a page whose calls go through the hosted relay, which adds the account itself: the page sends none of this. */
	relayed: boolean;
	/** The app of a loaded instance. */
	appOf(instance: string): string | undefined;
}

const unavailable = () =>
	Object.assign(new Error('The account ID could not be read'), {
		code: 'MOUNT_ACCOUNT_UNAVAILABLE',
	});

/** 128 random bits, as `acct_<32 hex>`. */
const newAccountId = (): string =>
	`acct_${Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;

/** `work`, or a rejection once {@link READ_MS} pass, so a store that never answers holds no call open. */
function within<T>(work: Promise<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(unavailable()), READ_MS);
		work.then(resolve, reject).finally(() => clearTimeout(timer));
	});
}

/** Undefined when the entry declares nothing, so an undeclared engine's calls never reach this. */
export function createEngineIdentity(options: EngineIdentityOptions): EngineIdentity | undefined {
	const { record, store, source } = options;
	const named = options.relayed ? undefined : callerIdentityOf(options.entry.caller_identity);
	if (!named) return undefined;

	async function accountId(person: string): Promise<string> {
		// The plugin, so another that brings an app of the same id gets an ID of its own. The person last: nothing before
		// it holds a `~`.
		const { plugin = '' } = options.entry;
		const id = [options.workspace, plugin, record.app, record.instance, person].join('~');
		const read = async (): Promise<string | undefined> => {
			const row = await store.get<{ account?: unknown }>(ENGINE_ACCOUNT_TABLE, id);
			if (!row) return undefined;
			// One Loam did not write is never sent, and never replaced: a new ID would part the person from their data.
			if (typeof row.account !== 'string' || !ACCOUNT_ID.test(row.account)) throw unavailable();
			return row.account;
		};
		const kept = await read();
		if (kept) return kept;
		const account = newAccountId();
		const { summary } = await runBatch(store, [
			{ op: 'create', table: ENGINE_ACCOUNT_TABLE, data: { id, account }, createOnly: true },
		]);
		if (summary.failed === 0) return account;
		// Another page made it first: that one is the ID.
		const theirs = await read();
		if (!theirs) throw unavailable();
		return theirs;
	}

	async function accountOf(person: string | undefined): Promise<AccountV1> {
		if (person === undefined) return { state: 'signed-out' };
		try {
			return { state: 'signed-in', id: await within(accountId(person)), source };
		} catch {
			// The store's own words may name the row, which names the person.
			throw unavailable();
		}
	}

	function callingApp(caller: string | undefined): CallingAppV1 | undefined {
		if (caller === undefined) return { kind: 'shell' };
		const app = options.appOf(caller);
		return app === undefined ? undefined : { kind: 'app', app, instance: caller };
	}

	return {
		async call(context) {
			const meta: EngineIdentityMeta = {};
			const { actor } = context;
			// An agent counts as the person it acts for. Any other kind of actor is no person's, which is not signed out.
			if (named.includes('account') && (!actor || actor.kind === 'human' || actor.kind === 'agent'))
				meta['dev.loam/account'] = await accountOf(personKey(actor));
			if (named.includes('calling-app')) {
				const from = callingApp((context as KernelFieldContext).caller);
				if (from) meta['dev.loam/callingApp'] = from;
			}
			return meta;
		},
		async subscription(person) {
			return named.includes('account') ? { 'dev.loam/account': await accountOf(person) } : {};
		},
	};
}
