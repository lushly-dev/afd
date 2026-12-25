import type { SpecimenEntry, SpecimenListFilter } from './types.js';

// No Node or package import here: the site bundles this module for the browser
// (scripts/site-specimen-shim.mjs).

/** Fallback owning library name when local patterns are authored without `pack.library`. */
export const DEFAULT_PATTERN_LIBRARY = 'local';

export function parsePatternFilter(ref: string): { library?: string; pattern: string } {
	const slash = ref.indexOf('/');
	if (slash < 0) return { pattern: ref };
	return { library: ref.slice(0, slash), pattern: ref.slice(slash + 1) };
}

export function matchesPatternRef(library: string, pattern: string, filterRef: string): boolean {
	const parsed = parsePatternFilter(filterRef);
	if (parsed.library !== undefined) {
		return library === parsed.library && pattern === parsed.pattern;
	}
	return pattern === parsed.pattern;
}

/** Match an entry against a `specimen-list` `kind` filter, preserving legacy `component` / `job` filters. */
export function matchesListKind(
	entry: SpecimenEntry,
	kind: NonNullable<SpecimenListFilter['kind']>
): boolean {
	const entryKind = entry.kind ?? (entry.job ? 'job' : entry.story ? 'story' : 'component');
	if (kind === 'gate') return entryKind === 'gate';
	if (kind === 'job') return entryKind === 'job' || entry.job !== undefined;
	if (kind === 'story')
		return entryKind === 'story' || (entryKind !== 'gate' && entry.story !== undefined);
	if (kind === 'native')
		return entryKind === 'native' || (entryKind !== 'gate' && !entry.story && !entry.job);
	// Legacy `kind: 'component'`: non-job, non-gate entries (native specimens and stories).
	return entryKind !== 'job' && entryKind !== 'gate' && entry.job === undefined;
}

/** Filter and cursor-paginate `specimen-list` entries (`spec.md` §4.2). */
export function filterAndPaginateListEntries<T extends SpecimenEntry>(
	entries: readonly T[],
	filter?: SpecimenListFilter,
	localLibrary?: string
): { specimens: T[]; next?: string } {
	const localLib = localLibrary ?? DEFAULT_PATTERN_LIBRARY;
	let filtered: T[] = [...entries];

	if (filter?.kind !== undefined) {
		const wantedKind = filter.kind;
		filtered = filtered.filter((entry) => matchesListKind(entry, wantedKind));
	}
	if (filter?.component !== undefined) {
		filtered = filtered.filter((entry) => entry.component === filter.component);
	}
	if (filter?.pattern !== undefined) {
		const wantedPattern = filter.pattern;
		filtered = filtered.filter((entry) => {
			if (entry.pattern) {
				return matchesPatternRef(entry.pattern.library, entry.pattern.pattern, wantedPattern);
			}
			if (entry.patternSetup) {
				return matchesPatternRef(
					entry.patternSetup.library ?? localLib,
					entry.patternSetup.pattern,
					wantedPattern
				);
			}
			return false;
		});
	}
	if (filter?.match !== undefined) {
		const needle = filter.match.toLowerCase();
		filtered = filtered.filter(
			(entry) =>
				entry.id.toLowerCase().includes(needle) || entry.title.toLowerCase().includes(needle)
		);
	}
	if (filter?.after !== undefined) {
		const index = filtered.findIndex((entry) => entry.id === filter.after);
		if (index < 0) {
			throw new Error(`Unknown list pagination cursor: '${filter.after}'.`);
		}
		filtered = filtered.slice(index + 1);
	}
	if (filter?.limit !== undefined) {
		const page = filtered.slice(0, filter.limit);
		const hasMore = filtered.length > filter.limit;
		const last = page.at(-1);
		return {
			specimens: page,
			...(hasMore && last ? { next: last.id } : {}),
		};
	}
	return { specimens: filtered };
}
