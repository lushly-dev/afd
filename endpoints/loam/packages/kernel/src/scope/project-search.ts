/** @fileoverview Finding projects among hundreds (#5769): by words, by customer, in the order asked for. */

import type { ProjectV1 } from './records.js';

/** A customer, or `null` for the team's own, and how many of the projects found are theirs. */
export interface ProjectCustomerV1 {
	/** Spelled as most of their projects do, the latest changed of two as common. */
	customer: string | null;
	projects: number;
}

/** What of a project a caller may see and search: an app's rows have no customer or purpose. */
export type ProjectRow = Pick<ProjectV1, 'id' | 'slug' | 'name' | 'createdAt' | 'updatedAt'> &
	Partial<Pick<ProjectV1, 'customer' | 'purpose'>> & { latest?: { at: number } | null };

/**
 * Text as it is compared: without case, extra spaces or the accents of Latin, Greek and Cyrillic letters. Another
 * script's marks are its vowels and voicing, so they stay. A Greek sigma is one letter wherever in a word it stands.
 */
export const folded = (text: string): string =>
	text
		.normalize('NFKD')
		.toLowerCase()
		.replace(/[\u0300-\u036f]/g, '')
		.replace(/ς/g, 'σ')
		.normalize('NFC')
		.trim()
		.replace(/\s+/g, ' ');
/** Whose a project is, compared: `null` is the team's own, which no text a person can type equals. */
const whose = (customer: string | null | undefined): string | null =>
	customer == null ? null : folded(customer);

/** One customer's projects as one row, in the spelling most of them have. */
function spelled(rows: readonly ProjectRow[]): ProjectCustomerV1 {
	const times = new Map<string | null, number>();
	for (const { customer = null } of [...rows].sort((a, b) => b.updatedAt - a.updatedAt))
		times.set(customer, (times.get(customer) ?? 0) + 1);
	// The first of the most, in the order each was met: the latest changed.
	const [best] = [...times].sort(([, a], [, b]) => b - a);
	return { customer: best?.[0] ?? null, projects: rows.length };
}

/** `Acme 2` before `Acme 10`; two texts it takes for one number, `Acme 1` and `Acme 01`, still each in their place. */
export const byText = (a: string, b: string): number =>
	a.localeCompare(b, 'en', { numeric: true }) || Number(a > b) - Number(a < b);

/** The rows that hold every word of `query`, then `customer`'s, sorted; and whose they are before `customer` chose. */
export function searchProjects<T extends ProjectRow>(
	all: readonly T[],
	{
		query = '',
		customer,
		sort = 'created',
		words: also,
	}: {
		query?: string;
		customer?: string | null;
		sort?: 'created' | 'updated' | 'latest' | 'name' | 'customer';
		/** What else of a row is searched. */
		words?: (row: T) => string;
	}
): { rows: T[]; customers: ProjectCustomerV1[] } {
	const words = folded(query).split(' ');
	const matching = all.filter((row) => {
		const { name, slug, customer, purpose } = row;
		const text = folded([name, slug, customer ?? '', purpose ?? '', also?.(row) ?? ''].join(' '));
		return words.every((word) => text.includes(word));
	});
	const theirs = new Map<string | null, T[]>();
	for (const row of matching) {
		const held = theirs.get(whose(row.customer));
		if (held) held.push(row);
		else theirs.set(whose(row.customer), [row]);
	}
	const first = (a: T, b: T): number => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1);
	const orders: Record<typeof sort, (a: T, b: T) => number> = {
		created: first,
		updated: (a, b) => b.updatedAt - a.updatedAt || first(a, b),
		// One with no work yet stands where its own record last changed.
		latest: (a, b) => (b.latest?.at ?? b.updatedAt) - (a.latest?.at ?? a.updatedAt) || first(a, b),
		name: (a, b) => byText(a.name, b.name) || first(a, b),
		// The team's own last, after every customer's.
		customer: (a, b) =>
			Number(!a.customer) - Number(!b.customer) ||
			// As it is compared, so one customer's projects stay together however each spells it.
			byText(whose(a.customer) ?? '', whose(b.customer) ?? '') ||
			byText(a.name, b.name) ||
			first(a, b),
	};
	return {
		rows: matching
			.filter((row) => customer === undefined || whose(row.customer) === whose(customer))
			.sort(orders[sort]),
		customers: [...theirs.values()]
			.map(spelled)
			.sort(
				(a, b) =>
					Number(a.customer === null) - Number(b.customer === null) ||
					byText(a.customer ?? '', b.customer ?? '')
			),
	};
}
