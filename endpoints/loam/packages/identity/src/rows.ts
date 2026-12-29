/**
 * @fileoverview Reads of every row a condition names. Better Auth's adapter limits a read that names no
 * limit, so a read that must see every row of a person's or the workspace's goes through here.
 */

import { personRefusal } from '@lushly-dev/loam-kernel/person-refusal';
import { rolesOf } from './roles.js';
import { timeOf } from './tokens.js';

/** The slice of Better Auth's adapter a paged read uses. */
export interface PageReader {
	findMany<T>(query: {
		model: string;
		where?: { field: string; value: unknown; operator?: string }[];
		limit?: number;
		sortBy?: { field: string; direction: 'asc' | 'desc' };
	}): Promise<T[]>;
}

/** A page of the provider's adapter. */
const PAGE = 100;

/** Every row `where` names, by id, page by page, so none past the first hundred is left out. */
export async function allRows<T>(
	reader: PageReader,
	model: string,
	where: { field: string; value: unknown; operator?: string }[] = []
): Promise<T[]> {
	const rows: (T & { id: string })[] = [];
	for (;;) {
		// Each page starts after the last id read, not at an offset: a row deleted meanwhile moves no other out of reach.
		const last = rows.at(-1);
		const page = await reader.findMany<T & { id: string }>({
			model,
			where: last ? [...where, { field: 'id', value: last.id, operator: 'gt' }] : where,
			limit: PAGE,
			sortBy: { field: 'id', direction: 'asc' },
		});
		rows.push(...page);
		if (page.length < PAGE) return rows;
	}
}

/** Orders rows a person sees by when they were made, since `allRows` answers them by id. */
export const oldestFirst = (a: { createdAt?: unknown }, b: { createdAt?: unknown }): number =>
	timeOf(a.createdAt) - timeOf(b.createdAt);

/** How many `owner`s an organization has who can sign in: one whose id or address Loam does not take (#5783) keeps nothing running. */
export async function ownerCount(reader: PageReader, organizationId: string): Promise<number> {
	// `contains` narrows the read to rows that may hold the role; `rolesOf` decides, since a row may hold several.
	const rows = await allRows<{ role: string; userId: string }>(reader, 'member', [
		{ field: 'organizationId', value: organizationId },
		{ field: 'role', value: 'owner', operator: 'contains' },
	]);
	const owners = rows.filter((row) => rolesOf(row.role).includes('owner')).map((row) => row.userId);
	let count = 0;
	// Read the addresses in bounded batches, including owners beyond the adapter's default page.
	for (let start = 0; start < owners.length; start += PAGE) {
		const users = await reader.findMany<{ id: string; email: string }>({
			model: 'user',
			where: [{ field: 'id', operator: 'in', value: owners.slice(start, start + PAGE) }],
			limit: PAGE,
		});
		count += users.filter((user) => !personRefusal(user)).length;
	}
	return count;
}
