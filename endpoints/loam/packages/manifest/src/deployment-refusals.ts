/**
 * @fileoverview A deployment file's or projection's validator errors as refusals.
 */

import { ADMITTED_KEYS } from './_generated/admitted-keys.js';
import { admittedAt, keyOf, suggestKey } from './pointers.js';
import type { DeploymentRefusal } from './types.js';
import { pointerOf, refusesKey, reportedErrors, type ValidatorError } from './validator-errors.js';
import { withMessages } from './validator-messages.js';

const EXPOSE_KEY = /^\/apps\/[^/]+\/(?:commands\/[^/]+\/)?expose\/(apps|mcp|cli)$/;

/** A schema the readers report against: a deployment file of either version, or the projection. */
export type DeploymentSchema =
	| 'deployment'
	| 'deploymentV2'
	| 'deploymentV3'
	| 'deploymentV4'
	| 'deploymentV5'
	| 'projection';

const PROJECT_KEY = /^\/apps\/[^/]+\/projects\/\d+$/;

/** The rows version 2 adds (phase 2 specification, 4.2), by the pointer that failed. */
function versionTwoRow(pointer: string, key: string): Omit<DeploymentRefusal, 'key'> | undefined {
	if (pointer === '/workspace/id') {
		return {
			code: 'DEPLOYMENT_WORKSPACE_INVALID',
			message: `\`${key}\` must be lowercase letters, digits and \`-\`, at most 63, and not a name a deployment's own files use.`,
			suggestion:
				'Choose another id, such as `acme`: `apps`, `assets`, `mounts`, `sandbox`, `p`, `~`, `deployment.json`, `index.html` and `404.html` are reserved.',
		};
	}
	if (pointer === '/site/base_path') {
		return {
			code: 'DEPLOYMENT_BASE_PATH_INVALID',
			message: `\`${key}\` must be a path with both slashes and no \`.\` or \`..\` segment.`,
			suggestion: 'Write it as `/`, or `/loam/`.',
		};
	}
	if (PROJECT_KEY.test(pointer)) {
		return {
			code: 'DEPLOYMENT_PROJECT_INVALID',
			message: `\`${key}\` is not a project slug.`,
			suggestion:
				'A slug is lowercase letters, digits and `-`, at most 63, starting and ending with a letter or digit.',
		};
	}
	return undefined;
}

function deploymentRow(
	pointer: string,
	error: ValidatorError,
	schema: DeploymentSchema
): Omit<DeploymentRefusal, 'key'> {
	const key = keyOf(pointer);
	if (schema !== 'projection') {
		if (pointer === '/deployment_version') {
			return {
				code: 'DEPLOYMENT_VERSION_UNSUPPORTED',
				message: `\`deployment_version\` ${error.message ?? 'is not served'}.`,
				suggestion:
					'This shell reads `deployment_version = 1` to `5`; `3` is needed for `[identity]`, `4` for `[host]`/`[copilot]`, and `5` for `[packs]`.',
			};
		}
		const versionTwo = schema !== 'deployment' ? versionTwoRow(pointer, key) : undefined;
		if (versionTwo) return versionTwo;
		const expose = pointer.match(EXPOSE_KEY)?.[1];
		if (expose) {
			return {
				code: 'DEPLOYMENT_EXPOSE_UNAVAILABLE',
				message:
					expose === 'apps'
						? '`expose.apps` says whether other apps may call one command, so it is set under `commands`, in a version 4 file (phase 5 specification, 7.5, 9.1).'
						: `\`expose.${expose}\` has no surface in phase 1.`,
				suggestion:
					expose === 'apps'
						? 'Set `commands."<name>".expose.apps` with `deployment_version = 4`: `true` for a mounted command other apps may call, `false` to close a native app\'s.'
						: `Set \`${expose} = false\`, or remove it.`,
			};
		}
	}
	const table = ADMITTED_KEYS[
		schema === 'deploymentV3' || schema === 'deploymentV4' || schema === 'deploymentV5'
			? 'deploymentV2'
			: schema
	] as Readonly<Record<string, readonly string[]>>;
	if (refusesKey(error)) {
		const parts = pointer.split('/');
		const name = parts.at(-1) as string;
		return {
			code: 'DEPLOYMENT_INVALID',
			message: `\`${key}\` is not a key here.`,
			suggestion: suggestKey(name, admittedAt(table, parts.slice(0, -1).join('/'))),
		};
	}
	return {
		code: 'DEPLOYMENT_INVALID',
		message: `\`${key}\` ${error.message ?? `fails \`${error.keyword}\``}.`,
		suggestion:
			schema === 'projection'
				? 'Rewrite it with `loam deployment write`.'
				: `Correct \`${key}\`, as ${error.message ?? 'the schema says'}.`,
	};
}

/** The validator's errors, each key once. */
export function deploymentRefusals(
	errors: readonly ValidatorError[],
	schema: DeploymentSchema
): DeploymentRefusal[] {
	return [...reportedErrors(withMessages(errors)).values()].map((error) => {
		const pointer = pointerOf(error);
		return { ...deploymentRow(pointer, error, schema), key: keyOf(pointer) };
	});
}
