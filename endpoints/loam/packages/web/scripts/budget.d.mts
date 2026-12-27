/** The ceilings `budget` enforces, by row; `ceiling-raises` parses the same object from the source. */
export const CEILINGS: Readonly<Record<string, number>>;
export interface EmittedOutputItem {
	type?: 'chunk' | 'asset';
	fileName: string;
	facadeModuleId?: string | null;
	moduleIds?: readonly string[];
	modules?: Readonly<Record<string, unknown>>;
	originalFileNames?: readonly string[];
	imports?: readonly string[];
	dynamicImports?: readonly string[];
	exports?: readonly string[];
	isEntry?: boolean;
}
export interface ChunkHashNormalizerOptions {
	root?: string;
}
export interface ChunkHashNormalizer {
	standIns: ReadonlyMap<string, string>;
	normalize: (code: string) => string;
}
export function createChunkHashNormalizer(
	output: Iterable<EmittedOutputItem>,
	options?: ChunkHashNormalizerOptions
): ChunkHashNormalizer;
export function stableGzipBytes(
	code: string,
	outputOrNormalizer: Iterable<EmittedOutputItem> | ChunkHashNormalizer,
	options?: ChunkHashNormalizerOptions
): number;
export function measure(): Promise<unknown>;
