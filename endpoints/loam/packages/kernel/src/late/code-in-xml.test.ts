/**
 * #6471 (phase 5 specification, 9.3's amendment): whether an SVG or XML file that an app's page asks Loam to save holds what
 * a browser would run once the person opens it.
 */

import { describe, expect, it } from 'vitest';
import { codeInXml } from './code-in-xml.js';

const SVG = 'http://www.w3.org/2000/svg';
const HTML = 'http://www.w3.org/1999/xhtml';
const MATH = 'http://www.w3.org/1998/Math/MathML';
/** The document type with which every browser knows a page's names of characters. */
const XHTML =
	'<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd">';
const svg = (inside: string, attributes = '') =>
	`<svg xmlns="${SVG}" ${attributes}>${inside}</svg>`;
const link = (value: string) => svg(`<a href="${value}"/>`);

/** As a drawing, and as other XML: what names one of the web's namespaces is the same in either. */
const both = (text: string) => [codeInXml(text, true), codeInXml(text, false)];

describe('#6471: code in an SVG or XML file', () => {
	it.each([
		['shapes and links in the file', svg('<path d="M0 0"/><use href="#a"/><use xlink:href="#a"/>')],
		['a picture made of dots', svg('<image href="data:image/png;base64,AAAA"/>')],
		['a page on the web', link('https://example.com/a?b=1&amp;c=2')],
		['an address to write to', link('mailto:hello@example.com')],
		['a file beside it', link('../my pictures/größe 漢字 (1).png?x=y:z')],
		['a link that is no scheme', link('a b:c')],
		['words about an event', svg('<text>on = 1, onload="x" and href="javascript:1"</text>')],
		['a link that shows a number', link('&amp;#x6a;avascript:alert(1)')],
		['a file whose name has a & in it', link('java&amp;script:1')],
		['a value with each name of XML’s own', svg('<path id="&amp;&lt;&gt;&quot;&apos;&#38;"/>')],
		['a name in the text, which is only drawn', svg('<text>a&nbsp;b</text>')],
		['a > in a value', svg('<path d="M0 0" id="a>b"/>')],
		['a value that shows a tag', svg('<path id="&lt;script>"/>')],
		['a style and its data', svg('<style><![CDATA[.a{fill:url(#b)}/*<script>*/]]></style>')],
		['a comment that names a script', svg('<!-- made with <script> and ENTITY -->')],
		['a movement', svg('<animate attributeName="x" from="0" to="8"/>')],
		['a processing instruction', svg('<?editor keep="yes"?>')],
		[
			'the usual start',
			`<?xml version="1.0" encoding="UTF-8" standalone='no'?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">${svg('')}`,
		],
		[
			'a word like encoding after the start',
			`<?xml version="1.0"?>\n${svg('<path id="a" encoding="latin1"/>')}`,
		],
		['a feed with a page’s own words', `<feed><p xmlns="${HTML}"><a href="/b">b</a></p></feed>`],
	])('finds none in %s', (_, text) => {
		expect(both(text)).toEqual([undefined, undefined]);
	});

	it('leaves data whose own words are those of a page, and looks at a drawing whatever it says of itself', () => {
		for (const text of [
			'<gpx xmlns="http://www.topografix.com/GPX/1/1"><form>a</form><object onload="b" href="x:c"/></gpx>',
			'<data><script>only a word here</script></data>',
		])
			expect(both(text), text).toEqual(['code', undefined]);
	});

	it.each([
		['a script', svg('<script>1</script>')],
		['a script on two lines', svg('<script\n>1</script>')],
		['an empty script', svg('<script/>')],
		['a script after a > in a value', svg('<g id=">"><script/></g>')],
		['a script by a prefix', svg('<x:script>1</x:script>', `xmlns:x="${SVG}"`)],
		['a script by a prefix of any letter', svg('<é:script/>', `xmlns:é='${SVG}'`)],
		['an event', svg('', 'onload="1"')],
		['an event with no space before it', svg('<g id="a"onclick="1"/>')],
		['an event on two lines', svg('', 'onload\n = "1"')],
		['a page inside', svg('<foreignObject><p/></foreignObject>')],
		['a frame', svg('<h:iframe src="https://example.com"/>', `xmlns:h="${HTML}"`)],
		['a link that is code', link('javascript:alert(1)')],
		['a link with a line break', svg('<a xlink:href=" java\nscript:alert(1)"/>')],
		['a link in numbers', link('&#106;avascript:alert(1)')],
		['a link in other numbers', link('&#x6A;ava&#9;script&#58;alert(1)')],
		['a link after what is not seen', link('&#1; javascript:alert(1)')],
		['a link that is a page', link('data:text/html,x')],
		['a drawing inside a drawing', svg('<image href="data:image/svg+xml;base64,PHN2Zy8+"/>')],
		['a link to a program of the computer', link('ms-settings:about')],
		['a link to a file by its place', link('file:///etc/hosts')],
		['a link to another computer', link('\\\\example.com\\share')],
		['a link to another computer, by /', link('//example.com/share')],
		['a place all links start from', svg('', 'xml:base="javascript:1"')],
		['a link put in later', svg('<a><animate attributeName="href" values="javascript:1"/></a>')],
		['a link put in by a prefix', svg('<set attributeName=" xlink:href " to="javascript:1"/>')],
		['a link put in, in numbers', svg('<set attributeName="&#104;ref" to="javascript:1"/>')],
		['a link put in, by a name of XML’s own', svg('<set attributeName="x&apos;:href"/>')],
		['entities', `<!DOCTYPE svg [<!ENTITY a "x">]>${svg('&a;')}`],
		['attributes of its own', `<!DOCTYPE svg [<!ATTLIST svg onload CDATA "1">]>${svg('')}`],
		['a style sheet that may hold a script', `<?xml-stylesheet href="a.xsl"?>${svg('')}`],
		['a page', `<html xmlns="${HTML}"><script>1</script></html>`],
		['a page inside data', `<gpx><p xmlns="${HTML}" onclick="1"/></gpx>`],
		['a namespace in numbers', '<x xmlns="http://www.w3.org/&#50;000/svg"><script/></x>'],
		// It ran by itself in Chromium, Firefox and WebKit.
		[
			'MathML with an event',
			`<math xmlns="${MATH}" oncontentvisibilityautostatechange="1" style="display:block;content-visibility:auto"/>`,
		],
		['MathML with a link', `<math xmlns="${MATH}"><mtext href="javascript:1">a</mtext></math>`],
	])('finds %s, in an .svg and in an .xml', (_, text) => {
		expect(both(text)).toEqual(['code', 'code']);
	});

	it.each([
		['no end of a tag', '<svg'],
		['a value with no quotes', '<svg id=a>'],
		['a value with no end', '<svg id="a>'],
		['an attribute with no value', '<svg hidden>'],
		['a tag with no name', '< svg>'],
		['a comment with no end', '<!-- <script/>'],
		// A page's reader ends these sooner than an XML reader does.
		['a comment that ends at once', '<!--><script/>-->'],
		['a comment that ends nearly at once', '<!---><script/>-->'],
		['a comment with two dashes in it', '<!-- --!><script/> -->'],
		['data with no end', '<svg><![CDATA[a</svg>'],
		['an instruction with no end', '<?a <svg/>'],
		['a document type with no end', '<!DOCTYPE svg'],
		['a document type whose quotes have none', '<!DOCTYPE svg "a><svg/>'],
		['another kind of declaration', '<!ELEMENT a>'],
		['another way of writing', '<?xml version="1.0" encoding="utf-7"?><svg/>'],
		// With the document type of XHTML or MathML a browser knows these. Both kinds ran in Chromium, Firefox and WebKit.
		['a namespace with a name in it', `${XHTML}<x xmlns="http&colon;//www.w3.org/1999/xhtml"/>`],
		['a link with a name in it', `${XHTML}${link('javascript&colon;alert(1)')}`],
		['a link by a prefix with a name in it', svg('<a xlink:href="javascript&Tab;:alert(1)"/>')],
		['an animation with a name in it', svg('<set attributeName="xlink&colon;href"/>')],
		['any other value with a name in it', svg('<path id="a&nbsp;b"/>')],
		['a name in other letters', svg('<path id="&AMP;"/>')],
		['a & that begins nothing', link('/a?b=1&c=2')],
		['a number that is none', link('&#x;')],
		['a number with no end', link('&#106 avascript:alert(1)')],
		['another way of writing, last of all', '<?xml version="1.0"\nencoding = "latin1"?><svg/>'],
		['a character that is none', '<svg>\0</svg>'],
	])('says that it can’t read %s', (_, text) => {
		expect(both(text)).toEqual(['unread', 'unread']);
	});

	it('takes a time that grows only with the size', () => {
		// A tenth of the largest file it looks through: enough to tell, and quick enough for a busy machine.
		const MOST = 1_000_000;
		const full = (start: string, again: string, end = '') =>
			start + again.repeat(Math.floor((MOST - start.length - end.length) / again.length)) + end;
		const open = `<svg xmlns="${SVG}"`;
		const slow: string[] = [];
		for (const [name, text] of Object.entries({
			// The first review's: 200 KB of it stopped the shell for five seconds.
			xmlns: full('', 'xmlns'),
			xmlnsInTag: full('<a ', 'xmlns'),
			xmlnsColon: full('<a ', ' xmlns:'),
			xmlnsMany: full('<a', ' xmlns:a="b"', '/>'),
			spaces: full('', ' '),
			spacesInTag: full(open, ' '),
			spacesBeforeEquals: full(`${open} id`, ' '),
			spacesInValue: full(`${open} href="`, ' ', '"/>'),
			quotes: full(open, '"'),
			quotesInDoctype: full('<!DOCTYPE a ', '"'),
			single: full(`${open} a='`, "'"),
			less: full('', '<'),
			lessInTag: full(open, '<'),
			tags: full(`${open}>`, '<a/>', '</svg>'),
			ends: full(open, '></a>'),
			slashes: full(open, '/'),
			colons: full('<', ':'),
			on: full(open, ' on'),
			onOne: full(`${open} `, 'on'),
			events: full(open, ' on="1"', '/>'),
			href: full(open, ' href'),
			hrefs: full(open, ' href="a:b"', '/>'),
			hrefSpaces: full(open, ' href=" "', '/>'),
			scheme: full(`${open} href="`, 'a', '"/>'),
			tabs: full(`${open} href="`, '&#9;', '"/>'),
			numbers: full(`${open} href="&#`, '1', '"/>'),
			hashes: full(`${open} href="`, '&#', '"/>'),
			names: full(`${open} href="`, '&amp;', '"/>'),
			namesLast: full(`${open} href="`, '&amp;', '&a"/>'),
			numberLong: full(`${open} href="&#x`, 'a', ';"/>'),
			attributeName: full(open, ' attributeName'),
			attributeNames: full(open, ' attributeName="x"', '/>'),
			attributeValue: full(`${open} attributeName="`, 'x:', '"/>'),
			comments: full(open, '><!---->'),
			dashes: full(`${open}><!--`, '-'),
			data: full(`${open}>`, '<![CDATA['),
			instructions: full(open, '><??'),
			encoding: full('<?xml ', 'encoding', '?>'),
			doctype: full('<!DOCTYPE', ' a'),
			ands: full(`${open} href="`, '&', '"/>'),
		})) {
			expect(text.length, name).toBeGreaterThan(MOST - 20);
			const start = performance.now();
			codeInXml(text, true);
			codeInXml(text, false);
			const took = performance.now() - start;
			// Twice through takes a fraction of a second. Time that grew with the square of the size would be minutes.
			if (took > 4_000) slow.push(`${name}: ${Math.round(took)} ms`);
		}
		expect(slow).toEqual([]);
	}, 60_000);
});
