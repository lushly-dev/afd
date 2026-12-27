/**
 * No file of the kernel, the chrome or the web host names the project-scoped app (phase 2 specification,
 * section 1, step 6), as phase 1's E5 holds for its second app: it lands from a deployment entry alone. The kernel's
 * own tests and its scoped fixture name a fixture app of that name since step 4, which is not the package,
 * so they, and this file, are left out of the scan.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PACKAGES = fileURLToPath(new URL('../../', import.meta.url));
const SELF = fileURLToPath(import.meta.url);
/**
 * Built from parts, so this file holds no whole word to find. Matches `tasks-` (commands, elements,
 * packages) or quoted `tasks` (app/instance ids), matching `test/unit/document-types.test.ts` so
 * MCP Tasks protocol identifiers (`tasks/get`, `tasks/cancel`, `io.modelcontextprotocol/tasks`,
 * `tasks?: boolean`, `{ tasks }`, `late/tasks.ts`) do not false-positive (Mail F8 Q10).
 */
const APP = ['ta', 'sks'].join('');
const NAME = new RegExp(`${APP}-|['"\`]${APP}['"\`]`, 'i');

/**
 * The only lines let through, each by its file and exact text, so any new line still fails:
 * deployment entry key `'tasks'` (Mail F8 §7.4) and two comments describing it.
 */
const ALLOWED: ReadonlyArray<{ file: string; line: string }> = [
	{
		file: 'kernel/src/apps/entry.ts',
		line: `\t'${APP}',`,
	},
	{
		file: 'kernel/src/scope/records.ts',
		line: `\t/** A mounted entry's \`${APP}\` opt-in (Mail F8, ${APP}/spec.md §7.4). */`,
	},
	{
		file: 'kernel/src/scope/deployment-record.ts',
		line: `\t'${APP}',`,
	},
	{
		file: 'web/src/mount-desktop.ts',
		line: `\t\t\t\t// Era split (F8 §5.2, T-D4): claim \`approvals: true\` only when approvals are enabled, never for a ${APP}-only entry.`,
	},
];

function sources(directory: string): string[] {
	return readdirSync(directory).flatMap((name) => {
		const path = join(directory, name);
		if (name === 'node_modules' || name === 'dist' || name === 'coverage') return [];
		return statSync(path).isDirectory() ? sources(path) : [path];
	});
}

describe('the shell names no app', () => {
	it('names the project-scoped app nowhere in the kernel, the chrome or the host', () => {
		const kernelFixture = (path: string) =>
			path.endsWith('.test.ts') || path.endsWith(join('scope', 'fixtures.ts'));
		const files = [
			...sources(join(PACKAGES, 'kernel/src')).filter((path) => !kernelFixture(path)),
			...sources(join(PACKAGES, 'chrome')),
			...sources(join(PACKAGES, 'web/src')).filter((path) => path !== SELF),
		].map((path) => ({
			file: relative(PACKAGES, path).replaceAll('\\', '/'),
			lines: readFileSync(path, 'utf8').split('\n'),
		}));
		const offenders = files.flatMap(({ file, lines }) =>
			lines.flatMap((line, index) =>
				NAME.test(line) &&
				!ALLOWED.some((allowed) => allowed.file === file && allowed.line === line)
					? [`${file}:${index + 1}: ${line.trim()}`]
					: []
			)
		);
		expect(offenders).toEqual([]);
		for (const { file, line } of ALLOWED) {
			const hit = files.find((entry) => entry.file === file);
			expect(hit?.lines, file).toContain(line);
		}
	});

	it('names its package, directory or element nowhere, fixtures, tests and manifests included', () => {
		// Built from parts too, and with no exclusion but this file.
		const app = ['ta', 'sks'].join('');
		const named = new RegExp(`loam-app-${app}|apps/${app}|${app}-main`);
		const offenders = [
			...sources(join(PACKAGES, 'kernel')),
			...sources(join(PACKAGES, 'chrome')),
			...sources(join(PACKAGES, 'web/src')),
		]
			.filter((path) => path !== SELF && named.test(readFileSync(path, 'utf8')))
			.map((path) => relative(PACKAGES, path));
		expect(offenders).toEqual([]);
	});
});
