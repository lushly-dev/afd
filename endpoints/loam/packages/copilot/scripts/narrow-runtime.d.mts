import type { Plugin } from 'vite';

export function flattenOpenAiModelMeta(filePath: string): Promise<string>;
export function flattenAnthropicModelMeta(filePath: string): Promise<string>;
export function stubInterruptResume(source: string): string;
export function stubInterruptSerialization(source: string): string;
export function stubApprovalSchema(source: string): string;
export function narrowFastJsonPatch(source: string): string;
export function narrowBoundActivities(source: string): string;
export function narrowCopilotRuntime(): Plugin;
