export const GUIDE_REFS_DIR: string;
export function generateGuideRefs(): Promise<Record<string, string>>;
export function writeGuideRefs(outDir?: string): Promise<Record<string, string>>;
