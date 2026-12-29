/**
 * @fileoverview Whether an SVG or XML file does more than draw or hold data once a browser opens it, which is what opens it
 * on most computers (phase 5 specification, 9.3's amendment for #6471). It is read as a browser reads XML, once from start
 * to end, so its time grows only with its size. A browser stops at the first thing that isn't XML, so a file is refused for
 * that too: Loam then can't tell what it holds.
 */

/** What a file holds: `code` a browser may run, or `unread`, where Loam can't tell. */
export type FoundInXml = 'code' | 'unread' | undefined;

/** The elements that run code or put a page in the file, by the end of their name, in lower case. */
const ELEMENTS = new Set(
	(
		'script handler listener foreignobject iframe frame frameset fencedframe portal object embed applet ' +
		'meta base form'
	).split(' ')
);
/** The attributes that hold a link a press or the browser follows. */
const LINKS = new Set(['href', 'src', 'formaction']);
/**
 * The namespaces whose elements a browser acts on: tried in Chromium, Firefox and WebKit, where XUL's scripts and XLink's
 * links on other elements ran nothing.
 */
const WEB = new Set([
	'http://www.w3.org/1999/xhtml',
	'http://www.w3.org/2000/svg',
	'http://www.w3.org/1998/Math/MathML',
]);

/** The five names of characters that XML has itself. */
const NAMED: Readonly<Record<string, string>> = {
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
};
/** A character written as a number or by one of those names, which can spell anything. */
const WRITTEN = /&(?:#x([0-9a-fA-F]+)|#([0-9]+)|(amp|lt|gt|quot|apos));/g;
/**
 * Any other `&`. The document types of XHTML and MathML give browsers over two thousand more names, as `&colon;`, so
 * `javascript&colon;` is a link that is code.
 */
const UNKNOWN = /&(?!#x[0-9a-fA-F]+;|#[0-9]+;|(?:amp|lt|gt|quot|apos);)/;
/** A value as a browser reads it: once, so `&amp;#x6a;` stays the text `&#x6a;`. */
const plain = (value: string) =>
	value.includes('&')
		? value.replace(WRITTEN, (_, hex?: string, ten?: string, name?: string) => {
				if (name) return NAMED[name] ?? '';
				const code = hex ? Number.parseInt(hex, 16) : Number(ten);
				return code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd';
			})
		: value;
/** The end of a name, after its prefix. */
const local = (name: string) => name.slice(name.lastIndexOf(':') + 1);

/**
 * Whether a link may be code, or go to a program or another computer in any way but the web's. One that may stay goes to a
 * part of the file, a file beside it, a web address or an address to write to, or it is a picture made of dots, which holds
 * nothing else. A drawing whose picture has a web address asks that site for it when it is opened, as any drawing does.
 */
function badLink(value: string): boolean {
	// As a browser reads it: with no tab or line break, and nothing unseen before it.
	const link = plain(value)
		.replace(/[\t\n\r]/g, '')
		.replace(/^[\0- ]+/, '');
	const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(link)?.[1]?.toLowerCase();
	if (scheme === undefined) return /^[\\/]{2}/.test(link);
	if (scheme === 'data') return !/^data:image\/(png|jpe?g|gif|webp|avif|bmp)[;,]/i.test(link);
	return !['http', 'https', 'mailto', 'tel'].includes(scheme);
}

/**
 * Look through `text`. A `drawing`, as an SVG is, is one whatever it says of itself. Other XML is looked at only where it
 * names one of the web's namespaces: without one a browser runs nothing of it, and its `<form>` is a word of its own.
 */
export function codeInXml(text: string, drawing: boolean): FoundInXml {
	if (text.includes('\0')) return 'unread';
	let web = drawing;
	let code = false;
	const space = /[ \t\r\n]*/y;
	const word = /[^ \t\r\n<>/="']+/y;
	/** Past the spaces from `at` on. */
	const past = (at: number) => {
		space.lastIndex = at;
		space.test(text);
		return space.lastIndex;
	};
	const wordAt = (at: number) => {
		word.lastIndex = at;
		return word.exec(text)?.[0] ?? '';
	};
	/** The place after `end`, or -1 where there is none. */
	const after = (end: string, from: number) => {
		const at = text.indexOf(end, from);
		return at < 0 ? -1 : at + end.length;
	};
	for (let at = text.indexOf('<'); at >= 0; at = text.indexOf('<', at)) {
		if (text.startsWith('<!--', at)) {
			// Two dashes end it, or it is no XML, and some browsers would end it there.
			const end = text.indexOf('--', at + 4);
			if (end < 0 || text[end + 2] !== '>' || /^<!---?>/.test(text.slice(at, at + 6)))
				return 'unread';
			at = end + 3;
		} else if (text.startsWith('<![CDATA[', at)) {
			at = after(']]>', at + 9);
		} else if (text.startsWith('<?', at)) {
			const end = after('?>', at + 2);
			if (end < 0) return 'unread';
			const target = wordAt(at + 2).toLowerCase();
			// A style sheet of XSL may hold a script.
			if (target.startsWith('xml-stylesheet')) return 'code';
			if (target === 'xml') {
				if (end - at > 256) return 'unread';
				// Only in the declaration itself: a file may well say `encoding="…"` of something else further on.
				const said = /encoding[ \t\r\n]*=[ \t\r\n]*["']([^"']*)/.exec(text.slice(at, end))?.[1];
				if (said && !/^(utf-8|us-ascii)$/i.test(said)) return 'unread';
			}
			at = end;
		} else if (text.startsWith('<!DOCTYPE', at)) {
			at += 9;
			for (let char = text[at]; char !== '>'; char = text[at]) {
				// Its own entities can hide anything, and its own attributes can be an event's.
				if (char === '[') return 'code';
				if (char === undefined || char === '<') return 'unread';
				at = char === '"' || char === "'" ? after(char, at + 1) : at + 1;
				if (at < 0) return 'unread';
			}
		} else if (text.startsWith('</', at)) {
			at = after('>', at + 2);
		} else {
			const name = wordAt(at + 1);
			if (!name || /^[!?]/.test(name)) return 'unread';
			code ||= ELEMENTS.has(local(name).toLowerCase());
			at = past(at + 1 + name.length);
			for (; text[at] !== '>'; at = past(at)) {
				if (text[at] === '/') {
					if (text[at + 1] !== '>') return 'unread';
					at++;
					break;
				}
				const attribute = wordAt(at);
				at = past(at + attribute.length);
				if (!attribute || text[at] !== '=') return 'unread';
				at = past(at + 1);
				const quote = text[at];
				const end = quote === '"' || quote === "'" ? text.indexOf(quote, at + 1) : -1;
				if (end < 0) return 'unread';
				const value = text.slice(at + 1, end);
				at = end + 1;
				if (UNKNOWN.test(value)) return 'unread';
				if (attribute === 'xmlns' || attribute.startsWith('xmlns:'))
					web ||= WEB.has(plain(value).trim());
				else if (/^on[a-z]/i.test(attribute)) code = true;
				else if (attribute === 'xml:base' || LINKS.has(local(attribute).toLowerCase()))
					code ||= badLink(value);
				// An animation can put a link in place later.
				else if (attribute.toLowerCase() === 'attributename')
					code ||= /^(on.*|href|src)$/i.test(local(plain(value).trim()).slice(0, 64));
			}
		}
		if (at < 0) return 'unread';
	}
	return web && code ? 'code' : undefined;
}
