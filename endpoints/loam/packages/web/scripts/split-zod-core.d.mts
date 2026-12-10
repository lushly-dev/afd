import type { Plugin } from 'vite';

export function splitModuleByExports(
	source: string,
	filePath: string,
	parse: (src: string) => unknown
): { barrel: string; parts: Map<string, string> };
export function splitZodCore(): Plugin;
