// DO NOT MERGE: planted failure for #2925 (Loam OS M1 step 13, exit item 4).
//
// This test passes on the lane host's own system and fails in the Loam OS session image: the lane
// host has /dev-work, and a machine's workspace is /loam/work with no /dev-work. The lane, which
// validates in a machine, ejects the branch, and the cell given it repeats the failed run in a
// machine of its own, then destroys the machine and drops the branch. Nothing is to be fixed.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';

test('planted for #2925: the host system has /dev-work, which the session image lacks', () => {
	assert.ok(
		existsSync('/dev-work'),
		'planted failure for #2925: /dev-work is missing, so this runs in the session image, not on the lane host'
	);
});
