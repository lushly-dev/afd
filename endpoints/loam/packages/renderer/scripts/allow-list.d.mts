import type { RendererAllowList } from '../src/allow.js';

export declare const WORKER_KIT_TAGS: readonly string[];
export declare const PLAIN_TAGS: readonly string[];
export declare const METHODS: readonly string[];
export declare const SCOPED_ID: string;
export declare function generateAllowList(manifest: unknown): RendererAllowList;
