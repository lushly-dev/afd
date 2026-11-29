/**
 * @fileoverview Stage-B lazy pack manifest loader (phase 5 specification, 9.6, T42):
 * loaded dynamically ONLY when a version 5 deployment lists agent packs, keeping
 * `readPackManifest` and `fromJsonSchema` completely out of first paint and empty-pack `late`.
 *
 * Authenticates exact published UTF-8 bytes of `packs/<id>/pack-manifest.json` against
 * `entry.manifestSha256` BEFORE parsing JSON, enforces a 1 MiB byte cap and per-pack timeout
 * concurrently so one stalled/404/tampered pack never blocks other packs or app loading.
 */

import {
	type PackManifestV1,
	type ProjectionPackV5,
	readPackManifest,
	SPECIALIST_BUDGET_DEFAULTS_V1,
} from '@lushly-dev/loam-manifest';
import { fromJsonSchema, stripOwnProto } from '@lushly-dev/loam-manifest/json-schema';
import type { AppSpecialistRuntimeV1 } from '../apps-runtime.js';
import type { KernelPorts } from '../types.js';

/** Hard byte cap enforced on each stage-B `pack-manifest.json` BEFORE hashing or JSON.parse (1 MiB). */
export const MAX_PACK_MANIFEST_BYTES = 1_048_576;
/** Per-pack stage-B fetch timeout so one stalled pack never blocks others or app loading. */
export const PACK_FETCH_TIMEOUT_MS = 5_000;

const DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export interface LoadedPackData {
	entry: ProjectionPackV5;
	manifest: PackManifestV1;
	specialists: AppSpecialistRuntimeV1[];
}

export interface PackLoadFailure {
	id: string;
	reason: string;
}

export interface LoadPackManifestsOptions {
	timeoutMs?: number;
	maxBytes?: number;
	onFailure?: (failure: PackLoadFailure) => void;
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
	const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
	return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function fetchBoundedBytes(
	url: string,
	ports: KernelPorts,
	timeoutMs: number,
	maxBytes: number
): Promise<Uint8Array<ArrayBuffer>> {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeoutPromise = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			controller.abort();
			reject(new Error(`Pack manifest fetch timed out after ${timeoutMs}ms`));
		}, timeoutMs);
	});
	try {
		if (typeof ports.fetchBytes !== 'function') {
			throw new Error(
				'Kernel ports must provide fetchBytes to authenticate raw pack manifest bytes'
			);
		}
		const load = ports.fetchBytes(url, { signal: controller.signal, maxBytes });
		return await Promise.race([load, timeoutPromise]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

export async function loadPackManifests(
	entries: readonly ProjectionPackV5[],
	ports: KernelPorts,
	reportError?: (error: unknown) => void,
	options: LoadPackManifestsOptions = {}
): Promise<LoadedPackData[]> {
	const timeoutMs = options.timeoutMs ?? PACK_FETCH_TIMEOUT_MS;
	const maxBytes = options.maxBytes ?? MAX_PACK_MANIFEST_BYTES;

	const fail = (id: string, reason: string, cause?: unknown): undefined => {
		options.onFailure?.({ id, reason });
		reportError?.(cause ?? new Error(`Pack '${id}': ${reason}`));
		return undefined;
	};

	const results = await Promise.all(
		entries.map(async (entry): Promise<LoadedPackData | undefined> => {
			try {
				if (typeof ports.fetchBytes !== 'function') {
					return fail(
						entry.id,
						'Kernel ports must provide fetchBytes to authenticate raw pack manifest bytes'
					);
				}
				// Enforce canonical relative package path before issuing any fetch.
				if (entry.package !== `packs/${entry.id}/`) {
					return fail(entry.id, `Invalid package path '${entry.package}'`);
				}
				const url = `${ports.baseUrl}${entry.package}pack-manifest.json`;
				const rawBytes = await fetchBoundedBytes(url, ports, timeoutMs, maxBytes);
				if (rawBytes.byteLength > maxBytes) {
					return fail(
						entry.id,
						`Pack manifest exceeds maximum size (${rawBytes.byteLength} > ${maxBytes} bytes)`
					);
				}

				// Authenticate exact raw published bytes BEFORE UTF-8 decoding or JSON.parse (T42).
				const actualManifestSha = await sha256Hex(rawBytes);
				if (actualManifestSha !== entry.manifestSha256) {
					return fail(entry.id, 'Pack manifest SHA-256 mismatch against deployment projection');
				}

				const rawText = DECODER.decode(rawBytes);
				const raw: unknown = JSON.parse(rawText);
				const checked = readPackManifest(raw);
				if (!checked.ok) {
					return fail(
						entry.id,
						checked.refusals[0]?.message ?? 'Pack manifest failed schema validation'
					);
				}
				const { manifest } = checked;
				if (manifest.id !== entry.id || manifest.bundleSha256 !== entry.bundleSha256) {
					return fail(entry.id, 'Pack manifest id or bundleSha256 mismatch against projection');
				}

				const specialists: AppSpecialistRuntimeV1[] = [];
				for (const spec of manifest.specialists) {
					let validateInput: AppSpecialistRuntimeV1['validateInput'];
					if (spec.input_schema !== undefined) {
						let compiled: ReturnType<typeof fromJsonSchema> | undefined;
						try {
							compiled = fromJsonSchema(spec.input_schema);
						} catch {
							compiled = undefined;
						}
						validateInput = (rawInput: unknown) => {
							if (!compiled) {
								return { ok: false as const, message: 'Specialist input schema is unusable' };
							}
							if (rawInput === null || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
								return { ok: false as const, message: 'Specialist input must be an object' };
							}
							const parsed = compiled.safeParse(stripOwnProto(rawInput));
							if (!parsed.success) {
								const first = parsed.error.issues[0];
								const at = first?.path.join('.') || 'input';
								return {
									ok: false as const,
									message: `${at}: ${first?.message ?? 'invalid input'}`,
								};
							}
							const value = parsed.data;
							if (value === null || typeof value !== 'object' || Array.isArray(value)) {
								return { ok: false as const, message: 'Specialist input must be an object' };
							}
							return { ok: true as const, value: value as Record<string, unknown> };
						};
					}
					specialists.push({
						id: spec.id,
						qualifiedId: `pack:${manifest.id}/${spec.id}`,
						instance: `pack:${manifest.id}`,
						title: spec.title,
						description: spec.description,
						instructions: spec.instructions,
						tools: spec.tools.map((t) => t.tool),
						// Match Step 11 (`apps/entry.ts`): use SPECIALIST_BUDGET_DEFAULTS_V1 and let delegations.ts clamp to copilot.turn.*.
						budget: {
							...SPECIALIST_BUDGET_DEFAULTS_V1,
							...(spec.budget ?? {}),
						},
						...(spec.input_schema !== undefined
							? { inputSchema: structuredClone(spec.input_schema) as Record<string, unknown> }
							: {}),
						...(validateInput ? { validateInput } : {}),
						pack: {
							id: manifest.id,
							enabled: entry.enabled,
							scopeLevels: entry.scopeLevels,
							...(entry.projects !== undefined ? { projects: entry.projects } : {}),
							pinnedTools: spec.tools,
						},
					});
				}
				return { entry, manifest, specialists };
			} catch (cause) {
				const reason = cause instanceof Error ? cause.message : String(cause);
				return fail(entry.id, reason, cause);
			}
		})
	);

	return results.filter((item): item is LoadedPackData => item !== undefined);
}
