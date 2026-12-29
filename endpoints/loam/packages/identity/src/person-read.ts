/**
 * @fileoverview A person's id, email address and name held to a length where the server reads them, at the provider's database adapter
 * (phase 3 specification, 3.2; #5783), so every reader above it, Better Auth's own endpoints, Loam's, the host's
 * session reads and the server kernel's account reads, has them held. An overlong id or email address is refused, never
 * shortened: no session is made for one (`options.ts`), and one already held reads as none, so the person is signed
 * out on their next request and told why when they sign in again. A name keeps its first 200 characters.
 */

import { personName } from '@lushly-dev/loam-kernel/person';
import { personRefusal } from '@lushly-dev/loam-kernel/person-refusal';
import { APIError } from 'better-auth/api';

/** Better Auth's error has no separate field for the next step. */
export function requirePerson(person: { id?: string; email?: string }): void {
	const refusal = personRefusal(person);
	if (refusal)
		throw APIError.from('FORBIDDEN', {
			code: refusal.code,
			message: `${refusal.message}. ${refusal.suggestion}`,
		});
}

interface Query {
	model: string;
	where: { field: string; value: string }[];
}
interface Reader {
	findOne(query: Query): Promise<unknown>;
	findMany(query: Query): Promise<unknown[]>;
	transaction?(run: (trx: Reader) => Promise<unknown>): Promise<unknown>;
}

const isRow = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

/** A user row with its name held; any other value as it is. */
function heldUser(row: unknown): unknown {
	if (!isRow(row) || typeof row.name !== 'string') return row;
	const name = personName(row.name);
	return name === row.name ? row : { ...row, name };
}

/** A row as Loam reads it: a user, or a session or member joined to its user. */
function heldRow(model: string, row: unknown): unknown {
	if (model === 'user') return heldUser(row);
	if (!isRow(row) || !isRow(row.user)) return row;
	const user = heldUser(row.user);
	return user === row.user ? row : { ...row, user };
}

type UserReader = Pick<Reader, 'findOne'>;

/** Session and owner rows refer to a person by id alone. Use the joined address when available. */
export async function signInPerson(reader: UserReader, id: string, joined?: unknown) {
	const user =
		isRow(joined) && typeof joined.email === 'string'
			? joined
			: await reader.findOne({ model: 'user', where: [{ field: 'id', value: id }] });
	return { id, email: isRow(user) && typeof user.email === 'string' ? user.email : undefined };
}

/**
 * Hold what `adapter` reads, in place: Better Auth keeps an adapter's schema check by the object itself, so a copy would
 * run without it. A list never drops a row, since `allRows` reads a short page as the last; its readers do.
 */
export function holdPeople(adapter: unknown): void {
	const held = adapter as Reader;
	const findOne = held.findOne.bind(held);
	const findMany = held.findMany.bind(held);
	held.findOne = async (query) => {
		const row = await findOne(query);
		if (
			query.model === 'session' &&
			isRow(row) &&
			typeof row.userId === 'string' &&
			personRefusal(await signInPerson({ findOne }, row.userId, row.user))
		)
			return null;
		return heldRow(query.model, row);
	};
	held.findMany = async (query) => (await findMany(query)).map((row) => heldRow(query.model, row));
	const transaction = held.transaction?.bind(held);
	if (transaction) {
		held.transaction = (run) =>
			transaction((trx) => {
				// An adapter may hand a transaction itself, held already.
				if (trx !== held) holdPeople(trx);
				return run(trx);
			});
	}
}
