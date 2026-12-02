/**
 * Review regression (F7e, loam-design accessibility): repeated action buttons in V2 records and V6 waiting rows carry
 * distinct `aria-label`s built from engine facts alone (never mail content).
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const VIEWS = readFileSync(fileURLToPath(new URL('../src/views.ts', import.meta.url)), 'utf8');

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
});
