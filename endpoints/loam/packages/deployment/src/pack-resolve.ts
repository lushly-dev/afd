/**
 * @fileoverview Deployment-aware pack resolution (`deployment check` and `deployment write`,
 * phase 5 specification, 9.6, T42, P5-B7). Resolves specialist tools against admitted installed apps,
 * preserves first-holder precedence (D66), verifies imported Shape-2a `{ tool, instance, app }` pins,
 * intersects with deployer `tools_allow` (narrowing only), matches `.mcp.json` candidate connectors
 * against explicit mounted `[apps.<id>]` entries without auto-mounting, and emits sanitized
 * `PackManifestV1` + exact serialized UTF-8 `manifestText` + `manifestSha256` on `ProjectionPackV5`.
 */

import { resolve } from 'node:path';
import {
	type CandidateConnectorV1,
	type PackEntryV1,
	type PackManifestV1,
	type PackPinnedToolV1,
	type PackSpecialistV1,
	type ProjectionPackV5,
	readPackManifest,
} from '@lushly-dev/loam-manifest';
import type { DeploymentFinding, InstanceEffect } from './deployment-analysis.js';
import { checkPackDirectory, connectorInstanceId, type ResolvedPackEffect } from './pack-check.js';
import { sha256 } from './pack-fs.js';

function packRefusal(
	key: string,
	message: string,
	suggestion = 'Fix the pack configuration and re-run `loam deployment check`.'
): DeploymentFinding {
	return { code: 'PACK_INVALID', key, message, suggestion };
}

/** Canonical UTF-8 serialization written to `packs/<id>/pack-manifest.json` and hashed as `manifestSha256`. */
export function serializePackManifest(manifest: PackManifestV1): string {
	return `${JSON.stringify(manifest, null, '\t')}\n`;
}

/**
 * Deployment-aware pack resolution (`deployment check` / `deployment write`, phase 5 specification, 9.6):
 * runs standalone validation, verifies every specialist tool exists on an admitted installed app with
 * `expose.agent !== false`, verifies any imported Shape-2a `{ instance, app }` pin matches the current
 * owner, intersects with deployer `tools_allow[<agentId>]` (narrowing only), pins `{ tool, instance, app }`,
 * matches `.mcp.json` connectors against explicit mounted `[apps.<id>]` entries without auto-mounting,
 * and emits sanitized `PackManifestV1` + exact `manifestText` + lightweight `ProjectionPackV5` with `manifestSha256`.
 */
export async function resolvePackForDeployment(
	packId: string,
	entry: PackEntryV1,
	baseDir: string,
	instances: readonly InstanceEffect[],
	refusedInstances: ReadonlySet<string> = new Set()
): Promise<{
	ok: boolean;
	refusals: DeploymentFinding[];
	warnings: DeploymentFinding[];
	resolved?: ResolvedPackEffect;
}> {
	const packDir = resolve(baseDir, entry.path);
	const keyPrefix = `packs.${packId}`;
	const report = await checkPackDirectory({ dir: packDir, relativeFrom: baseDir });
	const warnings = report.warnings.map((w) => ({ ...w, key: `${keyPrefix}: ${w.key}` }));
	if (
		!report.ok ||
		!report.id ||
		!report.title ||
		!report.version ||
		!report.description ||
		!report.bundleSha256
	) {
		return {
			ok: false,
			refusals: report.refusals.map((r) => ({ ...r, key: `${keyPrefix}: ${r.key}` })),
			warnings,
		};
	}

	const refusals: DeploymentFinding[] = [];
	if (report.id !== packId) {
		refusals.push(
			packRefusal(
				keyPrefix,
				`Deployment names pack \`${packId}\`, but the pack directory declares id \`${report.id}\`.`,
				`Rename the table to \`[packs.${report.id}]\` or update the pack's id.`
			)
		);
	}

	// Build catalog of admitted installed app commands, preserving first-holder precedence (D66),
	// excluding any refused instance, and never accepting mounted overrides alone as proof a command exists.
	const installedTools = new Map<
		string,
		{ instance: string; app: string; agentExposed: boolean }
	>();
	const ambiguousTools = new Set<string>();
	for (const inst of instances) {
		if (refusedInstances.has(inst.id) || !inst.manifest) continue;
		const instanceAgentOff = inst.entry.expose?.agent === false;
		for (const cmd of inst.manifest.commands ?? []) {
			if (installedTools.has(cmd.name)) {
				ambiguousTools.add(cmd.name);
				continue;
			}
			const overrideExpose = inst.entry.commands?.[cmd.name]?.expose?.agent;
			const agentExposed =
				!instanceAgentOff && overrideExpose !== false && cmd.expose?.agent !== false;
			installedTools.set(cmd.name, {
				instance: inst.id,
				app: inst.entry.app,
				agentExposed,
			});
		}
	}

	// Preserve imported `{ tool, instance, app }` pins from Shape 2a (`pack-manifest.json`).
	const importedPins = new Map<string, Map<string, PackPinnedToolV1>>();
	if (report.form === 'role-manifest' && report.pinnedSpecialists) {
		for (const pinned of report.pinnedSpecialists) {
			importedPins.set(pinned.id, new Map(pinned.tools.map((t) => [t.tool, t])));
		}
	}

	// Validate deployer `tools_allow` keys reference actual specialists in the pack.
	const specialistIds = new Set(report.specialists.map((s) => s.id));
	if (entry.tools_allow) {
		for (const agentId of Object.keys(entry.tools_allow)) {
			if (!specialistIds.has(agentId)) {
				refusals.push(
					packRefusal(
						`${keyPrefix}.tools_allow.${agentId}`,
						`\`tools_allow.${agentId}\` names no specialist declared by pack \`${packId}\`.`,
						'Match a specialist id declared under `agents/`.'
					)
				);
			}
		}
	}

	// Resolve, verify imported pins, intersect with `tools_allow`, and pin `{ tool, instance, app }`.
	const resolvedSpecialists: PackSpecialistV1[] = [];
	for (const spec of report.specialists) {
		const allowList = entry.tools_allow?.[spec.id];
		const allowSet = allowList !== undefined ? new Set(allowList) : undefined;
		if (allowList !== undefined) {
			const declaredSet = new Set(spec.tools);
			for (const extra of allowList) {
				if (!declaredSet.has(extra)) {
					warnings.push({
						code: 'PACK_TOOLS_ALLOW_IGNORED',
						key: `${keyPrefix}.tools_allow.${spec.id}`,
						message: `Tool \`${extra}\` in \`tools_allow.${spec.id}\` is not declared by specialist \`${spec.id}\` and was ignored (tools_allow narrows only).`,
						suggestion: 'Remove tools not declared by the specialist.',
					});
				}
			}
		}

		const specImportedPins = importedPins.get(spec.id);
		const pinnedTools: PackPinnedToolV1[] = [];
		for (const toolName of spec.tools) {
			if (ambiguousTools.has(toolName)) {
				refusals.push(
					packRefusal(
						`${keyPrefix}.specialists.${spec.id}.tools`,
						`Specialist \`${spec.id}\` declares tool \`${toolName}\`, whose ownership is ambiguous across multiple admitted instances.`,
						'Resolve the command collision before referencing this tool in a pack specialist.'
					)
				);
				continue;
			}
			const owner = installedTools.get(toolName);
			if (!owner) {
				refusals.push(
					packRefusal(
						`${keyPrefix}.specialists.${spec.id}.tools`,
						`Specialist \`${spec.id}\` declares tool \`${toolName}\`, which does not exist on any admitted installed app.`,
						'Install the app that provides this command or remove the tool from the specialist.'
					)
				);
				continue;
			}
			if (!owner.agentExposed) {
				refusals.push(
					packRefusal(
						`${keyPrefix}.specialists.${spec.id}.tools`,
						`Specialist \`${spec.id}\` declares tool \`${toolName}\`, which is not exposed to agents (\`expose.agent = false\`).`,
						'Use only commands exposed to agents.'
					)
				);
				continue;
			}
			const importedPin = specImportedPins?.get(toolName);
			if (
				importedPin !== undefined &&
				(importedPin.instance !== owner.instance || importedPin.app !== owner.app)
			) {
				refusals.push(
					packRefusal(
						`${keyPrefix}.specialists.${spec.id}.tools`,
						`Imported pin for tool \`${toolName}\` expects { instance: "${importedPin.instance}", app: "${importedPin.app}" }, but this deployment binds it to { instance: "${owner.instance}", app: "${owner.app}" }.`,
						'Explicitly re-review and re-project the pack from source if ownership intentionally changed.'
					)
				);
				continue;
			}
			// Intersect with deployer `tools_allow` (narrowing only, never widening).
			if (allowSet !== undefined && !allowSet.has(toolName)) {
				continue;
			}
			pinnedTools.push({ tool: toolName, instance: owner.instance, app: owner.app });
		}

		resolvedSpecialists.push({
			id: spec.id,
			title: spec.title,
			description: spec.description,
			instructions: spec.instructions,
			tools: pinnedTools,
			...(spec.input_schema !== undefined ? { input_schema: spec.input_schema } : {}),
			...(spec.budget !== undefined ? { budget: spec.budget } : {}),
		});
	}

	// Match `.mcp.json` candidate connectors against explicit admitted MOUNTED `[apps.<id>]` entries (NEVER auto-mounted).
	const explicitInstances = new Map(instances.map((inst) => [inst.id, inst]));
	const seenConnectorInstances = new Map<string, string>();
	const candidateConnectors: CandidateConnectorV1[] = [];
	for (const conn of report.candidateConnectors) {
		const normalizedId = connectorInstanceId(conn.id);
		const priorId = seenConnectorInstances.get(normalizedId);
		if (priorId !== undefined) {
			refusals.push(
				packRefusal(
					`${keyPrefix}.candidateConnectors.${conn.id}`,
					`Connector id \`${conn.id}\` collides with \`${priorId}\` after instance id normalization (\`${normalizedId}\`).`,
					'Give each connector in `.mcp.json` a distinct normalized instance id.'
				)
			);
			continue;
		}
		seenConnectorInstances.set(normalizedId, conn.id);
		const matched = explicitInstances.get(normalizedId);
		if (matched?.mounted && !refusedInstances.has(matched.id)) {
			candidateConnectors.push({
				id: conn.id,
				transport: conn.transport,
				status: 'mounted' as const,
				mountedInstance: matched.id,
			});
		} else {
			candidateConnectors.push({
				id: conn.id,
				transport: conn.transport,
				status: 'candidate' as const,
			});
		}
	}

	if (refusals.length > 0) return { ok: false, refusals, warnings };

	const manifest: PackManifestV1 = {
		pack_version: 1,
		id: report.id,
		title: report.title,
		version: report.version,
		description: report.description,
		bundleSha256: report.bundleSha256,
		skills: report.skills,
		commands: report.commands,
		specialists: resolvedSpecialists,
		candidateConnectors,
	};
	const checked = readPackManifest(manifest);
	if (!checked.ok) {
		return {
			ok: false,
			refusals: checked.refusals.map((r) => ({ ...r, key: `${keyPrefix}: ${r.key}` })),
			warnings,
		};
	}

	const manifestText = serializePackManifest(checked.manifest);
	const manifestSha256 = sha256(manifestText);

	const scopeLevels: ['workspace' | 'project', ...('workspace' | 'project')[]] =
		entry.scope_levels && entry.scope_levels.length > 0
			? ([...entry.scope_levels] as ['workspace' | 'project', ...('workspace' | 'project')[]])
			: entry.projects !== undefined
				? ['project']
				: ['workspace', 'project'];
	const projection: ProjectionPackV5 = {
		id: checked.manifest.id,
		title: checked.manifest.title,
		version: checked.manifest.version,
		bundleSha256: checked.manifest.bundleSha256,
		manifestSha256,
		enabled: entry.enabled !== false,
		scopeLevels,
		...(entry.projects !== undefined ? { projects: [...entry.projects] } : {}),
		package: `packs/${checked.manifest.id}/`,
	};

	return {
		ok: true,
		refusals: [],
		warnings,
		resolved: {
			id: checked.manifest.id,
			directory: packDir,
			manifest: checked.manifest,
			manifestText,
			projection,
		},
	};
}
