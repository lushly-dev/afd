/**
 * Review regression (F7e, loam-design accessibility): repeated action buttons in V2 records and V6 waiting rows carry
 * distinct `aria-label`s built from engine facts alone (never mail content).
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const VIEWS = readFileSync(fileURLToPath(new URL('../src/views.ts', import.meta.url)), 'utf8');
const REPLYSETS = readFileSync(
	fileURLToPath(new URL('../src/views-replysets.ts', import.meta.url)),
	'utf8'
);
const WRITING = readFileSync(
	fileURLToPath(new URL('../src/views-writing.ts', import.meta.url)),
	'utf8'
);

describe('views: distinct accessible labels on repeated action buttons', () => {
	it('gives record withdraw and V6 approve/dismiss buttons engine-fact aria-labels', () => {
		expect(VIEWS).toContain('aria-label="${(r) => `Remove record ${r.record}`}"');
		expect(VIEWS).toContain('aria-label="${(p) => `Approve proposed change ${p.operation}`}"');
		expect(VIEWS).toContain('aria-label="${(p) => `Dismiss proposed change ${p.operation}`}"');
		expect(VIEWS).toContain('aria-label="${(s) => `Dismiss sender suggestion ${s.suggestion}`}"');
		expect(VIEWS).toContain('aria-label="${(s) => `Dismiss proposed story ${s.story}`}"');
		expect(VIEWS).toContain('aria-label="${(w) => `Approve change ${w.operation}`}"');
		expect(VIEWS).toContain('aria-label="${(w) => `Dismiss change ${w.operation}`}"');
	});

	it("gives V8's discard and restore and V1's settle buttons engine-fact aria-labels (F7i)", () => {
		expect(WRITING).toContain('aria-label="${(d) => `Discard draft ${d.draft}`}"');
		expect(WRITING).toContain('aria-label="${(d) => `Restore draft ${d.draft}`}"');
		expect(WRITING).toContain('aria-label="${(u) => `It went: ${u.title}`}"');
		expect(WRITING).toContain('aria-label="${(u) => `It did not go: ${u.title}`}"');
		expect(WRITING).toContain('aria-label="${(u) => `See draft ${u.draft}`}"');
	});
});

describe("V9's repeated controls (F7k, F9b)", () => {
	it("names each reply's Save by its id alone, binds loam-batch-review's heading, and binds each field's one event", () => {
		expect(REPLYSETS).toContain('<loam-batch-review');
		expect(REPLYSETS).toContain('heading="${(x) => x.replysetBatchHeading}"');
		expect(REPLYSETS).toContain('aria-label="${(r) => `Save reply ${r.reply}`}"');
		for (const name of ['replyset-answer', 'reply-text', 'replyset-shared']) {
			const start = REPLYSETS.indexOf(`class="${name}"`);
			const field = REPLYSETS.slice(start, REPLYSETS.indexOf('</violet-text-area>', start));
			expect(start, name).toBeGreaterThan(-1);
			expect(field.match(/@(input|change)=/g), name).toEqual(['@input=']);
		}
	});
});

describe('V2: the snooze day field (F7i review)', () => {
	it('the snooze day binds one event, so one pick is handled once', () => {
		const start = WRITING.indexOf('class="snooze-day"');
		const field = WRITING.slice(start, WRITING.indexOf('</violet-text-field>', start));
		expect(start).toBeGreaterThan(-1);
		expect(field.match(/@(input|change)=/g)).toEqual(['@input=']);
	});
});
