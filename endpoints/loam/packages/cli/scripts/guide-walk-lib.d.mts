import type { SpawnSyncReturns } from 'node:child_process';

export const LOAM_PACKAGES: string;
export const GUIDES_DIR: string;
export const CLI_BIN: string;
export const LINK_TOOLCHAIN_SCRIPT: string;
export const WEB_DIST_DIR: string;

export type GuideBlock =
	| { kind: 'run'; line: number; code: string; expects: string[] }
	| { kind: 'not-run'; line: number; reason: string };

export interface ParsedGuide {
	hasReaderInFirstParagraph: boolean;
	blocks: GuideBlock[];
	errors: string[];
}

export function listGuideFiles(dir: string, root?: string): Promise<string[]>;
export function parseGuidePage(markdown: string): ParsedGuide;
export function resolveBash(): string;
export function envWithPrependedPath(
	binDir: string,
	extra: Record<string, string | undefined>
): NodeJS.ProcessEnv;
export function prepareGuideEnvironment(
	envRoot: string,
	options?: { webDist?: string }
): Promise<{ env: NodeJS.ProcessEnv; bash: string }>;
export function runGuideShellBlock(
	code: string,
	options: { cwd: string; env: NodeJS.ProcessEnv; bash?: string; timeout?: number }
): SpawnSyncReturns<string>;
