import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { ERROR_CODE_CATALOG, HOST_ERROR_CODE_PREFIX } from './error-catalog.js';
import {
	type CommandError,
	createError,
	ErrorCodes,
	internalError,
	isCommandError,
	notFoundError,
	rateLimitError,
	timeoutError,
	validationError,
	wrapError,
} from './errors.js';

describe('createError', () => {
	it('creates error with code and message', () => {
		const err = createError('MY_CODE', 'something broke');
		expect(err.code).toBe('MY_CODE');
		expect(err.message).toBe('something broke');
	});

	it('merges optional fields', () => {
		const err = createError('FOO', 'bar', {
			suggestion: 'try again',
			retryable: true,
			details: { key: 'val' },
		});
		expect(err.suggestion).toBe('try again');
		expect(err.retryable).toBe(true);
		expect(err.details).toEqual({ key: 'val' });
	});

	it('returns plain object without extra properties when no options given', () => {
		const err = createError('X', 'Y');
		expect(Object.keys(err).sort()).toEqual(['code', 'message']);
	});
});

describe('validationError', () => {
	it('uses VALIDATION_ERROR code', () => {
		const err = validationError('bad input');
		expect(err.code).toBe(ErrorCodes.VALIDATION_ERROR);
		expect(err.message).toBe('bad input');
		expect(err.retryable).toBe(false);
		expect(err.suggestion).toBeDefined();
	});

	it('includes details when provided', () => {
		const err = validationError('missing field', { field: 'name' });
		expect(err.details).toEqual({ field: 'name' });
	});
});

describe('notFoundError', () => {
	it('formats resource type and id in message', () => {
		const err = notFoundError('User', '42');
		expect(err.code).toBe(ErrorCodes.NOT_FOUND);
		expect(err.message).toContain('User');
		expect(err.message).toContain('42');
		expect(err.retryable).toBe(false);
		expect(err.details).toEqual({ resourceType: 'User', resourceId: '42' });
	});

	it('lowercases resource type in suggestion', () => {
		const err = notFoundError('Document', 'abc');
		expect(err.suggestion).toContain('document');
	});
});

describe('rateLimitError', () => {
	it('includes retry time when provided', () => {
		const err = rateLimitError(60);
		expect(err.code).toBe(ErrorCodes.RATE_LIMITED);
		expect(err.suggestion).toContain('60');
		expect(err.retryable).toBe(true);
		expect(err.details).toEqual({ retryAfterSeconds: 60 });
		// The same wait as the suggestion, in milliseconds (spec/recovery.md, "Engine errors").
		expect(err.recovery).toEqual({ kind: 'retry', afterMs: 60_000 });
	});

	it('uses generic suggestion without retry time', () => {
		const err = rateLimitError();
		expect(err.suggestion).toContain('Wait');
		expect(err.details).toBeUndefined();
		expect(err.recovery).toEqual({ kind: 'retry' });
	});

	it('rounds a wait up to a whole millisecond, so it is never shorter than the suggestion', () => {
		expect(rateLimitError(0.0001).recovery).toEqual({ kind: 'retry', afterMs: 1 });
		expect(rateLimitError(0.0015).recovery).toEqual({ kind: 'retry', afterMs: 2 });
	});

	it('treats a zero wait as unknown', () => {
		const err = rateLimitError(0);
		expect(err.suggestion).toBe('Wait a moment and try again');
		expect(err.details).toBeUndefined();
		expect(err.recovery).toEqual({ kind: 'retry' });
	});

	it.each([-5, Infinity])(
		'falls back to a plain retry for a wait of %s, which afterMs cannot carry',
		(seconds) => {
			const err = rateLimitError(seconds);
			expect(err.recovery).toEqual({ kind: 'retry' });
			expect(err.retryable).toBe(true);
			expect(err.details).toEqual({ retryAfterSeconds: seconds });
		}
	);
});

describe('recovery on the other helpers', () => {
	it('is set by none of validation, not found, timeout and internal', () => {
		for (const err of [
			validationError('bad input'),
			notFoundError('User', '42'),
			timeoutError('fetchData', 5000),
			internalError('boom'),
		]) {
			expect(err, err.code).not.toHaveProperty('recovery');
		}
	});
});

describe('timeoutError', () => {
	it('includes operation name and timeout in message', () => {
		const err = timeoutError('fetchData', 5000);
		expect(err.code).toBe(ErrorCodes.TIMEOUT);
		expect(err.message).toContain('fetchData');
		expect(err.message).toContain('5000');
		expect(err.retryable).toBe(true);
		expect(err.details).toEqual({ operationName: 'fetchData', timeoutMs: 5000 });
	});
});

describe('internalError', () => {
	it('creates internal error with message', () => {
		const err = internalError('something went wrong');
		expect(err.code).toBe(ErrorCodes.INTERNAL_ERROR);
		expect(err.message).toBe('something went wrong');
		expect(err.retryable).toBe(true);
	});

	it('attaches cause when provided', () => {
		const cause = new Error('root cause');
		const err = internalError('wrapped', cause);
		expect(err.cause).toBe(cause);
	});

	it('never serializes a native cause', () => {
		const cause = Object.assign(new Error('ENOENT: no such file'), {
			code: 'ENOENT',
			path: '/srv/app/.secrets',
		});
		const err = internalError('Could not load settings', cause);

		expect(Object.keys(err)).not.toContain('cause');
		expect(JSON.stringify(err)).not.toContain('.secrets');
		expect({ ...err }).not.toHaveProperty('cause');
	});
});

describe('wrapError', () => {
	it('returns CommandError unchanged (idempotent)', () => {
		const original: CommandError = {
			code: 'CUSTOM',
			message: 'already wrapped',
			suggestion: 'do nothing',
		};
		const wrapped = wrapError(original);
		expect(wrapped).toBe(original);
	});

	it('wraps Error instances without putting the stack or the Error in the result', () => {
		const err = new Error('native error');
		const wrapped = wrapError(err);
		expect(wrapped).toEqual({
			code: ErrorCodes.INTERNAL_ERROR,
			message: 'native error',
			suggestion: 'Please try again. If this persists, contact support.',
			retryable: true,
		});
		expect(wrapped).not.toBeInstanceOf(Error);
		expect(wrapped.details).toBeUndefined();
		expect(wrapped.cause).toBeUndefined();
		expect(JSON.stringify(wrapped)).not.toContain('at ');
	});

	it('keeps the stack on a non-enumerable property for logging', () => {
		const err = new Error('native error');
		const wrapped = wrapError(err);
		expect(Object.keys(wrapped)).not.toContain('stack');
		expect((wrapped as CommandError & { stack?: string }).stack).toBe(err.stack);
	});

	it('wraps Node system errors without their errno, syscall or path fields', () => {
		const systemError = Object.assign(
			new Error("ENOENT: no such file or directory, open '/srv/app/.secrets'"),
			{ errno: -2, code: 'ENOENT', syscall: 'open', path: '/srv/app/.secrets' }
		);
		const wrapped = wrapError(systemError);

		expect(wrapped).not.toBe(systemError);
		expect(wrapped.code).toBe('ENOENT');
		expect(Object.keys(wrapped).sort()).toEqual(['code', 'message', 'retryable', 'suggestion']);
		expect(JSON.parse(JSON.stringify(wrapped))).not.toHaveProperty('path');
		expect(JSON.parse(JSON.stringify(wrapped))).not.toHaveProperty('syscall');
	});

	it('replaces a system error message, which holds the path, with one naming the code', () => {
		const systemError = Object.assign(
			new Error("ENOENT: no such file or directory, open '/srv/app/.secrets'"),
			{ errno: -2, code: 'ENOENT', syscall: 'open', path: '/srv/app/.secrets' }
		);
		const wrapped = wrapError(systemError);

		expect(wrapped.message).toBe('A system error occurred: ENOENT (no such file or directory)');
		expect(JSON.stringify(wrapped)).not.toContain('/srv/app');
		expect(wrapped.suggestion).toBe('Please try again. If this persists, contact support.');
	});

	it('detects real Node system errors', async () => {
		const { readFile } = await import('node:fs/promises');
		const missing = '/nonexistent-afd-dir/secret-file.txt';
		const thrown = await readFile(missing).catch((error: unknown) => error);

		const wrapped = wrapError(thrown);

		expect(wrapped.code).toBe('ENOENT');
		expect(wrapped.message).not.toContain('secret-file');
	});

	it('uses the code alone for an uncommon system error code', () => {
		const wrapped = wrapError(
			Object.assign(new Error('EFOO: odd failure at /srv/app/data'), {
				code: 'EFOO',
				syscall: 'read',
			})
		);
		expect(wrapped).toMatchObject({ code: 'EFOO', message: 'A system error occurred: EFOO' });
	});

	it('recognizes common system codes without errno or syscall', () => {
		const wrapped = wrapError(
			Object.assign(new Error("EACCES: permission denied, open '/etc/shadow'"), {
				code: 'EACCES',
			})
		);
		expect(wrapped.message).toBe('A system error occurred: EACCES (permission denied)');
	});

	it('keeps the message of errors whose codes are not system error codes', () => {
		for (const code of ['ERROR', 'EXPECTED', 'ERR_INVALID_ARG_TYPE', 'TOKEN_EXPIRED', 'enoent']) {
			const wrapped = wrapError(Object.assign(new Error('Keep this message'), { code }));
			expect(wrapped).toMatchObject({ code, message: 'Keep this message' });
		}
	});

	it('keeps the code, suggestion and retryable of structured Error subclasses', () => {
		class ProviderError extends Error {
			readonly code = 'TOKEN_EXPIRED';
			readonly suggestion = 'Sign in again to continue';
			readonly retryable = false;
		}
		expect(wrapError(new ProviderError('Session has expired'))).toEqual({
			code: 'TOKEN_EXPIRED',
			message: 'Session has expired',
			suggestion: 'Sign in again to continue',
			retryable: false,
		});
	});

	it('keeps a cause only when it is a CommandError', () => {
		const commandCause: CommandError = { code: 'UPSTREAM', message: 'Upstream failed' };
		expect(wrapError(new Error('outer', { cause: commandCause })).cause).toBe(commandCause);
		expect(wrapError(new Error('outer', { cause: new Error('inner') })).cause).toBeUndefined();
		expect(wrapError(new Error('outer', { cause: 'text' })).cause).toBeUndefined();
	});

	it('wraps non-Error values as strings', () => {
		const wrapped = wrapError('string error');
		expect(wrapped.code).toBe(ErrorCodes.UNKNOWN_ERROR);
		expect(wrapped.message).toBe('string error');
	});

	it('wraps numbers as strings', () => {
		const wrapped = wrapError(404);
		expect(wrapped.message).toBe('404');
	});

	it('wraps null as string', () => {
		const wrapped = wrapError(null);
		expect(wrapped.message).toBe('null');
	});
});

describe('ErrorCodes', () => {
	it('includes COMMAND_EXECUTION_ERROR', () => {
		expect(ErrorCodes.COMMAND_EXECUTION_ERROR).toBe('COMMAND_EXECUTION_ERROR');
	});

	it('matches spec/vectors/error-codes.json on code, retryable, profile and hostPrefix', () => {
		const vector = JSON.parse(
			readFileSync(new URL('../../../spec/vectors/error-codes.json', import.meta.url), 'utf8')
		) as {
			hostPrefix: string;
			codes: Array<{ code: string; retryable: boolean | 'varies'; profile: string }>;
		};
		expect(Object.keys(ErrorCodes)).toEqual(vector.codes.map((entry) => entry.code));
		for (const [name, value] of Object.entries(ErrorCodes)) expect(value).toBe(name);
		// The vector also carries each code's group and summary, which become comments.
		expect(ERROR_CODE_CATALOG).toEqual(
			vector.codes.map(({ code, retryable, profile }) => ({ code, retryable, profile }))
		);
		expect(HOST_ERROR_CODE_PREFIX).toBe(vector.hostPrefix);
		for (const entry of vector.codes) {
			expect(entry.code.startsWith(HOST_ERROR_CODE_PREFIX)).toBe(false);
		}
		// Core error factories honor the catalog's retryability.
		const byCode = new Map(vector.codes.map((entry) => [entry.code, entry]));
		expect(validationError('bad').retryable).toBe(byCode.get('VALIDATION_ERROR')?.retryable);
		expect(notFoundError('Doc', '1').retryable).toBe(byCode.get('NOT_FOUND')?.retryable);
		expect(rateLimitError(10).retryable).toBe(byCode.get('RATE_LIMITED')?.retryable);
		expect(timeoutError('op', 100).retryable).toBe(byCode.get('TIMEOUT')?.retryable);
	});
});

describe('isCommandError', () => {
	it('returns true for valid CommandError objects', () => {
		expect(isCommandError({ code: 'ERR', message: 'msg' })).toBe(true);
	});

	it('returns true for errors with extra fields', () => {
		expect(
			isCommandError({ code: 'ERR', message: 'msg', suggestion: 'try again', retryable: true })
		).toBe(true);
	});

	it('returns false for null', () => {
		expect(isCommandError(null)).toBe(false);
	});

	it('returns false for undefined', () => {
		expect(isCommandError(undefined)).toBe(false);
	});

	it('returns false for primitives', () => {
		expect(isCommandError('string')).toBe(false);
		expect(isCommandError(42)).toBe(false);
		expect(isCommandError(true)).toBe(false);
	});

	it('returns false for objects missing code', () => {
		expect(isCommandError({ message: 'msg' })).toBe(false);
	});

	it('returns false for objects missing message', () => {
		expect(isCommandError({ code: 'ERR' })).toBe(false);
	});

	it('returns false when code is not a string', () => {
		expect(isCommandError({ code: 42, message: 'msg' })).toBe(false);
	});

	it('returns false when message is not a string', () => {
		expect(isCommandError({ code: 'ERR', message: 42 })).toBe(false);
	});

	it('returns false for Error instances that carry a string code', () => {
		const systemError = Object.assign(new Error('ENOENT: no such file'), {
			code: 'ENOENT',
			path: '/etc/secret',
		});
		expect(isCommandError(systemError)).toBe(false);
	});

	it('returns false for Error objects from another realm', () => {
		const foreign: unknown = runInNewContext(
			"Object.assign(new Error('permission denied'), { code: 'EACCES' })"
		);
		expect(foreign instanceof Error).toBe(false);
		expect(isCommandError(foreign)).toBe(false);
		expect(Object.keys(wrapError(foreign))).not.toContain('stack');
	});
});
