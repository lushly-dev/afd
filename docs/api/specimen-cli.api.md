# @lushly-dev/specimen-cli API report

<!-- api-report-format: 2 -->

Generated from source by `node scripts/release/api-report.mjs --write`. Do not edit it: `pnpm check` fails on a stale
or hand-edited report, and on an API change that its own release fragments do not bump enough.

## `.`

```ts
export interface CliIO {
	stdout?: (text: string) => void;
	stderr?: (text: string) => void;
	createBench?: (options: BenchOptions) => Promise<CliBench>;
	confirmPrompt?: (prompt: string) => Promise<boolean | { confirmed: boolean; confirmedBy?: string; }>;
	serve?: (options: ServeOptions) => Promise<SpecimenServer>;
	untilStopped?: () => Promise<void>;
}
export function runCli(args: string[], io?: CliIO): Promise<number>;
```

## `(not exported)`

Declared by the package and reached from its exports without being exported.

```ts
declare interface CliBench extends SpecimenCommandBench {
	close(): Promise<void>;
}
```
