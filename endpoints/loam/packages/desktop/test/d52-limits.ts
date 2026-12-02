/**
 * D52 measurement ceilings and enforcement rules (phase 6 specification, 10.5 and 14; #1408, #3548, #3592).
 *
 * - S1 (p95 of 200 lists of 200 records): enforced on Windows at 50 ms on a local desktop, and 75 ms on
 *   GitHub's hosted `windows-latest` runner (`CI=true`), where hosted-runner noise reached 51.4–56.3 ms
 *   (56.3 ms + 25% rounded up = 75 ms, #3592); recorded only on Linux.
 * - S2 (1,000 writes on the store file): 3,500 ms on Windows (14.1, #3548), 2,000 ms elsewhere; recorded only
 *   on hosted Linux runners (#1408).
 * - Cold start: 2,500 ms, enforced on Windows alone until step 12 measures each platform.
 */
export interface D52Limits {
	readonly s1Ceiling: number;
	readonly s1Enforced: boolean;
	readonly s2Ceiling: number;
	readonly s2Enforced: boolean;
	readonly coldStartCeiling: number;
	readonly coldStartEnforced: boolean;
}

export function d52Limits(platform: NodeJS.Platform, ci: boolean): D52Limits {
	const win32 = platform === 'win32';
	return {
		s1Ceiling: win32 && ci ? 75 : 50,
		s1Enforced: win32,
		s2Ceiling: win32 ? 3_500 : 2_000,
		s2Enforced: !(platform === 'linux' && ci),
		coldStartCeiling: 2_500,
		coldStartEnforced: win32,
	};
}
