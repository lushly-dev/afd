// Specimen's commands, grouped by the job each one does. The dev page draws this list, and
// scripts/build-site-specimen.test.mjs holds it to the bundle: every command is in one group,
// and no line names a command that is gone.

/** What each command is for, in a line. Which ones write is read from the definitions. */
export const GROUPS = [
	[
		'Look before you build',
		{
			'specimen-list': 'List the project’s specimens and stories without running them.',
			'specimen-inspect': 'Resolve one entry’s args, context and component schema.',
			'specimen-validate': 'Check story files without running them, with a suggestion for each problem.',
			'specimen-brief': 'Get the attributes, slots, events and rules of the components a page uses.',
			'design-states': 'Name every screen state a set of commands can produce, and the pattern for each.',
		},
	],
	[
		'Capture what renders',
		{
			'specimen-render': 'Capture one entry in a new browser context.',
			'specimen-capture': 'Save a set of captures to review or compare later.',
			'specimen-matrix': 'Capture one entry across themes, sizes and locales, up to 64 cells.',
			'specimen-job-create': 'Register an app scenario and choose the steps to capture.',
			'specimen-job-run': 'Run that scenario once and capture the chosen steps.',
		},
	],
	[
		'Compare two versions',
		{
			'specimen-diff': 'Compare two captures. It needs no browser.',
			'specimen-compare': 'Capture two to eight variants and compare each with the first.',
			'specimen-review': 'Go through what changed between two saved sets, grouped by cause.',
		},
	],
	[
		'Test components and pages',
		{
			'specimen-run': 'Run a story or a suite: render, play and accessibility, with a retry for flakes.',
			'specimen-page-check': 'Open a draft page once and report its errors and undefined elements.',
			'specimen-a11y': 'Run axe at a checkpoint: violations, undecided checks and exceptions.',
			'specimen-themes': 'Find what does not follow the theme.',
			'specimen-coverage': 'Grade each state of a component by what a run observed.',
			'specimen-contract': 'Check the story contract on evidence from a run.',
			'specimen-suggest': 'Propose specimens for the gaps, marked unverified.',
			'specimen-profile': 'Measure paint, load, DOM size and heap over fresh runs.',
			'specimen-baseline': 'Record a profile as the baseline to compare with.',
		},
	],
	[
		'Build and ship',
		{
			'specimen-build': 'Build the static review page and check its size budget.',
			'specimen-migrate': 'Preview, or apply, the move off Storybook’s imports.',
			'specimen-pack': 'Build a component pack for agents from two passes over every case.',
			'specimen-pack-check': 'Report committed pack records that have drifted.',
			'specimen-pack-export': 'Write the exported pack from the committed records.',
		},
	],
	[
		'Point and leave a note',
		{
			'specimen-point': 'Store one rendered element with the source it came from.',
			'specimen-point-move': 'Move that point to a parent, child, sibling or component.',
			'specimen-point-check': 'Tell whether the element and its source are still current.',
			'specimen-note-add': 'Pin a note to a point.',
			'specimen-note-list': 'List the open notes, or closed ones when asked.',
			'specimen-note-check': 'Find notes whose element has changed or gone.',
			'specimen-note-move': 'Pin a note to another point, with a reason.',
			'specimen-note-resolve': 'Close notes with an outcome and a reason.',
			'specimen-note-reopen': 'Open a closed note again, keeping its history.',
		},
	],
	[
		'Decide, and keep the reason',
		{
			'design-card-list': 'List the design questions waiting for a person.',
			'decision-record': 'Record a design decision and why. A person confirms it.',
			'decision-get': 'Read one decision, its reason and its evidence.',
			'decision-list': 'List decisions, and comparisons nobody has decided.',
			'decision-check': 'Find the decisions that cover what you are about to change.',
			'decision-discard': 'Mark variants a decision no longer needs, so their code can go.',
			'decision-restore': 'Bring a discarded variant back while its code still exists.',
			'design-release': 'Record which decisions shipped in a release. A person confirms it.',
			'design-observe': 'Check a release’s command journal against what a decision meant to fix.',
		},
	],
	[
		'Try an app as different people',
		{
			'panel-walk': 'Walk one job by pointer, keyboard, screen reader or low vision.',
			'panel-review': 'Send several personas through a change, and ask a person about close splits and high-stakes calls.',
			'panel-calibrate': 'Check a sample of the panel’s agreements against a person’s own verdicts.',
		},
	],
	[
		'Reuse a pattern',
		{
			'specimen-pattern-save': 'Save part of a rendered specimen as a copy to start from.',
			'specimen-pattern-fork': 'Copy a shared pattern into the project and make it your own.',
			'specimen-pattern-compare': 'See what changed here and in the original since the copy.',
			'specimen-pattern-merge': 'Choose which of the original’s updates to propose.',
		},
	],
];
