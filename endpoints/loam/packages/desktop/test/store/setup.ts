/**
 * Builds `store_harness` once for the suite (`cargo build --example store_harness`) and hands its path to the tests,
 * from Cargo's own report of the executable, so a shared `CARGO_TARGET_DIR` finds it too.
 */
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
	export interface ProvidedContext {
		storeHarness: string;
	}
}

const CRATE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src-tauri');

export default function setup(project: TestProject): void {
	const built = spawnSync(
		'cargo',
		['build', '--locked', '--example', 'store_harness', '--message-format=json-render-diagnostics'],
		{
			cwd: CRATE,
			encoding: 'utf8',
			maxBuffer: 256 * 1024 * 1024,
			stdio: ['ignore', 'pipe', 'inherit'],
		}
	);
	if (built.status !== 0)
		throw new Error(`cargo build --example store_harness exited ${built.status}`);
	const executable = built.stdout
		.split('\n')
		.filter((line) => line.startsWith('{'))
		.map(
			(line) =>
				JSON.parse(line) as { reason?: string; target?: { name?: string }; executable?: string }
		)
		.find(
			(message) =>
				message.reason === 'compiler-artifact' && message.target?.name === 'store_harness'
		)?.executable;
	if (!executable) throw new Error('cargo reported no store_harness executable');
	project.provide('storeHarness', executable);
}
