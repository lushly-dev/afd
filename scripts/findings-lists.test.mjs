import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as lists from './findings-lists.mjs';
import {
	CHANNELS,
	CLASSES,
	DECISIONS,
	DISPOSITIONS,
	LABELS,
	NO_CHECK_REASONS,
	PROOF_RESULTS,
	TEST_REQUESTS,
} from './findings-lists.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const RECORD = 'endpoints/botcore/src/botcore/commands/gate_outcome/record.py';

/** The words of a module-level tuple, `NAME = ("a", "b", ...)` (`("a",)` for one), in Botcore's record. */
function botcoreList(source, name) {
	const match = new RegExp(`^${name} = \\(([^)]*)\\)`, 'm').exec(source);
	assert.ok(match, `${RECORD} defines ${name} as a tuple`);
	return [...match[1].matchAll(/"([^"]*)"/g)].map((word) => word[1]);
}

// Botcore reads what these lists write, so the two copies must agree: the collector
// (lushly-dev/afd#3188) reads findings blocks, proofs and decision files written from them.
const SHARED = {
	CLASSES,
	CHANNELS,
	TEST_REQUESTS,
	LABELS,
	DISPOSITIONS,
	DECISIONS,
	NO_CHECK_REASONS,
	PROOF_RESULTS,
};
for (const [name, words] of Object.entries(SHARED))
	it(`${name} matches Botcore's gate-outcome record`, () => {
		const source = readFileSync(join(root, RECORD), 'utf8');
		assert.deepEqual([...words], botcoreList(source, name));
	});

it('keeps the request for a test a list of its own, apart from the classes', () => {
	assert.deepEqual([...lists.TEST_REQUESTS], ['missing-test']);
	assert.ok(!lists.CLASSES.includes(lists.MISSING_TEST));
	assert.deepEqual(lists.FINDING_WORDS, [...lists.CLASSES, ...lists.TEST_REQUESTS]);
});

it('freezes every list, so no importer can change another one', () => {
	for (const [name, value] of Object.entries(lists))
		if (Array.isArray(value)) assert.ok(Object.isFrozen(value), name);
});
