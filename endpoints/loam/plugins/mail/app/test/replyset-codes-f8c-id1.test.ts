/**
 * @fileoverview Regression test for Mail F8c finding ID 1: Mail's `LOAM_CODES` includes the 7 new
 * Loam task codes and matches `loamSources()` (reading `mounted-failures.ts`), attributing Loam
 * task codes to Loam and shared `NOT_FOUND` to neither.
 */

import { describe, expect, it } from 'vitest';
import { LOAM_CODES, MAIL_CODES, whoGave } from '../src/replyset-codes.js';
import { loamSources } from './replyset-code-sources.js';

describe('F8c ID 1: Mail LOAM_CODES parity with Loam task error codes', () => {
	it('includes all F8c Loam task codes, matches loamSources(), and attributes codes accurately', () => {
		const f8cCodes = [
			'DEPLOYMENT_TASKS_UNAVAILABLE',
			'HOST_LOAM_TASK_NOT_SUPPORTED',
			'HOST_LOAM_TASK_REQUIRED',
			'HOST_LOAM_TASK_UNREADABLE',
			'MOUNT_TASK_REQUIRED',
			'MOUNT_TASK_UNKNOWN',
			'NOT_FOUND',
		];
		for (const code of f8cCodes) {
			expect(LOAM_CODES.has(code), code).toBe(true);
		}
		expect([...LOAM_CODES].sort()).toEqual([...loamSources().codes].sort());
		expect(MAIL_CODES.has('NOT_FOUND')).toBe(true);
		expect(whoGave('NOT_FOUND')).toBeNull();
		expect(whoGave('HOST_LOAM_TASK_UNREADABLE')).toBe('Loam');
		expect(whoGave('MOUNT_TASK_REQUIRED')).toBe('Loam');
	});
});
