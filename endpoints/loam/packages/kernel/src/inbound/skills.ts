/**
 * @fileoverview Desktop `loam-inbound` lazy skill catalog loader (phase 8 specification, 2.2; D241).
 *
 * Loaded dynamically by `@lushly-dev/loam-kernel/inbound` on the first `skills/*` or `resources/*`
 * request, so first paint (`jsMinified`/`jsGzip`) and eager `inboundMinified` carry zero skill
 * catalog code. Uses `@lushly-dev/afd-server/direct-skills` (browser-safe, WebCrypto SHA-256).
 */

import {
	createDirectSkillCatalog,
	type DirectSkillCatalog,
	type Skill,
	sha256Digest,
} from '@lushly-dev/afd-server/direct-skills';
import type { ManifestV5, ProjectionV4, ProjectionV5 } from '@lushly-dev/loam-manifest';
import type { AppPort, KernelPorts } from '../types.js';
import type { InboundResponseV1 } from './index.js';
import { USE_LOAM_SKILL_MD, USE_LOAM_SKILL_NAME } from './use-loam.js';

export const INBOUND_SKILL_FILE_MAX_BYTES = 65_536;
export const INBOUND_SKILL_MAX_FILES = 16;
export const INBOUND_SKILL_MAX_PER_APP = 8;
export const INBOUND_SKILL_CATALOG_MAX_BYTES = 262_144;
export const INBOUND_SKILLS_INDEX_FILE = 'skills-index.json';

export interface InboundSkillAppV1 {
	readonly instance: string;
	readonly source: 'deployment' | 'host' | 'artifact';
	readonly packageUrl: string;
	readonly manifest: ManifestV5;
}

export interface InboundSkillWarningV1 {
	readonly code: string;
	readonly message: string;
	readonly instance?: string;
}

export interface InboundSkillsSourceV1 {
	/** Whether skill emission is enabled (`projection.host?.skills !== false`). */
	readonly enabled: boolean;
	/** Deployed apps eligible for skill collection (`source === 'artifact'` is skipped fail-closed). */
	apps?(): readonly InboundSkillAppV1[];
	/** Bounded strict-UTF-8 text fetch (`ports.fetchText(url, { maxBytes })`). */
	fetchText?(url: string, options?: { signal?: AbortSignal; maxBytes?: number }): Promise<string>;
	/** Optional projection + ports + kernel port lookup (web host shorthand, keeping `inbound` lean). */
	readonly deployment?: ProjectionV4 | ProjectionV5;
	readonly ports?: Pick<KernelPorts, 'fetchText'>;
	readonly baseUrl?: string;
	readonly appPort?: (instance: string) => Pick<AppPort, 'instance' | 'manifest' | 'packageUrl'>;
	/** Optional warning callback; never throws. */
	warn?(warning: InboundSkillWarningV1): void;
}

const utf8 = new TextEncoder();
const DRIVE_PREFIX = /^[A-Za-z]:/;

function compareUtf8(left: string, right: string): number {
	const a = utf8.encode(left);
	const b = utf8.encode(right);
	const len = Math.min(a.length, b.length);
	for (let i = 0; i < len; i += 1) {
		const diff = (a[i] as number) - (b[i] as number);
		if (diff !== 0) return diff;
	}
	return a.length - b.length;
}

function isReservedSkillName(name: string): boolean {
	return name === 'use-loam' || name.startsWith('loam-');
}

function normalizeRelPath(raw: string): string | undefined {
	if (
		raw.length === 0 ||
		raw.includes('\0') ||
		raw.includes('\\') ||
		raw.includes('?') ||
		raw.includes('#') ||
		raw.startsWith('/') ||
		DRIVE_PREFIX.test(raw)
	) {
		return undefined;
	}
	let trimmed = raw;
	while (trimmed.endsWith('/')) trimmed = trimmed.slice(0, -1);
	while (trimmed.startsWith('./')) trimmed = trimmed.slice(2);
	if (trimmed.length === 0) return undefined;
	const segments = trimmed.split('/');
	if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) return undefined;
	return segments.join('/');
}

function isCleanRelFile(raw: string): boolean {
	if (
		raw.length === 0 ||
		raw.includes('\0') ||
		raw.includes('\\') ||
		raw.includes('?') ||
		raw.includes('#') ||
		raw.startsWith('/') ||
		raw.endsWith('/') ||
		DRIVE_PREFIX.test(raw) ||
		!raw.isWellFormed()
	) {
		return false;
	}
	return !raw.split('/').some((seg) => seg === '' || seg === '.' || seg === '..');
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNotFoundError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return /(?:answered|HTTP)\s+404\b/i.test(message);
}

function encodePathSegments(relPath: string): string {
	return relPath
		.split('/')
		.map((segment) => encodeURIComponent(segment))
		.join('/');
}

interface ParsedIndexEntry {
	name: string;
	path: string;
	files: string[];
}

function parseSkillsIndex(
	raw: unknown,
	declaredByName: ReadonlyMap<string, string>
): { ok: true; entries: ParsedIndexEntry[] } | { ok: false; reason: string } {
	if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.skills)) {
		return { ok: false, reason: 'skills-index.json must be { version: 1, skills: [...] }' };
	}
	if (raw.skills.length > INBOUND_SKILL_MAX_PER_APP) {
		return {
			ok: false,
			reason: `skills-index.json lists more than ${INBOUND_SKILL_MAX_PER_APP} skills`,
		};
	}
	const seenNames = new Set<string>();
	const entries: ParsedIndexEntry[] = [];
	for (const item of raw.skills) {
		if (
			!isRecord(item) ||
			typeof item.name !== 'string' ||
			typeof item.path !== 'string' ||
			!Array.isArray(item.files)
		) {
			return { ok: false, reason: 'skills-index.json contains an invalid skill entry' };
		}
		if (isReservedSkillName(item.name)) {
			return { ok: false, reason: `skills-index.json names reserved skill "${item.name}"` };
		}
		if (seenNames.has(item.name)) {
			return { ok: false, reason: `skills-index.json lists skill "${item.name}" more than once` };
		}
		seenNames.add(item.name);
		const normalizedPath = normalizeRelPath(item.path);
		const declaredPath = declaredByName.get(item.name);
		if (!normalizedPath || declaredPath === undefined || normalizedPath !== declaredPath) {
			return {
				ok: false,
				reason: `skills-index.json skill "${item.name}" does not match app-manifest.json`,
			};
		}
		if (item.files.length === 0 || item.files.length > INBOUND_SKILL_MAX_FILES) {
			return {
				ok: false,
				reason: `skills-index.json skill "${item.name}" must list 1 to ${INBOUND_SKILL_MAX_FILES} files`,
			};
		}
		const seenFiles = new Set<string>();
		const files: string[] = [];
		for (const file of item.files) {
			if (typeof file !== 'string' || !isCleanRelFile(file) || seenFiles.has(file)) {
				return {
					ok: false,
					reason: `skills-index.json skill "${item.name}" contains an invalid or duplicate file path`,
				};
			}
			seenFiles.add(file);
			files.push(file);
		}
		if (!seenFiles.has('SKILL.md')) {
			return { ok: false, reason: `skills-index.json skill "${item.name}" omits SKILL.md` };
		}
		files.sort(compareUtf8);
		entries.push({ name: item.name, path: normalizedPath, files });
	}
	return { ok: true, entries };
}

/**
 * Loads and validates the desktop `loam-inbound` skill catalog:
 * - Always admits `use-loam` first.
 * - Skips `source === 'artifact'` fail-closed (T2, D199).
 * - Fetches each app's host-generated `skills-index.json` with `{ maxBytes: 65_536 }`; a `404`
 *   on legacy dirs is zero skills, any invalid/tampered index fails closed (`SKILL_INDEX_INVALID`).
 * - Fetches each indexed file with `{ maxBytes: 65_536 }`, re-enforces 16 files/skill, 8 skills/app,
 *   and 256 KiB total catalog bounds, deduplicates identical digests per `<plugin.id>/<skill-name>`,
 *   drops conflicting/invalid/overflowing skills fail-closed, and returns a `DirectSkillCatalog`.
 */
export async function loadInboundSkillCatalog(
	source?: InboundSkillsSourceV1
): Promise<DirectSkillCatalog> {
	const warn =
		source?.warn ??
		((warning: InboundSkillWarningV1) => {
			console.warn(`[loam-inbound] ${warning.code}: ${warning.message}`);
		});
	const shellBytes = utf8.encode(USE_LOAM_SKILL_MD);
	const shellSkill: Skill = { path: USE_LOAM_SKILL_NAME, files: { 'SKILL.md': shellBytes } };

	const fetchText = source?.fetchText ?? source?.ports?.fetchText;
	const resolveApps = async (): Promise<readonly InboundSkillAppV1[]> => {
		if (source?.apps) return source.apps();
		if (!source?.deployment || !fetchText) return [];
		const kind = source.deployment.host?.kind === 'desktop' ? 'host' : 'deployment';
		const out: InboundSkillAppV1[] = [];
		for (const entry of source.deployment.apps) {
			if (entry.boot?.refusal != null) continue;
			if ((entry as { source?: unknown }).source === 'artifact') continue;
			if (source.appPort) {
				try {
					const port = source.appPort(entry.instance);
					out.push({
						instance: port.instance,
						source: kind,
						packageUrl: port.packageUrl,
						manifest: port.manifest,
					});
					continue;
				} catch {
					// Mounted apps do not hold an `AppPort`; fall through to read their local manifest directly.
				}
			}
			if (!source.baseUrl) continue;
			if (source.appPort && entry.boot?.kind !== undefined && entry.boot.kind !== 'mounted') {
				continue;
			}
			try {
				const pkgRel = entry.package.endsWith('/') ? entry.package : `${entry.package}/`;
				const packageUrl = new URL(pkgRel, source.baseUrl).href;
				const manifestUrl = new URL('app-manifest.json', packageUrl).href;
				const rawText = await fetchText(manifestUrl, { maxBytes: INBOUND_SKILL_FILE_MAX_BYTES });
				const parsed = JSON.parse(rawText) as {
					plugin?: { id?: unknown; kind?: unknown };
					skills?: unknown;
				} | null;
				if (!parsed || typeof parsed !== 'object' || parsed.plugin?.id !== entry.app) continue;
				if (source.appPort && parsed.plugin?.kind !== 'mounted') continue;
				const rawSkills = parsed.skills;
				if (!Array.isArray(rawSkills) || rawSkills.length === 0) continue;
				const skills: Array<{ name: string; path: string }> = [];
				let validSkills = true;
				for (const item of rawSkills) {
					if (
						!item ||
						typeof item !== 'object' ||
						typeof (item as { name?: unknown }).name !== 'string' ||
						typeof (item as { path?: unknown }).path !== 'string'
					) {
						validSkills = false;
						break;
					}
					skills.push({
						name: (item as { name: string }).name,
						path: (item as { path: string }).path,
					});
				}
				if (!validSkills) continue;
				out.push({
					instance: entry.instance,
					source: kind,
					packageUrl,
					manifest: { plugin: { id: entry.app }, skills } as unknown as ManifestV5,
				});
			} catch {
				// Unreadable or invalid manifest for this entry; skip fail-closed.
			}
		}
		return out;
	};

	if (!source || !fetchText) {
		return createDirectSkillCatalog([shellSkill]);
	}

	type Candidate = {
		qualifiedPath: string;
		files: Record<string, Uint8Array>;
		totalBytes: number;
		digest: string;
		instance: string;
	};
	const candidates = new Map<string, Candidate>();
	const conflicted = new Set<string>();

	for (const app of await resolveApps()) {
		if (app.source === 'artifact') continue;
		const declared = app.manifest.skills ?? [];
		if (declared.length === 0) continue;
		if (declared.length > INBOUND_SKILL_MAX_PER_APP) {
			warn({
				code: 'SKILL_LIMIT_EXCEEDED',
				instance: app.instance,
				message: `App \`${app.instance}\` declares more than ${INBOUND_SKILL_MAX_PER_APP} skills; skipping.`,
			});
			continue;
		}
		const declaredByName = new Map<string, string>();
		let manifestBad = false;
		for (const decl of declared) {
			if (isReservedSkillName(decl.name)) {
				warn({
					code: 'SKILL_NAME_RESERVED',
					instance: app.instance,
					message: `App \`${app.instance}\` declares reserved skill \`${decl.name}\`; skipping.`,
				});
				manifestBad = true;
				break;
			}
			const norm = normalizeRelPath(decl.path);
			if (!norm) {
				manifestBad = true;
				break;
			}
			declaredByName.set(decl.name, norm);
		}
		if (manifestBad) continue;

		const indexUrl = new URL(INBOUND_SKILLS_INDEX_FILE, app.packageUrl).href;
		let indexText: string;
		try {
			indexText = await fetchText(indexUrl, { maxBytes: INBOUND_SKILL_FILE_MAX_BYTES });
		} catch (error) {
			if (isNotFoundError(error)) continue;
			warn({
				code: 'SKILL_INDEX_INVALID',
				instance: app.instance,
				message: `Could not read skills-index.json for \`${app.instance}\`: ${error instanceof Error ? error.message : String(error)}`,
			});
			continue;
		}

		let rawIndex: unknown;
		try {
			rawIndex = JSON.parse(indexText);
		} catch {
			warn({
				code: 'SKILL_INDEX_INVALID',
				instance: app.instance,
				message: `skills-index.json for \`${app.instance}\` is not valid JSON.`,
			});
			continue;
		}

		const parsed = parseSkillsIndex(rawIndex, declaredByName);
		if (!parsed.ok) {
			warn({
				code: 'SKILL_INDEX_INVALID',
				instance: app.instance,
				message: `${parsed.reason} (instance \`${app.instance}\`).`,
			});
			continue;
		}

		const pluginId = app.manifest.plugin.id;
		const appRootUrl = new URL('./', app.packageUrl).href;
		const appCandidates: Candidate[] = [];
		let appFailed = false;
		for (const entry of parsed.entries) {
			const skillDirUrl = new URL(`${encodePathSegments(entry.path)}/`, appRootUrl).href;
			if (!skillDirUrl.startsWith(appRootUrl)) {
				warn({
					code: 'SKILL_INDEX_INVALID',
					instance: app.instance,
					message: `Skill path \`${entry.path}\` escapes package root.`,
				});
				appFailed = true;
				break;
			}

			const files: Record<string, Uint8Array> = Object.create(null);
			let skillBytes = 0;
			let failed = false;
			const digestParts: string[] = [];

			for (const relFile of entry.files) {
				const fileUrl = new URL(encodePathSegments(relFile), skillDirUrl).href;
				if (!fileUrl.startsWith(skillDirUrl)) {
					warn({
						code: 'SKILL_INDEX_INVALID',
						instance: app.instance,
						message: `Skill file \`${relFile}\` escapes \`${entry.path}\`.`,
					});
					failed = true;
					break;
				}
				let text: string;
				try {
					text = await fetchText(fileUrl, { maxBytes: INBOUND_SKILL_FILE_MAX_BYTES });
				} catch (error) {
					warn({
						code: 'SKILL_INDEX_INVALID',
						instance: app.instance,
						message: `Could not fetch skill file \`${entry.path}/${relFile}\`: ${error instanceof Error ? error.message : String(error)}`,
					});
					failed = true;
					break;
				}
				if (!text.isWellFormed()) {
					warn({
						code: 'SKILL_INVALID_UTF8',
						instance: app.instance,
						message: `Skill file \`${entry.path}/${relFile}\` is not valid UTF-8.`,
					});
					failed = true;
					break;
				}
				const bytes = utf8.encode(text);
				if (bytes.byteLength > INBOUND_SKILL_FILE_MAX_BYTES) {
					warn({
						code: 'SKILL_LIMIT_EXCEEDED',
						instance: app.instance,
						message: `Skill file \`${entry.path}/${relFile}\` exceeds 64 KiB.`,
					});
					failed = true;
					break;
				}
				skillBytes += bytes.byteLength;
				if (skillBytes > INBOUND_SKILL_CATALOG_MAX_BYTES) {
					warn({
						code: 'SKILL_LIMIT_EXCEEDED',
						instance: app.instance,
						message: `Skill \`${entry.name}\` exceeds 256 KiB catalog cap.`,
					});
					failed = true;
					break;
				}
				files[relFile] = bytes;
				const fileHash = await sha256Digest(bytes);
				digestParts.push(`${relFile.length}:${relFile}:${bytes.byteLength}:${fileHash}`);
			}
			if (failed) {
				appFailed = true;
				break;
			}

			const qualifiedPath = `${pluginId}/${entry.name}`;
			// Validate individual skill against AFD S2 frontmatter & URI rules before admitting.
			try {
				await createDirectSkillCatalog([{ path: qualifiedPath, files }]);
			} catch (error) {
				warn({
					code: 'SKILL_FRONTMATTER_INVALID',
					instance: app.instance,
					message: `Skill \`${qualifiedPath}\` failed validation: ${error instanceof Error ? error.message : String(error)}`,
				});
				appFailed = true;
				break;
			}

			const digest = await sha256Digest(utf8.encode(digestParts.join('\n')));
			appCandidates.push({
				qualifiedPath,
				files,
				totalBytes: skillBytes,
				digest,
				instance: app.instance,
			});
		}
		if (appFailed) continue;

		for (const candidate of appCandidates) {
			if (conflicted.has(candidate.qualifiedPath)) continue;
			const prev = candidates.get(candidate.qualifiedPath);
			if (!prev) {
				candidates.set(candidate.qualifiedPath, candidate);
			} else if (prev.digest !== candidate.digest) {
				candidates.delete(candidate.qualifiedPath);
				conflicted.add(candidate.qualifiedPath);
				warn({
					code: 'DEPLOYMENT_SKILL_CONFLICT',
					instance: candidate.instance,
					message: `Skill \`${candidate.qualifiedPath}\` differs between \`${prev.instance}\` and \`${candidate.instance}\`; dropping fail-closed.`,
				});
			}
		}
	}

	const ordered = [...candidates.values()].sort((a, b) =>
		compareUtf8(a.qualifiedPath, b.qualifiedPath)
	);
	const admitted: Skill[] = [shellSkill];
	let runningBytes = shellBytes.byteLength;
	for (const candidate of ordered) {
		if (runningBytes + candidate.totalBytes > INBOUND_SKILL_CATALOG_MAX_BYTES) {
			warn({
				code: 'SKILL_LIMIT_EXCEEDED',
				instance: candidate.instance,
				message: `Skill \`${candidate.qualifiedPath}\` exceeds 256 KiB catalog cap; dropping.`,
			});
			continue;
		}
		admitted.push({ path: candidate.qualifiedPath, files: candidate.files });
		runningBytes += candidate.totalBytes;
	}

	try {
		return await createDirectSkillCatalog(admitted);
	} catch (error) {
		warn({
			code: 'SKILL_FRONTMATTER_INVALID',
			message: `Catalog build failed (${error instanceof Error ? error.message : String(error)}); emitting shell skill only.`,
		});
		return createDirectSkillCatalog([shellSkill]);
	}
}

/** Dispatches a `skills/*` or `resources/*` JSON-RPC request against a loaded catalog. */
export function dispatchSkillRequest(
	catalog: DirectSkillCatalog,
	id: string | number,
	method: string,
	params: unknown
): InboundResponseV1 {
	const res = catalog.handleRequest(method, params);
	return res.ok
		? { jsonrpc: '2.0', id, result: res.result }
		: {
				jsonrpc: '2.0',
				id,
				error: {
					code: res.code,
					message: res.message,
					...(res.data === undefined ? {} : { data: res.data }),
				},
			};
}

/** Loads the catalog once and returns a JSON-RPC request handler for the inbound dispatcher. */
export async function createInboundSkillHandler(
	source?: InboundSkillsSourceV1
): Promise<(id: string | number, method: string, params: unknown) => InboundResponseV1> {
	const catalog = await loadInboundSkillCatalog(source);
	return (id, method, params) => dispatchSkillRequest(catalog, id, method, params);
}
