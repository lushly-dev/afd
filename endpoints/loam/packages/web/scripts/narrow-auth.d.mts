import type { Plugin } from 'vite';

export function narrowBetterFetchSource(source: string): string;
export function narrowBetterAuthUrlSource(source: string): string;
export function narrowBetterFetch(): Plugin;
