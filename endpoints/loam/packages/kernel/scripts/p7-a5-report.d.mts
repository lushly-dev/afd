/** Types for `p7-a5-report.mjs`, which `src/builder/p7-a5-report.test.ts` imports. */

export declare const P7_A5_TITLE: string;
export declare const P7_A5_FILE: string;
export declare function judgeP7A5Report(
	report: unknown,
	kernel: string
): { ok: true; runs: number[] } | { ok: false; failure: string };
