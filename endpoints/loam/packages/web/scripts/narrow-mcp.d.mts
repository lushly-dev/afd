import type { Plugin } from 'vite';

export function narrowShimsBrowser(source: string): string;
export function narrowMcpToJsonSchema(source: string): string;
export function narrowMcpPublicOAuth(source: string): string;
export function narrowMcpCoreAuth(source: string): string;
export function narrowMcpOAuth(source: string): string;
export function narrowMcpClient(): Plugin;
