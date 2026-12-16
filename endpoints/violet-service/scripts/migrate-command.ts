import {
	describeConnectionTarget,
	getNeonMigrationStatus,
	runNeonMigrations,
} from '../src/storage/migrations.js';

export interface MigrateCommandOptions {
	/** Where the target comes from: VIOLET_NEON_DATABASE_URL, else DATABASE_URL. */
	env: Record<string, string | undefined>;
	/** Arguments after the script; `--check` reads without writing. */
	argv: readonly string[];
	log?: (line: string) => void;
	error?: (line: string) => void;
}

const MAX_CAUSE_DEPTH = 3;

function codeOf(error: unknown): string | undefined {
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === 'string' ? code : undefined;
}

/**
 * The most specific reason an error carries. A refused WebSocket rejects with an ErrorEvent whose
 * message is empty and whose `error` holds the cause, so that cause is read before falling back to
 * the type's name. Anything thrown that is not an object is its own reason.
 */
function reasonOf(error: unknown, depth = 0): { code?: string; message: string } {
	if (typeof error !== 'object' || error === null) return { message: String(error) };
	const { message, error: cause } = error as { message?: unknown; error?: unknown };
	if (typeof message === 'string' && message) return { code: codeOf(error), message };
	if (cause !== undefined && cause !== error && depth < MAX_CAUSE_DEPTH) {
		const inner = reasonOf(cause, depth + 1);
		return { code: codeOf(error) ?? inner.code, message: inner.message };
	}
	const name = error.constructor?.name;
	return { code: codeOf(error), message: typeof name === 'string' && name ? name : 'Error' };
}

/** Every form the connection string's password could be printed in, longest first. */
function secretsOf(connectionString: string): string[] {
	const found = new Set([connectionString]);
	// The password runs from the user's colon to an @: the first one, or the last, as URL parsers read it.
	const authority = /^[a-z][a-z0-9+.-]*:\/\/[^:/?#@]*:/i.exec(connectionString);
	if (authority) {
		const rest = connectionString.slice(authority[0].length);
		const authorityEnd = rest.search(/[/?#]/);
		const inAuthority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
		for (const end of [rest.indexOf('@'), inAuthority.lastIndexOf('@'), rest.lastIndexOf('@')]) {
			if (end > 0) found.add(rest.slice(0, end));
		}
	}
	try {
		const { password } = new URL(connectionString);
		if (password) found.add(password);
	} catch {
		// An unparseable string still has the forms read above.
	}
	for (const secret of [...found]) {
		try {
			found.add(decodeURIComponent(secret));
		} catch {
			// A stray % is not an encoding; the form as written is already listed.
		}
	}
	return [...found].filter(Boolean).sort((a, b) => b.length - a.length);
}

/** An error's code and reason with the connection string and its password taken out. */
export function describeFailure(error: unknown, connectionString: string): string {
	let message: string;
	try {
		const reason = reasonOf(error);
		message = reason.code ? `${reason.code}: ${reason.message}` : reason.message;
	} catch {
		// A getter, proxy or prototype-less object that throws must not turn exit 1 into a crash.
		message = 'unreadable failure';
	}
	const secrets = secretsOf(connectionString);
	for (const secret of secrets) {
		message = message.split(secret).join('[redacted]');
	}
	return message;
}

/**
 * `pnpm -F @lushly-dev/violet-api migrate [--check]`, returning the exit code. It touches only
 * the database the environment names and prints that target without credentials before it
 * connects, so the operator can confirm the branch. A failure is reported the same way, never
 * with the connection string (#5322 tests this against disposable databases).
 */
export async function runMigrateCommand(options: MigrateCommandOptions): Promise<number> {
	const log = options.log ?? ((line: string) => console.log(line));
	const error = options.error ?? ((line: string) => console.error(line));
	const connectionString = options.env.VIOLET_NEON_DATABASE_URL || options.env.DATABASE_URL;
	const checkOnly = options.argv.includes('--check');

	if (!connectionString) {
		error('Set VIOLET_NEON_DATABASE_URL or DATABASE_URL before running migrations.');
		return 1;
	}

	const target = describeConnectionTarget(connectionString);
	log(`Target: ${target}`);

	try {
		if (!checkOnly) {
			await runNeonMigrations(connectionString);
			log('Neon migrations applied successfully.');
			return 0;
		}

		const status = await getNeonMigrationStatus(connectionString);
		log(`Applied: ${status.applied.length ? status.applied.join(', ') : '(none)'}`);
		log(`Pending: ${status.pending.length ? status.pending.join(', ') : '(none)'}`);
		if (status.unknown.length) {
			log(`Applied but not in this checkout: ${status.unknown.join(', ')}`);
		}
		if (status.pending.length) {
			error(
				'Schema is behind this checkout. Run pnpm -F @lushly-dev/violet-api migrate against this target.',
			);
			return 1;
		}
		log('Schema is up to date with this checkout.');
		return 0;
	} catch (failure) {
		error(
			`Migration ${checkOnly ? 'check ' : ''}failed on ${target}: ${describeFailure(failure, connectionString)}`,
		);
		return 1;
	}
}
