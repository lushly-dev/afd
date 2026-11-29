/**
 * @fileoverview Contract parity tests (P5-B9):
 * 1. Byte-for-byte schema match between bundled `schemas/report-1.3.json` and
 *    `endpoints/health/src/lushly_health/schemas/report-1.3.json`.
 * 2. Identical validation and verdict recomputation outputs across ALL golden valid and
 *    invalid fixtures from `endpoints/health-dashboard/fixtures/`.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseHealthReport } from '../src/report/validate.js';
import { deriveVerdict, expectedReportVerdict } from '../src/report/verdict.js';

const BUNDLED_SCHEMA_PATH = fileURLToPath(new URL('../schemas/report-1.3.json', import.meta.url));
const HEALTH_SCHEMA_PATH = fileURLToPath(
	new URL('../../../../health/src/lushly_health/schemas/report-1.3.json', import.meta.url)
);
const DASHBOARD_REPORTS_DIR = fileURLToPath(
	new URL('../../../../health-dashboard/fixtures/reports', import.meta.url)
);
const DASHBOARD_INVALID_DIR = fileURLToPath(
	new URL('../../../../health-dashboard/fixtures/invalid', import.meta.url)
);

function jsonFiles(dir: string): string[] {
	return readdirSync(dir)
		.filter((name) => name.endsWith('.json'))
		.sort();
}

describe('Health report-1.3 contract parity (P5-B9)', () => {
	it('matches endpoints/health report-1.3.json byte-for-byte', () => {
		const bundled = readFileSync(BUNDLED_SCHEMA_PATH);
		const upstream = readFileSync(HEALTH_SCHEMA_PATH);
		expect(bundled.equals(upstream)).toBe(true);
	});

	it('accepts every golden valid fixture from health-dashboard and recomputes identical verdicts', () => {
		const files = jsonFiles(DASHBOARD_REPORTS_DIR);
		expect(files.length).toBeGreaterThanOrEqual(10);

		for (const file of files) {
			const raw = readFileSync(join(DASHBOARD_REPORTS_DIR, file), 'utf8');
			const parsed = parseHealthReport(raw, file);
			expect(parsed.ok, `${file}: ${parsed.ok ? '' : parsed.message}`).toBe(true);
			if (!parsed.ok) continue;

			const derived = deriveVerdict(parsed.report.outcomes);
			const recomputed = expectedReportVerdict(derived);
			expect(recomputed, file).toEqual(parsed.report.verdict);
			expect(derived.passed, file).toBe(parsed.report.verdict.status === 'passed');
		}
	});

	it('rejects every golden invalid fixture from health-dashboard with the expected error code and kind', () => {
		const files = jsonFiles(DASHBOARD_INVALID_DIR);
		expect(files.length).toBeGreaterThanOrEqual(8);

		const expectedByFile: Record<
			string,
			{ kind: string; code: 'VALIDATION_ERROR' | 'HEALTH_VERDICT_MISMATCH' }
		> = {
			'not-json.json': { kind: 'not-json', code: 'VALIDATION_ERROR' },
			'not-a-report.json': { kind: 'not-a-report', code: 'VALIDATION_ERROR' },
			'report-1.0.json': { kind: 'unsupported-version', code: 'VALIDATION_ERROR' },
			'unsupported-version.json': { kind: 'unsupported-version', code: 'VALIDATION_ERROR' },
			'schema-violation.json': { kind: 'schema-mismatch', code: 'VALIDATION_ERROR' },
			'verdict-mismatch.json': { kind: 'verdict-mismatch', code: 'HEALTH_VERDICT_MISMATCH' },
			'inconsistent-summary.json': { kind: 'inconsistent', code: 'VALIDATION_ERROR' },
			'disabled-mismatch.json': { kind: 'inconsistent', code: 'VALIDATION_ERROR' },
		};

		// Every invalid fixture on disk must have an explicit expected kind and error code.
		expect(Object.keys(expectedByFile).sort()).toEqual(files);

		for (const file of files) {
			const raw = readFileSync(join(DASHBOARD_INVALID_DIR, file), 'utf8');
			const parsed = parseHealthReport(raw, file);
			expect(parsed.ok, `${file} should be rejected`).toBe(false);
			if (parsed.ok) continue;

			const expected = expectedByFile[file];
			expect(expected, `Missing expected mapping for invalid fixture ${file}`).toBeDefined();
			expect(parsed.kind, file).toBe(expected?.kind);
			expect(parsed.code, file).toBe(expected?.code);
			expect(parsed.suggestion.length, `${file} suggestion`).toBeGreaterThan(0);
		}
	});
});
