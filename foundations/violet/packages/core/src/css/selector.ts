/**
 * Whether a string can stand alone as the selector of one CSS rule (#5556).
 *
 * The CSS export writes its `selector` option in front of a block as it is, so
 * a mistyped one would leave a stylesheet that does not parse. The check reads
 * the string as a Selectors 4 selector list and refuses what a browser would
 * drop for its syntax: unbalanced quotes and brackets, braces, `;`, empty list
 * items and stray combinators. It does not know which pseudo-classes exist, and
 * it only checks that the arguments of most of them, `:is()` included, balance.
 */

/** Deepest nesting of brackets the check reads */
export const MAX_SELECTOR_DEPTH = 32;

// Each pattern is sticky, matches one token and has no overlapping alternatives, so reading a
// selector never backtracks across tokens.
const ESCAPE = String.raw`\\(?:[0-9A-Fa-f]{1,6}(?:\r\n|[ \t\n\r\f])?|[^0-9A-Fa-f\n\r\f])`;
const NAME_START = String.raw`(?:[A-Za-z_\u{80}-\u{10ffff}]|${ESCAPE})`;
const NAME_CHAR = String.raw`(?:[A-Za-z0-9_\-\u{80}-\u{10ffff}]|${ESCAPE})`;
/** A CSS identifier; `-->` closes an HTML comment instead */
const IDENT = new RegExp(`(?!-->)(?:--|-?${NAME_START})${NAME_CHAR}*`, 'uy');
const SPACE = /[ \t\n\r\f]+/uy;
const COMMENT = /\/\*(?:[^*]|\*(?!\/))*\*\//uy;
const ATTRIBUTE_OPERATOR = /[~|^$*]?=/uy;
const COMBINATOR = /[>+~]/uy;

/** `even`, `odd`, or the start of An+B: `3`, `2n`, `-n` */
const NTH = /even|odd|[+-]?(?:\d+n?|n)/iuy;
const SIGN = /[+-]/uy;
const DIGITS = /\d+/uy;
const NTH_NAME = /^nth-(?:last-)?(?:child|of-type)$/;
/** Pseudo-elements that may be written with one colon */
const LEGACY_PSEUDO_ELEMENT = /^(?:before|after|first-line|first-letter)$/i;

/** Where a selector list sits, which decides what it may hold */
interface ListContext {
	depth: number;
	/** Inside `:has()`, where a selector may start with a combinator */
	relative?: boolean;
	/** Anywhere inside `:has()`, which cannot hold another */
	inHas?: boolean;
}

const CLOSER: Record<string, string> = { '(': ')', '[': ']' };

/** Carries a problem out of the reader; `checkCssSelector` returns its message */
class SelectorProblem extends Error {}

function fail(problem: string): never {
	throw new SelectorProblem(problem);
}

class SelectorReader {
	private at = 0;

	constructor(private readonly text: string) {}

	/** Reads the whole text as one selector list */
	readAll(): void {
		this.refuseCustomProperty();
		this.selectorList({ depth: 0 });
		if (this.at < this.text.length) this.unexpected();
	}

	private get next(): string {
		return this.text.charAt(this.at);
	}

	private take(pattern: RegExp): string | null {
		pattern.lastIndex = this.at;
		const match = pattern.exec(this.text);
		if (!match) return null;
		this.at = pattern.lastIndex;
		return match[0];
	}

	private takeChar(char: string): boolean {
		if (this.next !== char) return false;
		this.at += 1;
		return true;
	}

	/** A whole quoted string; an unescaped line break or the end of the text leaves it unclosed */
	private takeString(): boolean {
		const quote = this.next;
		if (quote !== '"' && quote !== "'") return false;
		for (let at = this.at + 1; at < this.text.length; at += 1) {
			const char = this.text.charAt(at);
			if (char === quote) {
				this.at = at + 1;
				return true;
			}
			if (char === '\\') at += this.text.startsWith('\r\n', at + 1) ? 2 : 1;
			else if (/[\n\r\f]/.test(char)) return false;
		}
		return false;
	}

	/** Skips whitespace and comments; true when there was whitespace, which can combine */
	private skip(): boolean {
		let space = false;
		for (;;) {
			if (this.take(SPACE)) space = true;
			else if (!this.take(COMMENT)) return space;
		}
	}

	private unexpected(): never {
		if (this.at >= this.text.length) fail('ends before it is complete');
		const char = String.fromCodePoint(this.text.codePointAt(this.at) ?? 0);
		if (char === '"' || char === "'") {
			fail(this.takeString() ? 'has a quoted string out of place' : 'has an unclosed quote');
		}
		if (this.text.startsWith('/*', this.at)) fail('has an unclosed comment');
		if (char === ')' || char === ']') fail(`has an unbalanced '${char}'`);
		fail(`has an unexpected ${JSON.stringify(char)}`);
	}

	/** A rule that starts `--name:` is read as a custom property and dropped */
	private refuseCustomProperty(): void {
		this.skip();
		const start = this.at;
		if (this.text.startsWith('--', start) && this.take(IDENT)) {
			this.skip();
			if (this.next === ':') fail("starts like a custom property ('--name:')");
		}
		this.at = start;
	}

	private selectorList(context: ListContext): void {
		do {
			this.complexSelector(context);
		} while (this.takeChar(','));
	}

	/** Compound selectors joined by combinators, up to the `,`, `)` or end that follows */
	private complexSelector(context: ListContext): void {
		this.skip();
		if (context.relative && this.take(COMBINATOR)) this.skip();
		for (;;) {
			const pseudoElement = this.compoundSelector(context);
			const space = this.skip();
			if (this.atSelectorEnd()) return;
			const combinator = this.take(COMBINATOR);
			if (!combinator && !space) this.unexpected();
			if (pseudoElement) fail('goes on after a pseudo-element, which must come last');
			this.skip();
		}
	}

	private atSelectorEnd(): boolean {
		return this.at >= this.text.length || this.next === ',' || this.next === ')';
	}

	/** Returns whether it ends in a pseudo-element, after which nothing can follow */
	private compoundSelector(context: ListContext): boolean {
		const start = this.at;
		this.typeSelector();
		let pseudoElement = false;
		for (;;) {
			// A comment, unlike whitespace, leaves the compound selector whole
			while (this.take(COMMENT));
			const char = this.next;
			if (this.takeChar(':')) {
				if (this.pseudo(context)) pseudoElement = true;
			} else if (!['.', '#', '[', '&'].includes(char)) {
				break;
			} else if (pseudoElement) {
				fail(`has '${char}' after a pseudo-element`);
			} else {
				this.at += 1;
				if (char === '[') this.attribute();
				else if (char !== '&' && !this.take(IDENT)) fail(`has no name after '${char}'`);
			}
		}
		if (this.at > start) return pseudoElement;
		if (this.atSelectorEnd()) fail('has an empty selector beside a comma, bracket or combinator');
		this.unexpected();
	}

	private typeSelector(): void {
		const name = this.take(IDENT) ?? (this.takeChar('*') ? '*' : null);
		if (this.next !== '|') return;
		this.namespaceBar(name);
		if (!this.take(IDENT) && !this.takeChar('*')) this.unexpected();
	}

	/** Reads `|`: `*|` and a bare `|` need no declaration, any other prefix does */
	private namespaceBar(prefix: string | null): void {
		if (prefix !== null && prefix !== '*') {
			fail(`uses the namespace '${prefix}', which the export does not declare`);
		}
		this.at += 1;
	}

	/** The rest of `[name]` or `[name="value" i]`, after its `[` */
	private attribute(): void {
		this.skip();
		const name = this.take(IDENT) ?? (this.takeChar('*') ? '*' : null);
		if (this.next === '|' && this.text.charAt(this.at + 1) !== '=') {
			this.namespaceBar(name);
			if (!this.take(IDENT)) this.unexpected();
		} else if (name === null || name === '*') {
			fail('has an attribute selector without a name');
		}
		this.skip();
		if (this.take(ATTRIBUTE_OPERATOR)) {
			this.skip();
			if (!this.take(IDENT) && !this.takeString()) {
				if (this.next === '"' || this.next === "'") this.unexpected();
				fail('has an attribute value that is neither a name nor quoted');
			}
			this.skip();
			const flag = this.take(IDENT);
			if (flag !== null && !/^[is]$/i.test(flag)) {
				fail(`has '${flag}' after an attribute value; only i or s can follow it`);
			}
			this.skip();
		}
		if (!this.takeChar(']')) this.unexpected();
	}

	/** The rest of a pseudo-class or pseudo-element, after its colons */
	private pseudo({ depth, inHas }: ListContext): boolean {
		const doubled = this.takeChar(':');
		const name = this.take(IDENT);
		if (name === null) fail("has no name after ':'");
		const element = doubled || LEGACY_PSEUDO_ELEMENT.test(name);
		if (element && depth > 0) fail(`has a pseudo-element, '${name}', inside a pseudo-class`);
		if (!this.takeChar('(')) return element;
		this.checkFunction(name, depth + 1);
		const kind = name.toLowerCase();
		if (kind === 'has' && inHas) fail("has ':has()' inside another");
		if (kind === 'has') this.selectorList({ depth: depth + 1, relative: true, inHas: true });
		else if (kind === 'not') this.selectorList({ depth: depth + 1, inHas });
		else if (NTH_NAME.test(kind)) this.nthArguments(kind, { depth: depth + 1, inHas });
		else this.balancedArguments(depth + 1, kind === 'is' || kind === 'where');
		if (!this.takeChar(')')) this.unexpected();
		return element;
	}

	/** `2n + 1`, `even` or `3`, and for the child forms an optional `of` and selector list */
	private nthArguments(kind: string, context: ListContext): void {
		this.skip();
		const position = this.take(NTH);
		if (position === null) fail(`has no position such as 2n + 1 in ':${kind}()'`);
		let space = this.skip();
		if (/^[^e]*n$/i.test(position) && this.take(SIGN)) {
			this.skip();
			if (!this.take(DIGITS)) this.unexpected();
			space = this.skip();
		}
		if (!space || !kind.endsWith('child')) return;
		const word = this.take(IDENT);
		if (word?.toLowerCase() === 'of') this.selectorList(context);
		else if (word !== null) fail(`has '${word}' where ':${kind}()' takes 'of' and a selector list`);
	}

	/** An unquoted `url(` has its own reading of quotes and brackets, and no selector takes one */
	private checkFunction(name: string, depth: number): void {
		if (name.toLowerCase() === 'url' || name.includes('\\')) {
			fail(`calls '${name}()', which no selector takes`);
		}
		this.checkDepth(depth);
	}

	private checkDepth(depth: number): void {
		if (depth > MAX_SELECTOR_DEPTH) {
			fail(`has brackets nested more than ${MAX_SELECTOR_DEPTH} deep`);
		}
	}

	/** Any arguments that stay inside their brackets, up to the closing `)` */
	private balancedArguments(depth: number, mayBeEmpty: boolean): void {
		const closers: string[] = [];
		this.skip();
		if (this.next === ')' && !mayBeEmpty) fail('has a pseudo-class without its arguments');
		while (closers.length > 0 || this.next !== ')') {
			const char = this.next;
			const name = this.take(IDENT);
			if (name !== null) {
				if (this.next === '(') this.checkFunction(name, depth + closers.length + 1);
			} else if (Object.hasOwn(CLOSER, char)) {
				closers.push(CLOSER[char] as string);
				this.checkDepth(depth + closers.length);
				this.at += 1;
			} else if (char !== '' && char === closers.at(-1)) {
				closers.pop();
				this.at += 1;
			} else if (!this.takeString()) {
				if (char === '' || /[)\]{};"'\\]/.test(char) || this.text.startsWith('/*', this.at)) {
					this.unexpected();
				}
				this.at += 1;
			}
			this.skip();
		}
	}
}

/** A selector that cannot stand in front of a CSS block; the CSS export throws it */
export class UnsafeCssSelectorError extends Error {
	readonly suggestion =
		"Pass one CSS selector list without a block, such as ':root', '.dark' or '[data-theme=\"dark\"], .dark', or leave selector out to use ':root'";

	constructor(problem: string) {
		super(`selector ${problem}`);
		this.name = 'UnsafeCssSelectorError';
	}
}

/**
 * Why `selector` cannot stand alone as one CSS selector list, as a phrase that
 * follows "the selector" (for example "has an unclosed quote"), or null when it can.
 */
export function checkCssSelector(selector: string): string | null {
	if (selector.trim() === '') return 'is empty';
	// Even quoted, it would close a <style> element the export is written into
	if (selector.includes('</')) return "holds '</'; write '\\3c /' inside quotes instead";
	try {
		new SelectorReader(selector).readAll();
		return null;
	} catch (error) {
		if (error instanceof SelectorProblem) return error.message;
		throw error;
	}
}
