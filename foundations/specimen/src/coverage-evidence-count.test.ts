import { describe, expect, it } from 'vitest';
import { type CoverageCase, computeCoverage } from './coverage.js';
import type { ComponentSchema } from './plugin.js';

const schema = {
	tag: 'x-chip',
	sources: ['manifest'],
	properties: [{ name: 'size', attribute: 'size', values: ['small'] }],
	attributes: [],
	slots: [],
	events: [],
	commands: [],
	unknown: [],
} as unknown as ComponentSchema;

/** A passing case that shows a small chip and, when `claimed`, holds a proven claim about it. */
function chipCase(index: number, claimed: boolean): CoverageCase {
	const claims = [
		{
			target: 'chip',
			ref: 'root/x-chip:1',
			obligation: 'property:size=small',
			checkpoint: 'after-run',
			expectations: ['is-small'],
		},
	];
	return {
		id: `chip-${index}`,
		observation: {
			manifest: { checkpoint: { name: 'after-run' } },
			channels: {
				elements: [
					{ ref: 'root/x-chip:1', tag: 'x-chip', attributes: { size: 'small' }, state: {} },
				],
				events: { history: [] },
				evidence: {
					claims: claimed ? claims : [],
					expectations: claimed ? [{ id: 'is-small', kind: 'state', target: 'chip' }] : [],
					commands: [],
					formData: [],
					validity: [],
				},
			},
		},
	} as unknown as CoverageCase;
}

const sizeSmall = (claimed: boolean) => {
	const cases = Array.from({ length: 6 }, (_, index) => chipCase(index, claimed));
	return computeCoverage([schema], cases).components[0]?.obligations.find(
		(item) => item.id === 'property:size=small'
	);
};

describe('how many cases show an obligation', () => {
	it('control: counts every case that represents it', () => {
		expect(sizeSmall(false)).toMatchObject({ level: 'represented', evidenceCount: 6 });
	});

	it('counts every case whose claim verifies it', () => {
		const owed = sizeSmall(true);
		expect(owed?.level).toBe('verified');
		expect(owed?.evidence).toHaveLength(3);
		expect(owed?.evidenceCount, 'evidenceCount stopped counting verified cases').toBe(6);
	});

	it.each([
		{ level: 'asserted', levels: ['represented', ...Array(5).fill('asserted')] },
		{
			level: 'verified',
			levels: ['represented', 'asserted', 'asserted', ...Array(5).fill('verified'), 'asserted'],
		},
	])('counts only the cases at the level reached: $level', ({ level, levels }) => {
		const cases = levels.map((shown, index) => {
			const item = chipCase(index, shown !== 'represented');
			// The expectation ran, but about another element, so the claim proves nothing about the chip.
			if (shown === 'asserted')
				for (const record of item.observation.channels.evidence.expectations)
					record.target = 'other';
			return item;
		});
		const owed = computeCoverage([schema], cases).components[0]?.obligations.find(
			(item) => item.id === 'property:size=small'
		);
		expect(owed).toMatchObject({ level, evidenceCount: 5 });
		expect(owed?.evidence).toHaveLength(3);
	});
});
