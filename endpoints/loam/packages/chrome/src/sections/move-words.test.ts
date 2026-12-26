/** What moving a document says, in Node (documents specification, 8.1; D265). */

import { describe, expect, it } from 'vitest';
import {
	backWords,
	inToast,
	movedOnWords,
	movedWords,
	notBackWords,
	refusedWords,
	thereWords,
} from './move-words.js';

const because = (code: string) => ({
	code,
	message: 'The command said no',
	suggestion: 'Run scope-set { project: "atlas" }',
});
const CODES = [
	'PROJECT_ARCHIVED',
	'PROJECT_NOT_FOUND',
	'EDITOR_TAB_DIRTY',
	'DOCUMENT_TRASHED',
	'DOCUMENT_NOT_FOUND',
	'DOCUMENT_SCOPE_UNSUPPORTED',
	'DOCUMENT_TYPE_UNAVAILABLE',
	'SCOPE_PROJECT_REQUIRED',
	'APP_DISABLED',
	'APP_NOT_READY',
	'SOMETHING_ELSE',
];
const LONG = 'A very long name '.repeat(12);
const names = { title: 'Plan', home: 'Beacon', to: 'Atlas' };

describe('what moving a document says', () => {
	it.each([
		['PROJECT_NOT_FOUND', 'Atlas is no longer open to you', 'ask somebody on it to add you'],
		['EDITOR_TAB_DIRTY', 'Plan has changes that are not saved', 'Save them where it is open'],
		['DOCUMENT_TRASHED', 'Plan is in the trash', 'Restore it from Trash'],
		['SCOPE_PROJECT_REQUIRED', 'not used in Atlas', 'Choose another project'],
		['APP_DISABLED', 'the app it is made with is not on', 'Ask an owner'],
		['SOMETHING_ELSE', 'Plan could not be moved (SOMETHING_ELSE)', 'Try again'],
	])('says why %s refused it, and what to do next', (code, why, next) => {
		const words = refusedWords(because(code), names);
		expect(words).toContain(why);
		expect(words).toContain(next);
	});

	it('sends the person to Settings for an experiment, and to an owner for any other app', () => {
		const trial = /is an experiment that is off for you\. Turn it on in Settings, Experiments/;
		expect(refusedWords(because('APP_NOT_READY'), names)).toMatch(trial);
		const gone = because('DOCUMENT_TYPE_UNAVAILABLE');
		expect(refusedWords(gone, { ...names, experiment: true })).toMatch(trial);
		expect(notBackWords(gone, { ...names, experiment: true })).toMatch(trial);
		expect(refusedWords(gone, names)).toMatch(/Ask an owner/);
	});

	it('blames the project that is archived, and neither when neither is any more', () => {
		const archived = because('PROJECT_ARCHIVED');
		expect(refusedWords(archived, { ...names, archived: 'home' })).toMatch(
			/^Plan is in Beacon, which is archived.* Restore Beacon /
		);
		expect(refusedWords(archived, { ...names, archived: 'to' })).toMatch(
			/^Atlas is archived.* restore Atlas /
		);
		expect(refusedWords(archived, names)).toMatch(/Try again/);
	});

	it.each(CODES)('never says %s in a command’s words, whatever is not known', (code) => {
		for (const archived of ['home', 'to', undefined] as const)
			for (const known of [names, { title: 'Plan' }])
				for (const words of [
					refusedWords(because(code), { ...known, archived }),
					notBackWords(because(code), { ...known, archived }),
				]) {
					expect(words).not.toMatch(/undefined|scope-set|command|[{}]/);
					expect(words).toMatch(/\.$/);
				}
	});

	it('says something of a refusal that says nothing', () => {
		expect(refusedWords(undefined, names)).toBe(
			'Plan could not be moved. Try again, or reload the page first.'
		);
	});

	it('says where the document is after a move and after its undo', () => {
		expect(movedWords('Plan', 'Atlas')).toBe('Plan moved to Atlas');
		expect(movedWords('Plan')).toBe('Plan was moved');
		expect(thereWords('Plan', 'Atlas')).toBe('Plan was already in Atlas');
		expect(backWords('Plan', 'Beacon')).toBe('Plan is back in Beacon');
		expect(backWords('Plan', null)).toBe('Plan is back in the workspace');
		// A project whose name cannot be read is not said to be the workspace.
		expect(backWords('Plan')).toBe('Plan was moved back');
		expect(movedOnWords('Plan', 'Dune')).toContain('and is in Dune');
	});

	it('gives whole names while they fit, since two may differ only at their ends', () => {
		const project = `${'Shop '.repeat(14)}two`;
		expect(movedWords('Plan', project)).toBe(`Plan moved to ${project}`);
	});

	it.each(CODES)('keeps the end of %s in a toast, however long the names', (code) => {
		const long = { title: LONG, home: LONG, to: LONG };
		for (const archived of ['home', 'to', undefined] as const) {
			for (const words of [
				notBackWords(because(code), { ...long, archived }),
				inToast((name) =>
					refusedWords(because(code), {
						title: name(LONG),
						home: name(LONG),
						to: name(LONG),
						archived,
					})
				),
			]) {
				expect(words.length, words).toBeLessThanOrEqual(200);
				expect(words).toMatch(/\.$/);
			}
		}
		expect(movedOnWords(LONG, LONG).length).toBeLessThanOrEqual(200);
		expect(movedWords(LONG, 'Atlas')).toMatch(/… moved to Atlas$/);
	});
});
