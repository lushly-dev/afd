/** Approval health formatting and per-row matching for `loam-autonomy-section` (phase 5, 6.3). */

import { describe, expect, it } from 'vitest';
import { type ApprovalHealthRead, healthMetricsWords, rowHealthFor } from './autonomy-health.js';

describe('approval health formatting and row matching (6.3, #3578)', () => {
	it('omits percentages over zero divisors and formats withdrawn and suggested counts', () => {
		expect(
			healthMetricsWords({
				acted: 0,
				asked: 0,
				confirmed: 0,
				declined: 0,
				expired: 0,
				withdrawn: 2,
				suggested: 4,
				ranSuggestion: 1,
			})
		).toBe(
			'ran without asking 0, asked 0, approved 0, declined 0, expired 0, withdrawn 2, suggested 4 (ran 1)'
		);
	});

	it('labels ask rates as share of calls and approval/decline rates as share of asks (#3578)', () => {
		expect(
			healthMetricsWords({
				acted: 0,
				asked: 52,
				confirmed: 51,
				declined: 1,
				expired: 0,
				withdrawn: 2,
				suggested: 3,
				ranSuggestion: 1,
			})
		).toBe(
			'ran without asking 0, asked 52 (100% of calls), approved 51 (98% of asks), declined 1 (2% of asks), expired 0, withdrawn 2, suggested 3 (ran 1)'
		);
	});

	it('aggregates metrics and policy flags for command, app, and scope rows', () => {
		const health: ApprovalHealthRead = {
			askRate: 57 / 67,
			confirmRate: 55 / 57,
			declineRate: 2 / 57,
			rows: [
				{
					instance: 'counter',
					command: 'counter-add',
					reason: 'policy',
					acted: 10,
					asked: 50,
					confirmed: 49,
					declined: 1,
					expired: 0,
					suggested: 0,
				},
				{
					instance: 'counter',
					command: 'counter-add',
					reason: 'taint',
					acted: 0,
					asked: 5,
					confirmed: 5,
					declined: 0,
					expired: 0,
					suggested: 0,
				},
				{
					instance: 'counter',
					command: 'counter-reset',
					reason: 'policy',
					acted: 0,
					asked: 2,
					confirmed: 1,
					declined: 1,
					expired: 0,
					suggested: 1,
				},
			],
			flags: [
				{
					code: 'APPROVES_NEARLY_ALL',
					instance: 'counter',
					command: 'counter-add',
					message: 'You approve nearly everything here. Consider letting it act',
				},
			],
		};
		expect(rowHealthFor({ instance: 'counter', command: 'counter-add' }, health)).toEqual({
			metrics:
				'ran without asking 10, asked 55 (85% of calls), approved 54 (98% of asks), declined 1 (2% of asks), expired 0, suggested 0',
			flags: ['You approve nearly everything here. Consider letting it act'],
		});
		expect(rowHealthFor({ instance: 'counter' }, health)).toEqual({
			metrics:
				'ran without asking 10, asked 57 (85% of calls), approved 55 (96% of asks), declined 2 (4% of asks), expired 0, suggested 1',
			flags: ['counter-add: You approve nearly everything here. Consider letting it act'],
		});
		expect(rowHealthFor({ instance: 'counter', command: 'counter-reset' }, health)).toEqual({
			metrics:
				'ran without asking 0, asked 2 (100% of calls), approved 1 (50% of asks), declined 1 (50% of asks), expired 0, suggested 1',
			flags: [],
		});
		expect(rowHealthFor({}, health)).toEqual({
			metrics:
				'ran without asking 10, asked 57 (85% of calls), approved 55 (96% of asks), declined 2 (4% of asks), expired 0, suggested 1',
			flags: [],
		});
		expect(rowHealthFor({ instance: 'other' }, health)).toBeNull();
	});
});
