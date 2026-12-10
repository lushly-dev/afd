import type { Plugin } from 'vite';

export function narrowInterruptManager(source: string): string;
export function narrowClientPersistor(source: string): string;
export function narrowConnectionAdapters(source: string): string;
export function narrowAiInterruptResume(source: string): string;
export function narrowAiInterruptSerialization(source: string): string;
export function narrowAiApprovalSchema(source: string): string;
export function narrowAiSchemaConverter(source: string): string;
export function narrowAiActivityRecords(source: string): string;
export function narrowAiSubagentWire(source: string): string;
export function narrowAiByok(source: string, id: string): string;
export function narrowFastJsonPatch(source: string): string;
export function narrowAiClient(): Plugin;
