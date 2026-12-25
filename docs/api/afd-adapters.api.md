# @lushly-dev/afd-adapters API report

<!-- api-report-format: 2 -->

Generated from source by `node scripts/release/api-report.mjs --write`. Do not edit it: `pnpm check` fails on a stale
or hand-edited report, and on an API change that its own release fragments do not bump enough.

## `.`

```ts
export const AFD_CSS_VARIABLES: {
	readonly success: '--afd-success';
	readonly error: '--afd-error';
	readonly warning: '--afd-warning';
	readonly info: '--afd-info';
	readonly muted: '--afd-muted';
	readonly text: '--afd-text';
}
export interface CommandErrorInput {
	code: string;
	message: string;
	suggestion?: string;
	details?: unknown;
}
export interface CommandResultInput {
	success: boolean;
	data?: unknown;
	error?: CommandErrorInput;
	confidence?: number;
	reasoning?: string;
	warnings?: WarningInput[];
	sources?: { label: string; url?: string; }[];
	alternatives?: { command: string; description: string; }[];
}
export interface PackageResult {
	name: string;
	passed: boolean;
	stdout?: string;
	stderr?: string;
}
export interface PackageResults {
	packages: PackageResult[];
	total: number;
	passed: number;
	failed: number;
	success: boolean;
}
export interface PipelineStepInput {
	index: number;
	command: string;
	alias?: string;
	status: 'success' | 'failure' | 'skipped';
	executionTimeMs?: number;
	error?: { code?: string; message?: string; };
}
export interface RenderOptions {
	showFailureOutput?: boolean;
	maxOutputLength?: number;
	styling?: 'inline' | 'classes';
	links?: boolean;
}
export const STATUS_COLORS: {
	success: string;
	failure: string;
	warning: string;
	info: string;
	muted: string;
	neutral: string;
}
export const StatusType: {
	readonly SUCCESS: 'success';
	readonly FAILURE: 'failure';
	readonly WARNING: 'warning';
	readonly INFO: 'info';
	readonly MUTED: 'muted';
	readonly NEUTRAL: 'neutral';
}
export interface WarningInput {
	code?: string;
	message: string;
}
export const WebAdapter: {
	renderPackageResults(data: PackageResults, options?: RenderOptions): string;
	renderError(message: string, options?: RenderOptions): string;
	renderSuccess(message: string, options?: RenderOptions): string;
	renderWarning(message: string, options?: RenderOptions): string;
	renderResult(result: { success: boolean; data?: unknown; error?: unknown; }, options?: RenderOptions): string;
	renderCommandError(error: CommandErrorInput, options?: RenderOptions): string;
	renderConfidence(rawConfidence: number, reasoning?: string, options?: RenderOptions): string;
	renderWarnings(warnings: WarningInput[], options?: RenderOptions): string;
	renderPipelineSteps(steps: PipelineStepInput[], options?: RenderOptions): string;
	renderCommandResult(result: CommandResultInput, options?: RenderOptions): string;
}
export function escapeHtml(text: unknown): string;
export function styledSpan(text: string, status?: StatusTypeValue, bold?: boolean, styling?: RenderOptions['styling']): string;
```

## `./css`

File: `./css/afd-theme.css`

## `(not exported)`

Declared by the package and reached from its exports without being exported.

```ts
declare type StatusTypeValue = 'success' | 'failure' | 'warning' | 'info' | 'muted' | 'neutral';
```
