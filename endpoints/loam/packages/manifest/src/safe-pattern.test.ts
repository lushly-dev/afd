import { describe, expect, it } from 'vitest';
import { assertLinearSafePattern, isLinearSafePattern } from './safe-pattern.js';

describe('isLinearSafePattern (#713)', () => {
	it.each([
		['anchored character class', '^[a-z0-9][a-z0-9-]{0,62}$'],
		['fixed-width identifier', '^itm_[a-z0-9]{10}$'],
		['ISO timestamp', '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$'],
		['CSS selector chars', '^[A-Za-z0-9_\\-\\[\\]="\':.#>+~*(), ]+$'],
		['Unicode property escape', '^\\p{L}+$'],
		['astral emoji class', '^[\\u{1F600}-\\u{1F64F}]+$'],
		['top-level literal alternation', '^(red|green|blue|yellow)$'],
		['optional group with bounded inner', '^[a-z0-9]+(?:-[a-z0-9]{1,8})?$'],
		['shipped dotted identifier', '^[a-z0-9][a-z0-9-]*\\.[a-z0-9][a-z0-9-]{0,39}$'],
		['unanchored fixed-width escape', '\\S'],
		['unanchored suffix anchor', 'b$'],
		['fixed-width repeated group', '^(?:[0-9]{2}-){3}[0-9]{2}$'],
		['bounded IPv4 octets', '^[0-9]{1,3}\\.[0-9]{1,3}\\.[0-9]{1,3}\\.[0-9]{1,3}$'],
		['empty pattern', ''],
		['escaped quantifiers inside class', '^[a+*?(){}|]+$'],
		['escaped parens outside class', '^\\(a+\\)$'],
		['named capture group', '^(?<id>[a-z]{1,8})$'],
		['case-insensitive inline modifier without m', '(?i:^[a-z]+$)'],
	])('accepts safe pattern: %s (%s)', (_label, pattern) => {
		expect(isLinearSafePattern(pattern)).toBe(true);
		expect(() => assertLinearSafePattern(pattern)).not.toThrow();
	});

	it.each([
		['classic nested +', '^(a+)+$'],
		['nested *', '^(a*)*$'],
		['nested + inside *', '^(a+)*$'],
		['nested ? inside +', '^(a?)+$'],
		['nested lazy quantifier', '^(a+?)+?$'],
		['quantified overlapping alternation', '^(a|a)+$'],
		['quantified prefix alternation', '^(a|aa)+$'],
		['bounded outer over variable inner', '^([a-z]+){20}$'],
		['bounded outer over bounded-variable inner', '^([a-z]{1,2}){25}$'],
		['repeated empty group', '^(?:)+$'],
		['numeric backreference', '^([a-z]+)\\1$'],
		['named backreference', '^(?<x>[a-z]+)\\k<x>$'],
		['positive lookahead', '^(?=.*a)[a-z]+$'],
		['negative lookahead', '^(?!foo)[a-z]+$'],
		['positive lookbehind', '(?<=a)b'],
		['negative lookbehind', '(?<!a)b'],
		['cubic unanchored unbounded', 'a+a+b'],
		['cubic anchored unbounded', '^a+a+a+b$'],
		['combinatorial sequential alternation', '(a|a)'.repeat(14)],
		['combinatorial sequential optional', `${'a?'.repeat(14)}${'a'.repeat(14)}`],
		['combinatorial bounded quantifiers', 'a{1,100}a{1,100}a{1,100}b'],
		['quantifier count above cap', '^a{1,300}$'],
		['overlong pattern', `^${'a'.repeat(512)}$`],
		['excessive group nesting', `${'('.repeat(18)}a${')'.repeat(18)}`],
		['quantified start anchor', '^+a'],
		['unclosed group', '^(a+$'],
		['unclosed class', '^[a-z$'],
		['lone closing brace', '^a}$'],
	])('refuses unsafe or malformed pattern: %s', (_label, pattern) => {
		expect(isLinearSafePattern(pattern)).toBe(false);
		expect(() => assertLinearSafePattern(pattern)).toThrow(/backtracking/);
	});

	it('refuses quadratic anchored and unanchored unbounded repetitions (#713)', () => {
		for (const pattern of ['^a+a+!$', 'a+!$', '\\S+']) {
			expect(isLinearSafePattern(pattern), pattern).toBe(false);
		}
	});

	it('refuses inline multiline modifier groups (#713)', () => {
		for (const pattern of ['(?ms:^.+.*!$)', '(?m:^[^x]+[^x]+!$)']) {
			expect(isLinearSafePattern(pattern), pattern).toBe(false);
		}
	});

	it('refuses bounded branching product combined with unbounded quantifiers (#713)', () => {
		for (const pattern of [
			'^a{0,99}a{0,99}a+a+!$',
			'a{0,99}a{0,99}a+!',
			'^a{0,99}a+!$',
			`^${'(a|a)'.repeat(13)}a+a+!$`,
		]) {
			expect(isLinearSafePattern(pattern), pattern).toBe(false);
		}
	});

	it('refuses nullable consuming prefix before start anchor (#713)', () => {
		for (const pattern of ['a*^a+!$', '[ab]*^[ac]+!$']) {
			expect(isLinearSafePattern(pattern), pattern).toBe(false);
		}
	});

	it('refuses nested and chained fixed-count quantifiers that explode match width (#713)', () => {
		for (const pattern of [
			'((a{100}){100})!',
			'^a+((a{100}){100})!$',
			'^a{0,99}a{0,99}((a{256}){256})!$',
			`^a+${'a{256}'.repeat(4)}!$`,
			`${'a{256}'.repeat(4)}!`,
		]) {
			expect(isLinearSafePattern(pattern), pattern).toBe(false);
		}
	});

	it('refuses quantifier upper bounds that overflow Number to Infinity (#713)', () => {
		const overflow = '9'.repeat(309);
		for (const pattern of [`^a{1,${overflow}}$`, `^a{${overflow}}$`]) {
			expect(isLinearSafePattern(pattern), pattern).toBe(false);
		}
	});

	it('refuses high compositional product * width work on scanning branches (#713)', () => {
		for (const pattern of [
			'a{0,7}a{0,7}a{256}a{241}!',
			'^a+a{0,7}a{0,7}a{256}a{240}!$',
			'^a+a?a?a?a?a?a?a{256}a{248}!$',
			'^a+a{0,7}a{256}a{247}!$',
		]) {
			expect(isLinearSafePattern(pattern), pattern).toBe(false);
		}
	});

	it('refuses top-level disjunctions whose scanning branches exceed linear budgets (#713)', () => {
		// Individual branches accepted on their own that trip cumulative linearProduct (a{0,31}) or
		// cumulative linearWork (^a+a{40}!$, a{40}!) when combined in top-level or nested disjunctions.
		expect(isLinearSafePattern('a{0,31}')).toBe(true);
		expect(isLinearSafePattern('^a+a{40}!$')).toBe(true);
		expect(isLinearSafePattern('a{40}!')).toBe(true);
		expect(isLinearSafePattern('^a{0,50}a{0,50}!$')).toBe(true);
		for (const pattern of [
			Array(35).fill('a{0,7}a{0,7}!').join('|'),
			Array(56).fill('a{0,63}!').join('|'),
			Array(3).fill('a{0,31}').join('|'),
			Array(3).fill('^a+a{40}!$').join('|'),
			Array(3).fill('a{40}!').join('|'),
			`^a{0,50}a{0,50}!$|${Array(3).fill('^a+a{40}!$').join('|')}`,
			`(?:${Array(3).fill('^a+a{40}!$').join('|')})`,
			`(?:${Array(3).fill('a{40}!').join('|')})`,
		]) {
			expect(isLinearSafePattern(pattern), pattern).toBe(false);
		}
	});

	it('enforces tight linear work cap on scanning patterns (#713)', () => {
		for (const pattern of [
			'^a+?a{253}!',
			'^a+a{127}a{126}!',
			'a{0,7}a{30}!',
			'^.+a{253}!',
			'a{63}!|a{63}!|a{63}!|a{63}!',
			'^\\p{Emoji}+\\p{Emoji}{252}!',
		]) {
			expect(isLinearSafePattern(pattern), pattern).toBe(false);
		}
	});
});
