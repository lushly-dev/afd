/**
 * @fileoverview What a connected app's list command answered, read as the untrusted input it is (D263): every entry has
 * an id, a title and perhaps a time, or the whole answer is refused, so a wrong one never reads as an empty project.
 *
 * It is read once, and what was read is all that is used or journaled: a replay takes that and reads no answer again.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import type { ConnectedDocumentType } from '@lushly-dev/loam-manifest';
import { unreached } from './connected-asked.js';

/** How the shell shows an app's words, handed in by `connected-sync.ts`, which loads it. */
export type ShownWords = Pick<
	typeof import('../scope/project-summary-rows.js'),
	'BLANK' | 'clean' | 'rowError'
>;

/** The most one answer may hold. */
export const LIST_LIMITS = Object.freeze({
	entries: 1000,
	/** An app's own id, in UTF-16 units. */
	id: 256,
	/** A title past this is cut, as a document's title holds no more. */
	title: 200,
	/** The whole result, its warnings and metadata too: what the journal keeps of a connected app's (`apps/mounted.ts`). */
	bytes: 256 * 1024,
	/** What was read of it, with room for the rest of its entry in the least an owner may let the journal keep of one. */
	kept: 240 * 1024,
});

/** A document as its app told of it. */
export interface ListedDocumentV1 {
	id: string;
	title: string;
	/** The time as the app gave it, even one ahead of this clock, so the same answer always reads the same. */
	updatedAt: number | null;
	/** Which of the type's kinds it is, by its id, where the app says (D271). */
	kind?: string;
}

/** What was read, or what is wrong with it, for a person to pass to who makes the app. */
export type ReadListV1 =
	| {
			entries: ListedDocumentV1[];
			/** The app could not look everywhere, so what it does not name may still be there. */
			incomplete: boolean;
	  }
	| { code: 'DOCUMENT_LIST_INVALID' | 'DOCUMENT_LIST_TOO_LARGE'; message: string };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** A key the answer itself holds, never one it inherits. */
const own = (held: Readonly<Record<string, unknown>>, key: string): unknown =>
	Object.hasOwn(held, key) ? held[key] : undefined;

/** An app's text as a person reads it: cleaned, and cut at `max` UTF-16 units, or undefined with nothing to see in it. */
export function shownText(
	value: string,
	max: number,
	{ BLANK, clean }: ShownWords
): string | undefined {
	// Read no further than could be kept, however long it is.
	const cleaned = clean(value.slice(0, max * 8), max).slice(0, max);
	return BLANK.test(cleaned)
		? undefined
		: cleaned.replace(/[\ud800-\udbff]$/, '').trim() || undefined;
}

/** Any text a person might choose, with no control character and no half of a pair, which two ids could share. */
export const isId = (value: unknown): value is string =>
	typeof value === 'string' &&
	value.length > 0 &&
	value.length <= LIST_LIMITS.id &&
	!/\p{Cc}|\p{Cs}/u.test(value);

const TIME =
	/^(\d{4}-\d{2}-\d{2})(?:[T ]((?:[01]\d|2[0-3]):\d{2}(?::\d{2}(?:\.\d{1,9})?)?)(Z|[+-]\d{2}:?\d{2})?)?$/;
/** The last time a `Date` holds. */
const LAST = 8.64e15;

/**
 * A time as milliseconds since 1970, or undefined: a number of them, or ISO 8601 text. Text with no zone is UTC, so a
 * replay in another zone reads the same.
 */
export function readTime(value: unknown): number | undefined {
	if (typeof value === 'number')
		return Number.isFinite(value) && value >= 0 && value <= LAST ? Math.floor(value) : undefined;
	const [, day, time = '00:00', zone = 'Z'] =
		(typeof value === 'string' && value.length <= 64 && TIME.exec(value)) || [];
	// `Date` reads the 31st of February as a day in March.
	const read = new Date(`${day}T00:00Z`);
	if (day === undefined || !(read.getTime() >= 0) || read.toISOString().slice(0, 10) !== day)
		return undefined;
	const at = Date.parse(
		`${day}T${time.replace(/(\.\d{3})\d+$/, '$1')}${zone.replace(/^(.\d{2})(\d{2})$/, '$1:$2')}`
	);
	return Number.isFinite(at) && at >= 0 ? at : undefined;
}

const large = (command: string, what: string) => ({
	code: 'DOCUMENT_LIST_TOO_LARGE' as const,
	message: `\`${command}\` answered with ${what}`,
});

/** Read `result`, the data a list command answered with about `project`, as `type` says it is shaped. */
export function readList(
	result: unknown,
	type: ConnectedDocumentType,
	words: ShownWords,
	project?: string
): ReadListV1 {
	const { command, items, id = 'id', title = 'title', updated, kind } = type.list;
	const wrong = (what: string): ReadListV1 => ({
		code: 'DOCUMENT_LIST_INVALID',
		message: `\`${command}\` answered with ${what}`,
	});
	const list = isRecord(result) ? own(result, items) : undefined;
	if (!Array.isArray(list)) return wrong(`no array under \`${items}\``);
	if (list.length > LIST_LIMITS.entries)
		return large(
			command,
			`${list.length} documents, and Loam lists ${LIST_LIMITS.entries} at most`
		);
	// An app may say which project it read, by the id Loam sent it: another's list is no answer about this one.
	const about =
		items === 'project' ? undefined : own(result as object as Record<string, unknown>, 'project');
	if (about !== undefined && about !== project)
		return wrong('a `project` that is not the one Loam asked about');
	const incomplete = own(result as Readonly<Record<string, unknown>>, 'incomplete');
	// Left out, the list is whole. Anything but a plain yes or no leaves that in doubt.
	if (incomplete !== undefined && typeof incomplete !== 'boolean')
		return wrong('an `incomplete` that is neither true nor false');
	const entries: ListedDocumentV1[] = [];
	const ids = new Set<string>();
	for (const [index, entry] of list.entries()) {
		const at = `entry ${index + 1} of \`${items}\``;
		if (!isRecord(entry)) return wrong(`${at} not an object`);
		const held = own(entry, id);
		if (!isId(held))
			return wrong(
				`${at} without an \`${id}\` of 1 to ${LIST_LIMITS.id} characters and no control character`
			);
		if (ids.has(held)) return wrong(`${at} repeating the \`${id}\` of an earlier one`);
		ids.add(held);
		const named = own(entry, title);
		if (typeof named !== 'string') return wrong(`${at} without a \`${title}\` that is text`);
		const time =
			updated === undefined
				? (own(entry, 'updatedAt') ?? own(entry, 'updated_at'))
				: own(entry, updated);
		const changed = time === undefined || time === null ? null : readTime(time);
		if (changed === undefined)
			return wrong(`${at} with a time that is neither ISO 8601 text nor milliseconds since 1970`);
		const is = kind === undefined ? undefined : own(entry, kind);
		entries.push({
			id: held,
			// One with nothing to see in it is called what it is, so its row can be read and chosen.
			title: shownText(named, LIST_LIMITS.title, words) ?? type.title,
			updatedAt: changed,
			// A kind the manifest does not name counts as none: the app may be newer than its manifest here.
			...(type.kinds?.some((each) => each.id === is) ? { kind: is as string } : {}),
		});
	}
	return { entries, incomplete: incomplete === true };
}

/**
 * What was read for each type, by its id: each entry as its id, title and time, and its kind where it has one, so it is
 * never longer than the answer.
 */
export interface KeptAnswerV1 {
	read: Record<
		string,
		| { entries: Array<[string, string, number | null, string?]>; incomplete?: true }
		| Exclude<ReadListV1, { entries: unknown }>
	>;
}

/** What a failure that says nothing of itself is called. */
const FAILED = 'The app could not list what it holds';

const sizeOf = (value: unknown): number => {
	try {
		return new TextEncoder().encode(JSON.stringify(value) ?? '').length;
	} catch {
		// Nested past what JSON writes.
		return Number.POSITIVE_INFINITY;
	}
};

/**
 * What is kept of `result`, a list command's whole answer, in its place: what was read of it for each of `types`, which
 * is what the journal holds and what the records are made from, so a replay makes the same ones. No other field an app
 * sends is kept, and of a failure its code, its message and its suggestion, each bounded.
 */
export function keepAnswer(
	result: CommandResult,
	types: readonly ConnectedDocumentType[],
	words: ShownWords,
	project: string | undefined
): CommandResult {
	if (!result.success) {
		const error = words.rowError(result.error, FAILED);
		// Only Loam says that an app could not be reached: one that answered with that code was.
		return {
			success: false,
			error:
				error.code === 'MOUNT_UNREACHABLE' && !unreached(result)
					? { ...error, code: 'DOCUMENT_LIST_UNAVAILABLE' }
					: error,
		};
	}
	const metadata = Object.fromEntries(
		// The kernel's own marks (`apps/mounted.ts`): a server's never have this name.
		Object.entries(result.metadata ?? {}).filter(([key]) => key.startsWith('dev.loam/'))
	);
	const kept = (read: (type: ConnectedDocumentType) => ReadListV1) => ({
		success: true as const,
		data: {
			read: Object.fromEntries(
				types.map((type) => {
					const answer = read(type);
					return [
						type.id,
						'entries' in answer
							? {
									entries: answer.entries.map(({ id, title, updatedAt, kind }) => [
										id,
										title,
										updatedAt,
										...(kind === undefined ? [] : [kind]),
									]),
									...(answer.incomplete ? { incomplete: true } : {}),
								}
							: answer,
					];
				})
			),
		} as KeptAnswerV1,
		metadata,
	});
	const over = (most: number, what = '') =>
		kept(({ list }) => large(list.command, `more than ${most / 1024} KiB${what}`));
	if (sizeOf(result) > LIST_LIMITS.bytes) return over(LIST_LIMITS.bytes);
	const all = kept((type) => readList(result.data, type, words, project));
	return sizeOf(all) > LIST_LIMITS.kept ? over(LIST_LIMITS.kept, ' of ids, titles and times') : all;
}

/** What was kept for the type `id`, or undefined where `data` holds none. */
export function keptFor(data: unknown, id: string): ReadListV1 | undefined {
	const held = (data as Partial<KeptAnswerV1> | undefined)?.read?.[id];
	return held && 'entries' in held
		? {
				entries: held.entries.map(([id, title, updatedAt, kind]) => ({
					id,
					title,
					updatedAt,
					...(kind === undefined ? {} : { kind }),
				})),
				incomplete: held.incomplete === true,
			}
		: held;
}
