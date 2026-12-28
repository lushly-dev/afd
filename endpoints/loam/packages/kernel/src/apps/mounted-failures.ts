/**
 * @fileoverview Mounted instance failure codes and kernel-authored error text (phase 1 spec, section 7; phase 6
 * spec, 8.1; Mail F8, spec §5.1). Kept in its own module so `mounted.ts` stays under the file-size ceiling.
 */

import type { CommandError, CommandResult } from '@lushly-dev/afd-core';
import { kernelFailure, type LoamKernelErrorCode, PAGE_DECIDED } from '../errors.js';

export type MountFailureCode = Extract<
	LoamKernelErrorCode,
	| 'MOUNT_UNREACHABLE'
	| 'MOUNT_UNAUTHORIZED'
	| 'MOUNT_ACCOUNT_UNAVAILABLE'
	| 'MOUNT_KEYCHAIN_MISSING'
	| 'MOUNT_NOT_AFD'
	| 'MOUNT_TIMEOUT'
	| 'MOUNT_RESULT_INVALID'
	| 'MOUNT_TASK_REQUIRED'
	| 'MOUNT_TASK_UNKNOWN'
	| 'RATE_LIMITED'
	| 'REQUEST_NOT_SAME_ORIGIN'
	| 'REQUEST_INVALID'
	| 'REQUEST_TOO_LARGE'
	| 'INSTANCE_UNKNOWN'
	| 'MOUNT_BATCH_REFUSED'
	| 'MOUNT_METHOD_REFUSED'
	| 'MOUNT_COMMAND_NOT_EXPOSED'
	| 'MOUNT_PROJECT_NOT_LISTED'
	| 'MOUNT_SPACE_PINNED'
	| 'MOUNT_SESSION_UNKNOWN'
	| 'MOUNT_LIMIT'
	| 'WORKSPACE_NOT_MEMBER'
	| 'PROJECT_NOT_FOUND'
	| 'PROJECT_ARCHIVED'
	| 'UNAUTHORIZED'
	| 'AGENT_CANNOT_SIGN_IN'
>;

/**
 * `MOUNT_TIMEOUT` for a mutating call the instance was sent (#4944): the server may still finish the work after the
 * deadline, so running it again could do it twice. The caller reads the app's state first, and is not told to retry.
 */
export const MOUNT_TIMEOUT_UNSETTLED = Object.freeze({
	message: 'The instance did not answer in time, and the work may still finish',
	suggestion: "Read the app's state to see whether it finished before running it again",
	retryable: false,
});

/** The kernel's own words for each failure: never a server's or a transport's. */
export const MOUNT_FAILURES: Readonly<
	Record<MountFailureCode, { message: string; suggestion: string; retryable: boolean }>
> = {
	MOUNT_UNREACHABLE: {
		message: 'The instance cannot be reached',
		suggestion: 'Is the instance running? A browser reaches it through the hosted server.',
		retryable: true,
	},
	MOUNT_UNAUTHORIZED: {
		message: 'The instance refused its credential',
		suggestion: "Check the deployment's credential reference; the token itself is never shown.",
		retryable: false,
	},
	MOUNT_ACCOUNT_UNAVAILABLE: {
		message:
			'Loam could not get the private ID that tells the engine which account is asking, so nothing was sent',
		suggestion: 'Run it again. If it keeps failing, restart Loam or ask whoever runs its server.',
		retryable: true,
	},
	MOUNT_KEYCHAIN_MISSING: {
		message: "The instance's keychain token is missing",
		suggestion: "Open Loam → Plugins… and rotate or re-pair this plugin's token",
		retryable: false,
	},
	MOUNT_NOT_AFD: {
		message: 'This server did not answer `afd-help` with a CommandResult',
		suggestion: 'Phase 1 mounts AFD servers; a plain MCP server arrives in phase 5.',
		retryable: false,
	},
	MOUNT_TIMEOUT: {
		message: 'The instance did not answer in time',
		suggestion: 'Retry, or run app-instance-refresh.',
		retryable: true,
	},
	MOUNT_RESULT_INVALID: {
		message: 'The server did not return a CommandResult',
		suggestion: "Report this to the server's owner.",
		retryable: false,
	},
	MOUNT_TASK_REQUIRED: {
		message: 'This command runs only as a task',
		suggestion: 'Start it with task-start',
		retryable: false,
	},
	MOUNT_TASK_UNKNOWN: {
		message: 'The instance does not know this task',
		suggestion: 'Read the app state before starting again.',
		retryable: false,
	},
	RATE_LIMITED: {
		message: 'Too many tasks are held on this instance',
		suggestion: 'Use task-list, and wait for one to finish',
		retryable: true,
	},
	REQUEST_NOT_SAME_ORIGIN: {
		message: 'The hosted server refused a request that did not come from the shell',
		suggestion: 'Reload the shell; only its own page calls a mounted instance.',
		retryable: false,
	},
	REQUEST_INVALID: {
		message: 'The hosted server refused the request as malformed',
		suggestion: 'Reload the shell; if it happens again, report it.',
		retryable: false,
	},
	REQUEST_TOO_LARGE: {
		message: 'The request is over the server’s size limit',
		suggestion:
			"Send a smaller input, or raise the limit it met: the server's own (maxBodyBytes for an AFD server) or, on a hosted Loam, the deployment's request_body_bytes.",
		retryable: false,
	},
	INSTANCE_UNKNOWN: {
		message: 'The hosted server serves no such instance',
		suggestion: "Check the deployment's instances, and that this one is enabled.",
		retryable: false,
	},
	MOUNT_BATCH_REFUSED: {
		message: 'The hosted server takes one message per request',
		suggestion: 'Send one message per request.',
		retryable: false,
	},
	MOUNT_METHOD_REFUSED: {
		message: 'The hosted server does not forward this method',
		suggestion: 'The shell sends only the methods a mounted call needs.',
		retryable: false,
	},
	MOUNT_COMMAND_NOT_EXPOSED: {
		message: 'This command is not exposed to the shell',
		suggestion: 'Ask the deployer to expose it.',
		retryable: false,
	},
	MOUNT_PROJECT_NOT_LISTED: {
		message: 'This instance does not serve this project',
		suggestion: 'Switch to a project this instance serves.',
		retryable: false,
	},
	MOUNT_SPACE_PINNED: {
		message: 'This project is pinned to its own space on this instance',
		suggestion: 'Switch project, or leave out `space` and `spaces`.',
		retryable: false,
	},
	MOUNT_SESSION_UNKNOWN: {
		message: 'The hosted server no longer knows this session',
		suggestion: 'Run it again; the shell starts a new session.',
		retryable: true,
	},
	MOUNT_LIMIT: {
		message: 'Too many calls to mounted instances are in flight',
		suggestion: 'Try again shortly.',
		retryable: true,
	},
	WORKSPACE_NOT_MEMBER: {
		message: 'You are not a member of this workspace',
		suggestion: 'Ask an owner to invite you.',
		retryable: false,
	},
	PROJECT_NOT_FOUND: {
		message: 'No project with this id exists',
		suggestion: 'Run project-list to see the projects you can enter.',
		retryable: false,
	},
	PROJECT_ARCHIVED: {
		message: 'This project is archived, so nothing in it changes',
		suggestion: 'Restore the project with project-restore, or work in another project.',
		retryable: false,
	},
	UNAUTHORIZED: {
		message: 'Authentication required',
		suggestion: 'Sign in again.',
		retryable: false,
	},
	AGENT_CANNOT_SIGN_IN: {
		message: 'An agent never signs in as a person',
		suggestion: 'Sign in again as a person; an agent connects over MCP.',
		retryable: false,
	},
};

export const mountError = (code: MountFailureCode): CommandError & { code: MountFailureCode } => ({
	code,
	...MOUNT_FAILURES[code],
});

const CODES: ReadonlySet<string> = new Set(Object.keys(MOUNT_FAILURES));

/** Every `MountFailureCode`: what a transport's rejection may carry, and the web host's `mount.ts` reads under the relay's mark. */
export const MOUNT_FAILURE_CODES: ReadonlySet<MountFailureCode> =
	CODES as ReadonlySet<MountFailureCode>;

/** Why a discovery was ended, when its app was switched off (#5933). */
export const SWITCHED_OFF = 'switched off';

/**
 * A refresh of `instance` superseded by a change of person (#3861), which installed nothing for the next person, or, as
 * `cancel` says, by its app being switched off (#5933).
 */
export const supersededAnswer = (instance: string, cancel?: AbortSignal): CommandResult<never> =>
	cancel?.reason === SWITCHED_OFF
		? kernelFailure(
				'APP_DISABLED',
				`The app '${instance}' was switched off while it was being discovered`,
				`Enable it with workspace-app-set { instance: "${instance}", enabled: true }`,
				{ details: { [PAGE_DECIDED]: true } }
			)
		: kernelFailure(
				'SESSION_CHANGED',
				'The person signed in changed while this instance was being discovered',
				'Run app-instance-refresh again as the person now signed in.',
				{ retryable: true, details: { [PAGE_DECIDED]: true } }
			);
