/**
 * @fileoverview The account ID the relay tells an instance (#5639), kept from outliving its account. A deletion takes
 * the user first and that person's records after, so a call already past its session check could make an ID once those
 * records are gone, and nothing would remove it. So the user is read again after the ID: a deletion that ends later
 * finds the row itself, and one that has ended is seen here.
 */

import { ENGINE_ACCOUNT_TABLE, type EngineIdentity } from '@lushly-dev/loam-kernel/mounted';
import type { DataAdapter } from '@lushly-dev/local-db';

/** `identity`, refusing a person whose account is deleted and leaving no ID of theirs in `store`. */
export function whileAccountExists(
	identity: Pick<EngineIdentity, 'subscription'>,
	store: DataAdapter,
	/** Whether the provider still has this user, never answered from inside a deletion that may roll back. */
	exists: (person: string) => Promise<boolean>
): Pick<EngineIdentity, 'subscription'> {
	return {
		async subscription(person) {
			const told = await identity.subscription(person);
			if (person === undefined || (await exists(person))) return told;
			const { data } = await store.list<{ id: string }>(ENGINE_ACCOUNT_TABLE);
			// The call is refused whether or not each removal works.
			await Promise.allSettled(
				data
					.filter(({ id }) => id.endsWith(`~${person}`))
					.map(({ id }) => store.remove(ENGINE_ACCOUNT_TABLE, id))
			);
			throw new Error('The account was deleted');
		},
	};
}
