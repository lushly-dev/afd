import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSpecimenBench, type SpecimenBench } from './bench.js';
import { contractRunSchema } from './schema.js';
import { STATE_SUGGESTIONS } from './state-contract.js';
import type { ContractRun } from './types.js';

// `component-state@1` on real plays (spec section 4.3): each failing element breaks one rule and
// fails on its code alone, and the passing elements hold every rule, including the cases the
// specification names: a child's event stopped inside the shadow tree, an echo a task later and
// a commit `change` after edits.
const root = resolve(import.meta.dirname, '../fixtures/state');
const STATE_CODES = new Set(Object.keys(STATE_SUGGESTIONS));

describe('component-state@1', () => {
	let bench: SpecimenBench;
	let run: ContractRun;
	const stateOf = (tag: string) =>
		run.findings.filter(
			(finding) => finding.file === `./src/${tag}.stories.ts` && STATE_CODES.has(finding.code)
		);
	const codesOf = (tag: string) => stateOf(tag).map((finding) => finding.code);
	beforeAll(async () => {
		bench = await createSpecimenBench({ root });
		run = await bench.contract();
	}, 180_000);
	afterAll(async () => {
		await bench.close();
	});

	it('runs every play', () => {
		expect(run.cases.failed).toEqual([]);
		expect(run.rules).toEqual(['fastbot-parity@1', 'component-state@1']);
		expect(contractRunSchema.parse(run)).toBeTruthy();
	});

	it.each([
		['s-good'],
		['s-stateless'],
		['s-stops-child'],
		['s-form-good'],
		['s-form-patched'],
		['s-form-entries'],
		['s-commit'],
		['s-overlay-good'],
	])('finds nothing wrong with %s', (tag) => {
		expect(codesOf(tag)).toEqual([]);
	});

	it.each([
		['s-undeclared', 'MISSING_STATE_DECLARATION'],
		['s-no-person', 'MISSING_PERSON_EVIDENCE'],
		['s-no-script', 'MISSING_SCRIPT_EVIDENCE'],
		['s-no-claim', 'MISSING_SCRIPT_EVIDENCE'],
		['s-not-applied', 'STATE_NOT_APPLIED'],
		['s-form-stale', 'STATE_NOT_APPLIED'],
		['s-not-announced', 'STATE_NOT_ANNOUNCED'],
		['s-overlay-quiet', 'STATE_NOT_ANNOUNCED'],
		['s-twice', 'STATE_ANNOUNCED_TWICE'],
		['s-leaks-child', 'STATE_ANNOUNCED_TWICE'],
		['s-overlay-twice', 'STATE_ANNOUNCED_TWICE'],
		['s-detail', 'STATE_DETAIL_MISMATCH'],
		['s-range', 'STATE_DETAIL_MISMATCH'],
		['s-overlay-reason-echo', 'STATE_DETAIL_MISMATCH'],
		['s-overlay-no-reason', 'STATE_DETAIL_MISMATCH'],
		['s-unchanged', 'STATE_ANNOUNCED_UNCHANGED'],
		['s-overlay-echo-unchanged', 'STATE_ANNOUNCED_UNCHANGED'],
		['s-noisy', 'STATE_WRITE_NOT_QUIET'],
		['s-overlay-extra', 'STATE_WRITE_NOT_QUIET'],
	])('flags %s as only %s', (tag, code) => {
		expect(codesOf(tag)).toEqual([code]);
	});

	it('asks a tag with no module, and so no story file, to declare its state', () => {
		expect(
			run.findings
				.filter((finding) => finding.component === 's-pathless')
				.map(({ code, file }) => ({ code, file }))
		).toEqual([{ code: 'MISSING_STATE_DECLARATION', file: undefined }]);
	});

	it('names the component, the property and the story, with a suggestion', () => {
		const [finding] = stateOf('s-twice');
		expect(finding).toMatchObject({
			component: 's-twice',
			property: 'value',
			story: 'state-s-twice--default',
			suggestion: STATE_SUGGESTIONS.STATE_ANNOUNCED_TWICE,
		});
		expect(finding?.message).toBe(
			"One person's action on <s-twice>'s value emitted 'change' 2 times."
		);
	});

	it('holds a tag on the error list at error, and the rest at the default warning', () => {
		expect(stateOf('s-not-announced').map((finding) => finding.severity)).toEqual(['error']);
		expect(stateOf('s-twice').map((finding) => finding.severity)).toEqual(['warning']);
	});

	it('keeps the state channel only in contract and coverage runs', async () => {
		const story = await bench.run({ id: 'state-s-good--default' });
		expect('outcome' in story ? story.outcome.status : null).toBe('passed');
		expect('observation' in story && story.observation?.channels.evidence).toBeTruthy();
		if ('observation' in story) expect(story.observation?.channels.evidence.state).toBeUndefined();
	}, 60_000);
});
