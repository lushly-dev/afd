import type { Plugin } from 'vite';

export function minifyCssChunk(
	css: string,
	options?: { preserveStart?: boolean; preserveEnd?: boolean }
): string;
export function minifyCssTemplatesInSource(
	source: string,
	parse: (src: string) => unknown
): string | null;
export function minifyCssTemplates(): Plugin;
export function minifyHtmlChunk(
	html: string,
	options?: { preserveStart?: boolean; preserveEnd?: boolean }
): string;
export function minifyHtmlTemplatesInSource(
	source: string,
	parse: (src: string) => unknown
): string | null;
export function minifyHtmlTemplates(): Plugin;
export function deterministicShortPropName(prop: string): string;
export function shortenPrivateCssPropsInOutputs<T extends { name: string; code: string }>(
	outputs: T[],
	options?: { candidates?: Iterable<string> | null; exclude?: Iterable<string> }
): { map: Map<string, string>; outputs: T[] };
export function shortenPrivateCssProps(options?: {
	exclude?: Iterable<string>;
	moduleFilter?: RegExp;
}): Plugin;
