/**
 * @fileoverview The record of a document that a connected app keeps (D263), and what its two writers share: the sync
 * (`connected-sync.ts`) and a change that the app made (`connected-make.ts` and `connected-create.ts`, D271). Both give a
 * document the same id, take the same turn among the windows, and note whose answer was used last.
 */

import type { DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import type { TypedBatchOperation } from '@lushly-dev/local-db';
import type { DocumentKit } from '../scope/command-kit.js';
import type { ScopeV1 } from '../scope/records.js';
import type { ListedDocumentV1 } from './connected-answer.js';
import type { RegisteredTypeV1 } from './document-types.js';

/** Which call's answer was used last, by project and type, in the store the windows share. */
export const ANSWERS = 'connected-answer';

/** As `document-types.ts` registers a connected type, for a record a replay makes with its app no longer registered. */
const BINDING: DocumentRecordV1['binding'] = {
	model: 'command',
	selection: 'none',
	locator: 'none',
	conflict: 'last-writer-wins',
};

/** The id a connected app writes under: no person's, which holds no colon at its start. */
export const appWriter = (instance: string): string => `app:${instance}`;

/** Who wrote a title that came from a connected app: a source of its own for `copilot/taint.ts`, its app gone too. */
export const mountWriter = (instance: string): string => `mount:${instance}`;

/** A record's id from the app's own: the same whoever asks, and holding none of the app's text. */
export async function connectedId(
	{ workspace, project }: ScopeV1,
	type: Pick<RegisteredTypeV1, 'id' | 'instance'>,
	id: string
): Promise<string> {
	const text = JSON.stringify([workspace, project, type.instance, type.id, id]);
	const hash = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	const number = new Uint8Array(hash, 0, 10).reduce((sum, byte) => sum * 256n + BigInt(byte), 0n);
	return `doc_${number.toString(36).padStart(12, '0').slice(-12)}`;
}

/** The note that an answer about `type` in `at` was used, by the call `call`: one asked for before it is out of date. */
export const usedBy = (
	at: ScopeV1,
	type: Pick<RegisteredTypeV1, 'id' | 'instance'>,
	call: string | undefined
): TypedBatchOperation => {
	const id = answerKey(at, type);
	return { op: 'put', table: ANSWERS, id, data: { id, workspace: at.workspace, call } };
};

/** One connected type in one project, as the notes about it name it. */
export const answerKey = (
	{ workspace, project }: ScopeV1,
	{ id, instance }: Pick<RegisteredTypeV1, 'id' | 'instance'>
): string => [workspace, project, instance, id].join(':');

/** Run `work` once at a time, by `name`, among the windows that share the store. A replay has the one. */
export function alone<T>(name: string, replaying: unknown, work: () => Promise<T>): Promise<T> {
	const { locks } =
		(
			globalThis as {
				navigator?: { locks?: { request(name: string, work: () => Promise<T>): Promise<T> } };
			}
		).navigator ?? {};
	return locks && !replaying ? locks.request(name, work) : work();
}

/** What the windows change of the connected documents in `at`, one at a time. */
export const connectedLock = ({ workspace, project }: ScopeV1): string =>
	`loam-connected:${workspace}:${project}`;

/** The record of a document that `instance` keeps, before anything of Loam's own is on it. */
export function recordOf(
	{ scopeKeyOf }: Pick<DocumentKit, 'scopeKeyOf'>,
	at: ScopeV1,
	{ id: type, instance }: Pick<RegisteredTypeV1, 'id' | 'instance'>,
	id: string,
	{ title, kind, ...entry }: Pick<ListedDocumentV1, 'id' | 'title' | 'updatedAt' | 'kind'>,
	now: number
): DocumentRecordV1 {
	const by = appWriter(instance);
	return {
		id,
		workspace: at.workspace,
		type,
		instance,
		title,
		scope: at,
		scopeKey: scopeKeyOf(at),
		owner: by,
		tags: [],
		status: 'active',
		trashedAt: null,
		trashedFrom: null,
		contentVersion: 1,
		binding: { ...BINDING },
		epoch: 0,
		createdAt: now,
		createdBy: by,
		// A clock ahead of this one would keep it the latest of its project until then.
		updatedAt: Math.min(entry.updatedAt ?? now, now),
		updatedBy: by,
		writers: { title: mountWriter(instance) },
		source: { ...entry, ...(typeof kind === 'string' ? { kind } : {}), goneAt: null },
	};
}
