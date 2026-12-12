/**
 * @fileoverview Browser-safe Skills over MCP entry point: `@lushly-dev/afd-server/direct-skills`
 * (`spec/mcp-resources.md`, S2 to S8).
 *
 * Pure TypeScript + WebCrypto (`crypto.subtle.digest('SHA-256', ...)`), with zero `node:*` imports
 * and zero MCP SDK dependencies. Designed for in-process hosts (browsers, workers, desktop
 * webviews) that serve `skills/list`, `skills/get`, `resources/list` and `resources/read` without
 * growing `@lushly-dev/afd-server/direct`.
 */

import { parseFrontmatter } from './frontmatter.js';
import {
	type CatalogIndex,
	DIGEST_META_KEY,
	DIRECTORY_MIME_TYPE,
	encodeSkillContent,
	finalizeSkill,
	indexCatalog,
	listDirectoryChildren,
	MAX_SKILL_BYTES,
	MAX_SKILL_FILES,
	prepareCatalog,
	SKILLS_EXTENSION_ID,
	type Skill,
	type SkillCatalogOptions,
	type SkillDirectoryEntry,
	type SkillEntry,
	type SkillManifestFile,
	type SkillResource,
	type SkillResourceContent,
	sha256DigestWebCrypto,
	skillMimeType,
} from './skills-core.js';

export {
	DIGEST_META_KEY,
	DIRECTORY_MIME_TYPE,
	MAX_SKILL_BYTES,
	MAX_SKILL_FILES,
	parseFrontmatter,
	SKILLS_EXTENSION_ID,
	type Skill,
	type SkillCatalogOptions,
	type SkillDirectoryEntry,
	type SkillEntry,
	type SkillManifestFile,
	type SkillResource,
	type SkillResourceContent,
	sha256DigestWebCrypto as sha256Digest,
	skillMimeType,
};

/** Capabilities advertised by a direct skill catalog (R1, S1). */
export interface DirectSkillCapabilities {
	resources: { subscribe: false; listChanged: false };
	extensions: {
		[SKILLS_EXTENSION_ID]: { directoryRead?: true };
	};
}

/** Options for {@link DirectSkillCatalog.handleRequest}. */
export interface DirectSkillRequestOptions {
	/**
	 * Include MCP 2026-07-28 modern result fields (`resultType: "complete"`, `ttlMs`, and
	 * `cacheScope: "public"`). Default: `false`.
	 */
	modern?: boolean;
	/** Freshness hint in milliseconds when `modern` is `true`. Default: `300_000`. */
	ttlMs?: number;
}

/** JSON-RPC dispatch result returned by {@link DirectSkillCatalog.handleRequest}. */
export type DirectSkillResponse =
	| { ok: true; result: Record<string, unknown> }
	| { ok: false; code: number; message: string; data?: Record<string, unknown> };

/**
 * Browser-safe, immutable Agent Skills catalog implementing `spec/mcp-resources.md` S2 to S8 over
 * WebCrypto.
 */
export interface DirectSkillCatalog {
	/** Whether `resources/directory/read` is enabled (S6). */
	readonly directoryRead: boolean;
	/** The number of skills in the catalog. */
	readonly size: number;
	/** Capabilities to merge into `initialize` or `server/discover` (R1, S1). */
	readonly capabilities: DirectSkillCapabilities;
	/** The `skills/list` entries, in catalog order (S3). */
	entries(): SkillEntry[];
	/** One `skills/list` entry by its exact `SKILL.md` URI (S4). */
	entry(uri: string): SkillEntry | undefined;
	/** Every skill file as a `resources/list` item, skill by skill and in manifest order (S5). */
	resources(): SkillResource[];
	/** A skill file's raw bytes and MIME type by exact URI. */
	file(uri: string): { bytes: Uint8Array; mimeType: string } | undefined;
	/** Read a skill file as a `resources/read` `contents` item (`text` if valid UTF-8, else `blob`). */
	read(uri: string): SkillResourceContent | undefined;
	/**
	 * Direct children of a skill directory in UTF-8 byte order (S6), or `undefined` when `uri` is
	 * not a skill root or subdirectory holding a file.
	 */
	directory(uri: string): Array<SkillResource | SkillDirectoryEntry> | undefined;
	/**
	 * Answer one MCP skills/resources JSON-RPC request (`skills/list`, `skills/get`,
	 * `resources/list`, `resources/templates/list`, `resources/read`, `resources/directory/read`,
	 * and `resources/subscribe`).
	 */
	handleRequest(
		method: string,
		params?: unknown,
		options?: DirectSkillRequestOptions
	): DirectSkillResponse;
}

const DEFAULT_TTL_MS = 300_000;
const INVALID_PARAMS = -32602;
const METHOD_NOT_FOUND = -32601;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cursorError(params: Record<string, unknown>): DirectSkillResponse | undefined {
	if (params.cursor === undefined) return undefined;
	return {
		ok: false,
		code: INVALID_PARAMS,
		message: 'This server returns one page and never issues a cursor',
	};
}

function notFoundError(uri: string): DirectSkillResponse {
	return {
		ok: false,
		code: INVALID_PARAMS,
		message: 'Resource not found',
		data: { uri },
	};
}

function readParamsObject(
	params: unknown
): { ok: true; value: Record<string, unknown> } | { ok: false; response: DirectSkillResponse } {
	if (params === undefined) return { ok: true, value: {} };
	if (!isRecord(params)) {
		return {
			ok: false,
			response: { ok: false, code: INVALID_PARAMS, message: 'Invalid params: expected an object' },
		};
	}
	return { ok: true, value: params };
}

function readUriParam(
	params: unknown
): { ok: true; uri: string } | { ok: false; response: DirectSkillResponse } {
	if (!isRecord(params) || typeof params.uri !== 'string') {
		return {
			ok: false,
			response: {
				ok: false,
				code: INVALID_PARAMS,
				message: 'Invalid params: uri must be a string',
			},
		};
	}
	return { ok: true, uri: params.uri };
}

/**
 * Validate `skills` against `spec/mcp-resources.md` S2, compute every file's `sha256:` digest via
 * WebCrypto (`crypto.subtle.digest`), and return an immutable {@link DirectSkillCatalog}.
 *
 * @throws An error naming the skill and the rule when any skill fails S2 validation, or when
 *   WebCrypto `crypto.subtle` is unavailable.
 */
export async function createDirectSkillCatalog(
	skills: readonly Skill[],
	options: SkillCatalogOptions = {}
): Promise<DirectSkillCatalog> {
	const directoryRead = options.directoryRead === true;
	const prepared = prepareCatalog(skills);
	const built = await Promise.all(
		prepared.map(async (skill) => {
			const digests = await Promise.all(
				skill.orderedFiles.map((file) => sha256DigestWebCrypto(file.bytes))
			);
			return finalizeSkill(skill, digests);
		})
	);
	const index: CatalogIndex = indexCatalog(built);
	const capabilities: DirectSkillCapabilities = Object.freeze({
		resources: Object.freeze({ subscribe: false, listChanged: false }),
		extensions: Object.freeze({
			[SKILLS_EXTENSION_ID]: Object.freeze(directoryRead ? { directoryRead: true } : {}),
		}),
	});

	const catalog: DirectSkillCatalog = {
		directoryRead,
		get size(): number {
			return index.skills.length;
		},
		capabilities,
		entries(): SkillEntry[] {
			return index.skills.map((skill) => structuredClone(skill.entry));
		},
		entry(uri: string): SkillEntry | undefined {
			const found = index.entries.get(uri);
			return found ? structuredClone(found) : undefined;
		},
		resources(): SkillResource[] {
			return index.skills.flatMap((skill) =>
				skill.files.map((file) => structuredClone(file.resource))
			);
		},
		file(uri: string): { bytes: Uint8Array; mimeType: string } | undefined {
			const found = index.files.get(uri);
			if (!found) return undefined;
			const bytes = new Uint8Array(found.bytes.byteLength);
			bytes.set(found.bytes);
			return { bytes, mimeType: found.mimeType };
		},
		read(uri: string): SkillResourceContent | undefined {
			const found = index.files.get(uri);
			if (!found) return undefined;
			return encodeSkillContent(uri, found.mimeType, found.bytes);
		},
		directory(uri: string): Array<SkillResource | SkillDirectoryEntry> | undefined {
			const found = index.directories.get(uri);
			if (!found) return undefined;
			return listDirectoryChildren(found, uri).map((child) => structuredClone(child));
		},
		handleRequest(
			method: string,
			params?: unknown,
			requestOptions: DirectSkillRequestOptions = {}
		): DirectSkillResponse {
			const modern = requestOptions.modern === true;
			const ttlMs = requestOptions.ttlMs ?? DEFAULT_TTL_MS;
			const hints = modern
				? { resultType: 'complete' as const, ttlMs, cacheScope: 'public' as const }
				: {};

			switch (method) {
				case 'skills/list': {
					const parsed = readParamsObject(params);
					if (!parsed.ok) return parsed.response;
					const cursor = cursorError(parsed.value);
					if (cursor) return cursor;
					return { ok: true, result: { skills: catalog.entries(), ...hints } };
				}
				case 'skills/get': {
					const parsed = readUriParam(params);
					if (!parsed.ok) return parsed.response;
					const found = catalog.entry(parsed.uri);
					if (!found) return notFoundError(parsed.uri);
					return { ok: true, result: { skill: found, ...hints } };
				}
				case 'resources/list': {
					const parsed = readParamsObject(params);
					if (!parsed.ok) return parsed.response;
					const cursor = cursorError(parsed.value);
					if (cursor) return cursor;
					return { ok: true, result: { resources: catalog.resources(), ...hints } };
				}
				case 'resources/templates/list': {
					const parsed = readParamsObject(params);
					if (!parsed.ok) return parsed.response;
					const cursor = cursorError(parsed.value);
					if (cursor) return cursor;
					return { ok: true, result: { resourceTemplates: [], ...hints } };
				}
				case 'resources/read': {
					const parsed = readUriParam(params);
					if (!parsed.ok) return parsed.response;
					const content = catalog.read(parsed.uri);
					if (!content) return notFoundError(parsed.uri);
					return { ok: true, result: { contents: [content], ...hints } };
				}
				case 'resources/directory/read': {
					if (!directoryRead) {
						return {
							ok: false,
							code: METHOD_NOT_FOUND,
							message: 'Method not found: resources/directory/read',
						};
					}
					const parsed = readUriParam(params);
					if (!parsed.ok) return parsed.response;
					const children = catalog.directory(parsed.uri);
					if (!children) return notFoundError(parsed.uri);
					return { ok: true, result: { resources: children, ...hints } };
				}
				case 'resources/subscribe':
					return {
						ok: false,
						code: METHOD_NOT_FOUND,
						message: 'Method not found: resources/subscribe',
					};
				default:
					return {
						ok: false,
						code: METHOD_NOT_FOUND,
						message: `Method not found: ${method.slice(0, 64)}`,
					};
			}
		},
	};
	return catalog;
}
