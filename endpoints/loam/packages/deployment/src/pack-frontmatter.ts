/**
 * @fileoverview Safe, strict YAML frontmatter parser for agent pack Markdown files (`SKILL.md`,
 * `commands/<id>.md`, `agents/<id>.md`). Zero external YAML dependency; refuses anchors (`&`),
 * aliases (`*`), merge keys (`<<`), prototype-polluting keys, custom tags (`!`), and excessive
 * nesting depth fail-closed without throwing.
 */

export type FrontmatterResult =
	| { ok: true; data: Record<string, unknown>; body: string }
	| { ok: false; message: string };

const MAX_FRONTMATTER_DEPTH = 16;
/** The header of a block of text: `|` or `>`, and `-` for no line break at its end. */
const TEXT_BLOCK = /^[|>]-?$/;
const FORBIDDEN_KEYS = new Set(['<<', '__proto__', 'constructor', 'prototype']);

/** Recursively validate a JSON-parsed value for forbidden keys and maximum nesting depth. */
function validateJsonValue(
	value: unknown,
	depth: number
): { ok: true; value: unknown } | { ok: false; message: string } {
	if (depth > MAX_FRONTMATTER_DEPTH) {
		return {
			ok: false,
			message: `Frontmatter nesting exceeds maximum depth of ${MAX_FRONTMATTER_DEPTH}.`,
		};
	}
	if (Array.isArray(value)) {
		const out: unknown[] = [];
		for (const item of value) {
			const checked = validateJsonValue(item, depth + 1);
			if (!checked.ok) return checked;
			out.push(checked.value);
		}
		return { ok: true, value: out };
	}
	if (typeof value === 'object' && value !== null) {
		const obj: Record<string, unknown> = Object.create(null);
		for (const key of Object.keys(value)) {
			if (FORBIDDEN_KEYS.has(key)) {
				return { ok: false, message: `Forbidden frontmatter key \`${key}\`.` };
			}
			const checked = validateJsonValue((value as Record<string, unknown>)[key], depth + 1);
			if (!checked.ok) return checked;
			obj[key] = checked.value;
		}
		return { ok: true, value: { ...obj } };
	}
	return { ok: true, value };
}

/** The index just past the quoted text that opens at `start`, or -1 when it never closes. */
function quotedEnd(text: string, start: number): number {
	const quote = text[start];
	for (let i = start + 1; i < text.length; i++) {
		if (quote === '"' && text[i] === '\\') i++;
		else if (text[i] === quote) {
			if (quote === '"' || text[i + 1] !== quote) return i + 1;
			i++;
		}
	}
	return -1;
}

/**
 * The indexes in inline `[...]` or `{...}` text that are outside its quoted elements. A quote opens
 * an element only at its start, so the apostrophes in `[don't, x:'y]` are text.
 */
function* unquotedIndexes(text: string): Generator<number> {
	let atStart = true;
	for (let i = 0; i < text.length; i++) {
		const char = text[i] as string;
		if (atStart && (char === '"' || char === "'")) {
			const end = quotedEnd(text, i);
			if (end > 0) {
				i = end - 1;
				atStart = false;
				continue;
			}
		}
		yield i;
		if (char === ':') atStart = text[i + 1] === ' ' || text[i - 1] === '"';
		else if (char !== ' ') atStart = '[{,'.includes(char);
	}
}

/** The index just past a value's closing quote or bracket, or -1 when it has none. */
function closedValueEnd(text: string): number {
	if (text.startsWith('"') || text.startsWith("'")) return quotedEnd(text, 0);
	if (!text.startsWith('[') && !text.startsWith('{')) return -1;
	let open = 0;
	for (const i of unquotedIndexes(text)) {
		const char = text[i];
		if (char === '[' || char === '{') open++;
		else if ((char === ']' || char === '}') && --open === 0) return i + 1;
	}
	return -1;
}

/**
 * Take the comment off a trimmed value. A `#` starts one only at the start or after a space (tabs
 * are spaces by now), and not inside quotes. Inside brackets it stays text, though YAML refuses it.
 * A quote or bracket that never closes is left whole, since where its text ends is unknown.
 */
function withoutComment(text: string): { ok: true; text: string } | { ok: false; message: string } {
	if (text.startsWith('#')) return { ok: true, text: '' };
	const end = closedValueEnd(text);
	if (end > 0) {
		const after = text.slice(end);
		if (after !== '' && !/^ +#/.test(after)) {
			return {
				ok: false,
				message: `Only a comment, after a space, may follow a quoted or inline value: ${text.slice(0, 40)}.`,
			};
		}
		return { ok: true, text: text.slice(0, end) };
	}
	if (/^["'[{]/.test(text)) return { ok: true, text };
	const comment = text.indexOf(' #');
	return { ok: true, text: comment < 0 ? text : text.slice(0, comment).trimEnd() };
}

/** Split the inside of an inline array at the commas outside its quoted elements. */
function splitElements(inner: string): string[] {
	const parts: string[] = [];
	let start = 0;
	for (const i of unquotedIndexes(inner)) {
		if (inner[i] !== ',') continue;
		parts.push(inner.slice(start, i));
		start = i + 1;
	}
	parts.push(inner.slice(start));
	return parts;
}

/** Parse a scalar YAML value (string, boolean, number, inline JSON array/object). */
function parseScalar(
	raw: string,
	depth: number
): { ok: true; value: unknown } | { ok: false; message: string } {
	if (depth > MAX_FRONTMATTER_DEPTH) {
		return {
			ok: false,
			message: `Frontmatter nesting exceeds maximum depth of ${MAX_FRONTMATTER_DEPTH}.`,
		};
	}
	const trimmed = raw.trim();
	if (trimmed === '') return { ok: true, value: '' };
	if (trimmed.startsWith('&') || trimmed.startsWith('*') || trimmed.startsWith('!')) {
		return { ok: false, message: 'YAML anchors, aliases and tags are not allowed in frontmatter.' };
	}
	if (trimmed === 'true') return { ok: true, value: true };
	if (trimmed === 'false') return { ok: true, value: false };
	if (trimmed === 'null' || trimmed === '~') return { ok: true, value: null };
	if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
		const num = Number(trimmed);
		if (Number.isFinite(num)) return { ok: true, value: num };
	}
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
		(trimmed.startsWith('[') && trimmed.endsWith(']')) ||
		(trimmed.startsWith('{') && trimmed.endsWith('}'))
	) {
		let parsedJson: unknown;
		let didParse = false;
		try {
			parsedJson = JSON.parse(trimmed);
			didParse = true;
		} catch (cause) {
			if (cause instanceof RangeError) {
				return {
					ok: false,
					message: `Frontmatter nesting exceeds maximum depth of ${MAX_FRONTMATTER_DEPTH}.`,
				};
			}
			// Fall through to simple inline string array `[a, b]` when elements are unquoted words.
			if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
				const inner = trimmed.slice(1, -1).trim();
				if (inner === '') return { ok: true, value: [] };
				const parts = splitElements(inner);
				const out: unknown[] = [];
				for (const part of parts) {
					const parsed = parseScalar(part, depth + 1);
					if (!parsed.ok) return parsed;
					out.push(parsed.value);
				}
				return { ok: true, value: out };
			}
			return { ok: false, message: `Invalid quoted or inline value: ${trimmed.slice(0, 40)}.` };
		}
		if (didParse) {
			return validateJsonValue(parsedJson, depth);
		}
	}
	if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
		return { ok: true, value: trimmed.slice(1, -1).replaceAll("''", "'") };
	}
	return { ok: true, value: trimmed };
}

interface Line {
	indent: number;
	text: string;
	lineNo: number;
	/** A line that starts with `#`: skipped as a comment, but text inside a `|` or `>` block. */
	comment?: { indent: number; text: string };
}

function parseBlock(
	lines: readonly Line[],
	start: number,
	minIndent: number,
	depth: number
): { ok: true; value: unknown; next: number } | { ok: false; message: string } {
	if (depth > MAX_FRONTMATTER_DEPTH) {
		return {
			ok: false,
			message: `Frontmatter nesting exceeds maximum depth of ${MAX_FRONTMATTER_DEPTH}.`,
		};
	}
	let idx = start;
	while (idx < lines.length && (lines[idx] as Line).text === '') idx++;
	if (idx >= lines.length) return { ok: true, value: {}, next: idx };
	const first = lines[idx] as Line;
	if (first.indent < minIndent) return { ok: true, value: {}, next: idx };

	// Sequence block (`- ...`)
	if (first.text === '-' || first.text.startsWith('- ')) {
		const list: unknown[] = [];
		const seqIndent = first.indent;
		while (idx < lines.length) {
			const line = lines[idx] as Line;
			if (line.text === '') {
				idx++;
				continue;
			}
			if (line.indent < seqIndent) break;
			if (line.indent !== seqIndent || !(line.text === '-' || line.text.startsWith('- '))) {
				return { ok: false, message: `Unexpected indentation at frontmatter line ${line.lineNo}.` };
			}
			const after = line.text.slice(1).trim();
			idx++;
			if (after === '' || after.startsWith('#')) {
				const nested = parseBlock(lines, idx, seqIndent + 1, depth + 1);
				if (!nested.ok) return nested;
				list.push(nested.value);
				idx = nested.next;
				continue;
			}
			const colon = findKeyColon(after);
			if (colon > 0) {
				// Inline map item starting on `- key: value`
				const key = after.slice(0, colon).trim();
				const value = withoutComment(after.slice(colon + 1).trim());
				if (!value.ok) return value;
				const rest = value.text;
				if (FORBIDDEN_KEYS.has(key)) {
					return { ok: false, message: `Forbidden frontmatter key \`${key}\`.` };
				}
				const obj: Record<string, unknown> = Object.create(null);
				if (rest === '') {
					const nested = parseBlock(lines, idx, seqIndent + 2, depth + 1);
					if (!nested.ok) return nested;
					obj[key] = nested.value;
					idx = nested.next;
				} else if (TEXT_BLOCK.test(rest)) {
					// The key's own column, past the `-` and its spaces, as the next property's would be.
					const keyIndent = seqIndent + line.text.length - after.length;
					const block = readTextBlock(lines, idx, rest, keyIndent);
					obj[key] = block.text;
					idx = block.next;
				} else {
					const scalar = parseScalar(rest, depth + 1);
					if (!scalar.ok) return scalar;
					obj[key] = scalar.value;
				}
				// Read remaining properties of this list item's map at indent > seqIndent
				while (idx < lines.length && (lines[idx] as Line).text === '') idx++;
				if (idx < lines.length && (lines[idx] as Line).indent > seqIndent) {
					const mapIndent = (lines[idx] as Line).indent;
					const more = parseMap(lines, idx, mapIndent, obj, depth + 1);
					if (!more.ok) return more;
					idx = more.next;
				}
				list.push({ ...obj });
				continue;
			}
			const item = withoutComment(after);
			if (!item.ok) return item;
			const scalar = parseScalar(item.text, depth + 1);
			if (!scalar.ok) return scalar;
			list.push(scalar.value);
		}
		return { ok: true, value: list, next: idx };
	}

	// Map block (`key: value`)
	const out: Record<string, unknown> = Object.create(null);
	const parsed = parseMap(lines, idx, first.indent, out, depth);
	if (!parsed.ok) return parsed;
	return { ok: true, value: { ...out }, next: parsed.next };
}

function findKeyColon(text: string): number {
	if (text.startsWith('"') || text.startsWith("'")) return -1;
	const idx = text.indexOf(':');
	if (idx <= 0) return -1;
	const after = text[idx + 1];
	if (after !== undefined && after !== ' ' && after !== '\t') return -1;
	const key = text.slice(0, idx).trim();
	return /^[A-Za-z_][A-Za-z0-9_-]*$/.test(key) ? idx : -1;
}

/** Read the text of a `|` or `>` block whose key is at `keyIndent`: every line indented deeper. */
function readTextBlock(
	lines: readonly Line[],
	start: number,
	style: string,
	keyIndent: number
): { text: string; next: number } {
	const blockLines: string[] = [];
	let blockIndent = -1;
	let idx = start;
	while (idx < lines.length) {
		let sub = lines[idx] as Line;
		if (sub.comment) {
			// Indented like the block's text, it is text; indented less, it ends the block.
			if (sub.comment.indent < Math.max(blockIndent, keyIndent + 1)) break;
			sub = { ...sub, ...sub.comment };
		}
		if (sub.text === '') {
			blockLines.push('');
			idx++;
			continue;
		}
		if (sub.indent <= keyIndent) break;
		if (blockIndent < 0) blockIndent = sub.indent;
		blockLines.push(' '.repeat(Math.max(0, sub.indent - blockIndent)) + sub.text);
		idx++;
	}
	return { text: blockLines.join(style.startsWith('>') ? ' ' : '\n').trim(), next: idx };
}

function parseMap(
	lines: readonly Line[],
	start: number,
	mapIndent: number,
	target: Record<string, unknown>,
	depth: number
): { ok: true; next: number } | { ok: false; message: string } {
	if (depth > MAX_FRONTMATTER_DEPTH) {
		return {
			ok: false,
			message: `Frontmatter nesting exceeds maximum depth of ${MAX_FRONTMATTER_DEPTH}.`,
		};
	}
	let idx = start;
	while (idx < lines.length) {
		const line = lines[idx] as Line;
		if (line.text === '') {
			idx++;
			continue;
		}
		if (line.indent < mapIndent) break;
		if (line.indent > mapIndent) {
			return { ok: false, message: `Unexpected indentation at frontmatter line ${line.lineNo}.` };
		}
		const colon = findKeyColon(line.text);
		if (colon <= 0) {
			return { ok: false, message: `Invalid frontmatter syntax at line ${line.lineNo}.` };
		}
		const key = line.text.slice(0, colon).trim();
		if (FORBIDDEN_KEYS.has(key)) {
			return { ok: false, message: `Forbidden frontmatter key \`${key}\`.` };
		}
		if (Object.hasOwn(target, key)) {
			return { ok: false, message: `Duplicate frontmatter key \`${key}\`.` };
		}
		const value = withoutComment(line.text.slice(colon + 1).trim());
		if (!value.ok) return value;
		const rest = value.text;
		idx++;
		if (TEXT_BLOCK.test(rest)) {
			const block = readTextBlock(lines, idx, rest, mapIndent);
			target[key] = block.text;
			idx = block.next;
			continue;
		}
		if (rest === '') {
			const nested = parseBlock(lines, idx, mapIndent + 1, depth + 1);
			if (!nested.ok) return nested;
			target[key] = nested.value;
			idx = nested.next;
			continue;
		}
		const scalar = parseScalar(rest, depth + 1);
		if (!scalar.ok) return scalar;
		target[key] = scalar.value;
	}
	return { ok: true, next: idx };
}

/** Split and parse YAML frontmatter (`--- ... ---`) from a Markdown file. */
export function parseMarkdownFrontmatter(text: string): FrontmatterResult {
	const normalized = text.replace(/\r\n/g, '\n');
	if (!normalized.startsWith('---\n')) {
		return { ok: false, message: 'Missing YAML frontmatter opening `---` delimiter.' };
	}
	const endIdx = normalized.indexOf('\n---', 4);
	if (endIdx < 0) {
		return { ok: false, message: 'Missing YAML frontmatter closing `---` delimiter.' };
	}
	const afterClose = normalized.slice(endIdx + 4);
	if (afterClose.length > 0 && !afterClose.startsWith('\n')) {
		return { ok: false, message: 'Frontmatter closing `---` must stand alone on its line.' };
	}
	const rawHeader = normalized.slice(4, endIdx);
	const body = afterClose.startsWith('\n') ? afterClose.slice(1).trim() : '';
	const lines: Line[] = [];
	const rawLines = rawHeader.split('\n');
	for (let i = 0; i < rawLines.length; i++) {
		const raw = rawLines[i] as string;
		const stripped = raw.replace(/\t/g, '  ');
		const trimmed = stripped.trim();
		const indent = stripped.length - stripped.trimStart().length;
		if (trimmed === '' || trimmed.startsWith('#')) {
			const comment = trimmed === '' ? undefined : { indent, text: trimmed };
			lines.push({ indent: 0, text: '', lineNo: i + 2, comment });
			continue;
		}
		lines.push({ indent, text: trimmed, lineNo: i + 2 });
	}
	const parsed = parseBlock(lines, 0, 0, 0);
	if (!parsed.ok) return parsed;
	if (typeof parsed.value !== 'object' || parsed.value === null || Array.isArray(parsed.value)) {
		return { ok: false, message: 'Frontmatter must be a key/value mapping.' };
	}
	return { ok: true, data: parsed.value as Record<string, unknown>, body };
}
