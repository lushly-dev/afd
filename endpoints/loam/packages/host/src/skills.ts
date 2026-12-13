/**
 * @fileoverview Hosted boot-time `SkillCatalog` collector (phase 8 specification, 2.2, T1–T4; D241).
 *
 * Reads validated app skill files strictly from `<data>/skills/<instance>/` (never from `<data>/public/site/`,
 * and never calling `skillFromDirectory` on untrusted trees). Always admits `use-loam` first, then sorts
 * candidate app skills by `<plugin.id>/<skill-name>` in ascending UTF-8 byte order, deduplicating identical
 * SHA-256 digests and dropping conflicting, invalid, or overflowing skills fail-closed with a warning.
 */

import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { type Skill, SkillCatalog } from '@lushly-dev/afd-server';
import {
	compareUtf8,
	SKILL_CATALOG_MAX_BYTES,
	SKILL_MAX_PER_APP,
	scanSkillDirectory,
	type ValidatedSkill,
} from '@lushly-dev/loam-deployment';
import { USE_LOAM_SKILL_MD, USE_LOAM_SKILL_NAME } from '@lushly-dev/loam-kernel/skills';
import type { ProjectionV4, ProjectionV5 } from '@lushly-dev/loam-manifest';
import { readManifest } from '@lushly-dev/loam-manifest/validate';
import { serverPorts } from './mcp.js';

export interface HostedSkillWarning {
	readonly code: string;
	readonly message: string;
	readonly instance?: string;
}

export interface CollectHostedSkillsOptions {
	/** Private host-only skills root (`<data>/skills`), never served by `serveSite`. */
	readonly skillsDir: string;
	/** Written site root (`<data>/public/site`), used solely to read validated `app-manifest.json`. */
	readonly site: string;
	/** Projection written for this boot. */
	readonly projection: ProjectionV4 | ProjectionV5;
	/** Canonical `<origin><base_path>` used by `serverPorts`. */
	readonly baseUrl: string;
	/** Optional warning callback; never throws or crashes boot. */
	readonly warn?: (warning: HostedSkillWarning) => void;
}

const utf8 = new TextEncoder();

/** Builds the shell skill entry (`use-loam`) that is always admitted first when skill emission is on. */
export function useLoamSkill(): { skill: Skill; byteLength: number } {
	const bytes = utf8.encode(USE_LOAM_SKILL_MD);
	return {
		skill: { path: USE_LOAM_SKILL_NAME, files: { 'SKILL.md': bytes } },
		byteLength: bytes.byteLength,
	};
}

/**
 * Collects the static boot-time `SkillCatalog` for hosted `<base>mcp`:
 * - Admits `use-loam` first (never dropped).
 * - Scans each non-refused deployer-installed app's `[[skills]]` from `<skillsDir>/<instance>/`
 *   using `lstat`/`O_NOFOLLOW` via `scanSkillDirectory`.
 * - Skips any app whose source is `'artifact'` (D199, T2) and never proxies remote mounted servers' skills.
 * - Deduplicates identical SHA-256 digests per `<plugin.id>/<skill-name>`, drops differing collisions
 *   fail-closed with a warning, and admits remaining skills in ascending UTF-8 byte order while total
 *   bytes remain `<= 256 KiB`.
 */
export async function buildHostedSkillCatalog(
	options: CollectHostedSkillsOptions
): Promise<SkillCatalog> {
	const warn = options.warn ?? (() => {});
	const shell = useLoamSkill();
	const ports = serverPorts(options.site, options.baseUrl);

	// Check `<skillsDir>` itself is not a symlink (fail closed to shell skill only).
	let skillsRootPresent = false;
	try {
		const rootStat = await lstat(options.skillsDir);
		if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
			warn({
				code: 'SKILL_SYMLINK_REFUSED',
				message:
					'Private skills directory is a symbolic link or not a directory; emitting shell skill only.',
			});
			return new SkillCatalog([shell.skill]);
		}
		skillsRootPresent = true;
	} catch {
		// Absent private skills dir (e.g. a deployment with zero app skills): emit shell skill only.
	}

	type Candidate = {
		qualifiedPath: string;
		skill: ValidatedSkill;
		instance: string;
	};
	const candidates = new Map<string, Candidate>();
	const conflicted = new Set<string>();

	if (skillsRootPresent) {
		for (const entry of options.projection.apps) {
			if (entry.boot?.refusal != null) continue;
			// Defense-in-depth T2: projection entries are deployer-installed, never stored artifacts.
			if ((entry as { source?: unknown }).source === 'artifact') continue;

			let manifestRead: ReturnType<typeof readManifest>;
			try {
				const manifestUrl = new URL('app-manifest.json', new URL(entry.package, options.baseUrl))
					.href;
				manifestRead = readManifest(await ports.fetchJson(manifestUrl));
			} catch {
				continue;
			}
			if (!manifestRead.ok || manifestRead.manifest.plugin.id !== entry.app) continue;
			const declared = manifestRead.manifest.skills ?? [];
			if (declared.length === 0) continue;

			if (declared.length > SKILL_MAX_PER_APP) {
				warn({
					code: 'SKILL_LIMIT_EXCEEDED',
					instance: entry.instance,
					message: `Instance \`${entry.instance}\` declares ${declared.length} skills (max ${SKILL_MAX_PER_APP}); skipping its skills.`,
				});
				continue;
			}

			const instanceDir = join(options.skillsDir, entry.instance);
			let instanceStat: Awaited<ReturnType<typeof lstat>>;
			try {
				instanceStat = await lstat(instanceDir);
			} catch {
				continue;
			}
			if (instanceStat.isSymbolicLink() || !instanceStat.isDirectory()) {
				warn({
					code: 'SKILL_SYMLINK_REFUSED',
					instance: entry.instance,
					message: `Private skills directory for \`${entry.instance}\` is a symbolic link or not a directory; skipping.`,
				});
				continue;
			}

			const pluginId = manifestRead.manifest.plugin.id;
			for (const [index, decl] of declared.entries()) {
				const scanned = await scanSkillDirectory(
					instanceDir,
					decl,
					`${entry.instance}: skills[${index}].path`
				);
				if (!scanned.ok) {
					warn({
						code: scanned.finding.code,
						instance: entry.instance,
						message: scanned.finding.message,
					});
					continue;
				}
				const qualifiedPath = `${pluginId}/${scanned.skill.name}`;
				if (conflicted.has(qualifiedPath)) continue;
				const prev = candidates.get(qualifiedPath);
				if (!prev) {
					candidates.set(qualifiedPath, {
						qualifiedPath,
						skill: scanned.skill,
						instance: entry.instance,
					});
				} else if (prev.skill.digest !== scanned.skill.digest) {
					candidates.delete(qualifiedPath);
					conflicted.add(qualifiedPath);
					warn({
						code: 'DEPLOYMENT_SKILL_CONFLICT',
						instance: entry.instance,
						message: `Skill \`${qualifiedPath}\` differs between \`${prev.instance}\` and \`${entry.instance}\`; dropping fail-closed.`,
					});
				}
			}
		}
	}

	const ordered = [...candidates.values()].sort((a, b) =>
		compareUtf8(a.qualifiedPath, b.qualifiedPath)
	);
	const admitted: Skill[] = [shell.skill];
	let runningBytes = shell.byteLength;

	for (const candidate of ordered) {
		if (runningBytes + candidate.skill.totalBytes > SKILL_CATALOG_MAX_BYTES) {
			warn({
				code: 'SKILL_LIMIT_EXCEEDED',
				instance: candidate.instance,
				message: `Skill \`${candidate.qualifiedPath}\` (${candidate.skill.totalBytes} bytes) would exceed the ${SKILL_CATALOG_MAX_BYTES}-byte catalog cap; dropping.`,
			});
			continue;
		}
		const files: Record<string, Uint8Array> = Object.create(null);
		for (const file of candidate.skill.files) {
			files[file.path] = file.bytes;
		}
		admitted.push({ path: candidate.qualifiedPath, files });
		runningBytes += candidate.skill.totalBytes;
	}

	try {
		return new SkillCatalog(admitted);
	} catch (error) {
		warn({
			code: 'SKILL_FRONTMATTER_INVALID',
			message: `Catalog construction failed (${error instanceof Error ? error.message : String(error)}); falling back to shell skill only.`,
		});
		return new SkillCatalog([shell.skill]);
	}
}
