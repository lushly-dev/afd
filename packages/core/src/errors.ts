/**
 * @fileoverview Error types for AFD commands
 *
 * Errors should be actionable - they tell the user what went wrong
 * AND what they can do about it.
 */

/**
 * The step a failed command's `suggestion` describes, in a form a program can follow and a test
 * can check (`spec/recovery.md`). It sits beside the prose `suggestion`, never in its place.
 *
 * - `call`: call `command` next; with `thenRetry`, repeat the failed call once it succeeds.
 * - `fix-input`: call the same command again with `input`'s values, choosing the `needs` fields.
 * - `retry`: call the same command again unchanged, after `afterMs`; the error is `retryable`.
 * - `external`: a step outside the command surface, described only in the suggestion.
 * - `stop`: no step makes the call succeed; do something else.
 *
 * @example
 * ```typescript
 * failure({
 *   code: 'ALREADY_CLAIMED',
 *   message: 'Issue #205 is claimed by fix/client-timeout',
 *   suggestion: "Take another issue from issue-check's dispatchable list",
 *   recovery: { kind: 'call', command: 'issue-check' },
 * });
 * ```
 */
export type Recovery =
	| {
			kind: 'call';
			/** The command to call next, by its registered name; one the caller can call. */
			command: string;
			/** Arguments known to work. A field the caller must decide goes in `needs`. */
			input?: Record<string, unknown>;
			/** Top-level input fields the caller must choose. */
			needs?: string[];
			/** Once `command` succeeds, repeat the failed call unchanged. */
			thenRetry?: boolean;
	  }
	| {
			kind: 'fix-input';
			/** Replacement values for the failed call's input. */
			input?: Record<string, unknown>;
			/** Input fields the caller must choose new values for. */
			needs?: string[];
	  }
	| {
			kind: 'retry';
			/** Wait at least this many milliseconds (0 to 2^53 − 1) before repeating the call. */
			afterMs?: number;
	  }
	| { kind: 'external' }
	| { kind: 'stop' };

/** The kinds of {@link Recovery}, in `spec/recovery.md` order. */
export const RECOVERY_KINDS = ['call', 'fix-input', 'retry', 'external', 'stop'] as const;

/** What the caller does next: one of {@link RECOVERY_KINDS}. */
type RecoveryKind = Recovery['kind'];

/** The members each kind of recovery may have (`spec/recovery.md`, rule 4). */
const RECOVERY_MEMBERS: Readonly<Record<RecoveryKind, readonly string[]>> = {
	call: ['kind', 'command', 'input', 'needs', 'thenRetry'],
	'fix-input': ['kind', 'input', 'needs'],
	retry: ['kind', 'afterMs'],
	external: ['kind'],
	stop: ['kind'],
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether `value` is a {@link Recovery} as `spec/schema/error.json`'s `$defs/recovery`
 * defines it: a known kind, only that kind's members, none of them `null`, each of the right type
 * and in range, and a `fix-input` that sets `input` or `needs`. A reader treats an error whose
 * recovery fails this check as having none, and still reads its `suggestion` (rule 7), so new
 * kinds and members may arrive without a breaking change.
 */
export function isCommandRecovery(value: unknown): value is Recovery {
	if (!isPlainRecord(value)) return false;
	const kind = value.kind;
	if (typeof kind !== 'string' || !Object.hasOwn(RECOVERY_MEMBERS, kind)) return false;
	const allowed = RECOVERY_MEMBERS[kind as RecoveryKind];
	for (const [key, member] of Object.entries(value)) {
		// An unset member is omitted; `undefined` is how JavaScript spells omitted.
		if (member === undefined) continue;
		if (!allowed.includes(key) || member === null) return false;
	}
	const { command, input, needs, thenRetry, afterMs } = value;
	if (kind === 'call' && !(typeof command === 'string' && command.length > 0)) return false;
	if (input !== undefined) {
		if (!isPlainRecord(input) || Object.keys(input).length === 0 || 'confirm' in input) {
			return false;
		}
	}
	if (needs !== undefined) {
		if (!Array.isArray(needs) || needs.length === 0) return false;
		if (!needs.every((field) => typeof field === 'string' && field.length > 0)) return false;
		if (new Set(needs).size !== needs.length) return false;
	}
	if (thenRetry !== undefined && typeof thenRetry !== 'boolean') return false;
	if (afterMs !== undefined && !(Number.isSafeInteger(afterMs) && (afterMs as number) >= 0)) {
		return false;
	}
	return kind !== 'fix-input' || input !== undefined || needs !== undefined;
}

/**
 * The error as a reader sees it (`spec/recovery.md`, rule 7): every `recovery` that fails
 * {@link isCommandRecovery} removed, on the error and on each `cause`. Everything else is kept.
 */
export function withReadableRecovery(error: CommandError): CommandError {
	const { recovery, cause, ...rest } = error;
	const read: CommandError = { ...rest };
	if (recovery !== undefined && isCommandRecovery(recovery)) read.recovery = recovery;
	if (cause !== undefined) {
		read.cause = isCommandError(cause) ? withReadableRecovery(cause) : cause;
	}
	return read;
}

/**
 * Standard error structure for command failures.
 *
 * All errors should be actionable - users should know what to do next.
 *
 * @example
 * ```typescript
 * const error: CommandError = {
 *   code: 'RATE_LIMITED',
 *   message: 'API rate limit exceeded',
 *   suggestion: 'Wait 60 seconds and try again, or upgrade to a higher tier',
 *   retryable: true,
 *   details: { retryAfterSeconds: 60 }
 * };
 * ```
 */
export interface CommandError {
	/**
	 * Machine-readable error code.
	 *
	 * Use SCREAMING_SNAKE_CASE for consistency.
	 * Should be unique within your application.
	 *
	 * @example 'DOCUMENT_NOT_FOUND', 'VALIDATION_ERROR', 'RATE_LIMITED'
	 */
	code: string;

	/**
	 * Human-readable error message.
	 *
	 * Should be clear and concise, describing what went wrong.
	 */
	message: string;

	/**
	 * What the user can do about this error.
	 *
	 * This is the most important field for UX - it turns an error
	 * from a dead-end into a recoverable situation.
	 *
	 * @example "Check the document ID and try again"
	 * @example "Wait 60 seconds and retry"
	 * @example "Contact support if this persists"
	 */
	suggestion?: string;

	/**
	 * Whether retrying the same request might succeed.
	 *
	 * - `true`: Transient error, retry may work (rate limits, timeouts)
	 * - `false`: Permanent error, retry won't help (not found, validation)
	 * - `undefined`: Unknown, treat as non-retryable
	 */
	retryable?: boolean;

	/**
	 * The step `suggestion` describes, structured so a program can follow it and a test can
	 * check it (`spec/recovery.md`). Set `suggestion` too: agents read the prose. A value read
	 * from the wire is unchecked until it passes {@link isCommandRecovery}: `McpClient` drops one
	 * that fails (rule 7), and {@link withReadableRecovery} does the same for any error.
	 */
	recovery?: Recovery;

	/**
	 * Additional technical details for debugging.
	 *
	 * Request IDs, timestamps, resource identifiers, etc. Details are sent to
	 * the caller, so avoid sensitive information: stack traces belong here only
	 * in development (`devMode`).
	 */
	details?: Record<string, unknown>;

	/**
	 * The `CommandError` that caused this error, if any.
	 *
	 * Serialized causes are always `CommandError`s. The core helpers never put a
	 * native `Error` here as an enumerable property: `wrapError()` keeps only a
	 * `CommandError` cause, and `internalError()` attaches its `Error` cause
	 * non-enumerably, so it is available to in-process logging but never
	 * serialized. The `Error` type is kept for compatibility.
	 */
	cause?: CommandError | Error;
}

// ═══════════════════════════════════════════════════════════════════════════════
// STANDARD ERROR CODES
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Standard error codes for common scenarios.
 *
 * Use these for consistency across AFD applications. This is the shared
 * catalog from `spec/error-codes.md`: Python, Rust and C++ define the same
 * codes, all written by `scripts/generate-error-codes.mjs` from `spec/vectors/error-codes.json`.
 * Transport-specific codes, such as `HTTP_<status>`, are listed in the spec but not here.
 * `OUTCOME_UNKNOWN`, which a client also sends for a lost answer, is here as the idempotency
 * step's code.
 */
export const ErrorCodes = {
	// BEGIN error codes generated (constants) by scripts/generate-error-codes.mjs
	// Validation
	/** Input failed schema or semantic validation. */
	VALIDATION_ERROR: 'VALIDATION_ERROR',
	/** Input value is invalid for the operation. */
	INVALID_INPUT: 'INVALID_INPUT',
	/** A required input field was omitted. */
	MISSING_REQUIRED_FIELD: 'MISSING_REQUIRED_FIELD',
	/** An input value does not match its expected format. */
	INVALID_FORMAT: 'INVALID_FORMAT',

	// Resources
	/** The requested resource was not found. */
	NOT_FOUND: 'NOT_FOUND',
	/** A resource with the same identity already exists. */
	ALREADY_EXISTS: 'ALREADY_EXISTS',
	/** The operation conflicts with the resource's current state. */
	CONFLICT: 'CONFLICT',

	// Application auth
	/** The caller is not authenticated. */
	UNAUTHORIZED: 'UNAUTHORIZED',
	/** The authenticated caller lacks permission for the operation. */
	FORBIDDEN: 'FORBIDDEN',
	/** The caller's authentication token has expired. */
	TOKEN_EXPIRED: 'TOKEN_EXPIRED',

	// Rate limiting
	/** The caller exceeded the allowed request rate. */
	RATE_LIMITED: 'RATE_LIMITED',
	/** The caller exceeded an allocated usage quota. */
	QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',

	// Network and service
	/** A downstream dependency or service is unavailable. */
	SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
	/** The operation exceeded its deadline. */
	TIMEOUT: 'TIMEOUT',
	/** A network connection could not be established or was lost. */
	CONNECTION_ERROR: 'CONNECTION_ERROR',

	// Internal
	/** An unexpected internal failure occurred. */
	INTERNAL_ERROR: 'INTERNAL_ERROR',
	/** The requested capability is not implemented. */
	NOT_IMPLEMENTED: 'NOT_IMPLEMENTED',
	/** An unclassified error occurred. */
	UNKNOWN_ERROR: 'UNKNOWN_ERROR',

	// Commands
	/** No registered command matches the requested name. */
	COMMAND_NOT_FOUND: 'COMMAND_NOT_FOUND',
	/** Command arguments were malformed or incompatible. */
	INVALID_COMMAND_ARGS: 'INVALID_COMMAND_ARGS',
	/** Command execution was cancelled before completion. */
	COMMAND_CANCELLED: 'COMMAND_CANCELLED',
	/** A command handler threw or crashed instead of returning a result. */
	COMMAND_EXECUTION_ERROR: 'COMMAND_EXECUTION_ERROR',

	// Routing and access
	/** The command exists but is not exposed to the calling interface. */
	COMMAND_NOT_EXPOSED: 'COMMAND_NOT_EXPOSED',
	/** The command exists but is not available in the active context. */
	COMMAND_NOT_IN_CONTEXT: 'COMMAND_NOT_IN_CONTEXT',
	/** A client's allow-list does not include the command. */
	COMMAND_NOT_ALLOWED: 'COMMAND_NOT_ALLOWED',
	/** An in-process client was asked for a command it cannot call. */
	UNKNOWN_TOOL: 'UNKNOWN_TOOL',
	/** A grouped tool's action matches more than one command. */
	AMBIGUOUS_ACTION: 'AMBIGUOUS_ACTION',
	/** A grouped tool was called without a valid `action`. */
	INVALID_GROUPED_CALL: 'INVALID_GROUPED_CALL',

	// Contexts (spec/contexts.md)
	/** Entering or exiting a context needs a session. */
	SESSION_REQUIRED: 'SESSION_REQUIRED',
	/** The requested context is not configured. */
	CONTEXT_NOT_FOUND: 'CONTEXT_NOT_FOUND',
	/** The context stack is full. */
	CONTEXT_DEPTH_EXCEEDED: 'CONTEXT_DEPTH_EXCEEDED',

	// Batch and pipeline
	/** The batch envelope is malformed or empty. */
	INVALID_BATCH_REQUEST: 'INVALID_BATCH_REQUEST',
	/** The batch deadline passed before the command finished. */
	BATCH_TIMEOUT: 'BATCH_TIMEOUT',
	/** A batch stopped after a failure before running the command. */
	COMMAND_SKIPPED: 'COMMAND_SKIPPED',
	/** The pipeline envelope is malformed. */
	INVALID_PIPELINE_REQUEST: 'INVALID_PIPELINE_REQUEST',
	/** The pipeline deadline passed. */
	PIPELINE_TIMEOUT: 'PIPELINE_TIMEOUT',
	/** The request uses an option this build does not support. */
	UNSUPPORTED_OPTION: 'UNSUPPORTED_OPTION',

	// Streaming (spec/streaming.md)
	/** The caller aborted the stream. */
	STREAM_ABORTED: 'STREAM_ABORTED',
	/** The stream deadline passed. */
	STREAM_TIMEOUT: 'STREAM_TIMEOUT',
	/** The stream executor failed outside the command. */
	STREAM_ERROR: 'STREAM_ERROR',
	/** A stream ended without a complete or error chunk. */
	STREAM_ENDED_UNEXPECTEDLY: 'STREAM_ENDED_UNEXPECTEDLY',
	/** A streamed command failed without an error of its own. */
	COMMAND_FAILED: 'COMMAND_FAILED',

	// Confirmations (spec/confirmations.md)
	/** The command declares a confirmation prompt and the call carried no accepted confirmation. */
	CONFIRMATION_REQUIRED: 'CONFIRMATION_REQUIRED',
	/** The user declined or cancelled the confirmation. */
	CONFIRMATION_DECLINED: 'CONFIRMATION_DECLINED',

	// Approvals (spec/approvals.md)
	/**
	 * The command's approval policy requires a human's approval and the call carried no valid
	 * approval token.
	 */
	APPROVAL_REQUIRED: 'APPROVAL_REQUIRED',
	/**
	 * The command declares an approval policy other than `not-required` and no approval step admitted
	 * the call, so nothing ran: the registry answers it before the handler, with `details.reason`
	 * `no-approval-step` or `admission-mismatch`.
	 */
	APPROVAL_UNAVAILABLE: 'APPROVAL_UNAVAILABLE',

	// Output budgets (spec/output-budgets.md)
	/**
	 * A command's successful result was larger than the call's output budget
	 * (`spec/output-budgets.md`, B5): a read fails with it, a mutation keeps its result and carries
	 * it as a warning's code.
	 */
	OUTPUT_BUDGET_EXCEEDED: 'OUTPUT_BUDGET_EXCEEDED',

	// Authorization scopes (spec/authorization.md)
	/**
	 * The caller's token lacks a scope the call needs, found after routing (`spec/authorization.md`,
	 * M6): `details.scopes` lists every missing scope. Over HTTP the same case is usually an HTTP 403
	 * before dispatch instead.
	 */
	INSUFFICIENT_SCOPE: 'INSUFFICIENT_SCOPE',

	// Tasks (spec/tasks.md)
	/**
	 * A task was still working when the token that started it expired, so it was stopped and
	 * completes with this failure (`spec/tasks.md`): start it again with a new token. Retryable
	 * unless the command is a mutation whose handler started, which may have made its change.
	 */
	TASK_TOKEN_EXPIRED: 'TASK_TOKEN_EXPIRED',

	// App calls (spec/app-calls.md)
	/**
	 * An app's call (the `apps` interface) to a command it may not call: the command does not exist,
	 * does not set `expose.apps`, or the registry's call grant does not grant it
	 * (`spec/app-calls.md`). One answer for every case.
	 */
	CALL_NOT_GRANTED: 'CALL_NOT_GRANTED',

	// Idempotency keys (spec/idempotency.md)
	/**
	 * The idempotency key is already held for a call with another input (`spec/idempotency.md`,
	 * "Errors"), from the registry's idempotency step.
	 */
	IDEMPOTENCY_KEY_REUSED: 'IDEMPOTENCY_KEY_REUSED',
	/**
	 * An earlier call with the same idempotency key and input is still running
	 * (`spec/idempotency.md`, "Errors"), from the registry's idempotency step.
	 */
	IDEMPOTENCY_IN_PROGRESS: 'IDEMPOTENCY_IN_PROGRESS',
	/**
	 * An earlier call may have run and nobody can say whether it was applied: a client's lost answer,
	 * or the idempotency step's never-settled reservation (`spec/idempotency.md`).
	 */
	OUTCOME_UNKNOWN: 'OUTCOME_UNKNOWN',
	// END error codes generated (constants)
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

// ═══════════════════════════════════════════════════════════════════════════════
// ERROR FACTORY FUNCTIONS
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Create a CommandError with standard fields.
 */
export function createError(
	code: string,
	message: string,
	options?: Omit<CommandError, 'code' | 'message'>
): CommandError {
	return {
		code,
		message,
		...options,
	};
}

/**
 * Create a validation error.
 */
export function validationError(message: string, details?: Record<string, unknown>): CommandError {
	return createError(ErrorCodes.VALIDATION_ERROR, message, {
		suggestion: 'Check the input and try again',
		retryable: false,
		details,
	});
}

/**
 * Create a not found error.
 */
export function notFoundError(resourceType: string, resourceId: string): CommandError {
	return createError(ErrorCodes.NOT_FOUND, `${resourceType} with ID '${resourceId}' not found`, {
		suggestion: `Verify the ${resourceType.toLowerCase()} ID exists and try again`,
		retryable: false,
		details: { resourceType, resourceId },
	});
}

/**
 * Create a rate limit error. Its recovery is `retry`, waiting `retryAfterSeconds` when given
 * (`spec/recovery.md`, "Engine errors").
 */
export function rateLimitError(retryAfterSeconds?: number): CommandError {
	const suggestion = retryAfterSeconds
		? `Wait ${retryAfterSeconds} seconds and try again`
		: 'Wait a moment and try again';
	// A wait the recovery can carry: a whole number of milliseconds in range, rounded up, so the wait is never shorter than the suggestion's.
	const afterMs = retryAfterSeconds ? Math.ceil(retryAfterSeconds * 1000) : undefined;
	const recovery: Recovery =
		afterMs !== undefined && Number.isSafeInteger(afterMs) && afterMs >= 0
			? { kind: 'retry', afterMs }
			: { kind: 'retry' };

	return createError(ErrorCodes.RATE_LIMITED, 'Rate limit exceeded', {
		suggestion,
		retryable: true,
		recovery,
		details: retryAfterSeconds ? { retryAfterSeconds } : undefined,
	});
}

/**
 * Create a timeout error.
 */
export function timeoutError(operationName: string, timeoutMs: number): CommandError {
	return createError(
		ErrorCodes.TIMEOUT,
		`Operation '${operationName}' timed out after ${timeoutMs}ms`,
		{
			suggestion: 'Try again with a simpler request or contact support if this persists',
			retryable: true,
			details: { operationName, timeoutMs },
		}
	);
}

const DEFAULT_SUGGESTION = 'Please try again. If this persists, contact support.';

/** Define a property that in-process code can read but that is never serialized or spread. */
function defineHidden(target: object, key: string, value: unknown): void {
	Object.defineProperty(target, key, {
		value,
		enumerable: false,
		writable: true,
		configurable: true,
	});
}

/**
 * Create an internal error (use sparingly - prefer specific errors).
 *
 * The `cause` is attached as a non-enumerable property: `error.cause` still
 * returns it for in-process logging, but it is never serialized, so a native
 * error's own fields (such as a Node system error's `path`) cannot reach the
 * caller.
 */
export function internalError(message: string, cause?: Error): CommandError {
	const error = createError(ErrorCodes.INTERNAL_ERROR, message, {
		suggestion: DEFAULT_SUGGESTION,
		retryable: true,
	});
	if (cause !== undefined) {
		defineHidden(error, 'cause', cause);
	}
	return error;
}

/**
 * Common POSIX error codes that Node system errors carry, with a generic
 * description. Their messages name the file, directory or address involved.
 */
const SYSTEM_ERROR_DESCRIPTIONS: Readonly<Record<string, string>> = {
	EACCES: 'permission denied',
	EADDRINUSE: 'address already in use',
	EADDRNOTAVAIL: 'address not available',
	EAGAIN: 'resource temporarily unavailable',
	EBADF: 'bad file descriptor',
	EBUSY: 'resource busy or locked',
	ECONNABORTED: 'connection aborted',
	ECONNREFUSED: 'connection refused',
	ECONNRESET: 'connection reset by peer',
	EEXIST: 'file already exists',
	EHOSTUNREACH: 'host is unreachable',
	EISDIR: 'illegal operation on a directory',
	ELOOP: 'too many symbolic links',
	EMFILE: 'too many open files',
	ENAMETOOLONG: 'name too long',
	ENETUNREACH: 'network is unreachable',
	ENFILE: 'too many open files in the system',
	ENOENT: 'no such file or directory',
	ENOSPC: 'no space left on device',
	ENOTDIR: 'not a directory',
	ENOTEMPTY: 'directory not empty',
	ENOTFOUND: 'host not found',
	EPERM: 'operation not permitted',
	EPIPE: 'broken pipe',
	EROFS: 'read-only file system',
	ETIMEDOUT: 'operation timed out',
	EXDEV: 'cross-device link not permitted',
};

/**
 * Whether an error with this `code` is a Node system error (`ENOENT`,
 * `EACCES`, ...): an `E`-prefixed code with Node's `errno` or `syscall`
 * field, or one of the common codes above.
 */
function isSystemError(code: string, fields: { errno?: unknown; syscall?: unknown }): boolean {
	if (!/^E[A-Z0-9_]+$/.test(code)) return false;
	return (
		typeof fields.errno === 'number' ||
		typeof fields.syscall === 'string' ||
		Object.hasOwn(SYSTEM_ERROR_DESCRIPTIONS, code)
	);
}

/** A message naming a system error's code, never the path or address its own message holds. */
function systemErrorMessage(code: string): string {
	const description = Object.hasOwn(SYSTEM_ERROR_DESCRIPTIONS, code)
		? SYSTEM_ERROR_DESCRIPTIONS[code]
		: undefined;
	return description
		? `A system error occurred: ${code} (${description})`
		: `A system error occurred: ${code}`;
}

/**
 * Whether a value is a native `Error`, including one from another realm.
 */
function isNativeError(value: unknown): value is Error {
	return value instanceof Error || Object.prototype.toString.call(value) === '[object Error]';
}

/**
 * Wrap an unknown error in a CommandError.
 *
 * - A `CommandError` is returned unchanged.
 * - A native `Error` becomes a new plain `CommandError` built only from its
 *   `message` and, when present and correctly typed, its own `code`,
 *   `suggestion` and `retryable` fields, so structured errors such as
 *   `AuthAdapterError` keep their code. Every other field, such as a Node
 *   system error's `errno`, `syscall` and `path`, is dropped. A Node system
 *   error (an `E`-prefixed `code` such as `ENOENT` or `EACCES`, with `errno`
 *   or `syscall`, or a common POSIX code) also gets a generic message naming
 *   its code, such as `A system error occurred: ENOENT (no such file or
 *   directory)`, because its own message contains the path. `cause` is set
 *   only when the error's cause is itself a `CommandError`. The stack is never
 *   put in `details`: it is kept on a non-enumerable `stack` property for
 *   logging, and is not serialized.
 * - Any other value becomes `UNKNOWN_ERROR` with its string form as the message.
 */
export function wrapError(error: unknown): CommandError {
	if (isCommandError(error)) {
		return error;
	}

	if (isNativeError(error)) {
		const fields = error as Error & {
			code?: unknown;
			errno?: unknown;
			syscall?: unknown;
			suggestion?: unknown;
			retryable?: unknown;
		};
		const code =
			typeof fields.code === 'string' && fields.code.length > 0
				? fields.code
				: ErrorCodes.INTERNAL_ERROR;
		const message = isSystemError(code, fields) ? systemErrorMessage(code) : error.message;
		const wrapped = createError(code, message, {
			suggestion: typeof fields.suggestion === 'string' ? fields.suggestion : DEFAULT_SUGGESTION,
			retryable: typeof fields.retryable === 'boolean' ? fields.retryable : true,
		});
		if (isCommandError(error.cause)) {
			wrapped.cause = error.cause;
		}
		if (error.stack !== undefined) {
			defineHidden(wrapped, 'stack', error.stack);
		}
		return wrapped;
	}

	return createError(ErrorCodes.UNKNOWN_ERROR, String(error), {
		suggestion: DEFAULT_SUGGESTION,
		retryable: true,
	});
}

/**
 * Type guard to check if a value is a CommandError.
 *
 * A CommandError is a plain object with a string `code` and `message`. Native
 * `Error` instances are rejected even when they carry a string `code`, as Node
 * system errors (`ENOENT`, ...) do: they do not serialize as CommandErrors and
 * their own fields can expose file paths. Convert them with `wrapError()`.
 */
export function isCommandError(value: unknown): value is CommandError {
	return (
		typeof value === 'object' &&
		value !== null &&
		!isNativeError(value) &&
		typeof (value as { code?: unknown }).code === 'string' &&
		typeof (value as { message?: unknown }).message === 'string'
	);
}
