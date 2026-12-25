export function engineTarget(program: Buffer): string;
export function enginePath(target: string): string;
export function manifestFor(template: string, target: string, sha256: string): string;
export function buildPlugin(options: { engine: string; out: string }): Promise<{
	out: string;
	target: string;
	engineSha256: string;
	bundleSha256: string | undefined;
}>;
