/**
 * What `@lushly-dev/specimen` is on the Specimen pages: build-site-specimen.mjs bundles the
 * commands with this module in place of Specimen's main entry, which loads the bench and with it
 * Vite and Playwright. It exports every name the commands import from that entry.
 * build-site-specimen.test.mjs fails when one is missing, or when a module read here needs Node.
 */
import { diffObservations } from '../foundations/specimen/dist/diff.js';

export { filterAndPaginateListEntries } from '../foundations/specimen/dist/list-filter.js';

/** A tab has no project folder, and says so the way a command reports any failure. */
function needsFiles(what) {
	throw Object.assign(new Error(`${what} reads the project's files, which a browser tab cannot.`), {
		code: 'SPECIMEN_HOST_REQUIRED',
		suggestion: 'Run it with the specimen CLI or its MCP server, inside the project.',
	});
}

export const briefComponents = async () => needsFiles('specimen-brief');
export const checkPage = async () => needsFiles('specimen-page-check');

/** Specimen's own comparison, for whole observations. A `{ set, id }` names a saved file. */
export async function diffCaptures(_root, { left, right, ...options }) {
	if ('set' in left || 'set' in right) needsFiles('Comparing a saved capture set');
	return diffObservations(left, right, options);
}
