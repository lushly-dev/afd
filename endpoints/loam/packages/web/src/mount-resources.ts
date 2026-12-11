/**
 * @fileoverview The resource answers both mount transports read (`mount.ts` and `mount-desktop.ts`), in the `mount`
 * chunk: `MountTransportV3`'s lists and reads (phase 5 specification, 9.3, and its amendment for #4859). Each keeps only
 * the fields the kernel reads, each of its own type; the kernel bounds and checks what is left.
 */

import type { MountTransport } from '@lushly-dev/loam-kernel';

type Listed = Awaited<ReturnType<NonNullable<MountTransport['listResources']>>>;
type Templates = Awaited<ReturnType<NonNullable<MountTransport['listResourceTemplates']>>>;
type Read = Awaited<ReturnType<NonNullable<MountTransport['readResource']>>>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** `mimeType` when it is a string, and nothing otherwise. */
const typed = (item: Record<string, unknown>) =>
	typeof item.mimeType === 'string' ? { mimeType: item.mimeType } : {};

/** `resources/list`'s `resources`, each with a string `uri`. */
export function listedResources(answer: unknown): Listed {
	const resources = isRecord(answer) && Array.isArray(answer.resources) ? answer.resources : [];
	return resources.flatMap((item: unknown) =>
		isRecord(item) && typeof item.uri === 'string' ? [{ uri: item.uri, ...typed(item) }] : []
	);
}

/** `resources/templates/list`'s `resourceTemplates`, each with a string `uriTemplate`. */
export function listedTemplates(answer: unknown): Templates {
	const templates =
		isRecord(answer) && Array.isArray(answer.resourceTemplates) ? answer.resourceTemplates : [];
	return templates.flatMap((item: unknown) =>
		isRecord(item) && typeof item.uriTemplate === 'string'
			? [{ uriTemplate: item.uriTemplate, ...typed(item) }]
			: []
	);
}

/** `resources/read`'s `contents`, each with a string `uri`, and its `text` or base64 `blob` when a string. */
export function readContents(answer: unknown): Read {
	const contents = isRecord(answer) && Array.isArray(answer.contents) ? answer.contents : [];
	return {
		contents: contents.flatMap((item: unknown) =>
			isRecord(item) && typeof item.uri === 'string'
				? [
						{
							uri: item.uri,
							...typed(item),
							...(typeof item.text === 'string' ? { text: item.text } : {}),
							...(typeof item.blob === 'string' ? { blob: item.blob } : {}),
						},
					]
				: []
		),
	};
}
