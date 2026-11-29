/**
 * @fileoverview The check of Loam's profile: the schema, then the rules of spec/plugin-manifest.md,
 * then Loam's own (phase 1 specification, 2.4). A manifest is untrusted input, so the kernel checks
 * it at load even though `app pack` did. What the schema refuses comes back unmapped, so the page
 * loads the refusal mapping (`refusals.ts`) only when a manifest is refused (#3143); `readManifest` maps it at once.
 */

import { coreRules, type Finding } from './core-rules.js';
import { loamRules, versionKeyFindings } from './loam-rules.js';
import { toRead, toRefusal } from './read-common.js';
import type { ManifestRead, ManifestV4 } from './types.js';
import { validateManifest } from './validate.generated.js';
import { pointerOf, type ValidatorError } from './validator-errors.js';

/** A manifest the schema refused, before `manifestRefused` (`refusals.ts`) maps it to refusals. */
export interface ManifestSchemaErrors {
	ok: false;
	/** The validator's errors, less those a version finding already tells. */
	schemaErrors: ValidatorError[];
	/** The version findings, which lead the refusals. */
	told: Finding[];
	document: unknown;
}

/** `readManifest`'s answer, except that what the schema refuses is left for `manifestRefused` to map. */
export function checkManifest(json: unknown): ManifestRead | ManifestSchemaErrors {
	if (!validateManifest(json)) {
		// A version 1 manifest holding a version 2 key is told the version, whatever the key's shape
		// or what else is wrong: phase 1 refused these keys before it looked inside them.
		const told = versionKeyFindings(json);
		const toldPointers = told.map((finding) => finding.pointer);
		const errors = (validateManifest.errors ?? []).filter((error) => {
			const pointer = pointerOf(error);
			return !toldPointers.some(
				(key) =>
					pointer === key ||
					pointer.startsWith(`${key}/`) ||
					// A `tree` sidebar needs no `command` under version 1, where `tree` was refused first.
					(key === '/ui/surfaces/sidebar/shape' &&
						error.keyword === 'required' &&
						pointer === '/ui/surfaces/sidebar/command')
			);
		});
		return { ok: false, schemaErrors: errors, told, document: json };
	}
	// A well-formed version 2 key under version 1 is told the version, and nothing else: the core's
	// rules would otherwise lead, and a loader reports the first refusal.
	const told = versionKeyFindings(json);
	if (told.length > 0) return { ok: false, refusals: told.map(toRefusal), warnings: [] };
	const manifest = json as ManifestV4;
	const core = coreRules(json as Parameters<typeof coreRules>[0]);
	const loam = loamRules(manifest);
	return toRead(
		manifest,
		[...core.refusals, ...loam.refusals],
		[...core.warnings, ...loam.warnings]
	);
}
