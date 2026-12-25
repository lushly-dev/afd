/**
 * @fileoverview A person's id and name held to a length where the `auth` chunk reads them from the provider (phase 3
 * specification, 3.2; #5783): its session, its sign-ins and Loam's account capability. The server holds them too; the
 * page does not count on it. First paint's own read, `whoami`, is held by `readWhoami`.
 */

import { AuthAdapterError, type BetterAuthAdapterOptions } from '@lushly-dev/afd-auth';
import type { LoamAccountAccessV1 } from '@lushly-dev/loam-kernel';
import { personIdFits, personName } from '@lushly-dev/loam-kernel/person';
import {
	PERSON_ID_TOO_LONG,
	PERSON_ID_TOO_LONG_MESSAGE,
	PERSON_ID_TOO_LONG_SUGGESTION,
} from '@lushly-dev/loam-kernel/person-refusal';

type Client = BetterAuthAdapterOptions['client'];
type Store = Extract<Client['useSession'], { get: unknown }>;
type Value = ReturnType<Store['get']>;

/** The same person with their name held. Theirs is optional, and a provider may answer none. */
const named = <T extends { name?: string | null }>(person: T): T =>
	typeof person.name === 'string' ? { ...person, name: personName(person.name) } : person;

/** The refusal, with what to do. */
const tooLong = (): AuthAdapterError =>
	new AuthAdapterError({
		// Loam's own code, which afd-auth's list, shared by every app, does not name.
		code: PERSON_ID_TOO_LONG as never,
		message: PERSON_ID_TOO_LONG_MESSAGE,
		suggestion: PERSON_ID_TOO_LONG_SUGGESTION,
	});

/** What the session store holds: no session for a person whose id is too long. */
function heldValue(value: Value): Value {
	const { data } = value;
	if (!data) return value;
	return {
		...value,
		data: personIdFits(data.user.id) ? { ...data, user: named(data.user) } : null,
	};
}

/**
 * The client `BetterAuthSessionAdapter` reads and signs in through. A sign-in the provider refuses for the id's length,
 * or one it lets through, which is signed out again, is refused with the code and what to do: the adapter answers any
 * other refusal's code as `PROVIDER_ERROR`, and an `AuthAdapterError` as it is.
 */
export function holdClient(client: Client): Client {
	const { useSession } = client;
	const store: Store = typeof useSession === 'function' ? useSession.call(client) : useSession;
	const signingIn = async <T>(asked: Promise<T>): Promise<T> => {
		const result = await asked;
		const { data, error } = (result ?? {}) as {
			data?: { user?: { id?: unknown } } | null;
			error?: { code?: string } | null;
		};
		const id = data?.user?.id;
		const long = typeof id === 'string' && !personIdFits(id);
		if (!long && error?.code !== PERSON_ID_TOO_LONG) return result;
		if (long) await client.signOut().catch(() => undefined);
		throw tooLong();
	};
	return {
		signIn: {
			social(input) {
				// A refusal returns where a sign-in would, to be said there (`sayReturned`), not to Better Auth's own page.
				const both = { ...input, errorCallbackURL: input.callbackURL };
				return signingIn(client.signIn.social(both));
			},
			email: (input) => signingIn(client.signIn.email(input)),
			...(client.signIn.passkey
				? { passkey: (input) => signingIn(client.signIn.passkey?.(input) as Promise<undefined>) }
				: {}),
		},
		signOut: () => client.signOut(),
		useSession: {
			get: () => heldValue(store.get()),
			subscribe: (callback) => store.subscribe((value) => callback(heldValue(value))),
		},
	};
}

/** The signed-in person's own record, held. */
function own<T extends { id: string; name?: string | null }>(person: T): T {
	if (!personIdFits(person.id)) throw tooLong();
	return named(person);
}

/** Who did something, or nobody when Loam does not take their id. */
const unlessLong = (id: string): string => (personIdFits(id) ? id : '');

/**
 * Loam's account capability with every person it answers held: the account's own id too long is refused, and one of
 * anyone else is no member or sponsor it names.
 */
export function holdAccount(account: LoamAccountAccessV1): LoamAccountAccessV1 {
	return {
		...account,
		get: async () => own(await account.get()),
		async members(page) {
			const read = await account.members(page);
			return { ...read, people: read.people.filter(({ id }) => personIdFits(id)).map(named) };
		},
		...(account.agents
			? {
					agents: async () =>
						((await account.agents?.()) ?? [])
							.filter(({ sponsor }) => personIdFits(sponsor))
							.map((agent) => ({
								...agent,
								installedBy: unlessLong(agent.installedBy),
								updatedBy: unlessLong(agent.updatedBy),
							})),
				}
			: {}),
		...(account.exportAccount
			? {
					async exportAccount(expectedPerson) {
						const read = (await account.exportAccount?.(expectedPerson)) as {
							provider?: { account?: { id: string; name?: string } };
						};
						const { provider } = read;
						return (
							provider?.account
								? { ...read, provider: { ...provider, account: own(provider.account) } }
								: read
						) as never;
					},
				}
			: {}),
	};
}
