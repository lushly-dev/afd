/**
 * @fileoverview The Team view's words and its files' comparison (phase 7 specification, 10.5; step 11).
 */

import type { TeamVersionV1 } from '@lushly-dev/loam-kernel';
import { describe, expect, it } from 'vitest';
import {
	baselineOf,
	changeText,
	fileChanges,
	lineDiff,
	sizeWords,
	teamState,
} from './stage-team.js';

/** A team version of one app, with only what the view reads of it. */
const version = (
	number: number,
	approval: TeamVersionV1['approval'],
	more: Partial<TeamVersionV1> = {}
): TeamVersionV1 =>
	({ id: `art/${number}`, artifact: 'art', version: number, approval, ...more }) as TeamVersionV1;

describe('the Team view (10.5)', () => {
	it('names a version’s state, revoked before its approval', () => {
		expect(teamState({ approval: { state: 'pending' } })).toBe('Waiting for an owner');
		expect(teamState({ approval: { state: 'approved', by: 'a', at: 'b' } })).toBe('Approved');
		expect(
			teamState({
				approval: { state: 'approved', by: 'a', at: 'b' },
				revoked: { by: 'a', at: 'b', reason: 'c' },
			})
		).toBe('Revoked');
		expect(teamState({ approval: { state: 'withdrawn' } })).toBe('Withdrawn');
	});

	it('says sizes in bytes, then in KiB', () => {
		expect(sizeWords(900)).toBe('900 bytes');
		expect(sizeWords(2048)).toBe('2.0 KiB');
	});

	it('lists each path with what happened to it', () => {
		expect(fileChanges({ a: '1', b: '2', c: '3' }, { a: '1', b: 'two', d: '4' })).toEqual([
			{ path: 'a', change: 'unchanged' },
			{ path: 'b', change: 'changed' },
			{ path: 'c', change: 'removed' },
			{ path: 'd', change: 'added' },
		]);
		expect(fileChanges(undefined, { a: '1' })).toEqual([{ path: 'a', change: 'added' }]);
	});

	it('marks changed lines with two lines around them, leaving the rest out', () => {
		const before = ['1', '2', '3', '4', '5', '6', '7', '8', '9'].join('\n');
		const after = ['1', '2', '3', '4', 'five', '6', '7', '8', '9'].join('\n');
		expect(lineDiff(before, after)).toEqual([
			'…',
			'  3',
			'  4',
			'- 5',
			'+ five',
			'  6',
			'  7',
			'…',
		]);
		expect(lineDiff('a', 'a\nb')).toEqual(['  a', '+ b']);
		expect(lineDiff('x\n'.repeat(3000), 'y\n'.repeat(3000))).toBeUndefined();
	});

	it('compares with the last version approved, by its approval’s time, not its number', () => {
		const one = version(1, { state: 'pending' });
		const two = version(2, { state: 'approved', by: 'ada', at: '2026-12-08T10:00:00.000Z' });
		const three = version(3, { state: 'approved', by: 'ada', at: '2026-12-08T09:00:00.000Z' });
		const revoked = version(
			4,
			{ state: 'approved', by: 'ada', at: '2026-12-08T11:00:00.000Z' },
			{ revoked: { by: 'ada', at: '2026-12-08T12:00:00.000Z', reason: 'r' } }
		);
		const other = version(
			5,
			{ state: 'approved', by: 'ada', at: '2026-12-08T13:00:00.000Z' },
			{ artifact: 'else' }
		);
		// Version 2 was approved while version 1 waited: version 1 is compared with it.
		expect(baselineOf([one, two, three, revoked, other], one)?.version).toBe(2);
		expect(baselineOf([one], one)).toBeUndefined();
	});

	it('shows a removed file’s old lines, and a file too long to compare whole', () => {
		expect(changeText('removed', 'a\nb', '')).toEqual({ text: '- a\n- b' });
		expect(changeText('added', '', 'a')).toEqual({ text: '+ a' });
		const long = 'y\n'.repeat(3000);
		expect(changeText('changed', 'x\n'.repeat(3000), long)).toEqual({
			note: 'Too long to compare; in full:',
			text: long,
		});
	});
});
