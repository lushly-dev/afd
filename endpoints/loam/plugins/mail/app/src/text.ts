/**
 * @fileoverview How mail's content is shown (the app's amendment, section 6), in one place every view uses. A value
 * from a part labelled `"trust": "content"` is only ever bound as text, which FAST sets as a text node and never
 * parses as markup; these helpers decide what that text says. In a one-line value (a name, an address, a subject, a
 * mailbox's name, a link's target) a character a person cannot see is shown as a visible escape, so a direction mark
 * cannot reorder what follows it and a zero-width character cannot hide inside a name (A8). A body keeps its line
 * breaks and runs of spaces, with the same escapes everywhere else.
 */

/**
 * Whether a character is one a person cannot see or one that reorders text: C0 and C1 controls, Unicode's
 * Bidi_Control set, the line and paragraph separators, and the default-ignorable code points the engine counts as
 * hidden (`html.rs`, `invisible`). The zero-width joiner and the emoji presentation selector stay, as the engine's
 * drafts and records allow them, since they only join or style the emoji beside them.
 */
export function unseen(code: number): boolean {
	if (code === 0x200d || code === 0xfe0f) return false;
	return (
		code <= 0x1f ||
		(code >= 0x7f && code <= 0x9f) ||
		code === 0x00ad ||
		code === 0x034f ||
		code === 0x061c ||
		(code >= 0x115f && code <= 0x1160) ||
		(code >= 0x17b4 && code <= 0x17b5) ||
		(code >= 0x180b && code <= 0x180f) ||
		(code >= 0x200b && code <= 0x200f) ||
		(code >= 0x2028 && code <= 0x202e) ||
		(code >= 0x2060 && code <= 0x206f) ||
		code === 0x3164 ||
		(code >= 0xfe00 && code <= 0xfe0f) ||
		code === 0xfeff ||
		code === 0xffa0 ||
		(code >= 0xfff0 && code <= 0xfff8) ||
		(code >= 0x1bca0 && code <= 0x1bca3) ||
		(code >= 0x1d173 && code <= 0x1d17a) ||
		(code >= 0xe0000 && code <= 0xe0fff)
	);
}

/** A character's visible escape: `[U+202E]`. */
export const escapeOf = (code: number): string =>
	`[U+${code.toString(16).toUpperCase().padStart(4, '0')}]`;

/** Every unseen character of `text` as its escape, keeping `kept` (code points) as they are. */
function escaped(text: string, kept: ReadonlySet<number>): string {
	let out = '';
	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;
		out += unseen(code) && !kept.has(code) ? escapeOf(code) : char;
	}
	return out;
}

const NOTHING_KEPT: ReadonlySet<number> = new Set();
const LINE_BREAKS: ReadonlySet<number> = new Set([0x0a, 0x09]);

/** A one-line value as shown: unseen characters escaped, line breaks among them. */
export function oneLine(value: unknown): string {
	return typeof value === 'string' ? escaped(value, NOTHING_KEPT) : '';
}

/** A body as shown: its line breaks and tabs kept (a CRLF read as one break), every other unseen character escaped. */
export function bodyText(value: unknown): string {
	return typeof value === 'string' ? escaped(value.replace(/\r\n/g, '\n'), LINE_BREAKS) : '';
}

/** A sender or recipient as mail names them; either part may be missing. */
export interface Person {
	name?: string | null;
	address?: string | null;
}

/**
 * Who a person is, as shown: the display name always with its address beside it (section 6, A8), so a name cannot
 * pass for someone it is not. With no address the name is marked as having none.
 */
export function who(person: Person | null | undefined): string {
	const name = oneLine(person?.name ?? '').trim();
	const address = oneLine(person?.address ?? '').trim();
	if (name && address) return `${name} <${address}>`;
	if (address) return address;
	if (name) return `${name} (no address)`;
	return 'Unknown sender';
}

/**
 * A listed sender, as shown: `mail-thread-list`'s `lastSender` and `mail-search`'s `sender` give the name, or the
 * address when there is none, and `lastSenderAddress` and `senderAddress` the address beside it (the amendment's E6;
 * 12, point 7). A value that is the address itself names no one, so the address is shown once. The engine gives an
 * empty address while the message is being derived again (and an engine before E6 none), so the value is then shown
 * alone, as before E6, and not marked as having no address, which would be false when it is the address.
 */
export function whoListed(shown: unknown, address: unknown): string {
	const named = typeof shown === 'string' ? shown : '';
	const at = typeof address === 'string' ? address : '';
	if (at.trim() === '') return oneLine(named).trim() || 'Unknown sender';
	return who({ name: named === at ? '' : named, address: at });
}

/** One of `mail-message-open`'s links: no text, only where it goes and whether its text named another host. */
export interface MailLink {
	target?: string | null;
	targetHost?: string | null;
	textHost?: string | null;
	mismatched?: boolean | null;
}

/** A link as shown: its target as text, its host, and a mark when its text named another host (section 6). */
export interface ShownLink {
	target: string;
	host: string;
	mark: string;
}

export function linkOf(link: MailLink): ShownLink {
	const host = oneLine(link.targetHost ?? '');
	const textHost = oneLine(link.textHost ?? '');
	return {
		target: oneLine(link.target ?? ''),
		host: host ? `Goes to ${host}` : 'Goes to no host',
		mark: link.mismatched ? `Its text names ${textHost || 'another host'}, not where it goes` : '',
	};
}

/** A size in bytes, as a person reads it. */
export function sizeOf(bytes: unknown): string {
	if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** A date the engine gives in milliseconds, in the person's locale; nothing for a date that is not one. */
export function dateOf(ms: unknown): string {
	if (typeof ms !== 'number') return '';
	const at = new Date(ms);
	return Number.isNaN(at.getTime())
		? ''
		: at.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}
