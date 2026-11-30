/**
 * @fileoverview Static linear-time backtracking-safety check for JSON Schema `pattern` and
 * `patternProperties` regular expressions (#713).
 *
 * Refuses patterns that can trigger exponential or super-linear (including quadratic) backtracking
 * in JavaScript's NFA `RegExp` engine on the main thread:
 * - overlong patterns (`> 512` chars) or deeply nested groups (`> 16` levels);
 * - backreferences (`\1`–`\9`, `\k<name>`), lookarounds (`(?=`, `(?!`, `(?<=`, `(?<!`), and
 *   inline multiline modifiers (`m`, which allow `^` to match after every newline);
 * - star height > 1 / quantified ambiguity: repeating (`max > 1`) a group that contains any
 *   variable-length quantifier (`*`, `+`, `?`, `{m,}`, `{m,n}` with `m !== n`), alternation `|`,
 *   or zero-width match;
 * - bounded quantifier counts above `256` and expanded finite match widths above `512`;
 * - super-linear or high-constant-factor search cost:
 *   - on a start-anchored branch (`^` with no preceding consuming atom and no `m` flag): at most
 *     `1` unbounded quantifier (`*`, `+`, `{m,}`) with bounded branching `product <= 64` and
 *     compositional per-attempt `work <= 96`, or `0` unbounded quantifiers with `product <= 10_000`
 *     and `work <= 10_000`;
 *   - on an unanchored branch: `0` unbounded quantifiers, `product <= 64`, and `work <= 96`;
 *   - across top-level `|` disjunctions: the cumulative `product` and `work` of all full-string
 *     scanning branches (`!anchoredStart || unbounded > 0`) stay within `product <= 64` and
 *     `work <= 96`.
 */

export const PATTERN_MAX_LENGTH = 512;
const PATTERN_MAX_WIDTH = 512;
const GROUP_MAX_DEPTH = 16;
const QUANTIFIER_MAX = 256;
const MAX_ANCHORED_BOUNDED_PRODUCT = 10_000;
const MAX_ANCHORED_BOUNDED_WORK = 10_000;
const MAX_LINEAR_PRODUCT = 64;
const MAX_LINEAR_WORK = 96;

interface NodeStats {
	/** Can match multiple lengths or paths (quantifier with `min !== max` or alternation). */
	variable: boolean;
	/** Can match the empty string (e.g. `()`, `^`, `$`, `\b`, `a*`, `a?`). */
	canMatchEmpty: boolean;
	/** Can consume at least one character (false only for zero-width assertions, `{0}`, empty groups). */
	canConsume: boolean;
	/** Number of unbounded quantifiers (`*`, `+`, `{m,}`) on the worst path through this node. */
	unbounded: number;
	/** Upper bound on bounded branching/split factor across this node. */
	product: number;
	/** Upper bound on compositional per-attempt NFA steps across all backtrack paths in this node. */
	work: number;
	/** Upper bound on expanded finite match width (guards nested/chained `{n}` blowups). */
	maxWidth: number;
	/** Whether every match of this node is anchored to the start of the string (`^`). */
	anchoredStart: boolean;
}

interface Quantifier {
	min: number;
	max: number;
}

/**
 * Whether `pattern` is guaranteed linear-time / bounded-work under JavaScript's `u`-flag `RegExp`
 * engine. Assumes valid JS `u`-flag regex syntax (and returns `false` for malformed groups,
 * classes, or escapes).
 */
export function isLinearSafePattern(pattern: string): boolean {
	if (pattern.length > PATTERN_MAX_LENGTH) return false;
	let pos = 0;
	const len = pattern.length;

	const skipEscape = (): boolean => {
		// Called with pattern[pos] === '\\'
		pos++;
		if (pos >= len) return false;
		const ch = pattern[pos] as string;
		// Numeric backreference (\1..\9). \0 followed by a digit is also rejected.
		if (ch >= '1' && ch <= '9') return false;
		if (ch === '0') {
			pos++;
			if (pos < len && (pattern[pos] as string) >= '0' && (pattern[pos] as string) <= '9') {
				return false;
			}
			return true;
		}
		// Named backreference (\k<name>).
		if (ch === 'k') return false;
		if (ch === 'x') {
			pos += 3;
			return pos <= len;
		}
		if (ch === 'u') {
			pos++;
			if (pos < len && pattern[pos] === '{') {
				const end = pattern.indexOf('}', pos + 1);
				if (end === -1) return false;
				pos = end + 1;
				return true;
			}
			pos += 4;
			return pos <= len;
		}
		if (ch === 'p' || ch === 'P') {
			pos++;
			if (pos >= len || pattern[pos] !== '{') return false;
			const end = pattern.indexOf('}', pos + 1);
			if (end === -1) return false;
			pos = end + 1;
			return true;
		}
		if (ch === 'c') {
			pos += 2;
			return pos <= len;
		}
		pos++;
		return true;
	};

	const skipCharClass = (): boolean => {
		// Called with pattern[pos] === '['
		pos++;
		if (pos < len && pattern[pos] === '^') pos++;
		while (pos < len) {
			const ch = pattern[pos] as string;
			if (ch === '\\') {
				pos += 2;
				if (pos > len) return false;
				continue;
			}
			if (ch === ']') {
				pos++;
				return true;
			}
			pos++;
		}
		return false;
	};

	const readQuantifier = (): Quantifier | null | undefined => {
		// Returns: undefined (no quantifier), Quantifier (valid), null (unsafe/malformed).
		if (pos >= len) return undefined;
		const ch = pattern[pos] as string;
		let q: Quantifier;
		if (ch === '*') {
			pos++;
			q = { min: 0, max: Number.POSITIVE_INFINITY };
		} else if (ch === '+') {
			pos++;
			q = { min: 1, max: Number.POSITIVE_INFINITY };
		} else if (ch === '?') {
			pos++;
			q = { min: 0, max: 1 };
		} else if (ch === '{') {
			const close = pattern.indexOf('}', pos + 1);
			if (close === -1) return null;
			const body = pattern.slice(pos + 1, close);
			const match = /^(\d+)(,(\d*))?$/.exec(body);
			if (!match) return null;
			const min = Number(match[1]);
			if (!Number.isFinite(min) || min > QUANTIFIER_MAX) return null;
			let max: number;
			if (match[2] === undefined) {
				max = min;
			} else if (match[3] === '') {
				max = Number.POSITIVE_INFINITY;
			} else {
				max = Number(match[3]);
				if (!Number.isFinite(max) || max > QUANTIFIER_MAX || max < min) return null;
			}
			pos = close + 1;
			q = { min, max };
		} else {
			return undefined;
		}
		// Lazy modifier `?` does not prevent worst-case backtracking on non-matching input.
		if (pos < len && pattern[pos] === '?') pos++;
		return q;
	};

	const parseDisjunction = (depth: number): NodeStats | null => {
		if (depth > GROUP_MAX_DEPTH) return null;
		const first = parseBranch(depth);
		if (!first) return null;
		let branchCount = 1;
		let variable = first.variable;
		let canMatchEmpty = first.canMatchEmpty;
		let canConsume = first.canConsume;
		let unbounded = first.unbounded;
		let product = first.product;
		let work = first.work;
		let maxWidth = first.maxWidth;
		let anchoredStart = first.anchoredStart;
		const isLinearScan = (branch: NodeStats): boolean =>
			!branch.anchoredStart || branch.unbounded > 0;
		let linearProduct = depth === 0 && isLinearScan(first) ? first.product : 0;
		let linearWork = depth === 0 && isLinearScan(first) ? first.work : 0;

		while (pos < len && pattern[pos] === '|') {
			pos++;
			const next = parseBranch(depth);
			if (!next) return null;
			branchCount++;
			variable = true;
			canMatchEmpty = canMatchEmpty || next.canMatchEmpty;
			canConsume = canConsume || next.canConsume;
			unbounded = Math.max(unbounded, next.unbounded);
			product = Math.min(MAX_ANCHORED_BOUNDED_PRODUCT + 1, product + next.product);
			if (product > MAX_ANCHORED_BOUNDED_PRODUCT) return null;
			work = Math.min(MAX_ANCHORED_BOUNDED_WORK + 1, work + next.work);
			if (work > MAX_ANCHORED_BOUNDED_WORK) return null;
			if (depth === 0 && isLinearScan(next)) {
				linearProduct += next.product;
				linearWork += next.work;
				if (linearProduct > MAX_LINEAR_PRODUCT || linearWork > MAX_LINEAR_WORK) return null;
			}
			maxWidth = Math.max(maxWidth, next.maxWidth);
			anchoredStart = anchoredStart && next.anchoredStart;
		}
		return {
			variable: variable || branchCount > 1,
			canMatchEmpty,
			canConsume,
			unbounded,
			product,
			work,
			maxWidth,
			anchoredStart,
		};
	};

	const parseBranch = (depth: number): NodeStats | null => {
		let variable = false;
		let canMatchEmpty = true;
		let canConsume = false;
		let unbounded = 0;
		let product = 1;
		let work = 0;
		let maxWidth = 0;
		let anchoredStart = false;
		let sawConsuming = false;

		while (pos < len) {
			const ch = pattern[pos] as string;
			if (ch === '|' || ch === ')') break;

			let atom: NodeStats;
			let isZeroWidthAssertion = false;
			if (ch === '^') {
				pos++;
				if (!sawConsuming) anchoredStart = true;
				isZeroWidthAssertion = true;
				atom = {
					variable: false,
					canMatchEmpty: true,
					canConsume: false,
					unbounded: 0,
					product: 1,
					work: 1,
					maxWidth: 0,
					anchoredStart: true,
				};
			} else if (ch === '$') {
				pos++;
				isZeroWidthAssertion = true;
				atom = {
					variable: false,
					canMatchEmpty: true,
					canConsume: false,
					unbounded: 0,
					product: 1,
					work: 1,
					maxWidth: 0,
					anchoredStart: false,
				};
			} else if (ch === '(') {
				pos++;
				if (pos < len && pattern[pos] === '?') {
					pos++;
					if (pos >= len) return null;
					const kind = pattern[pos] as string;
					if (kind === ':') {
						pos++;
					} else if (kind === '<') {
						pos++;
						if (pos >= len) return null;
						const next = pattern[pos] as string;
						// Lookbehind (?<=...) / (?<!...)
						if (next === '=' || next === '!') return null;
						const endName = pattern.indexOf('>', pos);
						if (endName === -1) return null;
						pos = endName + 1;
					} else if (kind === '=' || kind === '!') {
						// Lookahead (?=...) / (?!...)
						return null;
					} else {
						// Inline modifier group (?is-is:...); reject `m` because multiline lets `^` match per line.
						const colon = pattern.indexOf(':', pos);
						if (colon === -1) return null;
						if (!/^[is]*(?:-[is]+)?$/.test(pattern.slice(pos, colon))) return null;
						pos = colon + 1;
					}
				}
				const inner = parseDisjunction(depth + 1);
				if (!inner || pos >= len || pattern[pos] !== ')') return null;
				pos++;
				atom = inner;
			} else if (ch === '[') {
				if (!skipCharClass()) return null;
				atom = {
					variable: false,
					canMatchEmpty: false,
					canConsume: true,
					unbounded: 0,
					product: 1,
					work: 1,
					maxWidth: 1,
					anchoredStart: false,
				};
			} else if (ch === '\\') {
				const next = pattern[pos + 1];
				isZeroWidthAssertion = next === 'b' || next === 'B';
				if (!skipEscape()) return null;
				atom = {
					variable: false,
					canMatchEmpty: isZeroWidthAssertion,
					canConsume: !isZeroWidthAssertion,
					unbounded: 0,
					product: 1,
					work: 1,
					maxWidth: isZeroWidthAssertion ? 0 : 1,
					anchoredStart: false,
				};
			} else if (ch === '*' || ch === '+' || ch === '?' || ch === '{' || ch === '}' || ch === ']') {
				return null;
			} else {
				pos++;
				atom = {
					variable: false,
					canMatchEmpty: false,
					canConsume: true,
					unbounded: 0,
					product: 1,
					work: 1,
					maxWidth: 1,
					anchoredStart: false,
				};
			}

			const q = readQuantifier();
			if (q === null) return null;

			let item = atom;
			if (q !== undefined) {
				if (isZeroWidthAssertion) return null;
				if (q.max > 1) {
					// Star height > 1, quantified alternation, or repeating a zero-width subexpression.
					if (atom.variable || atom.canMatchEmpty) return null;
					if (!Number.isFinite(q.max)) {
						const expandedWidth = atom.maxWidth * Math.max(1, q.min);
						if (expandedWidth > PATTERN_MAX_WIDTH) return null;
						const expandedWork = atom.work * Math.max(1, q.min);
						if (expandedWork > MAX_ANCHORED_BOUNDED_WORK) return null;
						item = {
							variable: true,
							canMatchEmpty: q.min === 0,
							canConsume: atom.canConsume,
							unbounded: 1,
							product: 1,
							work: expandedWork,
							maxWidth: expandedWidth,
							anchoredStart: q.min > 0 && atom.anchoredStart,
						};
					} else if (q.min !== q.max) {
						const expandedWidth = atom.maxWidth * q.max;
						if (expandedWidth > PATTERN_MAX_WIDTH) return null;
						const states = q.max - q.min + 1;
						const expandedWork = Math.max(atom.work * q.max, states);
						if (expandedWork > MAX_ANCHORED_BOUNDED_WORK) return null;
						item = {
							variable: true,
							canMatchEmpty: q.min === 0,
							canConsume: atom.canConsume,
							unbounded: 0,
							product: Math.min(MAX_ANCHORED_BOUNDED_PRODUCT + 1, states),
							work: expandedWork,
							maxWidth: expandedWidth,
							anchoredStart: q.min > 0 && atom.anchoredStart,
						};
					} else {
						const expandedWidth = atom.maxWidth * q.max;
						if (expandedWidth > PATTERN_MAX_WIDTH) return null;
						const expandedWork = atom.work * q.max;
						if (expandedWork > MAX_ANCHORED_BOUNDED_WORK) return null;
						item = {
							variable: false,
							canMatchEmpty: false,
							canConsume: atom.canConsume,
							unbounded: 0,
							product: 1,
							work: expandedWork,
							maxWidth: expandedWidth,
							anchoredStart: atom.anchoredStart,
						};
					}
				} else if (q.max === 1 && q.min === 0) {
					const expandedWork = Math.min(MAX_ANCHORED_BOUNDED_WORK + 1, atom.work + 1);
					if (expandedWork > MAX_ANCHORED_BOUNDED_WORK) return null;
					item = {
						variable: true,
						canMatchEmpty: true,
						canConsume: atom.canConsume,
						unbounded: atom.unbounded,
						product: Math.min(MAX_ANCHORED_BOUNDED_PRODUCT + 1, atom.product + 1),
						work: expandedWork,
						maxWidth: atom.maxWidth,
						anchoredStart: false,
					};
				} else if (q.max === 0) {
					item = {
						variable: false,
						canMatchEmpty: true,
						canConsume: false,
						unbounded: 0,
						product: 1,
						work: 1,
						maxWidth: 0,
						anchoredStart: false,
					};
				}
			}

			if (!sawConsuming && item.anchoredStart) anchoredStart = true;
			if (item.canConsume) {
				sawConsuming = true;
				canConsume = true;
			}
			variable = variable || item.variable;
			canMatchEmpty = canMatchEmpty && item.canMatchEmpty;
			unbounded += item.unbounded;
			work = Math.min(MAX_ANCHORED_BOUNDED_WORK + 1, work + product * item.work);
			if (work > MAX_ANCHORED_BOUNDED_WORK) return null;
			product = Math.min(MAX_ANCHORED_BOUNDED_PRODUCT + 1, product * item.product);
			if (product > MAX_ANCHORED_BOUNDED_PRODUCT) return null;
			maxWidth += item.maxWidth;
			if (maxWidth > PATTERN_MAX_WIDTH) return null;
		}

		const branchWork = Math.max(1, work);
		if (depth === 0) {
			if (anchoredStart) {
				if (unbounded > 1) return null;
				if (unbounded === 1 && (product > MAX_LINEAR_PRODUCT || branchWork > MAX_LINEAR_WORK)) {
					return null;
				}
			} else {
				if (unbounded > 0) return null;
				if (product > MAX_LINEAR_PRODUCT || branchWork > MAX_LINEAR_WORK) return null;
			}
		}
		return {
			variable,
			canMatchEmpty,
			canConsume,
			unbounded,
			product,
			work: branchWork,
			maxWidth,
			anchoredStart,
		};
	};

	const parsed = parseDisjunction(0);
	return parsed !== null && pos === len;
}

/** Throw when `pattern` can cause catastrophic or super-linear backtracking on the main thread (#713). */
export function assertLinearSafePattern(pattern: string): void {
	if (!isLinearSafePattern(pattern)) {
		throw new Error(
			'JSON Schema pattern can cause catastrophic backtracking (nested or excessive repetition, backreferences, lookarounds, or oversized pattern)'
		);
	}
}
