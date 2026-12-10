import type { Plugin } from 'vite';

export function narrowHydrationMarkers(source: string): string;
export function narrowHydrationRepeatRanges(source: string): string;
export function narrowFastHydration(): Plugin;
