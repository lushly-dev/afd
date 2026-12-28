/** Why something asked of a document was not done, in words for a person (D271). */

import { describe, expect, it } from 'vitest';
import { notDone, whyWords } from './why-words.js';

const theirs = (message: string, suggestion = "Report this to the app's owner") => ({
	code: 'DOCUMENT_REFUSED_BY_APP',
	message,
	suggestion,
});

describe('why something was not done', () => {
	it('is what the kernel says, and what to do', () => {
		expect(whyWords({ code: 'X', message: 'It is full', suggestion: 'Close one' })).toBe(
			'It is full. Close one'
		);
		expect(whyWords({ code: 'X', message: 'It is full.', suggestion: 'Close one' })).toBe(
			'It is full. Close one'
		);
		expect(whyWords({ code: 'PROJECT_ARCHIVED', message: 'Call project-restore' })).toBe(
			'The project is archived. Restore it on its page first.'
		);
		expect(whyWords(undefined)).toBe('it failed');
	});

	it("is an app's own words alone, without what is meant for who builds with it", () => {
		expect(notDone('Label could not be created', theirs('The name is taken.'))).toBe(
			'Label could not be created. The name is taken.'
		);
		expect(notDone('Label could not be created', theirs('No room', 'Delete one first'))).toBe(
			'Label could not be created. No room. Delete one first'
		);
		expect(notDone('It was not deleted', { code: 'X', message: 'No', suggestion: 'Wait' })).toBe(
			'It was not deleted: No. Wait'
		);
	});

	it('never says that nothing was done where nobody knows', () => {
		for (const code of ['DOCUMENT_OUTCOME_UNKNOWN', 'DOCUMENT_LIST_UNSAVED'])
			expect(
				notDone('Label could not be created', {
					code,
					message: 'Shelf did not say whether it made Label',
					suggestion: 'Look in Atlas before you make another',
				})
			).toBe('Shelf did not say whether it made Label. Look in Atlas before you make another.');
	});
});
