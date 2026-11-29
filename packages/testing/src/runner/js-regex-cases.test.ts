/**
 * `fixtures/js-regex-cases.json` holds the verdicts the `matches` matcher must give in both
 * scenario runners (#2608). This test proves each one against JavaScript itself, so the Python
 * runner, which checks its translation against the same file, follows JavaScript and not a
 * hand-written guess of it.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

interface RegexCase {
	pattern: string;
	valid: boolean;
	match?: string[];
	miss?: string[];
	pythonUnsupported?: boolean;
}

const { cases, numbers } = JSON.parse(
	readFileSync(new URL('./fixtures/js-regex-cases.json', import.meta.url), 'utf8')
) as { cases: RegexCase[]; numbers: { value: number; printed: string }[] };

function compile(pattern: string): RegExp | undefined {
	try {
		return new RegExp(pattern);
	} catch {
		return undefined;
	}
}

/**
 * ES2025 RegExp syntax (RegExp modifiers and duplicate named capturing groups) landed in V8
 * 12.5/12.6 (Node 23+). Node 22.x (V8 12.4) rejects these patterns, while Node 24+ and Python's
 * js_regex parity suite treat them as valid JavaScript syntax.
 */
const ES2025_PATTERNS = new Set([
	'(?i:a)',
	'(?i-m:a)',
	'(?m:a)',
	'(?<a>x)|(?<a>y)',
	'(?<n>a)|(?<n>b)',
	'(?:(?<n>a)|x)|(?<n>b)',
]);
const NODE_MAJOR = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);

describe('js-regex-cases.json', () => {
	it('lists only patterns present in js-regex-cases.json under ES2025_PATTERNS', () => {
		const fixturePatterns = new Set(cases.map((c) => c.pattern));
		for (const pattern of ES2025_PATTERNS) {
			expect(fixturePatterns.has(pattern), pattern).toBe(true);
		}
	});

	for (const c of cases) {
		it.skipIf(NODE_MAJOR < 23 && ES2025_PATTERNS.has(c.pattern))(c.pattern, () => {
			const regex = compile(c.pattern);
			expect(regex !== undefined).toBe(c.valid);
			for (const value of c.match ?? []) {
				expect(regex?.test(value), JSON.stringify(value)).toBe(true);
			}
			for (const value of c.miss ?? []) {
				expect(regex?.test(value), JSON.stringify(value)).toBe(false);
			}
		});
	}

	it('prints each number as String(value) does', () => {
		for (const { value, printed } of numbers) {
			expect(String(value)).toBe(printed);
		}
	});
});
