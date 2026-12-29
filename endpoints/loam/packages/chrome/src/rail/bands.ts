/**
 * @fileoverview Which band of the rail an app's entry is in, and whether it is dimmed (phase 2
 * specification, 7.1 and 7.3), in first paint. Pure: `RailBands` gives it `app-list`'s row and the active
 * scope. A mounted instance's `projects` reach it through the row's `available`, which the kernel reads
 * against them, so it needs no project list of its own.
 */

import type { AppSummary } from '@lushly-dev/loam-kernel';

export type RailBand = 'top' | 'bottom';

export interface RailPlacement {
	band: RailBand;
	/** `aria-disabled`, in the Tab order, with a tooltip saying why. */
	dimmed: boolean;
}

/** Where `entry` goes with `project` active, or `null` when it has no entry. */
export function bandFor(
	entry: Pick<AppSummary, 'scopeLevels' | 'available' | 'rail' | 'state'>,
	project: string | undefined
): RailPlacement | null {
	// A gated app is not present while its experiment is off (phase 4 specification, 5.3).
	if (!entry.rail || entry.state === 'disabled' || entry.state === 'gated') return null;
	if (!entry.scopeLevels.includes('project')) return { band: 'bottom', dimmed: false };
	// D29, open with the owner: a dual-scope app with no project is in the bottom band. A different answer
	// changes this row alone, and E3's expectation.
	if (entry.scopeLevels.includes('workspace') && project === undefined) {
		return { band: 'bottom', dimmed: false };
	}
	return { band: 'top', dimmed: !entry.available };
}

/**
 * The one comparator of both bands, R8's seam: the active persona's emphasized apps first, in the order it
 * names them (phase 3 specification, 6.2), then the person's own rail order, `railRank` (phase 4 specification,
 * 3.7), then `order`, then the instance. Emphasis and the person's order arrange and never hide.
 */
export const railOrder = (
	a: Pick<AppSummary, 'order' | 'instance' | 'railRank'>,
	b: Pick<AppSummary, 'order' | 'instance' | 'railRank'>,
	emphasis: readonly string[] = []
): number => {
	// An emphasized app's place in the list, and every other's after them all.
	const rank = (app: { instance: string }) =>
		(emphasis.indexOf(app.instance) + emphasis.length + 1) % (emphasis.length + 1);
	return (
		rank(a) - rank(b) ||
		(a.railRank ?? 1e9) - (b.railRank ?? 1e9) ||
		a.order - b.order ||
		(a.instance < b.instance ? -1 : 1)
	);
};

/** What the project's panel says of a project with nothing in it, and main of one with no document (#6307). */
export const emptyWords = (archived: boolean): string =>
	archived
		? 'This project is archived. Restore it on its page to change what is in it.'
		: 'No documents yet. Press New to make the first one.';

/**
 * Main's heading while nothing is open: what a person can choose from here. Apps with no icon are not in the list under
 * it, so with none that has one it names what leads on: a project, or in one a document. `empty` is what the project's
 * panel says of one with no document to choose (#6307).
 */
export const landingFor = (
	apps?: ReadonlyArray<Parameters<typeof bandFor>[0]>,
	project?: string,
	empty?: string | false
): string =>
	!apps?.length
		? 'No apps yet'
		: apps.some((app) => bandFor(app, project))
			? 'Choose an app'
			: (project && empty) || `Choose a ${project ? 'document' : 'project'}`;

/** A dimmed entry's tooltip: why it cannot open here. */
export const dimmedTip = (title: string, project: string | undefined): string =>
	project === undefined
		? `Choose a project to open ${title}`
		: `${title} is not available in ${project}`;
