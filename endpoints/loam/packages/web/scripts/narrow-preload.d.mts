import type { Plugin } from 'vite';

export function narrowPreloadHelper(source: string): string;
export function checkPreloads(bundle: Record<string, unknown>): void;
export function narrowPreload(): Plugin;
