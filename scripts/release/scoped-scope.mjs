/**
 * The scope the owner approved on 2026-12-16 for breaking changes that may reach `main` while
 * their release stays held (#5308), and the two normal publications every one of them waits for.
 * It imports nothing, so `ci-ok` can read it from the base checkout (scripts/scoped-major-binding.mjs)
 * beside scripts/release/scoped-majors.mjs and the release hold, which read it in the tree.
 *
 * `kind: 'major'` units are npm units whose fragments are `major`, for the major `major` names;
 * `kind: 'track'` units are the pre-1.0 track stubs, whose breaking change is a `minor` fragment
 * with a `### Breaking changes` entry. Adding an issue is a change to this gate and its test.
 */

function deepFreeze(value) {
	if (typeof value === 'object' && value !== null) {
		for (const entry of Object.values(value)) deepFreeze(entry);
		Object.freeze(value);
	}
	return value;
}

export const SCOPE = deepFreeze({
	decision: 'https://github.com/lushly-dev/afd/issues/5308#issuecomment-7762169546',
	units: {
		'afd-npm': {
			kind: 'major',
			epic: 4446,
			major: 4,
			issues: [4265, 5008, 5011, 5012, 5013, 5014, 5015, 5337],
		},
		'violet-elements': {
			kind: 'major',
			epic: 5130,
			major: 1,
			issues: [2450, 4977, 4979, 4980, 5312, 5315],
		},
		'specimen-afd': { kind: 'major', epic: 5310, major: 3, issues: [5218] },
		'violet-npm': { kind: 'major', epic: 5316, major: 1, issues: [5324, 5325] },
		'fast-element': { kind: 'major', epic: 5317, major: 4, issues: [5326] },
		'afd-python-changes': { kind: 'track', epic: 5318, issues: [5327, 5328, 5329] },
		'afd-rust-changes': {
			kind: 'track',
			epic: 5319,
			issues: [5330, 5331, 5332, 5333, 5334, 5335],
		},
		'afd-cpp-changes': { kind: 'track', epic: 5320, issues: [5336] },
	},
});

/**
 * The two normal publications every admission waits for, whatever its unit: afd-npm's 3.x from the
 * compatible fragments pending on 2026-12-16, and a Violet Elements preview. Each must be past
 * `after` on the line below `next`, on its channel (`prerelease`: the tag its version carries, or
 * null for a stable line).
 */
export const PREREQUISITES = deepFreeze({
	'afd-npm': { after: '3.2.0', next: 4, prerelease: null },
	'violet-elements': { after: '0.2.0-preview.8', next: 1, prerelease: 'preview' },
});

/** The unit `SCOPE` puts `issue` under, or null. */
export function scopedUnit(issue, scope = SCOPE) {
	for (const [unit, entry] of Object.entries(scope.units))
		if (entry.issues.includes(issue)) return unit;
	return null;
}

export const SCOPED_FILE = 'scripts/release/scoped-majors.json';
