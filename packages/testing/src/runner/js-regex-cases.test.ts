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
	minNodeMajor?: number;
}

const NODE_MAJOR = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);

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

describe('js-regex-cases.json', () => {
	it.each(cases.map((c) => [c.pattern, c] as const))('%s', (_pattern, c) => {
		const regex = compile(c.pattern);
		if (c.minNodeMajor !== undefined && NODE_MAJOR < c.minNodeMajor) {
			expect(regex).toBeUndefined();
			return;
		}
		expect(regex !== undefined).toBe(c.valid);
		for (const value of c.match ?? []) {
			expect(regex?.test(value), JSON.stringify(value)).toBe(true);
		}
		for (const value of c.miss ?? []) {
			expect(regex?.test(value), JSON.stringify(value)).toBe(false);
		}
	});

	it('prints each number as String(value) does', () => {
		for (const { value, printed } of numbers) {
			expect(String(value)).toBe(printed);
		}
	});
});
